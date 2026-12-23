import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, expect } from "vitest";
import type { PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { ListingTerms } from "@/lib/raffle/listing";
import { raffleChain, type RaffleChain } from "../raffle/chain";
import { connect, openBrowser, startSite, testWallet, visitor, type Site } from "./harness";

export const USDC = 1_000_000n;
export const runBrowser = process.env.RUN_BROWSER === "1";
export const twoPackages = [
  { price: 5n * USDC, entries: 1, supply: 20 },
  { price: 20n * USDC, entries: 5, supply: 4 }
];

/** A chain, the site on it and a browser for one test file, with people to use them. */
export function world() {
  const it = {} as { chain: RaffleChain; site: Site; browser: Browser };
  beforeAll(async () => {
    it.chain = await raffleChain();
    it.site = await startSite(it.chain);
    it.browser = await openBrowser();
  }, 60_000);
  afterAll(async () => {
    await it.browser?.close();
    it.site?.close();
    it.chain?.close();
  });
  const someone = () => privateKeyToAccount(generatePrivateKey());

  return {
    at: it,
    /** Someone with USDC who has never held any ETH. */
    async buyer(amount = 100n * USDC) {
      const account = someone();
      await it.chain.mintUsdc(account.address, amount);
      return account;
    },
    /** Someone with ETH for the network's fee. */
    async seller() {
      const account = someone();
      await it.chain.rpc("anvil_setBalance", [account.address, "0x8ac7230489e80000"]);
      return account;
    },
    /** A raffle for a new test NFT. */
    async listed(who: PrivateKeyAccount, changes: Partial<ListingTerms> = {}) {
      await it.chain.mintArt(who);
      const terms = { endsAt: (await it.chain.now()) + 86_400, minEntrants: 2, feeBps: 500, packages: twoPackages, ...changes };
      return it.chain.listOwned(who, it.chain.art, await it.chain.artCount(), terms);
    },
    /** A visit with a connected wallet. */
    async open(who: PrivateKeyAccount, path: string) {
      const wallet = testWallet(it.chain, who);
      const seen = await visitor(it.browser, it.site, wallet);
      await seen.page.goto(path);
      await connect(seen.page);
      expect(wallet.asks()).toEqual(["eth_requestAccounts"]);
      return { wallet, ...seen };
    }
  };
}

export const agree = (page: Page) => page.getByRole("checkbox", { name: /18 or older/ }).check();
export const isIn = (page: Page) => page.getByRole("heading", { name: "You're in." }).waitFor({ timeout: 20_000 });
export const choose = (page: Page, tier: string) => page.locator("label.pack", { hasText: tier }).click();
export const chooseNft = (page: Page) => page.locator("label.nft").first().click();
export const sees = (page: Page, text: string | RegExp) => page.getByText(text).first().waitFor({ timeout: 20_000 });
