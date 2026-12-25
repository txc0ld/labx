import { mkdirSync } from "node:fs";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import type { PrivateKeyAccount } from "viem";
import { raffleChain } from "../raffle/chain";
import { person } from "../raffle/keys";
import { misaligned } from "./alignment";
import { connect, openBrowser, startSite, testWallet, visitor, type TestWallet } from "./harness";
import { agree, choose, chooseNft, isIn, sees } from "./people";
import { everyKind } from "./scene";

const USDC = 1_000_000n;
const out = process.env.LOOK!;

/** A picture: where it is taken, by whom, and what they do before it is taken. */
type Shot = {
  path: string;
  who?: PrivateKeyAccount;
  first?: (page: Page, wallet: TestWallet) => Promise<unknown>;
  /** Only what is on the screen, for a window on top of the page. */
  screen?: boolean;
};

const NOT_THERE = "Failed to load resource: the server responded with a status of 404 (Not Found)";
const SIZES = [
  { width: 1440, height: 900, sharpness: 1 },
  { width: 768, height: 1000, sharpness: 1 },
  { width: 390, height: 844, sharpness: 2 },
  { width: 320, height: 640, sharpness: 2 }
];

/**
 * Takes pictures of every page in every state. LOOK is the folder for them, NAMES picks some, and LARGE doubles the text.
 * Each width has a chain of its own, with the same moment and the same people, so that every run gives the same pictures.
 */
describe.runIf(out).concurrent("every page in every state", () => {
  it.each(SIZES)(
    "$width wide",
    async ({ width, height, sharpness }) => {
      mkdirSync(out, { recursive: true });
      const chain = await raffleChain({ at: 1_830_000_010 });
      const { seller, alice, bob, carol } = chain.people;
      const site = await startSite(chain);
      const browser = await openBrowser();
      const buyer = async (name: string, amount: bigint) => {
        if (amount) await chain.mintUsdc(person(name).address, amount);
        return person(name);
      };
      try {
        const { won, off, plenty, few, met, drawing, endless, mixed } = await everyKind(chain, site.runDraws);

        const pay = (page: Page) => page.getByRole("button", { name: /^Buy for/ }).click();
        const fill = async (page: Page) => {
          await chooseNft(page);
          await page.getByLabel("What's the least you'd accept?").fill("1000");
        };
        const check = (page: Page) => page.getByText("Check this raffle").click();
        const shots: Record<string, Shot> = {
          home: { path: "/" },
          "raffle-visitor": { path: `/raffle/${met}` },
          "raffle-buyer": { path: `/raffle/${plenty}`, who: carol, first: check },
          "raffle-few-seller": { path: `/raffle/${few}`, who: seller, first: check },
          "raffle-drawing": { path: `/raffle/${drawing}`, who: alice },
          "raffle-won-winner": { path: `/raffle/${won}`, who: bob, first: check },
          "raffle-won-seller": { path: `/raffle/${won}`, who: seller },
          "raffle-off-buyer": { path: `/raffle/${off}`, who: alice, first: check },
          "raffle-unlimited": { path: `/raffle/${endless}`, who: carol },
          "raffle-unlimited-visitor": { path: `/raffle/${endless}` },
          "raffle-unlimited-seller": { path: `/raffle/${endless}`, who: seller },
          "buy-under-way": {
            path: `/raffle/${plenty}`,
            who: await buyer("paying", 100n * USDC),
            first: async (page, wallet) => {
              await choose(page, "Silver");
              for (const _ of [1, 2]) await page.getByRole("button", { name: "One more" }).click();
              await agree(page);
              wallet.hold("eth_signTypedData_v4");
              await pay(page);
              await sees(page, "Confirm in your wallet");
            }
          },
          "buy-refused": {
            path: `/raffle/${plenty}`,
            who: await buyer("refused", 100n * USDC),
            first: async (page, wallet) => {
              await agree(page);
              wallet.failAlways("eth_signTypedData_v4", { code: 4200, message: "Not supported." });
              await pay(page);
              await sees(page, "Pay in two steps instead");
            }
          },
          "buy-short": { path: `/raffle/${plenty}`, who: await buyer("short", 0n), first: page => sees(page, /You have 0 USDC/) },
          "buy-done": {
            path: `/raffle/${met}`,
            who: await buyer("in", 100n * USDC),
            first: async page => {
              await agree(page);
              await pay(page);
              await isIn(page);
            }
          },
          sell: { path: "/sell", who: seller, first: fill },
          "sell-start": { path: "/sell" },
          "sell-limited": {
            path: "/sell",
            who: seller,
            first: async page => {
              await fill(page);
              await page.getByRole("checkbox", { name: /Unlimited/ }).uncheck();
            }
          },
          "sell-mixed": {
            path: "/sell",
            who: seller,
            first: async page => {
              await fill(page);
              await page.getByRole("checkbox", { name: /Unlimited/ }).uncheck();
              for (const tier of ["Entry", "Bronze"])
                await page
                  .getByRole("group", { name: `${tier} package` })
                  .getByLabel("How many")
                  .fill("");
            }
          },
          "raffle-mixed": { path: `/raffle/${mixed}`, who: carol },
          "sell-less": {
            path: "/sell",
            who: seller,
            first: async page => {
              await fill(page);
              await page.getByLabel("Minimum entrants").fill("40");
              await page.getByRole("group", { name: "Bronze package" }).getByLabel("Entries").fill("0");
            }
          },
          "sell-under-way": {
            path: "/sell",
            who: seller,
            first: async (page, wallet) => {
              await fill(page);
              wallet.hold("eth_sendTransaction");
              await page.getByRole("button", { name: "List raffle" }).click();
              await sees(page, "Confirm in your wallet");
            }
          },
          my: { path: "/my", who: alice },
          "my-start": { path: "/my" },
          "wallet-window": {
            path: `/raffle/${plenty}`,
            first: page => page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click(),
            screen: true
          },
          "wallet-menu": { path: "/", who: carol, first: page => page.getByRole("banner").locator("summary").click(), screen: true },
          how: { path: "/how-it-works" },
          rules: { path: "/rules" },
          about: { path: "/about" },
          discounts: { path: "/discounts" },
          gone: { path: "/raffle/999" }
        };
        const names = process.env.NAMES?.split(",");

        // Longer than the site remembers what it read before.
        await new Promise(done => setTimeout(done, 4500));
        const trouble: string[] = [];
        for (const [name, { path, who, first, screen }] of Object.entries(shots)) {
          if (names && !names.includes(name)) continue;
          const wallet = testWallet(chain, who ?? carol);
          const { page, context, troubles } = await visitor(browser, site, wallet, { width, height, sharpness });
          if (process.env.LARGE) await (await context.newCDPSession(page)).send("Page.setFontSizes", { fontSizes: { standard: 32 } });
          try {
            await page.goto(path);
            if (who) await connect(page);
            await first?.(page, wallet);
            await page.waitForTimeout(700);
            if (!screen) await page.evaluate(() => window.scrollTo(0, 0));
            // A picture of the whole page would bring the text back to its usual size.
            if (process.env.LARGE) await page.setViewportSize({ width, height: 4000 });
            await page.screenshot({ path: `${out}/${name}-${width}.png`, fullPage: !screen && !process.env.LARGE, animations: "disabled" });
            const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            if (wide > 0) troubles.push(`is ${wide} px wider than the screen`);
            troubles.push(...(await misaligned(page)));
          } catch (error) {
            troubles.push(`was not taken: ${(error as Error).message.split("\n")[0]}`);
          }
          // One page is not there on purpose, and the browser says so once.
          if (name === "gone" && troubles.includes(NOT_THERE)) troubles.splice(troubles.indexOf(NOT_THERE), 1);
          trouble.push(...troubles.map(what => `${name}: ${what}`));
          await context.close();
        }
        expect(trouble).toEqual([]);
      } finally {
        await browser.close();
        site.close();
        chain.close();
      }
    },
    240_000
  );
});
