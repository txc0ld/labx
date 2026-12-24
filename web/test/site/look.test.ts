import { mkdirSync } from "node:fs";
import type { Page } from "playwright";
import { it } from "vitest";
import { keccak256, toHex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { ListingTerms } from "@/lib/raffle/listing";
import { UNLIMITED } from "@/lib/raffle/raffle";
import { suggestTerms } from "@/lib/raffle/suggest";
import { raffleChain } from "../raffle/chain";
import { misaligned } from "./alignment";
import { connect, openBrowser, startSite, testWallet, visitor, type TestWallet } from "./harness";
import { agree, choose, chooseNft, isIn, sees } from "./people";

const USDC = 1_000_000n;
const TERMS = keccak256(toHex("terms"));
const out = process.env.LOOK!;

/** A picture: where it is taken, by whom, and what they do before it is taken. */
type Shot = {
  path: string;
  who?: PrivateKeyAccount;
  first?: (page: Page, wallet: TestWallet) => Promise<unknown>;
  /** Only what is on the screen, for a window on top of the page. */
  screen?: boolean;
};

/** Takes pictures of every page in every state. LOOK is the folder for them, ONLY picks widths, NAMES picks pictures, and LARGE doubles the text. */
it.runIf(out)(
  "takes pictures of every page in every state",
  async () => {
    mkdirSync(out, { recursive: true });
    const chain = await raffleChain();
    const { seller, alice, bob, carol, runner } = chain.people;
    const site = await startSite(chain);
    const browser = await openBrowser();
    const now = await chain.now();
    let token = 0n;
    const list = async (changes: Partial<ListingTerms> = {}, who: PrivateKeyAccount = seller) => {
      await chain.mintArt(who);
      token++;
      return chain.listOwned(who, chain.art, token, {
        ...suggestTerms(1000n * USDC, 500),
        endsAt: now + 3 * 86_400,
        feeBps: 500,
        ...changes
      });
    };
    const buy = async (id: bigint, who: PrivateKeyAccount, packageId = 0n, quantity = 1) => {
      const cost = (await chain.read(id)).packages[Number(packageId)].price * BigInt(quantity);
      await chain.mintUsdc(who.address, cost);
      await chain.approve(who, cost);
      await chain.call(who, "buy", [id, packageId, quantity, TERMS]);
    };
    const buyer = async (amount: bigint) => {
      const account = privateKeyToAccount(generatePrivateKey());
      if (amount) await chain.mintUsdc(account.address, amount);
      return account;
    };
    const five = [
      { price: 5n * USDC, entries: 1, supply: 60 },
      { price: 15n * USDC, entries: 4, supply: 20 },
      { price: 25n * USDC, entries: 7, supply: 12 },
      { price: 50n * USDC, entries: 15, supply: 6 },
      { price: 100n * USDC, entries: 32, supply: 2 }
    ];
    try {
      const won = await list({ minEntrants: 2, endsAt: now + 1000 });
      const off = await list({ minEntrants: 20, endsAt: now + 1000 });
      for (const id of [won, off]) {
        await buy(id, alice, 0n, 3);
        await buy(id, bob, 1n, 1);
      }
      await chain.warp(1100);
      await site.runDraws();
      await chain.answer(4n);
      await new Promise(done => setTimeout(done, 100));
      await chain.call(runner, "settle", [won]);
      await chain.call(runner, "refund", [off, [alice.address, bob.address]]);
      const plenty = await list({ packages: five, minEntrants: 12, endsAt: null });
      for (const who of [alice, bob, carol]) await buy(plenty, who, 0n, 2);
      const few = await list();
      await buy(few, alice, 0n, 2);
      await buy(few, bob, 2n, 1);
      const met = await list({ minEntrants: 2, packages: five.slice(0, 1) });
      await buy(met, alice);
      await buy(met, bob);
      const drawing = await list({ minEntrants: 2, endsAt: now + 3000 });
      for (const who of [alice, bob, carol]) await buy(drawing, who, 0n, 2);
      await chain.warp(2000);
      await site.runDraws();
      const endless = await list({ minEntrants: 12, endsAt: null, packages: five.map(offer => ({ ...offer, supply: UNLIMITED })) });
      for (const who of [alice, bob, carol]) await buy(endless, who, 0n, 2);
      const mixed = await list({
        minEntrants: 12,
        packages: five.map((offer, tier) => (tier < 2 ? { ...offer, supply: UNLIMITED } : offer))
      });
      for (const who of [alice, bob]) await buy(mixed, who, 4n);
      await chain.mintArt(seller);
      await chain.mintArt(seller);
      await chain.mintUsdc(carol.address, 500n * USDC);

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
          who: await buyer(100n * USDC),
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
          who: await buyer(100n * USDC),
          first: async (page, wallet) => {
            await agree(page);
            wallet.failAlways("eth_signTypedData_v4", { code: 4200, message: "Not supported." });
            await pay(page);
            await sees(page, "Pay in two steps instead");
          }
        },
        "buy-short": { path: `/raffle/${plenty}`, who: await buyer(0n), first: page => sees(page, /You have 0 USDC/) },
        "buy-done": {
          path: `/raffle/${met}`,
          who: await buyer(100n * USDC),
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
      const sizes = [
        ["1440", 1440, 900, 1],
        ["768", 768, 1000, 1],
        ["390", 390, 844, 2],
        ["320", 320, 640, 2]
      ] as const;
      const [widths, names] = [process.env.ONLY?.split(","), process.env.NAMES?.split(",")];

      // Longer than the site remembers what it read before.
      await new Promise(done => setTimeout(done, 4500));
      const photograph = async ([size, width, height, sharpness]: (typeof sizes)[number]) => {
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
            await page.screenshot({ path: `${out}/${name}-${size}.png`, fullPage: !screen && !process.env.LARGE });
            const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            if (wide > 0 || troubles.length) console.log(name, size, { wide, troubles });
            for (const line of await misaligned(page)) console.log(`${name}-${size}: ${line}`);
          } catch (error) {
            console.log(name, size, "was not taken:", (error as Error).message.split("\n")[0]);
          }
          await context.close();
        }
      };
      await Promise.all(sizes.filter(([size]) => !widths || widths.includes(size)).map(photograph));
    } finally {
      await browser.close();
      site.close();
      chain.close();
    }
  },
  240_000
);
