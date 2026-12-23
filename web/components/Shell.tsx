"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { network } from "@/lib/raffle/deployments";
import { start } from "@/lib/wallet/wallet";
import { CursorTrail } from "./CursorTrail";
import { WalletButton } from "./WalletButton";
import { WalletWindow } from "./WalletWindow";

const PAGES = [
  { href: "/", label: "Raffles" },
  { href: "/sell", label: "Sell" },
  { href: "/how-it-works", label: "How it works" }
];
const MORE = [
  { href: "/rules", label: "Raffle rules" },
  { href: "/privacy", label: "Privacy" },
  { href: "/about", label: "About" },
  { href: "/discounts", label: "Partner discounts" }
];

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const [moving, setMoving] = useState(true);
  useEffect(start, []);

  const links = (pages: typeof PAGES) =>
    pages.map(({ href, label }) => (
      <li key={href}>
        <Link href={href} aria-current={path === href ? "page" : undefined}>
          {label}
        </Link>
      </li>
    ));

  return (
    <>
      <CursorTrail />
      <div className="grain" data-moving={moving} aria-hidden="true" />
      <a className="skip" href="#content">
        Skip to content
      </a>
      <div className="shell">
        <header className="header">
          {network.test && <p className="header-test">Test site. Nothing here has real value.</p>}
          <Link className="logo" href="/" aria-label="LABx, all raffles">
            <Image src="/brand/labx-logo.png" alt="" width={1500} height={500} unoptimized priority />
          </Link>
          <div className="header-wallet">
            <WalletButton />
          </div>
          <nav aria-label="Main">
            <ul>{links(PAGES)}</ul>
          </nav>
        </header>
        <main id="content" tabIndex={-1}>
          {children}
        </main>
        <footer className="footer">
          <nav aria-label="More">
            <ul>{links(MORE)}</ul>
          </nav>
          <button type="button" className="link small grain-switch" aria-pressed={!moving} onClick={() => setMoving(!moving)}>
            {moving ? "Pause the background" : "Move the background"}
          </button>
          <p>© {new Date().getFullYear()} LABx</p>
        </footer>
      </div>
      <WalletWindow />
    </>
  );
}
