import { defineChain, type Address, type Chain } from "viem";
import type { Deployment } from "./contract";

export type Network = {
  /** With a public node: for wallets that do not know the network yet, and for the server when it has no better one. */
  chain: Chain;
  /** As in "Switch your wallet to Sepolia". */
  name: string;
  /** Its money and NFTs are only for testing. */
  test: boolean;
  /** The site that serves this network. Links in mails, previews and the sitemap lead there. */
  site: string;
  /** The raffle contract. Null until LABx opens on this network. */
  deployment: Deployment | null;
  /** Collections LABx vouches for itself. On a test network these are the only ones that can be raffled. */
  collections: readonly Address[];
  /** A collection anyone can mint from for free, to try selling on a test network. */
  testArt: Address | null;
  explorer: string | null;
  /** Where anyone can get free test USDC. */
  faucet: string | null;
  /** Where anyone can get free test ETH. */
  etherFaucet: string | null;
};

const MAINNET = 1;
const SEPOLIA = 11155111;
const LOCAL = 31337;

/** Just what is needed here. The library's own list brings every chain there is. */
const chain = (id: number, name: string, rpc: string): Chain =>
  defineChain({
    id,
    name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    // Joins many reads into one. It has the same address on every network, and the test chain gets it as well.
    contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } }
  });

/** The contract's address is part of the reviewed source. No setting can point the site at another one. */
const NETWORKS: Record<number, Network> = {
  [MAINNET]: {
    chain: chain(MAINNET, "Ethereum", "https://ethereum-rpc.publicnode.com"),
    name: "Ethereum",
    test: false,
    site: "https://labx.art",
    deployment: null,
    collections: [],
    testArt: null,
    explorer: "https://etherscan.io",
    faucet: null,
    etherFaucet: null
  },
  [SEPOLIA]: {
    chain: chain(SEPOLIA, "Sepolia", "https://ethereum-sepolia-rpc.publicnode.com"),
    name: "Sepolia",
    test: true,
    site: "https://labx-two.vercel.app",
    deployment: {
      chainId: SEPOLIA,
      raffle: "0x86450Cb340b5D540E5A65777d9DC1DDa9Fde3dA5",
      block: 12398204n,
      usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
      usdcName: "USDC",
      vrf: "0x195f15F2d49d693cE265b4fB0fdDbE15b1850Cc1"
    },
    collections: ["0x75b1db422aa7eeCbE122f35C58855D8f1bEfb43b", "0x7620a24f711b50B74A56e97235E089A8Bd5313A6"],
    testArt: "0x75b1db422aa7eeCbE122f35C58855D8f1bEfb43b",
    explorer: "https://sepolia.etherscan.io",
    faucet: "https://faucet.circle.com",
    etherFaucet: "https://ethereum.org/developers/docs/networks/#sepolia"
  },
  // Development and tests only. These are the first five contracts Anvil's first account creates on a fresh chain.
  [LOCAL]: {
    chain: chain(LOCAL, "Local chain", "http://127.0.0.1:8545"),
    name: "Local chain",
    test: true,
    site: "http://localhost:3000",
    deployment: {
      chainId: LOCAL,
      raffle: "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9",
      block: 0n,
      usdc: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
      usdcName: "USDC",
      vrf: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0"
    },
    collections: ["0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512", "0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9"],
    testArt: "0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9",
    explorer: null,
    faucet: null,
    etherFaucet: null
  }
};

function configured(): Network {
  const id = Number(process.env.NEXT_PUBLIC_CHAIN_ID || SEPOLIA);
  const network = NETWORKS[id];
  if (!network) throw new Error("NEXT_PUBLIC_CHAIN_ID names a network LABx does not know.");
  if (id === LOCAL && process.env.VERCEL) throw new Error("The local chain is only for development.");
  return network;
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
