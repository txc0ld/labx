"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { network } from "@/lib/raffle/deployments";
import type { Deployment } from "@/lib/raffle/contract";
import { goesAhead, keptForNewEntrants, mostYouCanBuy, type Raffle } from "@/lib/raffle/raffle";
import type { Funds } from "@/lib/raffle/read";
import { count, entries, oneIn, usdc } from "@/lib/site/format";
import { usePurchase, type Offer } from "@/lib/site/usePurchase";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet } from "@/lib/wallet/wallet";
import { Go } from "../Go";
import { Icon } from "../Icon";
import { Machine } from "../Machine";
import { Slide } from "../Slide";
import { PackageCard } from "./PackageCard";

/** Buying a package: choose, agree, confirm once in the wallet. Give it a key of the buyer's address. */
export function BuyPanel({
  raffle,
  picture,
  deployment,
  selling,
  paused,
  held,
  funds,
  now,
  onDone
}: {
  raffle: Raffle;
  /** The NFT's, for the window of the machine. */
  picture: string | null;
  deployment: Deployment;
  /** Once sales have stopped, only a purchase that was still under way is shown. */
  selling: boolean;
  /** LABx takes no purchases for now. */
  paused: boolean;
  /** The entries this visitor holds in the raffle. */
  held: bigint;
  funds: Funds | null;
  now: number;
  onDone: () => void;
}) {
  const { status, address } = useWallet();
  const form = useRef<HTMLFormElement>(null);
  const most = raffle.packages.map(({ id }) => mostYouCanBuy(raffle, id, held > 0n));
  // The first one that is left is chosen to begin with. After that only the buyer changes it, even when it sells out.
  const [chosen, setChosen] = useState(() => most.findIndex(left => left > 0));
  const [wanted, setWanted] = useState(1);
  /** What the buttons beside the slider have done, for those who cannot see it. The slider speaks for itself. */
  const [said, setSaid] = useState("");
  const { state, ...purchase } = usePurchase({ deployment, id: raffle.id, buyer: address, now });
  /** What is said about a purchase that is under way. */
  const busy = state.at === "busy" ? state.says : null;

  if (state.at === "done") {
    // Once there is a result, that is all that counts.
    if (raffle.phase !== "open" && raffle.phase !== "drawing") return null;
    return (
      <section className="panel" aria-live="polite">
        <h2>You&apos;re in.</h2>
        <p>
          {entries(state.adds)} added. You now have {entries(held > state.adds ? held : state.adds)} in this raffle.
        </p>
        <p className="soft">If you win, the NFT is sent to your wallet by itself. There&apos;s nothing to claim.</p>
        {selling && (
          <div>
            <button
              type="button"
              className="btn"
              onClick={() => {
                purchase.more();
                onDone();
              }}
            >
              Buy more
            </button>
          </div>
        )}
        {/* It closes over the ball that has just been added. After the end the draw has a machine of its own. */}
        {selling && <Machine picture={picture} />}
      </section>
    );
  }

  const offer = most[chosen] > 0 ? raffle.packages[chosen] : null;
  const quantity = offer ? Math.min(wanted, most[chosen]) : 0;
  const cost = offer ? offer.price * BigInt(quantity) : 0n;
  const adds = offer ? BigInt(offer.entries) * BigInt(quantity) : 0n;
  const everyEntry = raffle.packages.reduce((sum, { entries: each, supply }) => sum + BigInt(each) * BigInt(supply), 0n);
  const short = status === "connected" && funds !== null && funds.usdc < cost;

  const packs = (amount: number) => `${count(amount, "package")}, ${usdc(offer ? offer.price * BigInt(amount) : 0n)} USDC`;
  /** What the main button does now, or what keeps it from doing it. */
  function next(): string {
    if (paused) return "Purchases are paused";
    if (!offer) return "Choose a package";
    return status === "connected" ? `Buy for ${usdc(cost)} USDC` : "Connect wallet to enter";
  }
  function change(by: 1 | -1) {
    setWanted(quantity + by);
    setSaid(packs(quantity + by));
  }

  /** Every way to buy needs a package, enough USDC and the rules accepted. */
  function pay(way: "signature" | "two-steps") {
    if (busy || paused || !offer || !form.current?.reportValidity()) return;
    if (status !== "connected") return chooseWallet();
    const done = way === "signature" ? purchase.buy(offer, quantity) : purchase.buyInTwoSteps(offer, quantity);
    void done.then(onDone);
  }
  const offered = state.at === "problem" ? state.offers : [];
  const ways: Record<Offer, { label: string; act: () => void }> = {
    again: { label: offered.includes("stop") ? "Look again" : "Try again", act: purchase.again },
    "own-wallet": { label: "Send it from my wallet", act: () => void purchase.sendItMyself().then(onDone) },
    "two-steps": { label: "Pay in two steps instead", act: () => pay("two-steps") },
    stop: { label: "I didn't confirm it, or cancelled it", act: purchase.stop }
  };
  // Nobody pays the network for a purchase that the contract will refuse.
  const offers = offered.filter(way => (selling && !paused) || way === "again" || way === "stop");
  const trouble = state.at === "problem" && (
    <div className="notice">
      <p>{state.says}</p>
      {offers.length > 0 && (
        <div className="row">
          {offers.map(way => (
            <button key={way} type="button" className="btn compact" onClick={ways[way].act}>
              {ways[way].label}
            </button>
          ))}
        </div>
      )}
      {(offers.includes("own-wallet") || offers.includes("two-steps")) && (
        <p className="small">Your own wallet needs a little ETH for this.</p>
      )}
    </div>
  );

  if (!selling) {
    if (!busy && !trouble) return null;
    return (
      <section className="panel" aria-live="polite">
        <h2>Your purchase</h2>
        {busy ? <p className="waiting">{busy}</p> : trouble}
      </section>
    );
  }

  return (
    <form
      ref={form}
      className="panel"
      onSubmit={event => {
        event.preventDefault();
        pay("signature");
      }}
    >
      <fieldset className="stack" disabled={busy !== null}>
        <legend className="sr">Choose a package</legend>
        <div className="stack" style={{ gap: "0.35rem" }}>
          <h2 className="label" aria-hidden="true">
            Choose a package
          </h2>
          {offer && (
            <p className="display" aria-hidden="true">
              {offer.tier}
              <i />
              {usdc(offer.price)} USDC
            </p>
          )}
        </div>
        <div className="packs" data-count={raffle.packages.length}>
          {raffle.packages.map(item => (
            <PackageCard
              key={item.id}
              offer={item}
              most={most[item.id]}
              kept={keptForNewEntrants(raffle)}
              chosen={item.id === offer?.id}
              onChoose={() => setChosen(item.id)}
            />
          ))}
        </div>
      </fieldset>

      {offer ? (
        <>
          <div className="amount" role="group" aria-label="How many">
            <button
              type="button"
              className="btn round"
              aria-label="One fewer"
              disabled={busy !== null || quantity <= 1}
              onClick={() => change(-1)}
            >
              <Icon name="minus" />
            </button>
            <Slide
              label="How many"
              value={quantity}
              says={packs(quantity)}
              least={1}
              most={most[chosen]}
              disabled={busy !== null}
              onChange={setWanted}
            >
              <Icon name="ticket" />
              <span>{quantity.toLocaleString("en-US")}</span>
            </Slide>
            <button
              type="button"
              className="btn round"
              aria-label="One more"
              disabled={busy !== null || quantity >= most[chosen]}
              onClick={() => change(1)}
            >
              <Icon name="plus" />
            </button>
          </div>
          <div className="box">
            <p className="total">
              <span className="soft">{entries(adds)} for </span>
              <strong>{usdc(cost)} USDC</strong>
            </p>
            <p className="small">
              When the winner is picked, you have at least a <strong>{oneIn(held + adds, everyEntry)}</strong> chance, even if every package
              sells. With the entries sold so far it would be {oneIn(held + adds, raffle.totalEntries + adds)}.
            </p>
          </div>
        </>
      ) : (
        <p className="notice" role="status">
          {most.some(left => left > 0)
            ? "That package is gone. Choose another one."
            : "There's nothing left for you to buy in this raffle."}
        </p>
      )}

      <label className="check">
        <input type="checkbox" required disabled={busy !== null} />
        <span>
          I&apos;m 18 or older and I accept the{" "}
          <Link className="link" href="/rules" target="_blank">
            raffle rules
          </Link>
          .
        </span>
      </label>

      {/* While it is busy it stays where it is for the keyboard. Pressing it again does nothing. */}
      <Go type="submit" aria-busy={busy !== null} disabled={!busy && (!offer || short || paused)}>
        {busy ?? next()}
      </Go>

      <p className="sr" aria-live="polite">
        {busy ?? said}
      </p>
      <div aria-live="polite" className="stack">
        {short && !busy && (
          <p className="notice">
            <span>
              You have {usdc(funds.usdc)} USDC and need {usdc(cost)}.{" "}
              {network.faucet && (
                <a className="link" href={network.faucet} target="_blank" rel="noreferrer">
                  Get free test USDC
                </a>
              )}
            </span>
          </p>
        )}
        {paused && !busy && <p className="notice">LABx has paused purchases for now. Raffles that end are still drawn or refunded.</p>}
        {trouble}
      </div>

      <ul className="points">
        <li>
          <span>With most wallets it&apos;s one confirmation, and you don&apos;t need any ETH.</span>
        </li>
        <li>
          <span>Purchases are final. You can&apos;t leave a raffle once you&apos;re in.</span>
        </li>
        <li>
          <span>
            {goesAhead(raffle)
              ? "Enough people are in, so a winner is picked when it ends. If anything stops the draw, everyone gets a full refund."
              : `It goes ahead with ${raffle.minEntrants.toLocaleString("en-US")} entrants, or fewer if the seller agrees. If it doesn't, everyone gets a full refund.`}
          </span>
        </li>
      </ul>
    </form>
  );
}
