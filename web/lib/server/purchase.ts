import { encodeFunctionData, type Hex } from "viem";
import type { Api } from "@/lib/raffle/api";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { raffleAbi, usdcAbi } from "@/lib/raffle/contract";
import { orderHash, type Order } from "@/lib/raffle/order";
import { readPurchases, readRaffle } from "@/lib/raffle/read";
import { chain, chainTime, deployment, keeper, refusal, send } from "./chain";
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
  const call = { address: deployment().raffle, abi: raffleAbi, functionName: "buyFor", args: [order, signature] } as const;
  const now = await chainTime();
  try {
    await chain().simulateContract({ ...call, account: keeper().address });
  } catch (error) {
    const refused = refusal(error);
    if (!refused) throw error;
    const { name = "", reason = "" } = refused;
    // A second try fails for many reasons once the first has gone through, so ask what became of the payment first.
    if (await collected(order)) return { data: { hash: null }, now };
    const words = REASONS[name] ?? USDC_REASONS.find(([pattern]) => pattern.test(reason))?.[1];
    throw new Refusal(words ?? "This purchase wasn't accepted. Nothing was charged.", 409);
  }
  return { data: { hash: await send({ data: encodeFunctionData(call) }) }, now };
}

/** Whether this very order has been paid. Its buyer can also have cancelled it with USDC, which looks almost the same. */
async function collected(order: Order): Promise<boolean> {
  const args = [order.buyer, orderHash(order)] as const;
  if (!(await chain().readContract({ address: deployment().usdc, abi: usdcAbi, functionName: "authorizationState", args }))) return false;
  const raffle = await readRaffle(chain(), deployment(), order.id);
  const purchases = raffle ? await readPurchases(chain(), deployment(), raffle) : [];
  const { buyer, packageId, quantity } = order;
  if (purchases.some(bought => bought.buyer === buyer && BigInt(bought.packageId) === packageId && bought.quantity === quantity))
    return true;
  throw new Refusal("This purchase was cancelled from your wallet. Nothing was charged.", 409);
}
