import Link from "next/link";
import { PartnerPass } from "@/components/PartnerPass";
import { Title } from "@/components/Title";
import type { PartnerOffer } from "@/lib/offers";

export function OfferDetail({ offer }: { offer: PartnerOffer }) {
  return (
    <div className="narrow stack" style={{ gap: "clamp(1.5rem, 3vw, 2.5rem)" }}>
      <div className="stack">
        <p>
          <Link className="link" href="/discounts">
            All partner discounts
          </Link>
        </p>
        <Title>{offer.partner}</Title>
        <p className="lede">{offer.benefit}</p>
      </div>
      <div className="offer-grid">
        <PartnerPass offer={offer} linked={false} />
        <section className="panel" style={{ alignContent: "start" }}>
          <h2>Not ready to use yet</h2>
          <p>The code and the details are on their way. Until then you can have a look at what {offer.partner} does.</p>
          <div>
            <a className="btn quiet" href={offer.website} target="_blank" rel="noreferrer">
              {offer.websiteLabel}
            </a>
          </div>
        </section>
      </div>
    </div>
  );
}
