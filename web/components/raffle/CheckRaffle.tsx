"use client";

import type { RaffleItem } from "@/lib/raffle/api";
import { bookProblems, holdings, winningEntry, type Purchase } from "@/lib/raffle/books";
import { explorerLink, explorerNft, network } from "@/lib/raffle/deployments";
import { sales } from "@/lib/raffle/raffle";
import { count, entries, short, usdc } from "@/lib/site/format";
import { useWallet } from "@/lib/wallet/useWallet";
import { Verified } from "./Artwork";

const numbers = (first: bigint, last: bigint) => (first === last ? `Entry ${first}` : `Entries ${first} to ${last}`);

/** Everything a visitor needs to check a raffle for themselves. All of it is worked out here, from the purchases. */
export function CheckRaffle({ item, purchases, onOpen }: { item: RaffleItem; purchases: Purchase[] | null; onOpen: () => void }) {
  const { raffle, nft } = item;
  const { address } = useWallet();
  const won = winningEntry(raffle);
  const contract = network.deployment && explorerLink("address", network.deployment.raffle);
  const history = explorerNft(raffle.nft, raffle.tokenId);
  const held = purchases && holdings(purchases);
  const problems = purchases && bookProblems(raffle, purchases);

  return (
    <details className="panel" onToggle={event => event.currentTarget.open && onOpen()}>
      <summary>Check this raffle</summary>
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
              Every entry was paid for. Nobody can add entries for free, leave, or pass theirs on. That includes LABx.{" "}
              {contract && (
                <a className="link" href={contract} target="_blank" rel="noreferrer">
                  See the contract
                </a>
              )}
            </span>
          </li>
        </ul>
        {!held || !problems ? (
          <p className="waiting" role="status">
            Reading every purchase
          </p>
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
              <div className="stack" style={{ gap: "0.4rem" }}>
                <h3>How the winner was picked</h3>
                <p className="small" style={{ overflowWrap: "anywhere" }}>
                  Chainlink&apos;s number was {raffle.randomWord!.toString()}. Divided by the {entries(raffle.totalEntries)}, it leaves{" "}
                  {(won - 1n).toString()}. Counting from one, that is entry {won.toString()}, which belongs to {short(raffle.winner)}.
                </p>
              </div>
            )}
            {held.length > 0 && (
              <div className="stack" style={{ gap: "0.5rem" }}>
                <h3 id="entrants">Who holds which entries</h3>
                <ol className="entrants" aria-labelledby="entrants" tabIndex={0}>
                  {held.map(({ buyer, first, last, packageId, quantity }) => (
                    <li key={first.toString()} data-won={won !== null && first <= won && won <= last}>
                      <span title={buyer}>{buyer === address ? "You" : short(buyer)}</span>
                      <span>{numbers(first, last)}</span>
                      <span className="soft">
                        {quantity} × {raffle.packages[packageId]?.tier}
                      </span>
                      <span className="soft">{won !== null && first <= won && won <= last ? `Entry ${won} won` : ""}</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </>
        )}
      </div>
    </details>
  );
}
