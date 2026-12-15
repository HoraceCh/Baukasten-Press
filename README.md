# Baukasten Press

Baukasten Press (`baukasten-press`) is an Obsidian plugin for creating and publishing controlled public copies of notes from the `Baukasten_Nexus` vault.

This repository is deliberately separate from the vault. The vault's `.obsidian/plugins` directory is only a later manual-test target for compiled release artifacts; it is not the development workspace.

## Current status

The M1-Slice-1 (Architecture B) implementation provides:

- a desktop Obsidian plugin (`minAppVersion: "1.11.5"`, `isDesktopOnly: true`) with an explicit publishing workspace view (`baukasten-press-workspace`), ribbon action, commands, and plugin settings tab;
- fail-closed local intake of read-only source notes (`ObsidianVaultSourceAdapter`) with unsaved editor detection, `C-03` snapshot freshness checks, Markdown/frontmatter/callout/wikilink transformation (`ContentPipeline`), and serial PNG/JPEG privacy metadata stripping (`MediaPipeline`);
- schema-v3 Astro site profile storage (`data.json`) that preserves archived legacy `schemaVersion` 1/2 data non-destructively, paired with fine-grained GitHub token storage in Obsidian SecretStorage (`github_pat` validation, never written to `data.json`);
- atomic local publication index persistence under `<configDir>/plugins/baukasten-press/publication-index.json` with `.bak` single-generation failover, `EBUSY` backoff retries, rename rekeying, and fail-closed lock on dual corruption;
- `GitHubProvider` publishing over HTTPS (`api.github.com`) supporting direct commits, pull-request creation/updates, `C-01` post-merge baseline recovery, `C-07` remote-tree asset collision checks, and `C-06` pending-intent reconciliation;
- `.baukasten-press`-scoped Horace Linear-style workspace, settings, and confirmation modals (`src/ui/`), with historical Phase 0–1 modules (`publication-queue`, `durable-ledger`, `processing-orchestrator`, `publication-state-machine`, `domain/publication`) left isolated in place and excluded from the active bundle.

## Publishing workflow and safety boundaries

- Source notes are strictly read-only inputs; the plugin never writes to vault notes or non-plugin vault folders.
- Local index writes are restricted exclusively to `<configDir>/plugins/baukasten-press/publication-index.json` and `.bak`.
- Unpublished `[[wikilinks]]` block preparation until the user explicitly chooses to redact or render plain text per reference.
- Pre-submit drift (`C-03`) aborts before any WAL or GitHub write, and single-use `ConfirmationSessionRegistry` pins guard every remote write.
- Previewing derived Markdown or opening a pull request/commit confirms GitHub state only; deployment truth notices explicitly clarify that live website hosting is not verified.
- This project must not modify `Baukasten_Nexus`, its `.obsidian` configuration, `98 Publish`, or user notes during development.

## Source layout

- `src/main.ts`: Obsidian plugin entrypoint registering commands, settings tab, workspace view, active-note sync, and note-rename index rekeying (zero historical imports).
- `src/domain/`: pure value brands, `computeLineDiff`, Astro path derivation (`astro-paths.ts`), and strict PNG/JPEG binary parsers (`png-chunks.ts`).
- `src/contracts/`: `v422-security.ts`, `site-profile.ts`, `publication-index.ts`, and `git-provider.ts`.
- `src/application/`: `ports.ts`, `content-pipeline.ts`, `media-pipeline.ts`, `site-profile-service.ts`, `publication-index-service.ts`, and `publish-workflow.ts`.
- `src/adapters/`: `github/github-provider.ts` and `obsidian/*` (`vault-intake-adapter.ts`, `plugin-data-store.ts`, `config-dir-index-store.ts`, `obsidian-http-transport.ts`, `obsidian-canvas-rotator.ts`, `obsidian-yaml-codec.ts`).
- `src/ui/`: `workspace-view.ts`, `settings-tab.ts`, and `modals.ts`.
- `styles.css`: `.baukasten-press`-scoped Obsidian semantic styles and responsive rules.
- `docs/design/UI_DESIGN.md`, `docs/TEST_STRATEGY.md`, `docs/FOUNDATION_ARCHITECTURE.md`: canonical UI, test, and architecture specifications.
- Agent & Skill governance: `docs/ADAPTIVE_AGENT_GOVERNANCE.md` (BP-GOV-03), `docs/AGENT_ROUTING.md`, and `npm run validate:skills`.

## UI baseline

All Baukasten Press interfaces use the canonical rules in `docs/design/UI_DESIGN.md`. The direction adapts Horace's Linear-style precision to Obsidian: compact spacing, hairline structure, restrained surfaces, explicit publication states, and minimal motion.

Colors, typography, focus, and theme contrast come from Obsidian semantic variables. Plugin CSS must remain under `.baukasten-press`; it must not override Obsidian core styles or define separate light and dark palettes. This makes the baseline compatible with Obsidian light, dark, and community themes. UI work must also preserve keyboard access, visible focus, reduced motion, forced colors, read-only source ownership, traceable differences, and explicit publication confirmation.

## Development

Prerequisites:

- [mise](https://mise.jdx.dev/) is the project-local toolchain resolver. On Windows, install it with Scoop or WinGet; on Linux or WSL, use `mise.run`; on macOS, use `mise.run` or Homebrew. From this repository root, run `mise --version`, `mise install`, and `mise config` to record the available resolver and effective configuration. Shell activation is optional.
- npm is the package manager used by this project. `packageManager` and `devEngines` are declarative npm-native metadata and guards; repository acceptance is enforced by `mise exec -- npm run validate`, not independently by `npm run dev` or `npm run build`.

On Windows, use PowerShell or Windows Terminal at the repository root after installing mise. On WSL, Linux, and macOS, open a shell at the repository root after installing mise. In every environment, run `mise install` first, then use `mise exec -- npm ci` and `mise exec -- npm run validate`. A `mise.local.toml` or `mise.local.lock` may contain only local resolver state and is intentionally ignored.

Global Node.js or npm installations may coexist, but local, parent, and global mise overrides may not change the tracked Node.js 24.14.1 and npm 11.19.1 pins. Trust is limited to configuration content, not a directory, parent configuration, or global installation. macOS toolchain support likewise does not grant canonical-root admission; the environment contract remains the sole admission boundary.

Commands:

```sh
mise exec -- npm ci
mise exec -- npm run dev
mise exec -- npm run typecheck
mise exec -- npm run lint
mise exec -- npm run build
```

`npm run dev` watches `src/main.ts` and writes `main.js`. `npm run build` performs a type check and creates a minified production bundle. The generated `main.js` is intentionally ignored by Git.

On the scaffold machine, the system npm cache was not writable, so the initial install used `npm install --cache .npm-cache`. That project-local cache is ignored by Git and can be used again if the same permission issue recurs.

For a later manual test, copy `manifest.json`, the generated `main.js`, and `styles.css` into a test vault at `.obsidian/plugins/baukasten-press/`. Do not use the production `Baukasten_Nexus` vault as the development vault.

## Deferred interfaces (post-M1)

The following capabilities remain intentionally out of M1-Slice-1 scope until their interfaces are approved:

- live Astro build/deploy verification and website rollback hooks beyond GitHub branch commits and pull requests;
- editable intermediate public-copy revision storage beyond the M1 derived-Markdown preview;
- credential storage and transport for OpenAI, Anthropic, DeepSeek, and compatible model endpoints;
- a provider-neutral local agent execution adapter contract (OpenCode active harness integration was retired under BP-GOV-03), model-profile schema, and repair/regeneration runtime wiring;
- release author attribution and repository license.
