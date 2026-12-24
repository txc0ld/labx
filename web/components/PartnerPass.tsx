import Link from "next/link";
import type { PartnerOffer } from "@/lib/offers";

/** A partner's offer, as a pass. */
export function PartnerPass({ offer, linked = true }: { offer: PartnerOffer; linked?: boolean }) {
  const fantom = offer.slug === "fantom-labs";
  return (
    <article className="partner">
      <div className="partner-face">
        <div className="row apart">
          <span className="partner-name">{offer.partner}</span>
          <span className="status">{fantom ? "Studio perk" : "Pro perk"}</span>
        </div>
        <p className="partner-value">
          5<small>% off</small>
        </p>
      </div>
      <div className="partner-sheet">
        <div className="stack tight">
          <h2>{fantom ? "Any service." : "Pro membership."}</h2>
          <p className="small soft">{fantom ? "Fantom Labs" : "SeatMap Pro"}. Redemption details coming soon.</p>
        </div>
        {linked && (
          <div>
            <Link className="btn" href={`/discounts/${offer.slug}`}>
              Explore offer<span className="sr"> from {offer.partner}</span>
            </Link>
          </div>
        )}
      </div>
    </article>
  );
}
