/**
 * AA-43 regression: ordinary buying must not fill the saved outcome checkpoints until the overflow row blocks every action.
 *
 * Every purchase without an allowance sends an exact USDC approval first. Its confirmed receipt kept a saved checkpoint
 * until someone pressed Dismiss in the collapsed Activity list, so about 50 purchases filled the 100 checkpoints a page
 * load reads, and the overflow row then disabled every control, the automatic purchase included. Once its purchase is
 * confirmed, an approval's receipt has nothing to recover: the allowance is on chain and the purchase has its own receipt.
 * The purchase's receipt stays saved until Buy again or Dismiss, so buying on about 100 raffles filled a load the same
 * way. A receipt the load has confirmed no longer counts toward the 100 it reads; unresolved checkpoints still do.
 *
 * The outcome owner is the real one. The chain service is a fake that answers like the real one: canonical receipts,
 * and acknowledgment under the journal lock.
 */
import { describe, expect, it, vi } from "vitest";
import { encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import { createTransactionOutcomes, type OutcomeStorage, type TransactionOutcome } from "../../lib/chain/transaction-outcomes";
import type {
  CanonicalReceipt,
  Confirmation,
  DeploymentManifest,
  OutcomeInspection,
  PreparedAction,
  SubmittedAction,
  WalletSnapshot
} from "../../lib/chain/types";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";

const BUYER: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const RAFFLE: Address = "0x3333333333333333333333333333333333333333";
const CODE_HASH: Hex = `0x${"ab".repeat(32)}`;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  address: RAFFLE,
  usdc: USDC,
  runtimeCodeHash: CODE_HASH,
  deploymentBlock: 1n,
  version: 3
};
const hashOf = (index: number): Hex => `0x${index.toString(16).padStart(64, "0")}`;
const approval = (amount: bigint) => ({
  to: USDC,
  data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [RAFFLE, amount] })
});
const purchase = () => ({
  to: RAFFLE,
  data: encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [1n, 0, 1, PUBLISHED_TERMS_HASH] })
});
const checkpointKey = (hash: Hex) => `labx:outcome:v1:31337:${RAFFLE.toLowerCase()}:${CODE_HASH}:${BUYER.toLowerCase()}:${hash}`;

/** TransactionFlow's activeOutcome: one such row disables every transaction control of the wallet. */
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

function buyerSide() {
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
  const snapshot: WalletSnapshot = { kind: "connected", account: BUYER, chainId: 31337, revision: 1 };
  const wallet: WalletSessionPort = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    connect: async () => snapshot,
    refresh: async () => snapshot,
    disconnect: () => {},
    assertCurrent: async () => {},
    requestTransaction: async () => hashOf(1),
    signMessage: async () => hashOf(1)
  };
  /** The calls each hash made on chain, and the nonce it used. */
  const chain = new Map<Hex, { to: Address; data: Hex; nonce: number }>();
  const receipt = (hash: Hex): CanonicalReceipt => {
    const sent = chain.get(hash);
    if (!sent) throw new Error(`No transaction ${hash} in this test.`);
    return {
      hash,
      account: BUYER,
      chainId: 31337,
      to: sent.to,
      data: sent.data,
      value: 0n,
      nonce: sent.nonce,
      blockNumber: 40n + BigInt(sent.nonce),
      status: "success"
    };
  };
  const confirmed = (hash: Hex): Confirmation & { kind: "confirmed" } => ({
    kind: "confirmed",
    hash,
    blockNumber: receipt(hash).blockNumber,
    replacedHash: null,
    receipt: receipt(hash)
  });
  const service = {
    manifest,
    captureOutcomeLineage: () => null,
    retainOutcome: vi.fn(async (input: Parameters<RaffleService["retainOutcome"]>[0]) => {
      input.retain({ priorHash: null });
    }),
    acknowledgeOutcome: vi.fn(async (input: Parameters<RaffleService["acknowledgeOutcome"]>[0]) => {
      input.acknowledge();
    }),
    pending: vi.fn(async (): ReturnType<RaffleService["pending"]> => null),
    settlePending: vi.fn(async (): ReturnType<RaffleService["settlePending"]> => ({ kind: "changed" })),
    hashReplaced: vi.fn(async (): ReturnType<RaffleService["hashReplaced"]> => false),
    resume: vi.fn(async (): ReturnType<RaffleService["resume"]> => null),
    inspectOutcome: vi.fn(async ({ hash }: { hash: Hex }): Promise<OutcomeInspection> => confirmed(hash)),
    submit: vi.fn(async ({ prepared }: { prepared: PreparedAction }): Promise<SubmittedAction> => {
      // The account's next nonce after every transaction this chain has seen.
      const hash = hashOf(chain.size + 1),
        nonce = Math.max(-1, ...[...chain.values()].map(sent => sent.nonce)) + 1;
      chain.set(hash, { to: prepared.to, data: prepared.data, nonce });
      return { hash, account: BUYER, chainId: 31337, to: prepared.to, data: prepared.data, value: 0n };
    }),
    confirm: async ({
      transaction,
      beforeJournalWatch,
      beforeJournalClear
    }: Parameters<RaffleService["confirm"]>[0]): Promise<Confirmation> => {
      const nonce = chain.get(transaction.hash)?.nonce ?? 0;
      beforeJournalWatch?.({ transaction: { ...transaction, nonce }, pending: { id: `journal-${nonce}`, hash: transaction.hash, nonce } });
      beforeJournalClear?.({ receipt: receipt(transaction.hash), pending: { id: `journal-${nonce}`, hash: transaction.hash, nonce } });
      return confirmed(transaction.hash);
    }
  };
  const owner = createTransactionOutcomes(service, () => storage);
  const prepare = (call: { to: Address; data: Hex }, kind: "approveUsdc" | "buyMembership"): PreparedAction => ({
    account: BUYER,
    chainId: 31337,
    ...call,
    value: 0n,
    title: kind,
    amountUsdc: 12_500_000n,
    recipient: RAFFLE,
    block: { number: 39n, hash: CODE_HASH, timestamp: 1n },
    walletRevision: 1,
    action:
      kind === "approveUsdc"
        ? { kind, id: 1n, packId: 0, quantity: 1 }
        : {
            kind,
            id: 1n,
            packId: 0,
            quantity: 1,
            acceptedTerms: PUBLISHED_TERMS_HASH,
            agreements: { terms: true, rules: true, age: true },
            payment: { kind: "usdc" }
          }
  });
  return { map, chain, wallet, service, owner, prepare };
}

describe("AA-43 saved outcome checkpoints of ordinary purchases", () => {
  it("keeps one saved checkpoint per confirmed purchase, not one for its exact approval too, and both receipts on the page", async () => {
    const side = buyerSide();
    const approved = await side.owner.submit(side.prepare(approval(12_500_000n), "approveUsdc"), side.wallet);
    expect(approved).toMatchObject({ kind: "terminal", confirmation: { kind: "confirmed" }, submitted: { to: USDC } });
    const approvalHash = approved.kind === "terminal" ? approved.submitted.hash : null;
    expect([...side.map.values()]).toEqual([approvalHash]);

    // The purchase it funded keeps its receipt, which stays until Buy again or Dismiss. The approval's is no longer saved.
    const bought = await side.owner.submit(side.prepare(purchase(), "buyMembership"), side.wallet);
    expect(bought).toMatchObject({ kind: "terminal", confirmation: { kind: "confirmed" }, submitted: { to: RAFFLE } });
    expect([...side.map.values()]).toEqual([bought.kind === "terminal" ? bought.submitted.hash : null]);
    expect(side.owner.getSnapshot(BUYER)).toEqual([approved, bought]);
  });

  it("does not block actions after a page load that finds more saved approval receipts than one load reads", async () => {
    const side = buyerSide();
    // 120 approvals confirmed on earlier visits, each saved before this fix and never dismissed.
    for (let index = 1; index <= 120; index++) {
      side.chain.set(hashOf(index), { ...approval(BigInt(index)), nonce: index });
      side.map.set(checkpointKey(hashOf(index)), hashOf(index));
    }
    await side.owner.recover(BUYER);
    await vi.waitFor(() => expect(side.service.inspectOutcome).toHaveBeenCalledTimes(120));
    expect(side.owner.getSnapshot(BUYER).filter(blocksActions)).toEqual([]);
    // The first load read 100 and released them to make room. The other 20 stay saved until a purchase confirms.
    expect(side.map.size).toBe(20);
    const bought = await side.owner.submit(side.prepare(purchase(), "buyMembership"), side.wallet);
    expect([...side.map.values()]).toEqual([bought.kind === "terminal" ? bought.submitted.hash : null]);
  });

  it("leaves actions enabled and the automatic purchase running after a page load that finds more confirmed purchases than one load reads", async () => {
    const side = buyerSide();
    // 101 purchases confirmed on earlier visits, each receipt kept until Buy again or Dismiss.
    for (let index = 1; index <= 101; index++) {
      side.chain.set(hashOf(index), { ...purchase(), nonce: index });
      side.map.set(checkpointKey(hashOf(index)), hashOf(index));
    }
    await side.owner.recover(BUYER);
    expect(side.service.inspectOutcome).toHaveBeenCalledTimes(101);
    expect(side.owner.getSnapshot(BUYER).filter(blocksActions)).toEqual([]);
    // The next purchase on another raffle: its exact approval confirms, and nothing blocks the purchase that opens next.
    expect(await side.owner.submit(side.prepare(approval(12_500_000n), "approveUsdc"), side.wallet)).toMatchObject({
      kind: "terminal",
      confirmation: { kind: "confirmed" }
    });
    expect(side.owner.getSnapshot(BUYER).filter(blocksActions)).toEqual([]);
    expect(await side.owner.submit(side.prepare(purchase(), "buyMembership"), side.wallet)).toMatchObject({
      kind: "terminal",
      confirmation: { kind: "confirmed" },
      submitted: { to: RAFFLE }
    });
    expect(side.map.size).toBe(102);
  });

  it("still blocks actions while more unresolved saved transactions than one load reads could hide a purchase", async () => {
    const side = buyerSide();
    for (let index = 1; index <= 101; index++) {
      side.chain.set(hashOf(index), { ...purchase(), nonce: index });
      side.map.set(checkpointKey(hashOf(index)), hashOf(index));
    }
    // None of them is mined yet, so no receipt can be checked.
    side.service.inspectOutcome.mockImplementation(async ({ hash }) => ({
      kind: "pending",
      hash,
      reason: "unmined",
      transaction: { hash, account: BUYER, chainId: 31337, ...purchase(), value: 0n, nonce: side.chain.get(hash)?.nonce ?? 0 }
    }));
    await side.owner.recover(BUYER);
    expect(side.service.inspectOutcome).toHaveBeenCalledTimes(100);
    expect(side.owner.getSnapshot(BUYER).some(item => item.kind === "overflow")).toBe(true);
    expect(side.map.size).toBe(101);
  });
});
