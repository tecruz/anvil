# 2026-12-18 — 0.3.0 release preparation (no publish)

Status: **prepared only**. No `npm publish`, tag or release workflow dispatch was run.
This document records a local candidate rehearsal; publication needs the maintainer's
explicit, separate approval for this exact version and source.

## Candidate

| Field                 | Value                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Package               | `@anvil-workflows/cli`                                                                                                   |
| Version               | `0.3.0` (from `packages/cli/package.json`; rehearsal, no `v*` tag)                                                       |
| Source                | the working tree at `d58ea07abb02719d3fdebe168336b0702c599a74` plus the uncommitted 0.3.0 changes; no commit was created |
| Implementation digest | `1f0bc4eed027d66d593c42a4895af37c77615cef72a51481d484508499966324` (from the eval run record)                            |
| Harness digest        | `532893050fc7fec8d7dd935dbb37b765650c0efd0e41404e46d576d33912e0ea`                                                       |
| Bundle digest         | `71b9910c875bee6feaa250c6086977981b8e729c59ff4be920deb41f15378923`                                                       |
| Eval run              | `a2ef261a-79d2-4f19-93ec-a9ff0910bbec` (hermetic, `fake-agent`)                                                          |
| Tarball               | `anvil-workflows-cli-0.3.0.tgz`                                                                                          |
| SHA-256               | `2e3286c3c67146fb5dbad713452256e96e3e72d2c3e5c2104ecf2dc72985483c`                                                       |
| Tarball size          | 429,143 bytes (npm shasum `ae794be7bdb28aa6f4665284af7e147c1e923977`)                                                    |

The implementation digest is the exact content identity: `hashImplementation` covers the
root and every workspace manifest plus every package source file. Because the candidate is
not committed, the `Source commit:` line in the tarball's release notes names the base
commit, not a commit that contains these changes. A review must use the implementation
digest for the tree, not the base commit alone.

The tarball was built **once** from the candidate build (esbuild bundle 1,709.1 kB) and was
not rebuilt after its smoke test. Its four entries are exactly `package/LICENSE`,
`package/README.md`, `package/package.json` and `package/dist/cli.js`.

## Checks performed

- `npm run eval -- --fake-agent`: 4 scenarios × 2 variants, 8/8 agent runs verified, no run
  errors. `npm run eval:check` then passed every scenario against the committed baseline.
- `npm run check` on the candidate, two attempts. Both ran all 3,444 tests and ended with
  53 skipped and only timeout-shaped failures, each passing when rerun alone:
  - Attempt 1: 3,388 passed, **3 failed** (`setup-pinned-skill` grant v2, `read-boundary` filter
    name with `=`, `pr` uncommitted-worktree refusal; rerun alone: 28.6 s, 0.7 s, 1.1 s).
  - Attempt 2: 3,390 passed, **1 failed** (`crew-launch` absolute runner path; rerun alone:
    5.3 s).
    Every failure reported a multi-hour duration or a Git child killed by a timeout, which is
    the machine being suspended between turns, not a code path. **No fully green full-suite
  run exists for this exact tree yet**, so a release review still needs one.
- The packed `package/dist/cli.js` hashes to
  `71b9910c875bee6feaa250c6086977981b8e729c59ff4be920deb41f15378923`, the same as the
  current `packages/cli/dist/cli.js` and the eval run's `bundleDigest`: the rebuild after
  the gate is byte-identical, so the rehearsed tarball is the exact candidate bundle.
- `npm run check:docs`: 77 documents, 357 links, 336 command mentions, 100 script mentions,
  152 flags, and every install pin at `0.3.0`.
- `node scripts/resolve-release-ref.mjs` with `GITHUB_REF=refs/heads/main` reported
  `version=0.3.0` and `rehearsal=1`.
- `scripts/verify-release-identity.mjs` on the packed manifest reported
  `release identity: @anvil-workflows/cli@0.3.0 (rehearsal; no tag)`.
- `scripts/verify-release-artifact.mjs` reported
  `verified @anvil-workflows/cli@0.3.0 (2e3286c3c671) in dist\anvil-workflows-cli-0.3.0.tgz`.
- The tarball was installed with `npm install --no-save --ignore-scripts` into a fresh
  consumer project. The installed binary reported `version 0.3.0` (Node 24.13.0),
  `doctor` returned `ok=true`, and the MCP handshake validated as protocol `2025-06-18`
  with 3 tools.
- The installed dashboard (`anvil dashboard --repo <checkout> --port 0`) served the
  one-time URL (cookie exchange 200), the page (200, task map present) and
  `/api/snapshot` (200, 314,966 bytes).

## What remains for publication

- Commit the candidate on a branch, open a pull request and get green CI for that exact
  head. The local evidence above is not CI, and the full suite has not yet completed
  green in one run on this machine.
- The maintainer's explicit approval for version `0.3.0` and that source commit.
- A `v0.3.0` tag and a release run that publishes the same tarball bytes.
- Re-check `@anvil-workflows` scope control immediately before publishing.
