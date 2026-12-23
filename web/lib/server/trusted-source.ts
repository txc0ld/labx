import { isAddressEqual, type Address } from "viem";
import type { NftView } from "@/lib/raffle/api";
import { nftAbi } from "@/lib/raffle/contract";
import { network } from "@/lib/raffle/deployments";
import { chain, deployment, refusal, strangers } from "./chain";
import { kindOf, log, Refusal } from "./http";
import { describeNft, fromOpenSea, isLabxCollection } from "./nft";
import { openSeaCollection, openSeaEnabled, openSeaNft, openSeaWallet, type OpenSeaNft } from "./opensea";

const ERC721 = "0x80ac58cd";
const ENUMERABLE = "0x780e9d63";
/** EIP-5643, for NFTs that run out. */
const EXPIRING = "0x8c65f84d";

/** Well-known collections whose tokens cannot be a prize, however genuine they are. */
const UNSUITABLE = new Map<string, string>([
  ["0x57f1887a8bf19b14fc0df6fd9b2acc9af147ea85", "ENS names expire, so they can't be raffled."],
  ["0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e", "Uniswap positions can be blocked from moving, so they can't be raffled."]
]);

/**
 * Decides whether LABx vouches for an NFT, and describes it. Refuses with a reason when it does not. Throws when the chain
 * or the trusted source cannot be asked, because "unknown" must never become "verified".
 */
export async function checkNft(input: { seller: Address; nft: Address; tokenId: bigint }): Promise<NftView> {
  const { seller, nft, tokenId } = input;
  const read = { address: nft, abi: nftAbi } as const;
  const supports = (id: typeof ERC721 | typeof EXPIRING) =>
    strangers()
      .readContract({ ...read, functionName: "supportsInterface", args: [id] })
      .catch(refusedAs(null));

  if (!(await chain().getCode({ address: nft }))) throw new Refusal(`There's no NFT collection at that address on ${network.name}.`);
  const [isErc721, expires, owner, admin] = await Promise.all([
    supports(ERC721),
    supports(EXPIRING),
    strangers()
      .readContract({ ...read, functionName: "ownerOf", args: [tokenId] })
      .catch(refusedAs(null)),
    strangers()
      .readContract({ ...read, functionName: "owner" })
      .catch(refusedAs(null))
  ]);
  if (!isErc721) throw new Refusal("LABx raffles one-of-one NFTs (ERC-721). This isn't one.");
  if (!owner) throw new Refusal("That NFT doesn't exist.");
  if (isAddressEqual(owner, deployment().raffle)) throw new Refusal("That NFT is already in a raffle.");
  if (!isAddressEqual(owner, seller)) throw new Refusal("The connected wallet doesn't own that NFT.");
  if (isLabxCollection(nft)) return describeNft(nft, tokenId);

  if (network.test) throw new Refusal("On this test site, only LABx's free test NFTs can be raffled.");
  const unsuitable = UNSUITABLE.get(nft.toLowerCase());
  if (unsuitable) throw new Refusal(unsuitable);
  if (expires) throw new Refusal("This NFT expires, so it can't be raffled.");
  if (expires === null) throw new Refusal("This collection doesn't say whether its NFTs expire, so LABx can't verify it.");
  // Whoever runs a collection could stop the winner from receiving the NFT.
  if (admin && isAddressEqual(admin, seller)) throw new Refusal("You run this collection, so someone else has to vouch for it. Ask LABx.");
  if (!openSeaEnabled()) throw new Error("There is no trusted source to ask.");
  const found = await openSeaNft(nft, tokenId);
  if (!found) throw new Refusal("OpenSea doesn't know this NFT, so LABx can't verify it.");
  const vouched = await openSeaVouches(found);
  if (typeof vouched === "string") throw new Refusal(vouched);
  return vouched;
}

/** A question the contract refuses or does not understand gives `value`. Any other failure stays a failure. */
function refusedAs<T>(value: T) {
  return (error: unknown): T => {
    if (!refusal(error)) throw error;
    return value;
  };
}

/** Describes an NFT OpenSea vouches for, or says why it does not. Both come from the same answers. */
async function openSeaVouches(nft: OpenSeaNft): Promise<NftView | string> {
  if (nft.standard !== "erc721") return "LABx raffles one-of-one NFTs (ERC-721). This isn't one.";
  if (nft.flagged) return "OpenSea has flagged this NFT, so it can't be raffled.";
  if (nft.expires) return "This NFT expires, so it can't be raffled.";
  const collection = await openSeaCollection(nft.collection);
  if (!collection?.verified) return "OpenSea hasn't verified this collection, so it can't be raffled.";
  if (!collection.contracts.some(contract => isAddressEqual(contract, nft.contract)))
    return "This NFT isn't from the contract OpenSea has verified, so it can't be raffled.";
  return fromOpenSea(nft, collection);
}

const MOST_SHOWN = 60;

/** The NFTs in a wallet that can probably be raffled, to choose from. The check above decides. */
export async function walletNfts(account: Address): Promise<NftView[]> {
  const [own, verified] = await Promise.all([labxNfts(account), !network.test && openSeaEnabled() ? openSeaNfts(account) : []]);
  return [...own, ...verified].slice(0, MOST_SHOWN);
}

async function labxNfts(account: Address): Promise<NftView[]> {
  const held = await Promise.all(
    network.collections.map(async contract => {
      const read = { address: contract, abi: nftAbi } as const;
      const listable = await strangers()
        .readContract({ ...read, functionName: "supportsInterface", args: [ENUMERABLE] })
        .catch(refusedAs(false));
      if (!listable) return [];
      const count = Number(await chain().readContract({ ...read, functionName: "balanceOf", args: [account] }));
      // The newest first, which is what someone who has just minted one is looking for.
      const places = Array.from({ length: Math.min(count, MOST_SHOWN) }, (_, i) => BigInt(count - 1 - i));
      const ids = await Promise.all(
        places.map(i => chain().readContract({ ...read, functionName: "tokenOfOwnerByIndex", args: [account, i] }))
      );
      return Promise.all(ids.map(tokenId => describeNft(contract, tokenId)));
    })
  );
  return held.flat();
}

async function openSeaNfts(account: Address): Promise<NftView[]> {
  const found = (await openSeaWallet(account)).filter(({ contract }) => !UNSUITABLE.has(contract.toLowerCase()));
  const answers = await Promise.all(
    found.map(nft =>
      openSeaVouches(nft).catch(error => {
        log("opensea-failed", { what: "collection", reason: kindOf(error) });
        return null;
      })
    )
  );
  return answers.filter(answer => answer !== null && typeof answer !== "string");
}
