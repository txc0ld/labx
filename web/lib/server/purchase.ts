import { encodeFunctionData, type Hex } from "viem";
import type { Api } from "@/lib/raffle/api";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { raffleAbi, usdcAbi } from "@/lib/raffle/contract";
import { orderHash, type Order } from "@/lib/raffle/order";
import { alone, chainTime, deployment, refusal, send } from "./chain";
import { Refusal } from "./http";

/** The contract's reasons for refusing a purchase, in words for the buyer. Nothing is charged in any of these cases. */
const REASONS: Record<string, string> = {
  IsPaused: "Purchases are paused right now. Nothing was charged.",
  NotOnSale: "This raffle has stopped selling. Nothing was charged.",
  SellerCannotEnter: "You can't enter your own raffle.",
  NotEnoughLeft: "Someone just bought the last of these. Nothing was charged.",
  ReservedForNewEntrants: "The last Entry packages are kept for new entrants. Nothing was charged."
};

/** USDC gives its reasons as text. */
const USDC_REASONS: [RegExp, string][] = [
  [/exceeds balance/i, "Your wallet doesn't have enough USDC. Nothing was charged."],
  [/expired/i, "That took too long to confirm. Nothing was charged. Try again."],
  [/invalid signature/i, "USDC didn't accept your wallet's signature. Nothing was charged."],
  [/blacklisted/i, "USDC has blocked this wallet, so it can't pay."],
  [/paused/i, "USDC is paused right now. Nothing was charged."]
];

/** Sends a purchase that the buyer signed. LABx pays the gas. The contract accepts each order once, so repeating is safe. */
export async function sendPurchase({ order, signature }: { order: Order; signature: Hex }): Promise<{
  data: Api["POST /api/raffles/purchase"]["data"];
  now: number;
}> {
  if (order.terms !== RULES_HASH) throw new Refusal("The raffle rules have changed. Reload the page and read them again.", 409);
  const { raffle, usdc } = deployment();
  const payment = { address: usdc, abi: usdcAbi, functionName: "authorizationState", args: [order.buyer, orderHash(order)] } as const;
  const purchase = { address: raffle, abi: raffleAbi, functionName: "buyFor", args: [order, signature] } as const;
  // Both in one call, so that both are about one block. A purchase that went through is refused the second time for many
  // reasons, and nodes can be a block apart. "Nothing was charged" has to be certain.
  const [now, [used, tried]] = await Promise.all([chainTime(), alone().multicall({ contracts: [payment, purchase], batchSize: 0 })]);
  if (used.error) throw used.error;
  if (used.result) return { data: { hash: null }, now };
  if (tried.error) {
    const { name = "", reason = "" } = refusal(tried.error) ?? {};
    const words = REASONS[name] ?? USDC_REASONS.find(([pattern]) => pattern.test(reason))?.[1];
    throw new Refusal(words ?? "This purchase wasn't accepted. Nothing was charged.", 409);
  }
  return { data: { hash: await send({ data: encodeFunctionData(purchase) }) }, now };
}
