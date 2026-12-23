import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { Sixtyfour } from "next/font/google";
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

const heading = Sixtyfour({ subsets: ["latin"], weight: "400", style: "normal", display: "swap", variable: "--font-heading" });

const description = "Win NFTs. Buy a package, get entries, and Chainlink picks the winner.";

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#f8f9fa", viewportFit: "cover" };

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
    <html lang="en" className={`${sans.variable} ${heading.variable}`}>
      <body>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
