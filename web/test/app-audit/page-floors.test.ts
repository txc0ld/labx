/**
 * FU-3, FU-4 and FU-11: a page that mounts after a transaction this page session confirmed must not show the raffle as it
 * was before that transaction. A load-balanced RPC can answer "latest" from a node behind the head, and a page that trusts
 * that read offers the confirmed step again.
 *
 * FU-3: Create finishes in the studio and opens the raffle's own page, which started with no minimum block.
 * FU-4: the raffle page's recovery confirms a send saved before a reload and re-reads the page without that send's block.
 * FU-11: the studio scans the seller's raffles from latest right after Create, and the owner review page, mounted again
 * after its approval was confirmed, started with no minimum block and offered Approve again.
 * FU2-2: a List the raffle page confirmed raised only that page's own minimum; the page mounted again and the studio
 * started with none.
 * FU2-3: the raffle page Create opens took the reader's "Raffle not found." from a node behind the draft's creation as
 * final, although Create had noted a block at which the raffle exists.
 * FU2-6: the owner review page noted a confirmed approval's block only after the Web Lock that retires its saved intent,
 * so a page left while another tab held that lock retired the intent without noting the block.
 *
 * The pages render in a React root over the fake DOM with the real raffle service, wallet session and outcome owner. The
 * RPC, the wallet and the clock are fakes. Create's sends are faked at the service's prepare, submit and confirm, as in
 * AA-02, and the Safe execution check at its discovery and confirmation; every read uses the real service. Each test has
 * its own deployment, so a block one test confirms never reaches another.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  keccak256,
  numberToHex,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { encodeDraft, finishCreate } from "../../lib/chain/create-flow";
import { serializeOwnerExecutionIntent } from "../../lib/chain/owner-execution";
import { memoryPendingJournal, transactionIntent } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { CanonicalReceipt, DeploymentManifest, DraftInput, OwnerExecutionIntent, WalletProvider } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { availableActions } from "../../lib/chain/workflow";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";
import { click, installFakeDom } from "../fixtures/fake-dom";

// The owner review page takes its browser service from the bench, which each test fills in.
const bench = vi.hoisted(() => ({ browser: null as unknown }));
vi.mock("../../lib/bench", () => ({ useBench: () => bench }));

const USDC: Address = "0x7777777777777777777777777777777777777777";
const NFT: Address = "0x8888888888888888888888888888888888888888";
const SELLER: Address = "0x4444444444444444444444444444444444444444";
const CODE: Hex = "0x6080604052";
const ID = 1n;
const REVIEW_HASH = keccak256(toBytes("draft review"));
const POLICY_HASH = keccak256(toBytes("opening policy"));
const policy = fixtureTrust.expectedPolicy;
const blockTime = (number: bigint) => 1_800_000_000n + number * 12n;
const blockHash = (number: bigint) => keccak256(toBytes(`block ${number}`));
const draft: DraftInput = {
  nft: NFT,
  tokenId: 7n,
  salesEnd: blockTime(5_000n),
  reserveNonce: zeroHash,
  reserveCommit: keccak256(toBytes("commit")),
  title: "Night garden",
  packs: [{ name: "Member", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 20 }]
};
type Steps = { created: bigint; nftApproved?: bigint; locked?: bigint; reviewed?: bigint; opened?: bigint };

/**
 * The seller's raffle 1 on its own deployment. `steps` holds the block each step of the raffle was mined at. While `lag`
 * lasts on the fake clock, "latest" is answered from `lag.block`, as by a load-balanced node behind the head; reads at a
 * given block and the head's number come from up-to-date nodes. `mined` holds the seller's sends the RPC knows, by hash.
 */
function chain(contract: Address, head: bigint, steps: Steps) {
  const state = {
    head,
    steps,
    lag: null as { block: bigint; until: number } | null,
    mined: new Map<Hex, { to: Address; input: Hex; nonce: number; block: bigint }>()
  };
  const manifest: DeploymentManifest = {
    ...fixtureTrust,
    chainId: 31337,
    version: 3,
    address: contract,
    usdc: USDC,
    runtimeCodeHash: keccak256(CODE),
    deploymentBlock: 1n
  };
  const reached = (step: bigint | undefined, block: bigint) => step !== undefined && block >= step;
  function raffleRead(functionName: string, block: bigint): unknown {
    const s = state.steps;
    switch (functionName) {
      case "contractVersion":
        return 3n;
      case "usdc":
        return USDC;
      case "nextId":
        return reached(s.created, block) ? ID + 1n : ID;
      // Before the draft is created, its id reads as the empty struct, which the reader reports as "Raffle not found.".
      case "getRaffle":
        return {
          seller: reached(s.created, block) ? SELLER : zeroAddress,
          nft: NFT,
          tokenId: draft.tokenId,
          salesEnd: draft.salesEnd,
          createdAt: blockTime(s.created),
          drawnAt: 0n,
          vrfRequestedAt: 0n,
          phase: reached(s.opened, block) ? 1 : 0,
          escrowed: reached(s.locked, block),
          snapshotted: false,
          revealed: false,
          reserveNonce: draft.reserveNonce,
          reserveCommit: draft.reserveCommit,
          publicHash: zeroHash,
          lotCursor: 0n,
          snapshotTotal: 0n,
          principalEscrow: 0n,
          feeEscrow: 0n,
          vrfRequestId: 0n,
          randomWord: 0n,
          winner: zeroAddress,
          packCount: 1,
          title: draft.title
        };
      case "getRafflePolicy":
        return policy;
      case "getRaffleAdmission":
        return reached(s.reviewed, block)
          ? {
              reviewRevision: 1n,
              approvedReviewHash: REVIEW_HASH,
              approvedBy: fixtureTrust.expectedOwner,
              approvedAtOpening: reached(s.opened, block)
            }
          : { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: false };
      case "draftReviewHash":
        return REVIEW_HASH;
      case "getRaffleAccounting":
        return { grossPrincipal: 0n, buyerFees: 0n };
      case "getPack":
        return { ...draft.packs[0], sold: 0, active: true };
      case "lotCount":
        return 0n;
      case "paused":
        return false;
      case "owner":
        return fixtureTrust.expectedOwner;
      case "pendingOwner":
      case "pendingCoordinator":
        return zeroAddress;
      // The opening policy a listing would pin.
      case "vrfCoordinator":
        return policy.coordinator;
      case "treasury":
        return policy.treasury;
      case "termsHash":
        return policy.termsHash;
      case "keyHash":
        return policy.keyHash;
      case "subscriptionId":
        return policy.subscriptionId;
      case "callbackGasLimit":
        return policy.callbackGasLimit;
      case "requestConfirmations":
        return policy.requestConfirmations;
      case "nativePayment":
        return policy.nativePayment;
      case "BUYER_FEE_BPS":
        return policy.buyerFeeBps;
      case "SELLER_FEE_BPS":
        return policy.sellerFeeBps;
      case "MIN_BUYER_FEE_USDC":
        return policy.minBuyerFeeUsdc;
      case "openingPolicyHash":
        return POLICY_HASH;
      case "ownerGeneration":
      case "openingPolicyGeneration":
        return 0n;
      case "ethPathEnabled":
        return false;
      case "DRAW_START_GRACE":
      case "VRF_ABORT_AFTER":
      case "REVEAL_GRACE":
        return 604_800n;
      case "principalOf":
      case "feeOf":
        return 0n;
      default:
        throw new Error(`Unexpected read ${functionName}`);
    }
  }
  function call(to: Address, data: Hex, block: bigint): Hex {
    if (to === contract) {
      const { functionName } = decodeFunctionData({ abi: raffleAbi, data });
      return encodeFunctionResult({ abi: raffleAbi, functionName, result: raffleRead(functionName, block) } as never);
    }
    if (to === USDC) {
      const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
      if (functionName !== "balanceOf" && functionName !== "allowance") throw new Error(`Unexpected USDC read ${functionName}`);
      return encodeFunctionResult({ abi: erc20Abi, functionName, result: 0n });
    }
    const { functionName } = decodeFunctionData({ abi: erc721Abi, data });
    const s = state.steps;
    const results: Record<string, unknown> = {
      tokenURI: "",
      isApprovedForAll: false,
      ownerOf: reached(s.locked, block) ? contract : SELLER,
      getApproved: reached(s.nftApproved, block) && !reached(s.locked, block) ? contract : zeroAddress
    };
    if (to !== NFT || !(functionName in results)) throw new Error(`Unexpected NFT read ${functionName}`);
    return encodeFunctionResult({ abi: erc721Abi, functionName, result: results[functionName] } as never);
  }
  const latest = () => (state.lag && Date.now() < state.lag.until ? state.lag.block : state.head);
  const blockOf = (tag: unknown) => (tag === "latest" ? latest() : BigInt(tag as Hex));
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          switch (method) {
            case "eth_chainId":
              return numberToHex(31337);
            case "eth_blockNumber":
              return numberToHex(state.head);
            case "eth_getCode":
              return CODE;
            case "eth_getBlockByNumber": {
              const number = blockOf(args[0]);
              if (number > state.head) return null;
              return { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(blockTime(number)) };
            }
            case "eth_call": {
              const { to, data } = args[0] as { to: Address; data: Hex };
              return call(to, data, blockOf(args[1]));
            }
            case "eth_getTransactionByHash":
            case "eth_getTransactionReceipt": {
              const hash = args[0] as Hex,
                sent = state.mined.get(hash);
              if (!sent) return null;
              const at = {
                from: SELLER,
                to: sent.to,
                blockNumber: numberToHex(sent.block),
                blockHash: blockHash(sent.block),
                transactionIndex: "0x0",
                type: "0x0"
              };
              return method === "eth_getTransactionByHash"
                ? {
                    ...at,
                    hash,
                    input: sent.input,
                    value: "0x0",
                    nonce: numberToHex(sent.nonce),
                    gas: "0x30000",
                    gasPrice: "0x1",
                    chainId: numberToHex(31337),
                    v: "0x1b",
                    r: "0x1",
                    s: "0x1"
                  }
                : {
                    ...at,
                    transactionHash: hash,
                    status: "0x1",
                    logs: [],
                    logsBloom: `0x${"0".repeat(512)}`,
                    gasUsed: "0x1",
                    cumulativeGasUsed: "0x1",
                    effectiveGasPrice: "0x1",
                    contractAddress: null
                  };
            }
            // The listed raffle has no sales yet.
            case "eth_getLogs":
              return [];
            default:
              throw new Error(`Unexpected RPC request ${method}`);
          }
        }
      },
      { retryCount: 0 }
    )
  });
  const service = createRaffleService(client, manifest, memoryPendingJournal());
  return { state, service, manifest };
}

/**
 * The seller's wallet sends of Create's custody steps. Each send is mined in the next block and confirmed once the block
 * after it exists, as RECEIPT_CONFIRMATIONS requires.
 */
function createSends(c: ReturnType<typeof chain>) {
  const receipts = new Map<Hex, CanonicalReceipt>();
  let nonce = 0;
  vi.spyOn(c.service, "prepare").mockImplementation(async ({ action }) => {
    if (action.kind === "approvePrize")
      return {
        action,
        to: NFT,
        data: encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [c.manifest.address, draft.tokenId] }),
        value: 0n
      } as never;
    if (action.kind === "escrow")
      return {
        action,
        to: c.manifest.address,
        data: encodeFunctionData({ abi: raffleAbi, functionName: "escrow", args: [action.id] }),
        value: 0n
      } as never;
    throw new Error(`This Create does not send ${action.kind}.`);
  });
  vi.spyOn(c.service, "submit").mockImplementation(async ({ prepared, beforeRequest }) => {
    const tx = { to: prepared.to, data: prepared.data, value: prepared.value };
    beforeRequest?.({ id: `send ${nonce}`, nonce, intentHash: transactionIntent(tx), startedBlock: c.state.head.toString() });
    const block = ++c.state.head;
    if (prepared.action.kind === "approvePrize") c.state.steps.nftApproved = block;
    else c.state.steps.locked = block;
    const hash = keccak256(toBytes(`${c.manifest.address} send ${nonce}`));
    receipts.set(hash, { hash, account: SELLER, chainId: 31337, ...tx, nonce: nonce++, blockNumber: block, status: "success" });
    return { hash, account: SELLER, chainId: 31337, ...tx };
  });
  vi.spyOn(c.service, "confirm").mockImplementation(async ({ transaction }) => {
    const receipt = receipts.get(transaction.hash);
    if (!receipt) throw new Error("Unknown send.");
    c.state.head += 1n;
    return { kind: "confirmed", hash: receipt.hash, blockNumber: receipt.blockNumber, replacedHash: null, receipt };
  });
}

async function connectWallet(account: Address = SELLER) {
  const provider: WalletProvider = {
    async request({ method }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "wallet_switchEthereumChain") return null;
      throw new Error(`Unexpected wallet request ${method}`);
    }
  };
  const wallet = new WalletSession(provider, 31337);
  await wallet.connect();
  return wallet;
}

/** The studio's Create for raffle 1, whose draft is on chain: it approves the NFT, locks it, and returns the final read. */
async function create(c: ReturnType<typeof chain>, wallet: WalletSession) {
  createSends(c);
  return finishCreate({
    service: c.service,
    wallet,
    draft,
    record: { kind: "draft", data: encodeDraft(draft), creationHash: null, id: ID.toString(), pending: null },
    save: () => undefined,
    assertIntent: () => undefined,
    onStep: () => undefined
  });
}

const unmount: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Renders the component `load` imports in a React root over the fake DOM; react-dom and the component load after the DOM
 * is installed. `saved` seeds the browser storage, which lists its keys as the outcome owner reads saved checkpoints. The
 * window's interval timers, which a listed raffle's background re-read uses, run on the fake clock. `visible` makes the
 * page report itself visible, as pages that check for something only while seen need. `settle` runs the fake clock until
 * `ready` holds, for up to ten seconds, `remount` unmounts the page and mounts it again, as a client-side navigation away
 * and back does, running `away` in between, and `click` presses the one button with that text.
 */
async function render<P extends object>(
  load: () => Promise<(props: P) => React.ReactNode>,
  props: P,
  saved: Record<string, string> = {},
  visible = false
) {
  const { container, window, document } = installFakeDom();
  if (visible) Object.assign(document, { visibilityState: "visible" });
  const stored = new Map(Object.entries(saved));
  Object.assign(window, {
    localStorage: {
      get length() {
        return stored.size;
      },
      key: (index: number) => [...stored.keys()][index] ?? null,
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        stored.set(key, String(value));
      },
      removeItem: (key: string) => {
        stored.delete(key);
      }
    },
    setInterval: (handler: () => void, ms: number) => setInterval(handler, ms),
    clearInterval: (timer: ReturnType<typeof setInterval>) => clearInterval(timer)
  });
  const { createRoot } = await import("react-dom/client");
  const component = await load();
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  await act(async () => {
    root.render(createElement(component, props));
  });
  const text = () => container.textContent;
  return {
    text,
    async settle(ready: () => boolean) {
      for (let step = 0; step < 400 && !ready(); step++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(25);
        });
      if (!ready()) throw new Error(`The page did not settle: ${text()}`);
    },
    async remount(away?: () => Promise<void>) {
      await act(async () => {
        root.render(null);
      });
      if (away) await act(away);
      await act(async () => {
        root.render(createElement(component, props));
      });
    },
    click: (name: string) => click(container, name)
  };
}

/** The seller's page for raffle 1, as the studio opens it, once `ready` holds and no read is running. */
async function sellerPage(
  c: ReturnType<typeof chain>,
  wallet: WalletSession,
  saved: Record<string, string> = {},
  ready = (_text: string) => true
) {
  const page = await render(
    async () => (await import("../../components/workflow/RaffleWorkspace")).RaffleWorkspace,
    {
      mode: "seller",
      browser: { kind: "configured", service: c.service, wallet },
      id: ID,
      termsHash: PUBLISHED_TERMS_HASH,
      availableActions,
      recoverCommitment: async () => {
        throw new Error("Unexpected commitment recovery");
      }
    },
    saved
  );
  await page.settle(() => ready(page.text()) && !page.text().includes("Loading raffle") && !page.text().includes("Updating"));
  return page;
}

/** The seller's studio, as LiveSeller renders it, once its scan of the seller's raffles ends. */
async function studio(c: ReturnType<typeof chain>, wallet: WalletSession) {
  const page = await render(async () => (await import("../../components/workflow/SellerDashboard")).SellerDashboard, {
    browser: { kind: "configured", service: c.service, wallet }
  });
  await page.settle(() => page.text().includes(" total") || page.text().includes("couldn't be loaded"));
  return page;
}

describe("FU-3 the raffle page Create opens when it finishes", () => {
  it("control: with nothing confirmed in this page session, as after a full reload, shows what the node answering latest returns", async () => {
    vi.useFakeTimers();
    const c = chain("0x6666666666666666666666666666666666666600", 105n, { created: 100n, nftApproved: 102n, locked: 104n });
    const wallet = await connectWallet();
    c.state.lag = { block: 103n, until: Date.now() + 1_000 };
    const page = await sellerPage(c, wallet);
    expect(page.text()).toContain("Finish creating your raffle");
    expect(page.text()).toContain("State block103");
  });

  it("reads from the block that showed the NFT locked while the node answering latest is behind the lock", async () => {
    vi.useFakeTimers();
    const c = chain("0x6666666666666666666666666666666666666601", 101n, { created: 100n });
    const wallet = await connectWallet();
    const created = await create(c, wallet);
    // The approval was mined at 102 and the lock at 104; Create's last read, at 105, showed the NFT locked.
    expect([c.state.steps.nftApproved, c.state.steps.locked, created.block.number]).toEqual([102n, 104n, 105n]);

    // The studio opens /seller/1. For the next second, "latest" comes from a node at block 103, before the lock.
    c.state.lag = { block: 103n, until: Date.now() + 1_000 };
    const page = await sellerPage(c, wallet);
    expect(page.text()).not.toContain("Finish creating your raffle");
    expect(page.text()).toContain("Your NFT is locked in. Once LABx approves, you can list it here.");
    expect(page.text()).toContain("State block105");
  });
});

describe("FU2-3 the raffle page Create opens while the node answering latest is behind the draft's creation", () => {
  it("control: with nothing confirmed in this page session, as after a full reload, shows the raffle as not found", async () => {
    vi.useFakeTimers();
    const c = chain("0x666666666666666666666666666666666666660a", 105n, { created: 100n, nftApproved: 102n, locked: 104n });
    const wallet = await connectWallet();
    c.state.lag = { block: 99n, until: Date.now() + 1_000 };
    const page = await sellerPage(c, wallet);
    expect(page.text()).toContain("This raffle was not found.");
  });

  it("waits for the block that showed the NFT locked instead of showing the raffle as not found", async () => {
    vi.useFakeTimers();
    const c = chain("0x666666666666666666666666666666666666660b", 101n, { created: 100n });
    const wallet = await connectWallet();
    await create(c, wallet);
    // The studio opens /seller/1. For the next second, "latest" comes from a node at block 99, before the draft.
    c.state.lag = { block: 99n, until: Date.now() + 1_000 };
    const page = await sellerPage(c, wallet);
    expect(page.text()).not.toContain("This raffle was not found.");
    expect(page.text()).toContain("Your NFT is locked in. Once LABx approves, you can list it here.");
    expect(page.text()).toContain("State block105");
  });
});

describe("FU-11 the studio after Create", () => {
  it("control: with nothing confirmed in this page session, as after a full reload, lists what the node answering latest returns", async () => {
    vi.useFakeTimers();
    const c = chain("0x6666666666666666666666666666666666666602", 105n, { created: 100n, nftApproved: 102n, locked: 104n });
    const wallet = await connectWallet();
    c.state.lag = { block: 99n, until: Date.now() + 1_000 };
    const page = await studio(c, wallet);
    expect(page.text()).toContain("No raffles yet");
  });

  it("lists the raffle Create just finished while the node answering latest is behind its draft", async () => {
    vi.useFakeTimers();
    const c = chain("0x6666666666666666666666666666666666666603", 101n, { created: 100n });
    const wallet = await connectWallet();
    await create(c, wallet);
    // The seller goes back to the studio. For the next second, "latest" comes from a node at block 99, before the draft.
    c.state.lag = { block: 99n, until: Date.now() + 1_000 };
    const page = await studio(c, wallet);
    expect(page.text()).not.toContain("No raffles yet");
    expect(page.text()).toContain("1 total");
    expect(page.text()).toContain("Night garden");
  });
});

describe("FU-4 the raffle page's refresh after the recovery panel confirms a send", () => {
  it("reads from the confirmed List's block while the node answering latest is behind it", async () => {
    vi.useFakeTimers();
    // LABx approved the draft at 103 and the seller's List was mined at 105, two blocks deep at head 106.
    const c = chain("0x6666666666666666666666666666666666666604", 106n, {
      created: 100n,
      nftApproved: 101n,
      locked: 102n,
      reviewed: 103n,
      opened: 105n
    });
    const list = keccak256(toBytes("list raffle 1"));
    c.state.mined.set(list, {
      to: c.manifest.address,
      input: encodeFunctionData({ abi: raffleAbi, functionName: "openWithPolicy", args: [ID, POLICY_HASH] }),
      nonce: 3,
      block: 105n
    });
    // The seller reloaded while List was confirming, so its outcome checkpoint is saved and the new page's recovery checks it.
    const saved = {
      [`labx:outcome:v1:31337:${c.manifest.address.toLowerCase()}:${c.manifest.runtimeCodeHash}:${SELLER.toLowerCase()}:${list}`]: list
    };
    const wallet = await connectWallet();
    // For the next second, "latest" comes from a node at block 104, before the List.
    c.state.lag = { block: 104n, until: Date.now() + 1_000 };
    const page = await sellerPage(c, wallet, saved, text => text.includes("Transaction confirmed"));
    expect(page.text()).toContain("Raffle #1 · openWithPolicyConfirmed in block 105.");
    expect(page.text()).not.toContain("List your raffle");
    expect(page.text()).toContain("State block106");
  });
});

describe("FU2-2 the pages that mount after a List the raffle page confirmed", () => {
  it("control: with nothing confirmed in this page session, as after a full reload, the seller's page and the studio show the draft before its List", async () => {
    vi.useFakeTimers();
    const c = chain("0x6666666666666666666666666666666666666607", 106n, {
      created: 100n,
      nftApproved: 101n,
      locked: 102n,
      reviewed: 103n,
      opened: 105n
    });
    const wallet = await connectWallet();
    // For the next second, "latest" comes from a node at block 104, before the List.
    c.state.lag = { block: 104n, until: Date.now() + 1_000 };
    const page = await sellerPage(c, wallet);
    expect(page.text()).toContain("List your raffle");
    expect(page.text()).toContain("State block104");
    c.state.lag = { block: 104n, until: Date.now() + 1_000 };
    const dashboard = await studio(c, wallet);
    expect(dashboard.text()).toContain("Approved by LABx");
  });

  /**
   * As in FU-4: LABx approved the draft at 103, the seller's List was mined at 105, two blocks deep at head 106, and the
   * seller reloaded while it was confirming. The seller's page confirms it through its recovery while "latest" comes from a
   * node at block 104, before the List. Afterwards "latest" comes from that node for another second.
   */
  async function afterConfirmedList(contract: Address) {
    const c = chain(contract, 106n, { created: 100n, nftApproved: 101n, locked: 102n, reviewed: 103n, opened: 105n });
    const list = keccak256(toBytes("list raffle 1"));
    c.state.mined.set(list, {
      to: c.manifest.address,
      input: encodeFunctionData({ abi: raffleAbi, functionName: "openWithPolicy", args: [ID, POLICY_HASH] }),
      nonce: 3,
      block: 105n
    });
    const saved = {
      [`labx:outcome:v1:31337:${c.manifest.address.toLowerCase()}:${c.manifest.runtimeCodeHash}:${SELLER.toLowerCase()}:${list}`]: list
    };
    const wallet = await connectWallet();
    c.state.lag = { block: 104n, until: Date.now() + 1_000 };
    const page = await sellerPage(c, wallet, saved, text => text.includes("Transaction confirmed"));
    expect(page.text()).toContain("State block106");
    c.state.lag = { block: 104n, until: Date.now() + 1_000 };
    return { c, wallet, page };
  }

  it("does not offer List again on the seller's page mounted again", async () => {
    vi.useFakeTimers();
    const { page } = await afterConfirmedList("0x6666666666666666666666666666666666666608");
    // The seller goes back to the studio and opens the raffle again.
    await page.remount();
    await page.settle(() => !page.text().includes("Loading raffle") && !page.text().includes("Updating"));
    expect(page.text()).not.toContain("List your raffle");
    expect(page.text()).toContain("State block106");
  });

  it("lists the raffle as live in the studio", async () => {
    vi.useFakeTimers();
    const { c, wallet } = await afterConfirmedList("0x6666666666666666666666666666666666666609");
    // The seller goes back to the studio.
    const dashboard = await studio(c, wallet);
    expect(dashboard.text()).not.toContain("Approved by LABx");
    expect(dashboard.text()).toContain("Your raffle is live");
  });
});

/**
 * The LABx owner's review page for raffle 1 after the owner pressed Approve and the Safe request went out, so the page holds
 * the approval's saved intent and checks for its execution automatically. The draft's NFT is locked at 102. `execute` is
 * the Safe's co-signers executing the approval in block 106, two blocks deep at 107; with `executedBeforeCheck` it happens
 * before the page's first check, and otherwise that check finds the execution still pending. `locks` grants the page's Web
 * Locks, at once by default.
 */
async function ownerReviewPage(
  contract: Address,
  executedBeforeCheck: boolean,
  locks = { request: async (_name: string, run: () => unknown) => run() }
) {
  const c = chain(contract, 105n, { created: 100n, nftApproved: 101n, locked: 102n });
  const owner = fixtureTrust.expectedOwner;
  const wallet = await connectWallet(owner);
  // Retiring the saved intent takes a Web Lock; react-dom reads the user agent when it loads.
  vi.stubGlobal("navigator", { userAgent: navigator.userAgent, locks });
  const execution = keccak256(toBytes("safe execution"));
  const execute = () => {
    c.state.steps.reviewed = 106n;
    c.state.head = 107n;
  };
  vi.spyOn(c.service, "discoverOwnerExecutions").mockImplementation(async () => {
    if (executedBeforeCheck) execute();
    return {
      candidates: [execution],
      cursor: undefined as never,
      scanned: { fromBlock: 105n, toBlock: c.state.head },
      head: { number: c.state.head, hash: blockHash(c.state.head), timestamp: blockTime(c.state.head) },
      caughtUp: true,
      reset: false
    };
  });
  vi.spyOn(c.service, "confirmOwnerExecution").mockImplementation(async () =>
    c.state.steps.reviewed === undefined
      ? { kind: "pending", hash: execution }
      : { kind: "executed", hash: execution, blockNumber: 106n, state: "approved", review: await c.service.readAdmission({ id: ID }) }
  );
  bench.browser = { kind: "configured", service: c.service, wallet };
  const intent: OwnerExecutionIntent = {
    action: {
      kind: "approveRaffle",
      id: ID,
      expectedReviewHash: REVIEW_HASH,
      attestations: { canonicalProvenance: true, transferRestrictions: true, drawFunding: true }
    },
    runtimeCodeHash: c.manifest.runtimeCodeHash,
    chainId: 31337,
    from: owner,
    to: c.manifest.address,
    value: 0n,
    data: encodeFunctionData({ abi: raffleAbi, functionName: "approveRaffle", args: [ID, REVIEW_HASH] }),
    reviewBlock: { number: 105n, hash: blockHash(105n), timestamp: blockTime(105n) },
    ownerGeneration: 0n,
    openingPolicyGeneration: 0n,
    reviewRevision: 1n
  };
  const saved = {
    [`labx:owner-review:v1:31337:${c.manifest.address.toLowerCase()}:${c.manifest.runtimeCodeHash}:${owner.toLowerCase()}:${ID}`]:
      serializeOwnerExecutionIntent(intent)
  };
  const page = await render(
    async () => (await import("../../components/review/OwnerReview")).LiveOwnerReviewDetail,
    { id: ID.toString() },
    saved,
    true
  );
  return { c, page, execute };
}

/**
 * The owner goes back to the queue, `away` runs, and the owner opens the raffle again. For the next second, "latest" comes
 * from a node at block 105, before the approval.
 */
async function reopenBehindApproval({ c, page }: Awaited<ReturnType<typeof ownerReviewPage>>, away?: () => Promise<void>) {
  c.state.lag = { block: 105n, until: Date.now() + 1_000 };
  await page.remount(away);
  await page.settle(() => !page.text().includes("Loading exact review data"));
}

describe("FU-11 the owner review page after a confirmed approval", () => {
  it("does not offer Approve again when it mounts again behind an approval its automatic check confirmed", async () => {
    vi.useFakeTimers();
    const review = await ownerReviewPage("0x6666666666666666666666666666666666666605", true);
    await review.page.settle(
      () => review.page.text().includes("Approval recorded") && review.page.text().includes("Approved for current draft")
    );
    await reopenBehindApproval(review);
    expect(review.page.text()).toContain("Approved for current draft");
    expect(review.page.text()).not.toContain("Approve this raffle");
    expect(review.page.text()).toContain("Review block107");
  });

  it("does not offer Approve again when it mounts again behind an approval the owner's Check execution again confirmed", async () => {
    vi.useFakeTimers();
    const review = await ownerReviewPage("0x6666666666666666666666666666666666666606", false);
    await review.page.settle(() => review.page.text().includes("Check execution again"));
    review.execute();
    await act(async () => {
      review.page.click("Check execution again");
    });
    await review.page.settle(
      () => review.page.text().includes("Approval recorded") && review.page.text().includes("Approved for current draft")
    );
    await reopenBehindApproval(review);
    expect(review.page.text()).toContain("Approved for current draft");
    expect(review.page.text()).not.toContain("Approve this raffle");
    expect(review.page.text()).toContain("Review block107");
  });
});

/** A Web Lock another tab of the owner holds, as while it saves its own review: each request waits until `release`. */
function heldLock() {
  const queue: (() => void)[] = [];
  let held = true;
  return {
    get waiting() {
      return queue.length;
    },
    locks: {
      request: async (_name: string, run: () => unknown) => {
        if (held) await new Promise<void>(resolve => queue.push(resolve));
        return run();
      }
    },
    release() {
      held = false;
      for (const resume of queue.splice(0)) resume();
    }
  };
}

describe("FU2-6 the owner review page left while its confirmed approval waits for the Web Lock", () => {
  it("does not offer Approve again when it mounts again behind an approval its automatic check confirmed", async () => {
    vi.useFakeTimers();
    const lock = heldLock();
    const review = await ownerReviewPage("0x666666666666666666666666666666666666660c", true, lock.locks);
    // The automatic check confirmed the approval and waits for the lock to retire the saved intent.
    await review.page.settle(() => lock.waiting > 0);
    // The owner goes back to the queue, the other tab releases the lock, and the owner opens the raffle again.
    await reopenBehindApproval(review, async () => {
      lock.release();
    });
    expect(review.page.text()).toContain("Approved for current draft");
    expect(review.page.text()).not.toContain("Approve this raffle");
    expect(review.page.text()).toContain("Review block107");
  });

  it("does not offer Approve again when it mounts again behind an approval the owner's Check execution again confirmed", async () => {
    vi.useFakeTimers();
    const lock = heldLock();
    const review = await ownerReviewPage("0x666666666666666666666666666666666666660d", false, lock.locks);
    await review.page.settle(() => review.page.text().includes("Check execution again"));
    review.execute();
    await act(async () => {
      review.page.click("Check execution again");
    });
    await review.page.settle(() => lock.waiting > 0);
    await reopenBehindApproval(review, async () => {
      lock.release();
    });
    expect(review.page.text()).toContain("Approved for current draft");
    expect(review.page.text()).not.toContain("Approve this raffle");
    expect(review.page.text()).toContain("Review block107");
  });
});
