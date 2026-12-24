import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "@/lib/raffle/json";
import { canKeep, dropAttempt, keepAttempt, keptAttempt, type Attempt } from "@/lib/site/attempts";

const [ALICE, BOB] = ["0x00000000000000000000000000000000000000A1", "0x00000000000000000000000000000000000000B2"] as const;
const purchase = (adds: bigint): Attempt => ({ kind: "own", hash: null, before: 0n, adds });

describe("what a page remembers of a purchase", () => {
  const stored = new Map<string, string>();
  let broken = false;
  const unless = <T>(act: () => T): T => {
    if (broken) throw new DOMException("Access is denied.", "SecurityError");
    return act();
  };
  beforeEach(() => {
    stored.clear();
    broken = false;
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => unless(() => stored.get(key) ?? null),
      setItem: (key: string, value: string) => unless(() => void stored.set(key, value)),
      removeItem: (key: string) => unless(() => void stored.delete(key))
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  /** Another tab writes into the storage that all of them share. */
  const elsewhere = (attempt: Attempt | null) => {
    const [key] = [...stored.keys()].filter(name => name.includes("purchase"));
    if (attempt) stored.set(key, stringify(attempt));
    else stored.delete(key);
  };

  it("is kept for one buyer in one raffle until it is dropped", () => {
    expect(keepAttempt(7n, ALICE, purchase(1n))).toBe(true);
    expect(keptAttempt(7n, ALICE)).toEqual(purchase(1n));
    expect(keptAttempt(7n, BOB)).toBeNull();
    expect(keptAttempt(8n, ALICE)).toBeNull();
    dropAttempt(7n, ALICE);
    expect(keptAttempt(7n, ALICE)).toBeNull();
    expect(canKeep()).toBe(true);
    expect([...stored.keys()]).toEqual([]);
  });

  it("stays known while the browser refuses its storage, and nothing new is taken on", () => {
    keepAttempt(7n, ALICE, purchase(1n));
    broken = true;
    expect(keptAttempt(7n, ALICE)).toEqual(purchase(1n));
    expect(canKeep()).toBe(false);
    expect(keepAttempt(8n, ALICE, purchase(1n))).toBe(false);
    expect(keptAttempt(8n, ALICE)).toBeNull();
    dropAttempt(7n, ALICE);
    expect(keptAttempt(7n, ALICE)).toBeNull();
  });

  it("is what another tab has made of it, also when the storage fails after that", () => {
    keepAttempt(7n, ALICE, purchase(1n));
    elsewhere(purchase(8n));
    expect(keptAttempt(7n, ALICE)).toEqual(purchase(8n));
    broken = true;
    expect(keptAttempt(7n, ALICE)).toEqual(purchase(8n));
    broken = false;
    elsewhere(null);
    expect(keptAttempt(7n, ALICE)).toBeNull();
    broken = true;
    expect(keptAttempt(7n, ALICE)).toBeNull();
  });
});
