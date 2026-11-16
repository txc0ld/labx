/**
 * P11b regression: after the purchase's USDC approval confirms, the raffle page reads the raffle (its refresh), then reads the
 * buyer's account at that block, and readAccount (lib/chain/reader.ts) read the raffle at that block once more before the
 * account's own values. That second read checked the block again, twice, and read the raffle's contract values again before
 * the account reads could start. Expected: given the snapshot the page has just read at that block, the account
 * read reads only the account's values; given none, or a snapshot of another block, it reads the raffle as before.
 *
 * The reads go through the real reader, which the raffle service spreads into its methods, called in the order RaffleWorkspace
 * calls them: the refresh (attest, then readRaffle at the latest block), then the account read at the refreshed block. The RPC
 * is a fake node whose head can move.
 */
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, numberToHex, toBytes, zeroAddress, zeroHash, type Abi, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { raffleAbi } from "../../lib/chain/abi";
import { createReader } from "../../lib/chain/reader";
import type { DeploymentManifest } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x5555555555555555555555555555555555555555";
const BUYER: Address = "0x7777777777777777777777777777777777777777";
const CODE: Hex = "0x600160005260206000f3";
const ID = 7n;

const TARGETS: Record<Address, { name: string; abi: Abi }> = { [LABX]: { name: "raffle", abi: raffleAbi }, [USDC]: { name: "usdc", abi: erc20Abi } };
const blockHash = (number: bigint) => keccak256(toBytes(`block-${number}`));
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;

/**
 * A node at `head` with raffle 7 open. Its first tier has sold `head - 100` memberships and the buyer's allowance is the
 * approved total from block 101. `requests` lists every RPC request in order, an eth_call as its target and function.
 */
function fakeNode() {
  const node = { head: 100n, requests: [] as string[] };
  function answer(target: { name: string; abi: Abi }, data: Hex, number: bigint): Hex {
    const { functionName, args = [] } = decodeFunctionData({ abi: target.abi, data });
    const label = `${target.name}.${functionName}`;
    node.requests.push(`eth_call ${label}`);
    const value = (() => {
      switch (label) {
        case "raffle.contractVersion": return 3n;
        case "raffle.usdc": return USDC;
        case "raffle.getRaffle": return {
          seller: SELLER, nft: NFT, tokenId: 1n, salesEnd: blockTime(10_000n), createdAt: blockTime(1n), drawnAt: 0n, vrfRequestedAt: 0n,
          phase: 1, escrowed: true, snapshotted: false, revealed: false, reserveNonce: zeroHash, reserveCommit: zeroHash, publicHash: zeroHash,
          lotCursor: 0n, snapshotTotal: 0n, principalEscrow: 0n, feeEscrow: 0n, vrfRequestId: 0n, randomWord: 0n, winner: zeroAddress,
          packCount: 2, title: "Raffle 7"
        };
        case "raffle.paused": return false;
        case "raffle.owner": return fixtureTrust.expectedOwner;
        case "raffle.ethPathEnabled": return false;
        case "raffle.DRAW_START_GRACE": case "raffle.VRF_ABORT_AFTER": case "raffle.REVEAL_GRACE": return 604_800n;
        case "raffle.getRafflePolicy": return fixtureTrust.expectedPolicy;
        case "raffle.lotCount": return 0n;
        case "raffle.getRaffleAccounting": return { grossPrincipal: 0n, buyerFees: 0n };
        case "raffle.getPack": return { name: `Tier ${args[1]}`, priceUsdc: 5_000_000n, bonusEntries: 1, maxSupply: 500, sold: args[1] === 0 ? Number(number - 100n) : 0, active: true };
        case "raffle.getRaffleAdmission": return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: fixtureTrust.expectedOwner, approvedAtOpening: true };
        case "raffle.principalOf": return 0n;
        case "raffle.feeOf": return 0n;
        case "usdc.balanceOf": return 50_000_000n;
        case "usdc.allowance": return number >= 101n ? 7_500_000n : 0n;
        default: throw new Error(`Unexpected call ${label}`);
      }
    })();
    return encodeFunctionResult({ abi: target.abi, functionName, result: value } as never);
  }
  const client = createPublicClient({ transport: custom({ async request({ method, params }: { method: string; params?: unknown }) {
    const args = (params ?? []) as readonly unknown[];
    switch (method) {
      case "eth_chainId": node.requests.push(method); return numberToHex(31337);
      case "eth_getBlockByNumber": {
        node.requests.push(`${method} ${String(args[0])}`);
        const number = args[0] === "latest" ? node.head : BigInt(args[0] as Hex);
        return number > node.head ? null : { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
      }
      case "eth_getCode": node.requests.push(method); return CODE;
      case "eth_call": {
        const { to, data } = args[0] as { to: Address; data: Hex };
        return answer(TARGETS[to], data, BigInt(args[1] as Hex));
      }
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  } }, { retryCount: 0 }) });
  const manifest: DeploymentManifest = { ...fixtureTrust, chainId: 31337, address: LABX, runtimeCodeHash: keccak256(CODE), version: 3, deploymentBlock: 1n, usdc: USDC };
  return { node, reader: createReader(client, manifest) };
}

/** RaffleWorkspace.refresh: the deployment attestation, then the raffle at the latest block. */
async function refresh(reader: ReturnType<typeof fakeNode>["reader"]) {
  expect(await reader.attest()).toMatchObject({ kind: "verified" });
  return reader.readRaffle({ id: ID });
}

describe("P11b the raffle page's account read after its refresh", () => {
  it("reads only the account's values at the block of the snapshot the page has just read", async () => {
    const { node, reader } = fakeNode();
    node.head = 101n;
    const snapshot = await refresh(reader);
    node.requests = [];
    const account = await reader.readAccount({ id: ID, account: BUYER, block: snapshot.block, snapshot });
    expect(account).toEqual({ account: BUYER, snapshot, principal: 0n, fee: 0n, usdcBalance: 50_000_000n, usdcAllowance: 7_500_000n, nftOwner: null, nftApproved: false });
    expect(node.requests).toEqual(["eth_call raffle.principalOf", "eth_call raffle.feeOf", "eth_call usdc.balanceOf", "eth_call usdc.allowance"]);
  });

  it("control: without the snapshot it reads the raffle again and returns the same state", async () => {
    const { node, reader } = fakeNode();
    node.head = 101n;
    const snapshot = await refresh(reader);
    node.requests = [];
    const account = await reader.readAccount({ id: ID, account: BUYER, block: snapshot.block });
    expect(account).toEqual({ account: BUYER, snapshot, principal: 0n, fee: 0n, usdcBalance: 50_000_000n, usdcAllowance: 7_500_000n, nftOwner: null, nftApproved: false });
    expect(node.requests).toEqual([
      "eth_getBlockByNumber 0x65", "eth_chainId",
      "eth_call raffle.getRaffle", "eth_call raffle.paused", "eth_call raffle.owner", "eth_call raffle.ethPathEnabled",
      "eth_call raffle.DRAW_START_GRACE", "eth_call raffle.VRF_ABORT_AFTER", "eth_call raffle.REVEAL_GRACE",
      "eth_call raffle.getRafflePolicy", "eth_call raffle.lotCount", "eth_call raffle.getRaffleAccounting",
      "eth_call raffle.getPack", "eth_call raffle.getPack", "eth_call raffle.getRaffleAdmission",
      "eth_getBlockByNumber 0x65", "eth_chainId",
      "eth_call raffle.principalOf", "eth_call raffle.feeOf", "eth_call usdc.balanceOf", "eth_call usdc.allowance"
    ]);
  });

  it("control: a snapshot of an earlier block is not used for a read at a later block", async () => {
    const { node, reader } = fakeNode();
    const earlier = await refresh(reader);
    node.head = 101n;
    const latest = await reader.checkedBlock();
    const account = await reader.readAccount({ id: ID, account: BUYER, block: latest, snapshot: earlier });
    expect([account.snapshot.block, account.snapshot.packs[0].sold, account.usdcAllowance]).toEqual([{ number: 101n, hash: blockHash(101n), timestamp: blockTime(101n) }, 1, 7_500_000n]);
    expect(earlier.packs[0].sold).toBe(0);
  });
});
