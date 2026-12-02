/**
 * App audit 2026-11-14, candidate AA-33: a failed end-of-run cursor write replaces the runner's fee-cap or
 * pending-transaction status with "interrupted".
 *
 * Every stop inside runDraw goes through stop() (draw-runner/run.ts:142), which keeps an earlier unhealthy status. The
 * catch around the final cursor and low-water writes sets report.status = "interrupted" unconditionally (run.ts:250-252).
 * The fee-cap stop (:196) and the pending-transaction wait (:210) record no item, so the status is their only trace in
 * the report and in the "draw-runner" log line that LAUNCH.md:76 monitoring reads. Expected: the first unhealthy reason
 * stays (run.ts:141-142; docs/audits/state-machines.md "Runner run status and ok verdict"). A run that was healthy still
 * reports "interrupted" when the write fails (state-machines.md cursor table, run.ts:251).
 *
 * Drives createDrawCronHandler as app/api/cron/draw/route.ts does. Only the chain and the store are faked, following
 * test/draw-runner.test.ts. Tests named "control" hold today; the rest fail while the defect exists. From web/:
 *   npx vitest run test/app-audit/AA-33.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { encodeFunctionData, parseEther, parseGwei, toHex, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { raffleAbi } from "@/lib/chain/abi";
import type { PreparedAction, RaffleSnapshot } from "@/lib/chain/types";
import { finalPhase, mayNeedRunner, scanRaffles, type RunnerAction } from "@/lib/draw-runner/decide";
import { createDrawCronHandler } from "@/lib/draw-runner/http";
import type { DrawChain, Quote, RunStatus } from "@/lib/draw-runner/run";
import type { Store } from "@/lib/points";
import { MemoryStore } from "@/lib/store";

// Anvil's public test mnemonic. This key holds nothing outside a local test chain.
const anvil = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 5 });
const runner = anvil.address;
const contract: Address = "0x5555555555555555555555555555555555555555";
const seller: Address = "0x1111111111111111111111111111111111111111";
const owner: Address = "0x3333333333333333333333333333333333333333";
const secret = "draw-cron-secret-0123456789";
const DAY = 86_400n,
  GRACE = 7n * DAY,
  SALES_END = 1_000_000n;
/** 200 s into a five-minute lease bucket, so a 56 s run ends inside it. */
const START = 1_700_000_000_000;
const OPEN = 1,
  SETTLED = 5;
const cheap: Quote = { gasLimit: 100_000n, maxFeePerGas: parseGwei("2"), maxPriorityFeePerGas: parseGwei("1") };

function runnerKey(): Hex {
  const key = anvil.getHdKey().privateKey;
  if (!key) throw new Error("Anvil key missing.");
  return toHex(key);
}

/** Raffle `id` one second after its sales deadline, as test/draw-runner.test.ts builds it. Open raffles need a close. */
function raffleAt(id: bigint, phase: number): RaffleSnapshot {
  return {
    id,
    block: { number: 1n, hash: zeroHash, timestamp: SALES_END + 1n },
    raffle: {
      seller,
      nft: "0x2222222222222222222222222222222222222222",
      tokenId: 1n,
      salesEnd: SALES_END,
      createdAt: 1n,
      drawnAt: SALES_END,
      vrfRequestedAt: 0n,
      phase,
      escrowed: true,
      snapshotted: false,
      revealed: false,
      reserveNonce: zeroHash,
      reserveCommit: zeroHash,
      publicHash: zeroHash,
      lotCursor: 0n,
      snapshotTotal: 0n,
      principalEscrow: 2_000_000n,
      feeEscrow: 40_000n,
      vrfRequestId: 0n,
      randomWord: 0n,
      winner: zeroAddress,
      packCount: 1,
      title: "Fixture"
    },
    admission: {
      status: "opened",
      reviewHash: null,
      record: { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: owner, approvedAtOpening: true }
    },
    packs: [],
    policy: {
      treasury: owner,
      termsHash: zeroHash,
      coordinator: zeroAddress,
      keyHash: zeroHash,
      subscriptionId: 1n,
      callbackGasLimit: 500_000,
      requestConfirmations: 3,
      nativePayment: true,
      buyerFeeBps: 200,
      sellerFeeBps: 200,
      minBuyerFeeUsdc: 2_500_000n
    },
    lotCount: 2n,
    paused: false,
    owner,
    ethEnabled: false,
    accounting: { grossPrincipal: 2_000_000n, buyerFees: 40_000n },
    drawStartGrace: GRACE,
    randomnessGrace: GRACE,
    revealGrace: GRACE
  };
}

function prepared(action: RunnerAction): PreparedAction {
  const data =
    action.kind === "snapshot"
      ? encodeFunctionData({ abi: raffleAbi, functionName: "snapshot", args: [action.id, action.maxSteps] })
      : encodeFunctionData({ abi: raffleAbi, functionName: action.kind, args: [action.id] });
  return {
    action,
    account: runner,
    chainId: 31337,
    to: contract,
    value: 0n,
    data,
    title: action.kind,
    amountUsdc: 0n,
    recipient: contract,
    block: { number: 1n, hash: zeroHash, timestamp: 1n },
    walletRevision: 0
  };
}

type ChainOptions = { quote?: Quote; pending?: number };

/** One raffle in `phase`. Every transaction the runner signs is recorded, and its broadcast refused; none is expected. */
function fakeChain(phase: number, options: ChainOptions = {}) {
  const attempts: string[] = [];
  const chain: DrawChain = {
    runner,
    contract,
    async privilegedAddresses() {
      return [owner];
    },
    scan(cursor, lowWater, open, limit, timeoutMs) {
      return scanRaffles({
        cursor,
        lowWater,
        open,
        nextId: 2n,
        limit,
        timeoutMs,
        async read(id) {
          return raffleAt(id, phase).raffle;
        },
        keep: raffle => mayNeedRunner(raffle, { now: SALES_END + 1n, drawStartGrace: GRACE, revealGrace: GRACE }),
        final: finalPhase
      });
    },
    async read(id) {
      return raffleAt(id, phase);
    },
    async prepare(action) {
      return prepared(action);
    },
    async balance() {
      return parseEther("1");
    },
    async nonces() {
      return { latest: 0, pending: options.pending ?? 0 };
    },
    async quote() {
      return options.quote ?? cheap;
    },
    async pendingAt() {
      return false;
    },
    async sign(call) {
      attempts.push((call.action as RunnerAction).kind);
      return { hash: zeroHash, serializedTransaction: call.data };
    },
    async broadcast() {
      return { kind: "refused", error: "Other" };
    },
    async wait() {
      return "succeeded";
    }
  };
  return { chain, attempts };
}

const failures = ["cursor write rejects", "low-water write rejects", "cursor write never returns"] as const;
type Failure = (typeof failures)[number];

/** A working store whose end-of-run cursor or low-water write fails, as during a Neon incident. */
function failingStore(failure: Failure) {
  const memory = new MemoryStore();
  const writes: string[] = [];
  const store: Store = {
    get: key => memory.get(key),
    setIfAbsent: entries => memory.setIfAbsent(entries),
    set: (key, value) => {
      writes.push(key);
      if (failure === "cursor write rejects" && key === "draw-runner:cursor") return Promise.reject(new Error("store unavailable"));
      if (failure === "low-water write rejects" && key === "draw-runner:low-water") return Promise.reject(new Error("store unavailable"));
      if (failure === "cursor write never returns" && key === "draw-runner:cursor") return new Promise<never>(() => {});
      return memory.set(key, value);
    }
  };
  return { store, writes };
}

/** One cron request on a fake clock that runs past the 56 s deadline, so the 2 s cursor-write bound can fire. */
async function run(chain: DrawChain, store: Store) {
  vi.useFakeTimers({ now: START });
  try {
    const handler = createDrawCronHandler({ store: () => store, chain: async () => chain, now: () => Date.now() });
    const pending = handler(new Request("https://labx.example/api/cron/draw", { headers: { Authorization: `Bearer ${secret}` } })).then(
      async response => ({ status: response.status, body: (await response.json()) as unknown })
    );
    await vi.advanceTimersByTimeAsync(56_000);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

const overCap: ChainOptions = { quote: { ...cheap, maxFeePerGas: parseGwei("60") } };
const pendingNonce: ChainOptions = { pending: 1 };

describe("AA-33 draw runner status when the end-of-run cursor write fails", () => {
  let logged: MockInstance<typeof console.info>;
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", secret);
    vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", runnerKey());
    logged = vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    logged.mockRestore();
    vi.useRealTimers();
  });

  it("control: with a healthy store the runs report complete, fee-cap and pending-transaction and save the cursor", async () => {
    expect((await run(fakeChain(SETTLED).chain, new MemoryStore())).body).toMatchObject({
      ok: true,
      status: "complete",
      sends: 0,
      items: []
    });

    const feeStore = new MemoryStore(),
      fee = fakeChain(OPEN, overCap);
    expect(await run(fee.chain, feeStore)).toMatchObject({
      status: 200,
      body: { ok: false, status: "fee-cap", sends: 0, items: [], nextCursor: "1" }
    });
    expect(await feeStore.get("draw-runner:cursor")).toBe("1");
    expect(fee.attempts).toEqual([]);

    const pendingStore = new MemoryStore(),
      waiting = fakeChain(OPEN, pendingNonce);
    expect(await run(waiting.chain, pendingStore)).toMatchObject({
      status: 200,
      body: { ok: false, status: "pending-transaction", sends: 0, items: [], nextCursor: "1" }
    });
    expect(await pendingStore.get("draw-runner:cursor")).toBe("1");
    expect(waiting.attempts).toEqual([]);
  });

  it.each(failures)("control: a run that finished healthy reports interrupted when the %s", async failure => {
    const { store, writes } = failingStore(failure);
    const result = await run(fakeChain(SETTLED).chain, store);
    expect(writes).toEqual(expect.arrayContaining(["draw-runner:cursor", "draw-runner:low-water"]));
    expect(result).toMatchObject({ status: 200, body: { ok: false, status: "interrupted", sends: 0, items: [] } });
  });

  const rows = failures.flatMap((failure): [RunStatus, Failure, ChainOptions][] => [
    ["fee-cap", failure, overCap],
    ["pending-transaction", failure, pendingNonce]
  ]);
  it.each(rows)("keeps %s when the %s", async (status, failure, options) => {
    const { store, writes } = failingStore(failure);
    const { chain, attempts } = fakeChain(OPEN, options);
    const result = await run(chain, store);
    expect(attempts).toEqual([]);
    expect(writes).toEqual(expect.arrayContaining(["draw-runner:cursor", "draw-runner:low-water"]));
    expect(result).toMatchObject({ status: 200, body: { ok: false, status, sends: 0, items: [], nextCursor: "1" } });
    expect(logged).toHaveBeenLastCalledWith("draw-runner", expect.objectContaining({ ok: false, status }));
  });
});
