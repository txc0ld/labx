"use client";

import { useId } from "react";
import type { RafflePackage } from "@/lib/raffle/raffle";
import { entries, usdc } from "@/lib/site/format";

/** One package to choose. `most` is how many this visitor can buy now. */
export function PackageCard({
  offer,
  most,
  kept,
  chosen,
  onChoose
}: {
  offer: RafflePackage;
  most: number;
  /** The last ones are waiting for new entrants. */
  kept: number;
  chosen: boolean;
  onChoose: () => void;
}) {
  const fill = useId();
  const left = offer.supply - offer.sold;
  return (
    <label className="pack" data-tier={offer.tier}>
      <input className="sr" type="radio" name="package" value={offer.id} checked={chosen} disabled={most === 0} onChange={onChoose} />
      <span className="pack-top">
        <span className="pack-name">{offer.tier}</span>
        <span className="pack-mark" aria-hidden="true" />
      </span>
      <span className="pack-main">
        <span>
          <span className="pack-price">
            {usdc(offer.price)} <small>USDC</small>
          </span>
          <span className="pack-entries">{entries(offer.entries)}</span>
        </span>
        <svg className="pack-dots" viewBox="0 0 160 200" aria-hidden="true">
          <defs>
            <radialGradient id={fill} cx="32%" cy="24%" r="78%">
              <stop offset="0%" stopColor="#626262" />
              <stop offset="24%" stopColor="#272727" />
              <stop offset="68%" stopColor="#020202" />
              <stop offset="100%" stopColor="#171717" />
            </radialGradient>
          </defs>
          <circle cx="80" cy="58" r="52" fill={`url(#${fill})`} />
          <ellipse cx="80" cy="152" rx="52" ry="23" fill={`url(#${fill})`} />
        </svg>
      </span>
      <span className="pack-left numbers">
        {left === 0
          ? "Sold out"
          : most === 0
            ? `The last ${kept} are kept for new entrants, so the raffle can reach its minimum`
            : `${left.toLocaleString("en-US")} left`}
      </span>
    </label>
  );
}
