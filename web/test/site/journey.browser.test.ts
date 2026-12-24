import { describe, expect, it } from "vitest";
import { sellerShare } from "@/lib/raffle/raffle";
import { agree, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("a raffle, as its people see it", () => {
  const { at, buyer, seller, listed, open } = world();

  it("goes from a private price to a paid seller and a winner, with one confirmation for each step", async () => {
    const [selling, first, second] = [await seller(), await buyer(), await buyer()];
    const shop = await open(selling, "/sell");
    const sent: string[] = [];
    shop.page.on("request", request => sent.push(`${request.url()} ${request.postData() ?? ""}`));

    await sees(shop.page, "No NFTs that can be raffled were found");
    await shop.page.getByRole("button", { name: "Get a free test NFT" }).click();
    await shop.page
      .getByRole("radio", { name: /LABx Test Art/ })
      .first()
      .waitFor({ state: "attached" });
    expect(shop.wallet.asks()).toEqual(["eth_sendTransaction"]);

    // The least the seller would take. Every number below follows from it.
    await shop.page.getByLabel("What's the least you'd accept?").fill("23.17");
    await sees(shop.page, "At least, once the minimum is met");
    const least = await shop.page.locator(".sell-side dd").first().innerText();
    expect(Number(least.replace(" USDC", ""))).toBeGreaterThanOrEqual(23.17);
    await shop.page.getByRole("button", { name: "List raffle" }).click();
    await sees(shop.page, "Your raffle is live.");
    expect(shop.wallet.asks()).toEqual(["eth_sendTransaction"]);
    const id = BigInt(new URL(shop.page.url()).pathname.split("/")[2]);
    const raffle = await at.chain.read(id);
    expect(raffle).toMatchObject({ phase: "open", seller: selling.address, nft: at.chain.art });
    expect(sellerShare(BigInt(raffle.minEntrants) * raffle.packages[0].price, 500)).toBeGreaterThanOrEqual(23_170_000n);
    // The price itself went nowhere: not to LABx, not to the chain, not into storage.
    expect(sent.length).toBeGreaterThan(3);
    // Addresses are left out, because a random one can have the same digits.
    expect(sent.filter(request => /23[.,]?17/.test(request.replace(/0x[0-9a-f]+/gi, "")))).toEqual([]);
    expect(await shop.page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("23.17");

    const winners = [];
    for (const who of [first, second]) {
      const visit = await open(who, `/raffle/${id}`);
      await agree(visit.page);
      await visit.page.getByRole("button", { name: /^Buy for/ }).click();
      await isIn(visit.page);
      expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
      expect(await at.chain.client.getTransactionCount({ address: who.address })).toBe(0);
      expect(await at.chain.client.getBalance({ address: who.address })).toBe(0n);
      winners.push(visit);
    }
    expect(await at.chain.read(id)).toMatchObject({ entrants: 2, totalEntries: 2n });

    // Far fewer than the minimum came, and the seller is happy with that.
    await sees(shop.page, "Go ahead with 2 entrants");
    await shop.page.getByRole("button", { name: "Go ahead with 2 entrants" }).click();
    await sees(shop.page, "Nothing left to do.");
    expect(shop.wallet.asks()).toEqual(["eth_sendTransaction"]);

    await at.chain.warp(8 * 86_400);
    expect(await at.site.runDraws()).toMatchObject({ result: "done", steps: 1 });
    await sees(winners[0].page, "Picking the winner");
    for (const { page } of winners) await expect.poll(() => page.locator("svg.drawing").count(), { timeout: 10_000 }).toBe(1);
    await at.chain.answer(1n);
    await at.site.runDraws();
    await sees(winners[1].page, "You won!");
    await sees(winners[1].page, "The NFT is in your wallet.");
    await sees(winners[0].page, "Not this time.");
    // Whoever stayed on the page sees the result, and no longer that they are in.
    for (const { page } of winners) {
      expect(await page.getByRole("heading", { name: "You're in." }).count()).toBe(0);
      expect(await page.locator("svg.drawing").count()).toBe(1);
    }
    await sees(shop.page, "It has been paid out.");
    const { tokenId } = await at.chain.read(id);
    expect(await at.chain.ownerOf(tokenId, at.chain.art)).toBe(second.address);
    expect(await at.chain.balance(selling.address)).toBe(sellerShare(2n * raffle.packages[0].price, 500));

    // Nobody was asked for anything after that, and no request ever told a wallet what to pay for gas.
    for (const { wallet, troubles, context } of [shop, ...winners]) {
      expect(wallet.asks()).toEqual([]);
      expect(troubles).toEqual([]);
      await context.close();
    }
  }, 90_000);

  it("gives everyone their money and the seller the NFT when too few people come", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other, { minEntrants: 5 });
    const [entrant, shop] = [await open(who, `/raffle/${id}`), await open(other, `/raffle/${id}`)];
    await agree(entrant.page);
    await entrant.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(entrant.page);
    await sees(shop.page, "everyone is refunded and you get your NFT back");
    await at.chain.warp(2 * 86_400);
    await at.site.runDraws();
    await at.site.runDraws();
    await sees(entrant.page, "Your money is back in your wallet.");
    await sees(shop.page, "Your NFT is back in your wallet.");
    expect(await at.chain.balance(who.address)).toBe(100n * USDC);
    expect(await at.chain.ownerOf((await at.chain.read(id)).tokenId, at.chain.art)).toBe(other.address);
    expect(entrant.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(shop.wallet.asks()).toEqual([]);
    await entrant.page.goto("/my");
    await sees(entrant.page, "Refunded");
    await entrant.context.close();
    await shop.context.close();
  }, 60_000);

  it("never says that money arrived when USDC refused to deliver it", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other, { minEntrants: 5 });
    const entrant = await open(who, `/raffle/${id}`);
    await agree(entrant.page);
    await entrant.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(entrant.page);
    await at.chain.block(who.address, true);
    await at.chain.warp(2 * 86_400);
    await at.site.runDraws();
    await at.site.runDraws();
    await sees(entrant.page, "5 USDC is waiting for you");
    await sees(entrant.page, "USDC that couldn't be sent to your wallet is waiting for you above.");
    expect(await entrant.page.getByText("Your money is back").count()).toBe(0);

    await at.chain.block(who.address, false);
    await at.chain.rpc("anvil_setBalance", [who.address, "0x8ac7230489e80000"]);
    entrant.wallet.asks();
    await entrant.page.getByRole("button", { name: "Send it to my wallet" }).click();
    await sees(entrant.page, "Your money is back in your wallet.");
    expect(entrant.wallet.asks()).toEqual(["eth_sendTransaction"]);
    expect(await at.chain.balance(who.address)).toBe(100n * USDC);
    await entrant.context.close();
  }, 60_000);
});
