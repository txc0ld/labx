import type { Page } from "playwright";
import { beforeAll, describe, expect, it } from "vitest";
import type { PrivateKeyAccount } from "viem";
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
    { price: 1000n * USDC, entries: 320, supply: 1 }
  ];
  let [entrant, owner] = [{} as PrivateKeyAccount, {} as PrivateKeyAccount];

  beforeAll(async () => {
    [entrant, owner] = [await buyer(), await seller()];
    await at.chain.rpc("anvil_setBalance", [entrant.address, "0x8ac7230489e80000"]);
    const buys = async (id: bigint, packageId: bigint, quantity: number, price: bigint) => {
      await at.chain.approve(entrant, price);
      await at.chain.call(entrant, "buy", [id, packageId, quantity, TERMS]);
    };
    // One that is won, one on sale with everything it can have, and one that is called off.
    const won = await listed(owner, { minEntrants: 1, endsAt: null });
    await buys(won, 0n, 1, 5n * USDC);
    await at.chain.call(owner, "goAhead", [won]);
    await at.site.runDraws();
    await at.chain.answer(0n);
    await at.site.runDraws();
    await buys(await listed(owner, { minEntrants: 12, packages: five }), 1n, 2, 30n * USDC);
    await at.chain.call(owner, "cancel", [await listed(owner)]);
    for (const _ of [1, 2]) await at.chain.mintArt(owner);
    // Longer than the site remembers what it read before.
    await new Promise(done => setTimeout(done, 4_500));
  }, 60_000);

  type Stop = [path: string, first?: (page: Page) => Promise<unknown>];
  const check = (page: Page) => page.getByText("Check this raffle").click();
  const visits = (): [who: PrivateKeyAccount | undefined, stops: Stop[]][] => [
    [
      undefined,
      [
        ["/"],
        ["/raffle/2", page => page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click()],
        ["/sell"],
        ["/my"],
        ["/how-it-works"],
        ["/rules"],
        ["/about"],
        ["/privacy"],
        ["/discounts"],
        ["/discounts/seatmap"],
        ["/nothing"]
      ]
    ],
    [entrant, [["/raffle/1", check], ["/raffle/2", check], ["/my"]]],
    [
      owner,
      [
        ["/raffle/2", check],
        ["/raffle/3"],
        ["/my"],
        [
          "/sell",
          async page => {
            await chooseNft(page);
            await page.getByLabel("What's the least you'd accept?").fill("1000");
            for (const tier of ["Gold", "Platinum"]) await page.getByRole("button", { name: `Add ${tier}` }).click();
            await page.getByRole("button", { name: "Use our suggestion" }).waitFor();
          }
        ]
      ]
    ]
  ];

  it.concurrent.each([320, 390, 768, 1440])(
    "at %i",
    async width => {
      const found: Record<string, string[]> = {};
      const visit = async (who: PrivateKeyAccount | undefined, stops: Stop[]) => {
        const { page, context } = await visitor(at.browser, at.site, who && testWallet(at.chain, who), { width });
        for (const [path, first] of stops) {
          await page.goto(path);
          await page.waitForLoadState("networkidle");
          if (who && path === stops[0][0]) await connect(page);
          await first?.(page);
          const lines = await misaligned(page);
          if (lines.length > 0) found[`${path} for ${who === owner ? "its seller" : who ? "a buyer" : "a visitor"}`] = lines;
        }
        await context.close();
      };
      await Promise.all(visits().map(([who, stops]) => visit(who, stops)));
      expect(found).toEqual({});
    },
    60_000
  );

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
