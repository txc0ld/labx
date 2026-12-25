"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { network } from "@/lib/raffle/deployments";
import type { Deployment } from "@/lib/raffle/contract";
import { canSellOut, goesAhead, keptForNewEntrants, mostYouCanBuy, type Raffle } from "@/lib/raffle/raffle";
import type { Funds } from "@/lib/raffle/read";
import { bonusEntries, count, oneIn, usdc } from "@/lib/site/format";
import { usePurchase, type Bought, type Offer } from "@/lib/site/usePurchase";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet } from "@/lib/wallet/wallet";
import { Go } from "../Go";
import { Icon } from "../Icon";
import { Machine } from "../Machine";
import { Slide } from "../Slide";
import { PackageCard } from "./PackageCard";

/** The most of one package in one purchase, so that the slider can be set by hand. Whoever wants more can buy again. */
export const MOST_AT_ONCE = 50;

/** What someone has filled in to buy. */
export type Wish = {
  /** Null until they have touched the form. */
  packageId: number | null;
  quantity: number;
  /** To the rules, for the next purchase. */
  agreed: boolean;
};

/** What a buyer is told about their chance if they had `mine` of `all` entries. `all` is null while the page does not know it. */
function Chance({ raffle, mine, all }: { raffle: Raffle; mine: bigint; all: bigint | null }) {
  if (canSellOut(raffle)) {
    const most = raffle.packages.reduce((sum, { entries, supply }) => sum + BigInt(entries) * BigInt(supply), 0n);
    if (mine >= most) return "Every entry would be yours.";
    return (
      <>
        At least a <strong>{oneIn(mine, most)}</strong> chance to win.
      </>
    );
  }
  return (
    <>
      {all !== null &&
        (mine < all ? (
          <>
            You&apos;d have{" "}
            <strong>
              {mine.toLocaleString("en-US")} of the {all.toLocaleString("en-US")}
            </strong>{" "}
            entries so far.{" "}
          </>
        ) : (
          "Nobody else is in yet. "
        ))}
      Your chance gets smaller as more entries come in.
    </>
  );
}

/** Buying a package: choose, agree, confirm once in the wallet. Give it a key of the buyer's address. */
export function BuyPanel({
  raffle,
  picture,
  deployment,
  selling,
  paused,
  held,
  sold,
  funds,
  now,
  wish,
  onWish,
  onRest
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
  /** All entries sold so far, with theirs. Null while that is not known. */
  sold: bigint | null;
  funds: Funds | null;
  now: number;
  wish: Wish;
  onWish: (wish: Wish) => void;
  /** The wait for a purchase is over, so there can be something new to show. Null unless the purchase went through. */
  onRest: (bought: Bought | null) => void;
}) {
  const { status, address } = useWallet();
  const form = useRef<HTMLFormElement>(null);
  /** How many of each package this visitor can still buy, and how many of them at once. */
  const all = raffle.packages.map(({ id }) => mostYouCanBuy(raffle, id, held > 0n));
  const most = all.map(left => Math.min(MOST_AT_ONCE, left));
  // Until someone touches the form, the first one that is left is proposed. After that only they change it, even when it sells out.
  const chosen = wish.packageId ?? most.findIndex(left => left > 0);
  /** What the buttons beside the slider have done, for those who cannot see it. The slider speaks for itself. */
  const [said, setSaid] = useState("");
  const { state, ...purchase } = usePurchase({ deployment, id: raffle.id, buyer: address, now, onRest });
  /** What is said about a purchase that is under way. */
  const busy = state.at === "busy" ? state.says : null;

  if (state.at === "done") {
    // Once there is a result, that is all that counts.
    if (raffle.phase !== "open" && raffle.phase !== "drawing") return null;
    return (
      <section className="panel" aria-live="polite">
        <h2>You&apos;re in.</h2>
        <p>{bonusEntries(state.adds)} added.</p>
        <p className="soft">If you win, the NFT is sent to your wallet by itself. There&apos;s nothing to claim.</p>
        {selling && (
          <div>
            <button type="button" className="btn" onClick={purchase.more}>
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
  const quantity = offer ? Math.min(wish.quantity, most[chosen]) : 0;
  const cost = offer ? offer.price * BigInt(quantity) : 0n;
  const adds = offer ? BigInt(offer.entries) * BigInt(quantity) : 0n;
  const short = status === "connected" && funds !== null && funds.usdc < cost;

  const fill = (changes: Partial<Wish>) => onWish({ ...wish, packageId: offer ? offer.id : wish.packageId, ...changes });
  const packs = (amount: number) => `${count(amount, "package")}, ${usdc(offer ? offer.price * BigInt(amount) : 0n)} USDC`;
  /** What the main button does now, or what keeps it from doing it. */
  function next(): string {
    if (paused) return "Purchases are paused";
    if (!offer) return "Choose a package";
    return status === "connected" ? `Buy for ${usdc(cost)} USDC` : "Connect wallet to enter";
  }
  function change(by: 1 | -1) {
    fill({ quantity: quantity + by });
    setSaid(packs(quantity + by));
  }

  /** Every way to buy needs a package, enough USDC and the rules accepted. */
  function pay(way: "signature" | "two-steps") {
    if (busy || paused || !offer || !form.current?.reportValidity()) return;
    if (status !== "connected") return chooseWallet();
    // That yes to the rules was for this purchase. The box itself stays as it is, for another try at the same one.
    fill({ agreed: false });
    void (way === "signature" ? purchase.buy(offer, quantity) : purchase.buyInTwoSteps(offer, quantity));
  }
  const offered = state.at === "problem" ? state.offers : [];
  const ways: Record<Offer, { label: string; act: () => void }> = {
    again: { label: offered.includes("stop") ? "Look again" : "Try again", act: purchase.again },
    "own-wallet": { label: "Send it from my wallet", act: () => void purchase.sendItMyself() },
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
            <button key={way} type="button" className="btn" onClick={ways[way].act}>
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
        <h2 className="label" aria-hidden="true">
          Choose a package
        </h2>
        <div className="packs">
          {raffle.packages.map(item => (
            <PackageCard
              key={item.id}
              offer={item}
              most={most[item.id]}
              kept={keptForNewEntrants(raffle)}
              chosen={item.id === offer?.id}
              onChoose={() => fill({ packageId: item.id })}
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
              onChange={amount => fill({ quantity: amount })}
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
          {quantity === MOST_AT_ONCE && all[chosen] > quantity && (
            <p className="small soft">That&apos;s the most at once. You can buy more after this.</p>
          )}
          <div className="box">
            <p className="total">
              <span>{bonusEntries(adds)}</span> <strong>{usdc(cost)} USDC</strong>
            </p>
            <p className="small">
              <Chance raffle={raffle} mine={held + adds} all={sold === null ? null : sold + adds} />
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
        <input
          type="checkbox"
          required
          disabled={busy !== null}
          defaultChecked={wish.agreed}
          onChange={event => fill({ agreed: event.target.checked })}
        />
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
