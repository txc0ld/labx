import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { Shell } from "@/components/Shell";
import { publicSiteUrl } from "@/lib/operator";
import "./globals.css";

const sans = localFont({
  src: "./fonts/basetica-regular.woff2",
  weight: "400",
  style: "normal",
  display: "swap",
  variable: "--font-sans"
});

/** Doto by Óliver Lalan, with round dots. Under the Open Font License: see fonts/doto-OFL.txt. */
const pixel = localFont({
  src: "./fonts/doto-round.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-pixel",
  adjustFontFallback: false
});

const description = "Win NFTs. Buy a package, get entries, and Chainlink picks the winner.";

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#e8e7ea", viewportFit: "cover" };

export const metadata: Metadata = {
  title: { default: "LABx NFT raffles", template: "%s · LABx" },
  description,
  metadataBase: new URL(publicSiteUrl()),
  icons: { icon: { url: "/favicon.png", type: "image/png", sizes: "32x32" } },
  openGraph: {
    siteName: "LABx",
    title: "LABx NFT raffles",
    description,
    type: "website",
    images: [{ url: "/lab/hero-linked-panels.jpg", width: 1200, height: 630, alt: "" }]
  },
  twitter: { card: "summary_large_image" }
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${pixel.variable}`}>
      <body>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
