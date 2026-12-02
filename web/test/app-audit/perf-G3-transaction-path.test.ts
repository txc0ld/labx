/**
 * App audit 2026-11-14, performance group G3: the two-prompt buy (exact USDC approval, then the automatic purchase) and
 * saved-outcome recovery on a document load.
 *
 * Opt-in only. From web/:
 *   RUN_APP_AUDIT_PERF=1 RUN_CHAIN_INTEGRATION=1 npx vitest run test/app-audit/perf-G3-transaction-path.test.ts
 * G3_PERF_QUICK=1 runs one repetition of a reduced matrix. G3_PERF_OUT overrides the JSON output path.
 *
 * It drives the real chain service, outcome registry and readFromBlock against a local Anvil chain, with a client built
 * the way lib/chain/browser.ts builds it: browserReadTransport, no chain, viem's default 4 s polling and cache time. A
 * fetch interceptor under that transport counts every JSON-RPC HTTP request by method, phase tag and response bytes. It can
 * add a fixed round-trip latency, and it can answer "latest" one block behind for chosen phases. Phase tags come from an
 * AsyncLocalStorage set around each service call; the vi.mock wrappers below only add tags (build, fee, attest and each
 * reader method) and call the original functions. The UI-equivalent drivers repeat what TransactionFlow, BuyerActions and
 * RaffleWorkspace call, in the same order and with the same concurrency; React rendering itself is not run here.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  maxUint256,
  numberToHex,
  toBytes,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { browserReadTransport } from "../../lib/chain/history-rpc";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import { createTransactionOutcomes, type OutcomeStorage, type TransactionOutcome } from "../../lib/chain/transaction-outcomes";
import { WalletSession } from "../../lib/chain/wallet-session";
import type { RaffleService } from "../../lib/chain/ports";
import type { RaffleSnapshot, WalletProvider, WorkflowAction } from "../../lib/chain/types";
import { readFromBlock } from "../../components/workflow/RaffleWorkspace";
import { standardMembershipPacks } from "../fixtures/membership-tiers";
import { localChain, type LocalChain } from "../fixtures/local-chain";

const perf = vi.hoisted(() => {
  const { AsyncLocalStorage } = process.getBuiltinModule("node:async_hooks");
  const tags = new AsyncLocalStorage<string>();
  const calls: { name: string; tag: string; at: number }[] = [];
  function tagged<T>(name: string, fn: () => T): T {
    const parent = tags.getStore();
    return tags.run(parent ? `${parent}/${name}` : name, fn);
  }
  /** Tags the call and records that it ran, so a phase can report how many builds, attestations or fee checks it made. */
  function counted<T>(name: string, fn: () => T): T {
    calls.push({ name, tag: tags.getStore() ?? "", at: performance.now() });
    return tagged(name, fn);
  }
  return { tags, tagged, counted, calls };
});

vi.mock("../../lib/chain/actions", async importOriginal => {
  const original = await importOriginal<typeof import("../../lib/chain/actions")>();
  return {
    ...original,
    actionBuilder(...args: Parameters<typeof original.actionBuilder>) {
      const build = original.actionBuilder(...args);
      return (...input: Parameters<typeof build>) => perf.counted("build", () => build(...input));
    }
  };
});
vi.mock("../../lib/chain/network-fee", async importOriginal => {
  const original = await importOriginal<typeof import("../../lib/chain/network-fee")>();
  return {
    ...original,
    checkNetworkFee: (...args: Parameters<typeof original.checkNetworkFee>) => perf.counted("fee", () => original.checkNetworkFee(...args))
  };
});
vi.mock("../../lib/chain/deployment", async importOriginal => {
  const original = await importOriginal<typeof import("../../lib/chain/deployment")>();
  return {
    ...original,
    attestDeployment: (...args: Parameters<typeof original.attestDeployment>) =>
      perf.counted("attest", () => original.attestDeployment(...args))
  };
});
vi.mock("../../lib/chain/reader", async importOriginal => {
  const original = await importOriginal<typeof import("../../lib/chain/reader")>();
  return {
    ...original,
    createReader(...args: Parameters<typeof original.createReader>) {
      const reader = original.createReader(...args);
      const wrapped = Object.entries(reader).map(([name, fn]) => [
        name,
        (...input: unknown[]) => perf.tagged(name, () => (fn as (...values: unknown[]) => unknown)(...input))
      ]);
      return Object.fromEntries(wrapped) as typeof reader;
    }
  };
});

const enabled = process.env.RUN_APP_AUDIT_PERF === "1" && process.env.RUN_CHAIN_INTEGRATION === "1";
const OUT =
  process.env.G3_PERF_OUT ??
  "/tmp/claude-1000/-home-tx-projects-labx/71e36210-3e2d-477d-ac03-bb642920a59c/scratchpad/app-audit/perf/G3-transaction-path.json";
const QUICK = process.env.G3_PERF_QUICK === "1";
const REPS = QUICK ? 1 : 3;
const LATENCIES = QUICK ? [0, 100] : [0, 100, 200];
const HISTORY_SIZES = QUICK ? [1, 20] : [1, 20, 100];
const BLOCK_TIMES = QUICK ? [1] : [1, 12];
const PACK = 0,
  QTY = 1,
  PRICE = 25_000_000n,
  PRIOR_PURCHASES = 1_000,
  MAX_SUPPLY = 5_000;
// The buyer fee is max(2% of the principal, 2.5 USDC), so one 25 USDC membership costs 27.5 USDC.
const TOTAL = 27_500_000n;

type RpcRecord = {
  tag: string;
  method: string;
  key: string;
  latest: boolean;
  start: number;
  end: number;
  requestBytes: number;
  responseBytes: number;
};
type WalletCall = { method: string; at: number };
const recorder = { records: [] as RpcRecord[], latencyMs: 0, lag: null as { prefix: string; blocks: bigint } | null };
const MARK = "/g3-measured";
let chain: LocalChain;
let measuredUrl = "";
const realFetch = globalThis.fetch.bind(globalThis);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function rawRpc(method: string, params: readonly unknown[] = []) {
  const response = await realFetch(chain.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  const body = (await response.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

/** Handles only the measured client's URL; everything else (fixture seeding, mining, the wallet's own RPC) passes through uncounted. */
async function interceptor(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname))
    throw new Error(`The G3 harness only fetches from localhost, not ${url}.`);
  if (!measuredUrl || !url.startsWith(measuredUrl)) return realFetch(input, init);
  const tag = perf.tags.getStore() ?? "untagged",
    start = performance.now();
  let body = typeof init?.body === "string" ? init.body : "";
  const call = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
  if (recorder.latencyMs > 0) await sleep(recorder.latencyMs);
  let text: string | null = null;
  if (recorder.lag && tag.startsWith(recorder.lag.prefix)) {
    // A load-balanced RPC node one block behind: "latest" means its head.
    const behind = numberToHex(BigInt((await rawRpc("eth_blockNumber")) as string) - recorder.lag.blocks);
    if (call.method === "eth_blockNumber") text = JSON.stringify({ jsonrpc: "2.0", id: call.id, result: behind });
    else body = JSON.stringify({ ...call, params: (call.params ?? []).map(value => (value === "latest" ? behind : value)) });
  }
  let status = 200;
  if (text === null) {
    const response = await realFetch(chain.url, { ...init, body });
    status = response.status;
    text = await response.text();
  }
  const params = JSON.stringify(call.params ?? []);
  recorder.records.push({
    tag,
    method: call.method,
    key: `${call.method}:${params}`,
    latest: /"(latest|pending)"/.test(params) || ["eth_blockNumber", "eth_maxPriorityFeePerGas", "eth_gasPrice"].includes(call.method),
    start,
    end: performance.now(),
    requestBytes: Buffer.byteLength(body),
    responseBytes: Buffer.byteLength(text)
  });
  return new Response(text, { status, headers: { "Content-Type": "application/json" } });
}

function memoryStorage() {
  const map = new Map<string, string>();
  const storage: OutcomeStorage = {
    get length() {
      return map.size;
    },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: key => {
      map.delete(key);
    }
  };
  return { map, storage };
}
type MemoryStorage = ReturnType<typeof memoryStorage>;
/** The key transaction-outcomes.ts saves for a fresh submission: its id is the transaction hash. */
function checkpointKey(account: Address, id: Hex) {
  const m = chain.manifest;
  return `labx:outcome:v1:${m.chainId}:${m.address.toLowerCase()}:${m.runtimeCodeHash.toLowerCase()}:${account.toLowerCase()}:${id.toLowerCase()}`;
}

/** The fixture wallet with every provider request counted. eth_chainId and eth_accounts are wallet-local, as in an injected wallet. */
function countingWallet(account: Address, afterSend: () => Promise<void>) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const calls: WalletCall[] = [],
    sends: number[] = [];
  const provider: WalletProvider = {
    async request({ method, params }) {
      calls.push({ method, at: performance.now() });
      if (method === "eth_chainId") return "0x7a69";
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_sendTransaction") {
        sends.push(performance.now());
        const sent = await chain.rpc(method, params ?? []);
        await afterSend();
        return sent;
      }
      return chain.rpc(method, params ?? []);
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener);
    }
  };
  return { session: new WalletSession(provider, 31337), calls, sends };
}
type CountingWallet = ReturnType<typeof countingWallet>;

/** A fresh document's service: the client lib/chain/browser.ts builds, with its own reader cache and pending journal. */
function browserService() {
  const client = createPublicClient({ transport: browserReadTransport(measuredUrl, null) });
  return { client, service: createRaffleService(client, chain.manifest, memoryPendingJournal()) };
}
/** The service as the outcome owner sees it, with its submit, confirm and inspection calls tagged. */
function outcomeService(service: RaffleService): RaffleService {
  return {
    ...service,
    submit: input => perf.tagged("submit", () => service.submit(input)),
    confirm: input => perf.tagged("confirm", () => service.confirm(input)),
    inspectOutcome: input => perf.tagged(`inspect=${input.hash.toLowerCase()}`, () => service.inspectOutcome(input))
  };
}

// ---- Metrics ----
const round = (value: number) => Math.round(value * 10) / 10;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
function median(values: readonly number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b),
    middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function tally(values: readonly string[]) {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}
const phaseOf = (record: RpcRecord) => record.tag.slice(record.tag.indexOf(":") + 1).replace(/inspect=0x[0-9a-f]{64}/, "inspect");
/** Longest chain of requests where each starts only after the previous one finished: sequential round trips. */
function criticalDepth(records: readonly RpcRecord[]) {
  const sorted = [...records].sort((a, b) => a.start - b.start),
    depth: number[] = [];
  let best = 0;
  for (let i = 0; i < sorted.length; i++) {
    let value = 1;
    for (let j = 0; j < i; j++) if (sorted[j].end <= sorted[i].start && depth[j] + 1 > value) value = depth[j] + 1;
    depth.push(value);
    best = Math.max(best, value);
  }
  return best;
}
function runRecords(run: string) {
  return recorder.records.filter(record => record.tag.startsWith(`${run}:`));
}
function inWindow(records: readonly RpcRecord[], from: number, to: number) {
  return records.filter(record => record.start >= from && record.start < to);
}
function summarize(records: readonly RpcRecord[], from: number, to: number, wallet: readonly WalletCall[] = []) {
  const seen = new Set<string>(),
    repeated: RpcRecord[] = [];
  for (const record of [...records].sort((a, b) => a.start - b.start)) {
    if (seen.has(record.key)) repeated.push(record);
    else seen.add(record.key);
  }
  const of = (method: string) => records.filter(record => record.method === method);
  return {
    wallMs: round(to - from),
    requests: records.length,
    distinctRequests: seen.size,
    sequentialRoundTrips: criticalDepth(records),
    responseBytes: sum(records.map(record => record.responseBytes)),
    requestBytes: sum(records.map(record => record.requestBytes)),
    byMethod: tally(records.map(record => record.method)),
    byPhase: tally(records.map(phaseOf)),
    // A repeated request has the same method and parameters as an earlier one in this window. "latest" ones may see a newer head.
    repeatedPinned: repeated.filter(record => !record.latest).length,
    repeatedLatest: repeated.filter(record => record.latest).length,
    repeatedPinnedByMethod: tally(repeated.filter(record => !record.latest).map(record => record.method)),
    getCode: { count: of("eth_getCode").length, responseBytes: sum(of("eth_getCode").map(record => record.responseBytes)) },
    // The deployment attestation's eth_getCode of the raffle runtime; the other eth_getCode is submit's check of the sender's code.
    raffleCodeReads: of("eth_getCode").filter(record => record.responseBytes > 10_000).length,
    blockReads: {
      count: of("eth_getBlockByNumber").length,
      responseBytes: sum(of("eth_getBlockByNumber").map(record => record.responseBytes))
    },
    walletCalls: tally(wallet.filter(call => call.at >= from && call.at < to).map(call => call.method))
  };
}
type WindowSummary = ReturnType<typeof summarize>;
function countedCalls(run: string, from = -Infinity, to = Infinity) {
  return tally(perf.calls.filter(call => call.tag.startsWith(`${run}:`) && call.at >= from && call.at < to).map(call => call.name));
}
function compact(records: readonly RpcRecord[], origin: number) {
  return records.map(
    record =>
      [
        phaseOf(record),
        record.method,
        round(record.start - origin),
        round(record.end - record.start),
        record.responseBytes,
        record.latest ? 1 : 0
      ] as const
  );
}

// ---- UI-equivalent drivers ----
/** RaffleWorkspace.refresh(minBlock): the deployment attestation, then readFromBlock(readRaffle). */
function refresh(service: RaffleService, id: bigint, minBlock: bigint) {
  return perf.tagged("refresh", async () => {
    const deployment = await service.attest();
    if (deployment.kind !== "verified") throw new Error(deployment.reason);
    return readFromBlock(() => service.readRaffle({ id }), minBlock);
  });
}
/**
 * The effects one applied raffle read starts: LoadedRaffle's account read, BuyerActions' quote, useActionTrust and
 * RaffleArtwork (its metadata fetch is skipped outside a browser). The purchase waits for the first three, not the artwork.
 */
async function readsAfterSnapshot(service: RaffleService, id: bigint, snapshot: RaffleSnapshot) {
  const artwork = perf.tagged("artwork", () => service.readArtwork({ id, block: snapshot.block }));
  const [state, quote] = await Promise.all([
    perf.tagged("account", () => service.readAccount({ id, account: chain.buyer, block: snapshot.block, snapshot })),
    perf.tagged("quote", () => readFromBlock(() => service.quoteMembership({ id, packId: PACK, quantity: QTY }), snapshot.block.number)),
    perf.tagged("trust", () => service.assertActionTrust({ kind: "membership", id, block: snapshot.block }))
  ]);
  return { state, quote, artwork };
}
type Flow = { service: RaffleService; owner: ReturnType<typeof createTransactionOutcomes>; wallet: CountingWallet };
/** TransactionFlow.prepare(fromClick = true) with submitOnClick: the journal read, prepare, then the owner's submit and confirmation. */
async function clickSubmit(flow: Flow, action: WorkflowAction): Promise<TransactionOutcome> {
  await flow.service.pending({ wallet: flow.wallet.session });
  const prepared = await perf.tagged("prepare", () => flow.service.prepare({ action, wallet: flow.wallet.session }));
  return flow.owner.submit(
    prepared,
    flow.wallet.session,
    () => {},
    () => {}
  );
}
async function setBlockTime(seconds: number | null) {
  if (seconds === null) {
    await chain.rpc("evm_setIntervalMining", [0]);
    await chain.rpc("evm_setAutomine", [true]);
  } else {
    await chain.rpc("evm_setAutomine", [false]);
    await chain.rpc("evm_setIntervalMining", [seconds]);
  }
}
const lotCount = (id: bigint) =>
  chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "lotCount", args: [id] });

/**
 * One visit: a document load of the raffle page, the Buy click (approval prompt), the approval's confirmation, the page's
 * re-read and the automatic purchase (second prompt) and its confirmation, then Buy again. Static mode mines the two
 * confirmation blocks as the wallet returns; interval mode mines on a timer and confirmations wait for real blocks.
 */
async function buyVisit(label: string, id: bigint, options: { latencyMs: number; blockTime: number | null; storage?: MemoryStorage }) {
  recorder.latencyMs = options.latencyMs;
  const { client, service } = browserService();
  const store = options.storage ?? memoryStorage();
  const owner = createTransactionOutcomes(outcomeService(service), () => store.storage);
  const wallet = countingWallet(
    chain.buyer,
    options.blockTime === null
      ? async () => {
          await chain.mine();
          await chain.mine();
        }
      : async () => {}
  );
  const flow = { service, owner, wallet };
  const lotsBefore = await lotCount(id);
  const savedAtLoad = store.map.size;
  await setBlockTime(options.blockTime);
  try {
    await wallet.session.connect();
    const marks: Record<string, number> = { pageStart: performance.now() };
    const page = await perf.tagged(`${label}:page`, async () => {
      const snapshot = await refresh(service, id, 0n);
      const reads = await readsAfterSnapshot(service, id, snapshot);
      // useTransactionOutcomes: observe(account) recovers saved checkpoints. TransactionFlow stays disabled while any is "recovery".
      await perf.tagged("recover", () => owner.recover(chain.buyer));
      await service.pending({ wallet: wallet.session });
      await reads.artwork;
      return { snapshot, ...reads };
    });
    marks.pageEnd = performance.now();
    expect(page.snapshot.packs).toHaveLength(5);
    expect(page.state.usdcAllowance).toBeLessThan(page.quote.totalUsdc);
    marks.click = performance.now();
    const approval = await perf.tagged(`${label}:approve`, () =>
      clickSubmit(flow, { kind: "approveUsdc", id, packId: PACK, quantity: QTY })
    );
    marks.approvalReceipt = performance.now();
    if (approval.kind !== "terminal" || approval.confirmation.kind !== "confirmed") throw new Error(`Approval ended as ${approval.kind}.`);
    const approvalBlock = approval.confirmation.blockNumber;
    let artworkAfterApproval: Promise<unknown> = Promise.resolve();
    const purchase = await perf.tagged(`${label}:after`, async () => {
      // BuyerActions.approved -> onConfirmed -> refresh(confirmation.blockNumber); the new snapshot starts the reads.
      const snapshot = await refresh(service, id, approvalBlock);
      const reads = await readsAfterSnapshot(service, id, snapshot);
      artworkAfterApproval = reads.artwork;
      if (reads.state.usdcAllowance < reads.quote.totalUsdc) throw new Error("The approval is not visible to the account read.");
      marks.buyMount = performance.now();
      return perf.tagged("buy", async () => {
        // The purchase TransactionFlow mounts with submitOnMount: its mount effect reads the journal, then prepare(true, true).
        await service.pending({ wallet: wallet.session });
        return clickSubmit(flow, {
          kind: "buyMembership",
          id,
          packId: PACK,
          quantity: QTY,
          acceptedTerms: snapshot.policy.termsHash,
          agreements: { terms: true, rules: true, age: true },
          payment: { kind: "usdc" }
        });
      });
    });
    marks.buyReceipt = performance.now();
    await artworkAfterApproval;
    if (purchase.kind !== "terminal" || purchase.confirmation.kind !== "confirmed") throw new Error(`Purchase ended as ${purchase.kind}.`);
    // Buy again acknowledges the purchase receipt only (RaffleWorkspace.tsx buyAgain).
    await owner.acknowledge(purchase, wallet.session);
    const kindOf = (hash: string) =>
      hash === approval.submitted.hash.toLowerCase() ? "approval" : hash === purchase.submitted.hash.toLowerCase() ? "purchase" : "earlier";
    const savedAfterBuyAgain = tally([...store.map.values()].map(kindOf));
    const [approvalPrompt, buyPrompt] = wallet.sends;
    const records = runRecords(label);
    const windows: Record<string, WindowSummary> = {
      pageLoad: summarize(inWindow(records, marks.pageStart, marks.pageEnd), marks.pageStart, marks.pageEnd, wallet.calls),
      clickToApprovalPrompt: summarize(inWindow(records, marks.click, approvalPrompt), marks.click, approvalPrompt, wallet.calls),
      approvalPromptToReceipt: summarize(
        inWindow(records, approvalPrompt, marks.approvalReceipt),
        approvalPrompt,
        marks.approvalReceipt,
        wallet.calls
      ),
      approvalReceiptToBuyPrompt: summarize(
        inWindow(records, marks.approvalReceipt, buyPrompt),
        marks.approvalReceipt,
        buyPrompt,
        wallet.calls
      ),
      refreshAndReadsAfterApproval: summarize(
        inWindow(records, marks.approvalReceipt, marks.buyMount),
        marks.approvalReceipt,
        marks.buyMount,
        wallet.calls
      ),
      buyMountToBuyPrompt: summarize(inWindow(records, marks.buyMount, buyPrompt), marks.buyMount, buyPrompt, wallet.calls),
      buyPromptToReceipt: summarize(inWindow(records, buyPrompt, marks.buyReceipt), buyPrompt, marks.buyReceipt, wallet.calls)
    };
    return {
      label,
      raffle: id.toString(),
      priorPurchases: Number(lotsBefore),
      latencyMs: options.latencyMs,
      blockTimeS: options.blockTime,
      client: { pollingInterval: client.pollingInterval, cacheTime: client.cacheTime },
      savedCheckpointsAtLoad: savedAtLoad,
      savedAfterBuyAgain,
      calls: {
        clickToApprovalPrompt: countedCalls(label, marks.click, approvalPrompt),
        approvalReceiptToBuyPrompt: countedCalls(label, marks.approvalReceipt, buyPrompt),
        buyMountToBuyPrompt: countedCalls(label, marks.buyMount, buyPrompt)
      },
      windows,
      raw: compact(records, marks.pageStart)
    };
  } finally {
    await setBlockTime(null);
  }
}
type VisitResult = Awaited<ReturnType<typeof buyVisit>>;

/** A new document load's outcome owner recovering `hashes` saved as checkpoints, as observe(account) does. */
async function recoveryLoad(label: string, hashes: readonly Hex[], latencyMs: number, blockTime: number | null) {
  recorder.latencyMs = latencyMs;
  const store = memoryStorage();
  for (const value of hashes) store.map.set(checkpointKey(chain.buyer, value), value.toLowerCase());
  const { service } = browserService();
  const owner = createTransactionOutcomes(outcomeService(service), () => store.storage);
  const timeline: { at: number; recovering: number }[] = [];
  const unsubscribe = owner.subscribe(() => {
    timeline.push({ at: performance.now(), recovering: owner.getSnapshot(chain.buyer).filter(item => item.kind === "recovery").length });
  });
  await setBlockTime(blockTime);
  const started = performance.now();
  try {
    await perf.tagged(`${label}:recover`, () => owner.recover(chain.buyer));
  } finally {
    await setBlockTime(null);
  }
  const ended = performance.now();
  unsubscribe();
  const records = runRecords(label);
  const perCheckpoint = new Map<string, number>();
  for (const record of records) {
    const match = /inspect=(0x[0-9a-f]{64})/.exec(record.tag);
    const key = match ? match[1] : "outside an inspection";
    perCheckpoint.set(key, (perCheckpoint.get(key) ?? 0) + 1);
  }
  const counts = [...perCheckpoint.entries()].filter(([key]) => key.startsWith("0x")).map(([, value]) => value);
  const outcomes = owner.getSnapshot(chain.buyer);
  const lastRecovering = timeline.filter(point => point.recovering > 0).at(-1)?.at ?? started;
  const firstIdle = timeline.find(point => point.at >= lastRecovering && point.recovering === 0)?.at ?? null;
  return {
    label,
    saved: hashes.length,
    latencyMs,
    blockTimeS: blockTime,
    summary: summarize(records, started, ended),
    inspections: counts.length,
    requestsPerInspection: {
      min: Math.min(...counts),
      median: median(counts),
      max: Math.max(...counts),
      histogram: tally(counts.map(String))
    },
    requestsOutsideInspections: perCheckpoint.get("outside an inspection") ?? 0,
    attestations: countedCalls(label).attest ?? 0,
    // TransactionFlow's activeOutcome (and RaffleWorkspace's walletBusy) hold while any outcome is "recovery".
    controlsBlockedMs: firstIdle === null ? null : round(firstIdle - started),
    outcomeKinds: tally(outcomes.map(item => item.kind)),
    raw: compact(records, started)
  };
}
type RecoveryResult = Awaited<ReturnType<typeof recoveryLoad>>;

// ---- Seeding ----
async function act(action: WorkflowAction, account: Address) {
  const wallet = chain.wallet(account).session;
  await wallet.connect();
  const prepared = await chain.service.prepare({ action, wallet });
  const submitted = await chain.service.submit({ prepared, wallet });
  await chain.mine();
  await chain.mine();
  const confirmed = await chain.service.confirm({ transaction: submitted, timeoutMs: 5_000 });
  if (confirmed.kind !== "confirmed") throw new Error(`Seeding action ${action.kind} ended as ${confirmed.kind}.`);
}
async function openRaffle(tokenId: bigint) {
  await chain.write(chain.nft, "mint", [chain.seller, tokenId]);
  const block = await chain.client.getBlock();
  await act(
    {
      kind: "createDraft",
      draft: {
        nft: chain.nft.address,
        tokenId,
        salesEnd: block.timestamp + 30n * 86_400n,
        reserveNonce: keccak256(toBytes(`g3-nonce-${tokenId}`)),
        reserveCommit: keccak256(toBytes(`g3-commit-${tokenId}`)),
        title: `G3 perf ${tokenId}`,
        packs: standardMembershipPacks(() => ({ priceUsdc: PRICE, bonusEntries: 1, maxSupply: MAX_SUPPLY }))
      }
    },
    chain.seller
  );
  const id = (await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "nextId" })) - 1n;
  await act({ kind: "approvePrize", id }, chain.seller);
  await act({ kind: "escrow", id }, chain.seller);
  await chain.admit(id);
  await act({ kind: "open", id, expectedPolicyHash: (await chain.service.openingPolicy()).hash }, chain.seller);
  return id;
}
const rawSend = async (from: Address, to: Address, data: Hex) =>
  (await chain.rpc("eth_sendTransaction", [{ from, to, data, gas: "0x989680" }])) as Hex;

describe.runIf(enabled)("G3 transaction path performance (app audit)", () => {
  let raffleFresh = 0n,
    raffleBusy = 0n,
    terms: Hex = "0x";
  const results = {
    group: "G3-transaction-path",
    revision: process.env.G3_REVISION ?? "70d7641",
    startedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      viem: enabled ? (JSON.parse(readFileSync("node_modules/viem/package.json", "utf8")) as { version: string }).version : null,
      anvil: enabled ? execFileSync("anvil", ["--version"], { encoding: "utf8" }).split("\n")[0] : null,
      client:
        "createPublicClient({ transport: browserReadTransport(url, null) }) as lib/chain/browser.ts builds it: http timeout 15 s, retryCount 1, no chain, default pollingInterval and cacheTime",
      counting:
        "fetch interceptor under viem's http transport: one record per HTTP JSON-RPC request after viem's in-flight dedupe; latency is added before forwarding, once per request",
      wallet:
        "WalletSession over a counting fixture provider; eth_chainId and eth_accounts are answered locally like an injected wallet, eth_sendTransaction goes to Anvil",
      notes: [
        "Other agents ran tests and dev servers on this machine at the same time; wall times are medians and include that noise.",
        "Anvil blocks carry few transactions, so eth_getBlockByNumber bytes are far below mainnet or Sepolia blocks with hundreds of transaction hashes.",
        "The drivers repeat the calls TransactionFlow, BuyerActions and RaffleWorkspace make; React scheduling and the 15 s poll are not run."
      ]
    },
    setup: {} as Record<string, unknown>,
    buyVisits: [] as VisitResult[],
    accumulation: [] as VisitResult[],
    readFromBlockLag: [] as Record<string, unknown>[],
    recovery: [] as RecoveryResult[],
    overflow: null as RecoveryResult | null,
    summary: {} as Record<string, unknown>
  };
  const recoveryHashes: Hex[] = [];
  /** P3: nothing is mined between prepare and submit on the static chain, so each prompt sends the build its prepare made. */
  function expectOneBuildPerPrompt(prefix: string) {
    const visits = results.buyVisits.filter(visit => visit.label.startsWith(prefix));
    expect(visits.map(visit => [visit.label, visit.calls.clickToApprovalPrompt.build, visit.calls.buyMountToBuyPrompt.build])).toEqual(
      visits.map(visit => [visit.label, 1, 1])
    );
    for (const visit of visits)
      for (const name of ["clickToApprovalPrompt", "buyMountToBuyPrompt"] as const) {
        expect(visit.windows[name].requests, `${visit.label} ${name} requests`).toBeLessThanOrEqual(48);
        expect(visit.windows[name].sequentialRoundTrips, `${visit.label} ${name} round trips`).toBeLessThanOrEqual(24);
      }
  }

  beforeAll(async () => {
    chain = await localChain();
    measuredUrl = `${chain.url}${MARK}`;
    globalThis.fetch = interceptor as typeof fetch;
    const seedStarted = performance.now();
    await chain.write(chain.usdc, "mint", [chain.buyer, 10_000_000_000n]);
    raffleFresh = await openRaffle(9_001n);
    raffleBusy = await openRaffle(9_002n);
    terms = (await chain.service.readRaffle({ id: raffleBusy })).policy.termsHash;
    // 1,000 purchases from another account, spread over the five tiers.
    const accounts = ((await chain.rpc("eth_accounts")) as string[]).map(value => getAddress(value));
    const seeder = accounts[5];
    await chain.write(chain.usdc, "mint", [seeder, 100_000_000_000n]);
    await rawSend(
      seeder,
      chain.usdc.address,
      encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [chain.raffle.address, maxUint256] })
    );
    for (let i = 0; i < PRIOR_PURCHASES; i++)
      await rawSend(
        seeder,
        chain.raffle.address,
        encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [raffleBusy, i % 5, 1, terms] })
      );
    await chain.mine();
    expect(await lotCount(raffleBusy)).toBe(BigInt(PRIOR_PURCHASES));
    expect(await lotCount(raffleFresh)).toBe(0n);
    results.setup = {
      raffleWithoutPurchases: raffleFresh.toString(),
      raffleWithPurchases: raffleBusy.toString(),
      priorPurchases: PRIOR_PURCHASES,
      tiers: 5,
      seedMs: round(performance.now() - seedStarted),
      runtimeBytes: (await chain.client.getCode({ address: chain.raffle.address }))!.length / 2 - 1
    };
  }, 600_000);

  afterAll(() => {
    globalThis.fetch = realFetch;
    chain?.close();
    results.summary = summarizeAll(results);
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(
      OUT,
      JSON.stringify(
        { ...results, finishedAt: new Date().toISOString() },
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        1
      )
    );
  });

  it("buy visit on a raffle with no prior purchases, static chain, 0/100/200 ms latency", async () => {
    for (let rep = 1; rep <= REPS; rep++)
      for (const latency of LATENCIES) {
        results.buyVisits.push(await buyVisit(`visit-fresh-${latency}ms-r${rep}`, raffleFresh, { latencyMs: latency, blockTime: null }));
      }
    expectOneBuildPerPrompt("visit-fresh-");
  }, 1_800_000);

  it("buy visit on a raffle with 1,000 prior purchases, static chain", async () => {
    for (let rep = 1; rep <= REPS; rep++)
      for (const latency of LATENCIES.slice(0, 2)) {
        results.buyVisits.push(await buyVisit(`visit-busy-${latency}ms-r${rep}`, raffleBusy, { latencyMs: latency, blockTime: null }));
      }
    expectOneBuildPerPrompt("visit-busy-");
  }, 1_800_000);

  it("buy visit with 1 s and 12 s interval blocks, 100 ms latency, 2 confirmations", async () => {
    for (const blockTime of BLOCK_TIMES)
      for (let rep = 1; rep <= REPS; rep++) {
        results.buyVisits.push(await buyVisit(`visit-interval${blockTime}s-100ms-r${rep}`, raffleFresh, { latencyMs: 100, blockTime }));
      }
  }, 1_800_000);

  it("Buy again leaves no saved checkpoint, because the confirmed purchase releases its approval's", async () => {
    const store = memoryStorage();
    for (let visit = 1; visit <= 3; visit++)
      results.accumulation.push(await buyVisit(`accumulate-${visit}`, raffleFresh, { latencyMs: 0, blockTime: null, storage: store }));
    expect(results.accumulation.map(item => item.savedCheckpointsAtLoad)).toEqual([0, 0, 0]);
    expect(results.accumulation.map(item => item.savedAfterBuyAgain)).toEqual([{}, {}, {}]);
  }, 600_000);

  it("readFromBlock stops a superseded quote while 'latest' is one block behind", async () => {
    for (let rep = 1; rep <= REPS; rep++) {
      const label = `lag-r${rep}`;
      recorder.latencyMs = 0;
      const { service } = browserService();
      const snapshot = await perf.tagged(`${label}:refresh`, () => refresh(service, raffleFresh, 0n));
      let attempts = 0,
        current = true;
      recorder.lag = { prefix: `${label}:stale`, blocks: 1n };
      const started = performance.now();
      const stale = perf
        .tagged(`${label}:stale`, () =>
          readFromBlock(
            async () => {
              const quote = await service.quoteMembership({ id: raffleFresh, packId: PACK, quantity: QTY });
              attempts += 1;
              return quote;
            },
            snapshot.block.number,
            undefined,
            undefined,
            () => current
          )
        )
        .then(
          () => "resolved",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );
      while (attempts < 1) await sleep(2);
      // The quote effect re-runs (here a quantity change) once the first attempt has missed the block. Its request version
      // changes, so the old loop stops.
      current = false;
      const supersededAt = performance.now();
      const replacement = await perf.tagged(`${label}:replacement`, () =>
        readFromBlock(() => service.quoteMembership({ id: raffleFresh, packId: PACK, quantity: QTY + 1 }), snapshot.block.number)
      );
      const replacementAt = performance.now();
      const staleOutcome = await stale;
      const staleAt = performance.now();
      recorder.lag = null;
      const records = runRecords(label),
        staleRecords = records.filter(record => phaseOf(record).startsWith("stale"));
      const afterSupersede = staleRecords.filter(record => record.start >= supersededAt);
      results.readFromBlockLag.push({
        label,
        attempts,
        staleOutcome,
        replacementBlock: replacement.block.number.toString(),
        snapshotBlock: snapshot.block.number.toString(),
        staleLoop: summarize(staleRecords, started, staleAt),
        staleRequestsAfterSupersede: afterSupersede.length,
        staleResponseBytesAfterSupersede: sum(afterSupersede.map(record => record.responseBytes)),
        staleMsAfterSupersede: round(staleAt - supersededAt),
        replacementMs: round(replacementAt - supersededAt),
        replacement: summarize(
          records.filter(record => phaseOf(record).startsWith("replacement")),
          supersededAt,
          replacementAt
        ),
        attestations: countedCalls(label).attest ?? 0
      });
    }
    expect(results.readFromBlockLag.map(item => item.staleRequestsAfterSupersede)).toEqual(Array(REPS).fill(0));
  }, 600_000);

  it("seeds saved outcomes: real approvals and purchases from the buyer", async () => {
    // Pairs of exact approval and purchase, like the buy flow; the odd one out resets the allowance to zero.
    const purchase = encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [raffleBusy, PACK, QTY, terms] });
    for (let i = 0; i < 101; i++) {
      const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [chain.raffle.address, i === 100 ? 0n : TOTAL] });
      recoveryHashes.push(
        i % 2 === 0 ? await rawSend(chain.buyer, chain.usdc.address, approve) : await rawSend(chain.buyer, chain.raffle.address, purchase)
      );
    }
    await chain.mine();
    await chain.mine();
    const receipts = await Promise.all(recoveryHashes.map(value => chain.client.getTransactionReceipt({ hash: value })));
    expect(receipts.every(receipt => receipt.status === "success")).toBe(true);
  }, 600_000);

  it("recovers H = 1, 20, 100 saved outcomes on a new document load at 0/100/200 ms latency", async () => {
    for (let rep = 1; rep <= REPS; rep++)
      for (const latency of LATENCIES)
        for (const size of HISTORY_SIZES) {
          results.recovery.push(await recoveryLoad(`recover-${size}-${latency}ms-r${rep}`, recoveryHashes.slice(0, size), latency, null));
        }
    if (!QUICK)
      for (let rep = 1; rep <= REPS; rep++)
        results.recovery.push(await recoveryLoad(`recover-100-100ms-interval12s-r${rep}`, recoveryHashes.slice(0, 100), 100, 12));
    results.overflow = await recoveryLoad("recover-101-0ms", recoveryHashes.slice(0, 101), 0, null);
    // Confirmed receipts do not count toward the 100 checkpoints one load reads, so the 101st is read too and nothing blocks.
    expect(results.overflow.outcomeKinds).toEqual({ terminal: 101 });
  }, 3_600_000);
});

/** Medians per configuration, so the report can quote one number per cell. */
function summarizeAll(results: {
  buyVisits: VisitResult[];
  accumulation: VisitResult[];
  recovery: RecoveryResult[];
  readFromBlockLag: Record<string, unknown>[];
}) {
  const visitGroups = new Map<string, VisitResult[]>();
  for (const visit of results.buyVisits) {
    const key = visit.label.replace(/-r\d+$/, "");
    visitGroups.set(key, [...(visitGroups.get(key) ?? []), visit]);
  }
  const windows = [
    "pageLoad",
    "clickToApprovalPrompt",
    "approvalPromptToReceipt",
    "approvalReceiptToBuyPrompt",
    "refreshAndReadsAfterApproval",
    "buyMountToBuyPrompt",
    "buyPromptToReceipt"
  ] as const;
  const visits = Object.fromEntries(
    [...visitGroups.entries()].map(([key, group]) => [
      key,
      Object.fromEntries(
        windows.map(name => {
          const values = group.map(visit => visit.windows[name]);
          const spread = (pick: (value: WindowSummary) => number) => ({
            median: median(values.map(pick)),
            min: Math.min(...values.map(pick)),
            max: Math.max(...values.map(pick))
          });
          return [
            name,
            {
              reps: group.length,
              requests: spread(value => value.requests),
              distinctRequests: spread(value => value.distinctRequests),
              sequentialRoundTrips: spread(value => value.sequentialRoundTrips),
              wallMs: spread(value => value.wallMs),
              responseBytes: spread(value => value.responseBytes),
              raffleCodeReads: spread(value => value.raffleCodeReads),
              repeatedPinned: spread(value => value.repeatedPinned),
              repeatedLatest: spread(value => value.repeatedLatest)
            }
          ];
        })
      )
    ])
  );
  const recoveryGroups = new Map<string, RecoveryResult[]>();
  for (const load of results.recovery) {
    const key = load.label.replace(/-r\d+$/, "");
    recoveryGroups.set(key, [...(recoveryGroups.get(key) ?? []), load]);
  }
  const recovery = Object.fromEntries(
    [...recoveryGroups.entries()].map(([key, group]) => [
      key,
      {
        reps: group.length,
        saved: group[0].saved,
        latencyMs: group[0].latencyMs,
        blockTimeS: group[0].blockTimeS,
        requests: median(group.map(load => load.summary.requests)),
        requestsMin: Math.min(...group.map(load => load.summary.requests)),
        requestsMax: Math.max(...group.map(load => load.summary.requests)),
        sequentialRoundTrips: median(group.map(load => load.summary.sequentialRoundTrips)),
        wallMs: median(group.map(load => load.summary.wallMs)),
        controlsBlockedMs: median(group.map(load => load.controlsBlockedMs ?? NaN)),
        responseBytes: median(group.map(load => load.summary.responseBytes)),
        getCode: median(group.map(load => load.summary.getCode.count)),
        requestsPerInspectionMedian: median(group.map(load => load.requestsPerInspection.median ?? NaN)),
        repeatedPinned: median(group.map(load => load.summary.repeatedPinned))
      }
    ])
  );
  return {
    visits,
    recovery,
    accumulation: results.accumulation.map(visit => ({
      label: visit.label,
      savedAtLoad: visit.savedCheckpointsAtLoad,
      savedAfterBuyAgain: visit.savedAfterBuyAgain,
      pageLoadRequests: visit.windows.pageLoad.requests,
      pageLoadByPhase: visit.windows.pageLoad.byPhase
    })),
    lag: results.readFromBlockLag.map(item => ({
      label: item.label,
      attempts: item.attempts,
      staleOutcome: item.staleOutcome,
      staleRequestsAfterSupersede: item.staleRequestsAfterSupersede,
      staleMsAfterSupersede: item.staleMsAfterSupersede
    }))
  };
}
