# 2026-12-18 — 0.3.0 publication record

Status: **published**. `@anvil-workflows/cli@0.3.0` is on npm. This record follows the
[no-publish preparation rehearsal](./2026-12-18-release-preparation.md); where they differ,
this one describes what was actually published.

## Release identity

| Field            | Value                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| Package          | `@anvil-workflows/cli`                                                                                          |
| Version          | `0.3.0`                                                                                                         |
| Pull request     | [#217](https://github.com/tecruz/anvil/pull/217), squash-merged                                                 |
| Tested head      | `8090c8ee0efa18634b024b2a46ef173bfab52032`, tree `b593201210602f5363ba199ac4847b617dcd161f`                     |
| Squash merge     | `a2d8ce1eacd6fc463a7a665adff246fbf8eaeb85`, same tree `b5932012…161f` as the tested head                        |
| Tag              | `v0.3.0` (annotated, tag object `44716bfa72e6828890e25b697a78ff55e32412fa`, at `a2d8ce1`)                       |
| Release run      | [50295428701](https://github.com/tecruz/anvil/actions/runs/50295428701): preparation and publish both succeeded |
| npm shasum       | `30d53da8c03db0343f4a754d9e1e7790d9320334`                                                                      |
| npm integrity    | `sha512-/gDBi4WfInWpsaIfDEP+UeZ4UG2iQoOVRAIm0AXh4jj4kchaTcuwZUSf3x7ET22sLnNzCot5q3C+LI5KkY1/uA==`               |
| Tarball SHA-256  | `1403e5b7fbefd9fc159ac9c575a584c8e8893052ca0595dcc2b5ad784a8d4687`                                              |
| Bundled CLI file | `dist/cli.js`, SHA-256 `71b9910c875bee6feaa250c6086977981b8e729c59ff4be920deb41f15378923`                       |

## How it was published

Pushing the tag triggered `.github/workflows/release.yml`. The preparation job checked out the
tag, ran the full `check`, packed the distribution tarball once, verified its allowlist,
identity and checksum, installed and smoke-tested it (version, JSON doctor, MCP handshake)
and retained it. The publish job downloaded that exact artifact, re-verified its checksum
against the recorded value, and ran `npm publish <tarball> --provenance --access public`. No
build ran in the publish job, so the published bytes are the tested ones.

## Post-publication verification

Run locally on 2026-12-18 against the registry:

- The publish log already reported `+ @anvil-workflows/cli@0.3.0`; the public packument
  caught up a few minutes later and now lists `0.3.0` with `latest` pointing at it.
- Downloaded `https://registry.npmjs.org/@anvil-workflows/cli/-/cli-0.3.0.tgz`: its SHA-1
  and SHA-512 match the registry metadata above.
- The bundled `dist/cli.js` hashes to `71b9910c…8923`, the same value as the tested candidate
  bundle, so the published executable is the one that was verified.

## Note on the local rehearsal

The rehearsal tarball in the preparation record (npm shasum
`ae794be7bdb28aa6f4665284af7e147c1e923977`, SHA-256 `2e3286c3…483c`) is not byte-identical to
the published tarball: the CI pack ran in a fresh checkout. The executable payload is identical
(same `dist/cli.js` hash), and the release workflow tested the exact bytes it published.

## What remains

No GitHub Release object was created; the draft release notes are retained with the run's
artifact. Further product work (broadening the Office, real-agent measurement) is tracked
separately and is not part of this release.
