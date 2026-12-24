import { describe, expect, it } from "vitest";
import { connect, TERMS, testWallet, visitor } from "./harness";
import { MOST_AT_ONCE } from "@/components/raffle/BuyPanel";
import { UNLIMITED } from "@/lib/raffle/raffle";
import { agree, choose, chooseNft, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("the seller's page", () => {
  const { at, buyer, seller, listed, open } = world();

  it("warns when they could bring in less than the seller wants, and repairs them", async () => {
    const who = await seller();
    await at.chain.mintArt(who);
    const { page, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("1,000");
    expect(await page.getByLabel("Minimum entrants").inputValue()).toBe("55");
    await sees(page, "1,045 USDC");
    await page.getByLabel("Minimum entrants").fill("50");
    // The seller's own number stays, whatever they would accept now.
    await page.getByLabel("What's the least you'd accept?").fill("900");
    expect(await page.getByLabel("Minimum entrants").inputValue()).toBe("50");
    await page.getByLabel("What's the least you'd accept?").fill("1,000");
    await sees(page, "That's less than the 1,000 USDC you want.");
    await page.getByRole("button", { name: "Ask for 53 entrants" }).click();
    await sees(page, "1,007 USDC");
    expect(await page.getByLabel("Minimum entrants").inputValue()).toBe("53");
    await page.getByRole("checkbox", { name: /Unlimited/ }).uncheck();
    await page.getByRole("group", { name: "Entry package" }).getByLabel("How many").fill("20");
    await sees(page, "Offer at least 53 Entry packages, one for each entrant you need.");
    expect(await page.getByRole("button", { name: "List raffle" }).isDisabled()).toBe(true);
    await page.getByRole("button", { name: "Use our suggestion" }).click();
    await sees(page, "1,045 USDC");
    await page.getByRole("button", { name: "Add Platinum" }).click();
    await page.getByRole("group", { name: "Platinum package" }).waitFor();
    await page.getByRole("button", { name: "Remove Platinum" }).click();
    await page.getByRole("group", { name: "Platinum package" }).waitFor({ state: "detached" });
    await context.close();
  }, 60_000);

  it("sells without a limit unless the seller sets one, and tells buyers what that means", async () => {
    const [who, fan] = [await seller(), await buyer(10_000n * USDC)];
    await at.chain.mintArt(who);
    const { page, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("1000");
    const unlimited = page.getByRole("checkbox", { name: /Unlimited/ });
    expect(await unlimited.isChecked()).toBe(true);
    expect(await page.getByLabel("How many").count()).toBe(0);
    await sees(page, "No limit");
    // A limit starts from numbers that fit the minimum, and the seller's price still holds.
    await unlimited.uncheck();
    expect(Number(await page.getByRole("group", { name: "Entry package" }).getByLabel("How many").inputValue())).toBeGreaterThan(0);
    await sees(page, "If everything sells");
    await sees(page, "1,045 USDC");
    await unlimited.check();
    await page.getByRole("button", { name: "List raffle" }).click();
    await sees(page, "Your raffle is live.");
    await sees(page, "Packages sold");
    const id = BigInt(new URL(page.url()).pathname.split("/")[2]);
    const listed = await at.chain.read(id);
    expect(listed.packages.every(({ supply }) => supply === UNLIMITED)).toBe(true);
    await context.close();

    const visit = await open(fan, `/raffle/${id}`);
    const said = await visit.page.locator("main").innerText();
    expect(said).toContain("There's no limit on entries, so it gets smaller as more are sold.");
    expect(said).not.toMatch(/sells out|every package sells|\d left/);
    expect(said).toContain("4 entries, pay for 3");
    // Far more than anyone needs at once is still one purchase, and after it they can go on.
    await visit.page.getByRole("slider", { name: "How many" }).fill(String(MOST_AT_ONCE));
    await sees(visit.page, "That's the most at once.");
    expect(await visit.page.getByRole("button", { name: "One more" }).isDisabled()).toBe(true);
    await agree(visit.page);
    await visit.page.getByRole("button", { name: /^Buy for/ }).click();
    await isIn(visit.page);
    expect((await at.chain.read(id)).packages[0].sold).toBe(MOST_AT_ONCE);
    await visit.page.getByRole("button", { name: "Buy more" }).click();
    await visit.page.getByRole("button", { name: /^Buy for/ }).waitFor();
    await visit.context.close();
  }, 60_000);

  it("limits only the packages that the seller gives a number", async () => {
    const [who, fan] = [await seller(), await buyer(10_000n * USDC)];
    await at.chain.mintArt(who);
    const { page, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("1000");
    await page.getByRole("checkbox", { name: /Unlimited/ }).uncheck();
    const howMany = (tier: string) => page.getByRole("group", { name: `${tier} package` }).getByLabel("How many");
    await sees(page, "If everything sells");
    await sees(page, "It ends sooner if everything sells.");
    for (const tier of ["Bronze", "Silver"]) await howMany(tier).fill("");
    // A space, as a phone's keyboard can leave behind, is nothing typed.
    await howMany("Entry").fill(" ");
    await howMany("Gold").fill("1");
    // Nothing typed is no limit, and then it cannot sell out.
    await sees(page, "No limit");
    expect(await page.getByText("everything sells").count()).toBe(0);
    // More people needed does not put a limit where there was none.
    await page.getByLabel("Minimum entrants").fill("2");
    await page.getByRole("button", { name: "Ask for 53 entrants" }).click();
    expect(await howMany("Entry").inputValue()).toBe("");
    await howMany("Gold").fill("0");
    await sees(page, "Set how many Gold packages are for sale.");
    await howMany("Gold").fill("1");
    await page.getByRole("button", { name: "List raffle" }).click();
    await sees(page, "Your raffle is live.");
    const id = BigInt(new URL(page.url()).pathname.split("/")[2]);
    const { minEntrants, packages } = await at.chain.read(id);
    expect([minEntrants, ...packages.map(({ supply }) => supply)]).toEqual([53, UNLIMITED, UNLIMITED, UNLIMITED, 1]);
    await context.close();

    const visit = await open(fan, `/raffle/${id}`);
    const card = (tier: string) => visit.page.locator("label.pack", { hasText: tier });
    expect(await card("Gold").innerText()).toContain("1 left");
    expect(await card("Entry").innerText()).not.toMatch(/left|Sold out/);
    await sees(visit.page, "There's no limit on entries, so it gets smaller as more are sold.");
    await choose(visit.page, "Gold");
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 200 USDC" }).click();
    await isIn(visit.page);
    await visit.page.getByRole("button", { name: "Buy more" }).click();
    await card("Gold").getByText("Sold out").waitFor();
    expect(await visit.page.locator("main").innerText()).not.toMatch(/sells out|every package sells/);
    await choose(visit.page, "Silver");
    await visit.page.getByRole("button", { name: "Buy for 100 USDC" }).waitFor();
    await visit.context.close();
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

  it("goes by the link that stands in the field now, whichever is answered first", async () => {
    const who = await seller();
    const links: string[] = [];
    for (const _ of [1, 2]) {
      await at.chain.mintArt(who);
      links.push(`https://opensea.io/item/ethereum/${at.chain.art}/${await at.chain.artCount()}`);
    }
    const { page, context } = await open(who, "/sell");
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    let asked = 0;
    await page.route("**/api/raffles/check", async route => {
      if (++asked === 1) await held;
      await route.continue();
    });
    const link = page.getByLabel(/paste a link/i);
    const chosen = page.locator(".panel strong", { hasText: `LABx Test Art #${links[1].split("/").at(-1)}` });
    await link.fill(links[0]);
    await sees(page, "Checking it with a trusted source");
    await link.fill(links[1]);
    await chosen.waitFor();
    const answered = page.waitForResponse("**/api/raffles/check");
    release();
    await answered;
    await page.waitForTimeout(500);
    expect(await chosen.isVisible()).toBe(true);
    await context.close();
  }, 60_000);

  it("names the next thing that is missing, and knows whose NFT was chosen", async () => {
    const [who, other] = [await seller(), await seller()];
    for (const person of [who, other]) await at.chain.mintArt(person);
    const wallet = testWallet(at.chain, who);
    const { page, context } = await visitor(at.browser, at.site, wallet);
    const main = (name: string) => page.locator(".sell-side").getByRole("button", { name, exact: true });
    await page.goto("/sell");
    await main("Connect your wallet first").waitFor();
    await connect(page);
    await main("Choose your NFT first").waitFor();
    await chooseNft(page);
    await main("Set your price first").waitFor();
    expect(await main("Set your price first").isDisabled()).toBe(true);
    await page.getByLabel("What's the least you'd accept?").fill("100");
    expect(await main("List raffle").isEnabled()).toBe(true);
    // Each account keeps what it has chosen itself.
    await wallet.switchTo(other);
    await main("Choose your NFT first").waitFor();
    await chooseNft(page);
    await main("List raffle").waitFor();
    await wallet.switchTo(who);
    await main("List raffle").waitFor();
    await context.close();
  }, 60_000);

  it("keeps what one account chose apart from an answer that comes late for another", async () => {
    const [first, second] = [await seller(), await seller()];
    await at.chain.mintArt(first);
    const theirs = await at.chain.artCount();
    await at.chain.mintArt(second);
    const { page, wallet, context } = await open(first, "/sell");
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await page.route("**/api/raffles/check", async route => {
      await held;
      await route.continue();
    });
    await page.getByLabel(/paste a link/i).fill(`https://opensea.io/item/ethereum/${at.chain.art}/${theirs}`);
    await sees(page, "Checking it with a trusted source");
    await wallet.switchTo(second);
    await chooseNft(page);
    const main = page.locator(".sell-side .go");
    expect(await main.innerText()).toBe("Set your price first");
    const answered = page.waitForResponse("**/api/raffles/check");
    release();
    await answered;
    await page.waitForTimeout(500);
    expect(await main.innerText()).toBe("Set your price first");
    await context.close();
  }, 60_000);

  it("does not take an answer from before for what the seller has chosen since", async () => {
    const [who, other] = [await seller(), await seller()];
    const names: string[] = [];
    for (const _ of [1, 2]) {
      await at.chain.mintArt(who);
      names.push((await at.chain.artCount()).toString());
    }
    const { page, wallet, context } = await open(who, "/sell");
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await page.route("**/api/raffles/check", async route => {
      await held;
      await route.continue();
    });
    await page.getByLabel(/paste a link/i).fill(`https://opensea.io/item/ethereum/${at.chain.art}/${names[0]}`);
    await sees(page, "Checking it with a trusted source");
    await wallet.switchTo(other);
    await sees(page, "No NFTs that can be raffled were found in this wallet.");
    await wallet.switchTo(who);
    await page.locator("label.nft", { hasText: `#${names[1]}` }).click();
    const chosen = page.locator(".panel strong", { hasText: `LABx Test Art #${names[1]}` });
    await chosen.waitFor();
    const answered = page.waitForResponse("**/api/raffles/check");
    release();
    await answered;
    await page.waitForTimeout(500);
    expect(await chosen.isVisible()).toBe(true);
    await context.close();
  }, 60_000);

  it("leaves the end date alone once the seller has seen it", async () => {
    const { page, context } = await open(await seller(), "/sell");
    await page.getByLabel("What's the least you'd accept?").fill("100");
    const date = page.getByLabel("End date and time");
    // It is there as soon as the chain's time is known.
    await expect.poll(() => date.inputValue()).toMatch(/^2\d{3}-.*:00$/);
    const seen = await date.inputValue();
    // The page reads the chain's time again whenever someone comes back to it.
    const later = async () => {
      await at.chain.warp(3600);
      await page.waitForTimeout(4_500);
      const read = page.waitForResponse("**/api/raffles");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await read;
      await page.waitForTimeout(200);
    };
    await later();
    expect(await date.inputValue()).toBe(seen);
    await date.fill("");
    await later();
    expect(await date.inputValue()).toBe("");
    await sees(page, "Choose an end date in the future.");
    await context.close();
  }, 60_000);

  it.each([
    ["pressed twice", false],
    ["pressed again after a second thought", true]
  ])(
    "connects a wallet that was %s, however late the yes comes",
    async (_, leaves) => {
      const who = await buyer();
      const wallet = testWallet(at.chain, who);
      const { page, context } = await visitor(at.browser, at.site, wallet);
      await page.goto("/");
      const release = wallet.hold("eth_requestAccounts");
      const open = () => page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
      const press = () => page.getByRole("dialog").getByRole("button", { name: "Test Wallet" }).click();
      await open();
      await press();
      await sees(page, "Open Test Wallet to confirm");
      if (leaves) {
        await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
        await open();
      }
      await press();
      await sees(page, "Your wallet is already waiting for your answer. Open it to confirm.");
      release();
      await page.getByText(`${who.address.slice(0, 6)}…${who.address.slice(-4)}`).waitFor();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await context.close();
    },
    60_000
  );

  it("says why a wallet was not connected, in words of LABx's own", async () => {
    const wallet = testWallet(at.chain, await buyer());
    const { page, context } = await visitor(at.browser, at.site, wallet);
    await page.goto("/");
    await page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
    const ask = () => page.getByRole("dialog").getByRole("button", { name: "Test Wallet" }).click();
    wallet.refuseNext("eth_requestAccounts");
    await ask();
    await sees(page, "Cancelled. Nothing was shared.");
    wallet.failAlways("eth_requestAccounts", { code: -32002, message: "Request of type 'wallet_requestPermissions' already pending" });
    await ask();
    await sees(page, "Your wallet is already waiting for your answer.");
    wallet.failAlways("eth_requestAccounts", { code: -32603, message: "Cannot read properties of undefined" });
    await ask();
    await sees(page, "That didn't work. Try again.");
    // The next visit to the window starts afresh.
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
    expect(await page.getByRole("dialog").getByRole("alert").count()).toBe(0);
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
    await sees(page, "Your wallet's answer didn't arrive. Look under My raffles in a minute to see whether it was listed.");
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

  it("keeps the wallet that was connected while it still looked for an old one", async () => {
    const who = await buyer();
    const { page, context } = await visitor(at.browser, at.site, testWallet(at.chain, who));
    await context.addInitScript(() => localStorage.setItem("labx.wallet", "gone.wallet"));
    await page.goto("/");
    await connect(page);
    // It looks for two seconds, because wallets can load later than the page.
    await page.waitForTimeout(2_500);
    await page.getByText(`${who.address.slice(0, 6)}…${who.address.slice(-4)}`).waitFor({ timeout: 1_000 });
    await context.close();
  }, 60_000);

  it("lists exactly the numbers on the page, which stay put while it is listing", async () => {
    const who = await seller();
    await at.chain.mintArt(who);
    const { page, wallet, context } = await open(who, "/sell");
    await chooseNft(page);
    await page.getByLabel("What's the least you'd accept?").fill("1000");
    await page.getByRole("checkbox", { name: /Unlimited/ }).uncheck();
    await page.getByLabel("Minimum entrants").fill("50");
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await page.route("**/api/raffles/permit", async route => {
      await held;
      await route.continue();
    });
    // Everything that the main button says until the raffle's own page takes its place.
    await page.evaluate(() => {
      const said: string[] = ((window as unknown as { said: string[] }).said = []);
      const main = document.querySelector(".sell-side .go")!;
      new MutationObserver(() => said.push(main.textContent!)).observe(main, { childList: true, characterData: true, subtree: true });
    });
    await page.getByRole("button", { name: "List raffle" }).click();
    await sees(page, "Checking your NFT");
    expect(await page.getByRole("button", { name: "Ask for 53 entrants" }).isDisabled()).toBe(true);
    expect(await page.getByLabel("Minimum entrants").isDisabled()).toBe(true);
    release();
    await sees(page, "Your raffle is live.");
    const said = await page.evaluate(() => (window as unknown as { said: string[] }).said);
    expect([...new Set(said)]).toEqual(["Checking your NFT", "Confirm in your wallet", "Listing your raffle"]);
    const id = BigInt(new URL(page.url()).pathname.split("/")[2]);
    expect(await at.chain.read(id)).toMatchObject({ minEntrants: 50, packages: [{ price: 20n * USDC, supply: 70 }, {}, {}, {}] });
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
