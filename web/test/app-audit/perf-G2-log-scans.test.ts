/**
 * App audit, performance group G2: event-log reads over block ranges (account history, Sales and payouts, reveal time and the
 * browser's pruned-history fallback). Opt-in measurement harness, never part of the default suite:
 *
 *   RUN_APP_AUDIT_PERF=1 RUN_CHAIN_INTEGRATION=1 npx vitest run test/app-audit/perf-G2-log-scans.test.ts
 *
 * The Anvil lane needs both variables; the fake-node lane needs RUN_APP_AUDIT_PERF only. Every read goes through the modules the
 * browser uses (readHistoryPages, createRaffleService and browserReadTransport, built as lib/chain/browser.ts builds it). Because
 * browserReadTransport makes its own http transports, requests are counted at a JSON-RPC HTTP server in front of each node: a
 * counting proxy in front of Anvil, or a fake node. Counts are per HTTP request and bytes are uncompressed response bodies.
 * Raw measurements are written as JSON to APP_AUDIT_PERF_OUT (default below).
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { cpus } from "node:os";
import { dirname } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  getAbiItem,
  getAddress,
  keccak256,
  maxUint256,
  numberToHex,
  pad,
  toBytes,
  toEventSelector,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { readHistoryPages, type HistoryContinuation } from "../../components/workflow/history-pages";
import { raffleAbi } from "../../lib/chain/abi";
import { browserReadTransport } from "../../lib/chain/history-rpc";
import { NETWORKS, type FullHistory } from "../../lib/chain/networks";
import type { RaffleService } from "../../lib/chain/ports";
import { createReader } from "../../lib/chain/reader";
import { createRaffleService } from "../../lib/chain/service";
import type { BlockRef, DeploymentManifest } from "../../lib/chain/types";
import { sameAddress } from "../../lib/chain/validation";
import { STANDARD_MEMBERSHIP_TIERS } from "../../lib/membership-tiers";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";
import { localChain, type LocalChain } from "../fixtures/local-chain";

const PERF = process.env.RUN_APP_AUDIT_PERF === "1";
const CHAIN = PERF && process.env.RUN_CHAIN_INTEGRATION === "1";
const OUT =
  process.env.APP_AUDIT_PERF_OUT ??
  "/tmp/claude-1000/-home-tx-projects-labx/71e36210-3e2d-477d-ac03-bb642920a59c/scratchpad/app-audit/perf/G2-log-scans.json";
const LATENCY_MS = 100;
const RUNS = 3;
/** Window and load sizes from reader.ts (2,000 blocks), history-pages.ts (10 pages) and history-rpc.ts (4 header reads at once). */
const WINDOW = 2_000n;
const LOAD_BLOCKS = 20_000n;
const HEADER_READS = 4;
const ARCHIVE_REFUSAL = "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode";

// ---------------------------------------------------------------------------------------------------------------------------
// Recording JSON-RPC servers
// ---------------------------------------------------------------------------------------------------------------------------

type RpcLog = { address: Hex; topics: Hex[]; data: Hex; blockNumber: Hex; blockHash: Hex; transactionHash?: Hex; logIndex?: Hex };
/** Identity of a log or history item: transaction hash and log index. */
const logKey = (transactionHash: string | undefined, logIndex: number | bigint | string | undefined) =>
  `${transactionHash?.toLowerCase()}:${Number(logIndex)}`;
type Call = {
  node: string;
  method: string;
  params: readonly unknown[];
  status: number;
  bytes: number;
  refused: boolean;
  logs: RpcLog[] | null;
};
type Answer = { status: number; text: string; refused?: boolean; contentType?: string };
/** publicnode's refusals for logs it no longer keeps: Sepolia's JSON-RPC error over HTTP 200, and mainnet's HTTP 403 as a JSON-RPC body or plain text. */
type Refusal = "sepolia" | "mainnet" | "mainnet-text";
type ServerState = { latencyMs: number };
type Measured<T> = { value: T | null; error: string | null; ms: number; calls: Call[] };

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const reply = (id: unknown, result: unknown): Answer => ({ status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result }) });
function refusal(kind: Refusal, id: unknown): Answer {
  switch (kind) {
    case "sepolia":
      return {
        status: 200,
        refused: true,
        text: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "pruned history unavailable" } })
      };
    case "mainnet":
      return {
        status: 403,
        refused: true,
        text: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: ARCHIVE_REFUSAL } })
      };
    case "mainnet-text":
      return { status: 403, refused: true, contentType: "text/plain", text: ARCHIVE_REFUSAL };
  }
}

/** An HTTP JSON-RPC server that records every request (method, params, status, response bytes, returned logs) and can delay answers. */
async function rpcServer(
  name: string,
  calls: Call[],
  state: ServerState,
  handle: (method: string, params: readonly unknown[], id: unknown, raw: string) => Promise<Answer>
) {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on(
      "end",
      () =>
        void (async () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = JSON.parse(raw) as { id?: unknown; method?: string; params?: readonly unknown[] } | unknown[];
          const single = Array.isArray(body) ? null : body;
          const method = single?.method ?? "batch",
            params = single?.params ?? [];
          const answer = await handle(method, params, single?.id, raw).catch(
            (error: unknown): Answer => ({
              status: 200,
              text: JSON.stringify({
                jsonrpc: "2.0",
                id: single?.id,
                error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
              })
            })
          );
          let logs: RpcLog[] | null = null;
          if (method === "eth_getLogs" && !answer.refused) {
            const parsed = JSON.parse(answer.text) as { result?: RpcLog[] };
            logs = parsed.result ?? null;
          }
          calls.push({
            node: name,
            method,
            params,
            status: answer.status,
            bytes: Buffer.byteLength(answer.text),
            refused: answer.refused === true,
            logs
          });
          if (state.latencyMs > 0) await sleep(state.latencyMs);
          response.statusCode = answer.status;
          response.setHeader("content-type", answer.contentType ?? "application/json");
          response.end(answer.text);
        })()
    );
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(done => server.close(() => done()))
  };
}

type ProxyState = ServerState & { refuseLogsBelow: bigint | null; refusal: Refusal };
/** A counting proxy in front of `target`; it can refuse eth_getLogs from below a block the way publicnode refuses pruned logs. */
async function countingProxy(name: string, target: string, calls: Call[]) {
  const state: ProxyState = { latencyMs: 0, refuseLogsBelow: null, refusal: "sepolia" };
  const server = await rpcServer(name, calls, state, async (method, params, id, raw) => {
    const filter = method === "eth_getLogs" ? (params[0] as { fromBlock?: Hex }) : null;
    if (filter?.fromBlock !== undefined && state.refuseLogsBelow !== null && BigInt(filter.fromBlock) < state.refuseLogsBelow)
      return refusal(state.refusal, id);
    const upstream = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    return { status: upstream.status, text: await upstream.text() };
  });
  return { ...server, state };
}
type Proxy = Awaited<ReturnType<typeof countingProxy>>;

async function measured<T>(calls: Call[], run: () => Promise<T>): Promise<Measured<T>> {
  const start = calls.length,
    began = performance.now();
  try {
    const value = await run();
    return { value, error: null, ms: Math.round(performance.now() - began), calls: calls.slice(start) };
  } catch (error) {
    return {
      value: null,
      error: error instanceof Error ? error.message.split("\n")[0] : String(error),
      ms: Math.round(performance.now() - began),
      calls: calls.slice(start)
    };
  }
}

const HOLDER_EVENTS = ["PackPurchased", "PrizeClaimed", "PrizeReclaimed", "ProceedsClaimed", "FeeClaimed", "Refunded"] as const;
const HOLDER_TOPICS = HOLDER_EVENTS.map(name => toEventSelector(getAbiItem({ abi: raffleAbi, name })));
/** What-if filter: the six events history() keeps, with the account as their second indexed topic. */
const holderTopics = (account: Address) => [HOLDER_TOPICS, null, pad(account.toLowerCase() as Hex)];

function holderOf(log: RpcLog): Address | null {
  try {
    const event = decodeEventLog({ abi: raffleAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
    switch (event.eventName) {
      case "PackPurchased":
        return event.args.buyer;
      case "PrizeClaimed":
        return event.args.winner;
      case "PrizeReclaimed":
        return event.args.seller;
      case "ProceedsClaimed":
        return event.args.seller;
      case "FeeClaimed":
        return event.args.treasury;
      case "Refunded":
        return event.args.buyer;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);
function median(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Request and byte counts for one measured read. `pinned` separates checked-block reads from other block reads (header checks, window starts). */
function summarize(calls: readonly Call[], account: Address, pinned?: bigint) {
  const requests: Record<string, number> = {},
    bytes: Record<string, number> = {};
  let logsReturned = 0,
    accountLogs = 0,
    otherHolderLogs = 0,
    otherEventLogs = 0,
    blockReadsAtPinned = 0,
    blockReadsElsewhere = 0;
  const eventBlocks = new Set<string>();
  for (const call of calls) {
    const key = `${call.node}:${call.method}`;
    requests[key] = (requests[key] ?? 0) + 1;
    bytes[key] = (bytes[key] ?? 0) + call.bytes;
    if (call.method === "eth_getBlockByNumber") {
      const tag = call.params[0];
      if (tag === "latest" || (pinned !== undefined && tag === numberToHex(pinned))) blockReadsAtPinned += 1;
      else blockReadsElsewhere += 1;
    }
    for (const log of call.logs ?? []) {
      logsReturned += 1;
      eventBlocks.add(log.blockNumber);
      const holder = holderOf(log);
      if (holder === null) otherEventLogs += 1;
      else if (sameAddress(holder, account)) accountLogs += 1;
      else otherHolderLogs += 1;
    }
  }
  const getLogs = calls.filter(call => call.method === "eth_getLogs");
  return {
    totalRequests: calls.length,
    totalBytes: total(calls.map(call => call.bytes)),
    requests,
    bytes,
    getLogs: getLogs.length,
    refusedGetLogs: getLogs.filter(call => call.refused).length,
    getLogsBytes: total(getLogs.map(call => call.bytes)),
    logsReturned,
    accountLogs,
    otherHolderLogs,
    otherEventLogs,
    distinctEventBlocks: eventBlocks.size,
    blockReadsAtPinned,
    blockReadsElsewhere
  };
}
type Summary = ReturnType<typeof summarize>;
function sumSummaries(items: readonly Summary[]) {
  const keys = [
    "totalRequests",
    "totalBytes",
    "getLogs",
    "refusedGetLogs",
    "getLogsBytes",
    "logsReturned",
    "accountLogs",
    "otherHolderLogs",
    "otherEventLogs",
    "blockReadsAtPinned",
    "blockReadsElsewhere"
  ] as const;
  const requests: Record<string, number> = {};
  for (const item of items) for (const [key, value] of Object.entries(item.requests)) requests[key] = (requests[key] ?? 0) + value;
  return { ...Object.fromEntries(keys.map(key => [key, total(items.map(item => item[key]))])), requests };
}

/** The distinct eth_getLogs ranges of a measured read, in order (a refused read and its full-history retry share one range). */
function windowsOf(calls: readonly Call[]) {
  const seen = new Map<string, { fromBlock: bigint; toBlock: bigint }>();
  for (const call of calls) {
    if (call.method !== "eth_getLogs") continue;
    const filter = call.params[0] as { fromBlock: Hex; toBlock: Hex };
    seen.set(`${filter.fromBlock}-${filter.toBlock}`, { fromBlock: BigInt(filter.fromBlock), toBlock: BigInt(filter.toBlock) });
  }
  return [...seen.values()];
}

/** What-if only, not app code: the same ten history pages, with pages 2-10 read at once after the first. */
async function parallelHistoryLoad(
  service: Pick<RaffleService, "history">,
  account: Address,
  from: HistoryContinuation | null,
  deploymentBlock: bigint
) {
  const first = await service.history({ account, toBlock: from?.cursor, block: from?.block });
  const ends: bigint[] = [];
  let end = first.nextCursor;
  while (end !== null && ends.length < 9) {
    ends.push(end);
    const start = end - (WINDOW - 1n) > deploymentBlock ? end - (WINDOW - 1n) : deploymentBlock;
    end = start > deploymentBlock ? start - 1n : null;
  }
  const pages = await Promise.all(ends.map(toBlock => service.history({ account, toBlock, block: first.block })));
  return { items: [first, ...pages].flatMap(page => page.items), continuation: end === null ? null : { cursor: end, block: first.block } };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------------

const results: Record<string, unknown> = {};
function command(text: string) {
  try {
    return execSync(text, { encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
}
function save() {
  mkdirSync(dirname(OUT), { recursive: true });
  const previous = existsSync(OUT) ? (JSON.parse(readFileSync(OUT, "utf8")) as Record<string, unknown>) : {};
  const meta = {
    group: "G2-log-scans",
    revision: command("git rev-parse --short HEAD"),
    savedAt: new Date().toISOString(),
    node: process.version,
    viem: (JSON.parse(readFileSync(new URL("../../node_modules/viem/package.json", import.meta.url), "utf8")) as { version: string })
      .version,
    anvil: command("anvil --version").split("\n")[0],
    cpus: cpus().length,
    notes: [
      "Request counts are per HTTP request seen by the JSON-RPC server, after viem's in-flight dedupe; bytes are uncompressed response bodies.",
      `Wall times use ${LATENCY_MS} ms injected per request at the server, median of ${RUNS} runs; other agents ran tests on this machine at the same time, so wall times are indicative and counts are the stable result.`,
      "Anvil block objects carry 0-2 transaction hashes, so Anvil header bytes understate public-chain headers; the fake-node lane uses 200-hash headers."
    ]
  };
  writeFileSync(
    OUT,
    `${JSON.stringify({ ...previous, ...results, meta }, (_, value) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`
  );
}
if (PERF) afterAll(save);

// ---------------------------------------------------------------------------------------------------------------------------
// Anvil lane
// ---------------------------------------------------------------------------------------------------------------------------

type Tx = { from: Address; to: Address; data: Hex; gas?: bigint };
const RAFFLES = ["A", "B", "C", "D", "E", "F", "G", "R0", "R10", "R25"] as const;
type RaffleName = (typeof RAFFLES)[number];
/** Purchase clusters: 200 purchases in consecutive blocks whose newest block is `depth` blocks below the final head. */
const CLUSTERS: readonly { raffle: RaffleName; depth: bigint }[] = [
  { raffle: "E", depth: 480_000n },
  { raffle: "D", depth: 300_000n },
  { raffle: "C", depth: 100_000n },
  { raffle: "B", depth: 20_000n },
  { raffle: "A", depth: 0n }
];
const CLUSTER_SIZE = 200;
const BUYERS = 25;
const RANGE = 500_000n;

function seeder(chain: LocalChain) {
  const nonces = new Map<string, number>();
  async function nonce(from: Address) {
    const key = from.toLowerCase();
    const next = nonces.get(key) ?? Number(BigInt((await chain.rpc("eth_getTransactionCount", [from, "pending"])) as Hex));
    nonces.set(key, next + 1);
    return next;
  }
  const request = async (tx: Tx) => ({
    from: tx.from,
    to: tx.to,
    data: tx.data,
    gas: numberToHex(tx.gas ?? 1_000_000n),
    nonce: numberToHex(await nonce(tx.from))
  });
  async function batch(requests: readonly { method: string; params: readonly unknown[] }[]) {
    const response = await fetch(chain.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requests.map((item, id) => ({ jsonrpc: "2.0", id, ...item })))
    });
    const answers = (await response.json()) as { id: number; result?: unknown; error?: { message: string } }[];
    const ordered: unknown[] = new Array(requests.length);
    for (const answer of answers) {
      if (answer.error) throw new Error(answer.error.message);
      ordered[answer.id] = answer.result;
    }
    return ordered;
  }
  const head = async () => BigInt((await chain.rpc("eth_blockNumber")) as Hex);
  /** Sends `txs` (automine is off), mines exactly one block 12 s after the last and checks every receipt landed in it. */
  async function mineBlock(txs: readonly Tx[]) {
    const hashes: unknown[] = [];
    for (let start = 0; start < txs.length; start += 250) {
      const chunk = [];
      for (const tx of txs.slice(start, start + 250)) chunk.push(await request(tx));
      hashes.push(...(await batch(chunk.map(tx => ({ method: "eth_sendTransaction", params: [tx] })))));
    }
    await chain.rpc("anvil_mine", ["0x1", "0xc"]);
    const number = await head();
    for (let start = 0; start < hashes.length; start += 500) {
      const receipts = (await batch(
        hashes.slice(start, start + 500).map(hash => ({ method: "eth_getTransactionReceipt", params: [hash] }))
      )) as ({ status: Hex; blockNumber: Hex } | null)[];
      for (const receipt of receipts)
        if (receipt?.status !== "0x1" || BigInt(receipt.blockNumber) !== number)
          throw new Error(`Seed transaction failed in block ${number}.`);
    }
    return number;
  }
  /** Mines empty blocks, 12 s apart, until the head is `block`. */
  async function mineTo(block: bigint) {
    const now = await head();
    if (now > block) throw new Error(`Seed schedule overlap: head ${now} is past ${block}.`);
    if (now < block) await chain.rpc("anvil_mine", [numberToHex(block - now), "0xc"]);
  }
  return { head, mineBlock, mineTo };
}

async function seedChain(chain: LocalChain) {
  const began = performance.now();
  const { head, mineBlock, mineTo } = seeder(chain);
  await chain.rpc("evm_setAutomine", [false]);
  await chain.rpc("anvil_autoImpersonateAccount", [true]);
  await chain.rpc("evm_setBlockGasLimit", [numberToHex(3_000_000_000n)]);
  const generated = (base: number, count: number) =>
    Array.from({ length: count }, (_, index) => getAddress(pad(numberToHex(base + index), { size: 20 })));
  const target = chain.buyer;
  const others = [chain.stranger, ...generated(0xb0b000, BUYERS - 2)];
  const denseBuyers = generated(0xd0d000, 5);
  for (const account of [...others.slice(1), ...denseBuyers]) await chain.rpc("anvil_setBalance", [account, numberToHex(10n ** 22n)]);

  const firstId = await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "nextId" });
  const ids = Object.fromEntries(RAFFLES.map((name, index) => [name, firstId + BigInt(index)])) as Record<RaffleName, bigint>;
  const digest = keccak256(toBytes("g2-log-scans"));
  const commits = await Promise.all(
    RAFFLES.map(name =>
      chain.client.readContract({
        address: chain.raffle.address,
        abi: raffleAbi,
        functionName: "hashCommitment",
        args: [digest, chain.nft.address, ids[name], digest, digest, digest]
      })
    )
  );
  const salesEnd = (await chain.client.getBlock()).timestamp + 179n * 86_400n;
  const packs = STANDARD_MEMBERSHIP_TIERS.map((name, index) => ({
    name,
    priceUsdc: 25_000_000n + BigInt(index) * 5_000_000n,
    bonusEntries: 3 + index,
    maxSupply: 1_000_000
  }));
  const raffle = (from: Address, data: Hex, gas?: bigint): Tx => ({ from, to: chain.raffle.address, data, gas });

  await mineBlock([
    ...[target, ...others, ...denseBuyers].map(account => ({
      from: chain.operator,
      to: chain.usdc.address,
      data: encodeFunctionData({ abi: chain.usdc.abi, functionName: "mint", args: [account, 10n ** 12n] })
    })),
    ...RAFFLES.map(name => ({
      from: chain.operator,
      to: chain.nft.address,
      data: encodeFunctionData({ abi: chain.nft.abi, functionName: "mint", args: [chain.seller, ids[name]] })
    }))
  ]);
  await mineBlock([
    ...[target, ...others, ...denseBuyers].map(account => ({
      from: account,
      to: chain.usdc.address,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [chain.raffle.address, maxUint256] })
    })),
    ...RAFFLES.map(name => ({
      from: chain.seller,
      to: chain.nft.address,
      data: encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [chain.raffle.address, ids[name]] })
    }))
  ]);
  await mineBlock(
    RAFFLES.map((name, index) =>
      raffle(
        chain.seller,
        encodeFunctionData({
          abi: raffleAbi,
          functionName: "createRaffle",
          args: [chain.nft.address, ids[name], salesEnd, digest, commits[index], `G2 ${name}`, packs]
        }),
        3_000_000n
      )
    )
  );
  await mineBlock(
    RAFFLES.map(name => raffle(chain.seller, encodeFunctionData({ abi: raffleAbi, functionName: "escrow", args: [ids[name]] })))
  );
  const reviews = await Promise.all(
    RAFFLES.map(name =>
      chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "draftReviewHash", args: [ids[name]] })
    )
  );
  await mineBlock(
    RAFFLES.map((name, index) =>
      raffle(chain.operator, encodeFunctionData({ abi: raffleAbi, functionName: "approveRaffle", args: [ids[name], reviews[index]] }))
    )
  );
  const policyHash = await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "openingPolicyHash" });
  await mineBlock(
    RAFFLES.map(name =>
      raffle(chain.seller, encodeFunctionData({ abi: raffleAbi, functionName: "openWithPolicy", args: [ids[name], policyHash] }))
    )
  );
  for (const name of RAFFLES) {
    const state = await chain.client.readContract({
      address: chain.raffle.address,
      abi: raffleAbi,
      functionName: "getRaffle",
      args: [ids[name]]
    });
    if (state.phase !== 1) throw new Error(`Raffle ${name} did not open.`);
  }
  const setupHead = await head();

  // The final head sits 499,999 blocks after the deployment block, so account history spans exactly 500,000 blocks (25 loads).
  const H = chain.manifest.deploymentBlock + RANGE - 1n;
  const schedule = new Map<bigint, Tx[]>();
  const add = (block: bigint, tx: Tx) => schedule.set(block, [...(schedule.get(block) ?? []), tx]);
  const buy = (from: Address, id: bigint, index: number, gas = 400_000n) =>
    raffle(
      from,
      encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [id, index % 5, 1 + (index % 3), PUBLISHED_TERMS_HASH] }),
      gas
    );
  const reveal = (id: bigint) =>
    raffle(chain.seller, encodeFunctionData({ abi: raffleAbi, functionName: "reveal", args: [id, digest, digest, digest] }));
  // Each buyer makes 8 of a cluster's 200 purchases; the target account makes every 25th, including the cluster's newest.
  for (const cluster of CLUSTERS) {
    for (let index = 0; index < CLUSTER_SIZE; index++)
      add(
        H - cluster.depth - BigInt(CLUSTER_SIZE - 1) + BigInt(index),
        buy(index % BUYERS === BUYERS - 1 ? target : others[index % BUYERS], ids[cluster.raffle], index)
      );
  }
  // Raffle F: ten purchases by other buyers, the newest 25,000 blocks back, for Sales and payouts.
  for (let index = 0; index < 10; index++) add(H - 25_009n + BigInt(index), buy(others[index], ids.F, index));
  add(H - 25_000n, reveal(ids.R25));
  add(H - 10_000n, reveal(ids.R10));
  add(H, reveal(ids.R0));
  const first = H - CLUSTERS[0].depth - BigInt(CLUSTER_SIZE - 1);
  if (setupHead >= first) throw new Error("Seed setup overlaps the first purchase cluster.");
  for (const [block, txs] of [...schedule.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    await mineTo(block - 1n);
    if ((await mineBlock(txs)) !== block) throw new Error(`Seed block ${block} landed elsewhere.`);
  }
  if ((await head()) !== H) throw new Error("Seed head mismatch.");
  const block = await chain.client.getBlock({ blockNumber: H });
  const headRef: BlockRef = { number: H, hash: block.hash, timestamp: block.timestamp };
  return {
    target,
    others,
    denseBuyers,
    ids,
    H,
    headRef,
    setupHead,
    seed: {
      deploymentBlock: chain.manifest.deploymentBlock,
      head: H,
      rangeBlocks: H - chain.manifest.deploymentBlock + 1n,
      setupHead,
      purchases: CLUSTERS.length * CLUSTER_SIZE + 10,
      buyers: BUYERS,
      targetPurchases: CLUSTERS.length * (CLUSTER_SIZE / BUYERS),
      clusters: CLUSTERS.map(cluster => ({
        raffle: cluster.raffle,
        id: ids[cluster.raffle],
        newestDepth: cluster.depth,
        oldestDepth: cluster.depth + BigInt(CLUSTER_SIZE - 1),
        purchases: CLUSTER_SIZE,
        targetPurchases: CLUSTER_SIZE / BUYERS
      })),
      activityRaffleF: { id: ids.F, purchases: 10, newestDepth: 25_000n },
      reveals: { R0: { id: ids.R0, depth: 0n }, R10: { id: ids.R10, depth: 10_000n }, R25: { id: ids.R25, depth: 25_000n } },
      seedSeconds: Math.round((performance.now() - began) / 1000)
    }
  };
}
type Seeded = Awaited<ReturnType<typeof seedChain>>;

describe.runIf(CHAIN)("G2 log scans on an isolated Anvil chain (500,000 blocks, 1,010 purchases)", () => {
  let chain: LocalChain;
  let seeded: Seeded;
  let rpc: Proxy, configured: Proxy, archive: Proxy;
  const calls: Call[] = [];
  const anvil: Record<string, unknown> = {};
  results.anvil = anvil;

  const plainService = () => createRaffleService(createPublicClient({ transport: browserReadTransport(rpc.url, null) }), chain.manifest);
  /** A browser client whose configured RPC refuses logs from below `below`, with the full-history RPC behind it. */
  function prunedService(kind: Refusal, below: bigint) {
    configured.state.refusal = kind;
    configured.state.refuseLogsBelow = below;
    const history: FullHistory = { rpc: archive.url, refusal: (kind === "sepolia" ? NETWORKS[11155111] : NETWORKS[1]).history!.refusal };
    return createRaffleService(createPublicClient({ transport: browserReadTransport(configured.url, history) }), chain.manifest);
  }
  const setLatency = (ms: number) => {
    for (const proxy of [rpc, configured, archive]) proxy.state.latencyMs = ms;
  };
  const depthOf = (block: bigint) => Number(seeded.H - block);

  async function walk(service: RaffleService, head: bigint) {
    const loads: Record<string, unknown>[] = [],
      starts: (HistoryContinuation | null)[] = [],
      summaries: Summary[] = [];
    const windowsPerLoad: { fromBlock: bigint; toBlock: bigint }[][] = [];
    const itemsByLoad: { load: number; raffleIds: bigint[] }[] = [],
      itemKeys: string[] = [];
    let from: HistoryContinuation | null = null;
    for (let load = 1; load <= 40; load++) {
      starts.push(from);
      const run = await measured(calls, () => readHistoryPages(service, seeded.target, from));
      const summary = summarize(run.calls, seeded.target, head),
        windows = windowsOf(run.calls),
        items = run.value?.items ?? [];
      summaries.push(summary);
      windowsPerLoad.push(windows);
      itemKeys.push(...items.map(item => logKey(item.transactionHash, item.logIndex)));
      itemsByLoad.push({ load, raffleIds: [...new Set(items.map(item => item.raffleId))] });
      loads.push({
        load,
        ms: run.ms,
        error: run.error,
        windows: windows.length,
        fromDepth: windows.length ? depthOf(windows[windows.length - 1].fromBlock) : null,
        toDepth: windows.length ? depthOf(windows[0].toBlock) : null,
        items: items.length,
        itemRaffleIds: itemsByLoad[itemsByLoad.length - 1].raffleIds,
        ...summary
      });
      if (!run.value || run.value.continuation === null) break;
      from = run.value.continuation;
    }
    const reach = Object.fromEntries(
      CLUSTERS.map(cluster => [
        cluster.depth.toString(),
        itemsByLoad.find(entry => entry.raffleIds.includes(seeded.ids[cluster.raffle]))?.load ?? null
      ])
    );
    const expected = Object.fromEntries(
      CLUSTERS.map(cluster => [cluster.depth.toString(), Number((cluster.depth + LOAD_BLOCKS) / LOAD_BLOCKS)])
    );
    return {
      result: {
        loads,
        reach,
        expected,
        totals: { loads: loads.length, ms: total(loads.map(load => load.ms as number)), ...sumSummaries(summaries) }
      },
      starts,
      windowsPerLoad,
      itemKeys
    };
  }

  /** The topic-filtered eth_getLogs a fixed history() would send, over the same windows, through `client`. */
  async function topicFilterWhatIf(
    client: PublicClient,
    windowsPerLoad: readonly { fromBlock: bigint; toBlock: bigint }[][],
    head: bigint
  ) {
    const perLoad: Record<string, unknown>[] = [],
      summaries: Summary[] = [],
      keys: string[] = [];
    for (const [index, windows] of windowsPerLoad.entries()) {
      const run = await measured(calls, async () => {
        for (const window of windows)
          await client.request({
            method: "eth_getLogs",
            params: [
              {
                address: chain.manifest.address,
                fromBlock: numberToHex(window.fromBlock),
                toBlock: numberToHex(window.toBlock),
                topics: holderTopics(seeded.target)
              }
            ]
          });
      });
      if (run.error) throw new Error(run.error);
      const summary = summarize(run.calls, seeded.target, head);
      summaries.push(summary);
      perLoad.push({ load: index + 1, ...summary });
      for (const call of run.calls) for (const log of call.logs ?? []) keys.push(logKey(log.transactionHash, log.logIndex));
    }
    return { perLoad, totals: sumSummaries(summaries), keys };
  }

  async function activity(service: RaffleService, id: bigint) {
    const loads: Record<string, unknown>[] = [],
      summaries: Summary[] = [];
    let cursor: bigint | undefined, block: BlockRef | undefined;
    for (let load = 1; load <= 40; load++) {
      const run = await measured(calls, () => service.listRaffleActivity({ id, cursor, block }));
      const summary = summarize(run.calls, zeroAddress, seeded.H),
        items = run.value?.items ?? [];
      summaries.push(summary);
      loads.push({
        load,
        ms: run.ms,
        error: run.error,
        windows: windowsOf(run.calls).length,
        items: items.length,
        newestItemDepth: items.length ? depthOf(items[0].blockNumber) : null,
        nextCursorDepth: run.value?.nextCursor == null ? null : depthOf(run.value.nextCursor),
        ...summary
      });
      if (!run.value || items.length > 0 || run.value.nextCursor === null) break;
      cursor = run.value.nextCursor;
      block = run.value.block;
    }
    return { loadsToFirstItem: loads.length, loads, totals: sumSummaries(summaries) };
  }

  beforeAll(async () => {
    chain = await localChain();
    seeded = await seedChain(chain);
    anvil.seed = seeded.seed;
    rpc = await countingProxy("rpc", chain.url, calls);
    configured = await countingProxy("configured", chain.url, calls);
    archive = await countingProxy("archive", chain.url, calls);
  }, 900_000);
  afterAll(async () => {
    await Promise.all([rpc, configured, archive].filter(Boolean).map(proxy => proxy.close()));
    chain?.close();
  });

  const walks: { sepoliaStarts: (HistoryContinuation | null)[] } = { sepoliaStarts: [] };
  it("walks account history from the head to the deployment block: plain RPC, Sepolia and mainnet retention", async () => {
    calls.length = 0;
    const plain = await walk(plainService(), seeded.H);
    expect(plain.result.loads.length).toBe(25);
    expect(plain.result.reach).toEqual(plain.result.expected);

    const sepolia = await walk(prunedService("sepolia", seeded.H - 25_000n), seeded.H);
    const mainnet = await walk(prunedService("mainnet", seeded.H - 40_000n), seeded.H);
    const mainnetText = await walk(prunedService("mainnet-text", seeded.H - 40_000n), seeded.H);
    expect(sepolia.result.reach).toEqual(plain.result.expected);
    expect(mainnet.result.reach).toEqual(plain.result.expected);
    expect(mainnetText.result.reach).toEqual(plain.result.expected);

    const plainWhatIf = await topicFilterWhatIf(
      createPublicClient({ transport: browserReadTransport(rpc.url, null) }),
      plain.windowsPerLoad,
      seeded.H
    );
    configured.state.refusal = "sepolia";
    configured.state.refuseLogsBelow = seeded.H - 25_000n;
    const sepoliaWhatIf = await topicFilterWhatIf(
      createPublicClient({
        transport: browserReadTransport(configured.url, { rpc: archive.url, refusal: NETWORKS[11155111].history!.refusal })
      }),
      plain.windowsPerLoad,
      seeded.H
    );
    const sameAsApp = (keys: readonly string[]) => [...keys].sort().join() === [...plain.itemKeys].sort().join();
    expect(sameAsApp(sepolia.itemKeys) && sameAsApp(mainnet.itemKeys) && sameAsApp(mainnetText.itemKeys)).toBe(true);
    expect(sameAsApp(plainWhatIf.keys) && sameAsApp(sepoliaWhatIf.keys)).toBe(true);
    const report = ({ keys: _keys, ...rest }: typeof plainWhatIf) => ({ ...rest, sameLogsAsAppItems: sameAsApp(_keys) });
    anvil.history = {
      plain: plain.result,
      sepoliaPruned: { retentionBlocks: 25_000, ...sepolia.result },
      mainnetPruned: { retentionBlocks: 40_000, refusal: "HTTP 403, JSON-RPC body", ...mainnet.result },
      mainnetPrunedText403: { retentionBlocks: 40_000, refusal: "HTTP 403, text/plain body", ...mainnetText.result },
      topicFilterWhatIf: {
        note: "Same 250 windows, eth_getLogs with topics [six holder events, any id, account]; not app code.",
        plain: report(plainWhatIf),
        sepoliaPruned: report(sepoliaWhatIf)
      }
    };
    walks.sepoliaStarts = sepolia.starts;
  }, 900_000);

  it(`times history loads at ${LATENCY_MS} ms per request`, async () => {
    calls.length = 0;
    setLatency(LATENCY_MS);
    const repeat = async (make: () => RaffleService, read: (service: RaffleService) => Promise<unknown>) => {
      const runs: { ms: number; requests: number; error: string | null }[] = [];
      for (let run = 0; run < RUNS; run++) {
        const service = make();
        const result = await measured(calls, () => read(service));
        runs.push({ ms: result.ms, requests: result.calls.length, error: result.error });
      }
      return { runs, medianMs: median(runs.map(run => run.ms)), requests: runs[0].requests };
    };
    const firstLoad = await repeat(plainService, service => readHistoryPages(service, seeded.target, null));
    const parallelWhatIf = await repeat(plainService, service =>
      parallelHistoryLoad(service, seeded.target, null, chain.manifest.deploymentBlock)
    );
    const sixthStart = walks.sepoliaStarts[5];
    const fallbackLoad6 = await repeat(
      () => prunedService("sepolia", seeded.H - 25_000n),
      service => readHistoryPages(service, seeded.target, sixthStart)
    );
    setLatency(0);
    const sequential = await readHistoryPages(plainService(), seeded.target, null);
    const parallel = await parallelHistoryLoad(plainService(), seeded.target, null, chain.manifest.deploymentBlock);
    const keys = (items: readonly { transactionHash: Hex; logIndex: number }[]) =>
      items.map(item => logKey(item.transactionHash, item.logIndex)).join();
    const sameResult = keys(sequential.items) === keys(parallel.items) && sequential.continuation?.cursor === parallel.continuation?.cursor;
    expect(sameResult).toBe(true);
    anvil.historyWallTime = {
      latencyMsPerRequest: LATENCY_MS,
      firstLoadFreshPage: firstLoad,
      sepoliaFallbackLoad6: {
        note: "Load 6 (100,000-119,999 blocks back) behind 25,000-block retention; window 1 holds cluster C's 200 event blocks.",
        ...fallbackLoad6
      },
      parallelPagesWhatIf: {
        note: "Page 1, then pages 2-10 at once with the same pinned block; not app code.",
        sameItemsAndContinuationAsApp: sameResult,
        ...parallelWhatIf
      }
    };
  }, 900_000);

  it("reads Sales and payouts for raffles whose last sale is 0, 25,000 and 100,000 blocks back", async () => {
    calls.length = 0;
    const depth0 = await activity(plainService(), seeded.ids.A);
    const depth25k = await activity(plainService(), seeded.ids.F);
    const depth100k = await activity(plainService(), seeded.ids.C);
    const depth100kSepolia = await activity(prunedService("sepolia", seeded.H - 25_000n), seeded.ids.C);
    expect([depth0.loadsToFirstItem, depth25k.loadsToFirstItem, depth100k.loadsToFirstItem]).toEqual([1, 2, 6]);
    anvil.sellerActivity = {
      packsPerRaffle: 5,
      lastSale0: depth0,
      lastSale25000: depth25k,
      lastSale100000: depth100k,
      lastSale100000SepoliaPruned: depth100kSepolia
    };
  }, 900_000);

  it("reads reveal time with Revealed 0, 10,000 and 25,000 blocks back", async () => {
    calls.length = 0;
    const read = async (id: bigint) => {
      const run = await measured(calls, () => plainService().readRevealTime({ id, block: seeded.headRef }));
      return {
        ok: run.error === null,
        error: run.error,
        ms: run.ms,
        windows: windowsOf(run.calls).length,
        ...summarize(run.calls, zeroAddress, seeded.H)
      };
    };
    const reveal0 = await read(seeded.ids.R0),
      reveal10k = await read(seeded.ids.R10),
      reveal25k = await read(seeded.ids.R25);
    expect([reveal0.ok, reveal10k.ok, reveal25k.ok]).toEqual([true, true, false]);
    anvil.revealTime = { revealed0: reveal0, revealed10000: reveal10k, revealed25000: reveal25k };
  }, 900_000);

  it("repeats the same reads at the next blocks, as polling does", async () => {
    calls.length = 0;
    const { mineTo } = seeder(chain);
    const rounds: Record<string, unknown>[] = [];
    for (const step of [1n, 2n]) {
      await mineTo(seeded.H + step);
      const latest = await chain.client.getBlock();
      const at: BlockRef = { number: latest.number, hash: latest.hash, timestamp: latest.timestamp };
      const reveal = await measured(calls, () => plainService().readRevealTime({ id: seeded.ids.R25, block: at }));
      const sales = await measured(calls, () => plainService().listRaffleActivity({ id: seeded.ids.C }));
      rounds.push({
        head: at.number,
        readRevealTime25000: { error: reveal.error, ...summarize(reveal.calls, zeroAddress, at.number) },
        listRaffleActivity100000: {
          items: sales.value?.items.length ?? null,
          nextCursor: sales.value?.nextCursor ?? null,
          error: sales.error,
          ...summarize(sales.calls, zeroAddress, at.number)
        }
      });
    }
    anvil.repeatAtNextBlocks = {
      note: "useRevealTime retries a failed read for each new snapshot block; SellerActivity reloads on each snapshot hash.",
      rounds
    };
  }, 900_000);

  it("loads history across a window with 5,001 other accounts' events, on the first load and on Try again", async () => {
    calls.length = 0;
    const { head, mineBlock, mineTo } = seeder(chain);
    await mineTo(seeded.H + 30_000n);
    const dense = seeded.ids.G;
    const buyDense = (from: Address, index: number): Tx => ({
      from,
      to: chain.raffle.address,
      gas: 300_000n,
      data: encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [dense, index % 5, 1, PUBLISHED_TERMS_HASH] })
    });
    const began = performance.now();
    const fullBlock = await mineBlock(
      Array.from({ length: 5_000 }, (_, index) => buyDense(seeded.denseBuyers[index % seeded.denseBuyers.length], index))
    );
    const extraBlock = await mineBlock([buyDense(seeded.denseBuyers[0], 5_000)]);
    const seedSeconds = Math.round((performance.now() - began) / 1000);
    await mineTo(extraBlock + 11_000n);
    const H2 = await head();
    const latest = await chain.client.getBlock({ blockNumber: H2 });
    const at: BlockRef = { number: H2, hash: latest.hash, timestamp: latest.timestamp };

    const service = plainService();
    const attempt = async () => {
      const run = await measured(calls, () => readHistoryPages(service, seeded.target, null));
      return { error: run.error, ms: run.ms, windowsRead: windowsOf(run.calls).length, ...summarize(run.calls, seeded.target, H2) };
    };
    const firstAttempt = await attempt(),
      tryAgain = await attempt();
    const exactly5000 = await measured(calls, () => service.history({ account: seeded.target, toBlock: fullBlock, block: at }));
    const failing = windowsOf(calls.filter(call => call.method === "eth_getLogs" && (call.logs?.length ?? 0) > 5_000)).at(-1);
    const whatIf = failing
      ? await measured(calls, () =>
          createPublicClient({ transport: browserReadTransport(rpc.url, null) }).request({
            method: "eth_getLogs",
            params: [
              {
                address: chain.manifest.address,
                fromBlock: numberToHex(failing.fromBlock),
                toBlock: numberToHex(failing.toBlock),
                topics: holderTopics(seeded.target)
              }
            ]
          })
        )
      : null;
    expect(firstAttempt.error).toBeNull();
    expect(tryAgain.error).toBe(firstAttempt.error);
    expect(exactly5000.error).toBeNull();
    anvil.ceiling = {
      denseBlocks: {
        block5000Events: fullBlock,
        block1Event: extraBlock,
        depthFromHead: [Number(H2 - extraBlock), Number(H2 - fullBlock)],
        seedSeconds
      },
      head: H2,
      firstAttempt,
      tryAgain,
      window5000Events: {
        ok: exactly5000.error === null,
        items: exactly5000.value?.items.length ?? null,
        ms: exactly5000.ms,
        ...summarize(exactly5000.calls, seeded.target, H2)
      },
      topicFilterWhatIf:
        whatIf && failing ? { window: failing, ok: whatIf.error === null, ...summarize(whatIf.calls, seeded.target, H2) } : null
    };
  }, 900_000);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Fake-node lane: per-window cost of the pruned-history fallback
// ---------------------------------------------------------------------------------------------------------------------------

describe.runIf(PERF)("G2 pruned-history fallback on fake JSON-RPC nodes (200-hash headers)", () => {
  const LABX: Address = "0x1111111111111111111111111111111111111111";
  const USDC: Address = "0x2222222222222222222222222222222222222222";
  const BUYER: Address = "0x4444444444444444444444444444444444444444";
  const CODE: Hex = "0x600160005260206000f3";
  type Net = {
    name: Refusal;
    chainId: 1 | 11155111;
    deployment: bigint;
    head: bigint;
    retention: bigint;
    history: FullHistory;
    windowEnd: bigint;
  };
  const NETS: Net[] = [
    {
      name: "sepolia",
      chainId: 11155111,
      deployment: 11_865_781n,
      head: 11_942_999n,
      retention: 25_000n,
      history: NETWORKS[11155111].history!,
      windowEnd: 11_942_999n - 30_000n
    },
    {
      name: "mainnet",
      chainId: 1,
      deployment: 21_000_000n,
      head: 21_200_000n,
      retention: 40_000n,
      history: NETWORKS[1].history!,
      windowEnd: 21_200_000n - 50_000n
    },
    {
      name: "mainnet-text",
      chainId: 1,
      deployment: 21_000_000n,
      head: 21_200_000n,
      retention: 40_000n,
      history: NETWORKS[1].history!,
      windowEnd: 21_200_000n - 50_000n
    }
  ];
  const DISTINCT = [10, 100, 1_000];
  const ACCOUNT_LOGS = 5;

  type Filter = { address?: Hex; fromBlock: Hex; toBlock: Hex; topics?: readonly (Hex | readonly Hex[] | null)[] };
  type FakeLog = RpcLog & { transactionHash: Hex; transactionIndex: Hex; logIndex: Hex; removed: boolean };
  const calls: Call[] = [];
  const state: ServerState & { net: Net; logs: FakeLog[] } = { latencyMs: 0, net: NETS[0], logs: [] };
  const hashes = new Map<bigint, Hex>();
  const blockHash = (number: bigint) => {
    let value = hashes.get(number);
    if (!value) {
      value = keccak256(toBytes(`g2-block-${number}`));
      hashes.set(number, value);
    }
    return value;
  };
  const blockTime = (number: bigint) => 1_700_000_000n + number * 12n;
  const TX_HASHES = Array.from({ length: 200 }, (_, index) => keccak256(toBytes(`g2-tx-${index}`)));
  const ROOT = keccak256(toBytes("g2-root"));
  /** An eth_getBlockByNumber(n, false) answer shaped like a post-Cancun block with 200 transaction hashes and no withdrawals. */
  const header = (number: bigint) => ({
    baseFeePerGas: "0x3b9aca00",
    blobGasUsed: "0x20000",
    difficulty: "0x0",
    excessBlobGas: "0x0",
    extraData: "0x6265617665726275696c642e6f7267",
    gasLimit: "0x2255100",
    gasUsed: "0x1c9c380",
    hash: blockHash(number),
    logsBloom: `0x${"0f".repeat(256)}`,
    miner: `0x${"95".repeat(20)}`,
    mixHash: ROOT,
    nonce: "0x0000000000000000",
    number: numberToHex(number),
    parentBeaconBlockRoot: ROOT,
    parentHash: blockHash(number - 1n),
    receiptsRoot: ROOT,
    sha3Uncles: ROOT,
    size: "0x1a2b3",
    stateRoot: ROOT,
    timestamp: numberToHex(blockTime(number)),
    totalDifficulty: "0x0",
    transactions: TX_HASHES,
    transactionsRoot: ROOT,
    uncles: [],
    withdrawals: [],
    withdrawalsRoot: ROOT
  });
  const purchaseData = encodeAbiParameters(
    [{ type: "uint8" }, { type: "uint32" }, { type: "uint32" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }],
    [1, 2, 6, 50_000_000n, 2_500_000n, false]
  );
  const purchase = (block: bigint, buyer: Address, index: number): FakeLog => ({
    address: LABX,
    topics: encodeEventTopics({ abi: raffleAbi, eventName: "PackPurchased", args: { id: 7n, buyer } }) as Hex[],
    data: purchaseData,
    blockNumber: numberToHex(block),
    blockHash: blockHash(block),
    transactionHash: keccak256(toBytes(`g2-log-${block}-${index}`)),
    transactionIndex: "0x0",
    logIndex: "0x0",
    removed: false
  });
  /** One PackPurchased log in each of `distinct` evenly spaced blocks of the window ending at `end`; ACCOUNT_LOGS of them are the account's. */
  function windowLogs(end: bigint, distinct: number) {
    const start = end - (WINDOW - 1n),
      every = distinct / ACCOUNT_LOGS;
    return Array.from({ length: distinct }, (_, index) =>
      purchase(
        start + BigInt(Math.floor((index * Number(WINDOW)) / distinct)),
        index % every === 0 ? BUYER : getAddress(pad(numberToHex(0xa000 + index), { size: 20 })),
        index
      )
    );
  }
  const matches = (log: FakeLog, filter: Filter) =>
    BigInt(log.blockNumber) >= BigInt(filter.fromBlock) &&
    BigInt(log.blockNumber) <= BigInt(filter.toBlock) &&
    (filter.topics ?? []).every(
      (topic, index) =>
        topic === null ||
        (Array.isArray(topic)
          ? topic.some(item => item.toLowerCase() === log.topics[index]?.toLowerCase())
          : (topic as Hex).toLowerCase() === log.topics[index]?.toLowerCase())
    );
  const logsIn = (filter: Filter) => state.logs.filter(log => matches(log, filter));

  let configuredUrl = "",
    archiveUrl = "";
  const closers: (() => Promise<void>)[] = [];
  beforeAll(async () => {
    const configured = await rpcServer("configured", calls, state, async (method, params, id) => {
      switch (method) {
        case "eth_chainId":
          return reply(id, numberToHex(state.net.chainId));
        case "eth_getBlockByNumber":
          return reply(id, header(params[0] === "latest" ? state.net.head : BigInt(params[0] as Hex)));
        case "eth_getCode":
          return reply(id, CODE);
        case "eth_call": {
          const { functionName } = decodeFunctionData({ abi: raffleAbi, data: (params[0] as { data: Hex }).data });
          if (functionName === "contractVersion") return reply(id, encodeFunctionResult({ abi: raffleAbi, functionName, result: 3n }));
          if (functionName === "usdc") return reply(id, encodeFunctionResult({ abi: raffleAbi, functionName, result: USDC }));
          throw new Error(`unexpected call ${functionName}`);
        }
        case "eth_getLogs": {
          const filter = params[0] as Filter;
          return BigInt(filter.fromBlock) < state.net.head - state.net.retention ? refusal(state.net.name, id) : reply(id, logsIn(filter));
        }
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });
    const archive = await rpcServer("archive", calls, state, async (method, params, id) =>
      method === "eth_getLogs" ? reply(id, logsIn(params[0] as Filter)) : { status: 403, text: "Forbidden" }
    );
    configuredUrl = configured.url;
    archiveUrl = archive.url;
    closers.push(configured.close, archive.close);
  });
  afterAll(async () => {
    await Promise.all(closers.map(close => close()));
  });

  const manifest = (net: Net): DeploymentManifest => ({
    ...fixtureTrust,
    chainId: net.chainId,
    address: LABX,
    runtimeCodeHash: keccak256(CODE),
    version: 3,
    deploymentBlock: net.deployment,
    usdc: USDC
  });
  const browserClient = (net: Net) =>
    createPublicClient({ transport: browserReadTransport(configuredUrl, { rpc: archiveUrl, refusal: net.history.refusal }) });
  /** A reader whose deployment check already ran, so a measurement holds only the history read. */
  async function warmReader(net: Net) {
    const reader = createReader(browserClient(net), manifest(net));
    await reader.checkedBlock();
    return reader;
  }
  function fallbackRecord(net: Net, distinct: number, run: Measured<unknown>, items: number | null) {
    const summary = summarize(run.calls, BUYER, net.head);
    const headerCalls = run.calls.filter(
      call => call.method === "eth_getBlockByNumber" && call.params[0] !== numberToHex(net.head) && call.params[0] !== "latest"
    );
    return {
      network: net.name,
      retentionBlocks: Number(net.retention),
      eventBlocksOnChain: distinct,
      accountLogsOnChain: ACCOUNT_LOGS,
      items,
      error: run.error,
      ms: run.ms,
      configuredGetLogs: run.calls.filter(call => call.node === "configured" && call.method === "eth_getLogs").length,
      archiveGetLogs: run.calls.filter(call => call.node === "archive" && call.method === "eth_getLogs").length,
      headerReads: headerCalls.length,
      headerBytes: total(headerCalls.map(call => call.bytes)),
      bytesPerHeader: headerCalls[0]?.bytes ?? null,
      archiveLogBytes: total(run.calls.filter(call => call.node === "archive").map(call => call.bytes)),
      sequentialHeaderRounds: Math.ceil(headerCalls.length / HEADER_READS),
      ...summary
    };
  }
  const fake: Record<string, unknown> = {};
  results.fakeNodes = fake;

  it("counts full-history log reads and header checks per 2,000-block window for 10, 100 and 1,000 event blocks", async () => {
    calls.length = 0;
    state.latencyMs = 0;
    const perWindow: Record<string, unknown>[] = [],
      whatIf: Record<string, unknown>[] = [];
    for (const net of NETS) {
      state.net = net;
      for (const distinct of DISTINCT) {
        state.logs = windowLogs(net.windowEnd, distinct);
        const reader = await warmReader(net);
        const run = await measured(calls, () => reader.history({ account: BUYER, toBlock: net.windowEnd }));
        const record = fallbackRecord(net, distinct, run, (run.value as { items: unknown[] } | null)?.items.length ?? null);
        expect(record.headerReads).toBe(ACCOUNT_LOGS);
        expect(record.items).toBe(ACCOUNT_LOGS);
        perWindow.push(record);
        const filtered = await measured(calls, () =>
          browserClient(net).request({
            method: "eth_getLogs",
            params: [
              {
                address: LABX,
                fromBlock: numberToHex(net.windowEnd - (WINDOW - 1n)),
                toBlock: numberToHex(net.windowEnd),
                topics: holderTopics(BUYER)
              }
            ]
          })
        );
        whatIf.push(fallbackRecord(net, distinct, filtered, (filtered.value as unknown[] | null)?.length ?? null));
      }
    }
    fake.perWindow = perWindow;
    fake.topicFilterWhatIf = {
      note: "Same window, eth_getLogs with topics [six holder events, any id, account] through browserReadTransport; not app code.",
      perWindow: whatIf
    };
  }, 900_000);

  it(`times one fallback window at ${LATENCY_MS} ms per request`, async () => {
    calls.length = 0;
    const timed: Record<string, unknown>[] = [];
    for (const [net, distinct] of [
      [NETS[0], 10],
      [NETS[0], 100],
      [NETS[0], 1_000],
      [NETS[1], 10],
      [NETS[1], 100],
      [NETS[2], 10]
    ] as const) {
      state.net = net;
      state.logs = windowLogs(net.windowEnd, distinct);
      const runs: number[] = [];
      let requests = 0;
      for (let run = 0; run < RUNS; run++) {
        state.latencyMs = 0;
        const reader = await warmReader(net);
        state.latencyMs = LATENCY_MS;
        const result = await measured(calls, () => reader.history({ account: BUYER, toBlock: net.windowEnd }));
        if (result.error) throw new Error(result.error);
        runs.push(result.ms);
        requests = result.calls.length;
      }
      timed.push({
        network: net.name,
        distinctEventBlocks: distinct,
        latencyMsPerRequest: LATENCY_MS,
        runsMs: runs,
        medianMs: median(runs),
        requests,
        sequentialHeaderRounds: Math.ceil(distinct / HEADER_READS)
      });
    }
    state.latencyMs = 0;
    fake.wallTime = timed;
  }, 900_000);

  it("counts one ten-window history load entirely behind retention, 100 event blocks per window", async () => {
    calls.length = 0;
    state.latencyMs = 0;
    const loads: Record<string, unknown>[] = [];
    for (const net of NETS) {
      state.net = net;
      state.logs = Array.from({ length: 10 }, (_, index) => windowLogs(net.windowEnd - BigInt(index) * WINDOW, 100)).flat();
      const reader = await warmReader(net);
      const at: BlockRef = { number: net.head, hash: blockHash(net.head), timestamp: blockTime(net.head) };
      const run = await measured(calls, () => readHistoryPages({ history: reader.history }, BUYER, { cursor: net.windowEnd, block: at }));
      const record = fallbackRecord(net, 1_000, run, run.value?.items.length ?? null);
      expect(record.items).toBe(10 * ACCOUNT_LOGS);
      loads.push({
        ...record,
        windows: 10,
        note: "ms is at 0 ms injected latency, so it shows client-side waits such as viem's retry delay."
      });
    }
    fake.fullLoadBehindRetention = loads;
  }, 900_000);
});
