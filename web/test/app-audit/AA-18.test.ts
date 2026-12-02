/**
 * App audit AA-18: every 503 from the notification cron must leave a log line naming the reason, as each draw runner
 * 503 does (draw-runner/http.ts:51-55, docs/build/draw-runner-20261010.md:77). LAUNCH.md:76 requires monitoring of
 * durable-store errors. createNotificationCronHandler answers a thrown run with a fixed 503 and no console call
 * (notifications/http.ts:87-89), and its configuration refusals do not log either (:124-133).
 * A malformed immutable ingestion proof stops ingestion on every later run (processor.ts:194, 212-213, 637-639; the
 * fail-closed stop itself is pinned by notification-processor.test.ts:266), yet :ingestion-status keeps the last
 * "advanced" record that docs/build/raffle-notification-review-repair-20261009.md tells operators to inspect.
 * Assertions marked as controls hold today. The rest state the expected behavior and fail while the defect exists.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPublicClient, http } from "viem";
import { createDrawCronHandler } from "@/lib/draw-runner/http";
import { ADMIN_NOTIFICATION_RECIPIENT } from "@/lib/notifications/delivery";
import type { NotificationEvent } from "@/lib/notifications/events";
import { createNotificationCronHandler } from "@/lib/notifications/http";
import type { NotificationProcessorSource } from "@/lib/notifications/processor";
import type { Store } from "@/lib/points";
import type { MailPayload } from "@/lib/receipt-delivery";
import { MemoryStore } from "@/lib/store";

const SECRET = "1234567890abcdef";
const INCOMPLETE = "Notification processing did not complete.";
const activationHash = `0x${"11".repeat(32)}` as const;
const finalizedHash = `0x${"22".repeat(32)}` as const;
const deployment = "11155111:0x8b0332d0ca48908e174f42ea1b3123e63f3f4327";
const prefix = `raffle-notifications:v1:${deployment}`;

/** The arguments of every console call, whatever the method. */
let logged: unknown[][] = [];

beforeEach(() => {
  logged = [];
  for (const method of ["debug", "log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
  }
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("RESEND_API_KEY", "resend-test");
  vi.stubEnv("RESEND_FROM", "LABx <alerts@example.com>");
  vi.stubEnv("LABX_ADMIN_EMAIL", ADMIN_NOTIFICATION_RECIPIENT);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const request = () => new Request("https://labx.example/api/cron/notifications", { headers: { Authorization: `Bearer ${SECRET}` } });

/** The draw runner's 503 line (draw-runner/http.ts:53) under the notification cron's own log label. */
const refusalLine = (error: string) => ["notification-cron", expect.objectContaining({ ok: false, error })];

/** A "Draft awaiting review" alert, built as notification-processor.test.ts builds it. */
function draft(id: number, block: bigint): NotificationEvent {
  return {
    kind: "draft-created",
    eventName: "RaffleCreated",
    label: "Draft awaiting review",
    raffleId: String(id),
    blockNumber: block.toString(),
    blockHash: finalizedHash,
    transactionHash: `0x${id.toString(16).padStart(64, "0")}`,
    transactionIndex: id,
    logIndex: id,
    occurredAt: "2026-10-09T01:00:00.000Z",
    href: `/review/${id}`
  };
}

/** The notification-processor.test.ts source fake, with a movable finalized head and a record of event-page reads. */
function chain(drafts: readonly NotificationEvent[]) {
  const state = { finalized: 101n, reads: [] as string[] };
  const source: NotificationProcessorSource = {
    deployment,
    origin: "https://labx.example",
    latest: { number: 100n, hash: activationHash, timestamp: 1n },
    async finalized() {
      return { number: state.finalized, hash: finalizedHash, timestamp: 2n };
    },
    async block(number) {
      return { number, hash: number === 100n ? activationHash : finalizedHash, timestamp: 2n, gasLimit: 30_000_000n };
    },
    async events(fromBlock, toBlock) {
      state.reads.push(`${fromBlock}-${toBlock}`);
      return {
        events: drafts.filter(item => BigInt(item.blockNumber) >= fromBlock && BigInt(item.blockNumber) <= toBlock),
        range: { fromBlock, toBlock },
        finalized: { number: state.finalized, hash: finalizedHash, timestamp: 2n },
        ...(fromBlock === toBlock ? { singleBlock: { number: fromBlock, hash: finalizedHash, gasLimit: 30_000_000n } } : {})
      };
    }
  };
  return { source, state };
}

/**
 * Three cron runs on one store, as notification-processor.test.ts:266 drives the processor: activation; ingestion of
 * page 101 with both drafts left pending because the provider refuses them; then, with ':ingestion-proof:102'
 * overwritten by "not-a-block" and the provider back, a run whose retry phase mails both drafts before ingestion stops.
 */
async function failClosedRuns() {
  const store = new MemoryStore();
  const { source, state } = chain([draft(1, 101n), draft(2, 101n), draft(3, 102n)]);
  const provider = { up: false };
  const mailed: string[] = [];
  const sender = async (payload: MailPayload) => {
    mailed.push(payload.subject);
    return provider.up;
  };
  const handler = createNotificationCronHandler({ store: () => store, source: async () => source, sender: () => sender });
  const run = async () => {
    logged = [];
    const response = await handler(request());
    return { status: response.status, body: (await response.json()) as unknown, lines: logged };
  };
  const activation = await run();
  const ingestion = await run();
  const healthyStatus = await store.get(`${prefix}:ingestion-status`);
  const proof = await store.get(`${prefix}:ingestion-proof:102`);
  await store.set(`${prefix}:ingestion-proof:102`, "not-a-block");
  provider.up = true;
  const stopped = await run();
  return { store, state, mailed, run, activation, ingestion, healthyStatus, proof, stopped };
}

describe("AA-18 notification cron 503s and their trace", () => {
  it("control: the draw runner logs its configuration refusal, and the console capture sees it", async () => {
    vi.stubEnv("CRON_SECRET", "");
    const response = await createDrawCronHandler({ store: () => new MemoryStore(), chain: vi.fn() })(
      new Request("https://labx.example/api/cron/draw")
    );
    expect(response.status).toBe(503);
    expect(logged).toEqual([["draw-runner", { ok: false, error: "Draw runner cron is not configured." }]]);
  });

  it.each([
    ["CRON_SECRET is missing", "CRON_SECRET", "Notification cron is not configured."],
    ["the mail settings are missing", "RESEND_API_KEY", "Notification delivery is not configured."]
  ] as const)("logs the 503 when %s", async (_, variable, error) => {
    vi.stubEnv(variable, "");
    const dependencies = { store: vi.fn(), source: vi.fn(), sender: vi.fn() };
    const response = await createNotificationCronHandler(dependencies)(request());
    // Control: the cron refuses before storage, RPC or mail provider setup.
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error });
    expect(dependencies.store).not.toHaveBeenCalled();
    expect(dependencies.source).not.toHaveBeenCalled();
    // Expected: the refusal leaves a notification-cron line naming why.
    expect(logged).toContainEqual(refusalLine(error));
  });

  it("logs the 503 when the deployment attestation fails, without the RPC error text", async () => {
    const dependencies = {
      store: vi.fn(),
      source: vi.fn(async () => {
        throw new Error("private rpc detail");
      }),
      sender: vi.fn()
    };
    const response = await createNotificationCronHandler(dependencies)(request());
    // Control: the fixed 503 that notification-public-http.test.ts:285 pins.
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: INCOMPLETE });
    expect(dependencies.store).not.toHaveBeenCalled();
    // Expected: a sanitized line, so an RPC failure shows in the logs.
    expect(logged).toContainEqual(refusalLine(INCOMPLETE));
    // The line names the step that failed, so it reads apart from a store outage.
    expect(logged).toContainEqual(["notification-cron", { ok: false, error: INCOMPLETE, stage: "source", category: "other" }]);
    expect(JSON.stringify(logged)).not.toContain("private rpc detail");
  });

  it("logs the 503 when every store call fails, without the store's error text", async () => {
    const touched: string[] = [];
    const outage = async (key: string): Promise<never> => {
      touched.push(key);
      throw new Error("private store detail");
    };
    const store: Store = {
      get: key => outage(key),
      set: key => outage(key),
      setIfAbsent: entries => outage(Object.keys(entries).join(" "))
    };
    const sender = vi.fn(async () => true);
    const response = await createNotificationCronHandler({
      store: () => store,
      source: async () => chain([]).source,
      sender: () => sender
    })(request());
    // Control: the run failed at its first store call and answered the fixed 503.
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: INCOMPLETE });
    expect(touched).toEqual([`${prefix}:activation`]);
    expect(sender).not.toHaveBeenCalled();
    // Expected: a sanitized line, so a durable-store outage shows in the logs (LAUNCH.md:76).
    expect(logged).toContainEqual(refusalLine(INCOMPLETE));
    expect(logged).toContainEqual(["notification-cron", { ok: false, error: INCOMPLETE, stage: "processing", category: "store" }]);
    expect(JSON.stringify(logged)).not.toContain("private store detail");
  });

  it("logs each 503 after a malformed ingestion proof stops every later run and with it all new admin alerts", async () => {
    const runs = await failClosedRuns();
    // Controls: activation and ingestion of page 101 answer 200 and log as usual; the provider refuses both drafts.
    expect(runs.activation).toMatchObject({ status: 200, body: { ok: true, status: "activated" } });
    expect(runs.ingestion).toMatchObject({
      status: 200,
      body: { ok: true, status: "ok", ingestedPages: 1, ingestedEvents: 2, pending: 2 }
    });
    expect(runs.ingestion.lines).toContainEqual(["notification-cron", expect.objectContaining({ status: "ok", pending: 2 })]);
    expect(runs.proof).toBe("101");
    // Control: the third run mails both drafts in its retry phase, then stops at the proof with the fixed 503.
    expect(runs.stopped).toMatchObject({ status: 503, body: { ok: false, error: INCOMPLETE } });
    const first = "[LABx] Draft awaiting review: Raffle #1",
      second = "[LABx] Draft awaiting review: Raffle #2";
    expect(runs.mailed).toEqual([first, second, first, second]);
    // Control: a new draft finalized at block 102 is never read or mailed, and the next run stops the same way.
    runs.state.finalized = 102n;
    const later = await runs.run();
    expect(later).toMatchObject({ status: 503, body: { ok: false, error: INCOMPLETE } });
    expect(runs.state.reads).toEqual(["101-101"]);
    expect(runs.mailed).toEqual([first, second, first, second]);
    expect(await runs.store.get(`${prefix}:page:102`)).toBeNull();
    // Expected: each of these 503s leaves a notification-cron line, as every draw runner 503 does.
    expect(runs.stopped.lines).toContainEqual(refusalLine(INCOMPLETE));
    expect(later.lines).toContainEqual(refusalLine(INCOMPLETE));
  });

  it("records the fail-closed stop in :ingestion-status instead of keeping the last healthy record", async () => {
    const runs = await failClosedRuns();
    // Control: the second run recorded healthy progress to block 102, and the third run stopped with a 503.
    expect(JSON.parse(runs.healthyStatus!)).toMatchObject({ version: 1, state: "advanced", nextBlock: "102" });
    expect(runs.stopped.status).toBe(503);
    // Expected: after the run that stopped at the malformed proof, the status no longer reports that healthy state.
    expect(JSON.parse((await runs.store.get(`${prefix}:ingestion-status`))!)).not.toMatchObject({ state: "advanced" });
    // The stop is recorded as a blocked ingestion from the last verified start, and as the latest incident.
    const stop = { version: 1, kind: "ingestion", reason: "progress-unverified", fromBlock: "101" };
    expect(JSON.parse((await runs.store.get(`${prefix}:ingestion-status`))!)).toMatchObject(stop);
    expect(JSON.parse((await runs.store.get(`${prefix}:latest-incident`))!)).toEqual({
      version: 1,
      id: `${prefix}:incident:ingestion:101`,
      kind: "ingestion",
      reason: "progress-unverified"
    });
  });
});

/**
 * FU-10: the 503 line names the kind of failure with a fixed category, never the error's text, so a store outage, an RPC
 * failure, a read that did not answer in time and the fail-closed proof stop read apart.
 */
describe("FU-10 notification cron failure categories", () => {
  /** An RPC provider that answers every request with HTTP 502, as during an outage. */
  let provider: Server,
    providerUrl = "";
  beforeAll(async () => {
    provider = createServer((_, response) => {
      response.statusCode = 502;
      response.end("Bad gateway");
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise(resolve => provider.close(resolve));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const failureLine = (stage: string, category: string) => ["notification-cron", { ok: false, error: INCOMPLETE, stage, category }];
  /** A viem client for that provider, as serverWorkflow and notificationProcessorSource read the chain. */
  const client = () => createPublicClient({ transport: http(providerUrl, { retryCount: 0 }) });
  const finalizedFromProvider: NotificationProcessorSource["finalized"] = async () => {
    const block = await client().getBlock({ blockTag: "finalized" });
    return { number: block.number, hash: block.hash, timestamp: block.timestamp };
  };
  /** Two runs on one store: the first only records the activation, so the second is the first to read the finalized head. */
  async function secondRun(finalized: NotificationProcessorSource["finalized"], wait?: number) {
    const store = new MemoryStore();
    const source: NotificationProcessorSource = { ...chain([]).source, finalized };
    const handler = createNotificationCronHandler({
      store: () => store,
      source: async () => source,
      sender: () => vi.fn(async () => true)
    });
    expect(await (await handler(request())).json()).toMatchObject({ ok: true, status: "activated" });
    logged = [];
    const pending = handler(request());
    if (wait !== undefined) await vi.advanceTimersByTimeAsync(wait);
    return pending;
  }

  it("names an RPC failure while the deployment is checked", async () => {
    // The deployment check's first read fails at the provider.
    const source = async () => {
      await client().getBlock({ blockTag: "latest" });
      return chain([]).source;
    };
    const response = await createNotificationCronHandler({ store: vi.fn(), source, sender: vi.fn() })(request());
    expect(response.status).toBe(503);
    expect(logged).toContainEqual(failureLine("source", "rpc"));
  });

  it("names an RPC failure after the deployment check", async () => {
    const response = await secondRun(finalizedFromProvider);
    expect(response.status).toBe(503);
    expect(logged).toContainEqual(failureLine("processing", "rpc"));
  });

  it("names a deployment check that does not answer within its 12 seconds as a timeout", async () => {
    vi.useFakeTimers();
    const pending = createNotificationCronHandler({ store: vi.fn(), source: () => new Promise<never>(() => {}), sender: vi.fn() })(
      request()
    );
    await vi.advanceTimersByTimeAsync(12_000);
    expect((await pending).status).toBe(503);
    expect(logged).toContainEqual(failureLine("source", "timeout"));
  });

  it("names a finalized-head read that does not answer within its 6 seconds as a timeout", async () => {
    vi.useFakeTimers();
    const response = await secondRun(() => new Promise<never>(() => {}), 6_000);
    expect(response.status).toBe(503);
    expect(logged).toContainEqual(failureLine("processing", "timeout"));
  });

  it("names the fail-closed proof stop as other, apart from a store or RPC failure", async () => {
    const runs = await failClosedRuns();
    expect(runs.stopped.status).toBe(503);
    expect(runs.stopped.lines).toContainEqual(failureLine("processing", "other"));
  });
});
