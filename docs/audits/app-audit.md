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
