import type { Address } from "viem";
import type { Raffle } from "./raffle";

/** One purchase as the contract recorded it, oldest first. `entriesEnd` is the running total of entries including it. */
export type Purchase = { buyer: Address; entriesEnd: bigint; packageId: number; quantity: number };

/** The entries one purchase holds, numbered from 1 in the order they were bought. */
export type Holding = Purchase & { first: bigint; last: bigint };

export function holdings(purchases: readonly Purchase[]): Holding[] {
  return purchases.map((purchase, index) => ({
    ...purchase,
    first: (index === 0 ? 0n : purchases[index - 1].entriesEnd) + 1n,
    last: purchase.entriesEnd
  }));
}

/** How many entries each buyer holds, in the order in which they came. */
export function entriesByBuyer(purchases: readonly Purchase[]): Map<Address, bigint> {
  const held = new Map<Address, bigint>();
  for (const { buyer, first, last } of holdings(purchases)) held.set(buyer, (held.get(buyer) ?? 0n) + last - first + 1n);
  return held;
}

/** The number of the entry that won: what is left when Chainlink's number is divided by the number of entries, plus one. */
export function winningEntry(raffle: Pick<Raffle, "randomWord" | "totalEntries">): bigint | null {
  return raffle.randomWord === null ? null : (raffle.randomWord % raffle.totalEntries) + 1n;
}

/**
 * Works a raffle's numbers out again from its purchases, without trusting the contract's own totals. Returns what does not
 * add up, which should always be nothing. LABx's runner refuses to draw a raffle that fails this.
 */
export function bookProblems(raffle: Raffle, purchases: readonly Purchase[]): string[] {
  const problems: string[] = [];
  const check = (right: boolean, problem: string) => void (right || problems.push(problem));
  const held = holdings(purchases);

  check(purchases.length === raffle.purchaseCount, "the number of purchases");
  check(
    held.every(({ first, last, packageId, quantity }) => {
      const bought = raffle.packages[packageId];
      return bought !== undefined && quantity > 0 && last - first + 1n === BigInt(bought.entries) * BigInt(quantity);
    }),
    "the entries of a purchase"
  );
  check((purchases.at(-1)?.entriesEnd ?? 0n) === raffle.totalEntries, "the total number of entries");
  check(new Set(purchases.map(({ buyer }) => buyer)).size === raffle.entrants, "the number of entrants");
  check(!purchases.some(({ buyer }) => buyer === raffle.seller), "the seller is an entrant");
  for (const { id, tier, sold, supply } of raffle.packages) {
    const counted = purchases.filter(({ packageId }) => packageId === id).reduce((sum, { quantity }) => sum + quantity, 0);
    check(counted === sold && sold <= supply, `the ${tier} packages sold`);
  }
  const live = raffle.phase === "open" || raffle.phase === "drawing" || raffle.phase === "drawn";
  if (live) {
    const paid = purchases.reduce((sum, { packageId, quantity }) => sum + (raffle.packages[packageId]?.price ?? 0n) * BigInt(quantity), 0n);
    check(paid === raffle.balance, "the money held");
    check(raffle.nftHeld, "the NFT is not held");
  }
  const won = winningEntry(raffle);
  if (won !== null) check(held.find(({ first, last }) => first <= won && won <= last)?.buyer === raffle.winner, "the winner");
  return problems;
}
