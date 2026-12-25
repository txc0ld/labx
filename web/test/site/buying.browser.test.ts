import { describe, expect, it } from "vitest";
import { UNLIMITED } from "@/lib/raffle/raffle";
import { TERMS, testWallet, visitor } from "./harness";
import { agree, choose, isIn, runBrowser, sees, USDC, world } from "./people";

describe.runIf(runBrowser)("buying a package", () => {
  const { at, buyer, seller, listed, open } = world();

  it("keeps what someone has filled in while they connect a wallet", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const wallet = testWallet(at.chain, who);
    const { page, context } = await visitor(at.browser, at.site, wallet);
    await page.goto(`/raffle/${id}`);
    await choose(page, "Bronze");
    await page.getByRole("button", { name: "One more" }).click();
    await agree(page);
    await page.getByRole("button", { name: "Connect wallet to enter" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Test Wallet" }).click();
    await page.getByRole("button", { name: "Buy for 40 USDC" }).click({ timeout: 10_000 });
    await isIn(page);
    await sees(page, "10 Bonus Entries added.");
    expect(wallet.asks()).toEqual(["eth_requestAccounts", "eth_signTypedData_v4"]);
    expect(await at.chain.balance(who.address)).toBe(60n * USDC);
    // Every purchase needs its own yes to the rules.
    await page.getByRole("button", { name: "Buy more" }).click();
    expect(await page.getByRole("checkbox", { name: /18 or older/ }).isChecked()).toBe(false);
    await context.close();
  }, 60_000);

  it("charges once when the answer is lost, whatever the buyer does next", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    // LABx sends the purchase, and its answer never arrives.
    await visit.page.route("**/api/raffles/purchase", async route => {
      await route.fetch();
      await route.abort();
    });
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    // Nobody has to do anything, and nobody is told that something went wrong.
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1 });
    await visit.context.close();
  }, 60_000);

  it("carries on with the same purchase after a reload, without asking again", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await visit.page.route("**/api/raffles/purchase", route => route.abort());
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await sees(visit.page, "LABx can't be reached right now.");
    expect((await at.chain.read(id)).purchaseCount).toBe(0);
    await visit.page.unroute("**/api/raffles/purchase");
    await visit.page.reload();
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    // It is over: another reload does not bring it back.
    await visit.page.reload();
    await sees(visit.page, "You have 1 entry");
    expect(await visit.page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("labx.purchase")))).toEqual([]);
    await visit.context.close();
  }, 60_000);

  it("lets the buyer send the same purchase themselves when LABx cannot", async () => {
    const [who, other] = [await buyer(), await seller()];
    await at.chain.rpc("anvil_setBalance", [who.address, "0x8ac7230489e80000"]);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await visit.page.route("**/api/raffles/purchase", route =>
      route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: "LABx is out." }) })
    );
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await sees(visit.page, "LABx is out.");
    await visit.page.getByRole("button", { name: "Send it from my wallet" }).click();
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4", "eth_sendTransaction"]);
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await visit.context.close();
  }, 60_000);

  it("shows a purchase under way in a second tab instead of selling twice", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    const tab = await visit.context.newPage();
    await tab.goto(`/raffle/${id}`);
    await tab.getByRole("button", { name: "Buy for 5 USDC" }).waitFor();
    let release = () => {};
    const held = new Promise<void>(done => (release = done));
    await visit.context.route("**/api/raffles/purchase", async route => {
      await held;
      await route.continue();
    });
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await sees(tab, "Sending your purchase");
    release();
    await isIn(visit.page);
    await isIn(tab);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.read(id)).toMatchObject({ purchaseCount: 1, balance: 5n * USDC });
    await visit.context.close();
  }, 60_000);

  it.each([
    ["keeps nothing", "", []],
    ["has no room left when it counts", "labx.purchase", ["eth_signTypedData_v4"]]
  ])(
    "sends nothing from a browser that %s, because then it could be paid twice",
    async (_, refuses, asks) => {
      const [who, other] = [await buyer(), await seller()];
      const id = await listed(other);
      const visit = await open(who, `/raffle/${id}`);
      await agree(visit.page);
      await visit.page.evaluate(start => {
        const keep = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (key.startsWith(start)) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
          keep.call(this, key, value);
        };
      }, refuses);
      await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
      await sees(visit.page, /doesn't let LABx remember a purchase.*This one was not sent\./);
      expect(visit.wallet.asks()).toEqual(asks);
      expect((await at.chain.read(id)).purchaseCount).toBe(0);
      await visit.context.close();
    },
    60_000
  );

  it("carries on with the same purchase in a browser that stops storing in the middle of it", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    let sent = 0;
    // The first try gets lost on its way to LABx.
    await visit.page.route("**/api/raffles/purchase", route => (++sent === 1 ? route.abort() : route.continue()));
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await sees(visit.page, "LABx can't be reached right now.");
    await visit.page.evaluate(() => {
      const refuse = () => {
        throw new DOMException("Access is denied.", "SecurityError");
      };
      Object.assign(Storage.prototype, { getItem: refuse, setItem: refuse, removeItem: refuse });
    });
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await visit.context.close();
  }, 60_000);

  it("says what was sent when a payment in two steps cannot be remembered", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    await at.chain.rpc("anvil_setBalance", [who.address, "0x8ac7230489e80000"]);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    const release = visit.wallet.hold("eth_sendTransaction");
    await visit.page.getByRole("button", { name: "Pay in two steps instead" }).click();
    await sees(visit.page, "Step 1 of 2: allow the exact price in your wallet");
    await visit.page.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      };
    });
    release();
    // The first step went out. The purchase did not.
    await sees(visit.page, /This one was not sent\./);
    expect(await visit.page.getByText("Nothing was sent").count()).toBe(0);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4", "eth_sendTransaction"]);
    expect((await at.chain.read(id)).purchaseCount).toBe(0);
    await visit.context.close();
  }, 60_000);

  it("never leaves a buyer waiting for nothing, whatever breaks", async () => {
    const [who, other] = [await buyer(), await seller()];
    const visit = await open(who, `/raffle/${await listed(other)}`);
    await agree(visit.page);
    // Browsers can refuse this in a page that is only half alive.
    await visit.page.evaluate(
      () => (navigator.locks.request = () => Promise.reject(new DOMException("Not allowed.", "InvalidStateError")))
    );
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await sees(visit.page, "That didn't work. Look at your entries before you try again.");
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).waitFor();
    expect(visit.wallet.asks()).toEqual([]);
    await visit.context.close();
  }, 60_000);

  it("signs a payment by the chain's own clock, also on a page that was asleep", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const { page, context } = await open(who, `/raffle/${id}`);
    await page.route(`**/api/raffles/${id}`, async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/"now":(\d+)/, (_, now) => `"now":${Number(now) - 20 * 60}`);
      await route.fulfill({ response, body });
    });
    await page.waitForResponse(response => response.url().endsWith(`/api/raffles/${id}`));
    await agree(page);
    await page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(page);
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    // The page goes on asking every few seconds, also at the moment in which it is closed.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }, 60_000);

  it("goes back to where it was when the buyer says no", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.refuseNext("eth_signTypedData_v4");
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await sees(visit.page, "Cancelled in your wallet. Nothing was sent.");
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(visit.page);
    expect((await at.chain.read(id)).purchaseCount).toBe(1);
    await visit.context.close();
  }, 60_000);

  it("offers two steps to a wallet that cannot sign a payment", async () => {
    const [who, other] = [await buyer(), await seller()];
    await at.chain.rpc("anvil_setBalance", [who.address, "0x8ac7230489e80000"]);
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await choose(visit.page, "Bronze");
    await visit.page.getByRole("button", { name: "One more" }).click();
    await visit.page.getByRole("button", { name: "Buy for 40 USDC" }).click();
    await visit.page.getByRole("button", { name: "Pay in two steps instead" }).click();
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4", "eth_sendTransaction", "eth_sendTransaction"]);
    expect(await at.chain.balance(who.address)).toBe(60n * USDC);
    expect((await at.chain.read(id)).totalEntries).toBe(10n);
    // The first one used up exactly what it allowed, so the next one has to allow its own price.
    await visit.page.getByRole("button", { name: "Buy more" }).click();
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 40 USDC" }).click();
    await visit.page.getByRole("button", { name: "Pay in two steps instead" }).click();
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4", "eth_sendTransaction", "eth_sendTransaction"]);
    expect(await at.chain.balance(who.address)).toBe(20n * USDC);
    await visit.context.close();
  }, 60_000);

  it("moves the wallet to the right network first, once", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    visit.wallet.onNetwork(1);
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(visit.page);
    expect(visit.wallet.asks()).toEqual(["wallet_switchEthereumChain", "eth_signTypedData_v4"]);
    await visit.context.close();
  }, 60_000);

  it("says what is missing before it asks for anything", async () => {
    const [who, other] = [await buyer(3n * USDC), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    await sees(visit.page, "You have 3 USDC and need 5.");
    expect(await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).isDisabled()).toBe(true);
    await at.chain.mintUsdc(who.address, 2n * USDC);
    await visit.page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled, null, {
      timeout: 20_000
    });
    // Without agreeing to the rules nothing happens either.
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    expect(visit.wallet.asks()).toEqual([]);
    await visit.context.close();
  }, 60_000);

  it("keeps the last Entry packages for new entrants", async () => {
    const [who, newcomer, late, other] = [await buyer(), await buyer(), await buyer(), await seller()];
    const packages = [
      { price: 5n * USDC, entries: 1, supply: 3 },
      { price: 20n * USDC, entries: 5, supply: 4 }
    ];
    const id = await listed(other, { minEntrants: 3, packages });
    const enter = async (account: typeof who) => {
      await at.chain.rpc("anvil_setBalance", [account.address, "0x8ac7230489e80000"]);
      await at.chain.approve(account, 5n * USDC);
      await at.chain.call(account, "buy", [id, 0n, 1, TERMS]);
    };
    await enter(who);
    const again = await open(who, `/raffle/${id}`);
    await sees(again.page, "The last 2 are kept for new entrants");
    expect(await again.page.getByRole("radio", { name: /Entry/ }).isDisabled()).toBe(true);
    expect(await again.page.getByRole("radio", { name: /Bronze/ }).isDisabled()).toBe(false);
    const fresh = await open(newcomer, `/raffle/${id}`);
    expect(await fresh.page.getByRole("radio", { name: /Entry/ }).isDisabled()).toBe(false);
    // Whichever account the wallet turns to, the page starts from what that one can buy.
    await again.wallet.switchTo(newcomer);
    await again.page.getByRole("button", { name: "Buy for 5 USDC" }).waitFor({ timeout: 10_000 });
    await enter(late);
    await again.wallet.switchTo(late);
    await again.page.getByRole("button", { name: "Buy for 20 USDC" }).waitFor({ timeout: 10_000 });
    await again.context.close();
    await fresh.context.close();
  }, 60_000);

  it("keeps to the package that someone has clicked, also when it was the one proposed", async () => {
    const [who, fast, other] = [await buyer(), await seller(), await seller()];
    const packages = [
      { price: 5n * USDC, entries: 1, supply: 1 },
      { price: 20n * USDC, entries: 5, supply: 4 }
    ];
    const id = await listed(other, { minEntrants: 1, packages });
    const visit = await open(who, `/raffle/${id}`);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).waitFor();
    await choose(visit.page, "Entry");
    await at.chain.mintUsdc(fast.address, 5n * USDC);
    await at.chain.approve(fast, 5n * USDC);
    await at.chain.call(fast, "buy", [id, 0n, 1, TERMS]);
    await sees(visit.page, "That package is gone. Choose another one.");
    await visit.context.close();
  }, 60_000);

  it("never promises a better chance than there is, whichever answer is older", async () => {
    const [who, first, second, other] = [await buyer(), await seller(), await seller(), await seller()];
    const id = await listed(other, { minEntrants: 1, packages: [{ price: 5n * USDC, entries: 1, supply: UNLIMITED }] });
    const enter = async (account: typeof first) => {
      await at.chain.mintUsdc(account.address, 5n * USDC);
      await at.chain.approve(account, 5n * USDC);
      await at.chain.call(account, "buy", [id, 0n, 1, TERMS]);
    };
    await enter(first);
    const { page, context, wallet } = await open(who, `/raffle/${id}`);
    const keep = async (path: string) => {
      const body = await (await page.request.get(path)).text();
      await page.route(`**${path}`, route => route.fulfill({ contentType: "application/json", body }));
    };
    // The list stays without the second one's entry, and later the raffle stays without this buyer's.
    await keep(`/api/raffles/${id}/purchases`);
    await enter(second);
    await sees(page, "2 entrants");
    await sees(page, "You'd have 1 of the 3 entries so far. Your chance gets smaller as more entries come in.");
    await keep(`/api/raffles/${id}`);
    await agree(page);
    await page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(page);
    await page.getByRole("button", { name: "Buy more" }).click();
    await sees(page, /^Your chance gets smaller as more entries come in\.$/);
    // Nor to that visitor's other account. The page has seen the purchase, whoever looks at it now.
    const next = await buyer();
    await wallet.switchTo(next);
    await page.getByRole("banner").getByLabel(`Wallet ${next.address}`).waitFor();
    await sees(page, /^Your chance gets smaller as more entries come in\.$/);
    await page.unrouteAll();
    await page.reload();
    await sees(page, "You'd have 1 of the 4 entries so far.");
    await context.close();
  }, 60_000);

  it("says in one line what the chance is at least when every package has a limit, with what the buyer has already", async () => {
    const [who, other] = [await buyer(), await seller()];
    const packages = [
      { price: 5n * USDC, entries: 1, supply: 5 },
      { price: 20n * USDC, entries: 5, supply: 1 }
    ];
    const { page, context } = await open(who, `/raffle/${await listed(other, { minEntrants: 1, packages })}`);
    await sees(page, /^At least a 1\sin\s10 chance to win\.$/);
    await choose(page, "Bronze");
    await sees(page, /^At least a 1\sin\s2 chance to win\.$/);
    await agree(page);
    await page.getByRole("button", { name: "Buy for 20 USDC" }).click();
    await isIn(page);
    await page.getByRole("button", { name: "Buy more" }).click();
    // From here on the page knows that they are the one entrant the raffle needs, so no Entry is kept for others.
    await sees(page, "Sold out");
    // Six of ten, and then all of them.
    await choose(page, "Entry");
    await sees(page, /^At least a 1\sin\s2 chance to win\.$/);
    await page.getByRole("slider", { name: "How many" }).press("End");
    await sees(page, /^Every entry would be yours\.$/);
    await context.close();
  }, 60_000);

  it("shows a pause before anyone signs anything", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    const visit = await open(who, `/raffle/${id}`);
    // This wallet has to pay the network for a purchase, so it is no longer offered one that would be refused.
    visit.wallet.failAlways("eth_signTypedData_v4", { code: -32601, message: "Method not supported" });
    await agree(visit.page);
    await visit.page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    const twoSteps = visit.page.getByRole("button", { name: "Pay in two steps instead" });
    await twoSteps.waitFor();
    expect(visit.wallet.asks()).toEqual(["eth_signTypedData_v4"]);
    await at.chain.call(at.chain.owner, "setPaused", [true]);
    await sees(visit.page, "LABx has paused purchases for now.");
    expect(await twoSteps.count()).toBe(0);
    expect(await visit.page.getByRole("button", { name: "Purchases are paused" }).isDisabled()).toBe(true);
    await visit.page.goto("/sell");
    await sees(visit.page, "LABx has paused new raffles for now.");
    expect(await visit.page.getByRole("button", { name: "Listing is paused" }).isDisabled()).toBe(true);
    await visit.page.goto("/");
    await sees(visit.page, "LABx has paused buying and listing for now.");
    expect(visit.wallet.asks()).toEqual([]);
    await at.chain.call(at.chain.owner, "setPaused", [false]);
    await visit.context.close();
  }, 60_000);
});
