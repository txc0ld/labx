import { TIERS, type RafflePackage } from "@/lib/raffle/raffle";
import { entries, usdc } from "@/lib/site/format";
import { Pips } from "../Icon";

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
  const left = offer.supply - offer.sold;
  return (
    <label className="pack">
      <input className="sr" type="radio" name="package" value={offer.id} checked={chosen} disabled={most === 0} onChange={onChoose} />
      <span className="pack-top">
        <span className="label">{offer.tier}</span>
        <Pips rank={TIERS.indexOf(offer.tier)} />
      </span>
      <span className="pack-price">
        {usdc(offer.price)}
        <small> USDC</small>
      </span>
      <span className="pack-about numbers">
        <span>{entries(offer.entries)}</span>
        <span className="soft">
          {left === 0
            ? "Sold out"
            : most === 0
              ? `The last ${kept} are kept for new entrants, so the raffle can reach its minimum`
              : `${left.toLocaleString("en-US")} left`}
        </span>
      </span>
    </label>
  );
}
