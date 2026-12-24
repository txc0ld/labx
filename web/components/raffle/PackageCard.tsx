import { entriesForSamePrice, isUnlimited, type RafflePackage } from "@/lib/raffle/raffle";
import { entries, usdc } from "@/lib/site/format";

/** One package to choose. `most` is how many this visitor can buy now. */
export function PackageCard({
  offer,
  first,
  most,
  kept,
  chosen,
  onChoose
}: {
  offer: RafflePackage;
  /** The cheapest package, which the others are compared with. */
  first: RafflePackage;
  most: number;
  /** The last ones are waiting for new entrants. */
  kept: number;
  chosen: boolean;
  onChoose: () => void;
}) {
  const left = offer.supply - offer.sold;
  const worth = entriesForSamePrice(offer, first);
  const stock = () => {
    if (left === 0) return "Sold out";
    if (most === 0) return `The last ${kept} are kept for new entrants, so the raffle can reach its minimum`;
    return isUnlimited(offer) ? null : `${left.toLocaleString("en-US")} left`;
  };
  return (
    <label className="pack">
      <input
        className="sr"
        type="radio"
        name="package"
        value={offer.id}
        checked={chosen}
        disabled={most === 0}
        onChange={onChoose}
        // Pressing the one that is only proposed is choosing it too, and changes nothing that onChange would tell.
        onClick={onChoose}
      />
      <i className="orb" data-tier={offer.tier} />
      <span className="pack-name">{offer.tier}</span>{" "}
      <span className="pack-price">
        {usdc(offer.price)}
        <small> USDC</small>
      </span>{" "}
      <span className="pack-more">
        <span className="pack-entries small soft numbers">
          {entries(offer.entries)}
          {worth < offer.entries && `, pay for ${worth.toLocaleString("en-US")}`}
          {/* Heard in one go, the number before it and the number left would sound like one. */}
          <span className="sr">,</span>
        </span>{" "}
        <span className="pack-left small soft numbers">{stock()}</span>
      </span>
    </label>
  );
}
