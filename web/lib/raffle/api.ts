import type { Address, Hex } from "viem";
import { Trouble } from "@/lib/trouble";
import type { ListingPermit, ListingTerms } from "./listing";
import { parse, stringify } from "./json";
import type { Purchase } from "./books";
import type { Order } from "./order";
import type { Raffle } from "./raffle";
import type { Funds, Position } from "./read";

/** An NFT as the site shows it. The name and picture come from the token or a trusted source, never from the seller. */
export type NftView = {
  contract: Address;
  tokenId: bigint;
  name: string;
  /** https, or a data: image kept on the chain. Null when there is none. */
  image: string | null;
  collection: string;
  /** Who vouches for the collection, and where a buyer can see that for themselves. */
  verifiedBy: { source: "LABx" | "OpenSea"; url: string | null };
};

export type RaffleItem = { raffle: Raffle; nft: NftView };

/** What a page has to know about a refused purchase, apart from the words for the buyer. */
export type PurchaseRefusal = {
  /** The reason alone. That nothing was charged is not certain while an earlier try can still go through. */
  reason: string;
  /** The wallet's signature was not accepted. Paying in two steps does without one. */
  signature: boolean;
};

/** Every answer of the site's API is one of these. `error` is written for the person using the site. */
export type Answer<T> = { ok: true; data: T; now: number } | { ok: false; error: string; purchase?: PurchaseRefusal };

export type Api = {
  /** Every raffle, newest first. `now` in the answer is the chain's time in Unix seconds. */
  "GET /api/raffles": { data: { raffles: RaffleItem[]; feeBps: number; paused: boolean } };
  /** `paused`: LABx takes no purchases for now. */
  "GET /api/raffles/[id]": { data: RaffleItem & { paused: boolean } };
  /** Every purchase, oldest first, so that anyone can check who holds which entries. */
  "GET /api/raffles/[id]/purchases": { data: { purchases: Purchase[] } };
  /**
   * What one buyer holds in one raffle, how much USDC they let the contract take, and whether the payment with the nonce
   * `?payment=` has been used. It is used when it is collected, and the entries come in that same moment, or when its buyer
   * cancels it with USDC. All of it is from one block.
   */
  "GET /api/raffles/[id]/entrants/[address]": { data: { entries: bigint; allowance: bigint; used: boolean } };
  /** What an account holds, sells and has entered. */
  "GET /api/accounts/[address]": { data: { funds: Funds; positions: { id: bigint; position: Position }[] } };
  /** The NFTs in a wallet that can be raffled here. Pasting a link works even when this finds nothing. */
  "GET /api/accounts/[address]/nfts": { data: { nfts: NftView[] } };
  /** Checks the NFT against a trusted source and the terms against LABx's rules, and signs them. */
  "POST /api/raffles/permit": {
    body: { seller: Address; nft: Address; tokenId: bigint; terms: ListingTerms };
    data: { permit: ListingPermit; nft: NftView };
  };
  /** The check alone, while the seller is still choosing. */
  "POST /api/raffles/check": { body: { seller: Address; nft: Address; tokenId: bigint }; data: { nft: NftView } };
  /**
   * Sends a purchase the buyer signed. Sending the same order again is safe: it can only ever be collected once. The hash is
   * null when its payment has been used already, or waits for the next block. A refusal is a 410 when it can never change, and a
   * 409 when it can.
   */
  "POST /api/raffles/purchase": { body: { order: Order; signature: Hex }; data: { hash: Hex | null } };
  "GET /api/transactions/[hash]": { data: { status: "pending" | "success" | "failed" } };
};

type Route = keyof Api;
type Body<R extends Route> = Api[R] extends { body: infer B } ? B : undefined;

/** LABx's own no, or no answer from LABx. */
export class ApiError extends Trouble {
  constructor(
    message: string,
    /** Whether LABx could not answer. Otherwise the answer was a clear no. */
    readonly again: boolean,
    /** Whether that no can never turn into a yes. */
    readonly final = false,
    readonly purchase?: PurchaseRefusal
  ) {
    super(message);
  }
}

/** Calls the site's own API. Throws an ApiError when there is no yes. */
export async function callApi<R extends Route>(
  route: R,
  path: string,
  ...[body]: Body<R> extends undefined ? [] : [Body<R>]
): Promise<{ data: Api[R]["data"]; now: number }> {
  const [method] = route.split(" ");
  let answer: Answer<Api[R]["data"]>;
  let status: number;
  try {
    const response = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : stringify(body),
      cache: "no-store",
      // A little longer than the server gives itself.
      signal: AbortSignal.timeout(35_000)
    });
    status = response.status;
    answer = parse(await response.text());
  } catch {
    throw new ApiError("LABx can't be reached right now. Check your connection and try again.", true);
  }
  if (!answer.ok) throw new ApiError(answer.error, status === 429 || status >= 500, status === 410, answer.purchase);
  return { data: answer.data, now: answer.now };
}
