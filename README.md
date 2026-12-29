# Baukasten Press

Review and publish selected Obsidian notes, blog posts and their images to a GitHub-hosted Astro repository. Check the Markdown and destination before committing directly or opening a pull request. Your source notes stay unchanged.

**Requires a GitHub account**, write access to a compatible repository and Obsidian desktop 1.11.5 or later. Tested on Windows only. macOS and Linux are unverified. Mobile is unsupported. Use one machine per publication index and avoid concurrent sync or editing of plugin data.

## Installation and quick start

1. Download **main.js**, **manifest.json** and **styles.css** from the same [release](https://github.com/HoraceCh/Baukasten-Press/releases). Put them directly in `<vault>/.obsidian/plugins/baukasten-press/` (substitute your custom configuration directory if needed). Reload Obsidian and enable Baukasten Press under **Settings → Community plugins**. Only enable plugins you trust.
2. Open **Settings → Baukasten Press**. Configure a site profile with repository owner and name, branch, content and media directories and delivery mode. For a first trial use a disposable vault and test repository. Save a fine-grained token with the permissions below.
3. Save a note, then run **Prepare current note for publication** or **Batch publish notes...**. Select only the notes or blog posts you intend to share. Review the public Markdown, frontmatter, resolved links, image files and diff. Remove private metadata first. Renaming a field does not hide its value. Review visible image details, filenames and link text even when image metadata is stripped.
4. Check the profile, repository, branch, additions and any overwrites or deletions. Cancel before confirmation to avoid publishing. Confirm only when the preview is correct. Unselected notes are not uploaded as documents. Text copied into selected notes and their associated images may become public, including in pull requests and Git history.
5. Check the commit or pull request and recent history in **Open publishing workspace**. A commit does not prove a live deployment. Fix duplicate slugs or conflicting media paths before preparing again. For permission errors check repository access and replace expired tokens. After a timeout or disconnect, reconnect and reconcile the pending operation against GitHub before retrying. Closing Obsidian cannot undo a submitted write.

## Upgrade, revoke and uninstall

For a manual upgrade disable the plugin, back up its settings and publication index, replace only the three release files, then reload and enable. Version 0.3.2 uses the same data schemas as 0.3.1. For older settings follow **Upgrade settings to v4**. Preserve newer or unreadable data for recovery.

Use **Clear stored token** for each profile before removal. Revoke the token separately in GitHub under **Settings → Developer settings → Personal access tokens → Fine-grained tokens**. Obsidian [SecretStorage](https://docs.obsidian.md/plugins/guides/secret-storage) uses named vault secrets. Other plugins may access them by name. Deleting plugin files alone does not revoke access.

Disable and uninstall under **Community plugins**. Check the plugin folder and backups for remaining settings, paths, history and recovery files. Keep recovery data until pending results are resolved. Uninstalling leaves your notes, GitHub commits, pull requests and published copies in place.

## GitHub token permissions and secret storage

- Use a GitHub **fine-grained Personal Access Token (`github_pat_...`)** scoped strictly to the target repository. Token validation recommends the `github_pat_` format, rejects control characters, whitespace, and `Bearer` prefixes, and GitHub responses reporting forbidden OAuth scopes (`workflow`, `delete_repo`, `site_admin`, or `admin:*`) fail closed.
- Grant only the minimal repository permissions needed:
  - `Contents: Read and write` (reads repository trees/files and writes blobs, trees, commits, and branches);
  - `Pull requests: Read and write` (required only for pull request mode);
  - optional read-only permissions for **Delivery & live truth** checks: `Checks: Read`, `Commit statuses: Read`, and `Deployments: Read` (see [GitHub Pages beacon guide](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md)).
- The plugin does not request workflow permissions or fetch or edit workflow file contents. Repository tree metadata may include workflow paths.
- Tokens are isolated **per profile in Obsidian `SecretStorage`** (API v1.11.4+, never written to `data.json`, never displayed after saving, and never copied when duplicating a profile). Upgrading from legacy v3 migrates the legacy token slot only after read-back verification before scrubbing the old slot.

## Network use and privacy disclosure

- **Zero telemetry, analytics, or tracking**: Baukasten Press does not collect usage data, send crash reports, or contact third-party analytics services.
- **Zero unprompted background network calls**: Outbound HTTPS requests occur only in response to explicit user actions (such as preparing, reconciling, publishing, or refreshing delivery/live-verification checks).
- **GitHub API requests (`https://api.github.com`)**: All repository reads, writes, CI check/status observations, and GitHub Deployments reads go strictly to `https://api.github.com` over HTTPS using the active profile's user-provided fine-grained PAT stored in Obsidian `SecretStorage`. Requests outside `https://api.github.com` are refused by `src/contracts/github-http-transport-core.ts`.
- **Optional GitHub Pages release beacon**: If you configure an HTTPS site origin and beacon path, Baukasten Press performs unauthenticated `GET` requests only to that HTTPS origin and fixed path (with optional `<siteBase>`: `<siteOrigin><siteBase>/__baukasten/release.json` or `<siteOrigin><siteBase>/baukasten/release.json`) with a cache-busting `bp_nonce` query parameter, `Accept: application/json`, and `Cache-Control: no-cache` headers. No PAT, authorization header, or credentials are sent, explicit 3xx/cross-origin redirect responses are rejected when exposed by the transport (note: Obsidian desktop's `requestUrl` follows HTTP redirects transparently; see [GitHub Pages beacon guide](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md)), and responses are capped at 16 KiB before JSON parsing.
- **Read-only source notes and local write scope**: Source notes and other vault folders are strictly read-only inputs. Local plugin writes are confined to `<configDir>/plugins/baukasten-press/` (`data.json` for non-secret settings and site profiles, plus `publication-index.json` and `publication-index.json.bak` for publication history and recovery metadata).

## Publishing workflow and safety boundaries

- Source notes are strictly read-only inputs; the plugin never writes to vault notes or non-plugin vault folders.
- Local index writes are restricted exclusively to `<configDir>/plugins/baukasten-press/publication-index.json` and `.bak`.
- Unpublished `[[wikilinks]]` block preparation until the user explicitly chooses to redact or render plain text per reference.
- Pre-submit drift (`C-03`) aborts before any WAL or GitHub write, and single-use `ConfirmationSessionRegistry` pins guard every remote write.
- Previewing does not publish. A successful commit or pull request confirms GitHub state only. The `Delivery & live truth` rail explicitly separates `Merged in Git` / `PR check (not merged)` states from optional `Verified live · GitHub Pages` verification.
- This project must not modify `Baukasten_Nexus`, its `.obsidian` configuration, `98 Publish`, or user notes during development.

## Source layout

- `src/main.ts`: Obsidian plugin entrypoint registering commands, settings tab, workspace view, active-note sync, and note-rename index rekeying (zero historical imports).
- `src/domain/`: pure value brands, `computeLineDiff`, Astro path derivation (`astro-paths.ts`), and strict PNG/JPEG binary parsers (`png-chunks.ts`).
- `src/contracts/`: `v422-security.ts`, `site-profile.ts`, `publication-index.ts`, `git-provider.ts`, `github-http-transport-core.ts`, `deployment-verification.ts`, and `release-beacon-transport-core.ts`.
- `src/application/`: `ports.ts`, `content-pipeline.ts`, `media-pipeline.ts`, `site-profile-service.ts`, `publication-index-service.ts`, and `publish-workflow.ts`.
- `src/adapters/`: `github/github-provider.ts` and `obsidian/*` (`vault-intake-adapter.ts`, `plugin-data-store.ts`, `config-dir-index-store.ts`, `obsidian-http-transport.ts`, `obsidian-release-beacon-transport.ts`, `obsidian-canvas-rotator.ts`, `obsidian-yaml-codec.ts`).
- `src/ui/`: `workspace-view.ts`, `settings-tab.ts`, and `modals.ts`.
- `styles.css`: `.baukasten-press`-scoped Obsidian semantic styles and responsive rules.
- [GitHub Pages beacon guide](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md): out-of-band GitHub Pages release beacon template and minimal read-only PAT guide.
- `docs/design/UI_DESIGN.md`, `docs/TEST_STRATEGY.md`, `docs/FOUNDATION_ARCHITECTURE.md`: canonical UI, test, and architecture specifications.
- Agent & Skill governance: `docs/ADAPTIVE_AGENT_GOVERNANCE.md` (BP-GOV-03), `docs/AGENT_ROUTING.md`, and `npm run validate:skills`.

## UI baseline

All Baukasten Press interfaces use the canonical rules in `docs/design/UI_DESIGN.md`. The direction adapts Horace's Linear-style precision to Obsidian: compact spacing, hairline structure, restrained surfaces, explicit publication states, and minimal motion.

Colors, typography, focus, and theme contrast come from Obsidian semantic variables. Plugin CSS must remain under `.baukasten-press`; it must not override Obsidian core styles or define separate light and dark palettes. This makes the baseline compatible with Obsidian light, dark, and community themes. UI work must also preserve keyboard access, visible focus, reduced motion, forced colors, read-only source ownership, traceable differences, and explicit publication confirmation.

## Development

Prerequisites:

- [mise](https://mise.jdx.dev/) is the project-local toolchain resolver. On Windows, install it with Scoop or WinGet; on Linux or WSL, use `mise.run`; on macOS, use `mise.run` or Homebrew. From this repository root, run `mise --version`, `mise install`, and `mise config` to record the available resolver and effective configuration. Shell activation is optional.
- npm devEngines warns on toolchain drift so community build checks can run. Repository validation enforces the exact pins. See [release and rollback](docs/LAUNCH_2.md).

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

## License

See [bundled third-party notices](THIRD_PARTY_NOTICES.md), also included in main.js.

Licensed under the [Apache License 2.0](LICENSE).
