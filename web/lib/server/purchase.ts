import { encodeFunctionData, type Hex } from "viem";
import type { Api } from "@/lib/raffle/api";
import { RULES_HASH } from "@/lib/raffle/agreement";
import { raffleAbi, usdcAbi } from "@/lib/raffle/contract";
import { ORDER_SECONDS, orderHash, type Order } from "@/lib/raffle/order";
import { alone, blockTime, deployment, refusal, send } from "./chain";
import { Refusal } from "./http";

type Reason = {
  why: RegExp;
  /** It can never go away again, so a copy that is still on its way fails as well. */
  final: boolean;
  reason: string;
  /** All that the buyer reads. Usually the reason, and that nothing was charged. */
  words?: string;
  signature?: true;
};

/** Why a purchase is refused. The contract gives its reasons as names, and USDC as text. Nothing is charged in any of these cases. */
const REASONS: Reason[] = [
  { why: /^IsPaused$/, final: false, reason: "Purchases are paused right now." },
  { why: /^NotOnSale$/, final: true, reason: "This raffle has stopped selling." },
  { why: /^SellerCannotEnter$/, final: true, reason: "You can't enter your own raffle.", words: "You can't enter your own raffle." },
  { why: /^NotEnoughLeft$/, final: true, reason: "Someone just bought the last of these." },
  { why: /^ReservedForNewEntrants$/, final: false, reason: "The last Entry packages are kept for new entrants." },
  { why: /exceeds balance/i, final: false, reason: "Your wallet doesn't have enough USDC." },
  {
    why: /expired/i,
    final: true,
    reason: "That took too long to confirm.",
    words: "That took too long to confirm. Nothing was charged. Try again."
  },
  // Not final, because a wallet that is a contract can accept the same signature a moment later.
  { why: /invalid signature/i, final: false, reason: "USDC didn't accept your wallet's signature.", signature: true },
  {
    why: /blacklisted/i,
    final: false,
    reason: "USDC has blocked this wallet, so it can't pay.",
    words: "USDC has blocked this wallet, so it can't pay."
  },
  { why: /paused/i, final: false, reason: "USDC is paused right now." }
];
const UNKNOWN: Omit<Reason, "why"> = { final: false, reason: "This purchase wasn't accepted." };

/**
 * Several times what a purchase takes. A buyer's wallet can be a contract. USDC then asks it to check the signature, which can
 * use up any amount of gas at LABx's expense.
 */
const MOST_GAS = 800_000n;

/** Sends a purchase that the buyer signed. LABx pays the gas. The contract accepts each order once, so repeating is safe. */
export async function sendPurchase(
  { order, signature }: { order: Order; signature: Hex },
  secondLook = false
): Promise<{ data: Api["POST /api/raffles/purchase"]["data"]; now: number }> {
  if (order.terms !== RULES_HASH) {
    const reason = "The raffle rules have changed. Reload the page and read them again.";
    throw new Refusal(reason, 409, { reason, signature: false });
  }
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
    const no = REASONS.find(({ why }) => why.test(name) || why.test(reason)) ?? UNKNOWN;
    // Something has just changed, and a copy of this purchase may be on its way. Then only what can never change back is certain.
    if (secondLook && !no.final) throw tried.error;
    const words = no.words ?? `${no.reason} Nothing was charged.`;
    throw new Refusal(words, no.final ? 410 : 409, { reason: no.reason, signature: no.signature ?? false });
  }
  try {
    return { data: { hash: await send({ data: encodeFunctionData(purchase), mostGas: MOST_GAS }) }, now };
  } catch (error) {
    const no = refusal(error);
    // The node also counts what waits for the next block. There the payment is used, so a copy of this purchase is on its way.
    if (/authorization is used/i.test(no?.reason ?? "")) return { data: { hash: null }, now };
    // Or a block has come since the look. A second look tells whether it has ended this purchase for good.
    if (no && !secondLook) return sendPurchase({ order, signature }, true);
    throw error;
  }
}
