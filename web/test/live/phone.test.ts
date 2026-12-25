import { build } from "vite";
import { describe, expect, it } from "vitest";
import { visitor } from "../site/harness";
import { agree, isIn, USDC, world } from "../site/people";

const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;

/** What a phone runs, as one script for a page. */
async function phoneScript(): Promise<string> {
  const built = await build({
    configFile: false,
    logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
    build: { write: false, lib: { entry: "test/live/phone.ts", formats: ["iife"], name: "phoneSide" } }
  });
  const [{ output }] = [built].flat() as { output: { code: string }[] }[];
  return output[0].code;
}

/**
 * Over the real WalletConnect, with the raffle on a chain of its own. The site has to be built with the project's number, which
 * `./check phone` does.
 */
describe.runIf(process.env.RUN_PHONE === "1")("a wallet on a phone", () => {
  const { at, buyer, seller, listed } = world();

  it("reads the code, signs one payment, and is still there after a reload", async () => {
    const [who, other] = [await buyer(), await seller()];
    const id = await listed(other);
    // WalletConnect takes this name without being told about it.
    const url = at.site.url.replace("127.0.0.1", "localhost");
    const { page, context } = await visitor(at.browser, { url });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/raffle/${id}`);
    await page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /Wallet on a phone/ })
      .click();
    const copy = page.getByText("Copy link").first();
    await copy.waitFor({ timeout: 40_000 });
    const code = async () => {
      await copy.click();
      return page.evaluate(() => navigator.clipboard.readText());
    };
    await expect.poll(code, { timeout: 20_000, interval: 1000 }).toMatch(/^wc:/);

    const asked: string[] = [];
    const phone = await at.browser.newPage({ baseURL: url });
    await phone.exposeFunction("__asked", (method: string) => void asked.push(method));
    await phone.exposeFunction("__sign", (typed: string) => {
      const { domain, types, primaryType, message } = JSON.parse(typed);
      const { EIP712Domain: _, ...rest } = types;
      return who.signTypedData({ domain, types: rest, primaryType, message });
    });
    await phone.goto("/about");
    await phone.addScriptTag({ content: await phoneScript() });
    type Side = { phoneSide: { phone: (code: string, project: string, address: string) => Promise<void> } };
    const pair = ([uri, project, address]: string[]) => (window as unknown as Side).phoneSide.phone(uri, project, address);
    await phone.evaluate(pair, [await code(), projectId!, who.address]);

    const connected = page.getByRole("banner").getByLabel(`Wallet ${who.address}`);
    await connected.waitFor({ timeout: 40_000 });
    await agree(page);
    await page.getByRole("button", { name: "Buy for 5 USDC" }).click();
    await isIn(page);
    expect(asked).toEqual(["eth_signTypedData_v4"]);
    expect(await at.chain.balance(who.address)).toBe(95n * USDC);
    await page.reload();
    await connected.waitFor({ timeout: 40_000 });
    await context.close();
  }, 180_000);
});
