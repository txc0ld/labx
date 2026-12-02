/**
 * P6 regression: the root layout's BenchProvider read the catalog's first page on every document load, so every page paid
 * for it, including the pages that never show it (in the G1 harness a direct /piece load made 195 requests, 68 of them for
 * the page itself). Only Explore (LiveExplore on /) and the draw records (FairnessRecords on /fairness) show the catalog.
 * Expected: a page that does not show it reads none of it; Explore and the draw records start the read when they mount
 * while nothing has read it; both show the same first page; and a page shown again after a client-side navigation shows the
 * catalog already read, without reading it again.
 *
 * The real BenchProvider, LiveExplore and FairnessRecords render in a React root over the fake DOM, with the real raffle
 * service over a fake RPC holding 13 raffles, one more than a catalog page.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPublicClient, http, keccak256, toBytes, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { configuredBrowserService } from "../../lib/chain/browser";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { BlockRef, DeploymentManifest } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { fixtureTrust } from "../fixtures/deployment";
import { FakeElement, installFakeDom, type FakeNode } from "../fixtures/fake-dom";

vi.mock("../../lib/chain/browser", () => ({ configuredBrowserService: vi.fn() }));

const CONTRACT: Address = "0x6666666666666666666666666666666666666666";
const USDC: Address = "0x7777777777777777777777777777777777777777";
const SELLER: Address = "0x4444444444444444444444444444444444444444";
const CODE: Hex = "0x6080604052";
const BLOCK: BlockRef = { number: 100n, hash: keccak256(toBytes("block 100")), timestamp: 1_800_000_000n };
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  version: 3,
  address: CONTRACT,
  usdc: USDC,
  runtimeCodeHash: keccak256(CODE),
  deploymentBlock: 1n
};
const FIRST_PAGE = Array.from({ length: 12 }, (_, index) => index + 1);

/** The RPC, holding 13 open raffles. `reads` lists every read the service makes, a contract read by its function. */
function rpc() {
  const state = { reads: [] as string[] };
  const client = createPublicClient({ transport: http("http://127.0.0.1:1") });
  vi.spyOn(client, "getBlock").mockImplementation(async () => {
    state.reads.push("getBlock");
    return { number: BLOCK.number, hash: BLOCK.hash, timestamp: BLOCK.timestamp } as never;
  });
  vi.spyOn(client, "getChainId").mockImplementation(async () => {
    state.reads.push("getChainId");
    return manifest.chainId;
  });
  vi.spyOn(client, "getCode").mockImplementation(async () => {
    state.reads.push("getCode");
    return CODE;
  });
  vi.spyOn(client, "readContract").mockImplementation(async input => {
    state.reads.push(input.functionName);
    const id = input.args?.[0] as bigint | undefined;
    switch (input.functionName) {
      case "contractVersion":
        return 3n;
      case "usdc":
        return USDC;
      case "nextId":
        return 14n;
      case "getRaffle":
        return {
          seller: SELLER,
          nft: CONTRACT,
          tokenId: id ?? 0n,
          salesEnd: BLOCK.timestamp + 86_400n,
          createdAt: BLOCK.timestamp,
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
          principalEscrow: 0n,
          feeEscrow: 0n,
          vrfRequestId: 0n,
          randomWord: 0n,
          winner: zeroAddress,
          packCount: 1,
          title: `Raffle ${id}`
        };
      case "getRafflePolicy":
        return fixtureTrust.expectedPolicy;
      case "getRaffleAdmission":
        return { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: true };
      case "getRaffleAccounting":
        return { grossPrincipal: 0n, buyerFees: 0n };
      case "getPack":
        return { name: "Member", priceUsdc: 25_000_000n, bonusEntries: 1, maxSupply: 20, sold: 0, active: true };
      case "lotCount":
        return 0n;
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
      // Explore's cards read each token's metadata; the collection has none, so each card shows the raffle's title.
      case "tokenURI":
        throw new Error("The collection has no token URI.");
      default:
        throw new Error(`Unexpected read ${input.functionName}`);
    }
  });
  return { client, state };
}

const unmount: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of unmount.splice(0)) await close();
  vi.unstubAllGlobals();
});

function elements(root: FakeNode): FakeElement[] {
  return root.childNodes.flatMap(child => (child instanceof FakeElement ? [child, ...elements(child)] : []));
}

/** The site under the root layout's BenchProvider, which stays mounted while client-side navigations change the page. */
async function site() {
  const chain = rpc();
  const { window, container } = installFakeDom();
  // Explore's title reads the reduced-motion preference.
  Object.assign(window, { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
  const service = createRaffleService(chain.client, manifest, memoryPendingJournal());
  vi.mocked(configuredBrowserService).mockReturnValue({ kind: "configured", service, wallet: new WalletSession(undefined, 31337) });
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { BenchProvider, useBench } = await import("../../lib/bench");
  const { LiveExplore } = await import("../../components/workflow/LiveExplore");
  const { FairnessRecords } = await import("../../components/workflow/FairnessRecords");
  /** A page that does not show the catalog, as /piece/<id>, /seller and /profile. */
  function RafflePage() {
    const bench = useBench();
    return createElement("p", null, `Raffle page, deployment ${bench.browser.kind}`);
  }
  const pages = { "/": LiveExplore, "/fairness": FairnessRecords, "/piece/1": RafflePage };
  const root = createRoot(container as unknown as Element);
  unmount.push(() =>
    act(async () => {
      root.unmount();
    })
  );
  return {
    reads: chain.state.reads,
    text: () => container.textContent,
    /** Shows `path`: the first call is the document load, later calls are client-side navigations. */
    async visit(path: keyof typeof pages) {
      await act(async () => {
        root.render(createElement(BenchProvider, null, createElement(pages[path])));
      });
      for (let tick = 0; tick < 50; tick++)
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
    },
    /** The raffles the page links to, in order. */
    raffleLinks: () =>
      elements(container).flatMap(element =>
        element.localName === "a" && element.attributes.get("href")?.startsWith("/piece/") ? [element.attributes.get("href")] : []
      ),
    /** The titles shown for those raffles: Explore's card headings, or the draw records' raffle links. */
    titles: (path: "/" | "/fairness") =>
      elements(container)
        .filter(element =>
          path === "/" ? element.localName === "h3" : element.localName === "a" && element.attributes.get("href")?.startsWith("/piece/")
        )
        .map(element => element.textContent)
  };
}

const catalogReads = (reads: readonly string[]) => reads.filter(read => read === "nextId").length;

describe("P6 the catalog's first page", () => {
  it("is not read on a page that does not show it, and is read once when Explore is shown after it", async () => {
    const page = await site();
    await page.visit("/piece/1");
    expect(page.text()).toBe("Raffle page, deployment configured");
    expect(page.reads).toEqual([]);

    await page.visit("/");
    expect(page.raffleLinks()).toEqual(FIRST_PAGE.map(id => `/piece/${id}`));
    expect(page.titles("/")).toEqual(FIRST_PAGE.map(id => `Raffle ${id}`));
    expect(catalogReads(page.reads)).toBe(1);
  });

  it("is not read on a page that does not show it, and is read once when the draw records are shown after it", async () => {
    const page = await site();
    await page.visit("/piece/1");
    expect(page.reads).toEqual([]);

    await page.visit("/fairness");
    expect(page.raffleLinks()).toEqual(FIRST_PAGE.map(id => `/piece/${id}`));
    expect(page.titles("/fairness")).toEqual(FIRST_PAGE.map(id => `Raffle ${id}`));
    expect(catalogReads(page.reads)).toBe(1);
  });

  it.each([
    ["/", "/fairness"],
    ["/fairness", "/"]
  ] as const)("control: a document load of %s and a navigation to %s show the same raffles from one read", async (first, second) => {
    const page = await site();
    await page.visit(first);
    expect(page.raffleLinks()).toEqual(FIRST_PAGE.map(id => `/piece/${id}`));
    expect(page.titles(first)).toEqual(FIRST_PAGE.map(id => `Raffle ${id}`));

    await page.visit(second);
    expect(page.raffleLinks()).toEqual(FIRST_PAGE.map(id => `/piece/${id}`));
    expect(page.titles(second)).toEqual(FIRST_PAGE.map(id => `Raffle ${id}`));
    await page.visit(first);
    expect(page.titles(first)).toEqual(FIRST_PAGE.map(id => `Raffle ${id}`));
    expect(catalogReads(page.reads)).toBe(1);
  });
});
