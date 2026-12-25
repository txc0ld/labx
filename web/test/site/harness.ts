import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { Hex, PrivateKeyAccount } from "viem";
import { keccak256, toHex } from "viem";
import { portOf, type RaffleChain } from "../raffle/chain";
import { SCHEDULER, settings } from "./settings";

/** The real built site on a local chain, seen through a real browser with a test wallet. `npm run build:test` builds it. */
const DIST = ".next-test";
/** The folder with the site: this one, or the one of another checkout, for `./check same`. */
const WEB = process.env.LABX_SITE ?? ".";

export async function startSite(chain: RaffleChain) {
  if (!existsSync(`${WEB}/${DIST}/BUILD_ID`)) throw new Error("There is no site for a local chain. `npm run build:test` builds it.");
  const server = spawn("node_modules/.bin/next", ["start", "-H", "127.0.0.1", "-p", "0"], {
    cwd: WEB,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...settings(chain), LABX_NEXT_DIST_DIR: DIST }
  });
  process.once("exit", () => server.kill());
  const url = `http://127.0.0.1:${await portOf(server)}`;
  let output = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => (output += String(chunk)));
  for (let attempt = 0; ; attempt++) {
    const up = await fetch(url).then(
      response => response.ok,
      () => false
    );
    if (up) break;
    if (attempt > 150 || server.exitCode !== null) throw new Error(`The site did not start:\n${output.slice(-2000)}`);
    await new Promise(done => setTimeout(done, 100));
  }
  return {
    url,
    output: () => output,
    /** One minute of the draw runner. */
    runDraws: async () => {
      const response = await fetch(`${url}/api/cron/raffles`, { headers: { authorization: `Bearer ${SCHEDULER}` } });
      await chain.rpc("evm_mine");
      return response.json() as Promise<{ result: string; steps: number }>;
    },
    close: () => server.kill()
  };
}
export type Site = Awaited<ReturnType<typeof startSite>>;

type WalletRequest = { method: string; params: unknown[] };
/** The requests a real wallet opens a window for. */
const ASKS = [
  "eth_requestAccounts",
  "eth_sendTransaction",
  "wallet_sendTransaction",
  "eth_signTypedData_v4",
  "wallet_switchEthereumChain",
  "wallet_addEthereumChain"
];

/** The chain a wallet sends to: one on this computer, or a test network. */
type Network = {
  id: number;
  wallet: (account: PrivateKeyAccount) => { sendTransaction: (what: { to: Hex; data?: Hex; value?: bigint }) => Promise<Hex> };
};

/** A wallet as a browser extension provides one. It signs with test keys and answers at once, unless told to wait. */
export function testWallet(chain: Network, first: PrivateKeyAccount, name = "Test Wallet") {
  const requests: WalletRequest[] = [];
  let account = first;
  let connected = false;
  let chainId = chain.id;
  const refuse = new Set<string>();
  const fail = new Map<string, { code: number; message: string }>();
  let lost: { code: number; message: string } | undefined;
  const waiting = new Map<string, Promise<void>>();
  const id = name.toLowerCase().replace(/\s/g, ".");
  let home: BrowserContext | undefined;

  let asking = false;

  async function answer({ method, params }: WalletRequest): Promise<unknown> {
    requests.push({ method, params });
    if (method === "eth_requestAccounts") {
      // As MetaMask answers whoever asks again before the person has.
      if (asking) throw { code: -32002, message: "Already processing eth_requestAccounts. Please wait." };
      asking = true;
      await waiting.get(method);
      asking = false;
    } else await waiting.get(method);
    if (refuse.delete(method)) throw { code: 4001, message: "User rejected the request." };
    const failure = fail.get(method);
    if (failure) throw failure;
    switch (method) {
      case "eth_requestAccounts":
        connected = true;
        return [account.address];
      case "eth_accounts":
        return connected ? [account.address] : [];
      case "eth_chainId":
        return toHex(chainId);
      case "wallet_switchEthereumChain":
        chainId = Number((params[0] as { chainId: Hex }).chainId);
        return null;
      case "wallet_revokePermissions":
        connected = false;
        return null;
      case "eth_sendTransaction": {
        const { from, to, data, value } = params[0] as { from: Hex; to: Hex; data?: Hex; value?: Hex };
        if (from.toLowerCase() !== account.address.toLowerCase()) throw { code: 4100, message: "That account is not the active one." };
        // Like a wallet: the gas and the fee are its own business.
        const hash = await chain.wallet(account).sendTransaction({ to, data, value: value ? BigInt(value) : undefined });
        const error = lost;
        lost = undefined;
        if (error) throw error;
        return hash;
      }
      // Another way to ask for the same. Someone who has just confirmed a payment says no to a second window.
      case "wallet_sendTransaction":
        throw { code: 4001, message: "User rejected the request." };
      case "eth_signTypedData_v4": {
        const { domain, types, primaryType, message } = JSON.parse(params[1] as string);
        const rest = Object.fromEntries(Object.entries(types).filter(([type]) => type !== "EIP712Domain"));
        return account.signTypedData({ domain, types: rest, primaryType, message } as never);
      }
      default:
        throw { code: 4200, message: `The test wallet does not know ${method}.` };
    }
  }

  return {
    requests,
    /** How often the person was asked for something since the last time this was read. */
    asks() {
      const asked = requests.filter(({ method }) => ASKS.includes(method)).map(({ method }) => method);
      requests.length = 0;
      return asked;
    },
    /** Says no to the next request of this kind. */
    refuseNext: (method: string) => void refuse.add(method),
    failAlways: (method: string, error: { code: number; message: string }) => void fail.set(method, error),
    /** Does what the next transaction asks, and then reports an error all the same. */
    loseNextAnswer: (error = { code: -32603, message: "The connection was lost." }) => void (lost = error),
    /** Leaves requests of this kind open until the returned function is called. */
    hold(method: string) {
      let release = () => {};
      waiting.set(method, new Promise<void>(done => (release = done)));
      return () => {
        waiting.delete(method);
        release();
      };
    },
    onNetwork: (network: number) => void (chainId = network),
    /** The person turns to another account in the wallet. */
    async switchTo(next: PrivateKeyAccount) {
      account = next;
      const tell = ({ from, address }: { from: string; address: string }) =>
        window.dispatchEvent(new CustomEvent(`${from}:accounts`, { detail: [address] }));
      for (const page of home?.pages() ?? []) await page.evaluate(tell, { from: id, address: next.address });
    },
    async install(context: BrowserContext) {
      home = context;
      const ask = `__${id.replace(/\W/g, "_")}`;
      await context.exposeFunction(ask, (request: WalletRequest) =>
        answer(request).then(
          result => ({ result }),
          (error: { code?: number; message?: string }) => ({ error: { code: error.code ?? -32603, message: error.message ?? "failed" } })
        )
      );
      await context.addInitScript(
        ([wallet, shown, call]) => {
          const listeners: Record<string, ((value: unknown) => void)[]> = {};
          window.addEventListener(`${wallet}:accounts`, event =>
            listeners.accountsChanged?.forEach(listener => listener((event as CustomEvent).detail))
          );
          const provider = {
            async request({ method, params = [] }: { method: string; params?: unknown[] }) {
              type Answer = { result?: unknown; error?: { code: number; message: string } };
              const { result, error } = await (window as unknown as Record<string, (r: unknown) => Promise<Answer>>)[call]({
                method,
                params
              });
              if (error) throw Object.assign(new Error(error.message), { code: error.code });
              if (method === "wallet_switchEthereumChain")
                listeners.chainChanged?.forEach(listener => listener((params[0] as { chainId: string }).chainId));
              return result;
            },
            on: (event: string, listener: (value: unknown) => void) => void (listeners[event] ??= []).push(listener),
            removeListener: (event: string, listener: (value: unknown) => void) =>
              void (listeners[event] = (listeners[event] ?? []).filter(other => other !== listener))
          };
          const info = { uuid: crypto.randomUUID(), name: shown, rdns: wallet, icon: "data:image/svg+xml,<svg/>" };
          const announce = () =>
            window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
          window.addEventListener("eip6963:requestProvider", announce);
          announce();
        },
        [id, name, ask] as const
      );
    }
  };
}
export type TestWallet = ReturnType<typeof testWallet>;

export async function openBrowser(): Promise<Browser> {
  return chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
}

/** A visitor's own browser window, with or without a wallet. Problems on the page are collected, never ignored. */
export async function visitor(
  browser: Browser,
  site: Pick<Site, "url">,
  wallet?: TestWallet,
  options: { width?: number; height?: number; sharpness?: number } = {}
) {
  const { width = 1280, height = 900, sharpness } = options;
  // Each visitor has their own address, as Vercel reports it.
  const extraHTTPHeaders = { "x-real-ip": `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: sharpness,
    baseURL: site.url,
    reducedMotion: "reduce",
    extraHTTPHeaders
  });
  await wallet?.install(context);
  const page = await context.newPage();
  const troubles: string[] = [];
  page.on("pageerror", error => troubles.push(error.message));
  page.on("console", message => message.type() === "error" && troubles.push(message.text()));
  return { context, page, troubles };
}

export async function connect(page: Page) {
  await page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Test Wallet" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
}

export const TERMS = keccak256(toHex("bought outside the site"));
