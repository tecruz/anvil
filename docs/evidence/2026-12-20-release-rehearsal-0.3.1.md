# 2026-12-20 - No-publish 0.3.1 candidate rehearsal

Status: **rehearsal only, working tree**. No tag, release workflow dispatch or `npm publish`
was run, and no registry bytes changed. `0.3.0` remains the last published version.

This record is deliberately separate from the
[2026-12-19 rehearsal](./2026-12-19-release-rehearsal.md), which measured `0.3.0` at
`2629247` and cannot substantiate a `0.3.1` candidate.

## Candidate

| Field       | Value                                                                            |
| ----------- | -------------------------------------------------------------------------------- |
| Package     | `@anvil-workflows/cli`                                                           |
| Version     | `0.3.1`                                                                          |
| Source      | the review-fix working tree on top of `353dd23b02554c07dd687fbce2a5e1cfc8a8fe9d` |
| Tarball     | `anvil-workflows-cli-0.3.1.tgz`                                                  |
| SHA-256     | `b01b3350be31bdfe98cb26893bd92407d6c2c1c38395d32ce0929a947dbdeb94`               |
| Size        | 435.4 kB packed (435,367 bytes), 1.8 MB unpacked                                 |
| Entries     | `package/package.json`, `package/dist/cli.js`                                    |
| Environment | Linux 6.12 x86_64 container, Git 2.47.3, Node 24.24.0                            |

## Checks performed

- **Full suite on this tree**, after `npm run build`: 3,563 tests, 3,540 passed,
  **0 failed**, 23 skipped (the pre-existing opt-in skips, including the real dispatch
  smoke).
- `npm run lint`, `npm run typecheck`, `npm run check:generated`, `npm run check:docs`,
  `npm run check:coverage` and `npm run eval:check` pass; the hermetic eval summary was
  regenerated from this tree (its `run.json` names `353dd23` because the fixes are
  uncommitted).
- The tarball allowlist was observed, not assumed: only the manifest and the built CLI
  entry are packed.
- Installed with `--ignore-scripts` into a fresh consumer project:
  - `anvil version --json` reports `0.3.1` on Node 24.24.0.
  - `anvil doctor --json` succeeds in a fresh Git repository (score 55, grade C).
  - `anvil dashboard --help` describes the Office launch availability.
- `sha256sum` of the packed tarball still matches the recorded hash.

## What this does not establish

- **An exact-head record.** The fixes are uncommitted, so there is no commit that names
  these bytes. This record must be reissued at the final commit before any release
  review: the tarball hash is only meaningful together with the source SHA.
- **CI at this head.** The GitHub CI evidence belongs to the earlier reviewed SHA; a new
  run is required for the final commit.
- **A new publication.** A version bump and publication are a separate maintainer
  decision, not implied by this rehearsal.
- **Model-backed dispatch acceptance.** Recorded separately in
  [2026-12-19-dispatch-smoke-linux.md](./2026-12-19-dispatch-smoke-linux.md).
