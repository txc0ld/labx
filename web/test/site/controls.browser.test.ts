import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { TERMS, visitor } from "./harness";
import { agree, choose, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("what people touch", () => {
  const { at, buyer, seller, listed, open } = world();
  const slider = (page: Page) => page.getByRole("slider", { name: "How many" });
  const amount = async (page: Page) => Number(await slider(page).inputValue());
  /** The raised part of the slider for how many packages, and its track. */
  async function parts(page: Page) {
    const [raised, track] = [page.locator(".amount .slide-thumb"), page.locator(".amount .slide")];
    await track.scrollIntoViewIfNeeded();
    const [r, t] = [(await raised.boundingBox())!, (await track.boundingBox())!];
    return { left: r.x, right: r.x + r.width, end: t.x + t.width, y: r.y + r.height / 2, room: t.width - 8 - r.width };
  }

  it("the slider only moves when it is moved, and exactly as far as the finger", async () => {
    const id = await listed(await seller());
    const { page, context } = await visitor(at.browser, at.site, undefined, { width: 390, height: 844 });
    await page.goto(`/raffle/${id}`);
    const start = await parts(page);
    // Pressing the raised part, anywhere on it, changes nothing.
    for (const x of [start.left + 8, (start.left + start.right) / 2, start.right - 6]) {
      await page.mouse.click(x, start.y);
      expect(await amount(page)).toBe(1);
    }
    // Twenty are for sale, one of them kept for a second entrant: half of the way is ten.
    await page.mouse.move(start.right - 10, start.y);
    await page.mouse.down();
    await page.mouse.move(start.right - 10 + start.room / 2, start.y, { steps: 8 });
    await page.mouse.up();
    expect(await amount(page)).toBe(10);
    await page.getByRole("button", { name: /Connect wallet to enter/ }).waitFor();
    await sees(page, "10 Bonus Entries");
    // Beside the raised part it comes to the finger. The end of the track is all of them.
    await page.mouse.click(start.end - 4, start.y);
    expect(await amount(page)).toBe(19);
    // The keyboard goes on from there, without another click, and only then is there a frame around it.
    const framed = () => page.locator(".amount .slide").evaluate(node => getComputedStyle(node).outlineStyle !== "none");
    expect(await framed()).toBe(false);
    await page.keyboard.press("ArrowLeft");
    expect(await amount(page)).toBe(18);
    expect(await framed()).toBe(true);
    await page.keyboard.press("Home");
    expect(await amount(page)).toBe(1);
    await context.close();
  }, 60_000);

  it("the slider ends at fifty, and says that there is more only when this buyer can have it", async () => {
    // Of the 51 Entry packages one is kept for the second entrant.
    const packages = [
      { price: 5n * USDC, entries: 1, supply: 51 },
      { price: 15n * USDC, entries: 4, supply: 51 }
    ];
    const id = await listed(await seller(), { minEntrants: 2, packages });
    const { page, context } = await visitor(at.browser, at.site);
    await page.goto(`/raffle/${id}`);
    const more = page.getByText("That's the most at once. You can buy more after this.");
    await slider(page).press("End");
    expect(await amount(page)).toBe(50);
    await sees(page, "50 Bonus Entries");
    expect(await more.count()).toBe(0);
    await choose(page, "Bronze");
    await sees(page, "200 Bonus Entries");
    // What a screen reader says for it.
    expect(await page.getByRole("radio", { name: "Bronze 15 USDC 4 Bonus Entries 51 left", exact: true }).count()).toBe(1);
    expect(await more.count()).toBe(1);
    await context.close();
  }, 60_000);

  it("a tap opens and closes the machine, and a finger takes the slider over while it moves by itself", async () => {
    const context = await at.browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL: at.site.url });
    const page = await context.newPage();
    await page.goto("/");
    const machine = page.getByRole("slider", { name: "Open the machine" });
    const raised = page.locator(".machine .slide-thumb");
    const shows = (what: (open: number) => boolean) =>
      expect.poll(async () => what(Number(await machine.inputValue())), { timeout: 5_000 }).toBe(true);
    // It puts itself together. Held on the way, it stays where the finger is.
    await shows(open => open > 5 && open < 90);
    const box = (await raised.boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + 20);
    await page.mouse.down();
    await page.waitForTimeout(100);
    const held = await machine.inputValue();
    await page.waitForTimeout(700);
    expect(await machine.inputValue()).toBe(held);
    await page.mouse.move(box.x - 400, box.y + 20, { steps: 5 });
    await page.mouse.up();
    await shows(open => open === 0);
    await raised.click();
    await shows(open => open === 100);
    await sees(page, "Slide to close");
    await raised.click();
    await shows(open => open === 0);
    await context.close();
  }, 60_000);

  it("the machine comes to rest, and then nothing is drawn any more", async () => {
    const context = await at.browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL: at.site.url });
    const page = await context.newPage();
    const changes = () =>
      page.evaluate(async () => {
        let count = 0;
        const seen = new MutationObserver(all => (count += all.length));
        seen.observe(document.querySelector("svg.drawing")!, { attributes: true, subtree: true });
        await new Promise(done => setTimeout(done, 400));
        seen.disconnect();
        return count;
      });
    for (const path of ["/", "/how-it-works"]) {
      await page.goto(path);
      expect(await changes(), path).toBeGreaterThan(0);
      await expect.poll(changes, { timeout: 12_000, message: path }).toBe(0);
    }
    // For those who prefer less motion it never starts by itself, and it always looks the same when it is as far open.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await page.waitForTimeout(1_500);
    const machine = page.getByRole("slider", { name: "Open the machine" });
    const drawing = () => page.locator("svg.drawing").innerHTML();
    expect(await machine.inputValue()).toBe("100");
    const opened = await drawing();
    await machine.press("Home");
    await expect.poll(drawing).not.toBe(opened);
    await machine.press("End");
    await expect.poll(drawing).toBe(opened);
    // So it does for someone who changes that preference while the balls roll towards the mouse.
    await page.goto("/how-it-works");
    await expect.poll(changes).toBe(0);
    const resting = await drawing();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.mouse.move(1270, 890, { steps: 5 });
    await page.waitForTimeout(400);
    expect(await drawing()).not.toBe(resting);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(drawing).toBe(resting);
    await context.close();
  }, 60_000);

  it("a light passes over every package that is for sale, unless somebody prefers less motion", async () => {
    const [who, fan] = [await seller(), await seller()];
    const id = await listed(who, {
      packages: [5n, 20n].map((price, tier) => ({ price: price * USDC, entries: 1 + 4 * tier, supply: 2 - tier }))
    });
    await at.chain.mintUsdc(fan.address, 20n * USDC);
    await at.chain.approve(fan, 20n * USDC);
    await at.chain.call(fan, "buy", [id, 1n, 1, TERMS]);
    const context = await at.browser.newContext({ baseURL: at.site.url });
    const page = await context.newPage();
    await page.goto(`/raffle/${id}`);
    await sees(page, "Sold out");
    // Right after loading, a shadow can still fade in on any of them. That is a transition and not the light.
    const lit = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".orb")]
          .filter(orb => orb.getAnimations({ subtree: true }).some(move => move instanceof CSSAnimation))
          .map(orb => orb.dataset.tier)
      );
    expect(await lit()).toEqual(["Entry"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await lit()).toEqual([]);
    await context.close();
  }, 60_000);

  it("the keyboard keeps its place while a purchase is paid, and every step is said aloud", async () => {
    const id = await listed(await seller());
    const visit = await open(await buyer(), `/raffle/${id}`);
    const { page } = visit;
    await page.getByRole("button", { name: "One more" }).focus();
    await page.keyboard.press("Enter");
    await sees(page, "2 packages, 10 USDC");
    await agree(page);
    const done = visit.wallet.hold("eth_signTypedData_v4");
    await page.getByRole("button", { name: "Buy for 10 USDC" }).focus();
    await page.keyboard.press("Enter");
    const button = page.getByRole("button", { name: "Confirm in your wallet" });
    await button.waitFor();
    expect(await button.evaluate(node => node === document.activeElement)).toBe(true);
    expect(await page.locator(".sr[aria-live]", { hasText: "Confirm in your wallet" }).count()).toBe(1);
    // Pressing it again asks for nothing more.
    await page.keyboard.press("Enter");
    done();
    await isIn(page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1, totalEntries: 2n });
    await visit.context.close();
  }, 60_000);

  it("reads who holds what once, and again only when somebody has bought", async () => {
    const id = await listed(await seller());
    const who = await buyer();
    const visit = await open(who, `/raffle/${id}`);
    let asked = 0;
    visit.page.on("request", request => void (request.url().endsWith("/purchases") && asked++));
    await visit.page.reload();
    await visit.page.waitForTimeout(12_000);
    expect(asked).toBe(1);
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(visit.page);
    await visit.page.getByText("Check this raffle").click();
    await sees(visit.page, "Everything adds up: 1 purchase, 1 entrant, 1 entry, 5 USDC.");
    expect(asked).toBeLessThanOrEqual(4);
    await visit.context.close();
  }, 60_000);
});
