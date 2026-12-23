import type { Page } from "playwright";
import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import { parse } from "@/lib/raffle/json";
import { orderHash, type Order } from "@/lib/raffle/order";
import { TERMS } from "./harness";
import { agree, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("a purchase whose fate is unclear", () => {
  const { at, buyer, seller, listed, open } = world();
  const press = (page: Page, name = "Buy for 5 USDC") => page.getByRole("button", { name }).click();
  const underWay = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("labx.purchase")).length);
  /** Where the page asks what became of a purchase. */
  const FATE = "**/api/raffles/*/entrants/**";

  it("says nothing about money it cannot see, and tells the truth about an old purchase later", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    const down = ["**/api/raffles/purchase", FATE];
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
    // The chain can be asked again, and that is enough: the purchase has expired without being collected.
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
    await press(visit.page, "Try again");
    await sees(visit.page, "You cancelled this payment from your wallet. Nothing was charged.");
    expect(await underWay(visit.page)).toBe(0);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await visit.context.close();
  }, 60_000);

  it("waits for a purchase that LABx sent before, even when it is told no the second time", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    let asked = 0;
    let order: Order | undefined;
    let signature: Hex | undefined;
    const no = JSON.stringify({ ok: false, error: "Purchases are paused right now. Nothing was charged." });
    await visit.page.route("**/api/raffles/purchase", route => {
      ({ order, signature } = parse<{ order: Order; signature: Hex }>(route.request().postData()!));
      // LABx takes the first one and sends it, and its answer never arrives. The second one is refused.
      return ++asked === 1 ? route.abort() : route.fulfill({ status: 409, contentType: "application/json", body: no });
    });
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "LABx can't be reached right now.");
    await press(visit.page, "Try again");
    await sees(visit.page, "Checking what became of it");
    expect(asked).toBe(2);
    // Only now does the network take in what LABx sent the first time.
    await at.chain.call(other, "buyFor", [order!, signature!]);
    await isIn(visit.page);
    expect(await visit.page.getByText("Nothing was charged").count()).toBe(0);
    expect(await underWay(visit.page)).toBe(0);
    await visit.context.close();
  }, 60_000);

  it("does not take what the buyer buys on another device for this purchase", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 5n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await visit.page.route("**/api/raffles/purchase", route => route.abort());
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "LABx can't be reached right now.");
    // The same buyer, somewhere else.
    await at.chain.call(who, "buy", [id, 0n, 1, TERMS]);
    await press(visit.page, "Try again");
    await sees(visit.page, "Checking what became of it");
    await sees(visit.page, "LABx can't be reached right now.");
    expect(await visit.page.getByRole("heading", { name: "You're in." }).count()).toBe(0);
    expect(await underWay(visit.page)).toBe(1);
    await visit.page.unroute("**/api/raffles/purchase");
    await press(visit.page, "Try again");
    await isIn(visit.page);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 2 });
    await visit.context.close();
  }, 60_000);

  it("does not take the entries of one purchase for those of the next", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await sees(visit.page, "Buy for 5 USDC");
    const old = await (await visit.page.request.get(`/api/raffles/${id}/entrants/${who.address}`)).text();
    await agree(visit.page);
    await press(visit.page);
    await isIn(visit.page);
    // A new visit remembers nothing. Its purchase starts from a node that has not seen the first one yet, and is refused.
    await visit.page.reload();
    let late = true;
    await visit.page.route(FATE, route => (late ? route.fulfill({ contentType: "application/json", body: old }) : route.continue()));
    const error = "Someone just bought the last of these. Nothing was charged.";
    await visit.page.route("**/api/raffles/purchase", route => {
      late = false;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error }) });
    });
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, error);
    expect(await visit.page.getByRole("heading", { name: "You're in." }).count()).toBe(0);
    await visit.context.close();
  }, 60_000);

  it("does not take earlier entries for those of a payment that the wallet lost", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 10n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await sees(visit.page, "Buy for 5 USDC");
    const old = await (await visit.page.request.get(`/api/raffles/${id}/entrants/${who.address}`)).text();
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    await press(visit.page, "Pay in two steps instead");
    await isIn(visit.page);
    // A new visit starts from a node that has not seen that yet, and the wallet never sends the next one.
    await visit.page.reload();
    let late = true;
    await visit.page.route(FATE, route => (late ? route.fulfill({ contentType: "application/json", body: old }) : route.continue()));
    visit.wallet.failAlways("eth_sendTransaction", { code: -32603, message: "The connection was lost." });
    await agree(visit.page);
    await press(visit.page);
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Your wallet's answer didn't arrive.");
    late = false;
    await press(visit.page, "Look again");
    await visit.page.getByText("Confirming your entries").waitFor();
    await visit.page.getByText("Your wallet's answer didn't arrive.").waitFor({ timeout: 40_000 });
    expect(await visit.page.getByRole("heading", { name: "You're in." }).count()).toBe(0);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    await visit.context.close();
  }, 90_000);

  it("does not let a wallet's error hide a payment that went out, and asks for it only once", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 5n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    visit.wallet.loseNextAnswer({ code: -32000, message: "Request reset" });
    await press(visit.page, "Pay in two steps instead");
    await sees(visit.page, "Your wallet's answer didn't arrive.");
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4", "eth_sendTransaction"]);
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
