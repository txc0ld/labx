import type { Address, Hex } from "viem";
import type { Api, RaffleItem } from "@/lib/raffle/api";
import { raffleAbi, usdcAbi } from "@/lib/raffle/contract";
import type { Raffle } from "@/lib/raffle/raffle";
import { readFunds, readIds, readPosition, readPurchases, readRaffle } from "@/lib/raffle/read";
import { chain, chainTime, deployment, oneBlock } from "./chain";
import { Refusal } from "./http";
import { describeNft } from "./nft";
import { address, decimal, hash } from "./parse";
import { remember } from "./remember";

/** What the pages and the site's API show. Everything is read from the chain and kept for a few seconds. */

type Reply<R extends keyof Api> = Promise<{ data: Api[R]["data"]; now: number }>;

const SECONDS = 4;

const setting = <N extends "feeBps" | "paused" | "verifier">(functionName: N) =>
  chain().readContract({ address: deployment().raffle, abi: raffleAbi, functionName });

/** LABx's current share, whether it is taking listings and purchases, and which key vouches for listings. */
export async function settings() {
  const [feeBps, paused, verifier] = await Promise.all([setting("feeBps"), setting("paused"), setting("verifier")]);
  return { feeBps, paused, verifier };
}

const withNft = async (raffle: Raffle): Promise<RaffleItem> => ({ raffle, nft: await describeNft(raffle.nft, raffle.tokenId) });

export const listRaffles = remember(SECONDS, async (): Reply<"GET /api/raffles"> => {
  const ids = await readIds(chain(), deployment());
  const [raffles, now, { feeBps, paused }] = await Promise.all([
    Promise.all(ids.map(id => readRaffle(chain(), deployment(), id))),
    chainTime(),
    settings()
  ]);
  const found = raffles.filter(raffle => raffle !== null);
  return { data: { raffles: await Promise.all(found.map(withNft)), feeBps, paused }, now };
});

async function raffleOr404(id: string): Promise<Raffle> {
  const raffle = await readRaffle(chain(), deployment(), decimal(id));
  if (!raffle) throw new Refusal("There is no such raffle.", 404);
  return raffle;
}

export const getRaffle = remember(SECONDS, async (id): Reply<"GET /api/raffles/[id]"> => {
  const [raffle, now, paused] = await Promise.all([raffleOr404(id), chainTime(), setting("paused")]);
  return { data: { ...(await withNft(raffle)), paused }, now };
});

export const getPurchases = remember(SECONDS, async (id): Reply<"GET /api/raffles/[id]/purchases"> => {
  const [raffle, now] = await Promise.all([raffleOr404(id), chainTime()]);
  return { data: { purchases: await readPurchases(chain(), deployment(), raffle) }, now };
});

/** Kept for less time than the rest, because people look at what they have right after they bought something. */
export const getAccount = remember(1, async (account): Reply<"GET /api/accounts/[address]"> => {
  const who: Address = address(account);
  let known = await readIds(chain(), deployment());
  // Money that was just spent shows up either in the wallet or in a raffle, never in both and never in neither.
  for (;;) {
    const block = oneBlock();
    const [ids, funds, now, ...positions] = await Promise.all([
      readIds(block, deployment()),
      readFunds(block, deployment(), who),
      chainTime(block),
      ...known.map(async id => ({ id, position: await readPosition(block, deployment(), id, who) }))
    ]);
    if (ids.length <= known.length) return { data: { funds, positions: positions.filter(({ position }) => position.entries > 0n) }, now };
    // This block has raffles that the first answer did not know.
    known = ids;
  }
});

/** What became of one purchase. Never remembered, because it decides what a buyer is told about their money. */
export async function getEntrant(id: string, account: string, payment: string | null): Reply<"GET /api/raffles/[id]/entrants/[address]"> {
  const who = address(account);
  const { raffle, usdc } = deployment();
  const block = oneBlock();
  const [now, { entries }, allowance, used] = await Promise.all([
    chainTime(block),
    readPosition(block, deployment(), decimal(id), who),
    block.readContract({ address: usdc, abi: usdcAbi, functionName: "allowance", args: [who, raffle] }),
    payment !== null && block.readContract({ address: usdc, abi: usdcAbi, functionName: "authorizationState", args: [who, hash(payment)] })
  ]);
  return { data: { entries, allowance, used }, now };
}

export async function getTransaction(transaction: Hex): Reply<"GET /api/transactions/[hash]"> {
  const [receipt, now] = await Promise.all([
    chain()
      .getTransactionReceipt({ hash: transaction })
      .catch(error => {
        if (error instanceof Error && error.name === "TransactionReceiptNotFoundError") return null;
        throw error;
      }),
    chainTime()
  ]);
  return { data: { status: receipt ? (receipt.status === "success" ? "success" : "failed") : "pending" }, now };
}
