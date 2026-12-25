import { createWalletClient, http, numberToHex, type Hex } from "viem";
import { foundry } from "viem/chains";
import { person } from "../raffle/keys";

/** Who can be tried out. The seller and the three buyers are in some of the raffles already. */
export const EVERYBODY = {
  alice: "Alice, a buyer",
  bob: "Bob, a buyer",
  carol: "Carol, a buyer",
  seller: "Sam, the seller",
  newcomer: "Nina, new and without money"
};

/** As long as somebody takes to press a button, so that the page shows what it says meanwhile. */
const thinking = () => new Promise(done => setTimeout(done, 700));

function wallet(name: string, url: string) {
  const account = person(name);
  const client = createWalletClient({ account, chain: foundry, transport: http(url) });
  return {
    async request({ method, params = [] }: { method: string; params?: unknown[] }) {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [account.address];
        case "eth_chainId":
          return numberToHex(foundry.id);
        case "wallet_switchEthereumChain":
        case "wallet_revokePermissions":
          return null;
        case "eth_sendTransaction": {
          await thinking();
          const { to, data, value } = params[0] as { to: Hex; data?: Hex; value?: Hex };
          return client.sendTransaction({ to, data, value: value ? BigInt(value) : undefined });
        }
        case "eth_signTypedData_v4": {
          await thinking();
          const { domain, types, primaryType, message } = JSON.parse(params[1] as string);
          const { EIP712Domain: _, ...rest } = types;
          return account.signTypedData({ domain, types: rest, primaryType, message });
        }
      }
      throw Object.assign(new Error(`This wallet does not know ${method}.`), { code: 4200 });
    },
    on() {},
    removeListener() {}
  };
}

/** Wallets for this computer's own chain. They introduce themselves to the page as browser extensions do, and say yes to all. */
export function announceWallets(url: string) {
  const wallets = Object.entries(EVERYBODY).map(([name, shown]) => {
    const icon = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><text x="16" y="22" font-size="18" text-anchor="middle">${shown[0]}</text></svg>`)}`;
    return Object.freeze({ info: { uuid: crypto.randomUUID(), rdns: `dev.labx.${name}`, name: shown, icon }, provider: wallet(name, url) });
  });
  const announce = () => {
    for (const detail of wallets) window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  };
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
}
