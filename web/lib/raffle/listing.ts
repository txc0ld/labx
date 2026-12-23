import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbiParameters, type Address, type Hex } from "viem";
import { nftAbi, type Deployment } from "./contract";
import { TIERS } from "./raffle";

/** What a seller chooses. The contract never lets it change after listing. */
export type ListingTerms = {
  /** Unix seconds, or null for no end date. */
  endsAt: number | null;
  minEntrants: number;
  /** LABx's share as the seller was shown it. The listing fails if it has changed. */
  feeBps: number;
  /** The cheapest one first. */
  packages: readonly { price: bigint; entries: number; supply: number }[];
};

export type ListingPermit = { expiresAt: bigint; signature: Hex };

export const MAX_DURATION = 180 * 24 * 60 * 60;
export const MAX_ENTRIES = 2 ** 24 - 1;
export const MAX_SUPPLY = 2 ** 32 - 1;
const MAX_PRICE = 2n ** 64n - 1n;

const listingParameters = parseAbiParameters([
  "Listing listing",
  "struct Listing { uint40 endsAt; uint32 minEntrants; uint16 feeBps; PackageInput[] packages; }",
  "struct PackageInput { uint64 price; uint24 entries; uint32 supply; }"
]);

/** Why the contract would refuse these terms, or null if it would accept them. */
export function listingProblem(terms: ListingTerms, now: number): string | null {
  const { packages, minEntrants, endsAt } = terms;
  if (packages.length === 0 || packages.length > TIERS.length) return `Offer between 1 and ${TIERS.length} packages.`;
  for (const [index, { price, entries, supply }] of packages.entries()) {
    if (price <= 0n || price > MAX_PRICE) return `Set a price for ${TIERS[index]}.`;
    if (!Number.isInteger(entries) || entries < 1 || entries > MAX_ENTRIES) return `Set how many entries ${TIERS[index]} gives.`;
    if (!Number.isInteger(supply) || supply < 1) return `Set how many ${TIERS[index]} packages are for sale.`;
    if (price < packages[0].price) return `${TIERS[0]} has to be the cheapest package.`;
  }
  const total = packages.reduce((sum, { supply }) => sum + supply, 0);
  if (total > MAX_SUPPLY) return "Offer fewer packages.";
  if (!Number.isInteger(minEntrants) || minEntrants < 1) return "Set the minimum number of entrants.";
  if (minEntrants > packages[0].supply) return `Offer at least ${minEntrants} ${TIERS[0]} packages, one for each entrant you need.`;
  if (endsAt !== null && endsAt <= now) return "Choose an end date in the future.";
  if (endsAt !== null && endsAt > now + MAX_DURATION) return "Choose an end date within 180 days.";
  return null;
}

/** The exact bytes LABx's permit covers and the contract reads. */
export function encodeListing(terms: ListingTerms): Hex {
  return encodeAbiParameters(listingParameters, [{ ...terms, endsAt: terms.endsAt ?? 0 }]);
}

/** What LABx's verifier key signs after it has checked the NFT and the terms. */
export function permitTypedData(input: {
  deployment: Pick<Deployment, "chainId" | "raffle">;
  seller: Address;
  nft: Address;
  tokenId: bigint;
  terms: ListingTerms;
  expiresAt: bigint;
}) {
  const { deployment, seller, nft, tokenId, terms, expiresAt } = input;
  return {
    domain: { name: "LABx Raffle", version: "4", chainId: deployment.chainId, verifyingContract: deployment.raffle },
    types: {
      ListingPermit: [
        { name: "seller", type: "address" },
        { name: "nft", type: "address" },
        { name: "tokenId", type: "uint256" },
        { name: "listing", type: "bytes32" },
        { name: "expiresAt", type: "uint256" }
      ]
    },
    primaryType: "ListingPermit",
    message: { seller, nft, tokenId, listing: keccak256(encodeListing(terms)), expiresAt }
  } as const;
}

/** The seller's one transaction: it sends the NFT in with its listing, and the raffle is live. */
export function listingTransaction(input: {
  raffle: Address;
  seller: Address;
  nft: Address;
  tokenId: bigint;
  terms: ListingTerms;
  permit: ListingPermit;
}): { to: Address; data: Hex } {
  const { raffle, seller, nft, tokenId, terms, permit } = input;
  const listing = encodeAbiParameters(parseAbiParameters("bytes listing, uint256 expiresAt, bytes permit"), [
    encodeListing(terms),
    permit.expiresAt,
    permit.signature
  ]);
  return { to: nft, data: encodeFunctionData({ abi: nftAbi, functionName: "safeTransferFrom", args: [seller, raffle, tokenId, listing] }) };
}
