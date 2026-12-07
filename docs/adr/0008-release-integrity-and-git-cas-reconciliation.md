# 0008: Release integrity and Git CAS reconciliation

- Status: Accepted
- Date: 2026-12-06
- Deciders: Project Owner, press_system_architect, publication_contract_guardian
- Supersedes: none
- Superseded by: none

## Context

Git-backed publishing introduces concurrency and provenance edge cases: cross-platform line endings or UTF-8 BOMs can alter artifact hashes, GitHub GraphQL `updateRefs` returns opaque errors under `beforeOid` races without a typed CAS code, pull-request squash merges strip commit trailers, and protected branches may enforce signed commits. Meanwhile, `src/domain/publication-contract.ts` defines a frozen 13-field `PublishedRecord` (`ADR-0003`) that must not be mutated for multi-item release aggregates.

## Decision

Adopt canonical release integrity checks and effectively-once Git compare-and-swap (CAS) reconciliation, empirically validated by `PoC 2` (`5/5 PASS` on `2026-12-06`):

- **Canonical normalization and manifest identity**: Normalize content to LF (strip UTF-8 BOM `\uFEFF`, normalize `\r\n` and `\r` to `\n`) before computing `artifactRevisionDigest` or Git blob hashes. Represent `ReleaseManifest` in RFC 8785 JCS form by extending `canonicalJson` checks rather than introducing a parallel canonicalizer. Persist an in-tree `.baukasten/release-manifest.json` (`schemaVersion: 1`, `releaseId`, `manifestDigest`, deliberately omitting `commitSha`) alongside commit trailers (`Baukasten-Release-Id`, `Baukasten-Manifest-Digest`) so pull-request squash merges that strip trailers reconcile deterministically via `in-tree-marker-only` plus tree/blob hashes.
- **Unconditional CAS re-query and 5-case reconciler**: On any GraphQL `updateRefs` failure (empirically confirmed to return a generic `"Something went wrong"` error with zero typed CAS code under concurrent `beforeOid` race), unconditionally re-query the remote ref OID and evaluate the 5-Case Reconciler (`RECONCILED_CASE_1`, `INTEGRITY_CONFLICT`, `SAFE_TO_RETRY_CASE_3`, `CONFLICT_HALTED`, `RECONCILIATION_PENDING`).
- **Signed-commit branch rulesets**: When target branch rulesets require signed commits, write through GraphQL `createCommitOnBranch(expectedHeadOid)` (empirically confirmed to provide typed `STALE_DATA` CAS and verified GitHub `web-flow` GPG signatures) and key reconciliation on `(releaseId, manifestDigest, targetTreeSha / blob hashes)`.
- **Domain contract boundary**: Preserve the frozen 13-field `PublishedRecord` in `src/domain/publication-contract.ts` unchanged; model release-level aggregates as `ReleasePublishedRecord` in `src/contracts/`.

## Boundaries and invariants

- `ReleaseManifest` excludes `commitSha` so `manifestDigest` stays invariant across commit rewrites, `createCommitOnBranch` signed commits, and squash merges.
- Canonical serialization extends existing `canonicalJson` validation rather than introducing a duplicate canonicalizer.
- Any uncertain or failed Git ref mutation must re-query remote state and pass through the 5-Case Reconciler before retry, success attribution, or halting.
- `src/domain/publication-contract.ts` `PublishedRecord` remains strictly 13 fields per item/publish attempt (`ADR-0003`); batch/release-level aggregates live only in `src/contracts/`.

## Alternatives considered

- Parsing GitHub GraphQL error strings to infer CAS conflicts was rejected because `updateRefs` emits generic `"Something went wrong"` failures on concurrent ref movement.
- Relying exclusively on commit trailers for release attribution was rejected because PR squash merges routinely strip trailers.
- Expanding `PublishedRecord` in `src/domain/publication-contract.ts` with release-level fields was rejected to preserve Phase 0 frozen domain invariants.

## Consequences

Git-based publishing gains deterministic cross-platform digests, safe recovery across concurrent branch updates, compatibility with signed-commit rulesets and squash-merge workflows, and intact Phase 0 domain contracts.

## Follow-ups

Define `ReleasePublishedRecord` and the typed 5-Case Reconciler contract in `src/contracts/` when Git publish adapter work is authorized.
