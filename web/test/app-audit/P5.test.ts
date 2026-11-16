/**
 * P5 regression: account history counts only the account's own events against the 5,000-event limit of one 2,000-block
 * page. history() used to read every contract event in the page and then keep the account's, so a page holding more than
 * 5,000 events from other accounts failed "Your raffles", History and Receipts for every wallet whose load reached it, and
 * Try again repeated the same read.
 *
 * The reads go through the real reader and readHistoryPages. The node is a fake that answers eth_getLogs the way a node
 * does: by address, block range and topic filter.
 */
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
  type Address,
  type Hex
} from "viem";
import { describe, expect, it } from "vitest";
import { readHistoryPages } from "../../components/workflow/history-pages";
import { raffleAbi } from "../../lib/chain/abi";
import { createReader } from "../../lib/chain/reader";
import type { DeploymentManifest } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const LABX: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0x2222222222222222222222222222222222222222";
const BUYER: Address = "0x4444444444444444444444444444444444444444";
const OTHER: Address = "0x5555555555555555555555555555555555555555";
const CODE: Hex = "0x600160005260206000f3";
const HEAD = 9_000_000n;
/** One history page reaches back to the deployment, so one load reads exactly one page. */
const DEPLOYMENT = HEAD - 1_999n;

type Event = { event: "PackPurchased" | "Refunded" | "PrizeClaimed"; id: bigint; holder: Address; block: bigint; index: number };

function rpcLog({ event, id, holder, block, index }: Event) {
  const data =
    event === "PackPurchased"
      ? encodeAbiParameters(
          [{ type: "uint8" }, { type: "uint32" }, { type: "uint32" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }],
          [0, 1, 2, 25_000_000n, 2_500_000n, false]
        )
      : event === "Refunded"
        ? encodeAbiParameters([{ type: "uint256" }], [25_000_000n])
        : "0x";
  const topics =
    event === "PackPurchased"
      ? encodeEventTopics({ abi: raffleAbi, eventName: event, args: { id, buyer: holder } })
      : event === "Refunded"
        ? encodeEventTopics({ abi: raffleAbi, eventName: event, args: { id, buyer: holder } })
        : encodeEventTopics({ abi: raffleAbi, eventName: event, args: { id, winner: holder } });
  return {
    address: LABX,
    topics: topics as Hex[],
    data,
    blockNumber: numberToHex(block),
    blockHash: keccak256(toBytes(`block-${block}`)),
    transactionHash: keccak256(toBytes(`${event}-${holder}-${index}`)),
    transactionIndex: "0x0",
    logIndex: numberToHex(index),
    removed: false
  };
}

type Filter = { address: Address; fromBlock: Hex; toBlock: Hex; topics?: readonly (Hex | readonly Hex[] | null)[] };
const matches = (wanted: Hex | readonly Hex[] | null | undefined, topic: Hex | undefined) =>
  wanted == null || (typeof wanted === "string" ? [wanted] : wanted).some(value => value.toLowerCase() === topic?.toLowerCase());

/** A node at HEAD with the reviewed contract code and the given events. */
function fakeNode(events: readonly Event[]) {
  const logs = events.map(rpcLog);
  const client = createPublicClient({
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        const args = (params ?? []) as readonly unknown[];
        switch (method) {
          case "eth_chainId":
            return numberToHex(31337);
          case "eth_getBlockByNumber": {
            const number = args[0] === "latest" ? HEAD : BigInt(args[0] as Hex);
            return {
              number: numberToHex(number),
              hash: keccak256(toBytes(`block-${number}`)),
              timestamp: numberToHex(1_800_000_000n + number * 12n)
            };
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
            const { address, fromBlock, toBlock, topics = [] } = args[0] as Filter;
            return logs.filter(
              log =>
                log.address.toLowerCase() === address.toLowerCase() &&
                BigInt(fromBlock) <= BigInt(log.blockNumber) &&
                BigInt(log.blockNumber) <= BigInt(toBlock) &&
                topics.every((wanted, position) => matches(wanted, log.topics[position]))
            );
          }
          default:
            throw new Error(`Unexpected RPC ${method}`);
        }
      }
    })
  });
  const manifest: DeploymentManifest = {
    ...fixtureTrust,
    chainId: 31337,
    address: LABX,
    runtimeCodeHash: keccak256(CODE),
    version: 3,
    deploymentBlock: DEPLOYMENT,
    usdc: USDC
  };
  return createReader(client, manifest);
}

/** The buyer's own activity in the page: a purchase, its refund and a prize claim. */
const BUYER_EVENTS: readonly Event[] = [
  { event: "PackPurchased", id: 2n, holder: BUYER, block: HEAD - 50n, index: 0 },
  { event: "Refunded", id: 2n, holder: BUYER, block: HEAD - 20n, index: 0 },
  { event: "PrizeClaimed", id: 3n, holder: BUYER, block: HEAD - 10n, index: 0 }
];
const othersBuying = (count: number): Event[] =>
  Array.from({ length: count }, (_, index) => ({ event: "PackPurchased", id: 1n, holder: OTHER, block: HEAD - 100n, index: index + 1 }));
const BUYER_ITEMS = [
  ["PrizeClaimed", 3n, HEAD - 10n],
  ["Refunded", 2n, HEAD - 20n],
  ["PackPurchased", 2n, HEAD - 50n]
];
const shown = (items: readonly { event: string; raffleId: bigint; blockNumber: bigint }[]) =>
  items.map(item => [item.event, item.raffleId, item.blockNumber]);

describe("P5 account history next to a busy page of other accounts' events", () => {
  it("control: lists the buyer's activity when other accounts left 4,997 events in the same page", async () => {
    const load = await readHistoryPages(fakeNode([...BUYER_EVENTS, ...othersBuying(4_997)]), BUYER, null);
    expect(shown(load.items)).toEqual(BUYER_ITEMS);
    expect(load.continuation).toBeNull();
  });

  it("lists the buyer's activity when other accounts left 5,001 events in the same page, on the first load and on Try again", async () => {
    const reader = fakeNode([...BUYER_EVENTS, ...othersBuying(5_001)]);
    const load = await readHistoryPages(reader, BUYER, null);
    const tryAgain = await readHistoryPages(reader, BUYER, null);
    expect(shown(load.items)).toEqual(BUYER_ITEMS);
    expect(shown(tryAgain.items)).toEqual(BUYER_ITEMS);
    expect(load.continuation).toBeNull();
  });

  it("still refuses a page holding more than 5,000 of the buyer's own events", async () => {
    const own: Event[] = Array.from({ length: 5_001 }, (_, index) => ({
      event: "PackPurchased",
      id: 2n,
      holder: BUYER,
      block: HEAD - 100n,
      index
    }));
    await expect(readHistoryPages(fakeNode(own), BUYER, null)).rejects.toThrow("Too many events in this block range. Use a smaller range.");
  });
});
