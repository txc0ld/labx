import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { createPublicClient, createWalletClient, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { expect, it } from "vitest";
import { raffleAbi } from "@/lib/raffle/contract";
import { network, publicNode } from "@/lib/raffle/deployments";
import { onSale, parseRaffle } from "@/lib/raffle/raffle";
import { connect, openBrowser, testWallet, visitor } from "../site/harness";
import { agree, chooseNft } from "../site/people";

/**
 * A whole raffle on the test site, in a real browser: listed, bought from two wallets, ended, and then drawn and paid out by the
 * site's own server and by Chainlink. It takes about five minutes.
 *
 * LABX_LIVE_WALLETS names three keystores of Foundry without a password, such as "seller,one,two". The seller needs a little
 * test ETH and 2 test USDC, which it gives to the other two. They need nothing.
 */
const wallets = process.env.LABX_LIVE_WALLETS?.split(",") ?? [];
const USDC = 1_000_000n;

it.runIf(process.env.RUN_LIVE === "1")(
  "a raffle on the test site goes from its listing to its payout",
  async () => {
    const { chain, deployment, site: url, test } = network;
    if (!deployment || !test) throw new Error("This is for the test network only.");
    if (wallets.length !== 3) throw new Error('LABX_LIVE_WALLETS names three keystores, such as "seller,one,two".');
    const { raffle, usdc } = deployment;
    const transport = http(publicNode, { retryCount: 5, retryDelay: 1500 });
    const client = createPublicClient({ chain, transport, pollingInterval: 3000 });
    const [seller, ...buyers] = wallets.map(name => {
      const cast = ["wallet", "private-key", "--keystore", `${homedir()}/.foundry/keystores/${name}`, "--password", ""];
      return privateKeyToAccount(/0x[0-9a-f]{64}/i.exec(execFileSync("cast", cast, { encoding: "utf8" }))![0] as Hex);
    });
    const wallet = (account: typeof seller) => createWalletClient({ account, chain, transport });
    const token = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address, uint256)"]);
    const nft = parseAbi(["function ownerOf(uint256) view returns (address)"]);
    const has = (who: Address) => client.readContract({ address: usdc, abi: token, functionName: "balanceOf", args: [who] });
    for (const buyer of buyers) {
      if ((await has(buyer.address)) >= USDC) continue;
      const hash = await wallet(seller).writeContract({ address: usdc, abi: token, functionName: "transfer", args: [buyer.address, USDC] });
      await expect
        .poll(() => has(buyer.address), { timeout: 90_000, interval: 3000, message: `USDC from ${hash}` })
        .toBeGreaterThanOrEqual(USDC);
    }

    const browser = await openBrowser();
    const open = async (who: typeof seller, path: string) => {
      const mine = testWallet({ id: chain.id, wallet }, who);
      const seen = await visitor(browser, { url }, mine);
      await seen.page.goto(path);
      await connect(seen.page);
      expect(mine.asks()).toEqual(["eth_requestAccounts"]);
      const sees = (text: string | RegExp, seconds = 90) =>
        seen.page
          .getByText(text)
          .first()
          .waitFor({ timeout: seconds * 1000 });
      return { ...seen, asks: mine.asks, sees };
    };
    let id: bigint | undefined;
    const read = async () =>
      parseRaffle(id!, await client.readContract({ address: raffle, abi: raffleAbi, functionName: "getRaffle", args: [id!] }))!;
    try {
      const shop = await open(seller, "/sell");
      const mint = shop.page.getByRole("button", { name: "Get a free test NFT" });
      await mint.waitFor();
      await Promise.race([shop.page.locator("label.nft").first().waitFor(), shop.sees("No NFTs that can be raffled")]);
      if ((await shop.page.locator("label.nft").count()) === 0) {
        await mint.click();
        await shop.page.locator("label.nft").first().waitFor({ timeout: 120_000 });
        expect(shop.asks()).toEqual(["eth_sendTransaction"]);
      }
      await chooseNft(shop.page);
      await shop.page.getByRole("button", { name: "Skip this and set my own numbers" }).click();
      await shop.page.getByRole("button", { name: "Remove Silver" }).click();
      for (const [tier, price, entries] of [
        ["Entry", "1", "1"],
        ["Bronze", "2", "3"]
      ]) {
        const offer = shop.page.getByRole("group", { name: `${tier} package` });
        await offer.getByLabel("Price in USDC").fill(price);
        await offer.getByLabel("Entries").fill(entries);
      }
      await shop.page.getByLabel("Minimum entrants").fill("3");
      await shop.page.getByText("No end date").click();
      await shop.page.getByRole("button", { name: "List raffle" }).click();
      await shop.sees("Your raffle is live.", 180);
      expect(shop.asks()).toEqual(["eth_sendTransaction"]);
      id = BigInt(new URL(shop.page.url()).pathname.split("/")[2]);

      const visits = [];
      for (const buyer of buyers) {
        const before = await Promise.all([client.getBalance(buyer), client.getTransactionCount(buyer)]);
        const visit = await open(buyer, `/raffle/${id}`);
        await agree(visit.page);
        await visit.page.getByRole("button", { name: "Buy for 1 USDC" }).click();
        await visit.page.getByRole("heading", { name: "You're in." }).waitFor({ timeout: 180_000 });
        // One signature, and LABx pays the network's fee.
        expect(visit.asks()).toEqual(["eth_signTypedData_v4"]);
        expect(await Promise.all([client.getBalance(buyer), client.getTransactionCount(buyer)])).toEqual(before);
        visits.push(visit);
      }

      const before = await has(seller.address);
      await shop.page.getByRole("button", { name: "End now with 2 entrants" }).click({ timeout: 90_000 });
      await shop.sees("Picking the winner", 180);
      expect(shop.asks()).toEqual(["eth_sendTransaction"]);
      await expect.poll(async () => (await read()).phase, { timeout: 15 * 60_000, interval: 5000 }).toBe("settled");
      const { winner, tokenId, nft: collection } = await read();
      const won = buyers.findIndex(({ address }) => address === winner);
      await visits[won].sees("You won!");
      await visits[1 - won].sees("Not this time.");
      await shop.sees("It has been paid out.");
      expect(await client.readContract({ address: collection, abi: nft, functionName: "ownerOf", args: [tokenId] })).toBe(winner);
      expect((await has(seller.address)) - before).toBe(1_900_000n);
      for (const { troubles } of [shop, ...visits]) expect(troubles).toEqual([]);
    } finally {
      await browser.close();
      // Nothing stays behind on the test site when something went wrong halfway.
      if (id && onSale(await read(), Date.now() / 1000))
        await wallet(seller).writeContract({
          address: raffle,
          abi: parseAbi(["function cancel(uint256)"]),
          functionName: "cancel",
          args: [id]
        });
    }
  },
  25 * 60_000
);
