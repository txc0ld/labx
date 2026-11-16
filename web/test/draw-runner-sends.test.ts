/**
 * Draw runner sends (app audit 2026-11-14): the record of every transaction the runner signs for a nonce and how a
 * stuck one is replaced (docs/audits/state-machines.md server part, issue 2 and known limit 3), which receipt decides a
 * step's outcome (AA-34), and which status a run reports when its last store write fails (AA-33).
 *
 * The runner signs and broadcasts in two DrawChain calls, sign and broadcast, and stores a signed transaction before
 * it broadcasts it. The fake chain also offers send, the single call the runner made before that split, built from the
 * same two calls, so every sequence here also runs against the earlier runner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  encodeFunctionData,
  formatGwei,
  http,
  keccak256,
  pad,
  parseEther,
  parseGwei,
  toHex,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { raffleAbi } from "../lib/chain/abi";
import type { PreparedAction, RaffleSnapshot } from "../lib/chain/types";
import { createDrawChain } from "../lib/draw-runner/chain";
import { finalPhase, mayNeedRunner, scanRaffles, type RunnerAction } from "../lib/draw-runner/decide";
import { errorCategory } from "../lib/draw-runner/errors";
import { createDrawCronHandler, runnerAccount } from "../lib/draw-runner/http";
import { LEASE_BUCKET_MS, type DrawChain, type Quote, type RunItem, type RunReport, type SendResult } from "../lib/draw-runner/run";
import type { Store } from "../lib/points";
import { MemoryStore } from "../lib/store";

// Anvil's public test mnemonic. This key holds nothing outside a local test chain.
const anvil = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 5 });
const anvilKey = anvil.getHdKey().privateKey;
if (!anvilKey) throw new Error("Anvil key missing.");
const runnerKey = toHex(anvilKey);
const account = runnerAccount(runnerKey)!;
const runner = account.address;
const contract: Address = "0x5555555555555555555555555555555555555555";
const seller: Address = "0x1111111111111111111111111111111111111111";
const owner: Address = "0x3333333333333333333333333333333333333333";
const secret = "draw-cron-secret-0123456789";
const GRACE = 7n * 86_400n,
  SALES_END = 1_000_000n;
// 200 s into a five-minute bucket, so a 56 s run ends inside it.
const START = 1_700_000_000_000;
/** The start of the kth scheduled run, each in its own lease bucket. */
const at = (k: number) => START + k * LEASE_BUCKET_MS;
/** The earlier runner's record of its last send, which the runner reads as slot 0 of the record for that send's nonce. */
const LAST_SEND_KEY = "draw-runner:last-send";
/** The runner's own record slot `slot`, from 1, for `nonce`. */
const slotKey = (nonce: number, slot: number) => `draw-runner:send:${runner.toLowerCase()}:${nonce}:${slot}`;
/** Every key of the runner's send record. */
const isRecordKey = (key: string) => key === LAST_SEND_KEY || key.startsWith("draw-runner:send:");
const policy = {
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
};
const manifest = {
  chainId: 31337 as const,
  version: 3 as const,
  address: contract,
  usdc: seller,
  runtimeCodeHash: zeroHash,
  deploymentBlock: 0n,
  expectedOwner: owner,
  expectedPolicy: policy
};

type FakeRaffle = { phase: number; lots: bigint; cursor: bigint; snapshotted: boolean };
function snapshotOf(id: bigint, r: FakeRaffle): RaffleSnapshot {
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
      phase: r.phase,
      escrowed: true,
      snapshotted: r.snapshotted,
      revealed: false,
      reserveNonce: zeroHash,
      reserveCommit: zeroHash,
      publicHash: zeroHash,
      lotCursor: r.cursor,
      snapshotTotal: r.snapshotted ? r.lots : 0n,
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
    policy,
    lotCount: r.lots,
    paused: false,
    owner,
    ethEnabled: false,
    accounting: { grossPrincipal: 2_000_000n, buyerFees: 40_000n },
    drawStartGrace: GRACE,
    randomnessGrace: GRACE,
    revealGrace: GRACE
  };
}
function advance(r: FakeRaffle, action: RunnerAction) {
  if (action.kind === "close") r.phase = 2;
  if (action.kind === "snapshot") {
    r.cursor += action.maxSteps;
    if (r.cursor >= r.lots) r.snapshotted = true;
  }
  if (action.kind === "requestRandomness") r.phase = 3;
  if (action.kind === "settle") r.phase = 5;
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
const fees = (maxFee: string, tip: string): Quote => ({
  gasLimit: 100_000n,
  maxFeePerGas: parseGwei(maxFee),
  maxPriorityFeePerGas: parseGwei(tip)
});

/** One transaction the runner signed. */
type Version = { hash: Hex; action: RunnerAction; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
/** What becomes of a broadcast. Broadcasts past the script are answered. */
type Delivery =
  | "answered"
  /** The node takes the transaction into its pool, and its answer is lost in transit. */
  | "answer lost"
  /** The request is lost before it reaches the node. */
  | "lost in transit"
  /** The node answers with an error it explains, so the transaction is in no pool. */
  | "refused"
  /** The run is killed right after signing, before anything is stored or broadcast. */
  | "killed after signing"
  /** The run is killed after signing and storing the transaction, before the request leaves. */
  | "killed before broadcast"
  /** The node takes the transaction into its pool, and the run is killed before the answer arrives. */
  | "killed after broadcast";
/** A step, its nonce and its fees in gwei, as each broadcast is listed. */
const label = (version: Version) =>
  `${version.action.kind}:${version.nonce}:${formatGwei(version.maxFeePerGas)}:${formatGwei(version.maxPriorityFeePerGas)}`;
/** A send as the runner's record lists it. */
const listed = (version: Version) => ({
  hash: version.hash,
  maxFeePerGas: version.maxFeePerGas.toString(),
  maxPriorityFeePerGas: version.maxPriorityFeePerGas.toString()
});

/**
 * One open raffle on a chain of one or more nodes. Each node holds at most one of the runner's transactions per nonce
 * and takes another at that nonce only when it raises both fees by a tenth, as geth does. Reads and broadcasts go to
 * the nodes the test picks. Transactions stay pending unless `mine` is set, which mines each one a node takes.
 */
function poolChain({ nodes = 1, onAccept }: { nodes?: number; onAccept?: (version: Version) => void } = {}) {
  const raffle: FakeRaffle = { phase: 1, lots: 2n, cursor: 0n, snapshotted: false };
  const state = {
    latest: 0,
    quote: fees("2", "1"),
    readFrom: 0,
    sendTo: 0,
    mine: false,
    nodes: Array.from({ length: nodes }, () => new Map<number, Version>()),
    deliveries: [] as Delivery[]
  };
  const signed = new Map<Hex, Version>();
  const broadcasts: string[] = [];
  const mined = new Set<Hex>();
  let broadcastCalls = 0;
  /** Mines `version` at its nonce. Every node drops what it held at that nonce. */
  function mineVersion(version: Version, succeeded = true) {
    state.latest = version.nonce + 1;
    mined.add(version.hash);
    for (const node of state.nodes) for (const nonce of [...node.keys()]) if (nonce < state.latest) node.delete(nonce);
    if (succeeded) advance(raffle, version.action);
  }
  function deliver(version: Version): SendResult {
    const node = state.nodes[state.sendTo],
      held = node.get(version.nonce);
    // "nonce too low" and "already known" leave the outcome unknown.
    if (version.nonce < state.latest || held?.hash === version.hash) return { kind: "unknown", hash: version.hash, error: "NonceTooLow" };
    // "replacement transaction underpriced" is a node error the runner does not recognize.
    if (
      held &&
      (version.maxFeePerGas * 10n < held.maxFeePerGas * 11n || version.maxPriorityFeePerGas * 10n < held.maxPriorityFeePerGas * 11n)
    )
      return { kind: "unknown", hash: version.hash, error: "Rpc" };
    node.set(version.nonce, version);
    onAccept?.(version);
    if (state.mine) mineVersion(version);
    return { kind: "sent", hash: version.hash };
  }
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
          return snapshotOf(id, raffle).raffle;
        },
        keep: r => mayNeedRunner(r, { now: SALES_END + 1n, drawStartGrace: GRACE, revealGrace: GRACE }),
        final: finalPhase
      });
    },
    async read(id) {
      return snapshotOf(id, raffle);
    },
    async prepare(action) {
      return prepared(action);
    },
    async balance() {
      return parseEther("1");
    },
    async nonces() {
      return { latest: state.latest, pending: state.latest + (state.nodes[state.readFrom].has(state.latest) ? 1 : 0) };
    },
    async quote() {
      return state.quote;
    },
    async pendingAt(hash, nonce) {
      return nonce === state.latest && state.nodes[state.readFrom].get(nonce)?.hash === hash;
    },
    async sign(call, nonce, quote) {
      const serializedTransaction = await account.signTransaction({
        type: "eip1559",
        chainId: 31337,
        to: call.to,
        data: call.data,
        value: 0n,
        nonce,
        gas: quote.gasLimit,
        maxFeePerGas: quote.maxFeePerGas,
        maxPriorityFeePerGas: quote.maxPriorityFeePerGas
      });
      const hash = keccak256(serializedTransaction);
      signed.set(hash, {
        hash,
        action: call.action as RunnerAction,
        nonce,
        maxFeePerGas: quote.maxFeePerGas,
        maxPriorityFeePerGas: quote.maxPriorityFeePerGas
      });
      if (state.deliveries[0] === "killed after signing") {
        state.deliveries.shift();
        return new Promise<never>(() => {});
      }
      return { hash, serializedTransaction };
    },
    async broadcast({ hash }) {
      broadcastCalls++;
      const version = signed.get(hash)!,
        delivery = state.deliveries.shift() ?? "answered";
      if (delivery === "killed before broadcast") return new Promise<never>(() => {});
      broadcasts.push(label(version));
      if (delivery === "lost in transit") return { kind: "unknown", hash, error: "Timeout" };
      if (delivery === "refused") return { kind: "refused", error: "Rpc" };
      const answer = deliver(version);
      if (delivery === "killed after broadcast") return new Promise<never>(() => {});
      return delivery === "answer lost" && answer.kind === "sent" ? { kind: "unknown", hash, error: "Timeout" } : answer;
    },
    async wait(hash) {
      if (mined.has(hash)) return "succeeded";
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    }
  };
  // The runner before the split made one call, send, that signed and broadcast. This keeps the sequences runnable against it.
  Object.assign(chain, {
    async send(call: PreparedAction, nonce: number, quote: Quote, timeoutMs: number) {
      return chain.broadcast(await chain.sign(call, nonce, quote), timeoutMs);
    }
  });
  return {
    chain,
    state,
    raffle,
    broadcasts,
    mineVersion,
    /** Every transaction signed so far, in signing order. */
    versions: () => [...signed.values()],
    broadcastCalls: () => broadcastCalls,
    /** What each node holds at nonce 0. */
    held: () =>
      state.nodes.map(node => {
        const version = node.get(0);
        return version ? label(version) : null;
      })
  };
}

function request() {
  return new Request("https://labx.example/api/cron/draw", { headers: { Authorization: `Bearer ${secret}` } });
}
async function run(chain: DrawChain, store: Store, start: number): Promise<RunReport> {
  return (await createDrawCronHandler({ store: () => store, chain: async () => chain, now: () => start })(request())).json();
}
const outcomes = (body: { items: RunItem[] }) => body.items.map(item => `${item.id}:${item.action}:${item.outcome}:${item.error}`);
/** What the runner's own slots record for `nonce`, in slot order up to the first empty slot. */
async function recorded(store: Store, nonce = 0) {
  const sends: unknown[] = [];
  for (let slot = 1; ; slot++) {
    const value = await store.get(slotKey(nonce, slot));
    if (value === null) return sends;
    sends.push(JSON.parse(value));
  }
}
const waiting = { ok: false, status: "pending-transaction" } as const;

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", secret);
  vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", runnerKey);
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("draw runner replacement of its own transactions (state-machines.md issue 2)", () => {
  it("replaces the transaction the node holds when its replacement was lost in transit, at unchanged fees", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, versions } = poolChain();
    expect(await run(chain, store, at(0))).toMatchObject({ ...waiting, sends: 1 });
    state.quote = fees("20", "1");
    state.deliveries.push("lost in transit");
    expect(await run(chain, store, at(1))).toMatchObject({ ...waiting, sends: 1 });
    const afterLoss = await recorded(store);

    // The node still holds the first close. Fees have not moved, so the replacement is the same transaction again.
    state.mine = true;
    const body = await run(chain, store, at(2));
    expect(body).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:2:1", "close:0:20:1.1", "close:0:20:1.1", "snapshot:1:20:1", "requestRandomness:2:20:1"]);
    expect(outcomes(body)).toEqual(["1:close:succeeded:null", "1:snapshot:succeeded:null", "1:requestRandomness:succeeded:null"]);
    const [close, replacement] = versions();
    expect(afterLoss).toEqual([listed(close), listed(replacement)]);
  });

  it("guard: replaces each of three replacements the node took without answering, bumping from the last one", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, held } = poolChain();
    await run(chain, store, at(0));
    for (const [k, maxFee] of [
      [1, "20"],
      [2, "25"],
      [3, "30"]
    ] as const) {
      state.quote = fees(maxFee, "1");
      state.deliveries.push("answer lost");
      expect(await run(chain, store, at(k))).toMatchObject({ ...waiting, sends: 1 });
    }
    expect(held()).toEqual(["close:0:30:1.331"]);
    state.quote = fees("35", "1");
    state.mine = true;
    expect(await run(chain, store, at(4))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual([
      "close:0:2:1",
      "close:0:20:1.1",
      "close:0:25:1.21",
      "close:0:30:1.331",
      "close:0:35:1.4641",
      "snapshot:1:35:1",
      "requestRandomness:2:35:1"
    ]);
  });

  it("replaces three unanswered replacements that two nodes took, whichever node it reads", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, held } = poolChain({ nodes: 2 });
    await run(chain, store, at(0));
    // The first replacement goes to the second node, which takes it without answering. Reads still come from the first.
    state.quote = fees("20", "1");
    state.sendTo = 1;
    state.deliveries.push("answer lost");
    expect(await run(chain, store, at(1))).toMatchObject({ ...waiting, sends: 1 });
    expect(held()).toEqual(["close:0:2:1", "close:0:20:1.1"]);
    // The first node holds the original. The replacement outbids both versions, and the second node takes it.
    state.quote = fees("25", "1");
    state.deliveries.push("answer lost");
    expect(await run(chain, store, at(2))).toMatchObject({ ...waiting, sends: 1 });
    expect(held()).toEqual(["close:0:2:1", "close:0:25:1.21"]);
    state.quote = fees("30", "1");
    state.sendTo = 0;
    state.deliveries.push("answer lost");
    expect(await run(chain, store, at(3))).toMatchObject({ ...waiting, sends: 1 });
    expect(held()).toEqual(["close:0:30:1.331", "close:0:25:1.21"]);
    // Read from the second node, the 25 gwei version is stuck. The replacement is the 30 gwei one the first node took.
    state.readFrom = state.sendTo = 1;
    state.mine = true;
    expect(await run(chain, store, at(4))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual([
      "close:0:2:1",
      "close:0:20:1.1",
      "close:0:25:1.21",
      "close:0:30:1.331",
      "close:0:30:1.331",
      "snapshot:1:30:1",
      "requestRandomness:2:30:1"
    ]);
  });

  it("replaces four unanswered replacements that three nodes took, whichever node it reads", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, held } = poolChain({ nodes: 3 });
    await run(chain, store, at(0));
    // Each replacement goes to another node, which takes it without answering, and the next run reads yet another.
    for (const [k, maxFee, readFrom, sendTo] of [
      [1, "20", 0, 1],
      [2, "25", 1, 2],
      [3, "30", 0, 0],
      [4, "35", 2, 1]
    ] as const) {
      state.quote = fees(maxFee, "1");
      state.readFrom = readFrom;
      state.sendTo = sendTo;
      state.deliveries.push("answer lost");
      expect(await run(chain, store, at(k))).toMatchObject({ ...waiting, sends: 1 });
    }
    expect(held()).toEqual(["close:0:30:1.331", "close:0:35:1.4641", "close:0:25:1.21"]);
    state.quote = fees("40", "1");
    state.readFrom = state.sendTo = 0;
    state.mine = true;
    expect(await run(chain, store, at(5))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual([
      "close:0:2:1",
      "close:0:20:1.1",
      "close:0:25:1.21",
      "close:0:30:1.331",
      "close:0:35:1.4641",
      "close:0:40:1.61051",
      "snapshot:1:40:1",
      "requestRandomness:2:40:1"
    ]);
  });

  it("replaces the transaction it holds when fees fall after a lost replacement, then outbids every version once they rise", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, held } = poolChain();
    await run(chain, store, at(0));
    state.quote = fees("20", "1");
    state.deliveries.push("lost in transit");
    await run(chain, store, at(1));
    // Fees fall to 10 gwei. The node holds the 2 gwei close, which the market has passed.
    state.quote = fees("10", "1");
    expect(await run(chain, store, at(2))).toMatchObject({ ...waiting, sends: 1 });
    expect(held()).toEqual(["close:0:10:1.1"]);
    // At 5 gwei the 10 gwei close can be mined, so it is left alone.
    state.quote = fees("5", "1");
    expect(await run(chain, store, at(3))).toMatchObject({ ...waiting, sends: 0 });
    state.quote = fees("25", "1");
    state.mine = true;
    expect(await run(chain, store, at(4))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual([
      "close:0:2:1",
      "close:0:20:1.1",
      "close:0:10:1.1",
      "close:0:25:1.21",
      "snapshot:1:25:1",
      "requestRandomness:2:25:1"
    ]);
  });

  it.each([
    ["was refused", "refused", ["close:0:30:1", "close:0:48:1.1", "close:0:49:1.1", "snapshot:1:49:1", "requestRandomness:2:49:1"]],
    [
      "was stored but never broadcast",
      "killed before broadcast",
      ["close:0:30:1", "close:0:49:1.1", "snapshot:1:49:1", "requestRandomness:2:49:1"]
    ]
  ] as const)("replaces the transaction the node holds under the fee cap when a 48 gwei replacement %s", async (_, delivery, expected) => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, broadcastCalls } = poolChain();
    state.quote = fees("30", "1");
    await run(chain, store, at(0));
    state.quote = fees("48", "1");
    state.deliveries.push(delivery);
    if (delivery === "refused") expect(await run(chain, store, at(1))).toMatchObject({ ok: false, status: "send-failed", sends: 0 });
    else {
      void run(chain, store, at(1));
      await vi.waitFor(() => expect(broadcastCalls()).toBe(2));
    }
    // Outbidding the 48 gwei send would take 52.8 gwei, over the cap, and no node holds it.
    state.quote = fees("49", "1");
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(expected);
  });

  it("replaces the transaction the node holds under the fee cap when an earlier 48 gwei send at its nonce was lost in transit", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts } = poolChain();
    state.quote = fees("48", "1");
    state.deliveries.push("lost in transit");
    expect(await run(chain, store, at(0))).toMatchObject({ ...waiting, sends: 1 });
    // The node never saw the 48 gwei close, so the next run sends the close afresh at the lower suggestion.
    state.quote = fees("30", "1");
    expect(await run(chain, store, at(1))).toMatchObject({ ...waiting, sends: 1 });
    state.quote = fees("49", "1");
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:48:1", "close:0:30:1", "close:0:49:1.1", "snapshot:1:49:1", "requestRandomness:2:49:1"]);
  });

  it("still outbids a send the node does not hold when that fits under the fee cap", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts } = poolChain();
    state.quote = fees("30", "1");
    await run(chain, store, at(0));
    state.quote = fees("40", "1");
    state.deliveries.push("refused");
    await run(chain, store, at(1));
    state.quote = fees("42", "1");
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:30:1", "close:0:40:1.1", "close:0:44:1.21", "snapshot:1:42:1", "requestRandomness:2:42:1"]);
  });
});

describe("draw runner record written before the broadcast (state-machines.md known limit 3)", () => {
  it("guard: sends a replacement in the next run when the run that signed it was killed before storing it", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, versions } = poolChain();
    await run(chain, store, at(0));
    state.quote = fees("20", "1");
    state.deliveries.push("killed after signing");
    void run(chain, store, at(1));
    await vi.waitFor(() => expect(versions()).toHaveLength(2));
    expect(broadcasts).toEqual(["close:0:2:1"]);
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:2:1", "close:0:20:1.1", "snapshot:1:20:1", "requestRandomness:2:20:1"]);
  });

  it("guard: sends at unchanged fees a replacement that was stored but never broadcast before its run was killed", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, broadcastCalls } = poolChain();
    await run(chain, store, at(0));
    state.quote = fees("20", "1");
    state.deliveries.push("killed before broadcast");
    void run(chain, store, at(1));
    await vi.waitFor(() => expect(broadcastCalls()).toBe(2));
    expect(broadcasts).toEqual(["close:0:2:1"]);
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:2:1", "close:0:20:1.1", "snapshot:1:20:1", "requestRandomness:2:20:1"]);
  });

  it("replaces a transaction whose run was killed after the node took it, because it was stored first", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, held } = poolChain();
    state.deliveries.push("killed after broadcast");
    void run(chain, store, at(0));
    await vi.waitFor(() => expect(held()).toEqual(["close:0:2:1"]));
    state.quote = fees("20", "1");
    state.mine = true;
    expect(await run(chain, store, at(1))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:2:1", "close:0:20:1.1", "snapshot:1:20:1", "requestRandomness:2:20:1"]);
  });

  it("broadcasts nothing while it cannot store the transaction it signed, and sends once it can", async () => {
    const memory = new MemoryStore();
    let failing = true;
    const store: Store = {
      get: key => memory.get(key),
      async set(key, value) {
        if (failing && isRecordKey(key)) throw new Error("store unavailable");
        return memory.set(key, value);
      },
      async setIfAbsent(entries) {
        if (failing && Object.keys(entries).some(isRecordKey)) throw new Error("store unavailable");
        return memory.setIfAbsent(entries);
      }
    };
    const { chain, state, broadcasts, held } = poolChain();
    const refused = await run(chain, store, at(0));
    expect(refused).toMatchObject({ ok: false, status: "interrupted", sends: 0, nextCursor: "1" });
    expect(outcomes(refused)).toEqual(["1:close:failed:Other"]);
    expect(broadcasts).toEqual([]);
    expect(held()).toEqual([null]);
    failing = false;
    state.mine = true;
    expect(await run(chain, store, at(1))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:2:1", "snapshot:1:2:1", "requestRandomness:2:2:1"]);
  });

  it("broadcasts nothing while it cannot read its record, and replaces the close another node holds once it can", async () => {
    const memory = new MemoryStore();
    let failing = false;
    const store: Store = {
      async get(key) {
        if (failing && isRecordKey(key)) throw new Error("store unavailable");
        return memory.get(key);
      },
      set: (key, value) => memory.set(key, value),
      setIfAbsent: entries => memory.setIfAbsent(entries)
    };
    const { chain, state, broadcasts, versions } = poolChain({ nodes: 2 });
    // The close goes to the second node, which takes it without answering. Reads come from the first, which holds nothing.
    state.sendTo = 1;
    state.deliveries.push("answer lost");
    expect(await run(chain, store, at(0))).toMatchObject({ ...waiting, sends: 1 });
    const [close] = versions();
    failing = true;
    state.quote = fees("20", "1");
    state.sendTo = 0;
    const refused = await run(chain, store, at(1));
    expect(refused).toMatchObject({ ok: false, status: "interrupted", sends: 0, nextCursor: "1" });
    expect(outcomes(refused)).toEqual(["1:close:failed:Other"]);
    expect(broadcasts).toEqual(["close:0:2:1"]);
    expect(await recorded(memory)).toEqual([listed(close)]);
    // Once the record can be read, a run that reads the second node finds the close there and replaces it.
    failing = false;
    state.readFrom = state.sendTo = 1;
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:2:1", "close:0:20:1.1", "snapshot:1:20:1", "requestRandomness:2:20:1"]);
  });

  it.each([
    ["its read of the second slot", false],
    ["its second read of a slot that another write took after its first", true]
  ] as const)("broadcasts nothing when %s fails, and replaces the close once it can", async (_, raced) => {
    const memory = new MemoryStore(),
      second = slotKey(0, 2);
    let failing = false;
    const store: Store = {
      async get(key) {
        if (failing && key === second && (!raced || (await memory.get(key)) !== null)) throw new Error("store unavailable");
        return memory.get(key);
      },
      set: (key, value) => memory.set(key, value),
      async setIfAbsent(entries) {
        // An overlapping write takes the second slot after the run read it empty.
        if (failing && raced && second in entries)
          await memory.set(
            second,
            JSON.stringify({
              hash: pad("0xbb", { size: 32 }),
              maxFeePerGas: parseGwei("3").toString(),
              maxPriorityFeePerGas: parseGwei("1").toString()
            })
          );
        return memory.setIfAbsent(entries);
      }
    };
    const { chain, state, broadcasts } = poolChain();
    expect(await run(chain, store, at(0))).toMatchObject({ ...waiting, sends: 1 });
    failing = true;
    state.quote = fees("20", "1");
    const refused = await run(chain, store, at(1));
    expect(refused).toMatchObject({ ok: false, status: "interrupted", sends: 0, nextCursor: "1" });
    expect(outcomes(refused)).toEqual(["1:close:failed:Other"]);
    expect(broadcasts).toEqual(["close:0:2:1"]);
    failing = false;
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:2:1", "close:0:20:1.1", "snapshot:1:20:1", "requestRandomness:2:20:1"]);
  });
});

describe("draw runner record when a record write that timed out commits later (XR-1)", () => {
  /** The runner's send record, whatever its keys: everything it writes except its lease, cursor and low-water mark. */
  const recordKey = (key: string) =>
    !key.startsWith("draw-runner:lease:") && key !== "draw-runner:cursor" && key !== "draw-runner:low-water";
  /**
   * A store that loses its answer to one write of the send record: the write reports failure, as when the store client
   * gives up waiting, and the store applies it later, at commit() or right before the next record write. A delayed
   * setIfAbsent writes only when none of its keys exist at that point, as the database decides when the statement runs.
   */
  function delayedCommitStore() {
    const memory = new MemoryStore(),
      delayed: (() => Promise<unknown>)[] = [];
    let delayNext = false,
      commitBeforeNext = false;
    const commit = async () => {
      for (const write of delayed.splice(0)) await write();
    };
    async function write<T>(keys: string[], apply: () => Promise<T>): Promise<T> {
      if (keys.some(recordKey)) {
        if (delayNext) {
          delayNext = false;
          delayed.push(apply);
          throw new Error("Store request failed.");
        }
        if (commitBeforeNext) {
          commitBeforeNext = false;
          await commit();
        }
      }
      return apply();
    }
    const store: Store = {
      get: key => memory.get(key),
      set: (key, value) => write([key], () => memory.set(key, value)),
      setIfAbsent: entries => write(Object.keys(entries), () => memory.setIfAbsent(entries))
    };
    return {
      store,
      commit,
      delayNextWrite: () => {
        delayNext = true;
      },
      commitBeforeNextWrite: () => {
        commitBeforeNext = true;
      }
    };
  }

  it.each([
    [
      "replaces the close the node holds when the delayed record of a close that was never broadcast commits after the next run's record",
      false
    ],
    [
      "guard: replaces the close the node holds when the delayed record of a close that was never broadcast commits just before the next run's record",
      true
    ]
  ] as const)("%s", async (_, beforeNextRecord) => {
    const { store, commit, delayNextWrite, commitBeforeNextWrite } = delayedCommitStore(),
      { chain, state, broadcasts, held } = poolChain();
    // The first run signs a 2 gwei close. Its record write reports failure, so the close is never broadcast.
    delayNextWrite();
    const refused = await run(chain, store, at(0));
    expect(refused).toMatchObject({ ok: false, status: "interrupted", sends: 0, nextCursor: "1" });
    expect(outcomes(refused)).toEqual(["1:close:failed:Other"]);
    expect(broadcasts).toEqual([]);
    // The next run records a 3 gwei close at the same nonce and broadcasts it. The node takes it, and it is not mined.
    if (beforeNextRecord) commitBeforeNextWrite();
    state.quote = fees("3", "1");
    expect(await run(chain, store, at(1))).toMatchObject({ ...waiting, sends: 1 });
    expect(held()).toEqual(["close:0:3:1"]);
    await commit();
    // Fees rise past the 3 gwei close, so a later run replaces it.
    state.quote = fees("20", "1");
    state.mine = true;
    expect(await run(chain, store, at(2))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts).toEqual(["close:0:3:1", "close:0:20:1.1", "snapshot:1:20:1", "requestRandomness:2:20:1"]);
  });
});

describe("draw runner stored record of its sends", () => {
  /** A record in the runner's first slot, or in the earlier runner's record, which is read as slot 0. */
  const records: [string, number, (close: Version) => unknown][] = [
    ["the runner's first slot is not JSON", 1, () => "{"],
    ["the runner's first slot holds a malformed hash", 1, () => ({ hash: "0x1234", maxFeePerGas: "1", maxPriorityFeePerGas: "1" })],
    ["the runner's first slot holds fees as numbers", 1, close => ({ hash: close.hash, maxFeePerGas: 2e9, maxPriorityFeePerGas: 1e9 })],
    ["the runner's first slot holds a list", 1, close => [listed(close)]],
    ["the earlier runner's record is not JSON", 0, () => "{"],
    ["the earlier runner's record is for another runner", 0, close => ({ runner: owner, nonce: 0, ...listed(close) })],
    ["the earlier runner's record is for another nonce", 0, close => ({ runner, nonce: 1, ...listed(close) })],
    ["the earlier runner's record gives its nonce as a string", 0, close => ({ runner, nonce: "0", ...listed(close) })],
    ["the earlier runner's record is a list, which no deployed runner wrote", 0, close => ({ runner, nonce: 0, sends: [listed(close)] })]
  ];
  it.each(records)("guard: waits instead of replacing the transaction the node holds when %s", async (_, slot, written) => {
    const { chain, state, broadcasts, versions } = poolChain();
    await run(chain, new MemoryStore(), at(0));
    // The next run reads a store that holds only this record, so the close the node holds is listed nowhere else.
    const store = new MemoryStore(),
      key = slot === 0 ? LAST_SEND_KEY : slotKey(0, slot);
    const value = written(versions()[0]);
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    await store.set(key, raw);
    state.quote = fees("20", "1");
    expect(await run(chain, store, at(1))).toMatchObject({ ...waiting, sends: 0, nextCursor: "1" });
    expect(broadcasts).toEqual(["close:0:2:1"]);
    expect(await store.get(key)).toBe(raw);
  });

  it("reads the earlier runner's record of its last send as slot 0, and records the replacement in slot 1", async () => {
    const { chain, state, broadcasts, versions } = poolChain();
    await run(chain, new MemoryStore(), at(0));
    const [close] = versions();
    // The record as the runner wrote it before each send had a slot, alone in the store.
    const store = new MemoryStore(),
      earlier = JSON.stringify({ runner, nonce: 0, ...listed(close) });
    await store.set(LAST_SEND_KEY, earlier);
    state.quote = fees("20", "1");
    state.deliveries.push("answer lost");
    expect(await run(chain, store, at(1))).toMatchObject({ ...waiting, sends: 1 });
    expect(broadcasts).toEqual(["close:0:2:1", "close:0:20:1.1"]);
    expect(await recorded(store)).toEqual([listed(versions()[1])]);
    expect(await store.get(LAST_SEND_KEY)).toBe(earlier);
  });

  it("records 16 sends for a nonce, then sends there only a transaction it recorded, and reports record-full", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, versions } = poolChain();
    for (let k = 0; k < 16; k++) {
      state.quote = fees(String(2 + k), "1");
      state.deliveries.push("lost in transit");
      expect(await run(chain, store, at(k))).toMatchObject({ ...waiting, sends: 1 });
    }
    expect(broadcasts).toEqual(Array.from({ length: 16 }, (_, k) => `close:0:${2 + k}:1`));
    expect(await recorded(store)).toEqual(versions().map(listed));
    // A 17th close would need a 17th slot. Nothing is trimmed, so it is not sent, in this run or a later one.
    state.quote = fees("18", "1");
    state.mine = true;
    for (const k of [16, 17])
      expect(await run(chain, store, at(k))).toEqual({ ok: false, status: "record-full", runner, sends: 0, items: [], nextCursor: "1" });
    expect(broadcasts).toHaveLength(16);
    expect(await recorded(store)).toEqual(versions().slice(0, 16).map(listed));
    // At 17 gwei the close is the one recorded last, so it is sent again unchanged.
    state.quote = fees("17", "1");
    expect(await run(chain, store, at(18))).toMatchObject({ ok: true, status: "complete", sends: 3 });
    expect(broadcasts.slice(16)).toEqual(["close:0:17:1", "snapshot:1:17:1", "requestRandomness:2:17:1"]);
  });

  it("keeps the send the node holds in a full record, sends no 17th transaction at its nonce, and goes on once it is mined", async () => {
    const store = new MemoryStore(),
      { chain, state, broadcasts, versions, held, mineVersion } = poolChain();
    expect(await run(chain, store, at(0))).toMatchObject({ ...waiting, sends: 1 });
    // The node holds the 2 gwei close. Each replacement is lost in transit while the suggested fee falls from 40 gwei.
    for (let k = 1; k < 16; k++) {
      state.quote = fees(String(41 - k), "1");
      state.deliveries.push("lost in transit");
      expect(await run(chain, store, at(k))).toMatchObject({ ...waiting, sends: 1 });
    }
    expect(held()).toEqual(["close:0:2:1"]);
    // The close and 15 replacements fill the record. The close stays in it, and the next replacement is not sent.
    state.quote = fees("25", "1");
    expect(await run(chain, store, at(16))).toEqual({ ok: false, status: "record-full", runner, sends: 0, items: [], nextCursor: "1" });
    const [close] = versions();
    expect(await recorded(store)).toEqual(versions().slice(0, 16).map(listed));
    expect(broadcasts).toEqual(["close:0:2:1", ...Array.from({ length: 15 }, (_, k) => `close:0:${40 - k}:1.1`)]);
    // Once the close is mined, the runner goes on at the next nonce.
    mineVersion(close);
    state.mine = true;
    expect(await run(chain, store, at(17))).toMatchObject({ ok: true, status: "complete", sends: 2 });
    expect(broadcasts.slice(16)).toEqual(["snapshot:1:25:1", "requestRandomness:2:25:1"]);
  });
});

type Status = "0x1" | "0x0";
/**
 * A JSON-RPC node for DrawChain.wait: a pool holding one of the runner's transactions per nonce, blocks and receipts.
 * A builder that never saw a replacement can still mine the transaction the pool replaced. Its block lands once the
 * pool's transaction at that nonce has been looked up, as in the AA-34 reproduction.
 */
function receiptNode() {
  const FIRST = 16n;
  const nonces = new Map<Hex, number>(),
    pool = new Map<number, Hex>(),
    mined = new Map<Hex, { block: bigint; status: Status }>();
  const blocks: Hex[][] = [[]];
  let builder: { hash: Hex; status: Status } | null = null;
  const head = () => FIRST + BigInt(blocks.length - 1);
  const node = {
    onMined: undefined as ((hash: Hex, status: Status) => void) | undefined,
    /** The pool now holds `hash` at `nonce`, in place of anything it held there. */
    hold(hash: Hex, nonce: number) {
      nonces.set(hash, nonce);
      pool.set(nonce, hash);
    },
    /** A builder holds `hash`, which the pool held before, and mines it with `status`. */
    builderMines(hash: Hex, status: Status) {
      builder = { hash, status };
    },
    status: (hash: Hex) => mined.get(hash)?.status ?? null,
    client: createPublicClient({
      transport: http("http://127.0.0.1:1/rpc", { fetchFn: fetchFn as typeof fetch, retryCount: 0, timeout: 60_000 }),
      pollingInterval: 10,
      cacheTime: 0
    })
  };
  function mine(hash: Hex, status: Status) {
    blocks.push([hash]);
    mined.set(hash, { block: head(), status });
    pool.delete(nonces.get(hash)!);
    node.onMined?.(hash, status);
  }
  function transaction(hash: Hex) {
    const at = mined.get(hash);
    return {
      hash,
      from: runner.toLowerCase(),
      to: contract,
      nonce: toHex(nonces.get(hash)!),
      input: "0x",
      value: "0x0",
      gas: toHex(100_000n),
      type: "0x2",
      chainId: "0x7a69",
      maxFeePerGas: "0x1",
      maxPriorityFeePerGas: "0x1",
      accessList: [],
      r: "0x1",
      s: "0x1",
      yParity: "0x0",
      v: "0x0",
      blockHash: at ? pad(toHex(at.block), { size: 32 }) : null,
      blockNumber: at ? toHex(at.block) : null,
      transactionIndex: at ? "0x0" : null
    };
  }
  function answer(method: string, params: unknown[]): unknown {
    if (method === "eth_blockNumber") return toHex(head());
    if (method === "eth_getBlockByNumber") {
      const number = BigInt(params[0] as Hex),
        hashes = blocks[Number(number - FIRST)];
      return hashes
        ? {
            number: toHex(number),
            hash: pad(toHex(number), { size: 32 }),
            parentHash: pad(toHex(number - 1n), { size: 32 }),
            timestamp: toHex(number * 12n),
            transactions: params[1] ? hashes.map(transaction) : hashes
          }
        : null;
    }
    if (method === "eth_getTransactionByHash") {
      const hash = params[0] as Hex,
        nonce = nonces.get(hash);
      if (nonce === undefined || (pool.get(nonce) !== hash && !mined.has(hash))) return null;
      const result = transaction(hash);
      if (builder && pool.get(nonce) === hash && builder.hash !== hash && nonces.get(builder.hash) === nonce) {
        const held = builder;
        builder = null;
        mine(held.hash, held.status);
      }
      return result;
    }
    if (method === "eth_getTransactionReceipt") {
      const hash = params[0] as Hex,
        at = mined.get(hash);
      return at
        ? {
            transactionHash: hash,
            transactionIndex: "0x0",
            blockHash: pad(toHex(at.block), { size: 32 }),
            blockNumber: toHex(at.block),
            from: runner.toLowerCase(),
            to: contract,
            cumulativeGasUsed: "0x5208",
            gasUsed: "0x5208",
            effectiveGasPrice: "0x1",
            contractAddress: null,
            logs: [],
            logsBloom: `0x${"0".repeat(512)}`,
            status: at.status,
            type: "0x2"
          }
        : null;
    }
    throw new Error(`Unexpected ${method}.`);
  }
  async function fetchFn(_: unknown, init?: RequestInit) {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: unknown[] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: answer(body.method, body.params ?? []) }), {
      headers: { "Content-Type": "application/json" }
    });
  }
  return node;
}

describe("draw runner receipt for a send replaced at its nonce (AA-34)", () => {
  it.each([
    ["succeeded", "0x1"],
    ["reverted", "0x0"]
  ] as const)("does not report the %s receipt of the runner's earlier transaction at that nonce as its own", async (earlier, status) => {
    const node = receiptNode(),
      chain = createDrawChain({ client: node.client, manifest, account });
    const a = pad("0xaa", { size: 32 }),
      b = pad("0xbb", { size: 32 });
    node.hold(a, 5);
    node.hold(b, 5);
    node.builderMines(a, status);
    const outcome = await chain.wait(b, 2_000).then(
      value => value,
      error => errorCategory(error)
    );
    // Control: a builder mined the earlier transaction at nonce 5, and its own wait reports it. The later one never was.
    expect(node.status(a)).toBe(status);
    expect(node.status(b)).toBeNull();
    expect(await chain.wait(a, 1_000)).toBe(earlier);
    expect(outcome).toBe("NonceTooLow");
  });

  it("records the snapshot it sent as unknown, not with the receipt of the stale close a builder mined at its nonce", async () => {
    const store = new MemoryStore(),
      node = receiptNode();
    const { chain, state, raffle, broadcasts, versions, mineVersion } = poolChain({
      onAccept: version => node.hold(version.hash, version.nonce)
    });
    // The receipt comes from the real DrawChain.wait, which reads the fake node that mirrors the fake chain's pool.
    chain.wait = createDrawChain({ client: node.client, manifest, account }).wait;
    node.onMined = (hash, status) => mineVersion(versions().find(version => version.hash === hash)!, status === "0x1");
    // Run 1 closes raffle 1 at nonce 0. The node takes the close, and its answer is lost.
    state.deliveries.push("answer lost");
    expect(await run(chain, store, at(0))).toMatchObject({ ...waiting, sends: 1 });
    // Someone else closes raffle 1 and fees rise. A builder still holds the runner's close, which now reverts.
    raffle.phase = 2;
    state.quote = fees("20", "1");
    const [close] = versions();
    node.builderMines(close.hash, "0x0");
    const body = await run(chain, store, at(1));
    // Control: the replacement at nonce 0 is the step raffle 1 needs now, and the close it replaced was mined and reverted.
    expect(broadcasts).toEqual(["close:0:2:1", "snapshot:0:20:1.1"]);
    const snapshot = versions()[1];
    expect(node.status(close.hash)).toBe("0x0");
    expect(node.status(snapshot.hash)).toBeNull();
    expect(body.items).toEqual([{ id: "1", action: "snapshot", hash: snapshot.hash, outcome: "unknown", error: "NonceTooLow" }]);
    expect(body).toMatchObject({ ...waiting, sends: 1 });
  });
});

describe("draw runner status when the end-of-run cursor write fails (AA-33)", () => {
  /** A store whose write of `key` fails, or never returns, as during a store outage. */
  function failingStore(key: string, failure: "rejects" | "hangs") {
    const memory = new MemoryStore();
    const store: Store = {
      get: name => memory.get(name),
      set: (name, value) =>
        name !== key
          ? memory.set(name, value)
          : failure === "rejects"
            ? Promise.reject(new Error("store unavailable"))
            : new Promise<never>(() => {}),
      setIfAbsent: entries => memory.setIfAbsent(entries)
    };
    return { store, memory };
  }
  const writes = [
    ["cursor", "draw-runner:cursor"],
    ["low-water mark", "draw-runner:low-water"]
  ] as const;

  it.each(writes)("keeps fee-cap when the %s write fails", async (_, key) => {
    const { store } = failingStore(key, "rejects"),
      { chain, state, broadcasts } = poolChain();
    state.quote = fees("60", "1");
    expect(await run(chain, store, at(0))).toMatchObject({ ok: false, status: "fee-cap", sends: 0, items: [], nextCursor: "1" });
    expect(broadcasts).toEqual([]);
  });

  it.each(writes)("keeps pending-transaction when the %s write fails", async (_, key) => {
    const { store } = failingStore(key, "rejects"),
      { chain, state, broadcasts } = poolChain();
    // A transaction the runner never recorded, such as an operator's cancellation, holds its nonce.
    state.nodes[0].set(0, {
      hash: pad("0xca", { size: 32 }),
      action: { kind: "close", id: 1n },
      nonce: 0,
      maxFeePerGas: parseGwei("3"),
      maxPriorityFeePerGas: parseGwei("1")
    });
    state.quote = fees("20", "1");
    expect(await run(chain, store, at(0))).toMatchObject({
      ok: false,
      status: "pending-transaction",
      sends: 0,
      items: [],
      nextCursor: "1"
    });
    expect(broadcasts).toEqual([]);
  });

  it("keeps send-failed when the cursor write fails", async () => {
    const { store } = failingStore("draw-runner:cursor", "rejects"),
      { chain, state } = poolChain();
    state.deliveries.push("refused");
    const body = await run(chain, store, at(0));
    expect(body).toMatchObject({ ok: false, status: "send-failed", sends: 0, nextCursor: "2" });
    expect(outcomes(body)).toEqual(["1:close:failed:Rpc"]);
  });

  it("keeps fee-cap when the cursor write does not return within its bound", async () => {
    const { store } = failingStore("draw-runner:cursor", "hangs"),
      { chain, state } = poolChain();
    state.quote = fees("60", "1");
    expect(await run(chain, store, at(0))).toMatchObject({ ok: false, status: "fee-cap", sends: 0, items: [], nextCursor: "1" });
  });

  it("guard: reports interrupted when a run that finished healthy cannot write its cursor", async () => {
    const { store, memory } = failingStore("draw-runner:cursor", "rejects"),
      { chain, state } = poolChain();
    state.mine = true;
    expect(await run(chain, store, at(0))).toMatchObject({ ok: false, status: "interrupted", sends: 3, nextCursor: "1" });
    expect(await memory.get("draw-runner:cursor")).toBeNull();
  });
});
