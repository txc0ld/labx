"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { encodeFunctionData, toHex, type Address, type Hex } from "viem";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { ApiError, callApi } from "@/lib/raffle/api";
import { raffleAbi, usdcAbi, type Deployment } from "@/lib/raffle/contract";
import { ORDER_SECONDS, orderHash, paymentTypedData, type Order } from "@/lib/raffle/order";
import type { RafflePackage } from "@/lib/raffle/raffle";
import { words } from "@/lib/trouble";
import { problemOf, sendTransaction, signTypedData } from "@/lib/wallet/wallet";
import { canKeep, dropAttempt, exclusively, fateOf, keepAttempt, keptAttempt, mostEntries, type Attempt } from "./attempts";
import { until, wentThrough, whatHappened } from "./live";

/** What a buyer can do when a purchase has stopped. */
export type Offer = "again" | "own-wallet" | "two-steps" | "stop";

/** Where a purchase is, and what its buyer should know or do. It is only ever one of these. */
type PurchaseState =
  { at: "ready" } | { at: "busy"; says: string } | { at: "problem"; says: string; offers: readonly Offer[] } | { at: "done"; adds: bigint };

/** A purchase that went through, with all the entries its buyer then has in the raffle. */
export type Bought = { buyer: Address; has: bigint };

/** How long to look for a purchase whose answer got lost, before saying that something went wrong. */
const LOOK_SECONDS = 8;
const CONFIRM = "Confirm in your wallet";
const CHECKING = "Checking what became of it";
const SLOW = "This is taking longer than usual. Your purchase is safe, and you won't be charged twice.";
const UNKNOWN =
  "Your wallet's answer didn't arrive. If you confirmed the purchase there, your entries can still show up. Look in your wallet before you buy again.";
const UNREACHABLE = "LABx can't be reached right now. Try again in a moment.";
const UNEXPECTED = "That didn't work. Look at your entries before you try again.";
const FORGETFUL =
  "Your browser doesn't let LABx remember a purchase, and that is what keeps you from paying twice. This one was not sent. Allow this site to store data and try again. If you bought here a moment ago, wait for those entries first.";
/** A purchase that ended without entries. */
const OVER = {
  closed: "This payment is closed and can't be charged again. Look at your entries before you buy more.",
  expired: "Your last purchase ran out of time. Nothing was charged."
};

/** LABx says no to a purchase that it may already have sent before. That one can arrive for as long as its payment is valid. */
function stillOpen({ purchase }: ApiError, { validBefore }: Order): string {
  // Without a reason of its own, LABx's words may say that nothing was charged. Nobody can know that yet.
  const reason = purchase?.reason ?? "This purchase wasn't accepted.";
  const until = new Date(Number(validBefore) * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${reason} Your first try may still go through, until ${until} at the latest. You won't be charged twice.`;
}

/**
 * Buys packages for one buyer in one raffle. The usual way is one signature, which LABx sends for them.
 *
 * Nobody pays twice: only one purchase runs at a time across all tabs, each is remembered before anything is sent, and it is
 * only over when the chain shows its entries or shows that it failed. Everything is checked for the buyer who started it,
 * whichever account the wallet has turned to since. Give the component a key of the buyer's address.
 */
export function usePurchase({
  deployment,
  id,
  buyer,
  onRest
}: {
  deployment: Deployment;
  id: bigint;
  buyer: Address | null;
  /** The wait for a purchase is over, however it was taken up. Null unless the purchase went through. */
  onRest: (bought: Bought | null) => void;
}) {
  const [state, setState] = useState<PurchaseState>({ at: "ready" });
  const tell = useRef(onRest);
  useEffect(() => {
    tell.current = onRest;
  });

  const say = useCallback((says: string) => setState({ at: "busy", says }), []);
  const rest = useCallback((where: PurchaseState, bought: Bought | null = null) => {
    setState(where);
    tell.current(bought);
  }, []);
  const fail = useCallback((says: string, ...offers: Offer[]) => rest({ at: "problem", says, offers }), [rest]);

  /** One purchase at a time. Whatever nobody thought of ends in words, too, so that no buyer waits for nothing. */
  const alone = useCallback(
    (who: Address, wait: boolean, run: () => Promise<void>) =>
      exclusively(id, who, wait, run).catch(() => {
        fail(UNEXPECTED, ...(keptAttempt(id, who) ? (["again"] as const) : []));
        return true;
      }),
    [fail, id]
  );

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
      const has = mostEntries(id, who, before + adds);
      dropAttempt(id, who);
      rest({ at: "done", adds }, { buyer: who, has });
    },
    [id, rest]
  );

  /**
   * Asks the chain what became of a purchase. True when it is over, and said so. False when it is still open, or when that
   * cannot be read. Throws when its own transaction failed.
   */
  const settle = useCallback(
    async (who: Address, attempt: Attempt): Promise<boolean> => {
      if (attempt.kind === "own" && attempt.hash && (await wentThrough(attempt.hash))) {
        finish(who, attempt);
        return true;
      }
      const seen = await look(who, attempt.kind === "signed" ? orderHash(attempt.order) : undefined);
      const fate = seen ? fateOf(attempt, seen) : "open";
      if (fate === "open") return false;
      if (fate === "in") finish(who, attempt);
      else {
        dropAttempt(id, who);
        fail(OVER[fate]);
      }
      return true;
    },
    [fail, finish, id, look]
  );

  /** Waits until a purchase is over. False when that takes longer than `seconds`. Throws when its transaction failed. */
  const confirm = useCallback(
    async (who: Address, attempt: Attempt, hash: Hex | null, seconds: number): Promise<boolean> => {
      say("Confirming your entries");
      const over = async () => (await settle(who, attempt)) || (hash !== null && (await wentThrough(hash)) && false);
      return (await until(over, seconds)) === true;
    },
    [say, settle]
  );

  /** Carries on with a purchase that is under way, as often as needed. Only call this inside `alone`. */
  const proceed = useCallback(
    async (who: Address, attempt: Attempt): Promise<void> => {
      if (attempt.kind === "own") {
        try {
          if (await confirm(who, attempt, null, attempt.hash ? 180 : 20)) return;
          return fail(attempt.hash ? SLOW : UNKNOWN, "again", "stop");
        } catch (error) {
          dropAttempt(id, who);
          return fail(words(error));
        }
      }
      say("Sending your purchase");
      // Remembered before LABx is asked, because this page may be gone when it answers.
      if (!attempt.asked && !keepAttempt(id, who, { ...attempt, asked: true })) {
        dropAttempt(id, who);
        return fail(FORGETFUL);
      }
      try {
        const { order, signature } = attempt;
        const { data } = await callApi("POST /api/raffles/purchase", "/api/raffles/purchase", { order, signature });
        // Without a transaction the payment was used earlier, so its entries can only be moments away.
        if (!(await confirm(who, attempt, data.hash, data.hash ? 180 : 20))) fail(SLOW, "again");
      } catch (error) {
        const no = error instanceof ApiError && !error.again ? error : null;
        // LABx never sends what it refuses. A no is certain when it is LABx's first answer, or when it can never change.
        if (no && (no.final || !attempt.asked)) {
          dropAttempt(id, who);
          return fail(no.message, ...(no.purchase?.signature ? (["two-steps"] as const) : []));
        }
        // It can have gone through all the same, because LABx's answer can get lost, now or the time before.
        say(CHECKING);
        if (await until(() => settle(who, attempt), LOOK_SECONDS)) return;
        if (no) fail(stillOpen(no, attempt.order), "again");
        else fail(words(error), "again", "own-wallet");
      }
    },
    [confirm, fail, id, say, settle]
  );

  const pickUp = useCallback(
    async (who: Address, attempt: Attempt) => {
      if (attempt.kind === "own" || !(await settle(who, attempt))) await proceed(who, attempt);
    },
    [proceed, settle]
  );

  /** Takes up the purchase that is under way, after whoever is busy with it now. */
  const carryOn = useCallback(
    async (who: Address, known: Attempt | null) => {
      say("Sending your purchase");
      await alone(who, true, async () => {
        const attempt = keptAttempt(id, who);
        if (attempt) return pickUp(who, attempt);
        // Another tab has dealt with it, and has said so if it failed.
        if (!known || !(await settle(who, known).catch(() => false))) rest({ at: "ready" });
      });
    },
    [alone, id, pickUp, rest, say, settle]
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
  async function begin(run: (who: Address, held: { entries: bigint; allowance: bigint; time: number }) => Promise<void>) {
    if (!buyer) return;
    say(CONFIRM);
    const started = await alone(buyer, false, async () => {
      const earlier = keptAttempt(id, buyer);
      if (earlier) return pickUp(buyer, earlier);
      if (!canKeep()) return fail(FORGETFUL);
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
        // By the chain's clock at this moment. A page that was asleep still shows an old time.
        validBefore: BigInt(held.time + ORDER_SECONDS),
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
          say("Step 1 of 2: allow the exact price in your wallet");
          const data = encodeFunctionData({ abi: usdcAbi, functionName: "approve", args: [deployment.raffle, cost] });
          const approval = await sendTransaction(who, { to: deployment.usdc, data });
          say("Step 1 of 2: waiting for the network");
          const allowed = await until(() => wentThrough(approval), 180);
          if (!allowed) return fail("The first step is still on its way. Nothing was charged. Try again in a minute.", "two-steps");
        }
        say("Step 2 of 2: confirm the purchase in your wallet");
        const args = [id, BigInt(offer.id), quantity, RULES_HASH] as const;
        const attempt: Attempt = { kind: "own", hash: null, before: held.entries, adds: BigInt(offer.entries) * BigInt(quantity) };
        // Remembered before the wallet is asked, because this page may be gone when it answers.
        if (!keepAttempt(id, who, attempt)) return fail(FORGETFUL);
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
    say(CHECKING);
    await alone(buyer, true, async () => {
      const attempt = keptAttempt(id, buyer);
      if (attempt?.kind !== "signed") return rest({ at: "ready" });
      if (await settle(buyer, attempt)) return;
      say(CONFIRM);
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
    state,
    buy,
    buyInTwoSteps,
    sendItMyself,
    again: () => void (buyer && carryOn(buyer, keptAttempt(id, buyer))),
    /** The buyer did not confirm a transaction or cancelled it in their wallet, which the chain never shows. */
    stop() {
      if (buyer) dropAttempt(id, buyer);
      rest({ at: "ready" });
    },
    more: () => rest({ at: "ready" })
  };
}
