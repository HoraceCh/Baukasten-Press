# GitHub Pages release beacon setup (out-of-band guide)

Baukasten Press verifies live GitHub Pages deployments on demand without expanding plugin permissions.

- Baukasten Press **never creates, reads, or modifies `.github/workflows/*.yml`**.
- Baukasten Press **never requests the `workflow` OAuth scope** and **never requests `Actions: Read` or `Pages: Write`**.
- All GitHub observation calls are manual single-shot requests against `https://api.github.com` only.

## Minimal fine-grained PAT permissions (optional)

Your existing publishing token works without these permissions. To enable the optional **Delivery & live truth** checks, grant only the read-only permissions below on the target repository:

| Permission | Access | Purpose |
| --- | --- | --- |
| `Checks` | Read | Reads `/commits/{sha}/check-runs` |
| `Commit statuses` | Read | Reads `/commits/{sha}/status` |
| `Deployments` | Read | Reads `/deployments` and `/deployments/{id}/statuses` |

Do **not** grant `Actions: Read`, `workflow`, `Pages: Write`, `delete_repo`, `site_admin`, or any `admin:*` scope.

## Public beacon warning

> **Warning:** `release.json` is served publicly on your website. Never include secrets, tokens, environment variable dumps, private vault paths, source note contents, or commit messages.

## Exact JSON schema (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "commitSha": "0123456789abcdef0123456789abcdef01234567",
  "treeSha": "fedcba9876543210fedcba9876543210fedcba98",
  "releaseId": "123456789-1",
  "builtAt": "2026-12-25T08:00:00.000Z"
}
```

- `schemaVersion`: required integer literal `1`.
- `commitSha`: required 40-character lowercase hexadecimal Git commit SHA-1.
- `treeSha`: optional 40-character lowercase hexadecimal Git tree SHA-1 (enables tree verification against GitHub).
- `releaseId`: optional identifier matching `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`.
- `builtAt`: optional strict UTC ISO-8601 timestamp with milliseconds (`.sssZ`).
- Unknown extra keys are rejected by the plugin parser.

### Beacon path choices

- Default: `__baukasten/release.json` (served at `<siteOrigin><siteBase>/__baukasten/release.json`).
- Legacy Jekyll branch deploys: `baukasten/release.json` (use when your host ignores underscore-prefixed directories unless listed in `_config.yml`).

## Copy-paste GitHub Actions workflow template

Save this workflow manually in your **site repository** (for example, `.github/workflows/pages-deploy.yml`) after adjusting `branches`, the build step, and the artifact directory (`dist`) to match your Astro site. Never use `pull_request_target` on deployment workflows.

```yaml
name: Deploy Astro site to GitHub Pages

on:
  push:
    branches: ["main"]
  workflow_dispatch:

permissions: {}

concurrency:
  group: "pages"
  cancel-in-progress: false

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pages: write
      id-token: write
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - name: Checkout repository
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false

      - name: Configure GitHub Pages
        uses: actions/configure-pages@983d7736d9b0ae728b81ab479565c72886d7745b # v5.0.0

      - name: Build site
        run: npm ci && npm run build

      - name: Write public release beacon
        env:
          GITHUB_SHA: ${{ github.sha }}
          GITHUB_RUN_ID: ${{ github.run_id }}
          GITHUB_RUN_ATTEMPT: ${{ github.run_attempt }}
          BEACON_OUTPUT_PATH: dist/__baukasten/release.json
        run: |
          TREE_SHA="$(git rev-parse "${GITHUB_SHA}^{tree}")"
          RELEASE_ID="${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
          BUILT_AT="$(node -e "console.log(new Date().toISOString())")"
          TREE_SHA="$TREE_SHA" RELEASE_ID="$RELEASE_ID" BUILT_AT="$BUILT_AT" node -e '
            const fs = require("node:fs");
            const path = require("node:path");
            const outPath = process.env.BEACON_OUTPUT_PATH;
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            const payload = {
              schemaVersion: 1,
              commitSha: process.env.GITHUB_SHA,
              treeSha: process.env.TREE_SHA,
              releaseId: process.env.RELEASE_ID,
              builtAt: process.env.BUILT_AT,
            };
            fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
          '

      - name: Upload Pages artifact
        uses: actions/upload-pages-artifact@56afc609e74202658d3ffba0e8f6dda462b719fa # v3.0.1
        with:
          path: dist

      - name: Deploy to GitHub Pages
        id: deployment
        uses: actions/deploy-pages@d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e # v4.0.5
```

### Security properties of this template

1. Top-level `permissions: {}` enforces deny-by-default token permissions.
2. Job-level `permissions` grants only `contents: read`, `pages: write`, and `id-token: write`.
3. `on:` allows only `push` (target branch) and `workflow_dispatch` — never `pull_request_target`.
4. `concurrency` prevents out-of-order deploys without cancelling an active Pages publish.
5. `actions/checkout` disables `persist-credentials: false`.
6. Every `uses:` action is pinned to a full 40-character immutable commit SHA.
7. Trusted GitHub values (`github.sha`, `github.run_id`, `github.run_attempt`) are passed via `env:` and double-quoted (`"$VAR"`) inside `run:` with zero untrusted `${{ github.event.* }}` or `${{ github.head_ref }}` interpolation.
8. `builtAt` is emitted in strict `.sssZ` UTC format via `new Date().toISOString()`.
9. For legacy Jekyll branch deploys where underscore-prefixed directories are skipped, set `BEACON_OUTPUT_PATH: dist/baukasten/release.json` and select `baukasten/release.json` in Baukasten Press settings.
10. **Obsidian `requestUrl` platform boundary:** Obsidian's public `requestUrl` API does not expose `redirect: 'manual'` or streaming wire-byte abort; Baukasten Press mitigates this by sending `GET`-only requests with zero auth/cookie headers, enforcing `Content-Type: application/json`, checking `Content-Length` and UTF-8 byte length `<= 16,384` bytes before parsing, validating a closed `schemaVersion: 1` schema, pinning exact commit/tree SHAs, and failing closed on any `3xx` status or mismatched `finalUrl` when exposed by the host runtime.
