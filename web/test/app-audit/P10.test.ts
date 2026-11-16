/**
 * P10 regression, item (b): the raffle page's quote checked its block four more times than it needed. quoteMembership
 * (lib/chain/reader.ts) reads the raffle, which checks the block before and after its reads, then ran assertActionTrust at
 * that block, which checked it again before and after the trust reads, and then checked it once more after the ETH quote.
 * The quote's last check already rejects a block that was replaced while the trust reads ran, so the trust reads need no
 * checks of their own inside the quote.
 *
 * The reads go through the real raffle service, called as RaffleWorkspace calls it: the refresh (attest, then readRaffle at
 * the latest block), then BuyerActions' quote. The RPC is a fake node whose block 100 can be replaced.
 */
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex
} from "viem";
import { describe, expect, it } from "vitest";
import { raffleAbi } from "../../lib/chain/abi";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x5555555555555555555555555555555555555555";
const CODE: Hex = "0x600160005260206000f3";
const ID = 7n;

const TARGETS: Record<Address, { name: string; abi: Abi }> = {
  [LABX]: { name: "raffle", abi: raffleAbi },
  [USDC]: { name: "usdc", abi: erc20Abi }
};
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;

/**
 * A node at block 100 with raffle 7 open. While `replaced` is set, block 100 has another hash. `requests` lists every RPC
 * request in order, an eth_call as its target and function, and `onCall` sees each eth_call before it is answered.
 */
function fakeNode() {
  const node = { replaced: false, pendingOwner: zeroAddress as Address, onCall: (_call: string) => {}, requests: [] as string[] };
  const blockHash = (number: bigint) => keccak256(toBytes(number === 100n && node.replaced ? "block-100-replacement" : `block-${number}`));
  function answer(target: { name: string; abi: Abi }, data: Hex): Hex {
    const { functionName, args = [] } = decodeFunctionData({ abi: target.abi, data });
    const label = `${target.name}.${functionName}`;
    node.requests.push(`eth_call ${label}`);
    node.onCall(label);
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
          return node.pendingOwner;
        case "raffle.ethPathEnabled":
          return true;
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
          return { name: `Tier ${args[1]}`, priceUsdc: 5_000_000n, bonusEntries: 2, maxSupply: 500, sold: 3, active: true };
        case "raffle.getRaffleAdmission":
          return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: fixtureTrust.expectedOwner, approvedAtOpening: true };
        case "raffle.quoteEthForUsdc":
          return 2_000_000_000_000_000n;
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
              const number = args[0] === "latest" ? 100n : BigInt(args[0] as Hex);
              return number > 100n
                ? null
                : { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_getCode":
              node.requests.push(method);
              return CODE;
            case "eth_call":
              return answer(TARGETS[(args[0] as { to: Address }).to], (args[0] as { data: Hex }).data);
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
  return { node, blockHash, service: createRaffleService(client, manifest) };
}

/** RaffleWorkspace.refresh: the deployment attestation, then the raffle at the latest block. */
async function refresh(service: ReturnType<typeof fakeNode>["service"]) {
  expect(await service.attest()).toMatchObject({ kind: "verified" });
  return service.readRaffle({ id: ID });
}

describe("P10 the raffle page's quote", () => {
  it("checks the block after the raffle read and after the quote, not again around its trust reads", async () => {
    const { node, service, blockHash } = fakeNode();
    const snapshot = await refresh(service);
    node.requests = [];
    const quote = await service.quoteMembership({ id: ID, packId: 1, quantity: 2 });
    expect(quote).toEqual({
      principal: 10_000_000n,
      fee: 2_500_000n,
      totalUsdc: 12_500_000n,
      bonusEntries: 4n,
      block: { number: 100n, hash: blockHash(100n), timestamp: blockTime(100n) },
      eth: {
        kind: "available",
        requiredEth: 2_000_000_000_000_000n,
        maxEth: 2_020_000_000_000_000n,
        slippageBps: 100,
        deadline: blockTime(100n) + 300n
      }
    });
    expect(quote.block).toEqual(snapshot.block);
    // The raffle read at the latest block with its two block checks, the trust reads, the ETH quote and the last block check.
    expect(node.requests).toEqual([
      "eth_getBlockByNumber latest",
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
      "eth_getBlockByNumber 0x64",
      "eth_chainId",
      "eth_call raffle.owner",
      "eth_call raffle.pendingOwner",
      "eth_call raffle.getRafflePolicy",
      "eth_call raffle.getRaffleAdmission",
      "eth_call raffle.quoteEthForUsdc",
      "eth_getBlockByNumber 0x64",
      "eth_chainId"
    ]);
  });

  it("control: a quote whose block is replaced while its trust reads run rejects", async () => {
    const { node, service } = fakeNode();
    await refresh(service);
    node.onCall = call => {
      if (call === "raffle.pendingOwner") node.replaced = true;
    };
    await expect(service.quoteMembership({ id: ID, packId: 1, quantity: 2 })).rejects.toThrow(
      "Chain state changed. Refresh before continuing."
    );
  });

  it("control: a quote still rejects when the reviewed deployment has a pending ownership transfer", async () => {
    const { node, service } = fakeNode();
    await refresh(service);
    node.pendingOwner = SELLER;
    await expect(service.quoteMembership({ id: ID, packId: 1, quantity: 2 })).rejects.toThrow(
      "New approvals, openings or purchases are unavailable: the reviewed deployment has a pending ownership transfer."
    );
  });
});
