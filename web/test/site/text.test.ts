import { describe, expect, it } from "vitest";
import { bonusEntries, entries, oneIn, parseUsdc, timeLeft, usdc } from "@/lib/site/format";
import { readNftLink } from "@/lib/site/nft-link";

const USDC = 1_000_000n;

describe("amounts of USDC", () => {
  it.each([
    [0n, "0"],
    [10n * USDC, "10"],
    [500_000n, "0.50"],
    [1_234_500_000n, "1,234.50"],
    [475_000n, "0.475"],
    [1n, "0.000001"],
    [1_000_000n * USDC, "1,000,000"]
  ])("writes %s as %s", (amount, text) => expect(usdc(amount)).toBe(text));

  it.each([
    ["10", 10n * USDC],
    [" 1000 ", 1000n * USDC],
    ["1,000", 1000n * USDC],
    ["1,000,000.5", 1_000_000_500_000n],
    ["0.5", 500_000n],
    ["0,5", 500_000n],
    ["2.", 2n * USDC],
    ["23.17", 23_170_000n]
  ])("reads %s", (text, amount) => expect(parseUsdc(text)).toBe(amount));

  it.each(["", "abc", "-1", "1e3", "1.2345678", "$10", "1 000", "10 USDC", "."])("does not guess at %s", text =>
    expect(parseUsdc(text)).toBeNull()
  );

  it("reads back everything it writes", () => {
    for (const amount of [1n, 999_999n, 1_000_001n, 123_456_789_012n, 5n * USDC]) expect(parseUsdc(usdc(amount))).toBe(amount);
  });
});

describe("chances", () => {
  const plain = (text: string) => text.replace(/\u00a0/g, " ");
  it("are whole numbers that never sound better than they are", () => {
    expect(plain(oneIn(1n, 126n))).toBe("1 in 126");
    expect(plain(oneIn(20n, 160n))).toBe("1 in 8");
    expect(plain(oneIn(3n, 100n))).toBe("1 in 34");
    expect(plain(oneIn(20n, 23n))).toBe("1 in 2");
    expect(plain(oneIn(1n, 2_000n))).toBe("1 in 2,000");
    for (let mine = 1n; mine < 40n; mine++)
      for (const all of [41n, 97n, 500n, 12_345n]) {
        const shown = BigInt(plain(oneIn(mine, all)).slice(5).replace(/,/g, ""));
        // One less would promise too much.
        expect([shown * mine >= all, (shown - 1n) * mine < all]).toEqual([true, true]);
      }
  });
});

it("counts and tells time the way people do", () => {
  expect([entries(1), entries(2n), entries(1200)]).toEqual(["1 entry", "2 entries", "1,200 entries"]);
  expect([bonusEntries(1), bonusEntries(3200n)]).toEqual(["1 Free Bonus Entry", "3,200 Free Bonus Entries"]);
  expect([30, 60, 3_599, 5_400, 86_399, 90_000, 172_800, 700_000].map(timeLeft)).toEqual([
    "less than a minute",
    "1 minute",
    "59 minutes",
    "1 hour 30 minutes",
    "23 hours",
    "1 day 1 hour",
    "2 days",
    "8 days"
  ]);
});

describe("a pasted NFT", () => {
  const nft = "0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D";
  it.each([
    `https://opensea.io/item/ethereum/${nft}/8520`,
    `https://opensea.io/assets/ethereum/${nft.toLowerCase()}/8520?ref=1`,
    `https://etherscan.io/nft/${nft}/8520`,
    `https://etherscan.io/token/${nft}?a=8520`,
    `https://blur.io/eth/asset/${nft.toLowerCase()}/8520`,
    `https://magiceden.io/item-details/ethereum/${nft}/8520`,
    `https://looksrare.org/collections/${nft}/8520`,
    `https://rarible.com/token/${nft}:8520`,
    `${nft} 8520`,
    `${nft} #8520`
  ])("is found in %s", text => expect(readNftLink(text)).toEqual({ nft, tokenId: 8520n }));

  it.each(["", "https://opensea.io/collection/boredapeyachtclub", nft, `${nft}/`, "0x123/5", `${nft}/${"9".repeat(79)}`, `${nft}/12ab`])(
    "is not made up from %s",
    text => expect(readNftLink(text)).toBeNull()
  );
});
