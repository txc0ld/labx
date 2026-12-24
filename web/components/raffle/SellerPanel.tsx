"use client";

import { useState } from "react";
import { encodeFunctionData } from "viem";
import { raffleAbi, type Deployment } from "@/lib/raffle/contract";
import { goesAhead, sales, sellerCanCancel, sellerCanGoAhead, sellerShare, type Raffle } from "@/lib/raffle/raffle";
import { count, usdc } from "@/lib/site/format";
import { until, wentThrough, whatHappened } from "@/lib/site/live";
import { sendTransaction } from "@/lib/wallet/wallet";
import { Go } from "../Go";
import { LocalTime } from "./Progress";

/** What a seller sees of their own raffle while it sells: where it stands and what they can do. */
export function SellerPanel({
  raffle,
  deployment,
  now,
  readRaffle
}: {
  raffle: Raffle;
  deployment: Deployment;
  now: number;
  /** The raffle, freshly read. */
  readRaffle: () => Promise<Raffle | null>;
}) {
  const [busy, setBusy] = useState<{ call: "goAhead" | "cancel"; says: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const sold = sales(raffle);
  const share = sellerShare(sold, raffle.feeBps);
  const met = goesAhead(raffle);
  const people = count(raffle.entrants, "entrant");

  async function act(call: "goAhead" | "cancel") {
    if (busy) return;
    setProblem(null);
    setBusy({ call, says: "Confirm in your wallet" });
    try {
      const data = encodeFunctionData({ abi: raffleAbi, functionName: call, args: [raffle.id] });
      const hash = await sendTransaction(raffle.seller, { to: deployment.raffle, data });
      setBusy({ call, says: "Waiting for the network" });
      const changed = await until(async () => {
        const next = await readRaffle();
        if (next && (next.phase !== raffle.phase || next.endsAt !== raffle.endsAt || next.minimumWaived !== raffle.minimumWaived))
          return true;
        await wentThrough(hash);
        return false;
      }, 180);
      if (!changed) setProblem("This is taking longer than usual. Reload the page in a minute.");
    } catch (error) {
      setProblem(whatHappened(error, "Nothing changed.", "Look at this page again in a minute to see whether it went through."));
    } finally {
      setBusy(null);
    }
  }

  const asked = (call: "goAhead" | "cancel") => ({
    // The one that was pressed keeps the keyboard's focus.
    "aria-busy": busy?.call === call,
    disabled: busy !== null && busy.call !== call,
    onClick: () => void act(call)
  });

  return (
    <section className="panel">
      <h2>Your raffle</h2>
      <dl className="facts">
        <div>
          <dt>Sold so far</dt>
          <dd>{usdc(sold)} USDC</dd>
        </div>
        <div>
          <dt>You&apos;d receive after LABx&apos;s {raffle.feeBps / 100}%</dt>
          <dd>{usdc(share)} USDC</dd>
        </div>
        <div>
          <dt>Packages left</dt>
          <dd>{raffle.packagesLeft.toLocaleString("en-US")}</dd>
        </div>
      </dl>

      {!met && !raffle.openEnded && (
        <p>
          It ends on <LocalTime at={raffle.endsAt} />. If fewer than {raffle.minEntrants.toLocaleString("en-US")} people are in by then and
          you do nothing, everyone is refunded and you get your NFT back.
        </p>
      )}
      {met && !raffle.openEnded && <p>Nothing left to do. When it ends, a winner is picked and you&apos;re paid without doing anything.</p>}

      {sellerCanGoAhead(raffle, now) && (
        <div className="stack" style={{ gap: "0.6rem" }}>
          <Go {...asked("goAhead")}>
            {busy?.call === "goAhead"
              ? busy.says
              : met
                ? "End and pick a winner"
                : raffle.openEnded
                  ? `End now with ${people}`
                  : `Go ahead with ${people}`}
          </Go>
          <p className="small soft">
            {met || raffle.openEnded
              ? `Sales stop at once and a winner is picked. You receive ${usdc(share)} USDC.`
              : "It keeps selling until its end date. A winner is then picked, however many people are in. You can't cancel after this."}
          </p>
        </div>
      )}
      {sellerCanCancel(raffle, now) && (
        <div className="stack" style={{ gap: "0.6rem" }}>
          <div>
            <button type="button" className="btn" {...asked("cancel")}>
              {busy?.call === "cancel" ? busy.says : "Cancel raffle"}
            </button>
          </div>
          <p className="small soft">
            Everyone is refunded in full and your NFT comes back to you. You can do this until the minimum is met.
          </p>
        </div>
      )}
      <div aria-live="polite">{problem && <p className="notice">{problem}</p>}</div>
    </section>
  );
}
