# Baukasten Press — Adaptive Agent Governance Framework

- **Document ID:** BP-GOV-03
- **Version:** 1.1 (Controlled Multi-Harness Governance Migration — Codex + Antigravity)
- **Status:** Approved (Owner-approved from Draft 0.2 with adjustments)
- **Date:** 2026-12-05
- **Scope:** Agent Identity / Ownership / Runtime / Permissions / Subagents / Skills / Model Routing / QA / Evidence

---

## 0. Mission & Governance Philosophy

Baukasten Press uses **Adaptive Governance & Capability-Based Execution**.

The goal of governance is not to restrict Agent capability artificially, but to enable Agents to complete authorized work safely, reliably, and traceably within clear ownership, permission, and security boundaries.

Design principles:

1. Security invariants remain stable while concrete runtime implementations evolve.
2. Agent identity, professional responsibility, and effective runtime permissions are separate.
3. Permissions are granted dynamically per task scope and risk, never inferred from a role file alone.
4. No single Harness, OS Sandbox, model, or execution environment is treated as a global prerequisite for normal development.
5. QA independence and review depth scale with change risk.
6. Every active governance mechanism must provide concrete security, execution, or maintenance value.

**Success criterion:** effective security and reliable delivery — not configuration file count, Agent count, or artificial global gates.

---

## 1. Governance Scope & Authority

### 1.1 Scope

BP-GOV-03 governs:

- Agent identity and ownership
- Primary Owner and Subagent collaboration
- Harness and runtime policy (Codex primary; optional Serena utility; retired OpenCode & OMO integrations)
- Capability-based permissions
- Sandbox policy and R3 read-only review verification
- Model Routing governance boundary
- Skill governance boundary
- Risk-based QA (R0–R3)
- Execution Plane vs. Governance Plane Linear evidence
- Framework maintenance and deprecation

### 1.2 Independent Frozen Contracts Preserved

BP-GOV-03 coordinates execution across the following independent contracts without weakening or replacing them:

| System | Authoritative Source |
| --- | --- |
| Product Architecture & Domain Contracts | `docs/FOUNDATION_ARCHITECTURE.md`, `docs/adr/`, `docs/domain/`, `docs/contracts/` |
| UI Design Specification | `docs/design/UI_DESIGN.md` |
| Skill Governance v2 (BAP-49 / BAP-50–58) | `docs/SKILL_REGISTRY.md`, `docs/SKILL_ADMISSION_ROUTING.md`, `docs/SKILL_*_CONTRACT.md` |
| Model Routing (BAP-84 / BAP-93) | `docs/CODEX_MODEL_USAGE.md`, `config/model-registry.snapshot.json`, `config/codex-workflow-contract.json` |
| Development Environment (BAP-41) | `docs/DEVELOPMENT_ENVIRONMENT.md`, `config/environment-contract.json` |
| Test Strategy (BAP-42) | `docs/TEST_STRATEGY.md` |
| Git Governance (BAP-37 / BAP-38 / BAP-39) | `docs/GIT_SAFETY.md`, `config/git-safety-contract.json` |
| Complexity Governance (BAP-44) | `docs/AGENCY_AGENTS_ADOPTION.md`, `.agents/skills/complexity-{review,audit}/` |

### 1.3 Discovery Order vs. Conflict Resolution Precedence

**Discovery order** (what an executing Agent reads first):

1. `AGENTS.md` (unified entry point)
2. Canonical architecture, domain, publication, and UI contracts
3. Security, testing, environment, and Git contracts
4. `docs/ADAPTIVE_AGENT_GOVERNANCE.md`, `docs/AGENT_ROUTING.md`, and `docs/SKILL_ADMISSION_ROUTING.md`
5. Active Linear Issue / task instructions

**Conflict resolution precedence** (highest authority wins):

| Tier | Authority Source |
| --- | --- |
| P0 | Non-negotiable legal, platform security, and credential constraints |
| P1 | Formally Owner-approved project decisions, ADRs, and canonical domain/publication contracts |
| P2 | Frozen specialized contracts: Security, Test Strategy, Environment, Git Safety, Skill Admission |
| P3 | `BP-GOV-03` (`docs/ADAPTIVE_AGENT_GOVERNANCE.md`) |
| P4 | `AGENTS.md` summary, `docs/AGENT_ROUTING.md`, `.codex/` and `.agents/agents/` role files, Harness & Skill configs |
| P5 | Linear Issue and task-level execution instructions |

When multiple contracts apply concurrently, all constraints must be satisfied. On irreconcilable conflict, the stricter security requirement applies and the conflict is escalated to the Project Owner. A Linear Issue may narrow scope but cannot widen granted authority.

---

## 2. Security Invariants

These ten global invariants hold across all execution modes, harnesses, models, and subagents:

| ID | Invariant | Requirement |
| --- | --- | --- |
| SEC-01 | Source Integrity | Original Obsidian private source notes remain strictly read-only |
| SEC-02 | Privacy Boundary | Private content never enters public artifacts without authorization |
| SEC-03 | Human Authority | Agents never self-approve final publication |
| SEC-04 | Authorization | External side effects require explicit authorization |
| SEC-05 | Credential Safety | Never leak, log, persist, or diffuse credentials |
| SEC-06 | Scope Integrity | Never expand task mutation scope without authorization |
| SEC-07 | State Integrity | Never bypass the canonical publication state machine |
| SEC-08 | Evidence Integrity | Never fabricate execution, validation, QA, or completion evidence |
| SEC-09 | Traceability | Consequential actions must remain traceable |
| SEC-10 | Recovery | Consequential changes must preserve a valid recovery path |

---

## 3. Canonical Agent Architecture

### 3.1 Five Canonical Owners

The five Canonical Owners remain stable, long-lived professional responsibilities:

| Agent ID | Responsibility |
| --- | --- |
| `press_system_architect` | Cross-boundary architecture, workflow topology, recovery, human gates |
| `publication_contract_guardian` | Publication semantics, state transitions, attempt bounds, provenance, confirmation boundaries |
| `agent_runtime_security_engineer` | Agent profile, prompt, provider-neutral runtime, credential isolation, untrusted-content contracts |
| `press_app_implementer` | Approved plugin implementation, orchestration, UI, local persistence, focused tests |
| `qa_release_reviewer` | Independent read-only quality review, contract/safety verification, release gating |

Rules:

- Every task has one **Primary Owner** responsible for scope control, collaboration decisions, evidence aggregation, and acceptance verification.
- Tasks do **not** require all five owners to be invoked, registered across every harness, or online concurrently.
- Only relevant specialists settle contracts before dependent implementation begins.

### 3.2 Specialist Classification

- **Canonical Specialists:** The five core roles above.
- **Task Specialists (ephemeral):** On-demand specialists (e.g., Research, Documentation, Test, Performance, Accessibility) invoked for bounded tasks. Task Specialists must not recursively fan out into subagents and cannot substitute for Canonical Owners on final architecture decisions, contract approvals, security approvals, or R3 QA sign-off.
- **Independent Reviewers:** Reviewers uninvolved in implementing the reviewed changes.

Long-term subagent registration requires persistent specialized demand, non-overlapping scope, stable I/O contract, independent maintenance value, and verifiable execution.

---

## 4. Adaptive Execution Modes

| Mode | Purpose | Allowed by Mode | Not Automatically Granted |
| --- | --- | --- | --- |
| **Mode 1 — Research** | Literature/code research, architecture/contract analysis, review | Authorized reads, parallel read-only investigation, approved external info lookup | File edits, state mutation, external writes |
| **Mode 2 — Development** | Default engineering mode: code, docs, local config, local tests/build | Workspace file edits, local builds/tests/validators, authorized refactoring | Git staging/commit, push, PR merge, Linear updates, provider calls, vault/prod writes |
| **Mode 3 — Integration** | Controlled integration & delivery | Git staging/commit, push, PR create/update, authorized Linear comments/status updates, integration checks | Each side effect requires separate explicit authorization; completing Mode 2 grants zero Mode 3 rights |
| **Mode 4 — Release** | Production deployment & live publication | Authorized release execution, pre/post-release verification, full evidence | Explicit Owner approval + independent QA; Agents never self-approve release |

Transitions follow `Research → Development → Integration → Release`, checking authorization at every boundary crossing.

---

## 5. Capability-Based Permission Model

### 5.1 Capability Categories & Authorization Sources

| Capability | Scope | Authorization Source & Constraints |
| --- | --- | --- |
| Filesystem read | Authorized repository / scope paths | Project access policy |
| Filesystem write | Workspace files | Live Issue / explicit task instruction; bounded to authorized workspace paths |
| Filesystem delete | Targeted file removal | Explicit single-operation authorization; no bulk inference |
| Local build & test | `npm run validate*`, `typecheck`, `lint`, `build` | Project execution contract; no external side effects |
| Repository staging / commit | `rtk git add` / `rtk git commit` | Explicit operation authority + **full `config/git-safety-contract.json` prerequisites** (live BAP Issue, `press_app_implementer` write owner, exact allowlist, focused validation, independent QA, cached diff evidence, post-commit Linear evidence) |
| Remote Git (`push` / PR) | Remote branch & PR actions | Separate explicit delivery authority; obeys branch protection; direct-main delivery denied |
| PR merge | Merging reviewed PRs | Owner or explicitly authorized merger; never bypasses rulesets |
| Linear comment / update | Issue evidence & status transitions | Authorized **Governance Plane** only, after fresh-read & verification |
| Linear issue create / delete | Work package management | Explicit Owner authorization only |
| Vault source read | `Baukasten_Nexus` input notes | Explicit read scope; strictly read-only (SEC-01) |
| Vault output write | Approved `PublicationScope` | Explicit Owner approval; never default-enabled |
| Credentials | Specific credential use | Explicit single-use Owner approval; never broad access or logging |
| Provider invocation | External LLM / API calls | Explicit service, data, and cost approval; private data requires separate approval |
| Publication / Production | Live publish, deploy, migrate | Explicit Owner approval + independent QA + post-execution verification |

### 5.2 Permission Inheritance

Effective child agent permission is always the intersection:

`Effective Permission = Parent Capability ∩ Task Scope ∩ Runtime Capability`

This is a monotonic set intersection. Missing, malformed, or unverified runtime inputs fail closed. Neither union nor fallback may widen permission, and Codex and Antigravity share the same owner ceiling. Role files, models, Skills, and alternate harnesses never grant or escalate permissions.

---

## 6. Sandbox, Runtime & Read-only Verification

### 6.1 Sandbox Policy

No single OS Sandbox is mandated globally. Acceptable isolation backends (platform-native sandbox, Windows MXC, low-privilege ACL account, Docker/container, or equivalent verified isolation) are selected by environment capability and verified independently across filesystem, network, tool surface, credential visibility, and child inheritance.

### 6.2 Retirement of Global Read-only Admission Gate (Stage 0.1 / 0.2 Traceability)

- **Historical Stage 0.1 finding preserved as fact:** `READ-ONLY ADMISSION = BLOCKED` (`0 / 5 Canonical Owners`) in the Codex Desktop host session because the parent session exposed writable permissions inherited by child agents.
- **Policy revision:** Global Read-only Admission is **retired** as a blanket prerequisite for ordinary Mode 2 development.
- **Stage 0.2 status:** Windows Native Sandbox Recovery is reclassified as an independent, optional **Runtime Capability Improvement** rather than a project-wide development gate.
- Read-only Canary verification remains required only for tasks that specifically demand OS-enforced non-write guarantees or sandbox isolation verification. Unavailable optional isolation blocks only the specific operation requiring that isolation.

### 6.3 R3 Independent Review Non-Write Requirements

R3 independent QA does not require one specific OS Sandbox, but **must** establish verifiable non-write review conditions:

- **Preferred:** Independent reviewer identity + independent review context + no workspace write tools or production credentials exposed + exact diff/version target.
- **Alternative when the harness cannot strip write tools:** Export an immutable Patch/Snapshot review bundle, review it in an isolated read-only context (with Serena editing tools disabled), record pre-review and post-review file hashes, and verify zero mutation occurred.

Self-declared read-only status without structural/hash evidence is insufficient. If verifiable independent review cannot be established, the R3 gate must report **BLOCKED**.

- **Windows pre/post SHA-256 snapshot helper & review boundary:** Under a single-operator trusted non-repository temporary directory prerequisite, the Coordinator or authorized writable plane runs `node scripts/r3-snapshot-hash.mjs record --out <external-new-path> <relPath1> [<relPath2> ...]` (create-new-only `O_EXCL`) before review and `node scripts/r3-snapshot-hash.mjs verify --manifest <external-new-path>` afterward. Running Windows Codex CLI with `codex exec -s read-only -c 'approval_policy="never"' --ignore-user-config --disable apps --ephemeral` disables user MCP configs and Codex Apps (exposing zero Linear, GitHub, Serena, or workspace-write MCP tools); however, if the host Codex runtime still exposes built-in platform MCP tools (such as `codex_security` or `data`) or blocks in-sandbox hash commands, this helper does **not** override the strict zero-MCP R3 requirement and the reviewer must report `BLOCKED` on runtime isolation while reporting technical diff/test findings so Owner R3 sign-off or a verified zero-MCP runtime can govern acceptance.

---

## 7. Parallel Execution & Worktree Policy

- **Active baseline:** `Single Canonical Worktree + Serialized Write Execution` (per `config/git-safety-contract.json` and `config/environment-contract.json`).
- Multiple agents may perform parallel **read-only** investigation, but at most **one active writer** operates per shared worktree. Different file scopes do not authorize concurrent writes in the same worktree.
- Multi-worktree parallelism remains a **future capability** disabled until Git Safety, Environment Contract, path validators, and negative tests are explicitly updated and Owner-approved. Agents must never invoke `git worktree`.

---

## 8. Risk-Based QA Governance (R0–R3)

| Level | Scope | Required QA |
| --- | --- | --- |
| **R0** | Read-only research and analysis | Source and conclusion verification |
| **R1** | Low-risk local drafts / non-authoritative edits | Executor self-check (if uncommitted); **governed commits still require independent QA** |
| **R2** | Normal features, configs, interfaces, CI, formal docs | Automated validation + independent QA |
| **R3** | Security, permissions, credentials, privacy, publication, core state machine, validator relaxation | Specialized validation + independent QA + required Owner approval |

Fail-higher rules: R1/R2 ambiguity defaults to **R2**; R2/R3 ambiguity defaults to **R3**; governance/contract/CI/validator changes are minimum **R2**; permission/security/credential/validator-relaxation changes are **R3**.

---

## 9. Harness, Model & Tooling Policy

- **Primary Harness:** Codex, registered through `.codex/config.toml` and `.codex/agents/*.toml`. Antigravity is a supported peer execution adapter, registered 1:1 through `.agents/agents/*.md` and invoked natively through `invoke_subagent`. It is not an independent authority system and cannot exceed Codex baseline permissions. OpenCode (`opencode.jsonc`, `validate-opencode-governance.mjs`) and OMO active rule integration (`.omo/rules/agent-governance.md`) are **retired**.
- **Optional Tooling:** Serena (`.serena/`) is an optional TypeScript LSP/navigation utility only — never a governance authority, sandbox substitute, or R3 write-exposed review tool.
- **Model Governance (BAP-84 / BAP-93):** Preserved independently (`config/model-registry.snapshot.json`). Model choice never elevates permissions. L1–L4 dynamic routing remains `RUNTIME_CAPABILITY_UNVERIFIED` until a trusted harness adapter attests live runtime identity.
- **Future Runtime:** Deterministic DAG Scheduler, Capability Broker, Pi AI, and Pi Schema remain unapproved proposals and must not be introduced as mandatory dependencies without approved ADRs and PoCs.

---

### BP-GOV-03 v1.1 multi-harness execution boundary

Codex remains the primary implementation, command-execution, and validation harness. Google Antigravity is a peer execution adapter for the same five Canonical Owners, preserving the authority graph under `Parent Capability ∩ Task Scope ∩ Runtime Capability`. Live routing accepts the closed `harness` enum `codex | antigravity`, with `codex` as the default. The selected harness is bound into each route decision and typed handoff packet. Caller-provided `runtimeAttestation`, `registryObservation`, or `snapshot` is rejected. L1–L4 execution remains `RUNTIME_CAPABILITY_UNVERIFIED` without trusted, non-caller attestation from the selected harness.

Antigravity adapters map 1:1 to Canonical Owners in `.agents/agents/<owner>.md`. Frontmatter may declare only `name`, `description`, `subagent`, `mainAgent`, `model`, `commandExecutionPolicy`, and `tools`. All Antigravity adapters must declare `commandExecutionPolicy: off`. Read-only owners declare exact tools `[read_file, send_message]`, while Antigravity `press_app_implementer` is a **file-edit-only** adapter with exact declared tools `[read_file, edit_file, write_file, send_message]` (`run_command`, shell/terminal execution, subagent delegation, and MCP calls are prohibited). These fields narrow declared tools and do not prove OS isolation. The frontmatter `model` value is an adapter hint; `config/model-registry.snapshot.json` controls model binding. Invocation must be empirically verified before treating the adapter as available.

File edits and command execution / automated validation (`mise exec`, `npm run validate*`, `node --test`, diff checks) are explicitly separated: validation executes in a separately authorized execution boundary serialized after file edits complete, with Codex remaining the primary implementation, command-execution, and validation harness. Under SEC-08, the file-only Implementer must report validation as unrun/pending external execution and must never claim unrun tests or validators passed. Independent R3 `qa_release_reviewer` acceptance still requires a zero-MCP read-only runtime and immutable pre/post SHA-256 verification.

Antigravity uses `Workspace: "inherit"` only. `branch` and `share` are forbidden. Maximum delegation depth is 1, with no recursive fan-out or `/swarm` or `/teamwork` concurrent-writer bypass in the canonical worktree. User-level global agent installation and shadowing are forbidden. The `protectedWritePath` rule continues to block ordinary writes to all of `.agents/`. Exact `.agents/agents/<owner>.md` references are allowed in compact handoff paths only. The Phase 2 migration is limited to its one-time P1 Owner-approved paths.

### v1.0 → v1.1 control disposition

| v1.0 control | Disposition | v1.1 rationale |
| --- | --- | --- |
| Five Canonical Owners and SEC-01–SEC-10 | RETAIN | One owner per task, the authority graph under `Parent Capability ∩ Task Scope ∩ Runtime Capability`, and SEC-01–SEC-10 (including SEC-08 prohibition on claiming unrun validation passed) apply across both harnesses. |
| Modes 1–4, R0–R3, and fail-higher rules | RETAIN | Execution authority and independent review remain risk-based; file edits and serialized validation are separated across execution boundaries, and R3 `qa_release_reviewer` acceptance still requires zero-MCP read-only review plus immutable pre/post SHA-256 verification. |
| Central Model Registry and `RUNTIME_CAPABILITY_UNVERIFIED` | RETAIN | Harness selection cannot attest model identity. |
| Single Canonical Worktree + Serialized Write Execution | RETAIN | Peer adapters share one writer limit. |
| Global read-only admission retirement | RETAIN | Historical Stage 0.1 evidence and optional Stage 0.2 recovery remain recorded. |
| OpenCode and OMO active integration retirement | RETAIN | Historical records remain provenance only. |
| Codex-only live harness assumption | RETIRE | Antigravity may execute as a bounded peer adapter after empirical invocation verification. |
| Harness scope | MODIFY | Codex remains the primary implementation, command-execution, and validation harness; Antigravity executes as a peer adapter with file-edit-only implementation and serialized external validation. |
| `.codex/` and `.agents/agents/` adapter registration | MODIFY | The same five owners receive separate, 1:1 declarations; all Antigravity adapters set `commandExecutionPolicy: off`, and Antigravity `press_app_implementer` is file-edit-only (`[read_file, edit_file, write_file, send_message]`) with shell, subagent, and MCP tools prohibited. |
| Handoff path allowance and `.agents/` write protection | MODIFY | Exact owner adapter paths are readable handoff references while ordinary writes stay blocked. |
| `validate-agent-infrastructure.mjs` coverage | MODIFY | Validation enforces `commandExecutionPolicy: off` across all Antigravity adapters, exact tool-set equality, rejection of shell/command/MCP/delegation tools, and global-shadowing checks. |

---

## 10. Skill Governance Boundary

- BAP-49 / BAP-50–58 remain the independent, fail-closed Skill Governance system.
- Active governed Skills in `.agents/skills/` (`baukasten-press-ui`, `complexity-review`, `complexity-audit`) are validated independently via `npm run validate:skills` (`scripts/validate-skill-registry.mjs`), invoked inside `npm run validate`.
- Unadmitted third-party UI directories (`fixing-accessibility`, `fixing-motion-performance`, `review-animations`) are **INELIGIBLE** and have been archived under `docs/archive/unadmitted-skills/` with original `LICENSE` files intact.

---

## 11. Linear Evidence Governance

**Evidence Ownership ≠ Linear Write Permission:**

- **Execution Plane** (e.g., `bp-codex-exec` or isolated executor): executes authorized scope and produces structured Completion or Blocker Evidence without requiring Linear write access.
- **Trusted Governance Plane**: performs Linear fresh-read, verifies scope/validation/QA, persists evidence, performs fresh-read persistence verification, checks acceptance criteria, and updates Issue status.

Required loop: `Fresh-read Issue → Verify Authorization → Execute Task → Validation → Independent QA → Exact-scope Commit (if authorized) → Generate Evidence Packet → Governance Plane Persistence → Fresh-read Persistence Verification → Acceptance Check → Status Update`.

---

## 12. Document Disposition & Consolidation Record

| Asset | Disposition under BP-GOV-03 |
| --- | --- |
| `docs/ADAPTIVE_AGENT_GOVERNANCE.md` | Canonical BP-GOV-03 v1.1 specification (Approved) |
| `AGENTS.md` | Retained as execution entry point; aligned to BP-GOV-03 & governed Skill list |
| `docs/AGENT_ROUTING.md` | Aligned to BP-GOV-03 with structured Canonical Owners table |
| `.codex/config.toml`, `.codex/agents/*.toml` | Retained 5 Canonical Owners + BAP-93 bindings; role separated from OS permissions |
| `.agents/agents/*.md` | Antigravity peer adapters for exactly the same 5 Canonical Owners |
| `config/codex-workflow-contract.json`, `scripts/validate-codex-workflow.mjs`, `scripts/validate-agent-infrastructure.mjs`, `tests/codex-workflow.test.mjs` | v1.1 closed harness routing, handoff binding, and adapter validation |
| `config/codex-workflow-evaluations.json` | Retained untouched for BAP-84 historical replay |
| `docs/SKILL_REGISTRY.md`, `docs/SKILL_ADMISSION_ROUTING.md` | Retained BAP-50–58 fail-closed rules; fixed stale registry status & `validate:skills` |
| `docs/CODEX_MODEL_USAGE.md`, `config/model-registry.snapshot.json` | Retained BAP-84 / BAP-93 Model Governance independently |
| `docs/GIT_SAFETY.md`, `config/git-safety-contract.json` | Preserved unchanged in authority; removed retired OpenCode hook |
| `docs/DEVELOPMENT_ENVIRONMENT.md`, `config/environment-contract.json` | Preserved authority; removed retired OpenCode/OMO fields & fixed Windows npm CLI resolution |
| `docs/TEST_STRATEGY.md` | Preserved BAP-42 authority; updated `npm run validate` pipeline description |
| `docs/AGENCY_AGENTS_ADOPTION.md`, `docs/AGENCY_OPENSPACE_ADOPTION.md` | Preserved untouched as historical provenance records |
| `opencode.jsonc`, `scripts/validate-opencode-governance.mjs`, `tests/opencode-governance.test.mjs` | **Retired & removed** |
| `.omo/rules/agent-governance.md` | **Retired & removed** (`.omo/evidence/BAP-93-code-review.md` preserved) |
| `.serena/project.yml` | Preserved as optional LSP utility (local state untouched) |
| `fixing-accessibility`, `fixing-motion-performance`, `review-animations` | Removed from `.agents/skills/`; archived in `docs/archive/unadmitted-skills/` |
