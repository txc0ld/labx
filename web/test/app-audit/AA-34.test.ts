/**
 * App audit 2026-11-14, candidate AA-34: the draw runner records another transaction's receipt as its own step.
 *
 * DrawChain.wait (lib/draw-runner/chain.ts:156-159) calls viem's waitForTransactionReceipt with no onReplaced and never
 * compares the receipt's hash with the hash it sent. Once viem has seen the sent transaction B pending, a block holding
 * another transaction A from the same sender at the same nonce makes it resolve with A's receipt
 * (node_modules/viem/_esm/actions/public/waitForTransactionReceipt.js:150-205), and wait maps A's status to B. The
 * runner's replacement path (run.ts:204-216) sends B at the nonce of its own stuck send A for whatever step the raffle
 * needs now, so A and B can be different calls, and the run records {step of B, hash B, A's status} (run.ts:236-241).
 * Expected, as the browser and owner confirmers require: only B's own receipt decides B's outcome. Without one the step
 * is unknown (or replaced), never succeeded or reverted.
 *
 * Drives the real createDrawChain, and the real cron handler wired as app/api/cron/draw/route.ts wires it, over a fake
 * JSON-RPC node behind a real viem client. Only the node, the store and the clock are faked. From web/:
 *   npx vitest run test/app-audit/AA-34.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  http,
  keccak256,
  pad,
  parseEther,
  parseGwei,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { raffleAbi } from "@/lib/chain/abi";
import type { PreparedAction } from "@/lib/chain/types";
import { sameAddress } from "@/lib/chain/validation";
import { createDrawChain } from "@/lib/draw-runner/chain";
import type { RunnerAction } from "@/lib/draw-runner/decide";
import { createDrawCronHandler, runnerAccount } from "@/lib/draw-runner/http";
import { LEASE_BUCKET_MS, type Quote, type RunReport, type SendResult } from "@/lib/draw-runner/run";
import { MemoryStore } from "@/lib/store";

// Anvil's public test mnemonic. This key holds nothing outside a local test chain.
const hd = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 5 });
const hdKey = hd.getHdKey().privateKey;
if (!hdKey) throw new Error("Anvil key missing.");
const runnerKey = toHex(hdKey);
const runner = hd.address;
const contract: Address = "0x5555555555555555555555555555555555555555";
const usdc: Address = "0x4444444444444444444444444444444444444444";
const nft: Address = "0x2222222222222222222222222222222222222222";
const seller: Address = "0x1111111111111111111111111111111111111111";
const owner: Address = "0x3333333333333333333333333333333333333333";
const code: Hex = "0x6080";
const GRACE = 7n * 86_400n,
  SALES_END = 1_000_000n;
const policy = {
  coordinator: zeroAddress,
  treasury: owner,
  termsHash: zeroHash,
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
  usdc,
  runtimeCodeHash: keccak256(code),
  deploymentBlock: 0n,
  expectedOwner: owner,
  expectedPolicy: policy
};
const secret = "draw-cron-secret-0123456789";
// 200 s into a five-minute bucket, so a 56 s run ends inside it.
const START = 1_700_000_000_000;
/** The runner's transactions 0-4 are mined. Its stuck send A and the replacement B both use nonce 5. */
const NONCE = 5;

type Status = "0x0" | "0x1";
type NodeTransaction = { from: Hex; nonce: number; rpc: Record<string, unknown> };
type Reply = { result: unknown } | { error: { code: number; message: string } } | "lost";

/**
 * A JSON-RPC node behind a real viem client: one raffle, a pool that keeps one transaction per nonce (a later send takes
 * the earlier one's place), blocks and receipts. A builder can hold an earlier send the pool has already replaced.
 */
function fakeNode() {
  let phase = 1,
    baseFee = parseGwei("0.5"),
    confirmedNonce = NONCE,
    loseAnswer = false;
  let builder: { hash: Hex; status: Status } | null = null;
  const blocks: { number: bigint; timestamp: bigint; transactions: Hex[] }[] = [
    { number: 16n, timestamp: SALES_END + 1n, transactions: [] }
  ];
  const head = () => blocks[blocks.length - 1];
  const blockHash = (number: bigint) => pad(toHex(number), { size: 32 });
  const known = new Map<Hex, NodeTransaction>();
  const pool = new Set<Hex>();
  const receipts = new Map<Hex, Record<string, unknown>>();
  const broadcasts: Hex[] = [];

  function mine(hash?: Hex, status?: Status) {
    const number = head().number + 1n;
    blocks.push({ number, timestamp: head().timestamp + 12n, transactions: hash ? [hash] : [] });
    if (!hash) return;
    const transaction = known.get(hash)!;
    transaction.rpc = { ...transaction.rpc, blockHash: blockHash(number), blockNumber: toHex(number), transactionIndex: "0x0" };
    receipts.set(hash, {
      transactionHash: hash,
      transactionIndex: "0x0",
      blockHash: blockHash(number),
      blockNumber: toHex(number),
      from: transaction.from,
      to: contract,
      cumulativeGasUsed: "0x5208",
      gasUsed: "0x5208",
      effectiveGasPrice: transaction.rpc.maxFeePerGas,
      contractAddress: null,
      logs: [],
      logsBloom: `0x${"0".repeat(512)}`,
      status,
      type: "0x2"
    });
    confirmedNonce = transaction.nonce + 1;
    for (const pending of pool) if (known.get(pending)!.nonce < confirmedNonce) pool.delete(pending);
  }
  function releaseBuilder() {
    if (!builder) return;
    const held = builder;
    builder = null;
    mine(held.hash, held.status);
  }

  function call({ to, data }: { to: Address; data: Hex }): Hex {
    if (sameAddress(to, usdc))
      return encodeFunctionResult({
        abi: erc20Abi,
        functionName: decodeFunctionData({ abi: erc20Abi, data }).functionName,
        result: 0n
      } as never);
    if (sameAddress(to, nft)) {
      const { functionName } = decodeFunctionData({ abi: erc721Abi, data });
      return encodeFunctionResult({
        abi: erc721Abi,
        functionName,
        result: functionName === "ownerOf" ? contract : functionName === "getApproved" ? zeroAddress : false
      } as never);
    }
    const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
    // The runner's pinned simulation of its step.
    if (functionName === "close" || functionName === "snapshot") return "0x";
    const views: Record<string, unknown> = {
      contractVersion: 3n,
      usdc,
      nextId: 2n,
      owner,
      pendingOwner: zeroAddress,
      treasury: owner,
      paused: false,
      ethPathEnabled: false,
      DRAW_START_GRACE: GRACE,
      VRF_ABORT_AFTER: GRACE,
      REVEAL_GRACE: GRACE,
      getRafflePolicy: policy,
      lotCount: 2n,
      principalOf: 0n,
      feeOf: 0n,
      getRaffleAccounting: { grossPrincipal: 2_000_000n, buyerFees: 40_000n },
      getPack: { name: "Fixture", priceUsdc: 1_000_000n, bonusEntries: 1, maxSupply: 10, sold: 2, active: true },
      getRaffleAdmission: { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: owner, approvedAtOpening: true },
      getRaffle: {
        seller,
        nft,
        tokenId: 1n,
        salesEnd: SALES_END,
        createdAt: 1n,
        drawnAt: 0n,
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
      }
    };
    if (!(functionName in views)) throw new Error(`Unexpected call to ${functionName}.`);
    return encodeFunctionResult({ abi: raffleAbi, functionName, result: views[functionName] } as never);
  }

  async function answer(method: string, params: unknown[]): Promise<Reply> {
    switch (method) {
      case "eth_chainId":
        return { result: "0x7a69" };
      case "eth_blockNumber":
        return { result: toHex(head().number) };
      case "eth_getBlockByNumber": {
        const block = params[0] === "latest" ? head() : blocks.find(item => toHex(item.number) === params[0]);
        return {
          result: block
            ? {
                number: toHex(block.number),
                hash: blockHash(block.number),
                parentHash: blockHash(block.number - 1n),
                timestamp: toHex(block.timestamp),
                baseFeePerGas: toHex(baseFee),
                transactions: params[1] ? block.transactions.map(hash => known.get(hash)!.rpc) : block.transactions
              }
            : null
        };
      }
      case "eth_getCode":
        return { result: sameAddress(params[0] as Address, contract) ? code : "0x" };
      case "eth_getBalance":
        return { result: toHex(parseEther("1")) };
      case "eth_getTransactionCount":
        return { result: toHex(confirmedNonce + (params[1] === "pending" ? pool.size : 0)) };
      case "eth_maxPriorityFeePerGas":
        return { result: toHex(parseGwei("1")) };
      case "eth_estimateGas":
        return { result: toHex(200_000n) };
      case "eth_call":
        return { result: call(params[0] as { to: Address; data: Hex }) };
      case "eth_sendRawTransaction": {
        const raw = params[0] as Hex;
        broadcasts.push(raw);
        const sent = parseTransaction(raw);
        if (sent.nonce === undefined || sent.nonce < confirmedNonce) return { error: { code: -32000, message: "nonce too low" } };
        const hash = keccak256(raw),
          from = (await recoverTransactionAddress({ serializedTransaction: raw as never })).toLowerCase() as Hex;
        for (const pending of pool) if (known.get(pending)!.nonce === sent.nonce) pool.delete(pending);
        known.set(hash, {
          from,
          nonce: sent.nonce,
          rpc: {
            hash,
            from,
            to: sent.to,
            nonce: toHex(sent.nonce),
            input: sent.data,
            value: "0x0",
            gas: toHex(sent.gas ?? 0n),
            type: "0x2",
            chainId: "0x7a69",
            maxFeePerGas: toHex(sent.maxFeePerGas ?? 0n),
            maxPriorityFeePerGas: toHex(sent.maxPriorityFeePerGas ?? 0n),
            accessList: [],
            r: sent.r,
            s: sent.s,
            yParity: toHex(sent.yParity ?? 0),
            v: toHex(sent.yParity ?? 0),
            blockHash: null,
            blockNumber: null,
            transactionIndex: null
          }
        });
        pool.add(hash);
        if (loseAnswer) {
          loseAnswer = false;
          return "lost";
        }
        return { result: hash };
      }
      case "eth_getTransactionByHash": {
        const hash = params[0] as Hex,
          transaction = known.get(hash);
        if (!transaction || (!pool.has(hash) && !receipts.has(hash))) return { result: null };
        const result = transaction.rpc;
        // The builder's block lands after the runner has seen, pending here, the send that took its transaction's place.
        if (builder && pool.has(hash) && hash !== builder.hash && transaction.nonce === known.get(builder.hash)!.nonce) releaseBuilder();
        return { result };
      }
      case "eth_getTransactionReceipt":
        return { result: receipts.get(params[0] as Hex) ?? null };
    }
    throw new Error(`Unexpected ${method}.`);
  }

  const fetchFn = async (_: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: unknown[] };
    const reply = await answer(body.method, body.params ?? []);
    // The node took the request, and its answer was lost in transit.
    if (reply === "lost") throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...reply }), { headers: { "Content-Type": "application/json" } });
  };
  const client = createPublicClient({
    transport: http("http://127.0.0.1:1/rpc", { fetchFn: fetchFn as typeof fetch, retryCount: 0, timeout: 60_000 }),
    pollingInterval: 10,
    cacheTime: 0
  });
  return {
    client,
    broadcasts,
    receiptStatus: (hash: Hex) => (receipts.get(hash)?.status as Status | undefined) ?? null,
    loseNextAnswer() {
      loseAnswer = true;
    },
    /** Someone else closes the raffle, in a new block. */
    closeRaffle() {
      phase = 2;
      mine();
    },
    raiseBaseFee(fee: bigint) {
      baseFee = fee;
    },
    /** A builder still holds `hash` and mines it with `status` once a send at its nonce has taken its place in this pool. */
    builderMines(hash: Hex, status: Status) {
      builder = { hash, status };
    },
    /** Mines the held transaction now, if no lookup released it, so later checks see the same chain whatever the runner asked. */
    releaseBuilder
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
    block: { number: 16n, hash: zeroHash, timestamp: SALES_END + 1n },
    walletRevision: 0
  };
}
function sentHash(result: SendResult): Hex {
  if (result.kind !== "sent") throw new Error(`The node did not take the broadcast: ${result.kind}.`);
  return result.hash;
}
const fees = (maxFee: string, tip: string): Quote => ({
  gasLimit: 240_000n,
  maxFeePerGas: parseGwei(maxFee),
  maxPriorityFeePerGas: parseGwei(tip)
});

describe("DrawChain.wait when its send is replaced at the same nonce (AA-34)", () => {
  it.each([
    ["succeeded", "0x1"],
    ["reverted", "0x0"]
  ] as const)("does not report the %s receipt of the runner's earlier send at that nonce as its own", async (earlier, status) => {
    const node = fakeNode();
    const chain = createDrawChain({ client: node.client, manifest, account: runnerAccount(runnerKey)! });
    // A: the runner's earlier close, pending at nonce 5. Control: the node holds it as the runner's own unmined send.
    const a = sentHash(await chain.broadcast(await chain.sign(prepared({ kind: "close", id: 1n }), NONCE, fees("2", "1")), 1_000));
    expect(await chain.pendingAt(a, NONCE)).toBe(true);
    // B: the step the raffle needs now, at A's nonce with fees bumped past A's, as run.ts:204-216 sends it. A builder mines A.
    node.builderMines(a, status);
    const b = sentHash(
      await chain.broadcast(await chain.sign(prepared({ kind: "snapshot", id: 1n, maxSteps: 100n }), NONCE, fees("19", "1.1")), 1_000)
    );
    const outcome = await chain.wait(b, 2_000).then(
      value => value,
      () => "no receipt"
    );
    node.releaseBuilder();

    // Controls: A was mined at nonce 5 with that status, and its own wait reports it. B was never mined and left the pool.
    expect(node.receiptStatus(a)).toBe(status);
    expect(await chain.wait(a, 1_000)).toBe(earlier);
    expect(node.receiptStatus(b)).toBeNull();
    expect(await chain.pendingAt(b, NONCE)).toBe(false);
    // B has no receipt, so its wait has no succeeded or reverted outcome to report.
    expect(["succeeded", "reverted"]).not.toContain(outcome);
  });
});

describe("draw runner report when its replacement loses to its stuck send (AA-34)", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", secret);
    vi.stubEnv("LABX_KEEPER_PRIVATE_KEY", runnerKey);
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function cron(node: ReturnType<typeof fakeNode>, store: MemoryStore, at: number): Promise<RunReport> {
    const GET = createDrawCronHandler({
      store: () => store,
      chain: async account => createDrawChain({ client: node.client, manifest, account }),
      now: () => at
    });
    const response = await GET(new Request("https://labx.example/api/cron/draw", { headers: { Authorization: `Bearer ${secret}` } }));
    return response.json();
  }

  // A fix that stops following replacements waits out the run's receipt deadline, about 52 s, hence the long timeout.
  it("records the snapshot it sent as unknown, not with the receipt of the stale close it replaced", async () => {
    const node = fakeNode(),
      store = new MemoryStore();
    // Run 1 closes raffle 1 at nonce 5. The node takes the close into its pool, and its answer is lost in transit.
    node.loseNextAnswer();
    const first = await cron(node, store, START);
    const a = keccak256(node.broadcasts[0]);
    expect(first).toMatchObject({
      ok: false,
      status: "pending-transaction",
      sends: 1,
      items: [{ id: "1", action: "close", hash: a, outcome: "unknown", error: "Rpc" }]
    });
    const slot = (index: number) => store.get(`draw-runner:send:${runner.toLowerCase()}:${NONCE}:${index}`);
    expect(JSON.parse((await slot(1))!)).toEqual({
      hash: a,
      maxFeePerGas: parseGwei("2").toString(),
      maxPriorityFeePerGas: parseGwei("1").toString()
    });
    expect(await slot(2)).toBeNull();

    // Someone else closes raffle 1 and fees rise. A builder still holds A, whose close now reverts.
    node.closeRaffle();
    node.raiseBaseFee(parseGwei("9"));
    node.builderMines(a, "0x0");
    const second = await cron(node, store, START + 2 * LEASE_BUCKET_MS);
    node.releaseBuilder();

    // Control: run 2 replaced A at nonce 5 with the step raffle 1 needs now, at the bumped fees.
    expect(node.broadcasts).toHaveLength(2);
    expect(parseTransaction(node.broadcasts[1])).toMatchObject({
      nonce: NONCE,
      to: contract,
      data: encodeFunctionData({ abi: raffleAbi, functionName: "snapshot", args: [1n, 100n] }),
      maxFeePerGas: parseGwei("19"),
      maxPriorityFeePerGas: parseGwei("1.1")
    });
    const b = keccak256(node.broadcasts[1]);
    // Control: A was mined at nonce 5 and reverted. B never was.
    expect(node.receiptStatus(a)).toBe("0x0");
    expect(node.receiptStatus(b)).toBeNull();
    const item = second.items.find(entry => entry.hash === b);
    expect(item).toMatchObject({ id: "1", action: "snapshot", hash: b });
    // Only B's own receipt could mark the snapshot succeeded or reverted.
    expect(["unknown", "replaced"]).toContain(item?.outcome);
  }, 70_000);
});
