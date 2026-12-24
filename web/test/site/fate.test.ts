import { describe, expect, it } from "vitest";
import { fateOf, type Attempt, type Fate } from "@/lib/site/attempts";
import type { Order } from "@/lib/raffle/order";

const UNTIL = 1_800_000_900;
const signed = { kind: "signed", order: { validBefore: BigInt(UNTIL) } as Order, signature: "0x", before: 3n, adds: 5n } satisfies Attempt;
const own = { kind: "own", hash: null, before: 3n, adds: 5n } satisfies Attempt;

describe("what became of a purchase", () => {
  // What a buyer is told about their money follows from this table alone. 3 entries before, 5 to come.
  it.each<[what: string, attempt: Attempt, entries: bigint, used: boolean, time: number, fate: Fate]>([
    ["paid, and the entries are there", signed, 8n, true, UNTIL - 1, "in"],
    ["paid, with more entries from another purchase", signed, 20n, true, UNTIL - 1, "in"],
    ["paid, seen after its time was up", signed, 8n, true, UNTIL + 1, "in"],
    ["the payment was used, but gave no entries", signed, 3n, true, UNTIL - 1, "closed"],
    ["the payment was used, and an earlier purchase was taken back", signed, 7n, true, UNTIL + 1, "closed"],
    ["not charged yet", signed, 3n, false, UNTIL - 1, "open"],
    // Another purchase made the entries. This one can still be charged.
    ["not charged yet, although the entries are enough", signed, 8n, false, UNTIL - 1, "open"],
    ["its time is up to the second", signed, 3n, false, UNTIL, "expired"],
    ["its time is up, although the entries are enough", signed, 8n, false, UNTIL, "expired"],
    ["from the buyer's own wallet, and the entries are there", own, 8n, false, UNTIL, "in"],
    ["from the buyer's own wallet, and nobody has seen it yet", own, 7n, false, UNTIL, "open"]
  ])("%s", (_, attempt, entries, used, time, fate) => expect(fateOf(attempt, { entries, used, time })).toBe(fate));
});
