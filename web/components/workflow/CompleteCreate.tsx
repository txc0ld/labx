"use client";
import { useEffect, useRef, useState } from "react";
import {
  captureCreateGeneration,
  assertCreateGeneration,
  recoverCreateTransaction,
  createStorageKey,
  finishCreate,
  raffleCreateRecord,
  readCreateRecord,
  writeCreateRecord,
  retireCompletedCreate
} from "@/lib/chain/create-flow";
import type { RaffleService, WalletSessionPort } from "@/lib/chain/ports";
import type { RaffleSnapshot } from "@/lib/chain/types";
import type { Hex } from "viem";
import { CreateRecoveryControls } from "./CreateRecoveryControls";
import { isEarlierSend } from "@/lib/chain/submission-errors";
import { transactionOutcomes } from "@/lib/chain/transaction-outcomes";
import { createStepMessage, unnumberedStep } from "./create-progress";
import { useWalletSnapshot } from "./WalletGate";

export function CompleteCreate({
  service,
  wallet,
  snapshot,
  disabled,
  onConfirmed
}: {
  service: RaffleService;
  wallet: WalletSessionPort;
  snapshot: RaffleSnapshot;
  disabled: boolean;
  onConfirmed: (confirmation?: { blockNumber: bigint }) => Promise<void>;
}) {
  const session = useWalletSnapshot(wallet);
  const [state, setState] = useState<{ kind: "idle" } | { kind: "busy" | "error"; message: string }>({ kind: "idle" });
  const lifetime = useRef({
    mounted: false,
    busy: false,
    operation: 0,
    generation: 0,
    revision: session.revision,
    service,
    wallet,
    snapshot,
    disabled
  });
  if (
    lifetime.current.revision !== session.revision ||
    lifetime.current.service !== service ||
    lifetime.current.wallet !== wallet ||
    lifetime.current.snapshot !== snapshot ||
    lifetime.current.disabled !== disabled
  )
    Object.assign(lifetime.current, {
      generation: lifetime.current.generation + 1,
      revision: session.revision,
      service,
      wallet,
      snapshot,
      disabled
    });
  useEffect(() => {
    lifetime.current.mounted = true;
    return () => {
      lifetime.current.mounted = false;
      lifetime.current.generation++;
    };
  }, []);
  async function create(recoveryHash?: Hex) {
    if (disabled || lifetime.current.busy || session.kind !== "connected") return;
    const generation = lifetime.current.generation;
    lifetime.current.busy = true;
    const operation = ++lifetime.current.operation;
    const assertIntent = () => {
      if (!lifetime.current.mounted || lifetime.current.generation !== generation || wallet.getSnapshot().revision !== session.revision)
        throw new Error("Something changed. Press Create to continue.");
    };
    try {
      if (!navigator.locks) throw new Error("This browser isn't supported. Try a current Chrome, Safari or Firefox.");
      const baseKey = createStorageKey(service, session.account);
      const clicked = captureCreateGeneration(localStorage, baseKey);
      const raffleClicked = captureCreateGeneration(localStorage, `${baseKey}:raffle:${snapshot.id}`);
      await navigator.locks.request(baseKey, async () => {
        assertIntent();
        assertCreateGeneration(localStorage, baseKey, clicked);
        assertCreateGeneration(localStorage, `${baseKey}:raffle:${snapshot.id}`, raffleClicked);
        const r = snapshot.raffle;
        const draft = {
          nft: r.nft,
          tokenId: r.tokenId,
          salesEnd: r.salesEnd,
          reserveNonce: r.reserveNonce,
          reserveCommit: r.reserveCommit,
          title: r.title,
          packs: snapshot.packs
        };
        const { key, record } = await raffleCreateRecord({
          service,
          wallet,
          storage: localStorage,
          baseKey,
          id: snapshot.id,
          draft,
          assertIntent
        });
        if (recoveryHash) {
          setState({ kind: "busy", message: "Checking the saved creation transaction…" });
          await recoverCreateTransaction({
            service,
            wallet,
            record,
            save: next => writeCreateRecord(localStorage, key, next),
            assertIntent,
            hash: recoveryHash,
            outcomes: transactionOutcomes(service)
          });
          assertIntent();
          setState({ kind: "idle" });
          return;
        }
        const result = await finishCreate({
          service,
          wallet,
          draft,
          record,
          save: next => writeCreateRecord(localStorage, key, next),
          assertIntent,
          onStep: message => {
            assertIntent();
            setState({ kind: "busy", message: unnumberedStep(createStepMessage(message, r.tokenId)) });
          },
          outcomes: transactionOutcomes(service)
        });
        assertIntent();
        const completed = readCreateRecord(localStorage, key);
        if (completed?.kind !== "draft") throw new Error("Creation recovery changed.");
        retireCompletedCreate(localStorage, key, completed, result.id);
        setState({ kind: "idle" });
        // The page reads from the block that showed the NFT locked, not from a node still behind it.
        await onConfirmed({ blockNumber: result.block.number });
      });
    } catch (error) {
      if (lifetime.current.mounted && generation === lifetime.current.generation)
        setState({
          kind: "error",
          message: error instanceof Error ? error.message : "Creation stopped. Recover this stage before continuing."
        });
      // An earlier request may have landed: the page reads the chain again so the seller can see it.
      if (isEarlierSend(error)) void onConfirmed().catch(() => {});
    } finally {
      if (lifetime.current.operation === operation) {
        lifetime.current.busy = false;
        if (lifetime.current.mounted && lifetime.current.generation !== generation)
          setState(current =>
            current.kind === "busy" ? { kind: "error", message: "Something changed. Press Create to continue." } : current
          );
      }
    }
  }
  return (
    <section className="workflow-next stack">
      <h2>Finish creating your raffle</h2>
      <p>Press Create to lock your NFT for the raffle. Your wallet will ask for up to 2 confirmations.</p>
      {state.kind !== "idle" ? <p role={state.kind === "error" ? "alert" : "status"}>{state.message}</p> : null}
      <button className="btn" type="button" disabled={disabled || state.kind === "busy"} onClick={() => void create()}>
        {state.kind === "busy" ? "Creating…" : "Create"}
      </button>
      <div hidden={state.kind === "busy"}>
        <CreateRecoveryControls disabled={disabled || state.kind === "busy"} onRecover={hash => void create(hash)} />
      </div>
    </section>
  );
}
