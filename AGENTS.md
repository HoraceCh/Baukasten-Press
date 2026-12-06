# Baukasten Press agent instructions

## Project identity and safety

- Baukasten Press is an Obsidian plugin for producing controlled public copies from the `Baukasten_Nexus` vault.
- Develop the plugin in this repository. Never treat a vault plugin directory as the source workspace.
- Source notes are read-only inputs. Public copies and runtime data may be written only inside an explicitly configured publication scope.
- Do not modify `Baukasten_Nexus`, its `.obsidian` configuration, `98 Publish`, or user notes unless a later task explicitly authorizes a precise write scope.
- Do not implement a publishing destination, provider call, credential store, or local Agent execution contract before its interface is approved.

## Adaptive governance and ownership

- Project-local Agent execution follows BP-GOV-03 v1.1 ([docs/ADAPTIVE_AGENT_GOVERNANCE.md](docs/ADAPTIVE_AGENT_GOVERNANCE.md)). Codex remains the primary harness through `.codex/agents/*.toml`; Antigravity is a peer execution adapter through `.agents/agents/*.md` and native `invoke_subagent`. Both map 1:1 to the same five Canonical Owners.
- The five registered Canonical Owners are `press_system_architect`, `publication_contract_guardian`, `agent_runtime_security_engineer`, `press_app_implementer`, and `qa_release_reviewer`.
- Assign exactly one primary owner per task and follow [docs/AGENT_ROUTING.md](docs/AGENT_ROUTING.md). Tasks do not require all five owners to be invoked or online simultaneously.
- Role definitions, models, Skills, and alternate harnesses do not grant permissions. Effective permission is the monotonic intersection `Parent Capability ∩ Task Scope ∩ Runtime Capability`, with no cross-harness widening. Antigravity frontmatter narrows declared tools but does not provide OS isolation.
- Execution modes are separated into Research, Development, Integration, and Release; crossing into external or repository side effects requires explicit authorization for each action.
- Global Read-only Admission is retired as a blanket development prerequisite (historical Stage 0.1 recorded `READ-ONLY ADMISSION = BLOCKED`; Stage 0.2 Windows Sandbox recovery is an optional runtime improvement). Strict non-write verification remains required where a task or R3 review demands it (via read-only context or immutable patch/snapshot review).
- Resolve model bindings through the Central Model Registry snapshot after choosing the capability level (`config/model-registry.snapshot.json`), keeping deterministic work at L0. Model execution beyond L0 remains `RUNTIME_CAPABILITY_UNVERIFIED` until a trusted harness adapter supplies attested identity.
- Read-only specialists settle contracts they own before `press_app_implementer` performs dependent implementation. Risk-tiered QA (R0–R3) keeps R2/R3 independent and preserves Git Safety's independent QA gate for every governed commit.
- Write-capable work follows `Single Canonical Worktree + Serialized Write Execution`. Parallelism is limited to independent read-only investigation, and direct children must not recursively fan out.
- Antigravity uses `Workspace: "inherit"` only; `branch` and `share` are forbidden. Delegation depth is at most 1, with no recursive fan-out, no `/swarm` or `/teamwork` concurrent-writer bypass, and no user-level global agent installation or shadowing.
- Serena (`.serena/`) is an optional LSP/navigation utility only; never expose Serena editing tools during R3 independent review. OpenCode and OMO active governance integrations are retired.
- Agent registration grants no provider, credential, publication, repository, external-system, or vault authority.
- Third-party Agency Agents are advisory provenance only. Never globally install or dynamically import upstream agents into this project.
- Current project-local contracts override upstream content.

## Git safety and focused commits

- After the BAP-38 commit, [config/git-safety-contract.json](config/git-safety-contract.json) and [docs/GIT_SAFETY.md](docs/GIT_SAFETY.md) govern Git command classification. Repository identity remains the environment contract; BAP-42 validation remains required evidence.
- Read-only commands use the recognized `rtk` forms. Ambiguous commands, wrappers, aliases, evaluator shells, `GIT_*` overrides, and indirect script mutations fail closed.
- Only `press_app_implementer` may make an approved implementation mutation. It needs explicit operation authority, a live BAP issue, exact-path or reviewed patch staging, cached name/status/stat/check/full-diff evidence, focused validation, independent QA, and Linear completion evidence (persisted by the authorized Governance Plane when the Execution Plane lacks Linear write access). Preserve unrelated tracked and untracked work.
- Specialists, QA, release review, and Agent registration are read-only roles. Routing does not grant sandbox, Git, delivery, provider, vault, or publication authority.
- Delivery actions, including push, remote branches, pull requests, rulesets, and protected-main changes, require separate operation-specific authority and BAP-39 checks; direct-main delivery is denied.

## Skill Governance v2

Project-local Skills under `.agents/skills/` are governed independently by the frozen BAP-50–55 contracts via [docs/SKILL_REGISTRY.md](docs/SKILL_REGISTRY.md) and [docs/SKILL_ADMISSION_ROUTING.md](docs/SKILL_ADMISSION_ROUTING.md), and validated via `npm run validate:skills`. Only the three governed Skills (`baukasten-press-ui`, `complexity-review`, `complexity-audit`) are active under `.agents/skills/`. Before relying on a Skill, run its admission preflight (identity, trust, availability, environment compatibility); directory presence alone is not admission. Precedence for Skill guidance follows BP-GOV-03 and the frozen contracts as ordered in `docs/SKILL_ADMISSION_ROUTING.md`. Skill changes go through the controlled admission workflow there: Agents propose candidates, named owners decide.

## Canonical UI direction

- Every Baukasten Press interface must follow [docs/design/UI_DESIGN.md](docs/design/UI_DESIGN.md). Read it before planning, implementing, or reviewing UI work.
- Use the project-local [baukasten-press-ui Skill](.agents/skills/baukasten-press-ui/SKILL.md) for UI implementation, UI review, accessibility review, or design-system changes.
- The visual direction is the Horace Linear-style adaptation described in the canonical document: compact, precise, low-ornament, hairline-defined, and state-forward.
- Preserve Obsidian's own interaction language. Linear-style geometry and hierarchy must not make the plugin look detached from the host application.

## UI skill boundaries

- `baukasten-press-ui` remains the primary UI workflow and design authority.
- `complexity-review` and `complexity-audit` are the other two governed active Skills in `.agents/skills/` and remain subordinate to `AGENTS.md`, `docs/design/UI_DESIGN.md`, and canonical project contracts.
- Unpinned third-party UI reference directories (`fixing-accessibility`, `fixing-motion-performance`, `review-animations`) are **INELIGIBLE** under BAP-51/BAP-57 and have been archived under [docs/archive/unadmitted-skills/](docs/archive/unadmitted-skills/README.md). Do not treat them as active or approved Skills unless formally imported with immutable upstream pins and governed manifests.
- Accessibility, contrast, reduced motion, forced colors, and minimal-motion discipline remain mandatory via `docs/design/UI_DESIGN.md` and `baukasten-press-ui`.

## Obsidian theme contract

- Scope every plugin style to `.baukasten-press` and its descendants. Never style Obsidian core elements globally.
- Derive colors from Obsidian semantic variables. Do not define a separate hard-coded light or dark palette.
- Do not use `:root`, `body`, `.theme-dark`, `.theme-light`, or `prefers-color-scheme` in plugin styles.
- Inherit the host font and use Obsidian-provided icons or existing platform primitives. Do not add a font, icon, CSS framework, or component-system dependency without explicit approval.
- Support Obsidian light theme, dark theme, community themes, narrow panes, reduced motion, and forced-colors mode.

## Interface behavior

- UI visibility is presentation, not authorization. Application and domain boundaries must enforce publication rules independently.
- Keep the source note visibly read-only wherever it appears beside an editable public copy.
- Make queue, generation, repair, regeneration, manual review, confirmation, publication, and intervention states explicit in text. Never rely on color alone.
- Cover loading, empty, error, stale, success, disabled, and unavailable states where the surface can encounter them.
- Explain why a destructive or unavailable action cannot run. Do not use a disabled control as the only explanation.
- Preserve a traceable difference between the source snapshot and each editable public-copy revision.
- Publication confirmation must name the action and destination, summarize the reviewed change, and require an explicit final confirmation. A preview must never imply that publication occurred.

## UI implementation boundaries

- Prefer native Obsidian APIs and semantic HTML elements over custom widgets.
- Keep commands, views, settings, and styles inside the existing project architecture. Do not import Astro, React, Next.js, Tailwind, or website components.
- Add shared primitives only after at least two real consumers require the same behavior.
- Use sentence case, direct verbs, and consistent action names. Empty and error messages must tell the user what happened and what to do next.
- Keep motion short and functional. Do not add ambient, scroll-driven, or decorative animation to workflow screens.

## Validation

- Inspect the working tree before editing and preserve unrelated user changes.
- Match validation to the retained change. UI work normally requires type checking, linting, a production build, selector-scope checks, and focused theme/accessibility review.
- Verify both light and dark themes in an isolated test vault when a rendered view exists. Never use the production `Baukasten_Nexus` vault as the development vault.
- Final reports must state the changed files, checks run, warnings, and confirmation that no vault or external system was modified.
