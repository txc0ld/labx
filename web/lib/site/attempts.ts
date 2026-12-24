import type { Address, Hex } from "viem";
import { network } from "@/lib/raffle/deployments";
import { parse, stringify } from "@/lib/raffle/json";
import type { Order } from "@/lib/raffle/order";

/**
 * A purchase that is under way. It is kept in the browser until the chain shows it, so that a reload or another tab carries
 * on with it instead of starting a second one.
 */
export type Attempt = {
  /** The entries the buyer held before it. */
  before: bigint;
  /** The entries it adds. */
  adds: bigint;
} & (SignedAttempt | OwnAttempt);

/** Sent by LABx. Once LABx has been `asked`, it may be on its way, whatever LABx answers. */
type SignedAttempt = { kind: "signed"; order: Order; signature: Hex; asked?: true };
/** Sent from the buyer's own wallet. No hash yet means the wallet had been asked and had not answered. */
type OwnAttempt = { kind: "own"; hash: Hex | null };

/** What the chain shows of a buyer in a raffle, all of it at one moment. */
export type Seen = {
  entries: bigint;
  /** Whether the payment of a signed purchase has been used. */
  used: boolean;
  /** Unix seconds. */
  time: number;
};

/**
 * What became of a purchase.
 * - "in": its entries are there.
 * - "closed": its payment was used, but without giving entries, so it can never be charged again. It was cancelled with USDC,
 *   or the chain has taken back an earlier purchase.
 * - "expired": it was not charged and never will be.
 * - "open": it can still arrive.
 */
export type Fate = "in" | "closed" | "expired" | "open";

export function fateOf(attempt: Attempt, seen: Seen): Fate {
  const arrived = seen.entries >= attempt.before + attempt.adds;
  // One from the buyer's wallet is known by its transaction, but the wallet can have replaced that with a faster one, or never
  // have told the page. Its entries are what counts.
  if (attempt.kind === "own") return arrived ? "in" : "open";
  // Entries can be from another purchase. A signed one is known by its own payment, and they come in the same moment.
  if (seen.used) return arrived ? "in" : "closed";
  return seen.time < Number(attempt.order.validBefore) ? "open" : "expired";
}

const keyOf = (id: bigint, buyer: Address) => `labx.purchase.${network.deployment?.raffle}.${id}.${buyer}`;

/** What this page last knew, for a browser that stops storing while a purchase is under way. */
const known = new Map<string, Attempt | null>();

/**
 * Keeps a purchase, and tells whether it did. A browser can refuse to store anything. Then nothing may be sent, because nobody
 * could tell that purchase from the next one, and the buyer could pay for both.
 */
export function keepAttempt(id: bigint, buyer: Address, attempt: Attempt): boolean {
  const key = keyOf(id, buyer);
  try {
    localStorage.setItem(key, stringify(attempt));
    known.set(key, attempt);
    return true;
  } catch {
    return false;
  }
}

/** Whether this browser can keep a purchase at all. Asked before the wallet is, so that nobody confirms something for nothing. */
export function canKeep(): boolean {
  const key = "labx.room";
  try {
    // A purchase takes about half of this.
    localStorage.setItem(key, "0".repeat(2000));
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function keptAttempt(id: bigint, buyer: Address): Attempt | null {
  const key = keyOf(id, buyer);
  try {
    // Another tab can have changed it, so what is stored comes first.
    const text = localStorage.getItem(key);
    known.set(key, text ? parse<Attempt>(text) : null);
  } catch {
    // Then what this page knows has to do.
  }
  return known.get(key) ?? null;
}

export function dropAttempt(id: bigint, buyer: Address): void {
  const key = keyOf(id, buyer);
  known.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // Then there was nothing to remove.
  }
}

/**
 * The most entries this browser has seen a buyer hold in a raffle. Nobody ever has fewer, so an answer that shows fewer comes
 * from a node that is behind.
 */
export function mostEntries(id: bigint, buyer: Address, seen: bigint): bigint {
  const key = `labx.entries.${network.deployment?.raffle}.${id}.${buyer}`;
  try {
    const most = BigInt(localStorage.getItem(key) ?? 0);
    if (seen <= most) return most;
    localStorage.setItem(key, seen.toString());
  } catch {
    // A browser that stores nothing has to take the answer as it is.
  }
  return seen;
}

/**
 * Runs one purchase at a time for each raffle and buyer, across all of the browser's tabs. Without `wait` it returns false at
 * once when another one is running.
 */
export async function exclusively(id: bigint, buyer: Address, wait: boolean, run: () => Promise<void>): Promise<boolean> {
  if (!navigator.locks) {
    await run();
    return true;
  }
  return navigator.locks.request(keyOf(id, buyer), wait ? {} : { ifAvailable: true }, async lock => {
    if (!lock) return false;
    await run();
    return true;
  });
}
