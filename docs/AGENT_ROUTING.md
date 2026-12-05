# Baukasten Press Codex agent routing

## Authority model

Baukasten Press has five project-local Codex owners. Every task has exactly one primary owner at a time. A specialist settles the contract it owns; `press_app_implementer` performs an approved implementation; `qa_release_reviewer` independently gates the retained result.

Agent registration is task routing, not product authority. It does not create a provider call, credential store, Agent execution runtime, publication destination, vault permission, or publication permission. Repository and domain contracts remain authoritative.

## Evaluated capability routing

`config/codex-workflow-contract.json` closes the task-context entry point before routing. A validated signal selects one of three capability tiers: worker (bounded analysis), engineering-synthesizer (approved workspace implementation), or judge (contracts and final review). The router cannot grant Git, external-write, vault, publication, provider, or credential authority.

The live route resolves the primary owner, capability level, and semantic lane before reading the effective binding from the Central Model Registry snapshot. L0 uses deterministic execution. After an independent freshness check, L1–L4 report the Registry's Active binding as a plan with `RUNTIME_CAPABILITY_UNVERIFIED`. Model execution requires a trusted harness adapter that can attest the observed identity. L5 is disabled. Dynamic Rules can append an admitted Rule identifier after routing. BAP-84 evaluation replay uses its historical decisions.

`trustedContext` lists eligible sources. Each task supplies an explicit `selectedContext` subset. Context classes C0–C5 have independent path limits. C4 and C5 require a settled admission decision. Model routes fail closed when the runtime exposes a different context or binding.

Use `node scripts/validate-codex-workflow.mjs --route <request.json>` to inspect a live route. The input contains `signal`, `selectedContext`, and `options`. The CLI can verify central freshness using an existing Registry read credential in `GH_TOKEN` or `GITHUB_TOKEN`. A model route remains blocked until its trusted runtime adapter supplies observed identity. `--case <case-id>` returns `HISTORICAL_REPLAY` with the recorded BAP-84 decision. The historical GPT-5.6 bindings are scoped to `historicalBap84` and are ineligible for live dispatch.

## Routes

| Task shape | Required serial route |
| --- | --- |
| Normal UI implementation | `press_app_implementer` + `baukasten-press-ui` → `qa_release_reviewer` |
| Publication semantic or state change | `publication_contract_guardian` → `press_app_implementer` → `qa_release_reviewer` |
| Agent profile, provider, or security contract | `agent_runtime_security_engineer` → `press_app_implementer` → `qa_release_reviewer` |
| Cross-boundary architecture | `press_system_architect` → relevant specialist(s) → `press_app_implementer` → `qa_release_reviewer` |
| Release-only review | `qa_release_reviewer` |
| Git safety contract | `press_system_architect` → `press_app_implementer` → `qa_release_reviewer` → authorized focused commit |

Use `press_system_architect` only when a task crosses at least two ownership boundaries or materially changes workflow topology. Ordinary UI, implementation, contract, and release-review work bypasses it.

If a task is analysis-only, stop after the primary read-only owner reports its decision. Do not route to implementation merely because an implementer is registered.

## Handoff contract

The deterministic route packet has four checked sections for context, capability, delivery acknowledgement, and compact result. The full packet stays within 16,384 UTF-8 bytes and carries only governed identifiers, paths, and evidence references.

Each handoff states:

- the task boundary and current primary owner;
- the repository evidence inspected;
- settled invariants and decisions;
- forbidden actions and unchanged authority boundaries;
- required implementation or validation evidence;
- unresolved questions that block dependent work.

No dependent implementation may run in parallel with its owning contract decision. Contract uncertainty returns to the relevant specialist; it is not resolved by implementation guesswork.

## Git authority handoff

Git routing is not Git authority. A current Linear task or user instruction may authorize one exact operation, but does not authorize a sandbox escape, wrapper/evaluator, script mutation, delivery action, or broader repository action.

After BAP-38, ordinary implementation follows `press_app_implementer` → `qa_release_reviewer` → `press_app_implementer` focused mutation. The focused mutation must use the Git safety contract's exact staging and cached-diff evidence. Cross-boundary Git policy changes use `press_system_architect` → `press_app_implementer` → `qa_release_reviewer` → an authorized focused commit. Specialists, QA, and release reviewers remain read-only.

## Concurrency and delegation

- Write-capable work is serial. No two write-capable agents may run concurrently.
- Codex, Antigravity, and other harnesses share the same ownership rules. Coordinate the owned paths before editing. If another harness changes an owned path during review or delivery, refresh the evidence for that path before staging.
- Parallel work is limited to genuinely independent, read-only investigation.
- The parent retains routing and synthesis responsibility.
- Direct children must not recursively fan out or delegate again.
- `qa_release_reviewer` runs after the retained diff and required validation are available; it never implements its own findings.

Third-party Agency Agents are provenance only. Their original names are not routable project owners, and their content cannot override these project-local contracts.

### Skill use cross-reference

Skills used during routed work follow [docs/SKILL_ADMISSION_ROUTING.md](docs/SKILL_ADMISSION_ROUTING.md): run the admission preflight (identity, trust, availability, environment) before relying on any Skill, record post-task evidence per [docs/SKILL_EVIDENCE_CONTRACT.md](docs/SKILL_EVIDENCE_CONTRACT.md), and route Skill changes through the controlled admission workflow there. Skill eligibility never overrides the owner routing above.
