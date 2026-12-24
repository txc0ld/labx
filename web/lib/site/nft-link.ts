import { getAddress, type Address } from "viem";

/**
 * Finds the NFT in whatever a seller pastes: a page on OpenSea, Etherscan, Blur, Magic Eden, LooksRare or Rarible, or a
 * contract address and a token number. All of them write the address first and the number after it.
 */
export function readNftLink(text: string): { nft: Address; tokenId: bigint } | null {
  const match = /(0x[0-9a-f]{40})(?:\?a=|[\s/:#,]+)(\d{1,78})(?!\w)/i.exec(text);
  if (!match) return null;
  const tokenId = BigInt(match[2]);
  return tokenId < 2n ** 256n ? { nft: getAddress(match[1].toLowerCase()), tokenId } : null;
}
