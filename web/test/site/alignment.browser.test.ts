import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import { beforeAll, describe, expect, it } from "vitest";
import type { PrivateKeyAccount } from "viem";
import { UNLIMITED } from "@/lib/raffle/raffle";
import { misaligned } from "./alignment";
import { connect, TERMS, testWallet, visitor } from "./harness";
import { chooseNft, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("everything on a page lines up", () => {
  const { at, buyer, seller, listed } = world();
  const five = [
    { price: 5n * USDC, entries: 1, supply: 60 },
    { price: 15n * USDC, entries: 4, supply: 20 },
    { price: 25n * USDC, entries: 7, supply: 12 },
    { price: 50n * USDC, entries: 15, supply: 6 },
    { price: 12_345_670_000n, entries: 3200, supply: 1 }
  ];
  let [entrant, owner] = [{} as PrivateKeyAccount, {} as PrivateKeyAccount];

  beforeAll(async () => {
    [entrant, owner] = [await buyer(), await seller()];
    await at.chain.rpc("anvil_setBalance", [entrant.address, "0x8ac7230489e80000"]);
    const buys = async (id: bigint, packageId: bigint, quantity: number, price: bigint) => {
      await at.chain.approve(entrant, price);
      await at.chain.call(entrant, "buy", [id, packageId, quantity, TERMS]);
    };
    // One that is won, one on sale with everything it can have, one that is called off, and one with a limit on some packages only.
    const won = await listed(owner, { minEntrants: 1, endsAt: null });
    await buys(won, 0n, 1, 5n * USDC);
    await at.chain.call(owner, "goAhead", [won]);
    await at.site.runDraws();
    await at.chain.answer(0n);
    await at.site.runDraws();
    await buys(await listed(owner, { minEntrants: 12, packages: five }), 1n, 2, 30n * USDC);
    await at.chain.call(owner, "cancel", [await listed(owner)]);
    const packages = five.map((offer, tier) => (tier < 3 ? { ...offer, supply: UNLIMITED } : offer));
    await buys(await listed(owner, { packages, endsAt: null }), 2n, 1, 25n * USDC);
    for (const _ of [1, 2]) await at.chain.mintArt(owner);
    // Longer than the site remembers what it read before.
    await new Promise(done => setTimeout(done, 4_500));
  }, 60_000);

  /** Where someone goes, what they do there, and what shows that all of it has arrived. */
  type Stop = [path: string, shows: string, act?: (page: Page) => Promise<unknown>];
  const check = (page: Page) => page.getByText("Check this raffle").click();
  const visits = (): [who: PrivateKeyAccount | undefined, stops: Stop[]][] => [
    [
      undefined,
      [
        ["/", "Past raffles"],
        ["/raffle/2", "Connect a wallet", page => page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click()],
        ["/sell", "Connect your wallet first"],
        ["/my", "Connect your wallet to see your raffles"],
        ["/how-it-works", "Good to know"],
        ["/rules", "What LABx can and cannot do"],
        ["/about", "What it can't do"],
        ["/privacy", "Your data"],
        ["/discounts", "Explore offer"],
        ["/discounts/seatmap", "Not ready to use yet"],
        ["/nothing", "There's nothing at this address."]
      ]
    ],
    [
      entrant,
      [
        ["/raffle/1", "Everything adds up", check],
        ["/raffle/2", "Everything adds up", check],
        ["/raffle/4", "There's no limit on entries"],
        ["/my", "Selling"]
      ]
    ],
    [
      owner,
      [
        ["/", "Disconnect", page => page.getByRole("banner").locator("summary").click()],
        ["/raffle/2", "Everything adds up", check],
        ["/raffle/3", "Called off"],
        ["/raffle/4", "Packages sold"],
        ["/my", "NFT returned"],
        [
          "/sell",
          "Use our suggestion",
          async page => {
            await chooseNft(page);
            await page.getByLabel("What's the least you'd accept?").fill("1000");
            await page.getByRole("button", { name: "Add Platinum" }).click();
          }
        ],
        [
          "/sell?limited",
          "If everything sells",
          async page => {
            await page.getByLabel("What's the least you'd accept?").fill("1000");
            await page.getByRole("checkbox", { name: /Unlimited/ }).uncheck();
          }
        ],
        [
          "/sell?mixed",
          "No limit",
          async page => {
            await page.getByLabel("What's the least you'd accept?").fill("1000");
            await page.getByRole("checkbox", { name: /Unlimited/ }).uncheck();
            await page.getByRole("group", { name: "Entry package" }).getByLabel("How many").fill("");
          }
        ]
      ]
    ]
  ];

  /** What is out of line on every page, as every kind of visitor sees it. */
  async function slips(width: number, large = false): Promise<Record<string, string[]>> {
    const found: Record<string, string[]> = {};
    const visit = async (who: PrivateKeyAccount | undefined, stops: Stop[]) => {
      const { page, context } = await visitor(at.browser, at.site, who && testWallet(at.chain, who), { width });
      if (who) {
        await page.goto("/");
        await connect(page);
      }
      // As someone sets it in their browser. It also counts for the widths at which the layout changes.
      if (large) await (await context.newCDPSession(page)).send("Page.setFontSizes", { fontSizes: { standard: 32 } });
      for (const [path, shows, act] of stops) {
        await page.goto(path);
        await act?.(page);
        await sees(page, shows);
        const lines = await misaligned(page);
        if (lines.length > 0) found[`${path} for ${who === owner ? "its seller" : who ? "a buyer" : "a visitor"}`] = lines;
      }
      await context.close();
    };
    await Promise.all(visits().map(([who, stops]) => visit(who, stops)));
    return found;
  }

  it.concurrent.each([320, 390, 768, 1440])("at %i", async width => expect(await slips(width)).toEqual({}), 60_000);

  it("and nothing sticks out on the smallest screen with text twice as large", async () => {
    const bad = Object.entries(await slips(320, true)).map(([page, lines]) => [
      page,
      lines.filter(line => /sticks out|too small|falls apart|lies over/.test(line))
    ]);
    expect(Object.fromEntries(bad.filter(([, lines]) => lines.length > 0))).toEqual({});
  }, 60_000);

  it.each([390, 1440])("and prices stand flush right at %i, however long they are", async width => {
    const { page, context } = await visitor(at.browser, at.site, undefined, { width });
    await page.goto("/raffle/2");
    const units = page.locator(".pack-price small");
    await units.first().waitFor();
    const ends = await units.evaluateAll(all => all.map(unit => Math.round(unit.getBoundingClientRect().right)));
    expect(ends).toHaveLength(5);
    expect(new Set(ends).size).toBe(1);
    await context.close();
  });

  it("and the browser understands every line of the style sheet", async () => {
    // It skips what it does not understand, without a word.
    const css = readFileSync("app/globals.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const lines = [...css.matchAll(/(?<=[{;]\s*)([a-z-]+):\s*([^;{}]+)(?=[;}])/g)].map(([, name, value]) => [name, value.trim()] as const);
    expect(lines.length).toBeGreaterThan(900);
    const page = await at.browser.newPage();
    const unknown = await page.evaluate(
      all => all.filter(([name, value]) => !CSS.supports(name, value)).map(line => line.join(": ")),
      lines
    );
    // For Safari, Firefox and phones, which Chromium leaves to them.
    expect(unknown.filter(line => !/^(-webkit-text-size-adjust|-webkit-font-smoothing|text-size-adjust)/.test(line))).toEqual([]);
    await page.close();
  });

  it("and it is noticed when something does not", async () => {
    const { page, context } = await visitor(at.browser, at.site, undefined, { width: 1440 });
    await page.goto("/raffle/2");
    await sees(page, "Choose a package");
    expect(await misaligned(page)).toEqual([]);
    const shifted = async (style: string) => {
      const added = await page.addStyleTag({ content: style });
      const lines = (await misaligned(page)).join("\n");
      await added.evaluate((node: HTMLStyleElement) => node.remove());
      return lines;
    };
    expect(await shifted(".raffle-more > p { padding-left: 3px }")).toMatch(/left edges 3px apart .*Raffle 2/);
    expect(await shifted(".amount { margin-right: 4px }")).toMatch(/right edges 4px apart/);
    expect(await shifted(".raffle-body .go { margin-left: 2px }")).toMatch(/left edges 2px apart/);
    expect(await shifted(".pack:nth-child(3) .pack-name { margin-left: 2px }")).toMatch(/a column of \.packs is 2px out of line: .*Entry/);
    expect(await shifted(".go > span { padding-top: 1rem }")).toMatch(/"Connect wallet to enter" has its words 4(\.\d)?px below/);
    expect(await shifted(".packs { grid-template-columns: 3fr 2fr } .pack:last-child { margin-left: 5rem }")).toMatch(/is under nothing/);
    expect(await shifted(".header .btn { width: 90px; white-space: nowrap }")).toMatch(/is too small for its words/);
    await context.close();
  }, 30_000);
});
