/**
 * AA-08 regression: an unlisted raffle's page must not show fee terms the contract has not pinned.
 *
 * The contract writes a raffle's policy only when it opens, so getRafflePolicy answers all zeros for a draft and for a
 * raffle cancelled before listing. "Contract and review details" rendered those zeros as "0% or 0.00 USDC per purchase",
 * "0% of sales" and a zero treasury on /seller/{id}, where Create lands, and on /piece/{id}.
 *
 * The loaded raffle page renders with React's server renderer, as test/raffle-page.test.ts renders the checkout. Only the
 * chain service and the wallet are fakes; no effect runs, so nothing is read.
 */
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { LoadedRaffle } from "../../components/workflow/RaffleWorkspace";
import type { RaffleService, WalletSessionPort } from "../../lib/chain/ports";
import type { DeploymentManifest, RafflePolicy, RaffleSnapshot, WalletSnapshot } from "../../lib/chain/types";
import { availableActions } from "../../lib/chain/workflow";
import { PUBLISHED_TERMS_HASH } from "../../lib/published-terms";
import { fixtureTrust } from "../fixtures/deployment";

// Vitest compiles the page's TSX with the classic JSX runtime, which looks React up globally.
Object.assign(globalThis, { React });

const VISITOR: Address = "0x1111111111111111111111111111111111111111";
const SELLER: Address = "0x4444444444444444444444444444444444444444";
const CONTRACT: Address = "0x5555555555555555555555555555555555555555";
const NOW = 1_800_000_000n;
const DAY = 86_400n;
const manifest: DeploymentManifest = {
  ...fixtureTrust,
  chainId: 31337,
  address: CONTRACT,
  usdc: SELLER,
  runtimeCodeHash: zeroHash,
  deploymentBlock: 1n,
  version: 3
};
/** What getRafflePolicy answers before a raffle opens. */
const UNPINNED: RafflePolicy = {
  coordinator: zeroAddress,
  treasury: zeroAddress,
  termsHash: zeroHash,
  keyHash: zeroHash,
  subscriptionId: 0n,
  callbackGasLimit: 0,
  requestConfirmations: 0,
  nativePayment: false,
  buyerFeeBps: 0,
  sellerFeeBps: 0,
  minBuyerFeeUsdc: 0n
};

function snapshot(phase: number, listed: boolean, policy: RafflePolicy): RaffleSnapshot {
  return {
    id: 1n,
    block: { number: 50n, hash: zeroHash, timestamp: NOW },
    raffle: {
      seller: SELLER,
      nft: CONTRACT,
      tokenId: 7n,
      salesEnd: NOW + DAY,
      createdAt: 1n,
      drawnAt: 0n,
      vrfRequestedAt: 0n,
      phase,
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
      title: "Night garden"
    },
    packs: [{ name: "Entry", priceUsdc: 10_000_000n, bonusEntries: 1, maxSupply: 10, sold: 0, active: true }],
    policy,
    admission:
      phase === 0
        ? {
            status: "pending",
            reviewHash: zeroHash,
            record: { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: false }
          }
        : {
            status: listed ? "opened" : "not-opened",
            reviewHash: null,
            record: { reviewRevision: 1n, approvedReviewHash: zeroHash, approvedBy: zeroAddress, approvedAtOpening: listed }
          },
    accounting: { grossPrincipal: 0n, buyerFees: 0n },
    lotCount: 0n,
    paused: false,
    owner: zeroAddress,
    ethEnabled: false,
    drawStartGrace: 7n * DAY,
    randomnessGrace: 7n * DAY,
    revealGrace: 7n * DAY
  };
}

function renderPage(value: RaffleSnapshot) {
  const session: WalletSnapshot = { kind: "connected", account: VISITOR, chainId: 31337, revision: 1 };
  const wallet: WalletSessionPort = {
    getSnapshot: () => session,
    subscribe: () => () => {},
    connect: async () => session,
    refresh: async () => session,
    disconnect: () => {},
    assertCurrent: async () => {},
    requestTransaction: async (): Promise<Hex> => zeroHash,
    signMessage: async (): Promise<Hex> => zeroHash
  };
  const service = { manifest } as unknown as RaffleService;
  return renderToStaticMarkup(
    createElement(LoadedRaffle, {
      browser: { kind: "configured", service, wallet },
      snapshot: value,
      revealedAt: undefined,
      termsHash: PUBLISHED_TERMS_HASH,
      availableActions,
      refresh: async () => {},
      poll: async () => {},
      refreshState: { kind: "idle" },
      mode: "public"
    })
  );
}

describe("AA-08 the fee terms under Contract and review details", () => {
  it.each([
    ["a draft", 0],
    ["a raffle cancelled before it was listed", 6]
  ] as const)("shows no fee or treasury rows for %s", (_name, phase) => {
    const markup = renderPage(snapshot(phase, false, UNPINNED));
    expect(markup).toContain("<dt>Seller</dt>");
    expect(markup).not.toContain("<dt>Processing fee</dt>");
    expect(markup).not.toContain("<dt>Seller fee</dt>");
    expect(markup).not.toContain("<dt>Treasury</dt>");
    expect(markup).not.toContain(zeroAddress);
  });

  it("shows the fee terms pinned when the raffle was listed", () => {
    const markup = renderPage(snapshot(1, true, { ...fixtureTrust.expectedPolicy, termsHash: PUBLISHED_TERMS_HASH }));
    expect(markup).toContain(
      "<dt>Processing fee</dt><dd>2% or 2.50 USDC per purchase, whichever is more. Not refunded, including on cancellation.</dd>"
    );
    expect(markup).toContain("<dt>Seller fee</dt><dd>2% of sales, charged only when the raffle finishes</dd>");
    expect(markup).toContain(`<dt>Treasury</dt><dd class="hash">${fixtureTrust.expectedPolicy.treasury}</dd>`);
  });
});
