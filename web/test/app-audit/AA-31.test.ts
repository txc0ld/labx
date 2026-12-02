/**
 * AA-31 regression: no render shows the previous account's rows under a new account. A wallet session can publish account
 * B straight after account A, with no disconnected snapshot between them, when a refresh reads B before or without an
 * accountsChanged event (wallet-session.ts refresh; assertCurrent refreshes before every signature and transaction).
 * BuyerRaffles drops the earlier account's rows in the render where the snapshot changes (BuyerRaffles.tsx, bug 5 in
 * docs/audits/frontend-consistency.md). Account history, receipts and the seller studio must do the same.
 *
 * Each component renders in a React root over the fake DOM, under a Profiler that records the page text of every commit,
 * with the real raffle service and wallet session, and for receipts the real records client. The RPC, the wallet, the
 * LABx API and the DOM are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, Profiler, type ReactElement } from "react";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  keccak256,
  numberToHex,
  pad,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from "viem";
import { raffleAbi } from "../../lib/chain/abi";
import { readPrivateRecords, sendPurchaseReceipt } from "../../lib/chain/api";
import { configuredBrowserService } from "../../lib/chain/browser";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { DeploymentManifest, WalletProvider } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { PUBLISHED_TERMS_HASH, TERMS_VERSION } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";
import { byText, click, installFakeDom } from "../fixtures/fake-dom";

vi.mock("../../lib/chain/browser", () => ({ configuredBrowserService: vi.fn() }));

const ORIGIN = "https://labx.test";
const A: Address = "0x4444444444444444444444444444444444444444";
const B: Address = "0x5555555555555555555555555555555555555555";
const CONTRACT: Address = "0x6666666666666666666666666666666666666666";
const USDC: Address = "0x7777777777777777777777777777777777777777";
const CODE: Hex = "0x6080604052";
const EMAIL = "buyer@example.test";
const HEAD = 1_000n;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  version: 3,
  address: CONTRACT,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};
/** A bought into raffle 7 and B into raffle 8. */
const PURCHASES = [
  { buyer: A, raffleId: 7n, block: 900n },
  { buyer: B, raffleId: 8n, block: 950n }
];

/** A's open raffle 1, "Night garden 1", with one membership sold. B sells nothing. */
function raffleRead(functionName: string, id: bigint | undefined): unknown {
  switch (functionName) {
    case "contractVersion":
      return 3n;
    case "usdc":
      return USDC;
    case "nextId":
      return 2n;
    case "getRaffle":
      return {
        seller: A,
        nft: CONTRACT,
        tokenId: 7n,
        salesEnd: 1_800_086_400n,
        createdAt: 1_800_000_000n,
        drawnAt: 0n,
        vrfRequestedAt: 0n,
        phase: 1,
        escrowed: true,
        snapshotted: false,
        revealed: false,
        reserveNonce: zeroHash,
        reserveCommit: zeroHash,
        publicHash: zeroHash,
        lotCursor: 0n,
        snapshotTotal: 0n,
        principalEscrow: 25_000_000n,
        feeEscrow: 0n,
        vrfRequestId: 0n,
        randomWord: 0n,
        winner: zeroAddress,
        packCount: 1,
        title: `Night garden ${id}`
      };
    case "getRafflePolicy":
      return fixtureTrust.expectedPolicy;
    case "getRaffleAdmission":
      return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: true };
    case "getRaffleAccounting":
      return { grossPrincipal: 25_000_000n, buyerFees: 2_500_000n };
    case "getPack":
      return { name: "Member", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 20, sold: 1, active: true };
    case "lotCount":
      return 1n;
    case "paused":
      return false;
    case "owner":
      return fixtureTrust.expectedOwner;
    case "ethPathEnabled":
      return false;
    case "DRAW_START_GRACE":
    case "VRF_ABORT_AFTER":
    case "REVEAL_GRACE":
      return 604_800n;
    default:
      throw new Error(`Unexpected read ${functionName}`);
  }
}

function rpc() {
  const blockHash = (number: bigint) => keccak256(toBytes(`block ${number}`));
  return createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const args = (params ?? []) as readonly unknown[];
          if (method === "eth_chainId") return numberToHex(31337);
          if (method === "eth_getCode") return CODE;
          if (method === "eth_getBlockByNumber") {
            const number = args[0] === "latest" ? HEAD : BigInt(args[0] as Hex);
            return { number: numberToHex(number), hash: blockHash(number), timestamp: numberToHex(1_800_000_000n + number) };
          }
          if (method === "eth_call") {
            const { functionName, args: inputs } = decodeFunctionData({ abi: raffleAbi, data: (args[0] as { data: Hex }).data });
            return encodeFunctionResult({
              abi: raffleAbi,
              functionName,
              result: raffleRead(functionName, inputs?.[0] as bigint | undefined)
            } as never);
          }
          if (method === "eth_getLogs") {
            const { fromBlock, toBlock, topics } = args[0] as { fromBlock: Hex; toBlock: Hex; topics: readonly unknown[] };
            return PURCHASES.flatMap((purchase, index) =>
              purchase.block < BigInt(fromBlock) ||
              purchase.block > BigInt(toBlock) ||
              topics[2] !== pad(purchase.buyer.toLowerCase() as Address)
                ? []
                : [
                    {
                      address: CONTRACT,
                      topics: encodeEventTopics({
                        abi: raffleAbi,
                        eventName: "PackPurchased",
                        args: { id: purchase.raffleId, buyer: purchase.buyer }
                      }),
                      data: encodeAbiParameters(
                        [
                          { type: "uint8" },
                          { type: "uint32" },
                          { type: "uint32" },
                          { type: "uint256" },
                          { type: "uint256" },
                          { type: "bool" }
                        ],
                        [0, 1, 1, 25_000_000n, 2_500_000n, false]
                      ),
                      blockNumber: numberToHex(purchase.block),
                      blockHash: blockHash(purchase.block),
                      transactionHash: keccak256(toBytes(`purchase ${index}`)),
                      transactionIndex: "0x0",
                      logIndex: "0x0",
                      removed: false
                    }
                  ]
            );
          }
          throw new Error(`Unexpected RPC request ${method}`);
        }
      },
      { retryCount: 0 }
    )
  });
}

/** The LABx API: records requests are answered with each purchase they name, not yet emailed. */
function recordsApi() {
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/workflow/context")
      return Response.json({
        ok: true,
        context: { origin: ORIGIN, chainId: 31337, contract: CONTRACT, termsHash: PUBLISHED_TERMS_HASH, termsVersion: TERMS_VERSION }
      });
    if (path !== "/api/records") throw new Error(`Unexpected API request ${path}`);
    const { input } = JSON.parse(String(init?.body)) as {
      input: { raffleIds: string[]; purchases: { transactionHash: Hex; logIndex: number }[] };
    };
    return Response.json({
      ok: true,
      agreements: input.raffleIds.map(raffleId => ({ raffleId, recorded: true, at: null })),
      receipts: input.purchases.map(purchase => ({ ...purchase, sent: [], full: false }))
    });
  });
}

const unmount: (() => Promise<void>)[] = [];

/** A page for account A in a wallet that also holds B. */
async function openPage() {
  const { container } = installFakeDom(ORIGIN);
  let account = A;
  const provider: WalletProvider = {
    async request({ method }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "personal_sign") return `0x${"ab".repeat(65)}`;
      throw new Error(`Unexpected wallet request ${method}`);
    }
  };
  const wallet = new WalletSession(provider, 31337);
  await wallet.connect();
  const browser = { kind: "configured" as const, service: createRaffleService(rpc(), manifest, memoryPendingJournal()), wallet };
  vi.mocked(configuredBrowserService).mockReturnValue(browser);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  /** The page text of every commit since the wallet switched to B. */
  const commits: string[] = [];
  const text = () => container.textContent;
  async function until(ready: () => boolean) {
    for (let attempt = 0; attempt < 500 && !ready(); attempt++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    if (!ready()) throw new Error(`The page did not settle: ${text()}`);
  }
  return {
    browser,
    commits,
    text,
    until,
    count: (tag: string, label: string) => byText(container, tag, label).length,
    async show(page: ReactElement) {
      await act(async () => {
        root.render(
          createElement(
            Profiler,
            {
              id: "page",
              onRender: () => {
                commits.push(text());
              }
            },
            page
          )
        );
      });
    },
    async press(name: string, ready: () => boolean) {
      await act(async () => {
        click(container, name);
      });
      await until(ready);
    },
    /** The wallet now reports B with no accountsChanged event, and the next refresh, as assertCurrent runs one, reads it. */
    async switchToB() {
      account = B;
      commits.length = 0;
      await act(async () => {
        await wallet.refresh();
      });
    }
  };
}

afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

describe("AA-31 a wallet that reports a new account without disconnecting first", () => {
  it("never shows the earlier account's history under the new one", async () => {
    const page = await openPage();
    const { AccountHistory } = await import("../../components/workflow/AccountHistory");
    await page.show(createElement(AccountHistory, { browser: page.browser }));
    await page.until(() => page.text().includes("Raffle#7"));

    await page.switchToB();
    await page.until(() => page.text().includes("Raffle#8"));
    // Control: every commit since the switch shows B as the connected account.
    expect(page.commits.filter(text => !text.startsWith("Connected0x5555…5555"))).toEqual([]);
    expect(page.commits.filter(text => text.includes("Raffle#7"))).toEqual([]);
  });

  it("never shows the earlier account's receipts under the new one", async () => {
    recordsApi();
    const page = await openPage();
    const { PrivateRecordsPanel } = await import("../../components/workflow/PrivateRecordsPanel");
    const { wallet } = page.browser;
    // Wired as LivePrivateRecords wires the panel.
    await page.show(
      createElement(PrivateRecordsPanel, {
        browser: page.browser,
        email: EMAIL,
        readRecords: input => readPrivateRecords(wallet, input),
        deliverReceipt: input => sendPurchaseReceipt(wallet, { ...input, to: EMAIL })
      })
    );
    await page.until(() => page.count("button", "Sign to see receipts") === 1);
    await page.press("Sign to see receipts", () => page.text().includes("Raffle #7"));

    await page.switchToB();
    await page.until(() => page.count("button", "Sign to see receipts") === 1);
    expect(page.commits.filter(text => !text.startsWith("Connected0x5555…5555"))).toEqual([]);
    expect(page.commits.filter(text => text.includes("Raffle #7"))).toEqual([]);
  });

  it("never shows the earlier account's raffles or revenue in the seller studio under the new one", async () => {
    const page = await openPage();
    const { SellerDashboard } = await import("../../components/workflow/SellerDashboard");
    await page.show(createElement(SellerDashboard, { browser: page.browser }));
    await page.until(() => page.text().includes("Night garden 1"));

    await page.switchToB();
    await page.until(() => page.text().includes("No raffles yet"));
    expect(page.commits.filter(text => !text.startsWith("Connected0x5555…5555"))).toEqual([]);
    expect(page.commits.filter(text => text.includes("Night garden") || text.includes("Sales25.00 USDC"))).toEqual([]);
  });
});
