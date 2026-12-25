import { defineChain, type Address } from "viem";
import type { Deployment } from "./contract";

/** What is fixed about a network. Its number stands only once, as the key in NETWORKS. */
type Facts = {
  /** As in "Switch your wallet to Sepolia". */
  name: string;
  /** A public node: for wallets that do not know the network yet, and for the server when it has no better one. */
  node: string;
  /** The site that serves this network. Links in mails, previews and the sitemap lead there. */
  site: string;
  explorer: string | null;
  /** The raffle contract. Null until LABx opens on this network. */
  deployment: Omit<Deployment, "chainId"> | null;
  /** Collections LABx vouches for itself. On a test network these are the only ones that can be raffled. */
  collections: readonly Address[];
  /** Null where money is real. On a test network, what anyone can get for free to try LABx with. */
  test: {
    /** A collection anyone can mint from. */
    art: Address;
    /** Where there is USDC, and where there is ETH for the network's fees. */
    usdc: string | null;
    ether: string | null;
  } | null;
};

const MAINNET = 1;
const SEPOLIA = 11155111;
const LOCAL = 31337;

/** The contract's address is part of the reviewed source. No setting can point the site at another one. */
const NETWORKS: Record<number, Facts> = {
  [MAINNET]: {
    name: "Ethereum",
    node: "https://ethereum-rpc.publicnode.com",
    site: "https://labx.art",
    explorer: "https://etherscan.io",
    deployment: null,
    collections: [],
    test: null
  },
  [SEPOLIA]: {
    name: "Sepolia",
    node: "https://ethereum-sepolia-rpc.publicnode.com",
    site: "https://labx-two.vercel.app",
    explorer: "https://sepolia.etherscan.io",
    deployment: {
      raffle: "0x86450Cb340b5D540E5A65777d9DC1DDa9Fde3dA5",
      block: 12398204n,
      usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
      usdcName: "USDC",
      vrf: "0x195f15F2d49d693cE265b4fB0fdDbE15b1850Cc1"
    },
    collections: ["0x75b1db422aa7eeCbE122f35C58855D8f1bEfb43b", "0x7620a24f711b50B74A56e97235E089A8Bd5313A6"],
    test: {
      art: "0x75b1db422aa7eeCbE122f35C58855D8f1bEfb43b",
      usdc: "https://faucet.circle.com",
      ether: "https://ethereum.org/developers/docs/networks/#sepolia"
    }
  },
  // Development and tests only. These are the first five contracts Anvil's first account creates on a fresh chain.
  [LOCAL]: {
    name: "Local chain",
    node: "http://127.0.0.1:8545",
    site: "http://localhost:3000",
    explorer: null,
    deployment: {
      raffle: "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9",
      block: 0n,
      usdc: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
      usdcName: "USDC",
      vrf: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0"
    },
    collections: ["0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512", "0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9"],
    test: { art: "0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9", usdc: null, ether: null }
  }
};

function configured() {
  const id = Number(process.env.NEXT_PUBLIC_CHAIN_ID || SEPOLIA);
  if (!NETWORKS[id]) throw new Error("NEXT_PUBLIC_CHAIN_ID names a network LABx does not know.");
  if (id === LOCAL && process.env.VERCEL) throw new Error("The local chain is only for development.");
  const { node, deployment, ...facts } = NETWORKS[id];
  return {
    ...facts,
    deployment: deployment && ({ chainId: id, ...deployment } satisfies Deployment),
    /** Just what is needed here. The library's own list brings every chain there is. */
    chain: defineChain({
      id,
      name: facts.name,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [node] } },
      // Joins many reads into one. It has the same address on every network, and the test chain gets it as well.
      contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } }
    })
  };
}

/** The one network this build serves. */
export const network = configured();
export const publicNode = network.chain.rpcUrls.default.http[0];
/** A chain on this machine, for development and tests. */
export const isLocal = network.chain.id === LOCAL;

export function explorerLink(kind: "address" | "tx", value: string): string | null {
  return network.explorer && `${network.explorer}/${kind}/${value}`;
}

export function explorerNft(contract: string, tokenId: bigint): string | null {
  return network.explorer && `${network.explorer}/nft/${contract}/${tokenId}`;
}
