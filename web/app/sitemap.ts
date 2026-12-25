import type { MetadataRoute } from "next";
import { network } from "@/lib/raffle/deployments";

export default function sitemap(): MetadataRoute.Sitemap {
  const pages = [
    "",
    "/sell",
    "/how-it-works",
    "/rules",
    "/about",
    "/privacy",
    "/discounts",
    "/discounts/fantom-labs",
    "/discounts/seatmap"
  ];
  return pages.map(path => ({ url: `${network.site}${path}` }));
}
