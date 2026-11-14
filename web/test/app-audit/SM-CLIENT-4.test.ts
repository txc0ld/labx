/**
 * docs/audits/state-machines.md, client part, open issue 4: a tab keeps an unverified row after another tab settles the
 * same send. Two tabs of one wallet recover a pending purchase. The wallet cancels it, and tab A's automatic check settles
 * the record from the nonces, removing the shared checkpoint. Tab B kept its row for the cancelled hash, which paused
 * every transaction control in tab B until a reload. AA-06 is the same row left behind in one tab.
 *
 * The chain service, pending journal, outcome owners and saved-hash checks are the real ones. Only the RPC, the wallet,
 * the shared browser storage and, for the focus case, the window are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSavedHashCheck } from "../../components/workflow/useTransactionOutcomes";
import { createTransactionOutcomes, type TransactionOutcome, type TransactionOutcomes } from "../../lib/chain/transaction-outcomes";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import { BUYER, replaceableSend, SENT } from "../fixtures/replaceable-send";

/** TransactionFlow's activeOutcome: one such row disables every transaction control of the wallet. */
function blocksActions(item: TransactionOutcome) {
  return item.kind === "overflow" || item.kind === "submitting" || item.kind === "checking" || item.kind === "pending" || item.kind === "recovery" || item.kind === "unverified"
    || item.kind === "error" && (item.submitted !== null || item.id === "storage-error");
}
const blocking = (owner: TransactionOutcomes) => owner.getSnapshot(BUYER).filter(blocksActions).map(item => item.kind);

/** A page's automatic check of the journal's saved hash (useSavedHashCheck), run until it reports. */
function savedHashCheck(owner: TransactionOutcomes, service: RaffleService, wallet: WalletSessionPort) {
  return new Promise<"attention" | "settled" | "replaced">(resolve => {
    const run = { stop: undefined as (() => void) | undefined, done: false };
    const report = (status: "attention" | "settled" | "replaced") => { run.done = true; run.stop?.(); resolve(status); };
    run.stop = startSavedHashCheck({ owner, service, wallet, account: BUYER, hash: SENT, onAttention: () => report("attention"),
      onSettled: replaced => report(replaced ? "replaced" : "settled"), visibility: { visible: () => true, onVisible: () => () => {} } });
    if (run.done) run.stop();
  });
}

/** Both tabs recover the pending purchase, the wallet cancels it, and tab A's check settles the record. */
async function cancelledInTabA() {
  const send = replaceableSend();
  const tabA = createTransactionOutcomes(send.service, () => send.storage), tabB = createTransactionOutcomes(send.service, () => send.storage);
  await tabA.recover(BUYER);
  await tabB.recover(BUYER);
  expect({ tabA: blocking(tabA), tabB: blocking(tabB) }).toEqual({ tabA: ["unverified"], tabB: ["unverified"] });
  send.cancel();
  expect(await savedHashCheck(tabA, send.service, send.wallet)).toBe("replaced");
  expect({ journal: send.journal.read(BUYER), checkpoints: [...send.map.keys()], tabA: blocking(tabA) }).toEqual({ journal: null, checkpoints: [], tabA: [] });
  return { send, tabB };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("SM-CLIENT-4 a tab whose send another tab settled", () => {
  it("drops its row when its own check finds the record gone and the cancelled hash's nonce spent", async () => {
    const { send, tabB } = await cancelledInTabA();
    expect(await savedHashCheck(tabB, send.service, send.wallet)).toBe("settled");
    expect(blocking(tabB)).toEqual([]);
  });

  it("drops its row when the other tab's removal of the checkpoint reaches it", async () => {
    const { send, tabB } = await cancelledInTabA();
    const events = Object.assign(new EventTarget(), { localStorage: send.storage });
    vi.stubGlobal("window", events);
    const stop = tabB.observe(BUYER, send.wallet);
    try {
      events.dispatchEvent(Object.assign(new Event("storage"), { key: send.checkpoint, newValue: null, storageArea: send.storage }));
      await vi.waitFor(() => expect(blocking(tabB)).toEqual([]));
    } finally { stop(); }
  });
});
