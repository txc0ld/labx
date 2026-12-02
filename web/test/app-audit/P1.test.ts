/**
 * P1 regression: service.attest() attested the latest block without recording it in the reader, so the raffle page's
 * load and every 15 s poll tick (attest, then readRaffle at the latest block) attested the same block twice and downloaded
 * the contract's runtime code twice (RaffleWorkspace refresh and poll; OwnerReview loads the same way).
 *
 * The reads go through the real raffle service. The RPC is a fake node whose head moves one block per tick.
 */
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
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
const PACKS = 5;

const blockHash = (number: bigint) => keccak256(toBytes(`block-${number}`));
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;

function result(functionName: string, args: readonly unknown[]): Hex {
  const encode = (value: unknown) => encodeFunctionResult({ abi: raffleAbi, functionName: functionName as never, result: value as never });
  switch (functionName) {
    case "contractVersion":
      return encode(3n);
    case "usdc":
      return encode(USDC);
    case "getRaffle":
      return encode({
        seller: SELLER,
        nft: NFT,
        tokenId: ID,
        salesEnd: blockTime(200n),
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
        packCount: PACKS,
        title: "Raffle 7"
      });
    case "paused":
      return encode(false);
    case "owner":
      return encode(fixtureTrust.expectedOwner);
    case "ethPathEnabled":
      return encode(false);
    case "DRAW_START_GRACE":
    case "VRF_ABORT_AFTER":
    case "REVEAL_GRACE":
      return encode(604_800n);
    case "getRafflePolicy":
      return encode(fixtureTrust.expectedPolicy);
    case "lotCount":
      return encode(0n);
    case "getRaffleAccounting":
      return encode({ grossPrincipal: 0n, buyerFees: 0n });
    case "getPack":
      return encode({ name: `Tier ${args[1]}`, priceUsdc: 5_000_000n, bonusEntries: 1, maxSupply: 500, sold: 0, active: true });
    case "getRaffleAdmission":
      return encode({ reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: fixtureTrust.expectedOwner, approvedAtOpening: true });
    default:
      throw new Error(`Unexpected call ${functionName}`);
  }
}

/** A node at `head` serving `code` at the raffle address. `requests` counts every request by method and every eth_call by function. */
function fakeNode(code: Hex = CODE) {
  const node = { head: 100n, requests: {} as Record<string, number> };
  const count = (key: string) => {
    node.requests[key] = (node.requests[key] ?? 0) + 1;
  };
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          count(method);
          switch (method) {
            case "eth_chainId":
              return numberToHex(31337);
            case "eth_getBlockByNumber": {
              const number = args[0] === "latest" ? node.head : BigInt(args[0] as Hex);
              return number > node.head
                ? null
                : { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_getCode":
              return code;
            case "eth_call": {
              const { functionName, args: callArgs } = decodeFunctionData({ abi: raffleAbi, data: (args[0] as { data: Hex }).data });
              count(functionName);
              return result(functionName, callArgs ?? []);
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
  return { node, service: createRaffleService(client, manifest) };
}

/** The requests of `run`, without the eth_calls that read raffle state. */
async function attestationRequests(node: ReturnType<typeof fakeNode>["node"], run: () => Promise<unknown>) {
  node.requests = {};
  await run();
  const { eth_chainId, eth_getBlockByNumber, eth_getCode, contractVersion, usdc } = node.requests;
  return { eth_chainId, eth_getBlockByNumber, eth_getCode, contractVersion, usdc };
}

describe("P1 attest() and the read after it", () => {
  it("a page load and each poll tick on a new block attest the block once", async () => {
    const { node, service } = fakeNode();
    // RaffleWorkspace.refresh and poll: attest(), then readRaffle at the latest block.
    const tick = async () => {
      const deployment = await service.attest();
      expect(deployment).toMatchObject({ kind: "verified", block: { number: node.head, hash: blockHash(node.head) } });
      const snapshot = await service.readRaffle({ id: ID });
      expect(snapshot.block).toEqual({ number: node.head, hash: blockHash(node.head), timestamp: blockTime(node.head) });
      expect(snapshot.raffle.title).toBe("Raffle 7");
    };
    expect(await attestationRequests(node, tick)).toEqual({
      eth_chainId: 3,
      eth_getBlockByNumber: 3,
      eth_getCode: 1,
      contractVersion: 1,
      usdc: 1
    });
    for (let block = 101n; block <= 103n; block++) {
      node.head = block;
      expect(await attestationRequests(node, tick), `block ${block}`).toEqual({
        eth_chainId: 3,
        eth_getBlockByNumber: 3,
        eth_getCode: 1,
        contractVersion: 1,
        usdc: 1
      });
    }
  });

  it("control: a read at a block that attest() did not see attests that block", async () => {
    const { node, service } = fakeNode();
    const requests = await attestationRequests(node, async () => {
      expect(await service.attest()).toMatchObject({ kind: "verified", block: { number: 100n } });
      node.head = 101n;
      expect((await service.readRaffle({ id: ID })).block.number).toBe(101n);
    });
    expect(requests).toEqual({ eth_chainId: 4, eth_getBlockByNumber: 4, eth_getCode: 2, contractVersion: 2, usdc: 2 });
  });

  it("control: a deployment that attest() finds different is attested again by the next read, which refuses it", async () => {
    const { node, service } = fakeNode("0x6001600052");
    const requests = await attestationRequests(node, async () => {
      expect(await service.attest()).toEqual({ kind: "mismatch", reason: "Contract bytecode does not match the reviewed deployment." });
      await expect(service.readRaffle({ id: ID })).rejects.toThrow("Contract bytecode does not match the reviewed deployment.");
    });
    expect(requests).toEqual({ eth_chainId: 2, eth_getBlockByNumber: 3, eth_getCode: 2, contractVersion: undefined, usdc: undefined });
    expect(node.requests.eth_call).toBeUndefined();
  });
});
