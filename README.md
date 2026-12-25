# LABx

NFT raffles. A seller lists an NFT, sets a minimum number of entrants, sets packages with a price and entries, and an end date if they want one. Buyers buy a package. LABx takes 5% of the sales. Chainlink picks the winner, and the NFT is sent to them.

Operated by Fantom Labs Pty Ltd (ABN 56 702 056 166, ACN 702 056 166).

## Where it runs

| | Raffle contract | Site |
| --- | --- | --- |
| Sepolia (test network) | [`0x86450Cb340b5D540E5A65777d9DC1DDa9Fde3dA5`](https://sepolia.etherscan.io/address/0x86450Cb340b5D540E5A65777d9DC1DDa9Fde3dA5), block 12398204 | [labx-two.vercel.app](https://labx-two.vercel.app), for trying LABx with play money |
| Ethereum | Not deployed. [LAUNCH.md](LAUNCH.md) lists what is needed first | [labx.art](https://labx.art), which says that LABx isn't open yet |

The free test NFTs on Sepolia are at `0x75b1db422aa7eeCbE122f35C58855D8f1bEfb43b`. Anyone can mint one on the test site's Sell page.

An older contract is on both networks and is not used. It never held a raffle on Ethereum, where it is paused at `0xef27306567a5ADA354fe9403008D041d0b468213`, and holds nothing on Sepolia.

## How it works

- **List: one confirmation.** The seller sends the NFT to the raffle contract with its terms and LABx's signature, which the server gives only for NFTs a trusted source vouches for. The raffle is live in that same transaction.
- **Buy: one signature.** The buyer signs a USDC payment that only this purchase can use. LABx sends it, so the buyer needs no ETH.
- **Draw, pay out, refund: nothing to do.** LABx's server looks at every raffle once a minute and takes the next step. The contract lets anyone take the same steps, so raffles never depend on LABx.

The contract is `contracts/src/LabxRaffleV4.sol`. [SECURITY.md](SECURITY.md) has what always holds, who can do what, and what remains. [LEGAL.md](LEGAL.md) has the facts for a lawyer.

## Run it

With [Node.js](https://nodejs.org) 24 and [Foundry](https://getfoundry.sh):

```sh
./dev
```

That is a whole LABx on your computer: a chain of its own, a raffle of every kind, wallets of buyers and a seller with play money, and draws and payouts that happen by themselves. It needs no key, no account and no test network.

`npm --prefix web run dev` shows the raffles on Sepolia instead, read from a public node. Buying and listing there also need the server's keys: see `.env.example`.

## Check it

```sh
./check         # what most changes need, in about a minute
./check all     # everything, with whole raffles in a real browser and the contracts broken on purpose
./check live    # a whole raffle on the test site, with test wallets of your own
./check phone   # a purchase through a phone's wallet, over the real WalletConnect
```

The browser tests need `npx playwright install chromium` once, from `web`.

```sh
# From contracts: whole raffles on copies of both live networks, with the real USDC, Chainlink and NFTs.
MAINNET_RPC=<url> SEPOLIA_RPC=<url> forge test --match-contract ForkTest
# From web, after ./check browser: a picture of every page in every state.
LOOK=<folder> npx vitest run test/site/look
```

## Earlier versions

Versions 1 to 3 sold memberships with bonus entries. Their contracts and code are in this repository's history, last at `a13fbb8`. The design documents, reviews and audits of all versions are there too, last at `e93c189`.
