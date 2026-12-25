# Notes for counsel

Facts about the product, for legal advice. This is not legal advice, and nothing here has been cleared.

## What it is

LABx is operated by Fantom Labs Pty Ltd (ABN 56 702 056 166, ACN 702 056 166). A seller offers an NFT. Buyers pay USDC, a digital dollar, for packages that give them entries. A random number decides which entry wins the NFT. A seller can limit how many of each package are for sale. Unless they do, there is no limit until the raffle ends. The seller receives the sales minus LABx's 5%. If too few people enter and the seller does not go ahead, everyone is refunded in full.

Sellers are third parties. The older versions sold memberships with bonus entries. This one does not, and has no free way to enter. How the law classes it is the first question below.

labx.art is not open yet. A test version at labx-two.vercel.app runs on Sepolia, a test network whose money and NFTs have no value.

## What people agree to

The rules are in `web/lib/raffle/agreement.ts` and shown at `/rules`. Before buying, a buyer ticks "I'm 18 or older and I accept the raffle rules". Every purchase made on the site records a hash of the rules and their version on the chain. Somebody who calls the contract without the site can record anything there. It is the buyer's statement, not proof of age, identity or place. Counsel has not cleared the text yet. It was written by the engineering side and replaces the older membership terms.

## Questions that need an answer before real money is used

1. Is this a lottery, raffle or gambling service in Australia and in the places buyers live? Which licence or exemption applies, to LABx and to sellers? Which places have to be blocked?
2. Is a tick box enough for age, or is a real check needed?
3. Do sellers need to be identified? Do anti-money-laundering rules apply?
4. Are the rules on final purchases, refunds, and a seller going ahead with fewer entrants enforceable and fair under consumer law? May a raffle sell without a limit, so that nobody knows beforehand how many entries there will be?
5. May LABx take a percentage? How are its fee and sellers' income taxed?
6. What does LABx promise about an NFT when it says "Verified by OpenSea"?
7. Is the privacy notice at `/privacy` right for what is handled: public wallet addresses, short-lived IP addresses and hosting logs? It names the Privacy Act 1988 (Cth) and gives an e-mail address for questions.
8. The partner discounts at `/discounts` cannot be redeemed yet. Are they still offered?
9. The raffle page calls what a package gives "10 Bonus Entries". The package is paid for and holds nothing else. May the page say bonus?
