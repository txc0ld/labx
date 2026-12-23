# Raffle v4: the website and its server

Stage 2 and 3 of [the v4 raffle](raffle-v4-20261224.md). Read that document first: it has the owner's seven rules, the contract's states and its limits.

## The product, as the owner put it

A seller lists an NFT, sets a minimum number of entrants, sets packages (price and entries) and an end date if they want one. Buyers buy a package. LABx takes a percentage. Chainlink picks the winner. The NFT is sent to the winner.

Judge every screen by that. If a word, a step or a choice does not help a seller list or a buyer enter, leave it out. The owner's standing rules:

- It must be simple for sellers and buyers.
- Listing is one wallet confirmation. Buying is one, two at most.
- Never ask anyone to paste a transaction hash. The site works out what happened from the chain.
- The wallet handles gas. The site sends no gas limit and no fee.
- Nothing comes from the old contract or from code written for it.
- Remove everything that is not needed.

## Shared code (already written)

`web/lib/raffle/`: `contract.ts` (ABI, `Deployment`), `raffle.ts` (the `Raffle` type, `nextStep`, `goesAhead`, `sellerCanGoAhead`, `sellerCanCancel`, `mostYouCanBuy`, `sales`, `sellerShare`), `listing.ts` (terms, permit, the seller's transaction), `rules.ts` (`termsProblem`, what may be listed), `suggest.ts` (terms from a private reserve), `books.ts` (who holds which entries, the winning entry, `bookProblems`), `order.ts` (a signed purchase), `read.ts` (chain reads), `json.ts`, `api.ts` (every route's types and `callApi`). `web/test/raffle/chain.ts` starts a local chain with the real compiled contract and helpers. Use these. If one is wrong or missing something, change it and say so.

## How data flows

The server reads the chain. The browser talks to the site's own API and to the wallet, and to nothing else. The API's types are in `web/lib/raffle/api.ts`.

- Reads are cached briefly on the server and at the edge, so pages open with data in the first HTML and no "Loading raffle" wait.
- After a wallet action, the page polls the API until the chain shows the result. The state of the raffle and of the account is the only truth. Nothing is kept in the browser except what is needed to show "confirming" after a reload.
- `now` in every answer is the chain's time. Countdown and "ended" follow it, not the visitor's clock.

## Server

One network per deployment, chosen by `NEXT_PUBLIC_CHAIN_ID` (11155111 today; 31337 only in development on a loopback address). The contract's address is in the source, in `web/lib/raffle/deployments.ts`, never in an environment variable. The RPC is server-only: `LABX_RPC_URL`, with the network's public RPC as the default. Batch reads through Multicall3.

**The trusted-source check** (`web/lib/raffle/trusted-source.ts`). Input: seller, NFT contract, token ID. From the chain: the contract has code and is an ERC-721, and the seller owns the token now. Then a source must vouch for the collection:

1. LABx's own list, `LABX_TRUSTED_COLLECTIONS` (comma-separated addresses).
2. OpenSea on mainnet, with `OPENSEA_API_KEY`: the collection is verified, and the token is not disabled or flagged as suspicious.

Outcomes are verified, not verified (with a plain reason) and unavailable (a source failed; never permit). Also refuse, unless the collection is on LABx's list: a seller who is the collection's `owner()`, because they could block the transfer after seeing the winner; tokens that expire, such as ENS names; and collections that refuse transfers while something else is going on inside them, such as Uniswap v4 positions. Check OpenSea's current API documentation for paths and field names. Fixed hosts only, a timeout, a bounded response size, no secrets or upstream text in logs or answers.

**LABx's rules for terms** (`termsProblem` in `web/lib/raffle/rules.ts`, the same on the page and the server): what the contract itself needs, a price of at least 1 USDC in whole cents, no package that gives more than 5 times the entries for the money of another, and the contract's current fee.

**Permit.** After both checks, encode the listing from the fields that were checked, never from bytes the browser sent, and sign `permitTypedData` with `LABX_VERIFIER_PRIVATE_KEY`, valid for 15 minutes of the chain's time. Refuse if the key's address is not the contract's `verifier()`, and log that once per request without the key.

**Purchase.** Sends `buyFor` from the server's wallet, `LABX_KEEPER_PRIVATE_KEY`. Simulate first and turn the contract's or USDC's reason into plain words. An order can be collected once, so sending it again is safe: that is how a lost send heals. No lock and no stored nonce. If the node says the nonce is taken, read it again and retry a few times.

**The draw runner** (`/api/cron/raffles`, every minute, behind `CRON_SECRET`). For every raffle, `nextStep` says what it needs:

| Step | Action |
| --- | --- |
| draw | `draw`, paying Chainlink's fee for the gas price sent |
| settle | `settle`. After a failed delivery, keep trying on every run and send only when a simulation says the NFT will move or the 3 days are over |
| cancel | `cancel` |
| refund | `refund` for buyers who still have something paid in, up to 50 at a time |
| return-nft | `returnNft` |

Before it draws, it reads every purchase and runs `bookProblems`: the entries, entrants, packages and money worked out again from the purchases must match the contract's totals. If anything is off it does not draw, and logs `books-wrong` with the raffle.

It keeps no state. The contract refuses a step taken twice, so a repeated send costs a little gas and nothing else. One raffle's failure never stops the others. A step that fails is logged with the raffle, the step and a short category, never a key or a raw provider message. If the wallet has under 0.01 ETH, log `low-funds` and send nothing. It logs one line per run.

**A mail to LABx when a raffle is listed**, to `LABX_ADMIN_EMAIL` through Resend (`RESEND_API_KEY`, `RESEND_FROM`): the NFT, the seller, the terms and the link. Sent by the runner for raffles listed in the last 15 minutes, with an idempotency key per raffle, so no state is needed. Missing settings switch it off.

**Limits.** Every route that costs an upstream call or a transaction has a per-visitor limit. Every body is size-limited and parsed strictly. Errors say what the person can do.

## Pages

Keep the brand exactly: the supplied artwork and logo, Basetica body text, uppercase Sixtyfour headings, the light dot-grid and grain background, embossed controls, the metallic package cards (Entry purple, Bronze, Silver, Gold, Platinum lime), the footer. No purple selection blocks in the navigation. Phone layout matters as much as desktop: 320, 390, 768 and 1440 wide. Real labels, visible focus, 44 px targets, reduced motion honoured. `DESIGN.md` has the full rules.

Say raffle, package, entries, entrants, end date, refund. Never escrow, snapshot, contract state, gas, hash, commitment, chain ID, wei, permit.

**Header.** Logo, three links (Raffles, Sell, How it works), and the wallet: "Connect wallet", or the short address with a menu (My raffles, Disconnect). If the wallet is on another network, one button asks it to switch.

**`/` Raffles.** Heading. "Win NFTs. Buy a package, get entries, and Chainlink picks the winner." Two buttons: "See raffles" and "Raffle your NFT". Open raffles first, soonest end first; finished ones under "Past raffles". A card shows the picture, the name, "From 0.50 USDC", the progress towards the minimum with a bar ("12 of 50 entrants", then "Minimum reached · 63 entrants"), and when it ends. The whole card is one link. When nothing is open: "No raffles are open right now." and "Raffle your NFT".

**`/raffle/[id]`.** On a phone the name and status come before the picture. One main panel says what is happening and has at most one main button:

| State | Panel |
| --- | --- |
| On sale | Progress and end ("Ends 28 Dec, 5:00 pm, or when it sells out" / "No end date. Ends when it sells out or when the seller ends it"). The packages as cards: name, price, entries, how many are left. Quantity. The total and the buyer's chance. The 18+ and terms checkbox. "Buy for 10 USDC". Under it: "One confirmation in your wallet. You don't need ETH." Then the two things to know: "Purchases are final. You can't leave a raffle once you're in." and "It goes ahead with 50 entrants, or fewer if the seller agrees. If it doesn't, everyone gets a full refund." |
| The last Entry packages are kept for new entrants | On the Entry card, for someone already in: "The last 3 are kept for new entrants, so the raffle can reach its minimum." Other packages stay on sale |
| Ended, drawing | "Picking the winner. Chainlink usually answers within a few minutes." |
| Won | The winner's short address. For the winner: "You won! The NFT is in your wallet." For the seller: "Sold. 95 USDC was sent to your wallet." |
| Called off | "This raffle was called off. Everyone gets a full refund." For a buyer: "Your 10 USDC is back in your wallet." |

The buyer's chance is stated against every package on sale, because more may sell: "At least a 1 in 240 chance if every package sells. 1 in 12 right now." Never only the flattering number.

A connected buyer always sees what they hold: "You have 3 entries." The seller sees sales so far, their share after LABx's 5%, and what they can do now. Without an end date: "End and pick a winner". Below the minimum: "Go ahead with 12 entrants" ("You'd receive 1,178 USDC. You can't cancel after this."), or, without an end date, "End now with 12 entrants". Until the minimum is met: "Cancel raffle", which says that everyone is refunded and the NFT comes back. If the raffle will be called off unless they act, say when: "Ends tomorrow at 5:00 pm with 12 of 50 entrants. If you do nothing, everyone is refunded and you get your NFT back."

**"Check this raffle"**, on every raffle: the NFT is held by the LABx contract (link), who vouches for the collection, and every entrant with their wallet, package and entry numbers ("Entries 14 to 23"), from `GET /api/raffles/[id]/purchases` and `holdings`. One line on top says what `bookProblems` found: "Everything adds up: 14 purchases, 12 entrants, 52 entries, 640 USDC." After the draw it shows how the winner was picked: Chainlink's number, divided by the entries, what is left, plus one, is the winning entry, and who holds it, with links to the contract and the transactions on Etherscan.

Buying, in order: connect if needed; check the USDC balance ("You have 2 USDC and need 10", with a link to Circle's test USDC faucet on the test network); one signature; "Sending your purchase"; "You're in. 3 entries." If LABx's server cannot send it, offer "Send it from my wallet", which submits the same signed order and needs a little ETH. A contract wallet that cannot sign for USDC, or a wallet that refuses typed data, falls back to approve and buy. A rejection brings the button straight back with "Cancelled in your wallet. Nothing was sent." Two clicks, a reload or a second tab must never buy twice: an order is kept until the chain shows it or it expires, and the button waits for it.

**`/sell`.** One page, four short parts, then the button.

1. **Your NFT.** Pick from the wallet's NFTs, or paste a link (OpenSea, Etherscan, Blur, Magic Eden, LooksRare, Rarible) or a contract address and token ID. The answer appears at once: "Verified collection" with its source, or a plain reason why it cannot be listed.
2. **Your price.** "What's the least you'd accept?" in USDC. "Only you see this. It stays in this browser." It is optional, never sent anywhere and never stored. As it is typed, `suggestTerms` fills in the packages and the minimum below, until the seller changes one of them by hand. After that, "Use our suggestion" does it again.
3. **Packages.** One to five: price in USDC, entries, how many. Starts with three. "Add a package" (`suggestPackage` fills it in), "Remove". Entry is the cheapest, and there must be at least as many Entry packages as the minimum entrants.
4. **Rules.** Minimum entrants, with "If fewer people enter, everyone is refunded and you get your NFT back, unless you choose to go ahead." End date: "No end date" or a date and time in the seller's own time zone.

A summary stays in view: "If it goes ahead, you receive at least 1,045 USDC. If everything sells, 2,147 USDC. After LABx's 5%." When the first number is below the price in part 2: "That's less than the 1,000 USDC you want", with one button that repairs it, "Ask for 110 entrants" (`entrantsFor`, raising the number of Entry packages if needed).

"List raffle". Under it: "One confirmation. Your wallet will show your NFT being sent to the LABx raffle, where it stays until the raffle ends." Then straight to the live raffle with "Your raffle is live" and a link to share. Problems show beside the field, in words.

**`/my`.** Two lists: raffles entered (entries, what was paid, the outcome) and raffles selling. If USDC refused a payment, one line and one button: "12 USDC is waiting for you. Send it to my wallet."

**`/how-it-works`.** Buying in three steps, selling in three steps, how the winner is picked, what happens when the minimum is not met, the 5% fee, how to check a raffle yourself, and new to wallets. One screen each on a phone, no more.

**Kept as they are:** `/about`, `/privacy`, `/legal`, `/rules`, `/discounts` and its partner pages, the 404 page. Their wording is updated separately. Do not write legal text.

**Removed:** `/seller`, `/review`, `/profile`, `/eligibility`, `/membership`, `/fairness`, `/notifications`, `/guide`, `/piece`, and every component, route, library, test, fixture and style that only they used. Old addresses redirect: `/guide`, `/fairness`, `/membership` and `/eligibility` to `/how-it-works`; `/seller` and `/seller/*` to `/sell`; `/profile` and `/profile/*` to `/my`; `/piece/*`, `/notifications` and `/review*` to `/`. The intro film no longer covers the home page. It stays in `public/` and is linked from `/about`.

## Tests

- Pure logic: unit tests.
- Routes and the runner: against the real compiled contract on a local chain, including a purchase sent twice, two purchases at once, a node that fails, a raffle that fails while others succeed, and a run that repeats.
- The browser: a whole raffle in Chromium with a test wallet on the local chain: list, buy with one signature, reload in the middle, draw, win, and the refund path; the count of wallet requests asserted at every step; every page at 320, 390, 768 and 1440 without sideways scrolling.
- `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`.
