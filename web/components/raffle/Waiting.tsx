"use client";

import { useState } from "react";
import { encodeFunctionData, type Address } from "viem";
import { raffleAbi, type Deployment } from "@/lib/raffle/contract";
import { usdc } from "@/lib/site/format";
import { until, wentThrough, whatHappened } from "@/lib/site/live";
import { sendTransaction, WalletProblem } from "@/lib/wallet/wallet";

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
  const [says, setSays] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  async function collect() {
    setProblem(null);
    setSays("Confirm in your wallet");
    try {
      const data = encodeFunctionData({ abi: raffleAbi, functionName: "withdraw", args: [account] });
      const hash = await sendTransaction(account, { to: deployment.raffle, data });
      setSays("Waiting for the network");
      await until(() => wentThrough(hash), 180);
    } catch (error) {
      const wallet = error instanceof WalletProblem && error.kind !== "refused";
      const refused = "That didn't go through. USDC may still refuse this wallet. What is waiting here stays safe.";
      setProblem(wallet ? whatHappened(error, "", "Look at this page again in a minute.") : refused);
    } finally {
      setSays(null);
      onDone();
    }
  }

  if (owed === 0n) return null;
  return (
    <section className="panel">
      <h2>{usdc(owed)} USDC is waiting for you</h2>
      <p>
        USDC refused to send it to your wallet before. It&apos;s yours, and it stays here until it can be sent. Your wallet needs a little
        ETH for this.
      </p>
      <div>
        <button type="button" className="btn lime" aria-busy={says !== null} disabled={says !== null} onClick={collect}>
          {says ?? "Send it to my wallet"}
        </button>
      </div>
      {problem && (
        <p className="notice" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
