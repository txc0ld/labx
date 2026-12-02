/**
 * AA-25 regression: a saved-hash check that asked for attention goes back to the automatic wait once its reads succeed
 * again. useSavedHashCheck reports "checking" while a saved hash is re-checked normally and "attention" once a person
 * needs the manual form (components/workflow/useTransactionOutcomes.ts:22-27). The pages show the manual "Your last
 * transaction hasn't settled yet" panel with Check again only for "attention" (ResumeTransaction.tsx:164 and 189-191,
 * TransactionFlow.tsx:453).
 *
 * The hook runs in a real React root with the real raffle service, pending journal and transaction-outcome owner. The
 * RPC, the wallet, the visible page and the clock are fakes. The probe renders no elements, so React needs only a bare
 * container. Both tests fail while the shared check entry stays on "attention" after the RPC recovers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HttpRequestError, keccak256, type Address, type Hex, type PublicClient } from "viem";
import { SAVED_HASH_ATTENTION_MS, useSavedHashCheck, type SavedHashCheck } from "../../components/workflow/useTransactionOutcomes";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import type { DeploymentManifest, WalletSnapshot } from "../../lib/chain/types";
import { fixtureTrust } from "../fixtures/deployment";

const ACCOUNT: Address = "0x5555555555555555555555555555555555555555";
const CONTRACT: Address = "0x6666666666666666666666666666666666666666";
const USDC: Address = "0x7777777777777777777777777777777777777777";
const CODE: Hex = "0x6080604052";
const SAVED: Hex = `0x${"ab".repeat(32)}`;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 11155111,
  version: 3,
  address: CONTRACT,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};

/** The block a mined copy of the saved send is in, five blocks under the head. */
const MINED = { number: 195n, hash: `0x${"34".repeat(32)}` as Hex, timestamp: 1_799_999_940n };

/**
 * The RPC. While it is down every read fails the way an unreachable endpoint does. Once it is up, the deployment attests
 * and the saved send is known but not mined yet, so inspectOutcome reports it pending. `unmined` counts those reads. With
 * `mined` set, the send is mined in MINED instead, with that receipt status.
 */
function rpc() {
  const state = { up: false, unmined: 0, mined: null as "success" | "reverted" | null };
  function answer<T>(value: T): T {
    if (!state.up) throw new HttpRequestError({ url: "http://127.0.0.1:8545", status: 503 });
    return value;
  }
  const client = {
    async getBlock({ blockNumber }: { blockNumber?: bigint } = {}) {
      return answer(
        blockNumber === MINED.number ? MINED : { number: 200n, hash: `0x${"12".repeat(32)}` as Hex, timestamp: 1_800_000_000n }
      );
    },
    async getBlockNumber() {
      return answer(200n);
    },
    async getChainId() {
      return answer(manifest.chainId);
    },
    async getCode() {
      return answer(CODE);
    },
    async readContract({ functionName }: { functionName: string }) {
      return answer(functionName === "contractVersion" ? 3n : functionName === "usdc" ? USDC : undefined);
    },
    async getTransaction({ hash }: { hash: Hex }) {
      if (state.mined)
        return answer({
          hash,
          from: ACCOUNT,
          to: CONTRACT,
          input: "0x" as Hex,
          value: 0n,
          nonce: 18,
          blockNumber: MINED.number,
          blockHash: MINED.hash
        });
      const transaction = answer({ hash, from: ACCOUNT, to: CONTRACT, input: "0x" as Hex, value: 0n, nonce: 18, blockNumber: null });
      state.unmined += 1;
      return transaction;
    },
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      return answer({ transactionHash: hash, from: ACCOUNT, blockNumber: MINED.number, blockHash: MINED.hash, status: state.mined });
    }
  } as unknown as PublicClient;
  return { client, state };
}

function connectedWallet(): WalletSessionPort {
  const snapshot: WalletSnapshot = { kind: "connected", account: ACCOUNT, chainId: manifest.chainId, revision: 1 };
  const forbidden = async (): Promise<never> => {
    throw new Error("The automatic check must not open the wallet.");
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    connect: forbidden,
    refresh: async () => snapshot,
    disconnect: () => {},
    assertCurrent: async () => {},
    requestTransaction: forbidden,
    signMessage: forbidden
  };
}

/** A buyer's purchase was sent and its hash saved; the record stays until the chain settles it. */
function savedPurchase() {
  const chain = rpc();
  const journal = memoryPendingJournal();
  journal.write(ACCOUNT, { id: "saved-purchase", intentHash: keccak256("0x01"), nonce: 18, startedBlock: "190", hash: SAVED });
  return { chain, journal, service: createRaffleService(chain.client, manifest, journal), wallet: connectedWallet() };
}

/** A visible browser page. React DOM only registers listeners on it and reads its focus. */
function stubVisiblePage() {
  const page = {
    visibilityState: "visible",
    activeElement: null,
    body: null,
    defaultView: null as object | null,
    addEventListener() {},
    removeEventListener() {}
  };
  const view = { document: page, event: undefined, HTMLIFrameElement: class {}, addEventListener() {}, removeEventListener() {} };
  page.defaultView = view;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", view);
  vi.stubGlobal("document", page);
}

const roots: Root[] = [];
function Probe({ service, wallet, seen }: { service: RaffleService; wallet: WalletSessionPort; seen: (SavedHashCheck | null)[] }) {
  seen.push(useSavedHashCheck(service, wallet, SAVED));
  return null;
}

/** Opens a page that shows the saved hash's check, as ResumeTransaction and TransactionFlow do. */
async function openPage(service: RaffleService, wallet: WalletSessionPort) {
  const seen: (SavedHashCheck | null)[] = [];
  const container = {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: document,
    textContent: "",
    addEventListener() {},
    removeEventListener() {}
  };
  const root = createRoot(container as unknown as Element);
  roots.push(root);
  await act(async () => {
    root.render(createElement(Probe, { service, wallet, seen }));
  });
  return {
    seen,
    status: () => seen.at(-1),
    async close() {
      await act(async () => {
        root.unmount();
      });
    }
  };
}

async function elapse(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("AA-25 a saved-hash check after the RPC recovers", () => {
  beforeEach(() => {
    // Only the check's timers and clock are fake, so React's act keeps its real setImmediate.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    stubVisiblePage();
  });
  afterEach(async () => {
    for (const root of roots.splice(0))
      await act(async () => {
        root.unmount();
      });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("goes back to the automatic wait on the same page once reads find the send still pending", async () => {
    const { chain, journal, service, wallet } = savedPurchase();
    const page = await openPage(service, wallet);
    // Control: the first failed read is retried quietly.
    expect(page.status()).toBe("checking");
    await elapse(2_000);
    // Control: the second failed read in a row asks for a person, so the page shows the manual panel.
    expect(page.status()).toBe("attention");
    chain.state.up = true;
    await elapse(30_000);
    // Control: the automatic check kept reading, found the send known and unmined, and kept the record.
    expect(chain.state.unmined).toBeGreaterThan(0);
    expect(journal.read(ACCOUNT)?.hash).toBe(SAVED);
    // Expected: "checking" again, well inside the three-minute wait.
    expect(page.status()).toBe("checking");
  });

  it("starts another page for the same wallet revision on the automatic wait once the RPC has recovered", async () => {
    const { chain, journal, service, wallet } = savedPurchase();
    const first = await openPage(service, wallet);
    await elapse(2_000);
    expect(first.status()).toBe("attention");
    await first.close();
    chain.state.up = true;
    const second = await openPage(service, wallet);
    await elapse(30_000);
    // Control: the new page's own check read the send, always pending, and kept the record.
    expect(chain.state.unmined).toBeGreaterThan(0);
    expect(journal.read(ACCOUNT)?.hash).toBe(SAVED);
    // Expected: "checking" for the new page's healthy check.
    expect(second.status()).toBe("checking");
  });

  it("keeps asking for a person on a later page once the send has been pending for three minutes", async () => {
    const { chain, journal, service, wallet } = savedPurchase();
    chain.state.up = true;
    const first = await openPage(service, wallet);
    await elapse(SAVED_HASH_ATTENTION_MS + 20_000);
    expect(first.status()).toBe("attention");
    await first.close();
    // The send is still pending, so the next page's check keeps the manual panel instead of waiting three more minutes.
    const second = await openPage(service, wallet);
    await elapse(30_000);
    expect(journal.read(ACCOUNT)?.hash).toBe(SAVED);
    expect(second.seen.filter(status => status !== "attention")).toEqual([]);
  });

  // CF-4: the record keeps a saved intent that no mined call matches, so a successful copy at its nonce is a different action.
  it.each([
    ["a reverted receipt", "reverted"],
    ["a receipt of a different action", "success"]
  ] as const)("keeps asking for a person on a later page after %s, well inside the three minutes", async (_name, status) => {
    const { chain, journal, service, wallet } = savedPurchase();
    chain.state.up = true;
    chain.state.mined = status;
    const first = await openPage(service, wallet);
    await elapse(100);
    // Control: the first check found the receipt and asked for a person.
    expect(first.status()).toBe("attention");
    await first.close();
    const second = await openPage(service, wallet);
    await elapse(30_000);
    expect(journal.read(ACCOUNT)?.hash).toBe(SAVED);
    expect(second.seen.filter(status => status !== "attention")).toEqual([]);
  });
});
