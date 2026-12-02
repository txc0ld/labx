/**
 * AA-29 regression: a catalog refresh clears the catalog's load-more failure. BenchProvider holds one banner, shown on
 * Explore and on Profile (LiveExplore.tsx, app/profile/page.tsx). A failed "Load more raffles" sets it to "More raffles
 * could not be loaded. Refresh and retry." (bench.tsx loadMoreCatalog). refreshCatalog, which the studio calls after a
 * confirmed Create (LiveSeller.tsx), replaces the catalog with a fresh first page, so that failure no longer applies.
 *
 * The real BenchProvider renders in a React root over the fake DOM, with the real raffle service over a fake RPC holding
 * 13 raffles, one more than a catalog page. A probe uses the provider as its callers do: it starts the catalog read when it
 * mounts and shows the banner as LiveExplore does, and calls loadMoreCatalog as Explore's Load more and refreshCatalog as the
 * studio does.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPublicClient, http, HttpRequestError, keccak256, toBytes, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { configuredBrowserService } from "../../lib/chain/browser";
import { memoryPendingJournal } from "../../lib/chain/pending-journal";
import { createRaffleService } from "../../lib/chain/service";
import type { BlockRef, DeploymentManifest } from "../../lib/chain/types";
import { WalletSession } from "../../lib/chain/wallet-session";
import { fixtureTrust } from "../fixtures/deployment";
import { click, installFakeDom } from "../fixtures/fake-dom";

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

/** The RPC, holding 13 open raffles. While `down`, every read fails as an unreachable endpoint does. */
function rpc() {
  const state = { down: false, pages: 0 };
  const client = createPublicClient({ transport: http("http://127.0.0.1:1") });
  function answer<T>(value: T): T {
    if (state.down) throw new HttpRequestError({ url: "http://127.0.0.1:8545", status: 503 });
    return value;
  }
  vi.spyOn(client, "getBlock").mockImplementation(
    async () => answer({ number: BLOCK.number, hash: BLOCK.hash, timestamp: BLOCK.timestamp }) as never
  );
  vi.spyOn(client, "getChainId").mockImplementation(async () => answer(manifest.chainId));
  vi.spyOn(client, "getCode").mockImplementation(async () => answer(CODE));
  vi.spyOn(client, "readContract").mockImplementation(async input => {
    const id = input.args?.[0] as bigint | undefined;
    switch (answer(input.functionName)) {
      case "contractVersion":
        return 3n;
      case "usdc":
        return USDC;
      case "nextId":
        state.pages += 1;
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

describe("AA-29 the catalog's load-more failure", () => {
  it("is gone once the studio's refresh has loaded the catalog again", async () => {
    const chain = rpc();
    const { container } = installFakeDom();
    const service = createRaffleService(chain.client, manifest, memoryPendingJournal());
    vi.mocked(configuredBrowserService).mockReturnValue({ kind: "configured", service, wallet: new WalletSession(undefined, 31337) });
    const { act, createElement, useEffect } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { BenchProvider, useBench } = await import("../../lib/bench");
    function Catalog() {
      const bench = useBench();
      useEffect(() => {
        if (bench.catalog.kind === "idle") void bench.refreshCatalog();
      }, [bench.catalog.kind, bench.refreshCatalog]);
      return createElement(
        "div",
        null,
        bench.banner ? createElement("p", { role: "status" }, bench.banner.text) : null,
        createElement("p", null, bench.catalog.kind === "ready" ? `${bench.catalog.items.length} raffles` : bench.catalog.kind),
        createElement("button", { type: "button", onClick: () => void bench.loadMoreCatalog() }, "Load more raffles"),
        // The studio refreshes the catalog after a confirmed Create.
        createElement("button", { type: "button", onClick: () => void bench.refreshCatalog() }, "Refresh catalog")
      );
    }
    const root = createRoot(container as unknown as Element);
    unmount.push(() =>
      act(async () => {
        root.unmount();
      })
    );
    async function until(ready: () => boolean) {
      for (let attempt = 0; attempt < 500 && !ready(); attempt++)
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
      if (!ready()) throw new Error(`The page did not settle: ${container.textContent}`);
    }
    await act(async () => {
      root.render(createElement(BenchProvider, null, createElement(Catalog)));
    });
    await until(() => container.textContent.includes("12 raffles"));

    chain.state.down = true;
    await act(async () => {
      click(container, "Load more raffles");
    });
    await until(() => container.textContent.includes("More raffles could not be loaded."));
    // Control: the failed Load more kept the first page and showed its failure.
    expect(container.textContent).toBe("More raffles could not be loaded. Refresh and retry.12 rafflesLoad more rafflesRefresh catalog");

    chain.state.down = false;
    await act(async () => {
      click(container, "Refresh catalog");
    });
    await until(() => chain.state.pages === 2 && container.textContent.includes("12 raffles"));
    expect(container.textContent).toBe("12 rafflesLoad more rafflesRefresh catalog");
  });
});
