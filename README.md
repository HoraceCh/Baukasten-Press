# Baukasten Press

Baukasten Press (`baukasten-press`) is a desktop Obsidian plugin for creating controlled public copies of vault notes and publishing them to GitHub-hosted Astro repositories — with read-only source notes, explicit review, and zero background queues.

Originally built for the `Baukasten_Nexus` vault, it supports up to 20 isolated GitHub Astro site profiles. This repository is deliberately separate from any Obsidian vault: a vault's `.obsidian/plugins` directory is only a manual-test or installation target for compiled release artifacts (`manifest.json`, `main.js`, `styles.css`), not the development workspace.

## Installation and quick start

Requires Obsidian desktop `1.11.5` or later (`isDesktopOnly: true`). Per-profile token storage uses Obsidian `SecretStorage` (API `1.11.4+`).

- **Community Plugins (once listed)**: Open **Settings → Community plugins → Browse**, search for **Baukasten Press**, install it, and enable it.
- **BRAT (beta testing)**: Install Obsidian42 - BRAT, add `HoraceCh/Baukasten-Press`, install the plugin, and enable it.
- **Manual release installation**: Download `manifest.json`, `main.js`, and `styles.css` from a release into `<vault>/.obsidian/plugins/baukasten-press/`, reload Obsidian, and enable **Baukasten Press**.

Quick start:

1. **Configure a Site Profile**: Open **Settings → Baukasten Press** (or run **Open publishing settings**) and add a Site Profile with your target GitHub repository, branch, content directory, media directory, and delivery mode (direct commit or pull request).
2. **Save a fine-grained PAT**: Enter a repository-scoped GitHub fine-grained Personal Access Token (`github_pat_...`) for that profile. It is stored per profile in Obsidian `SecretStorage` and is never written to `data.json`.
3. **Open the Publishing Workspace**: Click the ribbon icon or run **Open publishing workspace** (you can also run **Prepare current note for publication** or **Batch publish notes...**).
4. **Review and explicitly confirm**: Inspect the derived Markdown, frontmatter, media privacy-stripping status, wikilink handling, and line diff, then explicitly confirm to commit or open a pull request on GitHub.

## Current status

The current `v0.3.1` release packages M3 (Workspace Expansion, Architecture B) for Obsidian Community Plugin submission with repository license, author attribution, and updated documentation. It provides:

- a desktop Obsidian plugin (`minAppVersion: "1.11.5"`, `isDesktopOnly: true`) with an explicit publishing workspace view (`baukasten-press-workspace`), ribbon action, commands (including `Batch publish notes...`), and plugin settings tab;
- M1 core publishing: fail-closed local intake of read-only source notes (`ObsidianVaultSourceAdapter`) with unsaved editor detection, `C-03` snapshot freshness checks, Markdown/frontmatter/callout/wikilink transformation (`ContentPipeline`), serial PNG/JPEG privacy metadata stripping (`MediaPipeline`), `GitHubProvider` direct/PR delivery over HTTPS (`api.github.com`) with `C-01` post-merge baseline recovery, `C-07` remote-tree asset collision checks, and `C-06` pending-intent reconciliation, plus `.baukasten-press`-scoped Horace Linear-style UI (`src/ui/`), with historical Phase 0–1 modules (`publication-queue`, `durable-ledger`, `processing-orchestrator`, `publication-state-machine`, `domain/publication`) left isolated in place and excluded from the active bundle;
- M2 delivery truth & history (`BAP-106`, `BAP-107`, `BAP-108`): remote media blob SHA deduplication, size-tiered blob upload timeouts (`30s`–`120s`), live transfer progress and `Delivery` column, dynamic `Baukasten-Press/<version>` `User-Agent`, pure `github-http-transport-core.ts`; read-only GitHub CI observation (`/check-runs` and `/status`, zero `workflow` scope and zero `/actions/runs`), optional ADR-0007 two-layer GitHub Pages live verification (Layer A Deployments API and Layer B zero-credential `ReleaseBeaconTransport` fetching `__baukasten/release.json` or `baukasten/release.json`), out-of-band setup guide `docs/guides/GITHUB_PAGES_RELEASE_BEACON.md`, and the two-tier `Delivery & live truth` rail; plus single-file `publication-index.json` Schema v2 (`schemaVersion: 2`) under `<configDir>/plugins/baukasten-press/publication-index.json` with bounded newest-first `history[]` (max 20 entries), durable `lastVerifiedLive` surviving restarts, lazy non-destructive `v1 -> v2` migration preserving raw `v1` in `.bak`, `EBUSY` backoff retries, rename rekeying, fail-closed `schemaVersion > 2` locking (plus dual-corruption locking), squash/rebase/closed-unmerged PR and deleted-branch crash recovery hardening, and the compact native `<details>` `Recent publication history` panel;
- M3-Slice-1 multi-site profiles (`BAP-110`): `data.json` schema v4 (`PluginSettingsEnvelopeV4`, up to 20 isolated Astro site profiles with case-insensitive ID uniqueness, destination overlap checks, explicit `Upgrade settings to v4` migration preserving archived legacy `schemaVersion` 1/2/3 data non-destructively, and fail-closed `schemaVersion > 4` locking), fast workspace header profile switching locked during active workflows, and per-profile GitHub PAT isolation in Obsidian `SecretStorage` (`baukasten-press-pat-<profileId>` or hashed `baukasten-press-pat-x-<hex>`, never written to `data.json` and never copied when duplicating profiles);
- M3-Slice-2 explicit batch publishing (`BAP-111`): `BatchPublishModal` and `BatchPublishConfirmModal` delivering a single atomic multi-file Git Tree commit or single batch PR (`baukasten/batch-<12-hex>`) with zero background queue, serial execution, bounded caps (up to 20 notes, 60 total files, 80 asset reads, 1 MiB per note, 5 MiB Markdown, 25 MiB upload, 50 MiB media, 5 rotated images), explicit per-note conflict overwrite acknowledgements, single-use `ConfirmationSessionRegistry` pins, `C-03` drift checks, and shared-intent batch timeout reconciliation;
- M3-Slice-3 controlled slug / remote-path migration (`BAP-112`): detects frontmatter `slug` / remote-path changes on the same repository and branch, defaults to `Keep old remote file`, and provides opt-in atomic `Delete old remote file in the same commit` (`sha: null` in the Git Tree payload) strictly for tracked regular `100644` `.md` files inside `contentDir/` matching the last merged baseline hash (previously published media assets are never deleted), with separate un-prechecked delete confirmation gates, `pendingMigration` tracking on open PRs, truthful `oldPathDeleted` history suffixes, and fail-closed ambiguous-check reconciliation;
- M3-Slice-4 batch cross-note wikilink resolution (`BAP-113`): resolves mutual (`A <-> B`), chained, self-linked, aliased, heading, and path-qualified wikilinks across a batch in the same atomic commit or PR; applies fixed-point pruning to exclude notes linking to blocked, conflicting (never-merged), or excluded batch items without leaking unpublished private-note details; falls back to already-merged legacy URLs for conflicting migrated notes while blocking `delete-old` when an included note still links to that legacy path; re-checks note and batch Markdown byte caps after fallback URL growth; aborts on `basePublishedSlugMap` drift before WAL writes; and hardens `buildPublishedSlugMap()` / `computePublishedNoteUrl()` (strict `lastMergedBlobSha` eligibility, non-dotfile `.md` inside `contentDir/`, root/cross-base/NFC-NFD stem collision suppression, prototype-key safety, bidi/invisible character rejection, RFC 3986 encoding, and `rekeyOnRename` cleanup).

## GitHub token permissions and secret storage

- Use a GitHub **fine-grained Personal Access Token (`github_pat_...`)** scoped strictly to the target repository. Token validation recommends the `github_pat_` format, rejects control characters, whitespace, and `Bearer` prefixes, and GitHub responses reporting forbidden OAuth scopes (`workflow`, `delete_repo`, `site_admin`, or `admin:*`) fail closed.
- Grant only the minimal repository permissions needed:
  - `Contents: Read and write` (reads repository trees/files and writes blobs, trees, commits, and branches);
  - `Pull requests: Read and write` (required only for pull request mode);
  - optional read-only permissions for **Delivery & live truth** checks: `Checks: Read`, `Commit statuses: Read`, and `Deployments: Read` (see `docs/guides/GITHUB_PAGES_RELEASE_BEACON.md`).
- Baukasten Press **never requests the `workflow` scope** and **never creates, reads, or modifies `.github/workflows/*`**.
- Tokens are isolated **per profile in Obsidian `SecretStorage`** (API v1.11.4+, never written to `data.json`, never displayed after saving, and never copied when duplicating a profile). Upgrading from legacy v3 migrates the legacy token slot only after read-back verification before scrubbing the old slot.

## Network use and privacy disclosure

- **Zero telemetry, analytics, or tracking**: Baukasten Press does not collect usage data, send crash reports, or contact third-party analytics services.
- **Zero unprompted background network calls**: Outbound HTTPS requests occur only in response to explicit user actions (such as preparing, reconciling, publishing, or refreshing delivery/live-verification checks).
- **GitHub API requests (`https://api.github.com`)**: All repository reads, writes, CI check/status observations, and GitHub Deployments reads go strictly to `https://api.github.com` over HTTPS using the active profile's user-provided fine-grained PAT stored in Obsidian `SecretStorage`. Requests outside `https://api.github.com` are refused by `src/contracts/github-http-transport-core.ts`.
- **Optional GitHub Pages release beacon**: If you configure an HTTPS site origin and beacon path, Baukasten Press performs unauthenticated `GET` requests only to that HTTPS origin and fixed path (with optional `<siteBase>`: `<siteOrigin><siteBase>/__baukasten/release.json` or `<siteOrigin><siteBase>/baukasten/release.json`) with a cache-busting `bp_nonce` query parameter, `Accept: application/json`, and `Cache-Control: no-cache` headers. No PAT, authorization header, or credentials are sent, explicit 3xx/cross-origin redirect responses are rejected when exposed by the transport (note: Obsidian desktop's `requestUrl` follows HTTP redirects transparently; see `docs/guides/GITHUB_PAGES_RELEASE_BEACON.md`), and responses are capped at 16 KiB before JSON parsing.
- **Read-only source notes and local write scope**: Source notes and other vault folders are strictly read-only inputs. Local plugin writes are confined to `<configDir>/plugins/baukasten-press/` (`data.json` for non-secret settings and site profiles, plus `publication-index.json` and `publication-index.json.bak` for publication history and recovery metadata).

## Publishing workflow and safety boundaries

- Source notes are strictly read-only inputs; the plugin never writes to vault notes or non-plugin vault folders.
- Local index writes are restricted exclusively to `<configDir>/plugins/baukasten-press/publication-index.json` and `.bak`.
- Unpublished `[[wikilinks]]` block preparation until the user explicitly chooses to redact or render plain text per reference.
- Pre-submit drift (`C-03`) aborts before any WAL or GitHub write, and single-use `ConfirmationSessionRegistry` pins guard every remote write.
- Previewing derived Markdown, committing, or opening a pull request confirms GitHub state only. The `Delivery & live truth` rail explicitly separates `Merged in Git` / `PR check (not merged)` states from optional `Verified live · GitHub Pages` verification, using zero `workflow` scope and zero reads or edits to `.github/workflows/*`.
- This project must not modify `Baukasten_Nexus`, its `.obsidian` configuration, `98 Publish`, or user notes during development.

## Source layout

- `src/main.ts`: Obsidian plugin entrypoint registering commands, settings tab, workspace view, active-note sync, and note-rename index rekeying (zero historical imports).
- `src/domain/`: pure value brands, `computeLineDiff`, Astro path derivation (`astro-paths.ts`), and strict PNG/JPEG binary parsers (`png-chunks.ts`).
- `src/contracts/`: `v422-security.ts`, `site-profile.ts`, `publication-index.ts`, `git-provider.ts`, `github-http-transport-core.ts`, `deployment-verification.ts`, and `release-beacon-transport-core.ts`.
- `src/application/`: `ports.ts`, `content-pipeline.ts`, `media-pipeline.ts`, `site-profile-service.ts`, `publication-index-service.ts`, and `publish-workflow.ts`.
- `src/adapters/`: `github/github-provider.ts` and `obsidian/*` (`vault-intake-adapter.ts`, `plugin-data-store.ts`, `config-dir-index-store.ts`, `obsidian-http-transport.ts`, `obsidian-release-beacon-transport.ts`, `obsidian-canvas-rotator.ts`, `obsidian-yaml-codec.ts`).
- `src/ui/`: `workspace-view.ts`, `settings-tab.ts`, and `modals.ts`.
- `styles.css`: `.baukasten-press`-scoped Obsidian semantic styles and responsive rules.
- `docs/guides/GITHUB_PAGES_RELEASE_BEACON.md`: out-of-band GitHub Pages release beacon template and minimal read-only PAT guide.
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

## Deferred interfaces (post-M3)

The following capabilities remain intentionally out of M3 (`v0.3.1`) scope until their interfaces are approved:

- non-GitHub-Pages hosting adapters and website rollback hooks beyond GitHub delivery and GitHub Pages release beacon verification;
- editable intermediate public-copy revision storage beyond the derived-Markdown preview;
- credential storage and transport for OpenAI, Anthropic, DeepSeek, and compatible model endpoints;
- a provider-neutral local agent execution adapter contract (OpenCode active harness integration was retired under BP-GOV-03), model-profile schema, and repair/regeneration runtime wiring.

## License

Licensed under the [Apache License 2.0](LICENSE).
