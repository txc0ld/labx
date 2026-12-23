import type { Address, Hex } from "viem";
import { network } from "@/lib/raffle/deployments";
import { parse, stringify } from "@/lib/raffle/json";
import type { Order } from "@/lib/raffle/order";

/**
 * A purchase that was signed and not yet seen on the chain. It is kept in the browser until then, so that a reload or a
 * second tab carries on with it instead of asking for another. It can only ever be collected once.
 */
export type KeptOrder = {
  order: Order;
  signature: Hex;
  /** The entries the buyer held before it. */
  before: bigint;
  /** The entries it adds. */
  adds: bigint;
};

const keyOf = (id: bigint, buyer: Address) => `labx.order.${network.deployment?.raffle}.${id}.${buyer}`;

export function keepOrder(kept: KeptOrder): void {
  try {
    localStorage.setItem(keyOf(kept.order.id, kept.order.buyer), stringify(kept));
  } catch {
    // Without storage a reload forgets the purchase. The chain does not.
  }
}

export function keptOrder(id: bigint, buyer: Address): KeptOrder | null {
  try {
    const text = localStorage.getItem(keyOf(id, buyer));
    return text ? parse<KeptOrder>(text) : null;
  } catch {
    return null;
  }
}

export function dropOrder(id: bigint, buyer: Address): void {
  try {
    localStorage.removeItem(keyOf(id, buyer));
  } catch {
    // It expires by itself.
  }
}
