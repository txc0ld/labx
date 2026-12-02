/**
 * App audit 2026-11-14, candidate AA-05: a Continue whose chain read is still running when the pending-send tick fires.
 *
 * startPendingSendCheck keeps one setTimeout chain. A tick that finds a read running returns without arming the next tick,
 * and continueUnsent never arms one. The doc comments promise reads while the page is visible until the record is spent or
 * settled, and the "unknown" copy says "Trying again…".
 *
 * The check is started with the same arguments usePendingSend passes (default 4 s interval, visibility from
 * document.visibilityState), and Continue is pressed the way TransactionFlow and ResumeTransaction press it:
 * `void continueUnsent()`. The chain service and pending journal are the real ones. Only the RPC (a PublicClient whose
 * every read answers READ_MS after it is sent), the wallet session, the document and the clock are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";
import { PENDING_SEND_POLL_MS, startPendingSendCheck, type PendingSendStatus } from "../../components/workflow/useTransactionOutcomes";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import type { DeploymentManifest, WalletSnapshot } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const ACCOUNT = "0x0dae6E01A88826b4E77d717d9639B64F749C0152";
const DIGEST = `0x${"ab".repeat(32)}` as const;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 11155111,
  version: 3,
  address: "0x8b0332D0ca48908e174F42eA1b3123e63f3F4327",
  usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  runtimeCodeHash: DIGEST,
  deploymentBlock: 1n
};
const STARTED = 9_000_000n;
/** Every RPC read answers this long after it is sent. */
const READ_MS = 500;
/** The load read answers at READ_MS, and the check then arms its next tick PENDING_SEND_POLL_MS later. */
const TICK_AT = READ_MS + PENDING_SEND_POLL_MS;
const TEN_MINUTES = 10 * 60_000;

/** Nonces and head block fixed when a read is sent; `down` makes every read fail instead. The nonce below the head is the latest one. */
function chainRpc() {
  const chain = { latest: 18, pending: 18, block: STARTED + 1n, down: false };
  function reply<T>(read: () => T): Promise<T> {
    const answer: { ok: true; value: T } | { ok: false } = chain.down ? { ok: false } : { ok: true, value: read() };
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        if (answer.ok) resolve(answer.value);
        else reject(new Error("The RPC did not answer."));
      }, READ_MS);
    });
  }
  const client = {
    getTransactionCount: ({ blockTag }: { blockTag?: "latest" | "pending" }) =>
      reply(() => (blockTag === "pending" ? chain.pending : chain.latest)),
    getBlockNumber: () => reply(() => chain.block)
  } as unknown as PublicClient;
  return { client, chain };
}

function connectedWallet(): WalletSessionPort {
  const snapshot: WalletSnapshot = { kind: "connected", account: ACCOUNT, chainId: manifest.chainId, revision: 1 };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    connect: async () => snapshot,
    refresh: async () => snapshot,
    disconnect: () => {},
    assertCurrent: async () => {},
    signMessage: async () => {
      throw new Error("No signatures in this test.");
    },
    requestTransaction: async () => {
      throw new Error("No transactions in this test.");
    }
  };
}

/** The owner's stuck purchase (nonce 18, no hash) and the page's chain check for it, started at t = 0 on a visible page. */
function stuckPurchase() {
  const { client, chain } = chainRpc();
  const journal = memoryPendingJournal();
  journal.write(ACCOUNT, { id: "stuck-purchase", intentHash: DIGEST, nonce: 18, startedBlock: STARTED.toString(), hash: null });
  const service = createRaffleService(client, manifest, journal);
  const reads: { at: number; continueUnsent: boolean }[] = [];
  const recorded: Pick<RaffleService, "settlePending"> = {
    settlePending(input) {
      reads.push({ at: Date.now(), continueUnsent: input.continueUnsent === true });
      return service.settlePending(input);
    }
  };
  const statuses: PendingSendStatus[] = [];
  const check = startPendingSendCheck({
    service: recorded,
    wallet: connectedWallet(),
    expected: { id: "stuck-purchase", hash: null, nonce: 18 },
    onStatus: status => statuses.push(status)
  });
  return { chain, reads, statuses, check, record: () => journal.read(ACCOUNT)?.id ?? null };
}

describe("AA-05: the pending-send chain check after a Continue whose read spans the next tick", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /**
   * The load read finds nothing at nonce 18, so the panel offers Continue. The wallet's late broadcast reaches the pool and
   * the person presses Continue `beforeTick` ms before the armed tick; Continue's read answers "waiting". The send is then
   * mined at nonce 18 with two confirmations and nothing else pending, and the page stays visible for ten minutes.
   */
  async function continueThenMine(beforeTick: number) {
    const page = stuckPurchase();
    await vi.advanceTimersByTimeAsync(READ_MS);
    expect(page.statuses).toEqual(["unsent"]);
    await vi.advanceTimersByTimeAsync(TICK_AT - beforeTick - READ_MS);
    page.chain.pending = 19;
    void page.check.continueUnsent();
    expect(page.reads).toEqual([
      { at: 0, continueUnsent: false },
      { at: TICK_AT - beforeTick, continueUnsent: true }
    ]);
    await vi.advanceTimersByTimeAsync(READ_MS);
    expect(page.statuses).toEqual(["unsent", "waiting"]);
    expect(page.record()).toBe("stuck-purchase");
    Object.assign(page.chain, { latest: 19, pending: 19, block: STARTED + 3n });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    page.check.stop();
    return page;
  }

  it("control: a Continue answered before the next tick leaves the check reading, so the mined send clears the record", async () => {
    const page = await continueThenMine(3_000);
    expect({ statuses: page.statuses, record: page.record() }).toEqual({ statuses: ["unsent", "waiting", "spent"], record: null });
  });

  it("keeps reading after a Continue whose read was still running when the tick fired, so the mined send clears the record", async () => {
    // Continue is pressed 250 ms before the tick and its read answers 250 ms after it.
    const page = await continueThenMine(250);
    expect({ statuses: page.statuses, record: page.record() }, `settlePending calls: ${JSON.stringify(page.reads)}`).toEqual({
      statuses: ["unsent", "waiting", "spent"],
      record: null
    });
  });

  it("keeps trying after two failed Continue reads, the first spanning the tick, so the panel offers Continue again", async () => {
    const page = stuckPurchase();
    await vi.advanceTimersByTimeAsync(READ_MS);
    expect(page.statuses).toEqual(["unsent"]);
    // 250 ms before the tick the RPC stops answering and the person presses Continue. One failure keeps the button.
    await vi.advanceTimersByTimeAsync(TICK_AT - 250 - READ_MS);
    page.chain.down = true;
    void page.check.continueUnsent();
    await vi.advanceTimersByTimeAsync(READ_MS);
    expect(page.statuses).toEqual(["unsent"]);
    // A second press fails too: the page says it can't reach the network and is trying again.
    void page.check.continueUnsent();
    await vi.advanceTimersByTimeAsync(READ_MS);
    expect(page.statuses).toEqual(["unsent", "unknown"]);
    // The RPC answers again and nothing is at nonce 18 yet, so the next read should bring Continue back.
    page.chain.down = false;
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    page.check.stop();
    expect({ statuses: page.statuses, record: page.record() }, `settlePending calls: ${JSON.stringify(page.reads)}`).toEqual({
      statuses: ["unsent", "unknown", "unsent"],
      record: "stuck-purchase"
    });
  });
});
