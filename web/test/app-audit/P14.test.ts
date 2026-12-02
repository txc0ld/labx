/**
 * P14 follow-up: the seller's raffle page reads "Sales and payouts" again at each raffle refresh. P14 (45d4abc) keyed the list
 * (SellerActivity.tsx) on the raffle's lot count and both escrows, to skip the rescan at new blocks without a financial event.
 * The page's Refresh then left the list as it was, and the list's pages stayed pinned to the block its first page was read at:
 * after a reorg replaced that block, Load more kept failing with "Chain state changed. Refresh before continuing."; a list read
 * answered by a node one block behind kept missing a purchase the page already counted; and Load more after a Refresh still read
 * the raffle at the old block, whose state a node without full history no longer serves.
 *
 * The seller page (RaffleWorkspace in seller mode, with the props LiveSellerRaffle passes) renders in a React root over the
 * fake DOM, with the real raffle service and wallet session. The RPC and the wallet are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  keccak256,
  numberToHex,
  toBytes,
  toEventSelector,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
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
const BUYER: Address = "0x5555555555555555555555555555555555555555";
const CODE: Hex = "0x6080604052";
const ID = 7n;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  version: 3,
  address: LABX,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};
const PURCHASED = toEventSelector(raffleAbi.find(item => item.type === "event" && item.name === "PackPurchased")!);
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;

/** Raffle 7, sales closed and waiting for its entries to be counted, with one 25 USDC membership per purchase. */
function chain(head: bigint, purchases: bigint[]) {
  const state = {
    head,
    purchases: purchases.map(block => ({ block, buyer: BUYER })),
    /** A reorg replaced every block from this one on. */
    forkFrom: null as bigint | null,
    /** The first "latest" block read after the raffle is read at this block comes from a node one block behind. */
    lagAfter: null as bigint | null,
    lagging: false,
    /** How many blocks back from the head the node serves state; null serves all of it. */
    stateBlocks: null as bigint | null,
    activityReads: [] as string[]
  };
  const blockHash = (number: bigint) =>
    keccak256(toBytes(state.forkFrom !== null && number >= state.forkFrom ? `fork block ${number}` : `block ${number}`));
  const sold = () => BigInt(state.purchases.length);
  const blockOf = (block: unknown) => (block === "latest" ? state.head : BigInt(block as Hex));
  function servesState(block: unknown) {
    if (state.stateBlocks !== null && blockOf(block) + state.stateBlocks <= state.head) throw new Error("missing trie node");
  }
  function raffleRead(functionName: string): unknown {
    switch (functionName) {
      case "contractVersion":
        return 3n;
      case "usdc":
        return USDC;
      case "getRaffle":
        return {
          seller: SELLER,
          nft: NFT,
          tokenId: 7n,
          salesEnd: blockTime(500n),
          createdAt: blockTime(100n),
          drawnAt: 0n,
          vrfRequestedAt: 0n,
          phase: 2,
          escrowed: true,
          snapshotted: false,
          revealed: false,
          reserveNonce: zeroHash,
          reserveCommit: keccak256(toBytes("commit")),
          publicHash: zeroHash,
          lotCursor: 0n,
          snapshotTotal: 0n,
          principalEscrow: 25_000_000n * sold(),
          feeEscrow: 2_500_000n * sold(),
          vrfRequestId: 0n,
          randomWord: 0n,
          winner: zeroAddress,
          packCount: 1,
          title: "Night garden"
        };
      case "getRafflePolicy":
        return fixtureTrust.expectedPolicy;
      case "getRaffleAdmission":
        return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: true };
      case "getRaffleAccounting":
        return { grossPrincipal: 25_000_000n * sold(), buyerFees: 2_500_000n * sold() };
      case "getPack":
        return { name: "Member", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 20, sold: Number(sold()), active: true };
      case "lotCount":
        return sold();
      case "paused":
        return false;
      case "owner":
        return fixtureTrust.expectedOwner;
      case "ethPathEnabled":
        return false;
      case "DRAW_START_GRACE":
      case "VRF_ABORT_AFTER":
      case "REVEAL_GRACE":
        return 604_800n;
      case "principalOf":
      case "feeOf":
        return 0n;
      default:
        throw new Error(`Unexpected read ${functionName}`);
    }
  }
  function call(to: Address, data: Hex, block: Hex): Hex {
    servesState(block);
    if (to === LABX) {
      const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
      if (functionName === "getRaffle" && state.lagAfter !== null && blockOf(block) === state.lagAfter) {
        state.lagAfter = null;
        state.lagging = true;
      }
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
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          switch (method) {
            case "eth_chainId":
              return numberToHex(31337);
            case "eth_getCode":
              servesState(args[1]);
              return CODE;
            case "eth_getBlockByNumber": {
              let number = args[0] === "latest" ? state.head : BigInt(args[0] as Hex);
              if (args[0] === "latest" && state.lagging) {
                state.lagging = false;
                number -= 1n;
              }
              return { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_call": {
              const { to, data } = args[0] as { to: Address; data: Hex };
              return call(to, data, args[1] as Hex);
            }
            case "eth_getLogs": {
              const { fromBlock, toBlock, topics } = args[0] as { fromBlock: Hex; toBlock: Hex; topics: readonly [readonly Hex[], Hex] };
              if (!topics[0].includes(PURCHASED) || topics[1] !== numberToHex(ID, { size: 32 })) throw new Error("Unexpected log filter");
              state.activityReads.push(`${BigInt(fromBlock)}-${BigInt(toBlock)}`);
              return state.purchases
                .filter(({ block }) => block >= BigInt(fromBlock) && block <= BigInt(toBlock))
                .map(({ block, buyer }) => ({
                  address: LABX,
                  topics: encodeEventTopics({ abi: raffleAbi, eventName: "PackPurchased", args: { id: ID, buyer } }),
                  data: encodeAbiParameters(
                    [{ type: "uint8" }, { type: "uint32" }, { type: "uint32" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }],
                    [0, 1, 1, 25_000_000n, 2_500_000n, false]
                  ),
                  blockNumber: numberToHex(block),
                  blockHash: blockHash(block),
                  transactionHash: keccak256(toBytes(`purchase ${block}`)),
                  transactionIndex: "0x0",
                  logIndex: "0x0",
                  removed: false
                }));
            }
            default:
              throw new Error(`Unexpected RPC request ${method}`);
          }
        }
      },
      { retryCount: 0 }
    )
  });
  return { client, state };
}

const unmount: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

/** The seller's page for raffle 7 at block `head`, open in the seller's wallet. */
async function sellerPage(client: ReturnType<typeof chain>["client"], head: bigint) {
  const { container } = installFakeDom();
  const provider: WalletProvider = {
    async request({ method }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [SELLER];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "wallet_switchEthereumChain") return null;
      throw new Error(`Unexpected wallet request ${method}`);
    }
  };
  const wallet = new WalletSession(provider, 31337);
  await wallet.connect();
  const browser = { kind: "configured" as const, service: createRaffleService(client, manifest, memoryPendingJournal()), wallet };
  const { createRoot } = await import("react-dom/client");
  const { RaffleWorkspace } = await import("../../components/workflow/RaffleWorkspace");
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  const text = () => container.textContent;
  /** The Sales and payouts section's text. */
  const sales = () => text().slice(text().indexOf("Sales and payouts"), text().indexOf("Contract and review details"));
  async function until(ready: () => boolean) {
    for (let attempt = 0; attempt < 500 && !ready(); attempt++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    if (!ready()) throw new Error(`The page did not settle: ${text()}`);
    // Lets a list reload that this render starts read its first window.
    for (let tick = 0; tick < 20; tick++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
  }
  const settled = (block: bigint) => () =>
    text().includes(`State block${block}`) && !sales().includes("Loading") && !text().includes("Updating");
  await act(async () => {
    root.render(
      createElement(RaffleWorkspace, {
        mode: "seller",
        browser,
        id: ID,
        termsHash: PUBLISHED_TERMS_HASH,
        availableActions,
        saveCommitment: async () => {
          throw new Error("Unexpected commitment save");
        },
        recoverCommitment: async () => {
          throw new Error("Unexpected commitment recovery");
        }
      })
    );
  });
  await until(settled(head));
  return {
    sales,
    async refresh(block: bigint) {
      await act(async () => {
        click(container, "Refresh");
      });
      await until(settled(block));
    },
    async loadMore() {
      await act(async () => {
        click(container, "Load more");
      });
      await until(() => !sales().includes("Loading"));
    }
  };
}

/** A purchase's row: who bought, what they paid, then its block and transaction under Details. */
const sale = (block: bigint) =>
  `0x5555…5555 bought 1 membership25.00 USDC + 2.50 USDC processing feeDetailsBlock ${block}${keccak256(toBytes(`purchase ${block}`))}`;
const FAILED = "Couldn’t load all sales and payouts";

describe("P14 Sales and payouts on the seller's raffle page", () => {
  it("is read again from the new head on Refresh after a reorg replaced the block its pages were pinned to", async () => {
    const { client, state } = chain(30_000n, [20_000n, 29_500n]);
    const page = await sellerPage(client, 30_000n);
    expect(state.activityReads).toEqual(["28001-30000"]);
    expect(page.sales()).toBe(`Sales and payouts${sale(29_500n)}Load more`);

    state.forkFrom = 30_000n;
    state.head = 30_001n;
    await page.loadMore();
    expect(page.sales()).toBe(`Sales and payouts${FAILED}Chain state changed. Refresh before continuing.Try again${sale(29_500n)}`);

    await page.refresh(30_001n);
    expect(state.activityReads).toEqual(["28001-30000", "28002-30001"]);
    expect(page.sales()).toBe(`Sales and payouts${sale(29_500n)}Load more`);
  });

  it("is read again on Refresh after its own read came from a node one block behind the page", async () => {
    const { client, state } = chain(1_000n, [900n]);
    const page = await sellerPage(client, 1_000n);
    expect(state.activityReads).toEqual(["1-1000"]);

    // A purchase lands in block 1,002. The page reads the raffle there; the list's next read comes from a node at 1,001.
    state.purchases.push({ block: 1_002n, buyer: BUYER });
    state.head = 1_002n;
    state.lagAfter = 1_002n;
    await page.refresh(1_002n);
    expect(state.activityReads).toEqual(["1-1000", "1-1001"]);
    expect(page.sales()).toBe(`Sales and payouts${sale(900n)}`);

    state.head = 1_003n;
    await page.refresh(1_003n);
    expect(state.activityReads).toEqual(["1-1000", "1-1001", "1-1003"]);
    expect(page.sales()).toBe(`Sales and payouts${sale(1_002n)}${sale(900n)}`);
  });

  it("loads more after a Refresh from a node that keeps the last 128 blocks of state", async () => {
    const { client, state } = chain(30_000n, [20_000n, 29_500n]);
    state.stateBlocks = 128n;
    const page = await sellerPage(client, 30_000n);
    expect(state.activityReads).toEqual(["28001-30000"]);

    state.head = 30_200n;
    await page.refresh(30_200n);
    await page.loadMore();
    expect(state.activityReads).toEqual([
      "28001-30000",
      "28201-30200",
      "26201-28200",
      "24201-26200",
      "22201-24200",
      "20201-22200",
      "18201-20200"
    ]);
    expect(page.sales()).toBe(`Sales and payouts${sale(29_500n)}${sale(20_000n)}Load more`);
  });
});
