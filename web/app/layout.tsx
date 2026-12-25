import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { Shell } from "@/components/Shell";
import { network } from "@/lib/raffle/deployments";
import "./globals.css";

const sans = localFont({
  src: "./fonts/basetica-regular.woff2",
  weight: "400",
  style: "normal",
  display: "swap",
  variable: "--font-sans"
});

/**
 * Doto by Óliver Lalan, with round dots. Under the Open Font License: see fonts/doto-OFL.txt. In dots, a full stop and a colon
 * look like plus signs and a percent sign like an X, so 66.50 would read as 66+50. Those three come from the text font.
 */
const pixel = localFont({
  src: "./fonts/doto-round.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-pixel",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0-24, U+26-2D, U+2F-39, U+3C-10FFFF" }]
});

const description = "Win NFTs. Buy a package, get entries, and Chainlink picks the winner.";

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#e8e7ea", viewportFit: "cover" };

export const metadata: Metadata = {
  title: { default: "LABx NFT raffles", template: "%s · LABx" },
  description,
  metadataBase: new URL(network.site),
  // Search engines list only the real site.
  robots: network.test ? { index: false } : undefined,
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/favicon.png", type: "image/png", sizes: "48x48" }
    ],
    apple: "/apple-touch-icon.png"
  },
  openGraph: {
    siteName: "LABx",
    title: "LABx NFT raffles",
    description,
    type: "website",
    images: [{ url: "/social.png", width: 1200, height: 630, alt: "LABx's draw machine, taken apart" }]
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
