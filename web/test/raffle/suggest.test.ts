import { describe, expect, it } from "vitest";
import { termsProblem } from "@/lib/raffle/rules";
import { entriesForSamePrice, sellerShare } from "@/lib/raffle/raffle";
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
      minEntrants: 55,
      packages: [
        { price: 20n * USDC, entries: 1, supply: 70 },
        { price: 60n * USDC, entries: 4, supply: 9 },
        { price: 100n * USDC, entries: 7, supply: 4 },
        { price: 200n * USDC, entries: 15, supply: 2 }
      ]
    });
    expect(leastYouReceive(listing(suggested))).toBe(1045n * USDC);
    expect(mostYouReceive(listing(suggested))).toBe(sellerShare(2740n * USDC, FEE));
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
    const suggested = [10n, 100n, 1_000n, 10_000n, 100_000n].map(usdc => suggestTerms(usdc * USDC, FEE));
    expect(suggested.map(({ minEntrants }) => minEntrants)).toEqual([11, 25, 55, 110, 220]);
    expect(suggested.map(({ packages }) => packages[0].price / USDC)).toEqual([1n, 5n, 20n, 100n, 500n]);
    // A small raffle has no room for big packages.
    expect(suggested.map(({ packages }) => packages.length)).toEqual([1, 3, 4, 5, 5]);
  });

  it("leaves everyone a chance: no single package takes more than a quarter of a raffle that only just goes ahead", () => {
    for (const reserve of reserves) {
      const { minEntrants, packages } = suggestTerms(reserve, FEE);
      for (const { entries } of packages) expect(4 * entries).toBeLessThanOrEqual(Math.max(4, entries + minEntrants - 1));
    }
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
    expect(suggestTerms(1000n * USDC, FEE, 200).packages[0].price).toBe(6n * USDC);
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

it("says what a package would cost in Entry packages, and never makes it sound better than it is", () => {
  const entry = { price: 10n * USDC, entries: 1 };
  const worth = (price: bigint, first = entry) => entriesForSamePrice({ price }, first);
  expect([1, 2, 3, 4].map(tier => worth(suggestPackage(tier, entry.price, 110).price))).toEqual([3, 5, 10, 20]);
  expect(worth(entry.price)).toBe(1);
  // 4.5 of them would cost as much.
  expect(worth(45n * USDC)).toBe(5);
  expect(worth(45n * USDC, { price: 10n * USDC, entries: 2 })).toBe(9);
});

it("offers every package of the ladder, each a slightly better deal than the one before", () => {
  const ladder = [0, 1, 2, 3, 4].map(tier => suggestPackage(tier, 10n * USDC, 110));
  const value = ladder.map(({ price, entries }) => entries / Number(price));
  expect(value).toEqual([...value].sort((a, b) => a - b));
  expect(termsProblem({ packages: ladder, minEntrants: 110, endsAt: null, feeBps: FEE }, NOW, FEE)).toBeNull();
});
