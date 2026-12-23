"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { encodeFunctionData, toHex, type Address, type Hex } from "viem";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { ApiError, callApi } from "@/lib/raffle/api";
import { raffleAbi, usdcAbi, type Deployment } from "@/lib/raffle/contract";
import { paymentTypedData, type Order } from "@/lib/raffle/order";
import type { RafflePackage } from "@/lib/raffle/raffle";
import { nothingSent, saidNo, sendTransaction, signTypedData } from "@/lib/wallet/wallet";
import { dropAttempt, exclusively, keepAttempt, keptAttempt, type Attempt } from "./attempts";
import { until, wentThrough } from "./live";

/** Where a purchase is. Every step says what the buyer should know or do. */
export type PurchaseStep = { name: "ready" } | { name: "wallet" | "working"; says: string } | { name: "done"; adds: bigint };

/** What else the buyer can do about a problem. */
export type Offer = "again" | "own-wallet" | "two-steps" | "stop";
export type PurchaseProblem = { says: string; offers: Offer[] };

/** Long enough to find the phone, short enough that a forgotten purchase does not turn up later. */
const ORDER_SECONDS = 15 * 60;
/** How long to look for a purchase whose answer got lost, before saying that something went wrong. */
const LOOK_SECONDS = 8;
const SLOW = "This is taking longer than usual. Your purchase is safe, and you won't be charged twice.";
const UNREACHABLE = "LABx can't be reached right now. Try again in a moment.";

const words = (error: unknown) => (error instanceof Error && error.message.length < 200 ? error.message : "That didn't work. Try again.");

/**
 * Buys packages for one buyer in one raffle. The usual way is one signature, which LABx sends for them.
 *
 * Nobody pays twice: only one purchase runs at a time across all tabs, each is remembered before anything is sent, and it is
 * only over when the chain shows its entries or shows that it failed. Everything is checked for the buyer who started it,
 * whichever account the wallet has turned to since. Give the component a key of the buyer's address.
 */
export function usePurchase({ deployment, id, buyer, now }: { deployment: Deployment; id: bigint; buyer: Address | null; now: number }) {
  const [step, setStep] = useState<PurchaseStep>({ name: "ready" });
  const [problem, setProblem] = useState<PurchaseProblem | null>(null);
  const clock = useRef(now);
  clock.current = now;

  const fail = useCallback((says: string, ...offers: Offer[]) => {
    setProblem({ says, offers });
    setStep({ name: "ready" });
  }, []);

  /** The entries a buyer holds in this raffle now, or null when that cannot be read. */
  const entriesOf = useCallback(
    async (who: Address): Promise<bigint | null> => {
      try {
        const { data } = await callApi("GET /api/accounts/[address]", `/api/accounts/${who}`);
        return data.positions.find(entry => entry.id === id)?.position.entries ?? 0n;
      } catch {
        return null;
      }
    },
    [id]
  );
  const arrived = useCallback(
    async (who: Address, { before, adds }: Attempt) => ((await entriesOf(who)) ?? -1n) >= before + adds,
    [entriesOf]
  );

  const finish = useCallback(
    (who: Address, { adds }: Attempt) => {
      dropAttempt(id, who);
      setProblem(null);
      setStep({ name: "done", adds });
    },
    [id]
  );

  /** Waits until the chain shows the entries. Throws when the transaction failed. */
  const confirm = useCallback(
    async (who: Address, attempt: Attempt, hash: Hex | null, seconds = 180): Promise<boolean> => {
      setStep({ name: "working", says: "Confirming your entries" });
      const seen = await until(async () => (await arrived(who, attempt)) || (hash !== null && (await wentThrough(hash)) && false), seconds);
      return seen === true;
    },
    [arrived]
  );

  /** Carries on with a purchase that is under way, as often as needed. Only call this inside `exclusively`. */
  const proceed = useCallback(
    async (who: Address, attempt: Attempt): Promise<void> => {
      setProblem(null);
      if (attempt.kind === "own") {
        try {
          if (await confirm(who, attempt, attempt.hash, attempt.hash ? 180 : 45)) return finish(who, attempt);
          if (attempt.hash) return fail(SLOW, "again", "stop");
          dropAttempt(id, who);
          return fail("If you confirmed your last purchase in your wallet, it can still arrive. Check your wallet before you buy again.");
        } catch (error) {
          dropAttempt(id, who);
          return fail(words(error));
        }
      }
      setStep({ name: "working", says: "Sending your purchase" });
      try {
        const { order, signature } = attempt;
        const { data } = await callApi("POST /api/raffles/purchase", "/api/raffles/purchase", { order, signature });
        if (await confirm(who, attempt, data.hash)) return finish(who, attempt);
        fail(SLOW, "again");
      } catch (error) {
        // The answer can get lost after the purchase went through, so look for it for a while before saying anything.
        const unsure = !(error instanceof ApiError) || error.again;
        const readable = (await entriesOf(who)) !== null;
        if (unsure && readable) setStep({ name: "working", says: "Checking what became of it" });
        if (await until(() => arrived(who, attempt), unsure && readable ? LOOK_SECONDS : 0)) return finish(who, attempt);
        if (unsure) return fail(words(error), "again", "own-wallet");
        // LABx has asked USDC, and this purchase was not paid.
        dropAttempt(id, who);
        fail(error.message, ...(/signature/.test(error.message) ? (["two-steps"] as const) : []));
      }
    },
    [arrived, confirm, entriesOf, fail, finish, id]
  );

  /** Takes up the purchase that is under way, after whoever is busy with it now. */
  const carryOn = useCallback(
    async (who: Address, known: Attempt | null) => {
      setProblem(null);
      setStep({ name: "working", says: "Sending your purchase" });
      await exclusively(id, who, true, async () => {
        const attempt = keptAttempt(id, who);
        if (attempt) return proceed(who, attempt);
        // Another tab has finished it.
        if (known && (await arrived(who, known))) return finish(who, known);
        setStep({ name: "ready" });
      });
    },
    [arrived, finish, id, proceed]
  );

  // A purchase from before a reload, or one that another tab has just started.
  useEffect(() => {
    if (!buyer) return;
    let busy = false;
    const resume = async () => {
      const found = keptAttempt(id, buyer);
      if (!found || busy) return;
      busy = true;
      await carryOn(buyer, found).finally(() => (busy = false));
    };
    const onStorage = () => void resume();
    void resume();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [buyer, carryOn, id]);

  /** Starts a purchase, unless one is under way in any tab. */
  async function begin(run: (who: Address, before: bigint) => Promise<void>) {
    if (!buyer) return;
    setProblem(null);
    setStep({ name: "wallet", says: "Confirm in your wallet" });
    const started = await exclusively(id, buyer, false, async () => {
      if (keptAttempt(id, buyer)) return proceed(buyer, keptAttempt(id, buyer)!);
      const before = await entriesOf(buyer);
      if (before === null) return fail(UNREACHABLE);
      await run(buyer, before);
    });
    if (!started) fail("You're already buying from this raffle in another tab. Finish there first.");
  }

  /** One signature. */
  const buy = (offer: RafflePackage, quantity: number) =>
    begin(async (who, before) => {
      const order: Order = {
        buyer: who,
        id,
        packageId: BigInt(offer.id),
        quantity,
        terms: RULES_HASH,
        validBefore: BigInt(clock.current + ORDER_SECONDS),
        salt: toHex(crypto.getRandomValues(new Uint8Array(32)))
      };
      let signature: Hex;
      try {
        signature = await signTypedData(who, paymentTypedData(deployment, order, offer.price * BigInt(quantity)));
      } catch (error) {
        if (saidNo(error)) return fail("Cancelled in your wallet. Nothing was sent.");
        return fail("Your wallet couldn't sign the payment. Nothing was sent.", "two-steps");
      }
      const attempt: Attempt = { kind: "signed", order, signature, before, adds: BigInt(offer.entries) * BigInt(quantity) };
      keepAttempt(id, who, attempt);
      await proceed(who, attempt);
    });

  /** For wallets that cannot sign a payment: allow the exact price, then buy. Takes a little ETH. */
  const buyInTwoSteps = (offer: RafflePackage, quantity: number, allowance: bigint) =>
    begin(async (who, before) => {
      const cost = offer.price * BigInt(quantity);
      try {
        if (allowance < cost) {
          setStep({ name: "wallet", says: "Step 1 of 2: allow the exact price in your wallet" });
          const data = encodeFunctionData({ abi: usdcAbi, functionName: "approve", args: [deployment.raffle, cost] });
          const approval = await sendTransaction(who, { to: deployment.usdc, data });
          setStep({ name: "working", says: "Step 1 of 2: waiting for the network" });
          const allowed = await until(() => wentThrough(approval), 180);
          if (!allowed) return fail("The first step is still on its way. Nothing was charged. Try again in a minute.", "two-steps");
        }
        setStep({ name: "wallet", says: "Step 2 of 2: confirm the purchase in your wallet" });
        const args = [id, BigInt(offer.id), quantity, RULES_HASH] as const;
        const attempt: Attempt = { kind: "own", hash: null, before, adds: BigInt(offer.entries) * BigInt(quantity) };
        // Remembered before the wallet is asked, because this page may be gone when it answers.
        keepAttempt(id, who, attempt);
        const data = encodeFunctionData({ abi: raffleAbi, functionName: "buy", args });
        const sent: Attempt = { ...attempt, hash: await sendTransaction(who, { to: deployment.raffle, data }) };
        keepAttempt(id, who, sent);
        await proceed(who, sent);
      } catch (error) {
        if (!nothingSent(error))
          return fail("Your wallet didn't answer. If you confirmed the purchase there, it can still arrive.", "again", "stop");
        dropAttempt(id, who);
        fail(saidNo(error) ? "Cancelled in your wallet. Nothing was charged." : words(error), "two-steps");
      }
    });

  /** The same signed purchase, sent by the buyer because LABx cannot be reached. It still only counts once. */
  async function sendItMyself() {
    if (!buyer) return;
    setProblem(null);
    await exclusively(id, buyer, true, async () => {
      const attempt = keptAttempt(id, buyer);
      if (attempt?.kind !== "signed") return setStep({ name: "ready" });
      setStep({ name: "wallet", says: "Confirm in your wallet" });
      try {
        const data = encodeFunctionData({ abi: raffleAbi, functionName: "buyFor", args: [attempt.order, attempt.signature] });
        const hash = await sendTransaction(buyer, { to: deployment.raffle, data });
        if (await confirm(buyer, attempt, hash)) return finish(buyer, attempt);
        fail(SLOW, "again");
      } catch (error) {
        fail(saidNo(error) ? "Cancelled in your wallet. Nothing was sent." : words(error), "again", "own-wallet");
      }
    });
  }

  return {
    step,
    problem,
    buy,
    buyInTwoSteps,
    sendItMyself,
    again: () => void (buyer && carryOn(buyer, keptAttempt(id, buyer))),
    /** The buyer cancelled a transaction in their wallet, which the chain never shows. */
    stop() {
      if (buyer) dropAttempt(id, buyer);
      setProblem(null);
    },
    more: () => setStep({ name: "ready" })
  };
}
