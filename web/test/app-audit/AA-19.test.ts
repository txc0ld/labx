/**
 * AA-19: a public feed page that stops on its four 25,000-block ranges (not on the item limit) returns its last event as the
 * cursor (lib/notifications/public-feed.ts:93), so the next "Load older activity" restarts at that event's block, re-reads the
 * window the first page covered and can come back empty.
 *
 * Deployment D, finalized head D + 150,000, raffle 2 opened 10 blocks below the head and raffle 1 at D + 1,000. The feed is
 * walked through the route handler as NotificationFeed requests it: limit 20, then each returned cursor until none is offered.
 */
import { describe, expect, it } from "vitest";
import { encodeEventTopics, type Hex } from "viem";
import { raffleAbi } from "@/lib/chain/abi";
import { APPROVED_DEPLOYMENTS } from "@/lib/chain/deployment";
import type { NotificationChainReader, NotificationWorkflow } from "@/lib/notifications/events";
import { createNotificationsHandler } from "@/lib/notifications/http";
import { readRecentNotifications } from "@/lib/notifications/public-feed";

const manifest = APPROVED_DEPLOYMENTS[0]!;
const deployment = manifest.deploymentBlock;
const finalized = deployment + 150_000n;
const blockHash = `0x${"44".repeat(32)}` as Hex;

type BlockRange = readonly [fromBlock: bigint, toBlock: bigint];
type FeedPage = { items: { raffleId: string }[]; nextCursor: string | null; range: { fromBlock: string; toBlock: string } };

/** rangedPublicWorkflow from notification-public-http.test.ts, recording the block range of every getLogs read. */
function rangedWorkflow(events: readonly { id: number; block: bigint }[], reads: BlockRange[]): () => Promise<NotificationWorkflow> {
  const logs = events.map(({ id, block }) => ({
    address: manifest.address,
    blockNumber: block,
    blockHash,
    transactionHash: `0x${id.toString(16).padStart(64, "0")}` as Hex,
    transactionIndex: 0,
    logIndex: 0,
    removed: false as const,
    topics: encodeEventTopics({ abi: raffleAbi, eventName: "Opened", args: { id: BigInt(id) } }),
    data: "0x" as Hex
  }));
  const reader: NotificationChainReader = {
    async getChainId() {
      return manifest.chainId;
    },
    async getLogs(range) {
      reads.push([range.fromBlock, range.toBlock]);
      return logs.filter(log => log.blockNumber >= range.fromBlock && log.blockNumber <= range.toBlock);
    },
    async getBlock(input) {
      const number = "blockTag" in input ? finalized : input.blockNumber;
      return { number, hash: blockHash, timestamp: 1_760_000_000n + number - deployment, gasLimit: 30_000_000n };
    }
  };
  return async () => ({
    context: { chainId: manifest.chainId, contract: manifest.address, origin: "https://labx.example" },
    manifest,
    client: reader,
    block: { number: finalized + 1n, hash: `0x${"55".repeat(32)}`, timestamp: 1_760_000_100n }
  });
}

/** Opens /notifications and presses "Load older activity" while a cursor is offered (at most five pages). */
async function walkFeed(): Promise<{ page: FeedPage; reads: BlockRange[] }[]> {
  const reads: BlockRange[] = [];
  const workflow = rangedWorkflow(
    [
      { id: 2, block: finalized - 10n },
      { id: 1, block: deployment + 1_000n }
    ],
    reads
  );
  const GET = createNotificationsHandler({ read: args => readRecentNotifications({ ...args, workflow }) });
  const pages: { page: FeedPage; reads: BlockRange[] }[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `?limit=20&cursor=${encodeURIComponent(cursor)}` : "?limit=20";
    const response = await GET(new Request(`https://labx.example/api/notifications${query}`));
    expect(response.status).toBe(200);
    const page = (await response.json()) as FeedPage;
    pages.push({ page, reads: reads.splice(0) });
    cursor = page.nextCursor;
  } while (cursor !== null && pages.length < 5);
  return pages;
}

function overlap([fromA, toA]: BlockRange, [fromB, toB]: BlockRange): bigint {
  const from = fromA > fromB ? fromA : fromB;
  const to = toA < toB ? toA : toB;
  return to >= from ? to - from + 1n : 0n;
}

describe("AA-19: Load older after a feed page cut short by its range limit", () => {
  it("returns the older raffle on the next press instead of an empty page", async () => {
    const pages = await walkFeed();
    const raffleIds = pages.map(({ page }) => page.items.map(item => item.raffleId));

    // Control: the first page found raffle 2 and stopped on its four ranges at D + 50,001, and the walk reaches both raffles.
    expect(pages[0]!.page).toMatchObject({
      items: [{ raffleId: "2" }],
      range: { fromBlock: String(deployment + 50_001n), toBlock: String(finalized) }
    });
    expect(raffleIds.flat()).toEqual(["2", "1"]);

    expect(raffleIds).toEqual([["2"], ["1"]]);
  });

  it("does not re-read blocks an earlier page already scanned", async () => {
    const pages = await walkFeed();
    const scanned: BlockRange[] = [];
    let readAgain = 0n;
    for (const { reads } of pages) {
      for (const read of reads) for (const done of scanned) readAgain += overlap(read, done);
      scanned.push(...reads);
    }

    // Control: the first page read the 100,000 blocks below the head.
    expect(pages[0]!.reads.reduce((sum, [from, to]) => sum + to - from + 1n, 0n)).toBe(100_000n);

    expect(readAgain).toBe(0n);
  });
});
