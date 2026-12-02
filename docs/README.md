# Documentation index

This page lists the project's documents and what each one is for. When a document and the current source disagree, the source is authoritative.

## Project documents

- [README](../README.md): the product, deployment status, repository layout, local checks, contract policy and configuration.
- [SECURITY](../SECURITY.md): assets, roles, trust boundaries and known limits.
- [LAUNCH](../LAUNCH.md): the release and migration plan, including the mainnet deployment procedure.
- [LEGAL](../LEGAL.md): product notes for counsel. They are an engineering draft, not a legal opinion or clearance.
- [DESIGN](../DESIGN.md): brand, materials, layout, motion and accessibility rules for the website.
- [Workflow service](../web/lib/chain/README.md): the approved deployment registry, wallet transactions, trust checks and pending transaction recovery in `web/lib/chain/`.
- [Brand reel](../tools/brand-reel/README.md): how the promotional film is rendered, its story and its tools and assets. [The narration notes](../tools/brand-reel/narration/README.md) cover the voice and final mix.

## Deployment records

- `deployments/mainnet.json` records the mainnet deployment. `contracts/script/mainnet-deploy.sh` writes it and keeps each forge run file beside it.
- [Verified v3 Sepolia registration](build/v3-sepolia-registration-20261008.md) records the Sepolia deployment, its Safe acceptance and its source manifest.

## Audits

The November audits are source and test audits by AI agents, not formal security audits.

- [Application audit](audits/app-audit.md), started 14 November 2026: the single record for the ten-area audit, with its findings, fixes, verification and refactoring plan.
- [Access control](audits/access-control.md), [security flows](audits/security-flows.md), [frontend consistency](audits/frontend-consistency.md) and [state machines](audits/state-machines.md), 10 November 2026: the area audits that the application audit keeps as detailed references.
- [Security review](audits/SECURITY-REVIEW.md): superseded. It reviews the retired v1 contract, and its instructions do not apply to version 3.

## Build records

Each record in `docs/build/` holds one task's contract, candidate revision and evidence. [The build index](build/README.md) lists every record with its status. The current records, by topic:

- Contract and deployment: [v3 Sepolia registration](build/v3-sepolia-registration-20261008.md), [activation guard](build/v3-activation-guard-20261008.md), [Sepolia native VRF billing](build/sepolia-native-vrf-20261007.md), [admission and minimum buyer fee](build/raffle-admission-minimum-fee-20261007.md), [permissionless draw and bounded snapshots](build/permissionless-draw-20261007.md) and [Forge lint triage](build/forge-lint-triage-20261010.md).
- Seller workflow: [the three seller actions](build/three-action-flow-20261010.md), [seller workflow simplification](build/seller-workflow-simplification-20261010.md), [seller portal scope](build/seller-portal-fees-20261007.md), [seller workspace layout](build/seller-layout-20261008.md), [wallet NFT picker](build/wallet-nft-picker-20261008.md), [automatic seller commitment](build/automatic-commitment-20261008.md), [Safe approval handoff](build/safe-approval-20261009.md) and [five membership tiers](build/five-membership-tiers-20261010.md).
- Wallet and transactions: [wallet and checkout review repairs](build/review-repairs-20261007.md), [transaction outcome recovery](build/transaction-outcomes-20261007.md), [unified wallet connection](build/unified-wallet-20261008.md), [direct transactions from delegated accounts](build/smart-wallet-direct-20261010.md) and [private-record feedback](build/private-record-feedback-preflight-20261007.md).
- Server jobs and reads: [draw runner](build/draw-runner-20261010.md), [raffle notifications](build/raffle-notifications-20261009.md) with [its review repair](build/raffle-notification-review-repair-20261009.md), and [bounded read cost](build/scalability-hardening-20261007.md).
- Repository and CI: [repository cleanup and portable verification](build/repository-cleanup-plan-20261007.md), [dependency and CI security](build/dependency-ci-security-20261007.md), [the Aikido CI finding](build/aikido-vendored-ci-20261007.md) and [the design skill install record](build/emil-skills-install-20261007.json).

Historical records stay as evidence for their exact revisions only. The build index labels each one:

- The 6 October reports predate the current version 3 seller, fee, admission and recovery candidate.
- The seller portal report and the repository cleanup contract supersede the earlier website candidates.
- The unified wallet connection replaced the first WalletConnect slice's separate wallet choices.
- The seller portal fee, admission fee and contract policy preflights are design inputs. Their implementation reports and the current source are authoritative for implemented behavior.
- The saved design references were inputs to the 6 October refresh. `DESIGN.md` holds the current rules.

Evidence paths under `artifacts/<record>/` in the build records and audits are local only. They name files kept on the machine that ran the work, outside version control, so a clone does not have them.
