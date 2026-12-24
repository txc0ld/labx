"use client";

import Link from "next/link";
import type { RaffleItem } from "@/lib/raffle/api";
import type { Deployment } from "@/lib/raffle/contract";
import { goesAhead, sales, sellerShare, standing } from "@/lib/raffle/raffle";
import type { Position } from "@/lib/raffle/read";
import { entries, usdc } from "@/lib/site/format";
import { useChainTime, useLive } from "@/lib/site/live";
import { useWallet } from "@/lib/wallet/useWallet";
import { NotYet } from "./NotYet";
import { Artwork } from "./raffle/Artwork";
import { Ends, result } from "./raffle/Status";
import { WaitingMoney } from "./raffle/Waiting";
import { Connect } from "./WalletButton";

/** What a raffle comes to for the one who looks at it: how much, and where that is. */
type Share = { much: string | null; where: string };

/** The raffles a wallet has entered and the ones it sells. */
export function MyRaffles({ deployment }: { deployment: Deployment }) {
  const { status, address } = useWallet();
  const raffles = useLive("GET /api/raffles", address && "/api/raffles", { seconds: 12 });
  const account = useLive("GET /api/accounts/[address]", address && `/api/accounts/${address}`, { seconds: 12 });
  const now = useChainTime(raffles.snapshot?.now ?? 0);

  if (status !== "connected") {
    return (
      <section className="panel">
        <h2>{status === "starting" ? "Looking for your wallet" : "Connect your wallet to see your raffles"}</h2>
        <div>
          <Connect />
        </div>
      </section>
    );
  }
  if (!raffles.snapshot || !account.snapshot) {
    return (
      <div className="panel">
        <NotYet what="your raffles" at={raffles.at === "failing" || account.at === "failing" ? "failing" : "loading"} />
      </div>
    );
  }
  const { funds, positions } = account.snapshot.data;
  /** Money that has left a raffle. Whether it reached the wallet is another question, which only what is waiting above answers. */
  const paidOut = (where: string) => (funds.owed > 0n ? "See above" : where);
  const bought = ({ paid, entries: held }: Position): Share => ({
    much: entries(held),
    where: paid > 0n ? `${usdc(paid)} USDC` : paidOut("Refunded")
  });
  const sold = ({ raffle }: RaffleItem): Share => {
    const stands = standing(raffle, now);
    const much = `${usdc(sellerShare(sales(raffle), raffle.feeBps))} USDC`;
    switch (stands.is) {
      case "selling":
        return { much, where: goesAhead(raffle) ? "Yours when it ends" : `${raffle.entrants} of ${raffle.minEntrants} entrants` };
      case "drawing":
        return { much, where: "Not paid out yet" };
      case "won":
        return { much, where: stands.delivered ? paidOut("Paid out") : "Not paid out yet" };
      case "called-off":
        return { much: null, where: raffle.nftHeld ? "NFT on its way back" : "NFT returned" };
    }
  };

  const row = (item: RaffleItem, { much, where }: Share) => {
    const { raffle, nft } = item;
    const stands = standing(raffle, now);
    return (
      <li key={raffle.id.toString()}>
        <Artwork nft={nft} />
        <div>
          <h3>
            <Link className="link" href={`/raffle/${raffle.id}`}>
              {nft.name}
            </Link>
          </h3>
          <p className="small soft">{stands.is === "selling" ? <Ends raffle={raffle} now={now} /> : result(stands, address)}</p>
        </div>
        <div className="end small numbers">
          {much && <strong>{much}</strong>}
          <span className="soft">{where}</span>
        </div>
      </li>
    );
  };
  const all = raffles.snapshot.data.raffles;
  const entered = all.flatMap(item => {
    const mine = positions.find(({ id }) => id === item.raffle.id);
    return mine ? [row(item, bought(mine.position))] : [];
  });
  const selling = all.filter(({ raffle }) => raffle.seller === address).map(item => row(item, sold(item)));

  return (
    <>
      <WaitingMoney owed={funds.owed} account={address} deployment={deployment} onDone={() => void account.refresh()} />
      <section className="panel" aria-labelledby="entered">
        <h2 id="entered">Entered</h2>
        {entered.length > 0 ? (
          <ul className="list">{entered}</ul>
        ) : (
          <p>
            You haven&apos;t entered a raffle yet.{" "}
            <Link className="link" href="/">
              See open raffles
            </Link>
          </p>
        )}
      </section>
      <section className="panel" aria-labelledby="selling">
        <h2 id="selling">Selling</h2>
        {selling.length > 0 ? (
          <ul className="list">{selling}</ul>
        ) : (
          <p>
            You haven&apos;t listed a raffle yet.{" "}
            <Link className="link" href="/sell">
              Raffle your NFT
            </Link>
          </p>
        )}
      </section>
    </>
  );
}
