import { goesAhead, type Raffle } from "@/lib/raffle/raffle";
import { count } from "@/lib/site/format";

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
