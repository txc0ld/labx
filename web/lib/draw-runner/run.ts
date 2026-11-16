import { encodeFunctionData, parseEther, parseGwei, type Address, type Hex } from "viem";
import type { Store } from "../points";
import { raffleAbi } from "../chain/abi";
import type { PreparedAction, RaffleSnapshot } from "../chain/types";
import { assertRunnerCall, nextRunnerAction, SNAPSHOT_BATCH, type RunnerAction, type ScanResult } from "./decide";
import { errorCategory, within, type ErrorCategory } from "./errors";
import { sameAddress } from "../chain/validation";

export const RUN_MS = 56_000;
/** All chain and store work ends this long before the run deadline, which leaves time for the cursor write and the report. */
export const FINISH_RESERVE_MS = 4_000;
/** A send starts only with at least this much of the run left, so its broadcast and receipt wait fit. */
export const SEND_MIN_REMAINING_MS = 25_000;
export const SEND_TIMEOUT_MS = 10_000;
const CURSOR_WRITE_MS = 2_000;
export const MAX_SENDS = 6;
/** Most raffles one run reads. Two runs, about ten minutes apart, read every raffle at or above the low-water mark while there are at most twice this many. */
export const SCAN_LIMIT = 500;
/** The scan stops reading raffles after this long, so the steps it finds still have time to run. */
export const SCAN_MS = 20_000;
/** The scan, with its block and count reads, also ends this long before a send would have too little time, which leaves time to check the first step it finds. */
export const SCAN_MARGIN_MS = 5_000;
/** The scan always gets at least this long, so a run that started slowly still reads some raffles. */
export const SCAN_FLOOR_MS = 2_000;
export const MIN_BALANCE = parseEther("0.01");
export const MAX_FEE_PER_GAS = parseGwei("50");
/**
 * Largest gas limit the runner signs for each call. snapshot(100) measured about 4.9M gas locally. On Sepolia raffle 3,
 * close used 34,698 and requestRandomness 649,603 against the real VRF coordinator, so its cap leaves room for the estimate plus a fifth.
 */
export const GAS_CAP: Readonly<Record<RunnerAction["kind"], bigint>> = {
  close: 400_000n,
  snapshot: 7_000_000n,
  requestRandomness: 1_200_000n,
  settle: 400_000n
};
/** The vercel.json schedule runs every five minutes on the clock. */
export const LEASE_BUCKET_MS = 300_000;
const CURSOR_KEY = "draw-runner:cursor";
/**
 * "<contract>:<id>" or "<contract>:<id>:<listed ids>": every raffle below id was settled or cancelled when a scan read
 * it, except the listed ones (ascending, comma-separated), which were not. The list shares the mark's value, so the two
 * are always written together.
 */
const LOW_WATER_KEY = "draw-runner:low-water";
/**
 * The earlier runner's record of its last send, { runner, nonce, hash, maxFeePerGas, maxPriorityFeePerGas }. It is read
 * as slot 0 of its nonce and never written.
 */
const LAST_SEND_KEY = "draw-runner:last-send";
/**
 * Slot `slot` of the record for `nonce`: the hash and fees of one transaction the runner signed at that nonce, written
 * once with setIfAbsent. Each send takes the first empty slot from 1, so a write that commits after its run stopped
 * waiting for it can only fill an empty slot, never remove a recorded send.
 */
const sendKey = (runner: Address, nonce: number, slot: number) => `draw-runner:send:${runner.toLowerCase()}:${nonce}:${slot}`;
/** Most sends the runner records for one nonce. A run that would sign another sends nothing and stops with record-full. */
const MAX_RECORDED_SENDS = 16;

export type Quote = { gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
/** A signed transaction that has not been broadcast. */
export type SignedTransaction = { hash: Hex; serializedTransaction: Hex };
export type SendResult =
  | { kind: "sent"; hash: Hex }
  /** The node answered with an error, so the transaction is in no pool. */
  | { kind: "refused"; error: ErrorCategory }
  /** The transaction may or may not be in a pool. */
  | { kind: "unknown"; hash: Hex; error: ErrorCategory };

/** Chain access for one run. The viem implementation lives in ./chain. */
export type DrawChain = {
  runner: Address;
  contract: Address;
  /** Owner, pending owner, treasuries, and the Safe owners and modules of any of them with code, two levels down. Throws when any of them cannot be read. */
  privilegedAddresses(): Promise<readonly Address[]>;
  /**
   * Pins a block, reads the raffle count and up to `limit` raffles from `cursor`, among the `open` raffles listed below
   * `lowWater` and every raffle from it, and returns those that may need a step and the new low-water mark and list.
   * Everything before the final block check stops after `timeoutMs`.
   */
  scan(cursor: bigint, lowWater: bigint, open: readonly bigint[], limit: number, timeoutMs: number): Promise<ScanResult>;
  read(id: bigint): Promise<RaffleSnapshot>;
  /** Builds and simulates at a pinned block. Throws when the step no longer applies. */
  prepare(action: RunnerAction): Promise<PreparedAction>;
  balance(): Promise<bigint>;
  nonces(): Promise<{ latest: number; pending: number }>;
  /** Current fees and a gas limit from a fresh estimate. Throws when the estimate fails, for example because someone else took the step. */
  quote(prepared: PreparedAction): Promise<Quote>;
  /** Whether the node holds `hash` as the runner's own unmined transaction at `nonce`. False when it does not know the hash. */
  pendingAt(hash: Hex, nonce: number): Promise<boolean>;
  /** Signs with the quote at `nonce`. Nothing leaves the process. */
  sign(prepared: PreparedAction, nonce: number, quote: Quote): Promise<SignedTransaction>;
  /** Broadcasts a signed transaction, waiting at most timeoutMs for the node. */
  broadcast(signed: SignedTransaction, timeoutMs: number): Promise<SendResult>;
  /** Throws when no receipt arrives within timeoutMs, or when another transaction took the nonce. */
  wait(hash: Hex, timeoutMs: number): Promise<"succeeded" | "reverted">;
};

export type RunOutcome = "succeeded" | "reverted" | "unknown" | "failed" | "skipped" | "low-funds" | "gas-cap";
/** "Refused" marks a prepared call that the runner's own allowlist rejected. */
export type RunItem = {
  id: string;
  action: RunnerAction["kind"];
  hash: Hex | null;
  outcome: RunOutcome;
  error: ErrorCategory | "Refused" | null;
};
export type RunStatus =
  | "complete"
  | "busy"
  | "send-cap"
  | "deadline"
  | "low-funds"
  | "fee-cap"
  | "pending-transaction"
  | "record-full"
  | "send-failed"
  | "interrupted";
export type RunReport = { ok: boolean; status: RunStatus; runner: Address; sends: number; items: RunItem[]; nextCursor: string | null };
const HEALTHY: ReadonlySet<RunStatus> = new Set(["complete", "busy", "send-cap", "deadline"]);

/**
 * Lease keys for every five-minute bucket that [start, deadline] touches. Two runs whose intervals share an instant
 * both hold that instant's bucket, so the atomic setIfAbsent lets only one of them run. A run that starts on schedule
 * ends inside its own bucket and writes one row.
 */
export function leaseKeys(start: number, deadline: number): string[] {
  const first = Math.floor(start / LEASE_BUCKET_MS),
    last = Math.floor(deadline / LEASE_BUCKET_MS);
  return Array.from({ length: last - first + 1 }, (_, offset) => `draw-runner:lease:5m:${first + offset}`);
}

/** Balance a send needs: every unit of its gas limit at the maximum fee, plus a tenth for fee movement before it lands. */
export function requiredBalance(quote: Quote): bigint {
  return (quote.gasLimit * quote.maxFeePerGas * 11n) / 10n;
}

/** Nodes accept a transaction at a pending nonce only when its max fee and its tip are both at least a tenth higher. */
const bumped = (fee: bigint) => (fee * 11n + 9n) / 10n;
const larger = (left: bigint, right: bigint) => (left > right ? left : right);

type RecordedSend = { hash: Hex; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

/**
 * The transaction a slot of the record lists for this runner at `nonce`, or null. Slot 0, the earlier runner's record,
 * lists its send only when it names this runner and nonce. A value that is unreadable or malformed lists none.
 */
function slotSend(raw: string | null, slot: number, runner: Address, nonce: number): RecordedSend | null {
  let send: unknown;
  try {
    send = raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !send ||
    typeof send !== "object" ||
    (slot === 0 &&
      (!("runner" in send) ||
        typeof send.runner !== "string" ||
        !sameAddress(send.runner, runner) ||
        !("nonce" in send) ||
        send.nonce !== nonce)) ||
    !("hash" in send) ||
    typeof send.hash !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(send.hash) ||
    !("maxFeePerGas" in send) ||
    typeof send.maxFeePerGas !== "string" ||
    !/^\d{1,30}$/.test(send.maxFeePerGas) ||
    !("maxPriorityFeePerGas" in send) ||
    typeof send.maxPriorityFeePerGas !== "string" ||
    !/^\d{1,30}$/.test(send.maxPriorityFeePerGas)
  )
    return null;
  return { hash: send.hash as Hex, maxFeePerGas: BigInt(send.maxFeePerGas), maxPriorityFeePerGas: BigInt(send.maxPriorityFeePerGas) };
}

/** The saved mark and its list. A malformed mark, or a list that is not ascending below the mark, starts the scan over from the first raffle. */
function savedMark(value: string | null): { lowWater: bigint; open: bigint[] } {
  const fields = value?.match(/^([1-9]\d{0,77})(?::([1-9]\d{0,77}(?:,[1-9]\d{0,77})*))?$/);
  const lowWater = fields ? BigInt(fields[1]) : 1n,
    open = fields?.[2]?.split(",").map(id => BigInt(id)) ?? [];
  return open.every((id, index) => id < lowWater && (index === 0 || open[index - 1] < id))
    ? { lowWater, open }
    : { lowWater: 1n, open: [] };
}

/**
 * Fees that replace `held`, the recorded send the node holds, once the suggested max fee has risen past its own. Null
 * before. They outbid every recorded send the suggestion has passed, so a node holding any of those takes the
 * replacement. A send still priced at or above the suggestion may yet be mined, so it is not outbid. Nor is a send other
 * than `held` that only a max fee over the cap would outbid, so that send cannot keep `held` from being replaced.
 */
function replacementQuote(sends: readonly RecordedSend[], held: RecordedSend, quote: Quote): Quote | null {
  if (quote.maxFeePerGas <= held.maxFeePerGas) return null;
  const passed = sends.filter(
    send => send.maxFeePerGas < quote.maxFeePerGas && (send === held || bumped(send.maxFeePerGas) <= MAX_FEE_PER_GAS)
  );
  const highest = (fee: "maxFeePerGas" | "maxPriorityFeePerGas") => passed.reduce((top, send) => larger(top, send[fee]), 0n);
  return {
    gasLimit: quote.gasLimit,
    maxFeePerGas: larger(quote.maxFeePerGas, bumped(highest("maxFeePerGas"))),
    maxPriorityFeePerGas: larger(quote.maxPriorityFeePerGas, bumped(highest("maxPriorityFeePerGas")))
  };
}

export async function runDraw({
  chain,
  store,
  now,
  deadline
}: {
  chain: DrawChain;
  store: Store;
  now: () => number;
  deadline: number;
}): Promise<RunReport> {
  const workEnd = deadline - FINISH_RESERVE_MS;
  const bounded = <T>(work: Promise<T>) => within(work, workEnd - now());
  const started = now();
  const leased = await bounded(
    store.setIfAbsent(Object.fromEntries(leaseKeys(started, deadline).map(key => [key, new Date(started).toISOString()])))
  );
  const report: RunReport = { ok: true, status: "complete", runner: chain.runner, sends: 0, items: [], nextCursor: null };
  if (!leased) return { ...report, status: "busy" };
  if ((await bounded(chain.balance())) < MIN_BALANCE) return { ...report, ok: false, status: "low-funds" };

  const [savedCursor, savedLowWater] = await bounded(Promise.all([store.get(CURSOR_KEY), store.get(LOW_WATER_KEY)]));
  const savedId = (value: string | null) => (value && /^[1-9]\d{0,77}$/.test(value) ? BigInt(value) : 1n);
  // The mark names its contract, so a mark saved for another deployment is ignored.
  const markPrefix = `${chain.contract.toLowerCase()}:`;
  const { lowWater, open } = savedMark(savedLowWater?.startsWith(markPrefix) ? savedLowWater.slice(markPrefix.length) : null);
  // The scan, including its block and count reads, ends early enough that the first step it finds can still be sent.
  const scanMs = Math.max(SCAN_FLOOR_MS, Math.min(SCAN_MS, deadline - SEND_MIN_REMAINING_MS - SCAN_MARGIN_MS - now()));
  const scan = await bounded(chain.scan(savedId(savedCursor), lowWater, open, SCAN_LIMIT, scanMs));
  let nextCursor = scan.nextCursor;
  // Progress means a raffle's check finished, or a scan that found nothing to do still read some raffles.
  let progressed = scan.candidates.length === 0 && scan.readCount > 0;
  // A scan that ran out of time or hit a failed read still hands over the raffles it read; the cursor resumes after them.
  if (scan.stop) report.status = scan.stop;
  // A failed scan read stays in the report even when the run later stops for another reason.
  const stop = (status: RunStatus, id: bigint) => {
    if (HEALTHY.has(report.status)) report.status = status;
    nextCursor = id;
  };
  raffles: for (const id of scan.candidates) {
    const record = (action: RunnerAction, hash: Hex | null, outcome: RunOutcome, error: RunItem["error"]) => {
      progressed = true;
      report.items.push({ id: id.toString(), action: action.kind, hash, outcome, error });
    };
    // Counting costs gas per lot (about 230,000 each on Sepolia after its October 2026 repricing), so a batch whose
    // quote is over the cap is halved until it fits, down to one lot, and the size that fits is kept for this raffle.
    let batch = SNAPSHOT_BATCH;
    // The step this run last saw confirmed for this raffle, and the count position it was sent from.
    let confirmed: { kind: RunnerAction["kind"]; lotCursor: bigint } | null = null;
    try {
      for (;;) {
        if (deadline - now() < SEND_MIN_REMAINING_MS) {
          stop("deadline", id);
          break raffles;
        }
        const read = await bounded(chain.read(id));
        const next = nextRunnerAction(read, chain.runner);
        if (!next) {
          progressed = true;
          break;
        }
        const action: RunnerAction = next.kind === "snapshot" ? { ...next, maxSteps: batch } : next;
        // A confirmed step changes the phase or moves the count on. A read that calls for it again from the same position
        // came from a node behind that step's block, so the raffle is left for a later run and the step is not sent twice.
        if (confirmed !== null && confirmed.kind === action.kind && confirmed.lotCursor === read.raffle.lotCursor) {
          record(action, null, "skipped", null);
          break;
        }
        if (report.sends >= MAX_SENDS) {
          stop("send-cap", id);
          break raffles;
        }
        let prepared: PreparedAction;
        try {
          prepared = await bounded(chain.prepare(action));
        } catch (error) {
          // The step no longer applies, or it could not be checked. A revert carries no label.
          const category = errorCategory(error);
          // When a fresh read still calls for the same step, the revert will repeat every run, so the report is not ok.
          const repeats = nextRunnerAction(await bounded(chain.read(id)), chain.runner)?.kind === action.kind;
          record(action, null, repeats ? "failed" : "skipped", category === "Other" ? null : category);
          break;
        }
        try {
          assertRunnerCall(prepared, action, chain.contract);
        } catch {
          // The builder produced something other than the chosen step. Nothing is sent, and the report is not ok.
          record(action, null, "failed", "Refused");
          break;
        }
        // The nonce is read before the estimate and again after it. A runner transaction mined before both fails the
        // estimate, and one mined between them shows as a changed nonce, so the step never lands twice at the next nonce.
        const before = await bounded(chain.nonces());
        let quote: Quote;
        try {
          quote = await bounded(chain.quote(prepared));
        } catch (error) {
          const category = errorCategory(error);
          // Someone else took the step after the pinned simulation. Nothing was sent; go on to the next raffle.
          if (category === "EstimateGasRevert") {
            record(action, null, "skipped", category);
            break;
          }
          if (category === "InsufficientFunds") {
            record(action, null, "low-funds", category);
            break;
          }
          record(action, null, "failed", category);
          stop("interrupted", id + 1n);
          break raffles;
        }
        if (quote.maxFeePerGas > MAX_FEE_PER_GAS) {
          stop("fee-cap", id);
          break raffles;
        }
        if (quote.gasLimit > GAS_CAP[action.kind]) {
          if (action.kind === "snapshot" && batch > 1n) {
            // Each smaller batch is quoted on its own until one fits or one lot is left, and only that batch is read,
            // prepared and checked again before it is sent. A quote that fails ends the halving there.
            for (batch /= 2n; batch > 1n; batch /= 2n) {
              const smaller: PreparedAction = {
                ...prepared,
                action: { ...action, maxSteps: batch },
                data: encodeFunctionData({ abi: raffleAbi, functionName: "snapshot", args: [action.id, batch] })
              };
              const next = await bounded(chain.quote(smaller)).catch(() => null);
              if (!next || next.gasLimit <= GAS_CAP.snapshot) break;
            }
            continue;
          }
          record(action, null, "gas-cap", null);
          break;
        }
        // An unaffordable step is left for a later run. Cheaper steps on later raffles still go ahead.
        if ((await bounded(chain.balance())) < requiredBalance(quote)) {
          record(action, null, "low-funds", null);
          break;
        }
        // The second read decides what is sent, so a transaction that reached the pool during the estimate is seen.
        const nonce = await bounded(chain.nonces());
        if (nonce.latest !== before.latest) {
          stop("pending-transaction", id);
          break raffles;
        }
        // Every transaction the runner signed at this nonce stays its own until the nonce is used. The record lists them in
        // slot 0 and in slots from 1 up to the first empty one, `free`, which a send takes. A failed read sends nothing.
        let sends: RecordedSend[],
          free = 1;
        try {
          const raws = await bounded(Promise.all([store.get(LAST_SEND_KEY), store.get(sendKey(chain.runner, nonce.latest, 1))]));
          while (raws[free] !== null && ++free <= MAX_RECORDED_SENDS)
            raws.push(await bounded(store.get(sendKey(chain.runner, nonce.latest, free))));
          sends = raws.map((raw, slot) => slotSend(raw, slot, chain.runner, nonce.latest)).filter(send => send !== null);
        } catch (error) {
          record(action, null, "failed", errorCategory(error));
          stop("interrupted", id);
          break raffles;
        }
        let held: RecordedSend | undefined;
        if (nonce.pending !== nonce.latest) {
          // Only one of the runner's own recorded sends, alone in the pool, is replaced, and only once fees have risen past
          // it. A transaction that took its place, such as an operator's cancellation, is waited for. So is a failed read.
          for (const send of nonce.pending === nonce.latest + 1 ? [...sends].reverse() : []) {
            if (await bounded(chain.pendingAt(send.hash, nonce.latest)).catch(() => false)) {
              held = send;
              break;
            }
          }
          const replacement = held ? replacementQuote(sends, held, quote) : null;
          if (!replacement) {
            stop("pending-transaction", id);
            break raffles;
          }
          if (replacement.maxFeePerGas > MAX_FEE_PER_GAS) {
            stop("fee-cap", id);
            break raffles;
          }
          if ((await bounded(chain.balance())) < requiredBalance(replacement)) {
            record(action, null, "low-funds", null);
            break;
          }
          quote = replacement;
        }
        if (deadline - now() < SEND_MIN_REMAINING_MS) {
          stop("deadline", id);
          break raffles;
        }
        const signed = await chain.sign(prepared, nonce.latest, quote);
        // The transaction is stored before it is broadcast, so a later run knows it as its own whatever becomes of the
        // broadcast. One that cannot be stored is not broadcast. A slot that another write filled since the read is read
        // again and the next one tried. With every slot filled, a transaction the record does not list is not sent.
        const value = JSON.stringify({
          hash: signed.hash,
          maxFeePerGas: quote.maxFeePerGas.toString(),
          maxPriorityFeePerGas: quote.maxPriorityFeePerGas.toString()
        });
        try {
          for (let slot = free; !sends.some(send => send.hash === signed.hash); slot++) {
            if (slot > MAX_RECORDED_SENDS) {
              stop("record-full", id);
              break raffles;
            }
            const key = sendKey(chain.runner, nonce.latest, slot);
            if (await bounded(store.setIfAbsent({ [key]: value }))) break;
            const send = slotSend(await bounded(store.get(key)), slot, chain.runner, nonce.latest);
            if (send) sends.push(send);
          }
        } catch (error) {
          record(action, null, "failed", errorCategory(error));
          stop("interrupted", id);
          break raffles;
        }
        const sent = await chain.broadcast(signed, Math.min(SEND_TIMEOUT_MS, workEnd - now()));
        if (sent.kind === "refused") {
          if (sent.error === "InsufficientFunds") {
            record(action, null, "low-funds", sent.error);
            break;
          }
          record(action, null, "failed", sent.error);
          stop("send-failed", id + 1n);
          break raffles;
        }
        report.sends++;
        if (sent.kind === "unknown") {
          record(action, sent.hash, "unknown", sent.error);
          stop("pending-transaction", id);
          break raffles;
        }
        let outcome: "succeeded" | "reverted";
        try {
          outcome = await bounded(chain.wait(sent.hash, workEnd - now()));
        } catch (error) {
          record(action, sent.hash, "unknown", errorCategory(error));
          stop("pending-transaction", id);
          break raffles;
        }
        record(action, sent.hash, outcome, null);
        if (outcome === "reverted") break;
        confirmed = { kind: action.kind, lotCursor: read.raffle.lotCursor };
      }
    } catch {
      // A read failed or ran out of time. Resume after this raffle so one unreadable raffle cannot stall the scan.
      stop("interrupted", id + 1n);
      break;
    }
  }
  // A failed write keeps an earlier stop's status, which is the only trace of a fee-cap or pending-transaction stop.
  try {
    await within(
      Promise.all([
        store.set(CURSOR_KEY, nextCursor.toString()),
        store.set(LOW_WATER_KEY, `${markPrefix}${scan.lowWater}${scan.open.length ? `:${scan.open.join(",")}` : ""}`)
      ]),
      CURSOR_WRITE_MS
    );
  } catch {
    if (HEALTHY.has(report.status)) report.status = "interrupted";
  }
  // A run that hit its deadline without finishing a single check has stalled, so it is not ok.
  report.ok =
    HEALTHY.has(report.status) &&
    (report.status !== "deadline" || progressed) &&
    report.items.every(
      item => item.outcome === "succeeded" || (item.outcome === "skipped" && (item.error === null || item.error === "EstimateGasRevert"))
    );
  return { ...report, nextCursor: nextCursor.toString() };
}
