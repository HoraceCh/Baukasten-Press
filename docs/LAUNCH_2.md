# Launch 2 release record

Base f6c9367b388f03c8122dae2ed097d78169897517, latest published beta 0.3.1. Target 0.3.2 is a patch with no settings or index schema change.

## Audit disposition

The [submission guide](https://docs.obsidian.md/plugins/releasing/submit-plugin), [requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins), [developer policies](https://docs.obsidian.md/community-directory/developer-policies), [guidelines](https://docs.obsidian.md/plugins/releasing/guidelines) and [sample workflow](https://github.com/obsidianmd/obsidian-sample-plugin/blob/master/.github/workflows/release.yml) have different authority. Project gates below are local decisions.

| Finding and baseline | Authority | Minimal change and verification | Disposition |
| --- | --- | --- | --- |
| F-01 npm rejected other patch versions | Required build verification, pin strategy local | Warn in devEngines, enforce pins in validate. Test stock build and pinned validation | Fixed locally |
| F-02 all releases are prereleases | Required for listing | Verify matching public stable tag and assets after separate authorization | Open for BAP-120 |
| F-03 missing MIT texts | Mandatory license terms | Group identical license texts, embed in bundle, compare production inputs with notices | Fixed |
| F-04 no automated draft or provenance | Project requirement, official recommendation | Manually dispatch tagged workflow, validate in PR, attest files, draft only | Implemented, live run deferred |
| F-05 stale ready callback and batch modal | Lifecycle guideline | Per-load disposal guard and modal close. Check disable and re-enable | Fixed |
| F-06 nonexistent 0.1.0 | Version hygiene | Remove phantom entry, check current minimum against version map | Fixed |
| F-07 test-only EXIF tool | Dependency hygiene | Move to dev, confirm absent from production inputs | Fixed |
| F-08 missing account, platform, index and recovery guidance | Account/network disclosure required, usability recommended | Follow README from install to revoke and remove | Updated |
| F-09 local vault reference, blank repository summary | Optional metadata | Generalize package and link repository. Remote settings outside scope | Local fix |
| F-10 settings shortcut, minor capitalization, isolated modules | Optional polish | Keep guarded fallback and command path, avoid unrelated churn | Deferred |
| NEW-01 indirect eval and detached HTML decoder | Scanner risk | Use globalThis fallback and static entity lookup. Scan executable bundle and test Markdown | Fixed locally |
| NEW-02 mirror lock URLs | Supply chain recommendation | npm registry and two isolated npm ci builds | Fixed |
| NEW-03 notices outside allowlist | Required project path policy | Allow exact root file and run environment validation | Fixed |
| NEW-04 single-workflow policy | Required project delivery policy | Pin both workflows, permit only manual tagged release alongside PR. Test negative cases | Fixed |

## Rehearsal and later dispatch

1. In a clean source directory use Node 24.14.1 and npm 11.19.1. Run `npm ci`, `npm run build`, `node --test tests/release.test.mjs` and `node scripts/release.mjs 0.3.2`. Compare the three SHA-256 lines across clean directories. In an admitted checkout also run `mise exec -- npm run validate`. Preserve LF checkout for matching bytes.
2. For a dependency change, review the production esbuild input set and license texts in THIRD_PARTY_NOTICES.md. The build fails on drift. Review workflow changes together with their exact policy in validate-git-safety.mjs.
3. Only after separate approval and creation of a reviewed bare version tag, dispatch **Prepare draft release** on that tag using `gh workflow run release.yml --ref 0.3.2`. Neither push nor PR dispatches it. A branch, version mismatch, invalid artifact, failed check, existing release or failed attestation prevents the draft. No credentials from the publishing plugin are used.
4. Inspect the three downloadable assets, checksums in the draft body and GitHub attestations against the approved commit. If upload fails after draft creation, inspect any partial draft manually. Never overwrite it or automatically retry. Publishing and beta designation are separate decisions.

## Beta handoff and rollback

BAP-119 should record the reviewed SHA and three digests, install via BRAT into a fresh disposable vault, use only an isolated Astro fixture, and count successful writes, cancellations and duplicates. Exercise direct and PR flows, metadata, same-slug conflicts, media, expired permissions, offline recovery, narrow keyboard navigation, upgrade, uninstall and rollback. Never use personal destinations. A local install cannot demonstrate BRAT delivery.

To back out, disable the plugin, preserve settings and index backups, replace just the three files with the matching approved prior set and reload. Reconcile pending operations before any new writes. To reverse repository changes, use a reviewed follow-up PR. Disabling automation cannot retract a remote commit or release.
