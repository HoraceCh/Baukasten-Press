# Baukasten Press Agent Routing

## Canonical owners

Baukasten Press retains five long-lived Canonical Owners under [BP-GOV-03 v1.1](docs/ADAPTIVE_AGENT_GOVERNANCE.md). Codex is the primary harness through `.codex/config.toml` and `.codex/agents/*.toml`. Antigravity registers peer execution adapters in `.agents/agents/*.md`, mapped 1:1 to the same owners.

| Owner ID | Role | Default Level |
| --- | --- | --- |
| `press_system_architect` | Cross-boundary architecture, workflow topology, recovery, and human gates | L4 |
| `publication_contract_guardian` | Publication semantics, legal state transitions, attempt bounds, provenance, and confirmation boundaries | L4 |
| `agent_runtime_security_engineer` | Agent profile, prompt, provider-neutral execution, credential isolation, and untrusted-content contracts | L4 |
| `press_app_implementer` | Single normal workspace-write owner for approved plugin implementation after owning contracts settle | L3 |
| `qa_release_reviewer` | Independent read-only final gate for scope, contracts, safety boundaries, tests, and release readiness | L4 |

## Authority and capability separation

Every task has one Primary Owner. Tasks do **not** require all five owners to be invoked or online concurrently, and agent registration grants zero runtime permissions. Effective child permission is the monotonic intersection `Parent Capability ∩ Task Scope ∩ Runtime Capability`. No harness may widen the Codex baseline.

Temporary **Task Specialists** (e.g., Research Specialist, Documentation Specialist, Test Specialist, Performance Analyst, Accessibility Reviewer) may be invoked on demand for bounded subtasks without permanent registration. Task Specialists must not recursively spawn subagents and cannot substitute for Canonical Owners on architecture decisions, contract approvals, security approvals, or R3 QA sign-off.

## Evaluated capability routing

The live route accepts only `codex` or `antigravity` as its `harness` selector, defaulting to `codex`. This selection is bound to the route decision and handoff packet. Caller-supplied `runtimeAttestation`, `registryObservation`, and `snapshot` remain rejected. Historical BAP-84 `HISTORICAL_REPLAY` is separate from live routing.

`config/codex-workflow-contract.json` closes the task-context entry point before routing. A validated signal selects one of three capability tiers (`worker`, `engineering-synthesizer`, or `judge`) and never grants Git, external-write, vault, publication, provider, or credential authority.

The live route resolves the primary owner, capability level, and semantic lane before reading `config/model-registry.snapshot.json`. L0 uses deterministic execution. After an independent freshness check, L1–L4 report the Registry's active binding as a `plannedBinding` with `RUNTIME_CAPABILITY_UNVERIFIED` until a trusted harness adapter supplies attested runtime identity. L5 is disabled. BAP-84 evaluation replay (`--case <case-id>`) returns `HISTORICAL_REPLAY` using its archived historical decisions; GPT-5.6 bindings are ineligible for live dispatch.

Use `node scripts/validate-codex-workflow.mjs --route <request.json>` to inspect a planning route (`signal`, `selectedContext`, and `options`), supplying `GH_TOKEN` or `GITHUB_TOKEN` for live Registry freshness checks when needed.

## Serial routes and risk-tiered QA

| Task shape | Required serial route | Risk / QA baseline |
| --- | --- | --- |
| Read-only research or analysis | Single relevant read-only owner (or ephemeral Research Specialist) | R0: source & conclusion verification |
| Low-risk local draft (uncommitted) | `press_app_implementer` (or scoped owner) | R1: executor self-check |
| Normal UI implementation | `press_app_implementer` + `baukasten-press-ui` → `qa_release_reviewer` | R2: automated validation + independent QA |
| Publication semantic or state change | `publication_contract_guardian` → `press_app_implementer` → `qa_release_reviewer` | R2/R3: contract + independent QA (+ Owner approval if R3) |
| Agent profile, provider, or security contract | `agent_runtime_security_engineer` → `press_app_implementer` → `qa_release_reviewer` | R3: specialized validation + independent QA + Owner approval |
| Cross-boundary architecture | `press_system_architect` → relevant specialist(s) → `press_app_implementer` → `qa_release_reviewer` | R2/R3 per boundary impact |
| Release-only review | `qa_release_reviewer` | R3: independent immutable snapshot review + Owner release approval |
| Git safety contract | `press_system_architect` → `press_app_implementer` → `qa_release_reviewer` → authorized focused commit | R3: specialized validation + independent QA + Owner approval |

Use `press_system_architect` only when a task crosses at least two ownership boundaries or materially changes workflow topology. Ordinary UI, implementation, contract, and release-review work bypasses it. If a task is analysis-only, stop after the primary read-only owner reports its decision.

## Execution modes and handoff contract

The typed packet binds `capability.harness` to the live route's `decision.harness`. A result may cite exactly one of the five `.agents/agents/<owner>.md` paths. The `protectedWritePath` boundary still blocks ordinary workspace writes anywhere under `.agents/`, including those adapter files.

Antigravity `.agents/agents/press_app_implementer.md` is a **file-edit-only** adapter (`commandExecutionPolicy: off`, exact declared tools `[read_file, edit_file, write_file, send_message]`); routing shell execution, toolchain commands, or automated validation to it is prohibited. **External validation boundary:** Codex remains the primary command-execution and validation harness; automated validation (`mise exec -- npm run validate`, focused `node --test` suites, and exact-scope diff checks) runs serially in a separately authorized execution boundary after Antigravity file edits and before `qa_release_reviewer`. Under SEC-08, the file-only Implementer must report validation as pending external execution and must never claim unrun tests passed.

All five Canonical Owner identities, authority graph, Central Model Registry bindings, BAP-93 anti-forgery invariants, `protectedWritePath` denials, and zero-MCP R3 `qa_release_reviewer` requirements remain unchanged.

Execution modes are separated into **Mode 1 (Research)**, **Mode 2 (Development)**, **Mode 3 (Integration)**, and **Mode 4 (Release)**. Completing Mode 2 Development never grants Mode 3 Git, Linear, or delivery permissions automatically.

The deterministic route packet has four checked sections (`context`, `capability`, `deliveryAck`, `result`) bounded to 16,384 UTF-8 bytes with governed identifiers, paths, and evidence references only. Each handoff states:

- the task boundary and current primary owner;
- the repository evidence inspected;
- settled invariants and decisions;
- forbidden actions and unchanged authority boundaries;
- required implementation or validation evidence;
- unresolved questions that block dependent work.

No dependent implementation may run in parallel with its owning contract decision.

## Git authority and Linear evidence planes

Git routing is not Git authority. Every governed commit still requires `press_app_implementer`, a live BAP issue, exact reviewed staging, `npm run validate`, independent QA, cached diff evidence, and Linear completion evidence per `config/git-safety-contract.json`.

Linear evidence separates the **Execution Plane** (performs authorized work and emits structured completion/blocker evidence without requiring Linear write access) from the **Trusted Governance Plane** (performs fresh-read, persists authorized evidence, verifies persistence, and updates Issue status).

## Concurrency and delegation

Antigravity uses `Workspace: "inherit"` only (`branch` and `share` are forbidden), `commandExecutionPolicy: off` across all adapters, and file-edit-only implementation for `press_app_implementer` (`[read_file, edit_file, write_file, send_message]`) with shell execution and automated validation serialized to the separate Codex validation boundary before `qa_release_reviewer`. Delegation depth is at most 1, with no recursive subagents, no `/swarm` or `/teamwork` concurrent writers, and no user-level global agent shadowing. Empirical invocation verification is required before an Antigravity adapter is treated as available.

- Write-capable work uses `Single Canonical Worktree + Serialized Write Execution`: at most one active writer per shared worktree.
- Parallelism is limited to independent read-only investigation.
- Direct children must not recursively fan out or delegate again.
- `qa_release_reviewer` runs after the retained diff and serialized external validation are available, never implements its own findings, operates under zero-MCP read-only isolation (with immutable pre/post SHA-256 verification when strict OS read-only isolation cannot be proved), and must not use Serena editing tools during R3 review.
  - On Windows, the Coordinator may record an external `O_EXCL` pre-review snapshot via `node scripts/r3-snapshot-hash.mjs record --out <external-new-path> <relPath1> [<relPath2> ...]`, run read-only technical review via `codex exec -s read-only -c 'approval_policy="never"' --ignore-user-config --disable apps --ephemeral`, and run `node scripts/r3-snapshot-hash.mjs verify --manifest <external-new-path>` afterward; if built-in host MCP tools (e.g., `codex_security`, `data`) remain exposed, strict zero-MCP R3 acceptance still requires a verified zero-MCP runtime or explicit Owner R3 sign-off.

Third-party Agency Agents (`docs/AGENCY_AGENTS_ADOPTION.md`) are historical advisory provenance only and cannot override project-local contracts.

### Skill use cross-reference

Skills used during routed work follow [docs/SKILL_ADMISSION_ROUTING.md](docs/SKILL_ADMISSION_ROUTING.md): run admission preflight before relying on any Skill, validate Skill governance via `npm run validate:skills`, and route Skill changes through the controlled admission workflow.
