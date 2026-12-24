"use client";

import Link from "next/link";
import { winningEntry } from "@/lib/raffle/books";
import { explorerNft } from "@/lib/raffle/deployments";
import { goesAhead, nextStep, RECOVERY_DELAY, sales, sellerShare, type Raffle } from "@/lib/raffle/raffle";
import type { Position } from "@/lib/raffle/read";
import { entries, short, usdc } from "@/lib/site/format";
import { useWallet } from "@/lib/wallet/useWallet";
import { Machine } from "../Machine";
import { LocalTime } from "./Progress";

/** What happened to a raffle that has stopped selling, told to whoever is looking. */
export function Outcome({
  raffle,
  picture,
  position,
  owed,
  now
}: {
  raffle: Raffle;
  /** The NFT's, for the window of the machine. */
  picture: string | null;
  position: Position | null;
  /** What USDC refused to deliver to this visitor, from any raffle. Null while that is not known. Read together with `position`. */
  owed: bigint | null;
  now: number;
}) {
  const { address } = useWallet();
  const isSeller = address === raffle.seller;
  const mine = position?.entries ?? 0n;
  const step = nextStep(raffle, now);
  const others = (
    <div>
      <Link className="btn" href="/">
        See open raffles
      </Link>
    </div>
  );

  if (raffle.phase === "cancelled" || step === "cancel") {
    const waiting = raffle.phase !== "cancelled" || (position?.paid ?? 0n) > 0n;
    return (
      <section className="panel" aria-live="polite">
        <h2>Called off</h2>
        <p>
          {raffle.phase === "open" && !goesAhead(raffle) ? "Not enough people entered. " : ""}
          Everyone gets a full refund, and the NFT goes back to the seller.
        </p>
        {mine > 0n && (
          <p className={waiting || owed !== 0n ? "notice" : "notice good"}>
            {waiting
              ? `Your ${usdc(position?.paid ?? 0n)} USDC is on its way back to your wallet.`
              : owed === 0n
                ? "Your money is back in your wallet."
                : owed === null
                  ? "Your refund has been paid out."
                  : "Your refund has been paid out. USDC that couldn't be sent to your wallet is waiting for you above."}
          </p>
        )}
        {isSeller && (
          <p className={raffle.nftHeld ? "notice" : "notice good"}>
            {raffle.nftHeld ? "Your NFT is on its way back to your wallet." : "Your NFT is back in your wallet."}
          </p>
        )}
        {others}
        <Machine picture={picture} />
      </section>
    );
  }

  if (raffle.winner && (raffle.phase === "settled" || raffle.phase === "drawn")) {
    const [won, delivered] = [raffle.winner === address, raffle.phase === "settled"];
    const history = explorerNft(raffle.nft, raffle.tokenId);
    const entry = winningEntry(raffle);
    return (
      <section className={won ? "panel won" : "panel"} aria-live="polite">
        <h2>{won ? "You won!" : isSeller ? "Sold" : `${short(raffle.winner)} won`}</h2>
        {entry !== null && (
          <p className="winning">
            <b>{entry.toLocaleString("en-US")}</b>
            <span>
              <span className="label">Winning entry</span> <span className="display">of {raffle.totalEntries.toLocaleString("en-US")}</span>
            </span>
          </p>
        )}
        {raffle.deliveryFailed && !delivered ? (
          <p>
            The NFT&apos;s collection isn&apos;t letting it move right now. LABx keeps trying. If it still can&apos;t be sent by{" "}
            <LocalTime at={raffle.since + RECOVERY_DELAY} />, everyone gets a full refund instead.
          </p>
        ) : won ? (
          <p>{delivered ? "The NFT is in your wallet." : "The NFT is on its way to your wallet. There's nothing you need to do."}</p>
        ) : isSeller ? (
          <p>
            {short(raffle.winner)} won your NFT. Your share is {usdc(sellerShare(sales(raffle), raffle.feeBps))} USDC.{" "}
            {!delivered
              ? "It's on its way to your wallet."
              : owed
                ? "It has been paid out. USDC that couldn't be sent to your wallet is waiting for you above."
                : "It has been paid out."}
          </p>
        ) : (
          mine > 0n && <p>Not this time. Your {entries(mine)} were in the draw.</p>
        )}
        <div className="row">
          {won && delivered && history && (
            <a className="btn" href={history} target="_blank" rel="noreferrer">
              See your NFT
            </a>
          )}
          <Link className="btn" href="/">
            See open raffles
          </Link>
        </div>
        <Machine picture={picture} />
      </section>
    );
  }

  return (
    <section className="panel" aria-live="polite">
      <h2 className="waiting">Picking the winner</h2>
      <p>Sales have stopped. Chainlink usually answers within a few minutes, and this page shows the winner by itself.</p>
      {mine > 0n && <p className="notice good">You have {entries(mine)} in the draw.</p>}
      <Machine picture={picture} spin />
    </section>
  );
}
