import type { MetadataRoute } from "next";
import { publicSiteUrl } from "@/lib/operator";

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
  return pages.map(path => ({ url: `${publicSiteUrl()}${path}` }));
}
