/**
 * P11b regression: after the purchase's USDC approval confirms, the raffle page reads the raffle (its refresh), then reads the
 * buyer's account at that block, and readAccount (lib/chain/reader.ts) read the raffle at that block once more before the
 * account's own values. That second read checked the block again, twice, and read the raffle's contract values again before
 * the account reads could start. Expected: given the snapshot the page has just read at that block, the account
 * read reads only the account's values and then checks the block, so a block replaced since the snapshot was read is
 * refused; given none, or a snapshot of another block, it reads the raffle as before. The raffle page passes the snapshot
 * it shows, so after its refresh it reads the raffle twice (the refresh and the quote), not three times.
 *
 * The reader cases call the real reader, which the raffle service spreads into its methods, in the order RaffleWorkspace
 * calls them: the refresh (attest, then readRaffle at the latest block), then the account read at the refreshed block. The
 * page case renders RaffleWorkspace in a React root over the fake DOM, with the real raffle service and wallet session. The
 * RPC is a fake node whose head can move and whose block 101 can be replaced; the wallet is a fake.
 */
import { act, createElement } from "react";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex
} from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { raffleAbi } from "../../lib/chain/abi";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createReader } from "../../lib/chain/reader";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest, WalletProvider } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { availableActions } from "../../lib/chain/workflow";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";
import { click, installFakeDom } from "../fixtures/fake-dom";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x5555555555555555555555555555555555555555";
const BUYER: Address = "0x7777777777777777777777777777777777777777";
const CODE: Hex = "0x600160005260206000f3";
const ID = 7n;

const TARGETS: Record<Address, { name: string; abi: Abi }> = {
  [LABX]: { name: "raffle", abi: raffleAbi },
  [USDC]: { name: "usdc", abi: erc20Abi },
  [NFT]: { name: "nft", abi: erc721Abi }
};
const blockHash = (number: bigint) => keccak256(toBytes(`block-${number}`));
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;

/**
 * A node at `head` with raffle 7 open. Its first tier has sold `head - 100` memberships and the buyer's allowance is the
 * approved total from block 101. While `replaced` is set, block 101 has another hash and no approval. `requests` lists every
 * RPC request in order, an eth_call as its target and function.
 */
function fakeNode() {
  const node = { head: 100n, replaced: false, requests: [] as string[] };
  const replacedAt = (number: bigint) => node.replaced && number === 101n;
  function answer(target: { name: string; abi: Abi }, data: Hex, number: bigint): Hex {
    const { functionName, args = [] } = decodeFunctionData({ abi: target.abi, data });
    const label = `${target.name}.${functionName}`;
    node.requests.push(`eth_call ${label}`);
    const value = (() => {
      switch (label) {
        case "raffle.contractVersion":
          return 3n;
        case "raffle.usdc":
          return USDC;
        case "raffle.getRaffle":
          return {
            seller: SELLER,
            nft: NFT,
            tokenId: 1n,
            salesEnd: blockTime(10_000n),
            createdAt: blockTime(1n),
            drawnAt: 0n,
            vrfRequestedAt: 0n,
            phase: 1,
            escrowed: true,
            snapshotted: false,
            revealed: false,
            reserveNonce: zeroHash,
            reserveCommit: zeroHash,
            publicHash: zeroHash,
            lotCursor: 0n,
            snapshotTotal: 0n,
            principalEscrow: 0n,
            feeEscrow: 0n,
            vrfRequestId: 0n,
            randomWord: 0n,
            winner: zeroAddress,
            packCount: 2,
            title: "Raffle 7"
          };
        case "raffle.paused":
          return false;
        case "raffle.owner":
          return fixtureTrust.expectedOwner;
        case "raffle.pendingOwner":
          return zeroAddress;
        case "raffle.ethPathEnabled":
          return false;
        case "raffle.DRAW_START_GRACE":
        case "raffle.VRF_ABORT_AFTER":
        case "raffle.REVEAL_GRACE":
          return 604_800n;
        case "raffle.getRafflePolicy":
          return fixtureTrust.expectedPolicy;
        case "raffle.lotCount":
          return 0n;
        case "raffle.getRaffleAccounting":
          return { grossPrincipal: 0n, buyerFees: 0n };
        case "raffle.getPack":
          return {
            name: `Tier ${args[1]}`,
            priceUsdc: 5_000_000n,
            bonusEntries: 1,
            maxSupply: 500,
            sold: args[1] === 0 ? Number(number - 100n) : 0,
            active: true
          };
        case "raffle.getRaffleAdmission":
          return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: fixtureTrust.expectedOwner, approvedAtOpening: true };
        case "raffle.principalOf":
          return 0n;
        case "raffle.feeOf":
          return 0n;
        case "usdc.balanceOf":
          return 50_000_000n;
        case "usdc.allowance":
          return number >= 101n && !replacedAt(number) ? 7_500_000n : 0n;
        case "nft.tokenURI":
          return "";
        default:
          throw new Error(`Unexpected call ${label}`);
      }
    })();
    return encodeFunctionResult({ abi: target.abi, functionName, result: value } as never);
  }
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          switch (method) {
            case "eth_chainId":
              node.requests.push(method);
              return numberToHex(31337);
            case "eth_getBlockByNumber": {
              node.requests.push(`${method} ${String(args[0])}`);
              const number = args[0] === "latest" ? node.head : BigInt(args[0] as Hex);
              return number > node.head
                ? null
                : {
                    number: numberToHex(number),
                    hash: replacedAt(number) ? keccak256(toBytes("block-101-replacement")) : blockHash(number),
                    timestamp: numberToHex(blockTime(number))
                  };
            }
            case "eth_getCode":
              node.requests.push(method);
              return CODE;
            case "eth_call": {
              const { to, data } = args[0] as { to: Address; data: Hex };
              return answer(TARGETS[to], data, BigInt(args[1] as Hex));
            }
            default:
              throw new Error(`Unexpected RPC ${method}`);
          }
        }
      },
      { retryCount: 0 }
    )
  });
  const manifest: DeploymentManifest = {
    ...fixtureTrust,
    chainId: 31337,
    address: LABX,
    runtimeCodeHash: keccak256(CODE),
    version: 3,
    deploymentBlock: 1n,
    usdc: USDC
  };
  return { node, reader: createReader(client, manifest), service: createRaffleService(client, manifest, memoryPendingJournal()) };
}

/** RaffleWorkspace.refresh: the deployment attestation, then the raffle at the latest block. */
async function refresh(reader: ReturnType<typeof fakeNode>["reader"]) {
  expect(await reader.attest()).toMatchObject({ kind: "verified" });
  return reader.readRaffle({ id: ID });
}

const unmount: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

/** The public page for raffle 7, open in the buyer's wallet, once it has read block `head` and its account, quote and action check. */
async function buyerPage(service: ReturnType<typeof fakeNode>["service"], head: bigint) {
  const { container, window } = installFakeDom();
  // An open raffle's page starts its background re-read timer, which waits for the sales deadline.
  Object.assign(window, { setInterval, clearInterval });
  const provider: WalletProvider = {
    async request({ method }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [BUYER];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "wallet_switchEthereumChain") return null;
      throw new Error(`Unexpected wallet request ${method}`);
    }
  };
  const wallet = new WalletSession(provider, 31337);
  await wallet.connect();
  const browser = { kind: "configured" as const, service, wallet };
  const { createRoot } = await import("react-dom/client");
  const { RaffleWorkspace } = await import("../../components/workflow/RaffleWorkspace");
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  const text = () => container.textContent;
  async function until(ready: () => boolean) {
    for (let attempt = 0; attempt < 500 && !ready(); attempt++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    if (!ready()) throw new Error(`The page did not settle: ${text()}`);
    // Lets the artwork read, which nothing on the page waits for, finish.
    for (let tick = 0; tick < 20; tick++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
  }
  // The buy button waits for the account, the quote and the action check of the shown read.
  const settled = (block: bigint) => () =>
    text().includes(`State block${block}`) && text().includes("Tick the box above to continue.") && !text().includes("Updating");
  await act(async () => {
    root.render(createElement(RaffleWorkspace, { browser, id: ID, termsHash: PUBLISHED_TERMS_HASH, availableActions }));
  });
  await until(settled(head));
  return {
    async refresh(block: bigint) {
      await act(async () => {
        click(container, "Refresh");
      });
      await until(settled(block));
    }
  };
}

describe("P11b the raffle page's account read after its refresh", () => {
  it("reads only the account's values at the block of the snapshot the page has just read, then checks the block", async () => {
    const { node, reader } = fakeNode();
    node.head = 101n;
    const snapshot = await refresh(reader);
    node.requests = [];
    const account = await reader.readAccount({ id: ID, account: BUYER, block: snapshot.block, snapshot });
    expect(account).toEqual({
      account: BUYER,
      snapshot,
      principal: 0n,
      fee: 0n,
      usdcBalance: 50_000_000n,
      usdcAllowance: 7_500_000n,
      nftOwner: null,
      nftApproved: false
    });
    expect(node.requests).toEqual([
      "eth_call raffle.principalOf",
      "eth_call raffle.feeOf",
      "eth_call usdc.balanceOf",
      "eth_call usdc.allowance",
      "eth_getBlockByNumber 0x65",
      "eth_chainId"
    ]);
  });

  it("refuses the account's values when the snapshot's block is replaced before the account reads", async () => {
    const { node, reader } = fakeNode();
    node.head = 101n;
    const snapshot = await refresh(reader);
    // A reorg replaces block 101 with one without the approval.
    node.replaced = true;
    node.requests = [];
    await expect(reader.readAccount({ id: ID, account: BUYER, block: snapshot.block, snapshot })).rejects.toThrow(
      "Chain state changed. Refresh before continuing."
    );
    expect(node.requests).toEqual([
      "eth_call raffle.principalOf",
      "eth_call raffle.feeOf",
      "eth_call usdc.balanceOf",
      "eth_call usdc.allowance",
      "eth_getBlockByNumber 0x65"
    ]);
  });

  it("control: without the snapshot it reads the raffle again and returns the same state", async () => {
    const { node, reader } = fakeNode();
    node.head = 101n;
    const snapshot = await refresh(reader);
    node.requests = [];
    const account = await reader.readAccount({ id: ID, account: BUYER, block: snapshot.block });
    expect(account).toEqual({
      account: BUYER,
      snapshot,
      principal: 0n,
      fee: 0n,
      usdcBalance: 50_000_000n,
      usdcAllowance: 7_500_000n,
      nftOwner: null,
      nftApproved: false
    });
    expect(node.requests).toEqual([
      "eth_getBlockByNumber 0x65",
      "eth_chainId",
      "eth_call raffle.getRaffle",
      "eth_call raffle.paused",
      "eth_call raffle.owner",
      "eth_call raffle.ethPathEnabled",
      "eth_call raffle.DRAW_START_GRACE",
      "eth_call raffle.VRF_ABORT_AFTER",
      "eth_call raffle.REVEAL_GRACE",
      "eth_call raffle.getRafflePolicy",
      "eth_call raffle.lotCount",
      "eth_call raffle.getRaffleAccounting",
      "eth_call raffle.getPack",
      "eth_call raffle.getPack",
      "eth_call raffle.getRaffleAdmission",
      "eth_getBlockByNumber 0x65",
      "eth_chainId",
      "eth_call raffle.principalOf",
      "eth_call raffle.feeOf",
      "eth_call usdc.balanceOf",
      "eth_call usdc.allowance"
    ]);
  });

  it("control: a snapshot of an earlier block is not used for a read at a later block", async () => {
    const { node, reader } = fakeNode();
    const earlier = await refresh(reader);
    node.head = 101n;
    const latest = await reader.checkedBlock();
    const account = await reader.readAccount({ id: ID, account: BUYER, block: latest, snapshot: earlier });
    expect([account.snapshot.block, account.snapshot.packs[0].sold, account.usdcAllowance]).toEqual([
      { number: 101n, hash: blockHash(101n), timestamp: blockTime(101n) },
      1,
      7_500_000n
    ]);
    expect(earlier.packs[0].sold).toBe(0);
  });

  it("the raffle page's account read after Refresh uses the raffle the refresh read", async () => {
    const { node, service } = fakeNode();
    const page = await buyerPage(service, 100n);
    node.head = 101n;
    node.requests = [];
    await page.refresh(101n);
    const calls = node.requests.filter(request => request.startsWith("eth_call"));
    // Each read of the raffle reads its accounting once: the refresh's and the quote's.
    expect(calls.filter(call => call === "eth_call raffle.getRaffleAccounting")).toHaveLength(2);
    expect(
      calls.filter(call =>
        ["eth_call raffle.principalOf", "eth_call raffle.feeOf", "eth_call usdc.balanceOf", "eth_call usdc.allowance"].includes(call)
      )
    ).toHaveLength(4);
    // The attestation 2, the refresh's raffle 13, the account 4, the action check 4, the quote 17 (the raffle and its trust reads)
    // and the artwork 2.
    expect(calls).toHaveLength(42);
    expect(node.requests).toHaveLength(60);
  });
});
