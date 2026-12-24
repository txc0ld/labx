import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { TERMS } from "./harness";
import { agree, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("buying for the second time", () => {
  const { at, seller, listed, open } = world();

  /**
   * Someone with one entry comes back, and one other person is in. These answers stay as they are now, because the site
   * remembers for a few seconds what it read, so they can be from before the next purchase.
   */
  async function back(supply: number, ...old: ("account" | "purchases")[]) {
    const [who, other, before] = [await seller(), await seller(), await seller()];
    for (const account of [who, before]) await at.chain.mintUsdc(account.address, 100n * USDC);
    const id = await listed(other, { minEntrants: 1, packages: [{ price: 5n * USDC, entries: 1, supply }] });
    /** On another device, for example. */
    async function buyElsewhere(account = who) {
      await at.chain.approve(account, 5n * USDC);
      await at.chain.call(account, "buy", [id, 0n, 1, TERMS]);
    }
    await buyElsewhere(before);
    await buyElsewhere();
    const visit = await open(who, `/raffle/${id}`);
    await sees(visit.page, "You have 1 entry: number 2.");
    const paths = { account: `/api/accounts/${who.address}`, purchases: `/api/raffles/${id}/purchases` };
    for (const path of old.map(answer => paths[answer])) {
      const body = await (await visit.page.request.get(path)).text();
      await visit.page.route(`**${path}`, route => route.fulfill({ contentType: "application/json", body }));
    }
    await visit.page.getByText("Check this raffle").click();
    await sees(visit.page, "Everything adds up: 2 purchases, 2 entrants, 2 entries");
    await agree(visit.page);
    return { ...visit, who, id, paths, buyElsewhere };
  }
  const press = (page: Page) => page.getByRole("button", { name: "Buy for 5 USDC" }).click();
  /** The moment it is in, nothing on the page still speaks of one entry. */
  async function isCounted(page: Page) {
    await isIn(page);
    expect(await page.getByText(/have 1 entry|adds up: 2 purchases/).allInnerTexts()).toEqual([]);
  }

  it("counts every entry at once, and those from elsewhere too", async () => {
    const { page, context, buyElsewhere } = await back(20, "account");
    await press(page);
    await isCounted(page);
    await sees(page, "You have 2 entries: number 2, number 3.");
    await sees(page, "Everything adds up: 3 purchases, 2 entrants, 3 entries");
    await buyElsewhere();
    await sees(page, "You have 3 entries: number 2, number 3, number 4.");
    await context.close();
  }, 60_000);

  it("counts one that was taken up after a reload, and shows numbers only when it has them all", async () => {
    const { page, context, paths, buyElsewhere } = await back(20, "account", "purchases");
    await page.route("**/api/raffles/purchase", route => route.abort());
    await press(page);
    await sees(page, "LABx can't be reached right now.");
    await page.unroute("**/api/raffles/purchase");
    await page.reload();
    await isCounted(page);
    await sees(page, "You have 2 entries.");
    await page.unroute(`**${paths.account}`);
    await buyElsewhere();
    await sees(page, "You have 3 entries.");
    await context.close();
  }, 60_000);

  it("counts the one that sells the raffle out", async () => {
    const { page, context } = await back(3, "account", "purchases");
    await press(page);
    await isCounted(page);
    await sees(page, "You have 2 entries in the draw.");
    await sees(page, "Loading the purchases");
    await context.close();
  }, 60_000);

  it("counts it for its own buyer, also when another account's purchase comes in later", async () => {
    const { page, context, wallet, who, id } = await back(20, "account", "purchases");
    const first = await seller();
    await at.chain.mintUsdc(first.address, 5n * USDC);
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await page.route("**/api/raffles/purchase", async route => {
      if (route.request().postData()?.includes(first.address)) await held;
      await route.continue();
    });
    await wallet.switchTo(first);
    await agree(page);
    await press(page);
    await sees(page, "Sending your purchase");
    await wallet.switchTo(who);
    // The yes to the rules was for the first one.
    expect(await page.getByRole("checkbox", { name: /18 or older/ }).isChecked()).toBe(false);
    await agree(page);
    await press(page);
    await isCounted(page);
    release();
    const underWay = () => Object.keys(localStorage).filter(key => key.startsWith("labx.purchase")).length;
    await expect.poll(() => page.evaluate(underWay), { timeout: 20_000 }).toBe(0);
    expect((await at.chain.read(id)).purchaseCount).toBe(4);
    await sees(page, "You have 2 entries.");
    await context.close();
  }, 60_000);
});
