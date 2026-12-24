"use client";

import { useEffect, useRef } from "react";
import { useTask } from "@/lib/site/task";
import { useWallet } from "@/lib/wallet/useWallet";
import {
  chooseWallet,
  connectBrowserWallet,
  connectPhoneWallet,
  installedWallets,
  notConnected,
  PHONE,
  phoneWallets
} from "@/lib/wallet/wallet";
import { Icon } from "./Icon";

/** Where a visitor picks a wallet. One for the whole site, opened with chooseWallet(). */
export function WalletWindow() {
  const { choosing } = useWallet();
  const window = useRef<HTMLDialogElement>(null);
  const { task, run, clear, busy } = useTask<string>();
  const wallets = choosing ? installedWallets() : [];

  useEffect(() => {
    if (choosing && !window.current?.open) window.current?.showModal();
    if (!choosing && window.current?.open) window.current.close();
  }, [choosing]);
  // What went wrong is told in here, also when this had to make room for the phone wallet's own window.
  useEffect(() => {
    if (task.at === "problem") chooseWallet();
  }, [task]);

  const connect = (id: string, says: string, ask: () => Promise<boolean>) =>
    // A second question to the same wallet would take the place of the first, and then its yes would be lost.
    busy(id) === null &&
    run({
      what: id,
      says,
      work: async () => void ((await ask()) && chooseWallet(false)),
      explain: notConnected,
      // Someone who does not get on with one wallet can choose another.
      instead: true
    });

  return (
    <dialog
      ref={window}
      aria-labelledby="wallet-window-title"
      onClose={() => {
        clear();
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
              aria-busy={busy(id) !== null}
              onClick={() => void connect(id, `Open ${name} to confirm`, () => connectBrowserWallet(id))}
            >
              <span className="knob">
                {/* The picture comes with the wallet, as data. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {icon ? <img src={icon} alt="" /> : <Icon name="wallet" />}
              </span>
              {busy(id) ?? name}
            </button>
          ))}
          {phoneWallets && (
            <button
              type="button"
              className="wallet"
              aria-busy={busy(PHONE) !== null}
              onClick={() =>
                void connect(PHONE, "Waiting for your phone", () => {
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
                {busy(PHONE) ?? "Wallet on a phone"}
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
        {task.at === "problem" && (
          <p className="notice" role="alert">
            {task.says}
          </p>
        )}
        <p className="small soft">Connecting only shares your address. Nothing moves until you confirm it in your wallet.</p>
      </div>
    </dialog>
  );
}
