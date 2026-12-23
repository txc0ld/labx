import { listingProblem, type ListingTerms } from "./listing";
import { TIERS } from "./raffle";

const CENT = 10_000n;
const LOWEST_PRICE = 1_000_000n;
/** One package may give at most this many times the entries for the money that another does. */
const MAX_BONUS = 5n;

/** Why LABx would not list these terms, or null. The page shows it while the seller types, and the server decides by it. */
export function termsProblem(terms: ListingTerms, now: number, feeBps: number): string | null {
  const problem = listingProblem(terms, now);
  if (problem) return problem;
  const { packages } = terms;
  for (const [index, { price }] of packages.entries()) {
    if (price < LOWEST_PRICE) return `${TIERS[index]} has to cost at least 1 USDC.`;
    if (price % CENT !== 0n) return `Use at most two decimals for the price of ${TIERS[index]}.`;
  }
  for (const [index, a] of packages.entries()) {
    // a gives more than MAX_BONUS times what b gives for the same money.
    const b = packages.find(other => BigInt(a.entries) * other.price > MAX_BONUS * BigInt(other.entries) * a.price);
    if (b) return `${TIERS[index]} gives far more for the money than ${TIERS[packages.indexOf(b)]}. Bring them closer together.`;
  }
  if (terms.feeBps !== feeBps) return "LABx's fee has changed. Reload the page to see the new one.";
  return null;
}
