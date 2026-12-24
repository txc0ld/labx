# Security

What protects a raffle, who can do what, and what remains. This is not a formal audit. The tests in `contracts/test/v4` prove what is said here about the contract, with the real tokens, with hostile ones, and with the contract broken on purpose.

## What always holds

- A raffle ends once. Either the winner has the NFT and the seller the sales minus LABx's share, or every buyer gets back exactly what they paid and the seller gets the NFT back.
- The contract holds the NFT and the USDC of every raffle that is not over.
- Nothing about a raffle changes after it is listed. Nobody can buy after its end, and it cannot be drawn before its end, or below its minimum unless the seller went ahead.
- The winner follows only from Chainlink's number and the purchases, which are final once the draw is requested. There is one request for each raffle. An answer after three days is ignored, so nobody can choose between a result and a refund.
- Once its sales are over, anyone can bring a raffle to its end without LABx. A pause stops no draw, payout or refund.
- A payment that cannot be delivered waits for its owner. An NFT that cannot be delivered for three days leads to refunds. Neither holds up anybody else.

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

- A collection can stop its tokens from moving, lie about who owns them, or take one back later. Only listing verified collections helps against that.
- One person can use several wallets, and a seller can buy from their own raffle with another one, for LABx's 5%. No contract can prevent that. The site states a buyer's chance as if every package sells. A raffle in which a package has no limit has no such worst case, so its page says that the chance gets smaller as more are sold.
- A buyer's money is held while the raffle sells, for at most 180 days. After that anyone can end every wait: at once if the raffle is below its minimum, and after three days if nobody draws, Chainlink does not answer or the NFT cannot be delivered.
- A wallet that is a contract receives the NFT it wins, whether or not it can move it on.
- An NFT sent to the contract without a listing starts no raffle. The Safe can send it back with `returnStrayNft`.
- If the Safe changes where LABx's fee goes while a payment to the old address is held, that payment still belongs to the old address.
- The raffles depend on USDC, Chainlink and Ethereum. Circle can block an address. A payment it blocks waits in the contract for its owner. If Chainlink retires its contract, raffles that wait for a draw end in refunds, and a new raffle contract is needed.
- The older contract on Ethereum is paused and unused, and holds nothing.

## Reporting a problem

Write to the operator, Fantom Labs Pty Ltd, before making it public.
