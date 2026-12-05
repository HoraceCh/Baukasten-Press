# Codex model usage

Baukasten Press derives Codex model bindings from [the Central Model Registry](https://github.com/HoraceCh/Model-Routing-Registry/blob/main/latest.json). Its local snapshot identifies the approved release and contains its fingerprinted payload.

| Level | Lane | Task |
| --- | --- | --- |
| L0 | Deterministic | Mechanical transforms, validation, tests, and exact inspection |
| L1 | Fast | Short, low-risk semantic analysis |
| L2 | Fast | Bounded semantic work |
| L3 | Standard | Plugin engineering and synthesis |
| L4 | Deep | Architecture, publication contracts, security, and independent review |
| L5 | Frontier | Disabled |

The five named TOMLs are projections for Codex. The implementation owner defaults to L3, and the four read-only owners default to L4. Model and reasoning fields in each TOML must match the snapshot. Effective task routing selects its level before resolving a model. A named-role default cannot stand in for a different task-level binding.

The active Registry release is authoritative for ordinary model bindings. Qualified candidates are available for separately authorized evaluation. Historical BAP-84 tuples and results remain available through the evaluation replay.

Local integrity checks validate the snapshot payload offline. Live planning checks the protected Registry pointer, tagged release, approval, and matching release on main. Harnesses can supply a read credential for the Registry without persisting it in project files. Missing, stale, conflicting, or unavailable authority blocks model planning. A verified release yields a planned binding. Model execution beyond L0 remains `RUNTIME_CAPABILITY_UNVERIFIED` until a trusted harness adapter supplies observed owner, model, effort, capability boundary, and selected context.

Under BP-GOV-03 (`docs/ADAPTIVE_AGENT_GOVERNANCE.md` §9), Model Governance is independent from Agent Authority: a stronger or updated model never elevates execution permissions. This routing covers Codex ownership work; publication approval, credentials, product providers, and vault access remain governed by the repository and domain contracts.
