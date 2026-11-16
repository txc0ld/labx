# LABx security

This describes the version 3 contract deployed on Sepolia at `0x8b0332D0ca48908e174F42eA1b3123e63f3F4327` and the website that uses it. It is not a formal audit or a zero-risk guarantee. See `LAUNCH.md` for release prerequisites and `docs/build/seller-portal-fees-20261007.md` for candidate-specific evidence.

## Assets and authority

The contract holds one escrowed ERC-721 prize per raffle and the USDC membership principal plus the actual processing fee charged per purchase call, the greater of 2.50 USDC or 2% of principal. Settlement moves a separate 2% of gross principal into the fee escrow. Chainlink holds the VRF subscription balance. Server records include private commitments, signed agreements and receipt requests.

| Role | Authority |
| --- | --- |
| Owner | Approve or revoke a draft’s admission after NFT and draw-funding review; pause new sales; update defaults for future openings; propose a coordinator with a one-day delay; manage the immutable optional ETH path's enabled state; reveal alongside the seller. |
| Seller | Create and edit a Draft, escrow, open an approved draft, reveal, claim proceeds and reclaim a cancelled prize. NFT identity cannot change while escrowed. |
| Buyer | Purchase memberships, claim their own refund after cancellation, and claim the NFT if they are the settled winner. |
| Public caller | Close at the published deadline, build the snapshot in bounded batches, start the single draw after its completed nonempty snapshot, settle after reveal or seven days, invoke eligible timed recovery, and transfer the fee only to the pinned treasury. |

A deployed Safe is intended for ownership and treasury. The deploy script checks code presence, but code does not prove Safe implementation, owners, threshold or intended authority. Ownership acceptance and those properties require separate verification. The contract itself does not enforce that every future owner is a Safe.

## Draw integrity and recovery

- Both opening selectors require current owner approval of the exact draft, NFT code hash, opening policy and review generations. Edits, revocation, ownership changes and changes to opening defaults invalidate earlier review, even if values are later restored. Opening also rechecks NFT custody. Approval cannot be changed after Draft and never gates later buyer recovery or claims.
- Opening fixes the NFT, pack economics, sales deadline, terms, treasury and VRF configuration for that raffle. The website uses `openWithPolicy` to reject an opening if the reviewed policy changed. Later admin default changes cannot rewrite an open raffle's policy.
- Closing cannot happen early. Once entries exist, discretionary cancellation is unavailable. A completed empty snapshot and the fixed timeout paths remain recoverable.
- Snapshot batches contain at most 300 lots and omit expired entries. The website uses 100-lot batches. Anyone may request the single draw after a completed nonempty snapshot in Closed. The request must start strictly before `salesEnd + 7 days`. At or after that deadline, anyone can cancel an Open or Closed raffle, including one with an incomplete snapshot.
- The pinned coordinator's result must arrive strictly before `vrfRequestedAt + 7 days`. Late results are ignored even if nobody has aborted yet. At or after the cutoff, anyone can abort and enable refunds. A retry cannot reroll or extend the deadline; the retained selector always reverts.
- Coordinator/request identity is namespaced and used request IDs cannot be reused. A timely result selects from the frozen cumulative entry weights.
- Anyone can settle after a valid reveal, or after the seven-day reveal grace without one. Prize, principal and fees are separate claims to the winner, seller and pinned treasury. Cancellation lets buyers claim their own principal and the seller reclaim the NFT. Processing fees remain owed to the pinned treasury and can be claimed independently of refunds. Historical per-wallet fee totals do not create a refund entitlement.
- Pausing cannot block closing, snapshotting, drawing, settlement, claims or timed recovery for existing raffles.

The commitment binds chain, contract, nonce, token identity, public/private hashes and salt. Revealing proves these hashes; it does not enforce a numeric seller reserve. Private plaintext is never submitted on-chain.

## Trusted dependencies and limits

The pinned coordinator, USDC, prize token, RPC, optional router/oracle and server remain dependencies. A malicious coordinator is not made trustworthy by pinning its address. LABx must review canonical collection provenance, mutable code and transfer restrictions before approving a raffle. A code hash or ownerOf response alone cannot prove authenticity or future transferability. An admitted ERC-721 that later refuses transfers can still trap its prize while independent USDC claims remain available. An operator or network failure can prevent an award and require principal-only refunds; processing fees remain retained. Admission authorizes a draw but does not reserve subscription balance or future gas costs. Fixed expiry rejects even valid late randomness. Transaction inclusion, gas costs, censorship, private-key compromise and software defects prevent any honest zero-risk claim.

Only `escrow` records a prize. `onERC721Received` accepts any ERC-721 safe transfer, and a plain `transferFrom` cannot be refused, so an NFT sent to the contract directly is not a prize and stays there with no recovery path. This is an accepted limitation, unchanged by the mainnet work: never send an NFT to the contract except through `escrow`. Any rescue function needs its own review proving it cannot withdraw an active prize.

The ETH route is off unless router, WETH and the feed are wired at deployment. Their addresses and pool fee are immutable. It checks oracle freshness, slippage and a short transaction deadline, swaps into USDC and refunds change. Refunds after cancellation are denominated in USDC, including for purchases funded with ETH. Keep this route disabled until its actual liquidity and dependencies are verified.

The contract source no longer rejects Ethereum mainnet, chain ID 1. The deployed Sepolia contract was built from earlier source that does. A mainnet deployment goes only through the two stages of `contracts/script/DeployMainnet.s.sol`, described in `LAUNCH.md`. `DeploySepolia` accepts Sepolia only. `APPROVED_DEPLOYMENTS` in `web/lib/chain/deployment.ts` holds the verified Sepolia v3 and mainnet v3 entries, and a build selects only its own chain's entry. Local Anvil overrides require development mode and loopback configuration.

Every new deployment starts paused. Pause blocks opening and purchases, not administration: `approveRaffle`, the owner setters, coordinator proposals and ownership transfer still work while paused. The deployer owns a new mainnet raffle until the Safe accepts ownership, and can unpause it until then. The gate is operational: the deployer key runs only the deployment script, and the Safe accepts ownership before anything else, then verifies the state and unpauses at launch. Acceptance voids approvals the deployer gave to unopened drafts.

## Website and server

- A configured address alone does not authorize writes. The approved manifest must match chain, address, runtime hash, contract version, deployment block and USDC. Two UI confirmations do not establish finality; receipt issuance requires a finalized purchase.
- Owner admission review uses exact zero-value contract calls. Safe proposals and executed transactions are distinct: confirmation requires a canonical successful receipt, matching raffle event and current admission state. The owner workflow must not use a signer EOA as the Safe or weaken financial transaction confirmation.
- Every website transaction is confirmed by the user in their own wallet; the draw runner below is the only server signer. Exact USDC approval is separate from purchase. Accounts, chain, state and amounts are revalidated. A deployment/account-scoped browser journal retains opaque transaction intent and public hash/nonce metadata for explicit recovery after reload. It does not store private commitment payloads or signatures. Storage/lock failure prevents a new send. Clearing browser data, using another device or submitting outside this website remains outside that guard.
- Commitment creation/recovery, agreements, receipts and private records require fresh scoped wallet signatures. Authorization binds origin, chain, deployment and relevant identity. Never place private plaintext, salt, recovered commitment payloads or signatures in browser storage, logs or analytics.
- Agreement text and version determine `PUBLISHED_TERMS_HASH`. A mismatched raffle cannot silently substitute different terms. A wallet signature proves an assertion, not age, personhood or legal enforceability. Routes that check signatures through the RPC client also accept contract-wallet signatures (ERC-1271 and ERC-6492).
- Receipts verify the finalized purchase log, buyer and amounts. The recipient and email payload are immutable after reservation. Idempotent mail retries are bounded; expired or uncertain jobs require reconciliation. This does not prove ownership of an email address.
- Vercel uses Neon (`LABX_STORE=neon`). Durable write failures fail closed. The local file store serializes one process and is not a multiprocess database. Receipt delivery additionally requires Resend configuration.
- AMOE and CAPTCHA entry routes are disabled. The legacy contract entry selector reverts. Historical check-in points confer no entries or privilege; its server token is never public.
- Remote metadata JSON reads are bounded browser requests without credentials, referrers or redirects. Those bounds do not cover the RPC tokenURI response or native image transfer and decoded size. The server does not fetch arbitrary metadata URLs, and its chain reads do not follow CCIP-Read off-chain lookups. Unknown or failed metadata is not replaced with a fabricated listing.
- The draw runner signs with `LABX_KEEPER_PRIVATE_KEY`, a server-only key, on a five-minute cron behind `CRON_SECRET`. It sends only `close`, `snapshot`, `requestRandomness` and `settle` to the approved contract, with zero value and fixed gas and fee caps. Anyone may make those calls, so a leaked key can spend only its own gas, or hold its nonce with a stuck transaction, which pauses the runner; sellers get the manual steps back after 30 minutes. It refuses to run with the owner's, pending owner's or treasury's key, or a Safe signer's or module's, and logs each refusal. It must be a dedicated account: not the VRF subscription owner, and not a seller.

Prior Slither results were triaged under documented trust assumptions; they are not a clean-scan claim or a comprehensive audit of the final application. See the exact revision's independent review and test artifacts.

## Checks

```sh
forge test --root contracts
forge build --root contracts
RUN_CHAIN_INTEGRATION=1 npm --prefix web test
web/node_modules/.bin/tsc --noEmit --project web/tsconfig.json
npm --prefix web run build
npx --prefix web playwright install chromium
node web/test/walletconnect-accessibility.browser.cjs
```

Contract regressions, fuzzing, isolated Anvil flows, browser journeys and independent source review have distinct scopes. Passing one does not prove the others or live readiness.
