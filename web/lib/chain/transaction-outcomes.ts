import { bytesToHex, decodeFunctionData, erc20Abi, isHex, type Address, type Hex } from "viem";
import { raffleAbi } from "./abi";
import type { RaffleService, WalletSessionPort } from "./ports";
import type {
  CanonicalReceipt,
  Confirmation,
  PreparedAction,
  SubmittedAction,
  ObservedTransaction,
  OutcomeJournal,
  OutcomeLineage
} from "./types";
import { sameAddress } from "./validation";
import { isWalletRequestRejected } from "./wallet-errors";
import { isEarlierSend, isNotSent } from "./submission-errors";
import { transactionIntent } from "./pending-journal";

type TerminalConfirmation = Exclude<Confirmation, { kind: "pending" }>;
export type TransactionOutcome = { id: string; account: Address } & (
  | { kind: "submitting" }
  | { kind: "rejected"; message: string }
  | { kind: "overflow"; message: string }
  | { kind: "recovery"; hash: Hex }
  | { kind: "unverified"; hash: Hex; message: string }
  | { kind: "checking" | "pending"; submitted: SubmittedAction }
  | { kind: "terminal"; submitted: SubmittedAction; confirmation: TerminalConfirmation }
  | {
      kind: "error";
      message: string;
      submitted: SubmittedAction | null;
      /** Nothing was sent and no pending record remains; the message is one plain sentence. */ notSent?: true;
    }
);
export type OutcomeStorage = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
const EMPTY: readonly TransactionOutcome[] = [];
export function transactionMeaning(service: Pick<RaffleService, "manifest">, submitted: SubmittedAction) {
  if (submitted.chainId !== service.manifest.chainId || !submitted.to || !sameAddress(submitted.to, service.manifest.address)) return null;
  try {
    const decoded = decodeFunctionData({ abi: raffleAbi, data: submitted.data });
    const id = decoded.args?.[0];
    return typeof id === "bigint"
      ? {
          raffleId: id,
          purchase: decoded.functionName === "buyPack" || decoded.functionName === "buyPackWithEth",
          action: decoded.functionName
        }
      : null;
  } catch {
    return null;
  }
}
/** Whether a transaction approves this deployment's USDC for the raffle contract, as the checkout's exact approval does. */
export function isUsdcApproval(service: Pick<RaffleService, "manifest">, submitted: SubmittedAction) {
  if (submitted.chainId !== service.manifest.chainId || !submitted.to || !sameAddress(submitted.to, service.manifest.usdc)) return false;
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: submitted.data });
    return decoded.functionName === "approve" && sameAddress(decoded.args[0], service.manifest.address);
  } catch {
    return false;
  }
}
export function sameSubmittedIntent(left: SubmittedAction, right: SubmittedAction) {
  return (
    left.chainId === right.chainId &&
    sameAddress(left.account, right.account) &&
    (left.to === null ? right.to === null : right.to !== null && sameAddress(left.to, right.to)) &&
    left.data.toLowerCase() === right.data.toLowerCase() &&
    left.value === right.value
  );
}
function outcomeHash(outcome: TransactionOutcome): Hex | null {
  return "submitted" in outcome ? (outcome.submitted?.hash ?? null) : "hash" in outcome ? outcome.hash : null;
}
type OutcomeService = Pick<
  RaffleService,
  | "manifest"
  | "submit"
  | "resume"
  | "confirm"
  | "inspectOutcome"
  | "pending"
  | "settlePending"
  | "hashReplaced"
  | "captureOutcomeLineage"
  | "retainOutcome"
  | "acknowledgeOutcome"
>;
export function createTransactionOutcomes(service: OutcomeService, storage: () => OutcomeStorage = () => window.localStorage) {
  const prefix = `labx:outcome:v1:${service.manifest.chainId}:${service.manifest.address.toLowerCase()}:${service.manifest.runtimeCodeHash.toLowerCase()}:`;
  const listeners = new Set<() => void>();
  const records = new Map<string, readonly TransactionOutcome[]>();
  const loaded = new Set<string>(),
    refreshed = new Set<string>(),
    submitting = new Set<string>();
  const acknowledged = new Map<string, string>();
  const checking = new Map<string, Promise<TransactionOutcome>>(),
    inspections = new Map<string, Promise<TransactionOutcome>>();
  const redirects = new Map<string, string>();
  const recoveries = new Map<string, Promise<void>>();
  const verified = new Map<string, { id: string; nonce: number; observed: ObservedTransaction | null }>();
  const lineages = new Map<string, OutcomeLineage>();
  const handledPointers = new Map<string, string>();
  const rescan = new Set<string>();
  const observed = new Map<Address, number>();
  // The wallet port of each observed account, so a rescan can settle its unfinished outcomes from the chain.
  const observerWallets = new Map<string, WalletSessionPort>();
  const unfinishedChecks = new Map<string, Promise<void>>();
  // How many sends stopped because an earlier cleared request may have landed, so pages showing it can re-read the chain.
  const earlierSends = new Map<string, number>();
  // Hashes whose pending record or unfinished outcome a nonce read in this tab cleared, and how many sends of each account
  // the chain showed replaced or dropped that way, so pages showing it say so and re-read the chain.
  const clearedHashes = new Set<string>();
  const replacedSends = new Map<string, number>();
  let sequence = 0;
  const accountKey = (account: Address) => account.toLowerCase();
  const checkpointKey = (account: Address, id: string) => `${prefix}${accountKey(account)}:${id.toLowerCase()}`;
  const getSnapshot = (account: Address) => records.get(accountKey(account)) ?? EMPTY;
  function identity(account: Address, id: string): string {
    let current = id.toLowerCase();
    for (
      let next = redirects.get(checkpointKey(account, current));
      next && next !== current;
      next = redirects.get(checkpointKey(account, current))
    )
      current = next;
    return current;
  }
  function findHash(account: Address, hash: Hex) {
    return getSnapshot(account).find(item => outcomeHash(item)?.toLowerCase() === hash.toLowerCase());
  }
  function findKnown(account: Address, hash: Hex) {
    const direct = findHash(account, hash),
      known = verified.get(checkpointKey(account, hash));
    return direct ?? (known ? getSnapshot(account).find(item => item.id === identity(account, known.id)) : undefined);
  }
  function remember(transaction: ObservedTransaction, id: string) {
    verified.set(checkpointKey(transaction.account, transaction.hash), { id, nonce: transaction.nonce, observed: transaction });
  }
  function stored(account: Address) {
    const target = storage(),
      accountPrefix = `${prefix}${accountKey(account)}:`;
    const hints: { id: Hex; hash: Hex }[] = [];
    if (target.length > 10_000) throw new Error("Browser recovery storage is too large to read safely.");
    for (let index = 0; index < target.length; index++) {
      const key = target.key(index);
      if (!key?.startsWith(accountPrefix)) continue;
      const id = key.slice(accountPrefix.length),
        hash = target.getItem(key)?.toLowerCase();
      if (
        id.length !== 66 ||
        !isHex(id, { strict: true }) ||
        id !== id.toLowerCase() ||
        !hash ||
        hash.length !== 66 ||
        !isHex(hash, { strict: true })
      )
        throw new Error("A transaction recovery checkpoint is invalid. Check wallet activity.");
      hints.push({ id, hash });
    }
    return hints;
  }
  function operationId(account: Address, hash: Hex) {
    const owned = findHash(account, hash);
    if (owned) return owned.id;
    let id = hash.toLowerCase();
    while (getSnapshot(account).some(item => item.id === id) || acknowledged.has(checkpointKey(account, id)))
      id = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    return id;
  }
  function notify() {
    for (const listener of listeners) listener();
  }
  function put(record: TransactionOutcome) {
    const id = identity(record.account, record.id),
      current = getSnapshot(record.account);
    const previous = current.find(item => item.id === id);
    if (acknowledged.has(checkpointKey(record.account, id))) return record;
    if (previous?.kind === "terminal") return previous;
    const next = { ...record, id };
    records.set(accountKey(record.account), previous ? current.map(item => (item.id === id ? next : item)) : [...current, next]);
    notify();
    return next;
  }
  function save(account: Address, id: string, hash: Hex) {
    const stableId = identity(account, id);
    if (acknowledged.has(checkpointKey(account, stableId))) return;
    const terminal = getSnapshot(account).find(item => item.id === stableId && item.kind === "terminal");
    if (terminal && outcomeHash(terminal)?.toLowerCase() !== hash.toLowerCase()) return;
    const target = storage(),
      key = checkpointKey(account, id),
      value = hash.toLowerCase();
    target.setItem(key, value);
    if (target.getItem(key) !== value) throw new Error("Transaction recovery checkpoint could not be saved.");
  }
  // A prior hash is authorized only by service-validated journal lineage.
  function retain(
    account: Address,
    requestedId: string,
    canonicalHash: Hex,
    nonce: number,
    persistence: { create: boolean; expectedHash: Hex },
    priorHash: Hex | null = null
  ) {
    if (priorHash && verified.has(checkpointKey(account, priorHash)) && verified.get(checkpointKey(account, priorHash))?.nonce !== nonce)
      priorHash = null;
    const hints = stored(account);
    const prior = priorHash ? findHash(account, priorHash) : undefined;
    const durable = priorHash ? hints.find(item => item.hash === priorHash.toLowerCase()) : undefined;
    const id = identity(account, prior?.id ?? durable?.id ?? requestedId);
    if (acknowledged.has(checkpointKey(account, id))) return id;
    const expected = [...verified.entries()].find(
      ([key, entry]) => key.startsWith(`${prefix}${accountKey(account)}:`) && identity(account, entry.id) === id
    );
    if (expected && expected[1].nonce !== nonce) throw new Error("The saved pointer does not match this operation's verified nonce.");
    const related = getSnapshot(account).filter(item => {
      const hash = outcomeHash(item),
        known = hash ? verified.get(checkpointKey(account, hash)) : undefined;
      return (
        item.id !== id &&
        (hash?.toLowerCase() === canonicalHash.toLowerCase() ||
          (priorHash !== null && hash?.toLowerCase() === priorHash.toLowerCase()) ||
          known?.nonce === nonce)
      );
    });
    const saved = storage().getItem(checkpointKey(account, id));
    if (
      saved !== null &&
      saved.toLowerCase() !== canonicalHash.toLowerCase() &&
      saved.toLowerCase() !== persistence.expectedHash.toLowerCase() &&
      saved.toLowerCase() !== priorHash?.toLowerCase()
    )
      throw new Error("The recovery checkpoint changed during reconciliation.");
    const persisted = persistence.create || saved !== null;
    if (persisted) save(account, id, canonicalHash);
    for (const hint of persisted ? hints : []) {
      if (
        hint.id === id ||
        (hint.hash !== canonicalHash.toLowerCase() &&
          (!priorHash || hint.hash !== priorHash.toLowerCase()) &&
          verified.get(checkpointKey(account, hint.hash))?.nonce !== nonce)
      )
        continue;
      const target = storage(),
        key = checkpointKey(account, hint.id);
      if (target.getItem(key)?.toLowerCase() !== hint.hash) throw new Error("The recovery checkpoint changed during reconciliation.");
      target.removeItem(key);
      if (target.getItem(key) !== null) throw new Error("The previous recovery checkpoint could not be updated.");
      const original = getSnapshot(account).find(item => item.id === hint.id),
        originalHash = original ? outcomeHash(original) : null;
      if (!originalHash || verified.get(checkpointKey(account, originalHash))?.nonce === nonce) redirects.set(key, id);
    }
    for (const item of related) redirects.set(checkpointKey(account, item.id), id);
    redirects.set(checkpointKey(account, requestedId), id);
    verified.set(checkpointKey(account, canonicalHash), {
      id,
      nonce,
      observed: verified.get(checkpointKey(account, canonicalHash))?.observed ?? null
    });
    if (priorHash)
      verified.set(checkpointKey(account, priorHash), {
        id,
        nonce,
        observed: verified.get(checkpointKey(account, priorHash))?.observed ?? null
      });
    if (related.length)
      records.set(
        accountKey(account),
        getSnapshot(account).filter(item => !related.includes(item))
      );
    return id;
  }
  function captureLineage(account: Address, hash: Hex) {
    const key = checkpointKey(account, hash);
    if (!lineages.has(key)) {
      const lineage = service.captureOutcomeLineage({ account, hash });
      if (lineage) lineages.set(key, lineage);
    }
  }
  function observeHint(account: Address, hint: { id: string; hash: Hex }) {
    const acknowledgedHash = acknowledged.get(checkpointKey(account, hint.id));
    if (acknowledgedHash) {
      if (acknowledgedHash !== hint.hash)
        throw new Error("An acknowledged checkpoint changed to unknown activity. Check wallet activity before continuing.");
      return;
    }
    captureLineage(account, hint.hash);
    const existing = getSnapshot(account).find(item => item.id === hint.id),
      previousHash = existing ? outcomeHash(existing) : null;
    if (previousHash && previousHash.toLowerCase() !== hint.hash) {
      const lineage = lineages.get(checkpointKey(account, previousHash));
      if (lineage) lineages.set(checkpointKey(account, hint.hash), lineage);
    }
    if (
      previousHash &&
      previousHash.toLowerCase() !== hint.hash &&
      (existing?.kind === "terminal" || !verified.has(checkpointKey(account, previousHash)))
    ) {
      const fork = findHash(account, hint.hash);
      if (!fork || fork.kind === "unverified")
        put({ id: fork?.id ?? operationId(account, hint.hash), hash: hint.hash, account, kind: "recovery" });
    } else if (!existing || (existing.kind !== "terminal" && (previousHash?.toLowerCase() !== hint.hash || existing.kind === "unverified")))
      put({ ...hint, account, kind: "recovery" });
  }
  function hydrate(account: Address) {
    const key = accountKey(account);
    if (loaded.has(key)) return;
    try {
      const hints = stored(account);
      loaded.add(key);
      // A receipt confirmed here has nothing left to verify, so only the other saved checkpoints count toward one load.
      const confirmed = new Set(
        getSnapshot(account).flatMap(item =>
          item.kind === "terminal" && item.confirmation.kind === "confirmed" ? [`${item.id}:${item.submitted.hash.toLowerCase()}`] : []
        )
      );
      const open = hints.filter(hint => !confirmed.has(`${hint.id}:${hint.hash}`));
      for (const hint of open.slice(0, 100)) observeHint(account, hint);
      if (open.length > 100)
        put({
          id: "overflow",
          account,
          kind: "overflow",
          message:
            "More saved transactions need verification. Acknowledge verified receipts to load the next batch before submitting another action."
        });
      else if (getSnapshot(account).some(item => item.kind === "overflow")) {
        records.set(
          key,
          getSnapshot(account).filter(item => item.kind !== "overflow")
        );
        notify();
      }
      // Every saved checkpoint read cleanly, so an earlier storage failure no longer applies.
      if (getSnapshot(account).some(item => item.id === "storage-error")) {
        records.set(
          key,
          getSnapshot(account).filter(item => item.id !== "storage-error")
        );
        notify();
      }
    } catch (error) {
      put({
        id: "storage-error",
        account,
        kind: "error",
        submitted: null,
        message: error instanceof Error ? error.message : "Transaction recovery storage is unavailable."
      });
    }
  }
  function terminalOutcome(account: Address, id: string, confirmation: TerminalConfirmation) {
    const original = [...verified.entries()].find(
      ([key, entry]) =>
        key.startsWith(`${prefix}${accountKey(account)}:`) &&
        identity(account, entry.id) === identity(account, id) &&
        entry.nonce === confirmation.receipt.nonce &&
        entry.observed !== null
    )?.[1].observed;
    const canonical: TerminalConfirmation =
      original && !sameSubmittedIntent(original, confirmation.receipt)
        ? {
            kind: "replaced",
            hash: confirmation.receipt.hash,
            receipt: confirmation.receipt,
            reason: "The wallet replaced the original transaction with a different action."
          }
        : confirmation;
    return put({ id, account, kind: "terminal", submitted: canonical.receipt, confirmation: canonical });
  }
  // releaseApprovals reads every row after each receipt a load confirms, so each receipt's calldata is decoded only once.
  const receiptRoles = new WeakMap<SubmittedAction, "approval" | "purchase" | null>();
  function receiptRole(submitted: SubmittedAction) {
    let role = receiptRoles.get(submitted);
    if (role === undefined) {
      role = isUsdcApproval(service, submitted) ? "approval" : transactionMeaning(service, submitted)?.purchase ? "purchase" : null;
      receiptRoles.set(submitted, role);
    }
    return role;
  }
  /**
   * An exact USDC approval's saved checkpoint matters only until its purchase: once a purchase with a higher nonce has a
   * canonical receipt, the allowance is on chain and the purchase keeps its own receipt. A load that could not read every
   * saved checkpoint releases each approval it read, to make room for the rest. The checkpoint goes under the journal lock
   * as acknowledgment would take it, so a pending record at or below its nonce keeps it; the row stays until Dismiss or a
   * reload.
   */
  async function releaseApprovals(account: Address) {
    const rows = getSnapshot(account),
      overflow = rows.some(item => item.kind === "overflow");
    const purchased = Math.max(
      -1,
      ...rows.flatMap(item =>
        item.kind === "terminal" && item.confirmation.receipt.status === "success" && receiptRole(item.submitted) === "purchase"
          ? [item.confirmation.receipt.nonce]
          : []
      )
    );
    let released = false;
    for (const item of rows) {
      if (
        item.kind !== "terminal" ||
        receiptRole(item.submitted) !== "approval" ||
        (!overflow && item.confirmation.receipt.nonce >= purchased)
      )
        continue;
      const key = checkpointKey(account, item.id),
        hash = item.submitted.hash.toLowerCase();
      if (storage().getItem(key)?.toLowerCase() !== hash) continue;
      await service
        .acknowledgeOutcome({
          receipt: item.confirmation.receipt,
          acknowledge() {
            const target = storage();
            if (target.getItem(key)?.toLowerCase() === hash) target.removeItem(key);
          }
        })
        .catch(() => {});
      if (storage().getItem(key) === null) released = true;
    }
    if (!released || !overflow) return;
    loaded.delete(accountKey(account));
    rescan.add(accountKey(account));
    void recover(account);
  }
  async function inspect(
    account: Address,
    hash: Hex,
    requestedId = operationId(account, hash),
    manual = false
  ): Promise<TransactionOutcome> {
    const key = checkpointKey(account, hash),
      existing = inspections.get(key);
    if (existing) return existing;
    const owned = getSnapshot(account).some(item => item.id === requestedId);
    function advanced() {
      const current = getSnapshot(account).find(item => item.id === identity(account, requestedId));
      return current && outcomeHash(current)?.toLowerCase() !== hash.toLowerCase() ? current : undefined;
    }
    const work = (async () => {
      try {
        captureLineage(account, hash);
        const confirmation = await service.inspectOutcome({ hash, account, timeoutMs: manual ? 60_000 : 0 });
        if (confirmation.kind === "pending") remember(confirmation.transaction, requestedId);
        else if (confirmation.kind !== "unknown") remember(confirmation.receipt, requestedId);
        const newer = advanced();
        if (newer) return newer;
        const pointer = storage().getItem(checkpointKey(account, requestedId));
        if (pointer && pointer.toLowerCase() !== hash.toLowerCase()) {
          const result: TransactionOutcome = {
            id: requestedId,
            account,
            kind: "unverified",
            hash,
            message: "The recovery checkpoint changed. Its current transaction needs verification."
          };
          const retained = owned ? put(result) : result;
          const pointerKey = checkpointKey(account, requestedId);
          if (handledPointers.get(pointerKey) !== pointer.toLowerCase()) {
            handledPointers.set(pointerKey, pointer.toLowerCase());
            void synchronize(account);
          }
          return retained;
        }
        if (confirmation.kind === "pending" || confirmation.kind === "unknown") {
          const message =
            confirmation.kind === "unknown"
              ? confirmation.reason
              : confirmation.reason === "unmined"
                ? "The transaction was unmined at the last check."
                : "The receipt needs two canonical confirmations.";
          const result: TransactionOutcome = { id: requestedId, account, kind: "unverified", hash, message };
          // A row that a settled pending record retired while this read ran stays retired.
          return owned && getSnapshot(account).some(item => item.id === identity(account, requestedId)) ? put(result) : result;
        }
        let result: TransactionOutcome | undefined;
        await service.retainOutcome({
          receipt: confirmation.receipt,
          lineage: lineages.get(key),
          retain: ({ priorHash }) => {
            const newer = advanced();
            if (newer) {
              result = newer;
              return;
            }
            const id = retain(
              account,
              requestedId,
              confirmation.receipt.hash,
              confirmation.receipt.nonce,
              { create: manual && !owned && !findKnown(account, hash), expectedHash: hash },
              priorHash
            );
            result = terminalOutcome(account, id, confirmation);
          }
        });
        if (!result) throw new Error("Canonical receipt retention did not complete.");
        await releaseApprovals(account);
        return result;
      } catch (error) {
        const newer = advanced();
        if (newer) return newer;
        const result: TransactionOutcome = {
          id: requestedId,
          account,
          kind: "unverified",
          hash,
          message: error instanceof Error ? error.message : "The saved transaction could not be verified."
        };
        return owned ? put(result) : result;
      }
    })();
    inspections.set(key, work);
    try {
      return await work;
    } finally {
      if (inspections.get(key) === work) inspections.delete(key);
    }
  }
  async function recover(account: Address) {
    const key = accountKey(account),
      existing = recoveries.get(key);
    if (existing) return existing;
    const job = (async () => {
      do {
        rescan.delete(key);
        hydrate(account);
        const queue = getSnapshot(account)
          .filter(item => item.kind === "recovery")
          .slice(0, 100);
        const read = new Map(queue.map(item => [item.id, outcomeHash(item)?.toLowerCase()]));
        async function work() {
          for (let item = queue.shift(); item; item = queue.shift())
            if (item.kind === "recovery") await inspect(account, item.hash, item.id);
        }
        await Promise.all([work(), work()]);
        // A load over the limit reads the next saved checkpoints once this batch confirmed some of the ones it read.
        const current = getSnapshot(account);
        if (
          current.some(item => item.kind === "overflow") &&
          current.some(
            item =>
              item.kind === "terminal" && item.confirmation.kind === "confirmed" && read.get(item.id) === item.submitted.hash.toLowerCase()
          )
        ) {
          loaded.delete(key);
          rescan.add(key);
        }
      } while (rescan.has(key));
      const wallet = observerWallets.get(key);
      if (wallet) void settleUnfinished(account, wallet);
    })();
    recoveries.set(key, job);
    try {
      await job;
    } finally {
      if (recoveries.get(key) === job) recoveries.delete(key);
    }
  }
  function synchronize(account: Address) {
    loaded.delete(accountKey(account));
    rescan.add(accountKey(account));
    return recover(account);
  }
  function storageChanged(event: StorageEvent) {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    for (const account of observed.keys()) {
      const accountPrefix = `${prefix}${accountKey(account)}:`;
      if (event.key && !event.key.startsWith(accountPrefix)) continue;
      if (event.key && event.newValue) {
        const id = event.key.slice(accountPrefix.length),
          hash = event.newValue.toLowerCase();
        if (
          id.length === 66 &&
          isHex(id, { strict: true }) &&
          id === id.toLowerCase() &&
          hash.length === 66 &&
          isHex(hash, { strict: true })
        ) {
          try {
            observeHint(account, { id, hash });
          } catch (error) {
            put({
              id: "storage-error",
              account,
              kind: "error",
              submitted: null,
              message: error instanceof Error ? error.message : "Recovery storage changed."
            });
          }
        }
      }
      void synchronize(account);
    }
  }
  function focused() {
    for (const account of observed.keys()) void synchronize(account);
  }
  function observe(account: Address, wallet?: WalletSessionPort) {
    if (typeof window === "undefined") return () => {};
    if (!observed.size) {
      window.addEventListener("storage", storageChanged);
      window.addEventListener("focus", focused);
    }
    observed.set(account, (observed.get(account) ?? 0) + 1);
    if (wallet) observerWallets.set(accountKey(account), wallet);
    void recover(account);
    return () => {
      const count = observed.get(account) ?? 1;
      if (count > 1) observed.set(account, count - 1);
      else {
        observed.delete(account);
        observerWallets.delete(accountKey(account));
      }
      if (!observed.size) {
        window.removeEventListener("storage", storageChanged);
        window.removeEventListener("focus", focused);
      }
    };
  }
  async function watch(
    submitted: SubmittedAction,
    requestedId = operationId(submitted.account, submitted.hash),
    freshSubmission = false
  ): Promise<TransactionOutcome> {
    const key = checkpointKey(submitted.account, submitted.hash),
      existing = checking.get(key);
    if (existing) return existing;
    const work = (async () => {
      let id = identity(submitted.account, requestedId),
        registered = verified.has(key);
      function current() {
        return getSnapshot(submitted.account).find(item => item.id === identity(submitted.account, id));
      }
      function finish(result: TransactionOutcome) {
        const pointer = storage().getItem(checkpointKey(submitted.account, identity(submitted.account, id)));
        if (pointer && pointer.toLowerCase() !== submitted.hash.toLowerCase()) {
          loaded.delete(accountKey(submitted.account));
          hydrate(submitted.account);
          void recover(submitted.account);
        }
        const advanced = current();
        if (advanced && (advanced.kind === "terminal" || outcomeHash(advanced)?.toLowerCase() !== submitted.hash.toLowerCase()))
          return advanced;
        return registered || freshSubmission ? put(result) : result;
      }
      try {
        const confirmation = await service.confirm({
          transaction: submitted,
          beforeJournalWatch: ({ transaction, pending }) => {
            id = retain(
              submitted.account,
              id,
              transaction.hash,
              transaction.nonce,
              { create: true, expectedHash: transaction.hash },
              pending.hash
            );
            remember(transaction, id);
            registered = true;
            put({ id, account: submitted.account, kind: "checking", submitted: transaction });
          },
          beforeJournalClear: ({ receipt, pending }) => {
            id = retain(
              submitted.account,
              id,
              receipt.hash,
              receipt.nonce,
              { create: pending !== null, expectedHash: submitted.hash },
              pending?.hash ?? null
            );
            remember(receipt, id);
          }
        });
        if (confirmation.kind === "pending") return finish({ id, account: submitted.account, kind: "pending", submitted });
        const result = terminalOutcome(submitted.account, id, confirmation);
        await releaseApprovals(submitted.account);
        return result;
      } catch (error) {
        return finish({
          id,
          account: submitted.account,
          kind: "error",
          submitted,
          message: error instanceof Error ? error.message : "Confirmation could not be checked. The recovery record is retained."
        });
      }
    })();
    checking.set(key, work);
    try {
      return await work;
    } finally {
      if (checking.get(key) === work) checking.delete(key);
    }
  }
  async function submit(
    prepared: PreparedAction,
    wallet: WalletSessionPort,
    onSubmitted?: (submitted: SubmittedAction) => void,
    assertIntent?: () => void
  ): Promise<TransactionOutcome> {
    const key = accountKey(prepared.account);
    if (submitting.has(key)) throw new Error("A wallet request is already in progress.");
    submitting.add(key);
    const id = `request-${++sequence}`;
    put({ id, account: prepared.account, kind: "submitting" });
    try {
      const submitted = await service.submit({ prepared, wallet, assertIntent });
      records.set(
        key,
        getSnapshot(prepared.account).filter(item => item.id !== id)
      );
      const submittedId = operationId(submitted.account, submitted.hash);
      put({ id: submittedId, account: submitted.account, kind: "checking", submitted });
      try {
        onSubmitted?.(Object.freeze({ ...submitted }));
      } catch {
        /* A detached UI cannot interrupt the owned confirmation. */
      }
      return await watch(submitted, submittedId, true);
    } catch (error) {
      if (isNotSent(error) && error instanceof Error) {
        // Nothing was sent and no pending record remains, so nothing joins the activity list.
        if (isEarlierSend(error)) earlierSends.set(key, (earlierSends.get(key) ?? 0) + 1);
        records.set(
          key,
          getSnapshot(prepared.account).filter(item => item.id !== id)
        );
        notify();
        return { id, account: prepared.account, kind: "error", submitted: null, message: error.message, notSent: true };
      }
      return isWalletRequestRejected(error)
        ? put({
            id,
            account: prepared.account,
            kind: "rejected",
            message: "The wallet request was rejected. No transaction was submitted."
          })
        : put({
            id,
            account: prepared.account,
            kind: "error",
            submitted: null,
            message:
              error instanceof Error ? error.message : "The wallet response could not be checked. Review wallet activity before retrying."
          });
    } finally {
      submitting.delete(key);
    }
  }
  async function resume(hash: Hex, wallet: WalletSessionPort): Promise<TransactionOutcome> {
    const snapshot = wallet.getSnapshot();
    if (snapshot.kind !== "connected" || snapshot.chainId !== service.manifest.chainId)
      throw new Error("Connect the transaction's wallet on the verified network.");
    const owned = findKnown(snapshot.account, hash),
      pending = await service.pending({ wallet });
    await wallet.assertCurrent(snapshot);
    const assertScope = (transaction?: SubmittedAction) => {
      const current = wallet.getSnapshot();
      if (
        current.kind !== "connected" ||
        current.revision !== snapshot.revision ||
        current.chainId !== snapshot.chainId ||
        !sameAddress(current.account, snapshot.account)
      )
        throw new Error("Wallet changed. Check the transaction from its original wallet session.");
      if (transaction && (transaction.chainId !== snapshot.chainId || !sameAddress(transaction.account, snapshot.account)))
        throw new Error("Recovered transaction does not match the original wallet and network.");
    };
    assertScope();
    if (!pending)
      return owned?.kind === "terminal" ? owned : inspect(snapshot.account, owned ? (outcomeHash(owned) ?? hash) : hash, owned?.id, true);
    let id = owned?.id ?? operationId(snapshot.account, hash);
    const submitted = await service.resume({
      hash,
      wallet,
      expectedJournal: pending,
      beforeJournalUpdate: ({ transaction, pending, nonce }) => {
        assertScope(transaction);
        id = retain(snapshot.account, id, transaction.hash, nonce, { create: true, expectedHash: transaction.hash }, pending.hash);
        remember({ ...transaction, nonce }, id);
        put({ id, account: snapshot.account, kind: "checking", submitted: transaction });
      }
    });
    if (!submitted) {
      assertScope();
      await synchronize(snapshot.account);
      assertScope();
      const current = findKnown(snapshot.account, hash);
      const result =
        current?.kind === "terminal"
          ? current
          : await inspect(snapshot.account, current ? (outcomeHash(current) ?? hash) : hash, current?.id, true);
      assertScope();
      return result;
    }
    assertScope(submitted);
    return watch(submitted, id);
  }
  function belongsToSubmission(submitted: SubmittedAction, outcome: TransactionOutcome) {
    if (
      outcome.kind !== "terminal" ||
      !getSnapshot(outcome.account).includes(outcome) ||
      submitted.chainId !== service.manifest.chainId ||
      outcome.submitted.chainId !== submitted.chainId ||
      !sameAddress(submitted.account, outcome.account) ||
      !sameAddress(submitted.account, outcome.submitted.account)
    )
      return false;
    const original = verified.get(checkpointKey(submitted.account, submitted.hash));
    const canonical = verified.get(checkpointKey(outcome.account, outcome.submitted.hash));
    return (
      original !== undefined &&
      canonical !== undefined &&
      original.nonce === canonical.nonce &&
      canonical.nonce === outcome.confirmation.receipt.nonce &&
      identity(submitted.account, original.id) === identity(outcome.account, canonical.id) &&
      identity(outcome.account, canonical.id) === outcome.id
    );
  }
  async function acknowledge(record: TransactionOutcome, wallet?: WalletSessionPort) {
    if (record.kind !== "terminal" || !getSnapshot(record.account).includes(record)) return;
    const snapshot = wallet?.getSnapshot();
    if (
      snapshot &&
      (snapshot.kind !== "connected" || snapshot.chainId !== service.manifest.chainId || !sameAddress(snapshot.account, record.account))
    )
      throw new Error("Connect the receipt’s original wallet before acknowledging it.");
    await service.acknowledgeOutcome({
      receipt: record.confirmation.receipt,
      acknowledge() {
        if (!getSnapshot(record.account).includes(record)) throw new Error("The receipt changed. Check it again.");
        if (wallet && snapshot) {
          const current = wallet.getSnapshot();
          if (
            current.kind !== "connected" ||
            current.revision !== snapshot.revision ||
            current.chainId !== service.manifest.chainId ||
            !sameAddress(current.account, record.account)
          )
            throw new Error("Wallet changed. Check the receipt from its original wallet session.");
        }
        const target = storage(),
          key = checkpointKey(record.account, record.id);
        const saved = target.getItem(key);
        if (saved !== null && saved.toLowerCase() !== record.submitted.hash.toLowerCase())
          throw new Error("The recovery checkpoint changed. Check its transaction again.");
        target.removeItem(key);
        if (target.getItem(key) !== null) throw new Error("The recovery checkpoint could not be acknowledged.");
        acknowledged.set(key, record.submitted.hash.toLowerCase());
        records.set(
          accountKey(record.account),
          getSnapshot(record.account).filter(item => item !== record)
        );
        notify();
        loaded.delete(accountKey(record.account));
      }
    });
    const recovering = recoveries.get(accountKey(record.account));
    if (recovering) await recovering;
    void recover(record.account);
  }
  /**
   * Settles the pending record `expected` from the chain. When service.settlePending clears a record with a saved hash, the
   * same journal lock first retires this owner's unfinished outcomes of that hash: their saved checkpoints, so a reload does
   * not restore them as unverified, and their rows here. An outcome whose verified nonce differs from the record's stays, and
   * so does a terminal receipt. Clearing a saved hash this way counts as a replaced send.
   */
  function settlePending(input: Omit<Parameters<RaffleService["settlePending"]>[0], "beforeJournalClear">) {
    let cleared = null as { account: Address; hash: string } | null;
    return service
      .settlePending({
        ...input,
        beforeJournalClear({ account, pending }) {
          const hash = pending.hash?.toLowerCase();
          if (!hash) return;
          cleared = { account, hash };
          const known = verified.get(checkpointKey(account, hash));
          if (known && known.nonce !== pending.nonce) return;
          retire(account, hash);
        }
      })
      .then(result => {
        if (cleared && (result.kind === "spent" || result.kind === "dropped")) {
          clearedHashes.add(checkpointKey(cleared.account, cleared.hash));
          countReplaced(cleared.account);
        }
        return result;
      });
  }
  /**
   * For a watch outside this owner, such as Create's, that clears a pending record with the receipt of another hash: the
   * wallet replaced the record's hash at that nonce, so it can never be mined. Its unfinished outcomes are retired as when
   * settlePending clears a saved hash, and when there were any it counts as a replaced send, as in settleUnfinished. Call
   * it from service.confirm's beforeJournalClear, under the same journal lock, so a reload after the record is gone finds
   * no checkpoint to restore as unverified. An outcome this tab saw at another nonce than the receipt's stays, and so does
   * a terminal receipt.
   */
  function retireReplaced({ receipt, pending }: { receipt: CanonicalReceipt; pending: OutcomeJournal | null }) {
    const hash = pending?.hash?.toLowerCase();
    if (!hash || hash === receipt.hash.toLowerCase()) return;
    const known = verified.get(checkpointKey(receipt.account, hash));
    if ((known && known.nonce !== receipt.nonce) || !retire(receipt.account, hash)) return;
    clearedHashes.add(checkpointKey(receipt.account, hash));
    countReplaced(receipt.account);
  }
  function countReplaced(account: Address) {
    replacedSends.set(accountKey(account), (replacedSends.get(accountKey(account)) ?? 0) + 1);
    notify();
  }
  /**
   * Removes the saved checkpoints and unfinished rows of a hash that can no longer be mined, and says whether there were any.
   * A terminal receipt stays.
   */
  function retire(account: Address, hash: string) {
    const target = storage();
    let found = false;
    for (const hint of stored(account)) {
      if (hint.hash !== hash) continue;
      const key = checkpointKey(account, hint.id);
      target.removeItem(key);
      if (target.getItem(key) !== null) throw new Error("The recovery checkpoint could not be cleared.");
      found = true;
    }
    const current = getSnapshot(account),
      kept = current.filter(item => item.kind === "terminal" || outcomeHash(item)?.toLowerCase() !== hash);
    if (kept.length !== current.length) {
      records.set(accountKey(account), kept);
      notify();
    }
    return found || kept.length !== current.length;
  }
  /**
   * Settles unfinished outcomes whose pending record is already gone, as after Create's own watch or another tab cleared
   * it. A hash this tab saw at a nonce, which the chain no longer knows while that nonce is mined two blocks deep, can never
   * be mined, so its rows and checkpoints go as when settlePending clears its record, and it counts as replaced. Nothing is
   * read while the account has a pending record, and a hash without a nonce seen here, such as one only read from storage,
   * stays. It only reads the chain, so a cleared-send marker another tab left at that nonce still stops the next send.
   */
  function settleUnfinished(account: Address, wallet: WalletSessionPort) {
    const key = accountKey(account),
      existing = unfinishedChecks.get(key);
    if (existing) return existing;
    const job = (async () => {
      const session = wallet.getSnapshot();
      if (session.kind !== "connected" || session.chainId !== service.manifest.chainId || !sameAddress(session.account, account)) return;
      const unfinished = new Map<string, { hash: Hex; sent: ObservedTransaction & { to: Address } }>();
      for (const item of getSnapshot(account)) {
        const hash = outcomeHash(item),
          sent = hash ? verified.get(checkpointKey(account, hash))?.observed : null;
        if (
          hash &&
          sent?.to &&
          (item.kind === "pending" || item.kind === "unverified" || (item.kind === "error" && item.submitted !== null))
        )
          unfinished.set(hash.toLowerCase(), { hash, sent: { ...sent, to: sent.to } });
      }
      if (!unfinished.size || (await service.pending({ wallet }))) return;
      for (const [lower, { hash, sent }] of unfinished) {
        // The chain decides from the nonce and the hash alone; the starting block only separates two "unsent" answers.
        const replaced = await service.hashReplaced({
          wallet,
          hash,
          checkpoint: { id: lower, intentHash: transactionIntent(sent), nonce: sent.nonce, startedBlock: "0" }
        });
        const current = wallet.getSnapshot();
        if (!replaced || current.kind !== "connected" || current.revision !== session.revision || !sameAddress(current.account, account))
          continue;
        retire(account, lower);
        clearedHashes.add(checkpointKey(account, lower));
        countReplaced(account);
      }
    })().catch(() => {
      /* Unreadable nonces keep the rows; the next check or rescan reads them again. */
    });
    unfinishedChecks.set(key, job);
    void job.finally(() => {
      if (unfinishedChecks.get(key) === job) unfinishedChecks.delete(key);
    });
    return job;
  }
  function claimRefresh(key: string) {
    if (refreshed.has(key)) return false;
    refreshed.add(key);
    return true;
  }
  const earlierSendCount = (account: Address) => earlierSends.get(accountKey(account)) ?? 0;
  const replacedSendCount = (account: Address) => replacedSends.get(accountKey(account)) ?? 0;
  const clearedFromNonces = (account: Address, hash: Hex) => clearedHashes.has(checkpointKey(account, hash));
  return {
    getSnapshot,
    claimRefresh,
    earlierSendCount,
    replacedSendCount,
    clearedFromNonces,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    hydrate,
    recover,
    synchronize,
    observe,
    submit,
    resume,
    settlePending,
    settleUnfinished,
    retireReplaced,
    belongsToSubmission,
    acknowledge
  };
}
export type TransactionOutcomes = ReturnType<typeof createTransactionOutcomes>;
const owners = new WeakMap<RaffleService, TransactionOutcomes>();
export function transactionOutcomes(service: RaffleService) {
  let owner = owners.get(service);
  if (!owner) {
    owner = createTransactionOutcomes(service);
    owners.set(service, owner);
  }
  return owner;
}
