/**
 * App audit 2026-11-14, candidate AA-03: Create recovery looks for a lost draft only at the nonce LABx requested.
 *
 * LABx passes the pending nonce it read (7) with the createRaffle request. A wallet with its own nonce tracker that knows
 * of an earlier transaction LABx's RPC had not seen sends the draft at 8 instead and returns its hash. The draft is still
 * unmined when Create's two-minute watch ends. The seller speeds it up in the wallet, and the replacement is mined at 8.
 * The Studio's saved-hash check finds the returned hash gone and clears the journal record from the seller's nonces. The
 * seller presses Create again. Expected: one createRaffle per saved draft, and Create continues from the sped-up
 * transaction, as it does when the wallet keeps the requested nonce (the control row).
 *
 * Drives the real chain service, finishCreate, the outcome registry and startSavedHashCheck, the way SellerDraftForm and
 * the Studio's ResumeTransaction call them. Only the RPC and the wallet are faked. From web/:
 *   npx vitest run test/app-audit/AA-03.test.ts
 * The second describe runs the same sequence on an isolated Anvil chain with a real wallet session and fee-bump
 * replacement, and lets every later request through, so a second createRaffle lands as a second raffle:
 *   RUN_CHAIN_INTEGRATION=1 npx vitest run test/app-audit/AA-03.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  erc721Abi,
  keccak256,
  toHex,
  TransactionNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Abi,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { startSavedHashCheck } from "../../components/workflow/useTransactionOutcomes";
import { raffleAbi } from "../../lib/chain/abi";
import { encodeDraft, finishCreate, type CreateRecord } from "../../lib/chain/create-flow";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import { createTransactionOutcomes, type OutcomeStorage } from "../../lib/chain/transaction-outcomes";
import { hash } from "../../lib/chain/validation";
import { WalletSession } from "../../lib/chain/wallet-session";
import { STANDARD_MEMBERSHIP_TIERS } from "../../lib/membership-tiers";
import type { WalletSessionPort } from "../../lib/chain/ports";
import type { DeploymentManifest, DraftInput, WalletProvider, WalletSnapshot } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";
import { localChain, type LocalChain } from "../fixtures/local-chain";

const SELLER: Address = "0x0dae6E01A88826b4E77d717d9639B64F749C0152";
const CONTRACT: Address = "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327";
const NFT: Address = "0x4444444444444444444444444444444444444444";
const ELSEWHERE: Address = "0x5555555555555555555555555555555555555555";
const CODE = "0x6001";
/** The hash the wallet returned for the createRaffle request. */
const SENT: Hex = `0x${"a1".repeat(32)}`;
/** The wallet's speed-up of SENT: the same call at the same nonce with a higher fee. */
const SPED_UP: Hex = `0x${"b2".repeat(32)}`;
/** A transaction of the wallet's own that LABx's RPC had not seen when it read the pending nonce. */
const OWN: Hex = `0x${"c3".repeat(32)}`;
const STOPPED = "Creation stopped. Wait for canonical confirmation, then click Create to resume.";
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
  title: "One create intent",
  packs: STANDARD_MEMBERSHIP_TIERS.map(name => ({ name, priceUsdc: 1_000_000n, bonusEntries: 1, maxSupply: 10 }))
};
const DRAFT_DATA = encodeDraft(draft);
const blockHash = (number: bigint): Hex => `0x${number.toString(16).padStart(64, "0")}`;
type DraftRecord = Extract<CreateRecord, { kind: "draft" }>;
type ChainTransaction = { hash: Hex; nonce: number; to: Address; input: Hex; blockNumber: bigint | null };

function memoryStorage(): OutcomeStorage {
  const map = new Map<string, string>();
  return {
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
}
const alwaysVisible = { visible: () => true, onVisible: () => () => {} };

/**
 * A chain that answers the reads Create makes to prepare, send and watch a draft, to settle a lost step from the seller's
 * nonces and to find the draft's RaffleCreated event. It has no receipts, so a draft Create finds stops at its confirmation.
 */
function sellerChain() {
  const state = { block: 100n, latest: 7, pending: 7 };
  const transactions = new Map<string, ChainTransaction>();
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
    async getCode({ address }: { address: string }) {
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
      return blockNumber !== undefined || blockTag === "latest" ? state.latest : state.pending;
    },
    // One RaffleCreated event for each of the seller's createRaffle calls mined in the range.
    async getLogs({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) {
      return [...transactions.values()]
        .filter(tx => tx.blockNumber !== null && tx.blockNumber >= fromBlock && tx.blockNumber <= toBlock && tx.input === DRAFT_DATA)
        .map(tx => ({ removed: false, transactionHash: tx.hash, blockNumber: tx.blockNumber }));
    },
    async getTransaction({ hash }: { hash: Hex }) {
      const tx = transactions.get(hash.toLowerCase());
      if (!tx) throw new TransactionNotFoundError({ hash });
      return {
        hash: tx.hash,
        from: SELLER,
        nonce: tx.nonce,
        to: tx.to,
        input: tx.input,
        value: 0n,
        blockNumber: tx.blockNumber,
        blockHash: tx.blockNumber === null ? null : blockHash(tx.blockNumber)
      };
    },
    async getTransactionReceipt() {
      throw new Error("This RPC has no receipts.");
    },
    // The draft is still unmined when Create's two-minute watch ends.
    async waitForTransactionReceipt({ hash }: { hash: Hex }) {
      throw new WaitForTransactionReceiptTimeoutError({ hash });
    }
  } as unknown as PublicClient;
  return {
    client,
    state,
    broadcast(tx: Omit<ChainTransaction, "blockNumber">) {
      transactions.set(tx.hash.toLowerCase(), { ...tx, blockNumber: null });
      state.pending = Math.max(state.pending, tx.nonce + 1);
    },
    /** The wallet replaces `original` with `replacement` at the same nonce, and every pending transaction is mined two blocks deep. */
    speedUp(original: Hex, replacement: Hex) {
      const tx = transactions.get(original.toLowerCase());
      if (!tx) throw new Error("Nothing to speed up.");
      transactions.delete(original.toLowerCase());
      transactions.set(replacement.toLowerCase(), { ...tx, hash: replacement });
      for (const pending of transactions.values()) if (pending.blockNumber === null) pending.blockNumber = state.block + 2n;
      state.latest = state.pending;
      state.block += 4n;
    }
  };
}

/**
 * The seller's wallet. Its first request broadcasts the draft and returns SENT. With `ownNonce` the wallet first sends a
 * transaction of its own at the nonce LABx asked for and sends the draft at the next nonce. The seller rejects any later request.
 */
function sellerWallet(chain: ReturnType<typeof sellerChain>, ownNonce: boolean) {
  const snapshot: WalletSnapshot = { kind: "connected", account: SELLER, chainId: manifest.chainId, revision: 1 };
  const requests: { call: string; nonce: number | undefined }[] = [];
  const wallet: WalletSessionPort = {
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
      requests.push({ call: transaction.data === DRAFT_DATA ? "createRaffle" : transaction.data.slice(0, 10), nonce: transaction.nonce });
      if (requests.length > 1) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      const requested = transaction.nonce ?? chain.state.pending;
      if (ownNonce) chain.broadcast({ hash: OWN, nonce: requested, to: ELSEWHERE, input: "0x" });
      chain.broadcast({ hash: SENT, nonce: ownNonce ? requested + 1 : requested, to: transaction.to, input: transaction.data });
      return SENT;
    }
  };
  return { wallet, requests };
}

describe("AA-03: Create after the seller sped up a draft whose returned hash the chain no longer knows", () => {
  it.each([
    { label: "keeps the nonce LABx asked for (control)", ownNonce: false, sentAt: 7 },
    { label: "sends the draft at its own next nonce", ownNonce: true, sentAt: 8 }
  ])("continues from the sped-up draft and asks for one createRaffle in all when the wallet $label", async ({ ownNonce, sentAt }) => {
    const chain = sellerChain(),
      journal = memoryPendingJournal(),
      { wallet, requests } = sellerWallet(chain, ownNonce);
    const service = createRaffleService(chain.client, manifest, journal);
    let record: DraftRecord = { kind: "draft", data: DRAFT_DATA, creationHash: null, id: null, pending: null };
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

    // 1. Create: LABx asks for nonce 7, the wallet returns SENT, and the draft is still unmined when the watch ends.
    await expect(press()).rejects.toThrow(STOPPED);
    expect(requests).toEqual([{ call: "createRaffle", nonce: 7 }]);
    expect(record.pending).toMatchObject({ step: "createDraft", hash: SENT });
    expect(journal.read(SELLER)).toMatchObject({ hash: SENT });
    expect(await chain.client.getTransaction({ hash: SENT })).toMatchObject({ nonce: sentAt, blockNumber: null });

    // 2. The seller speeds the draft up in the wallet: SPED_UP replaces SENT at the same nonce and is mined.
    chain.speedUp(SENT, SPED_UP);

    // 3. The Studio's saved-hash check finds SENT gone and clears its journal record from the seller's nonces.
    const owner = createTransactionOutcomes(service, memoryStorage);
    const onAttention = vi.fn(),
      onSettled = vi.fn();
    const stop = startSavedHashCheck({
      owner,
      service,
      wallet,
      account: SELLER,
      hash: SENT,
      onAttention,
      onSettled,
      visibility: alwaysVisible
    });
    try {
      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith(true));
    } finally {
      stop();
    }
    expect(onAttention).not.toHaveBeenCalled();
    expect(journal.read(SELLER)).toBeNull();

    // 4. The seller presses Create again. The draft at SPED_UP is the only one this intent may have, so Create continues
    // from it and, with no receipts on this RPC, stops at its confirmation without another wallet request.
    const outcome = await press().then(
      () => "finished",
      (error: unknown) => error
    );
    expect.soft(requests).toEqual([{ call: "createRaffle", nonce: 7 }]);
    expect.soft(record.pending).toMatchObject({ step: "createDraft", hash: SPED_UP });
    expect.soft(outcome).toMatchObject({ message: STOPPED });
  });
});

type SendParams = {
  from: Address;
  to: Address;
  data: Hex;
  value: Hex;
  chainId: Hex;
  nonce?: Hex;
  maxFeePerGas?: Hex;
  maxPriorityFeePerGas?: Hex;
};
const runChain = process.env.RUN_CHAIN_INTEGRATION === "1" ? describe : describe.skip;
const CONTRACT_ABIS: readonly Abi[] = [raffleAbi, erc721Abi];
function callName(data: Hex) {
  for (const abi of CONTRACT_ABIS) {
    try {
      return decodeFunctionData({ abi, data }).functionName;
    } catch {
      /* another contract's call */
    }
  }
  return data.slice(0, 10);
}

runChain("AA-03 on isolated Anvil: Create after a sped-up draft the wallet sent at its own nonce", () => {
  let c: LocalChain, checkpoint: unknown;
  beforeAll(async () => {
    c = await localChain();
    await c.write(c.nft, "mint", [c.seller, 1n]);
  }, 30_000);
  beforeEach(async () => {
    checkpoint = await c.rpc("evm_snapshot");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await c.rpc("evm_setAutomine", [true]);
    await c.rpc("evm_revert", [checkpoint]);
  });
  afterAll(() => c?.close());

  it.each([
    { label: "keeps the nonce LABx asked for (control)", ownNonce: false },
    { label: "sends the draft at its own next nonce", ownNonce: true }
  ])(
    "creates one raffle from one createRaffle request when the wallet $label",
    async ({ ownNonce }) => {
      const journal = memoryPendingJournal(),
        service = createRaffleService(c.client, c.manifest, journal);
      const requests: SendParams[] = [];
      // The seller's wallet. With `ownNonce`, its first request goes out after a transaction of its own that takes the nonce
      // LABx asked for, which LABx's RPC had not seen. Every request is broadcast.
      const provider: WalletProvider = {
        async request({ method, params }) {
          if (method === "eth_chainId") return "0x7a69";
          if (method === "eth_accounts" || method === "eth_requestAccounts") return [c.seller];
          if (method === "wallet_switchEthereumChain") return null;
          if (method !== "eth_sendTransaction") return c.rpc(method, params);
          const call = params?.[0] as SendParams;
          requests.push(call);
          if (requests.length > 1 || !ownNonce) return c.rpc("eth_sendTransaction", [call]);
          const asked = Number(call.nonce);
          await c.rpc("eth_sendTransaction", [{ from: c.seller, to: c.stranger, value: "0x0", gas: "0x5208", nonce: toHex(asked) }]);
          return c.rpc("eth_sendTransaction", [{ ...call, nonce: toHex(asked + 1) }]);
        }
      };
      const wallet = new WalletSession(provider, 31337);
      await wallet.connect();
      const draft: DraftInput = {
        nft: c.nft.address,
        tokenId: 1n,
        salesEnd: (await c.client.getBlock()).timestamp + 86_400n,
        reserveNonce: keccak256("0x12"),
        reserveCommit: keccak256("0x34"),
        title: "One create intent",
        packs: STANDARD_MEMBERSHIP_TIERS.map(name => ({ name, priceUsdc: 1_000_000n, bonusEntries: 1, maxSupply: 10 }))
      };
      let record: DraftRecord = { kind: "draft", data: encodeDraft(draft), creationHash: null, id: null, pending: null };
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
      const asked = await c.client.getTransactionCount({ address: c.seller, blockTag: "pending" });

      // 1. Create while no blocks are made: the draft stays unmined and Create's watch, cut here to half a second, ends.
      await c.rpc("evm_setAutomine", [false]);
      const wait = c.client.waitForTransactionReceipt;
      vi.spyOn(c.client, "waitForTransactionReceipt").mockImplementationOnce(args => wait({ ...args, timeout: 500 }));
      await expect(press()).rejects.toThrow(STOPPED);
      const sent = record.pending?.hash;
      if (!sent) throw new Error("Create kept no hash for the draft.");
      const original = await c.client.getTransaction({ hash: sent });
      expect(original).toMatchObject({ nonce: ownNonce ? asked + 1 : asked, blockNumber: null });

      // 2. The seller speeds the draft up in the wallet: the same call at the same nonce with twice the fee. It is mined and
      // the original hash is gone.
      const spedUp = hash(
        await c.rpc("eth_sendTransaction", [
          {
            from: c.seller,
            to: c.raffle.address,
            data: original.input,
            value: "0x0",
            gas: toHex(original.gas),
            nonce: toHex(original.nonce),
            maxFeePerGas: toHex((original.maxFeePerGas ?? 0n) * 2n),
            maxPriorityFeePerGas: toHex((original.maxPriorityFeePerGas ?? 0n) * 2n + 1n)
          }
        ])
      );
      await c.mine();
      await c.mine();
      await c.mine();
      await expect(c.client.getTransaction({ hash: sent })).rejects.toThrow(TransactionNotFoundError);
      expect(await c.client.getTransactionReceipt({ hash: spedUp })).toMatchObject({ status: "success" });

      // 3. The Studio's saved-hash check clears the journal record from the seller's nonces.
      const owner = createTransactionOutcomes(service, memoryStorage);
      const onAttention = vi.fn(),
        onSettled = vi.fn();
      const stop = startSavedHashCheck({
        owner,
        service,
        wallet,
        account: c.seller,
        hash: sent,
        onAttention,
        onSettled,
        visibility: alwaysVisible
      });
      try {
        await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith(true), { timeout: 5_000 });
      } finally {
        stop();
      }
      expect(journal.read(c.seller)).toBeNull();

      // 4. Blocks again: each send is mined at once, and one more block gives it its second confirmation. The seller presses
      // Create again and confirms whatever the wallet shows.
      await c.rpc("evm_setAutomine", [true]);
      const submit = service.submit;
      vi.spyOn(service, "submit").mockImplementation(async input => {
        const tx = await submit(input);
        await c.client.waitForTransactionReceipt({ hash: tx.hash });
        await c.mine();
        return tx;
      });
      const result = await press();
      expect.soft(requests.map(call => callName(call.data))).toEqual(["createRaffle", "approve", "escrow"]);
      expect.soft(result.id).toBe(1n);
      expect.soft(await c.client.readContract({ address: c.raffle.address, abi: raffleAbi, functionName: "nextId" })).toBe(2n);
    },
    60_000
  );
});
