import { isAddressEqual, type Address } from "viem";
import type { Api } from "@/lib/raffle/api";
import { permitTypedData, type ListingTerms } from "@/lib/raffle/listing";
import { termsProblem } from "@/lib/raffle/rules";
import { chainTime, deployment, verifier } from "./chain";
import { Refusal } from "./http";
import { settings } from "./raffles";
import { checkNft } from "./trusted-source";

const PERMIT_SECONDS = 15 * 60;

/** Checks an NFT and its terms, and signs exactly what was checked. Only the seller can use the permit, and only for this. */
export async function permitListing(input: {
  seller: Address;
  nft: Address;
  tokenId: bigint;
  terms: ListingTerms;
}): Promise<{ data: Api["POST /api/raffles/permit"]["data"]; now: number }> {
  const [now, live] = await Promise.all([chainTime(), settings()]);
  if (live.paused) throw new Refusal("New raffles are paused right now. Try again later.", 503);
  const problem = termsProblem(input.terms, now, live.feeBps);
  if (problem) throw new Refusal(problem);
  const nft = await checkNft(input);

  const account = verifier();
  if (!isAddressEqual(account.address, live.verifier)) throw new Error("The verifier key is not the one the contract trusts.");
  const expiresAt = BigInt(now + PERMIT_SECONDS);
  const signature = await account.signTypedData(permitTypedData({ deployment: deployment(), ...input, expiresAt }));
  return { data: { permit: { expiresAt, signature }, nft }, now };
}
