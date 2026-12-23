import { mkdirSync } from "node:fs";
import { it } from "vitest";
import { keccak256, toHex, type PrivateKeyAccount } from "viem";
import type { ListingTerms } from "@/lib/raffle/listing";
import { suggestTerms } from "@/lib/raffle/suggest";
import { raffleChain } from "../raffle/chain";
import { connect, openBrowser, startSite, testWallet, visitor } from "./harness";

const USDC = 1_000_000n;
const TERMS = keccak256(toHex("terms"));
const out = process.env.LOOK!;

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
      await chain.mintArt(seller);
      await chain.mintArt(seller);
      await chain.mintUsdc(carol.address, 500n * USDC);

      // Longer than the site remembers what it read before.
      await new Promise(done => setTimeout(done, 4500));
      const sizes = [
        ["1440", 1440, 1000],
        ["768", 768, 1000],
        ["390", 390, 844],
        ["320", 320, 640]
      ] as const;
      const only = process.env.ONLY?.split(",");
      for (const [size, width, height] of sizes) {
        if (only && !only.includes(size)) continue;
        const shots: [string, string, PrivateKeyAccount | null][] = [
          ["home", "/", null],
          ["raffle-buyer", `/raffle/${plenty}`, carol],
          ["raffle-few-seller", `/raffle/${few}`, seller],
          ["raffle-won-winner", `/raffle/${won}`, bob],
          ["raffle-off-buyer", `/raffle/${off}`, alice],
          ["sell", "/sell", seller],
          ["my", "/my", alice],
          ["how", "/how-it-works", null],
          ["rules", "/rules", null],
          ["discounts", "/discounts", null]
        ];
        for (const [name, path, who] of shots) {
          const wallet = who ? testWallet(chain, who) : undefined;
          const { page, context, troubles } = await visitor(browser, site, wallet, { width, height });
          await page.goto(path);
          if (wallet) await connect(page);
          if (name === "sell") {
            await page
              .getByRole("radio", { name: /LABx Test Art/ })
              .first()
              .check({ force: true });
            await page.getByLabel("What's the least you'd accept?").fill("1000");
          }
          if (name.startsWith("raffle")) await page.getByText("Check this raffle").click();
          await page.waitForTimeout(700);
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: `${out}/${name}-${size}.png`, fullPage: true });
          const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          if (wide > 0 || troubles.length) console.log(name, size, { wide, troubles });
          await context.close();
        }
      }
    } finally {
      await browser.close();
      site.close();
      chain.close();
    }
  },
  240_000
);
