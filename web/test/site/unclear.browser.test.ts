import type { Page } from "playwright";
import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import type { Answer } from "@/lib/raffle/api";
import { parse } from "@/lib/raffle/json";
import { orderHash, type Order } from "@/lib/raffle/order";
import { TERMS } from "./harness";
import { agree, isIn, runBrowser, sees, USDC, world } from "./people";

/** LABx's no to a purchase, as its server writes it. */
const refusal = (reason: string) =>
  JSON.stringify({ ok: false, error: `${reason} Nothing was charged.`, purchase: { reason, signature: false } } satisfies Answer<never>);

describe.runIf(runBrowser)("a purchase that LABx sends, when its fate is unclear", () => {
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
    const kept = await visit.page.evaluate(() =>
      localStorage.getItem(Object.keys(localStorage).find(key => key.startsWith("labx.purchase"))!)!
    );
    await at.chain.cancelPayment(who, orderHash(parse<{ order: Order }>(kept).order));
    await visit.page.unroute("**/api/raffles/purchase");
    await press(visit.page, "Try again");
    await sees(visit.page, "This payment is closed and can't be charged again.");
    expect(await underWay(visit.page)).toBe(0);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await visit.context.close();
  }, 60_000);

  it("waits for a purchase that LABx sent before, for as long as its payment is valid, whatever it is told since", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    let asked = 0;
    let order: Order | undefined;
    let signature: Hex | undefined;
    let no = refusal("Purchases are paused right now.");
    await visit.page.route("**/api/raffles/purchase", route => {
      ({ order, signature } = parse<{ order: Order; signature: Hex }>(route.request().postData()!));
      // LABx takes the first one and sends it, and its answer never arrives. The second one is refused.
      return ++asked === 1 ? route.abort() : route.fulfill({ status: 409, contentType: "application/json", body: no });
    });
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "LABx can't be reached right now.");
    await press(visit.page, "Try again");
    const stillOpen = "Purchases are paused right now. Your first try may still go through, until";
    await sees(visit.page, stillOpen);
    expect(asked).toBe(2);
    // Minutes later it can still arrive, so it stays, also for someone who starts again. LABx may have gone back to a version
    // that gives no reason apart from its words by then.
    await at.chain.warp(5 * 60);
    no = JSON.stringify({ ok: false, error: "Purchases are paused right now. Nothing was charged." } satisfies Answer<never>);
    await visit.page.reload();
    await sees(visit.page, "This purchase wasn't accepted. Your first try may still go through, until");
    expect(asked).toBe(3);
    expect(await underWay(visit.page)).toBe(1);
    expect(await visit.page.getByText("Nothing was charged").count()).toBe(0);
    // Only now does the network take in what LABx sent the first time.
    await at.chain.call(other, "buyFor", [order!, signature!]);
    await press(visit.page, "Try again");
    await isIn(visit.page);
    expect(await underWay(visit.page)).toBe(0);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    await visit.context.close();
  }, 60_000);

  it("lets go at once of a purchase that can never go through any more", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    let asked = 0;
    const reason = "Someone just bought the last of these.";
    await visit.page.route("**/api/raffles/purchase", route =>
      ++asked === 1 ? route.abort() : route.fulfill({ status: 410, contentType: "application/json", body: refusal(reason) })
    );
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "LABx can't be reached right now.");
    await press(visit.page, "Try again");
    await visit.page.getByText(`${reason} Nothing was charged.`).waitFor({ timeout: 4_000 });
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
    const reason = "Someone just bought the last of these.";
    await visit.page.route("**/api/raffles/purchase", route => {
      late = false;
      return route.fulfill({ status: 410, contentType: "application/json", body: refusal(reason) });
    });
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, `${reason} Nothing was charged.`);
    expect(await visit.page.getByRole("heading", { name: "You're in." }).count()).toBe(0);
    await visit.context.close();
  }, 60_000);

  it("claims nothing about a purchase whose fate cannot be read", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    let asked = 0;
    // LABx sends the first one and its answer gets lost. The second one is refused by a node that is far behind.
    await visit.page.route("**/api/raffles/purchase", async route => {
      if (++asked > 1)
        return route.fulfill({ status: 409, contentType: "application/json", body: refusal("Your wallet doesn't have enough USDC.") });
      await route.fetch();
      await visit.page.route(FATE, fate => fate.abort());
      return route.abort();
    });
    await agree(visit.page);
    await press(visit.page);
    await sees(visit.page, "LABx can't be reached right now.");
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await press(visit.page, "Try again");
    await sees(visit.page, "Your wallet doesn't have enough USDC. Your first try may still go through, until");
    expect(await visit.page.getByText("Nothing was charged").count()).toBe(0);
    expect(await underWay(visit.page)).toBe(1);
    await visit.page.unroute(FATE);
    await press(visit.page, "Try again");
    await isIn(visit.page);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    await visit.context.close();
  }, 60_000);
});
