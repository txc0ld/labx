"use client";

import { useCallback, useState } from "react";
import type { RaffleItem } from "@/lib/raffle/api";
import { holdings } from "@/lib/raffle/books";
import type { Deployment } from "@/lib/raffle/contract";
import { count, entries, short } from "@/lib/site/format";
import { useChainTime, useLive, type Snapshot } from "@/lib/site/live";
import { useWallet } from "@/lib/wallet/useWallet";
import { Artwork, Verified } from "./Artwork";
import { BuyPanel } from "./BuyPanel";
import { CheckRaffle } from "./CheckRaffle";
import { Outcome } from "./Outcome";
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
  initial?: Snapshot<RaffleItem>;
  /** The seller has just listed it. */
  isNew: boolean;
}) {
  const { address } = useWallet();
  const { snapshot, refresh } = useLive("GET /api/raffles/[id]", `/api/raffles/${id}`, { initial, seconds: 6 });
  const account = useLive("GET /api/accounts/[address]", address && `/api/accounts/${address}`, { seconds: 10 });
  const [checking, setChecking] = useState(false);
  const now = useChainTime(snapshot?.now ?? 0);

  const refreshAccount = account.refresh;
  const readEntries = useCallback(async () => {
    const fresh = await refreshAccount();
    return fresh && (fresh.data.positions.find(entry => entry.id === BigInt(id))?.position.entries ?? 0n);
  }, [refreshAccount, id]);
  const readRaffle = useCallback(async () => (await refresh())?.data.raffle ?? null, [refresh]);

  const funds = account.snapshot?.data.funds ?? null;
  const position = account.snapshot?.data.positions.find(entry => entry.id === BigInt(id))?.position ?? null;
  const held = position?.entries ?? 0n;
  // Read with every change, because each purchase adds one.
  const path = checking || held > 0n ? `/api/raffles/${id}/purchases` : null;
  const purchases = useLive("GET /api/raffles/[id]/purchases", path, { seconds: 15 });

  if (!snapshot) {
    return (
      <div className="panel" role="status">
        <p className="waiting">Loading the raffle</p>
      </div>
    );
  }
  const item = snapshot.data;
  const { raffle, nft } = item;
  const selling = onSale(raffle, now);
  const isSeller = address === raffle.seller;
  const list = purchases.snapshot?.data.purchases ?? null;
  const mine = list && holdings(list).filter(({ buyer }) => buyer === address);

  return (
    <article className="raffle" data-ended={!selling}>
      <header className="raffle-head">
        <p className="row small">
          <span className="soft">{nft.collection}</span>
          <Verified nft={nft} />
        </p>
        <h1>{nft.name}</h1>
        {selling && <Progress raffle={raffle} />}
        <p className="numbers">
          <Ends raffle={raffle} now={now} exact />
        </p>
      </header>
      <div className="raffle-art">
        <Artwork nft={nft} eager />
      </div>
      <div className="raffle-body">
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
        {!selling ? (
          <Outcome raffle={raffle} position={position} now={now} />
        ) : isSeller ? (
          <SellerPanel raffle={raffle} deployment={deployment} now={now} readRaffle={readRaffle} />
        ) : (
          <BuyPanel
            raffle={raffle}
            deployment={deployment}
            held={held}
            funds={funds}
            now={now}
            readEntries={readEntries}
            onDone={() => {
              void refresh();
              void refreshAccount();
              void purchases.refresh();
            }}
          />
        )}
        <CheckRaffle item={item} purchases={list} onOpen={() => setChecking(true)} />
        <p className="small soft">
          Raffle {id}, sold by {short(raffle.seller)}. {count(raffle.packages.length, "package")}, listed terms can&apos;t change.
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
        <button type="button" className="btn lime" onClick={() => void share()}>
          {copied ? "Link copied" : "Share the link"}
        </button>
      </div>
    </section>
  );
}
