/**
 * App audit, performance group G4 (server crons and routes): draw-runner runs, notification-processor runs, public
 * notification feed misses and the deployment attestation each API route performs.
 *
 * Opt-in only: RUN_APP_AUDIT_PERF=1. The Anvil sections also need RUN_CHAIN_INTEGRATION=1.
 * The app's own modules run unchanged. Every JSON-RPC request they make goes through a counting HTTP proxy in front of
 * Anvil, or to a synthetic JSON-RPC node, and any fetch to a host other than loopback is refused. Raw measurements are
 * written as JSON to APP_AUDIT_PERF_OUT, by default the audit scratchpad file.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  keccak256,
  maxUint256,
  numberToHex,
  toBytes,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { localChain, type LocalChain } from "../fixtures/local-chain";
import { fixtureTrust } from "../fixtures/deployment";
import { raffleAbi } from "@/lib/chain/abi";
import { serverWorkflow } from "@/lib/chain/server";
import { workflowMessage } from "@/lib/chain/messages";
import type { DeploymentManifest } from "@/lib/chain/types";
import { agreementMessage } from "@/lib/agreement-record";
import { SCAN_CONCURRENCY, SNAPSHOT_BATCH } from "@/lib/draw-runner/decide";
import { createDrawChain } from "@/lib/draw-runner/chain";
import { createDrawCronHandler } from "@/lib/draw-runner/http";
import { GAS_CAP, MAX_SENDS, SCAN_LIMIT, type DrawChain } from "@/lib/draw-runner/run";
import { ADMIN_NOTIFICATION_RECIPIENT } from "@/lib/notifications/delivery";
import { createNotificationCronHandler, createNotificationsHandler } from "@/lib/notifications/http";
import { notificationProcessorSource } from "@/lib/notifications/processor";
import { readRecentNotifications, readRecentNotificationsCached } from "@/lib/notifications/public-feed";
import type { Store } from "@/lib/points";
import { MemoryStore } from "@/lib/store";
import { PUBLISHED_TERMS_HASH } from "@/lib/published-terms";
import { STANDARD_MEMBERSHIP_TIERS } from "@/lib/membership-tiers";
import { GET as workflowContextRoute } from "@/app/api/workflow/context/route";
import { POST as agreementsRoute } from "@/app/api/agreements/route";
import { POST as receiptRoute } from "@/app/api/email/receipt/route";
import { POST as recordsRoute } from "@/app/api/records/route";
import { POST as reserveRoute } from "@/app/api/reserve/route";
import { POST as revealRoute } from "@/app/api/reserve/reveal/route";
import { POST as preparationRoute } from "@/app/api/reserve/preparation/route";
import { GET as pointsRoute } from "@/app/api/points/route";

const OUT =
  process.env.APP_AUDIT_PERF_OUT ??
  "/tmp/claude-1000/-home-tx-projects-labx/71e36210-3e2d-477d-ac03-bb642920a59c/scratchpad/app-audit/perf/G4-server-crons-routes.json";
const CRON_SECRET = "app-audit-perf-cron-secret";
const SITE = "http://127.0.0.1:3113";
/** run.ts:148: counting costs about 230,000 gas per lot on Sepolia after its October 2026 repricing. */
const MODELED_LOT_GAS = 230_000n;
/** Proxy delay for the latency runs. Extra wall time divided by this is the number of sequential round trips. */
const DELAY_MS = 40;
const RUNS_PER_DAY = 288;
const anvilMnemonic = "test test test test test test test test test test test junk";
function anvilKey(index: number): Hex {
  const key = mnemonicToAccount(anvilMnemonic, { addressIndex: index }).getHdKey().privateKey;
  if (!key) throw new Error("Anvil key missing.");
  return toHex(key);
}
const PACKS = STANDARD_MEMBERSHIP_TIERS.map((name, index) => ({
  name,
  priceUsdc: 5_000_000n + BigInt(index) * 1_000_000n,
  bonusEntries: 1 + index,
  maxSupply: 500
}));

const results: Record<string, unknown> = {};
function writeResults(): void {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(results, (_, value: unknown) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`);
}
const median = (values: readonly number[]) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted.length === 0
    ? 0
    : sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]!
      : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
};
const round = (value: number) => Math.round(value * 10) / 10;
function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

// ---------------------------------------------------------------------------------------------------------------------
// Loopback guard: the harness never reaches a public RPC, a mail provider or any other host.
const realFetch = globalThis.fetch;
const blockedHosts: string[] = [];
function guardFetch(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      blockedHosts.push(url.host);
      throw new Error("The perf harness refuses requests to hosts other than loopback.");
    }
    return realFetch(input, init);
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------------------------------------------------
// JSON-RPC accounting.
type RpcCall = { method: string; label: string; params: readonly unknown[]; requestBytes: number; responseBytes: number; phase: string };
type JsonRpcRequest = { id: number | string; method: string; params?: readonly unknown[] };
type JsonRpcResponse = { id: number | string; result?: unknown; error?: unknown };

function callData(params: readonly unknown[]): Hex | undefined {
  const first = params[0];
  if (!first || typeof first !== "object") return undefined;
  const value = Reflect.get(first, "data") ?? Reflect.get(first, "input");
  return typeof value === "string" ? (value as Hex) : undefined;
}
function functionName(data: Hex | undefined): string {
  if (!data) return "?";
  try {
    return decodeFunctionData({ abi: raffleAbi, data }).functionName;
  } catch {
    /* another ABI */
  }
  try {
    return decodeFunctionData({ abi: erc20Abi, data }).functionName;
  } catch {
    /* another ABI */
  }
  try {
    return decodeFunctionData({ abi: erc721Abi, data }).functionName;
  } catch {
    /* unknown */
  }
  return data.slice(0, 10);
}
function labelOf(method: string, params: readonly unknown[]): string {
  if (method === "eth_call" || method === "eth_estimateGas") return `${method}:${functionName(callData(params))}`;
  if (method === "eth_getBlockByNumber") {
    const tag = params[0];
    return `${method}:${typeof tag === "string" && ["latest", "pending", "finalized", "safe"].includes(tag) ? tag : "number"}`;
  }
  return method;
}

type Summary = {
  requests: number;
  requestBytes: number;
  responseBytes: number;
  byMethod: Record<string, number>;
  byLabel: Record<string, number>;
  responseBytesByMethod: Record<string, number>;
  getCode: number;
  getCodeBytes: number;
  /** Requests identical to an earlier one in the same window (same method and params, no moving block tag). */
  repeatedIdentical: number;
  repeatedIdenticalByLabel: Record<string, number>;
};
function summarize(calls: readonly RpcCall[]): Summary {
  const summary: Summary = {
    requests: calls.length,
    requestBytes: 0,
    responseBytes: 0,
    byMethod: {},
    byLabel: {},
    responseBytesByMethod: {},
    getCode: 0,
    getCodeBytes: 0,
    repeatedIdentical: 0,
    repeatedIdenticalByLabel: {}
  };
  const seen = new Set<string>();
  for (const call of calls) {
    summary.requestBytes += call.requestBytes;
    summary.responseBytes += call.responseBytes;
    bump(summary.byMethod, call.method);
    bump(summary.byLabel, call.label);
    bump(summary.responseBytesByMethod, call.method, call.responseBytes);
    if (call.method === "eth_getCode") {
      summary.getCode += 1;
      summary.getCodeBytes += call.responseBytes;
    }
    const params = JSON.stringify(call.params);
    const moving = /"(latest|pending|finalized|safe)"/.test(params) || (call.params.length === 0 && call.method !== "eth_chainId");
    if (moving) continue;
    const key = `${call.method}:${params}`;
    if (seen.has(key)) {
      summary.repeatedIdentical += 1;
      bump(summary.repeatedIdenticalByLabel, call.label);
    }
    seen.add(key);
  }
  summary.requestBytes = Math.round(summary.requestBytes);
  summary.responseBytes = Math.round(summary.responseBytes);
  return summary;
}
function byPhase(calls: readonly RpcCall[]): Record<string, { requests: number; responseBytes: number; byLabel: Record<string, number> }> {
  const phases: Record<string, { requests: number; responseBytes: number; byLabel: Record<string, number> }> = {};
  for (const call of calls) {
    const phase = (phases[call.phase] ??= { requests: 0, responseBytes: 0, byLabel: {} });
    phase.requests += 1;
    phase.responseBytes += Math.round(call.responseBytes);
    bump(phase.byLabel, call.label);
  }
  return phases;
}

/** Tracks requests a server has received but not answered, so a measurement window can wait for requests the app orphaned. */
function activity() {
  let inFlight = 0,
    lastArrival = 0;
  return {
    start() {
      inFlight += 1;
      lastArrival = Date.now();
    },
    end() {
      inFlight -= 1;
    },
    /** Resolves once nothing is in flight and nothing has arrived for `quietMs`. */
    async idle(quietMs = 150) {
      for (;;) {
        if (inFlight === 0 && Date.now() - lastArrival >= quietMs) return;
        await new Promise(done => setTimeout(done, 10));
      }
    }
  };
}

type Rewrite = (method: string, params: readonly unknown[], result: unknown) => Promise<unknown>;
type Proxy = {
  url: string;
  calls: RpcCall[];
  state: { phase: string; delayMs: number; rewrite: Rewrite | null };
  idle(): Promise<void>;
  close(): Promise<void>;
};
/** A counting HTTP proxy in front of a JSON-RPC node, modeled on node() in test/browser-history-rpc.test.ts. */
async function countingProxy(upstream: string): Promise<Proxy> {
  const calls: RpcCall[] = [];
  const state: Proxy["state"] = { phase: "other", delayMs: 0, rewrite: null };
  const tracker = activity();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    tracker.start();
    response.on("close", () => tracker.end());
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const phase = state.phase;
        const parsed = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
        const list = Array.isArray(parsed) ? parsed : [parsed];
        if (state.delayMs > 0) await new Promise(done => setTimeout(done, state.delayMs));
        const answer = await realFetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
        let text = await answer.text();
        // Anvil answers a broadcast before it mines it. Holding the answer until the receipt exists (uncounted, straight to
        // Anvil) makes every confirmation visible at viem's first receipt check, so waits do not depend on its 4 s poll.
        if (list.length === 1 && list[0]!.method === "eth_sendRawTransaction") {
          const hash = (JSON.parse(text) as JsonRpcResponse).result;
          for (let attempt = 0; typeof hash === "string" && attempt < 400; attempt++) {
            const receipt = await realFetch(upstream, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] })
            });
            if (((await receipt.json()) as JsonRpcResponse).result) break;
            await new Promise(done => setTimeout(done, 5));
          }
        }
        const rewrite = state.rewrite;
        if (rewrite) {
          const decoded = JSON.parse(text) as JsonRpcResponse | JsonRpcResponse[];
          const answers = Array.isArray(decoded) ? decoded : [decoded];
          for (const item of answers) {
            const call = list.find(entry => entry.id === item.id);
            if (call && "result" in item) item.result = await rewrite(call.method, call.params ?? [], item.result);
          }
          text = JSON.stringify(Array.isArray(decoded) ? answers : answers[0]);
        }
        const bytes = Buffer.byteLength(text);
        for (const call of list) {
          calls.push({
            method: call.method,
            label: labelOf(call.method, call.params ?? []),
            params: call.params ?? [],
            requestBytes: Buffer.byteLength(raw) / list.length,
            responseBytes: bytes / list.length,
            phase
          });
        }
        response.writeHead(answer.status, { "content-type": "application/json" });
        response.end(text);
      })().catch(error => {
        response.writeHead(502);
        response.end(String(error));
      });
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    state,
    idle: () => tracker.idle(),
    close: () =>
      new Promise<void>(done => {
        server.closeAllConnections();
        server.close(() => done());
      })
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Store accounting.
type StoreTake = {
  get: number;
  set: number;
  setIfAbsent: number;
  setIfAbsentRefused: number;
  newKeys: number;
  newKeyKinds: Record<string, number>;
  totalKeys: number;
};
type CountingStore = { store: Store; take(): StoreTake };
const keyKind = (key: string) => key.replace(/0x[0-9a-fA-F]{40,}/g, "<hex>").replace(/\d+/g, "<n>");
function countingStore(inner: Store = new MemoryStore()): CountingStore {
  const written = new Set<string>();
  let counters = { get: 0, set: 0, setIfAbsent: 0, setIfAbsentRefused: 0 };
  let fresh: string[] = [];
  const remember = (key: string) => {
    if (!written.has(key)) {
      written.add(key);
      fresh.push(key);
    }
  };
  return {
    store: {
      async get(key) {
        counters.get += 1;
        return inner.get(key);
      },
      async set(key, value) {
        counters.set += 1;
        await inner.set(key, value);
        remember(key);
      },
      async setIfAbsent(entries) {
        counters.setIfAbsent += 1;
        const stored = await inner.setIfAbsent(entries);
        if (stored) for (const key of Object.keys(entries)) remember(key);
        else counters.setIfAbsentRefused += 1;
        return stored;
      }
    },
    take() {
      const newKeyKinds: Record<string, number> = {};
      for (const key of fresh) bump(newKeyKinds, keyKind(key));
      const taken = { ...counters, newKeys: fresh.length, newKeyKinds, totalKeys: written.size };
      counters = { get: 0, set: 0, setIfAbsent: 0, setIfAbsentRefused: 0 };
      fresh = [];
      return taken;
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Environment for serverWorkflow's local-fixture branch: loopback RPC and a local manifest, never a public network.
function manifestJson(manifest: DeploymentManifest): string {
  return JSON.stringify({
    ...manifest,
    deploymentBlock: manifest.deploymentBlock.toString(),
    expectedPolicy: {
      ...manifest.expectedPolicy,
      subscriptionId: manifest.expectedPolicy.subscriptionId.toString(),
      minBuyerFeeUsdc: manifest.expectedPolicy.minBuyerFeeUsdc.toString()
    }
  });
}
function useLocalDeployment(rpc: string, manifest: DeploymentManifest): void {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("LABX_STORE", "memory");
  vi.stubEnv("NEXT_PUBLIC_RPC_URL", rpc);
  vi.stubEnv("NEXT_PUBLIC_LOCAL_RPC_URL", rpc);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
  vi.stubEnv("NEXT_PUBLIC_LOCAL_RAFFLE_MANIFEST", manifestJson(manifest));
}
function muteConsole(): () => void {
  const spies = [
    vi.spyOn(console, "info").mockImplementation(() => {}),
    vi.spyOn(console, "error").mockImplementation(() => {}),
    vi.spyOn(console, "log").mockImplementation(() => {})
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Synthetic JSON-RPC node for the notification sections: exact event densities and backlogs without mining them.
type SynthEvent = { block: bigint; name: "RaffleCreated" | "Opened"; id: bigint };
type Synth = {
  url: string;
  calls: RpcCall[];
  chain: { head: bigint; finalized: bigint; events: SynthEvent[] };
  manifest: DeploymentManifest;
  idle(quietMs?: number): Promise<void>;
  close(): Promise<void>;
};
const SYNTH_TIME0 = 1_800_000_000n;
async function synthNode(code: Hex, deploymentBlock: bigint): Promise<Synth> {
  const contract: Address = "0x5555555555555555555555555555555555555555";
  const usdc: Address = "0x6666666666666666666666666666666666666666";
  const chain = { head: deploymentBlock, finalized: deploymentBlock, events: [] as SynthEvent[] };
  const calls: RpcCall[] = [];
  const hashOf = (n: bigint) => keccak256(toBytes(`synth-block-${n}`));
  const header = (n: bigint) => ({
    number: numberToHex(n),
    hash: hashOf(n),
    parentHash: hashOf(n - 1n),
    nonce: "0x0000000000000000",
    sha3Uncles: "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347",
    logsBloom: `0x${"00".repeat(256)}`,
    transactionsRoot: "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421",
    stateRoot: hashOf(n + 1_000_000_000n),
    receiptsRoot: "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421",
    miner: zeroAddress,
    difficulty: "0x0",
    totalDifficulty: "0x0",
    extraData: "0x",
    size: "0x24a",
    gasLimit: numberToHex(30_000_000n),
    gasUsed: "0x0",
    timestamp: numberToHex(SYNTH_TIME0 + n * 12n),
    transactions: [],
    uncles: [],
    baseFeePerGas: "0x3b9aca00",
    withdrawals: [],
    withdrawalsRoot: "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421",
    blobGasUsed: "0x0",
    excessBlobGas: "0x0",
    parentBeaconBlockRoot: zeroHash,
    mixHash: zeroHash
  });
  const log = (event: SynthEvent) => ({
    address: contract,
    topics:
      event.name === "RaffleCreated"
        ? encodeEventTopics({
            abi: raffleAbi,
            eventName: "RaffleCreated",
            args: { id: event.id, seller: "0x1111111111111111111111111111111111111111", nft: "0x2222222222222222222222222222222222222222" }
          })
        : encodeEventTopics({ abi: raffleAbi, eventName: "Opened", args: { id: event.id } }),
    data:
      event.name === "RaffleCreated"
        ? encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }], [event.id, keccak256(toBytes(`commit-${event.id}`))])
        : "0x",
    blockNumber: numberToHex(event.block),
    blockHash: hashOf(event.block),
    transactionHash: keccak256(toBytes(`synth-tx-${event.block}`)),
    transactionIndex: "0x0",
    logIndex: "0x0",
    removed: false
  });
  /** Events with from <= block <= to; chain.events is kept sorted by block. */
  function eventsIn(from: bigint, to: bigint): SynthEvent[] {
    let low = 0,
      high = chain.events.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (chain.events[mid]!.block < from) low = mid + 1;
      else high = mid;
    }
    const found: SynthEvent[] = [];
    for (let index = low; index < chain.events.length && chain.events[index]!.block <= to; index++) found.push(chain.events[index]!);
    return found;
  }
  const numberOf = (tag: unknown): bigint | null =>
    tag === "latest" || tag === "pending"
      ? chain.head
      : tag === "finalized" || tag === "safe"
        ? chain.finalized
        : typeof tag === "string"
          ? BigInt(tag)
          : null;
  function answer(method: string, params: readonly unknown[]): unknown {
    switch (method) {
      case "eth_chainId":
        return "0x7a69";
      case "eth_blockNumber":
        return numberToHex(chain.head);
      case "eth_getBlockByNumber": {
        const number = numberOf(params[0]);
        return number === null || number > chain.head ? null : header(number);
      }
      case "eth_getCode":
        return typeof params[0] === "string" && params[0].toLowerCase() === contract.toLowerCase() ? code : "0x";
      case "eth_call": {
        const name = functionName(callData(params));
        if (name === "contractVersion") return encodeFunctionResult({ abi: raffleAbi, functionName: "contractVersion", result: 3n });
        if (name === "usdc") return encodeFunctionResult({ abi: raffleAbi, functionName: "usdc", result: usdc });
        throw new Error(`unexpected call ${name}`);
      }
      case "eth_getLogs": {
        const filter = params[0] as { fromBlock: Hex; toBlock: Hex };
        return eventsIn(BigInt(filter.fromBlock), BigInt(filter.toBlock)).map(log);
      }
      default:
        throw new Error(`unexpected method ${method}`);
    }
  }
  const tracker = activity();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    tracker.start();
    response.on("close", () => tracker.end());
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const answers = list.map(call => {
        try {
          return { jsonrpc: "2.0", id: call.id, result: answer(call.method, call.params ?? []) };
        } catch (error) {
          return { jsonrpc: "2.0", id: call.id, error: { code: -32000, message: (error as Error).message } };
        }
      });
      const text = JSON.stringify(Array.isArray(parsed) ? answers : answers[0]);
      for (const call of list) {
        calls.push({
          method: call.method,
          label: labelOf(call.method, call.params ?? []),
          params: call.params ?? [],
          requestBytes: Buffer.byteLength(raw) / list.length,
          responseBytes: Buffer.byteLength(text) / list.length,
          phase: "synthetic"
        });
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(text);
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const manifest: DeploymentManifest = {
    chainId: 31337,
    version: 3,
    address: contract,
    usdc,
    runtimeCodeHash: keccak256(code),
    deploymentBlock,
    ...fixtureTrust
  };
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    chain,
    manifest,
    idle: (quietMs?: number) => tracker.idle(quietMs),
    close: () =>
      new Promise<void>(done => {
        server.closeAllConnections();
        server.close(() => done());
      })
  };
}
/** `events` events per `blocks` blocks at distinct, evenly spaced blocks from `from` to `to`, alternating created and opened. */
function placeEvents(from: bigint, to: bigint, events: number, blocks: bigint, firstId = 1n): SynthEvent[] {
  if (events === 0 || to < from) return [];
  const total = Number(((to - from + 1n) * BigInt(events)) / blocks);
  return Array.from({ length: total }, (_, index) => ({
    block: from + (BigInt(index) * blocks) / BigInt(events),
    name: index % 2 === 0 ? ("RaffleCreated" as const) : ("Opened" as const),
    id: firstId + BigInt(index)
  }));
}
function liveRuntimeCode(): Hex {
  const artifact = JSON.parse(readFileSync(resolve(process.cwd(), "../contracts/out/LabxRaffle.sol/LabxRaffle.json"), "utf8")) as {
    deployedBytecode: { object: Hex };
  };
  return artifact.deployedBytecode.object;
}

// =====================================================================================================================
describe.runIf(process.env.RUN_APP_AUDIT_PERF === "1")("app audit perf G4: server crons and routes", () => {
  beforeAll(() => {
    guardFetch();
    let revision = "unknown";
    try {
      revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    } catch {
      /* not a checkout */
    }
    results.meta = {
      group: "G4-server-crons-routes",
      revision,
      startedAt: new Date().toISOString(),
      node: process.version,
      constants: { SCAN_LIMIT, SCAN_CONCURRENCY, SNAPSHOT_BATCH, MAX_SENDS, GAS_CAP, MODELED_LOT_GAS, DELAY_MS, RUNS_PER_DAY },
      note: "Counts are deterministic. Wall times are medians of three on a shared machine where other agents ran tests and dev servers at the same time; they are local (loopback) times, not public-RPC times."
    };
    writeResults();
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllEnvs();
    results.blockedNonLoopbackRequests = blockedHosts;
    (results.meta as Record<string, unknown>).finishedAt = new Date().toISOString();
    writeResults();
  });

  // ===================================================================================================================
  describe.runIf(process.env.RUN_CHAIN_INTEGRATION === "1")("draw runner and API routes on Anvil", () => {
    let chain: LocalChain;
    let proxy: Proxy;
    let pristine: string;
    let clockOffset = 0;
    const runner = privateKeyToAccount(anvilKey(5));
    const drawRunner: Record<string, unknown> = {};

    const nextId = () => chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "nextId" });
    const phaseOf = async (id: bigint) =>
      (await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "getRaffle", args: [id] })).phase;
    const snapshotChain = async () => String(await chain.rpc("evm_snapshot"));
    async function revertChain(id: string) {
      expect(await chain.rpc("evm_revert", [id])).toBe(true);
    }
    /** Sends raffle-contract transactions in order and waits for the last receipt of every hundred, since Anvil answers before it mines. */
    async function sendAll(transactions: readonly { from: Address; data: Hex; gas: bigint }[]) {
      for (let start = 0; start < transactions.length; start += 100) {
        let last: unknown = null;
        for (const transaction of transactions.slice(start, start + 100)) {
          last = await chain.rpc("eth_sendTransaction", [
            { from: transaction.from, to: chain.raffle.address, data: transaction.data, gas: toHex(transaction.gas) }
          ]);
        }
        if (typeof last === "string") await chain.client.waitForTransactionReceipt({ hash: last as Hex });
      }
    }

    /** Abandoned drafts: createRaffle only, never escrowed or opened, so they never become final. */
    async function addDrafts(count: number) {
      if (count <= 0) return;
      const latest = await chain.client.getBlock();
      const salesEnd = latest.timestamp + 170n * 86_400n;
      const before = await nextId();
      await sendAll(
        Array.from({ length: count }, (_, index) => {
          const salt = `${before}-${index}`;
          return {
            from: chain.seller,
            data: encodeFunctionData({
              abi: raffleAbi,
              functionName: "createRaffle",
              args: [
                chain.nft.address,
                1n,
                salesEnd,
                keccak256(toBytes(`nonce-${salt}`)),
                keccak256(toBytes(`commit-${salt}`)),
                `Draft ${salt}`,
                PACKS
              ]
            }),
            gas: 3_000_000n
          };
        })
      );
      expect(await nextId()).toBe(before + BigInt(count));
    }
    async function cancel(ids: readonly bigint[]) {
      await sendAll(
        ids.map(id => ({
          from: chain.seller,
          data: encodeFunctionData({ abi: raffleAbi, functionName: "cancel", args: [id] }),
          gas: 200_000n
        }))
      );
      for (const id of [ids[0]!, ids[Math.floor(ids.length / 2)]!, ids.at(-1)!]) expect(await phaseOf(id)).toBe(6);
    }
    let nextToken = 10_000n;
    /** An open raffle with `lots` single-membership purchases, created with direct writes as listed() does through the service. */
    async function listed(lots: number): Promise<{ id: bigint; salesEnd: bigint }> {
      const tokenId = nextToken++;
      await chain.write(chain.nft, "mint", [chain.seller, tokenId]);
      const latest = await chain.client.getBlock();
      const salesEnd = latest.timestamp + 1_000n;
      const id = await nextId();
      await chain.write(
        chain.raffle,
        "createRaffle",
        [
          chain.nft.address,
          tokenId,
          salesEnd,
          keccak256(toBytes(`nonce-${tokenId}`)),
          keccak256(toBytes(`commit-${tokenId}`)),
          `Runner ${tokenId}`,
          PACKS
        ],
        chain.seller
      );
      await chain.write(chain.nft, "approve", [chain.raffle.address, tokenId], chain.seller);
      await chain.write(chain.raffle, "escrow", [id], chain.seller);
      await chain.admit(id);
      const policyHash = await chain.client.readContract({
        address: chain.raffle.address,
        abi: raffleAbi,
        functionName: "openingPolicyHash"
      });
      await chain.write(chain.raffle, "openWithPolicy", [id, policyHash], chain.seller);
      await sendAll(
        Array.from({ length: lots }, (_, index) => ({
          from: chain.buyer,
          data: encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [id, index % 5, 1, PUBLISHED_TERMS_HASH] }),
          gas: 1_000_000n
        }))
      );
      expect(await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "lotCount", args: [id] })).toBe(
        BigInt(lots)
      );
      expect(await phaseOf(id)).toBe(1);
      return { id, salesEnd };
    }

    type QuoteRecord = { id: string; action: string; maxSteps: number | null; gasLimit: string; overCap: boolean };
    type RunLog = {
      calls: Record<string, number>;
      ms: Record<string, number>;
      quotes: QuoteRecord[];
      scan: { readCount: number; candidates: string[]; lowWater: string; open: string[]; nextCursor: string; stop: string | null } | null;
    };
    type RunRecord = {
      label: string;
      httpStatus: number;
      status: string;
      ok: boolean;
      sends: number;
      items: string[];
      nextCursor: string | null;
      W: number;
      ms: number;
      scanMs: number;
      scanReads: number;
      scanIds: { first: number | null; last: number | null; count: number; wrapped: boolean };
      log: RunLog;
      rpc: Summary;
      phases: ReturnType<typeof byPhase>;
      store: StoreTake;
      gasUsed: string[];
    };
    type Method =
      | "privilegedAddresses"
      | "scan"
      | "read"
      | "prepare"
      | "balance"
      | "nonces"
      | "quote"
      | "pendingAt"
      | "sign"
      | "broadcast"
      | "wait";

    /** Wraps every DrawChain method so the proxy attributes each request to the method that made it. */
    function tagged(real: DrawChain, log: RunLog): DrawChain {
      const wrap = <K extends Method>(key: K): DrawChain[K] => {
        const fn = real[key] as unknown as (...args: unknown[]) => Promise<unknown>;
        return (async (...args: unknown[]) => {
          const label = key === "balance" && log.scan === null ? "balance:start" : key;
          const previous = proxy.state.phase;
          proxy.state.phase = label;
          bump(log.calls, label);
          const started = performance.now();
          try {
            const result = await fn(...args);
            if (key === "scan") {
              const scan = result as Awaited<ReturnType<DrawChain["scan"]>>;
              log.scan = {
                readCount: scan.readCount,
                candidates: scan.candidates.map(String),
                lowWater: scan.lowWater.toString(),
                open: scan.open.map(String),
                nextCursor: scan.nextCursor.toString(),
                stop: scan.stop
              };
            }
            if (key === "quote") {
              const prepared = args[0] as Parameters<DrawChain["quote"]>[0];
              const quote = result as Awaited<ReturnType<DrawChain["quote"]>>;
              const call = decodeFunctionData({ abi: raffleAbi, data: prepared.data });
              const kind = call.functionName as keyof typeof GAS_CAP;
              const maxSteps = call.functionName === "snapshot" ? Number((call.args as unknown as readonly [bigint, bigint])[1]) : null;
              log.quotes.push({
                id: String((call.args as unknown as readonly bigint[])[0]),
                action: call.functionName,
                maxSteps,
                gasLimit: quote.gasLimit.toString(),
                overCap: quote.gasLimit > (GAS_CAP[kind] ?? 0n)
              });
            }
            return result;
          } finally {
            bump(log.ms, label, performance.now() - started);
            proxy.state.phase = previous;
          }
        }) as unknown as DrawChain[K];
      };
      return {
        runner: real.runner,
        contract: real.contract,
        privilegedAddresses: wrap("privilegedAddresses"),
        scan: wrap("scan"),
        read: wrap("read"),
        prepare: wrap("prepare"),
        balance: wrap("balance"),
        nonces: wrap("nonces"),
        quote: wrap("quote"),
        pendingAt: wrap("pendingAt"),
        sign: wrap("sign"),
        broadcast: wrap("broadcast"),
        wait: wrap("wait")
      };
    }

    /** One cron invocation, built exactly as app/api/cron/draw/route.ts builds it, with a counting store and a fresh lease bucket. */
    async function runOnce(label: string, store: CountingStore, options: { delayMs?: number } = {}): Promise<RunRecord> {
      clockOffset += 600_000;
      proxy.calls.length = 0;
      proxy.state.delayMs = options.delayMs ?? 0;
      store.take();
      const log: RunLog = { calls: {}, ms: {}, quotes: [], scan: null };
      const handler = createDrawCronHandler({
        store: () => store.store,
        now: () => Date.now() + clockOffset,
        async chain(account) {
          proxy.state.phase = "serverWorkflow";
          const started = performance.now();
          try {
            const { client, manifest } = await serverWorkflow();
            return tagged(createDrawChain({ client, manifest, account }), log);
          } finally {
            bump(log.ms, "serverWorkflow", performance.now() - started);
            proxy.state.phase = "other";
          }
        }
      });
      const unmute = muteConsole();
      const started = performance.now();
      let response: Response;
      try {
        response = await handler(new Request(`${SITE}/api/cron/draw`, { headers: { Authorization: `Bearer ${CRON_SECRET}` } }));
      } finally {
        unmute();
      }
      const ms = performance.now() - started;
      await proxy.idle();
      proxy.state.delayMs = 0;
      const body = (await response.json()) as {
        ok: boolean;
        status?: string;
        sends?: number;
        items?: { id: string; action: string; hash: Hex | null; outcome: string; error: string | null }[];
        nextCursor?: string | null;
        error?: string;
      };
      const calls = [...proxy.calls];
      const scanIds = calls
        .filter(call => call.phase === "scan" && call.label === "eth_call:getRaffle")
        .map(call =>
          Number((decodeFunctionData({ abi: raffleAbi, data: callData(call.params)! }).args as unknown as readonly bigint[])[0])
        );
      const gasUsed: string[] = [];
      for (const item of body.items ?? []) {
        if (!item.hash || (item.outcome !== "succeeded" && item.outcome !== "reverted")) continue;
        gasUsed.push(`${item.action}:${(await chain.client.getTransactionReceipt({ hash: item.hash })).gasUsed}`);
      }
      const W = Number(await nextId()) - Number(log.scan?.lowWater ?? 1);
      return {
        label,
        httpStatus: response.status,
        status: body.status ?? body.error ?? "?",
        ok: body.ok,
        sends: body.sends ?? 0,
        items: (body.items ?? []).map(item => `${item.id}:${item.action}:${item.outcome}${item.error ? `:${item.error}` : ""}`),
        nextCursor: body.nextCursor ?? null,
        W,
        ms: round(ms),
        scanMs: round(log.ms.scan ?? 0),
        scanReads: log.scan?.readCount ?? 0,
        scanIds: {
          first: scanIds[0] ?? null,
          last: scanIds.at(-1) ?? null,
          count: scanIds.length,
          wrapped: scanIds.some((id, index) => index > 0 && id < scanIds[index - 1]!)
        },
        log,
        rpc: summarize(calls),
        phases: byPhase(calls),
        store: store.take(),
        gasUsed
      };
    }
    /** A run without the per-phase label tables, for long lists. */
    const compact = (run: RunRecord) => ({
      label: run.label,
      status: run.status,
      ok: run.ok,
      sends: run.sends,
      items: run.items,
      W: run.W,
      ms: run.ms,
      scanMs: run.scanMs,
      scanReads: run.scanReads,
      scanIds: run.scanIds,
      lowWater: run.log.scan?.lowWater,
      candidates: run.log.scan?.candidates,
      nextCursor: run.nextCursor,
      requests: run.rpc.requests,
      responseBytes: run.rpc.responseBytes,
      getCode: run.rpc.getCode,
      getCodeBytes: run.rpc.getCodeBytes,
      getRaffleInScan: run.phases.scan?.byLabel["eth_call:getRaffle"] ?? 0,
      repeatedIdentical: run.rpc.repeatedIdentical,
      requestsByPhase: Object.fromEntries(Object.entries(run.phases).map(([phase, value]) => [phase, value.requests])),
      methodCalls: run.log.calls,
      quotes: run.log.quotes,
      store: run.store,
      gasUsed: run.gasUsed
    });
    /** Requests per draw step attempt: read, prepare, the two nonce reads, quote, balance, broadcast and wait, divided by quote calls. */
    function perStep(runs: readonly RunRecord[]) {
      const phases = ["read", "prepare", "nonces", "quote", "balance", "broadcast", "wait"];
      const totals: Record<string, number> = {};
      let attempts = 0;
      for (const run of runs) {
        attempts += run.log.calls.quote ?? 0;
        for (const phase of phases) bump(totals, phase, run.phases[phase]?.requests ?? 0);
      }
      const labels: Record<string, Record<string, number>> = {};
      for (const run of runs)
        for (const phase of phases)
          for (const [label, count] of Object.entries(run.phases[phase]?.byLabel ?? {})) bump((labels[phase] ??= {}), label, count);
      const methodCalls: Record<string, number> = {};
      for (const run of runs) for (const [method, count] of Object.entries(run.log.calls)) bump(methodCalls, method, count);
      const per = (value: number) => (attempts ? round(value / attempts) : 0);
      return {
        quoteAttempts: attempts,
        sends: runs.reduce((sum, run) => sum + run.sends, 0),
        methodCalls,
        requestsPerCallByPhase: Object.fromEntries(
          phases.map(phase => [phase, methodCalls[phase] ? round((totals[phase] ?? 0) / methodCalls[phase]!) : 0])
        ),
        requestsPerQuoteAttempt: per(phases.reduce((sum, phase) => sum + (totals[phase] ?? 0), 0)),
        labelsByPhase: labels
      };
    }
    async function runUntilIdle(label: string, store: CountingStore, maxRuns: number, done?: () => Promise<boolean>) {
      const runs: RunRecord[] = [];
      for (let index = 0; index < maxRuns; index++) {
        const run = await runOnce(`${label} #${index + 1}`, store);
        runs.push(run);
        if (run.sends === 0 || (done && (await done()))) break;
      }
      return runs;
    }

    beforeAll(async () => {
      chain = await localChain();
      proxy = await countingProxy(chain.url);
      await chain.write(chain.usdc, "mint", [chain.buyer, 100_000_000_000n]);
      await chain.write(chain.usdc, "approve", [chain.raffle.address, maxUint256], chain.buyer);
      useLocalDeployment(proxy.url, chain.manifest);
      vi.stubEnv("CRON_SECRET", CRON_SECRET);
      vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", anvilKey(5));
      // Raffle 1 is an abandoned draft: never opened, never cancelled. It pins the runner's low-water mark at 1.
      await addDrafts(1);
      pristine = await snapshotChain();
      results.drawRunner = drawRunner;
      drawRunner.setup = {
        runner: runner.address,
        anvil: execFileSync("anvil", ["--version"], { encoding: "utf8" }).split("\n")[0],
        runtimeBytes: (((await chain.client.getCode({ address: chain.raffle.address })) ?? "0x").length - 2) / 2,
        note: "Raffle 1 is an abandoned draft (phase 0). W = nextId - lowWater, the raffles the scan may read. Anvil automines, so every send confirms at once and each run is capped by MAX_SENDS, not by its deadline."
      };
    }, 180_000);
    afterAll(async () => {
      await proxy?.close();
      chain?.close();
      writeResults();
    });

    it("steps: one and five closeable raffles with one lot each", async () => {
      const steps: Record<string, unknown> = {};
      drawRunner.steps = steps;
      // k = 1, and the same run again with a proxy delay to count sequential round trips per phase.
      const one = await listed(1);
      await chain.warp(one.salesEnd);
      const before = await snapshotChain();
      const k1 = await runUntilIdle("k=1", countingStore(), 4);
      expect(k1[0]!.items).toEqual([`${one.id}:close:succeeded`, `${one.id}:snapshot:succeeded`, `${one.id}:requestRandomness:succeeded`]);
      await revertChain(before);
      const delayed = await runOnce(`k=1 with ${DELAY_MS} ms proxy delay`, countingStore(), { delayMs: DELAY_MS });
      expect(delayed.sends).toBe(3);
      const roundTrips = Object.fromEntries(
        Object.keys(delayed.log.ms).map(phase => [
          phase,
          {
            calls: delayed.log.calls[phase] ?? 1,
            msNoDelay: round(k1[0]!.log.ms[phase] ?? 0),
            msDelayed: round(delayed.log.ms[phase]!),
            sequentialRoundTripsPerCall: round(
              (delayed.log.ms[phase]! - (k1[0]!.log.ms[phase] ?? 0)) / DELAY_MS / (delayed.log.calls[phase] ?? 1)
            )
          }
        ])
      );
      const roundTripsExcludingWait = Object.entries(roundTrips)
        .filter(([phase]) => phase !== "wait")
        .reduce((sum, [, value]) => sum + value.sequentialRoundTripsPerCall * value.calls, 0);
      steps.k1 = {
        W: k1[0]!.W,
        runs: k1.map(compact),
        perStep: perStep(k1),
        firstRun: { rpc: k1[0]!.rpc, phases: k1[0]!.phases },
        latency: {
          delayMs: DELAY_MS,
          runMsNoDelay: k1[0]!.ms,
          runMsDelayed: delayed.ms,
          sequentialRoundTripsPerRunExcludingWait: round(roundTripsExcludingWait),
          byPhase: roundTrips
        }
      };
      writeResults();

      const five: bigint[] = [];
      let last = 0n;
      for (let index = 0; index < 5; index++) {
        const raffle = await listed(1);
        five.push(raffle.id);
        last = raffle.salesEnd;
      }
      await chain.warp(last);
      const k5 = await runUntilIdle("k=5", countingStore(), 6);
      expect(k5.reduce((sum, run) => sum + run.sends, 0)).toBe(15);
      steps.k5 = {
        W: k5[0]!.W,
        candidates: five.map(String),
        runs: k5.map(compact),
        perStep: perStep(k5),
        runsToFinish: k5.filter(run => run.sends > 0).length
      };
      writeResults();
    }, 600_000);

    it("counting: 100 and 1,000 lots, with Anvil gas and with Sepolia's modeled 230,000 gas per lot", async () => {
      const counting: Record<string, unknown> = {};
      drawRunner.counting = counting;
      for (const lots of [100, 1_000]) {
        // Each lot count starts from the same chain state and leaves nothing behind for the next one.
        const clean = await snapshotChain();
        const raffle = await listed(lots);
        await chain.warp(raffle.salesEnd);
        // Anvil's marginal gas per counted lot, from two estimates at the same closed state.
        let probe = await snapshotChain();
        await chain.write(chain.raffle, "close", [raffle.id], chain.stranger);
        const estimate = (steps: bigint) =>
          chain.client.estimateGas({
            account: runner.address,
            to: chain.raffle.address,
            data: encodeFunctionData({ abi: raffleAbi, functionName: "snapshot", args: [raffle.id, steps] })
          });
        const [e100, e50, e25] = [await estimate(100n), await estimate(50n), await estimate(25n)];
        await revertChain(probe);
        const lotGas = (e100 - e50) / 50n;
        const done = async () => (await phaseOf(raffle.id)) >= 3;

        probe = await snapshotChain();
        const native = await runUntilIdle(`${lots} lots, Anvil gas`, countingStore(), 12, done);
        expect(await phaseOf(raffle.id)).toBe(3);
        await revertChain(probe);

        probe = await snapshotChain();
        // The proxy rewrites only eth_estimateGas answers for snapshot calls: Anvil's estimate plus (230,000 - Anvil's per-lot gas) for each lot the call would count.
        proxy.state.rewrite = async (method, params, result) => {
          if (method !== "eth_estimateGas" || typeof result !== "string") return result;
          const data = callData(params);
          if (!data || functionName(data) !== "snapshot") return result;
          const [id, maxSteps] = decodeFunctionData({ abi: raffleAbi, data }).args as unknown as readonly [bigint, bigint];
          const state = await chain.client.readContract({
            address: chain.raffle.address,
            abi: raffleAbi,
            functionName: "getRaffle",
            args: [id]
          });
          const count = await chain.client.readContract({
            address: chain.raffle.address,
            abi: raffleAbi,
            functionName: "lotCount",
            args: [id]
          });
          const steps = maxSteps < count - state.lotCursor ? maxSteps : count - state.lotCursor;
          return toHex(BigInt(result) + steps * (MODELED_LOT_GAS - lotGas));
        };
        let modeled: RunRecord[];
        try {
          modeled = await runUntilIdle(`${lots} lots, modeled gas`, countingStore(), 40, done);
        } finally {
          proxy.state.rewrite = null;
        }
        expect(await phaseOf(raffle.id)).toBe(3);
        await revertChain(probe);

        const gasOf = (runs: readonly RunRecord[]) =>
          runs.flatMap(run => run.gasUsed).reduce((sum, entry) => sum + BigInt(entry.split(":")[1]!), 0n);
        const summary = (runs: readonly RunRecord[], extraPerLot: bigint) => {
          const quotes = runs.flatMap(run => run.log.quotes.map(quote => ({ run: run.label, ...quote })));
          const snapshotQuotes = quotes.filter(quote => quote.action === "snapshot");
          return {
            runsWithSends: runs.filter(run => run.sends > 0).length,
            sends: runs.reduce((sum, run) => sum + run.sends, 0),
            snapshotSends: runs.flatMap(run => run.items).filter(item => item.includes(":snapshot:succeeded")).length,
            statuses: runs.map(run => run.status),
            requests: runs.reduce((sum, run) => sum + run.rpc.requests, 0),
            quoteAttempts: quotes.length,
            quotesOverCap: quotes.filter(quote => quote.overCap).length,
            batchSizesQuoted: snapshotQuotes.map(quote => `${quote.maxSteps}:${quote.gasLimit}${quote.overCap ? ":over" : ""}`),
            halvingsPerRun: runs.map(run => run.log.quotes.filter(quote => quote.overCap).length),
            // A halved attempt repeats read, prepare, the first nonce read and quote without sending; each is costed at this run's per-call average.
            wastedRequestsOnHalvings: runs.reduce((sum, run) => {
              const over = run.log.quotes.filter(quote => quote.overCap).length;
              const perCall = (phase: string) => (run.phases[phase]?.requests ?? 0) / (run.log.calls[phase] || 1);
              return sum + Math.round(over * (perCall("read") + perCall("prepare") + perCall("nonces") + perCall("quote")));
            }, 0),
            gasUsedOnAnvil: gasOf(runs).toString(),
            gasFromRunnerKeyModeled: (gasOf(runs) + BigInt(lots) * extraPerLot).toString(),
            runs: runs.map(compact)
          };
        };
        counting[`lots${lots}`] = {
          lots,
          raffleId: raffle.id.toString(),
          anvilEstimates: { e100: e100.toString(), e50: e50.toString(), e25: e25.toString(), lotGas: lotGas.toString() },
          native: summary(native, 0n),
          modeled: { lotGas: MODELED_LOT_GAS.toString(), ...summary(modeled, MODELED_LOT_GAS - lotGas) }
        };
        await revertChain(clean);
        writeResults();
        // P16: smaller batches are quoted on their own, so a run reads and prepares once for each step it sends and once
        // for the first batch, and reads once more where it stops.
        expect(modeled.map(run => [run.sends, run.log.calls.read, run.log.calls.prepare])).toEqual(
          lots === 100
            ? [
                [6, 8, 7],
                [3, 5, 4]
              ]
            : [...Array.from({ length: 7 }, () => [6, 8, 7]), [3, 5, 4]]
        );
      }
    }, 1_200_000);

    it("scan: W = 10, 50, 200 and 600 raffles above a low-water mark pinned by one abandoned draft", async () => {
      await revertChain(pristine);
      expect(await nextId()).toBe(2n);
      const store = countingStore();
      const scan: Record<string, unknown>[] = [];
      drawRunner.scan = scan;
      for (const W of [10, 50, 200, 600]) {
        await addDrafts(W - Number((await nextId()) - 1n));
        const runs: RunRecord[] = [];
        for (let index = 0; index < 3; index++) runs.push(await runOnce(`scan W=${W} #${index + 1}`, store));
        for (const run of runs) expect(run.scanReads).toBe(Math.min(W, SCAN_LIMIT));
        scan.push({
          W,
          getRafflePerRun: runs.map(run => run.phases.scan?.byLabel["eth_call:getRaffle"] ?? 0),
          getCodePerRun: runs.map(run => run.rpc.getCode),
          requestsPerRun: runs.map(run => run.rpc.requests),
          scanRequestsPerRun: runs.map(run => run.phases.scan?.requests ?? 0),
          responseBytesPerRun: runs.map(run => run.rpc.responseBytes),
          lowWater: runs.map(run => run.log.scan?.lowWater),
          scanMsMedian: round(median(runs.map(run => run.scanMs))),
          runMsMedian: round(median(runs.map(run => run.ms))),
          perDayIdle: {
            runs: RUNS_PER_DAY,
            requests: runs[0]!.rpc.requests * RUNS_PER_DAY,
            getRaffle: (runs[0]!.phases.scan?.byLabel["eth_call:getRaffle"] ?? 0) * RUNS_PER_DAY,
            responseBytes: runs[0]!.rpc.responseBytes * RUNS_PER_DAY,
            getCodeBytes: runs[0]!.rpc.getCodeBytes * RUNS_PER_DAY
          },
          firstRun: {
            rpc: runs[0]!.rpc,
            phases: Object.fromEntries(
              Object.entries(runs[0]!.phases).map(([phase, value]) => [
                phase,
                { requests: value.requests, responseBytes: value.responseBytes, byLabel: value.byLabel }
              ])
            ),
            store: runs[0]!.store
          },
          runs: runs.map(compact)
        });
        writeResults();
      }
      // The same W = 600 scan behind a proxy that holds every request for DELAY_MS.
      const delayed: RunRecord[] = [];
      for (let index = 0; index < 3; index++) delayed.push(await runOnce(`scan W=600 delayed #${index + 1}`, store, { delayMs: DELAY_MS }));
      const plain = scan.at(-1)!;
      const scanMs = median(delayed.map(run => run.scanMs)),
        runMs = median(delayed.map(run => run.ms));
      drawRunner.scanLatency = {
        W: 600,
        delayMs: DELAY_MS,
        scanMsMedian: round(scanMs),
        runMsMedian: round(runMs),
        scanSequentialRoundTrips: round((scanMs - (plain.scanMsMedian as number)) / DELAY_MS),
        runSequentialRoundTrips: round((runMs - (plain.runMsMedian as number)) / DELAY_MS),
        expectedScanRoundTrips: `${Math.ceil(SCAN_LIMIT / SCAN_CONCURRENCY)} getRaffle waves + checkedBlock and count reads`,
        runs: delayed.map(compact)
      };
      writeResults();
    }, 1_200_000);

    it("cycle: with W = 600 a closeable raffle at the top waits for the second run", async () => {
      expect(await nextId()).toBe(601n);
      const top = await listed(1);
      await chain.warp(top.salesEnd);
      const store = countingStore();
      const runs: RunRecord[] = [];
      for (let index = 0; index < 4; index++) {
        const run = await runOnce(`cycle W=${Number(await nextId()) - 1} #${index + 1}`, store);
        runs.push(run);
        if (run.items.some(item => item.startsWith(`${top.id}:requestRandomness`))) break;
      }
      const firstSeen = runs.findIndex(run => run.log.scan?.candidates.includes(top.id.toString()));
      drawRunner.cycle = {
        W: runs[0]!.W,
        topRaffle: top.id.toString(),
        runsUntilTopRaffleSeen: firstSeen + 1,
        idsReadPerRun: runs.map(run => run.scanIds),
        runs: runs.map(compact)
      };
      expect(firstSeen).toBe(1);
      writeResults();
    }, 600_000);

    it("pinning: an abandoned draft below cancelled raffles, and the same raffles once the draft is cancelled too", async () => {
      const top = (await nextId()) - 1n;
      const drafts = Array.from({ length: Number(top) - 1 }, (_, index) => BigInt(index + 1));
      const pinning: Record<string, unknown> = {};
      drawRunner.pinning = pinning;
      // Every draft but raffle 1 cancelled: the mark passes the draft and lists it, so later scans read only the raffles that are not final.
      let saved = await snapshotChain();
      await cancel(drafts.slice(1));
      let store = countingStore();
      const pinned: RunRecord[] = [];
      for (let index = 0; index < 3; index++) pinned.push(await runOnce(`pinned #${index + 1}`, store));
      await revertChain(saved);
      // Every draft cancelled, raffle 1 too: the mark climbs past the final raffles and the scan shrinks to the non-final ones.
      saved = await snapshotChain();
      await cancel(drafts);
      store = countingStore();
      const released: RunRecord[] = [];
      for (let index = 0; index < 3; index++) released.push(await runOnce(`released #${index + 1}`, store));
      await revertChain(saved);
      pinning.description = `Raffles 1..${top - 1n} are drafts; raffle ${top} is drawing (not final). 'pinned' cancels drafts 2..${top - 1n}; 'released' cancels drafts 1..${top - 1n}.`;
      pinning.pinned = pinned.map(run => ({
        getRaffle: run.scanReads,
        lowWater: run.log.scan?.lowWater,
        open: run.log.scan?.open,
        requests: run.rpc.requests
      }));
      pinning.released = released.map(run => ({
        getRaffle: run.scanReads,
        lowWater: run.log.scan?.lowWater,
        open: run.log.scan?.open,
        requests: run.rpc.requests
      }));
      // Run 1 reads raffles 1 to 500, run 2 the listed draft and raffles 501 to 601, and run 3 only the draft and the drawing raffle.
      expect(pinned.map(run => run.scanReads)).toEqual([500, 102, 2]);
      expect(pinned.at(-1)!.phases.scan?.byLabel["eth_call:getRaffle"]).toBe(2);
      expect(pinned.at(-1)!.rpc.requests).toBeLessThanOrEqual(27 + 2);
      expect(released.at(-1)!.scanReads).toBe(1);
      writeResults();
    }, 600_000);

    it("routes: deployment attestation and RPC per request for valid, unsigned and invalid bodies", async () => {
      const routes: Record<string, unknown>[] = [];
      results.routes = routes;
      const seller = privateKeyToAccount(anvilKey(1)),
        stranger = privateKeyToAccount(anvilKey(4));
      expect(seller.address).toBe(chain.seller);
      const { context } = await serverWorkflow();
      const opened = (await nextId()) - 1n;
      const deadline = () => String(Math.floor(Date.now() / 1000) + 300);
      const post = (path: string, body: unknown) =>
        new Request(`${SITE}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: typeof body === "string" ? body : JSON.stringify(body)
        });
      async function measure(route: string, request: string, call: () => Promise<Response>) {
        proxy.calls.length = 0;
        const unmute = muteConsole();
        let status = 0,
          payload: unknown = null;
        try {
          const response = await call();
          status = response.status;
          payload = await response.json().catch(() => null);
        } finally {
          unmute();
        }
        await proxy.idle();
        const rpc = summarize(proxy.calls);
        routes.push({
          route,
          request,
          status,
          ok: (payload as { ok?: boolean } | null)?.ok ?? null,
          requests: rpc.requests,
          getCode: rpc.getCode,
          getCodeBytes: rpc.getCodeBytes,
          responseBytes: rpc.responseBytes,
          byLabel: rpc.byLabel
        });
        return payload as Record<string, unknown> | null;
      }
      async function signed(operation: Parameters<typeof workflowMessage>[0], input: unknown, signer = seller) {
        const at = deadline();
        return {
          address: seller.address,
          input,
          deadline: at,
          signature: await signer.signMessage({ message: workflowMessage(operation, context, seller.address, input, at) })
        };
      }

      await measure("GET /api/workflow/context", "no body", () => workflowContextRoute());
      await measure("GET /api/points", "valid address (control, no chain read)", () =>
        pointsRoute(new Request(`${SITE}/api/points?address=${seller.address}`))
      );

      // Agreements: the raffle policy is read before the signature is looked at.
      await measure("POST /api/agreements", "invalid (bad raffle id)", () =>
        agreementsRoute(post("/api/agreements", { pieceId: "not-a-raffle" }))
      );
      await measure("POST /api/agreements", "unsigned (no signature)", () =>
        agreementsRoute(
          post("/api/agreements", {
            pieceId: opened.toString(),
            address: seller.address,
            terms: true,
            rules: true,
            age: true,
            termsHash: context.termsHash,
            deadline: deadline()
          })
        )
      );
      const agreementDeadline = deadline();
      const agreementSignature = await seller.signMessage({
        message: agreementMessage(
          {
            address: seller.address,
            pieceId: opened.toString(),
            terms: true,
            rules: true,
            age: true,
            termsHash: context.termsHash,
            deadline: agreementDeadline,
            signature: "0x"
          },
          context
        )
      });
      await measure("POST /api/agreements", "valid signed", () =>
        agreementsRoute(
          post("/api/agreements", {
            pieceId: opened.toString(),
            address: seller.address,
            terms: true,
            rules: true,
            age: true,
            termsHash: context.termsHash,
            deadline: agreementDeadline,
            signature: agreementSignature
          })
        )
      );

      // Receipt mail: unconfigured answers before any chain read; configured attests before validating the body.
      await measure("POST /api/email/receipt", "any body, mail not configured", () => receiptRoute(post("/api/email/receipt", {})));
      vi.stubEnv("RESEND_API_KEY", "re_perf_harness_placeholder_not_a_key");
      vi.stubEnv("RESEND_FROM", "LABx <alerts@example.com>");
      await measure("POST /api/email/receipt", "invalid (empty object), mail configured", () =>
        receiptRoute(post("/api/email/receipt", {}))
      );
      const receiptDeadline = deadline();
      await measure("POST /api/email/receipt", "unsigned (signature by another wallet), mail configured", async () =>
        receiptRoute(
          post("/api/email/receipt", {
            address: seller.address,
            to: "buyer@example.com",
            transactionHash: keccak256(toBytes("no such purchase")),
            logIndex: 0,
            deadline: receiptDeadline,
            signature: await stranger.signMessage({ message: "not the receipt message" })
          })
        )
      );
      vi.stubEnv("RESEND_API_KEY", "");
      vi.stubEnv("RESEND_FROM", "");

      // Signed workflow routes: the envelope is parsed first, then serverWorkflow, then the signature.
      const empty = { raffleIds: [] as string[], purchases: [] as { transactionHash: Hex; logIndex: number }[] };
      await measure("POST /api/records", "invalid (no envelope)", () => recordsRoute(post("/api/records", { address: "nope" })));
      await measure("POST /api/records", "unsigned (signature by another wallet)", async () =>
        recordsRoute(post("/api/records", await signed("private records", empty, stranger)))
      );
      await measure("POST /api/records", "valid signed", async () =>
        recordsRoute(post("/api/records", await signed("private records", empty)))
      );

      const tokenId = 77_777n;
      await chain.write(chain.nft, "mint", [chain.seller, tokenId]);
      const commitment = {
        nft: chain.nft.address,
        tokenId: tokenId.toString(),
        publicSummary: "The escrowed token is the prize.",
        privateCommitment: "Perf harness commitment"
      };
      await measure("POST /api/reserve", "invalid (no envelope)", () => reserveRoute(post("/api/reserve", { input: commitment })));
      await measure("POST /api/reserve", "unsigned (signature by another wallet)", async () =>
        reserveRoute(post("/api/reserve", await signed("commitment", commitment, stranger)))
      );
      const saved = await measure("POST /api/reserve", "valid signed", async () =>
        reserveRoute(post("/api/reserve", await signed("commitment", commitment)))
      );
      const commit = typeof saved?.commit === "string" ? (saved.commit as Hex) : keccak256(toBytes("missing"));
      await measure("POST /api/reserve/reveal", "invalid (no commitment)", () =>
        revealRoute(post("/api/reserve/reveal", { address: seller.address, input: {}, deadline: deadline(), signature: "0x12" }))
      );
      await measure("POST /api/reserve/reveal", "unsigned (signature by another wallet)", async () =>
        revealRoute(post("/api/reserve/reveal", await signed("commitment recovery", { commit }, stranger)))
      );
      await measure("POST /api/reserve/reveal", "valid signed", async () =>
        revealRoute(post("/api/reserve/reveal", await signed("commitment recovery", { commit })))
      );
      const requestIdentity = keccak256(
        toBytes(JSON.stringify([context.chainId, context.contract.toLowerCase(), seller.address.toLowerCase(), commitment]))
      );
      const recovery = { requestIdentity, nft: chain.nft.address, tokenId: tokenId.toString() };
      await measure("POST /api/reserve/preparation", "invalid (no envelope)", () =>
        preparationRoute(post("/api/reserve/preparation", { input: recovery }))
      );
      await measure("POST /api/reserve/preparation", "unsigned (signature by another wallet)", async () =>
        preparationRoute(post("/api/reserve/preparation", await signed("preparation recovery", recovery, stranger)))
      );
      await measure("POST /api/reserve/preparation", "valid signed", async () =>
        preparationRoute(post("/api/reserve/preparation", await signed("preparation recovery", recovery)))
      );
      writeResults();
      expect(routes.find(row => row.route === "GET /api/workflow/context")?.getCode).toBe(1);
    }, 300_000);
  });

  // ===================================================================================================================
  describe("notification processor runs over a synthetic node", () => {
    let synth: Synth;
    const notifications: Record<string, unknown> = {};
    beforeAll(async () => {
      synth = await synthNode(liveRuntimeCode(), 1_000n);
      useLocalDeployment(synth.url, synth.manifest);
      vi.stubEnv("CRON_SECRET", CRON_SECRET);
      vi.stubEnv("RESEND_API_KEY", "re_perf_harness_placeholder_not_a_key");
      vi.stubEnv("RESEND_FROM", "LABx <alerts@example.com>");
      vi.stubEnv("LABX_ADMIN_EMAIL", ADMIN_NOTIFICATION_RECIPIENT);
      // Notification mail links need an https origin or the hostname localhost (delivery.ts requireDeliveryConfig).
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost:3113");
      results.notifications = notifications;
      notifications.setup = {
        note: "The real cron handler, notificationProcessorSource, serverWorkflow, readFinalizedEvents and processNotifications run against a synthetic JSON-RPC node over HTTP. getCode answers with the real LabxRaffle runtime; block headers carry no transaction hashes, so header bytes are a lower bound. The mail sender is a counting fake.",
        runtimeBytes: (liveRuntimeCode().length - 2) / 2
      };
    }, 60_000);
    afterAll(async () => {
      await synth?.close();
      vi.stubEnv("RESEND_API_KEY", "");
      vi.stubEnv("RESEND_FROM", "");
      writeResults();
    });

    type NotificationRun = { status: number; body: Record<string, unknown>; rpc: Summary; store: StoreTake; ms: number };
    async function cronRun(store: CountingStore, sender: () => Promise<boolean>): Promise<NotificationRun> {
      synth.calls.length = 0;
      store.take();
      const handler = createNotificationCronHandler({
        store: () => store.store,
        source: notificationProcessorSource,
        sender: () => async () => sender()
      });
      const unmute = muteConsole();
      const started = performance.now();
      try {
        const response = await handler(
          new Request(`${SITE}/api/cron/notifications`, { headers: { Authorization: `Bearer ${CRON_SECRET}` } })
        );
        const body = (await response.json()) as Record<string, unknown>;
        const ms = performance.now() - started;
        await synth.idle(20);
        return { status: response.status, body, rpc: summarize(synth.calls), store: store.take(), ms };
      } finally {
        unmute();
      }
    }
    function aggregate(runs: readonly NotificationRun[]) {
      const byLabel: Record<string, number> = {},
        storeOps = { get: 0, set: 0, setIfAbsent: 0 },
        newKeyKinds: Record<string, number> = {};
      let requests = 0,
        responseBytes = 0,
        getCode = 0,
        getCodeBytes = 0,
        newKeys = 0,
        sends = 0,
        ingestedPages = 0,
        ingestedEvents = 0;
      const pageSizes: Record<string, number> = {};
      for (const run of runs) {
        requests += run.rpc.requests;
        responseBytes += run.rpc.responseBytes;
        getCode += run.rpc.getCode;
        getCodeBytes += run.rpc.getCodeBytes;
        for (const [label, count] of Object.entries(run.rpc.byLabel)) bump(byLabel, label, count);
        storeOps.get += run.store.get;
        storeOps.set += run.store.set;
        storeOps.setIfAbsent += run.store.setIfAbsent;
        newKeys += run.store.newKeys;
        for (const [kind, count] of Object.entries(run.store.newKeyKinds)) bump(newKeyKinds, kind, count);
        sends += Number(run.body.sends ?? 0);
        ingestedPages += Number(run.body.ingestedPages ?? 0);
        ingestedEvents += Number(run.body.ingestedEvents ?? 0);
        const ingestion = run.body.ingestion as { fromBlock?: string; toBlock?: string } | undefined;
        if (ingestion?.fromBlock && ingestion.toBlock)
          bump(pageSizes, String(BigInt(ingestion.toBlock) - BigInt(ingestion.fromBlock) + 1n));
      }
      const count = runs.length || 1;
      return {
        runs: runs.length,
        statuses: [...new Set(runs.map(run => String(run.body.status ?? run.status)))],
        requests,
        requestsPerRun: {
          mean: round(requests / count),
          min: runs.length ? Math.min(...runs.map(run => run.rpc.requests)) : 0,
          max: runs.length ? Math.max(...runs.map(run => run.rpc.requests)) : 0
        },
        responseBytesPerRun: Math.round(responseBytes / count),
        getCodePerRun: round(getCode / count),
        getCodeBytesPerRun: Math.round(getCodeBytes / count),
        byLabelPerRun: Object.fromEntries(Object.entries(byLabel).map(([label, value]) => [label, round(value / count)])),
        storeOpsPerRun: {
          get: round(storeOps.get / count),
          set: round(storeOps.set / count),
          setIfAbsent: round(storeOps.setIfAbsent / count)
        },
        newKeysPerRun: round(newKeys / count),
        newKeys,
        newKeyKinds,
        sends,
        ingestedPages,
        ingestedEvents,
        lastPageSizes: pageSizes,
        wallMsMedian: round(median(runs.map(run => run.ms)))
      };
    }

    it("steady state and backlogs of 7,200 and 50,400 blocks at 0, 10 and 100 events per 250-block page", async () => {
      const scenarios: Record<string, unknown>[] = [];
      notifications.scenarios = scenarios;
      const CAP = 3_000;
      for (const density of [0, 10, 100]) {
        for (const backlog of [0, 7_200, 50_400]) {
          const store = countingStore();
          let sent = 0;
          const sender = async () => {
            sent += 1;
            return true;
          };
          // Activation records the latest block. The cron then stays down for `backlog` blocks, and once it is back the chain
          // keeps finalizing about 25 blocks per five-minute run (Sepolia's 12-second blocks).
          const activation = 2_000_000n;
          synth.chain.head = activation;
          synth.chain.finalized = activation - 64n;
          synth.chain.events = placeEvents(activation + 1n, activation + BigInt(backlog) + 25n * BigInt(CAP + 100), density, 250n);
          const first = await cronRun(store, sender);
          expect(first.body.status).toBe("activated");
          synth.chain.finalized = activation + BigInt(backlog);
          synth.chain.head = synth.chain.finalized + 64n;
          // A run sees the finalized head as it is when the run starts; five minutes later the head has moved 25 blocks.
          let seen = synth.chain.finalized;
          const pending = () => synth.chain.events.filter(event => event.block <= seen).length - sent;
          async function tick(): Promise<NotificationRun> {
            seen = synth.chain.finalized;
            const run = await cronRun(store, sender);
            expect(run.status).toBe(200);
            synth.chain.finalized += 25n;
            synth.chain.head = synth.chain.finalized + 64n;
            return run;
          }
          const catchUp: NotificationRun[] = [];
          while (backlog > 0 && catchUp.length < CAP) {
            const run = await tick();
            catchUp.push(run);
            if (BigInt(String(run.body.ingestionNextBlock)) > seen) break;
          }
          const caughtUp = backlog === 0 || BigInt(String(catchUp.at(-1)!.body.ingestionNextBlock)) > seen;
          const pendingAfterCatchUp = pending();
          // Delivery drain: at most MAX_SENDS (3) mails per run. Stops once every event finalized at the last run's start has been mailed, or at the cap.
          const drain: NotificationRun[] = [];
          const drainCap = density === 100 ? 60 : CAP;
          while (backlog > 0 && pending() > 0 && drain.length < drainCap) drain.push(await tick());
          const pendingAfterDrain = pending();
          // One hour of steady state.
          const steady: NotificationRun[] = [];
          const pendingBeforeSteady = pending();
          for (let index = 0; index < 12; index++) steady.push(await tick());
          const steadyAggregate = aggregate(steady);
          scenarios.push({
            eventsPerPage: density,
            backlogBlocks: backlog,
            eventsInBacklog: synth.chain.events.filter(event => event.block <= activation + BigInt(backlog)).length,
            activation: { rpc: first.rpc, store: first.store },
            catchUp:
              backlog > 0
                ? {
                    caughtUp,
                    pendingAfterCatchUp,
                    ...aggregate(catchUp),
                    first: { rpc: catchUp[0]?.rpc, store: catchUp[0]?.store, body: catchUp[0]?.body }
                  }
                : null,
            drain:
              backlog > 0
                ? { drained: pendingAfterDrain === 0, capped: drain.length >= drainCap, pendingAfterDrain, ...aggregate(drain) }
                : null,
            steady: {
              pendingBefore: pendingBeforeSteady,
              pendingAfter: pending(),
              ...steadyAggregate,
              first: { rpc: steady[0]!.rpc, store: steady[0]!.store, body: steady[0]!.body }
            },
            perDay: {
              requests: Math.round(steadyAggregate.requestsPerRun.mean * RUNS_PER_DAY),
              getCodeBytes: steadyAggregate.getCodeBytesPerRun * RUNS_PER_DAY,
              responseBytes: steadyAggregate.responseBytesPerRun * RUNS_PER_DAY,
              newStoreKeys: Math.round(steadyAggregate.newKeysPerRun * RUNS_PER_DAY),
              events: Math.round((density * 7_200) / 250),
              sendCapacity: 3 * RUNS_PER_DAY
            },
            mailsSent: sent
          });
          writeResults();
        }
      }
    }, 2_400_000);
  });

  // ===================================================================================================================
  describe("public notification feed misses over a synthetic node", () => {
    let synth: Synth;
    const feed: Record<string, unknown> = {};
    const deploymentBlock = 1_000n;
    const finalized = deploymentBlock + 150_000n;
    beforeAll(async () => {
      synth = await synthNode(liveRuntimeCode(), deploymentBlock);
      useLocalDeployment(synth.url, synth.manifest);
      synth.chain.finalized = finalized;
      synth.chain.head = finalized + 64n;
      results.feed = feed;
      feed.setup = {
        deploymentBlock: deploymentBlock.toString(),
        finalized: finalized.toString(),
        note: "Events sit at distinct, evenly spaced blocks across the four newest 25,000-block ranges. readRecentNotifications runs with its default workflow, so each miss includes serverWorkflow."
      };
    }, 60_000);
    afterAll(async () => {
      await synth?.close();
      writeResults();
    });

    it("requests per miss at 0, 10 and 100 events per 25,000-block range", async () => {
      const densities: Record<string, unknown>[] = [];
      feed.densities = densities;
      for (const density of [0, 10, 100]) {
        synth.chain.events = placeEvents(finalized - 99_999n, finalized, density, 25_000n);
        for (const limit of [1, 20, 50]) {
          synth.calls.length = 0;
          const page = await readRecentNotifications({ limit });
          await synth.idle();
          const rpc = summarize(synth.calls);
          densities.push({
            eventsPerRange: density,
            limit,
            items: page.items.length,
            rangeFrom: page.range.fromBlock,
            nextCursor: page.nextCursor,
            requests: rpc.requests,
            getCode: rpc.getCode,
            responseBytes: rpc.responseBytes,
            getCodeBytes: rpc.getCodeBytes,
            byLabel: rpc.byLabel,
            repeatedIdentical: rpc.repeatedIdentical,
            repeatedIdenticalByLabel: rpc.repeatedIdenticalByLabel
          });
        }
      }
      writeResults();
    }, 300_000);

    it("requests for 1, 10 and 100 distinct cursors through the GET route and its cache", async () => {
      const cursors: Record<string, unknown>[] = [];
      feed.cursors = cursors;
      // The route as app/api/notifications/route.ts builds it on Vercel. Each request comes from its own client, because
      // one client may make only 30 uncached reads a minute (off Vercel every request shares one bucket), and a 429
      // costs no chain read, so it would measure nothing.
      const route = createNotificationsHandler({ read: readRecentNotificationsCached, trustedVercel: true });
      let clients = 0;
      const get = (query: string) =>
        route(
          new Request(`${SITE}/api/notifications?${query}`, {
            headers: { "x-vercel-forwarded-for": `2001:db8::${(++clients).toString(16)}` }
          })
        );
      for (const density of [0, 10]) {
        synth.chain.events = placeEvents(finalized - 99_999n, finalized, density, 25_000n);
        for (const count of [1, 10, 100]) {
          const base = finalized - BigInt(density * 1_000 + count * 200);
          synth.calls.length = 0;
          const statuses: number[] = [];
          for (let index = 0; index < count; index++) statuses.push((await get(`cursor=before.${base - BigInt(index)}`)).status);
          await synth.idle();
          const distinct = summarize(synth.calls);
          synth.calls.length = 0;
          for (let index = 0; index < count; index++) statuses.push((await get(`cursor=before.${base - 50_000n}&limit=7`)).status);
          await synth.idle();
          const repeated = summarize(synth.calls);
          cursors.push({
            eventsPerRange: density,
            requestsSent: count,
            statuses: [...new Set(statuses)],
            distinctCursors: {
              requests: distinct.requests,
              getCode: distinct.getCode,
              responseBytes: distinct.responseBytes,
              perRequest: round(distinct.requests / count),
              byLabel: distinct.byLabel
            },
            sameCursorRepeated: { requests: repeated.requests, getCode: repeated.getCode, responseBytes: repeated.responseBytes }
          });
          writeResults();
          expect([...new Set(statuses)]).toEqual([200]);
        }
      }
    }, 600_000);
  });
});
