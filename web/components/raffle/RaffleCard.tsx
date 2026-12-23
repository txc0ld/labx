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
  if (raffle.phase === "cancelled") return raffle.balance > 0n ? "Called off, refunds on their way" : "Called off, everyone refunded";
  return nextStep(raffle, now) === "cancel" ? "Not enough entrants, refunding everyone" : "Picking the winner";
}

export function RaffleCard({ item, now }: { item: RaffleItem; now: number }) {
  const { raffle, nft } = item;
  const selling = onSale(raffle, now);
  return (
    <li className="card">
      <Artwork nft={nft}>{!selling && raffle.winner ? <span className="badge purple">Won</span> : null}</Artwork>
      <div className="stack" style={{ gap: "0.35rem" }}>
        <h3>
          <Link href={`/raffle/${raffle.id}`}>{nft.name}</Link>
        </h3>
        <p className="row apart small numbers">
          {selling ? (
            <>
              <strong>From {usdc(raffle.packages[0].price)} USDC</strong>
              <span className="soft">
                <Ends raffle={raffle} now={now} />
              </span>
            </>
          ) : (
            <span className="soft">{result(raffle, now)}</span>
          )}
        </p>
      </div>
      {selling && <Progress raffle={raffle} />}
    </li>
  );
}
