# Opening on Ethereum

labx.art is the site for Ethereum. It says that LABx isn't open yet until step 6 is done. Raffles run on a test network, at labx-two.vercel.app. Nothing here is done yet unless it says so, and each step needs the owner's decision.

1. **Legal advice.** Paid raffles are regulated almost everywhere, and in some places not allowed. [LEGAL.md](LEGAL.md) has the facts and the open questions.
2. **Signers made for this.** The Safe that will own the contract on Ethereum is `0x97C3C44378571FeE5D11593ee11f26a8626Bdfd1`. Before it owns anything of value, each of its signers should be a key made for it and used nowhere else.
3. **An OpenSea API key.** On Ethereum, OpenSea decides which collections can be raffled. The check is written to OpenSea's documentation and tested against copies of its documented answers. It has not run against the real service yet, because that needs the key.
4. **New keys for the server.** A listing key and a runner's wallet made for Ethereum only, stored in the `labx-mainnet` project on Vercel, which serves labx.art, with ETH for the runner. Never reuse the ones from Sepolia.
5. **A node of its own.** `LABX_RPC_URL`, from any provider. Public nodes refuse requests when they are busy.
6. **Deploy the contract.** Write the script for Ethereum next to `contracts/script/DeployV4.s.sol`, with USDC at `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`, Chainlink's VRF wrapper at `0x02aae1A04f9828517b3007f83f6181900CaD910c`, and the Safe as owner and treasury. The contract's tests already run whole raffles on a copy of Ethereum with these two. It starts paused. Compare its code and settings with the build, verify its source, and add it to `web/lib/raffle/deployments.ts`. With that, labx.art shows raffles.
7. **Open, and run one small raffle first.** Nothing can be listed or bought while the contract is paused, so the Safe calls `setPaused(false)` before it. Raffle an NFT of LABx's own, and buy in it from a phone, too: so far only a stand-in for one has bought on the test site. If anything is not as it should be, the Safe pauses it again.
8. **Tell people.**

## What it costs to run

LABx pays the network's fee for every purchase, draw, payout and refund. A purchase takes about 200,000 gas. On 24 December 2026 that was 4 US cents (0.13 gwei, ETH at 1,514 USD), which LABx's 5% covers for purchases of about 1 USDC and more. At 1 gwei it would be 30 cents, covered from about 6 USDC. If fees rise for longer, raise the lowest package price in `web/lib/raffle/rules.ts`, or have buyers send small purchases themselves, which the site already offers when LABx cannot.

Chainlink's fee is paid per draw, by the runner. The change comes back.

## If something goes wrong

- The Safe can pause new listings and purchases with `setPaused(true)`. Draws, payouts and refunds go on.
- The Safe can cancel a raffle that has not been drawn. Everyone is refunded.
- If the listing key leaks, the Safe replaces it with `setVerifier`. The zero address stops new listings.
- If the runner stops, it mails LABx once a day. Anyone can take its steps from Etherscan meanwhile.
