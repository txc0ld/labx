# Application audit

Started 14 November 2026 on branch `audit/app-audit-20261114`. This is a source, test and measurement audit by AI agents, not a formal security audit. Nothing here was verified against a real wallet, a real Safe, real VRF, real mail delivery or the production deployments.

This document is the single record for the ten-area audit. The four area audits from 10 November stay in place as detailed references and are not repeated here:

- `docs/audits/access-control.md` (area 1)
- `docs/audits/security-flows.md` (area 2)
- `docs/audits/frontend-consistency.md` (area 8)
- `docs/audits/state-machines.md` (states, invariants and transition tables for the contract, server and client; areas 3, 5, 6 and 7 in part)

Their open items are carried into the consolidated findings below with their original identifiers.

## Inspected revision and environment

- Revision: `70d7641036555b7d44bfb380699687866416b258` (`main`, equal to `origin/main` when the audit started).
- Application: Next.js 15.5.27 app in `web/` (App Router, viem, Reown AppKit), Foundry contract `contracts/src/LabxRaffle.sol` (Solidity 0.8.24). The contract is deployed on Ethereum mainnet and is immutable, so contract findings get operational mitigations, never source changes.
- Machine: Linux (WSL2), 24 CPUs, 30 GB memory, Node 22.21.1, npm 10.9.4, Foundry and Anvil 1.8.5. Other sessions can share this machine.
- Data: synthetic only. Local tests use the in-memory store, local key pairs, Anvil chains and fake mail and RPC providers. No production database, mail provider, RPC key or wallet was used.
- The Next build loads the ignored `web/.env.local`; its contents were not read.

## Baseline results

Run before any edit, at the inspected revision.

| Check | Command | Result |
|---|---|---|
| Web default suite | `npm --prefix web test` | PASS: 79 files passed, 53 skipped; 1,296 tests passed, 380 skipped |
| Type check | `npx --prefix web tsc --noEmit -p web/tsconfig.json` | PASS |
| Contract build | `forge build --root contracts --sizes` | PASS. LabxRaffle runtime 23,928 bytes (648 under the EIP-170 limit). 69 pre-existing lint warnings: 21 environment-read-across-mutation, 18 block-timestamp, 9 unsafe-typecast, 7 reentrancy-no-eth, 6 reentrancy-events, 4 require-revert-in-loop, 2 non-reentrant-not-first, 1 unused-return |
| Contract tests | `forge test --root contracts` | PASS: 147 passed, 1 skipped (17 suites). The skipped suite is the mainnet fork test, which needs an RPC |
| Deploy driver harness | `contracts/test/mainnet-deploy/run.sh` | PASS: 15 of 15 |
| Production build | `npm --prefix web run build` | PASS with one warning: "Critical dependency: the request of a dependency is an expression" in `ox` (tempo chain support), reached through `viem/chains` from `web/lib/chain/networks.ts`. Shared first-load JavaScript 104 kB; heaviest routes `/piece/[id]` and `/seller/[id]` at 284 kB, `/seller` 270 kB |
| CI on `main` at this revision | GitHub Actions run 42731214427 | PASS: web, contracts, chain integration, browser acceptance shards 1 and 2 |

The opt-in lanes (chain integration and browser) were not rerun locally for the baseline; the CI run above covers them at this revision.

## Method

1. Thirteen read-only investigators covered the ten areas (areas 3, 4 and 9 split into two parts each), each starting from the earlier audits for its area and re-verifying their open items at this revision.
2. Their candidates were merged by root cause across areas.
3. Each actionable finding got a deterministic reproduction written as a regression test (it asserts the correct behavior, so it fails while the defect exists) and, independently, an adversarial reviewer who tried to refute reachability, requirement and severity.
4. A performance mapper ranked suspected bottlenecks, and measurement agents built harnesses that count JSON-RPC requests and bytes at several data sizes on a local Anvil chain.
5. Confirmed defects were fixed in focused changes, each with its regression test failing before and passing after, then reviewed independently against the exact diff.

Severity: high means money or a prize at risk, a duplicate or unrequested transaction, an authorization bypass or a private-data disclosure. Medium means a user or the operator is stuck until someone acts or the page is reloaded, a false success, or persisted data that cannot reconcile. Low means extra clicks, cosmetic issues, operator inconvenience or defense in depth.

## Coverage by area

Each area was investigated at revision `70d7641` by a read-only investigator that started from the earlier audit for that area. "Not inspected" lists what was out of reach or deliberately left; production systems were never contacted.

### 1. Permissions and access control

- Inspected: all 15 route files (13 live, 2 retired with 410), with signatures verified before any store access; the signature layer (`web/lib/request-auth.ts`, `web/lib/chain/messages.ts`, `signatureVerifier` and `verifyWorkflowAuthorization` in `web/lib/chain/server.ts`); every field each route uses is covered by the signature; store key squatting; cron and draw runner authorization; the owner review and Safe flows; client routes `/seller/[id]`, `/review/[id]` and `/piece/[id]` against what the contract enforces; contract roles. Every enforcement point in `access-control.md` still holds at this revision.
- Not applicable: accounts, sessions, cookies and logout (each private request carries its own signature with a deadline at most 600 s ahead); delete operations (the store has only `get`, `set` and `setIfAbsent`; the contract deletes no records); bulk export endpoints (the only download is the browser-generated Safe Transaction Builder JSON with public call data); application realtime channels (the WalletConnect relay socket is inside the wallet SDK).
- Not inspected: production configuration (deployed environment values, whether `BOT_CHECKIN_TOKEN` is set, Vercel's handling of `x-vercel-forwarded-for`), a real Safe, the real WalletConnect relay and real wallets; AppKit's reaction to a WalletConnect session expiry.

### 2. Untrusted input and sensitive data

- Inspected: every body field, query parameter, header and path segment of the live routes to its sinks; the bounded request body reader; store sinks (parameterized SQL on a constant table, `encodeURIComponent` for Upstash, a fixed file path) and key templates; error text returned to clients; server outbound requests (Alchemy, Resend, Upstash, Neon; every server viem client disables CCIP-Read; the server never fetches token URIs); chain and NFT values into rendered content (React text, no raw HTML) and into URLs; client-side sinks (`href`, `src`, `target=_blank`, localStorage parsing); sensitive data in responses, logs, browser storage and the client bundle.
- Not applicable: file uploads, multipart parsing, command execution and dynamic imports from input; cookies and CSRF tokens; server-side fetches of user-supplied URLs; the Next image optimizer (no remote patterns); redirect parameters (the only redirect is the static `/terms` to `/legal`).
- Not inspected: any `.env*` file and the local `.next` output (both could reveal local values); production and preview configuration, logs and provider dashboards; real-browser behavior of CCIP-Read fetches and trailing-dot host names; load behavior of the public routes.

### 3. Data integrity and business rules

- Inspected (money and calculations): the contract's limits, quote, credit, settlement, claims, refunds, cancellation and the ETH path (no overflow found); the deploy scripts' ETH path settings; `fees.ts` (matches the contract's quote and settlement), `validateDraft`, the reader, deadlines, timing texts, deployment policies, action trust, VRF funding and network fee checks; formatting and time (`format.ts`, `deadline.ts` including daylight saving, `LocalTime.tsx`); every UI money path, the seller form and the seller revenue panel.
- Inspected (persisted state): every server store key and its writers (receipts, alerts, runner lease, cursor, low-water mark and last-send record, commitments, agreements, points) and every browser storage key (journal and cleared marker, outcome checkpoints, create records and archives, owner review intents, consent, preferences, watermarks), with related writes, crash windows, uniqueness and record parsing.
- Not applicable: free entries (`claimAmoe` always reverts); the legacy fixed-fee deployment (refused by the app); ETH purchases on mainnet (router, WETH and feed are immutable zero); fee-on-transfer tokens (the payment token is USDC and `buyPack` checks the exact amount received); cross-deployment collisions of server keys that omit chain and contract (separate Vercel projects and databases, and the keys that matter include chain and contract).
- Not inspected: live chain values; production database contents; how real wallets treat a dapp-supplied nonce.

### 4. API contracts and validation

- Inspected: all routes against every client caller of `/api/*` (`web/lib/chain/api.ts` and its callers, the notification feed and bell, profile points, the wallet NFT picker), shared types and validators, signed-message parity between client and server, pagination, error responses and their UI mapping; the external contracts with Alchemy, Resend, Neon, Upstash, the JSON-RPC as used through viem, the Safe Transaction Builder format, Chainlink VRF reads and ERC-721 collections.
- Not applicable: raffle phase enums in API bodies (no route returns a phase); precision loss above 2^53 (no API body carries a token id, raffle id, block number or nonce as a JSON number); CORS (no route sets CORS headers; all callers are same-origin); the retired AMOE routes.
- Not inspected: live behavior of the external services (Alchemy key acceptance, Resend idempotency after a failed first attempt, the production RPC's state retention window, Neon constraint fields); the external bot client for `/api/bot/check-in`.

### 5. Concurrency and duplicate actions

- Inspected: check-then-write sites outside the machines already in `state-machines.md` (points check-in, agreement recording, commitment reservation, receipt slots, wallet NFT rate limits and caches, the public feed cache, owner review intents, consent, watermarks); idempotency scope and expiry of every server and browser key; replay of signed requests within their 600 s window; repeated UI submissions (double clicks, two tabs, back/forward cache, strict-mode effects); per-instance in-memory state.
- Not applicable: sessions and middleware; memory, file and Upstash stores in production (production uses Neon and the code refuses memory and file stores on Vercel).
- Not inspected: the machines already analyzed in `state-machines.md` were not re-derived, only re-checked against this revision and their tests; real Safe, WalletConnect and AppKit behavior with two tabs; cross-tab localStorage visibility guarantees under Web Locks in each browser engine.

### 6. External service failures and recovery

- Inspected: viem transport timeouts, retries and Retry-After handling (`networks.ts`, `browser.ts`, `history-rpc.ts`, `server.ts`, viem 2.57.3 internals); browser RPC use in the service, reader and actions; wallet provider requests and the bounded wallet connector wrappers; owner review discovery and confirmation; metadata fetches and the NFT picker; the public feed, alert and receipt senders; store timeouts.
- Not applicable: Upstash in production; the Safe Transaction Service and other Safe HTTP APIs (none are called); server-side metadata fetches; WebSocket transports and JSON-RPC batching (not used).
- Not inspected: production behavior of publicnode, the Tenderly gateway, Alchemy, Resend, Neon and the WalletConnect relay (rate limits, Retry-After values, edge caching of 503 responses).

### 7. Background jobs and event delivery

- Inspected: the cron configuration (`web/vercel.json`, two five-minute schedules, Node runtime, `force-dynamic`, `maxDuration` 60) and the internal deadlines, which fit inside 60 s; the draw runner scan, step loop, lease, cursor, low-water mark and send path; the notification processor (activation, pages, proofs, retry window, terminal markers, delivery reservations, the connection test); receipt mail; every operator surface (console calls, incident keys, the documented SQL inspection queries, `LAUNCH.md` section 6).
- Not applicable: queues, workers, `waitUntil` or `after`, and server intervals (the two crons are the only background jobs; receipt mail is sent inside the buyer's request).
- Not inspected: Vercel project settings and plan (cron limits, region, Fluid compute, log drains, alert rules); production logs and database contents; live cron behavior on either deployment.

### 8. Frontend consistency and stale data

- Inspected: all of `frontend-consistency.md` and the client part of `state-machines.md`, re-checked at this revision; the catalog and paging (`bench.tsx`, `LiveExplore`, `RaffleCatalog`, `FairnessRecords`); profile history, receipts and points; the notifications feed and bell; the owner review page and queue; the seller studio, seller raffle page, Create and edit flows; the raffle page's refresh, poll, buyer and seller actions; the transaction controls and recovery panel.
- Not applicable: the membership, discount, partner and seatmap pages (static content); the eligibility page (its checkboxes say they are not saved).
- Not inspected: wallet restoration internals in `appkit-provider.ts` (covered by earlier unit tests); purely presentational components.

### 9. Resource lifetimes and cleanup

- Inspected (browser): frame loops, cursor and pixel effects, observers, the intro film's timers and overflow lock, the notification bell's interval and listeners, the raffle page's poll and read counters, the owner review's discovery interval and visibility listener, the automatic transaction checks and their registries, Web Locks in the journal, the outcome owner's listeners, fetch aborts.
- Inspected (server and tooling): Neon (a stateless `neon()` per call, abort timer cleared), Upstash and Resend response bodies, the memory store and file-write queue, file-store temporary files, wallet NFT caches and rate maps (capped and swept), the public feed cache (bounded), timer helpers in the runner and notification code (a probe found no live timer after completion), per-request viem clients, the deploy driver and its harness.
- Not applicable: BroadcastChannel, Web Workers, WebSocket and EventSource in application code; Neon pools and connections (only the stateless HTTP function is used); server intervals.
- Not inspected: the WalletConnect relay socket's lifecycle inside the SDK; the motion library's internals; Vercel's freeze and thaw behavior for work left running after a response.

### 10. Performance and scaling

- Inspected: every critical read path statically (catalog and paging, raffle page and its 15 s poll, the buy flow, account history and receipts, the seller studio, the owner queue, the notification feed and bell, the NFT picker, the API routes, the draw runner scan and the notification processor) and the production build's bundle output.
- Measured: four reproducible harnesses in `web/test/app-audit/perf-*.test.ts` drive the real modules against a counting proxy in front of Anvil or fake nodes and record JSON-RPC requests by method, response bytes, sequential round trips and modeled latency at several data sizes. They run only with `RUN_APP_AUDIT_PERF=1 RUN_CHAIN_INTEGRATION=1`. Results are in the performance section below.
- Not inspected: real RPC behavior (publicnode's protocol, compression, rate and batch limits are UNKNOWN), real browser rendering, and the 15 s poll's long-run cost on a real page.

### Contract lint triage

The 69 forge lint warnings were triaged for money paths. The `unsafe-typecast` casts are bounded: `packCount` is at most `MAX_PACKS` (8), the price feed answer is checked to be positive before `uint256(answer)` in `quoteEthForUsdc`, and `block.timestamp` fits `uint64`. The `reentrancy-no-eth` sites (`escrow`, `claimPrize`, `reclaimPrize`, the ETH path and the VRF request) update state before the external call and are `nonReentrant`. No defect; the contract is immutable in any case.
