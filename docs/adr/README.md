# Architecture decision records

ADRs preserve decisions whose consequences cross Baukasten Press boundaries. Use permanent four-digit, monotonic filenames: `NNNN-kebab-case.md`; numbers are never reused. Status is `Proposed`, `Accepted`, `Deprecated`, or `Superseded`.

An Accepted ADR is not substantively rewritten. Replace it with a new ADR that links both ways through `Supersedes` / `Superseded by`. The relevant specialist settles a decision, the implementer records it, and independent QA verifies the retained evidence.

| ADR | Status | Decision |
| --- | --- | --- |
| [0001](0001-cross-project-ownership-boundary.md) | Accepted | Cross-project ownership boundary |
| [0002](0002-state-machine-authority.md) | Accepted | Deterministic workflow state authority |
| [0003](0003-successful-record-immutability.md) | Accepted | Immutable successful publication records |
| [0004](0004-publish-adapter-isolation.md) | Accepted | Versioned publish adapter isolation |
| [0005](0005-repository-layer-boundaries.md) | Accepted | Repository layer boundaries |
| [0006](0006-desktop-first-durable-ledger-and-outbox.md) | Superseded | Desktop-first durable ledger and outbox |
| [0007](0007-two-layer-release-verification.md) | Accepted | Two-layer release verification |
| [0008](0008-release-integrity-and-git-cas-reconciliation.md) | Accepted | Release integrity and Git CAS reconciliation |
| [0009](0009-architecture-b-direct-publishing-and-publication-index.md) | Accepted | Architecture B direct publishing and local publication index |
