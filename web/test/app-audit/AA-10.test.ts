/**
 * AA-10 regression: a failed step on the receipts page keeps the purchases and receipts already listed. The page reads
 * records 30 purchases at a time with one wallet signature each (record-batches.ts; LivePrivateRecords passes
 * readPrivateRecords, which signs every read). After a rejected signature or a failed Load more read, the receipts that
 * earlier signatures read stay listed, Retry lists them again, only purchases without a record ask for a signature, and
 * Load more adds to the listed purchases instead of replacing them (PrivateRecordsPanel.tsx comments on SignedRecords and
 * loadRecords; private-record-feedback.browser.test.ts "keeps signed receipts through Load more").
 *
 * The real PrivateRecordsPanel renders in a React root over a small fake DOM, wired as LivePrivateRecords wires it, with
 * the real raffle service, wallet session and records client. The RPC, the wallet, the LABx API and the DOM are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  HttpRequestError,
  keccak256,
  numberToHex,
  toBytes,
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
const BUYER: Address = "0x5555555555555555555555555555555555555555";
const CONTRACT: Address = "0x6666666666666666666666666666666666666666";
const USDC: Address = "0x7777777777777777777777777777777777777777";
const CODE: Hex = "0x6080604052";
const EMAIL = "buyer@example.test";
/** Far enough past the deployment block that the first load (20,000 blocks) leaves older purchases for Load more. */
const HEAD = 30_000n;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  version: 3,
  address: CONTRACT,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};

type Purchase = { raffleId: bigint; block: bigint };

/** The RPC, holding the buyer's purchases in block order. While `down`, log reads fail as an unreachable endpoint does. */
function rpc(purchases: readonly Purchase[]) {
  const state = { down: false };
  const blockHash = (number: bigint) => keccak256(toBytes(`block ${number}`));
  const client = createPublicClient({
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
            const { functionName } = decodeFunctionData({ abi: raffleAbi, data: (args[0] as { data: Hex }).data });
            if (functionName === "contractVersion") return encodeFunctionResult({ abi: raffleAbi, functionName, result: 3n });
            if (functionName === "usdc") return encodeFunctionResult({ abi: raffleAbi, functionName, result: USDC });
          }
          if (method === "eth_getLogs") {
            if (state.down) throw new HttpRequestError({ url: "http://127.0.0.1:8545", status: 503 });
            const { fromBlock, toBlock } = args[0] as { fromBlock: Hex; toBlock: Hex };
            return purchases.flatMap((purchase, index) =>
              purchase.block < BigInt(fromBlock) || purchase.block > BigInt(toBlock)
                ? []
                : [
                    {
                      address: CONTRACT,
                      topics: encodeEventTopics({
                        abi: raffleAbi,
                        eventName: "PackPurchased",
                        args: { id: purchase.raffleId, buyer: BUYER }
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
  return { client, state };
}

/**
 * The buyer's wallet and the LABx API. The wallet rejects the signatures numbered in `rejected`, as a person who cancels
 * does. Every records request is answered with each purchase it names, not yet emailed.
 */
async function buyer(rejected: readonly number[]) {
  const seen = { signatures: 0, posted: [] as number[] };
  const provider: WalletProvider = {
    async request({ method }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [BUYER];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "personal_sign") {
        seen.signatures += 1;
        if (rejected.includes(seen.signatures)) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        return `0x${"ab".repeat(65)}`;
      }
      throw new Error(`Unexpected wallet request ${method}`);
    }
  };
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
    seen.posted.push(input.purchases.length);
    return Response.json({
      ok: true,
      agreements: input.raffleIds.map(raffleId => ({ raffleId, recorded: true, at: null })),
      receipts: input.purchases.map(purchase => ({ ...purchase, sent: [], full: false }))
    });
  });
  const wallet = new WalletSession(provider, 31337);
  await wallet.connect();
  return { wallet, seen };
}

const unmount: (() => Promise<void>)[] = [];

/** Opens the receipts page for the buyer and waits for its purchases. */
async function openReceipts(chain: ReturnType<typeof rpc>, rejected: readonly number[] = []) {
  const { container } = installFakeDom(ORIGIN);
  const { wallet, seen } = await buyer(rejected);
  const service = createRaffleService(chain.client, manifest, memoryPendingJournal());
  vi.mocked(configuredBrowserService).mockReturnValue({ kind: "configured", service, wallet });
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { PrivateRecordsPanel } = await import("../../components/workflow/PrivateRecordsPanel");
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  const count = (tag: string, text: string) => byText(container, tag, text).length;
  /** Lets the reads and requests run until `ready` holds. */
  async function until(ready: () => boolean) {
    for (let attempt = 0; attempt < 500 && !ready(); attempt++)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    if (!ready()) throw new Error(`The page did not settle: ${container.textContent}`);
  }
  const page = {
    count,
    /** Purchases listed with their receipt: each has its own transaction details. */
    listed: () => count("summary", "Transaction details"),
    text: () => container.textContent,
    until,
    async press(name: string, ready: () => boolean) {
      await act(async () => {
        click(container, name);
      });
      await until(ready);
    }
  };
  await act(async () => {
    root.render(
      createElement(PrivateRecordsPanel, {
        browser: { kind: "configured", service, wallet },
        email: EMAIL,
        readRecords: input => readPrivateRecords(wallet, input),
        deliverReceipt: input => sendPurchaseReceipt(wallet, { ...input, to: EMAIL })
      })
    );
  });
  await until(() => count("button", "Sign to see receipts") === 1);
  return { page, seen };
}

afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

describe("AA-10 a failed step on the receipts page", () => {
  it("keeps the receipts the first signature read when the second is rejected, and asks again only for the purchase without one", async () => {
    // 31 recent purchases take two signatures; one older purchase waits for Load more.
    const chain = rpc([
      { raffleId: 2n, block: 5_000n },
      ...Array.from({ length: 31 }, (_, index) => ({ raffleId: 1n, block: 29_000n + BigInt(index) }))
    ]);
    const { page, seen } = await openReceipts(chain, [2]);
    // Control: the page says the 31 purchases take two signatures.
    expect(page.text()).toContain("You’ll sign 2 times.");

    await page.press("Sign to see receipts", () => page.count("button", "Retry") === 1);
    // Control: the second signature was the one rejected, and the page says so.
    expect(page.count("span", "User rejected the request.")).toBe(1);
    const listedAfterRejection = page.listed();
    const loadMoreAfterRejection = page.count("button", "Load more");

    await page.press("Retry", () => page.count("button", "Sign to see receipts") === 1);
    const asksTwiceAfterRetry = page.text().includes("You’ll sign 2 times.");
    await page.press("Sign to see receipts", () => page.listed() === 31);

    expect({ listedAfterRejection, loadMoreAfterRejection, asksTwiceAfterRetry, signatures: seen.signatures, posted: seen.posted }).toEqual(
      { listedAfterRejection: 30, loadMoreAfterRejection: 0, asksTwiceAfterRetry: false, signatures: 3, posted: [30, 1] }
    );
  });

  it("keeps the signed receipt when Load more fails, and Load more after Retry adds the older purchase to it", async () => {
    const chain = rpc([
      { raffleId: 2n, block: 5_000n },
      { raffleId: 1n, block: 29_000n }
    ]);
    const { page, seen } = await openReceipts(chain);
    await page.press("Sign to see receipts", () => page.listed() === 1);

    chain.state.down = true;
    await page.press("Load more", () => page.count("button", "Retry") === 1);
    const listedAfterFailure = page.listed();
    const loadMoreAfterFailure = page.count("button", "Load more");

    chain.state.down = false;
    await page.press("Retry", () => page.count("button", "Load more") === 1);
    await page.press("Load more", () => page.count("button", "Sign to see receipts") === 1);
    await page.press("Sign to see receipts", () => page.listed() === 2);

    expect({ listedAfterFailure, loadMoreAfterFailure, signatures: seen.signatures, posted: seen.posted }).toEqual({
      listedAfterFailure: 1,
      loadMoreAfterFailure: 0,
      signatures: 2,
      posted: [1, 1]
    });
  });
});
