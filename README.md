# LABx

NFT raffles. A seller lists an NFT, sets a minimum number of entrants, sets packages with a price and entries, and an end date if they want one. Buyers buy a package. LABx takes 5% of the sales. Chainlink picks the winner, and the NFT is sent to them.

Operated by Fantom Labs Pty Ltd (ABN 56 702 056 166, ACN 702 056 166).

## Where it runs

| | Raffle contract | Site |
| --- | --- | --- |
| Sepolia (test network) | [`0x86450Cb340b5D540E5A65777d9DC1DDa9Fde3dA5`](https://sepolia.etherscan.io/address/0x86450Cb340b5D540E5A65777d9DC1DDa9Fde3dA5), block 12398204 | labx.art |
| Ethereum | Not deployed. [LAUNCH.md](LAUNCH.md) lists what is needed first | A separate Vercel project that says "not open yet" |

The free test NFTs on Sepolia are at `0x75b1db422aa7eeCbE122f35C58855D8f1bEfb43b`. Anyone can mint one on the site's Sell page.

An older contract is on both networks and is not used. It never held a raffle on Ethereum, where it is paused (`deployments/mainnet.json`), and holds nothing on Sepolia. Its source is in this repository's history, at `a13fbb8`.

## How it works

- **List: one confirmation.** The seller sends the NFT to the raffle contract with its terms and LABx's signature, which the server gives only for NFTs a trusted source vouches for. The raffle is live in that same transaction.
- **Buy: one signature.** The buyer signs a USDC payment that only this purchase can use. LABx sends it, so the buyer needs no ETH.
- **Draw, pay out, refund: nothing to do.** LABx's server looks at every raffle once a minute and takes the next step. The contract lets anyone take the same steps, so raffles never depend on LABx.

[The contract's design](docs/build/raffle-v4-20261224.md) has the states, the rules that always hold, the known limits and every review. [The site's plan](docs/build/raffle-v4-website-20261224.md) has the pages and the server.

## What is where

- `contracts/src/LabxRaffleV4.sol`: the raffle contract. `contracts/test/v4`: its tests.
- `web/lib/raffle`: what the site and the server know about raffles. `web/lib/server`: what only the server does. `web/lib/wallet`, `web/lib/site`, `web/components`, `web/app`: the pages.
- [`DESIGN.md`](DESIGN.md), [`SECURITY.md`](SECURITY.md), [`LAUNCH.md`](LAUNCH.md), [`LEGAL.md`](LEGAL.md).
- [`docs`](docs/README.md): the design records, and the history of the older versions.
- `tools/brand-reel`: how the old promotional film was made. The film, the logo and the pictures it needs are in the history at `a13fbb8`.

## Run it

```sh
npm --prefix web ci
npm --prefix web run dev
```

That shows the raffles on Sepolia, read from a public node. Buying and listing also need the server's keys: see `.env.example`.

## Check it

```sh
# The contract. Sepolia charges more for storage than Ethereum, so both sets of rules are tried.
cd contracts
forge test --no-match-contract ForkTest
forge test --no-match-contract ForkTest --hardfork amsterdam
MAINNET_RPC=<url> SEPOLIA_RPC=<url> forge test --match-contract ForkTest   # with the real USDC, Chainlink and NFTs
python3 test/v4/mutate.py                                                  # breaks it on purpose; every break must be noticed

# The site.
cd ../web
npm run format:check && npm run lint && npm run typecheck && npm test
npm run test:chain      # the server against the real contract on a local chain
npm run test:browser    # whole raffles in a real browser, counting every request to the wallet
```

The last two need Foundry, and `npx playwright install chromium` once. `LOOK=<folder> npx vitest run test/site/look` saves a picture of every page in every state.
