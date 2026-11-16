/**
 * App audit performance harness, group G1: browser snapshot reads. Opt-in only, never part of the default suite.
 *
 *   cd web && RUN_APP_AUDIT_PERF=1 RUN_CHAIN_INTEGRATION=1 npx vitest run test/app-audit/perf-G1-snapshot-reads.test.ts
 *
 * The chain lane seeds a local Anvil chain with N five-tier raffles and drives the real browser read path
 * (createRaffleService over viem's http transport, configured as lib/chain/browser.ts configures it) through a fetch
 * wrapper that records every JSON-RPC request: method, decoded contract function, response bytes and start/end time,
 * with optional injected latency, an optional HTTP/1.1-style cap of six connections and optional padding of block
 * objects to 200 transaction hashes. The bundle lane reads the existing web/.next build output; it never builds.
 * Raw measurements are written as JSON to APP_AUDIT_PERF_OUT (default below).
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPublicClient,
  decodeFunctionData,
  erc20Abi,
  erc721Abi,
  getAddress,
  http,
  keccak256,
  maxUint256,
  stringToHex,
  toHex,
  type Abi,
  type Address,
  type Hex
} from "viem";
import { localChain, type LocalChain } from "../fixtures/local-chain";
import { raffleAbi } from "../../lib/chain/abi";
import { createReader } from "../../lib/chain/reader";
import { createRaffleService } from "../../lib/chain/service";
import { scanSellerPortfolio } from "../../lib/chain/seller-portfolio";
import type { RaffleService } from "../../lib/chain/ports";
import type { RaffleSnapshot } from "../../lib/chain/types";
import { STANDARD_MEMBERSHIP_TIERS } from "../../lib/membership-tiers";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";

const PERF = process.env.RUN_APP_AUDIT_PERF === "1";
const CHAIN_LANE = PERF && process.env.RUN_CHAIN_INTEGRATION === "1";
const OUT =
  process.env.APP_AUDIT_PERF_OUT ??
  "/tmp/claude-1000/-home-tx-projects-labx/71e36210-3e2d-477d-ac03-bb642920a59c/scratchpad/app-audit/perf/G1-snapshot-reads.json";
const BASELINE_BUILD_LOG =
  process.env.APP_AUDIT_BUILD_LOG ??
  "/tmp/claude-1000/-home-tx-projects-labx/71e36210-3e2d-477d-ac03-bb642920a59c/scratchpad/baseline/next-build.log";

/** Raffle counts to seed; APP_AUDIT_G1_SIZES (for example "50") narrows a rerun. */
const SIZES: readonly number[] = process.env.APP_AUDIT_G1_SIZES ? process.env.APP_AUDIT_G1_SIZES.split(",").map(Number) : [10, 50, 200];
const LATENCY_MS = 100;
const REPS = 3;
const PAD_TXS = 200;
const POLL_TICKS = 40;
const HTTP1_CONNECTIONS = 6;
const PACKS = STANDARD_MEMBERSHIP_TIERS.length;

const results: Record<string, unknown> = {
  group: "G1-snapshot-reads",
  startedAt: new Date().toISOString(),
  notes: [
    "Request counts come from a fetch wrapper under viem's http transport, so viem's in-flight dedupe of eth_getBlockByNumber-by-number, eth_getCode-at-block and eth_chainId is already applied.",
    "Clients match lib/chain/browser.ts: createPublicClient without a chain, http(rpc, { timeout: 15000, retryCount: 1 }), no batch, no multicall. The batch experiment adds only { batch: true }.",
    "Wall times are medians of 3 runs on a shared machine while other agents were running tests concurrently; treat them as indicative. Counts are deterministic unless a scenario runs flows concurrently (dedupe and cache races), where min/median/max are given.",
    "responseBytes are JSON-RPC response bodies as Anvil sent them (no HTTP headers, no compression). Anvil blocks hold one transaction; padded200 pads every block object to 200 transaction hashes as a mainnet-like block.",
    "rounds = longest chain of non-overlapping requests under 100 ms injected latency per request, i.e. sequential round trips on the critical path."
  ],
  checks: [] as unknown[],
  perN: {} as Record<string, unknown>
};

function writeResults() {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(
    OUT,
    JSON.stringify(
      { ...results, finishedAt: new Date().toISOString() },
      (_key, value) => (typeof value === "bigint" ? value.toString() : value),
      2
    )
  );
}
afterAll(() => {
  if (PERF) writeResults();
});

function check(name: string, actual: number, expected: number) {
  (results.checks as unknown[]).push({ name, actual, expected, pass: actual === expected });
  expect.soft(actual, name).toBe(expected);
}

// ---------------------------------------------------------------------------------------------------------------------
// Counting transport

type RpcCall = { id?: number; method: string; params?: unknown[] };
type RpcResponse = { id?: number; result?: unknown; error?: unknown };
type Rec = { method: string; call: string | null; key: string; bytes: number; sent: number; post: number; start: number; end: number };
type Variant = { latencyMs: number; padTxs: number; maxConcurrent: number };
const BASE: Variant = { latencyMs: 0, padTxs: 0, maxConcurrent: 0 };
const realFetch = globalThis.fetch.bind(globalThis);
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const PADDING = Array.from({ length: PAD_TXS }, (_, index) => keccak256(toHex(`labx-perf-pad-${index}`)));

function createRecorder(targets: Map<string, { name: string; abi: Abi }>) {
  let config: Variant = BASE;
  let records: Rec[] = [];
  let posts = 0,
    active = 0;
  const waiting: (() => void)[] = [];
  async function acquire() {
    if (config.maxConcurrent > 0 && active >= config.maxConcurrent) await new Promise<void>(done => waiting.push(done));
    else active += 1;
  }
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
  function label(call: RpcCall): string | null {
    if (call.method !== "eth_call") return null;
    const tx = (call.params?.[0] ?? {}) as { to?: string; data?: Hex; input?: Hex };
    const target = targets.get(String(tx.to).toLowerCase());
    const data = tx.data ?? tx.input;
    if (!target || !data) return "other.call";
    try {
      return `${target.name}.${decodeFunctionData({ abi: target.abi, data }).functionName}`;
    } catch {
      return `${target.name}.unknown`;
    }
  }
  function pad(call: RpcCall | undefined, response: RpcResponse): RpcResponse {
    if (!call || (call.method !== "eth_getBlockByNumber" && call.method !== "eth_getBlockByHash")) return response;
    const block = response.result as { transactions?: unknown[] } | null | undefined;
    if (!block || !Array.isArray(block.transactions) || block.transactions.length >= config.padTxs) return response;
    return {
      ...response,
      result: { ...block, transactions: [...block.transactions, ...PADDING.slice(block.transactions.length, config.padTxs)] }
    };
  }
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const sentText = typeof init?.body === "string" ? init.body : "";
    const parsed = JSON.parse(sentText) as RpcCall | RpcCall[];
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    await acquire();
    const post = ++posts,
      start = performance.now();
    try {
      const upstream = await realFetch(input, init);
      let text = await upstream.text();
      let body = JSON.parse(text) as RpcResponse | RpcResponse[];
      if (config.padTxs > 0) {
        body = Array.isArray(body)
          ? body.map(item =>
              pad(
                calls.find(call => call.id === item.id),
                item
              )
            )
          : pad(calls[0], body);
        text = JSON.stringify(body);
      }
      if (config.latencyMs > 0) await sleep(config.latencyMs);
      const end = performance.now();
      for (const call of calls) {
        const bytes = Array.isArray(body)
          ? Buffer.byteLength(JSON.stringify(body.find(item => item.id === call.id) ?? null))
          : Buffer.byteLength(text);
        records.push({
          method: call.method,
          call: label(call),
          key: `${call.method}:${JSON.stringify(call.params ?? [])}`,
          bytes,
          sent: Buffer.byteLength(JSON.stringify(call)),
          post,
          start,
          end
        });
      }
      return new Response(text, { status: upstream.status, headers: { "Content-Type": "application/json" } });
    } finally {
      release();
    }
  };
  return {
    fetchFn,
    configure(next: Variant) {
      config = next;
    },
    reset() {
      records = [];
    },
    size() {
      return records.length;
    },
    take() {
      const taken = records;
      records = [];
      return taken;
    }
  };
}
type Recorder = ReturnType<typeof createRecorder>;

type Summary = {
  requests: number;
  httpPosts: number;
  byMethod: Record<string, number>;
  byCall: Record<string, number>;
  responseBytes: number;
  requestBytes: number;
  getCodeBytes: number;
  blockBytes: number;
  duplicates: number;
  duplicatesByMethod: Record<string, number>;
  duplicatesByCall: Record<string, number>;
  rounds: number;
  wallMs: number;
};
function tally(target: Record<string, number>, key: string) {
  target[key] = (target[key] ?? 0) + 1;
}
function sortedCounts(value: Record<string, number>) {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}
function rounds(records: readonly Rec[]): number {
  const ordered = [...records].sort((a, b) => a.start - b.start);
  const depth: number[] = [];
  let best = 0;
  for (let i = 0; i < ordered.length; i++) {
    let d = 1;
    for (let j = 0; j < i; j++) if (ordered[j].end <= ordered[i].start && depth[j] + 1 > d) d = depth[j] + 1;
    depth.push(d);
    if (d > best) best = d;
  }
  return best;
}
function summarize(records: readonly Rec[], wallMs: number): Summary {
  const byMethod: Record<string, number> = {},
    byCall: Record<string, number> = {},
    duplicatesByMethod: Record<string, number> = {},
    duplicatesByCall: Record<string, number> = {};
  const seen = new Set<string>();
  let duplicates = 0;
  for (const record of records) {
    tally(byMethod, record.method);
    if (record.call) tally(byCall, record.call);
    // A "latest" read can legitimately answer differently, so only requests pinned to a block (or with no parameters) count as repeats.
    if (record.key.includes('"latest"')) continue;
    if (seen.has(record.key)) {
      duplicates += 1;
      tally(duplicatesByMethod, record.method);
      if (record.call) tally(duplicatesByCall, record.call);
    } else seen.add(record.key);
  }
  const sum = (items: readonly Rec[]) => items.reduce((total, item) => total + item.bytes, 0);
  return {
    requests: records.length,
    httpPosts: new Set(records.map(record => record.post)).size,
    byMethod: sortedCounts(byMethod),
    byCall: sortedCounts(byCall),
    responseBytes: sum(records),
    requestBytes: records.reduce((total, item) => total + item.sent, 0),
    getCodeBytes: sum(records.filter(record => record.method === "eth_getCode")),
    blockBytes: sum(records.filter(record => record.method === "eth_getBlockByNumber" || record.method === "eth_getBlockByHash")),
    duplicates,
    duplicatesByMethod: sortedCounts(duplicatesByMethod),
    duplicatesByCall: sortedCounts(duplicatesByCall),
    rounds: rounds(records),
    wallMs: Math.round(wallMs * 10) / 10
  };
}
type Stats = { median: number; min: number; max: number; n: number };
function stats(values: readonly number[]): Stats {
  const ordered = [...values].sort((a, b) => a - b);
  return { median: ordered[Math.floor(ordered.length / 2)], min: ordered[0], max: ordered[ordered.length - 1], n: ordered.length };
}

type Measurement = Omit<Summary, "rounds" | "wallMs"> & {
  wallMs: Stats;
  requestsAcrossRuns: Stats;
  latency100?: { wallMs: Stats; rounds: Stats; requests: Stats; httpPosts: Stats };
  http1Latency100?: { wallMs: Stats; rounds: Stats; requests: Stats };
  padded200?: { requests: number; responseBytes: number; blockBytes: number };
};
type MeasureOptions = { latency?: boolean; http1?: boolean; pad?: boolean; reps?: number };

function createLab(chain: LocalChain) {
  const recorder: Recorder = createRecorder(
    new Map([
      [chain.raffle.address.toLowerCase(), { name: "raffle", abi: raffleAbi as Abi }],
      [chain.usdc.address.toLowerCase(), { name: "usdc", abi: erc20Abi as Abi }],
      [chain.nft.address.toLowerCase(), { name: "nft", abi: erc721Abi as Abi }]
    ])
  );
  /** A public client configured as lib/chain/browser.ts configures it (history fallback aside, which only affects eth_getLogs). */
  function client(options: { batch?: boolean } = {}) {
    return createPublicClient({
      transport: http(chain.url, { timeout: 15_000, retryCount: 1, fetchFn: recorder.fetchFn, batch: options.batch ?? false })
    });
  }
  function service(options: { batch?: boolean } = {}): RaffleService {
    return createRaffleService(client(options), chain.manifest);
  }
  async function once<S, T>(
    variant: Variant,
    setup: () => Promise<S>,
    body: (state: S) => Promise<T>
  ): Promise<{ value: T; summary: Summary }> {
    recorder.configure(BASE);
    const state = await setup();
    recorder.configure(variant);
    recorder.reset();
    const started = performance.now();
    try {
      const value = await body(state);
      return { value, summary: summarize(recorder.take(), performance.now() - started) };
    } finally {
      recorder.configure(BASE);
      recorder.reset();
    }
  }
  async function measure<S, T>(
    setup: () => Promise<S>,
    body: (state: S) => Promise<T>,
    options: MeasureOptions = {}
  ): Promise<{ m: Measurement; value: T }> {
    const reps = options.reps ?? REPS;
    const counted = await once(BASE, setup, body);
    const zero: Summary[] = [];
    for (let rep = 0; rep < reps; rep++) zero.push((await once(BASE, setup, body)).summary);
    const { rounds: _rounds, wallMs: _wall, ...rest } = counted.summary;
    const m: Measurement = {
      ...rest,
      wallMs: stats(zero.map(item => item.wallMs)),
      requestsAcrossRuns: stats([counted.summary, ...zero].map(item => item.requests))
    };
    if (options.latency) {
      const slow: Summary[] = [];
      for (let rep = 0; rep < reps; rep++) slow.push((await once({ ...BASE, latencyMs: LATENCY_MS }, setup, body)).summary);
      m.latency100 = {
        wallMs: stats(slow.map(item => item.wallMs)),
        rounds: stats(slow.map(item => item.rounds)),
        requests: stats(slow.map(item => item.requests)),
        httpPosts: stats(slow.map(item => item.httpPosts))
      };
    }
    if (options.http1) {
      const capped: Summary[] = [];
      for (let rep = 0; rep < reps; rep++)
        capped.push((await once({ ...BASE, latencyMs: LATENCY_MS, maxConcurrent: HTTP1_CONNECTIONS }, setup, body)).summary);
      m.http1Latency100 = {
        wallMs: stats(capped.map(item => item.wallMs)),
        rounds: stats(capped.map(item => item.rounds)),
        requests: stats(capped.map(item => item.requests))
      };
    }
    if (options.pad) {
      const padded = (await once({ ...BASE, padTxs: PAD_TXS }, setup, body)).summary;
      m.padded200 = { requests: padded.requests, responseBytes: padded.responseBytes, blockBytes: padded.blockBytes };
    }
    return { m, value: counted.value };
  }
  return { recorder, client, service, once, measure };
}
type Lab = ReturnType<typeof createLab>;

// ---------------------------------------------------------------------------------------------------------------------
// Seeding

type Kind = "draft" | "open" | "ended";
/** Per ten ids: one draft (id % 10 = 0), three open (3, 6, 9) and six ended, i.e. 10% / 30% / 60%. */
const kindOf = (id: number): Kind => (id % 10 === 0 ? "draft" : id % 10 === 3 || id % 10 === 6 || id % 10 === 9 ? "open" : "ended");
type Layout = {
  n: number;
  kinds: Kind[];
  bulk: Address;
  sellerOne: Address;
  sellerFive: Address;
  sellerOneIds: number[];
  sellerFiveIds: number[];
  openIds: number[];
  endedIds: number[];
  draftIds: number[];
  facts: Record<string, unknown>;
};

/** Seeds raffles 1..n with direct writes, as draw-runner.integration.test.ts listed() does, then ends the 60% with a short window. */
async function seed(chain: LocalChain, n: number): Promise<Layout> {
  const started = performance.now();
  const accounts = (await chain.rpc("eth_accounts")) as string[];
  const bulk = getAddress(accounts[5]),
    sellerOne = getAddress(accounts[6]),
    sellerFive = chain.seller;
  const sellerFiveIds = [0, 1, 2, 3, 4].map(k => Math.floor((k * n) / 5) + 2);
  const sellerOneIds = [n - 3];
  let txs = 0;
  const write = async (...args: Parameters<LocalChain["write"]>) => {
    txs += 1;
    return chain.write(...args);
  };
  await write(chain.usdc, "mint", [chain.buyer, 10n ** 15n]);
  await write(chain.usdc, "approve", [chain.raffle.address, maxUint256], chain.buyer);
  const policyHash = await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "openingPolicyHash" });
  const now = (await chain.client.getBlock()).timestamp;
  const endedAt = now + 6n * 3600n,
    openUntil = now + 90n * 86_400n;
  const packs = STANDARD_MEMBERSHIP_TIERS.map((name, index) => ({
    name,
    priceUsdc: 5_000_000n + BigInt(index) * 1_000_000n,
    bonusEntries: 1 + index,
    maxSupply: 500
  }));
  const kinds: Kind[] = [];
  for (let i = 1; i <= n; i++) {
    const id = BigInt(i),
      kind = kindOf(i);
    const seller = sellerFiveIds.includes(i) ? sellerFive : sellerOneIds.includes(i) ? sellerOne : bulk;
    await write(chain.nft, "mint", [seller, id]);
    await write(
      chain.raffle,
      "createRaffle",
      [
        chain.nft.address,
        id,
        kind === "ended" ? endedAt : openUntil,
        keccak256(stringToHex(`nonce-${i}`)),
        keccak256(stringToHex(`commit-${i}`)),
        `Perf raffle ${i}`,
        packs
      ],
      seller
    );
    kinds.push(kind);
    if (kind === "draft") continue;
    await write(chain.nft, "approve", [chain.raffle.address, id], seller);
    await write(chain.raffle, "escrow", [id], seller);
    txs += 1;
    await chain.admit(id);
    await write(chain.raffle, "openWithPolicy", [id, policyHash], seller);
    await write(chain.raffle, "buyPack", [id, i % PACKS, 1, PUBLISHED_TERMS_HASH], chain.buyer);
  }
  const nextId = await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "nextId" });
  if (nextId !== BigInt(n + 1)) throw new Error(`Seeding produced nextId ${nextId}, expected ${n + 1}.`);
  await chain.warp(endedAt + 1n);
  const ids = (kind: Kind) => kinds.flatMap((value, index) => (value === kind ? [index + 1] : []));
  for (const id of ids("ended")) await write(chain.raffle, "close", [BigInt(id)]);
  const code = await chain.client.getCode({ address: chain.raffle.address });
  const head = await chain.client.getBlock();
  return {
    n,
    kinds,
    bulk,
    sellerOne,
    sellerFive,
    sellerOneIds,
    sellerFiveIds,
    openIds: ids("open"),
    endedIds: ids("ended"),
    draftIds: ids("draft"),
    facts: {
      raffles: n,
      drafts: ids("draft").length,
      open: ids("open").length,
      ended: ids("ended").length,
      packsPerRaffle: PACKS,
      sellerFiveIds,
      sellerOneIds,
      transactions: txs,
      seconds: Math.round((performance.now() - started) / 100) / 10,
      runtimeCodeBytes: code ? (code.length - 2) / 2 : 0,
      headBlock: head.number,
      endedPhase: "Closed (2) after the sales window",
      openPhase: "Open (1), sales end in 90 days"
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Workflows as the pages run them

/** RaffleWorkspace.refresh then the LoadedRaffle mount effects (RaffleArtwork, useActionTrust, readAccount, BuyerActions' quote). */
async function rafflePage(service: RaffleService, id: bigint, account?: Address) {
  const deployment = await service.attest();
  if (deployment.kind !== "verified") throw new Error(deployment.reason);
  const snapshot = await service.readRaffle({ id });
  const phase = snapshot.raffle.phase;
  const remaining = snapshot.packs.reduce((sum, pack) => sum + (pack.active ? Math.max(0, pack.maxSupply - pack.sold) : 0), 0);
  const salesOpen = phase === 1 && snapshot.block.timestamp < snapshot.raffle.salesEnd && !snapshot.paused && remaining > 0;
  const packId = Math.max(
    0,
    snapshot.packs.findIndex(pack => pack.active && pack.sold < pack.maxSupply)
  );
  await Promise.all([
    service.readArtwork({ id, block: snapshot.block }),
    phase === 0 || phase === 1
      ? service.assertActionTrust({ kind: phase === 0 ? "opening" : "membership", id, block: snapshot.block })
      : null,
    salesOpen ? service.quoteMembership({ id, packId, quantity: 1 }) : null,
    account ? service.readAccount({ id, account, block: snapshot.block, snapshot }) : null
  ]);
  return snapshot;
}

/** RaffleWorkspace.poll: attest() then readRaffle at the latest block. */
async function pollTick(service: RaffleService, id: bigint) {
  const deployment = await service.attest();
  if (deployment.kind !== "verified") throw new Error(deployment.reason);
  return service.readRaffle({ id });
}

/** OwnerReview.load and loadOwnerQueuePage: attest, readOwner, listOwnerQueue(24) and Load more at the pinned block until `target` shows. */
async function ownerQueueTo(service: RaffleService, owner: Address, target: bigint | null) {
  const deployment = await service.attest();
  if (deployment.kind !== "verified") throw new Error(deployment.reason);
  let identity = await service.readOwner({});
  if (identity.owner.toLowerCase() !== owner.toLowerCase()) throw new Error("Owner mismatch.");
  let page = await service.listOwnerQueue({ limit: 24, block: identity.block });
  const block = page.block;
  let pages = 1,
    drafts = page.items.length;
  const found = () => target === null || page.items.some(item => item.id === target);
  while (!found() && page.nextCursor !== null) {
    identity = await service.readOwner({ block });
    page = await service.listOwnerQueue({ cursor: page.nextCursor, limit: 24, block: identity.block });
    pages += 1;
    drafts += page.items.length;
  }
  return { pages, clicks: pages - 1, drafts, found: found() };
}

/** BenchProvider.refreshCatalog then loadMoreCatalog (or a 24-raffle limit) until the cursor ends, recording requests per page. */
async function walkCatalog(service: RaffleService, recorder: Recorder, limit: number) {
  const perPage: { items: number; drafts: number; requests: number }[] = [];
  let before = recorder.size();
  let page = await service.listRaffles({ limit });
  const block = page.block;
  const note = (items: readonly RaffleSnapshot[]) => {
    perPage.push({ items: items.length, drafts: items.filter(item => item.raffle.phase === 0).length, requests: recorder.size() - before });
    before = recorder.size();
  };
  note(page.items);
  while (page.nextCursor !== null) {
    page = await service.listRaffles({ cursor: page.nextCursor, limit, block });
    note(page.items);
  }
  return perPage;
}

async function sellerScan(service: RaffleService, seller: Address) {
  let pages = 0;
  const result = await scanSellerPortfolio({
    service,
    seller,
    isCurrent: () => true,
    onProgress: () => {
      pages += 1;
    }
  });
  if (result.kind !== "complete") throw new Error(result.kind === "incomplete" ? result.message : "Seller scan went stale.");
  return { pages, raffles: result.raffles.length };
}

const strip = <T extends { m: Measurement }>(item: T) => item.m;

// ---------------------------------------------------------------------------------------------------------------------
// Chain lane

describe.runIf(CHAIN_LANE)("G1 snapshot reads on a seeded local chain", () => {
  for (const n of SIZES) {
    describe(`N = ${n}`, () => {
      let chain: LocalChain;
      let lab: Lab;
      let layout: Layout;
      const out: Record<string, unknown> = {};
      const fresh = async () => lab.service();

      beforeAll(async () => {
        chain = await localChain();
        layout = await seed(chain, n);
        lab = createLab(chain);
        (results.perN as Record<string, unknown>)[String(n)] = out;
        out.seed = layout.facts;
      }, 900_000);
      afterAll(() => {
        chain?.close();
      });

      it.runIf(n === 50)(
        "unit calls: checkedBlock, attest, readRaffle, readArtwork, readAccount, trust, openingPolicy, quote",
        async () => {
          const openId = BigInt(layout.openIds[0]),
            draftId = BigInt(layout.draftIds[0]);
          const units: Record<string, Measurement> = {};
          const readerSetup = async () => createReader(lab.client(), chain.manifest);
          units.checkedBlockCold = strip(await lab.measure(readerSetup, reader => reader.checkedBlock(), { latency: true }));
          units.checkedBlockWarm = strip(
            await lab.measure(
              async () => {
                const reader = createReader(lab.client(), chain.manifest);
                return { reader, at: await reader.checkedBlock() };
              },
              ({ reader, at }) => reader.checkedBlock(at),
              { latency: true }
            )
          );
          units.attest = strip(await lab.measure(fresh, service => service.attest(), { latency: true, pad: true }));
          const warmed = async () => {
            const service = lab.service();
            const { block } = await service.readOwner();
            return { service, block };
          };
          units.readRaffleCold = strip(
            await lab.measure(fresh, service => service.readRaffle({ id: openId }), { latency: true, pad: true })
          );
          units.readRaffleWarm = strip(
            await lab.measure(warmed, ({ service, block }) => service.readRaffle({ id: openId, block }), { latency: true })
          );
          units.readRaffleDraftWarm = strip(await lab.measure(warmed, ({ service, block }) => service.readRaffle({ id: draftId, block })));
          units.readArtworkWarm = strip(
            await lab.measure(warmed, ({ service, block }) => service.readArtwork({ id: openId, block }), { latency: true })
          );
          units.readAccountWarm = strip(
            await lab.measure(warmed, ({ service, block }) => service.readAccount({ id: openId, account: chain.buyer, block }), {
              latency: true
            })
          );
          units.assertActionTrustMembership = strip(
            await lab.measure(warmed, ({ service, block }) => service.assertActionTrust({ kind: "membership", id: openId, block }), {
              latency: true
            })
          );
          units.assertActionTrustOpening = strip(
            await lab.measure(warmed, ({ service, block }) => service.assertActionTrust({ kind: "opening", id: draftId, block }), {
              latency: true
            })
          );
          units.openingPolicyWarm = strip(await lab.measure(warmed, ({ service, block }) => service.openingPolicy({ block })));
          units.quoteMembershipWarm = strip(
            await lab.measure(warmed, ({ service }) => service.quoteMembership({ id: openId, packId: 0, quantity: 1 }), { latency: true })
          );
          units.quoteMembershipNewBlock = strip(
            await lab.measure(
              async () => {
                const state = await warmed();
                await chain.mine();
                return state;
              },
              ({ service }) => service.quoteMembership({ id: openId, packId: 0, quantity: 1 }),
              { latency: true }
            )
          );
          out.units = units;
          check("checkedBlock cold", units.checkedBlockCold.requests, 7);
          check("checkedBlock warm", units.checkedBlockWarm.requests, 2);
          check("attest", units.attest.requests, 5);
          check("readRaffle cold (P=5)", units.readRaffleCold.requests, 25);
          check("readRaffle warm (P=5)", units.readRaffleWarm.requests, 20);
          check("readRaffle draft warm (P=5, D=1)", units.readRaffleDraftWarm.requests, 21);
          check("readArtwork warm", units.readArtworkWarm.requests, 6);
          check("readAccount warm (P=5)", units.readAccountWarm.requests, 24);
          check("assertActionTrust membership", units.assertActionTrustMembership.requests, 8);
          check("assertActionTrust opening", units.assertActionTrustOpening.requests, 23);
          check("openingPolicy warm", units.openingPolicyWarm.requests, 16);
          // The fixture deployment enables the ETH path, so each quote adds quoteEthForUsdc; with it off the counts are 26 and 31.
          check("quoteMembership warm, ETH path on", units.quoteMembershipWarm.requests, 27);
          check("quoteMembership after a new block, ETH path on", units.quoteMembershipNewBlock.requests, 32);
        },
        900_000
      );

      it("catalog: first page (L = 12, 24), Load more and the full walk", async () => {
        const catalog: Record<string, unknown> = {};
        const first12 = await lab.measure(fresh, service => service.listRaffles(), { latency: true, http1: true, pad: true });
        const first24 = await lab.measure(fresh, service => service.listRaffles({ limit: 24 }), { latency: true });
        catalog.firstPageL12Cold = {
          ...first12.m,
          items: first12.value.items.length,
          drafts: first12.value.items.filter(item => item.raffle.phase === 0).length
        };
        catalog.firstPageL24Cold = {
          ...first24.m,
          items: first24.value.items.length,
          drafts: first24.value.items.filter(item => item.raffle.phase === 0).length
        };
        const l12 = first12.value.items.length,
          d12 = first12.value.items.filter(item => item.raffle.phase === 0).length;
        const l24 = first24.value.items.length,
          d24 = first24.value.items.filter(item => item.raffle.phase === 0).length;
        check(`N=${n} first page L=12 cold = 16 + L(5+P) + D`, first12.m.requests, 16 + l12 * (5 + PACKS) + d12);
        check(`N=${n} first page L=24 cold = 16 + L(5+P) + D`, first24.m.requests, 16 + l24 * (5 + PACKS) + d24);
        if (first12.value.nextCursor !== null) {
          const more = await lab.measure(
            async () => {
              const service = lab.service();
              const page = await service.listRaffles();
              return { service, page };
            },
            ({ service, page }) => service.listRaffles({ cursor: page.nextCursor ?? 1n, block: page.block }),
            { latency: true }
          );
          const items = more.value.items.length,
            drafts = more.value.items.filter(item => item.raffle.phase === 0).length;
          catalog.loadMoreL12Warm = { ...more.m, items, drafts };
          check(`N=${n} Load more L=12 warm = 11 + L(5+P) + D`, more.m.requests, 11 + items * (5 + PACKS) + drafts);
        }
        for (const limit of [12, 24]) {
          const walk = await lab.measure(fresh, service => walkCatalog(service, lab.recorder, limit), { latency: true });
          const perPage = walk.value;
          const cumulative = perPage.reduce<number[]>((acc, page) => [...acc, (acc.at(-1) ?? 0) + page.requests], []);
          catalog[`walkL${limit}`] = {
            ...walk.m,
            pages: perPage.length,
            loadMoreClicks: perPage.length - 1,
            perPage,
            cumulativeRequests: cumulative,
            requestsToReachNewest: cumulative.at(-1)
          };
        }
        out.catalog = catalog;
      }, 1_800_000);

      it("explore artwork: every card's readArtwork at the page block", async () => {
        const setup = async () => {
          const service = lab.service();
          const page = await service.listRaffles();
          return { service, page };
        };
        const concurrent = await lab.measure(
          setup,
          ({ service, page }) => Promise.all(page.items.map(item => service.readArtwork({ id: item.id, block: item.block }))),
          { latency: true, http1: true }
        );
        const home = await lab.measure(
          fresh,
          async service => {
            const page = await service.listRaffles();
            await Promise.all(page.items.map(item => service.readArtwork({ id: item.id, block: item.block })));
            return page.items.length;
          },
          { latency: true, http1: true, pad: true }
        );
        out.artwork = {
          cards: concurrent.value.length,
          concurrentAtPageBlock: concurrent.m,
          homeDocumentLoad: { ...home.m, cards: home.value }
        };
      }, 900_000);

      it("raffle page: refresh and mount effects, alone and with the layout's catalog load", async () => {
        const openId = BigInt(layout.openIds[0]),
          endedId = BigInt(layout.endedIds[0]),
          draftId = BigInt(layout.draftIds[0]);
        const page: Record<string, unknown> = { openId, endedId, draftId };
        page.openDisconnected = strip(await lab.measure(fresh, service => rafflePage(service, openId), { latency: true, pad: true }));
        page.openConnected = strip(await lab.measure(fresh, service => rafflePage(service, openId, chain.buyer), { latency: true }));
        page.endedConnected = strip(await lab.measure(fresh, service => rafflePage(service, endedId, chain.buyer), { latency: true }));
        page.draftDisconnected = strip(await lab.measure(fresh, service => rafflePage(service, draftId)));
        page.documentLoadOpenDisconnected = strip(
          await lab.measure(fresh, service => Promise.all([service.listRaffles(), rafflePage(service, openId)]), {
            latency: true,
            http1: true,
            pad: true
          })
        );
        page.documentLoadOpenConnected = strip(
          await lab.measure(fresh, service => Promise.all([service.listRaffles(), rafflePage(service, openId, chain.buyer)]), {
            latency: true,
            http1: true
          })
        );
        out.rafflePage = page;
      }, 900_000);

      it("seller dashboard: scanSellerPortfolio for S = 1 and 5", async () => {
        const seller: Record<string, unknown> = {};
        for (const [label, account, ids] of [
          ["S1", layout.sellerOne, layout.sellerOneIds],
          ["S5", layout.sellerFive, layout.sellerFiveIds]
        ] as const) {
          const scan = await lab.measure(fresh, service => sellerScan(service, account), { latency: true, http1: label === "S5" });
          seller[label] = { ...scan.m, ...scan.value, sellerRaffleIds: ids };
        }
        const withCatalog = await lab.measure(
          fresh,
          service => Promise.all([service.listRaffles(), sellerScan(service, layout.sellerFive)]),
          { latency: true }
        );
        seller.documentLoadS5WithCatalog = withCatalog.m;
        out.sellerPortfolio = seller;
      }, 1_800_000);

      it("owner queue: first page and Load more to the newest draft", async () => {
        const newest = BigInt(Math.max(...layout.draftIds));
        const first = await lab.measure(fresh, service => ownerQueueTo(service, chain.operator, null), { latency: true });
        const toNewest = await lab.measure(fresh, service => ownerQueueTo(service, chain.operator, newest), { latency: true });
        out.ownerQueue = {
          newestDraftId: newest,
          firstPage: { ...first.m, ...first.value },
          toNewestDraft: { ...toNewest.m, ...toNewest.value }
        };
      }, 1_800_000);

      it.runIf(n >= 50)(
        "profile: Promise.all(readAccount) for R raffles at one block",
        async () => {
          const bought = [...layout.openIds, ...layout.endedIds].sort((a, b) => a - b);
          const profile: Record<string, unknown> = {};
          for (const r of [1, 10, 30]) {
            const ids = bought.slice(0, r).map(BigInt);
            const fan = await lab.measure(
              async () => {
                const service = lab.service();
                const { block } = await service.readOwner();
                return { service, block };
              },
              ({ service, block }) => Promise.all(ids.map(id => service.readAccount({ id, account: chain.buyer, block }))),
              { latency: true, http1: r > 1 }
            );
            profile[`R${r}`] = { ...fan.m, raffles: ids.length, ethCallsPerRaffle: (fan.m.byMethod.eth_call ?? 0) / ids.length };
            // No bought raffle is a draft, so none reads the NFT's owner and approval.
            check(`N=${n} readAccount fan-out R=${r}: eth_call = 20R`, fan.m.byMethod.eth_call ?? 0, 20 * r);
          }
          out.profileFanOut = profile;
        },
        900_000
      );

      it.runIf(n === 50)(
        "JSON-RPC batching experiment: the same workflows with http({ batch: true })",
        async () => {
          const batched = async () => lab.service({ batch: true });
          const openId = BigInt(layout.openIds[0]),
            endedId = BigInt(layout.endedIds[0]);
          const bought = [...layout.openIds, ...layout.endedIds]
            .sort((a, b) => a - b)
            .slice(0, 30)
            .map(BigInt);
          out.batchExperiment = {
            firstPageL12Cold: strip(await lab.measure(batched, service => service.listRaffles(), { latency: true, http1: true })),
            documentLoadOpenConnected: strip(
              await lab.measure(batched, service => Promise.all([service.listRaffles(), rafflePage(service, openId, chain.buyer)]), {
                latency: true
              })
            ),
            pollTickNewBlock: strip(
              await lab.measure(
                async () => {
                  const service = lab.service({ batch: true });
                  await pollTick(service, endedId);
                  await chain.mine();
                  return service;
                },
                service => pollTick(service, endedId),
                { latency: true }
              )
            ),
            profileR30: strip(
              await lab.measure(
                async () => {
                  const service = lab.service({ batch: true });
                  const { block } = await service.readOwner();
                  return { service, block };
                },
                ({ service, block }) => Promise.all(bought.map(id => service.readAccount({ id, account: chain.buyer, block }))),
                { latency: true, http1: true }
              )
            ),
            sellerScanS5: strip(await lab.measure(batched, service => sellerScan(service, layout.sellerFive), { latency: true }))
          };
        },
        900_000
      );

      it("raffle page poll: 40 ticks with a new block each, plus the re-reads an applied tick triggers", async () => {
        const endedId = BigInt(layout.endedIds[0]);
        const service = lab.service();
        await rafflePage(service, endedId, chain.buyer);
        const ticks: Summary[] = [];
        for (let tick = 0; tick < POLL_TICKS; tick++) {
          await chain.mine();
          lab.recorder.reset();
          const started = performance.now();
          await pollTick(service, endedId);
          ticks.push(summarize(lab.recorder.take(), performance.now() - started));
        }
        const total = (pick: (item: Summary) => number) => ticks.reduce((sum, item) => sum + pick(item), 0);
        const poll: Record<string, unknown> = {
          raffleId: endedId,
          ticks: POLL_TICKS,
          secondsObserved: POLL_TICKS * 15,
          requestsPerTick: stats(ticks.map(item => item.requests)),
          getCodePerTick: stats(ticks.map(item => item.byMethod.eth_getCode ?? 0)),
          responseBytesPerTick: stats(ticks.map(item => item.responseBytes)),
          getCodeBytesPerTick: stats(ticks.map(item => item.getCodeBytes)),
          byMethodPerTick: ticks[0].byMethod,
          byCallPerTick: ticks[0].byCall,
          duplicatesByMethodPerTick: ticks[0].duplicatesByMethod,
          duplicatesByCallPerTick: ticks[0].duplicatesByCall,
          totalRequests: total(item => item.requests),
          totalResponseBytes: total(item => item.responseBytes),
          totalGetCodeBytes: total(item => item.getCodeBytes),
          perVisibleHourExtrapolated: {
            requests: total(item => item.requests) * 6,
            responseBytes: total(item => item.responseBytes) * 6,
            getCodeBytes: total(item => item.getCodeBytes) * 6,
            note: "linear: every tick costs the same; 240 ticks per hour"
          }
        };
        check(`N=${n} poll tick with a new block`, ticks[0].requests, 25);
        check(`N=${n} poll tick getCode`, ticks[0].byMethod.eth_getCode ?? 0, 1);
        const tickSetup = async () => {
          await chain.mine();
          return service;
        };
        poll.tickNewBlockTimed = strip(await lab.measure(tickSetup, current => pollTick(current, endedId), { latency: true, pad: true }));
        poll.tickSameBlock = strip(
          await lab.measure(
            async () => {
              await pollTick(service, endedId);
              return service;
            },
            current => pollTick(current, endedId),
            { latency: true }
          )
        );
        // The same tick without the separate attest(): readRaffle's own checkedBlock attests every new block, and the poll drops
        // both an unverified deployment and a thrown read without changing the page, so the visible outcome is the same.
        poll.tickNewBlockReadRaffleOnly = strip(
          await lab.measure(tickSetup, current => current.readRaffle({ id: endedId }), { latency: true, pad: true })
        );
        // An applied tick replaces the snapshot, so RaffleArtwork (keyed on snapshot.block), useActionTrust, the account read and,
        // on an open raffle, the quote run again at the new block.
        const openId = BigInt(layout.openIds[0]);
        poll.appliedTickEndedConnected = strip(
          await lab.measure(
            tickSetup,
            async current => {
              const snapshot = await pollTick(current, endedId);
              await Promise.all([
                current.readArtwork({ id: endedId, block: snapshot.block }),
                current.readAccount({ id: endedId, account: chain.buyer, block: snapshot.block, snapshot })
              ]);
            },
            { latency: true }
          )
        );
        poll.appliedTickOpenConnected = strip(
          await lab.measure(
            tickSetup,
            async current => {
              const snapshot = await pollTick(current, openId);
              await Promise.all([
                current.readArtwork({ id: openId, block: snapshot.block }),
                current.assertActionTrust({ kind: "membership", id: openId, block: snapshot.block }),
                current.quoteMembership({ id: openId, packId: 0, quantity: 1 }),
                current.readAccount({ id: openId, account: chain.buyer, block: snapshot.block, snapshot })
              ]);
            },
            { latency: true }
          )
        );
        out.poll = poll;
      }, 1_800_000);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Bundle lane: reads the existing build output only

describe.runIf(PERF)("G1 JS bytes per route from the existing build", () => {
  it("sums the client chunks each route loads, with and without the root layout", () => {
    const next = resolve(process.cwd(), ".next");
    if (!existsSync(join(next, "app-build-manifest.json"))) {
      results.bundle = { status: "NOT_RUN", reason: "web/.next/app-build-manifest.json is missing" };
      return;
    }
    const pages = JSON.parse(readFileSync(join(next, "app-build-manifest.json"), "utf8")).pages as Record<string, string[]>;
    const build = JSON.parse(readFileSync(join(next, "build-manifest.json"), "utf8")) as { rootMainFiles: string[] };
    const loadable = JSON.parse(readFileSync(join(next, "react-loadable-manifest.json"), "utf8")) as Record<
      string,
      { id: number; files: string[] }
    >;
    const cache = new Map<string, { raw: number; gzip: number }>();
    const size = (file: string) => {
      const known = cache.get(file);
      if (known) return known;
      const bytes = readFileSync(join(next, file));
      const measured = { raw: bytes.length, gzip: gzipSync(bytes, { level: 6 }).length };
      cache.set(file, measured);
      return measured;
    };
    const total = (files: readonly string[]) =>
      files.reduce(
        (sum, file) => {
          const item = size(file);
          return { raw: sum.raw + item.raw, gzip: sum.gzip + item.gzip };
        },
        { raw: 0, gzip: 0 }
      );
    const js = (files: readonly string[]) => [...new Set(files.filter(file => file.endsWith(".js")))];
    const routes: Record<string, string[]> = {
      "/": ["/page"],
      "/about": ["/about/page"],
      "/legal": ["/legal/page"],
      "/piece/[id]": ["/piece/[id]/page"],
      "/profile": ["/profile/layout", "/profile/page"],
      "/profile/history": ["/profile/layout", "/profile/history/page"],
      "/seller": ["/seller/layout", "/seller/page"],
      "/seller/[id]": ["/seller/layout", "/seller/[id]/page"],
      "/fairness": ["/fairness/layout", "/fairness/page"],
      "/review": ["/review/page"]
    };
    const table: Record<string, string> = {};
    if (existsSync(BASELINE_BUILD_LOG)) {
      for (const line of readFileSync(BASELINE_BUILD_LOG, "utf8").split("\n")) {
        const match = /^[├└┌]\s+[○ƒ]\s+(\S+)\s+\S+\s+\S+\s+([\d.]+\s+kB)\s*$/.exec(line);
        if (match) table[match[1]] = match[2];
      }
    }
    const perRoute: Record<string, unknown> = {};
    for (const [route, entries] of Object.entries(routes)) {
      if (!entries.every(entry => pages[entry])) continue;
      const withLayout = js(["/layout", ...entries].flatMap(entry => pages[entry]));
      const withoutLayout = js([...build.rootMainFiles, ...entries.flatMap(entry => pages[entry])]);
      perRoute[route] = {
        files: withLayout.length,
        loaded: total(withLayout),
        withoutRootLayoutChunks: total(withoutLayout),
        nextBuildTableFirstLoad: table[route] ?? null
      };
    }
    const fingerprint = (file: string) => {
      const text = readFileSync(join(next, file), "utf8");
      return {
        viemVersionString: text.includes('"2.57.3"'),
        raffleAbi: text.includes("getRafflePolicy"),
        motion: text.includes("MotionValue"),
        appkit: text.includes("appkit")
      };
    };
    const layoutChunks = js(pages["/layout"])
      .map(file => ({ file, ...size(file), ...fingerprint(file) }))
      .sort((a, b) => b.raw - a.raw);
    check("root layout chunks containing MotionValue", layoutChunks.filter(chunk => chunk.motion).length, 0);
    const appkitEntry = Object.entries(loadable).find(([key]) => key.endsWith("-> ./appkit-provider"));
    const appkitFiles = appkitEntry ? appkitEntry[1].files.filter(file => file.endsWith(".js")) : [];
    results.bundle = {
      buildId: readFileSync(join(next, "BUILD_ID"), "utf8").trim(),
      buildManifestMtime: statSync(join(next, "app-build-manifest.json")).mtime.toISOString(),
      gzipLevel: 6,
      perRoute,
      rootLayoutChunks: layoutChunks,
      rootLayoutJs: total(js(pages["/layout"])),
      entriesLoadingMotion: Object.keys(pages).filter(entry => js(pages[entry]).some(file => fingerprint(file).motion)),
      appkitDynamicImport: {
        entry: appkitEntry?.[0] ?? null,
        files: appkitFiles.map(file => ({ file, ...size(file), viemVersionString: fingerprint(file).viemVersionString })),
        total: total(appkitFiles)
      },
      notMeasured: "Whether the AppKit chunks load with and without a saved consent needs the browser lane, which was not run."
    };
    expect(Object.keys(perRoute).length).toBeGreaterThan(0);
  });
});
