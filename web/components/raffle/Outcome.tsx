"use client";

import Link from "next/link";
import { winningEntry } from "@/lib/raffle/books";
import { explorerNft } from "@/lib/raffle/deployments";
import { RECOVERY_DELAY, sales, sellerShare, type Over, type Raffle } from "@/lib/raffle/raffle";
import type { Position } from "@/lib/raffle/read";
import { entries, short, usdc } from "@/lib/site/format";
import { useWallet } from "@/lib/wallet/useWallet";
import { Machine } from "../Machine";
import { LocalTime } from "./Status";

const WAITS_ABOVE = "USDC that couldn't be sent to your wallet is waiting for you above.";

/** What happened to a raffle that has stopped selling, told to whoever is looking. */
export function Outcome({
  raffle,
  stands,
  picture,
  held,
  position,
  owed
}: {
  raffle: Raffle;
  stands: Over;
  /** The NFT's, for the window of the machine. */
  picture: string | null;
  /** The entries this visitor has in the raffle. */
  held: bigint;
  /** Their entries and what they paid, as one answer from the chain showed them. */
  position: Position | null;
  /** What USDC refused to deliver to this visitor, from any raffle. Null while that is not known. Read together with `position`. */
  owed: bigint | null;
}) {
  const { address } = useWallet();
  const isSeller = address === raffle.seller;

  if (stands.is === "drawing") {
    return (
      <section className="panel" aria-live="polite">
        <h2 className="waiting">Picking the winner</h2>
        <p>Sales have stopped. Chainlink usually answers within a few minutes, and this page shows the winner by itself.</p>
        {held > 0n && <p className="notice good">You have {entries(held)} in the draw.</p>}
        <Machine picture={picture} state="tumbling" />
      </section>
    );
  }

  if (stands.is === "called-off") {
    const paid = position?.paid ?? 0n;
    const refund = () => {
      if (raffle.phase !== "cancelled" || paid > 0n) return `Your ${usdc(paid)} USDC is on its way back to your wallet.`;
      if (owed === 0n) return "Your money is back in your wallet.";
      return owed === null ? "Your refund has been paid out." : `Your refund has been paid out. ${WAITS_ABOVE}`;
    };
    const back = raffle.phase === "cancelled" && paid === 0n && owed === 0n;
    return (
      <section className="panel" aria-live="polite">
        <h2>Called off</h2>
        <p>{stands.tooFew && "Not enough people entered. "}Everyone gets a full refund, and the NFT goes back to the seller.</p>
        {position && <p className={back ? "notice good" : "notice"}>{refund()}</p>}
        {isSeller && (
          <p className={raffle.nftHeld ? "notice" : "notice good"}>
            {raffle.nftHeld ? "Your NFT is on its way back to your wallet." : "Your NFT is back in your wallet."}
          </p>
        )}
        <div>
          <Link className="btn" href="/">
            See open raffles
          </Link>
        </div>
        <Machine picture={picture} />
      </section>
    );
  }

  const { winner, delivered } = stands;
  const won = winner === address;
  const history = explorerNft(raffle.nft, raffle.tokenId);
  const entry = winningEntry(raffle);
  const story = () => {
    if (raffle.deliveryFailed && !delivered) {
      return (
        <>
          The NFT&apos;s collection isn&apos;t letting it move right now. LABx keeps trying. If it still can&apos;t be sent by{" "}
          <LocalTime at={raffle.since + RECOVERY_DELAY} />, everyone gets a full refund instead.
        </>
      );
    }
    if (won) return delivered ? "The NFT is in your wallet." : "The NFT is on its way to your wallet. There's nothing you need to do.";
    if (isSeller) {
      const share = usdc(sellerShare(sales(raffle), raffle.feeBps));
      const paid = !delivered ? "It's on its way to your wallet." : owed ? `It has been paid out. ${WAITS_ABOVE}` : "It has been paid out.";
      return `${short(winner)} won your NFT. Your share is ${share} USDC. ${paid}`;
    }
    return held > 0n && `Not this time. Your ${entries(held)} were in the draw.`;
  };
  const told = story();
  return (
    <section className="panel" aria-live="polite">
      <h2>{won ? "You won!" : isSeller ? "Sold" : `${short(winner)} won`}</h2>
      {entry !== null && (
        <p className="winning">
          <b>{entry.toLocaleString("en-US")}</b>
          <span>
            <span className="label">Winning entry</span> <span>of {raffle.totalEntries.toLocaleString("en-US")}</span>
          </span>
        </p>
      )}
      {told && <p>{told}</p>}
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
