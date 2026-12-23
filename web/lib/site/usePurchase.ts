"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { encodeFunctionData, toHex, type Address, type Hex } from "viem";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { ApiError, callApi } from "@/lib/raffle/api";
import { raffleAbi, usdcAbi, type Deployment } from "@/lib/raffle/contract";
import { paymentTypedData, type Order } from "@/lib/raffle/order";
import type { RafflePackage } from "@/lib/raffle/raffle";
import { saidNo, sendTransaction, signTypedData } from "@/lib/wallet/wallet";
import { until, wentThrough } from "./live";
import { dropOrder, keepOrder, keptOrder, type KeptOrder } from "./orders";

/** Where a purchase is. Every step says what the buyer should know or do. */
export type PurchaseStep = { name: "ready" } | { name: "wallet" | "working"; says: string } | { name: "done"; adds: bigint };

export type PurchaseProblem = {
  says: string;
  /** What else the buyer can do about it. */
  offers: ("again" | "own-wallet" | "two-steps")[];
};

/** Long enough to find the phone, short enough that a forgotten purchase does not turn up later. */
const ORDER_SECONDS = 15 * 60;

const words = (error: unknown) => (error instanceof Error && error.message.length < 200 ? error.message : "That didn't work. Try again.");

/**
 * Buys packages. The usual way is one signature, which LABx sends for the buyer. A signed purchase is kept until the chain
 * shows it, so a reload, a second tab or a lost answer carries on with the same one and nobody pays twice.
 */
export function usePurchase({
  deployment,
  id,
  buyer,
  now,
  readEntries
}: {
  deployment: Deployment;
  id: bigint;
  buyer: Address | null;
  /** The chain's time. */
  now: number;
  /** The entries the buyer holds in this raffle now, freshly read. Null when that cannot be read. */
  readEntries: () => Promise<bigint | null>;
}) {
  const [step, setStep] = useState<PurchaseStep>({ name: "ready" });
  const [problem, setProblem] = useState<PurchaseProblem | null>(null);
  const kept = useRef<KeptOrder | null>(null);
  const clock = useRef(now);
  clock.current = now;
  const read = useRef(readEntries);
  read.current = readEntries;

  const forget = useCallback(() => {
    if (kept.current) dropOrder(kept.current.order.id, kept.current.order.buyer);
    kept.current = null;
  }, []);

  const fail = useCallback((says: string, offers: PurchaseProblem["offers"] = []) => {
    setProblem({ says, offers });
    setStep({ name: "ready" });
  }, []);

  /** Waits until the chain shows the entries. Throws when the transaction failed. */
  const confirm = useCallback(async (before: bigint, adds: bigint, hash: Hex | null): Promise<boolean> => {
    setStep({ name: "working", says: "Confirming your entries" });
    const seen = await until(async () => {
      const held = await read.current();
      if (held !== null && held >= before + adds) return true;
      if (hash) await wentThrough(hash);
      return false;
    }, 180);
    if (seen) setStep({ name: "done", adds });
    return seen === true;
  }, []);

  /** Sends the kept purchase, as often as needed. */
  const deliver = useCallback(
    async (order: KeptOrder) => {
      setProblem(null);
      setStep({ name: "working", says: "Sending your purchase" });
      try {
        const { data } = await callApi("POST /api/raffles/purchase", "/api/raffles/purchase", {
          order: order.order,
          signature: order.signature
        });
        if (await confirm(order.before, order.adds, data.hash)) return forget();
        fail("This is taking longer than usual. Your purchase is safe, and nothing is charged twice.", ["again"]);
      } catch (error) {
        // The answer can get lost after the purchase went through, so look before saying anything.
        const held = await read.current();
        if (held !== null && held >= order.before + order.adds) {
          setStep({ name: "done", adds: order.adds });
          return forget();
        }
        if (error instanceof ApiError && error.again) return fail(error.message, ["again", "own-wallet"]);
        forget();
        fail(words(error), /signature/.test(words(error)) ? ["two-steps"] : []);
      }
    },
    [confirm, fail, forget]
  );

  // A purchase from before a reload, or from another tab.
  useEffect(() => {
    if (!buyer) return;
    const resume = () => {
      const found = keptOrder(id, buyer);
      if (!found || kept.current) return;
      kept.current = found;
      if (Number(found.order.validBefore) <= clock.current) {
        // Too old to be collected now. It may have been before.
        void read.current().then(held => {
          if (held !== null && held >= found.before + found.adds) setStep({ name: "done", adds: found.adds });
          else setProblem({ says: "Your last purchase ran out of time. Nothing was charged.", offers: [] });
          forget();
        });
        return;
      }
      void deliver(found);
    };
    resume();
    window.addEventListener("storage", resume);
    return () => window.removeEventListener("storage", resume);
  }, [buyer, id, deliver, forget]);

  /** One signature. */
  async function buy(offer: RafflePackage, quantity: number) {
    if (!buyer || kept.current) return;
    setProblem(null);
    setStep({ name: "wallet", says: "Confirm in your wallet" });
    const before = await readEntries();
    if (before === null) return fail("LABx can't be reached right now. Try again in a moment.");
    const order: Order = {
      buyer,
      id,
      packageId: BigInt(offer.id),
      quantity,
      terms: RULES_HASH,
      validBefore: BigInt(clock.current + ORDER_SECONDS),
      salt: toHex(crypto.getRandomValues(new Uint8Array(32)))
    };
    let signature: Hex;
    try {
      signature = await signTypedData(paymentTypedData(deployment, order, offer.price * BigInt(quantity)));
    } catch (error) {
      if (saidNo(error)) return fail("Cancelled in your wallet. Nothing was sent.");
      return fail("Your wallet couldn't sign the payment.", ["two-steps"]);
    }
    kept.current = { order, signature, before, adds: BigInt(offer.entries) * BigInt(quantity) };
    keepOrder(kept.current);
    await deliver(kept.current);
  }

  /** The same signed purchase, sent by the buyer because LABx cannot be reached. Takes a little ETH. */
  async function sendItMyself() {
    const order = kept.current;
    if (!order) return;
    setProblem(null);
    setStep({ name: "wallet", says: "Confirm in your wallet" });
    try {
      const data = encodeFunctionData({ abi: raffleAbi, functionName: "buyFor", args: [order.order, order.signature] });
      const hash = await sendTransaction({ to: deployment.raffle, data });
      if (await confirm(order.before, order.adds, hash)) return forget();
      fail("This is taking longer than usual. Your purchase is safe, and nothing is charged twice.", ["again"]);
    } catch (error) {
      fail(saidNo(error) ? "Cancelled in your wallet. Nothing was sent." : words(error), ["again", "own-wallet"]);
    }
  }

  /** For wallets that cannot sign a payment: allow the exact price, then buy. Takes a little ETH. */
  async function buyInTwoSteps(offer: RafflePackage, quantity: number, allowance: bigint) {
    if (!buyer) return;
    const cost = offer.price * BigInt(quantity);
    setProblem(null);
    try {
      const before = await readEntries();
      if (before === null) return fail("LABx can't be reached right now. Try again in a moment.", ["two-steps"]);
      if (allowance < cost) {
        setStep({ name: "wallet", says: "Step 1 of 2: allow the exact price in your wallet" });
        const data = encodeFunctionData({ abi: usdcAbi, functionName: "approve", args: [deployment.raffle, cost] });
        const approval = await sendTransaction({ to: deployment.usdc, data });
        setStep({ name: "working", says: "Step 1 of 2: waiting for the network" });
        if (!(await until(() => wentThrough(approval), 180)))
          return fail("The first step is still on its way. Try again in a minute.", ["two-steps"]);
      }
      setStep({ name: "wallet", says: "Step 2 of 2: confirm the purchase in your wallet" });
      const args = [id, BigInt(offer.id), quantity, RULES_HASH] as const;
      const hash = await sendTransaction({
        to: deployment.raffle,
        data: encodeFunctionData({ abi: raffleAbi, functionName: "buy", args })
      });
      if (!(await confirm(before, BigInt(offer.entries) * BigInt(quantity), hash)))
        fail("This is taking longer than usual. Reload the page in a minute to see your entries.");
    } catch (error) {
      fail(saidNo(error) ? "Cancelled in your wallet. Nothing was charged." : words(error), ["two-steps"]);
    }
  }

  return {
    step,
    problem,
    buy,
    buyInTwoSteps,
    sendItMyself,
    again: () => void (kept.current && deliver(kept.current)),
    more: () => setStep({ name: "ready" })
  };
}
