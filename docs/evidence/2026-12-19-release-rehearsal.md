# 2026-12-19 - No-publish candidate rehearsal

Status: **rehearsal only**. No tag, release workflow dispatch or `npm publish` was run, and
no registry bytes changed. `0.3.0` was already published by the earlier release; this is the
release preparation job of `.github/workflows/release.yml` reproduced locally for the branch.

## Candidate

| Field         | Value                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------- |
| Package       | `@anvil-workflows/cli`                                                                               |
| Version       | `0.3.0` (the branch-manifest rule; `resolve-release-ref.mjs` reports `rehearsal=1` for a branch ref) |
| Source commit | `2629247409384a380b40162c8fda940a06b6cd6d`                                                           |
| Tarball       | `anvil-workflows-cli-0.3.0.tgz`                                                                      |
| SHA-256       | `11f182ad8f0e327c444d96015c7ce3dbcd9c4d5c6e5f82fffd86e2d334ffbd61`                                   |
| Size          | 431.6 kB packed, 1.8 MB unpacked                                                                     |
| Entries       | `package/`, `package/LICENSE`, `package/README.md`, `package/dist/cli.js`, `package/package.json`    |
| Environment   | WSL Ubuntu, Git 2.43.0, Node 24.13.0                                                                 |

## Checks performed

- **Full suite at the source commit**, after `npm run build`: 3,483 tests, 3,460 passed,
  **0 failed**, 23 skipped.
- The tarball allowlist was enforced, not printed: no entry outside the four files above.
- `resolve-release-ref.mjs` with `GITHUB_REF=refs/heads/fix/review-d58ea07` reported
  `version=0.3.0` and `rehearsal=1`.
- Installed with `--ignore-scripts` into a fresh consumer project:
  - `version --json` reports `0.3.0` on Node 24.13.0.
  - `doctor --json` succeeds.
  - The MCP handshake validates: protocol `2025-06-18`, 3 tools.
- The identity gate on the packed manifest reports
  `release identity: @anvil-workflows/cli@0.3.0 (rehearsal; no tag)`.
- The allowlisted bin (`package/dist/cli.js`) is present, and `sha256sum --check` still
  matches after the installed smoke tests.
- The installed `dashboard --help` states the Office launch availability (Linux today;
  macOS and Windows refuse with the reason).
- The installed `dashboard --repo <checkout> --port 0` served the page (200) and
  `/api/snapshot` (200).

## What this does not establish

- **CI at this exact head.** No workflow ran for the branch, so the tarball is not matched
  to a CI result. Pushing the branch and opening a pull request, or dispatching
  `release.yml` as a rehearsal, would produce that.
- **A new publication.** `0.3.0` is already on npm; publishing again or a later version is
  a separate maintainer decision.
- **Model-backed dispatch acceptance.** Recorded separately in
  [2026-12-19-dispatch-smoke-linux.md](./2026-12-19-dispatch-smoke-linux.md).
