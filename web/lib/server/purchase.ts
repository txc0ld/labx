import { encodeFunctionData, type Hex } from "viem";
import type { Api } from "@/lib/raffle/api";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { raffleAbi, usdcAbi } from "@/lib/raffle/contract";
import { ORDER_SECONDS, orderHash, type Order } from "@/lib/raffle/order";
import { alone, blockTime, deployment, refusal, send } from "./chain";
import { Refusal } from "./http";

/**
 * Why a purchase is refused, in words for the buyer. The contract gives its reasons as names, and USDC as text. Nothing is
 * charged in any of these cases. A final reason can never go away again, so a copy that is still on its way fails as well.
 */
const REASONS: { why: RegExp; final: boolean; words: string }[] = [
  { why: /^IsPaused$/, final: false, words: "Purchases are paused right now. Nothing was charged." },
  { why: /^NotOnSale$/, final: true, words: "This raffle has stopped selling. Nothing was charged." },
  { why: /^SellerCannotEnter$/, final: true, words: "You can't enter your own raffle." },
  { why: /^NotEnoughLeft$/, final: true, words: "Someone just bought the last of these. Nothing was charged." },
  {
    why: /^ReservedForNewEntrants$/,
    final: false,
    words: "The last Entry packages are kept for new entrants. Nothing was charged."
  },
  { why: /exceeds balance/i, final: false, words: "Your wallet doesn't have enough USDC. Nothing was charged." },
  { why: /expired/i, final: true, words: "That took too long to confirm. Nothing was charged. Try again." },
  { why: /invalid signature/i, final: true, words: "USDC didn't accept your wallet's signature. Nothing was charged." },
  { why: /blacklisted/i, final: false, words: "USDC has blocked this wallet, so it can't pay." },
  { why: /paused/i, final: false, words: "USDC is paused right now. Nothing was charged." }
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
  const listed = { address: raffle, abi: raffleAbi, functionName: "raffleCount" } as const;
  const payment = { address: usdc, abi: usdcAbi, functionName: "authorizationState", args: [order.buyer, orderHash(order)] } as const;
  const purchase = { address: raffle, abi: raffleAbi, functionName: "buyFor", args: [order, signature] } as const;
  // All in one call, so that all are about one block, because nodes can be some blocks apart. A purchase that went through is
  // refused the second time for many reasons, and "Nothing was charged" has to be certain.
  const contracts = [blockTime, listed, payment, purchase] as const;
  const [time, raffles, used, tried] = await alone().multicall({ contracts, batchSize: 0 });
  if (time.error || raffles.error || used.error) throw time.error ?? raffles.error ?? used.error;
  const now = Number(time.result);
  // Such a block is from before the buyer signed or before the raffle was listed. It knows nothing about this purchase.
  if (now < Number(order.validBefore) - ORDER_SECONDS - 60 || raffles.result < order.id) throw new Error("The node is behind.");
  if (used.result) return { data: { hash: null }, now };
  if (tried.error) {
    const { name = "", reason = "" } = refusal(tried.error) ?? {};
    const known = REASONS.find(({ why }) => why.test(name) || why.test(reason));
    throw new Refusal(known?.words ?? "This purchase wasn't accepted. Nothing was charged.", known?.final ? 410 : 409);
  }
  return { data: { hash: await send({ data: encodeFunctionData(purchase), mostGas: MOST_GAS }) }, now };
}
