# 0006: Desktop-first durable ledger and outbox

- Status: Superseded
- Date: 2026-12-06
- Deciders: Project Owner, press_system_architect, publication_contract_guardian
- Supersedes: none
- Superseded by: [0009](0009-architecture-b-direct-publishing-and-publication-index.md)

## Context

Phase 1 processing orchestration and future publishing workflows require crash-safe durability across multi-step transitions (`selected -> processing -> validating -> review_ready | repairing | needs_human_intervention`) and write-ahead publish intents. Whole-file plugin `data.json` rewrites do not isolate append-only history, cannot localize trailing partial writes after process interruption, and risk interleaving writes if multiple devices run against synced files without explicit gating. At the same time, core desktop development must proceed without locking out future iPadOS support or violating Obsidian's zero-Node-built-in plugin bundle constraints.

## Decision

Adopt a Desktop-First durable append-only event ledger and write-ahead outbox inside the user-configured `PublicationScope.runtimeDataDirectory`:

- **Storage layout**:
  - Append-only event segments under `<rootPrefix>/events/<deviceActorId>/segment-NNNNNN.jsonl` (`segment-000001.jsonl`, sorted numerically).
  - Write-ahead publish outbox intents under `<rootPrefix>/outbox/<deviceActorId>/<publishIntentId>.json`.
- **Segment rotation and caps**: Active event segments rotate at `512 KB` (`524,288 B`) or `1,000` entries, with a hard `4 MB` (`4,194,304 B`) cap per file. Single payloads exceeding the file cap fail closed before any write.
- **Hash chaining**: Every JSONL record carries `schemaVersion: 1`, `deviceActorId`, monotonic `deviceSeq`, `prevEntryHash` (`'GENESIS'` for `deviceSeq === 1`), and WebCrypto SHA-256 `entryHash` computed over RFC-style `canonicalJson` of the record body without `entryHash`.
- **Projection cache boundary**: Local IndexedDB is strictly a rebuildable projection cache derived from the durable ledger and never the authoritative workflow store.
- **Platform boundary**: iPadOS testing and multi-device Obsidian Sync gating (`sync-canary` plus per-device "Sync all other types" attestation) are explicitly deferred until core desktop development finishes. The `<deviceActorId>/` directory layout and zero-`node:*` WebCrypto `src/` boundaries are preserved from day one so mobile and Sync expansion remain non-breaking.
- **Replay and recovery**: Domain transitions replay strictly through `BAP-10` `transitionPublication()` (`ADR-0002`), followed by `PublicationDomainGraph` validation (`assertValidPublicationDomainGraph`). A malformed or hash/chain-failing final non-empty line of the final segment quarantines as `truncated_tail` while preserving prior valid entries and locking further writes fail-closed. Any non-tail corruption locks writes fail-closed as `hash_chain_broken`; domain replay or graph mismatches halt replay and lock writes fail-closed as `replay_failed`.

## Boundaries and invariants

- Source notes remain strictly read-only inputs (`ADR-0001`); ledger and outbox artifacts live only inside the explicitly configured `PublicationScope.runtimeDataDirectory` and never inside `.obsidian` or vault content paths.
- `src/` application modules must contain zero `node:*` built-in imports, using WebCrypto `sha256` (`src/domain/publication-contract.ts`) and platform-neutral storage ports (`LedgerStoragePort`).
- Candidate `PublicationDomainGraph` validation, payload-size checks, and segment rotation checks complete before `appendLine` is called; in-memory state and cursors mutate only after durable append succeeds.
- Any `truncated_tail`, `hash_chain_broken`, or `replay_failed` anomaly freezes further writes fail-closed until explicit quarantine or repair.

## Alternatives considered

- Storing full processing and audit history in rewritten `data.json` snapshots was rejected because single-file overwrites increase crash-corruption blast radius and scale poorly.
- Using IndexedDB as the primary source of truth was rejected because browser cache eviction or profile corruption would destroy durable provenance.
- Requiring full multi-device Obsidian Sync gating and iPadOS runtime validation before desktop orchestration was rejected as premature scope that delays core workflow verification.

## Consequences

Desktop processing orchestration gains crash-resilient, hash-chained auditability, deterministic replay through `BAP-10`, and bounded file sizes, while keeping `src/` clean for future Obsidian mobile adapters and outbox reconciliation.

## Follow-ups

Implement the concrete desktop `PublicationScope` storage adapter for `LedgerStoragePort`, add write-ahead outbox reconciliation to publishing orchestration, and complete multi-device `sync-canary` and iPadOS verification once core desktop development stabilizes.
