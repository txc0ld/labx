"use client";

import Link from "next/link";
import { useState } from "react";
import { network } from "@/lib/raffle/deployments";
import type { Deployment } from "@/lib/raffle/contract";
import { goesAhead, keptForNewEntrants, mostYouCanBuy, type Raffle } from "@/lib/raffle/raffle";
import type { Funds } from "@/lib/raffle/read";
import { entries, oneIn, usdc } from "@/lib/site/format";
import { usePurchase } from "@/lib/site/usePurchase";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet } from "@/lib/wallet/wallet";
import { PackageCard } from "./PackageCard";

/** Buying a package: choose, agree, confirm once in the wallet. */
export function BuyPanel({
  raffle,
  deployment,
  held,
  funds,
  now,
  readEntries,
  onDone
}: {
  raffle: Raffle;
  deployment: Deployment;
  /** The entries this visitor holds in the raffle. */
  held: bigint;
  funds: Funds | null;
  now: number;
  readEntries: () => Promise<bigint | null>;
  onDone: () => void;
}) {
  const { status, address } = useWallet();
  const [chosen, setChosen] = useState(0);
  const [wanted, setWanted] = useState(1);
  const { step, problem, ...purchase } = usePurchase({ deployment, id: raffle.id, buyer: address, now, readEntries });

  const most = raffle.packages.map(({ id }) => mostYouCanBuy(raffle, id, held > 0n));
  // What was chosen can sell out while the page is open.
  const packageId =
    most[chosen] > 0
      ? chosen
      : Math.max(
          0,
          most.findIndex(left => left > 0)
        );
  const offer = raffle.packages[packageId];
  const quantity = Math.min(wanted, Math.max(1, most[packageId]));
  const cost = offer.price * BigInt(quantity);
  const adds = BigInt(offer.entries) * BigInt(quantity);
  const everyEntry = raffle.packages.reduce((sum, { entries: each, supply }) => sum + BigInt(each) * BigInt(supply), 0n);
  const busy = step.name === "wallet" || step.name === "working";
  const nothingLeft = most.every(left => left === 0);
  const short = status === "connected" && funds !== null && funds.usdc < cost;

  if (step.name === "done") {
    return (
      <section className="panel" aria-live="polite">
        <h2>You&apos;re in.</h2>
        <p>
          {entries(step.adds)} added. You now have {entries(held > step.adds ? held : step.adds)} in this raffle.
        </p>
        <p className="soft">If you win, the NFT is sent to your wallet by itself. There&apos;s nothing to claim.</p>
        <div>
          <button
            type="button"
            className="btn quiet"
            onClick={() => {
              purchase.more();
              onDone();
            }}
          >
            Buy more
          </button>
        </div>
      </section>
    );
  }

  return (
    <form
      className="panel"
      onSubmit={event => {
        event.preventDefault();
        if (status !== "connected") chooseWallet();
        else if (!busy) void purchase.buy(offer, quantity).then(onDone);
      }}
    >
      <fieldset className="stack" disabled={busy}>
        <legend className="sr">Choose a package</legend>
        <h2 aria-hidden="true">Choose a package</h2>
        <div className="packs">
          {raffle.packages.map(item => (
            <PackageCard
              key={item.id}
              offer={item}
              most={most[item.id]}
              kept={keptForNewEntrants(raffle)}
              chosen={item.id === packageId && !nothingLeft}
              onChoose={() => setChosen(item.id)}
            />
          ))}
        </div>
      </fieldset>

      <div className="total">
        <div className="stepper" role="group" aria-label="How many">
          <button
            type="button"
            className="btn quiet"
            aria-label="One fewer"
            disabled={busy || quantity <= 1}
            onClick={() => setWanted(quantity - 1)}
          >
            −
          </button>
          <output aria-live="polite">{quantity}</output>
          <button
            type="button"
            className="btn quiet"
            aria-label="One more"
            disabled={busy || quantity >= most[packageId]}
            onClick={() => setWanted(quantity + 1)}
          >
            +
          </button>
        </div>
        <p>
          <span className="soft">{entries(adds)} for </span>
          <strong>{usdc(cost)} USDC</strong>
        </p>
      </div>

      <p className="small">
        At least a <strong>{oneIn(held + adds, everyEntry)}</strong> chance to win, even if every package sells. Right now it would be{" "}
        {oneIn(held + adds, raffle.totalEntries + adds)}.
      </p>

      <label className="check">
        <input type="checkbox" required disabled={busy} />
        <span>
          I&apos;m 18 or older and I accept the{" "}
          <Link className="link" href="/rules" target="_blank">
            raffle rules
          </Link>
          .
        </span>
      </label>

      <button type="submit" className="btn wide" aria-busy={busy} disabled={nothingLeft || (short && !busy)}>
        {step.name === "wallet" || step.name === "working"
          ? step.says
          : status === "connected"
            ? `Buy for ${usdc(cost)} USDC`
            : "Connect wallet to enter"}
      </button>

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
        {problem && (
          <div className="notice">
            <p>{problem.says}</p>
            {problem.offers.length > 0 && (
              <div className="row">
                {problem.offers.includes("again") && (
                  <button type="button" className="btn compact" onClick={purchase.again}>
                    Try again
                  </button>
                )}
                {problem.offers.includes("own-wallet") && (
                  <button type="button" className="btn compact quiet" onClick={() => void purchase.sendItMyself().then(onDone)}>
                    Send it from my wallet
                  </button>
                )}
                {problem.offers.includes("two-steps") && (
                  <button
                    type="button"
                    className="btn compact"
                    onClick={() => void purchase.buyInTwoSteps(offer, quantity, funds?.allowance ?? 0n).then(onDone)}
                  >
                    Pay in two steps instead
                  </button>
                )}
              </div>
            )}
            {problem.offers.some(way => way !== "again") && <p className="small">Your own wallet needs a little ETH for this.</p>}
          </div>
        )}
      </div>

      <ul className="points">
        <li>
          <span>One confirmation in your wallet. You don&apos;t need any ETH.</span>
        </li>
        <li>
          <span>Purchases are final. You can&apos;t leave a raffle once you&apos;re in.</span>
        </li>
        <li>
          <span>
            {goesAhead(raffle)
              ? "This raffle goes ahead. A winner is picked when it ends."
              : `It goes ahead with ${raffle.minEntrants.toLocaleString("en-US")} entrants, or fewer if the seller agrees. If it doesn't, everyone gets a full refund.`}
          </span>
        </li>
      </ul>
    </form>
  );
}
