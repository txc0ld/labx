import { describe, expect, it } from "vitest";
import { parse, stringify } from "@/lib/raffle/json";

describe("API JSON", () => {
  it("keeps big numbers, small numbers and text apart", () => {
    const value = { id: 2n ** 200n, zero: 0n, count: 3, text: "123", none: null, list: [1n, { price: 5n }] };
    expect(parse(stringify(value))).toEqual(value);
  });
  it("leaves lookalikes alone", () => {
    expect(parse('{"$n":"12","other":1}')).toEqual({ $n: "12", other: 1 });
    expect(parse('{"$n":"twelve"}')).toEqual({ $n: "twelve" });
  });
});
