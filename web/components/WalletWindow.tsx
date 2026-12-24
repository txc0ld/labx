"use client";

import { useEffect, useRef, useState } from "react";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet, closedWindow, connectBrowserWallet, connectPhoneWallet, installedWallets, phoneWallets } from "@/lib/wallet/wallet";
import { Icon } from "./Icon";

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
          <button type="button" className="btn round" aria-label="Close" onClick={() => chooseWallet(false)}>
            <Icon name="close" />
          </button>
        </div>
        <div className="wallets">
          {wallets.map(({ id, name, icon }) => (
            <button
              key={id}
              type="button"
              className="wallet"
              aria-busy={asking === name}
              onClick={() => connect(name, () => connectBrowserWallet(id))}
            >
              <span className="knob">
                {/* The picture comes with the wallet, as data. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {icon ? <img src={icon} alt="" /> : <Icon name="wallet" />}
              </span>
              {asking === name ? `Open ${name} to confirm` : name}
            </button>
          ))}
          {phoneWallets && (
            <button
              type="button"
              className="wallet"
              aria-busy={asking === "phone"}
              onClick={() =>
                connect("phone", async () => {
                  // Its own window has to be on top.
                  chooseWallet(false);
                  return connectPhoneWallet();
                })
              }
            >
              <span className="knob">
                <Icon name="phone" />
              </span>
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
