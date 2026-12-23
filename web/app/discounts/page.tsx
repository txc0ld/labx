import type { Metadata } from "next";
import { PartnerPass } from "@/components/PartnerPass";
import { Title } from "@/components/Title";
import { PARTNER_OFFERS } from "@/lib/offers";
import "./partners.css";

export const metadata: Metadata = { title: "Partner discounts", description: "Offers from LABx's partners." };

export default function DiscountsPage() {
  return (
    <div className="narrow stack" style={{ gap: "clamp(1.5rem, 3vw, 2.5rem)" }}>
      <div className="stack">
        <Title>Discounts</Title>
        <p className="lede">A little extra from our partners.</p>
      </div>
      <div className="offer-grid">
        {PARTNER_OFFERS.map(offer => (
          <PartnerPass key={offer.slug} offer={offer} />
        ))}
      </div>
    </div>
  );
}
