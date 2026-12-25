"use client";

import { memo, useMemo, useState } from "react";
import type { RaffleItem } from "@/lib/raffle/api";
import type { Address } from "viem";
import { bookProblems, holdings, winningEntry, type Holding, type Purchase } from "@/lib/raffle/books";
import { explorerLink, explorerNft, network } from "@/lib/raffle/deployments";
import { sales, TIERS } from "@/lib/raffle/raffle";
import { count, entries, short, usdc } from "@/lib/site/format";
import type { Live } from "@/lib/site/live";
import { useWallet } from "@/lib/wallet/useWallet";
import { NotYet } from "../NotYet";
import { Verified } from "./Artwork";

const n = (value: bigint) => value.toLocaleString("en-US");
const numbers = (first: bigint, last: bigint) => (first === last ? `Entry ${n(first)}` : `Entries ${n(first)} to ${n(last)}`);

type Checks = {
  item: RaffleItem;
  purchases: Purchase[] | null;
  /** How reading them goes. */
  reading: Live<unknown>["at"];
};

/** Everything a visitor needs to check a raffle for themselves. A long list takes a while to draw, so it waits until it is opened. */
export const CheckRaffle = memo(function CheckRaffle(all: Checks) {
  const [open, setOpen] = useState(false);
  return (
    <details className="panel" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        Check this raffle
        <span className="plus" aria-hidden="true" />
      </summary>
      {open && <Checked {...all} />}
    </details>
  );
});

/** All of it is worked out here, from the purchases. */
function Checked({ item, purchases, reading }: Checks) {
  const { raffle, nft } = item;
  const { address } = useWallet();
  const won = winningEntry(raffle);
  const contract = network.deployment && explorerLink("address", network.deployment.raffle);
  const history = explorerNft(raffle.nft, raffle.tokenId);
  const held = useMemo(() => purchases && holdings(purchases), [purchases]);
  const problems = purchases && bookProblems(raffle, purchases);

  return (
    <div className="stack">
      <ul className="points">
        <li>
          <span>
            {raffle.nftHeld
              ? "The NFT is held by LABx's raffle contract until the raffle ends. "
              : raffle.phase === "settled"
                ? "The NFT was sent to the winner. "
                : "The NFT is back with the seller. "}
            {history && (
              <a className="link" href={history} target="_blank" rel="noreferrer">
                See the NFT&apos;s history
              </a>
            )}
          </span>
        </li>
        <li>
          <Verified nft={nft} />
        </li>
        <li>
          <span>
            Every entry came with a package that somebody paid for. Nobody can add entries any other way, leave, or pass theirs on. That
            includes LABx.{" "}
            {contract && (
              <a className="link" href={contract} target="_blank" rel="noreferrer">
                See the contract
              </a>
            )}
          </span>
        </li>
      </ul>
      {!held || !problems ? (
        <NotYet what="the purchases" at={reading === "failing" ? "failing" : "loading"} />
      ) : (
        <>
          {problems.length > 0 ? (
            <p className="notice bad" role="alert">
              Something doesn&apos;t add up yet: {problems.join(", ")}. This can happen for a few seconds after a purchase.
            </p>
          ) : (
            <p className="notice good">
              Everything adds up: {count(held.length, "purchase")}, {count(raffle.entrants, "entrant")}, {entries(raffle.totalEntries)},{" "}
              {usdc(sales(raffle))} USDC.
            </p>
          )}
          {won !== null && raffle.winner && (
            <div className="stack tight">
              <h3>How the winner was picked</h3>
              <p className="small">
                Chainlink&apos;s number was {raffle.randomWord!.toString()}. Divided by the {entries(raffle.totalEntries)}, it leaves{" "}
                {n(won - 1n)}. Counting from one, that is entry {n(won)}, which belongs to {short(raffle.winner)}.
              </p>
            </div>
          )}
          {held.length > 0 && (
            <div className="stack tight">
              <h3 id="entrants">Who holds which entries</h3>
              <Entrants held={held} won={won} me={address} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

const Entrants = memo(function Entrants({ held, won, me }: { held: Holding[]; won: bigint | null; me: Address | null }) {
  return (
    <ol className="entrants" data-long={held.length > 100} aria-labelledby="entrants" tabIndex={0}>
      {held.map(({ buyer, first, last, packageId, quantity }) => {
        const wins = won !== null && first <= won && won <= last;
        return (
          <li key={first.toString()} data-won={wins}>
            <span title={buyer}>{buyer === me ? "You" : short(buyer)}</span>
            <span>{numbers(first, last)}</span>
            <span className="soft">
              {quantity} × {TIERS[packageId]}
            </span>
            <span className="soft">{wins ? `Entry ${n(won)} won` : ""}</span>
          </li>
        );
      })}
    </ol>
  );
});
