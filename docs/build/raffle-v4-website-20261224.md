# Raffle v4: the site and its server

Written on 24 December 2026, first as the plan and then corrected to what was built. [The contract's design](raffle-v4-20261224.md) comes first: it has the owner's seven rules, the states and the limits.

## The product, as the owner put it

A seller lists an NFT, sets a minimum number of entrants, sets packages (price and entries) and an end date if they want one. Buyers buy a package. LABx takes a percentage. Chainlink picks the winner. The NFT is sent to the winner.

Judge every screen by that. If a word, a step or a choice does not help a seller list or a buyer enter, leave it out. The owner's standing rules:

- It must be simple for sellers and buyers.
- Listing is one wallet confirmation. Buying is one, two at most.
- Never ask anyone to paste a transaction hash. The site works out what happened from the chain.
- The wallet handles gas. The site sends no gas limit and no fee.
- Nothing comes from the old contract or from code written for it.
- Remove everything that is not needed.
- A seller can say privately what they want for the NFT, and gets the minimum, prices and amounts suggested from it.
- Every raffle has to be beyond doubt: real entrants, real entries, and nobody leaves after buying.

## How data flows

The server reads the chain. The browser talks to the site's own API and to the wallet, and to nothing else. `web/lib/raffle/api.ts` has the type of every route.

- The server remembers what it read for 4 seconds and the edge for 3. Pages arrive with the raffles already in them. A read that fails is answered with the last good one for up to a minute.
- Reads that belong together go out as one call, so that they describe one block. Public nodes are many machines that can be a block apart, so everything a visitor is told about their money comes from a single call (`oneBlock` in `chain.ts`). `now` in every answer is the chain's time. "Ended" follows it, not the visitor's clock.
- Questions to a contract that somebody else wrote go out on their own (`alone`). One that uses up all the gas can then only spoil its own answers. Purchases are tried on their own too, so that no buyer is refused because of what another one is trying.
- After a wallet action the page asks the API until the chain shows the result. The state of the raffle and of the account is the only truth.

## Server (`web/lib/server`)

One network per deployment, chosen by `NEXT_PUBLIC_CHAIN_ID`. The contract's address, LABx's own collections and the test NFTs are in the source, in `web/lib/raffle/deployments.ts`, never in a setting. On a network without a contract every page says that LABx is not open there yet.

**The trusted-source check** (`trusted-source.ts`). From the chain: the contract has code and is an ERC-721, and the seller owns the token now. Then someone must vouch for the collection:

1. LABx's own list. On a test network nothing else can be raffled.
2. OpenSea on Ethereum, with `OPENSEA_API_KEY`: the collection's status is `verified`, it lists exactly this contract, and neither it nor the token is disabled or suspicious.

It also refuses a seller who is the collection's `owner()`, because they could stop the transfer after seeing the winner, tokens that expire (EIP-5643, OpenSea subscriptions, ENS names), and Uniswap v4 positions. A source that cannot be asked, or an answer that leaves something open, is never a yes.

**Permit** (`permit.ts`). After the check above and `termsProblem` (at least 1 USDC in whole cents, no package with more than 5 times the entries for the money of another, the contract's current fee), it signs exactly the fields it checked, for 15 minutes. It refuses to sign when its key is not the contract's `verifier()`.

**Purchase** (`purchase.ts`). Asks everything in one call, so that the answer is about one block: its time, whether USDC has seen this very payment, and what `buyFor` would do. A payment that was used is never sent again. A refusal is told in plain words. It is a 410 when it can never change, as for a raffle that is over or sold out, and a 409 when it can, as during a pause. Otherwise it sends `buyFor` from LABx's wallet.

LABx pays for at most 800,000 gas, several times what a purchase takes, because a buyer's wallet can be a contract that USDC asks to check the signature. It pays for a purchase only when 0.02 ETH stay for draws, payouts and refunds, counting everything that is still on its way. Otherwise the buyer can send the same purchase from their own wallet.

**What became of a purchase** (`/api/raffles/[id]/entrants/[address]?payment=`). The buyer's entries, what they let the contract take, and whether that payment was used, from one block. Entries come in the same moment as their payment, so there are exactly four answers: used and the entries are there, it went through. Used without them, it is closed: the buyer cancelled it with USDC, or the chain has taken back an earlier purchase. Not used and past its 15 minutes, it can never be charged. Not used yet, wait.

**Sending** (`chain.ts`). LABx's server is its own wallet here, so it sets the gas and the fee. If another server took the nonce, it reads it again. A call that is still on its way is not sent a second time by the same server.

**The draw runner** (`runner.ts`, `/api/cron/raffles`, every minute, behind `CRON_SECRET`). For every raffle, `nextStep` says what it needs:

| Step | Action |
| --- | --- |
| draw | Works the raffle's books out again (`bookProblems`). If anything is off it does not draw. Otherwise `draw`, with Chainlink's fee for the most the transaction can pay for gas. The change comes back |
| settle | `settle`. After a failed delivery it tries on every run |
| cancel | `cancel` |
| refund | `refund` for buyers who still have something paid in, 50 at a time, at most 500 in one run |
| return-nft | `returnNft` |

The raffle that has waited longest goes first. A run stops starting steps after 40 seconds and the next one carries on. One raffle that fails or cannot be read never stops the others. It depends on no record of its own.

**Mail to LABx** (`mail.ts`, Resend, off without its settings): each new raffle once; and at most once a day, a raffle that is stuck, does not add up or cannot be read, one that has needed the same step for over 10 minutes, a runner with less than 0.02 ETH, which no longer pays for purchases, or less than 0.01, which has stopped, and a runner that cannot run at all. How long something has lasted is read from the chain as it was 50 blocks ago, so a server that has just started knows it too. No raffle waits for a mail.

**Limits.** Every route has one for each address, high enough for an office behind a single one. Every body is read with a cap and parsed field by field. Errors say what the person can do. Logs hold the kind of an error only.

## Pages

[`DESIGN.md`](../../DESIGN.md) has the words, the look and the layout.

**`/`** What LABx is, in one sentence and one drawing. Then open raffles, the soonest to end first, and past ones. A card shows the picture, name, lowest price, end, and progress towards the minimum.

**`/raffle/[id]`** One panel says what is happening, to whoever is looking:

| State | Buyer or visitor | Seller |
| --- | --- | --- |
| On sale | Packages, quantity, total, the chance as if every package sells and then as of now, the rules to accept, one button | Sales, their share, "Go ahead with 12 entrants", "End and pick a winner" or "Cancel raffle" when each applies, and what happens if they do nothing |
| Ended | "Picking the winner" | The same |
| Won | "You won!", or who won | "Sold", and what they receive |
| Called off | Whether their money is on its way or back | Whether the NFT is on its way or back |

"Check this raffle" shows who holds the NFT, who vouches for it, every entrant with their entry numbers, whether it all adds up, and how the winner follows from Chainlink's number. All of it is worked out in the visitor's browser, once someone opens it. The list of purchases is read once and again only when somebody has bought.

**Buying** (`usePurchase.ts`, `attempts.ts`). One signature. What keeps anyone from paying twice:

- One purchase at a time for each raffle and buyer, across all tabs (a browser lock).
- It is remembered before anything is sent, and carried on after a reload, a lost answer or in another tab, until the chain says what became of that very payment. So a purchase never gets stuck, and the entries of one are never taken for those of another.
- The browser remembers the most entries it has seen the buyer hold. Nobody ever has fewer, so an answer from a node that is behind changes nothing.
- When LABx refuses a purchase that it may already have sent once, that only settles it if the refusal can never change. Otherwise the first try can still arrive, so the page keeps the purchase until its payment has expired and says until when that is.
- What became of a purchase is told even when the raffle has ended meanwhile.
- The wallet is asked for a transaction once and directly. Only a clear no counts as a no. Any vaguer error leaves the purchase open, because the payment may be on its way (`problemOf` in `wallet.ts`). Listing and the seller's buttons follow the same rule.
- Everything is checked for the buyer who started it. If the wallet turns to another account, nothing more is sent for the first one.
- A signed purchase can be collected once. If LABx cannot be reached, the buyer can send the same one from their own wallet.
- A wallet that cannot sign a payment gets two steps: allow the exact price, then buy.

A package that sells out is never replaced by another one without the buyer choosing it.

**`/sell`** One page: the NFT (from the wallet or a pasted link, checked at once), the least the seller would accept, packages, rules. The least amount fills in the rest (`suggest.ts`) and never leaves the page. "You receive" always shows the least once the minimum is met, and the most. If the numbers fall below what the seller wants, one button repairs them.

**`/my`** Raffles entered and raffles selling. Money that USDC refused to deliver waits here with a button.

**`/how-it-works`, `/rules`, `/privacy`, `/about`, `/discounts`.** `/rules` shows exactly the text whose hash every purchase records (`agreement.ts`). It is a draft for counsel.

**The wallet** (`web/lib/wallet`). Browser wallets are found by EIP-6963 and used directly. A page load never makes a wallet open. Phone wallets use WalletConnect's own provider, which is only loaded when someone chooses it. A wallet on another network is asked to switch when something is about to be signed or sent.

**Old addresses** lead to the pages that replaced them (`next.config.ts`). The intro film described memberships and is gone. It is in the history at `a13fbb8`, with the old logo and pictures.

## Tests

- `npm test`: the pure parts, such as amounts, chances, suggestions and rules.
- `npm run test:chain`: the server's routes and the runner against the compiled contract on a local chain, with nodes that fail, two servers at once, raffles that get stuck, and every unclear answer from OpenSea.
- `npm run test:browser`: whole raffles in Chromium with a test wallet. Every request to the wallet is counted. Reloads, lost answers, two tabs, two accounts and two wallets are in there, and every page at 320, 390, 768 and 1440. So are the slider, the keyboard's place while a purchase is paid, and that the machine comes to rest.

88 deliberate faults in the server and the pages, one at a time, are each noticed by a test. The test chain bundles its reads through Multicall3, as the public networks do.

Not covered: a real phone through WalletConnect, and OpenSea's real service, which needs a key.

## Reviews

- **Server, 24 Dec, Codex (gpt-6.2-astra, high), at `c073401`: NOT READY.** All accepted and fixed: a repeated purchase that said nothing was charged when it had been, one unreadable raffle that stopped the runner, unclear answers from OpenSea, labels from a second lookup, reads from two blocks, late limits. Repeated sends are avoided within one server; between servers they can still waste the gas of a refused call.
- **Pages, 24 Dec, Codex (gpt-6.2-astra, high), at `a139970`: NOT READY.** All accepted and fixed: two tabs or a reload could lead to a second purchase, checks that followed the wallet to another account, a late wallet that replaced a newer one, a package swapped for the buyer, numbers that could change while listing, and sentences that promised more than the page knew.
- **Pages again, 24 Dec, Codex (gpt-6.2-astra, high), at `c01701d`: NOT READY.** Accepted and fixed: an error from the wallet after a payment had gone out, a payment nobody confirmed that was forgotten after 45 seconds, "it was sent" when the page could not know, wording about the fee, requests without a time limit, and an expired purchase that kept being retried. Declined: refusing to sell in browsers without tab locks (from before 2022) or without storage, because the wallet still shows every payment before it goes out, and moving records of a format that was never released.
- **Buying once more, 24 Dec, Codex (gpt-6.2-astra, high), at `e74b1d4`: NOT READY.** All accepted and fixed: a wallet's "request reset" that counted as a no, "it was sent to your wallet" before the page could know, a payment cancelled with USDC that never went away if the buyer had made the same purchase before, "no ETH" and "5%" without their conditions, and questions to strangers' contracts that shared one call with everyone else's.
- **Buying, the fixes, 24 Dec, Codex (gpt-6.2-astra, high), at `d8bf51d`: NOT READY.** All accepted: the wallet library asked a second time in another way after some errors, entries from an earlier purchase could stand for a refused one after a reload, and the time and the entries in one answer could be from two blocks once there are more than about 100 raffles. All of these came from drawing conclusions about one payment from general numbers. The page now asks what became of that very payment, and the server answers from one block.
- **Each payment by itself, 24 Dec, Codex (gpt-6.2-astra, high), at `754b83d`: NOT READY.** Accepted and fixed: an older number of entries after a reload, a no to a repeated purchase while the first try may still be on its way, two buyers' trials that shared one call, an account's answer that could miss the newest raffle, and messages to sellers that promised what was not certain. Not done: reading USDC's events to tell a collected payment from a cancelled one. It would make every purchase depend on a node's logs, for the sake of someone who cancels a payment by hand while they buy the same on another device and a node is behind. They would lose no money.
- **The same again, 24 Dec, Codex (gpt-6.2-astra, high), at `839aa7b`: NOT READY.** All accepted and fixed: a purchase confirmed by its receipt did not raise the number of entries the browser remembers, "nothing was charged" after 45 seconds in which nothing could be read, a payment called cancelled when the chain had taken back an earlier one, and a wrong reason when two tabs collect the same money.
- **The whole product, seen for the first time, 24 Dec, Claude (Opus 5.6, high), at `839aa7b`: READY WITH FIXES.** The owner's requests are met, and there is no way to take a prize or USDC. All accepted and fixed: a contract wallet could make LABx pay for up to 15 million gas for each purchase, trouble that lasted without a mail to LABx, a buyer who confirmed after the end was not told what happened, a pause that nobody could see, no link to test ETH, and two sentences missing in the rules.
- **The fixes, 24 Dec, Codex (gpt-6.2-astra, high), at `d1c4946`: NOT READY.** All nine accepted and fixed. The one that mattered: 45 seconds after a lost answer a refusal was believed, although the first try could arrive for 15 minutes, so a buyer could be charged after reading that nothing was. A refusal now settles such a purchase only if it can never change. The others: time and refusal came from two calls, purchases on their way could use up what draws need, the margin was not part of the most LABx pays for, how long trouble had lasted was forgotten with the server, slow mails held up raffles, a way to pay was still offered during a pause, one untrue message, and a refund the rules promised that is only possible.
- **The new look, 24 Dec, Claude (Opus 5.6, high), at `c10b8e0`: READY WITH FIXES.** It matches the owner's picture closely. All twelve faults fixed: pressing the slider changed the order, the keyboard lost its place while a purchase was paid, high contrast hid the controls, long lists of purchases were read and drawn again and again, the machine never came to rest, large text was cut off, and the first page led buyers to selling.

## Live on Sepolia

On 24 December the finished site, built for Sepolia and running on a local machine, took a real raffle from listing to payout on the final contract, in a real browser with test wallets. It first failed to list: refusals inside bundled reads were taken for an outage, which the local chain had not shown. That was fixed, and the test chain now bundles its reads too. Four more raffles followed, each after a round of changes, and all were paid out. The transactions of the first are in [the contract's document](raffle-v4-20261224.md#evidence).
