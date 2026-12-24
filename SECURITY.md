# Security

What protects a raffle, who can do what, and what remains. This is not a formal audit. [The contract's design](docs/build/raffle-v4-20261224.md) has the full list of rules and limits.

## Who can do what

| | Can | Cannot |
| --- | --- | --- |
| LABx's Safe, the contract's owner | Pause new listings and purchases, set the fee for new raffles (10% at most), choose where LABx's fee goes, replace the listing key, cancel a raffle before its draw, which refunds everyone | Take an NFT or a buyer's money, add entries, change a listed raffle, choose or change a result, stop a draw, payout or refund |
| The listing key, on the server | Vouch for a listing. The seller still has to send it | Anything else. If it leaks, someone could list an NFT LABx has not checked. The Safe replaces it with `setVerifier` |
| The runner's wallet, on the server | Pay for draws, payouts, refunds and purchases | Anything a stranger could not do too. If it leaks, its ETH is lost |
| A seller | List, go ahead with fewer entrants, cancel until the minimum is met | Enter their own raffle from the same wallet, change terms, back out after the minimum is met |
| A buyer | Buy | Leave, or sell or move entries |
| Anyone | Draw, pay out, call off a stuck raffle, refund, send held money to its owner | |

## The site

- The contract's address is in the source. No setting can point the site at another one.
- The server signs a listing only after it has checked, on the chain and with a trusted source, the exact NFT, seller and terms it signs. A source that cannot be asked, or answers unclearly, never counts as a yes.
- A signed purchase names the buyer, raffle, package, quantity, rules and expiry. It can be collected once, by that raffle only. LABx cannot change it.
- Before a draw, the runner works out every entry, entrant and amount again from the purchases, and does not draw if anything is off.
- Everything that comes from a visitor is checked field by field. The server opens no address that a visitor or a token chooses. Logs hold the kind of an error, never its text, an address of a node or a key.
- There are no accounts and there is no database.
- Pages cannot be framed by other sites.

## What remains

- A collection can stop its tokens from moving, or lie about who owns them. Only listing verified collections helps against that. If a prize cannot be sent for three days, everyone is refunded.
- One person can use several wallets, and a seller can buy from their own raffle with another one, for LABx's 5%. No contract can prevent that. The site states a buyer's chance as if every package sells.
- The raffles depend on USDC, Chainlink and Ethereum. Circle can block an address. A payment it blocks waits in the contract for its owner.
- The older contract on Ethereum is paused and unused, and holds nothing.

## Reporting a problem

Write to the operator, Fantom Labs Pty Ltd, before making it public.
