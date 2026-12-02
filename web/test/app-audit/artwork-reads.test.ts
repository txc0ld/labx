/**
 * CF-3 count check: the raffle artwork must not read its token URI and metadata again at every raffle re-read.
 *
 * RaffleArtwork read the artwork for each new raffle snapshot block: one tokenURI call through the deployment check, and a
 * metadata fetch of up to 8 s. A collection can change a token's URI (a base URI update or a reveal, which ERC-4906 announces
 * with MetadataUpdate), so a shown artwork is still read again once ten minutes of chain time have passed, but not at every
 * block.
 *
 * The artwork renders in a React root over the fake DOM with the real raffle service. The RPC and the metadata host are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc721Abi,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import type { RaffleService } from "../../lib/chain/ports";
import { createRaffleService } from "../../lib/chain/service";
import type { BlockRef, DeploymentManifest, RaffleSnapshot } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";
import { installFakeDom, type FakeElement } from "../fixtures/fake-dom";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const NFT: Address = "0x3333333333333333333333333333333333333333";
const SELLER: Address = "0x4444444444444444444444444444444444444444";
const CODE: Hex = "0x600160005260206000f3";
const ID = 7n;
const IMAGE = "https://art.example.org/7.png";

/** Twelve-second blocks from a time that is a whole number of ten-minute windows, so block 150 starts a new window after 100. */
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;
const blockHash = (number: bigint) => keccak256(toBytes(`block-${number}`));
const blockAt = (number: bigint): BlockRef => ({ number, hash: blockHash(number), timestamp: blockTime(number) });
/** Raffle 7 as a raffle page read it at `number`. RaffleArtwork reads only these fields. */
const raffleAt = (number: bigint, tokenId = 7n) =>
  ({ id: ID, block: blockAt(number), raffle: { nft: NFT, tokenId, title: "Night garden" } }) as unknown as RaffleSnapshot;

/**
 * A node with the reviewed contract code, where raffle 7 is a draft for the token `tokenAt` gives at each block, and a metadata
 * host. `tokenUriReads` and `metadataFetches` count their reads; `tokenIds` lists the tokens whose URI was read. The node
 * answers a read of the `held` token's URI only once `release` is called. `failFirst` makes the first token URI read or the
 * first metadata fetch fail, as a node or a metadata host can for a moment.
 */
function fakeNode(tokenAt: (block: bigint) => bigint = () => 7n, held?: bigint, failFirst?: "token URI" | "metadata") {
  let release = () => {};
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const node = { tokenUriReads: 0, metadataFetches: 0, tokenIds: [] as bigint[], release };
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          switch (method) {
            case "eth_chainId":
              return numberToHex(31337);
            case "eth_getBlockByNumber": {
              const number = BigInt(args[0] as Hex);
              return { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_getCode":
              return CODE;
            case "eth_call": {
              const { to, data } = args[0] as { to: Address; data: Hex };
              if (to === NFT) {
                const {
                  functionName,
                  args: [tokenId]
                } = decodeFunctionData({ abi: erc721Abi, data });
                if (functionName !== "tokenURI") throw new Error(`Unexpected NFT read ${functionName}`);
                node.tokenUriReads += 1;
                node.tokenIds.push(tokenId as bigint);
                if (failFirst === "token URI" && node.tokenUriReads === 1) throw new Error("upstream request timed out");
                if (tokenId === held) await gate;
                return encodeFunctionResult({ abi: erc721Abi, functionName, result: `https://metadata.example.org/${tokenId}.json` });
              }
              const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
              if (functionName === "contractVersion") return encodeFunctionResult({ abi: raffleAbi, functionName, result: 3n });
              if (functionName === "usdc") return encodeFunctionResult({ abi: raffleAbi, functionName, result: USDC });
              if (functionName === "getRaffle")
                return encodeFunctionResult({
                  abi: raffleAbi,
                  functionName,
                  result: {
                    seller: SELLER,
                    nft: NFT,
                    tokenId: tokenAt(BigInt(args[1] as Hex)),
                    salesEnd: blockTime(5_000n),
                    createdAt: blockTime(1n),
                    drawnAt: 0n,
                    vrfRequestedAt: 0n,
                    phase: 0,
                    escrowed: false,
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
                    packCount: 1,
                    title: "Night garden"
                  }
                });
              throw new Error(`Unexpected call ${functionName}`);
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
  vi.stubGlobal("fetch", async (url: string) => {
    node.metadataFetches += 1;
    if (failFirst === "metadata" && node.metadataFetches === 1) return new Response("", { status: 503 });
    const description = url.endsWith("/8.json") ? "A garden at dawn." : "A garden at night.";
    return new Response(JSON.stringify({ name: "Token", description, image: IMAGE }), { headers: { "content-type": "application/json" } });
  });
  return { node, service: createRaffleService(client, manifest) };
}

const unmount: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

/**
 * A raffle page showing the artwork for each snapshot in turn, letting each read finish unless `unfinished` holds that
 * snapshot's index. Returns what the artwork shows.
 */
async function rereads(service: RaffleService, snapshots: readonly RaffleSnapshot[], unfinished: readonly number[] = []) {
  const { container } = installFakeDom();
  const { createRoot } = await import("react-dom/client");
  const { RaffleArtwork } = await import("../../components/workflow/RaffleArtwork");
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  for (const [index, snapshot] of snapshots.entries()) {
    await act(async () => {
      root.render(createElement(RaffleArtwork, { service, snapshot, showDescription: true }));
    });
    if (!unfinished.includes(index))
      for (let tick = 0; tick < 20; tick++)
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
  }
  const artwork = container.childNodes[0] as FakeElement;
  return { shown: artwork.attributes.get("data-artwork"), text: artwork.textContent };
}

describe("CF-3 the raffle artwork across raffle re-reads", () => {
  it("reads the token URI and metadata once while the raffle is read again at new blocks", async () => {
    const { node, service } = fakeNode();
    expect(await rereads(service, [raffleAt(100n), raffleAt(101n), raffleAt(102n), raffleAt(103n)])).toEqual({
      shown: "ready",
      text: "A garden at night."
    });
    expect({ tokenUriReads: node.tokenUriReads, metadataFetches: node.metadataFetches }).toEqual({ tokenUriReads: 1, metadataFetches: 1 });
  });

  it("control: reads the artwork again once a draft edit names another token", async () => {
    const { node, service } = fakeNode(block => (block >= 101n ? 8n : 7n));
    await rereads(service, [raffleAt(100n), raffleAt(101n, 8n)]);
    expect(node.tokenIds).toEqual([7n, 8n]);
    expect(node.metadataFetches).toBe(2);
  });

  it("shows the first token's artwork again after a draft edit back to it, while the other token's read is unfinished", async () => {
    const { node, service } = fakeNode(block => (block === 101n ? 8n : 7n), 8n);
    expect(await rereads(service, [raffleAt(100n), raffleAt(101n, 8n), raffleAt(102n)], [1])).toEqual({
      shown: "ready",
      text: "A garden at night."
    });
    node.release();
  });

  it("reads a shown artwork again once ten minutes of chain time have passed, since a token's URI can change", async () => {
    const { node, service } = fakeNode();
    expect(await rereads(service, [raffleAt(100n), raffleAt(149n), raffleAt(150n), raffleAt(151n)])).toEqual({
      shown: "ready",
      text: "A garden at night."
    });
    expect({ tokenUriReads: node.tokenUriReads, metadataFetches: node.metadataFetches }).toEqual({ tokenUriReads: 2, metadataFetches: 2 });
  });
});

/** FU2-7: readArtwork answers a failed token URI or metadata read with no image, and that answer ended the re-reads. */
describe("FU2-7 the raffle artwork after a failed read", () => {
  it.each([
    ["token URI", { tokenUriReads: 2, metadataFetches: 1 }],
    ["metadata", { tokenUriReads: 2, metadataFetches: 2 }]
  ] as const)("reads the artwork again at the next raffle re-read after a failed %s read, then not again", async (failed, reads) => {
    const { node, service } = fakeNode(undefined, undefined, failed);
    expect(await rereads(service, [raffleAt(100n), raffleAt(101n), raffleAt(102n)])).toEqual({
      shown: "ready",
      text: "A garden at night."
    });
    expect({ tokenUriReads: node.tokenUriReads, metadataFetches: node.metadataFetches }).toEqual(reads);
  });
});
