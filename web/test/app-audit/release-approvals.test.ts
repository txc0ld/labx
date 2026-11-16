/**
 * CF-1 count check: a page load that verifies saved receipts must decode each receipt's calldata once.
 *
 * After every receipt a load confirms, the outcome owner releases the saved checkpoints of exact USDC approvals whose purchase
 * is confirmed (transaction-outcomes.ts releaseApprovals). That pass decoded the calldata of every confirmed row again each
 * time, so a load of n saved receipts decoded about n squared / 2 times; one decode of a purchase costs about 260 us.
 *
 * The outcome owner is the real one. The chain service is a fake that answers at once, like AA-43's. viem's decodeFunctionData
 * is the real one, wrapped to count its calls.
 */
import { describe, expect, it, vi } from "vitest";
import { encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import type { RaffleService } from "../../lib/chain/ports";
import { createTransactionOutcomes, type OutcomeStorage } from "../../lib/chain/transaction-outcomes";
import type { CanonicalReceipt, DeploymentManifest, OutcomeInspection } from "../../lib/chain/types";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";

const decodes = vi.hoisted(() => ({ count: 0 }));
vi.mock("viem", async importOriginal => {
  const actual = await importOriginal<typeof import("viem")>();
  const decodeFunctionData = ((...args: Parameters<typeof actual.decodeFunctionData>) => {
    decodes.count += 1;
    return actual.decodeFunctionData(...args);
  }) as typeof actual.decodeFunctionData;
  return { ...actual, decodeFunctionData };
});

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
const checkpointKey = (hash: Hex) => `labx:outcome:v1:31337:${RAFFLE.toLowerCase()}:${CODE_HASH}:${BUYER.toLowerCase()}:${hash}`;
const approval = { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [RAFFLE, 12_500_000n] }) };
const purchase = {
  to: RAFFLE,
  data: encodeFunctionData({ abi: raffleAbi, functionName: "buyPack", args: [1n, 0, 1, PUBLISHED_TERMS_HASH] })
};

/**
 * A buyer's browser whose storage holds the checkpoints of an approval at nonce 0, purchases at nonces 1 to `purchases`, and
 * an approval at the next nonce whose purchase never came. Every saved hash has a canonical receipt.
 */
function savedReceipts(purchases: number) {
  const calls = [approval, ...Array.from({ length: purchases }, () => purchase), approval];
  const map = new Map<string, string>(calls.map((_call, nonce) => [checkpointKey(hashOf(nonce + 1)), hashOf(nonce + 1)]));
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
  const receipt = (hash: Hex): CanonicalReceipt => {
    const nonce = Number(BigInt(hash)) - 1;
    return { hash, account: BUYER, chainId: 31337, ...calls[nonce], value: 0n, nonce, blockNumber: 40n + BigInt(nonce), status: "success" };
  };
  const service = {
    manifest,
    captureOutcomeLineage: () => null,
    retainOutcome: async (input: Parameters<RaffleService["retainOutcome"]>[0]) => {
      input.retain({ priorHash: null });
    },
    acknowledgeOutcome: async (input: Parameters<RaffleService["acknowledgeOutcome"]>[0]) => {
      input.acknowledge();
    },
    pending: async (): ReturnType<RaffleService["pending"]> => null,
    inspectOutcome: async ({ hash }: { hash: Hex }): Promise<OutcomeInspection> => ({
      kind: "confirmed",
      hash,
      blockNumber: receipt(hash).blockNumber,
      replacedHash: null,
      receipt: receipt(hash)
    })
  };
  return { map, owner: createTransactionOutcomes(service as never, () => storage) };
}

describe("CF-1 a page load's release of approval checkpoints", () => {
  it("decodes each saved receipt's calldata once and releases the same checkpoints", async () => {
    const { map, owner } = savedReceipts(50);
    decodes.count = 0;
    await owner.recover(BUYER);
    // The 52 receipts: two approvals and 50 purchases.
    expect(decodes.count).toBe(52);
    // Identical results: the approval before the purchases is released, the one after them and every purchase stay saved,
    // and every receipt stays on the page until Dismiss or a reload.
    expect(map.has(checkpointKey(hashOf(1)))).toBe(false);
    expect(map.has(checkpointKey(hashOf(52)))).toBe(true);
    expect(map.size).toBe(51);
    expect(owner.getSnapshot(BUYER).map(item => item.kind)).toEqual(Array.from({ length: 52 }, () => "terminal"));
  });
});
