import { encodeFunctionData, formatEther, formatUnits, type Address, type Hex } from "viem";
import { publicSiteUrl } from "@/lib/operator";
import { bookProblems } from "@/lib/raffle/books";
import { raffleAbi, vrfAbi } from "@/lib/raffle/contract";
import { nextStep, RECOVERY_DELAY, sales, type NextStep, type Raffle } from "@/lib/raffle/raffle";
import { readIds, readPosition, readPurchases, readRaffle } from "@/lib/raffle/read";
import { chain, chainTime, deployment, gasPrice, keeper, refusal, RESERVE, send } from "./chain";
import { kindOf, log } from "./http";
import { mailLabx } from "./mail";
import { describeNft } from "./nft";

/**
 * Moves every raffle along: draws, pays out, calls off and refunds. It depends on no record of its own. The chain says what each
 * raffle needs, and the contract refuses a step that was already taken, so running twice or stopping halfway is harmless.
 */

/** Enough for several draws. With less, nothing is sent and LABx gets a mail. */
const LOW_FUNDS = 10n ** 16n;
/** Buyers refunded in one transaction, and transactions for one raffle in one run, so that others get their turn. */
const REFUNDS_AT_ONCE = 50;
const REFUND_BATCHES = 10;
const NEW_LISTING_SECONDS = 15 * 60;
/** Chainlink usually answers within three minutes. */
const SLOW_ANSWER_SECONDS = 60 * 60;
/** One failed run is usually a node's hiccup. What is still wrong after this long needs a person. */
const OVERDUE_SECONDS = 10 * 60;

/** A run stops starting new steps after this, well before Vercel would cut it off. The next one carries on. */
const BUDGET_MS = 40_000;

export type Outcome = { id: string; step: NextStep; result: "sent" | "waiting" | "failed" | "books-wrong"; reason?: string };
export type Report = { result: "done" | "low-funds" | "out-of-time"; raffles: number; unread: number; outcomes: Outcome[] };

/**
 * Since when this server has seen each trouble that was still there in its last run. Only mails depend on it, never a raffle, so
 * a new server that knows nothing yet does no harm.
 */
let troubles = new Map<string, number>();

/** Raffles that are over for good. They never change again, so there is no need to read them every minute. */
const over = new Set<string>();

/** Every raffle that may need something. One that cannot be read is left for the next run and never holds up the others. */
async function unfinished(): Promise<{ raffles: Raffle[]; now: number; unread: bigint[] }> {
  const { raffle: contract } = deployment();
  const ids = (await readIds(chain(), deployment())).filter(id => !over.has(`${contract}/${id}`));
  const [now, ...read] = await Promise.all([
    chainTime(),
    ...ids.map(id =>
      readRaffle(chain(), deployment(), id).catch(error => log("raffle-unread", { id: id.toString(), reason: kindOf(error) }))
    )
  ]);
  const raffles = read.filter(raffle => raffle !== null && raffle !== undefined);
  for (const raffle of raffles) if (nextStep(raffle, now) === "done") over.add(`${contract}/${raffle.id}`);
  const unread = ids.filter(id => !raffles.some(raffle => raffle.id === id));
  if (unread.length > 0 && raffles.length === 0) throw new Error("No raffle could be read.");
  return { raffles, now, unread };
}

export async function runRaffles(): Promise<Report> {
  const started = Date.now();
  const [{ raffles, now, unread }, balance] = await Promise.all([unfinished(), chain().getBalance({ address: keeper().address })]);
  const report: Report = { result: "done", raffles: raffles.length, unread: unread.length, outcomes: [] };
  const still = new Map<string, number>();
  const lasting = (trouble: string) => {
    still.set(trouble, troubles.get(trouble) ?? now);
    return now - still.get(trouble)! > OVERDUE_SECONDS;
  };
  for (const id of unread)
    if (lasting(`unread/${id}`))
      await warn(`unread/${id}`, `Raffle ${id} can't be read`, ["Nothing is done for it until it can.", link(id)]);

  const refill = `Send ETH to ${keeper().address} on ${chain().chain?.name}. It then carries on by itself.`;
  if (balance < LOW_FUNDS) {
    report.result = "low-funds";
    await warn("out-of-funds", "The draw runner is out of ETH", [
      `The draw runner has ${formatEther(balance)} ETH left and has stopped.`,
      refill
    ]);
  } else {
    if (balance < RESERVE)
      await warn("low-funds", "The draw runner is low on ETH", [
        `The draw runner has ${formatEther(balance)} ETH left. It no longer pays for purchases, and it stops below ${formatEther(LOW_FUNDS)}.`,
        refill
      ]);
    // One at a time, because they all go out from one wallet, and whoever has waited longest first.
    for (const raffle of [...raffles].sort((a, b) => dueSince(a) - dueSince(b) || Number(a.id - b.id))) {
      if (Date.now() - started > BUDGET_MS) {
        report.result = "out-of-time";
        break;
      }
      const step = nextStep(raffle, now);
      const id = raffle.id.toString();
      const outcome = await advance(raffle, now).catch(error => ({ result: "failed", reason: kindOf(error) }) as const);
      if (!outcome) continue;
      report.outcomes.push({ id, step, ...outcome });
      const { result, reason } = outcome;
      if (result === "books-wrong")
        await warn(`books-wrong/${id}`, `Raffle ${id} does not add up`, [`It will not be drawn. What is wrong: ${reason}.`, link(id)]);
      if (result === "waiting") await warn(`waiting/${id}/${step}`, `Raffle ${id} is stuck`, [`${reason}`, link(id)]);
      // A step that is sent is gone the next time, unless what LABx sends never reaches a block.
      const since = raffle.phase === "cancelled" || result !== "failed" ? null : dueSince(raffle);
      const late = lasting(`${step}/${id}`) || (since !== null && now - since > OVERDUE_SECONDS);
      if (late && (result === "failed" || result === "sent")) {
        const why = result === "failed" ? `keeps failing (${reason})` : "is sent every time but does not take effect";
        await warn(`failed/${id}/${step}`, `Raffle ${id} is not moving`, [`The step "${step}" ${why}.`, link(id)]);
      }
    }
  }
  // What this run did not get to is as it was.
  troubles = report.result === "done" ? still : new Map([...troubles, ...still]);
  await Promise.all(raffles.filter(({ listedAt }) => now - listedAt < NEW_LISTING_SECONDS).map(announce));
  log("runner", report);
  return report;
}

type Result = Pick<Outcome, "result" | "reason">;

/** When the step a raffle needs now first became possible. The contract does not say when a raffle was called off. */
function dueSince({ phase, endsAt, since, listedAt }: Raffle): number {
  if (phase === "cancelled") return listedAt;
  if (phase === "drawn") return since;
  return phase === "drawing" ? since + RECOVERY_DELAY : endsAt;
}

/** The contract refused, because the NFT cannot move. Trying again on every run is all there is to do. */
const stuck = (reason: string) => (error: unknown) => {
  if (!refusal(error)) throw error;
  return { result: "waiting", reason } as const;
};

/** Takes the next step of one raffle. Returns null when there is nothing for LABx to do. */
async function advance(raffle: Raffle, now: number): Promise<Result | null> {
  const { id } = raffle;
  const take = async (functionName: "settle" | "cancel" | "returnNft"): Promise<Result> => {
    await send({ data: encodeFunctionData({ abi: raffleAbi, functionName, args: [id] }) });
    return { result: "sent" };
  };
  switch (nextStep(raffle, now)) {
    case "sell":
    case "done":
      return null;
    case "chainlink":
      if (now - raffle.since < SLOW_ANSWER_SECONDS) return null;
      return { result: "waiting", reason: "Chainlink has not answered for over an hour. After 3 days, everyone is refunded." };
    case "draw":
      return draw(raffle);
    case "cancel":
      return take("cancel");
    case "refund":
      return refund(raffle);
    case "settle":
      // Once a delivery has failed, this fails until the NFT can move again or the three days are over.
      if (!raffle.deliveryFailed) return take("settle");
      return take("settle").catch(stuck("The NFT cannot be sent to the winner. After 3 days, everyone is refunded instead."));
    case "return-nft":
      return take("returnNft").catch(stuck("The NFT cannot be sent back to its seller yet."));
  }
}

async function draw(raffle: Raffle): Promise<Result> {
  // The books must be right before anyone can win.
  const problems = bookProblems(raffle, await readPurchases(chain(), deployment(), raffle));
  if (problems.length > 0) return { result: "books-wrong", reason: problems.join(", ") };
  const { raffle: address, vrf } = deployment();
  const [price, gas] = await Promise.all([gasPrice(), chain().readContract({ address, abi: raffleAbi, functionName: "CALLBACK_GAS" })]);
  // Chainlink's fee for the most this transaction can pay for gas. The contract returns what is not needed.
  const value = await chain().readContract({
    address: vrf,
    abi: vrfAbi,
    functionName: "estimateRequestPriceNative",
    args: [gas, 1, price.maxFeePerGas]
  });
  await send({ data: encodeFunctionData({ abi: raffleAbi, functionName: "draw", args: [raffle.id] }), value }, price);
  return { result: "sent" };
}

async function refund(raffle: Raffle): Promise<Result> {
  const purchases = await readPurchases(chain(), deployment(), raffle);
  const buyers = [...new Set(purchases.map(({ buyer }) => buyer))];
  const positions = await Promise.all(buyers.map(buyer => readPosition(chain(), deployment(), raffle.id, buyer)));
  const unpaid = buyers.filter((_, index) => positions[index].paid > 0n).slice(0, REFUNDS_AT_ONCE * REFUND_BATCHES);
  for (let start = 0; start < unpaid.length; start += REFUNDS_AT_ONCE) {
    const batch: Address[] = unpaid.slice(start, start + REFUNDS_AT_ONCE);
    await send({ data: encodeFunctionData({ abi: raffleAbi, functionName: "refund", args: [raffle.id, batch] }) });
  }
  return { result: "sent" };
}

const link = (id: bigint | string) => `${publicSiteUrl()}/raffle/${id}`;

/** At most one mail a day about the same trouble. */
export async function warn(what: string, subject: string, lines: string[]): Promise<void> {
  log("runner-warning", { what });
  await mailLabx({
    key: `${scope()}/${what}/${new Date().toISOString().slice(0, 10)}`,
    subject: `LABx: ${subject}`,
    text: lines.join("\n\n")
  });
}

const scope = (): Hex => deployment().raffle;

/** Tells LABx about a new raffle. Listing needs no approval, so this is how LABx hears of one it may want to stop. */
async function announce(raffle: Raffle): Promise<void> {
  const nft = await describeNft(raffle.nft, raffle.tokenId);
  const packages = raffle.packages.map(
    ({ tier, price, entries, supply }) => `${tier}: ${formatUnits(price, 6)} USDC, ${entries} entries, ${supply} for sale`
  );
  await mailLabx({
    key: `${scope()}/listed/${raffle.id}`,
    subject: `LABx: new raffle for ${nft.name}`,
    text: [
      `${nft.name} (${nft.collection}, verified by ${nft.verifiedBy.source})`,
      `Seller: ${raffle.seller}`,
      `Minimum entrants: ${raffle.minEntrants}`,
      raffle.openEnded ? "No end date" : `Ends: ${new Date(raffle.endsAt * 1000).toUTCString()}`,
      ...packages,
      `If everything sells: ${formatUnits(sales({ packages: raffle.packages.map(p => ({ ...p, sold: p.supply })) }), 6)} USDC`,
      link(raffle.id)
    ].join("\n")
  });
}
