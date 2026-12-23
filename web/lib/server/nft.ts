import { isAddressEqual, type Address } from "viem";
import type { NftView } from "@/lib/raffle/api";
import { nftAbi } from "@/lib/raffle/contract";
import { explorerLink, network } from "@/lib/raffle/deployments";
import { chain, strangers } from "./chain";
import { openSeaCollection, openSeaEnabled, openSeaNft, type OpenSeaCollection, type OpenSeaNft } from "./opensea";
import { remember } from "./remember";

export const isLabxCollection = (contract: Address) => network.collections.some(known => isAddressEqual(known, contract));

const MAX_CHARACTERS = 100_000;

/** Reads a token's metadata when it is kept on the chain itself. The server never opens an address that a token chooses. */
function metadata(uri: string): Record<string, unknown> {
  const data = /^data:application\/json[^,]*,/i.exec(uri);
  if (!data || uri.length > MAX_CHARACTERS * 2) return {};
  const body = uri.slice(data[0].length);
  try {
    const value: unknown = JSON.parse(/;base64,$/i.test(data[0]) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function picture(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_CHARACTERS && /^https:\/\/|^data:image\//i.test(value) ? value : null;
}

async function fromChain(contract: Address, tokenId: bigint): Promise<NftView> {
  const ask = isLabxCollection(contract) ? chain() : strangers();
  const [collection, uri] = await Promise.all([
    ask.readContract({ address: contract, abi: nftAbi, functionName: "name" }).catch(() => ""),
    ask.readContract({ address: contract, abi: nftAbi, functionName: "tokenURI", args: [tokenId] }).catch(() => "")
  ]);
  const about = metadata(uri);
  const known = collection.trim().slice(0, 80) || "NFT";
  return {
    contract,
    tokenId,
    name: typeof about.name === "string" && about.name.trim() ? about.name.trim().slice(0, 120) : `${known} #${tokenId}`,
    image: picture(about.image),
    collection: known,
    // Every raffled NFT was vouched for when it was listed: by LABx's own list, or else by OpenSea.
    verifiedBy: isLabxCollection(contract) ? { source: "LABx", url: explorerLink("address", contract) } : { source: "OpenSea", url: null }
  };
}

export function fromOpenSea(nft: OpenSeaNft, collection: OpenSeaCollection): NftView {
  return {
    contract: nft.contract,
    tokenId: nft.tokenId,
    name: nft.name ?? `${collection.name} #${nft.tokenId}`,
    image: nft.image,
    collection: collection.name,
    verifiedBy: { source: "OpenSea", url: collection.url }
  };
}

const remembered = remember(3600, async key => {
  const [contract, id] = key.split("/") as [Address, string];
  const tokenId = BigInt(id);
  if (isLabxCollection(contract) || !openSeaEnabled()) return fromChain(contract, tokenId);
  const nft = await openSeaNft(contract, tokenId);
  const collection = nft && (await openSeaCollection(nft.collection));
  return nft && collection ? fromOpenSea(nft, collection) : fromChain(contract, tokenId);
});

/** The name and picture of a token. Never fails: a raffle is shown even when its picture cannot be. */
export async function describeNft(contract: Address, tokenId: bigint): Promise<NftView> {
  return remembered(`${contract}/${tokenId}`).catch(() => fromChain(contract, tokenId));
}
