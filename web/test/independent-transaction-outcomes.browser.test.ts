import { openWalletActivity } from "./fixtures/wallet-activity";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { decodeEventLog, encodeFunctionData, keccak256, toBytes, toHex, type Address, type Hex } from "viem";
import type { Route } from "playwright";
import { raffleAbi } from "../lib/chain/abi";
import { PUBLISHED_TERMS_HASH } from "../lib/published-terms";
import { transactionIntent } from "../lib/chain/pending-journal";
import type { RaffleService, WalletSessionPort } from "../lib/chain/ports";
import type { DraftInput, WorkflowAction } from "../lib/chain/types";
import { browserChain } from "./fixtures/browser-chain";
import { localChain, type LocalChain } from "./fixtures/local-chain";
import { standardMembershipPacks } from "./fixtures/membership-tiers";
import { connectWallet } from "./fixtures/connect-wallet";

const run = process.env.RUN_INDEPENDENT_TRANSACTION_OUTCOMES_BROWSER === "1" ? describe : describe.skip;

run("independent transaction outcome ownership", () => {
  let chain: LocalChain;
  let service: RaffleService;
  let seller: WalletSessionPort;
  let fixture: Awaited<ReturnType<typeof browserChain>>;
  const getRaffleSelector = encodeFunctionData({ abi: raffleAbi, functionName: "getRaffle", args: [1n] })
    .slice(0, 10)
    .toLowerCase();

  function isRaffleSnapshotRead(request: unknown) {
    if (
      typeof request !== "object" ||
      request === null ||
      !("method" in request) ||
      request.method !== "eth_call" ||
      !("params" in request) ||
      !Array.isArray(request.params)
    )
      return false;
    const call = request.params[0];
    return (
      typeof call === "object" &&
      call !== null &&
      "data" in call &&
      typeof call.data === "string" &&
      call.data.toLowerCase().startsWith(getRaffleSelector)
    );
  }

  async function act(action: WorkflowAction, wallet: WalletSessionPort) {
    const prepared = await service.prepare({ action, wallet });
    const submitted = await service.submit({ prepared, wallet });
    await chain.mine();
    await chain.mine();
    expect(await service.confirm({ transaction: submitted, timeoutMs: 3_000 })).toMatchObject({ kind: "confirmed" });
    return submitted;
  }

  async function createOpenRaffle(tokenId: bigint, title: string, priceUsdc: bigint) {
    const block = await chain.client.getBlock();
    const commitment = keccak256(toBytes(`independent-outcome-${tokenId.toString()}`));
    const draft: DraftInput = {
      nft: chain.nft.address,
      tokenId,
      salesEnd: block.timestamp + 7_200n,
      reserveNonce: commitment,
      reserveCommit: commitment,
      title,
      packs: standardMembershipPacks(() => ({ priceUsdc, bonusEntries: 2, maxSupply: 20 }))
    };
    await act({ kind: "createDraft", draft }, seller);
    const id = (await chain.client.readContract({ address: chain.raffle.address, abi: raffleAbi, functionName: "nextId" })) - 1n;
    await act({ kind: "approvePrize", id }, seller);
    await act({ kind: "escrow", id }, seller);
    await chain.admit(id);
    const policy = await service.openingPolicy();
    await act({ kind: "open", id, expectedPolicyHash: policy.hash }, seller);
    return id;
  }

  function journalKey(account: Address) {
    return `labx:pending:v1:${chain.manifest.chainId}:${chain.manifest.address.toLowerCase()}:${chain.manifest.runtimeCodeHash.toLowerCase()}:${account.toLowerCase()}`;
  }

  function outcomeCheckpointKey(account: Address, hash: Hex) {
    return `labx:outcome:v1:${chain.manifest.chainId}:${chain.manifest.address.toLowerCase()}:${chain.manifest.runtimeCodeHash.toLowerCase()}:${account.toLowerCase()}:${hash.toLowerCase()}`;
  }

  async function openPiece(id: bigint, account: Address) {
    await fixture.switchAccount(account);
    const response = await fixture.page.goto(`${fixture.baseUrl}/piece/${id.toString()}`, { waitUntil: "domcontentloaded" });
    expect(response?.status()).toBe(200);
    await connectWallet(fixture.page, fixture.page.locator(".wallet-identity", { hasText: `${account.slice(0, 6)}…${account.slice(-4)}` }));
  }

  /** Ticks the one agreement box, which shows the Buy control. No signature is involved. */
  async function accept() {
    const agreement = fixture.page.locator(".agreements input[type=checkbox]");
    await agreement.waitFor({ state: "visible", timeout: 10_000 });
    await agreement.check();
  }

  /** The Buy button, ready. Its click goes straight to the wallet; with an allowance in place it sends only the purchase. */
  async function reachPurchase() {
    await accept();
    const purchase = fixture.page.getByRole("button", { name: /^Buy for [\d.,]+ USDC$/ });
    await expect.poll(() => purchase.isEnabled(), { timeout: 10_000 }).toBe(true);
    return purchase;
  }

  /** The saved transaction's recovery in the buyer controls; its manual form waits behind Details. */
  function savedRecovery() {
    return fixture.page.locator(".buyer-flow .transaction-state", { hasText: "Your last transaction hasn’t settled yet." });
  }
  async function openDetails(scope: ReturnType<typeof savedRecovery>) {
    const details = scope.locator("details").first();
    if (!(await details.evaluate(element => element.hasAttribute("open")))) await details.locator("summary").first().click();
  }

  async function purchased(id: bigint, buyer: Address) {
    const logs = await chain.client.getLogs({ address: chain.raffle.address, fromBlock: chain.manifest.deploymentBlock });
    return logs.flatMap(log => {
      try {
        const event = decodeEventLog({ abi: raffleAbi, data: log.data, topics: log.topics, strict: true });
        return event.eventName === "PackPurchased" && event.args.id === id && event.args.buyer.toLowerCase() === buyer.toLowerCase()
          ? [event.args]
          : [];
      } catch {
        return [];
      }
    });
  }

  beforeAll(async () => {
    chain = await localChain();
    service = chain.service;
    seller = chain.wallet(chain.seller).session;
    await seller.connect();
    for (const tokenId of [981n, 982n, 983n, 984n]) await chain.write(chain.nft, "mint", [chain.seller, tokenId]);
    for (const account of [chain.buyer, chain.stranger, chain.treasury, chain.operator])
      await chain.write(chain.usdc, "mint", [account, 1_000_000_000n]);
    expect(await createOpenRaffle(981n, "Unrelated approval outcome", 10_000_000n)).toBe(1n);
    expect(await createOpenRaffle(982n, "Refresh during confirmation", 14_000_000n)).toBe(2n);
    expect(await createOpenRaffle(983n, "Late wallet completion", 18_000_000n)).toBe(3n);
    expect(await createOpenRaffle(984n, "Replacement recovery", 22_000_000n)).toBe(4n);
    const stranger = chain.wallet(chain.stranger).session;
    const treasury = chain.wallet(chain.treasury).session;
    const operator = chain.wallet(chain.operator).session;
    await Promise.all([stranger.connect(), treasury.connect(), operator.connect()]);
    await act({ kind: "approveUsdc", id: 2n, packId: 0, quantity: 1 }, stranger);
    await act({ kind: "approveUsdc", id: 3n, packId: 0, quantity: 1 }, treasury);
    await act({ kind: "approveUsdc", id: 4n, packId: 0, quantity: 1 }, operator);
    fixture = await browserChain(chain, chain.buyer, false);
  }, 90_000);

  afterAll(async () => {
    await fixture?.close();
    chain?.close();
  });

  it("does not label a reconciled approval as a purchase or hide the untouched purchase form", async () => {
    const buyer = chain.wallet(chain.buyer).session;
    await buyer.connect();
    const approval = await act({ kind: "approveUsdc", id: 1n, packId: 0, quantity: 4 }, buyer);
    const transaction = await chain.client.getTransaction({ hash: approval.hash });
    const receipt = await chain.client.getTransactionReceipt({ hash: approval.hash });
    expect(transaction.to).not.toBeNull();

    await openPiece(1n, chain.buyer);
    const key = journalKey(chain.buyer);
    await fixture.page.evaluate(({ storageKey, record }) => localStorage.setItem(storageKey, JSON.stringify(record)), {
      storageKey: key,
      record: {
        id: "independent-unrelated-approval",
        intentHash: transactionIntent({ to: transaction.to!, data: transaction.input, value: transaction.value }),
        nonce: transaction.nonce,
        startedBlock: receipt.blockNumber.toString(),
        hash: approval.hash
      }
    });
    const callbackReads: string[] = [];
    const heldReceipts: Route[] = [];
    let holdReceipts = true,
      countReads = false;
    await fixture.page.route(`${chain.url}/`, async route => {
      const body: unknown = route.request().postDataJSON();
      const requests = Array.isArray(body) ? body : [body];
      if (
        holdReceipts &&
        requests.some(
          value => typeof value === "object" && value !== null && "method" in value && value.method === "eth_getTransactionReceipt"
        )
      ) {
        heldReceipts.push(route);
        return;
      }
      for (const request of requests) {
        if (countReads && isRaffleSnapshotRead(request)) callbackReads.push(JSON.stringify(request));
      }
      await route.continue();
    });
    try {
      await fixture.page.reload({ waitUntil: "domcontentloaded" });
      await accept();

      const recovery = fixture.page.locator(".buyer-flow .transaction-state", { hasText: "Finishing your last step…" });
      await recovery.waitFor({ state: "visible", timeout: 10_000 });
      expect(await recovery.getByLabel("Transaction hash").inputValue()).toBe(approval.hash);
      await expect.poll(() => heldReceipts.length, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(await fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), key)).not.toBeNull();
      countReads = true;
      holdReceipts = false;
      await Promise.all(heldReceipts.splice(0).map(route => route.continue()));
      await expect
        .poll(() => fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), key), { timeout: 15_000 })
        .toBeNull();

      expect(await purchased(1n, chain.buyer)).toHaveLength(0);
      const buyerText = await fixture.page.locator(".buyer-flow").innerText();
      expect(buyerText).not.toMatch(/purchase confirmed/i);
      await fixture.page.getByRole("radiogroup", { name: "Membership packs" }).waitFor({ state: "visible", timeout: 10_000 });
      expect({
        falseCurrentActionConfirmation: await fixture.page
          .locator(".buyer-flow .transaction-state")
          .getByText("Done.", { exact: true })
          .count(),
        confirmationCallbackReads: callbackReads.length
      }).toEqual({ falseCurrentActionConfirmation: 0, confirmationCallbackReads: 0 });
    } finally {
      holdReceipts = false;
      await Promise.all(heldReceipts.splice(0).map(route => route.continue().catch(() => {})));
      await fixture.page.unroute(`${chain.url}/`);
    }
  }, 60_000);

  it("keeps the purchase receipt visible when refresh replaces controls during confirmation", async () => {
    await openPiece(2n, chain.stranger);
    const purchase = await reachPurchase();

    const held: Route[] = [];
    let holding = true;
    await fixture.page.route(`${chain.url}/`, async route => {
      const body: unknown = route.request().postDataJSON();
      const requests = Array.isArray(body) ? body : [body];
      const receiptRequest = requests.some(
        value => typeof value === "object" && value !== null && "method" in value && value.method === "eth_getTransactionReceipt"
      );
      if (holding && receiptRequest) {
        held.push(route);
        return;
      }
      await route.continue();
    });

    await purchase.click();
    const pending = fixture.page.locator(".buyer-flow .transaction-state", {
      hasText: "Confirming on the network… usually under 30 seconds"
    });
    await pending.waitFor({ state: "visible", timeout: 10_000 });
    expect(await fixture.page.locator(".resume-transaction form").isVisible()).toBe(false);
    await pending.locator("summary", { hasText: "Details" }).click();
    const hash = (await pending.innerText()).match(/0x[0-9a-f]{64}/i)?.[0] as Hex | undefined;
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/i);
    await expect.poll(() => held.length, { timeout: 10_000 }).toBeGreaterThan(0);
    await chain.mine();
    await chain.mine();

    await fixture.page.getByRole("button", { name: "Refresh", exact: true }).click();
    await fixture.page.getByRole("button", { name: "Refresh", exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    holding = false;
    await Promise.all(held.splice(0).map(route => route.continue()));
    await fixture.page.unroute(`${chain.url}/`);
    const key = journalKey(chain.stranger);
    await expect
      .poll(() => fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), key), { timeout: 15_000 })
      .toBeNull();

    await fixture.page.getByRole("button", { name: "Refresh", exact: true }).click();
    await fixture.page.getByRole("button", { name: "Refresh", exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    expect(await purchased(2n, chain.stranger)).toHaveLength(1);
    expect(await fixture.page.getByRole("button", { name: /^Buy for / }).count()).toBe(0);
    await fixture.page
      .locator(".buyer-flow .transaction-state", { hasText: "You’re in" })
      .locator("summary", { hasText: "Transaction details" })
      .click();
    const workspaceText = await fixture.page.locator("#content").innerText();
    expect(workspaceText).toContain(hash!);
    expect(workspaceText).toMatch(/You’re in/);

    await fixture.page.setViewportSize({ width: 390, height: 844 });
    await fixture.page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(
        Array.from(document.images).map(image =>
          image.complete
            ? Promise.resolve()
            : new Promise<void>(resolveImage => {
                image.addEventListener("load", () => resolveImage(), { once: true });
                image.addEventListener("error", () => resolveImage(), { once: true });
              })
        )
      );
    });
    expect(await fixture.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await fixture.page.screenshot({
      path: resolve(
        process.cwd(),
        "../../artifacts/seller-portal-fees-20261007/transaction-outcomes/independent/purchase-outcome-mobile.png"
      ),
      fullPage: true,
      animations: "disabled"
    });
    await fixture.page.locator("summary").filter({ hasText: "Draw details" }).click();
    const lowerRecords = fixture.page.getByText(/Entry records \(1 purchase\)/);
    await lowerRecords.scrollIntoViewIfNeeded();
    await fixture.page.waitForTimeout(300);
    const lowerLayout = await lowerRecords.evaluate(element => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return {
        rect: { top: rect.top, bottom: rect.bottom, height: rect.height },
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        scrollY,
        viewportHeight: innerHeight
      };
    });
    expect(lowerLayout.rect.top).toBeGreaterThanOrEqual(0);
    expect(lowerLayout.rect.bottom).toBeLessThanOrEqual(lowerLayout.viewportHeight);
    expect(lowerLayout).toMatchObject({ visibility: "visible", opacity: "1" });
    await fixture.page.screenshot({
      path: resolve(
        process.cwd(),
        "../../artifacts/seller-portal-fees-20261007/transaction-outcomes/independent/purchase-outcome-mobile-lower-viewport.png"
      ),
      fullPage: false,
      animations: "disabled"
    });
    const footer = fixture.page.locator(".site-footer");
    await footer.scrollIntoViewIfNeeded();
    await fixture.page.waitForTimeout(300);
    const footerLayout = await footer.evaluate(element => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return {
        rect: { top: rect.top, bottom: rect.bottom, height: rect.height },
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        scrollY,
        viewportHeight: innerHeight
      };
    });
    expect(footerLayout.rect.top).toBeLessThan(footerLayout.viewportHeight);
    expect(footerLayout).toMatchObject({ display: "grid", visibility: "visible", opacity: "1" });
    writeFileSync(
      resolve(process.cwd(), "../../artifacts/seller-portal-fees-20261007/transaction-outcomes/independent/mobile-lower-layout.json"),
      JSON.stringify({ lowerLayout, footerLayout }, null, 2)
    );
    await fixture.page.screenshot({
      path: resolve(
        process.cwd(),
        "../../artifacts/seller-portal-fees-20261007/transaction-outcomes/independent/purchase-outcome-mobile-footer-viewport.png"
      ),
      fullPage: false,
      animations: "disabled"
    });

    await fixture.page.reload({ waitUntil: "domcontentloaded" });
    const retained = fixture.page.locator("#content", { hasText: hash! });
    await retained.waitFor({ state: "visible", timeout: 10_000 });
    await expect.poll(() => retained.innerText(), { timeout: 15_000 }).toMatch(/You’re in/);
    await expect
      .poll(() => fixture.page.getByRole("button", { name: "Buy again", exact: true }).isEnabled(), { timeout: 15_000 })
      .toBe(true);
    expect(await retained.getByText("Saved transaction needs verification", { exact: true }).count()).toBe(0);
  }, 75_000);

  it("surfaces a late purchase hash only after an A-B-A wallet prompt returns to its original wallet", async () => {
    await openPiece(3n, chain.treasury);
    const purchase = await reachPurchase();
    await fixture.page.evaluate(() => {
      type Request = (input: { method: string; params?: readonly unknown[] }) => Promise<unknown>;
      type Held = { input: { method: string; params?: readonly unknown[] }; resolve(value: unknown): void; reject(error: unknown): void };
      type Scope = Window & {
        ethereum: { request: Request };
        __latePurchaseRequests: number;
        __latePurchaseHash?: string;
        __releaseLatePurchase(): void;
      };
      const scope = window as unknown as Scope;
      const original = scope.ethereum.request.bind(scope.ethereum);
      const held: Held[] = [];
      scope.__latePurchaseRequests = 0;
      scope.ethereum.request = input => {
        if (input.method !== "eth_sendTransaction") return original(input);
        scope.__latePurchaseRequests += 1;
        return new Promise((resolve, reject) => held.push({ input, resolve, reject }));
      };
      scope.__releaseLatePurchase = () => {
        for (const call of held.splice(0))
          void original(call.input).then(value => {
            scope.__latePurchaseHash = String(value);
            call.resolve(value);
          }, call.reject);
      };
    });

    await purchase.click();
    await expect
      .poll(() => fixture.page.evaluate(() => (window as unknown as Window & { __latePurchaseRequests: number }).__latePurchaseRequests), {
        timeout: 10_000
      })
      .toBe(1);
    await fixture.switchAccount(chain.buyer);
    await expect
      .poll(() => fixture.page.locator(".wallet-identity").innerText(), { timeout: 10_000 })
      .toContain(`${chain.buyer.slice(0, 6)}…${chain.buyer.slice(-4)}`);
    expect(await fixture.page.locator(".buyer-flow").innerText()).not.toMatch(/purchase confirmed/i);

    await fixture.switchAccount(chain.treasury);
    await expect
      .poll(() => fixture.page.locator(".wallet-identity").innerText(), { timeout: 10_000 })
      .toContain(`${chain.treasury.slice(0, 6)}…${chain.treasury.slice(-4)}`);
    // Hold receipt reads so the late hash stays unresolved while its recovery control is inspected.
    const held: Route[] = [];
    let holding = true;
    await fixture.page.route(`${chain.url}/`, async route => {
      const body: unknown = route.request().postDataJSON();
      const requests = Array.isArray(body) ? body : [body];
      if (
        holding &&
        requests.some(
          value => typeof value === "object" && value !== null && "method" in value && value.method === "eth_getTransactionReceipt"
        )
      ) {
        held.push(route);
        return;
      }
      await route.continue();
    });
    try {
      await fixture.page.evaluate(() => (window as unknown as Window & { __releaseLatePurchase(): void }).__releaseLatePurchase());
      await expect
        .poll(() => fixture.page.evaluate(() => (window as unknown as Window & { __latePurchaseHash?: string }).__latePurchaseHash), {
          timeout: 10_000
        })
        .toMatch(/^0x[0-9a-f]{64}$/i);
      const hash = await fixture.page.evaluate(() => (window as unknown as Window & { __latePurchaseHash?: string }).__latePurchaseHash);
      await chain.mine();
      await chain.mine();

      const saved = await fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), journalKey(chain.treasury));
      expect(saved).toContain(hash);
      const originalWalletRecovery = fixture.page.locator(".resume-transaction form");
      await expect.poll(() => originalWalletRecovery.getByLabel("Transaction hash").inputValue(), { timeout: 10_000 }).toBe(hash);
      const details = fixture.page.locator(".resume-transaction > details", {
        has: fixture.page.locator(":scope > summary", { hasText: "Transaction details" })
      });
      if ((await details.count()) && !(await details.evaluate(element => element.hasAttribute("open"))))
        await details.locator(":scope > summary").click();
      await originalWalletRecovery.waitFor({ state: "visible", timeout: 10_000 });
      expect(await originalWalletRecovery.getByLabel("Transaction hash").inputValue()).toBe(hash);
      expect(await originalWalletRecovery.getByRole("button", { name: "Check transaction", exact: true }).isEnabled()).toBe(true);
      expect(await fixture.page.locator(".resume-transaction").innerText()).not.toMatch(/needs a check/i);
      expect(await fixture.page.locator("#content").innerText()).not.toMatch(/purchase confirmed/i);
    } finally {
      holding = false;
      await Promise.all(held.splice(0).map(route => route.continue().catch(() => {})));
      await fixture.page.unroute(`${chain.url}/`);
    }
  }, 75_000);

  it("inspects an old confirmed hint without changing a separate newer pending journal", async () => {
    const buyer = chain.wallet(chain.buyer).session;
    await buyer.connect();
    const oldApproval = await act({ kind: "approveUsdc", id: 1n, packId: 0, quantity: 3 }, buyer);
    const oldTransaction = await chain.client.getTransaction({ hash: oldApproval.hash });
    await openPiece(1n, chain.buyer);
    const pendingKey = journalKey(chain.buyer);
    const checkpointKey = outcomeCheckpointKey(chain.buyer, oldApproval.hash);
    const block = await chain.client.getBlockNumber({ cacheTime: 0 });
    const newerJournal = JSON.stringify({
      id: "independent-newer-pending",
      intentHash: keccak256(toBytes("separate-newer-wallet-intent")),
      nonce: oldTransaction.nonce + 1,
      startedBlock: block.toString(),
      hash: null
    });
    await fixture.page.evaluate(
      ({ outcomeKey, outcomeHash, journalStorageKey, journal }) => {
        localStorage.setItem(outcomeKey, outcomeHash.toLowerCase());
        localStorage.setItem(journalStorageKey, journal);
      },
      { outcomeKey: checkpointKey, outcomeHash: oldApproval.hash, journalStorageKey: pendingKey, journal: newerJournal }
    );

    await fixture.page.reload({ waitUntil: "domcontentloaded" });
    const oldOutcome = fixture.page.locator(".resume-transaction .transaction-outcome", { hasText: oldApproval.hash });
    await openWalletActivity(fixture.page);
    await oldOutcome.waitFor({ state: "visible", timeout: 10_000 });
    await fixture.page.waitForTimeout(2_000);
    const rawAfterInspection = await fixture.page.evaluate((key: string) => localStorage.getItem(key), pendingKey);
    const outcomeText = await oldOutcome.innerText();
    // Nothing is at the newer record's nonce and it is new, so the page asks to continue instead of clearing it.
    const newerPending = fixture.page.locator(".resume-transaction", { hasText: "Your wallet didn’t send your last transaction." });
    const newerPendingVisible = await newerPending.isVisible();
    await fixture.page.evaluate((key: string) => localStorage.removeItem(key), pendingKey);

    expect({
      journalUnchanged: rawAfterInspection === newerJournal,
      oldReceiptVerified: /transaction confirmed/i.test(outcomeText),
      newerPendingVisible
    }).toEqual({ journalUnchanged: true, oldReceiptVerified: true, newerPendingVisible: true });
  }, 45_000);

  it("does not persist or reconcile wallet B while wallet A pending lookup is delayed", async () => {
    const walletB = chain.wallet(chain.treasury).session;
    await walletB.connect();
    const walletBApproval = await act({ kind: "approveUsdc", id: 3n, packId: 0, quantity: 2 }, walletB);
    await openPiece(1n, chain.buyer);
    const accountAKey = journalKey(chain.buyer);
    const accountBKey = journalKey(chain.treasury);
    const accountAPrefix = `labx:outcome:v1:${chain.manifest.chainId}:${chain.manifest.address.toLowerCase()}:${chain.manifest.runtimeCodeHash.toLowerCase()}:${chain.buyer.toLowerCase()}:`;
    const accountAJournal = JSON.stringify({
      id: "independent-delayed-a-pending",
      intentHash: keccak256(toBytes("wallet-a-original-intent")),
      nonce: 777,
      startedBlock: (await chain.client.getBlockNumber({ cacheTime: 0 })).toString(),
      hash: null
    });
    await fixture.page.evaluate(
      ({ keyA, keyB, valueA }) => {
        localStorage.setItem(keyA, valueA);
        localStorage.removeItem(keyB);
      },
      { keyA: accountAKey, keyB: accountBKey, valueA: accountAJournal }
    );
    // The chain cannot decide wallet A's record while its nonce reads fail, so the manual form is offered behind Details.
    await fixture.page.route(`${chain.url}/`, async route => {
      const payload: unknown = route.request().postDataJSON();
      if (typeof payload === "object" && payload !== null && "method" in payload && payload.method === "eth_getTransactionCount") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "id" in payload ? payload.id : null,
            error: { code: -32602, message: "The test RPC rejected this nonce read." }
          })
        });
        return;
      }
      await route.continue();
    });
    await fixture.page.reload({ waitUntil: "domcontentloaded" });
    const undecided = fixture.page.locator(".resume-transaction", {
      hasText: "Can’t reach the network to check your last transaction. Trying again…"
    });
    await undecided.waitFor({ state: "visible", timeout: 20_000 });
    await undecided.locator("summary", { hasText: /^Details$/ }).click();
    const recovery = fixture.page.locator(".resume-transaction form");
    await recovery.waitFor({ state: "visible", timeout: 10_000 });
    await recovery.getByLabel("Transaction hash").fill(walletBApproval.hash);
    await fixture.page.evaluate(
      ({ keyA, accountB }) => {
        type Scope = Window & {
          __labxSetAccount(next: string): Promise<void>;
          __pendingRaceWrites: { key: string; value: string }[];
          __restorePendingRace(): void;
        };
        const scope = window as unknown as Scope;
        const originalGet = Storage.prototype.getItem;
        const originalSet = Storage.prototype.setItem;
        let armed = true;
        scope.__pendingRaceWrites = [];
        // Armed by the Check transaction click below, so the page's own background reads of wallet A's record cannot trip it first.
        Storage.prototype.getItem = function (key: string) {
          const value = originalGet.call(this, key);
          if (
            armed &&
            (window as unknown as Window & { __checkClicked?: boolean }).__checkClicked &&
            this === localStorage &&
            key === keyA
          ) {
            armed = false;
            queueMicrotask(() => void scope.__labxSetAccount(accountB));
          }
          return value;
        };
        Storage.prototype.setItem = function (key: string, value: string) {
          scope.__pendingRaceWrites.push({ key, value });
          return originalSet.call(this, key, value);
        };
        scope.__restorePendingRace = () => {
          Storage.prototype.getItem = originalGet;
          Storage.prototype.setItem = originalSet;
        };
      },
      { keyA: accountAKey, accountB: chain.treasury }
    );

    await fixture.page.evaluate(() => {
      const button = Array.from(document.querySelectorAll(".resume-transaction form button")).find(
        element => element.textContent === "Check transaction"
      );
      if (!(button instanceof HTMLButtonElement)) throw new Error("Check transaction is missing.");
      (window as unknown as Window & { __checkClicked?: boolean }).__checkClicked = true;
      button.click();
    });
    await expect
      .poll(() => fixture.page.locator(".wallet-identity").innerText(), { timeout: 10_000 })
      .toContain(`${chain.treasury.slice(0, 6)}…${chain.treasury.slice(-4)}`);
    await fixture.page.waitForTimeout(1_000);
    const storageUnderB = await fixture.page.evaluate(
      ({ keyA, keyB, prefixA, hashB }) => {
        const scope = window as unknown as Window & { __pendingRaceWrites: { key: string; value: string }[]; __restorePendingRace(): void };
        const accountACheckpoints = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
          .filter((key): key is string => typeof key === "string" && key.startsWith(prefixA))
          .map(key => ({ key, value: localStorage.getItem(key) }));
        const result = {
          accountAJournal: localStorage.getItem(keyA),
          accountBJournal: localStorage.getItem(keyB),
          accountBJournalWrites: scope.__pendingRaceWrites.filter(write => write.key === keyB),
          accountACheckpointsWithBHash: accountACheckpoints.filter(item => item.value?.toLowerCase() === hashB.toLowerCase())
        };
        scope.__restorePendingRace();
        return result;
      },
      { keyA: accountAKey, keyB: accountBKey, prefixA: accountAPrefix, hashB: walletBApproval.hash }
    );
    const walletBOutcomes = (await fixture.page.locator(".transaction-outcome").allInnerTexts()).join(" ");

    await fixture.switchAccount(chain.buyer);
    await expect
      .poll(() => fixture.page.locator(".wallet-identity").innerText(), { timeout: 10_000 })
      .toContain(`${chain.buyer.slice(0, 6)}…${chain.buyer.slice(-4)}`);
    const walletAOutcomes = (await fixture.page.locator(".transaction-outcome").allInnerTexts()).join(" ");
    await fixture.page.evaluate((key: string) => localStorage.removeItem(key), accountAKey);
    await fixture.page.unroute(`${chain.url}/`);

    expect({
      accountAJournalUnchanged: storageUnderB.accountAJournal === accountAJournal,
      accountBJournalUnchanged: storageUnderB.accountBJournal === null,
      accountBJournalWrites: storageUnderB.accountBJournalWrites.length,
      accountACheckpointsWithBHash: storageUnderB.accountACheckpointsWithBHash.length,
      walletBShowsStaleAResult: walletBOutcomes.includes(walletBApproval.hash),
      walletAShowsBResultAfterReturn: walletAOutcomes.includes(walletBApproval.hash)
    }).toEqual({
      accountAJournalUnchanged: true,
      accountBJournalUnchanged: true,
      accountBJournalWrites: 0,
      accountACheckpointsWithBHash: 0,
      walletBShowsStaleAResult: false,
      walletAShowsBResultAfterReturn: false
    });
  }, 60_000);

  it("retires an errored original hash when its actual same-nonce cancellation is reconciled and survives reload", async () => {
    await openPiece(4n, chain.operator);
    const purchase = await reachPurchase();

    let automine = false;
    await chain.rpc("evm_setAutomine", [false]);
    const failedReceipts: string[] = [];
    await fixture.page.route(`${chain.url}/`, async route => {
      const body: unknown = route.request().postDataJSON();
      const requests = Array.isArray(body) ? body : [body];
      const receiptRequest = requests.some(
        value => typeof value === "object" && value !== null && "method" in value && value.method === "eth_getTransactionReceipt"
      );
      if (receiptRequest) {
        failedReceipts.push(route.request().postData() ?? "");
        await route.abort("failed");
        return;
      }
      await route.continue();
    });

    try {
      await purchase.click();
      const original = fixture.page.locator(".resume-transaction .transaction-outcome", { hasText: "Transaction needs attention" });
      await original.waitFor({ state: "visible", timeout: 20_000 });
      expect(failedReceipts.length).toBeGreaterThan(0);
      const h1 = (await original.innerText()).match(/0x[0-9a-f]{64}/i)?.[0] as Hex | undefined;
      expect(h1).toMatch(/^0x[0-9a-f]{64}$/i);
      const pendingTransaction = await chain.client.getTransaction({ hash: h1! });
      const maxFeePerGas = (pendingTransaction.maxFeePerGas ?? pendingTransaction.gasPrice ?? 1n) * 2n + 1n;
      const maxPriorityFeePerGas = (pendingTransaction.maxPriorityFeePerGas ?? 1n) * 2n + 1n;
      const replacement = await chain.rpc("eth_sendTransaction", [
        {
          from: chain.operator,
          to: chain.operator,
          value: "0x0",
          data: "0x",
          nonce: toHex(pendingTransaction.nonce),
          gas: toHex(21_000),
          maxFeePerGas: toHex(maxFeePerGas),
          maxPriorityFeePerGas: toHex(maxPriorityFeePerGas)
        }
      ]);
      expect(replacement).toMatch(/^0x[0-9a-f]{64}$/i);
      const h2 = replacement as Hex;
      expect(h2).not.toBe(h1);
      await chain.rpc("evm_setAutomine", [true]);
      automine = true;
      await chain.mine();
      await fixture.page.unroute(`${chain.url}/`);

      const saved = fixture.page.locator(".resume-transaction .well", { hasText: "Your last transaction hasn’t settled yet." });
      await saved.waitFor({ state: "visible", timeout: 10_000 });
      await saved.locator("summary", { hasText: /^Details$/ }).click();
      const recovery = fixture.page.locator(".resume-transaction form");
      await recovery.waitFor({ state: "visible", timeout: 10_000 });
      await recovery.getByLabel("Transaction hash").fill(h2);
      await recovery.getByRole("button", { name: "Check transaction", exact: true }).click();
      await openWalletActivity(fixture.page);
      const replacementReceipt = fixture.page.locator(".resume-transaction .transaction-outcome", { hasText: h2 });
      await expect.poll(() => replacementReceipt.innerText(), { timeout: 15_000 }).toMatch(/transaction (?:confirmed|replaced)/i);
      await expect
        .poll(() => fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), journalKey(chain.operator)), {
          timeout: 10_000
        })
        .toBeNull();

      const staleOriginalBeforeReload = await original.count();
      const agreement = fixture.page.locator(".agreements input[type=checkbox]");
      await agreement.waitFor({ state: "visible", timeout: 10_000 });
      const nextPurchase = fixture.page.getByRole("button", { name: /^Buy for [\d.,]+ USDC$/ });
      let purchaseAvailable = false;
      const controlsDeadline = Date.now() + 10_000;
      while (Date.now() < controlsDeadline && !purchaseAvailable) {
        if (!(await agreement.isChecked())) await agreement.check();
        purchaseAvailable = (await nextPurchase.isVisible().catch(() => false)) && !(await nextPurchase.isDisabled().catch(() => true));
        if (!purchaseAvailable) await fixture.page.waitForTimeout(250);
      }
      const blockedBeforeReload = !purchaseAvailable;

      await fixture.page.reload({ waitUntil: "domcontentloaded" });
      const savedReplacement = fixture.page.locator(".resume-transaction .transaction-outcome", { hasText: h2 });
      await openWalletActivity(fixture.page);
      await savedReplacement.waitFor({ state: "visible", timeout: 10_000 });
      const confirmedReplacement = savedReplacement.getByText("Transaction confirmed", { exact: true });
      await confirmedReplacement.waitFor({ state: "visible", timeout: 10_000 });
      const postReloadText = await fixture.page.locator("#content").innerText();
      const replacementRecovered = await confirmedReplacement.isVisible();
      const postReloadAlerts = await fixture.page.locator("#content [role=alert]").allInnerTexts();
      const unsupportedAfterReload =
        postReloadAlerts.length > 0 || /not a labx|not supported labx|could not be found|transaction.*not found/i.test(postReloadText);

      expect({ staleOriginalBeforeReload, blockedBeforeReload, replacementRecovered, unsupportedAfterReload }).toEqual({
        staleOriginalBeforeReload: 0,
        blockedBeforeReload: false,
        replacementRecovered: true,
        unsupportedAfterReload: false
      });
    } finally {
      if (!automine) await chain.rpc("evm_setAutomine", [true]);
      await fixture.page.unroute(`${chain.url}/`).catch(() => {});
    }
  }, 90_000);

  it("keeps a local successful purchase receipt after another tab acknowledges it, and Buy again needs no signature", async () => {
    await fixture.page.setViewportSize({ width: 1440, height: 900 });
    const buyer = chain.wallet(chain.buyer).session;
    await buyer.connect();
    await act({ kind: "approveUsdc", id: 1n, packId: 0, quantity: 1 }, buyer);
    await openPiece(1n, chain.buyer);
    const purchase = await reachPurchase();
    await purchase.click();
    const submitted = fixture.page.locator(".buyer-flow .transaction-state", {
      hasText: "Confirming on the network… usually under 30 seconds"
    });
    await submitted.waitFor({ state: "visible", timeout: 10_000 });
    await submitted.locator("summary", { hasText: "Details" }).click();
    const transactionHash = (await submitted.innerText()).match(/0x[0-9a-f]{64}/i)?.[0];
    if (!transactionHash) throw new Error("The submitted purchase did not render its transaction hash.");
    await chain.mine();
    await chain.mine();
    const localReceipt = fixture.page.locator(".buyer-flow .transaction-state", { hasText: "You’re in" });
    await localReceipt.waitFor({ state: "visible", timeout: 15_000 });
    await localReceipt.locator("summary", { hasText: "Transaction details" }).click();
    expect(await localReceipt.getByText(transactionHash, { exact: true }).innerText()).toBe(transactionHash);
    await expect.poll(() => purchased(1n, chain.buyer), { timeout: 10_000 }).toHaveLength(1);

    const remote = await fixture.context.newPage();
    const sensitiveMethods: string[] = [];
    const request = chain.rpc.bind(chain);
    const rpc = vi.spyOn(chain, "rpc").mockImplementation(async (method, params) => {
      if (method === "eth_sendTransaction" || method === "personal_sign" || method.startsWith("eth_sign")) sensitiveMethods.push(method);
      return request(method, params);
    });
    try {
      const response = await remote.goto(`${fixture.baseUrl}/piece/1`, { waitUntil: "domcontentloaded" });
      expect(response?.status()).toBe(200);
      const remoteAccounts = await remote.evaluate(() =>
        (window as unknown as Window & { ethereum: { request(input: { method: string }): Promise<unknown> } }).ethereum.request({
          method: "eth_accounts"
        })
      );
      if (!Array.isArray(remoteAccounts) || !remoteAccounts.every(account => typeof account === "string")) {
        throw new Error("The remote provider did not return a string account list.");
      }
      expect(remoteAccounts.map(account => account.toLowerCase())).toEqual([chain.buyer.toLowerCase()]);
      const remoteReceipt = remote.locator(".buyer-flow .transaction-state", { hasText: "You’re in" });
      await remoteReceipt.locator("summary", { hasText: "Transaction details" }).click({ timeout: 15_000 });
      await remoteReceipt.getByText(transactionHash, { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
      await remote.getByRole("button", { name: "Refresh", exact: true }).click();
      const remoteAgain = remote.getByRole("button", { name: "Buy again", exact: true });
      await expect.poll(() => remoteAgain.isEnabled(), { timeout: 15_000 }).toBe(true);
      await remoteAgain.click();
      await expect.poll(() => remote.getByText("You’re in", { exact: true }).count(), { timeout: 10_000 }).toBe(0);

      await localReceipt.getByText(transactionHash, { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      expect(sensitiveMethods).toEqual([]);
      await fixture.page.getByRole("button", { name: "Refresh", exact: true }).click();
      const localAgain = fixture.page.getByRole("button", { name: "Buy again", exact: true });
      await expect.poll(() => localAgain.isEnabled(), { timeout: 15_000 }).toBe(true);
      await localAgain.click();
      await expect.poll(() => fixture.page.getByText("You’re in", { exact: true }).count(), { timeout: 10_000 }).toBe(0);
      await fixture.page.getByRole("radiogroup", { name: "Membership packs" }).waitFor({ state: "visible", timeout: 10_000 });
      expect(await fixture.page.getByRole("spinbutton", { name: "Quantity" }).inputValue()).toBe("1");
      // The same account keeps its tick, and the next purchase is one Buy click: nothing to sign first.
      expect(await fixture.page.locator(".agreements input[type=checkbox]").isChecked()).toBe(true);
      await expect
        .poll(() => fixture.page.getByRole("button", { name: /^Buy for [\d.,]+ USDC$/ }).isEnabled(), { timeout: 10_000 })
        .toBe(true);
      expect(await fixture.page.getByText(/sign the agreement|Agreement signed/i).count()).toBe(0);
      expect(sensitiveMethods).toEqual([]);
    } finally {
      rpc.mockRestore();
      await remote.close();
    }
  }, 90_000);

  it("does not treat an older same-intent nonce as the current flow's recovered success", async () => {
    const buyer = chain.wallet(chain.buyer).session;
    await buyer.connect();
    const older = await act({ kind: "approveUsdc", id: 1n, packId: 0, quantity: 1 }, buyer);
    await chain.write(chain.usdc, "approve", [chain.raffle.address, 0n], chain.buyer);
    await openPiece(1n, chain.buyer);
    // No allowance, so Buy first sends the exact approval straight to the wallet.
    const approve = await reachPurchase();

    let failFreshLookup = true;
    const callbackReads: string[] = [];
    await fixture.page.route(`${chain.url}/`, async route => {
      const payload: unknown = route.request().postDataJSON();
      if (
        typeof payload === "object" &&
        payload !== null &&
        "method" in payload &&
        payload.method === "eth_getTransactionByHash" &&
        failFreshLookup
      ) {
        failFreshLookup = false;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "id" in payload ? payload.id : null,
            error: { code: -32602, message: "The test RPC rejected this fresh lookup." }
          })
        });
        return;
      }
      for (const request of Array.isArray(payload) ? payload : [payload]) {
        if (isRaffleSnapshotRead(request)) callbackReads.push(JSON.stringify(request));
      }
      await route.continue();
    });
    try {
      await approve.click();
      const recovery = savedRecovery();
      await recovery.waitFor({ state: "visible", timeout: 15_000 });
      await openDetails(recovery);
      const freshHash = await recovery.getByLabel("Transaction hash").inputValue();
      expect(freshHash).toMatch(/^0x[0-9a-f]{64}$/i);
      const fresh = await chain.client.getTransaction({ hash: freshHash as Hex });
      const historical = await chain.client.getTransaction({ hash: older.hash });
      expect(fresh.nonce).not.toBe(historical.nonce);

      const key = journalKey(chain.buyer);
      await fixture.page.evaluate((storageKey: string) => localStorage.removeItem(storageKey), key);
      expect(await fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), key)).toBeNull();
      callbackReads.length = 0;
      await recovery.getByLabel("Transaction hash").fill(older.hash);
      await recovery.getByRole("button", { name: "Check transaction", exact: true }).click();
      const historicalState = fixture.page.locator(".buyer-flow .transaction-state", { hasText: older.hash });
      await historicalState.waitFor({ state: "visible", timeout: 15_000 });
      expect({
        neutralReceipts: await historicalState.getByText("Earlier transaction found", { exact: true }).count(),
        falseCurrentActionConfirmation: await historicalState.getByText("Done.", { exact: true }).count(),
        confirmationCallbackReads: callbackReads.length
      }).toEqual({ neutralReceipts: 1, falseCurrentActionConfirmation: 0, confirmationCallbackReads: 0 });
    } finally {
      await fixture.page.unroute(`${chain.url}/`);
    }
  }, 90_000);

  it("accepts the current flow's canonically verified same-nonce fee replacement", async () => {
    await chain.write(chain.usdc, "approve", [chain.raffle.address, 0n], chain.treasury);
    await openPiece(1n, chain.treasury);
    // No allowance, so Buy first sends the exact approval straight to the wallet.
    const approve = await reachPurchase();

    let automine = false;
    let failFreshLookup = true;
    const callbackReads: string[] = [];
    await chain.rpc("evm_setAutomine", [false]);
    await fixture.page.route(`${chain.url}/`, async route => {
      const payload: unknown = route.request().postDataJSON();
      if (
        typeof payload === "object" &&
        payload !== null &&
        "method" in payload &&
        payload.method === "eth_getTransactionByHash" &&
        failFreshLookup
      ) {
        failFreshLookup = false;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "id" in payload ? payload.id : null,
            error: { code: -32602, message: "The test RPC rejected this fresh lookup." }
          })
        });
        return;
      }
      for (const request of Array.isArray(payload) ? payload : [payload]) {
        if (isRaffleSnapshotRead(request)) callbackReads.push(JSON.stringify(request));
      }
      await route.continue();
    });
    try {
      await approve.click();
      const recovery = savedRecovery();
      await recovery.waitFor({ state: "visible", timeout: 15_000 });
      await openDetails(recovery);
      const originalHash = (await recovery.getByLabel("Transaction hash").inputValue()) as Hex;
      const original = await chain.client.getTransaction({ hash: originalHash });
      if (!original.to) throw new Error("The owned approval did not have a transaction target.");
      const maxFeePerGas = (original.maxFeePerGas ?? original.gasPrice ?? 1n) * 2n + 1n;
      const maxPriorityFeePerGas = (original.maxPriorityFeePerGas ?? 1n) * 2n + 1n;
      const replacement = await chain.rpc("eth_sendTransaction", [
        {
          from: chain.treasury,
          to: original.to,
          value: toHex(original.value),
          data: original.input,
          nonce: toHex(original.nonce),
          gas: toHex(original.gas),
          maxFeePerGas: toHex(maxFeePerGas),
          maxPriorityFeePerGas: toHex(maxPriorityFeePerGas)
        }
      ]);
      expect(replacement).toMatch(/^0x[0-9a-f]{64}$/i);
      const replacementHash = replacement as Hex;
      expect(replacementHash).not.toBe(originalHash);
      await chain.rpc("evm_setAutomine", [true]);
      automine = true;
      await chain.mine();
      await chain.mine();
      const canonical = await chain.client.getTransaction({ hash: replacementHash });
      expect(canonical.nonce).toBe(original.nonce);
      expect({ to: canonical.to, data: canonical.input, value: canonical.value }).toEqual({
        to: original.to,
        data: original.input,
        value: original.value
      });

      callbackReads.length = 0;
      await recovery.getByLabel("Transaction hash").fill(replacementHash);
      await recovery.getByRole("button", { name: "Check transaction", exact: true }).click();
      await expect.poll(() => callbackReads.length, { timeout: 15_000 }).toBeGreaterThan(0);
      await fixture.page.locator(".agreements input[type=checkbox]").first().waitFor({ state: "visible", timeout: 15_000 });
      expect(await fixture.page.getByText("Earlier transaction found", { exact: true }).count()).toBe(0);
      await expect
        .poll(() => fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), journalKey(chain.treasury)), {
          timeout: 10_000
        })
        .toBeNull();
    } finally {
      if (!automine) await chain.rpc("evm_setAutomine", [true]);
      await fixture.page.unroute(`${chain.url}/`);
    }
  }, 90_000);

  it("renders a cold self-cancellation neutrally after the current flow's journal was cleared", async () => {
    await chain.write(chain.usdc, "approve", [chain.raffle.address, 0n], chain.operator);
    await openPiece(1n, chain.operator);
    // No allowance, so Buy first sends the exact approval straight to the wallet.
    const approve = await reachPurchase();

    let automine = false;
    let failFreshLookup = true;
    const callbackReads: string[] = [];
    await chain.rpc("evm_setAutomine", [false]);
    await fixture.page.route(`${chain.url}/`, async route => {
      const payload: unknown = route.request().postDataJSON();
      if (
        typeof payload === "object" &&
        payload !== null &&
        "method" in payload &&
        payload.method === "eth_getTransactionByHash" &&
        failFreshLookup
      ) {
        failFreshLookup = false;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "id" in payload ? payload.id : null,
            error: { code: -32602, message: "The test RPC rejected this fresh lookup." }
          })
        });
        return;
      }
      for (const request of Array.isArray(payload) ? payload : [payload]) {
        if (isRaffleSnapshotRead(request)) callbackReads.push(JSON.stringify(request));
      }
      await route.continue();
    });
    try {
      await approve.click();
      const recovery = savedRecovery();
      await recovery.waitFor({ state: "visible", timeout: 15_000 });
      await openDetails(recovery);
      const originalHash = (await recovery.getByLabel("Transaction hash").inputValue()) as Hex;
      const original = await chain.client.getTransaction({ hash: originalHash });
      const maxFeePerGas = (original.maxFeePerGas ?? original.gasPrice ?? 1n) * 2n + 1n;
      const maxPriorityFeePerGas = (original.maxPriorityFeePerGas ?? 1n) * 2n + 1n;
      const cancellation = await chain.rpc("eth_sendTransaction", [
        {
          from: chain.operator,
          to: chain.operator,
          value: "0x0",
          data: "0x",
          nonce: toHex(original.nonce),
          gas: toHex(21_000),
          maxFeePerGas: toHex(maxFeePerGas),
          maxPriorityFeePerGas: toHex(maxPriorityFeePerGas)
        }
      ]);
      expect(cancellation).toMatch(/^0x[0-9a-f]{64}$/i);
      const cancellationHash = cancellation as Hex;
      await chain.rpc("evm_setAutomine", [true]);
      automine = true;
      await chain.mine();
      await chain.mine();
      const canonical = await chain.client.getTransaction({ hash: cancellationHash });
      expect(canonical.nonce).toBe(original.nonce);
      expect({ from: canonical.from.toLowerCase(), to: canonical.to?.toLowerCase(), data: canonical.input }).toEqual({
        from: chain.operator.toLowerCase(),
        to: chain.operator.toLowerCase(),
        data: "0x"
      });

      const key = journalKey(chain.operator);
      await fixture.page.evaluate((storageKey: string) => localStorage.removeItem(storageKey), key);
      callbackReads.length = 0;
      await recovery.getByLabel("Transaction hash").fill(cancellationHash);
      await recovery.getByRole("button", { name: "Check transaction", exact: true }).click();
      const cancellationState = fixture.page.locator(".buyer-flow .transaction-state", { hasText: cancellationHash });
      await cancellationState.waitFor({ state: "visible", timeout: 15_000 });
      await fixture.page.waitForLoadState("networkidle");
      expect({
        neutralReceipts: await cancellationState.getByText("Earlier transaction found", { exact: true }).count(),
        falseCurrentActionConfirmation: await cancellationState.getByText("Done.", { exact: true }).count(),
        confirmationCallbackReads: callbackReads.length,
        journal: await fixture.page.evaluate((storageKey: string) => localStorage.getItem(storageKey), key)
      }).toEqual({ neutralReceipts: 1, falseCurrentActionConfirmation: 0, confirmationCallbackReads: 0, journal: null });
    } finally {
      if (!automine) await chain.rpc("evm_setAutomine", [true]);
      await fixture.page.unroute(`${chain.url}/`);
    }
  }, 90_000);

  // Last in this file: it moves the chain past every raffle's sales deadline.
  it("shows exactly one Continue panel for an unsent record while Other actions opens and closes", async () => {
    await chain.write(chain.nft, "mint", [chain.seller, 985n]);
    const id = await createOpenRaffle(985n, "Other actions disclosure", 10_000_000n);
    await chain.write(chain.usdc, "approve", [chain.raffle.address, 12_500_000n], chain.buyer);
    await chain.write(chain.raffle, "buyPack", [id, 0, 1, PUBLISHED_TERMS_HASH], chain.buyer);
    await chain.warp((await service.readRaffle({ id })).raffle.salesEnd + 1n);
    // A stranger's own send never reached the wallet: nothing is at its nonce yet.
    // With sales ended the page has no checkout and no wallet identity; connecting shows Other actions.
    await fixture.switchAccount(chain.stranger);
    expect((await fixture.page.goto(`${fixture.baseUrl}/piece/${id.toString()}`, { waitUntil: "domcontentloaded" }))?.status()).toBe(200);
    const nonce = await chain.client.getTransactionCount({ address: chain.stranger, blockTag: "pending" });
    await fixture.page.evaluate(({ key, value }) => localStorage.setItem(key, value), {
      key: journalKey(chain.stranger),
      value: JSON.stringify({
        id: "disclosure-unsent",
        intentHash: keccak256(toBytes("disclosure-unsent")),
        nonce,
        startedBlock: (await chain.client.getBlockNumber()).toString(),
        hash: null
      })
    });
    await fixture.page.reload({ waitUntil: "domcontentloaded" });
    const unsent = fixture.page.getByText("Your wallet didn’t send your last transaction.", { exact: true });
    const visible = () => unsent.evaluateAll(nodes => nodes.filter(node => (node as HTMLElement).checkVisibility()).length);
    const others = fixture.page.locator("details.help-finish");
    await connectWallet(fixture.page, others.locator("summary"), 20_000);
    await expect.poll(visible, { timeout: 20_000 }).toBe(1);
    await others.locator("summary").click();
    await expect.poll(() => others.evaluate(element => (element as HTMLDetailsElement).open)).toBe(true);
    await expect.poll(visible, { timeout: 10_000 }).toBe(1);
    expect(await others.getByText("Your wallet didn’t send your last transaction.", { exact: true }).isVisible()).toBe(true);
    await others.locator("summary").click();
    await expect.poll(() => others.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);
    await expect.poll(visible, { timeout: 10_000 }).toBe(1);
    expect(
      await fixture.page
        .getByRole("button", { name: "Continue", exact: true })
        .evaluateAll(nodes => nodes.filter(node => (node as HTMLElement).checkVisibility()).length)
    ).toBe(1);
    await fixture.page.evaluate((key: string) => localStorage.removeItem(key), journalKey(chain.stranger));
  }, 90_000);
});
