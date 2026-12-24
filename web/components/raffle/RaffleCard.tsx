"use client";

import Link from "next/link";
import type { RaffleItem } from "@/lib/raffle/api";
import { nextStep, type Raffle } from "@/lib/raffle/raffle";
import { short, usdc } from "@/lib/site/format";
import { Artwork } from "./Artwork";
import { Ends, Progress } from "./Progress";

export const onSale = (raffle: Raffle, now: number) => nextStep(raffle, now) === "sell";

/** How a raffle ended, or what it is waiting for, in a few words. */
export function result(raffle: Raffle, now: number): string {
  if (raffle.winner) return `Won by ${short(raffle.winner)}`;
  if (raffle.phase === "cancelled") return raffle.balance > 0n ? "Called off, refunds on their way" : "Called off and refunded";
  return nextStep(raffle, now) === "cancel" ? "Not enough entrants, refunding everyone" : "Picking the winner";
}

export function RaffleCard({ item, now }: { item: RaffleItem; now: number }) {
  const { raffle, nft } = item;
  const selling = onSale(raffle, now);
  return (
    <li className="card">
      <Artwork nft={nft} />
      <p className="status" data-lamp={selling ? "on" : raffle.winner ? "red" : undefined}>
        {selling ? <Ends raffle={raffle} now={now} /> : raffle.winner ? "Won" : raffle.phase === "cancelled" ? "Called off" : "Ended"}
      </p>
      <div className="card-sheet">
        <h3>
          <Link href={`/raffle/${raffle.id}`}>{nft.name}</Link>
        </h3>
        {selling ? (
          <>
            <Progress raffle={raffle} />
            <p className="row apart numbers">
              <span className="small soft">{nft.collection}</span>
              <span className="small">
                <strong>From {usdc(raffle.packages[0].price)} USDC</strong>
              </span>
            </p>
          </>
        ) : (
          <p className="small soft">{result(raffle, now)}</p>
        )}
      </div>
    </li>
  );
}
