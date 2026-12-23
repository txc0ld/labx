import { isAddressEqual, type Address } from "viem";
import type { NftView } from "@/lib/raffle/api";
import { nftAbi } from "@/lib/raffle/contract";
import { explorerLink, network } from "@/lib/raffle/deployments";
import { chain } from "./chain";
import { openSeaCollection, openSeaEnabled, openSeaNft } from "./opensea";
import { remember } from "./remember";

export const isLabxCollection = (contract: Address) => network.collections.some(known => isAddressEqual(known, contract));

const MAX_BYTES = 100_000;
const GATEWAY = "https://ipfs.io/ipfs/";

const ipfs = (uri: string) => (uri.startsWith("ipfs://") ? GATEWAY + uri.slice(7).replace(/^ipfs\//, "") : null);

/** Reads a token's metadata when it is kept on the chain or on IPFS. The server never opens an address a token chooses. */
async function metadata(uri: string): Promise<Record<string, unknown>> {
  let text: string;
  const data = /^data:application\/json[^,]*,/i.exec(uri);
  if (data) {
    const body = uri.slice(data[0].length);
    text = /;base64,$/i.test(data[0]) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
  } else {
    const address = ipfs(uri);
    if (!address) return {};
    const response = await fetch(address, { signal: AbortSignal.timeout(6_000) });
    if (!response.ok) return {};
    text = await response.text();
  }
  if (text.length > MAX_BYTES) return {};
  const value: unknown = JSON.parse(text);
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function picture(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_BYTES) return null;
  return /^https:\/\/|^data:image\//i.test(value) ? value : ipfs(value);
}

async function fromChain(contract: Address, tokenId: bigint): Promise<NftView> {
  const read = (functionName: "name" | "tokenURI") =>
    chain()
      .readContract(
        functionName === "name"
          ? { address: contract, abi: nftAbi, functionName }
          : { address: contract, abi: nftAbi, functionName, args: [tokenId] }
      )
      .catch(() => "");
  const [collection, uri] = await Promise.all([read("name"), read("tokenURI")]);
  const about: Record<string, unknown> = await metadata(uri).catch(() => ({}));
  const known = collection.trim().slice(0, 80) || "NFT";
  return {
    contract,
    tokenId,
    name: typeof about.name === "string" && about.name.trim() ? about.name.trim().slice(0, 120) : `${known} #${tokenId}`,
    image: picture(about.image),
    collection: known,
    verifiedBy: { source: "LABx", url: explorerLink("address", contract) }
  };
}

async function describe(contract: Address, tokenId: bigint): Promise<NftView> {
  if (isLabxCollection(contract) || !openSeaEnabled()) return fromChain(contract, tokenId);
  const nft = await openSeaNft(contract, tokenId);
  const collection = nft && (await openSeaCollection(nft.collection));
  if (!nft || !collection) return fromChain(contract, tokenId);
  return {
    contract,
    tokenId,
    name: nft.name ?? `${collection.name} #${tokenId}`,
    image: nft.image,
    collection: collection.name,
    verifiedBy: { source: "OpenSea", url: collection.url }
  };
}

const remembered = remember(3600, key => {
  const [contract, tokenId] = key.split("/");
  return describe(contract as Address, BigInt(tokenId));
});

/** The name and picture of a token. Never fails: a raffle is shown even when its picture cannot be. */
export async function describeNft(contract: Address, tokenId: bigint): Promise<NftView> {
  return remembered(`${contract}/${tokenId}`).catch(() => fromChain(contract, tokenId));
}
