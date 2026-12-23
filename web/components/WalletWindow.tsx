"use client";

import { useEffect, useRef, useState } from "react";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet, closedWindow, connectBrowserWallet, connectPhoneWallet, installedWallets, phoneWallets } from "@/lib/wallet/wallet";

/** Where a visitor picks a wallet. One for the whole site, opened with chooseWallet(). */
export function WalletWindow() {
  const { choosing } = useWallet();
  const window = useRef<HTMLDialogElement>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const latest = useRef(0);
  const wallets = choosing ? installedWallets() : [];

  useEffect(() => {
    if (choosing && !window.current?.open) window.current?.showModal();
    if (!choosing && window.current?.open) window.current.close();
  }, [choosing]);

  async function connect(name: string, ask: () => Promise<boolean>) {
    const mine = ++latest.current;
    setAsking(name);
    setProblem(null);
    try {
      if (await ask()) chooseWallet(false);
    } catch (error) {
      // Another wallet was chosen since.
      if (mine !== latest.current) return;
      setProblem(
        closedWindow(error) ? "Cancelled. Nothing was shared." : error instanceof Error ? error.message : "That didn't work. Try again."
      );
      chooseWallet();
    } finally {
      if (mine === latest.current) setAsking(null);
    }
  }

  return (
    <dialog
      ref={window}
      aria-labelledby="wallet-window-title"
      onClose={() => {
        setProblem(null);
        chooseWallet(false);
      }}
      onClick={event => event.target === event.currentTarget && event.currentTarget.close()}
    >
      <div>
        <div className="row apart">
          <h2 id="wallet-window-title">Connect a wallet</h2>
          <button type="button" className="btn quiet compact" onClick={() => chooseWallet(false)}>
            Close
          </button>
        </div>
        <div className="wallets">
          {wallets.map(({ id, name, icon }) => (
            <button
              key={id}
              type="button"
              className="btn quiet"
              aria-busy={asking === name}
              onClick={() => connect(name, () => connectBrowserWallet(id))}
            >
              {/* The picture comes with the wallet, as data. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {icon && asking !== name ? <img src={icon} alt="" /> : null}
              {asking === name ? `Open ${name} to confirm` : name}
            </button>
          ))}
          {phoneWallets && (
            <button
              type="button"
              className="btn quiet"
              aria-busy={asking === "phone"}
              onClick={() =>
                connect("phone", async () => {
                  // Its own window has to be on top.
                  chooseWallet(false);
                  return connectPhoneWallet();
                })
              }
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                <rect x="6" y="2.5" width="12" height="19" rx="2.5" />
                <path d="M10.5 18.5h3" strokeLinecap="round" />
              </svg>
              <span>
                Wallet on a phone
                <small>Scan a code, or open your wallet app</small>
              </span>
            </button>
          )}
        </div>
        {wallets.length === 0 && (
          <p>
            {phoneWallets ? "There's no wallet in this browser." : "There's no wallet in this browser yet."}{" "}
            <a className="link" href="https://ethereum.org/wallets/find-wallet/" target="_blank" rel="noreferrer">
              Get a wallet
            </a>
          </p>
        )}
        {problem && (
          <p className="notice" role="alert">
            {problem}
          </p>
        )}
        <p className="small soft">Connecting only shares your address. Nothing moves until you confirm it in your wallet.</p>
      </div>
    </dialog>
  );
}
