import { describe, expect, it } from "vitest";
import type { ListingTerms } from "@/lib/raffle/listing";
import { TIERS, UNLIMITED } from "@/lib/raffle/raffle";
import { termsProblem } from "@/lib/raffle/rules";

const USDC = 1_000_000n;
const NOW = 1_800_000_000;
const good: ListingTerms = {
  endsAt: NOW + 86_400,
  minEntrants: 10,
  feeBps: 500,
  packages: [
    { price: USDC, entries: 1, supply: 50 },
    { price: 5n * USDC, entries: 7, supply: 10 }
  ]
};
const problem = (changes: Partial<ListingTerms>) => termsProblem({ ...good, ...changes }, NOW, 500);

describe("LABx's rules for a listing", () => {
  it("accepts fair terms, with or without an end date", () => {
    expect(problem({})).toBeNull();
    expect(problem({ endsAt: null })).toBeNull();
    expect(problem({ packages: [{ price: 1_990_000n, entries: 1, supply: 50 }] })).toBeNull();
  });

  it("accepts every package without a limit, as many as a raffle can have", () => {
    const packages = TIERS.map((_, tier) => ({ price: BigInt(tier + 1) * USDC, entries: tier + 1, supply: UNLIMITED }));
    expect(problem({ packages })).toBeNull();
    expect(problem({ packages: [{ ...packages[0], supply: UNLIMITED + 1 }, ...packages.slice(1)] })).toBe("Offer fewer packages.");
  });

  it("needs a price of at least 1 USDC, in whole cents", () => {
    expect(problem({ packages: [{ price: USDC - 10_000n, entries: 1, supply: 50 }] })).toBe("Entry has to cost at least 1 USDC.");
    expect(problem({ packages: [{ price: 1_234_567n, entries: 1, supply: 50 }] })).toBe("Use at most two decimals for the price of Entry.");
  });

  it("refuses a package that gives far more for the money than another", () => {
    const pair = (entries: number, dearFirst = false) => [
      { price: 2n * USDC, entries: dearFirst ? entries : 2, supply: 50 },
      { price: 4n * USDC, entries: dearFirst ? 4 : entries, supply: 10 }
    ];
    expect(problem({ packages: pair(20) })).toBeNull();
    expect(problem({ packages: pair(21) })).toBe("Bronze gives far more for the money than Entry. Bring them closer together.");
    expect(problem({ packages: pair(10, true) })).toBeNull();
    expect(problem({ packages: pair(11, true) })).toBe("Entry gives far more for the money than Bronze. Bring them closer together.");
  });

  it("passes on what the contract itself would refuse", () => {
    expect(problem({ minEntrants: 51 })).toBe("Offer at least 51 Entry packages, one for each entrant you need.");
    expect(problem({ endsAt: NOW })).toBe("Choose an end date in the future.");
  });

  it("notices a fee that changed while the page was open", () => {
    expect(problem({ feeBps: 400 })).toBe("LABx's fee has changed. Reload the page to see the new one.");
  });
});
