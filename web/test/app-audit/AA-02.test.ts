import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  encodeFunctionData,
  erc721Abi,
  keccak256,
  toBytes,
  toHex,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { encodeDraft, finishCreate, type CreateRecord } from "../../lib/chain/create-flow";
import { memoryPendingJournal, transactionIntent } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import type {
  BlockRef,
  CanonicalReceipt,
  Confirmation,
  DeploymentManifest,
  DraftInput,
  RaffleSnapshot,
  WorkflowAction
} from "../../lib/chain/types";
import { STANDARD_MEMBERSHIP_TIERS } from "../../lib/membership-tiers";
import { fixtureTrust } from "../fixtures/deployment";
import { localChain, type LocalChain } from "../fixtures/local-chain";

/**
 * AA-02: Create drops an NFT approval or escrow from its record as soon as the step confirms, then decides what to send from
 * a read of "latest". When a load-balanced RPC answers that read from a node still behind the confirmed step, the step looks
 * undone and the next Create asks the wallet for it again. One Create intent should ask the wallet for each step once.
 */

const SELLER: Address = "0x1111111111111111111111111111111111111111";
const RAFFLE: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const ID = 9n;
/** How long the node answering "latest" stays behind the step it fell behind at, about one Sepolia block. */
const LAG_MS = 15_000;
/** The seller reads the stop message, then presses Create again. */
const PRESS_GAP_MS = 10_000;

const draft: DraftInput = {
  nft: NFT,
  tokenId: 77n,
  salesEnd: 1_900_000_000n,
  reserveNonce: keccak256(toBytes("aa-02 nonce")),
  reserveCommit: keccak256(toBytes("aa-02 commit")),
  title: "Lagging read raffle",
  packs: STANDARD_MEMBERSHIP_TIERS.map(name => ({ name, priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 10 }))
};

type Step = "createDraft" | "approvePrize" | "escrow";
type ChainState = { created: boolean; approved: boolean; escrowed: boolean };
type CreatePorts = Pick<
  RaffleService,
  | "pending"
  | "resume"
  | "settleCheckpoint"
  | "findCreation"
  | "prepare"
  | "submit"
  | "confirm"
  | "inspectOutcome"
  | "acknowledgeOutcome"
  | "resolveCreatedDraft"
  | "readRaffle"
  | "readAccount"
>;

function stepOf(action: WorkflowAction): Step {
  if (action.kind === "createDraft" || action.kind === "approvePrize" || action.kind === "escrow") return action.kind;
  throw new Error(`Create never sends ${action.kind}.`);
}
function transactionFor(action: WorkflowAction) {
  if (action.kind === "createDraft") return { to: RAFFLE, data: encodeDraft(action.draft), value: 0n };
  if (action.kind === "approvePrize")
    return { to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [RAFFLE, draft.tokenId] }), value: 0n };
  if (action.kind === "escrow")
    return { to: RAFFLE, data: encodeFunctionData({ abi: raffleAbi, functionName: "escrow", args: [action.id] }), value: 0n };
  throw new Error(`Create never sends ${action.kind}.`);
}
/** LabxRaffle.escrow reverts with BadPhase once escrowed and its transfer fails without the approval; the seller can't approve a token the raffle holds. */
function reverts(step: Step, state: ChainState) {
  if (step === "escrow") return state.escrowed || !state.approved;
  if (step === "approvePrize") return state.escrowed;
  return false;
}
/** The escrow transfer clears the token's approval, as ERC-721 transfers do. */
function apply(step: Step, state: ChainState): ChainState {
  if (step === "createDraft") return { ...state, created: true };
  if (step === "approvePrize") return { ...state, approved: true };
  return { ...state, escrowed: true, approved: false };
}
const blockRef = (number: bigint): BlockRef => ({ number, hash: toHex(number, { size: 32 }), timestamp: 1_800_000_000n + number });

function sellerWallet(): WalletSessionPort {
  const connected = { kind: "connected" as const, account: SELLER, chainId: 31337, revision: 1 };
  return {
    getSnapshot: () => connected,
    subscribe: () => () => undefined,
    connect: async () => connected,
    refresh: async () => connected,
    disconnect: () => undefined,
    assertCurrent: async () => undefined,
    requestTransaction: async () => {
      throw new Error("Create sends through the service.");
    },
    signMessage: async () => {
      throw new Error("Create signs nothing.");
    }
  };
}

/** What the service throws when the wallet may have sent the request but its answer never arrived. */
const LOST = "The wallet response is uncertain. Check its activity and reconcile the transaction hash before retrying.";

/**
 * The chain behind the RaffleService port, and the seller's Create button. Each wallet send mines one block. Once the
 * `behindAt` step is mined, the RPC answers "latest" from the block before it for LAG_MS on the fake clock, as a
 * load-balanced node behind the chain does: reads, the draft lookup and the review's simulation all see that block.
 * Receipts come from the canonical chain, as the service's receipt checks do. The first `lostAt` send is mined but its
 * wallet answer is lost, so Create keeps the step without a hash, and the page's check of the seller's nonces has
 * already cleared its pending record. The nonce read then finds the step's nonce spent by the block that mined it.
 */
function createFlow(behindAt: Step | null, lostAt: Step | null = null) {
  let head = 20n;
  const states = new Map<bigint, ChainState>([[head, { created: false, approved: false, escrowed: false }]]);
  const receipts = new Map<Hex, CanonicalReceipt>();
  const walletRequests: Step[] = [];
  const reverted: Step[] = [];
  let lag: { stuckAt: bigint; until: number } | null = null;
  let staleReads = 0;
  let nonce = 0;
  let answerLost = false;

  function stateAt(number: bigint) {
    const state = states.get(number);
    if (!state) throw new Error(`header not found: block ${number}`);
    return state;
  }
  function read(block?: BlockRef) {
    if (block) return { number: block.number, state: stateAt(block.number) };
    let number = head;
    if (lag && Date.now() < lag.until) {
      staleReads++;
      number = lag.stuckAt;
    }
    return { number, state: stateAt(number) };
  }
  function snapshot(number: bigint, state: ChainState): RaffleSnapshot {
    if (!state.created) throw new Error("Raffle not found.");
    return {
      id: ID,
      block: blockRef(number),
      packs: draft.packs,
      raffle: {
        seller: SELLER,
        nft: NFT,
        tokenId: draft.tokenId,
        salesEnd: draft.salesEnd,
        reserveNonce: draft.reserveNonce,
        reserveCommit: draft.reserveCommit,
        title: draft.title,
        phase: 0,
        escrowed: state.escrowed
      }
    } as unknown as RaffleSnapshot;
  }
  function outcome(receipt: CanonicalReceipt): Exclude<Confirmation, { kind: "pending" }> {
    return receipt.status === "success"
      ? { kind: "confirmed", hash: receipt.hash, blockNumber: receipt.blockNumber, replacedHash: null, receipt }
      : { kind: "reverted", hash: receipt.hash, reason: "The transaction reverted. No successful action was recorded.", receipt };
  }
  function mine(step: Step, tx: { to: Address; data: Hex; value: bigint }): CanonicalReceipt {
    const before = stateAt(head);
    const failed = reverts(step, before);
    head += 1n;
    states.set(head, failed ? before : apply(step, before));
    if (failed) reverted.push(step);
    if (step === behindAt && !lag) lag = { stuckAt: head - 1n, until: Date.now() + LAG_MS };
    const receipt: CanonicalReceipt = {
      hash: keccak256(toBytes(`aa-02 transaction ${nonce}`)),
      account: SELLER,
      chainId: 31337,
      ...tx,
      nonce: nonce++,
      blockNumber: head,
      status: failed ? "reverted" : "success"
    };
    receipts.set(receipt.hash, receipt);
    return receipt;
  }

  const ports: CreatePorts = {
    pending: async () => null,
    resume: async () => null,
    async settleCheckpoint({ checkpoint, hash }) {
      if (hash && receipts.has(hash)) return { kind: "known" };
      const landed = [...receipts.values()].find(receipt => receipt.nonce === checkpoint.nonce);
      return landed ? { kind: "spent", block: landed.blockNumber } : { kind: "unsent" };
    },
    findCreation: async () => null,
    async prepare({ action }) {
      // Like the service's review, it simulates at the block the RPC calls latest.
      const step = stepOf(action);
      const { number, state } = read();
      if (reverts(step, state)) throw new Error(`The ${step} simulation reverted at block ${number}.`);
      return {
        action,
        account: SELLER,
        chainId: 31337,
        ...transactionFor(action),
        title: step,
        amountUsdc: 0n,
        recipient: RAFFLE,
        block: blockRef(number),
        walletRevision: 1
      };
    },
    async submit({ prepared, assertIntent, beforeRequest }) {
      assertIntent?.();
      const step = stepOf(prepared.action);
      const tx = { to: prepared.to, data: prepared.data, value: prepared.value };
      beforeRequest?.({
        id: `aa-02 request ${walletRequests.length + 1}`,
        nonce,
        intentHash: transactionIntent(tx),
        startedBlock: head.toString()
      });
      walletRequests.push(step);
      const receipt = mine(step, tx);
      if (step === lostAt && !answerLost) {
        answerLost = true;
        throw new Error(LOST);
      }
      return { hash: receipt.hash, account: SELLER, chainId: 31337, ...tx };
    },
    async confirm({ transaction, beforeJournalClear }) {
      const receipt = receipts.get(transaction.hash);
      if (!receipt) return { kind: "pending", hash: transaction.hash };
      beforeJournalClear?.({ receipt, pending: null });
      return outcome(receipt);
    },
    async inspectOutcome({ hash }) {
      const receipt = receipts.get(hash);
      return receipt ? outcome(receipt) : { kind: "unknown", hash, reason: "The RPC has no such transaction." };
    },
    acknowledgeOutcome: async ({ acknowledge }) => acknowledge(),
    async resolveCreatedDraft() {
      const { number, state } = read();
      return snapshot(number, state);
    },
    async readRaffle({ block }) {
      const { number, state } = read(block);
      return snapshot(number, state);
    },
    async readAccount({ block }) {
      const { number, state } = read(block);
      return {
        account: SELLER,
        snapshot: snapshot(number, state),
        principal: 0n,
        fee: 0n,
        usdcBalance: 0n,
        usdcAllowance: 0n,
        nftOwner: state.escrowed ? RAFFLE : SELLER,
        nftApproved: state.approved
      };
    }
  };
  const service = { manifest: { chainId: 31337, address: RAFFLE }, ...ports } as unknown as RaffleService;
  // The studio saves the record after every step and hands the saved record to the next Create.
  let record: Extract<CreateRecord, { kind: "draft" }> = {
    kind: "draft",
    data: encodeDraft(draft),
    creationHash: null,
    id: null,
    pending: null
  };
  const press = () =>
    finishCreate({
      service,
      wallet: sellerWallet(),
      draft,
      record,
      save: next => {
        record = next;
      },
      assertIntent: () => undefined,
      onStep: () => undefined
    });
  return { press, walletRequests, reverted, staleReads: () => staleReads };
}

/** One press of Create. Any wait Create schedules runs on the fake clock, half a second at a time, for up to two minutes. */
async function press(flow: ReturnType<typeof createFlow>): Promise<string> {
  let settled = false;
  const result = flow
    .press()
    .then(
      () => "completed",
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    .finally(() => {
      settled = true;
    });
  for (let tick = 0; !settled && tick < 240; tick++) await vi.advanceTimersByTimeAsync(500);
  if (!settled) throw new Error("Create did not settle within two minutes on the fake clock.");
  return result;
}

/** The seller presses Create and, after each stop, presses it again PRESS_GAP_MS later, at most four times. */
async function createUntilDone(flow: ReturnType<typeof createFlow>): Promise<string[]> {
  const results: string[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await press(flow);
    results.push(result);
    if (result === "completed") break;
    await vi.advanceTimersByTimeAsync(PRESS_GAP_MS);
  }
  return results;
}

describe("AA-02 Create after a step confirms while the RPC node answering latest is behind it", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("control: with a node that keeps up, one press asks the wallet for the draft, the approval and the escrow once each", async () => {
    vi.useFakeTimers();
    const flow = createFlow(null);
    expect(await createUntilDone(flow)).toEqual(["completed"]);
    expect(flow.walletRequests).toEqual(["createDraft", "approvePrize", "escrow"]);
    expect(flow.reverted).toEqual([]);
    expect(flow.staleReads()).toBe(0);
  });

  it("asks the wallet for the NFT approval once when the reads after it come from a node behind the approval", async () => {
    vi.useFakeTimers();
    const flow = createFlow("approvePrize");
    const results = await createUntilDone(flow);
    // Control: reads were answered from the block before the approval, so the lag took effect.
    expect(flow.staleReads()).toBeGreaterThan(0);
    expect(flow.walletRequests, `press results: ${JSON.stringify(results)}`).toEqual(["createDraft", "approvePrize", "escrow"]);
    expect(results.at(-1)).toBe("completed");
  });

  it("asks the wallet for the escrow once when the reads after it come from a node behind the escrow", async () => {
    vi.useFakeTimers();
    const flow = createFlow("escrow");
    const results = await createUntilDone(flow);
    expect(flow.staleReads()).toBeGreaterThan(0);
    expect(flow.walletRequests, `press results: ${JSON.stringify(results)}`).toEqual(["createDraft", "approvePrize", "escrow"]);
    expect(flow.reverted).toEqual([]);
    expect(results.at(-1)).toBe("completed");
  });

  it("asks the wallet for the NFT approval once when its answer was lost and the reads after it come from a node behind it", async () => {
    vi.useFakeTimers();
    const flow = createFlow("approvePrize", "approvePrize");
    const results = await createUntilDone(flow);
    expect(flow.staleReads()).toBeGreaterThan(0);
    expect(flow.walletRequests, `press results: ${JSON.stringify(results)}`).toEqual(["createDraft", "approvePrize", "escrow"]);
    expect(results).toEqual([LOST, "completed"]);
  });

  it("asks the wallet for the escrow once when its answer was lost and the reads after it come from a node behind it", async () => {
    vi.useFakeTimers();
    const flow = createFlow("escrow", "escrow");
    const results = await createUntilDone(flow);
    expect(flow.staleReads()).toBeGreaterThan(0);
    expect(flow.walletRequests, `press results: ${JSON.stringify(results)}`).toEqual(["createDraft", "approvePrize", "escrow"]);
    expect(flow.reverted).toEqual([]);
    expect(results).toEqual([LOST, "completed"]);
  });
});

describe("FU-2 the block the service names for a lost step's spent nonce", () => {
  it("is the block its nonce read was pinned at, so whatever used the nonce was mined by then", async () => {
    // The seller's nonce 7 is mined at least two blocks deep below head 104: nonce 8 is next at the head and at block 103.
    const client = {
      async getBlockNumber() {
        return 104n;
      },
      async getTransactionCount() {
        return 8;
      }
    } as unknown as PublicClient;
    const manifest: DeploymentManifest = {
      ...fixtureTrust,
      chainId: 31337,
      version: 3,
      address: RAFFLE,
      usdc: "0x4444444444444444444444444444444444444444",
      runtimeCodeHash: keccak256("0x6001"),
      deploymentBlock: 1n
    };
    const service = createRaffleService(client, manifest, memoryPendingJournal());
    const checkpoint = {
      id: "escrow request",
      intentHash: transactionIntent(transactionFor({ kind: "escrow", id: ID })),
      nonce: 7,
      startedBlock: "100"
    };
    expect(await service.settleCheckpoint({ wallet: sellerWallet(), checkpoint, hash: null })).toEqual({ kind: "spent", block: 103n });
  });
});

const chainIntegration = process.env.RUN_CHAIN_INTEGRATION === "1" ? describe : describe.skip;
chainIntegration("AA-02 with the real service on a local chain", () => {
  let c: LocalChain, checkpoint: unknown;
  beforeAll(async () => {
    c = await localChain();
    await c.write(c.nft, "mint", [c.seller, 1n]);
  }, 30_000);
  beforeEach(async () => {
    checkpoint = await c.rpc("evm_snapshot");
    c.service = createRaffleService(c.client, c.manifest);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await c.rpc("evm_revert", [checkpoint]);
  });
  afterAll(() => c?.close());

  /**
   * The seller's Create on the studio, through the real service and wallet session. Once the `behindAt` step is mined, the
   * RPC answers "latest" with the block before it until the test clears `lag.behind`, as lagLatest does in
   * frontend-consistency.browser.test.ts. `prompts` lists each call the seller's wallet is asked to send. With `lost`, the
   * wallet sends the `behindAt` step but its answer never reaches LABx.
   */
  async function setup(behindAt: "approvePrize" | "escrow", lost = false) {
    const wallet = c.wallet(c.seller);
    await wallet.session.connect();
    const chainDraft: DraftInput = { ...draft, nft: c.nft.address, tokenId: 1n, salesEnd: (await c.client.getBlock()).timestamp + 86_400n };
    let record: Extract<CreateRecord, { kind: "draft" }> = {
      kind: "draft",
      data: encodeDraft(chainDraft),
      creationHash: null,
      id: null,
      pending: null
    };
    const lag = { behind: null as bigint | null, staleReads: 0 };
    const getBlock = c.client.getBlock.bind(c.client);
    vi.spyOn(c.client, "getBlock").mockImplementation(async args => {
      if (lag.behind !== null && args?.blockTag === "latest") {
        lag.staleReads++;
        return getBlock({ blockNumber: lag.behind });
      }
      return getBlock(args);
    });
    const prompts: string[] = [];
    const mined: string[] = [];
    const requestTransaction = wallet.session.requestTransaction.bind(wallet.session);
    let answerLost = false;
    vi.spyOn(wallet.session, "requestTransaction").mockImplementation(async (expected, transaction, beforeRequest, onProviderRequest) => {
      prompts.push(walletCall(transaction.data));
      const sent = await requestTransaction(expected, transaction, beforeRequest, onProviderRequest);
      if (!lost || answerLost || walletCall(transaction.data) !== (behindAt === "escrow" ? "escrow" : "approve")) return sent;
      answerLost = true;
      lag.behind = (await c.client.waitForTransactionReceipt({ hash: sent })).blockNumber - 1n;
      throw new Error("The wallet stopped answering.");
    });
    const submit = c.service.submit;
    vi.spyOn(c.service, "submit").mockImplementation(async input => {
      const tx = await submit(input);
      const receipt = await c.client.waitForTransactionReceipt({ hash: tx.hash });
      mined.push(`${input.prepared.action.kind} ${receipt.status}`);
      if (input.prepared.action.kind === behindAt && lag.behind === null) lag.behind = receipt.blockNumber - 1n;
      // The receipt checks need a second confirmation.
      await c.mine();
      return tx;
    });
    const press = () =>
      finishCreate({
        service: c.service,
        wallet: wallet.session,
        draft: chainDraft,
        record,
        save: next => {
          record = next;
        },
        assertIntent: () => undefined,
        onStep: () => undefined
      }).then(
        () => "completed",
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
    return { lag, prompts, mined, press, wallet: wallet.session };
  }
  function walletCall(data: Hex) {
    try {
      return decodeFunctionData({ abi: raffleAbi, data }).functionName;
    } catch {
      return decodeFunctionData({ abi: erc721Abi, data }).functionName;
    }
  }
  const nftOwner = () => c.client.readContract({ address: c.nft.address, abi: erc721Abi, functionName: "ownerOf", args: [1n] });

  it("asks the wallet for the NFT approval once when the reads after it come from a node behind the approval", async () => {
    const flow = await setup("approvePrize");
    // Two presses while the node is behind the approval, then one after it has caught up.
    const results = [await flow.press(), await flow.press()];
    flow.lag.behind = null;
    results.push(await flow.press());

    expect(flow.lag.staleReads).toBeGreaterThan(0);
    expect(flow.prompts, `press results: ${JSON.stringify(results)}; mined: ${JSON.stringify(flow.mined)}`).toEqual([
      "createRaffle",
      "approve",
      "escrow"
    ]);
    expect(results.at(-1)).toBe("completed");
    expect(await nftOwner()).toBe(c.raffle.address);
  }, 90_000);

  it("asks the wallet for the escrow once when the reads after it come from a node behind the escrow", async () => {
    const flow = await setup("escrow");
    // Two presses while the node is behind the escrow, then one after it has caught up.
    const results = [await flow.press(), await flow.press()];
    flow.lag.behind = null;
    results.push(await flow.press());

    expect(flow.lag.staleReads).toBeGreaterThan(0);
    expect(flow.prompts, `press results: ${JSON.stringify(results)}; mined: ${JSON.stringify(flow.mined)}`).toEqual([
      "createRaffle",
      "approve",
      "escrow"
    ]);
    expect(await nftOwner()).toBe(c.raffle.address);
    expect(results.at(-1)).toBe("completed");
  }, 90_000);

  it("asks the wallet for the escrow once when its answer was lost and the reads after it come from a node behind it", async () => {
    const flow = await setup("escrow", true);
    const results = [await flow.press()];
    expect(results).toEqual([LOST]);
    // The page's pending-send check clears the record from the nonces once the escrow is two blocks deep.
    await c.mine();
    const pending = await c.service.pending({ wallet: flow.wallet });
    if (!pending) throw new Error("The lost escrow left no pending record.");
    expect(pending.hash).toBeNull();
    expect(await c.service.settlePending({ wallet: flow.wallet, expected: pending })).toEqual({ kind: "spent" });
    // One press while the node is behind the escrow, then one after it has caught up.
    results.push(await flow.press());
    flow.lag.behind = null;
    results.push(await flow.press());

    expect(flow.lag.staleReads).toBeGreaterThan(0);
    expect(flow.prompts, `press results: ${JSON.stringify(results)}; mined: ${JSON.stringify(flow.mined)}`).toEqual([
      "createRaffle",
      "approve",
      "escrow"
    ]);
    expect(await nftOwner()).toBe(c.raffle.address);
    expect(results.at(-1)).toBe("completed");
  }, 90_000);
});
