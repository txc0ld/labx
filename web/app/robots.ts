import type { MetadataRoute } from "next";
import { network } from "@/lib/raffle/deployments";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: `${network.site}/sitemap.xml`
  };
}
