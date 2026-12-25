import type { ListingTerms } from "./listing";
import { sellerShare, TIERS, type Tier } from "./raffle";

/**
 * Helps a seller turn the least they would accept for their NFT into raffle terms. That amount, their reserve, stays in
 * their browser. What protects it is the public minimum: the contract never draws with fewer entrants unless the seller
 * says so, and every entrant has paid at least the price of the cheapest package.
 */

type Offer = ListingTerms["packages"][number];

const USDC = 1_000_000n;

/**
 * Each package compared with Entry: its price, its entries, and how many to offer for every entrant needed.
 *
 * Every step up gives a little more for the money, and only a little. Clubs that give away cars offer up to ten times the
 * entries for the money, among hundreds of thousands. In a raffle for one NFT, with a hundred people, one such package would
 * hold most of the entries. Here each person counts once towards the minimum, so an Entry has to stay worth buying.
 */
const LADDER: Record<Tier, { price: bigint; entries: number; share: number }> = {
  Entry: { price: 1n, entries: 1, share: 1.25 },
  Bronze: { price: 3n, entries: 4, share: 0.15 },
  Silver: { price: 5n, entries: 7, share: 0.06 },
  Gold: { price: 10n, entries: 15, share: 0.03 },
  Platinum: { price: 20n, entries: 32, share: 0.01 }
};

/** The least the seller receives if the raffle reaches its minimum. */
export function leastYouReceive({ minEntrants, packages, feeBps }: Pick<ListingTerms, "minEntrants" | "packages" | "feeBps">): bigint {
  return packages.length === 0 ? 0n : sellerShare(BigInt(minEntrants) * packages[0].price, feeBps);
}

/** What the seller receives if every package sells. */
export function mostYouReceive({ packages, feeBps }: Pick<ListingTerms, "packages" | "feeBps">): bigint {
  return sellerShare(
    packages.reduce((sum, { price, supply }) => sum + price * BigInt(supply), 0n),
    feeBps
  );
}

const ceilDivide = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The sales that leave the seller with at least `reserve` after LABx's share. */
function salesFor(reserve: bigint, feeBps: number): bigint {
  return ceilDivide(reserve * 10_000n, 10_000n - BigInt(feeBps));
}

/** The fewest entrants that are sure to bring in the reserve at this Entry price. */
export function entrantsFor(reserve: bigint, entryPrice: bigint, feeBps: number): number {
  return Number(ceilDivide(salesFor(reserve, feeBps), entryPrice));
}

/** Rounds up to a number a person would pick: any up to 20, then fives to 100, then two leading digits. */
function tidyCount(n: number): number {
  const step = n <= 20 ? 1 : n <= 100 ? 5 : 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.ceil(n / step) * step;
}

/** Whole USDC prices a person would pick, cheapest first. */
function* easyPrices(steps: readonly number[]): Generator<bigint> {
  for (let power = 1; ; power *= 10) for (const step of steps) if (Number.isInteger(step * power)) yield BigInt(step * power) * USDC;
}

function firstPrice(steps: readonly number[], fits: (price: bigint) => boolean): bigint {
  for (const price of easyPrices(steps)) if (fits(price)) return price;
  throw new Error("There is always a higher price.");
}

/** One package of the ladder: 0 is Entry, 4 is Platinum. */
export function suggestPackage(tier: number, entryPrice: bigint, minEntrants: number): Offer {
  const { price, entries, share } = LADDER[TIERS[tier]];
  return { price: entryPrice * price, entries, supply: Math.max(tier === 0 ? minEntrants : 1, tidyCount(minEntrants * share)) };
}

/** Whether a package leaves room for everyone else: at most a quarter of all entries, even when the minimum is only just met. */
const fits = (tier: number, minEntrants: number) => tier === 0 || 3 * LADDER[TIERS[tier]].entries <= minEntrants - 1;

/**
 * Terms that bring in at least `reserve` whenever the minimum is met.
 * @param minEntrants How many people the seller wants, if they have said. Otherwise dearer NFTs get more of them.
 */
export function suggestTerms(
  reserve: bigint,
  feeBps: number,
  minEntrants?: number
): Pick<ListingTerms, "minEntrants"> & { packages: Offer[] } {
  const sales = salesFor(reserve, feeBps);
  let entryPrice: bigint;
  if (minEntrants === undefined) {
    // About 10 people for a 10 USDC NFT, 50 for 1,000 and 100 for 10,000. The minimum counts people and not packages, and
    // finding people is the hard part of a raffle. An entry then costs 5% of a small NFT, 2% of one for 1,000 and 1% of one
    // for 10,000, which is what raffle tickets usually cost.
    const people = 5 * Math.cbrt(Number(sales) / Number(USDC));
    const ideal = Number(sales) / people;
    // The first price whose midpoint to the next one is not below the ideal, so the nearest of 1, 2, 5, 10, 20, 50 …
    entryPrice = firstPrice([1, 2, 5], price => Number(price) * 1.5 >= ideal);
    minEntrants = Math.max(2, tidyCount(entrantsFor(reserve, entryPrice, feeBps)));
  } else {
    const people = BigInt(minEntrants);
    entryPrice = firstPrice([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8], price => price * people >= sales);
  }
  const wanted = minEntrants;
  const tiers = TIERS.map((_, tier) => tier).filter(tier => fits(tier, wanted));
  return { minEntrants, packages: tiers.map(tier => suggestPackage(tier, entryPrice, wanted)) };
}
