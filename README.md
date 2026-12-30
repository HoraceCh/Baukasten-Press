<div align="center">

# Baukasten Press

**Review before you publish. Keep your Obsidian source notes untouched.**

Turn selected Obsidian notes, blog posts, and images into verified public copies for GitHub-hosted Astro repositories.

[![Release](https://img.shields.io/github/v/release/HoraceCh/Baukasten-Press?label=release)](https://github.com/HoraceCh/Baukasten-Press/releases/latest)
[![Obsidian](https://img.shields.io/badge/Obsidian-%E2%89%A51.11.5-7C3AED?logo=obsidian&logoColor=white)](https://community.obsidian.md/plugins/baukasten-press)
[![Platform](https://img.shields.io/badge/platform-Windows%20Desktop-0078D4)](docs/STATUS.md)
[![PR validation](https://github.com/HoraceCh/Baukasten-Press/actions/workflows/pr-validation.yml/badge.svg)](https://github.com/HoraceCh/Baukasten-Press/actions/workflows/pr-validation.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-lightgrey)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Install](#installation) · [How it works](#how-it-works) · [Guarantees](#core-guarantees) · [Security & Privacy](SECURITY.md) · [Status & Limits](docs/STATUS.md)

</div>

<p align="center">
  <img src="docs/showcase/hero-light.png" alt="Obsidian note alongside the Baukasten Press publishing workspace in Ready for confirmation state, displaying publication workflow steps, a read-only source snapshot, and the derived Astro Markdown copy with rewritten asset paths" width="100%" />
</p>

<p align="center"><sub>Source Markdown note alongside the Baukasten Press publishing workspace in <em>Ready for confirmation</em> state, showing the publication workflow steps, read-only source snapshot, and derived Astro Markdown copy with rewritten asset paths.</sub></p>

**Requires a GitHub account**, write access to an Astro repository, and Obsidian desktop `1.11.5+`. Tested on Windows Desktop only; macOS and Linux are unverified; mobile is unsupported (`isDesktopOnly: true`). Use one machine per publication index and avoid concurrent sync or editing of plugin data.

## Core guarantees

| Guarantee | What it means in practice |
| --- | --- |
| **Read-only source notes** | Your vault notes and non-plugin folders are never modified. Local writes stay inside `<configDir>/plugins/baukasten-press/`. |
| **Preview and confirm before every write** | Inspect derived Markdown, frontmatter, resolved links, images, and diffs first. Nothing is written until you explicitly confirm a single-use preview pinned to the exact destination, repository visibility, and snapshot. |
| **Local pre-publication safety & visibility checks** | Before the first remote write, outbound Markdown, frontmatter, filenames, and image alt text are scanned locally: recognizable credentials and private keys are hard-blocked (with matched values redacted), while local paths, private network addresses, emails, password-like assignments, and `draft: true` / `publish: false` / `private: true` flags require explicit confirmation. Confirmation displays actual repository visibility (`public`, `private`, `internal`, or `unavailable`) and warns when a public repository exposes PR branches immediately. Rule-based checks cannot guarantee finding all private content; manual preview remains essential. |
| **Image privacy stripping** | JPEG EXIF/GPS/XMP/IPTC/comment segments and PNG `tEXt`/`iTXt`/`zTXt`/`tIME`/`eXIf`/`dSIG` chunks are stripped before upload. Standard-orientation images (`EXIF orientation === 1`) are stripped losslessly without re-encoding pixels (retaining ICC color profiles); rotated images (`EXIF orientation !== 1`) are rotated upright via Canvas and re-encoded to sRGB (JPEG quality `0.85`; original ICC color profile is not retained, with an explicit pre-flight advisory). |
| **Private wikilink guardrails & batch resolution** | Unpublished `[[wikilinks]]` block preparation until you explicitly choose to redact or render plain text per reference, including across multi-note batches. |
| **Per-profile PAT isolation** | Each site profile stores its fine-grained token under its own key in Obsidian `SecretStorage` (never written to `data.json`, never displayed again, never copied on profile duplication). |
| **Reconcile on disconnect without silent retries** | After a timeout or network drop, Baukasten Press reconciles the pending operation against GitHub before retrying instead of blindly pushing duplicates. |

## Installation

### 1. Obsidian Community Plugins (recommended)

Open [Baukasten Press in the Obsidian Community Directory](https://community.obsidian.md/plugins/baukasten-press), or inside Obsidian go to **Settings → Community plugins → Browse**, search for **Baukasten Press**, install, and enable it. Only enable plugins you trust.

### 2. Manual installation

1. Download **`main.js`**, **`manifest.json`**, and **`styles.css`** from the same [GitHub Release](https://github.com/HoraceCh/Baukasten-Press/releases/latest).
2. Place them directly in `<vault>/.obsidian/plugins/baukasten-press/` (substitute your custom configuration directory if needed).
3. Reload Obsidian and enable **Baukasten Press** under **Settings → Community plugins**.

To verify SHA-256 digests and GitHub Artifact Attestations before installing, see [SECURITY.md](SECURITY.md).

## How it works

### 1. Configure a site profile and fine-grained PAT

Open **Settings → Baukasten Press** and configure a site profile with repository owner and name, branch, content and media directories, and delivery mode (direct commit or pull request). For a first trial, use a disposable vault and test repository. Save a fine-grained GitHub token with the minimal permissions listed below.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/showcase/settings-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/showcase/settings-light.png" />
  <img src="docs/showcase/settings-light.png" alt="Baukasten Press site profile settings showing repository configuration, paths, delivery mode, and per-profile token storage" width="100%" />
</picture>

### 2. Prepare a single note or batch

Save your note, then run **Prepare current note for publication** or **Batch publish notes...**. Select only the notes or blog posts you intend to share. Review the derived public Markdown, frontmatter, resolved links, image files, and diff. Remove private metadata first — renaming a field does not hide its value. Review visible image details, filenames, and link text even when binary metadata is stripped.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/showcase/batch-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/showcase/batch-light.png" />
  <img src="docs/showcase/batch-light.png" alt="Baukasten Press batch publish preparation screen showing selected notes, wikilink resolution, and media checks" width="100%" />
</picture>

### 3. Review and explicitly confirm

Check the active profile, repository, branch, additions, and any overwrites or deletions. Cancel before confirmation to avoid publishing. Confirm only when the preview is correct. Unselected notes are not uploaded as documents; however, text copied into selected notes and their associated images may become public, including in pull requests and Git history.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/showcase/confirm-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/showcase/confirm-light.png" />
  <img src="docs/showcase/confirm-light.png" alt="Baukasten Press publication confirmation summary naming the destination repository, branch, delivery mode, and pending file changes" width="100%" />
</picture>

Track the resulting commit or pull request and recent history in **Open publishing workspace**. A commit confirms GitHub state only and does not prove a live deployment. Fix duplicate slugs or conflicting media paths before preparing again. For permission errors, verify repository access and replace expired tokens. After a timeout or disconnect, reconnect and reconcile the pending operation against GitHub before retrying — closing Obsidian cannot undo a submitted write.

## GitHub token permissions, security & privacy

- **Fine-grained Personal Access Token (`github_pat_...`)**: Scope the token strictly to the target repository. Validation rejects control characters, whitespace, and `Bearer` prefixes, and GitHub responses reporting forbidden OAuth scopes (`workflow`, `delete_repo`, `site_admin`, or `admin:*`) fail closed.
- **Minimal repository permissions**:
  - `Contents: Read and write` — reads repository trees/files and writes blobs, trees, commits, and branches.
  - `Pull requests: Read and write` — required only for pull request mode.
  - Optional read-only permissions for **Delivery & live truth** checks: `Checks: Read`, `Commit statuses: Read`, and `Deployments: Read` (see [GitHub Pages release beacon guide](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md)).
- The plugin does not request `workflow` permissions or fetch or edit workflow file contents. Repository tree metadata may include workflow paths.
- **Per-profile secret storage**: Tokens are isolated per profile in Obsidian `SecretStorage` (API v1.11.4+), never written to `data.json`, never displayed after saving, and never copied when duplicating a profile. Legacy v3 tokens migrate only after read-back verification before scrubbing the old slot.
- **Zero telemetry & strict endpoints**: No telemetry, no analytics, no crash reports, and no unprompted background network calls. Outbound API traffic goes strictly to `https://api.github.com` (`src/contracts/github-http-transport-core.ts`), plus an optional opt-in unauthenticated `GET`-only GitHub Pages release beacon (16 KiB cap, zero PAT or auth headers; see the Obsidian `requestUrl` redirect caveat in [docs/PRIVACY.md](docs/PRIVACY.md)).
- **Local write boundary**: Source notes remain strictly read-only. Local writes are confined to `<configDir>/plugins/baukasten-press/` (`data.json`, `publication-index.json`, and `publication-index.json.bak`).

See [SECURITY.md](SECURITY.md) for vulnerability reporting and release attestation verification, and [docs/PRIVACY.md](docs/PRIVACY.md) for full network and storage disclosures.

## Current status & limits

- **Windows Desktop verified** on Obsidian `1.16.2` (installer `1.15.1`) across BRAT install, clean `0.3.2` install, Direct/PR/Batch publish, conflict and migration guards, EXIF stripping, pending reconciliation, Light/Dark narrow (`570px`) layouts, rollback/upgrade (`0.3.2 ↔ 0.3.1`), token clearing, and uninstall.
- **macOS and Linux desktop runtimes are unverified** (minimum Obsidian version is `1.11.5`); **Obsidian Mobile is unsupported** (`isDesktopOnly: true`).
- **Single-machine index boundary**: Avoid concurrent multi-machine sync or editing over active `data.json` / `publication-index.json` writes.
- **Astro-focused**: Content derivation targets GitHub-hosted Astro repositories. Commits and pull requests confirm GitHub state only; live-site verification requires the optional [GitHub Pages release beacon](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md).

Full matrix and details: [docs/STATUS.md](docs/STATUS.md).

## Upgrade, revoke and uninstall

For a manual upgrade, disable the plugin, back up its settings and publication index, replace only the three release files (`main.js`, `manifest.json`, `styles.css`), then reload and enable. Version `0.3.2` uses the same data schemas as `0.3.1`. For older settings, follow **Upgrade settings to v4**. Preserve newer or unreadable data for recovery.

Use **Clear stored token** for each profile before removal. Revoke the token separately in GitHub under **Settings → Developer settings → Personal access tokens → Fine-grained tokens**. Obsidian [SecretStorage](https://docs.obsidian.md/plugins/guides/secret-storage) uses named vault secrets; other plugins may access them by name. Deleting plugin files alone does not revoke access.

Disable and uninstall under **Community plugins**. Check the plugin folder and backups for remaining settings, paths, history, and recovery files. Keep recovery data until pending results are resolved. Uninstalling leaves your notes, GitHub commits, pull requests, and published copies in place.

## Development

### Source layout

- `src/main.ts`: Obsidian plugin entrypoint registering commands, settings tab, workspace view, active-note sync, and note-rename index rekeying.
- `src/domain/`: pure value brands, `computeLineDiff`, Astro path derivation (`astro-paths.ts`), and strict PNG/JPEG binary parsers (`png-chunks.ts`).
- `src/contracts/`: `v422-security.ts`, `site-profile.ts`, `publication-index.ts`, `git-provider.ts`, `github-http-transport-core.ts`, `deployment-verification.ts`, and `release-beacon-transport-core.ts`.
- `src/application/`: `ports.ts`, `content-pipeline.ts`, `media-pipeline.ts`, `site-profile-service.ts`, `publication-index-service.ts`, and `publish-workflow.ts`.
- `src/adapters/`: `github/github-provider.ts` and `obsidian/*` (`vault-intake-adapter.ts`, `plugin-data-store.ts`, `config-dir-index-store.ts`, `obsidian-http-transport.ts`, `obsidian-release-beacon-transport.ts`, `obsidian-canvas-rotator.ts`, `obsidian-yaml-codec.ts`).
- `src/ui/`: `workspace-view.ts`, `settings-tab.ts`, and `modals.ts`.
- `styles.css`: `.baukasten-press`-scoped Obsidian semantic styles and responsive rules.
- Canonical docs: [`docs/design/UI_DESIGN.md`](docs/design/UI_DESIGN.md), [`docs/TEST_STRATEGY.md`](docs/TEST_STRATEGY.md), [`docs/FOUNDATION_ARCHITECTURE.md`](docs/FOUNDATION_ARCHITECTURE.md), [`docs/ADAPTIVE_AGENT_GOVERNANCE.md`](docs/ADAPTIVE_AGENT_GOVERNANCE.md), [`docs/AGENT_ROUTING.md`](docs/AGENT_ROUTING.md), and [`docs/LAUNCH_2.md`](docs/LAUNCH_2.md).

### UI baseline

All Baukasten Press interfaces follow [`docs/design/UI_DESIGN.md`](docs/design/UI_DESIGN.md): compact spacing, hairline structure, restrained surfaces, explicit publication states, and minimal motion. Colors, typography, focus, and theme contrast come from Obsidian semantic variables, and all CSS remains scoped under `.baukasten-press` for compatibility with light, dark, and community themes, keyboard navigation, reduced motion, and forced colors.

### Toolchain and commands

- [mise](https://mise.jdx.dev/) is the project-local toolchain resolver. On Windows, install it with Scoop or WinGet; on Linux or WSL, use `mise.run`; on macOS, use `mise.run` or Homebrew. From the repository root, run `mise --version`, `mise install`, and `mise config` to confirm the effective configuration. Shell activation is optional.
- `npm` `devEngines` warns on toolchain drift so community build checks can run; repository validation enforces the exact tracked pins (Node.js `24.14.1` and npm `11.19.1`). See [release and rollback](docs/LAUNCH_2.md).
- A `mise.local.toml` or `mise.local.lock` may contain only local resolver state and is ignored by Git. Global Node.js or npm installations may coexist, but local, parent, and global mise overrides must not change the tracked pins.

```sh
mise exec -- npm ci
mise exec -- npm run validate
mise exec -- npm run dev
mise exec -- npm run typecheck
mise exec -- npm run lint
mise exec -- npm run build
```

`npm run dev` watches `src/main.ts` and writes `main.js`. `npm run build` runs type checking and produces a minified production bundle (`main.js` is ignored by Git). `npm run validate:skills` checks the governed project-local skill registry.

If the system npm cache is not writable, pass `--cache .npm-cache` (ignored by Git). For isolated manual testing, copy `manifest.json`, `main.js`, and `styles.css` into a disposable test vault at `.obsidian/plugins/baukasten-press/`. Never use a production personal vault as a development vault.

## License

See [bundled third-party notices](THIRD_PARTY_NOTICES.md), also included in `main.js`.

Licensed under the [Apache License 2.0](LICENSE).
