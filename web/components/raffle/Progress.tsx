"use client";

import { useEffect, useState } from "react";
import { goesAhead, type Raffle } from "@/lib/raffle/raffle";
import { count, timeLeft } from "@/lib/site/format";

/** How close a raffle is to the entrants it needs, as on a battery. */
export function Progress({ raffle }: { raffle: Raffle }) {
  const { entrants, minEntrants, minimumWaived } = raffle;
  const met = goesAhead(raffle);
  const share = met ? 1 : entrants / minEntrants;
  return (
    <div className="meter">
      <p className="meter-value numbers">
        {met ? (
          <>
            <strong>{count(entrants, "entrant")}</strong>{" "}
            <span className="small soft">{minimumWaived ? "The seller goes ahead" : "Minimum reached"}</span>
          </>
        ) : (
          <>
            <strong>
              {entrants.toLocaleString("en-US")} of {minEntrants.toLocaleString("en-US")}
            </strong>{" "}
            <span className="small soft">entrants needed</span>
          </>
        )}
      </p>
      <div className="bar" data-met={met} data-empty={entrants === 0} aria-hidden="true">
        <div style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  );
}

/** A moment in the visitor's own time zone. The server does not know that zone, so this appears once the page runs. */
export function LocalTime({ at }: { at: number }) {
  const [text, setText] = useState("");
  useEffect(() => {
    const options: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" };
    setText(new Date(at * 1000).toLocaleString(undefined, options));
  }, [at]);
  return <time dateTime={new Date(at * 1000).toISOString()}>{text}</time>;
}

/** When sales stop. */
export function Ends({ raffle, now, exact = false }: { raffle: Raffle; now: number; exact?: boolean }) {
  if (raffle.phase !== "open" || now >= raffle.endsAt) return <>Ended</>;
  if (raffle.openEnded) return <>{exact ? "No end date. It ends when it sells out or when the seller ends it." : "No end date"}</>;
  return (
    <>
      Ends in {timeLeft(raffle.endsAt - now)}
      {exact && (
        <>
          , <LocalTime at={raffle.endsAt} />, or when it sells out
        </>
      )}
    </>
  );
}
