import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { agree, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("a purchase from the buyer's own wallet, when its fate is unclear", () => {
  const { at, seller, listed, open } = world();
  const press = (page: Page, name = "Buy for 5 USDC") => page.getByRole("button", { name }).click();
  const underWay = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("labx.purchase")).length);
  /** Where the page asks what became of a purchase. */
  const FATE = "**/api/raffles/*/entrants/**";

  it("does not take earlier entries for those of a payment that the wallet lost", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintUsdc(who.address, 100n * USDC);
    await at.chain.approve(who, 10n * USDC);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    // A node that is behind says for now that this buyer has nothing.
    const old = await (await visit.page.request.get(`/api/raffles/${id}/entrants/${who.address}`)).text();
    let late = true;
    await visit.page.route(FATE, route => (late ? route.fulfill({ contentType: "application/json", body: old }) : route.continue()));
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await press(visit.page);
    await press(visit.page, "Pay in two steps instead");
    // So the receipt alone confirms the first purchase.
    await isIn(visit.page);
    await visit.page.reload();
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
