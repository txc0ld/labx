"use client";

import Link from "next/link";
import type { RaffleItem } from "@/lib/raffle/api";
import { standing } from "@/lib/raffle/raffle";
import { usdc } from "@/lib/site/format";
import { Artwork } from "./Artwork";
import { Progress } from "./Progress";
import { result, Status } from "./Status";

export function RaffleCard({ item, now }: { item: RaffleItem; now: number }) {
  const { raffle, nft } = item;
  const stands = standing(raffle, now);
  return (
    <li className="card">
      <Artwork nft={nft} />
      <Status raffle={raffle} now={now} />
      <div className="card-sheet">
        <h3>
          <Link href={`/raffle/${raffle.id}`}>{nft.name}</Link>
        </h3>
        {stands.is === "selling" ? (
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
          <p className="small soft">{result(stands)}</p>
        )}
      </div>
    </li>
  );
}
