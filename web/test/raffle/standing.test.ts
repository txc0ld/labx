import { describe, expect, it } from "vitest";
import { result } from "@/components/raffle/Status";
import { onSale, RECOVERY_DELAY, standing, type Raffle, type Standing } from "@/lib/raffle/raffle";

const NOW = 1_800_000_000;
const WINNER = "0x00000000000000000000000000000000000000AA";
const listed = {
  phase: "open",
  endsAt: NOW + 60,
  since: 0,
  entrants: 2,
  minEntrants: 2,
  minimumWaived: false,
  balance: 10n,
  nftHeld: true,
  winner: null
} as Raffle;
const calledOff = (more: Partial<Extract<Standing, { is: "called-off" }>> = {}) => ({
  is: "called-off",
  refunded: false,
  tooFew: false,
  ...more
});

describe("how a raffle stands", () => {
  // Every phase of the contract, on both sides of each time that matters.
  it.each<[what: string, changes: Partial<Raffle>, stands: object]>([
    ["on sale", {}, { is: "selling" }],
    ["on sale with too few entrants so far", { entrants: 1 }, { is: "selling" }],
    ["ended with enough entrants", { endsAt: NOW }, { is: "drawing" }],
    ["ended with fewer, and its seller goes ahead", { endsAt: NOW, entrants: 1, minimumWaived: true }, { is: "drawing" }],
    ["ended with too few", { endsAt: NOW, entrants: 1 }, calledOff({ tooFew: true })],
    ["ended with nobody in it", { endsAt: NOW, entrants: 0, balance: 0n }, calledOff({ tooFew: true })],
    ["Chainlink has been asked", { phase: "drawing", endsAt: NOW - 60, since: NOW - 60 }, { is: "drawing" }],
    ["Chainlink has not answered for three days", { phase: "drawing", endsAt: 0, since: NOW - RECOVERY_DELAY }, calledOff()],
    ["the winner is known", { phase: "drawn", endsAt: 0, winner: WINNER }, { is: "won", winner: WINNER, delivered: false }],
    [
      "the NFT cannot be delivered",
      { phase: "drawn", endsAt: 0, winner: WINNER, deliveryFailed: true, since: NOW - RECOVERY_DELAY },
      { is: "won", winner: WINNER, delivered: false }
    ],
    ["paid out", { phase: "settled", endsAt: 0, winner: WINNER, balance: 0n }, { is: "won", winner: WINNER, delivered: true }],
    ["called off, with refunds to pay", { phase: "cancelled" }, calledOff()],
    ["called off and refunded, with the NFT still to go back", { phase: "cancelled", balance: 0n }, calledOff({ refunded: true })],
    ["over", { phase: "cancelled", balance: 0n, nftHeld: false }, calledOff({ refunded: true })]
  ])("%s", (_, changes, stands) => {
    const raffle = { ...listed, ...changes };
    expect(standing(raffle, NOW)).toEqual(stands);
    expect(onSale(raffle, NOW)).toBe(standing(raffle, NOW).is === "selling");
  });

  it("is told in one sentence that never says more than is known", () => {
    const told = (changes: Partial<Raffle>, me?: typeof WINNER) => {
      const stands = standing({ ...listed, ...changes }, NOW);
      return stands.is === "selling" ? null : result(stands, me);
    };
    expect(told({})).toBeNull();
    expect(told({ endsAt: NOW })).toBe("Picking the winner");
    expect(told({ endsAt: NOW, entrants: 1 })).toBe("Not enough entrants, refunding everyone");
    // Enough people were in. What failed is the draw.
    expect(told({ phase: "drawing", since: NOW - RECOVERY_DELAY })).toBe("Called off, refunds on their way");
    expect(told({ phase: "cancelled" })).toBe("Called off, refunds on their way");
    expect(told({ phase: "cancelled", balance: 0n })).toBe("Called off and refunded");
    expect(told({ phase: "drawn", winner: WINNER })).toBe("Won by 0x0000…00AA");
    expect(told({ phase: "settled", winner: WINNER }, WINNER)).toBe("You won!");
  });
});
