# Privacy and Network Disclosure

Baukasten Press is designed to keep your vault local until you explicitly review and confirm a publication.

## Telemetry and background activity

- **Zero telemetry**: Baukasten Press collects no usage statistics, behavioral events, or device identifiers.
- **Zero analytics or advertising**: The plugin includes no third-party analytics SDKs, trackers, or ads.
- **Zero crash reporting**: Errors are summarized locally with credential redaction and are never uploaded automatically.
- **Zero unprompted background network calls**: Outbound HTTPS requests occur only in response to an explicit user action (such as preparing, reconciling, publishing, or manually refreshing delivery/live-verification checks).

## Outbound HTTPS endpoints

### 1. GitHub REST API (`https://api.github.com`)

All repository reads, writes, commit status checks, CI check-run reads, and GitHub Deployments reads go strictly to `https://api.github.com` over HTTPS using the active site profile's fine-grained Personal Access Token. Requests to any other host, non-HTTPS URL, custom port, or URL containing embedded credentials are refused by `src/contracts/github-http-transport-core.ts`.

When you confirm a publication, Baukasten Press sends only the derived public copies of the selected notes (Markdown and frontmatter), their resolved links, their associated images, and your commit message (plus optional pull request title and body). Unselected notes are not uploaded as documents. Text copied into selected notes and their associated images may become public, including in pull requests and Git history.

### 2. Optional GitHub Pages release beacon

If you explicitly configure an HTTPS site origin and beacon path, Baukasten Press performs an unauthenticated `GET`-only request to `<siteOrigin><siteBase>/__baukasten/release.json` or `<siteOrigin><siteBase>/baukasten/release.json` (with a cache-busting `bp_nonce` query parameter):

- Sends only `Accept: application/json` and `Cache-Control: no-cache` headers.
- Never sends a PAT, authorization header, or cookies.
- Requires `Content-Type: application/json`, valid UTF-8, a closed `schemaVersion: 1` schema, and enforces a **16 KiB (`16,384` bytes)** response cap before JSON parsing.
- Rejects explicit `3xx` redirect statuses and mismatched `finalUrl` values when exposed by the host runtime. **Obsidian desktop caveat**: Obsidian's public `requestUrl` API follows HTTP redirects transparently and does not expose `redirect: 'manual'` or streaming wire-byte abort. See the [GitHub Pages release beacon guide](guides/GITHUB_PAGES_RELEASE_BEACON.md) for the exact security boundaries and template.

## Local filesystem scope and read-only source notes

- **Source notes are strictly read-only**: Baukasten Press never edits, renames, moves, or deletes vault notes or files in non-plugin vault folders.
- **Local write scope**: Plugin writes are confined exclusively to `<configDir>/plugins/baukasten-press/` (where `<configDir>` defaults to `.obsidian`):
  - `data.json`: non-secret plugin settings and site profiles (no tokens).
  - `publication-index.json`: publication history, path mappings, and recovery metadata.
  - `publication-index.json.bak`: backup copy of the publication index.
- **Token storage**: Each profile's GitHub PAT is stored in Obsidian `SecretStorage` (API v1.11.4+), never in `data.json`, never logged, never shown after saving, and never copied on profile duplication. Note that Obsidian `SecretStorage` uses named vault secrets, so other installed plugins may access them by name.

## Media privacy stripping

Before uploading JPEG or PNG images, Baukasten Press strips binary metadata (`src/domain/png-chunks.ts`, `src/application/media-pipeline.ts`):

- **JPEG**: strips EXIF, GPS, and XMP (`APP1`), non-ICC `APP2`, IPTC/Photoshop and other metadata segments (`APP3`–`APP13`, `APP15`), and comments (`COM`).
- **PNG**: strips `tEXt`, `iTXt`, `zTXt`, `tIME`, `eXIf`, and `dSIG` chunks.
- **Orientation & re-encoding behavior**:
  - Standard-orientation images (`EXIF orientation === 1`) are stripped losslessly without re-encoding pixels, retaining ICC color profiles.
  - Rotated images (`EXIF orientation !== 1`) are rotated upright via Canvas and re-encoded to sRGB (JPEG quality `0.85`; original ICC color profile is not retained, with an explicit `SRGB_ICC_NOT_RETAINED` pre-flight advisory).

Stripping binary metadata does not hide visible details in the image itself, nor does it redact filenames, alt text, or link text. Review every image and filename before confirming publication.

## Local pre-publication content checks and visibility awareness

Before the first remote write (across single-note, batch, existing-PR update, and retry workflows), Baukasten Press runs a deterministic local check over the final outbound Markdown body, frontmatter, filenames, and image alt text:

- **Hard-blocked**: clearly recognizable credentials and private key material (such as GitHub tokens, PEM/OpenSSH/PGP private key headers, and common cloud/API key formats). Matched credential values are never displayed in warnings, error summaries, logs, or the local publication index.
- **Explicit review required**: local absolute paths, private network addresses, email addresses, password-like assignments, and `draft: true` / `publish: false` / `private: true` frontmatter flags. Each flagged item requires explicit, un-prechecked confirmation before publishing.
- **Destination visibility awareness**: Baukasten Press reads repository visibility (`public`, `private`, `internal`, or `unavailable`) from GitHub and displays the owner, repository, branch, content path, and visibility during confirmation. Unknown or unreadable visibility is never misrepresented as private. On public repositories, confirmation warns that creating or updating a pull request exposes the branch and its content immediately.

**Limitation**: Automated rule-based checks cannot guarantee discovering all private, sensitive, or unintended content (for example, bespoke secrets, obfuscated text, or sensitive details inside images). Always inspect the full preview and diff manually before confirming publication.

## Clearing tokens, revocation, and uninstall

1. **Clear stored tokens**: In **Settings → Baukasten Press**, run **Clear stored token** for each site profile before removing the plugin.
2. **Revoke on GitHub**: Separately revoke each token in GitHub under **Settings → Developer settings → Personal access tokens → Fine-grained tokens**. Deleting plugin files alone does not revoke access on GitHub.
3. **Uninstall**: Disable and uninstall Baukasten Press under **Settings → Community plugins**. Inspect `<configDir>/plugins/baukasten-press/` and any manual backups for remaining `data.json`, `publication-index.json`, and `publication-index.json.bak` files. Keep recovery data until any pending operation is reconciled against GitHub.
4. **What remains**: Uninstalling leaves your source notes, GitHub commits, pull requests, and published copies intact.

For vulnerability reporting and release verification, see [SECURITY.md](../SECURITY.md). For platform status and limitations, see [STATUS.md](STATUS.md).
