"use client";

import { useCallback, useMemo, useState } from "react";
import type { Address } from "viem";
import type { Api } from "@/lib/raffle/api";
import { holdings } from "@/lib/raffle/books";
import type { Deployment } from "@/lib/raffle/contract";
import { standing } from "@/lib/raffle/raffle";
import { entries, short } from "@/lib/site/format";
import { useChainTime, useLive, type Snapshot } from "@/lib/site/live";
import { useWallet } from "@/lib/wallet/useWallet";
import { NotYet } from "../NotYet";
import { Artwork, Verified } from "./Artwork";
import { BuyPanel } from "./BuyPanel";
import { CheckRaffle } from "./CheckRaffle";
import { Lines } from "./Lines";
import { Outcome } from "./Outcome";
import { Progress } from "./Progress";
import { SellerPanel } from "./SellerPanel";
import { Ends } from "./Status";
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
  const { at, snapshot, refresh } = useLive("GET /api/raffles/[id]", `/api/raffles/${id}`, { initial, seconds: 6 });
  const account = useLive("GET /api/accounts/[address]", address && `/api/accounts/${address}`, { seconds: 10 });
  const now = useChainTime(snapshot?.now ?? 0);

  const refreshAccount = account.refresh;
  const readRaffle = useCallback(async () => (await refresh())?.data.raffle ?? null, [refresh]);

  const funds = account.snapshot?.data.funds ?? null;
  const position = account.snapshot?.data.positions.find(entry => entry.id === BigInt(id))?.position ?? null;
  const purchaseCount = snapshot?.data.raffle.purchaseCount ?? 0;
  const purchases = useLive("GET /api/raffles/[id]/purchases", `/api/raffles/${id}/purchases`, {
    seconds: 10,
    enough: data => data.purchases.length >= purchaseCount
  });
  const list = purchases.snapshot?.data.purchases ?? null;
  const mine = useMemo(() => holdings(list ?? []).filter(({ buyer }) => buyer === address), [list, address]);
  const listed = mine.reduce((sum, { first, last }) => sum + last - first + 1n, 0n);
  /** What each account's purchases on this page have shown. */
  const [bought, setBought] = useState<Record<Address, bigint>>({});
  /** The entries this visitor has. Nobody ever has fewer than before, so of several answers the one with the most is the newest. */
  const held = [listed, position?.entries ?? 0n, (address && bought[address]) ?? 0n].reduce((a, b) => (a > b ? a : b));
  /** Until the list has all of them, it is from before the last one. */
  const behind = listed < held;

  if (at !== "ready") {
    return (
      <div className="narrow">
        <div className="panel">
          <NotYet what="the raffle" at={at} />
        </div>
      </div>
    );
  }
  const item = snapshot.data;
  const { raffle, nft } = item;
  const stands = standing(raffle, now);
  const selling = stands.is === "selling";
  const isSeller = address === raffle.seller;

  return (
    <article className="raffle device">
      <div className="raffle-stage">
        <Artwork nft={nft} eager />
        <Lines raffle={raffle} purchases={list} me={address} />
        <Progress raffle={raffle} />
      </div>
      <div className="raffle-body">
        <header className="raffle-head">
          <p className="row small">
            <span className="soft">{nft.collection}</span>
            <Verified nft={nft} />
          </p>
          <h1>{nft.name}</h1>
          {selling && (
            <p className="lit soft numbers">
              <span>
                <Ends raffle={raffle} now={now} exact />
              </span>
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
            {!behind && mine.length <= 3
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
            onRest={purchase => {
              if (purchase) setBought(all => ({ ...all, [purchase.buyer]: purchase.has }));
              void refresh();
              void refreshAccount();
              void purchases.refresh();
            }}
          />
        )}
        {stands.is !== "selling" ? (
          <Outcome raffle={raffle} stands={stands} picture={nft.image} held={held} position={position} owed={funds?.owed ?? null} />
        ) : (
          isSeller && <SellerPanel raffle={raffle} deployment={deployment} now={now} readRaffle={readRaffle} />
        )}
      </div>
      <div className="raffle-more">
        <CheckRaffle item={item} purchases={behind ? null : list} reading={list && behind ? "loading" : purchases.at} />
        <p className="small soft">
          Raffle {id}, sold by {short(raffle.seller)}. LABx keeps {raffle.feeBps / 100}% of its sales. Its terms can&apos;t change.
        </p>
      </div>
    </article>
  );
}

function Share({ name, id }: { name: string; id: string }) {
  const [says, setSays] = useState("Share the link");
  async function share() {
    const url = `${window.location.origin}/raffle/${id}`;
    if (navigator.share) return navigator.share({ title: `Win ${name}`, url }).catch(() => {});
    // Browsers can refuse this. The page's own address leads here just as well.
    const copy = async () => navigator.clipboard.writeText(url);
    await copy().then(
      () => setSays("Link copied"),
      () => setSays("Copy this page's address instead")
    );
  }
  return (
    <section className="panel" aria-live="polite">
      <h2>Your raffle is live.</h2>
      <p>Anyone can enter now. Send the link to people who&apos;d love to win it.</p>
      <div>
        <button type="button" className="btn" onClick={() => void share()}>
          {says}
        </button>
      </div>
    </section>
  );
}
