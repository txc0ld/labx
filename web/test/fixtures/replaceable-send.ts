import {
  encodeFunctionData,
  keccak256,
  toBytes,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { memoryPendingJournal, transactionIntent } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { OutcomeStorage } from "../../lib/chain/transaction-outcomes";
import type { WalletSessionPort } from "../../lib/chain/ports";
import type { DeploymentManifest, WalletSnapshot } from "../../lib/chain/types";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "./deployment";

export const BUYER: Address = "0x0dae6E01A88826b4E77d717d9639B64F749C0152";
const CONTRACT: Address = "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327";
const USDC: Address = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const CODE = "0x6001";
/**
 * The buyer's purchase, sent at nonce 7 and saved in the pending journal, the wallet's cancel of it at the same nonce, and
 * the wallet's speed-up of the same purchase at that nonce.
 */
export const SENT = keccak256(toBytes("replaceable purchase"));
export const CANCEL = keccak256(toBytes("replaceable purchase cancel"));
export const SPEED_UP = keccak256(toBytes("replaceable purchase speed-up"));
export const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 11155111,
  version: 3,
  address: CONTRACT,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};
const PURCHASE = encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [1n, 0, 1, PUBLISHED_TERMS_HASH] });
const blockHash = (number: bigint): Hex => `0x${number.toString(16).padStart(64, "0")}`;

type Sent = { hash: Hex; from: Address; nonce: number; to: Address; input: Hex; value: bigint };

/**
 * A buyer whose purchase SENT waits unmined in the pool, with its hash saved in the pending journal and an outcome
 * checkpoint, as the page leaves it after the first one-minute watch. The chain is a method-level PublicClient fake whose
 * nonces start at 7; cancel() is the wallet's cancel: SENT leaves the pool and a self-send takes nonce 7, two blocks deep.
 * Every tab of the browser shares the journal and the checkpoint storage.
 */
export function replaceableSend() {
  const state = { block: 100n, sent: new Map<Hex, Sent>(), pool: new Set<Hex>(), mined: new Map<Hex, bigint>(), lagging: new Set<Hex>() };
  const latestNonce = (at: bigint) => 7 + [...state.mined.values()].filter(block => block <= at).length;
  function transaction(hash: Hex) {
    const sent = state.sent.get(hash),
      block = state.mined.get(hash);
    if (state.lagging.delete(hash) || !sent || (block === undefined && !state.pool.has(hash))) throw new TransactionNotFoundError({ hash });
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
      if (functionName === "usdc") return USDC;
      throw new Error(`No ${functionName} read in this test.`);
    },
    async getTransactionCount({ blockTag, blockNumber }: { blockTag?: "latest" | "pending"; blockNumber?: bigint }) {
      return blockNumber !== undefined
        ? latestNonce(blockNumber)
        : latestNonce(state.block) + (blockTag === "pending" ? state.pool.size : 0);
    },
    async getTransaction({ hash }: { hash: Hex }) {
      return transaction(hash);
    },
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      return receipt(hash);
    },
    // Resolves once the hash has its second confirmation; otherwise the watch ends pending, as after its one minute.
    async waitForTransactionReceipt({ hash }: { hash: Hex }) {
      const block = state.mined.get(hash);
      if (block === undefined || state.block <= block) throw new WaitForTransactionReceiptTimeoutError({ hash });
      return receipt(hash);
    }
  } as unknown as PublicClient;

  state.sent.set(SENT, { hash: SENT, from: BUYER, nonce: 7, to: CONTRACT, input: PURCHASE, value: 0n });
  state.pool.add(SENT);
  const journal = memoryPendingJournal();
  journal.write(BUYER, {
    id: "purchase",
    intentHash: transactionIntent({ to: CONTRACT, data: PURCHASE, value: 0n }),
    nonce: 7,
    startedBlock: "99",
    hash: SENT
  });
  const map = new Map<string, string>();
  const checkpoint = `labx:outcome:v1:${manifest.chainId}:${CONTRACT.toLowerCase()}:${manifest.runtimeCodeHash.toLowerCase()}:${BUYER.toLowerCase()}:${SENT}`;
  map.set(checkpoint, SENT);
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
  const snapshot: WalletSnapshot = { kind: "connected", account: BUYER, chainId: manifest.chainId, revision: 1 };
  const forbidden = async (): Promise<never> => {
    throw new Error("Nothing in this test opens the wallet.");
  };
  const wallet: WalletSessionPort = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    connect: forbidden,
    refresh: async () => snapshot,
    disconnect: () => {},
    assertCurrent: async () => {},
    requestTransaction: forbidden,
    signMessage: forbidden
  };
  return {
    client,
    journal,
    map,
    storage,
    wallet,
    checkpoint,
    service: createRaffleService(client, manifest, journal),
    /** The wallet's cancel: a zero-value self-send takes nonce 7 and gets a second confirmation. */
    cancel() {
      state.pool.delete(SENT);
      state.sent.set(CANCEL, { hash: CANCEL, from: BUYER, nonce: 7, to: BUYER, input: "0x", value: 0n });
      state.mined.set(CANCEL, ++state.block);
      state.block++;
    },
    /** LABx's node evicts SENT, and `blocks` blocks pass with nothing at nonce 7. */
    drop(blocks: bigint) {
      state.pool.delete(SENT);
      state.block += blocks;
    },
    /** The wallet's speed-up of the same purchase takes nonce 7 and gets a second confirmation. */
    speedUp() {
      state.pool.delete(SENT);
      state.sent.set(SPEED_UP, { hash: SPEED_UP, from: BUYER, nonce: 7, to: CONTRACT, input: PURCHASE, value: 0n });
      state.mined.set(SPEED_UP, ++state.block);
      state.block++;
    },
    /** SENT itself is mined at nonce 7 and gets a second confirmation. */
    mine() {
      state.pool.delete(SENT);
      state.mined.set(SENT, ++state.block);
      state.block++;
    },
    /** The next read of SENT reaches a node behind the others, which does not know it yet. */
    lagOnce() {
      state.lagging.add(SENT);
    }
  };
}
