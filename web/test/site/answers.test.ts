import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const [FIRST, SECOND] = ["0x00000000000000000000000000000000000000A1", "0x00000000000000000000000000000000000000b2"];

/** A wallet whose answers come when the test says so. */
function slowWallet() {
  const open: { method: string; answer: (accounts: string[]) => void }[] = [];
  const listeners: Record<string, ((accounts: string[]) => void)[]> = {};
  return {
    provider: {
      request: ({ method }: { method: string }) => new Promise(done => open.push({ method, answer: done })),
      on: (event: string, listener: (accounts: string[]) => void) => void (listeners[event] ??= []).push(listener),
      removeListener: (event: string, listener: (accounts: string[]) => void) =>
        void (listeners[event] = (listeners[event] ?? []).filter(other => other !== listener))
    },
    open,
    switchTo: (accounts: string[]) => listeners.accountsChanged?.forEach(listener => listener(accounts))
  };
}

describe("a wallet that answers late", () => {
  let wallet: ReturnType<typeof slowWallet>;
  let page: typeof import("@/lib/wallet/wallet");
  const who = () => page.getWallet().address?.toLowerCase() ?? null;
  const settled = () => new Promise(done => setTimeout(done, 0));

  beforeEach(async () => {
    wallet = slowWallet();
    const stored = new Map([["labx.wallet", "browser"]]);
    vi.stubGlobal("window", { ethereum: wallet.provider, addEventListener: () => {}, dispatchEvent: () => true });
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key)
    });
    vi.resetModules();
    page = await import("@/lib/wallet/wallet");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is connected by its first yes, whichever question that answers", async () => {
    const [one, two] = [page.connectBrowserWallet("browser"), page.connectBrowserWallet("browser")];
    wallet.open[0].answer([FIRST]);
    expect(await one).toBe(true);
    expect(who()).toBe(FIRST.toLowerCase());
    wallet.open[1].answer([FIRST]);
    expect(await two).toBe(false);
  });

  it("does not go back to an old account, or come back after it has left", async () => {
    const [one, two] = [page.connectBrowserWallet("browser"), page.connectBrowserWallet("browser")];
    wallet.open[1].answer([FIRST]);
    expect(await two).toBe(true);
    wallet.switchTo([SECOND]);
    expect(who()).toBe(SECOND);
    wallet.switchTo([]);
    expect(page.getWallet().status).toBe("none");
    wallet.open[0].answer([FIRST]);
    expect(await one).toBe(false);
    expect(page.getWallet().status).toBe("none");
  });

  it("does not undo what someone did while the page still looked for it", async () => {
    page.start();
    await settled();
    const byHand = page.connectBrowserWallet("browser");
    wallet.open.find(({ method }) => method === "eth_requestAccounts")!.answer([FIRST]);
    expect(await byHand).toBe(true);
    wallet.switchTo([SECOND]);
    wallet.open.find(({ method }) => method === "eth_accounts")!.answer([FIRST]);
    await settled();
    expect(who()).toBe(SECOND);
  });

  it("is let go when someone disconnects before it has answered", async () => {
    const asked = page.connectBrowserWallet("browser");
    await page.disconnect();
    wallet.open[0].answer([FIRST]);
    expect(await asked).toBe(false);
    expect(page.getWallet().status).toBe("none");
  });
});
