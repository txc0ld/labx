/**
 * P12 regression: the seller pages read a drawn raffle's reveal time with each raffle snapshot until it is known
 * (useRevealTime, used by the seller's raffle page and by each studio card). The read searches back at most 20,000 blocks
 * from the snapshot's block (reader.ts readRevealTime). A read that finds no Revealed event in that span cannot find one
 * from a later block either, so it must not be repeated at every later snapshot. Other failed reads are repeated.
 *
 * LF-1: one empty answer must not become final, because a logs node behind the raffle read, or a read across a reorg, can
 * miss a recent Revealed event. The search runs once more from a raffle read at least two blocks later, and only a second
 * miss is final.
 *
 * The hook runs in a React root over the fake DOM with the real raffle service. The RPC is a fake node.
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
  keccak256,
  numberToHex,
  toBytes,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import type { RaffleService } from "../../lib/chain/ports";
import { createRaffleService } from "../../lib/chain/service";
import type { BlockRef, DeploymentManifest, RaffleSnapshot } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";
import { installFakeDom } from "../fixtures/fake-dom";

const LABX = "0x1111111111111111111111111111111111111111";
const USDC = "0x2222222222222222222222222222222222222222";
const CODE = "0x600160005260206000f3";
const ID = 7n;
const HEAD = 30_000n;

const blockHash = (number: bigint) => keccak256(toBytes(`block-${number}`));
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;
const blockAt = (number: bigint): BlockRef => ({ number, hash: blockHash(number), timestamp: blockTime(number) });
/** Raffle 7 drawn and revealed, as the seller page read it at `number`. The hook reads only these fields. */
const drawnAt = (number: bigint) => ({ id: ID, block: blockAt(number), raffle: { phase: 4, revealed: true } }) as unknown as RaffleSnapshot;

/** A node with the reviewed contract code whose eth_getLogs answers with `logs`. `logReads` counts those reads. */
function fakeNode(logs: (fromBlock: bigint, toBlock: bigint) => unknown[]) {
  const node = { logReads: 0 };
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          switch (method) {
            case "eth_chainId":
              return numberToHex(31337);
            case "eth_getBlockByNumber": {
              const number = args[0] === "latest" ? HEAD : BigInt(args[0] as Hex);
              return { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_getBlockByHash": {
              const number = [29_000n, 29_999n].find(revealed => blockHash(revealed) === args[0]);
              return number === undefined
                ? null
                : { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_getCode":
              return CODE;
            case "eth_call": {
              const { functionName } = decodeFunctionData({ abi: raffleAbi, data: (args[0] as { data: Hex }).data });
              if (functionName === "contractVersion") return encodeFunctionResult({ abi: raffleAbi, functionName, result: 3n });
              if (functionName === "usdc") return encodeFunctionResult({ abi: raffleAbi, functionName, result: USDC });
              throw new Error(`Unexpected call ${functionName}`);
            }
            case "eth_getLogs": {
              node.logReads += 1;
              const filter = args[0] as { fromBlock: Hex; toBlock: Hex };
              return logs(BigInt(filter.fromBlock), BigInt(filter.toBlock));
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
const revealedAt = (block: bigint) => (fromBlock: bigint, toBlock: bigint) =>
  fromBlock <= block && block <= toBlock
    ? [
        {
          address: LABX,
          topics: encodeEventTopics({ abi: raffleAbi, eventName: "Revealed", args: { id: ID } }),
          data: encodeAbiParameters(
            [{ type: "bytes32" }, { type: "bytes32" }],
            [keccak256(toBytes("public")), keccak256(toBytes("private"))]
          ),
          blockNumber: numberToHex(block),
          blockHash: blockHash(block),
          transactionHash: keccak256(toBytes("reveal")),
          transactionIndex: "0x0",
          logIndex: "0x0",
          removed: false
        }
      ]
    : [];
const revealedAt29000 = revealedAt(29_000n);

const unmount: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

/** A seller page that re-reads the raffle at each block in `blocks`, letting each reveal-time read finish. Returns the last time shown. */
async function sellerPage(service: RaffleService, blocks: readonly bigint[]) {
  const { container } = installFakeDom();
  const { createRoot } = await import("react-dom/client");
  const { useRevealTime } = await import("../../components/workflow/useRevealTime");
  const seen: (bigint | undefined)[] = [];
  function Page({ snapshot }: { snapshot: RaffleSnapshot }) {
    seen.push(useRevealTime(service, snapshot, true));
    return null;
  }
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  for (const block of blocks) {
    await act(async () => {
      root.render(createElement(Page, { snapshot: drawnAt(block) }));
    });
    for (let tick = 0; tick < 20; tick++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
  }
  return seen.at(-1);
}

describe("P12 the reveal time on the seller pages", () => {
  it("control: shows the Revealed event's block time once it is read", async () => {
    const { node, service } = fakeNode(revealedAt29000);
    expect(await sellerPage(service, [HEAD, HEAD + 1n])).toBe(blockTime(29_000n));
    expect(node.logReads).toBe(1);
  });

  it("reads a Revealed event it cannot find twice, two blocks apart, not again at each later raffle block", async () => {
    const { node, service } = fakeNode(() => []);
    expect(await sellerPage(service, [HEAD, HEAD + 1n, HEAD + 2n, HEAD + 3n, HEAD + 4n])).toBe(blockTime(HEAD));
    expect(node.logReads).toBe(20);
  });

  it("finds a recent Revealed event that a logs node behind the raffle read missed, two blocks later", async () => {
    // The first search's logs come from a node that has seen up to block 29,998, so it misses the reveal at 29,999.
    const reveal = revealedAt(29_999n);
    const fake = fakeNode((fromBlock, toBlock) => reveal(fromBlock, fake.node.logReads <= 10 && toBlock > 29_998n ? 29_998n : toBlock));
    expect(await sellerPage(fake.service, [HEAD, HEAD + 1n, HEAD + 2n])).toBe(blockTime(29_999n));
    expect(fake.node.logReads).toBe(11);
  });

  it("control: tries a read that failed for another reason again at the next raffle block", async () => {
    const { node, service } = fakeNode(() => {
      throw new Error("backend unavailable");
    });
    expect(await sellerPage(service, [HEAD, HEAD + 1n])).toBe(blockTime(HEAD));
    expect(node.logReads).toBe(2);
  });
});
