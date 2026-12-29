# Security Policy

Baukasten Press is a small, spare-time open-source Obsidian plugin. Security reports are handled on a best-effort basis with no SLA and no bug bounty program.

## Supported versions

Only the latest release on `main` receives security fixes. Older versions are not maintained.

| Version | Supported |
| --- | --- |
| `0.3.2` (latest / `main`) | Yes |
| `< 0.3.2` | No — upgrade to the latest release |

## Reporting a vulnerability

Report vulnerabilities privately through GitHub:

1. Go to **Security → Report a vulnerability** on this repository ([open a private security advisory](https://github.com/HoraceCh/Baukasten-Press/security/advisories/new)).
2. Include the plugin version, Obsidian desktop version, OS, reproduction steps, and security impact. Do not include personal access tokens, vault contents, or private local paths.

If private vulnerability reporting is unavailable to you, open a detail-free GitHub issue asking for a private contact channel. Do not post exploit details, credentials, or sensitive data in a public issue.

## Security scope and boundaries

Baukasten Press is designed around narrow permissions and explicit user confirmation:

- **Per-profile credential isolation**: Each site profile stores its GitHub fine-grained Personal Access Token (`github_pat_...`) under its own vault secret key in Obsidian `SecretStorage` (API v1.11.4+). Tokens are never written to `data.json`, never logged, never shown again after saving, and never copied when duplicating a profile. Note that Obsidian `SecretStorage` uses named vault secrets, so other installed plugins in the same vault may access them by name.
- **Forbidden OAuth scope rejection**: Token validation rejects control characters, whitespace, and `Bearer` prefixes. GitHub API responses that report forbidden OAuth scopes (`workflow`, `delete_repo`, `site_admin`, or any `admin:*` scope) fail closed.
- **Protected target-path blocking**: Repository target paths containing `.git` or `.github` segments, percent-encoded path traversal sequences, or non-NFC paths are rejected (`src/contracts/v422-security.ts`). Batch targets additionally reject dot-prefixed path segments.
- **Read-only source isolation**: Source notes and non-plugin vault folders are strictly read-only inputs. Local plugin writes are confined to `<configDir>/plugins/baukasten-press/` (`data.json`, `publication-index.json`, and `publication-index.json.bak`).
- **Image metadata stripping**: JPEG and PNG images pass through strict binary parsers (`src/domain/png-chunks.ts`) that strip JPEG EXIF/GPS/XMP (APP1), non-ICC APP2, APP3–APP13 (including IPTC), APP15, and COM segments, as well as PNG `tEXt`, `iTXt`, `zTXt`, `tIME`, `eXIf`, and `dSIG` chunks. In `src/application/media-pipeline.ts`, standard-orientation images (`EXIF orientation === 1`) are stripped losslessly without re-encoding pixels (retaining ICC color profiles); rotated images (`EXIF orientation !== 1`) are rotated upright via Canvas and re-encoded to sRGB (JPEG quality `0.85`; original ICC color profile is not retained, with an explicit `SRGB_ICC_NOT_RETAINED` pre-flight advisory). Visible image content, filenames, alt text, and link text are not redacted automatically.
- **Single-use confirmation and drift checks**: Every remote write requires a single-use confirmation session (`ConfirmationSessionRegistry`) pinned to the reviewed profile, destination, snapshot hash, artifact pins, and delete pins. Pre-submit drift checks abort before writing if inputs or remote targets change.
- **Strict outbound endpoints**: GitHub API calls are restricted strictly to `https://api.github.com` (`src/contracts/github-http-transport-core.ts`). The optional GitHub Pages release beacon is unauthenticated, `GET`-only, size-capped at 16 KiB, and opt-in; see [docs/PRIVACY.md](docs/PRIVACY.md) and [docs/guides/GITHUB_PAGES_RELEASE_BEACON.md](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md).

Out of scope for plugin vulnerabilities: a compromised host OS or Obsidian installation, malicious third-party plugins reading named `SecretStorage` entries, overly broad repository permissions granted manually on GitHub, and private data that a user intentionally approves in the confirmation preview.

## Verifying releases

Release artifacts (`main.js`, `manifest.json`, and `styles.css`) are built by [`.github/workflows/release.yml`](.github/workflows/release.yml) from a bare semver tag (for example `0.3.2`) and attested with GitHub Artifact Attestations.

### Verify GitHub Artifact Attestations

With the [GitHub CLI (`gh`)](https://cli.github.com/), verify each downloaded asset against the repository, workflow, and bare tag (replace `0.3.2` with the release tag you downloaded):

```sh
for file in main.js manifest.json styles.css; do
  gh attestation verify "$file" \
    --repo HoraceCh/Baukasten-Press \
    --signer-workflow HoraceCh/Baukasten-Press/.github/workflows/release.yml \
    --source-ref refs/tags/0.3.2
done
```

On Windows PowerShell:

```powershell
foreach ($file in 'main.js', 'manifest.json', 'styles.css') {
  gh attestation verify $file `
    --repo HoraceCh/Baukasten-Press `
    --signer-workflow HoraceCh/Baukasten-Press/.github/workflows/release.yml `
    --source-ref refs/tags/0.3.2
}
```

### Verify SHA-256 checksums

Compare the SHA-256 digest of each downloaded file against the checksums published in the matching GitHub Release notes:

```sh
# Save the three lines from the release notes to SHA256SUMS, then run:
sha256sum --strict --check SHA256SUMS
```

On Windows PowerShell:

```powershell
Get-FileHash -Algorithm SHA256 main.js, manifest.json, styles.css
```

See also [docs/PRIVACY.md](docs/PRIVACY.md) and [docs/STATUS.md](docs/STATUS.md).
