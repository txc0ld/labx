"use client";

import { useCallback, useMemo, useState } from "react";
import type { Api } from "@/lib/raffle/api";
import { holdings } from "@/lib/raffle/books";
import type { Deployment } from "@/lib/raffle/contract";
import { entries, short } from "@/lib/site/format";
import { useChainTime, useLive, type Snapshot } from "@/lib/site/live";
import { useWallet } from "@/lib/wallet/useWallet";
import { Artwork, Verified } from "./Artwork";
import { BuyPanel } from "./BuyPanel";
import { CheckRaffle } from "./CheckRaffle";
import { Outcome } from "./Outcome";
import { Lines } from "./Lines";
import { Ends, Progress } from "./Progress";
import { onSale } from "./RaffleCard";
import { SellerPanel } from "./SellerPanel";
import { WaitingMoney } from "./Waiting";

export function RafflePage({
  id,
  deployment,
  initial,
  isNew
}: {
  id: string;
  deployment: Deployment;
  initial?: Snapshot<Api["GET /api/raffles/[id]"]["data"]>;
  /** The seller has just listed it. */
  isNew: boolean;
}) {
  const { address } = useWallet();
  const { snapshot, refresh } = useLive("GET /api/raffles/[id]", `/api/raffles/${id}`, { initial, seconds: 6 });
  const account = useLive("GET /api/accounts/[address]", address && `/api/accounts/${address}`, { seconds: 10 });
  const now = useChainTime(snapshot?.now ?? 0);

  const refreshAccount = account.refresh;
  const readRaffle = useCallback(async () => (await refresh())?.data.raffle ?? null, [refresh]);

  const funds = account.snapshot?.data.funds ?? null;
  const position = account.snapshot?.data.positions.find(entry => entry.id === BigInt(id))?.position ?? null;
  const held = position?.entries ?? 0n;
  const purchaseCount = snapshot?.data.raffle.purchaseCount ?? 0;
  const purchases = useLive("GET /api/raffles/[id]/purchases", `/api/raffles/${id}/purchases`, {
    seconds: 10,
    enough: data => data.purchases.length >= purchaseCount
  });
  const list = purchases.snapshot?.data.purchases ?? null;
  const mine = useMemo(() => list && holdings(list).filter(({ buyer }) => buyer === address), [list, address]);

  if (!snapshot) {
    return (
      <div className="narrow">
        <div className="panel" role="status">
          <p className="waiting">Loading the raffle</p>
        </div>
      </div>
    );
  }
  const item = snapshot.data;
  const { raffle, nft } = item;
  const selling = onSale(raffle, now);
  const isSeller = address === raffle.seller;

  return (
    <article className="raffle device">
      <div className="raffle-stage">
        <Artwork nft={nft} eager />
        <div className="raffle-reading">
          <p className="status" data-lamp={selling ? "on" : raffle.winner ? "red" : undefined}>
            <Ends raffle={raffle} now={now} />
          </p>
          <Lines raffle={raffle} purchases={list} me={address} />
          <Progress raffle={raffle} />
        </div>
      </div>
      <div className="raffle-body">
        <header className="raffle-head">
          <p className="row small">
            <span className="soft">{nft.collection}</span>
            <Verified nft={nft} />
          </p>
          <h1>{nft.name}</h1>
          {selling && (
            <p className="soft numbers">
              <Ends raffle={raffle} now={now} exact />
            </p>
          )}
        </header>
        {isNew && isSeller && selling && <Share name={nft.name} id={id} />}
        {funds && address && (
          <WaitingMoney owed={funds.owed} account={address} deployment={deployment} onDone={() => void refreshAccount()} />
        )}
        {selling && held > 0n && (
          <p className="notice good">
            You have {entries(held)}
            {mine && mine.length > 0 && mine.length <= 3
              ? `: ${mine.map(({ first, last }) => (first === last ? `number ${first}` : `numbers ${first} to ${last}`)).join(", ")}.`
              : "."}
          </p>
        )}
        {!isSeller && (
          <BuyPanel
            // Another account is another buyer, with a purchase of its own.
            key={address}
            raffle={raffle}
            picture={nft.image}
            deployment={deployment}
            selling={selling}
            paused={item.paused}
            held={held}
            funds={funds}
            now={now}
            onDone={() => {
              void refresh();
              void refreshAccount();
              void purchases.refresh();
            }}
          />
        )}
        {!selling ? (
          <Outcome raffle={raffle} picture={nft.image} position={position} owed={funds?.owed ?? null} now={now} />
        ) : (
          isSeller && <SellerPanel raffle={raffle} deployment={deployment} now={now} readRaffle={readRaffle} />
        )}
      </div>
      <div className="raffle-more">
        <CheckRaffle item={item} purchases={list} />
        <p className="small soft">
          Raffle {id}, sold by {short(raffle.seller)}. LABx keeps {raffle.feeBps / 100}% of its sales. Its terms can&apos;t change.
        </p>
      </div>
    </article>
  );
}

function Share({ name, id }: { name: string; id: string }) {
  const [copied, setCopied] = useState(false);
  async function share() {
    const url = `${window.location.origin}/raffle/${id}`;
    if (navigator.share) {
      await navigator.share({ title: `Win ${name}`, url }).catch(() => {});
      return;
    }
    await navigator.clipboard.writeText(url).then(() => setCopied(true));
  }
  return (
    <section className="panel" aria-live="polite">
      <h2>Your raffle is live.</h2>
      <p>Anyone can enter now. Send the link to people who&apos;d love to win it.</p>
      <div>
        <button type="button" className="btn" onClick={() => void share()}>
          {copied ? "Link copied" : "Share the link"}
        </button>
      </div>
    </section>
  );
}
