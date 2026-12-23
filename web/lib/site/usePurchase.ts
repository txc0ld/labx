"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { encodeFunctionData, toHex, type Address, type Hex } from "viem";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { ApiError, callApi } from "@/lib/raffle/api";
import { raffleAbi, usdcAbi, type Deployment } from "@/lib/raffle/contract";
import { ORDER_SECONDS, orderHash, paymentTypedData, type Order } from "@/lib/raffle/order";
import type { RafflePackage } from "@/lib/raffle/raffle";
import { problemOf, sendTransaction, signTypedData } from "@/lib/wallet/wallet";
import { dropAttempt, exclusively, keepAttempt, keptAttempt, mostEntries, type Attempt } from "./attempts";
import { until, wentThrough, whatHappened, words } from "./live";

/** Where a purchase is. Every step says what the buyer should know or do. */
export type PurchaseStep = { name: "ready" } | { name: "wallet" | "working"; says: string } | { name: "done"; adds: bigint };

/** What else the buyer can do about a problem. */
export type Offer = "again" | "own-wallet" | "two-steps" | "stop";
export type PurchaseProblem = { says: string; offers: Offer[] };

/** How long to look for a purchase whose answer got lost, before saying that something went wrong. */
const LOOK_SECONDS = 8;
/** A few blocks: how long a purchase that LABx was given can still be on its way, by the chain's time. */
const ON_ITS_WAY_SECONDS = 45;
const SLOW = "This is taking longer than usual. Your purchase is safe, and you won't be charged twice.";
const UNKNOWN =
  "Your wallet's answer didn't arrive. If you confirmed the purchase there, your entries can still show up. Look in your wallet before you buy again.";
const UNREACHABLE = "LABx can't be reached right now. Try again in a moment.";
const UNSETTLED = "It isn't certain yet what became of this purchase. You won't be charged twice. Try again in a minute.";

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

  /** What a buyer holds, allows and has paid with one payment, all at one moment. Null when it cannot be read. */
  const look = useCallback(
    async (who: Address, payment?: Hex) => {
      try {
        const path = `/api/raffles/${id}/entrants/${who}${payment ? `?payment=${payment}` : ""}`;
        const { data, now: time } = await callApi("GET /api/raffles/[id]/entrants/[address]", path);
        return { ...data, entries: mostEntries(id, who, data.entries), time };
      } catch {
        return null;
      }
    },
    [id]
  );

  const finish = useCallback(
    (who: Address, { before, adds }: Attempt) => {
      mostEntries(id, who, before + adds);
      dropAttempt(id, who);
      setProblem(null);
      setStep({ name: "done", adds });
    },
    [id]
  );

  /**
   * Asks the chain what became of a purchase. True when it is over, and said so. Otherwise the chain's time at which it was
   * still open, or null when that cannot be read. Throws when its own transaction failed.
   */
  const settle = useCallback(
    async (who: Address, attempt: Attempt): Promise<true | number | null> => {
      if (attempt.kind === "own" && attempt.hash && (await wentThrough(attempt.hash))) {
        finish(who, attempt);
        return true;
      }
      const order = attempt.kind === "signed" ? attempt.order : null;
      const seen = await look(who, order ? orderHash(order) : undefined);
      if (!seen) return null;
      const arrived = seen.entries >= attempt.before + attempt.adds;
      // Entries can be from another purchase. A signed one is known by its own payment. One from the buyer's wallet is known by
      // its transaction, but the wallet can have replaced that with a faster one, or never have told the page.
      if (arrived && (!order || seen.used)) {
        finish(who, attempt);
        return true;
      }
      if (!order || (!seen.used && seen.time < Number(order.validBefore))) return seen.time;
      dropAttempt(id, who);
      // Entries come in the same moment as the payment. A used payment without them was cancelled with USDC, or the chain has
      // taken back an earlier purchase. Either way this one is closed.
      fail(
        seen.used
          ? "This payment is closed and can't be charged again. Look at your entries before you buy more."
          : "Your last purchase ran out of time. Nothing was charged."
      );
      return true;
    },
    [fail, finish, id, look]
  );

  /** Waits until a purchase is over. False when that takes longer than `seconds`. Throws when its transaction failed. */
  const confirm = useCallback(
    async (who: Address, attempt: Attempt, hash: Hex | null, seconds: number): Promise<boolean> => {
      setStep({ name: "working", says: "Confirming your entries" });
      const over = async () => (await settle(who, attempt)) === true || (hash !== null && (await wentThrough(hash)) && false);
      return (await until(over, seconds)) === true;
    },
    [settle]
  );

  /** Carries on with a purchase that is under way, as often as needed. Only call this inside `exclusively`. */
  const proceed = useCallback(
    async (who: Address, attempt: Attempt): Promise<void> => {
      setProblem(null);
      if (attempt.kind === "own") {
        try {
          if (await confirm(who, attempt, null, attempt.hash ? 180 : 20)) return;
          return fail(attempt.hash ? SLOW : UNKNOWN, "again", "stop");
        } catch (error) {
          dropAttempt(id, who);
          return fail(words(error));
        }
      }
      setStep({ name: "working", says: "Sending your purchase" });
      // Remembered before LABx is asked, because this page may be gone when it answers.
      keepAttempt(id, who, { ...attempt, asked: clock.current });
      try {
        const { order, signature } = attempt;
        const { data } = await callApi("POST /api/raffles/purchase", "/api/raffles/purchase", { order, signature });
        // Without a transaction the payment was used earlier, so its entries can only be moments away.
        if (!(await confirm(who, attempt, data.hash, data.hash ? 180 : 20))) fail(SLOW, "again");
      } catch (error) {
        const unsure = !(error instanceof ApiError) || error.again;
        const { asked } = attempt;
        if (unsure || asked) {
          // It can have gone through all the same, because LABx's answer can get lost, now or the time before.
          setStep({ name: "working", says: "Checking what became of it" });
          let open: number | null = null;
          const over = await until(
            async () => {
              const found = await settle(who, attempt);
              if (found !== true) open = found;
              return found === true || (!unsure && open !== null && open >= asked! + ON_ITS_WAY_SECONDS && "open");
            },
            unsure ? LOOK_SECONDS : 2 * ON_ITS_WAY_SECONDS
          );
          if (over === true) return;
          if (unsure) return fail(words(error), "again", "own-wallet");
          // LABx says no, and only a block from long enough after it was asked before makes that certain.
          if (over !== "open") return fail(UNSETTLED, "again");
        }
        // LABx has asked USDC, and this purchase was not paid.
        dropAttempt(id, who);
        fail(error.message, ...(/signature/.test(error.message) ? (["two-steps"] as const) : []));
      }
    },
    [confirm, fail, id, settle]
  );

  const pickUp = useCallback(
    async (who: Address, attempt: Attempt) => {
      if (attempt.kind === "own" || (await settle(who, attempt)) !== true) await proceed(who, attempt);
    },
    [proceed, settle]
  );

  /** Takes up the purchase that is under way, after whoever is busy with it now. */
  const carryOn = useCallback(
    async (who: Address, known: Attempt | null) => {
      setProblem(null);
      setStep({ name: "working", says: "Sending your purchase" });
      await exclusively(id, who, true, async () => {
        const attempt = keptAttempt(id, who);
        if (attempt) return pickUp(who, attempt);
        // Another tab has dealt with it, and has said so if it failed.
        if (!known || (await settle(who, known).catch(() => null)) !== true) setStep({ name: "ready" });
      });
    },
    [id, pickUp, settle]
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
  async function begin(run: (who: Address, held: { entries: bigint; allowance: bigint }) => Promise<void>) {
    if (!buyer) return;
    setProblem(null);
    setStep({ name: "wallet", says: "Confirm in your wallet" });
    const started = await exclusively(id, buyer, false, async () => {
      const earlier = keptAttempt(id, buyer);
      if (earlier) return pickUp(buyer, earlier);
      const held = await look(buyer);
      if (!held) return fail(UNREACHABLE);
      await run(buyer, held);
    });
    if (!started) fail("You're already buying from this raffle in another tab. Finish there first.");
  }

  /** One signature. */
  const buy = (offer: RafflePackage, quantity: number) =>
    begin(async (who, held) => {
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
        const { kind, message } = problemOf(error);
        if (kind === "no" || kind === "not-ready") return fail(`${message} Nothing was sent.`);
        return fail("Your wallet couldn't sign the payment. Nothing was sent.", "two-steps");
      }
      await proceed(who, { kind: "signed", order, signature, before: held.entries, adds: BigInt(offer.entries) * BigInt(quantity) });
    });

  /** For wallets that cannot sign a payment: allow the exact price, then buy. Takes a little ETH. */
  const buyInTwoSteps = (offer: RafflePackage, quantity: number) =>
    begin(async (who, held) => {
      const cost = offer.price * BigInt(quantity);
      let paying = false;
      try {
        if (held.allowance < cost) {
          setStep({ name: "wallet", says: "Step 1 of 2: allow the exact price in your wallet" });
          const data = encodeFunctionData({ abi: usdcAbi, functionName: "approve", args: [deployment.raffle, cost] });
          const approval = await sendTransaction(who, { to: deployment.usdc, data });
          setStep({ name: "working", says: "Step 1 of 2: waiting for the network" });
          const allowed = await until(() => wentThrough(approval), 180);
          if (!allowed) return fail("The first step is still on its way. Nothing was charged. Try again in a minute.", "two-steps");
        }
        setStep({ name: "wallet", says: "Step 2 of 2: confirm the purchase in your wallet" });
        const args = [id, BigInt(offer.id), quantity, RULES_HASH] as const;
        const attempt: Attempt = { kind: "own", hash: null, before: held.entries, adds: BigInt(offer.entries) * BigInt(quantity) };
        // Remembered before the wallet is asked, because this page may be gone when it answers.
        keepAttempt(id, who, attempt);
        paying = true;
        const data = encodeFunctionData({ abi: raffleAbi, functionName: "buy", args });
        const sent: Attempt = { ...attempt, hash: await sendTransaction(who, { to: deployment.raffle, data }) };
        keepAttempt(id, who, sent);
        await proceed(who, sent);
      } catch (error) {
        // Only the second step costs anything.
        if (paying && problemOf(error).kind === "unclear") return fail(UNKNOWN, "again", "stop");
        dropAttempt(id, who);
        fail(whatHappened(error, "Nothing was charged.", "Nothing was charged."), "two-steps");
      }
    });

  /** The same signed purchase, sent by the buyer because LABx cannot be reached. It still only counts once. */
  async function sendItMyself() {
    if (!buyer) return;
    setProblem(null);
    await exclusively(id, buyer, true, async () => {
      const attempt = keptAttempt(id, buyer);
      if (attempt?.kind !== "signed") return setStep({ name: "ready" });
      if ((await settle(buyer, attempt)) === true) return;
      setStep({ name: "wallet", says: "Confirm in your wallet" });
      try {
        const data = encodeFunctionData({ abi: raffleAbi, functionName: "buyFor", args: [attempt.order, attempt.signature] });
        const hash = await sendTransaction(buyer, { to: deployment.raffle, data });
        if (!(await confirm(buyer, attempt, hash, 180))) fail(SLOW, "again");
      } catch (error) {
        const maybe = "If you confirmed it there, your entries can still show up.";
        fail(whatHappened(error, "Nothing was sent.", maybe), "again", "own-wallet");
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
    /** The buyer did not confirm a transaction or cancelled it in their wallet, which the chain never shows. */
    stop() {
      if (buyer) dropAttempt(id, buyer);
      setProblem(null);
    },
    more: () => setStep({ name: "ready" })
  };
}
