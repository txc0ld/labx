import { zeroAddress, type Address, type ContractFunctionReturnType } from "viem";
import type { raffleAbi } from "./contract";

/** The packages by name, the cheapest first. The contract takes five in a raffle, so one more does not compile. */
export const TIERS = ["Entry", "Bronze", "Silver", "Gold", "Platinum"] as const satisfies readonly [
  string,
  string?,
  string?,
  string?,
  string?
];
export type Tier = (typeof TIERS)[number];

const PHASES = ["none", "open", "drawing", "drawn", "settled", "cancelled"] as const;
type Phase = Exclude<(typeof PHASES)[number], "none">;

/**
 * How many of a package are for sale when there is no limit. The contract counts all packages of a raffle together up to
 * 2^32 - 1, so each of the five it takes gets a fifth. Nobody can ever buy so many. Raffles on the chain have this number.
 */
export const UNLIMITED = Math.floor((2 ** 32 - 1) / 5);
export const isUnlimited = ({ supply }: { supply: number }) => supply >= UNLIMITED;

export type RafflePackage = { id: number; tier: Tier; price: bigint; entries: number; supply: number; sold: number };

export type Raffle = {
  id: bigint;
  phase: Phase;
  seller: Address;
  nft: Address;
  tokenId: bigint;
  /** Whether the contract still holds the NFT for this raffle. */
  nftHeld: boolean;
  packages: readonly RafflePackage[];
  packagesLeft: number;
  minEntrants: number;
  entrants: number;
  totalEntries: bigint;
  purchaseCount: number;
  /** When sales stop, or stopped, in Unix seconds. */
  endsAt: number;
  /** The seller set no end date, so they decide when it ends. */
  openEnded: boolean;
  /** The seller goes ahead with fewer entrants than the minimum. */
  minimumWaived: boolean;
  /** USDC the contract still holds for this raffle: its sales, or the refunds left to pay. */
  balance: bigint;
  feeBps: number;
  listedAt: number;
  /** When the current step began: Chainlink was asked, it answered, or the NFT first could not be sent. */
  since: number;
  deliveryFailed: boolean;
  winner: Address | null;
  /** Chainlink's number, once drawn. */
  randomWord: bigint | null;
};

type RaffleView = ContractFunctionReturnType<typeof raffleAbi, "view", "getRaffle">;

/** Returns null for an id no raffle has. */
export function parseRaffle(id: bigint, view: RaffleView): Raffle | null {
  const { raffle: r, packages, totalEntries, winner, nftHeld } = view;
  const phase = PHASES[r.phase];
  if (!phase) throw new Error(`The raffle contract returned an unknown phase: ${r.phase}.`);
  if (phase === "none") return null;
  return {
    id,
    phase,
    seller: r.seller,
    nft: r.nft,
    tokenId: r.tokenId,
    nftHeld,
    packages: packages.map((p, index) => ({
      id: index,
      tier: TIERS[index],
      price: p.price,
      entries: p.entries,
      supply: p.supply,
      sold: p.sold
    })),
    packagesLeft: r.packagesLeft,
    minEntrants: r.minEntrants,
    entrants: r.entrants,
    totalEntries,
    purchaseCount: r.purchaseCount,
    endsAt: r.endsAt,
    openEnded: r.openEnded,
    minimumWaived: r.minimumWaived,
    balance: r.balance,
    feeBps: r.feeBps,
    listedAt: r.listedAt,
    since: r.since,
    deliveryFailed: r.deliveryFailed,
    winner: winner === zeroAddress ? null : winner,
    randomWord: phase === "drawn" || phase === "settled" ? r.randomWord : null
  };
}

/** How long a step may stay stuck before the contract lets anyone send the raffle to refunds. */
export const RECOVERY_DELAY = 3 * 24 * 60 * 60;

/** What a raffle is waiting for. The contract lets anyone take every step but "sell" and "chainlink". */
export type NextStep = "sell" | "draw" | "chainlink" | "settle" | "cancel" | "refund" | "return-nft" | "done";

type Minimum = Pick<Raffle, "entrants" | "minEntrants" | "minimumWaived">;

/** Whether the raffle will be drawn when it ends. If not, everyone is refunded. */
export function goesAhead(raffle: Minimum): boolean {
  return raffle.minimumWaived || raffle.entrants >= raffle.minEntrants;
}

/** Whether the seller can let it be drawn with the entrants it has. Without an end date, that also ends it. */
export function sellerCanGoAhead(raffle: Raffle, now: number): boolean {
  return nextStep(raffle, now) === "sell" && raffle.entrants > 0 && (raffle.openEnded || !goesAhead(raffle));
}

/** Whether the seller can still call it off, which refunds everyone. */
export function sellerCanCancel(raffle: Raffle, now: number): boolean {
  return nextStep(raffle, now) === "sell" && !goesAhead(raffle);
}

/** @param now Unix seconds, from the chain rather than the visitor's clock when it decides a transaction. */
export function nextStep(raffle: Raffle, now: number): NextStep {
  switch (raffle.phase) {
    case "open":
      if (now < raffle.endsAt) return "sell";
      return goesAhead(raffle) ? "draw" : "cancel";
    case "drawing":
      return now < raffle.since + RECOVERY_DELAY ? "chainlink" : "cancel";
    case "drawn":
      return "settle";
    case "cancelled":
      if (raffle.balance > 0n) return "refund";
      return raffle.nftHeld ? "return-nft" : "done";
    case "settled":
      return "done";
  }
}

/** How a raffle stands, for whoever looks at it. Every page tells it from this one answer, so that no two can disagree. */
export type Standing =
  | { is: "selling" }
  /** Sales are over and the winner is being picked. */
  | { is: "drawing" }
  | { is: "won"; winner: Address; delivered: boolean }
  /** Called off, or certain to be. `tooFew`: it ended below its minimum. Once it is called off, the contract no longer says why. */
  | { is: "called-off"; refunded: boolean; tooFew: boolean };
/** How one stands that no longer sells. */
export type Over = Exclude<Standing, { is: "selling" }>;

/** @param now Unix seconds, from the chain. */
export function standing(raffle: Raffle, now: number): Standing {
  const { winner, phase } = raffle;
  switch (nextStep(raffle, now)) {
    case "sell":
      return { is: "selling" };
    case "draw":
    case "chainlink":
      return { is: "drawing" };
    case "settle":
      return winner ? { is: "won", winner, delivered: false } : { is: "drawing" };
    case "cancel":
      return { is: "called-off", refunded: false, tooFew: phase === "open" };
    case "refund":
      return { is: "called-off", refunded: false, tooFew: false };
    case "return-nft":
      return { is: "called-off", refunded: true, tooFew: false };
    case "done":
      return winner ? { is: "won", winner, delivered: true } : { is: "called-off", refunded: true, tooFew: false };
  }
}

export const onSale = (raffle: Raffle, now: number) => nextStep(raffle, now) === "sell";

/** Whether it can sell out, which ends it before its time. One package without a limit is enough to keep it going. */
export const canSellOut = ({ packages }: { packages: readonly { supply: number }[] }) => !packages.some(isUnlimited);

/** How many of the first, cheapest package are kept for new entrants, so that the raffle can still reach its minimum. */
export function keptForNewEntrants(raffle: Minimum): number {
  return raffle.minimumWaived ? 0 : Math.max(0, raffle.minEntrants - raffle.entrants);
}

/** The most of one package a wallet can buy now. */
export function mostYouCanBuy(raffle: Raffle, packageId: number, alreadyEntered: boolean): number {
  const chosen = raffle.packages[packageId];
  if (!chosen) return 0;
  const left = chosen.supply - chosen.sold;
  if (packageId !== 0) return left;
  return Math.max(0, left - keptForNewEntrants({ ...raffle, entrants: raffle.entrants + (alreadyEntered ? 0 : 1) }));
}

/** USDC taken so far. Unlike `balance`, it does not fall when a raffle is paid out or refunded. */
export function sales(raffle: Pick<Raffle, "packages">): bigint {
  return raffle.packages.reduce((sum, p) => sum + p.price * BigInt(p.sold), 0n);
}

/** What the seller receives of `amount`, after LABx's share, rounded as the contract rounds it. */
export function sellerShare(amount: bigint, feeBps: number): bigint {
  return amount - (amount * BigInt(feeBps)) / 10_000n;
}
