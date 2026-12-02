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

## Consolidated findings

Forty-two findings survived merging by root cause; seven more come from the earlier audits' open issues, from an ambiguity the audit reclassified, or from the performance measurements. Severity is the independent reviewer's assessment where it differed from the investigator's, except AA-02, which stays high because it is a duplicate wallet transaction for one intent (its cost is gas: a second NFT approval, or a second escrow that reverts). "Evidence" names the reproduction test, which asserts the correct behavior and failed on the inspected revision, or says the finding rests on a traced execution path. Each finding's full record (trigger, expected and observed behavior, reviewer reasoning) is kept with the audit's working files, outside the repository.

<!-- register:start -->
| ID | Severity | Areas | Finding | Evidence | Status |
|---|---|---|---|---|---|
| AA-01 | high | 8 | A USDC approval that confirms after a reload or route change leaves checkout on the approval step, and the next Buy click approves again (third wallet prompt) | trace, reproduction not run (browser) | Fixed (I-09) |
| AA-02 | high | 8 | Create asks the wallet again for an NFT approval or escrow it already confirmed when the read after that step comes from an RPC node behind it | test `web/test/app-audit/AA-02.test.ts` | Fixed (I-01, I-17) |
| AA-03 | high | 3 | Create recovery looks for a lost draft only at the nonce LABx requested, so a draft the wallet sent at its own nonce and then sped up is missed and a second createRaffle is requested | test `web/test/app-audit/AA-03.test.ts` | Fixed (I-02) |
| AA-04 | medium | 4 | Safe execution confirmation and discovery need contract state at the saved review block, which non-archive RPCs do not serve | test `web/test/app-audit/AA-04.test.ts` | Fixed (I-13) |
| AA-05 | medium | 9 | A Continue whose read overlaps the 4 s pending-send tick stops the chain check for good | test `web/test/app-audit/AA-05.test.ts` | Fixed (I-10) |
| AA-06 | medium | 3 | An outcome checkpoint outlives its journal record when Create's own watch clears that record with a replacement receipt, leaving a permanent unverified row that blocks every TransactionFlow action | test `web/test/app-audit/AA-06.test.ts` | Fixed (I-10, I-17) |
| AA-07 | low | 3, 4 | Receipt email names the tier by its zero-based contract index ('Pack #0 x 2') and formats amounts unlike the site | test `web/test/app-audit/AA-07.test.ts` | Fixed (I-07, I-17) |
| AA-08 | low | 3 | Unlisted raffle pages show 0% fees, a 0.00 USDC minimum and a zero treasury | trace, reproduction not run (browser) | Fixed (I-11) |
| AA-09 | low | 9 | The raffle page discards and reloads its artwork on every raffle re-read, flashing the placeholder | trace, reproduction not run (browser) | Fixed (I-11, I-17) |
| AA-10 | low | 4, 8 | A failed step on the receipts page discards loaded purchases and signed records: Retry asks for every signature again, and Load more after the failure lists only older purchases | trace, reproduction not run (browser) | Fixed (I-14) |
| AA-11 | low | 2 | Privacy page understates what the browser stores and which third parties receive visitor data | trace, reproduction not run (browser) | Open: needs owner sign-off on published privacy text |
| AA-12 | low | 3 | Create accepts a deadline over 180 days or a price over 1,000,000 USDC, asks for the setup signature, then dead-ends | trace, reproduction not run (browser) | Fixed (I-03) |
| AA-13 | low | 1 | The public raffle page offers Cancel to the LABx owner, but the owner is a Safe and LABx refuses every direct transaction from a contract wallet | test `web/test/app-audit/AA-13.test.ts` | Fixed (I-12, I-17) |
| AA-14 | low | 3 | Title error says '80 characters max' while the limit is 80 UTF-8 bytes | trace, reproduction not run (browser) | Fixed (I-03) |
| AA-15 | low | 2 | Browser chain reads follow CCIP-Read lookups that any draft's NFT contract requests | test `web/test/app-audit/AA-15.test.ts` | Fixed (I-06) |
| AA-16 | low | 2 | Unsigned requests make the server read the chain before any authorization, with no rate limit | test `web/test/app-audit/AA-16.test.ts` | Partially fixed (I-04, I-17): unsigned cost reduced, no rate limit |
| AA-17 | low | 2 | The artwork URL filter accepts loopback and .internal names written with a trailing dot | test `web/test/app-audit/AA-17.test.ts` | Fixed (I-06) |
| AA-18 | low | 7 | Notification cron answers a bare 503 with no log line when a run throws, including a fail-closed stop of all new admin alerts | test `web/test/app-audit/AA-18.test.ts` | Fixed (I-05, I-17) |
| AA-19 | low | 4 | A feed page cut short by its range limit returns an event cursor, so the next Load older re-scans and can return nothing | test `web/test/app-audit/AA-19.test.ts` | Fixed (I-04) |
| AA-20 | low | 6 | A lagging node's 'header not found' shows a raffle as 'This raffle was not found.', with raw viem text | trace, reproduction not run (browser) | Fixed (I-11) |
| AA-21 | low | 6 | A failed gas estimate from the RPC is reported as 'This transaction would fail on the network' and ends the automatic purchase | test `web/test/app-audit/AA-21.test.ts` | Fixed (I-11): message only; whether the automatic buy should retry is open |
| AA-22 | low | 6 | Transient RPC failures on the NFT approval and owner reads are read as 'not approved' and 'no owner' | test `web/test/app-audit/AA-22.test.ts` | Fixed (I-01, I-20) |
| AA-23 | low | 8 | A confirmed draft edit and the recovery panel's refresh still re-read without the confirmed block; a draft page keeps the older state until Refresh | trace, reproduction not run (browser) | Fixed (I-01, I-17) |
| AA-24 | low | 8 | Pages mounted after a confirmed transaction read 'latest' with no minimum block (studio, profile lists, owner review); the owner page then offers Approve again | trace, reproduction not run (browser) | Partially addressed (I-17): owner review and studio floors within a page session; reloads unchanged |
| AA-25 | low | 8 | A saved-hash check that once asked for attention keeps the manual panel for the rest of the wallet session | test `web/test/app-audit/AA-25.test.ts` | Fixed (I-10, I-17) |
| AA-26 | low | 6 | Notification reads multiply RPC requests during outages and rate limits instead of backing off | test `web/test/app-audit/AA-26.test.ts` | Ambiguous requirement; reproduction removed |
| AA-27 | low | 4, 6 | /api/points has no error handling, so a store failure answers an empty 500 and Profile shows the JSON parser's error text | test `web/test/app-audit/AA-27.test.ts` | Fixed (I-05) |
| AA-28 | low | 8 | List paging reuses the first page's pinned block, so Load more fails for good once that block is older than the RPC keeps state for | trace, reproduction not run (browser) | Ambiguous (see ambiguities) |
| AA-29 | low | 8 | The catalog's load-more error banner survives a catalog refresh and keeps showing on Explore and Profile | trace, reproduction not run (browser) | Fixed (I-14) |
| AA-30 | low | 8 | The recovery panel's manual check of a replaced or dropped hash clears it without the 'replaced' report, so the control ends on an error and the page is not re-read | trace, reproduction not run (browser) | Fixed (I-10, I-17) |
| AA-31 | low | 8 | One render of the previous account's history, receipts or portfolio under a new account when the wallet reports the new account without a disconnected snapshot | trace, reproduction not run (browser) | Fixed (I-14) |
| AA-32 | low | 3 | Failed sends use up receipt slots, so after three unacknowledged addresses a purchase can never get a receipt, and the refusal says it already went to three addresses | test `web/test/app-audit/AA-32.test.ts` | Partially fixed (I-05): message corrected, slot lockout open |
| AA-33 | low | 7 | A failed final cursor write replaces the runner's fee-cap or pending-transaction status with 'interrupted' | test `web/test/app-audit/AA-33.test.ts` | Fixed (I-15) |
| AA-34 | low | 6 | Draw runner records another transaction's receipt as its own step when its send is replaced at the same nonce | test `web/test/app-audit/AA-34.test.ts` | Fixed (I-15) |
| AA-35 | low | 4 | Confirm the draw for a commitment the server never saved answers 503 'Try again in a minute' instead of a missing case | test `web/test/app-audit/AA-35.test.ts` | Fixed (I-05) |
| AA-36 | low | 5 | A stale owner-review tab deletes another tab's newer saved Safe request, so Approve can send a second request for the same approval | trace, reproduction not run (browser) | Fixed (I-13) |
| AA-37 | low | 3, 5 | Overlapping bot check-ins both report +10 for one credit, and two that straddle UTC midnight lose a day's points | test `web/test/app-audit/AA-37.test.ts` | Open, documented (legacy route); test kept as it.fails |
| AA-38 | info | 9 | Non-OK Resend and Upstash answers leave the response body unread and uncancelled | test `web/test/app-audit/AA-38.test.ts` | Fixed (I-08) |
| AA-39 | low | 9 | Deploy driver writes a fixed /tmp/mainnet-verify.log that it never removes, and the offline harness overwrites it | trace, reproduction not run (not-executable) | Fixed (I-16) |
| AA-40 | info | 9 | Signals that end the deploy driver without running its trap leave forge broadcasting | trace, reproduction not run (not-executable) | Refuted by review |
| AA-41 | low | 9 | Deploy harness can hang forever and leaves its temporary tree when interrupted | trace, reproduction not run (not-executable) | Fixed (I-16) |
| AA-42 | low | 9 | A local file-store write cut short by process death leaves a full store copy that git does not ignore | test `web/test/app-audit/AA-42.test.ts` | Fixed (I-08) |
| AA-43 | medium | 3, 8, 10 | Saved outcome checkpoints build up with normal buying until an overflow row disables every action, including the automatic buy (reclassified from ambiguity) | trace; measured cost in perf-G3 | Fixed (I-10) |
| SM-CLIENT-3 | high | 5, 6 | Create sends a second draft when the creation log is not found on a lagging node (state-machines.md client open issue 3) | Anvil test in three-action-flow.integration.test.ts | Fixed (I-02, I-17) |
| SM-CLIENT-4 | medium | 5, 8 | A tab keeps an unverified row after another tab settles the same send (state-machines.md client open issue 4) | trace | Fixed (I-10) |
| SM-SERVER-2 | medium | 5, 6, 7 | A runner replacement lost in transit leaves the stuck transaction unreplaced; a kill between broadcast and record write leaves an unrecorded transaction (state-machines.md server issue 2 and known limit 3) | trace and earlier reviews | Fixed (I-15, I-19, I-21) |
| P5 | medium | 6, 10 | Account history fails for every wallet once one 2,000-block window holds more than 5,000 contract events, and downloads every account's events | perf-G2: 5,001 other-account events broke page 6 | Fixed (I-14) |
| P12 | low | 8, 10 | A reveal more than 20,000 blocks back never shows its time, and every new snapshot retries the read | perf-G2 | Fixed (I-14, I-17) |
| C1 | high (conditional) | 1, 3 | A collection whose safeTransferFrom does not check from lets anyone take a prize the contract holds (state-machines.md contracts C1; contract immutable) | Foundry test in StateMachine.t.sol | Open: owner decision (admission control or redeploy) |
| XR-1 | medium | 5, 6, 7 | A delayed commit of a timed-out runner record write can overwrite a newer send record, so the runner can no longer replace its pending transaction (new in this audit's runner change; found by the cross-model review) | fault-injection probe against the real runner | Fixed (I-21) |
| XR-2 | low | 4 | The receipt route's new signature precheck changed which 400 message wins for an expired authorization combined with an invalid field (new in this audit; cross-model review) | route probe against both revisions | Fixed (I-21) |
<!-- register:end -->

## Issues and fixes

Findings are grouped by root cause into issue-ready entries. Each fix was made in its own worktree and branch, then reviewed by an agent that did not write it. The reviewer checked the exact diff, restored the base version of each changed source file to confirm every new test fails without the fix, and ran its own behavioral probes. Counts are as reported by the fixer and confirmed by the reviewer.

### I-01 Create could ask the wallet again for a step it already completed (AA-02, AA-22, AA-23; areas 6, 8)

- Root cause: Create's reads after a confirmed step, the completion re-read and the edit re-read asked for the latest block with no minimum, so a load-balanced RPC node behind the step showed it undone. Separately, `readAccount` turned any failed NFT read (rate limit, timeout, "header not found") into "not owned" or "not approved".
- Fix (merged from `app-audit/fix-create`): the create record keeps `confirmedBlock`, the newest confirmed step's block, and Create reads custody only at or after it, retrying five times two seconds apart before stopping with a message (`web/lib/chain/create-flow.ts`, `CompleteCreate.tsx`). `readAccount` uses an NFT read's default only when the collection itself answered with a revert or no data, and throws on transport errors (`web/lib/chain/reader.ts`). A confirmed draft edit passes its confirmation to the page re-read (`SellerDraftForm.tsx`, `RaffleWorkspace.tsx`).
- Regression tests: `web/test/app-audit/AA-02.test.ts` (default and Anvil): before, the wallet got a second `approvePrize` and a second `escrow` that reverted on Anvil; after, each step is requested once. `web/test/app-audit/AA-22.test.ts` (13 cases): before, a 429 or "header not found" read as "not approved" and Create sent a second approval; after, the read fails and nothing is sent. Browser cases in `frontend-consistency.browser.test.ts` for the raffle page after Create and after a draft edit on a lagging node: failed before, pass after.
- Review: PASS. Open follow-ups from the review: FU-1 (the stricter NFT reads also run for buyers, whose account read can now fail on them), FU-2 (a lost Approve NFT or Lock NFT step that recovery finds spent does not raise the floor), FU-3 (the studio's jump to the new raffle page starts with no floor), FU-4 (the recovery panel's refresh passes no block).

### I-02 Create recovery could decide too early that no draft was made (AA-03, SM-CLIENT-3; areas 3, 5, 6)

- Root cause: `findCreation` accepted only a creation at the nonce LABx had requested, and concluded "no draft" from a single log search, so a draft the wallet sent at its own nonce and sped up, or a draft a lagging log node had not indexed yet, was missed and Create sent a second `createRaffle`.
- Fix (merged): `findCreation` accepts a `RaffleCreated` log whose transaction is from the seller, carries the checkpoint's exact intent hash (target, calldata and value) and was mined at or after the checkpoint's block, at any nonce. When the first search finds nothing, it waits until the head is two blocks past that search and searches the whole range again before Create may send (`web/lib/chain/service.ts`).
- Regression tests: `web/test/app-audit/AA-03.test.ts` (default and Anvil): before, a second `createRaffle` reached the wallet and Anvil held two raffles for one saved draft; after, one. Three new cases in `client-state-machines.test.ts` and a new Anvil case in `three-action-flow.integration.test.ts` ("finds the draft when the first creation-log search comes from a node behind the nonce reads"): failed before, pass after; that file passes 26 of 26.
- Review: PASS. Residual: the second search is timed from its own first head read rather than from the block where the nonce was proven used, and tolerates about three blocks of log-node lag (FU-6). Base behaves the same.

### I-03 The Create form accepted values the contract refuses (AA-12, AA-14; area 3)

- Fix (merged): the form checks the 180-day sales window and the 1,000,000 USDC price cap before any wallet prompt, using the limits the action builder already enforces (`SellerDraftForm.tsx`, `web/lib/chain/actions.ts`, `format.ts`). The title message names UTF-8 bytes, which is what the contract counts.
- Regression test: `web/test/seller-draft-limits.test.ts`. Before, a deadline 181 days ahead and a 2,000,000 USDC price passed the form and failed only after the setup signature, and 27 hiragana gave "80 characters max"; after, the form refuses them with the limit stated.

### I-04 Unsigned requests cost server work, and the public feed re-scanned (AA-16, AA-19, P7, P8; areas 2, 4, 10)

- Root cause: signed routes attested the deployment (five RPC reads, 47.9 KB of bytecode) before checking the signature; the feed checked the chain id and finalized head once per range, cached only by exact cursor, and returned an event cursor even when a page stopped on its range limit.
- Fix (merged from `app-audit/fix-server`): every signed route checks its fields and the signature before the attestation (`web/lib/chain/server.ts`, the route files); the receipt and agreement routes refuse a body without its signed fields before any read; uncached feed scans are limited per client; the feed reads the chain id and finalized head once per page and rechecks the head after the last range (`web/lib/notifications/public-feed.ts`, `events.ts`); a page cut short by its range returns a range cursor.
- Regression tests: `web/test/app-audit/AA-16.test.ts` (20 cases): before, a signature no wallet can make cost 5 reads (agreements 6) and 100 feed cursors from one client cost 2,600 requests; after, 0 reads for such a signature and the per-client limit applies. `notification-public-http.test.ts`: one chain id and head check per page (before 21 reads on the fake client for four empty ranges). `web/test/app-audit/AA-19.test.ts`: before, pages `[["2"], [], ["1"]]` with 99,990 blocks re-read; after, `[["2"], ["1"]]`.
- Review: PASS, with notes. A signature that viem can only judge by asking the node was then checked twice, one read more than before; FU-8 (I-17) removed the extra check: such a signature now costs the attestation and one node check on the four workflow routes, as before AA-16, and only the node check on the agreement and receipt routes. `GET /api/workflow/context` still attests on every public request. Off Vercel every client shares one feed bucket, the same design as the NFT picker. The feed's worst case per uncached page rises from 70 to 73 reads because the head checks now sit outside the 64-read budget, while empty and sparse pages cost much less.

### I-05 Server failures reported with the wrong status or no log line (AA-27, AA-35, AA-18, AA-32; areas 4, 6, 7)

- Fix (merged): `/api/points` answers 503 "Points are unavailable." with a fixed log line instead of Next.js's empty 500; confirming the draw for a commitment the server never saved answers 404 with a plain message instead of 503 "try again" (`reserve.ts`, `workflow-records.ts`, the reveal route); every notification cron 503 logs a fixed line with its stage, never error text; the fourth-address receipt refusal says "Receipt was already requested for three addresses."
- Regression tests: `AA-27.test.ts`, `AA-35.test.ts`, `AA-18.test.ts`, `AA-32.test.ts` and the updated message in `receipt-agreement.test.ts`; each failed before and passes after.
- Open: AA-32's slot lockout. Three unacknowledged addresses still use up a purchase's receipt slots for good, because a slot cannot be released without risking a second mail to an address that may have received the first; the store has no compare-and-delete. AA-18's log line does not yet say what kind of failure it was (FU-10).

### I-06 Untrusted hosts reached through artwork URLs and CCIP-Read (AA-15, AA-17; area 2)

- Fix (merged): the browser chain client sets `ccipRead: false`, as the server clients already did, so a draft's NFT contract can no longer make visitors' browsers fetch URLs it chooses (`web/lib/chain/browser.ts`); the artwork URL filter refuses any host name ending in a dot, which had let `localhost.` and `*.internal.` through (`web/lib/chain/metadata.ts`).
- Regression tests: `AA-15.test.ts` (before, one artwork or admission read sent 2 requests to the URLs in an `OffchainLookup` revert, an account read 6; after, 0) and `AA-17.test.ts` (9 cases).

### I-07 The receipt email named the tier by its zero-based index (AA-07; areas 3, 4)

- Fix (merged): the receipt names the pack by its on-chain name read at the purchase's finalized block, and formats amounts the way the site does (`web/lib/purchase-proof.ts`): "2 × Entry", "50.00 USDC" instead of "Pack #0 x 2", "50 USDC".
- Regression test: `AA-07.test.ts` (6 cases), failed before, passes after.
- Open: the pack name is seller-chosen text (1 to 32 bytes) and can carry line breaks into the plain-text part (FU-7).

### I-08 Resource hygiene on the server (AA-38, AA-42; area 9)

- Fix (merged): Resend and Upstash response bodies are cancelled on a non-OK answer instead of being left unread (`receipt-delivery.ts`, `store.ts`); `.gitignore` ignores the local file store's temporary files, which a killed write can leave behind.
- Regression tests: `AA-38.test.ts`, `AA-42.test.ts`.

### Not fixed in the server group

- AA-37 (bot check-in points): two overlapping check-ins both report +10, and two that straddle UTC midnight lose a day. Not fixed: the bot-token route is legacy (`LAUNCH.md` says not to revive its settings) and points carry no entry privilege. The reproduction stays in `AA-37.test.ts` as `it.fails`, so it starts failing if the behavior changes.
- AA-26 (notification reads during outages): no established backoff requirement, so the reproduction was removed and the question is listed under ambiguities.

### I-09 A recovered USDC approval left checkout on the approval step, so the next click approved again (AA-01; area 8)

- Root cause: only an approval sent during the current page visit made the page re-read the account when it confirmed. An approval recovered after a reload or a route change settled through the saved-hash check, but nothing re-read the account, so the page still showed "Buy" with the two-prompt hint, and the click sent `approve` a second time before `buyPack`: three wallet prompts for one purchase.
- Fix (merged from `app-audit/fix-checkout`): the buyer panel re-reads the account once for any confirmed exact USDC approval of the raffle contract whose receipt is newer than the account read, recognized from its canonical call (`RaffleWorkspace.tsx`, `transaction-outcomes.ts`). No purchase is sent without the buyer's click.
- Regression tests: `client-state-machines.browser.test.ts` "buys with an approval that confirms after a reload, so the purchase is the second and last wallet request" (before: approve, approve, buyPack; after: buyPack only) and the renamed `activation-trust.browser.test.ts` case.

### I-10 Saved outcome rows outlived their records, and normal buying filled the store until actions stopped (AA-06, SM-CLIENT-4, AA-43, AA-25, AA-30, AA-05; areas 3, 5, 8, 9)

- Root cause: outcome checkpoints were removed only by acknowledging a terminal receipt or when the outcome owner itself cleared the record, so a record cleared by Create's own watch, by another tab or by a manual check left a row that read as "unverified" and paused every transaction control, across reloads. Confirmed receipts were kept until a person dismissed them, so about 50 undismissed purchases reached the 100-checkpoint limit and an overflow row disabled every action, including the automatic buy. Separately, a saved-hash check that once asked for attention never went back to checking, and a Continue whose read spanned the 4 s tick ended the pending-send check for good.
- Fix (merged): the outcome owner retires a leftover row whose hash is unknown and whose nonce is spent, through a new read-only `service.hashReplaced` that reads the hash, the nonces, then the hash again and writes nothing (an earlier version used `settleCheckpoint`, which cleared the shared cleared-send marker that guards every tab against a duplicate send; the first review blocked it). Retired hashes report "replaced", so a pending checkout returns to its button. Confirmed successful receipts no longer count toward the overflow row or the active state; unresolved checkpoints above the limit still block. A pending read inside the three-minute wait moves attention back to checking, and Continue re-arms the tick (`transaction-outcomes.ts`, `useTransactionOutcomes.ts`, `ResumeTransaction.tsx`, `service.ts`, `ports.ts`).
- Regression tests: `AA-06.test.ts`, `SM-CLIENT-4.test.ts` (5 cases, including the storage-event path and a guard that a tab retiring its own row leaves the cleared-send marker in place), `AA-43.test.ts` (4 cases: 101 confirmed purchases leave actions enabled and the automatic buy running; unresolved checkpoints above the limit still block), `AA-25.test.ts`, `AA-30.test.ts` plus a browser case, `AA-05.test.ts`, and an Anvil case in `pending-send.integration.test.ts` (the next send still stops with `EarlierSendError`). Each failed before its fix and passes after.
- Review: the first review failed the branch on the cleared-send marker and on AA-43's residual; the repair addressed both and the second review passed it. Open: if the seller reloads after Create's own watch clears its record and before any check runs, the stuck row survives (FU-12); a node two or more blocks behind answering both hash reads can still make a mined hash look replaced (accepted residual); the attention reset on the last page leaving also resets attention from a reverted receipt (CF-4); recovery after a load is quadratic in saved confirmed receipts (CF-1).

### I-11 Raffle page states that misled (AA-20, AA-21, AA-08, AA-09, P4; areas 3, 6, 8, 9)

- Fix (merged): a lagging node's "header not found" no longer shows a raffle as missing with raw viem text; only the reader's definite "Raffle not found." does. A transport, rate-limit or lagging-node failure during the gas estimate says the network could not check the transaction instead of "This transaction would fail on the network"; a revert keeps the old sentence. An unlisted raffle no longer shows 0% fees, a 0.00 USDC minimum and a zero treasury: the rows render once the opening policy is pinned. The artwork stays on screen through a re-read instead of flashing the placeholder. A superseded `readFromBlock` loop (quote or refresh) stops before its next wait or read.
- Regression tests: `AA-20.test.ts`, `AA-21.test.ts` (6 cases), `AA-08.test.ts`, a browser case in `frontend-consistency.browser.test.ts` for the artwork, two cases in `frontend-consistency.test.ts` for superseded loops (before, the stale loop kept reading: 129 requests over 8 s in the harness; after, 0).
- Open: each re-read still fetches the artwork's token URI and metadata again (CF-3).

### I-12 The public raffle page offers direct owner controls to a Safe owner (AA-13; area 1)

- The mainnet and Sepolia owner is a Safe, and LABx refuses every direct send from a contract wallet, so Cancel and other owner-only controls on the public raffle page dead-end for the owner. Decision taken: hide them for a contract-wallet owner and point to the review page (a Safe cancel path is out of scope). Not fixed in the checkout group, because it needs a read of the connected account's code; queued as CF-2 in the follow-up group.

### I-13 The owner review needed archive state, and a stale tab could delete a newer Safe request (AA-04, AA-36; areas 1, 4, 5)

- Root cause: confirming a Safe execution and discovering it both attested the deployment at the saved review block, which needs contract state that non-archive RPC nodes stop serving after about 128 blocks (about 26 minutes), so an approval co-signed later could not be confirmed. Separately, `discover()`, `confirm()` and Discard removed the saved Safe request from browser storage without checking that the key still held their own request, so a stale tab could delete another tab's newer request and Approve could send a second request for the same approval.
- Fix (merged from `app-audit/fix-lists`): the saved review block is checked by its header hash, which any node serves, and the deployment is attested at the current head (`owner-execution.ts`, `owner-execution-discovery.ts`). A saved request is removed only when it is the one being confirmed or discarded (`OwnerReview.tsx`).
- Regression tests: `AA-04.test.ts` (before, confirmation and discovery rejected with "Missing or invalid parameters" once the node refused state at the review block; after, both succeed with the same fail-closed checks); a two-tab case in `owner-review-race.browser.test.ts` (fails with the base `OwnerReview.tsx`, passes after).
- Open: the new browser case covers only the hidden-tab discovery path; the stale-tab download, Discard and manual-hash paths have no committed test. The state-machine record for the owner flow is updated below.

### I-14 Account history broke on a busy contract, and list pages lost work or showed the previous account (P5, P12, AA-10, AA-29, AA-31; areas 6, 8, 10)

- Root cause: account history read every contract event in 2,000-block windows and refused a window with more than 5,000 events, so one busy window broke history for every wallet and Try again repeated it. A reveal more than 20,000 blocks back never showed its time and every new snapshot retried the read. The receipts page threw away loaded purchases and signed records when one step failed; a catalog refresh left the load-more error banner; and history, receipts and the seller portfolio rendered the previous account's rows for one render after an account change.
- Fix (merged): `history()` filters its log read by the account topic for the six holder events, keeping the decode, holder and canonical checks (`web/lib/chain/reader.ts`); a definite reveal-time not-found is remembered per service and raffle (`useRevealTime.ts`); a failed receipts step keeps what already loaded and was signed (`PrivateRecordsPanel.tsx`, `record-batches.ts`); a catalog refresh clears the banner (`bench.tsx`); the three components reset in the render where the wallet changes, as `BuyerRaffles` already did.
- Measurements: with 5,001 other buyers' purchases in one window, history failed on page 6 after 33 requests and 4.8 MB, 4.78 MB of it other accounts' logs; after the filter it reads only the wallet's 40 items. Over a 500,000-block walk the log bytes fell from 1,005,335 to 47,777 with identical items.
- Regression tests: `P5.test.ts`, `use-reveal-time.test.ts`, `AA-10.test.ts`, the banner and account-switch cases; each failed before its fix and passes after.
- Not done, with reasons: loading history pages 2 to 10 in parallel (P5b) weakens each page's pinned-block check because viem dedupes the in-flight block reads; skipping viem's extra retry before the full-history fallback (P5c) needs viem's unexported retry predicate; keying Sales and payouts on accounting fields (P14) was dropped after review showed it pinned the list to its first page; starting the catalog from its consumers (P6) needs `FairnessRecords.tsx` and moves to the read-path group. A remembered reveal-time not-found can come from a lagging logs node (LF-1).

### I-15 The draw runner could lose track of its own stuck transaction (SM-SERVER-2, known limit 3, AA-33, AA-34; areas 5, 6, 7)

- Root cause: the runner recorded a send only after broadcasting it, and kept one record per nonce, so a replacement lost in transit, accepted silently by one node, or a process kill between the broadcast and the record write left the runner unable to recognize a transaction the pool still held, and it waited instead of replacing it. A receipt for another transaction that took the runner's nonce was reported as the runner's own step (AA-34), and a failed end-of-run cursor write replaced an unhealthy stop status with "interrupted" (AA-33).
- Fix (merged from `app-audit/fix-runner`): `DrawChain.send` is split into `sign` and `broadcast`; every transaction the runner signs at a nonce is appended to that nonce's record before it is broadcast, and nothing is broadcast when that write fails; a replacement targets only a recorded hash that the node reports pending, and bumps from the highest recorded fees once the suggested fee has risen past them. (The record's storage was later made append-only; see I-21.) A receipt whose hash is not one of the runner's own is reported as replaced (`NonceTooLow`), and the cursor write keeps an earlier unhealthy status (`web/lib/draw-runner/run.ts`, `chain.ts`).
- Verification: 35 tests in the new `draw-runner-sends.test.ts`; a differential probe ran 60 scripted sequences against the base runner and the branch (stale reads, mining between the nonce reads, an operator cancellation at three points, lost and silently accepted replacements, three and four consecutive unanswered replacements with nodes holding different versions, falling then rising fees, kills at both points, a failed record write, malformed and foreign records, overlapping runs). The branch never sent where the base would not, never replaced a transaction outside its record, and recovered in the sequences where the base stalled. `draw-runner.integration.test.ts` on Anvil: 21 of 21. Independent review: PASS.
- Follow-ups: a failed record read letting a fresh send overwrite the list (RS-1) and trimming dropping the held transaction (RS-2) were fixed in I-19; the record was then made append-only in I-21. Known limit 1 (a transaction from the runner key reaching the pool after the last check is replaced) remains and its window now also holds one store read and write for a fresh send; the operational rule stays: stop the cron before using the runner key by hand. Known limit 2 (a step mined before the run can be re-sent at the next nonce when the read comes from a lagging node; the contract reverts it) is not fixed. A rollback to `main` would read the new list record as no record.

### I-16 Deploy driver and harness hygiene (AA-39, AA-41, and two earlier suspicions; area 9)

- Root cause: the driver's verify step wrote forge's output to a fixed `/tmp/mainnet-verify.log` that it never removed and that the offline harness overwrote; the harness could wait forever for a run file and left its temporary tree when interrupted; a run file cut short during a stage 1 interruption made the trap fail; and two drivers started in one checkout could interleave.
- Fix (merged from `app-audit/fix-tooling`): verify writes to a private `mktemp` file under `TMPDIR`, removed when verify passes and kept and named in the failure message when it fails; the harness waits with a deadline and removes its temporary tree on exit or interrupt; stage 1 handles a cut-short run file; the driver holds an exclusive lock on `contracts/broadcast/.mainnet-deploy.lock` for the whole run, so a second run in the same checkout waits (`contracts/script/mainnet-deploy.sh`, `contracts/test/mainnet-deploy/run.sh`).
- Verification: the offline harness passes 21 of 21 (15 at the baseline), each new test failing before its fix. The first review blocked a new defect, the harness's exit trap removing a directory named by the caller's environment; the repair fixed it with its own test, and the second review passed.
- Open: the same-second overwrite of two kept run files reproduced with the instant fake forge (5 of 5) but not under real forge timing, so it stays an unverified risk; two drivers in separate checkouts are still held apart only by the nonce binding; a Ctrl-C while waiting on the lock prints a Python traceback (nothing is sent or written).

### I-17 Follow-ups from the reviews of I-01 to I-16 (areas 1, 2, 5, 6, 7, 8, 9)

Each item below came from an independent review of an already merged fix. All were fixed on `app-audit/fix-followups` with a regression test that failed before and passes after; the group's review passed without a repair.

- Create (FU-2, FU-6, FU-12, FU-5): `settleCheckpoint` reports the block at which it proved a nonce spent, and a lost Approve NFT or Lock NFT step raises Create's read minimum to it, so a lagging node cannot make Create ask for the step again; `findCreation`'s second search is anchored to that block; when Create's own watch clears a record, its outcome row is retired under the same lock, so a reload can no longer leave a row that pauses every control; the port comment and a test title now describe the exact-call match.
- Page floors (FU-3, FU-4, FU-11, part of AA-24): an in-memory registry of confirmed blocks per chain, contract and raffle, written by Create's last step and by the owner review's confirmed approval or revocation, gives a newly mounted raffle page, owner review page and studio scan their starting minimum within a page session. A link cannot set it. A full reload still starts from the latest block. The recovery panel passes its confirmed block to the page re-read.
- Server (FU-7, FU-8, FU-10): control characters in a seller-chosen pack name are replaced with spaces in the receipt's text, subject and HTML; the unsigned-request precheck decides only what it can decide without the node; the notification cron's failure line carries a fixed category (store, rpc, timeout or other).
- Outcomes, owner controls and artwork (CF-1 to CF-5, LF-1): the approval release after each recovered receipt is linear instead of quadratic; the public raffle page no longer offers Cancel or other direct owner controls to a LABx owner that is a contract wallet and links to the review page instead (AA-13); the artwork re-reads its token URI and metadata only when the raffle, collection or token changes; leaving the last page resets only attention from the three-minute wait; the AA-30 browser case asserts the re-read it names; a reveal-time not-found becomes final only when it is safe.
- Review notes left open, all low: the duplicate-request class of FU-2 remains when the nonce reads themselves come from a node behind the lost step. The other notes were fixed in I-18.

### I-18 Last review residuals (FU2-1 to FU2-8; areas 2, 8, 9, 10)

- Fix (merged from `app-audit/fix-followups2`, review PASS): the confirmed-block registry moved to `web/lib/chain/confirmed-blocks.ts`, so the owner review pages no longer import the Create flow; the raffle page notes its own confirmations (List, purchase, cancel) in the registry, and a first read below a noted minimum treats "Raffle not found." as not caught up yet; the agreement and receipt routes' prechecks no longer ask the node, so a contract-style signature is checked once, by the signed step; a failed code read for the LABx owner falls back to offering the controls instead of failing the owner's account read; the owner review notes a confirmed block before waiting on its Web Lock; the artwork records only successful reads, so a failed read is retried; the `serverWorkflow` comment describes the real read cost.
- Regression tests: one per item in `web/test/app-audit/page-floors.test.ts`, `AA-16.test.ts` (read counts per route), the artwork and owner review cases; each failed before its fix and passes after. The default suite on the merged result: 1,550 passed, 0 failed.
- Open, low: the registry lives in one tab's memory, so a confirmation in one tab does not reach another tab; a token whose metadata has no usable image is read again at every raffle re-read.

### I-19 Draw runner record safety and scan cost (RS-1, RS-2, P9, P16; areas 5, 7, 10)

- Fix (merged from `app-audit/fix-runnerscan`, review PASS): a failed read of the runner's send record sends nothing and stops the run as interrupted (RS-1), so a fresh send can no longer overwrite the list for a nonce; trimming the record to 16 keeps the transaction the run found held in the pool (RS-2); the low-water mark now passes final raffles and keeps a list of the raffles still open below it, so one abandoned draft no longer makes every run read up to 500 raffles (P9); a snapshot batch that is over the gas cap is quoted again at half its size directly, without a new read and prepare (P16).
- Regression tests: `draw-runner-sends.test.ts` (RS-1: before, run 1 sent a close while the record could not be read; after, nothing; RS-2: before, the held send left the record after 16 lost replacements; after, it stays and is replaced) and guards in the perf-G4 harness for P9 and P16.
- Withdrawn: P17 (continuing notification ingestion after a short page) made the notification cron reach its 18 s deadline on a slow node with dense ranges, ending runs degraded and writing an incident row every run; it was reverted before merge. Not done: P15 (memoizing the raffle read inside one runner step) and P7a (starting the runner's reader from the attested block) need changes in the shared reader and the cron route.
- Open, low: the mark now passes settled or cancelled raffles above open ones, so the earlier reorg suspicion (a settle or cancel dropped by a reorg never returns) also covers those; drafts are permissionless, so 500 or more abandoned drafts that stay open still cost 500 reads per idle run.

### I-20 The shared read path repeated work on every page and before every wallet prompt (P1, P3, P6, P10, P11b, P13, FU-1; area 10)

- Root cause: `service.attest()` bypassed the reader's verified-block cache, so the 23.9 KB runtime was downloaded twice per raffle load and per 15 s poll tick; the transaction path built the prepared transaction twice before each wallet prompt; the quote repeated a block-check pair at a block its caller had just verified; the account read after a refresh read the raffle again; every buyer account read made three NFT reads used only for drafts; the root layout loaded the first catalog page on every document load; and the root layout shipped the motion library to every route for a footer fade.
- Fix (merged from `app-audit/fix-readpath`, review PASS): `attest()` records the block it verified (P1); submit reuses the prepared build while the prepared block is still the latest, byte-identical by construction, and rebuilds when the block moved (P3); the quote's trust reads run inside the quote's own block checks (P10); `readAccount` accepts the snapshot the page just read and still checks the block after its account reads (P11b); the NFT reads run only for drafts (FU-1); the catalog loads from the pages that show it (P6); the footer reveal is a CSS transition (P13).
- Withdrawn: P2 (sharing contract reads across calls at one verified block hash). It would cut further requests (a connected raffle page from 93 to 67), but it reverses the 7 October rule that reads are never shared across requests (`docs/build/scalability-hardening-20261007.md`), and its review found the cache keyed by block hash while each call is pinned by block number, so a sibling block at the same height could be served for the cache's life. It is an owner decision.
- Verification: each item has a count-based regression test; the perf harnesses (G1, G3) pass with their guards; browser lanes frontend-consistency, buyer-ui-repairs, independent-seller-simplification, seller-draw-runner, easy-buy and client-state-machines pass. Numbers are in the performance section.

### I-21 Findings of the cross-model review (XR-1, XR-2; areas 4, 5, 6, 7)

- XR-1 root cause: the runner kept its send record for a nonce in one key written with a blind overwrite, and the Store has no compare-and-set, so a write that timed out but committed after the next run's write replaced the newer record.
- XR-1 fix (merged from `app-audit/fix-postreview`, review PASS): each signed send is stored in its own slot key `draw-runner:send:<runner>:<nonce>:<slot>` (slots 1 to 16), written with the store's atomic first-wins `setIfAbsent`; a run reads the slots in order to get the list and appends at the first empty one, taking the next slot if it loses the race. A late write can only fill an empty slot and can never remove a recorded send. The record `main` writes today (`draw-runner:last-send`, one send) is read as slot 0 and never written, so an upgrade keeps recognizing a transaction the old runner left pending. Nothing is trimmed: at 16 recorded sends for one nonce the runner sends no new transaction at that nonce and reports the unhealthy status `record-full`.
- XR-1 verification: the delayed-commit reproduction (a fake store whose write reports failure and commits after the next run) failed on the branch before the fix and passes after; the runner group's differential sequences were rerun against the base and the branch with the same conclusions as I-15; runner tests and `draw-runner.integration.test.ts` pass.
- XR-2 fix: the receipt route runs its field checks before the signature precheck, so an expired authorization with an invalid email or log index gets the base's field message again; a table test covers each combination.
- Open, low: `record-full` is a stop that needs a person. It needs 16 consecutive runs (about 80 minutes) in which reads succeed but every broadcast at one nonce is lost or refused. The runbook step is in `docs/build/draw-runner-20261010.md`: stop the cron, use that nonce with any transaction from the runner key, then resume. A second note: with no reviewed deployment configured or a failed attestation, an invalid receipt field now gets its 400 field message instead of the base's "Receipt request could not be completed."

### Cross-model review of the merged fixes

Every fix group above was reviewed by a Claude agent that had not written it. To get a view not anchored on those reviews, a Codex model (gpt-6-astra, high reasoning) reviewed the merged branch at `77ba9f2` against the audited base, focusing on the draw runner, Create, transaction outcomes, the signed-route prechecks and the owner review. It ran 22 probes of its own (19 passed) and the default suite (1,555 passed, 2 expected failures, 446 skipped; type check clean), and found two issues the per-group reviews missed, both new in this audit's changes:

- XR-1 (medium): the runner's send record for a nonce is one key written with a blind overwrite. If a run's record write times out but commits after the next run has recorded and broadcast another send at that nonce, the late write replaces the newer record, and later runs cannot replace that pending transaction. Reproduced with delayed-commit fault injection; the base recovers under the same sequence. It needs a store write that commits more than one cron period after its client gave up, which was not reproduced against a real provider. Fixed in I-21 by making the record append-only: one slot key per send, written with the store's atomic first-wins operation, so a late write can only fill an empty slot.
- XR-2 (low): on the receipt route, an expired authorization combined with an invalid email or log index now answers "Receipt authorization was refused." instead of the field message the base gave. Fixed in I-21 by running the field checks first.

## Verification of the combined result

Candidate `43ff8eb`, the audit branch with every fix group merged, verified on 16 November 2026 one lane at a time, with other sessions sharing the machine. One browser test failed and was corrected in `0f4446c`, which changes only that test; the default suite and the type check were rerun at `0f4446c` with the same results.

| Check | Result |
|---|---|
| Web default suite | PASS: 124 files passed, 58 skipped; 1,591 tests passed, 2 expected failures, 446 skipped. The expected failures are the two AA-37 cases written with `it.fails`; they record behavior that waits on the owner's decision |
| Type check | PASS |
| Production build | PASS with the baseline's `ox` warning. Shared first-load JavaScript 104 kB. In Next's table `/piece/[id]` and `/seller/[id]` are 287 kB and `/seller` 273 kB, 3 kB above the baseline; this was not broken down by change. The root layout's own JavaScript fell (P13 above) |
| Contract build and tests | PASS: 147 passed, 1 skipped (the mainnet fork test). The contract source is unchanged |
| Deploy driver harness | PASS: 21 of 21 (15 at the baseline; the audit added six) |
| Chain integration lane, with the wallet review repair, transaction lineage and draw runner integration switches | PASS: 148 files passed, 34 skipped; 1,828 tests passed, 2 expected failures, 215 skipped |
| Browser lanes: 29 files, including the two suites CI never runs (`frontend-consistency.browser`, `client-state-machines.browser`) | 28 files passed on the first run. `independent-browser-journeys` failed both cases: its connection check waited for the connected-identity line, which shows only while seller controls load, and after I-20 that load can finish before the first poll. The page was connected. `0f4446c` makes the test ask the injected wallet for its accounts, and the file then passed 2 of 2. 153 browser tests pass in all |
| Performance harnesses | G2 (9 tests), G3 (7) and G4 (9) PASS. G1: 22 passed and 5 skipped; its bundle check failed on a missing `.next/BUILD_ID` because the browser lanes' `next dev` had replaced the build output, and it passed after a fresh `next build` |

Not run: CI on this branch (it is not pushed), real wallets, a real Safe, real VRF, real mail delivery and the production deployments.

## Performance measurements

All numbers come from the four harnesses in `web/test/app-audit/perf-*.test.ts`, which drive the real modules against a counting proxy in front of a local Anvil chain or against fake nodes (`RUN_APP_AUDIT_PERF=1 RUN_CHAIN_INTEGRATION=1`). Before and after were taken by the same harness, at the same data sizes and with the same injected latency; request counts are deterministic, and wall times are medians of three runs with other agents sharing the machine, so they are indicative only. Real RPC behavior (publicnode's protocol, compression, rate and batch limits) and real browser rendering were not measured.

### Browser read path (G1 and G3, N = 50 raffles of five tiers unless stated)

| Workflow | Before | After | Item |
|---|---|---|---|
| Raffle page poll tick at a new block: requests, runtime downloads, bytes | 30, 2, 110,168 B | 25, 1, 60,259 B | P1 |
| Same poll per visible tab-hour: requests, bytes | 7,200, 26.4 MB | 6,000, 14.5 MB | P1 |
| Direct raffle page load, disconnected: requests, bytes | 195, 160,148 B | 59, 78,592 B | P6, P1 |
| Direct raffle page load, connected: requests | 218 | 67 | P6, P1, P10, FU-1 |
| Raffle page to its quote: sequential round trips, wall at 100 ms | 29, 2.96 s | 21, 2.15 s | P10 |
| Buy click to the approval prompt: requests, round trips, builds | 86, 40, 2 | 45, 24, 1 | P3 |
| Same at 100 ms per request | 4.06 s | 2.43 s | P3 |
| Approval receipt to the purchase prompt: requests, round trips | 172, 65 | 110, 45 | P11b, P3 |
| Same at 100 ms per request | 6.63 s | 4.56 s | P11b, P3 |
| Profile with 30 bought raffles: requests, NFT reads | 694, 90 | 604, 0 | FU-1 |
| Seller dashboard with 5 raffles (layout catalog no longer loaded) | 258 | 127 | P6 |
| JavaScript loaded on every route (root layout), gzip | 285,949 B | 244,564 B | P13 |

Unchanged by design: the home page still reads its first catalog page (137 requests), and the catalog walk still reads raffles oldest first; JSON-RPC batching (measured: the catalog's first page in 12 POSTs instead of 137 requests, 1.46 s instead of 3.28 s under an HTTP/1.1 connection cap) was not adopted because the provider's batch limits are unknown.

### Account history (G2, Anvil, 500,000 blocks)

| Workflow | Before | After | Item |
|---|---|---|---|
| History with 5,001 other buyers' purchases in one 2,000-block window | fails on page 6 after 33 requests and 4.8 MB | the wallet's items load | P5 |
| Full history walk: log bytes downloaded for 40 own items | 1,005,335 B (1,066 logs) | 47,777 B (40 logs) | P5 |
| One window behind log retention with 1,000 other accounts' events: requests, bytes | 1,006, 16.5 MB | 7, 82 KB (measured as the filter's what-if) | P5 |
| Reveal time for a reveal more than 20,000 blocks back | fails at every new snapshot (17 requests each) | read once, then remembered | P12 |

### Server and crons (G4)

| Workflow | Before | After | Item |
|---|---|---|---|
| Draw runner idle runs with one abandoned draft among 600 (getRaffle per run) | 500, 500, 500 | 500, 102, 2 | P9 |
| Same, requests per run | 527, 527, 527 | 527, 129, 29 | P9 |
| Counting 1,000 lots with modeled Sepolia gas: requests over the whole draw | 4,424 | 3,962 | P16 |
| Public feed, empty four-range miss: requests | 26 | about 11 | P8 |
| Signed route with a signature no wallet can make: RPC reads before the refusal | 5 (agreements 6) | 0 | AA-16, P7 |
| 100 distinct feed cursors from one client | 100 scans, 2,600 requests | limited per client | AA-16 |

Not changed: an idle draw runner still reads every raffle above its low-water mark (up to 500 per run) when that many raffles are really open; drafts are permissionless, so this is bounded by the scan limit rather than by abuse protection.

## Ambiguous requirements (questions for the owner)

These were found reachable but the intended behavior is not established by the documents, tests or code, so they were not treated as defects. Each is phrased as the decision needed.

1. Signed request format. LABx signs `LABx <operation> vN` JSON with the origin as a field. That stops cross-deployment replay, but wallets cannot match the origin against the site asking, as they can with EIP-4361 (Sign-In with Ethereum) messages. A third-party site that persuades a user to sign the exact text could read that wallet's receipt emails or send its receipt to an address it chooses. Should signed requests move to EIP-4361 formatting?
2. Agreements on the receipts page. Since one-click buying (`efc8024`), acceptance is recorded on chain by `buyPack`, `saveAgreement` has no caller, and the receipts page shows "Not recorded" for every newer purchase. Should the page say acceptance is recorded on chain, list only stored agreements, or stay as is? Should `/api/agreements` be retired like `/api/amoe/*`?
3. Unreviewed drafts in the public catalog. Any address can create a draft whose title, artwork and description then appear on the home page and on a labx.art raffle URL; on-chain titles are not stripped of control or bidirectional-override characters. Should the catalog list only raffles LABx admitted or opened?
4. One RPC setting for server and browser. The server reads `NEXT_PUBLIC_RPC_URL`, which the client bundle inlines, so a keyed or higher-quota server RPC would be published to every visitor. Should the server get its own setting? The deployed value is UNKNOWN.
5. Seller revenue. The studio's "Sales" counts principal later refunded on cancelled raffles, so it does not reconcile with "Your share after the 2% fee". Exclude refunds, or add a refunded line?
6. Entry expiry wording. "12 months" (published terms, receipt email, membership pages) differs from the contract's 365 days by one day across 29 February. No draw is affected. Which wording is authoritative?
7. Bot check-in day boundary. A check-in signed just before 00:00 UTC that arrives just after is refused. Is a grace window wanted, given the route is legacy?
8. Email receipt before finalization. The receipts page offers "Email receipt" right after a purchase, but the server needs a finalized block (about 13 minutes) and answers every failure, including RPC errors, with 400 "could not be verified". Should the page wait or explain, and should outages answer 503?
9. Finalized head disagreement. When two finalized-head reads on a load-balanced RPC disagree, the public feed answers 503 and a cron run degrades; the recheck is deliberately fail-closed. Retry within the request instead?
10. Failed receipt sends. An unacknowledged send answers `200 {delivered: false}` and nothing logs it; `LAUNCH.md` asks for monitoring of failed receipts. Is a store query enough, or is a log line or status wanted?
11. Alert subjects. Sepolia and mainnet alerts for the same raffle id have identical subjects. Name the network in the subject?
12. Pages mounted after a confirmed transaction (AA-24). The studio, profile lists and owner review read the latest block with no minimum on a new mount or reload. The owner review's duplicate Approve request is being fixed as FU-11; whether every list must wait for a block after a confirmation made on another page is open.
13. List paging after the state window (AA-28). Load more reuses the first page's pinned block, so it fails for good once that block is older than the RPC keeps state for. Re-pin and restart the list, or accept a reload?
14. Failed gas estimate (AA-21). A transport or rate-limit failure during the estimate ended the automatic purchase with "This transaction would fail on the network". The message is being corrected; whether the automatic purchase should retry is open.
15. Notification reads during outages (AA-26). Failures are not cached and the bell keeps polling every 60 s per tab. Is negative caching or backoff wanted?

## Intentional behavior confirmed

- Raffles opened before the reviewed owner or opening policy changes can no longer be bought through LABx. This is the documented trust rule (`web/lib/chain/README.md`, handoff section 13), pinned by `activation-trust.integration.test.ts`.
- Alerts and receipts that exhaust their retry window are terminal; the operator surfaces are one cron log line and a documented read-only SQL query (`docs/build/raffle-notifications-20261009.md`).

## Cleanup and refactoring

On 15 November the owner added a cleanup and refactoring request to the audit. Refactoring runs after the audit's fix branches merge, so the behavior fixes are reviewed on their own and the refactor does not conflict with them. Every refactor unit must leave behavior and every persisted or wire format unchanged (browser storage keys and records, server store keys and records, signed message text, API routes and shapes) and must pass the same suites, browser lanes and performance request counts before and after.

### Repository housekeeping (done)

- Removed 10 stale worktrees under `.claude/worktrees` left by earlier sessions, all on branches already merged into `main` and with no uncommitted changes except one: the 7 November fork rehearsal's manifest entry for a throwaway address, saved as a patch outside the repository before removal.
- Deleted 81 local branches that were either merged into `origin/main` or identical to their copy on `origin` (the squash-merged audit branches). No commit was lost: each is reachable from `main` or from `origin`.
- Kept: `main`, the audit branch, the live `app-audit/*` fix branches, and 33 branches checked out in worktrees managed by T3 for earlier threads (`~/.t3/worktrees/labx`) or by another tool (`~/security-audit-skill`). Those belong to their owners' bookkeeping and were not touched.
- Kept the owner's untracked local files in the main checkout (`CLAUDE.md`, `LOCAL_SETUP.md`, `docs/handoff/`, untracked notes under `docs/build/`, `artifacts/`).

### Refactoring plan

A read-only inventory (six scouts: dead code, module structure, readability, the test suite, repository and tooling, route and library layering) measured the codebase at the audit branch, and a planning pass turned it into ordered, behavior-preserving units. Main measurements:

- Dead TypeScript is small: 16 exports nothing reaches out of 2,848 top-level declarations, plus 14 unused imports or parameters. All 109 service and port methods have a production caller. About 11% of `globals.css` (41 classes, 81 rules) can match no rendered element.
- The import graph has no runtime cycles and no route handler reaches client code. Three boundary problems: the raffle, seller and receipts pages ship the server-side receipt and agreement modules to the browser because the signed-message builders they need live there; three route handlers load the action builder through a UI formatter; and two type-only cycles.
- Eleven files exceed 350 lines; the densest are `RaffleWorkspace.tsx` (74,017 characters, 58 lines over 200, the longest 1,338) and `OwnerReview.tsx` (69,652 characters, 49 lines over 200, the longest 1,741). Of the 871 source lines over 160 characters, a formatter would fix 847; the rest are legal-copy strings.
- About 15 helpers exist twice byte for byte, 36 conditions pack six or more boolean operators on one line (nearly all are record parsers at the persisted-state boundary), and 113 nested ternaries choose values.
- The test suite repeats the same fake stores, wallets and RPC nodes across many files, uses about 60 opt-in switches, and two browser suites (`frontend-consistency.browser.test.ts`, `client-state-machines.browser.test.ts`) are never run by CI.

Units, in order: capture a post-merge baseline; pin every wire and persisted format with characterization tests (every route's status, headers and body; every signed-message builder's exact text; stored record round trips) before anything moves; delete dead TypeScript and unmatched CSS; close `.gitignore` gaps and add `.editorconfig`; adopt Prettier and reformat in one mechanical commit listed in `.git-blame-ignore-revs`; add ESLint and type-check gates in CI (outside `next build`); wire the never-run browser suites into CI; shared test fixtures; move the signed-message builders and the Resend sender to their own modules so the browser no longer ships server code; one cron helper; delete exact-duplicate helpers; one draft encoder; split `RaffleWorkspace.tsx`, `OwnerReview.tsx`, the notification processor and the seller form's pure model into named files; name the contract-mirrored limits and repeated windows; rewrite the packed record parsers as named parsers with one check per line, proven by table tests over accepted and refused inputs before and after; one helper per repeated idiom; one signed-route template that keeps today's check order; named functions instead of value-picking nested ternaries; a docs index; and a final release-candidate verification against the baseline.

Decisions taken under the owner's request: adopt Prettier at line width 140 for TypeScript and JavaScript (CSS stays as it is, because formatting `globals.css` would roughly triple its length); adopt ESLint and the unused-code type check as CI gates; wire the two never-run browser suites into CI and treat any failure as an audit defect; delete production code that only tests keep alive, except the agreement-saving client code, which waits on the decision about retiring `/api/agreements`.

Left for the owner: consolidating the opt-in switches into four lanes (it reverses the 7 October choice that enabling one lane does not enable others); renaming test files by behavior, which also renames paths the audit records cite; deleting four unreferenced public files (530 KiB), which the 7 October cleanup contract said to keep; changing the receipt route's error-prefix allowlist to an exact match (a behavior change, not a refactor); the untracked local files in the main checkout; and merging and deploying the result.

### Batch A: safety net and deletions (merged at `7b4b95a`)

- Characterization tests (U02), 117 in the default suite: `web/test/route-responses.test.ts` runs every API route through each path and compares status, every header, the body and every log line with a fixture recorded before any refactor; `web/test/signed-messages.test.ts` pins the exact text of every live signed-message builder; `web/test/persisted-formats.test.ts` writes and reads back every browser and server record format through its module. Negative controls (dropping one response header, bumping a message version, renaming a journal field) each make them fail.
- Dead TypeScript (U03): the 16 unreachable exports, 14 unused imports and parameters and the unimported `pieces.ts` are deleted; two test-only helpers moved into test fixtures. `requestContext` and `changeReviewAttestation`, which only tests called, are retired with their three test cases (eight runs).
- Dead CSS (U04): 81 rules, the dead members of 7 selector lists and 4 declarations in `globals.css`, and 10 rules and 3 list members in two CSS modules, all removed with a CSS parser that kept every live rule's order and every comment. Twenty screenshots before and after are pixel-identical. The follow-up `e251e0a` also removes the two `.bench` rules, which no element uses.
- Repository settings (U05): `.gitignore` now covers every `.env*` file except `.env.example`, the `.next-*` build directories, `/artifacts/` and local Claude settings and worktrees (the owner's `artifacts/` files stay on disk, now ignored); `.editorconfig` records today's style and leaves contract source, vendored libraries, deployment records and Markdown line breaks alone; `.nvmrc` names Node 22.
- Checks: the independent review (PASS at `433da91`) found no behavior change. It compared minified builds of every changed production file and the string literals of every bundle, and reran the default suite, the type check with the unused-code flags and the chain lane. Default suite after the merge: 1,700 passed, 2 expected failures, 446 skipped (1,591 before, plus 117, minus the 8 retired runs); type check clean.
- Left from the review, low: two values are still exported but used only in their own file (the deferred unexport item); build chunk names depend on the checkout path, so build comparisons must use one directory. Outside the repository, `/home/tx/labx-e2e/mainnet-rehearsal/approved-deployments-rehearsal.patch` has the deleted `LEGACY_RUNTIME_HASH` line as context and needs a refresh before it is applied again.


### Documentation index (U29, merged at `df73b90`)

- `docs/README.md` indexes every tracked document: the root documents, the deployment records, the five audits and the build records by topic, with the historical ones labelled. `docs/build/README.md` now lists the five build records it was missing and the November audits.
- `SECURITY-REVIEW.md`, which reviews the retired v1 contract, moved unchanged to `docs/audits/SECURITY-REVIEW.md`, and its one inbound reference follows it.
- README's mainnet paragraph now states only what `deployments/mainnet.json` records: the deployment offered the raffle and its VRF subscription to the Safe, and the Safe's acceptance is not recorded in the repository. `SECURITY.md` now says the registry holds the Sepolia v3 and mainnet v3 entries. `LAUNCH.md` names both releases in its first sentence.
- Checks: the independent review passed; links resolve, every command the root docs name exists, and the diff touches documentation only. Default suite unchanged.
- For the owner: a dated record of the Safe's acceptance (its transaction hashes, or an `owner()` read) would let README cite ownership directly.
### Batch B: formatting and gates (U01, U07, U08, U10, merged at `229770d`)

- U01: the AppKit restoration race test uses fake timers. The default suite's wall time fell from 43.9 s to 13.4 s. Reverting either production fix it guards fails the same tests as before the change.
- U07: Prettier 3.3.3 (print width 140, no trailing commas, TypeScript and JavaScript under `web/` only) in one commit, `b2605b3`, listed in `.git-blame-ignore-revs`. That file stays valid only while `b2605b3` reaches `main` unchanged, so this history must land with a merge commit, not a squash.
- U08: ESLint 9 with `eslint-config-next`, and `lint`, `typecheck`, `format` and `format:check` scripts. `next build` does not lint. CI runs all three gates. Lint allows the 15 warnings present today and fails on a sixteenth.
- U10: CI runs the two browser suites that were never in it (`frontend-consistency`, `client-state-machines`) and the WalletConnect accessibility check. The browser job has 45 minutes.
- Independent review: pass with findings. Three comparisons of the formatting commit (syntax trees, token sequences, per-file compiled output) found one class of difference: Prettier split 15 JSX text children with `{" "}`. The rendered text, whitespace and accessible names are identical, and server HTML gains a `<!-- -->` separator at those places. Accepted as is.
- Fixed from the review: a lint suppression in `SellerDashboard.tsx` that stopped covering its target after formatting, one suppression that no longer suppressed anything, the accessibility step being skipped when the browser tests on its shard fail, the browser job's time limit, and the README's check list.
- Checks on the merge: `format:check`, `lint` (0 errors, 15 warnings), `typecheck`, default suite 127 files, 1,700 passed, 2 expected failures, 446 skipped. The reviewer also built the head and ran the two new browser suites (15 of 15). Not run on the merge: the full browser lane, the chain lane and `forge`; CI runs them on the pull request.
- Open: neither version of the U01 test guards the 20 second restore deadline in `wallet-connectors.ts`.
