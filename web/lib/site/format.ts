import type { Address } from "viem";

const USDC = 1_000_000n;

/** USDC as people write it: 10, 0.50, 1,234.50. Never rounded. */
export function usdc(amount: bigint): string {
  const whole = (amount / USDC).toLocaleString("en-US");
  const rest = (amount % USDC).toString().padStart(6, "0").replace(/0+$/, "");
  return rest ? `${whole}.${rest.padEnd(2, "0")}` : whole;
}

/** What someone typed as a USDC amount, or null when it is not one. */
export function parseUsdc(text: string): bigint | null {
  const match = /^(\d{1,12})(?:[.,](\d{0,6}))?$/.exec(text.trim().replace(/(\d),(?=\d{3}(\D|$))/g, "$1"));
  return match && BigInt(match[1]) * USDC + BigInt((match[2] ?? "").padEnd(6, "0"));
}

export const short = (address: Address) => `${address.slice(0, 6)}…${address.slice(-4)}`;

export const count = (n: number | bigint, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${BigInt(n) === 1n ? one : many}`;

export const entries = (n: number | bigint) => count(n, "entry", "entries");

/** How long until something happens, rounded down so that nobody is told they have more time than they do. */
export function timeLeft(seconds: number): string {
  if (seconds < 60) return "less than a minute";
  const units: [number, string][] = [
    [86_400, "day"],
    [3600, "hour"],
    [60, "minute"]
  ];
  const [size, name] = units.find(([length]) => seconds >= length)!;
  const [amount, rest] = [Math.floor(seconds / size), seconds % size];
  // "1 day" could be almost two, so the short end gets a second unit.
  const smaller = units[units.findIndex(([length]) => length === size) + 1];
  const more = amount < 3 && smaller ? Math.floor(rest / smaller[0]) : 0;
  return more > 0 ? `${count(amount, name)} ${count(more, smaller[1])}` : count(amount, name);
}

/** A chance as "1 in 12", never made to sound better than it is. */
export function oneIn(mine: bigint, all: bigint): string {
  if (mine >= all) return "1\u00a0in\u00a01";
  const tenths = (all * 10n + mine - 1n) / mine;
  const n = Number(tenths) / 10;
  return `1\u00a0in\u00a0${(n < 10 ? n : Math.ceil(n)).toLocaleString("en-US")}`;
}
