/**
 * P2 regression: the reader repeated identical contract reads at one block. The raffle page's mount effects (artwork,
 * trust check, quote, account) each read the raffle again at the block the page had just read, Profile's account reads
 * for R raffles read the deployment-wide values R times, and every snapshot read the three grace periods, which are
 * constants of the attested runtime code.
 *
 * The reads go through the real raffle service, called as RaffleWorkspace, BuyerRaffles and the 15 s poll call it. The
 * RPC is a fake node whose state depends on the block a call is pinned to, and whose block 100 can be replaced.
 */
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, erc20Abi, erc721Abi, keccak256, numberToHex, toBytes, zeroAddress, zeroHash, type Abi, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { readHistoryPages } from "../../components/workflow/history-pages";
import { raffleAbi } from "../../lib/chain/abi";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x5555555555555555555555555555555555555555";
const BUYER: Address = "0x7777777777777777777777777777777777777777";
const CODE: Hex = "0x600160005260206000f3";
const PACKS = 5;

const TARGETS: Record<Address, { name: string; abi: Abi }> = { [LABX]: { name: "raffle", abi: raffleAbi }, [USDC]: { name: "usdc", abi: erc20Abi }, [NFT]: { name: "nft", abi: erc721Abi } };
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;

/**
 * A node at `head`. Raffle `id`'s first tier has sold `head - 100` memberships at each block, and while `replaced` is set
 * block 100 has another hash and that block's raffles carry another title and 9 sold. `calls` counts eth_calls by target and
 * function, and `keys` lists each eth_call's target, calldata and block, which `onCall` sees before it is answered.
 */
function fakeNode() {
  const node = { head: 100n, replaced: false, onCall: (_call: string) => {}, calls: {} as Record<string, number>, keys: [] as string[] };
  const blockHash = (number: bigint) => keccak256(toBytes(number === 100n && node.replaced ? "block-100-replacement" : `block-${number}`));
  function answer(target: { name: string; abi: Abi }, data: Hex, number: bigint): Hex {
    const { functionName, args = [] } = decodeFunctionData({ abi: target.abi, data });
    const label = `${target.name}.${functionName}`;
    node.calls[label] = (node.calls[label] ?? 0) + 1;
    node.onCall(label);
    const replaced = number === 100n && node.replaced;
    const id = args[0] as bigint;
    const value = (() => {
      switch (label) {
        case "raffle.contractVersion": return 3n;
        case "raffle.usdc": return USDC;
        case "raffle.getRaffle": return {
          seller: SELLER, nft: NFT, tokenId: id, salesEnd: blockTime(10_000n), createdAt: blockTime(1n), drawnAt: 0n, vrfRequestedAt: 0n,
          phase: 1, escrowed: true, snapshotted: false, revealed: false, reserveNonce: zeroHash, reserveCommit: zeroHash, publicHash: zeroHash,
          lotCursor: 0n, snapshotTotal: 0n, principalEscrow: 0n, feeEscrow: 0n, vrfRequestId: 0n, randomWord: 0n, winner: zeroAddress,
          packCount: PACKS, title: replaced ? `Raffle ${id} (replaced)` : `Raffle ${id}`
        };
        case "raffle.paused": return false;
        case "raffle.owner": return fixtureTrust.expectedOwner;
        case "raffle.pendingOwner": return zeroAddress;
        case "raffle.ethPathEnabled": return true;
        case "raffle.DRAW_START_GRACE": case "raffle.VRF_ABORT_AFTER": case "raffle.REVEAL_GRACE": return 604_800n;
        case "raffle.getRafflePolicy": return fixtureTrust.expectedPolicy;
        case "raffle.lotCount": return 0n;
        case "raffle.getRaffleAccounting": return { grossPrincipal: 0n, buyerFees: 0n };
        case "raffle.getPack": return { name: `Tier ${args[1]}`, priceUsdc: 5_000_000n, bonusEntries: 1, maxSupply: 500, sold: args[1] !== 0 ? 0 : replaced ? 9 : Number(number - 100n), active: true };
        case "raffle.getRaffleAdmission": return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: fixtureTrust.expectedOwner, approvedAtOpening: true };
        case "raffle.principalOf": return id * 1_000_000n;
        case "raffle.feeOf": return id * 10_000n;
        case "raffle.quoteEthForUsdc": return 2_000_000_000_000_000n;
        case "usdc.balanceOf": return 50_000_000n;
        case "usdc.allowance": return 0n;
        case "nft.ownerOf": return LABX;
        case "nft.getApproved": return zeroAddress;
        case "nft.isApprovedForAll": return false;
        case "nft.tokenURI": return `https://example.com/art/${id}.png`;
        default: throw new Error(`Unexpected call ${label}`);
      }
    })();
    return encodeFunctionResult({ abi: target.abi, functionName, result: value } as never);
  }
  const client = createPublicClient({ transport: custom({ async request({ method, params }: { method: string; params?: unknown }) {
    const args = (params ?? []) as readonly unknown[];
    switch (method) {
      case "eth_chainId": return numberToHex(31337);
      case "eth_getBlockByNumber": {
        const number = args[0] === "latest" ? node.head : BigInt(args[0] as Hex);
        return number > node.head ? null : { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
      }
      case "eth_getCode": return CODE;
      case "eth_getLogs": return [];
      case "eth_call": {
        const { to, data } = args[0] as { to: Address; data: Hex };
        node.keys.push(`${to}:${data}:${String(args[1])}`);
        return answer(TARGETS[to], data, BigInt(args[1] as Hex));
      }
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  } }, { retryCount: 0 }) });
  const manifest: DeploymentManifest = { ...fixtureTrust, chainId: 31337, address: LABX, runtimeCodeHash: keccak256(CODE), version: 3, deploymentBlock: 1n, usdc: USDC };
  return { node, blockHash, service: createRaffleService(client, manifest) };
}

const repeats = (keys: readonly string[]) => keys.length - new Set(keys).size;

describe("P2 contract reads at one block", () => {
  it("Profile's account reads for 30 raffles at one block read each deployment-wide value once", async () => {
    const { node, service } = fakeNode();
    const ids = Array.from({ length: 30 }, (_, index) => BigInt(index + 1));
    // BuyerRaffles: one history load, then every bought raffle's account state at the history block.
    const { block } = await readHistoryPages(service, BUYER, null);
    node.calls = {}; node.keys = [];
    const accounts = await Promise.all(ids.map(id => service.readAccount({ id, account: BUYER, block })));
    expect(accounts.map(item => [item.snapshot.id, item.snapshot.raffle.title, item.principal, item.fee, item.usdcBalance, item.nftOwner])).toEqual(
      ids.map(id => [id, `Raffle ${id}`, id * 1_000_000n, id * 10_000n, 50_000_000n, LABX]));
    expect(node.calls).toEqual({
      "raffle.paused": 1, "raffle.owner": 1, "raffle.ethPathEnabled": 1, "raffle.DRAW_START_GRACE": 1, "raffle.VRF_ABORT_AFTER": 1, "raffle.REVEAL_GRACE": 1,
      "usdc.balanceOf": 1, "usdc.allowance": 1, "nft.isApprovedForAll": 1,
      "raffle.getRaffle": 30, "raffle.getRafflePolicy": 30, "raffle.lotCount": 30, "raffle.getRaffleAccounting": 30, "raffle.getPack": 150, "raffle.getRaffleAdmission": 30,
      "raffle.principalOf": 30, "raffle.feeOf": 30, "nft.ownerOf": 30, "nft.getApproved": 30
    });
    expect(repeats(node.keys)).toBe(0);
  });

  it("the raffle page's load and mount effects repeat no contract read", async () => {
    const { node, service } = fakeNode();
    const id = 7n;
    // RaffleWorkspace.refresh, then LoadedRaffle's RaffleArtwork, useActionTrust, BuyerActions' quote and the account read.
    expect(await service.attest()).toMatchObject({ kind: "verified" });
    const snapshot = await service.readRaffle({ id });
    const [artwork, , quote, account] = await Promise.all([
      service.readArtwork({ id, block: snapshot.block }),
      service.assertActionTrust({ kind: "membership", id, block: snapshot.block }),
      service.quoteMembership({ id, packId: 0, quantity: 1 }),
      service.readAccount({ id, account: BUYER, block: snapshot.block })
    ]);
    expect(artwork).toEqual({ title: "Raffle 7", description: "", image: "https://example.com/art/7.png" });
    expect(quote).toMatchObject({ principal: 5_000_000n, fee: 2_500_000n, totalUsdc: 7_500_000n, block: snapshot.block, eth: { kind: "available", requiredEth: 2_000_000_000_000_000n } });
    expect(account).toMatchObject({ principal: 7_000_000n, fee: 70_000n, usdcBalance: 50_000_000n, usdcAllowance: 0n, nftOwner: LABX, nftApproved: false, snapshot: { block: snapshot.block } });
    expect(node.calls).toEqual({
      "raffle.contractVersion": 1, "raffle.usdc": 1,
      "raffle.getRaffle": 1, "raffle.paused": 1, "raffle.owner": 1, "raffle.ethPathEnabled": 1, "raffle.DRAW_START_GRACE": 1, "raffle.VRF_ABORT_AFTER": 1, "raffle.REVEAL_GRACE": 1,
      "raffle.getRafflePolicy": 1, "raffle.lotCount": 1, "raffle.getRaffleAccounting": 1, "raffle.getPack": 5, "raffle.getRaffleAdmission": 1,
      "nft.tokenURI": 1, "raffle.pendingOwner": 1, "raffle.quoteEthForUsdc": 1,
      "raffle.principalOf": 1, "raffle.feeOf": 1, "usdc.balanceOf": 1, "usdc.allowance": 1, "nft.ownerOf": 1, "nft.getApproved": 1, "nft.isApprovedForAll": 1
    });
    expect(repeats(node.keys)).toBe(0);
  });

  it("reads the grace periods once and the raffle's state again at every block", async () => {
    const { node, service, blockHash } = fakeNode();
    const id = 7n;
    // The poll's tick: attest(), then readRaffle at the latest block.
    const tick = async () => { await service.attest(); return service.readRaffle({ id }); };
    const first = await tick();
    node.head = 101n; const second = await tick();
    node.head = 102n; const third = await tick();
    // A list pinned to the first block, as Load more reads it.
    const pinned = await service.readRaffle({ id, block: first.block });
    expect([first, second, third, pinned].map(item => [item.block.number, item.block.hash, item.packs[0].sold, item.drawStartGrace, item.randomnessGrace, item.revealGrace])).toEqual([
      [100n, blockHash(100n), 0, 604_800n, 604_800n, 604_800n],
      [101n, blockHash(101n), 1, 604_800n, 604_800n, 604_800n],
      [102n, blockHash(102n), 2, 604_800n, 604_800n, 604_800n],
      [100n, blockHash(100n), 0, 604_800n, 604_800n, 604_800n]
    ]);
    expect(node.calls).toMatchObject({
      "raffle.DRAW_START_GRACE": 1, "raffle.VRF_ABORT_AFTER": 1, "raffle.REVEAL_GRACE": 1,
      "raffle.contractVersion": 4, "raffle.getRaffle": 4, "raffle.paused": 4, "raffle.owner": 4, "raffle.ethPathEnabled": 4, "raffle.getPack": 20
    });
  });

  it("control: reads answered while their block was replaced are not served once the block is back", async () => {
    const { node, service, blockHash } = fakeNode();
    const id = 7n;
    // Block 100 is replaced after the read checked it and before its contract reads are answered.
    node.onCall = call => { if (call === "raffle.getRaffle") { node.replaced = true; node.onCall = () => {}; } };
    await expect(service.readRaffle({ id })).rejects.toThrow("Chain state changed. Refresh before continuing.");
    node.replaced = false;
    const snapshot = await service.readRaffle({ id });
    expect([snapshot.block.hash, snapshot.raffle.title, snapshot.packs[0].sold]).toEqual([blockHash(100n), "Raffle 7", 0]);
  });
});
