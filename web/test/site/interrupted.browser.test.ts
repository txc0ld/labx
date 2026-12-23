import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { parse } from "@/lib/raffle/json";
import { orderHash, type Order } from "@/lib/raffle/order";
import { TERMS } from "./harness";
import { agree, choose, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("a purchase in a hurry, or halfway elsewhere", () => {
  const { at, buyer, seller, listed, open } = world();
  const press = (page: Page, name = "Buy for 5 USDC") => page.getByRole("button", { name }).click();
  const underWay = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("labx.purchase")).length);

  it("asks for one signature when two tabs start buying before the wallet is answered", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    const tab = await visit.context.newPage();
    await tab.goto(`/raffle/${id}`);
    await tab.getByRole("button", { name: "Buy for 5 USDC" }).waitFor();
    for (const page of [visit.page, tab]) await agree(page);
    const release = visit.wallet.hold("eth_signTypedData_v4");
    await press(visit.page);
    await sees(visit.page, "Confirm in your wallet");
    await press(tab);
    await sees(tab, "You're already buying from this raffle in another tab.");
    release();
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    await visit.context.close();
  }, 60_000);

  it("waits for a payment in two steps that was sent just before a reload", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 5n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    await visit.page.getByRole("button", { name: "Pay in two steps instead" }).waitFor();
    await at.chain.rpc("evm_setAutomine", [false]);
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Confirming your entries");
    await visit.page.reload();
    await sees(visit.page, "Confirming your entries");
    expect(await visit.page.getByRole("button", { name: "Buy for" }).count()).toBe(0);
    await at.chain.rpc("evm_mine");
    await at.chain.rpc("evm_setAutomine", [true]);
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4", "eth_sendTransaction"]);
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    expect(await underWay(visit.page)).toBe(0);
    await visit.context.close();
  }, 60_000);

  it("tells the truth about a payment that fails while the page is reloaded", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 5n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    await visit.page.getByRole("button", { name: "Pay in two steps instead" }).waitFor();
    await at.chain.rpc("evm_setAutomine", [false]);
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Confirming your entries");
    await visit.page.reload();
    await sees(visit.page, "Confirming your entries");
    // LABx pauses purchases in the same block, just ahead of it.
    await at.chain.pauseFirst();
    await at.chain.rpc("evm_mine");
    await at.chain.rpc("evm_setAutomine", [true]);
    await sees(visit.page, "The network refused the transaction. Nothing changed.");
    expect(await at.chain.balance(who.address)).toBe(100n * USDC);
    expect(await underWay(visit.page)).toBe(0);
    await at.chain.call(at.chain.owner, "setPaused", [false]);
    await visit.context.close();
  }, 60_000);

  it("finds a payment that the wallet only sent after the page was reloaded", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 5n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    const release = visit.wallet.hold("eth_sendTransaction");
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Step 2 of 2");
    await visit.page.reload();
    await sees(visit.page, "Confirming your entries");
    release();
    await isIn(visit.page);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    await visit.context.close();
  }, 60_000);

  it("keeps one buyer's purchase apart from another's when the wallet turns to a second account", async () => {
    const [first, second, other] = [await buyer(), await seller(), await seller()];
    const id = await listed(other);
    await at.chain.mintUsdc(second.address, 100n * USDC);
    await at.chain.approve(second, 20n * USDC);
    await at.chain.call(second, "buy", [id, 1n, 1, TERMS]);
    const visit = await open(first, `/raffle/${id}`);
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await visit.page.route("**/api/raffles/purchase", async route => {
      await held;
      await route.continue();
    });
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "Sending your purchase");

    // The second account has 5 entries already. They say nothing about the first one's purchase.
    await visit.wallet.switchTo(second);
    await sees(visit.page, "You have 5 entries");
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).waitFor();
    expect(await visit.page.getByRole("heading", { name: "You're in." }).count()).toBe(0);
    expect(await underWay(visit.page)).toBe(1);
    release();
    await visit.wallet.switchTo(first);
    await visit.page
      .getByText(/You're in\.|You have 1 entry/)
      .first()
      .waitFor({ timeout: 15_000 });
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 2, entrants: 2 });
    expect(await at.chain.balance(first.address)).toBe(95n * USDC);
    expect(await at.chain.balance(second.address)).toBe(80n * USDC);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    await visit.context.close();
  }, 60_000);

  it("sends nothing from an account that did not start the purchase", async () => {
    const [first, second, other] = [await seller(), await seller(), await seller()];
    for (const account of [first, second]) await at.chain.mintUsdc(account.address, 100n * USDC);
    const id = await listed(other);
    const visit = await open(first, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await visit.page.route("**/api/transactions/**", async route => {
      await held;
      await route.continue();
    });
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Step 1 of 2: waiting for the network");
    await visit.wallet.switchTo(second);
    await sees(visit.page, "Buy for 5 USDC");
    release();
    await visit.page.waitForTimeout(3_000);
    const sent = visit.wallet.requests.filter(({ method }) => method === "eth_sendTransaction");
    expect(sent.map(({ params }) => (params[0] as { from: string }).from.toLowerCase())).toEqual([first.address.toLowerCase()]);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 0 });
    await visit.context.close();
  }, 60_000);

  it("says nothing about money it cannot see, and tells the truth about an old purchase later", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    const down = ["**/api/raffles/purchase", "**/api/accounts/**"];
    await visit.page.route(down[0], route => route.abort());
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "LABx can't be reached right now.");
    await visit.page.route(down[1], route => route.abort());
    await at.chain.warp(20 * 60);
    await visit.page.reload();
    await sees(visit.page, "LABx can't be reached right now.");
    expect(await visit.page.getByText("Nothing was charged").count()).toBe(0);
    expect(await underWay(visit.page)).toBe(1);
    // The buyer's entries can be read again, and that is enough: the purchase has expired without being collected.
    await visit.page.unroute(down[1]);
    await press(visit.page, "Try again");
    await sees(visit.page, "Your last purchase ran out of time. Nothing was charged.");
    expect(await underWay(visit.page)).toBe(0);
    expect(await at.chain.balance(who.address)).toBe(100n * USDC);
    await visit.context.close();
  }, 60_000);

  it("lets go of a payment that the buyer has cancelled with USDC, even after buying the same before", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await agree(visit.page);
    await press(visit.page);
    await isIn(visit.page);
    await press(visit.page, "Buy more");
    await visit.page.route("**/api/raffles/purchase", route => route.abort());
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "LABx can't be reached right now.");
    const kept = await visit.page.evaluate(
      () => localStorage.getItem(Object.keys(localStorage).find(key => key.startsWith("labx.purchase"))!)!
    );
    await at.chain.cancelPayment(who, orderHash(parse<{ order: Order }>(kept).order));
    await visit.page.unroute("**/api/raffles/purchase");
    // LABx sees a used payment and a purchase just like it, and cannot tell. Nothing is promised, and nothing is asked again.
    await press(visit.page, "Try again");
    await visit.page.getByText("This is taking longer than usual.").waitFor({ timeout: 40_000 });
    expect(await underWay(visit.page)).toBe(1);
    // Once the payment has run out, the chain has the answer.
    await at.chain.warp(16 * 60);
    await press(visit.page, "Try again");
    await sees(visit.page, "Your last purchase ran out of time. Nothing was charged.");
    expect(await underWay(visit.page)).toBe(0);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await visit.context.close();
  }, 90_000);

  it("is not fooled by an older answer about what the buyer holds", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await sees(visit.page, "Buy for 5 USDC");
    const old = await (await visit.page.request.get(`/api/accounts/${who.address}`)).text();
    await agree(visit.page);
    await press(visit.page);
    await isIn(visit.page);
    // The second purchase starts from an answer of before the first one. Then it is refused, and the answers are right again.
    let late = true;
    await visit.page.route("**/api/accounts/*", route =>
      late ? route.fulfill({ contentType: "application/json", body: old }) : route.continue()
    );
    const error = "Someone just bought the last of these. Nothing was charged.";
    await visit.page.route("**/api/raffles/purchase", route => {
      late = false;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error }) });
    });
    await press(visit.page, "Buy more");
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, error);
    expect(await visit.page.getByRole("heading", { name: "You're in." }).count()).toBe(0);
    await visit.context.close();
  }, 60_000);

  it("never swaps a package that sells out for another, and always needs the rules accepted", async () => {
    const [who, other, fast] = [await seller(), await seller(), await seller()];
    for (const account of [who, fast]) await at.chain.mintUsdc(account.address, 100n * USDC);
    const packages = [
      { price: 5n * USDC, entries: 1, supply: 2 },
      { price: 20n * USDC, entries: 5, supply: 4 }
    ];
    const id = await listed(other, { packages, minEntrants: 1 });
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    const rules = visit.page.getByRole("checkbox", { name: /18 or older/ });
    await rules.check();
    await press(visit.page);
    await visit.page.getByRole("button", { name: "Pay in two steps instead" }).waitFor();
    visit.wallet.asks();
    await rules.uncheck();
    await press(visit.page, "Pay in two steps instead");
    await visit.page.waitForTimeout(1_500);
    expect(visit.wallet.asks()).toEqual([]);

    await at.chain.approve(fast, 10n * USDC);
    await at.chain.call(fast, "buy", [id, 0n, 2, TERMS]);
    await sees(visit.page, "That package is gone. Choose another one.");
    expect(await visit.page.getByRole("button", { name: "Choose a package" }).isDisabled()).toBe(true);
    await choose(visit.page, "Bronze");
    await visit.page.getByRole("button", { name: "Buy for 20 USDC" }).waitFor();
    await visit.context.close();
  }, 60_000);

  it("does not let a wallet's error hide a payment that went out", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 5n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    visit.wallet.loseNextAnswer();
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Your wallet's answer didn't arrive.");
    expect(await underWay(visit.page)).toBe(1);
    await press(visit.page, "Look again");
    await isIn(visit.page);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await visit.context.close();
  }, 60_000);

  it("keeps asking about a payment nobody confirmed, until the buyer says so", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 5n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    visit.wallet.hold("eth_sendTransaction");
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Step 2 of 2");
    await visit.page.reload();
    await visit.page.getByText("Look in your wallet before you buy again.").waitFor({ timeout: 40_000 });
    expect(await underWay(visit.page)).toBe(1);
    await press(visit.page, "I didn't confirm it, or cancelled it");
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).waitFor();
    expect(await underWay(visit.page)).toBe(0);
    await visit.context.close();
  }, 90_000);
});
