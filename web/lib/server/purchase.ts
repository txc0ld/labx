import { encodeFunctionData, type Hex } from "viem";
import type { Api } from "@/lib/raffle/api";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { raffleAbi, usdcAbi } from "@/lib/raffle/contract";
import { ORDER_SECONDS, orderHash, type Order } from "@/lib/raffle/order";
import { alone, chain, chainTime, deployment, keeper, refusal, RESERVE, send } from "./chain";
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

/**
 * Several times what a purchase takes. A buyer's wallet can be a contract. USDC then asks it to check the signature, which can
 * use up any amount of gas at LABx's expense.
 */
const MOST_GAS = 800_000n;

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
  const [now, balance, [used, tried]] = await Promise.all([
    chainTime(),
    chain().getBalance({ address: keeper().address }),
    alone().multicall({ contracts: [payment, purchase], batchSize: 0 })
  ]);
  if (used.error) throw used.error;
  // Such a block is from before the buyer signed, so the node is behind and knows nothing about this purchase.
  if (now < Number(order.validBefore) - ORDER_SECONDS - 60) throw new Error("The node is behind.");
  if (used.result) return { data: { hash: null }, now };
  if (tried.error) {
    const { name = "", reason = "" } = refusal(tried.error) ?? {};
    const words = REASONS[name] ?? USDC_REASONS.find(([pattern]) => pattern.test(reason))?.[1];
    throw new Refusal(words ?? "This purchase wasn't accepted. Nothing was charged.", 409);
  }
  // Draws, payouts and refunds come first.
  if (balance < RESERVE) throw new Refusal("LABx can't pay the network's fee right now. Send it from your own wallet.", 503);
  return { data: { hash: await send({ data: encodeFunctionData(purchase), mostGas: MOST_GAS }) }, now };
}
