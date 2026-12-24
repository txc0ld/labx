"use client";

import { encodeFunctionData, type Address } from "viem";
import { raffleAbi, type Deployment } from "@/lib/raffle/contract";
import { usdc } from "@/lib/site/format";
import { until, wentThrough, whatHappened } from "@/lib/site/live";
import { useTask } from "@/lib/site/task";
import { Trouble } from "@/lib/trouble";
import { sendTransaction, WalletProblem } from "@/lib/wallet/wallet";

const REFUSED = "That didn't go through. USDC may still refuse this wallet. What is waiting here stays safe.";
const LATER = "Look at this page again in a minute.";

/** Money that USDC refused to deliver, which the contract keeps for its owner. Rare, and only its owner sees this. */
export function WaitingMoney({
  owed,
  account,
  deployment,
  onDone
}: {
  owed: bigint;
  account: Address;
  deployment: Deployment;
  onDone: () => void;
}) {
  const { task, run, busy } = useTask<"collect">();

  const collect = () =>
    run({
      what: "collect",
      says: "Confirm in your wallet",
      async work(say) {
        const data = encodeFunctionData({ abi: raffleAbi, functionName: "withdraw", args: [account] });
        const hash = await sendTransaction(account, { to: deployment.raffle, data });
        say("Waiting for the network");
        const sent = await until(() => wentThrough(hash), 180).catch(() => Promise.reject(new Trouble(REFUSED)));
        if (!sent) throw new Trouble(`This is taking longer than usual. ${LATER}`);
      },
      explain: error => (error instanceof WalletProblem && error.kind === "refused" ? REFUSED : whatHappened(error, "", LATER))
    });

  if (owed === 0n) return null;
  return (
    <section className="panel">
      <h2>{usdc(owed)} USDC is waiting for you</h2>
      <p>
        USDC refused to send it to your wallet before. It&apos;s yours, and it stays here until it can be sent. Your wallet needs a little
        ETH for this.
      </p>
      <div>
        <button type="button" className="btn" aria-busy={busy("collect") !== null} onClick={() => void collect().then(onDone)}>
          {busy("collect") ?? "Send it to my wallet"}
        </button>
      </div>
      {task.at === "problem" && (
        <p className="notice" role="alert">
          {task.says}
        </p>
      )}
    </section>
  );
}
