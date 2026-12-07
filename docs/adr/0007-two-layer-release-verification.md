# 0007: Two-layer release verification

- Status: Accepted
- Date: 2026-12-06
- Deciders: Project Owner, press_system_architect, publication_contract_guardian
- Supersedes: none
- Superseded by: none

## Context

Publishing controlled public copies to a Git-backed static hosting pipeline (such as GitHub Pages) requires verifying that the exact committed release actually became live before recording immutable `PublishedRecord` evidence (`ADR-0003`). Checking only Git push acceptance cannot detect failed builds, overlapping deployment races, CDN propagation lag, or out-of-sync served artifacts, while coupling verification to a specific static-site generator's HTML structure would break whenever site templates or SSGs evolve.

## Decision

Adopt an SSG-independent two-layer release verification protocol, empirically validated by `PoC 3` (`3/3 PASS` on `2026-12-06` against `HoraceCh/baukasten-press-poc-sandbox`):

- **Layer A (Control Plane)**: Query the GitHub Deployments API (`environment=github-pages`) and require `isLatestForEnvironment`, `state === "success"`, exact matching `commitSha`, and `environment_url` prefix matching `siteBaseUrl`. Any older deployment overtaken by a newer environment deployment rejects fail-closed as `SUPERSEDED_BEFORE_VERIFY`.
- **Layer B (Data Plane)**: A post-build CI step injects a minimal Release Beacon resolved via `new URL(beaconRelativePath, siteBaseUrl)` (`__baukasten/release.json` for GitHub Actions `upload-pages-artifact`/`deploy-pages`, or `baukasten/release.json` for legacy Jekyll branch deploys), fetched with `Cache-Control: no-cache` and a query/request nonce (empirically converged in `753–983 ms` on GitHub Pages CDN). Any digest, tree SHA, or `releaseId` mismatch fails closed as `VERIFICATION_MISMATCH` with zero `PublishedRecord` emitted.
- **Least-privilege token boundary (`PoC 3` finding)**: Plugin/runtime GitHub tokens must **not** mutate `.github/workflows/*.yml` or request `workflow` scope (`POST /git/trees` rejects workflow edits with `404` under `repo`-only scope). Repository workflow files must be bootstrapped out-of-band by repository owners.

## Boundaries and invariants

- No `PublishedRecord` (`ADR-0003`) may be emitted unless both Layer A control-plane checks and Layer B data-plane Release Beacon checks pass for the exact commit and release digest.
- Beacon URL construction uses `new URL(beaconRelativePath, siteBaseUrl)` and requires `environment_url` prefix matching `siteBaseUrl` to handle subpath and custom-domain deployments safely.
- Superseded deployments (`SUPERSEDED_BEFORE_VERIFY`) and beacon mismatches (`VERIFICATION_MISMATCH`) never fabricate or backfill success records.
- Runtime plugin credentials never hold `workflow` scope and never write `.github/workflows/*.yml`.

## Alternatives considered

- Treating a successful Git commit or PR merge as live publication was rejected because CI build failures and deployment supersession would falsely mark unpublished content as published.
- Scraping rendered HTML pages or SSG-specific manifest formats was rejected because site generator upgrades or theme edits would break verification.
- Having the plugin auto-install or update GitHub Actions workflows via the Git Data API was rejected because it requires elevated `workflow` scope and fails least-privilege isolation.

## Consequences

Release verification stays independent of Astro, Jekyll, or other SSG internals, catches overlapping deployment races and stale CDN responses before recording success, and keeps runtime GitHub token permissions strictly narrowed.

## Follow-ups

Document out-of-band repository-owner workflow bootstrap templates and incorporate Layer A / Layer B verification DTOs when the GitHub Pages publish adapter contract is formally authored.
