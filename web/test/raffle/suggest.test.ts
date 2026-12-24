import { describe, expect, it } from "vitest";
import { termsProblem } from "@/lib/raffle/rules";
import { sellerShare } from "@/lib/raffle/raffle";
import { entrantsFor, leastYouReceive, mostYouReceive, suggestPackage, suggestTerms } from "@/lib/raffle/suggest";

const USDC = 1_000_000n;
const FEE = 500;
const NOW = 1_800_000_000;
const listing = (terms: ReturnType<typeof suggestTerms>) => ({ ...terms, endsAt: null, feeBps: FEE });

// From 1 USDC to 5 million, close together, with odd cents in between.
const reserves = Array.from({ length: 400 }, (_, i) => BigInt(Math.floor(1.04 ** i * 1e6)) + 1n);

describe("the terms suggested for a reserve", () => {
  it("reads like something a person would choose", () => {
    const suggested = suggestTerms(1000n * USDC, FEE);
    expect(suggested).toEqual({
      minEntrants: 110,
      packages: [
        { price: 10n * USDC, entries: 1, supply: 140 },
        { price: 30n * USDC, entries: 4, supply: 17 },
        { price: 50n * USDC, entries: 7, supply: 7 }
      ]
    });
    expect(leastYouReceive(listing(suggested))).toBe(1045n * USDC);
    expect(mostYouReceive(listing(suggested))).toBe(sellerShare(2260n * USDC, FEE));
  });

  it("can always be listed and never risk the reserve, whatever the amount", () => {
    for (const reserve of reserves) {
      const terms = listing(suggestTerms(reserve, FEE));
      expect({ reserve, problem: termsProblem(terms, NOW, FEE) }).toEqual({ reserve, problem: null });
      expect(leastYouReceive(terms) >= reserve).toBe(true);
      expect(terms.minEntrants).toBeGreaterThanOrEqual(2);
      // Asking for far more people than the reserve needs would only make a refund likelier.
      const needed = entrantsFor(reserve, terms.packages[0].price, FEE);
      expect(terms.minEntrants).toBeLessThanOrEqual(Math.max(2, Math.ceil(needed * 1.2)));
    }
  });

  it("asks for more people and a higher price as the reserve grows, never for a crowd", () => {
    const people = [10n, 100n, 1_000n, 10_000n, 100_000n].map(usdc => suggestTerms(usdc * USDC, FEE).minEntrants);
    expect(people).toEqual([11, 55, 110, 220, 530]);
  });

  it("fits the prices to the number of people a seller wants", () => {
    for (const reserve of reserves) {
      for (const wanted of [1, 2, 7, 50, 333]) {
        const terms = listing(suggestTerms(reserve, FEE, wanted));
        expect(terms.minEntrants).toBe(wanted);
        expect(termsProblem(terms, NOW, FEE)).toBeNull();
        expect(leastYouReceive(terms) >= reserve).toBe(true);
      }
    }
    expect(suggestTerms(1000n * USDC, FEE, 50).packages[0].price).toBe(25n * USDC);
  });

  it("holds at any fee the contract allows", () => {
    for (const fee of [0, 1, 250, 999, 1000]) {
      const terms = { ...suggestTerms(1234n * USDC, fee), feeBps: fee };
      expect(leastYouReceive(terms) >= 1234n * USDC).toBe(true);
    }
  });
});

describe("the entrants that cover a reserve", () => {
  it("is exact: one fewer would fall short", () => {
    for (const reserve of reserves) {
      for (const price of [USDC, 7n * USDC, 2_500_000n]) {
        const needed = entrantsFor(reserve, price, FEE);
        const least = (minEntrants: number) => leastYouReceive({ minEntrants, feeBps: FEE, packages: [{ price, entries: 1, supply: 1 }] });
        expect(least(needed) >= reserve).toBe(true);
        expect(least(needed - 1) < reserve).toBe(true);
      }
    }
  });
});

it("offers every package of the ladder, each a slightly better deal than the one before", () => {
  const ladder = [0, 1, 2, 3, 4].map(tier => suggestPackage(tier, 10n * USDC, 110));
  const value = ladder.map(({ price, entries }) => entries / Number(price));
  expect(value).toEqual([...value].sort((a, b) => a - b));
  expect(termsProblem({ packages: ladder, minEntrants: 110, endsAt: null, feeBps: FEE }, NOW, FEE)).toBeNull();
});
