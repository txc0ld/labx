"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { network } from "@/lib/raffle/deployments";
import { start } from "@/lib/wallet/wallet";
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

/** Until LABx opens, there is nothing to connect a wallet for. */
const open = network.deployment !== null;

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  useEffect(() => {
    if (open) start();
  }, []);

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
      <a className="skip" href="#content">
        Skip to content
      </a>
      <div className="shell">
        <header className="header">
          <Link className="logo" href="/" aria-label="LABx, all raffles">
            LABx
          </Link>
          <nav aria-label="Main">
            <ul className="choice">{links(PAGES)}</ul>
          </nav>
          {open && (
            <div className="header-wallet">
              <WalletButton />
            </div>
          )}
          {network.test && (
            <p className="status header-test" data-lamp="red">
              Test site. Nothing here has real value.
            </p>
          )}
        </header>
        <main id="content" tabIndex={-1}>
          {children}
        </main>
        <footer className="footer">
          <nav aria-label="More">
            <ul>{links(MORE)}</ul>
          </nav>
          <p>© {new Date().getFullYear()} LABx</p>
        </footer>
      </div>
      {open && <WalletWindow />}
    </>
  );
}
