"use client";

import Link from "next/link";
import type { Api } from "@/lib/raffle/api";
import { count } from "@/lib/site/format";
import { useChainTime, useLive, type Snapshot } from "@/lib/site/live";
import { onSale, RaffleCard } from "./RaffleCard";

/** Every raffle: the ones on sale first, the soonest to end on top, then the finished ones. */
export function Raffles({ initial }: { initial?: Snapshot<Api["GET /api/raffles"]["data"]> }) {
  const { snapshot, failed } = useLive("GET /api/raffles", "/api/raffles", { initial, seconds: 12 });
  const now = useChainTime(snapshot?.now ?? 0);

  if (!snapshot) {
    return (
      <div className="panel" role="status">
        {failed ? <p>The raffles can&apos;t be loaded right now. Trying again.</p> : <p className="waiting">Loading raffles</p>}
      </div>
    );
  }
  const { raffles, paused } = snapshot.data;
  const selling = raffles.filter(({ raffle }) => onSale(raffle, now)).sort((a, b) => a.raffle.endsAt - b.raffle.endsAt);
  const past = raffles.filter(({ raffle }) => !onSale(raffle, now));

  return (
    <>
      {paused && <p className="notice">LABx has paused buying and listing for now. Raffles that end are still drawn or refunded.</p>}
      <section className="stack" aria-labelledby="open-raffles">
        <div className="row apart">
          <h2 id="open-raffles">Open raffles</h2>
          {selling.length > 0 && <p className="soft numbers">{count(selling.length, "raffle")}</p>}
        </div>
        {selling.length > 0 ? (
          <ul className="cards">
            {selling.map(item => (
              <RaffleCard key={item.raffle.id.toString()} item={item} now={now} />
            ))}
          </ul>
        ) : (
          <div className="panel">
            <p>No raffles are open right now.</p>
            <div>
              <Link className="btn lime" href="/sell">
                Raffle your NFT
              </Link>
            </div>
          </div>
        )}
      </section>
      {past.length > 0 && (
        <section className="stack" aria-labelledby="past-raffles">
          <h2 id="past-raffles">Past raffles</h2>
          <ul className="cards">
            {past.map(item => (
              <RaffleCard key={item.raffle.id.toString()} item={item} now={now} />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
