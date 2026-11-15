/**
 * P14 regression: the seller's raffle page reads "Sales and payouts" again only when the raffle shows a new financial event.
 * The list (SellerActivity.tsx) reads the raffle's purchases, refunds, proceeds and fee claims back from the latest block, up
 * to ten 2,000-block windows per load. The page reloaded it with every new raffle snapshot, keyed on the snapshot's block hash,
 * so each Refresh, confirmed step and applied background read repeated the scan (about 49 requests for a raffle whose last sale
 * is 20,000 blocks back) to show the same rows, and reset Load more. Every listed event changes the raffle's lot count,
 * principal escrow or fee escrow.
 *
 * The seller page (RaffleWorkspace in seller mode, with the props LiveSellerRaffle passes) renders in a React root over the
 * fake DOM, with the real raffle service and wallet session. The RPC and the wallet are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, erc20Abi, erc721Abi, keccak256, numberToHex, toBytes, toEventSelector, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest, WalletProvider } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { availableActions } from "../../lib/chain/workflow";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";
import { click, installFakeDom } from "../fixtures/fake-dom";

const LABX: Address = "0x6666666666666666666666666666666666666666";
const USDC: Address = "0x7777777777777777777777777777777777777777";
const NFT: Address = "0x8888888888888888888888888888888888888888";
const SELLER: Address = "0x4444444444444444444444444444444444444444";
const CODE: Hex = "0x6080604052";
const ID = 7n;
const manifest: DeploymentManifest = { ...fixtureTrust, chainId: 31337, version: 3, address: LABX, usdc: USDC, runtimeCodeHash: keccak256(CODE), deploymentBlock: 1n };
const PURCHASED = toEventSelector(raffleAbi.find(item => item.type === "event" && item.name === "PackPurchased")!);
const blockHash = (number: bigint) => keccak256(toBytes(`block ${number}`));
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;

/** Raffle 7, sales closed and waiting for its entries to be counted, with one 25 USDC membership per purchase. */
function chain() {
  const state = { head: 1_000n, purchases: [{ block: 900n, buyer: "0x5555555555555555555555555555555555555555" as Address }], activityReads: [] as string[] };
  const sold = () => BigInt(state.purchases.length);
  function raffleRead(functionName: string): unknown {
    switch (functionName) {
      case "contractVersion": return 3n;
      case "usdc": return USDC;
      case "getRaffle": return {
        seller: SELLER, nft: NFT, tokenId: 7n, salesEnd: blockTime(500n), createdAt: blockTime(100n), drawnAt: 0n, vrfRequestedAt: 0n, phase: 2, escrowed: true,
        snapshotted: false, revealed: false, reserveNonce: zeroHash, reserveCommit: keccak256(toBytes("commit")), publicHash: zeroHash, lotCursor: 0n, snapshotTotal: 0n,
        principalEscrow: 25_000_000n * sold(), feeEscrow: 2_500_000n * sold(), vrfRequestId: 0n, randomWord: 0n, winner: zeroAddress, packCount: 1, title: "Night garden"
      };
      case "getRafflePolicy": return fixtureTrust.expectedPolicy;
      case "getRaffleAdmission": return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: true };
      case "getRaffleAccounting": return { grossPrincipal: 25_000_000n * sold(), buyerFees: 2_500_000n * sold() };
      case "getPack": return { name: "Member", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 20, sold: Number(sold()), active: true };
      case "lotCount": return sold();
      case "paused": return false;
      case "owner": return fixtureTrust.expectedOwner;
      case "ethPathEnabled": return false;
      case "DRAW_START_GRACE":
      case "VRF_ABORT_AFTER":
      case "REVEAL_GRACE": return 604_800n;
      case "principalOf":
      case "feeOf": return 0n;
      default: throw new Error(`Unexpected read ${functionName}`);
    }
  }
  function call(to: Address, data: Hex): Hex {
    if (to === LABX) {
      const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: raffleRead(functionName) } as never);
    }
    if (to === USDC) {
      const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
      if (functionName !== "balanceOf" && functionName !== "allowance") throw new Error(`Unexpected USDC read ${functionName}`);
      return encodeFunctionResult({ abi: erc20Abi, functionName, result: 0n });
    }
    // The prize is in escrow.
    const { functionName } = decodeFunctionData({ abi: erc721Abi, data });
    const results: Record<string, unknown> = { tokenURI: "", ownerOf: LABX, getApproved: zeroAddress, isApprovedForAll: false };
    if (to !== NFT || !(functionName in results)) throw new Error(`Unexpected NFT read ${functionName}`);
    return encodeFunctionResult({ abi: erc721Abi, functionName, result: results[functionName] } as never);
  }
  const client = createPublicClient({ transport: custom({ async request({ method, params }: { method: string; params?: unknown }) {
    const args = (params ?? []) as readonly unknown[];
    switch (method) {
      case "eth_chainId": return numberToHex(31337);
      case "eth_getCode": return CODE;
      case "eth_getBlockByNumber": {
        const number = args[0] === "latest" ? state.head : BigInt(args[0] as Hex);
        return { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
      }
      case "eth_call": {
        const { to, data } = args[0] as { to: Address; data: Hex };
        return call(to, data);
      }
      case "eth_getLogs": {
        const { fromBlock, toBlock, topics } = args[0] as { fromBlock: Hex; toBlock: Hex; topics: readonly [readonly Hex[], Hex] };
        if (!topics[0].includes(PURCHASED) || topics[1] !== numberToHex(ID, { size: 32 })) throw new Error("Unexpected log filter");
        state.activityReads.push(`${BigInt(fromBlock)}-${BigInt(toBlock)}`);
        return state.purchases.filter(({ block }) => block >= BigInt(fromBlock) && block <= BigInt(toBlock)).map(({ block, buyer }) => ({
          address: LABX,
          topics: encodeEventTopics({ abi: raffleAbi, eventName: "PackPurchased", args: { id: ID, buyer } }),
          data: encodeAbiParameters([{ type: "uint8" }, { type: "uint32" }, { type: "uint32" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }], [0, 1, 1, 25_000_000n, 2_500_000n, false]),
          blockNumber: numberToHex(block), blockHash: blockHash(block), transactionHash: keccak256(toBytes(`purchase ${block}`)), transactionIndex: "0x0", logIndex: "0x0", removed: false
        }));
      }
      default: throw new Error(`Unexpected RPC request ${method}`);
    }
  } }, { retryCount: 0 }) });
  return { client, state };
}

const unmount: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

/** The seller's page for raffle 7, open in the seller's wallet. */
async function sellerPage(client: ReturnType<typeof chain>["client"]) {
  const { container } = installFakeDom();
  const provider: WalletProvider = { async request({ method }) {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [SELLER];
    if (method === "eth_chainId") return "0x7a69";
    if (method === "wallet_switchEthereumChain") return null;
    throw new Error(`Unexpected wallet request ${method}`);
  } };
  const wallet = new WalletSession(provider, 31337);
  await wallet.connect();
  const browser = { kind: "configured" as const, service: createRaffleService(client, manifest, memoryPendingJournal()), wallet };
  const { createRoot } = await import("react-dom/client");
  const { RaffleWorkspace } = await import("../../components/workflow/RaffleWorkspace");
  const root = createRoot(container as unknown as Element);
  unmount.push(() => act(async () => { root.unmount(); }));
  const text = () => container.textContent;
  async function until(ready: () => boolean) {
    for (let attempt = 0; attempt < 500 && !ready(); attempt++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    if (!ready()) throw new Error(`The page did not settle: ${text()}`);
    // Lets a list reload that this render starts read its first window.
    for (let tick = 0; tick < 20; tick++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
  const settled = (block: bigint) => () => text().includes(`State block${block}`) && text().includes("Sales and payouts0x") && !text().includes("Updating");
  await act(async () => {
    root.render(createElement(RaffleWorkspace, {
      mode: "seller", browser, id: ID, termsHash: PUBLISHED_TERMS_HASH, availableActions,
      saveCommitment: async () => { throw new Error("Unexpected commitment save"); }, recoverCommitment: async () => { throw new Error("Unexpected commitment recovery"); }
    }));
  });
  await until(settled(1_000n));
  return {
    text,
    async refresh(block: bigint) {
      await act(async () => { click(container, "Refresh"); });
      await until(settled(block));
    }
  };
}

const FIRST_SALE = "Sales and payouts0x5555…5555 bought 1 membership25.00 USDC + 2.50 USDC processing feeDetailsBlock 900";

describe("P14 Sales and payouts on the seller's raffle page", () => {
  it("is read again when a purchase changes the raffle, not at every new block", async () => {
    const { client, state } = chain();
    const page = await sellerPage(client);
    expect(state.activityReads).toEqual(["1-1000"]);
    expect(page.text()).toContain(FIRST_SALE);

    // A new block with no financial event.
    state.head = 1_001n;
    await page.refresh(1_001n);
    expect(state.activityReads).toEqual(["1-1000"]);
    expect(page.text()).toContain(FIRST_SALE);

    // Control: a purchase in the next block adds a lot and raises both escrows.
    state.purchases.push({ block: 1_002n, buyer: "0x9999999999999999999999999999999999999999" });
    state.head = 1_002n;
    await page.refresh(1_002n);
    expect(state.activityReads).toEqual(["1-1000", "1-1002"]);
    expect(page.text()).toContain("Sales and payouts0x9999…9999 bought 1 membership25.00 USDC + 2.50 USDC processing feeDetailsBlock 1002");
  });
});
