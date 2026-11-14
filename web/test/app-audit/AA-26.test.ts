/**
 * AA-26: while the RPC fails, notification reads multiply RPC requests instead of backing off.
 *
 * The real /api/notifications route, serverWorkflow (local-fixture branch), viem client and notification readers run against
 * a loopback JSON-RPC stub that counts every HTTP request. The stub can answer every call with an HTTP error (an outage) or
 * answer only eth_getLogs with HTTP 429 and an empty body, as a rate-limited provider does.
 *
 * (a) A successful feed read is cached for 60 s (public-feed.ts:108) and its response may be cached at the edge (http.ts:32).
 *     A failed read is dropped from the cache (public-feed.ts:109-111) and answered 503 no-store (http.ts:35-38), so every bell
 *     poll from every open tab starts a fresh RPC read while the RPC is failing.
 * (b) viem reports the 429 as "HTTP request failed ... Details: Too Many Requests", which isRangeLimitError matches on
 *     /too many/ (events.ts:263, 271). The feed then halves its range after each 429, up to 16 ranges per request
 *     (public-feed.ts:50-66), and the cron halves
 *     its 250-block page down to one block (processor.ts:271-283), against a provider that asked for fewer requests.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionResult, keccak256, numberToHex, type Address, type Hex } from "viem";
import { fixtureTrust } from "../fixtures/deployment";
import { raffleAbi } from "@/lib/chain/abi";
import { NotificationRangeTooDenseError, notificationWorkflow, readFinalizedEvents } from "@/lib/notifications/events";
import { notificationProcessorSource, processNotifications } from "@/lib/notifications/processor";
import { MemoryStore } from "@/lib/store";

const SITE = "http://127.0.0.1:3113";
const contract: Address = "0x5555555555555555555555555555555555555555";
const usdc: Address = "0x6666666666666666666666666666666666666666";
const runtime: Hex = "0x6080604052";
const deploymentBlock = 100n;
const FINALIZED = 200_000n;

type Mode = { kind: "healthy" } | { kind: "down"; status: 503 | 429 } | { kind: "logs-rate-limited" };
type RpcCall = { method: string; params: readonly unknown[] };

const rpc: { url: string; mode: Mode; chain: { finalized: bigint; head: bigint }; calls: RpcCall[] } = {
  url: "",
  mode: { kind: "healthy" },
  chain: { finalized: FINALIZED, head: FINALIZED + 64n },
  calls: []
};

const blockHash = (number: bigint): Hex => numberToHex(number, { size: 32 });
function header(number: bigint) {
  return {
    number: numberToHex(number), hash: blockHash(number), parentHash: blockHash(number - 1n),
    timestamp: numberToHex(1_800_000_000n + number * 12n), gasLimit: numberToHex(30_000_000n), gasUsed: "0x0", transactions: []
  };
}

function answer(method: string, params: readonly unknown[]): unknown {
  switch (method) {
    case "eth_chainId": return "0x7a69";
    case "eth_getBlockByNumber": {
      const tag = params[0];
      return header(tag === "latest" ? rpc.chain.head : tag === "finalized" ? rpc.chain.finalized : BigInt(String(tag)));
    }
    case "eth_getCode": return runtime;
    case "eth_call": {
      const request = params[0] as { data?: Hex; input?: Hex };
      const { functionName } = decodeFunctionData({ abi: raffleAbi, data: request.data ?? request.input ?? "0x" });
      if (functionName === "contractVersion") return encodeFunctionResult({ abi: raffleAbi, functionName: "contractVersion", result: 3n });
      if (functionName === "usdc") return encodeFunctionResult({ abi: raffleAbi, functionName: "usdc", result: usdc });
      throw new Error(`Unexpected eth_call ${functionName}.`);
    }
    case "eth_getLogs": return [];
    default: throw new Error(`Unexpected RPC method ${method}.`);
  }
}

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params?: unknown[] };
    const params = call.params ?? [];
    rpc.calls.push({ method: call.method, params });
    const mode = rpc.mode;
    if (mode.kind === "down" || (mode.kind === "logs-rate-limited" && call.method === "eth_getLogs")) {
      // Status line only, as a provider's rate limiter or gateway answers.
      response.writeHead(mode.kind === "down" ? mode.status : 429);
      response.end();
      return;
    }
    let body: object;
    try { body = { jsonrpc: "2.0", id: call.id, result: answer(call.method, params) }; }
    catch (error) { body = { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: (error as Error).message } }; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
});

beforeAll(async () => {
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  rpc.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("NEXT_PUBLIC_RPC_URL", rpc.url);
  vi.stubEnv("NEXT_PUBLIC_LOCAL_RPC_URL", rpc.url);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
  vi.stubEnv("NEXT_PUBLIC_LOCAL_RAFFLE_MANIFEST", JSON.stringify({
    chainId: 31337, version: 3, address: contract, usdc, runtimeCodeHash: keccak256(runtime), deploymentBlock: deploymentBlock.toString(),
    expectedOwner: fixtureTrust.expectedOwner,
    expectedPolicy: {
      ...fixtureTrust.expectedPolicy,
      subscriptionId: fixtureTrust.expectedPolicy.subscriptionId.toString(),
      minBuyerFeeUsdc: fixtureTrust.expectedPolicy.minBuyerFeeUsdc.toString()
    }
  }));
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "127.0.0.1") throw new Error(`AA-26 refuses a request to ${url.host}.`);
    return realFetch(input, init);
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
});

beforeEach(() => {
  rpc.mode = { kind: "healthy" };
  rpc.chain = { finalized: FINALIZED, head: FINALIZED + 64n };
  rpc.calls = [];
});

/**
 * Three open tabs poll the bell within one minute (NotificationsBell.tsx:32) and reach one warm function instance. The route
 * module is loaded fresh for each test, so no feed cache carries over from an earlier test.
 */
async function pollBellFromThreeTabs(): Promise<{ statuses: number[]; rpcRequestsPerPoll: number[] }> {
  vi.resetModules();
  const { GET } = await import("@/app/api/notifications/route");
  const statuses: number[] = [];
  const rpcRequestsPerPoll: number[] = [];
  for (let tab = 0; tab < 3; tab += 1) {
    const before = rpc.calls.length;
    const response = await GET(new Request(`${SITE}/api/notifications?limit=1`, { headers: { Accept: "application/json" } }));
    statuses.push(response.status);
    rpcRequestsPerPoll.push(rpc.calls.length - before);
  }
  return { statuses, rpcRequestsPerPoll };
}

/** Every distinct eth_getLogs block range the stub was asked for, in request order. */
function getLogsRanges(): string[] {
  const ranges = rpc.calls.filter(call => call.method === "eth_getLogs").map(call => {
    const filter = call.params[0] as { fromBlock: Hex; toBlock: Hex };
    return `${BigInt(filter.fromBlock)}-${BigInt(filter.toBlock)}`;
  });
  return [...new Set(ranges)];
}

describe("AA-26: notification reads during RPC outages and rate limits", () => {
  it("control: three bell polls cost one RPC read while the RPC is healthy", async () => {
    const { statuses, rpcRequestsPerPoll } = await pollBellFromThreeTabs();
    expect(statuses).toEqual([200, 200, 200]);
    expect(rpcRequestsPerPoll[0]).toBeGreaterThan(0);
    expect(rpcRequestsPerPoll).toEqual([rpcRequestsPerPoll[0], 0, 0]);
  }, 20_000);

  it.each([503, 429] as const)("(a) starts one RPC read for three bell polls while every RPC call answers %i", async status => {
    rpc.mode = { kind: "down", status };
    const { statuses, rpcRequestsPerPoll } = await pollBellFromThreeTabs();
    // Control: the outage reaches every tab as unavailable, and the first poll reached the RPC.
    expect(statuses).toEqual([503, 503, 503]);
    expect(rpcRequestsPerPoll[0]).toBeGreaterThan(0);
    expect(rpcRequestsPerPoll).toEqual([rpcRequestsPerPoll[0], 0, 0]);
  }, 20_000);

  it("(b) reports an HTTP 429 from eth_getLogs as an RPC failure, not as a dense block range", async () => {
    rpc.mode = { kind: "logs-rate-limited" };
    const error = await readFinalizedEvents({ fromBlock: FINALIZED - 1n, toBlock: FINALIZED, workflow: notificationWorkflow })
      .then(() => null, (reason: unknown) => reason);
    // Control: viem sent eth_getLogs twice (serverClient's one retry), both answered 429, and the read failed.
    expect(rpc.calls.filter(call => call.method === "eth_getLogs")).toHaveLength(2);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NotificationRangeTooDenseError);
  }, 20_000);

  it("(b) keeps the bell's first 25,000-block range when eth_getLogs answers 429", async () => {
    rpc.mode = { kind: "logs-rate-limited" };
    vi.resetModules();
    const { GET } = await import("@/app/api/notifications/route");
    const response = await GET(new Request(`${SITE}/api/notifications?limit=1`, { headers: { Accept: "application/json" } }));
    // Control: the rate limit reaches the bell as unavailable.
    expect(response.status).toBe(503);
    expect(getLogsRanges()).toEqual(["175001-200000"]);
  }, 20_000);

  it("(b) keeps the cron's 250-block ingestion page when eth_getLogs answers 429", async () => {
    const store = new MemoryStore();
    const run = async () => processNotifications({
      store,
      source: await notificationProcessorSource(),
      sender: async () => true,
      from: "LABx <alerts@example.com>",
      transportIdentity: "aa-26"
    });
    // The first run activates at the latest block, 200,064. Then 300 more blocks finalize and the provider limits eth_getLogs.
    await expect(run()).resolves.toMatchObject({ status: "activated", activationBlock: "200064" });
    rpc.chain = { finalized: FINALIZED + 364n, head: FINALIZED + 428n };
    rpc.mode = { kind: "logs-rate-limited" };
    rpc.calls = [];
    const report = await run();
    // Control: the rate limit blocks this run's ingestion at its first page.
    expect(report).toMatchObject({ status: "degraded", ingestion: { status: "blocked", fromBlock: "200065" } });
    expect(getLogsRanges()).toEqual(["200065-200314"]);
  }, 20_000);
});
