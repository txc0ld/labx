import type { Address, Hex } from "viem";
import type { Api, RaffleItem } from "@/lib/raffle/api";
import { raffleAbi } from "@/lib/raffle/contract";
import type { Raffle } from "@/lib/raffle/raffle";
import { readFunds, readIds, readPosition, readPurchases, readRaffle } from "@/lib/raffle/read";
import { chain, chainTime, deployment } from "./chain";
import { Refusal } from "./http";
import { describeNft } from "./nft";
import { address, decimal } from "./parse";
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
  const [raffle, now] = await Promise.all([raffleOr404(id), chainTime()]);
  return { data: await withNft(raffle), now };
});

export const getPurchases = remember(SECONDS, async (id): Reply<"GET /api/raffles/[id]/purchases"> => {
  const [raffle, now] = await Promise.all([raffleOr404(id), chainTime()]);
  return { data: { purchases: await readPurchases(chain(), deployment(), raffle) }, now };
});

export const getAccount = remember(SECONDS, async (account): Reply<"GET /api/accounts/[address]"> => {
  const who: Address = address(account);
  const ids = await readIds(chain(), deployment());
  // Together, so that money just spent never shows up both in the wallet and in a raffle.
  const [funds, now, ...positions] = await Promise.all([
    readFunds(chain(), deployment(), who),
    chainTime(),
    ...ids.map(async id => ({ id, position: await readPosition(chain(), deployment(), id, who) }))
  ]);
  return { data: { funds, positions: positions.filter(({ position }) => position.entries > 0n) }, now };
});

export async function getTransaction(hash: Hex): Reply<"GET /api/transactions/[hash]"> {
  const [receipt, now] = await Promise.all([
    chain()
      .getTransactionReceipt({ hash })
      .catch(error => {
        if (error instanceof Error && error.name === "TransactionReceiptNotFoundError") return null;
        throw error;
      }),
    chainTime()
  ]);
  return { data: { status: receipt ? (receipt.status === "success" ? "success" : "failed") : "pending" }, now };
}
