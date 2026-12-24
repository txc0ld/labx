"use client";

import { encodeFunctionData } from "viem";
import { raffleAbi, type Deployment } from "@/lib/raffle/contract";
import { canSellOut, goesAhead, sales, sellerCanCancel, sellerCanGoAhead, sellerShare, type Raffle } from "@/lib/raffle/raffle";
import { count, usdc } from "@/lib/site/format";
import { untilSeen, whatHappened } from "@/lib/site/live";
import { useTask } from "@/lib/site/task";
import { Trouble } from "@/lib/trouble";
import { sendTransaction } from "@/lib/wallet/wallet";
import { Go } from "../Go";
import { LocalTime } from "./Status";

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
  const { task, run, busy } = useTask<"goAhead" | "cancel">();
  const sold = sales(raffle);
  const share = sellerShare(sold, raffle.feeBps);
  const met = goesAhead(raffle);
  const people = count(raffle.entrants, "entrant");

  const act = (what: "goAhead" | "cancel") =>
    run({
      what,
      says: "Confirm in your wallet",
      async work(say) {
        const data = encodeFunctionData({ abi: raffleAbi, functionName: what, args: [raffle.id] });
        const hash = await sendTransaction(raffle.seller, { to: deployment.raffle, data });
        say("Waiting for the network");
        const changed = async () => {
          const next = await readRaffle();
          return next && (next.phase !== raffle.phase || next.endsAt !== raffle.endsAt || next.minimumWaived !== raffle.minimumWaived);
        };
        if (!(await untilSeen(hash, changed, 180))) throw new Trouble("This is taking longer than usual. Reload the page in a minute.");
      },
      explain: error => whatHappened(error, "Nothing changed.", "Look at this page again in a minute to see whether it went through.")
    });
  const button = (what: "goAhead" | "cancel") => ({
    // The one that was pressed keeps the keyboard's focus.
    "aria-busy": busy(what) !== null,
    disabled: task.at === "busy" && !busy(what),
    onClick: () => void act(what)
  });
  /** What going ahead means for this raffle. */
  const goAhead = () => {
    if (met) return "End and pick a winner";
    return raffle.openEnded ? `End now with ${people}` : `Go ahead with ${people}`;
  };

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
          <dt>{canSellOut(raffle) ? "Packages left" : "Packages sold"}</dt>
          <dd>
            {(canSellOut(raffle) ? raffle.packagesLeft : raffle.packages.reduce((sum, p) => sum + p.sold, 0)).toLocaleString("en-US")}
          </dd>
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
        <div className="stack tight">
          <Go {...button("goAhead")}>{busy("goAhead") ?? goAhead()}</Go>
          <p className="small soft">
            {met || raffle.openEnded
              ? `Sales stop at once and a winner is picked. You receive ${usdc(share)} USDC.`
              : "It keeps selling until its end date. A winner is then picked, however many people are in. You can't cancel after this."}
          </p>
        </div>
      )}
      {sellerCanCancel(raffle, now) && (
        <div className="stack tight">
          <div>
            <button type="button" className="btn" {...button("cancel")}>
              {busy("cancel") ?? "Cancel raffle"}
            </button>
          </div>
          <p className="small soft">
            Everyone is refunded in full and your NFT comes back to you. You can do this until the minimum is met.
          </p>
        </div>
      )}
      <div aria-live="polite">{task.at === "problem" && <p className="notice">{task.says}</p>}</div>
    </section>
  );
}
