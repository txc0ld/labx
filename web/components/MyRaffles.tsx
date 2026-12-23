"use client";

import Link from "next/link";
import type { RaffleItem } from "@/lib/raffle/api";
import type { Deployment } from "@/lib/raffle/contract";
import { goesAhead, sales, sellerShare } from "@/lib/raffle/raffle";
import type { Position } from "@/lib/raffle/read";
import { entries, usdc } from "@/lib/site/format";
import { useChainTime, useLive } from "@/lib/site/live";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet } from "@/lib/wallet/wallet";
import { Artwork } from "./raffle/Artwork";
import { Ends } from "./raffle/Progress";
import { onSale, result } from "./raffle/RaffleCard";
import { WaitingMoney } from "./raffle/Waiting";

/** The raffles a wallet has entered and the ones it sells. */
export function MyRaffles({ deployment }: { deployment: Deployment }) {
  const { status, address } = useWallet();
  const raffles = useLive("GET /api/raffles", address && "/api/raffles", { seconds: 12 });
  const account = useLive("GET /api/accounts/[address]", address && `/api/accounts/${address}`, { seconds: 12 });
  const now = useChainTime(raffles.snapshot?.now ?? 0);

  if (status !== "connected" || !address) {
    return (
      <section className="panel">
        <h2>{status === "starting" ? "Looking for your wallet" : "Connect your wallet to see your raffles"}</h2>
        <div>
          <button type="button" className="btn" aria-busy={status === "starting"} onClick={() => chooseWallet()}>
            Connect wallet
          </button>
        </div>
      </section>
    );
  }
  if (!raffles.snapshot || !account.snapshot) {
    return (
      <div className="panel" role="status">
        <p className={raffles.failed || account.failed ? undefined : "waiting"}>
          {raffles.failed || account.failed ? "Your raffles can't be loaded right now. Trying again." : "Loading your raffles"}
        </p>
      </div>
    );
  }
  const all = raffles.snapshot.data.raffles;
  const { funds, positions } = account.snapshot.data;
  const positionOf = new Map(positions.map(({ id, position }) => [id, position]));
  const entered = all.filter(({ raffle }) => positionOf.has(raffle.id));
  const selling = all.filter(({ raffle }) => raffle.seller === address);

  const row = (item: RaffleItem, end: React.ReactNode) => (
    <li key={item.raffle.id.toString()}>
      <Artwork nft={item.nft} />
      <div>
        <h3>
          <Link className="link" href={`/raffle/${item.raffle.id}`}>
            {item.nft.name}
          </Link>
        </h3>
        <p className="small soft">{onSale(item.raffle, now) ? <Ends raffle={item.raffle} now={now} /> : outcome(item, address)}</p>
      </div>
      <div className="end small numbers">{end}</div>
    </li>
  );
  const outcome = ({ raffle }: RaffleItem, me: string) => (raffle.winner === me ? "You won!" : result(raffle, now));
  const paid = ({ paid: amount, entries: held }: Position) => (
    <>
      <strong>{entries(held)}</strong>
      <span className="soft">{amount > 0n ? `${usdc(amount)} USDC` : funds.owed > 0n ? "See above" : "Refunded"}</span>
    </>
  );

  return (
    <>
      <WaitingMoney owed={funds.owed} account={address} deployment={deployment} onDone={() => void account.refresh()} />
      <section className="panel" aria-labelledby="entered">
        <h2 id="entered">Entered</h2>
        {entered.length === 0 ? (
          <p>
            You haven&apos;t entered a raffle yet.{" "}
            <Link className="link" href="/">
              See open raffles
            </Link>
          </p>
        ) : (
          <ul className="list">{entered.map(item => row(item, paid(positionOf.get(item.raffle.id)!)))}</ul>
        )}
      </section>
      <section className="panel" aria-labelledby="selling">
        <h2 id="selling">Selling</h2>
        {selling.length === 0 ? (
          <p>
            You haven&apos;t listed a raffle yet.{" "}
            <Link className="link" href="/sell">
              Raffle your NFT
            </Link>
          </p>
        ) : (
          <ul className="list">
            {selling.map(item => {
              const { raffle } = item;
              const share = sellerShare(sales(raffle), raffle.feeBps);
              return row(
                item,
                raffle.phase === "cancelled" ? (
                  <span className="soft">{raffle.nftHeld ? "NFT on its way back" : "NFT returned"}</span>
                ) : (
                  <>
                    <strong>{usdc(share)} USDC</strong>
                    <span className="soft">
                      {raffle.phase === "settled"
                        ? funds.owed > 0n
                          ? "See above"
                          : "Paid to you"
                        : goesAhead(raffle)
                          ? "Yours when it ends"
                          : `${raffle.entrants} of ${raffle.minEntrants} entrants`}
                    </span>
                  </>
                )
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
