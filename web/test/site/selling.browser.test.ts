import { describe, expect, it } from "vitest";
import { TERMS, testWallet, visitor } from "./harness";
import { chooseNft, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("the seller's page", () => {
  const { at, buyer, seller, listed, open } = world();

  it("warns when they could bring in less than the seller wants, and repairs them", async () => {
    const who = await seller();
    await at.chain.mintArt(who);
    const { page, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("1,000");
    expect(await page.getByLabel("Minimum entrants").inputValue()).toBe("110");
    await sees(page, "1,045 USDC");
    await page.getByLabel("Minimum entrants").fill("50");
    await sees(page, "That's less than the 1,000 USDC you want.");
    await page.getByRole("button", { name: "Ask for 106 entrants" }).click();
    await sees(page, "1,007 USDC");
    expect(await page.getByLabel("Minimum entrants").inputValue()).toBe("106");
    await page.getByRole("group", { name: "Entry package" }).getByLabel("How many").fill("20");
    await sees(page, "Offer at least 106 Entry packages, one for each entrant you need.");
    expect(await page.getByRole("button", { name: "List raffle" }).isDisabled()).toBe(true);
    await page.getByRole("button", { name: "Use our suggestion" }).click();
    await sees(page, "1,045 USDC");
    await page.getByRole("button", { name: "Add Gold" }).click();
    await page.getByRole("group", { name: "Gold package" }).waitFor();
    await page.getByRole("button", { name: "Remove Gold" }).click();
    await page.getByRole("group", { name: "Gold package" }).waitFor({ state: "detached" });
    await context.close();
  }, 60_000);

  it("checks a pasted link at once, and says why an NFT cannot be raffled", async () => {
    const [who, other] = [await seller(), await seller()];
    await at.chain.mintArt(other);
    const theirs = await at.chain.artCount();
    await at.chain.mintArt(who);
    const mine = await at.chain.artCount();
    const { page, context } = await open(who, "/sell");
    const link = page.getByLabel(/paste a link/i);
    await link.fill(`https://opensea.io/item/ethereum/${at.chain.art}/${theirs}`);
    await sees(page, "The connected wallet doesn't own that NFT.");
    await link.fill("https://example.com/nothing");
    await sees(page, "Paste the link to one NFT");
    await link.fill(`https://etherscan.io/nft/${at.chain.art}/${mine}`);
    await page.getByText(`LABx Test Art #${mine}`).first().waitFor();
    await sees(page, "Verified by LABx");
    await context.close();
  }, 60_000);

  it("leaves the NFT where it is when the seller says no", async () => {
    const who = await seller();
    await at.chain.mintArt(who);
    const mine = await at.chain.artCount();
    const { page, wallet, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("100");
    wallet.refuseNext("eth_sendTransaction");
    await page.getByRole("button", { name: "List raffle" }).click();
    await sees(page, "Cancelled in your wallet. Your NFT didn't move.");
    expect(await at.chain.ownerOf(mine, at.chain.art)).toBe(who.address);
    await context.close();
  }, 60_000);

  it("does not say that the NFT stayed when the wallet lost its answer", async () => {
    const who = await seller();
    await at.chain.mintArt(who);
    const mine = await at.chain.artCount();
    const { page, wallet, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("100");
    wallet.loseNextAnswer({ code: -32000, message: "Request reset" });
    await page.getByRole("button", { name: "List raffle" }).click();
    await sees(page, "Your wallet's answer didn't arrive. If you confirmed it there, your raffle shows up under My raffles.");
    expect(wallet.asks()).toEqual(["eth_sendTransaction"]);
    expect(await at.chain.ownerOf(mine, at.chain.art)).toBe(at.chain.deployment.raffle);
    await context.close();
  }, 60_000);

  it("never tells a wallet how much gas or which fee to use", async () => {
    const who = await seller();
    const id = await listed(who, { minEntrants: 1, endsAt: null });
    const { wallet, page, context } = await open(who, `/raffle/${id}`);
    await page.getByRole("button", { name: "Cancel raffle" }).click();
    await sees(page, "Called off");
    const [request] = wallet.requests.filter(({ method }) => method === "eth_sendTransaction");
    expect(Object.keys(request.params[0] as object).sort()).toEqual(["data", "from", "to"]);
    await context.close();
  }, 60_000);

  it("shows everyone's entries, and how the winner follows from Chainlink's number", async () => {
    const [who, other] = [await buyer(), await seller()];
    const [alice, bob] = [at.chain.people.alice, at.chain.people.bob];
    const id = await listed(other, { endsAt: null });
    for (const [person, packageId] of [
      [alice, 1n],
      [bob, 0n]
    ] as const) {
      await at.chain.mintUsdc(person.address, 20n * USDC);
      await at.chain.approve(person, 20n * USDC);
      await at.chain.call(person, "buy", [id, packageId, 1, TERMS]);
    }
    const visit = await open(who, `/raffle/${id}`);
    await visit.page.getByText("Check this raffle").click();
    await sees(visit.page, "Everything adds up: 2 purchases, 2 entrants, 6 entries, 25 USDC.");
    await sees(visit.page, "Entries 1 to 5");
    await sees(visit.page, "Entry 6");
    await at.chain.call(other, "goAhead", [id]);
    await at.site.runDraws();
    await at.chain.answer(6_000_000_005n);
    await at.site.runDraws();
    await sees(visit.page, "Chainlink's number was 6000000005. Divided by the 6 entries, it leaves 5. Counting from one, that is entry 6");
    await sees(visit.page, "Entry 6 won");
    await visit.context.close();
  }, 60_000);

  it("remembers a wallet without asking it anything, and forgets it on request", async () => {
    const who = await buyer();
    const { page, wallet, context } = await open(who, "/");
    const short = `${who.address.slice(0, 6)}…${who.address.slice(-4)}`;
    await page.reload();
    await page.getByText(short).waitFor();
    expect(wallet.asks()).toEqual([]);
    await page.getByText(short).click();
    await page.getByRole("button", { name: "Disconnect" }).click();
    await page.getByRole("button", { name: "Connect wallet" }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "Connect wallet" }).waitFor();
    expect(wallet.asks()).toEqual([]);
    await context.close();
  }, 60_000);

  it("lists exactly the numbers on the page, which stay put while it is listing", async () => {
    const who = await seller();
    await at.chain.mintArt(who);
    const { page, wallet, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("1000");
    await page.getByLabel("Minimum entrants").fill("50");
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await page.route("**/api/raffles/permit", async route => {
      await held;
      await route.continue();
    });
    await page.getByRole("button", { name: "List raffle" }).click();
    await sees(page, "Checking your NFT");
    expect(await page.getByRole("button", { name: "Ask for 106 entrants" }).isDisabled()).toBe(true);
    expect(await page.getByLabel("Minimum entrants").isDisabled()).toBe(true);
    release();
    await sees(page, "Your raffle is live.");
    const id = BigInt(new URL(page.url()).pathname.split("/")[2]);
    expect(await at.chain.read(id)).toMatchObject({ minEntrants: 50, packages: [{ price: 10n * USDC, supply: 140 }, {}, {}] });
    expect(wallet.asks()).toEqual(["eth_sendTransaction"]);
    await context.close();
  }, 60_000);

  it("uses the wallet that was chosen last, however late the first one answers", async () => {
    const [slow, quick] = [await buyer(), await buyer()];
    const [first, second] = [testWallet(at.chain, slow, "Slow Wallet"), testWallet(at.chain, quick, "Quick Wallet")];
    const { page, context } = await visitor(at.browser, at.site, first);
    await second.install(context);
    await page.goto("/");
    const release = first.hold("eth_requestAccounts");
    await page.getByRole("button", { name: "Connect wallet" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Slow Wallet" }).click();
    await sees(page, "Open Slow Wallet to confirm");
    await page.getByRole("dialog").getByRole("button", { name: "Quick Wallet" }).click();
    const shown = `${quick.address.slice(0, 6)}…${quick.address.slice(-4)}`;
    await sees(page, shown);
    release();
    await page.waitForTimeout(500);
    expect(await page.getByRole("banner").locator("summary").innerText()).toBe(shown);
    await context.close();
  }, 60_000);
});
