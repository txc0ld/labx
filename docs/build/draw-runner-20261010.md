# Draw runner and one-click seller finish steps, 2026-10-10

## Decision

On 2026-10-10 the user chose that LABx runs the draw steps after sales close. A seller then only confirms the draw and claims. The user also chose one-click seller finish steps. They did not choose one-click Buy, signing the agreement less often, or plain-language signed messages. The buyer flow keeps its current steps.

Risk tier: R3 for the runner, which signs from a server wallet, and R2 for the finish steps, which group wallet requests behind one click. Both need explicit invariants, independent behavioral verification and a fresh review. Production enablement needs the user to create and fund the runner wallet and set its key through their secure flow. No agent generates, reads or stores that key.

## Draw runner

A scheduled route, `GET /api/cron/draw`, runs every five minutes. It sends only these permissionless calls on the registered v3 deployment:

| Raffle state (read again before each step) | Call |
| --- | --- |
| Open, at or after `salesEnd`, at least one lot, before `salesEnd + DRAW_START_GRACE` | `close(id)` |
| Closed, not snapshotted, before the draw-start deadline | `snapshot(id, 100)`, repeated while time allows |
| Closed, snapshotted, `snapshotTotal > 0`, before the draw-start deadline | `requestRandomness(id)` |
| Drawn, and revealed or at or after `drawnAt + REVEAL_GRACE` | `settle(id)` |

The runner does not act on empty raffles, cancellations, claims, reveals, refunds, fee collection or anything owner-only.

### Invariants

1. **Authority.** The runner calls only `close`, `snapshot`, `requestRandomness` and `settle`. It decides with the same `availableActions` logic the website uses, builds calldata with the existing action builder, and simulates against a pinned block before every send. Each send has zero ETH value.
2. **Key isolation.** The key comes only from the server-only `LABX_KEEPER_PRIVATE_KEY`. It never appears in a `NEXT_PUBLIC_*` variable, a response, a log or the store. A missing or malformed key returns 503 and sends nothing, which also serves as the kill switch.
3. **Privileged keys refused.** Before any work, the route builds a privileged set at one checked block and refuses with 503 if the runner address is in it. The set starts with the contract `owner`, `pendingOwner`, the manifest's expected owner, the on-chain `treasury` and the pinned treasury. For every member with code, it adds that account's `getOwners()` and `getModulesPaginated(0x...01, 50)`, then does the same once more for members of those lists that have code. Members found at that second level are listed but not expanded. An account with an EIP-7702 delegation marker runs its delegate's code. It counts as a plain wallet, with nothing more to add, only when the delegate address (the 20 bytes after `0xef0100`) has no code. When the delegate has code, the account must answer both Safe calls like any other contract. The Safe calls are raw `eth_call` requests at the checked block, so a revert that asks for an off-chain lookup (CCIP-Read) is never followed. If any read fails, reverts or returns data that does not decode, or a module list does not end within one page, the route returns 503 and sends nothing. So a contract or a delegated account that is not a Safe stops the runner, and so does a node that answers a Safe call with an error.
4. **Authorization.** The same `Authorization: Bearer <CRON_SECRET>` check as the notification cron. It compares SHA-256 digests of the supplied and configured secrets with `timingSafeEqual`, so neither the content nor the length of the secret leaks through timing. A configured secret shorter than 16 characters counts as not configured, and both cron routes return 503.
5. **Deployment trust.** It runs only against the attested registered deployment from `serverWorkflow()`, never an arbitrary address.
6. **Bounded time.** The run deadline is 56 seconds after the request arrives. The scan, including its block and count reads, stops after 20 seconds, and also 5 seconds before a send would have less than 25 seconds left, so its reads end by 26 seconds into the run unless setup took more than 24 seconds; it always gets at least 2 seconds. The scan's final block check is bounded only by the run's work end. Setup, every chain read and every store read stop waiting 4 seconds before that deadline, so the cursor and low-water writes (at most 2 seconds together), the log line and the response always finish before 56 seconds. A send starts only with at least 25 seconds left. The broadcast waits at most 10 seconds, and the receipt wait ends at the same 4-second reserve.
7. **Bounded spending.** At most 6 broadcasts per run. Each send is priced with the site's fee rule: twice the latest base fee plus the node's tip, floored at 0.001 gwei. A maximum fee above 50 gwei per gas stops the run, so the runner waits while the base fee is above about 25 gwei. Each signed gas limit is the estimate plus a fifth, capped per call: 7,000,000 for `snapshot` and 400,000 for the others. A step above its cap is reported as `gas-cap` and nothing is sent. Before each send the runner requires a balance of at least gas limit times maximum fee, plus a tenth. A step it cannot afford is reported as `low-funds`, nothing is sent, and the run goes on to later raffles, which proceed only if they are affordable. Below 0.01 ETH the run reports `low-funds` and does nothing.
8. **No overlap.** An atomic store lease prevents two runs from sending at once (see "Lease rows" below). Nonces come from the pending nonce, and the runner waits behind any pending runner transaction. A failed or reverted send is reported and never retried within the same run.
9. **No stalls.** Every run re-reads chain state. A step that another caller took fails the pinned simulation, or later fails the gas estimate, and is reported as `skipped` with nothing sent; the run continues with the next raffle. When a step broadcasts nothing because of its gas cap or the balance, the run goes on to the next raffle. When a refused broadcast or a failed read or estimate stops the run, the saved cursor points past that raffle. Either way one stuck raffle cannot block the queue.
10. **Honest report.** The JSON response and the log line list each raffle, action, transaction hash, outcome and a fixed error label, with no secret material, error message or request body. Outcomes:
    - `succeeded` or `reverted`: the receipt says so.
    - `unknown`: a hash exists but the result is uncertain. The node said "nonce too low" or "already known" or returned an error viem does not recognize, the broadcast or the receipt wait timed out, or the connection dropped. The run then stops behind it. Since 16 November 2026 it is also `unknown` (label `NonceTooLow`) when the receipt that arrived belongs to another transaction that took the send's nonce.
    - `failed`: nothing was broadcast. The node refused the broadcast for a recognized reason (the run stops with `send-failed`), the estimate failed for a reason other than a revert or low funds (the run stops with `interrupted`), or the runner's own allowlist refused the prepared call (label `Refused`; the run goes on to the next raffle).
    - `skipped`: nothing was sent because the pinned simulation reverted (no label), the estimate reverted (`EstimateGasRevert`), or a read inside the pinned simulation failed or ran out of time (`Rpc` or `Timeout`).
    - `low-funds` and `gas-cap`: see invariant 7.

    Since 16 November 2026 the runner records every transaction it signs at a nonce before broadcasting it, each in its own slot key `draw-runner:send:<runner>:<nonce>:<slot>` (1 to 16) written with `setIfAbsent`, and broadcasts nothing when that write or the record read fails (the run stops with `interrupted`). The earlier `draw-runner:last-send` record is only read, as slot 0. A failed end-of-run cursor write keeps an earlier unhealthy status instead of replacing it with `interrupted`. See `docs/audits/app-audit.md`, issues I-15, I-19 and I-21.

    Status `record-full`: the runner has recorded 16 transactions at one nonce and none was mined, so it sends nothing more at that nonce. To recover, stop the cron (or wait until no run holds the lease), send any transaction from the runner key at that nonce (for example a zero-value transfer to itself), wait for it to be mined, then resume the cron; the runner moves on to the next nonce.

    A failed raffle read, balance read or nonce read records no item, stops the run with status `interrupted` and saves the cursor past that raffle. A failed scan read records no item either and also saves the cursor past that raffle. The run still works on the raffles the scan read before it, then reports `interrupted` unless it stopped earlier for another reason. A failure in the lease, the first balance read, the cursor or low-water read, pinning the block, reading the raffle count or checking the deployment returns 503 "The draw runner did not complete." `sends` counts only broadcasts that happened or may have happened. The error label is one of `InsufficientFunds`, `NonceTooLow`, `EstimateGasRevert`, `Timeout`, `Rpc`, `Other` or `Refused`, or null. All but `Refused` come from the viem error classes in the cause chain. `ok` is true only when the status is `complete`, `busy`, `send-cap` or `deadline` and every item `succeeded` or was `skipped` with no label or `EstimateGasRevert`. A `deadline` run is ok only if it made progress: it finished checking at least one raffle, or the scan found nothing to do but read at least one raffle. A run that stalls because the scan or the first check used up the send window shows `ok` false.

### Scan

The store keeps a low-water mark, `draw-runner:low-water`, saved as `<contract>:<id>`. Every raffle below that id was settled or cancelled when a scan read it. Those phases are final in the contract, so those raffles are not read again.

Each run reads up to 500 raffles in id order from the saved cursor, wrapping past the newest raffle back to the low-water mark. It reads one `getRaffle` tuple per id at the pinned block, 8 at a time, and stops reading when its time is up (see invariant 6). Only open raffles at or after `salesEnd` and closed raffles, both before the draw-start deadline, and drawn raffles that are revealed or past the reveal grace get the full read, decision and pinned simulation. Drafts, raffles waiting for randomness, settled and cancelled raffles are dropped after the one read. The scan keeps the raffles it read before its first failed or unfinished read. The next cursor is the first raffle it did not read, or the one after a raffle whose read failed.

The mark moves up only over raffles the scan kept and read as settled or cancelled at the pinned block. It stops at the first raffle the scan did not read or that is in any other phase, such as an old draft. A mark saved for another contract, or above the raffle count, is ignored and the scan starts again from raffle 1. If a chain reorganization undoes a settle or cancel after the mark passed it, the runner does not go back to that raffle, and the seller sees the manual step after 30 minutes.

With up to 1,000 raffles at or above the mark, two runs (about ten minutes) read every one of them. At 8 reads at a time, 500 reads fit in 20 seconds only when each read takes under about 0.3 seconds on average. A slower node covers fewer raffles per run. A run that stops at its send cap or deadline saves the raffle it did not reach, so a busy queue can take longer.

### Lease rows

The vercel.json schedule runs the route every five minutes on the clock. The lease key is the five-minute bucket of the run's start time, and a run also takes the next bucket's key when its 56-second deadline falls in that bucket. All keys go in one atomic `setIfAbsent`. Two runs that are active at the same instant both need that instant's bucket key, so only one of them can hold the lease. A unit test checks every pair of overlapping start times around a bucket boundary in 250 ms steps. A run that starts on schedule finishes inside its own bucket and writes one row. A run that starts in the last 56 seconds of a bucket writes two rows, and can block the next scheduled run if it starts within that window.

The store has no delete or expiry, so lease rows accumulate at about 288 a day, which is about 105,000 small rows a year (a key of about 30 bytes and an ISO timestamp). Follow-up: add a store delete or expiry, or a periodic maintenance job that removes `draw-runner:lease:` rows older than a day.

The file store lease is atomic only within one Node.js process, because it serializes writes with an in-process queue. Use it for local development only. Vercel requires a configured provider, and the Neon store's `setIfAbsent` is a single atomic insert.

### Checks

- `npm test` covers the decision table, the privileged set (on a real viem client against a fake node, including EIP-7702 accounts whose delegate has no code, answers like a Safe, reverts, answers only one Safe call or fails, and Safe calls that revert with an off-chain lookup), the funding and gas rules, the allowlist refusal, the key formats, the scan (1,000 raffles read within two runs, at most 8 reads at once, failed and slow reads), the low-water mark (settled and cancelled raffles below it are not read again, it never passes a failed, unread or other raffle, and a mark for another contract is ignored), the time budget with fake timers (including a 12-second setup with 2-second reads, a scan that runs out of time before any raffle, and block reads that count toward the scan time), the error labels with a real viem HTTP transport, the lease boundaries and the bearer check.
- `RUN_DRAW_RUNNER_INTEGRATION=1 npm test -- test/draw-runner.integration.test.ts --maxWorkers=1` runs the route against a local anvil chain, including a runner that is the pending owner, a treasury Safe module, a treasury Safe signer, a module of a nested Safe, or a module or signer of a treasury that is an EIP-7702 account delegated to a Safe, a treasury delegated to code that reverts every call (refused as unchecked), a treasury delegated to an address without code (runs), a treasury that reverts with an off-chain lookup to a loopback gateway (refused, gateway never called), an estimate race and a low-balance run.
- `RUN_DRAW_RUNNER_FORK=1 npm test -- test/draw-runner.fork.test.ts --maxWorkers=1` starts a loopback anvil fork of Sepolia (upstream reads from `LABX_FORK_RPC_URL`, default the public Sepolia RPC) and checks that the runner sends nothing for the existing raffles and refuses the privileged cases, including a treasury that is an EIP-7702 account delegated to the Safe v1.4.1 singleton with the runner as a module, a pending owner delegated to an address without code, and a pending owner delegated to code that is not a Safe (refused as unchecked). It sends nothing to Sepolia.

### Operations: turning the runner on and off

Measured gas per step on the local chain: `close` about 32,000, `snapshot(100)` about 4,900,000, `requestRandomness` about 160,000 and `settle` about 47,000. A full draw for a raffle with 100 entries costs about 5.1 million gas. Before each send the runner needs the full gas limit at the current maximum fee in its balance, which for one `snapshot` at 50 gwei is about 0.32 ETH.

To turn it on:

1. In your own wallet app, create a new account to use only as the LABx draw runner on Sepolia. Do not reuse an account that owns, signs for, or is a module of the LABx owner Safe or the treasury; the runner refuses to start with such a key. Do not use the account that owns the VRF subscription or sells raffles either (Labx.deployer).
2. Send it about 0.5 Sepolia ETH from a faucet or from another of your accounts.
3. In the wallet app, export the new account's private key. In Vercel, open the project, then Settings, then Environment Variables. Add `LABX_KEEPER_PRIVATE_KEY` with that key (64 hex characters, with or without `0x` at the start), for the Production environment only, and mark it Sensitive. Do not paste the key anywhere else.
4. In the same place, add `NEXT_PUBLIC_LABX_DRAW_RUNNER` with the value `1` for Production. Check that `CRON_SECRET` is set and at least 16 characters long.
5. Redeploy Production, because environment variable changes apply only to new deployments.
6. After the next five-minute mark, open the project's Logs in Vercel and filter by `/api/cron/draw`. The `draw-runner` log line shows the status, the number of sends and each item. `complete` with no items means there was nothing to do. A 503 response means `CRON_SECRET` is missing or too short, the key is missing, invalid or privileged, the deployment could not be checked, or the run did not complete. Each 503 also logs a `draw-runner` line with `ok: false` that names the reason and, once the key parses, the runner's address. Whitespace around the key is ignored.

Top up the wallet when a run reports `low-funds`.

Chainlink's nodes answer a draw only when the VRF subscription holds enough to pay for it at the gas lane's maximum price. Chainlink documents the minimum as (callback gas + 200,000 verification gas) × lane maximum × (100 + premium)%, plus the flat fee: about 0.434 ETH for 500,000 callback gas on Sepolia's 500 gwei lane, and about 0.149 ETH for the 400,000 callback gas the mainnet deployment pins, on mainnet's 200 gwei lane (24% native premium). It is an estimate, not an exact threshold: raffle 3 waited in Drawing at 0.1 ETH and was answered a minute after a top-up to 0.35 ETH. The review page shows the subscription's balance against this estimate before approval. Anyone can top it up with `fundSubscriptionWithNative(subscriptionId)` on the coordinator.

The runner's `requestRandomness` cap is 1,200,000 gas: the real coordinator used 649,603 on raffle 3, against about 160,000 on the local mock.

If an owner, treasury or Safe signer turns on a smart-account delegation that is not a Safe, the runner stops until reviewed, and sellers see the manual steps after 30 minutes.

To turn it off, delete `LABX_KEEPER_PRIVATE_KEY` from the Vercel Production environment and redeploy. The route then returns 503 and sends nothing. Also delete `NEXT_PUBLIC_LABX_DRAW_RUNNER` before that redeploy if sellers should see the manual buttons again.

### User-visible effect

When `NEXT_PUBLIC_LABX_DRAW_RUNNER=1` is set (a non-secret flag the user sets together with the key), the seller page shows "LABx closes sales and starts the draw automatically. This usually takes a few minutes." It does not ask the seller to close, count entries, start the draw or finish the raffle. The manual buttons stay available in a closed "Run it yourself" disclosure in case the runner is down. If a step is still pending 30 minutes after it was due by block time, the seller page and Studio card show it as the seller's own next step with "LABx hasn't run this step yet. You can run it yourself." Close, count entries and start draw are due at `salesEnd`. Finish raffle is due at `drawnAt + REVEAL_GRACE` before a reveal. After a reveal, the raffle page and the Studio card both count from the later of `drawnAt` and the block time of the raffle's `Revealed` event. With the flag on, each reads that event for a drawn raffle with a confirmed draw, searching back from the raffle's block in 2,000-block windows, no further than the deployment block or 20,000 blocks. Until that read succeeds, and if it fails or finds nothing, the view counts from the block time at which it first saw the draw confirmed with the same deployment service. That time is never earlier than the event, and a reload restarts it. Either way the finish step is never due later than `drawnAt + REVEAL_GRACE`, because the runner settles any drawn raffle once the reveal grace ends, so a long runner outage always brings the manual step back. One gap remains: once the `Revealed` event is older than the 20,000-block search (about 2.8 days on Sepolia), each fresh load counts from first sight again, so the automatic message can show for 30 minutes per load until that cap applies. The manual button stays in "Run it yourself" throughout. Without the flag, the page behaves as before.

## One-click seller finish steps

- **Confirm the draw.** One click asks the wallet for the draw-setup signature, then prepares the `reveal` call and sends it straight to the wallet, with no extra website screen. A rejected or failed step stops and leaves the step available to retry.
- **Cancel and get NFT back.** For an expired raffle with no memberships, one click sends `cancel`. It waits for canonical confirmation, then prepares `reclaimPrize` freshly and sends it. If the second request is rejected, the page shows Reclaim NFT as the next step, based on chain state.

### Invariants

1. Every request still goes through `service.prepare`, `service.submit` and `service.confirm`, so the journal, Web Locks, exact-intent checks and recovery are unchanged.
2. The second request is prepared only after the first is canonically confirmed. A rejection, revert or ambiguity stops the sequence.
3. A reload never continues a sequence automatically. The page shows the state-based next step, which the seller presses again.
4. Each request remains a separate wallet confirmation. Nothing is batched into one signature.
