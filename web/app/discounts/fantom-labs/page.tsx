import type { Metadata } from "next";
import { OfferDetail } from "@/components/OfferDetail";
import { partnerOffer } from "@/lib/offers";
import "../partners.css";

export const metadata: Metadata = { title: "Fantom Labs discount" };

export default function Page() {
  return <OfferDetail offer={partnerOffer("fantom-labs")} />;
}
