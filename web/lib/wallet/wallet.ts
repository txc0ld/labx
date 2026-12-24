import {
  createWalletClient,
  custom,
  getAddress,
  numberToHex,
  type Address,
  type EIP1193Provider,
  type Hex,
  type TypedDataDefinition
} from "viem";
import { network, publicNode } from "@/lib/raffle/deployments";
import { Trouble, words } from "@/lib/trouble";

/**
 * The visitor's wallet. One small store for the whole page. It never asks a wallet for anything on its own: a wallet that
 * was connected before is only looked up, which wallets answer without a window. The wallet decides gas and fees.
 */

export type BrowserWallet = { id: string; name: string; icon: string | null; provider: EIP1193Provider };

/** Whose wallet is connected. "starting" until it is known whether one was connected before. */
type Visitor = { status: "starting" | "none"; address: null } | { status: "connected"; address: Address };
type Around = {
  /** The wallets installed in this browser. */
  browserWallets: readonly BrowserWallet[];
  /** Whether the window for choosing a wallet is open. */
  choosing: boolean;
};
export type WalletState = Visitor & Around;

export const PHONE = "phone";
const PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
/** Whether phone wallets can be used at all. */
export const phoneWallets = Boolean(PROJECT_ID);

const initial: WalletState = { status: "starting", address: null, browserWallets: [], choosing: false };
let state: WalletState = initial;
const listeners = new Set<() => void>();

function set(next: Visitor | Partial<Around>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export const chooseWallet = (choosing = true) => set({ choosing });
export const getWallet = () => state;
export const getServerWallet = () => initial;
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

// --- which wallet was used last ---

const KEY = "labx.wallet";

function remember(id: string | null) {
  try {
    if (id) localStorage.setItem(KEY, id);
    else localStorage.removeItem(KEY);
  } catch {
    // Private windows can refuse storage. The wallet then has to be connected again on the next page load.
  }
}

function remembered(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

// --- the connected wallet ---

type Connection = { id: string; provider: EIP1193Provider; leave: () => void };
let connection: Connection | null = null;

const connected = (account: string): Visitor => ({ status: "connected", address: getAddress(account) });
const nobody: Visitor = { status: "none", address: null };

function adopt(id: string, provider: EIP1193Provider, accounts: readonly string[]) {
  connection?.leave();
  const onAccounts = (next: readonly string[]) => (next[0] ? set(connected(next[0])) : forget());
  const onDisconnect = () => forget();
  provider.on("accountsChanged", onAccounts);
  // A browser wallet also says this when it only lost its own connection.
  if (id === PHONE) provider.on("disconnect", onDisconnect);
  connection = {
    id,
    provider,
    leave() {
      provider.removeListener("accountsChanged", onAccounts);
      provider.removeListener("disconnect", onDisconnect);
    }
  };
  remember(id);
  set(connected(accounts[0]));
}

function forget() {
  connection?.leave();
  connection = null;
  remember(null);
  set(nobody);
}

// --- finding and connecting wallets ---

const INJECTED = "browser";
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

type Announcement = CustomEvent<{ info?: { rdns?: string; name?: string; icon?: string }; provider?: EIP1193Provider }>;

/** Wallets introduce themselves (EIP-6963). One that does not is found the old way. */
function discover() {
  window.addEventListener("eip6963:announceProvider", event => {
    const { info, provider } = (event as Announcement).detail ?? {};
    if (!info?.rdns || !info.name || typeof provider?.request !== "function") return;
    if (state.browserWallets.some(({ id }) => id === info.rdns)) return;
    const icon = info.icon?.startsWith("data:image/") ? info.icon : null;
    set({ browserWallets: [...state.browserWallets, { id: info.rdns, name: info.name, icon, provider }] });
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

function browserWallet(id: string): BrowserWallet | undefined {
  return installedWallets().find(wallet => wallet.id === id);
}

/** The browser's wallets, with the old kind only when nothing better is there. */
export function installedWallets(): readonly BrowserWallet[] {
  if (state.browserWallets.length > 0 || !window.ethereum) return state.browserWallets;
  return [{ id: INJECTED, name: "Browser wallet", icon: null, provider: window.ethereum as unknown as EIP1193Provider }];
}

let phone: ReturnType<(typeof import("./phone-wallet"))["phoneWallet"]> | undefined;

/** Loaded once. A failed download is tried again the next time. */
function loadPhone() {
  phone ??= import("./phone-wallet").then(({ phoneWallet }) => phoneWallet(PROJECT_ID!));
  phone.catch(() => (phone = undefined));
  return phone;
}

type Found = { provider: EIP1193Provider; accounts: readonly string[] };

/** The wallet that was asked last, until it says yes. That counts whenever it comes, also when it was asked a second time since. */
let wanted: string | null = null;

/** Asks one wallet and adopts it. Returns false when another wallet was chosen or this one was let go meanwhile. */
async function connectWith(id: string, ask: () => Promise<Found>): Promise<boolean> {
  wanted = id;
  const { provider, accounts } = await ask();
  if (wanted !== id) return false;
  if (!accounts[0]) throw new Trouble("Your wallet didn't share an address. Unlock it and try again.");
  // From now on it tells by itself when something changes. Its answers to earlier questions are older than that.
  wanted = null;
  adopt(id, provider, accounts);
  return true;
}

const asPhone = (provider: Awaited<ReturnType<typeof loadPhone>>): Found => ({
  provider: provider as unknown as EIP1193Provider,
  accounts: provider.accounts
});

/** Finds the wallet that was connected before, without asking anyone anything. */
async function restore(id: string) {
  if (id === PHONE) {
    if (!phoneWallets) throw new Error("Phone wallets are not set up.");
    const provider = await loadPhone();
    if (!provider.session) throw new Error("The phone has ended the connection.");
    return asPhone(provider);
  }
  // Wallets load beside the page and can be a moment later than it.
  for (let waited = 0; waited < 2000 && !browserWallet(id); waited += 50) await pause(50);
  const provider = browserWallet(id)?.provider;
  if (!provider) throw new Error("That wallet is not here.");
  return { provider, accounts: await provider.request({ method: "eth_accounts" }) };
}

let started = false;

/** Looks for wallets and for the one that was connected before. Safe to call more than once. */
export function start() {
  if (started) return;
  started = true;
  discover();
  const id = remembered();
  if (!id) return set(nobody);
  // Someone can have connected it by hand in the meantime.
  connectWith(id, () => restore(id)).catch(() => state.status === "starting" && forget());
}

/** These return false when the visitor chose another wallet while this one was still asking. */
export function connectBrowserWallet(id: string): Promise<boolean> {
  return connectWith(id, async () => {
    const provider = browserWallet(id)?.provider;
    if (!provider) throw new Trouble("That wallet isn't there any more. Reload the page and try again.");
    return { provider, accounts: await provider.request({ method: "eth_requestAccounts" }) };
  });
}

export function connectPhoneWallet(): Promise<boolean> {
  return connectWith(PHONE, async () => {
    const provider = await loadPhone();
    if (!provider.session) await provider.connect();
    return asPhone(provider);
  });
}

export async function disconnect(): Promise<void> {
  const last = connection;
  wanted = null;
  forget();
  if (last?.id === PHONE) await (await loadPhone()).disconnect().catch(() => {});
  // Most wallets also take back the page's permission. One that cannot has still been forgotten here.
  else await last?.provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }).catch(() => {});
}

// --- asking the wallet ---

type RawError = { code?: unknown; message?: unknown; data?: { originalError?: { code?: unknown } }; cause?: unknown };

/** What a wallet said, and everything it was wrapped in on the way. */
function layers(error: unknown): RawError[] {
  const found: RawError[] = [];
  for (let next = error; next && typeof next === "object"; next = (next as RawError).cause) found.push(next as RawError);
  return found;
}

/** The number a wallet gives an error, wherever it put it. */
const codeOf = (error: unknown) =>
  layers(error)
    .map(({ code, data }) => data?.originalError?.code ?? code)
    .find(code => typeof code === "number");

const says = (error: unknown, what: RegExp) => layers(error).some(({ message }) => typeof message === "string" && what.test(message));

/** Whether the person said no. Nothing vaguer counts, because that can also come after a payment has gone out. */
function saidNo(error: unknown): boolean {
  const code = codeOf(error);
  if (code === 4001 || code === 5000) return true;
  return says(error, /user (rejected|denied|declined|cancell?ed)|(rejected|denied|declined|cancell?ed) by (the )?user/i);
}

/** Why a wallet was not connected, in words for the person. Closing the phone wallet's window is a no, too. */
export function notConnected(error: unknown): string {
  if (saidNo(error) || says(error, /connection request reset/i)) return "Cancelled. Nothing was shared.";
  // An earlier question, whose window was closed or got lost behind the page.
  if (codeOf(error) === -32002) return "Your wallet is already waiting for your answer. Open it to confirm.";
  if (codeOf(error) === 4100) return "Unlock your wallet, let it show LABx an address, and try again.";
  return words(error);
}

/** A request that did not end with a yes, in words for the person. Only "unclear" leaves open whether something was sent. */
export class WalletProblem extends Trouble {
  constructor(
    readonly kind: "no" | "not-ready" | "not-sent" | "refused" | "unclear",
    message: string,
    cause?: unknown
  ) {
    super(message, { cause });
  }
}

/** Not allowed, not supported, not understood: the wallet never got as far as sending. */
const REFUSED = [4100, 4200, -32601, -32602];

/** What a wallet's error means. */
export function problemOf(error: unknown): WalletProblem {
  if (error instanceof WalletProblem) return error;
  if (saidNo(error)) return new WalletProblem("no", "Cancelled in your wallet.", error);
  if (says(error, /insufficient funds/i))
    return new WalletProblem("not-sent", "Your wallet needs a little ETH for the network's fee.", error);
  // Wallets try a transaction before they send it. One that has no effect costs nothing but the fee, whenever they notice.
  if (says(error, /execution reverted|transaction (will|may) fail|cannot estimate gas/i))
    return new WalletProblem("refused", "The network would refuse that right now.", error);
  const code = codeOf(error);
  if (code !== undefined && REFUSED.includes(code)) return new WalletProblem("not-sent", "Your wallet couldn't send that.", error);
  // It may have gone out all the same: a wallet can lose its connection after it has passed a transaction on.
  return new WalletProblem("unclear", "Your wallet's answer didn't arrive.", error);
}

async function chainOf(provider: EIP1193Provider): Promise<number> {
  return Number(await provider.request({ method: "eth_chainId" }));
}

/** Has the wallet use LABx's network, and adds it to a wallet that does not know it. */
async function ensureNetwork(provider: EIP1193Provider): Promise<void> {
  const { chain, name, explorer } = network;
  if ((await chainOf(provider)) === chain.id) return;
  const chainId = numberToHex(chain.id);
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (error) {
    if (codeOf(error) !== 4902) throw error;
    const { nativeCurrency } = chain;
    const blockExplorerUrls = explorer ? [explorer] : undefined;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: name, nativeCurrency, rpcUrls: [publicNode], blockExplorerUrls }]
    });
  }
  if ((await chainOf(provider)) !== chain.id) throw new WalletProblem("not-ready", `Switch your wallet to ${name} and try again.`);
}

/** The wallet, ready to act for exactly this account on LABx's network. */
async function actingFor(from: Address): Promise<EIP1193Provider> {
  const asked = connection;
  const still = () => asked !== null && connection === asked && state.address === from;
  const changed = new WalletProblem("not-ready", "Your wallet has turned to another account.");
  if (!asked || !still()) throw changed;
  await ensureNetwork(asked.provider);
  if (!still()) throw changed;
  return asked.provider;
}

/**
 * Asks for one transaction, and throws a WalletProblem when there is no yes. The wallet works out the gas and the fee. It is
 * asked directly and once: after some errors viem would ask again in another way, although the first may have gone out.
 */
export async function sendTransaction(from: Address, call: { to: Address; data: Hex }): Promise<Hex> {
  try {
    const provider = await actingFor(from);
    return await provider.request({ method: "eth_sendTransaction", params: [{ from, ...call }] });
  } catch (error) {
    throw problemOf(error);
  }
}

/** Asks for one signature. It costs nothing and sends nothing. */
export async function signTypedData<const T extends TypedDataDefinition>(from: Address, typedData: T): Promise<Hex> {
  try {
    const transport = custom(await actingFor(from), { retryCount: 0 });
    return await createWalletClient({ account: from, chain: network.chain, transport }).signTypedData(typedData as TypedDataDefinition);
  } catch (error) {
    throw problemOf(error);
  }
}
