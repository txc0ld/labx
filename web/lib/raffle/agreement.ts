import { keccak256, stringToHex } from "viem";
import { OPERATOR_LINE } from "@/lib/operator";
import { network } from "./deployments";

export const RULES_VERSION = "labx-raffle-2026-12-25";

/** What everyone accepts before they buy. /rules shows exactly this, and every purchase records its hash. */
export const RULES: readonly { heading: string; text: string }[] = [
  {
    heading: "Who runs this",
    text: `LABx is operated by ${OPERATOR_LINE}. These rules are a product draft for counsel, not a legal opinion.`
  },
  ...(network.test
    ? [{ heading: "This is a test", text: `This site runs on ${network.name}, a test network. Its USDC, ETH and NFTs have no value.` }]
    : []),
  {
    heading: "Who can take part",
    text: "You must be 18 or older, and taking part must be lawful where you live. A seller cannot enter their own raffle."
  },
  {
    heading: "What you buy",
    text: "A package gives you a number of entries in one raffle. A seller can limit how many of each package are for sale, and the raffle's page shows how many of those are left. A package without a limit sells until the raffle ends. The more entries are sold, the smaller your chance. A package's price in USDC is all you pay, unless you send the purchase from your own wallet, which also costs the network's fee. LABx's share comes out of the price and is shown on every raffle."
  },
  {
    heading: "Purchases are final",
    text: "Once you have bought a package you are in. You cannot leave the raffle, or sell or move your entries. You get your money back only if the raffle is called off, and then all of it."
  },
  {
    heading: "When a raffle goes ahead",
    text: "Every raffle shows the minimum number of entrants it needs. It goes ahead if it ends with at least that many, or if its seller agreed to fewer while it was still on sale. Each wallet counts as one entrant."
  },
  {
    heading: "When a raffle is called off",
    text: "Everyone is refunded in full, and the NFT goes back to the seller. This happens when a raffle ends with too few entrants, when its seller cancels it before the minimum is met, or when LABx cancels it before the draw. Anyone can also call it off once nothing has moved for 3 days: a raffle that has not been drawn, a draw without an answer, or an NFT that cannot be delivered."
  },
  {
    heading: "The draw",
    text: "After sales stop, Chainlink supplies one random number, and that number decides which entry wins. Nobody can choose it, change it or ask again, including LABx. Anyone can check the result on the raffle's page."
  },
  {
    heading: "The NFT",
    text: "The raffle contract holds the NFT until the draw, then sends it to the winner's wallet. LABx lists only collections that a trusted source vouches for. It does not promise what an NFT is worth, or that its collection will keep working."
  },
  {
    heading: "Selling",
    text: "Listing moves your NFT into the raffle contract. Your prices, minimum and end date cannot be changed after that. When the raffle is drawn you are sent the sales minus LABx's share. If it is called off you get the NFT back."
  },
  {
    heading: "What LABx can and cannot do",
    text: "LABx can pause new listings and purchases, and can cancel a raffle before its draw, which refunds everyone. It cannot take a raffle's NFT or money, and it cannot change a result."
  }
];

export const RULES_HASH = keccak256(stringToHex(JSON.stringify({ version: RULES_VERSION, chainId: network.chain.id, rules: RULES })));
