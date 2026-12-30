# Contributing to Baukasten Press

**English** · [简体中文](CONTRIBUTING.zh-CN.md)

## Branching model, naming, and release-tag policy

### 1. Branching model (GitHub Flow)
- This repository uses a single long-lived branch, **`main`**. Direct pushes, force-pushes, and branch deletion on `main` are blocked for everyone (including local AI agents running under maintainer credentials).
- All changes must go through a short-lived branch and a Pull Request targeting `main` that satisfies:
  - **Squash merge only**, with automatic source-branch deletion after merge;
  - Passing the required CI check **`Unified validation`** (strictly up to date with `main`);
  - Resolution of all pull-request review threads.
- **Auto-merge** and **Update branch** are enabled on the repository. Repository administrators have a `pull_request`-only bypass escape hatch for rare emergencies (such as a GitHub Actions outage), while direct pushes to `main` remain blocked for everyone.

### 2. Short-lived branch naming
- Use `<type>/<short-desc>` or `<type>/<issue-id>-<short-desc>` (for example, `fix/bap-115-secret-scan`), all lowercase and hyphen-separated.
- The `branch-naming` GitHub Ruleset only allows creating branches with the following prefixes:
  - `feat/*` — new features
  - `fix/*` — bug fixes
  - `refactor/*` — code refactoring
  - `perf/*` — performance improvements
  - `docs/*` — documentation updates
  - `test/*` — tests
  - `chore/*` — tooling, configuration, and maintenance
  - `exp/*` — experimental branches (**never merged into `main`**)
  - `dependabot/**`, `renovate/**` — automated dependency update branches
- **Known enforcement boundaries**: GitHub Rulesets use `fnmatch` patterns, which enforce the allowed prefixes server-side but cannot enforce lowercase/hyphen formatting or block pull requests opened from `exp/*`. Those conventions are enforced during local development and PR review.

### 3. Release-tag protection (Obsidian community plugin semver)
- Release tags use bare semantic version numbers without a `v` prefix (for example, `0.3.2`) and are governed by two separate tag rulesets matching `refs/tags/[0-9]*.[0-9]*.[0-9]*`:
  - **`restrict-release-tag-creation`**: only repository administrators may create release tags.
  - **`protect-release-tags-immutable`**: once created, release tags are **permanently immutable** — nobody can update, force-push, or delete them — preserving release integrity and GitHub Artifact Attestations.
- After pushing a release tag, manually run the **Prepare draft release** workflow in GitHub Actions to build and attest the release artifacts, verify the checksums, and publish the draft release.
