/**
 * docs/audits/state-machines.md, client part, open issue 4: a tab keeps an unverified row after another tab settles the
 * same send. Two tabs of one wallet recover a pending purchase. The wallet cancels it, and tab A's automatic check settles
 * the record from the nonces, removing the shared checkpoint. Tab B kept its row for the cancelled hash, which paused
 * every transaction control in tab B until a reload. AA-06 is the same row left behind in one tab.
 *
 * Tab B now settles such a row from the chain alone. The review of that fix adds three rules: retiring the row leaves the
 * cleared-send marker another tab wrote, the check reports the send as replaced so a waiting checkout returns to its
 * button, and a mined hash that a node behind the others does not know yet is not taken for a replaced one.
 *
 * The chain service, pending journal, outcome owners and saved-hash checks are the real ones. Only the RPC, the wallet,
 * the shared browser storage and, for the storage event case, the window are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSavedHashCheck } from "../../components/workflow/useTransactionOutcomes";
import { createTransactionOutcomes, type TransactionOutcome, type TransactionOutcomes } from "../../lib/chain/transaction-outcomes";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import { BUYER, replaceableSend, SENT } from "../fixtures/replaceable-send";

/** TransactionFlow's activeOutcome: one such row disables every transaction control of the wallet. */
function blocksActions(item: TransactionOutcome) {
  return (
    item.kind === "overflow" ||
    item.kind === "submitting" ||
    item.kind === "checking" ||
    item.kind === "pending" ||
    item.kind === "recovery" ||
    item.kind === "unverified" ||
    (item.kind === "error" && (item.submitted !== null || item.id === "storage-error"))
  );
}
const blocking = (owner: TransactionOutcomes) =>
  owner
    .getSnapshot(BUYER)
    .filter(blocksActions)
    .map(item => item.kind);

/** A page's automatic check of the journal's saved hash (useSavedHashCheck), run until it reports. */
function savedHashCheck(owner: TransactionOutcomes, service: RaffleService, wallet: WalletSessionPort) {
  return new Promise<"attention" | "settled" | "replaced">(resolve => {
    const run = { stop: undefined as (() => void) | undefined, done: false };
    const report = (status: "attention" | "settled" | "replaced") => {
      run.done = true;
      run.stop?.();
      resolve(status);
    };
    run.stop = startSavedHashCheck({
      owner,
      service,
      wallet,
      account: BUYER,
      hash: SENT,
      onAttention: () => report("attention"),
      onSettled: replaced => report(replaced ? "replaced" : "settled"),
      visibility: { visible: () => true, onVisible: () => () => {} }
    });
    if (run.done) run.stop();
  });
}

/** Two tabs of the buyer's wallet, sharing the chain, the pending journal and the checkpoint storage. */
function twoTabs() {
  const send = replaceableSend();
  return {
    send,
    tabA: createTransactionOutcomes(send.service, () => send.storage),
    tabB: createTransactionOutcomes(send.service, () => send.storage)
  };
}

/** Both tabs recover the pending purchase, the wallet cancels it, and tab A's check settles the record. */
async function cancelledInTabA() {
  const { send, tabA, tabB } = twoTabs();
  await tabA.recover(BUYER);
  await tabB.recover(BUYER);
  expect({ tabA: blocking(tabA), tabB: blocking(tabB) }).toEqual({ tabA: ["unverified"], tabB: ["unverified"] });
  send.cancel();
  expect(await savedHashCheck(tabA, send.service, send.wallet)).toBe("replaced");
  expect({ journal: send.journal.read(BUYER), checkpoints: [...send.map.keys()], tabA: blocking(tabA) }).toEqual({
    journal: null,
    checkpoints: [],
    tabA: []
  });
  return { send, tabB };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SM-CLIENT-4 a tab whose send another tab settled", () => {
  it("drops its row when its own check finds the record gone and the cancelled hash's nonce spent", async () => {
    const { send, tabB } = await cancelledInTabA();
    expect(await savedHashCheck(tabB, send.service, send.wallet)).toBe("replaced");
    expect(blocking(tabB)).toEqual([]);
  });

  it("drops its row when the other tab's removal of the checkpoint reaches it", async () => {
    const { send, tabA, tabB } = twoTabs();
    const events = Object.assign(new EventTarget(), { localStorage: send.storage });
    vi.stubGlobal("window", events);
    // Tab B's page is open before the cancel, so its first rescan finds the record still pending and keeps the row.
    const stop = tabB.observe(BUYER, send.wallet);
    try {
      await tabB.recover(BUYER);
      await tabB.settleUnfinished(BUYER, send.wallet);
      await tabA.recover(BUYER);
      send.cancel();
      expect(await savedHashCheck(tabA, send.service, send.wallet)).toBe("replaced");
      expect({ checkpoints: [...send.map.keys()], tabB: blocking(tabB) }).toEqual({ checkpoints: [], tabB: ["unverified"] });
      events.dispatchEvent(Object.assign(new Event("storage"), { key: send.checkpoint, newValue: null, storageArea: send.storage }));
      await vi.waitFor(() => expect(blocking(tabB)).toEqual([]));
    } finally {
      stop();
    }
  });

  it("reports its own slow send as replaced once the other tab settles it, so its waiting checkout returns to its button", async () => {
    const { send, tabA, tabB } = twoTabs();
    // Tab B sent the purchase, and the watch ended with the send still in the pool: its checkout waits on this row.
    expect(await tabB.resume(SENT, send.wallet)).toMatchObject({ kind: "pending", submitted: { hash: SENT } });
    await tabA.recover(BUYER);
    send.cancel();
    expect(await savedHashCheck(tabA, send.service, send.wallet)).toBe("replaced");
    // TransactionFlow turns "replaced" back into the button. "settled" ran Check again, which ended on the RPC's
    // not-found error for a hash that no longer exists.
    expect(await savedHashCheck(tabB, send.service, send.wallet)).toBe("replaced");
    expect({ tabB: blocking(tabB), replacedSends: tabB.replacedSendCount(BUYER) }).toEqual({ tabB: [], replacedSends: 1 });
  });

  it("leaves the cleared-send marker in place when it retires a row the other tab cleared as dropped", async () => {
    const { send, tabA, tabB } = twoTabs();
    await tabA.recover(BUYER);
    await tabB.recover(BUYER);
    // LABx's node drops the purchase and 30 blocks pass with nothing at nonce 7, so tab A's check clears the record as
    // dropped. The marker makes the next send in any tab first check what landed at nonce 7.
    send.drop(30n);
    expect(await savedHashCheck(tabA, send.service, send.wallet)).toBe("replaced");
    expect(send.journal.readCleared(BUYER)).toEqual({ nonce: 7, startedBlock: "99" });
    expect(blocking(tabB)).toEqual(["unverified"]);
    // The wallet then broadcasts its speed-up of the same purchase, which takes nonce 7. Tab B retires its row, and the
    // marker stays, so the next Buy stops before the wallet instead of opening a second purchase.
    send.speedUp();
    expect({
      check: await savedHashCheck(tabB, send.service, send.wallet),
      tabB: blocking(tabB),
      marker: send.journal.readCleared(BUYER)
    }).toEqual({ check: "replaced", tabB: [], marker: { nonce: 7, startedBlock: "99" } });
  });

  it("keeps the row of a mined send whose hash a node behind the others does not know yet", async () => {
    const { send, tabA, tabB } = twoTabs();
    await tabA.recover(BUYER);
    await tabB.recover(BUYER);
    // The purchase itself is mined, and tab A's check clears the record with its receipt.
    send.mine();
    expect(await savedHashCheck(tabA, send.service, send.wallet)).toBe("settled");
    expect(send.journal.read(BUYER)).toBeNull();
    // Tab B's next read of the hash reaches a node a block behind, while current nodes answer the nonces.
    send.lagOnce();
    expect(await savedHashCheck(tabB, send.service, send.wallet)).toBe("settled");
    expect({ tabB: blocking(tabB), replacedSends: tabB.replacedSendCount(BUYER) }).toEqual({ tabB: ["unverified"], replacedSends: 0 });
  });
});
