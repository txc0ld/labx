import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { paleText } from "./contrast";
import { startSite, TERMS, visitor, type Site } from "./harness";
import { runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("every page", () => {
  const { at, buyer, seller, listed } = world();
  const pages = [
    "/",
    "/raffle/1",
    "/raffle/2",
    "/sell",
    "/my",
    "/how-it-works",
    "/rules",
    "/about",
    "/privacy",
    "/discounts",
    "/discounts/seatmap"
  ];

  beforeAll(async () => {
    const [who, other] = [await buyer(), await seller()];
    await listed(other);
    const over = await listed(other, { minEntrants: 1, endsAt: null });
    await at.chain.rpc("anvil_setBalance", [who.address, "0x8ac7230489e80000"]);
    await at.chain.approve(who, 5n * USDC);
    await at.chain.call(who, "buy", [over, 0n, 1, TERMS]);
    await at.chain.call(other, "goAhead", [over]);
    await at.site.runDraws();
    await at.chain.answer(0n);
    await at.site.runDraws();
    // Longer than the site remembers what it read before.
    await new Promise(done => setTimeout(done, 4_500));
  }, 60_000);

  it.each([320, 390, 768, 1440])(
    "fits a screen %i wide, has one heading, and can be used by hand and by keyboard",
    async width => {
      const { page, context, troubles } = await visitor(at.browser, at.site, undefined, { width });
      for (const path of pages) {
        await page.goto(path);
        await page.waitForLoadState("networkidle");
        const found = await page.evaluate(() => {
          const seen = (element: Element) => {
            const { width: w, height: h } = element.getBoundingClientRect();
            return w > 1 && h > 1 && getComputedStyle(element).visibility !== "hidden";
          };
          const named = (element: Element) =>
            Boolean(
              element.textContent?.trim() ||
                element.getAttribute("aria-label") ||
                element.getAttribute("aria-labelledby") ||
                (element as HTMLInputElement).labels?.length ||
                element.querySelector("img[alt]:not([alt=''])")
            );
          const controls = [...document.querySelectorAll("a, button, input, summary, select")].filter(seen);
          return {
            sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            headings: document.querySelectorAll("h1").length,
            nameless: controls.filter(control => !named(control)).map(control => control.outerHTML.slice(0, 120)),
            // Links inside a sentence may be as tall as the sentence.
            small: controls
              .filter(control => control.matches("button:not(.link), .btn, summary, nav a, input:not([type=checkbox], [type=radio])"))
              .filter(control => control.getBoundingClientRect().height < 43.5)
              .map(control => control.outerHTML.slice(0, 120)),
            pictures: [...document.images].filter(image => !image.hasAttribute("alt")).length,
            // An NFT is shown whole, and a page has one main button.
            cropped: [...document.querySelectorAll(".art img")].filter(image => getComputedStyle(image).objectFit !== "contain").length,
            crowded: document.querySelectorAll(".go").length > 1,
            title: document.title
          };
        });
        expect({ path, ...found }).toMatchObject({
          path,
          sideways: 0,
          headings: 1,
          nameless: [],
          small: [],
          pictures: 0,
          cropped: 0,
          crowded: false
        });
        expect(found.title).toContain("LABx");
      }
      expect(troubles).toEqual([]);
      await context.close();
    },
    60_000
  );

  it.each([390, 1440])(
    "can be read at %i: every text stands out from what is behind it",
    async width => {
      const { page, context } = await visitor(at.browser, at.site, undefined, { width });
      for (const path of pages) {
        await page.goto(path);
        await page.waitForLoadState("networkidle");
        const { checked, pale } = await paleText(page);
        expect(pale, path).toEqual([]);
        expect(checked).toBeGreaterThan(10);
      }
      await context.close();
    },
    60_000
  );

  it("still shows what can be pressed and what is chosen when the system takes the colours and shadows away", async () => {
    const context = await at.browser.newContext({ baseURL: at.site.url, forcedColors: "active", reducedMotion: "reduce" });
    const page = await context.newPage();
    for (const path of ["/", "/raffle/1", "/sell"]) {
      await page.goto(path);
      const invisible = await page.evaluate(() => {
        const seen = (element: Element) => element.getBoundingClientRect().width > 1;
        const framed = (element: Element) => {
          const { borderTopWidth, borderTopStyle, outlineStyle } = getComputedStyle(element);
          return (borderTopStyle !== "none" && parseFloat(borderTopWidth) > 0) || outlineStyle !== "none";
        };
        const pressed = ".btn, .go, .slide, .choice, .packs, .check input, .plus, input:not([type=range], [type=radio], .sr)";
        const chosen = ".choice [aria-current], .choice label:has(input:checked), .pack:has(input:checked)";
        return [...document.querySelectorAll(`${pressed}, ${chosen}`)].filter(seen).filter(element => !framed(element));
      });
      expect({ path, invisible: invisible.length }).toEqual({ path, invisible: 0 });
    }
    await context.close();
  }, 30_000);

  it("arrives with the raffles already in it, before any script runs", async () => {
    const home = await (await fetch(at.site.url)).text();
    expect(home).toContain("LABx Test Art #1");
    expect(home).toContain("entrants needed");
    expect(home).toContain("Won by");
    const raffle = await (await fetch(`${at.site.url}/raffle/1`)).text();
    expect(raffle).toContain("<title>LABx Test Art #1 · LABx</title>");
    expect(raffle).toContain("Choose a package");
    // The chance that can only get better comes first.
    const [sure, now] = [raffle.indexOf("even if every package"), raffle.indexOf("With the entries sold so far")];
    expect(sure).toBeGreaterThan(0);
    expect(now).toBeGreaterThan(sure);
    expect(raffle).toContain("If it doesn&#x27;t, everyone gets a full refund.");
  });

  it("sends old addresses to where their content is now", async () => {
    const moved = {
      "/guide": "/how-it-works",
      "/fairness": "/how-it-works",
      "/membership": "/how-it-works",
      "/eligibility": "/how-it-works",
      "/terms": "/rules",
      "/legal": "/rules",
      "/seller": "/sell",
      "/seller/new": "/sell",
      "/profile": "/my",
      "/profile/history": "/my",
      "/piece/6": "/",
      "/notifications": "/",
      "/review/3": "/"
    };
    for (const [from, to] of Object.entries(moved)) {
      const response = await fetch(`${at.site.url}${from}`, { redirect: "manual" });
      expect({ from, status: response.status, to: response.headers.get("location") }).toEqual({ from, status: 308, to });
    }
  });

  it("says so when there is no such raffle or page", async () => {
    for (const path of ["/raffle/999", "/raffle/abc", "/nothing"]) expect((await fetch(`${at.site.url}${path}`)).status).toBe(404);
  });

  it("says so when the purchases of a raffle cannot be read, and goes on by itself", async () => {
    const { page, context } = await visitor(at.browser, at.site);
    await page.route("**/api/raffles/2/purchases", route => route.abort());
    await page.goto("/raffle/2");
    await page.getByText("Check this raffle").click();
    await sees(page, "The purchases can't be loaded right now. Trying again.");
    await page.unroute("**/api/raffles/2/purchases");
    await sees(page, "Everything adds up: 1 purchase, 1 entrant, 1 entry, 5 USDC.");
    await context.close();
  }, 60_000);

  it("cannot be put inside another site", async () => {
    const { headers } = await fetch(at.site.url);
    expect(headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });

  describe("when the chain cannot be reached", () => {
    let lonely: Site;
    beforeAll(async () => {
      lonely = await startSite({ ...at.chain, url: "http://127.0.0.1:9" });
    }, 30_000);
    afterAll(() => lonely?.close());

    it("still opens, says so in words and keeps trying", async () => {
      const { page, context } = await visitor(at.browser, lonely);
      await page.goto("/");
      await sees(page, "The raffles can't be loaded right now. Trying again.");
      await page.goto("/raffle/1");
      await sees(page, "The raffle can't be loaded right now. Trying again.");
      await page.goto("/rules");
      await sees(page, "Purchases are final");
      await context.close();
    }, 60_000);
  });
});
