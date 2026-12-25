import { encodeFunctionData, formatEther, formatUnits, type Address, type Hex } from "viem";
import { bookProblems } from "@/lib/raffle/books";
import { raffleAbi, vrfAbi } from "@/lib/raffle/contract";
import { network } from "@/lib/raffle/deployments";
import { canSellOut, isUnlimited, nextStep, RECOVERY_DELAY, sales, type NextStep, type Raffle } from "@/lib/raffle/raffle";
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
/** One failed run is usually a node's hiccup. What is still wrong after ten minutes, or fifty blocks, needs a person. */
const OVERDUE_SECONDS = 10 * 60;
const OVERDUE_BLOCKS = 50n;

/** A run stops starting new steps after this, well before Vercel would cut it off. The next one carries on. */
const BUDGET_MS = 40_000;

type Outcome = { id: string; step: NextStep; result: "sent" | "waiting" | "failed" | "books-wrong"; reason?: string };
type Report = { result: "done" | "low-funds" | "out-of-time"; raffles: number; unread: number; outcomes: Outcome[] };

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
  // Mails go out on the side, so that no raffle waits for one.
  const mails = unread.map(tellOfUnread);

  const refill = `Send ETH to ${keeper().address} on ${chain().chain?.name}. It then carries on by itself.`;
  if (balance < LOW_FUNDS) {
    report.result = "low-funds";
    const says = `The draw runner has ${formatEther(balance)} ETH left and has stopped.`;
    mails.push(warn("out-of-funds", "The draw runner is out of ETH", [says, refill]));
  } else {
    if (balance < RESERVE) {
      const says = `The draw runner has ${formatEther(balance)} ETH left. It no longer pays for purchases, and it stops below ${formatEther(LOW_FUNDS)}.`;
      mails.push(warn("low-funds", "The draw runner is low on ETH", [says, refill]));
    }
    // One at a time, because they all go out from one wallet, and whoever has waited longest first.
    for (const raffle of [...raffles].sort((a, b) => dueSince(a) - dueSince(b) || Number(a.id - b.id))) {
      if (Date.now() - started > BUDGET_MS) {
        report.result = "out-of-time";
        break;
      }
      const result = await advance(raffle, now).catch(error => ({ result: "failed", reason: kindOf(error) }) as const);
      if (!result) continue;
      const outcome = { id: raffle.id.toString(), step: nextStep(raffle, now), ...result };
      report.outcomes.push(outcome);
      mails.push(tellOf(outcome, raffle, now));
    }
  }
  await Promise.all([...mails, ...raffles.filter(({ listedAt }) => now - listedAt < NEW_LISTING_SECONDS).map(announce)]);
  log("runner", report);
  return report;
}

type Result = Pick<Outcome, "result" | "reason">;

/** When the step a raffle needs now first became possible. The contract does not say when a raffle was called off. */
function dueSince({ phase, endsAt, since, listedAt }: Raffle): number {
  switch (phase) {
    case "open":
    case "settled":
      return endsAt;
    case "drawing":
      return since + RECOVERY_DELAY;
    case "drawn":
      return since;
    case "cancelled":
      return listedAt;
  }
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

const link = (id: bigint | string) => `${network.site}/raffle/${id}`;

/**
 * A raffle as it was ten minutes ago, null when it did not exist yet, or undefined when that cannot be read. The chain knows
 * how long something has lasted, so a server that has just started does, too.
 */
async function earlier(id: bigint): Promise<Raffle | null | undefined> {
  try {
    const block = (await chain().getBlockNumber()) - OVERDUE_BLOCKS;
    return block > 0n ? await readRaffle(chain(), deployment(), id, block) : null;
  } catch {
    return undefined;
  }
}

/** Tells LABx about a raffle that could not be read, unless the node can still tell what it was like ten minutes ago. */
async function tellOfUnread(id: bigint): Promise<void> {
  if ((await earlier(id)) !== undefined) return;
  await warn(`unread/${id}`, `Raffle ${id} can't be read`, ["Nothing is done for it until it can.", link(id)]);
}

/** Tells LABx about a raffle that is stuck, or that has needed the same step for over ten minutes. */
async function tellOf({ id, step, result, reason }: Outcome, raffle: Raffle, now: number): Promise<void> {
  if (result === "books-wrong")
    return warn(`books-wrong/${id}`, `Raffle ${id} does not add up`, [`It will not be drawn. What is wrong: ${reason}.`, link(id)]);
  if (result === "waiting") return warn(`waiting/${id}/${step}`, `Raffle ${id} is stuck`, [`${reason}`, link(id)]);
  // The contract does not say when a raffle was called off.
  const late = raffle.phase === "cancelled" ? (await earlier(raffle.id))?.phase === "cancelled" : now - dueSince(raffle) > OVERDUE_SECONDS;
  if (!late) return;
  const says =
    result === "failed"
      ? `It failed again just now (${reason}), and LABx tries again every minute.`
      : "LABx has just sent it. If the raffle still doesn't move, what LABx sends isn't reaching the chain.";
  await warn(`late/${id}/${step}`, `Raffle ${id} is late`, [`It has needed the step "${step}" for over ten minutes. ${says}`, link(id)]);
}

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
    offer =>
      `${offer.tier}: ${formatUnits(offer.price, 6)} USDC, ${offer.entries} entries, ${isUnlimited(offer) ? "no limit" : `${offer.supply} for sale`}`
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
      ...(canSellOut(raffle)
        ? [`If everything sells: ${formatUnits(sales({ packages: raffle.packages.map(p => ({ ...p, sold: p.supply })) }), 6)} USDC`]
        : []),
      link(raffle.id)
    ].join("\n")
  });
}
