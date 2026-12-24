import { getAddress, isAddressEqual, type Address } from "viem";
import { kindOf, log, readCapped } from "./http";
import { remember } from "./remember";

/** OpenSea, the trusted source for Ethereum's collections. It has no test networks. */

const API = "https://api.opensea.io/api/v2";
const MAX_BYTES = 2_000_000;

export const openSeaEnabled = () => Boolean(process.env.OPENSEA_API_KEY);

/** Returns null for something OpenSea does not know. Throws when OpenSea cannot be asked, so that never passes for a no. */
async function get(path: string): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${API}${path}`, {
    headers: { "x-api-key": process.env.OPENSEA_API_KEY ?? "", Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
    redirect: "error"
  });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(`OpenSea answered ${response.status}`);
  const body = await readCapped(response, MAX_BYTES);
  if (body === null) throw new Error("OpenSea answered with too much");
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object") throw new Error("OpenSea answered with something else");
  return value as Record<string, unknown>;
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const link = (value: unknown) => (typeof value === "string" && value.startsWith("https://") ? value : null);

export type OpenSeaNft = {
  collection: string;
  tokenId: bigint;
  contract: Address;
  name: string | null;
  image: string | null;
  standard: string | null;
  /** OpenSea took it down, or suspects it was stolen. */
  flagged: boolean;
  expires: boolean;
};

function readNft(value: unknown, suspicious: (flag: unknown) => boolean): OpenSeaNft | null {
  if (!value || typeof value !== "object") return null;
  const nft = value as Record<string, unknown>;
  const [collection, contract, identifier] = [text(nft.collection), text(nft.contract), text(nft.identifier)];
  if (!collection || !contract || !identifier || !/^0x[0-9a-f]{40}$/i.test(contract) || !/^\d{1,78}$/.test(identifier)) return null;
  return {
    collection,
    tokenId: BigInt(identifier),
    contract: getAddress(contract),
    name: text(nft.name),
    image: link(nft.display_image_url) ?? link(nft.image_url),
    standard: text(nft.token_standard)?.toLowerCase() ?? null,
    flagged: nft.is_disabled !== false || suspicious(nft.is_suspicious),
    expires: Boolean(nft.subscription)
  };
}

export async function openSeaNft(contract: Address, tokenId: bigint): Promise<OpenSeaNft | null> {
  // Anything but a clear "no" counts as suspicious.
  const nft = readNft((await get(`/chain/ethereum/contract/${contract}/nfts/${tokenId}`))?.nft, flag => flag !== false);
  return nft && nft.tokenId === tokenId && isAddressEqual(nft.contract, contract) ? nft : null;
}

export type OpenSeaCollection = { name: string; url: string | null; verified: boolean; contracts: Address[] };

/** A collection's standing changes rarely, and every NFT in a wallet asks for it. */
export const openSeaCollection = remember<OpenSeaCollection | null>(600, async slug => {
  const found = await get(`/collections/${encodeURIComponent(slug)}`);
  if (!found) return null;
  const contracts = Array.isArray(found.contracts) ? (found.contracts as Record<string, unknown>[]) : [];
  return {
    name: text(found.name) ?? slug,
    url: link(found.opensea_url),
    verified: found.safelist_status === "verified" && found.is_disabled === false,
    contracts: contracts
      .filter(({ chain, address }) => chain === "ethereum" && typeof address === "string" && /^0x[0-9a-f]{40}$/i.test(address))
      .map(({ address }) => getAddress(address as string))
  };
});

/** The first page of what a wallet holds, to choose from. OpenSea does not say here which are suspicious. */
export async function openSeaWallet(account: Address): Promise<OpenSeaNft[]> {
  try {
    const found = await get(`/chain/ethereum/account/${account}/nfts?limit=100`);
    return Array.isArray(found?.nfts) ? found.nfts.map(nft => readNft(nft, flag => flag === true)).filter(nft => nft !== null) : [];
  } catch (error) {
    log("opensea-failed", { what: "wallet", reason: kindOf(error) });
    throw error;
  }
}
