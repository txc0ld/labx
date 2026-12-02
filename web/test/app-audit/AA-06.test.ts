/**
 * AA-06 regression: an outcome checkpoint must not outlive the journal record that held its hash.
 *
 * The seller's draft send STUCK is priced too low to be mined. Create stops after its 120 s watch, and the Studio's
 * "Check again" runs the outcome owner's resume, which saves a checkpoint for STUCK and ends pending after its 60 s watch.
 * The seller then speeds the send up in the wallet. Whoever clears the journal record first decides what is left. The
 * page's automatic saved-hash check clears it through owner.settlePending, which also drops STUCK's checkpoint and row.
 * Create's own watch clears it through service.confirm (create-flow.ts:197-199, service.ts:404-413), which never touches
 * outcome checkpoints, so a reload restores STUCK as an unverified row that no check or rescan removes, and TransactionFlow's
 * activeOutcome keeps every transaction control of the wallet disabled.
 *
 * It drives the real finishCreate, chain service, outcome owner and saved-hash check. Only the RPC, wallet and storage are fakes.
 */
import { describe, expect, it } from "vitest";
import {
  keccak256,
  toBytes,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { startSavedHashCheck } from "../../components/workflow/useTransactionOutcomes";
import { encodeDraft, finishCreate, type CreateRecord } from "../../lib/chain/create-flow";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import {
  createTransactionOutcomes,
  type OutcomeStorage,
  type TransactionOutcome,
  type TransactionOutcomes
} from "../../lib/chain/transaction-outcomes";
import { STANDARD_MEMBERSHIP_TIERS } from "../../lib/membership-tiers";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import type { DeploymentManifest, DraftInput, WalletSnapshot } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const SELLER: Address = "0x0dae6E01A88826b4E77d717d9639B64F749C0152";
const CONTRACT: Address = "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327";
const NFT: Address = "0x4444444444444444444444444444444444444444";
const CODE = "0x6001";
/** The draft send the wallet returned, and the wallet's speed-up of it: the same call at the same nonce with a higher fee. */
const STUCK = keccak256(toBytes("AA-06 stuck draft send"));
const SPEED_UP = keccak256(toBytes("AA-06 speed-up"));
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 11155111,
  version: 3,
  address: CONTRACT,
  usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};
const draft: DraftInput = {
  nft: NFT,
  tokenId: 1n,
  salesEnd: 1_800_000_000n + 86_400n,
  reserveNonce: keccak256("0x12"),
  reserveCommit: keccak256("0x34"),
  title: "Stuck draft",
  packs: STANDARD_MEMBERSHIP_TIERS.map(name => ({ name, priceUsdc: 1_000_000n, bonusEntries: 1, maxSupply: 10 }))
};
const blockHash = (number: bigint): Hex => `0x${number.toString(16).padStart(64, "0")}`;
const name = (hash: string | null) => (hash === STUCK ? "STUCK" : hash === SPEED_UP ? "SPEED_UP" : String(hash));

type Sent = { hash: Hex; from: Address; nonce: number; to: Address; input: Hex; value: bigint };

/**
 * The seller's chain as the service's PublicClient sees it. Nonces start at 7 and unmined sends wait in the pool.
 * waitForTransactionReceipt answers as viem does: the receipt of whatever was mined at the watched send's nonce, which is the
 * replacement's receipt for a replaced hash, or a timeout while nothing is. There are no logs, so Create stops where it looks
 * for the new draft's RaffleCreated event, after its draft step has settled.
 */
function sellerChain() {
  const state = {
    block: 100n,
    sent: new Map<Hex, Sent>(),
    pool: new Set<Hex>(),
    mined: new Map<Hex, bigint>(),
    duringNextWait: null as (() => void) | null
  };
  const latestNonce = (at: bigint) => 7 + [...state.mined.values()].filter(block => block <= at).length;
  function transaction(hash: Hex) {
    const sent = state.sent.get(hash),
      block = state.mined.get(hash);
    if (!sent || (block === undefined && !state.pool.has(hash))) throw new TransactionNotFoundError({ hash });
    return { ...sent, blockNumber: block ?? null, blockHash: block === undefined ? null : blockHash(block) };
  }
  function receipt(hash: Hex) {
    const sent = state.sent.get(hash),
      block = state.mined.get(hash);
    if (!sent || block === undefined) throw new TransactionReceiptNotFoundError({ hash });
    return {
      transactionHash: hash,
      from: sent.from,
      blockNumber: block,
      blockHash: blockHash(block),
      status: "success" as const,
      logs: []
    };
  }
  /** The wallet's Speed up: SPEED_UP replaces STUCK in the pool, is mined in the next block and gets a second confirmation. */
  function speedUp() {
    const stuck = state.sent.get(STUCK);
    if (!stuck) throw new Error("STUCK was never sent.");
    state.pool.delete(STUCK);
    state.sent.set(SPEED_UP, { ...stuck, hash: SPEED_UP });
    state.mined.set(SPEED_UP, ++state.block);
    state.block++;
  }
  const client = {
    async getBlock({ blockNumber }: { blockNumber?: bigint } = {}) {
      const number = blockNumber ?? state.block;
      return { number, hash: blockHash(number), timestamp: 1_800_000_000n + number, baseFeePerGas: 1_000_000_000n };
    },
    async getBlockNumber() {
      return state.block;
    },
    async getChainId() {
      return manifest.chainId;
    },
    async getCode({ address }: { address: Address }) {
      return address.toLowerCase() === CONTRACT.toLowerCase() ? CODE : undefined;
    },
    async readContract({ functionName }: { functionName: string }) {
      if (functionName === "contractVersion") return 3n;
      if (functionName === "usdc") return manifest.usdc;
      if (functionName === "ownerOf") return SELLER;
      throw new Error(`No ${functionName} read in this test.`);
    },
    async call() {
      return { data: "0x" };
    },
    async estimateMaxPriorityFeePerGas() {
      return 1_000_000n;
    },
    async getBalance() {
      return 10n ** 18n;
    },
    async estimateGas() {
      return 300_000n;
    },
    async getTransactionCount({ blockTag, blockNumber }: { blockTag?: "latest" | "pending"; blockNumber?: bigint }) {
      return blockNumber !== undefined
        ? latestNonce(blockNumber)
        : latestNonce(state.block) + (blockTag === "pending" ? state.pool.size : 0);
    },
    async getLogs() {
      return [];
    },
    async getTransaction({ hash }: { hash: Hex }) {
      return transaction(hash);
    },
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      return receipt(hash);
    },
    async waitForTransactionReceipt({ hash }: { hash: Hex }) {
      const during = state.duringNextWait;
      state.duringNextWait = null;
      during?.();
      const nonce = state.sent.get(hash)?.nonce;
      const landed = [...state.mined.keys()].find(mined => state.sent.get(mined)?.nonce === nonce);
      if (!landed) throw new WaitForTransactionReceiptTimeoutError({ hash });
      return receipt(landed);
    }
  } as unknown as PublicClient;
  return {
    client,
    speedUp,
    speedUpDuringNextWait() {
      state.duringNextWait = speedUp;
    },
    broadcast(transaction: { to: Address; data: Hex; value: bigint; nonce?: number }, hash: Hex) {
      if (transaction.nonce === undefined) throw new Error("LABx always sets the nonce.");
      state.sent.set(hash, {
        hash,
        from: SELLER,
        nonce: transaction.nonce,
        to: transaction.to,
        input: transaction.data,
        value: transaction.value
      });
      state.pool.add(hash);
      return hash;
    }
  };
}

/** A connected seller wallet that sends what it is asked to and returns STUCK. */
function sellerWallet(chain: ReturnType<typeof sellerChain>): WalletSessionPort {
  const snapshot: WalletSnapshot = { kind: "connected", account: SELLER, chainId: manifest.chainId, revision: 1 };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    connect: async () => snapshot,
    refresh: async () => snapshot,
    disconnect: () => {},
    assertCurrent: async () => {},
    signMessage: async () => {
      throw new Error("No signatures in this test.");
    },
    async requestTransaction(_expected, transaction, beforeRequest, onProviderRequest) {
      await beforeRequest?.();
      onProviderRequest?.();
      return chain.broadcast(transaction, STUCK);
    }
  };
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

function rowHash(item: TransactionOutcome) {
  return "submitted" in item ? (item.submitted?.hash ?? null) : "hash" in item ? item.hash : null;
}
/** TransactionFlow's activeOutcome (TransactionFlow.tsx:139): one such row disables every transaction control of the wallet. */
function blocksActions(item: TransactionOutcome) {
  return (
    item.kind === "overflow" ||
    item.kind === "submitting" ||
    item.kind === "checking" ||
    item.kind === "pending" ||
    item.kind === "recovery" ||
    item.kind === "unverified" ||
    (item.kind === "error" && (item.submitted !== null || item.id === "storage-error"))
  );
}
const blocking = (owner: TransactionOutcomes) =>
  owner
    .getSnapshot(SELLER)
    .filter(blocksActions)
    .map(item => `${item.kind} ${name(rowHash(item))}`);

/** The page's automatic check of the journal's saved hash (useSavedHashCheck), run until it reports. */
function savedHashCheck(owner: TransactionOutcomes, service: RaffleService, wallet: WalletSessionPort) {
  return new Promise<"attention" | "settled" | "replaced">(resolve => {
    const run = { stop: undefined as (() => void) | undefined, done: false };
    const report = (status: "attention" | "settled" | "replaced") => {
      run.done = true;
      run.stop?.();
      resolve(status);
    };
    run.stop = startSavedHashCheck({
      owner,
      service,
      wallet,
      account: SELLER,
      hash: STUCK,
      onAttention: () => report("attention"),
      onSettled: replaced => report(replaced ? "replaced" : "settled"),
      visibility: { visible: () => true, onVisible: () => () => {} }
    });
    if (run.done) run.stop();
  });
}

describe("AA-06 the outcome checkpoint of a replaced draft send", () => {
  it.each(["the page's saved-hash check", "Create's own watch"])(
    "leaves no row that pauses the wallet's actions when %s clears the journal record first",
    async clearer => {
      const chain = sellerChain(),
        journal = memoryPendingJournal(),
        wallet = sellerWallet(chain);
      const service = createRaffleService(chain.client, manifest, journal);
      const { map, storage } = memoryStorage();
      const checkpoints = () => [...map.entries()].filter(([key]) => key.startsWith("labx:outcome:v1:")).map(([, value]) => name(value));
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
          wallet,
          draft,
          record,
          save: next => {
            record = next;
          },
          assertIntent: () => {},
          onStep: () => {}
        });

      // Create sends the draft. The wallet returns STUCK, which is not mined within Create's 120 s watch.
      await expect(press()).rejects.toThrow("Creation stopped. Wait for canonical confirmation, then click Create to resume.");
      expect(journal.read(SELLER)).toMatchObject({ nonce: 7, hash: STUCK });
      expect(record.pending).toMatchObject({ step: "createDraft", hash: STUCK, checkpoint: { nonce: 7 } });

      // The Studio's "Check again" (ResumeTransaction.tsx:117) runs the outcome owner's resume. It saves a checkpoint for
      // STUCK, and its 60 s watch ends pending.
      const owner = createTransactionOutcomes(service, () => storage);
      expect(await owner.resume(STUCK, wallet)).toMatchObject({ kind: "pending", submitted: { hash: STUCK } });
      expect(checkpoints()).toEqual(["STUCK"]);

      // The seller speeds the send up in the wallet, and SPEED_UP is mined with two confirmations.
      if (clearer === "Create's own watch") {
        // That happens while the seller's next Create press waits on STUCK. Its watch gets SPEED_UP's receipt and clears the
        // journal record under the lock, saving SPEED_UP as the draft step's hash.
        chain.speedUpDuringNextWait();
        await expect(press()).rejects.toThrow("Expected one canonical creation event.");
        expect(record.pending).toMatchObject({ step: "createDraft", hash: SPEED_UP });
      } else chain.speedUp();
      // The page's automatic saved-hash check runs next. It clears the record from the nonces unless Create already did, and
      // either way the nonces show STUCK replaced.
      expect(await savedHashCheck(owner, service, wallet)).toBe("replaced");
      expect(journal.read(SELLER)).toBeNull();

      // A reload rebuilds the wallet's rows from the saved checkpoints. The seller then uses what the page offers on a row
      // that is not a receipt: Check confirmation. A window focus rescans, and acknowledge is what Dismiss calls.
      const reloaded = createTransactionOutcomes(service, () => storage);
      await reloaded.recover(SELLER);
      const afterReload = blocking(reloaded);
      await reloaded.resume(STUCK, wallet);
      await reloaded.synchronize(SELLER);
      for (const row of reloaded.getSnapshot(SELLER)) await reloaded.acknowledge(row, wallet);
      expect({
        thisTab: blocking(owner),
        afterReload,
        afterWaysOut: blocking(reloaded),
        checkpoints: checkpoints().filter(hash => hash === "STUCK")
      }).toEqual({ thisTab: [], afterReload: [], afterWaysOut: [], checkpoints: [] });
    }
  );

  it("leaves no checkpoint that pauses the wallet's actions when the seller reloads right after Create's own watch clears the record", async () => {
    const chain = sellerChain(),
      journal = memoryPendingJournal(),
      wallet = sellerWallet(chain);
    const service = createRaffleService(chain.client, manifest, journal);
    const { map, storage } = memoryStorage();
    const checkpoints = () => [...map.entries()].filter(([key]) => key.startsWith("labx:outcome:v1:")).map(([, value]) => name(value));
    // The page's outcome owner, which the Studio hands to every Create press.
    const owner = createTransactionOutcomes(service, () => storage);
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
        wallet,
        draft,
        record,
        save: next => {
          record = next;
        },
        assertIntent: () => {},
        onStep: () => {},
        outcomes: owner
      });

    await expect(press()).rejects.toThrow("Creation stopped. Wait for canonical confirmation, then click Create to resume.");
    expect(await owner.resume(STUCK, wallet)).toMatchObject({ kind: "pending", submitted: { hash: STUCK } });
    expect(checkpoints()).toEqual(["STUCK"]);
    // The seller speeds the send up while the next press waits on STUCK, and that press's watch clears the journal record.
    chain.speedUpDuringNextWait();
    await expect(press()).rejects.toThrow("Expected one canonical creation event.");
    expect(journal.read(SELLER)).toBeNull();

    // The seller reloads before any check of the saved hash or rescan runs in this document.
    const reloaded = createTransactionOutcomes(service, () => storage);
    await reloaded.recover(SELLER);
    expect({ thisTab: blocking(owner), afterReload: blocking(reloaded), checkpoints: checkpoints() }).toEqual({
      thisTab: [],
      afterReload: [],
      checkpoints: []
    });
    // The page's saved-hash check still reports STUCK replaced.
    expect(await savedHashCheck(owner, service, wallet)).toBe("replaced");
  });

  it("control: a speed-up during Create's first watch, which the page never checked, is not reported as a replaced send", async () => {
    const chain = sellerChain(),
      journal = memoryPendingJournal(),
      wallet = sellerWallet(chain);
    const service = createRaffleService(chain.client, manifest, journal);
    const { storage } = memoryStorage();
    const owner = createTransactionOutcomes(service, () => storage);
    let record: Extract<CreateRecord, { kind: "draft" }> = {
      kind: "draft",
      data: encodeDraft(draft),
      creationHash: null,
      id: null,
      pending: null
    };
    chain.speedUpDuringNextWait();
    await expect(
      finishCreate({
        service,
        wallet,
        draft,
        record,
        save: next => {
          record = next;
        },
        assertIntent: () => {},
        onStep: () => {},
        outcomes: owner
      })
    ).rejects.toThrow("Expected one canonical creation event.");
    expect(record.pending).toMatchObject({ step: "createDraft", hash: SPEED_UP });
    expect({ replacedSends: owner.replacedSendCount(SELLER), check: await savedHashCheck(owner, service, wallet) }).toEqual({
      replacedSends: 0,
      check: "settled"
    });
  });
});
