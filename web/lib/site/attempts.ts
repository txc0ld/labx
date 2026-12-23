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
} & (
  | { kind: "signed"; order: Order; signature: Hex }
  /** Sent from the buyer's own wallet. No hash yet means the wallet had been asked and had not answered. */
  | { kind: "own"; hash: Hex | null }
);

const keyOf = (id: bigint, buyer: Address) => `labx.purchase.${network.deployment?.raffle}.${id}.${buyer}`;

export function keepAttempt(id: bigint, buyer: Address, attempt: Attempt): void {
  try {
    localStorage.setItem(keyOf(id, buyer), stringify(attempt));
  } catch {
    // A browser that stores nothing forgets the purchase on a reload. The chain does not.
  }
}

export function keptAttempt(id: bigint, buyer: Address): Attempt | null {
  try {
    const text = localStorage.getItem(keyOf(id, buyer));
    return text ? parse<Attempt>(text) : null;
  } catch {
    return null;
  }
}

export function dropAttempt(id: bigint, buyer: Address): void {
  try {
    localStorage.removeItem(keyOf(id, buyer));
  } catch {
    // Then there was nothing to remove.
  }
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
