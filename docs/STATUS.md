# Status and Support Matrix

Snapshot as of release **`0.3.2`** (`2026-12-29`).

## At-a-glance status

| Surface | Status | Details |
| --- | --- | --- |
| **Windows Desktop** | Verified | Verified on Obsidian `1.16.2` (installer `1.15.1`) across BRAT install, clean formal `0.3.2` install, Direct / PR / Batch publish, conflict and migration guards, lossless EXIF/privacy-chunk stripping, pending-operation reconciliation, Light and Dark layouts at `570px` width, rollback `0.3.2 → 0.3.1` and upgrade `0.3.1 → 0.3.2`, token clearing, and uninstall. |
| **macOS Desktop** | Unverified | Minimum Obsidian version is `1.11.5`. No end-to-end desktop runtime verification has been performed on macOS. |
| **Linux Desktop** | Unverified | Automated validation and build run on `ubuntu-24.04` in CI, but the Obsidian desktop plugin runtime has not been manually verified on Linux. |
| **Obsidian Mobile** | Unsupported | Declared `isDesktopOnly: true` in `manifest.json`. |
| **CI & Provenance** | Active | `PR validation` ([`pr-validation.yml`](../.github/workflows/pr-validation.yml)) and manually dispatched `Prepare draft release` ([`release.yml`](../.github/workflows/release.yml)) run on `ubuntu-24.04` with pinned Node `24.14.1` and npm `11.19.1`. Release assets (`main.js`, `manifest.json`, `styles.css`) carry SLSA v1 GitHub Artifact Attestations; `main.js` builds byte-for-byte reproducibly from clean LF checkouts. |

## Verified scope (`0.3.2` on Windows Desktop)

- BRAT installation and clean formal `0.3.2` installation in an isolated test vault.
- Single-note Direct publish, Pull Request publish, and Batch publish workflows.
- Duplicate-slug conflict guards, media path collision checks, and settings/path migration guards.
- Lossless JPEG/PNG EXIF and privacy-chunk stripping prior to upload.
- Pending-operation reconciliation after simulated interruption or disconnect without silent retries.
- Light and Dark theme rendering at `570px` narrow pane width.
- Rollback (`0.3.2 → 0.3.1`) and upgrade (`0.3.1 → 0.3.2`) compatibility (identical data schemas).
- Per-profile **Clear stored token** and plugin uninstall checks.

## Not verified / Out of scope

- **macOS and Linux desktop runtimes**: Community reports are welcome, but compatibility outside Windows Desktop is currently unverified.
- **Concurrent multi-machine vault sync**: Use one machine per publication index. Concurrent sync or simultaneous editing of `data.json`, `publication-index.json`, or `publication-index.json.bak` across machines is not supported.
- **Non-Astro site generators**: Content path derivation and frontmatter handling target GitHub-hosted Astro repositories only.
- **Automatic live-site deployment promises**: A successful commit or pull request confirms GitHub repository state only. Confirming a live deployment requires configuring the optional out-of-band [GitHub Pages release beacon](guides/GITHUB_PAGES_RELEASE_BEACON.md).
- **Obsidian Mobile**: iOS and Android are unsupported (`isDesktopOnly: true`).

## Related documents

- [README](../README.md) — installation, workflow, token permissions, and recovery.
- [SECURITY.md](../SECURITY.md) — vulnerability reporting, security scope, and attestation verification.
- [PRIVACY.md](PRIVACY.md) — telemetry, network requests, local write scope, and metadata stripping.
- [LAUNCH_2.md](LAUNCH_2.md) — `0.3.2` release record, audit disposition, and rollback procedure.
