import { getAddress, isAddress, size, type Address, type Hex } from "viem";
import type { ListingTerms } from "@/lib/raffle/listing";
import type { Order } from "@/lib/raffle/order";
import { TIERS } from "@/lib/raffle/raffle";
import { nonsense } from "./http";

/** Turns what a visitor sent into the types the rest of the server trusts. The site's own pages never send anything else. */

function fields(value: unknown, ...names: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw nonsense();
  const keys = Object.keys(value);
  if (keys.length !== names.length || !names.every(name => keys.includes(name))) throw nonsense();
  return value as Record<string, unknown>;
}

export function address(value: unknown): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) throw nonsense();
  return getAddress(value);
}

function big(value: unknown): bigint {
  if (typeof value !== "bigint" || value < 0n || value >= 2n ** 256n) throw nonsense();
  return value;
}

/** A number in a web address, such as a raffle's id. */
export function decimal(value: string): bigint {
  if (!/^(0|[1-9]\d{0,77})$/.test(value)) throw nonsense();
  return big(BigInt(value));
}

function whole(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw nonsense();
  return value;
}

function bytes(value: unknown, most: number): Hex {
  if (typeof value !== "string" || !/^0x([0-9a-f]{2})*$/i.test(value) || size(value as Hex) > most) throw nonsense();
  return value.toLowerCase() as Hex;
}

export function hash(value: unknown): Hex {
  const found = bytes(value, 32);
  if (size(found) !== 32) throw nonsense();
  return found;
}

function terms(value: unknown): ListingTerms {
  const { endsAt, minEntrants, feeBps, packages } = fields(value, "endsAt", "minEntrants", "feeBps", "packages");
  if (!Array.isArray(packages) || packages.length > TIERS.length) throw nonsense();
  return {
    endsAt: endsAt === null ? null : whole(endsAt),
    minEntrants: whole(minEntrants),
    feeBps: whole(feeBps),
    packages: packages.map(item => {
      const { price, entries, supply } = fields(item, "price", "entries", "supply");
      return { price: big(price), entries: whole(entries), supply: whole(supply) };
    })
  };
}

export function nftRequest(value: unknown): { seller: Address; nft: Address; tokenId: bigint } {
  const { seller, nft, tokenId } = fields(value, "seller", "nft", "tokenId");
  return { seller: address(seller), nft: address(nft), tokenId: big(tokenId) };
}

export function permitRequest(value: unknown): { seller: Address; nft: Address; tokenId: bigint; terms: ListingTerms } {
  const { terms: wanted, ...rest } = fields(value, "seller", "nft", "tokenId", "terms");
  return { ...nftRequest(rest), terms: terms(wanted) };
}

export function purchaseRequest(value: unknown): { order: Order; signature: Hex } {
  const { order, signature } = fields(value, "order", "signature");
  const o = fields(order, "buyer", "id", "packageId", "quantity", "terms", "validBefore", "salt");
  const quantity = whole(o.quantity);
  if (quantity >= 2 ** 32) throw nonsense();
  return {
    order: {
      buyer: address(o.buyer),
      id: big(o.id),
      packageId: big(o.packageId),
      quantity,
      terms: hash(o.terms),
      validBefore: big(o.validBefore),
      salt: hash(o.salt)
    },
    // A contract wallet's signature can be longer than the usual 65 bytes, but not by much.
    signature: bytes(signature, 4096)
  };
}
