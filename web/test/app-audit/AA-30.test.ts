/**
 * AA-30 regression: the recovery panel's manual check of a replaced hash must end the way the automatic check does.
 *
 * The buyer's purchase outlasted its first watch, and the wallet then cancelled it. Before the page's automatic check got to
 * it, the buyer pressed Check in the panel's Transaction details. ResumeTransaction.check resumes the hash, which the chain
 * no longer knows, and then clears the record from the account's nonces through the outcome owner (ResumeTransaction.tsx
 * check). The automatic check then found the record gone and reported "settled", so the pending checkout ran its own check
 * and ended on the RPC's not-found error, and the panel neither said the send was replaced nor re-read the page.
 *
 * The chain service, pending journal, outcome owner and saved-hash check are the real ones; only the RPC, the wallet and
 * the browser storage are fakes.
 */
import { describe, expect, it } from "vitest";
import { startSavedHashCheck } from "../../components/workflow/useTransactionOutcomes";
import { isTransactionNotFound } from "../../lib/chain/service";
import { createTransactionOutcomes, type TransactionOutcomes } from "../../lib/chain/transaction-outcomes";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import { BUYER, replaceableSend, SENT } from "../fixtures/replaceable-send";

/** The page's automatic check of the journal's saved hash (useSavedHashCheck), run until it reports. */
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

describe("AA-30 the recovery panel's manual check of a replaced send", () => {
  it("reports the send as replaced, so the checkout returns to its button and the panel re-reads the page", async () => {
    const send = replaceableSend(),
      owner = createTransactionOutcomes(send.service, () => send.storage);
    await owner.recover(BUYER);
    send.cancel();

    // ResumeTransaction.check: resume the hash; the chain no longer knows it, so the account's nonces decide.
    const saved = await send.service.pending({ wallet: send.wallet });
    const resumed = await owner.resume(SENT, send.wallet).then(
      () => null,
      (error: unknown) => error
    );
    expect(isTransactionNotFound(resumed)).toBe(true);
    if (!saved) throw new Error("The purchase's pending record is missing.");
    expect(await owner.settlePending({ wallet: send.wallet, expected: saved })).toEqual({ kind: "spent" });

    // The automatic check reaches the record next.
    expect(await savedHashCheck(owner, send.service, send.wallet)).toBe("replaced");
    // The count the recovery panel follows to show "Your wallet replaced or dropped your last transaction" and re-read.
    expect(owner.replacedSendCount(BUYER)).toBe(1);
  });
});
