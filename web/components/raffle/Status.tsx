"use client";

import { useSyncExternalStore } from "react";
import type { Address } from "viem";
import { canSellOut, standing, type Over, type Raffle } from "@/lib/raffle/raffle";
import { short, timeLeft } from "@/lib/site/format";

/** How a raffle stands, on the small plate by its picture. */
export function Status({ raffle, now }: { raffle: Raffle; now: number }) {
  const { is } = standing(raffle, now);
  const lamp = { selling: "on", drawing: undefined, won: "red", "called-off": undefined }[is];
  const over = { drawing: "Ended", won: "Won", "called-off": "Called off" };
  return (
    <p className="status" data-lamp={lamp}>
      {is === "selling" ? <Ends raffle={raffle} now={now} /> : over[is]}
    </p>
  );
}

/** How a raffle ended, or what it is waiting for, in a few words. */
export function result(raffle: Over, me: Address | null = null): string {
  switch (raffle.is) {
    case "drawing":
      return "Picking the winner";
    case "won":
      return raffle.winner === me ? "You won!" : `Won by ${short(raffle.winner)}`;
    case "called-off":
      if (raffle.refunded) return "Called off and refunded";
      return raffle.tooFew ? "Not enough entrants, refunding everyone" : "Called off, refunds on their way";
  }
}

/** When sales stop, for a raffle that sells. */
export function Ends({ raffle, now, exact = false }: { raffle: Raffle; now: number; exact?: boolean }) {
  if (raffle.openEnded && !exact) return <>No end date</>;
  if (raffle.openEnded) {
    return (
      <>
        No end date. It ends when {canSellOut(raffle) && "it sells out or when "}the seller ends it, on <LocalTime at={raffle.endsAt} /> at
        the latest.
      </>
    );
  }
  return (
    <>
      Ends in {timeLeft(raffle.endsAt - now)}
      {exact && (
        <>
          , <LocalTime at={raffle.endsAt} />
          {canSellOut(raffle) && ", or when it sells out"}
        </>
      )}
    </>
  );
}

const WRITTEN: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" };
/** A page that runs keeps running. */
const never = () => () => {};

/** A moment in the visitor's own time zone. The server does not know that zone, so this appears once the page runs. */
export function LocalTime({ at }: { at: number }) {
  const running = useSyncExternalStore(
    never,
    () => true,
    () => false
  );
  const moment = new Date(at * 1000);
  return <time dateTime={moment.toISOString()}>{running && moment.toLocaleString(undefined, WRITTEN)}</time>;
}
