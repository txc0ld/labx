"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { short } from "@/lib/site/format";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet, disconnect } from "@/lib/wallet/wallet";
import { Icon } from "./Icon";

/** Opens the window for choosing a wallet. It waits while LABx looks for the one that was connected before. */
export function Connect() {
  const starting = useWallet().status === "starting";
  return (
    <button type="button" className="btn" aria-busy={starting} onClick={() => chooseWallet()}>
      {!starting && <Icon name="wallet" />}
      Connect wallet
    </button>
  );
}

export function WalletButton() {
  const { status, address } = useWallet();
  const menu = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const close = (event: Event) => {
      if (!menu.current?.open) return;
      if (event instanceof KeyboardEvent ? event.key !== "Escape" : menu.current.contains(event.target as Node)) return;
      menu.current.open = false;
      if (event instanceof KeyboardEvent) menu.current.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);

  if (status !== "connected") return <Connect />;
  const shut = () => void (menu.current && (menu.current.open = false));
  return (
    <details ref={menu} className="menu">
      <summary className="btn numbers" aria-label={`Wallet ${address}`}>
        <span className="lamp" style={{ background: "var(--green)" }} aria-hidden="true" />
        {short(address)}
      </summary>
      <ul>
        <li>
          <Link href="/my" onClick={shut}>
            My raffles
          </Link>
        </li>
        <li>
          <button
            type="button"
            onClick={() => {
              shut();
              void navigator.clipboard?.writeText(address);
            }}
          >
            Copy address
          </button>
        </li>
        <li>
          <button
            type="button"
            onClick={() => {
              shut();
              void disconnect();
            }}
          >
            Disconnect
          </button>
        </li>
      </ul>
    </details>
  );
}
