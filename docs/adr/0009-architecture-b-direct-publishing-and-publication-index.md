# 0009: Architecture B direct publishing and local publication index

- Status: Accepted
- Date: 2026-12-15
- Deciders: Project Owner, press_system_architect, publication_contract_guardian, agent_runtime_security_engineer
- Supersedes: [0006](0006-desktop-first-durable-ledger-and-outbox.md)
- Superseded by: none

## Context

`ADR-0006` introduced an append-only hash-chained JSONL ledger, multi-device outbox segments, and multi-stage workflow orchestration (`selected -> processing -> validating -> review_ready | repairing | needs_human_intervention`). For the M1 release targeting Windows Obsidian Desktop publishing to an Astro site repository on GitHub, publishing is human-initiated and interactive: the author selects a note, previews transformed Markdown and stripped media locally, inspects any remote drift diff, explicitly confirms a single-use snapshot pin, and commits directly or opens a pull request via GitHub. Maintaining an append-only event ledger and background queue/orchestrator adds operational complexity without improving safety for this single-user desktop Git workflow, where GitHub itself maintains commit and PR history. At the same time, the frozen Phase 0–1 modules and their contract test suites must remain intact on disk while keeping the shipped plugin runtime (`main.js`) completely free of superseded runtime machinery.

## Decision

Adopt **Architecture B**, structured around six flat modules for the Windows Obsidian Desktop + GitHub + Astro M1 milestone:

- **Six flat modules**:
  1. `Workspace UI`: Obsidian views, settings tab, local diff/preview surface, and single-use confirmation dialog bound to `PublishConfirmationSession`.
  2. `Content Pipeline`: Read-only vault note intake, frontmatter field mapping, Markdown/callout/link transformation, LF normalization, and SHA-256 / Git blob SHA-1 computation.
  3. `Media Pipeline`: Referenced attachment resolution, metadata/EXIF stripping (with desktop canvas re-encoding fallback), and deterministic asset hashing.
  4. `Site Profile`: `AstroSiteProfileV1` and `PluginSettingsEnvelopeV3` (`data.json`) with fail-closed validation and non-destructive detection of legacy v1/v2 or corrupted plugin data.
  5. `Local Publication Index`: Durable local sync state stored at `${vault.configDir}/plugins/baukasten-press/publication-index.json` with a `.bak` backup file and a `pendingPublish` pre-write WAL intent persisted before remote Git mutations.
  6. `GitHubProvider`: GitHub REST/GraphQL transport using Obsidian's `requestUrl` (`HttpTransportPort`), supporting direct branch commits, pull-request publishing, conflict detection against local index baselines, and recovery of interrupted `pendingPublish` intents.
- **In-place runtime isolation**: Historical Phase 0–1 modules (`src/domain/publication-contract.ts`, `src/contracts/integration-contracts.ts`, `src/domain/publication-state-machine.ts`, `src/domain/publication.ts`, `src/application/durable-ledger.ts`, `src/application/processing-orchestrator.ts`, `src/application/publication-queue.ts`) remain untouched on disk for contract-test continuity, with `0` runtime imports from `src/main.ts` so `main.js` bundles `0` bytes of historical ledger, orchestrator, queue, or state-machine code.
- **Credential boundary**: Store the GitHub Personal Access Token exclusively in Obsidian `SecretStorage` under `baukasten-press-github-pat` (favoring fine-grained `github_pat_...` tokens and rejecting forbidden OAuth scopes `workflow`, `delete_repo`, and `site_admin`). Credentials must never be written to `data.json`, `publication-index.json`, logs, or sanitized error summaries.
- **Platform and WebCrypto rules**: `src/` modules contain `0` `node:*` built-in imports, compute SHA-256 and Git blob SHA-1 digests exclusively via WebCrypto (`crypto.subtle`), avoid `globalThis`, `Object.assign`, and `el.style.* = ...` assignments, and contain no hardcoded `.obsidian` literals (using `vault.configDir` dynamically and runtime composition for the static defense-in-depth guard).
- **M2 deferral of live deployment verification (`ADR-0007`)**: In M1, publication concludes once the confirmed Git commit or pull request is recorded and the local publication index is updated. `ADR-0007` Layer A (GitHub Deployments API) and Layer B (CDN Release Beacon) live deployment verification are deferred to M2. `ADR-0008` rules for LF normalization, remote CAS re-query/reconciliation, and strict `.github/workflows/*` blocking remain active in Architecture B.

## Boundaries and invariants

- Source notes remain strictly read-only inputs (`ADR-0001`); `safeVaultContentPath` blocks vault config directories dynamically via `vault.configDir` and statically via defense-in-depth checks, and `safeRepoTargetPath` blocks `.git/` and `.github/` (including `.github/workflows/*`) before any GitHub API call.
- Pre-write WAL (`pendingPublish`) is persisted to `${vault.configDir}/plugins/baukasten-press/publication-index.json` (with `.bak` rotation) before executing remote Git writes so interrupted operations surface as `reconciliation-required` rather than silent overwrite or lost baseline state.
- Publish execution requires consuming a synchronous single-use `PublishConfirmationSession` pinned to the exact destination (`owner`, `repo`, `targetBranch`, `publishMode`, `contentDir`, `assetsDir`), `snapshotHash`, and per-artifact `(repoPath, contentSha256, gitBlobSha1)` digests.
- Legacy v1/v2 `data.json` envelopes and corrupted envelopes are discriminated explicitly (`legacy-v1`, `legacy-v2`, `corrupted`) and never silently dropped or overwritten.

## Alternatives considered

- Continuing with `ADR-0006`'s append-only segment ledger and multi-device outbox for M1 was rejected because it duplicates Git's own commit/PR history and delays interactive desktop publishing with unnecessary queue state machinery.
- Deleting historical Phase 0–1 modules immediately was rejected to avoid churn on existing frozen contracts and contract tests; in-place runtime isolation via `0` imports from `src/main.ts` achieves a clean `main.js` bundle with minimal diff.
- Storing GitHub tokens in `data.json` was rejected because plaintext plugin settings violate credential hygiene and Obsidian plugin security expectations.

## Consequences

M1 gains a compact, auditable 6-module desktop publishing architecture with crash-safe local index persistence (`publication-index.json` + `.bak` + `pendingPublish`), single-use cryptographic confirmation pins, strict WebCrypto/zero-`node:*` compliance, and zero historical runtime bloat in `main.js`.

## Follow-ups

Implement Architecture B modules incrementally behind the Wave 1 contracts and application ports (`src/domain/v422-types.ts`, `src/contracts/v422-security.ts`, `src/contracts/site-profile.ts`, `src/contracts/publication-index.ts`, `src/contracts/git-provider.ts`, `src/application/ports.ts`), wire `src/main.ts` exclusively to Architecture B, and schedule `ADR-0007` live deployment verification for M2.
