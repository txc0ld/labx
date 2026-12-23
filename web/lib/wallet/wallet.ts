import {
  createWalletClient,
  custom,
  getAddress,
  isAddress,
  numberToHex,
  type Address,
  type EIP1193Provider,
  type Hex,
  type TypedDataDefinition
} from "viem";
import { network, publicNode } from "@/lib/raffle/deployments";

/**
 * The visitor's wallet. One small store for the whole page. It never asks a wallet for anything on its own: a wallet that
 * was connected before is only looked up, which wallets answer without a window. The wallet decides gas and fees.
 */

export type BrowserWallet = { id: string; name: string; icon: string | null; provider: EIP1193Provider };

export type WalletState = {
  /** "starting" until it is known whether a wallet was connected before. */
  status: "starting" | "none" | "connected";
  address: Address | null;
  chainId: number | null;
  /** The wallets installed in this browser. */
  browserWallets: readonly BrowserWallet[];
  /** Whether the window for choosing a wallet is open. */
  choosing: boolean;
};

export const PHONE = "phone";
const PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
/** Whether phone wallets can be used at all. */
export const phoneWallets = Boolean(PROJECT_ID);

const initial: WalletState = { status: "starting", address: null, chainId: null, browserWallets: [], choosing: false };
let state = initial;
const listeners = new Set<() => void>();

function set(next: Partial<WalletState>) {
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

function adopt(id: string, provider: EIP1193Provider, accounts: readonly string[], chainId: number) {
  connection?.leave();
  const onAccounts = (next: readonly string[]) => (next[0] ? set({ address: getAddress(next[0]) }) : forget());
  const onChain = (next: string) => set({ chainId: Number(next) });
  const onDisconnect = () => forget();
  provider.on("accountsChanged", onAccounts);
  provider.on("chainChanged", onChain);
  // A browser wallet also says this when it only lost its own connection.
  if (id === PHONE) provider.on("disconnect", onDisconnect);
  connection = {
    id,
    provider,
    leave() {
      provider.removeListener("accountsChanged", onAccounts);
      provider.removeListener("chainChanged", onChain);
      provider.removeListener("disconnect", onDisconnect);
    }
  };
  remember(id);
  set({ status: "connected", address: getAddress(accounts[0]), chainId });
}

function forget() {
  connection?.leave();
  connection = null;
  remember(null);
  set({ status: "none", address: null, chainId: null });
}

async function chainOf(provider: EIP1193Provider): Promise<number> {
  return Number(await provider.request({ method: "eth_chainId" }));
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

async function restore(id: string) {
  if (id === PHONE) {
    if (!phoneWallets) return forget();
    const provider = await loadPhone();
    if (!provider.session || !provider.accounts[0]) return forget();
    return adopt(PHONE, provider as unknown as EIP1193Provider, provider.accounts, provider.chainId);
  }
  // Wallets load beside the page and can be a moment later than it.
  for (let waited = 0; waited < 2000 && !browserWallet(id); waited += 50) await pause(50);
  const wallet = browserWallet(id);
  const accounts = await wallet?.provider.request({ method: "eth_accounts" });
  if (!wallet || !accounts?.[0]) return forget();
  adopt(id, wallet.provider, accounts, await chainOf(wallet.provider));
}

let started = false;

/** Looks for wallets and for the one that was connected before. Safe to call more than once. */
export function start() {
  if (started) return;
  started = true;
  discover();
  const id = remembered();
  if (!id) return set({ status: "none" });
  restore(id).catch(forget);
}

export async function connectBrowserWallet(id: string): Promise<void> {
  const wallet = browserWallet(id);
  if (!wallet) throw new Error("That wallet isn't there any more. Reload the page and try again.");
  const accounts = await wallet.provider.request({ method: "eth_requestAccounts" });
  if (!accounts[0]) throw new Error("Your wallet didn't share an address. Unlock it and try again.");
  adopt(id, wallet.provider, accounts, await chainOf(wallet.provider));
}

export async function connectPhoneWallet(): Promise<void> {
  const provider = await loadPhone();
  if (!provider.session) await provider.connect();
  adopt(PHONE, provider as unknown as EIP1193Provider, provider.accounts, provider.chainId);
}

export async function disconnect(): Promise<void> {
  const last = connection;
  forget();
  if (last?.id === PHONE) await (await loadPhone()).disconnect().catch(() => {});
  // Most wallets also take back the page's permission. One that cannot has still been forgotten here.
  else await last?.provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }).catch(() => {});
}

// --- asking the wallet ---

/** The number a wallet gives an error, wherever it put it. */
function codeOf(error: unknown): number | undefined {
  for (let cause = error; cause && typeof cause === "object"; cause = (cause as { cause?: unknown }).cause) {
    const { code, data } = cause as { code?: unknown; data?: { originalError?: { code?: unknown } } };
    const found = data?.originalError?.code ?? code;
    if (typeof found === "number") return found;
  }
  return undefined;
}

/** Whether the person said no, or closed the window. That is not a problem to report. */
export function saidNo(error: unknown): boolean {
  const code = codeOf(error);
  if (code === 4001 || code === 5000) return true;
  const message =
    error instanceof Error ? error.message : typeof error === "object" ? String((error as { message?: unknown })?.message) : "";
  return /user (rejected|denied|cancell?ed)|rejected (by|the) (user|request)|request (was )?(rejected|reset)/i.test(message);
}

function current(): { provider: EIP1193Provider; address: Address } {
  if (!connection || !state.address || !isAddress(state.address)) throw new Error("Connect your wallet first.");
  return { provider: connection.provider, address: state.address };
}

/** Has the wallet use LABx's network, and adds it to a wallet that does not know it. */
async function ensureNetwork(): Promise<void> {
  const { provider } = current();
  const { chain, name, explorer } = network;
  if ((await chainOf(provider)) === chain.id) return set({ chainId: chain.id });
  const chainId = numberToHex(chain.id);
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (error) {
    if (codeOf(error) !== 4902) throw error;
    const { nativeCurrency } = chain;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: name, nativeCurrency, rpcUrls: [publicNode], blockExplorerUrls: explorer ? [explorer] : undefined }]
    });
  }
  if ((await chainOf(provider)) !== chain.id) throw new Error(`Switch your wallet to ${name} and try again.`);
  set({ chainId: chain.id });
}

async function client() {
  await ensureNetwork();
  const { provider, address } = current();
  return createWalletClient({ account: address, chain: network.chain, transport: custom(provider, { retryCount: 0 }) });
}

/** Asks for one transaction. The wallet works out the gas and the fee. */
export async function sendTransaction(call: { to: Address; data: Hex }): Promise<Hex> {
  return (await client()).sendTransaction(call);
}

/** Asks for one signature. It costs nothing and sends nothing. */
export async function signTypedData<const T extends TypedDataDefinition>(typedData: T): Promise<Hex> {
  return (await client()).signTypedData(typedData as TypedDataDefinition);
}
