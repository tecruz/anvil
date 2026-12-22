# Exact-candidate release evidence

This is a local checklist for a **separately approved** release review. It is not authorization to
push, tag, dispatch a workflow, or publish. The last published version is `0.3.0`; a later version
is not published until the maintainer explicitly approves that exact version and source commit.

A review may only use evidence produced from one exact local commit. Mixing evidence from an
earlier head makes a green result unusable, even when the later code differs by one line.

Records under `docs/evidence/` are dated rehearsals: each one names the candidate it
measured, and an older rehearsal never substantiates a later head. The 2026-12-19 record is
`0.3.0` at `2629247`; the 2026-12-20 record is the `0.3.1` working tree. A final candidate
needs its own record, with the source SHA and tarball hash from the same commit.

**The 2026-12-20 rehearsal is not sufficient for approval.** It was recorded from a working
tree rather than an exact committed source, and it does not demonstrate that every mandatory
release file was included in the packed artifact. Historical records are preserved as
history; none of them is evidence for a later candidate.

## Establishing the candidate

Start from a clean checkout of the exact commit, with no untracked or modified files, and
record `git rev-parse HEAD` before doing anything that writes.

The release workflow's own helpers are used consistently rather than reimplemented:

- `scripts/resolve-release-ref.mjs` turns `GITHUB_REF` into the claimed version and the
  rehearsal flag (`node scripts/resolve-release-ref.mjs`).
- `scripts/verify-release-identity.mjs` compares the packed manifest with the workspace
  manifest and the claimed tag (read `package/package.json` on stdin, with `TAG_VERSION`
  and `REHEARSAL` set as the workflow sets them).
- `scripts/check-mcp-handshake.ts` validates the installed artifact's actual
  `initialize`, `notifications/initialized` and `tools/list` exchange.

## Packaging the candidate (workflow-equivalent)

`packages/cli/package.json` declares only `dist/cli.js` in `files`. The release workflow
deliberately stages the root `LICENSE` and `README.md` beside the scoped manifest before
packing, so a direct workspace pack without staging is **not** the release artifact.

In an isolated candidate checkout or packaging staging area:

```bash
mkdir -p dist
cp LICENSE README.md packages/cli/
npm pack --workspace @anvil-workflows/cli --pack-destination dist
```

The staged layout is exactly the workflow's: `packages/cli/package.json` and
`packages/cli/dist/cli.js` are already there, plus the copied `README.md` and `LICENSE`.

Require exactly these four files, permitting the workflow's optional directory entry:

```text
package/package.json
package/dist/cli.js
package/README.md
package/LICENSE
```

Reject a tarball with any unexpected entry **and** one missing any required entry. The
existing `packages/cli/test/package.test.ts` exercises the same staged four-file artifact;
its assertions are not a substitute for recording the real candidate's tarball.

## What the candidate record must contain

- Full clean source SHA (and the branch or tag it came from).
- Manifest version, and the version the tag claims when there is one.
- Build and toolchain versions: Node, npm, Git and the OS.
- Exact tarball name and byte size.
- SHA-256 of the tarball.
- Exact-source CI run and job results, not the base branch's.
- Hermetic evaluation run id, implementation digest and archive path.
- Installed smoke results from that exact tarball.
- Final checksum re-verification after all tests, showing the bytes did not change.

## Required on the exact candidate

1. Focused tests for every changed package, using the candidate checkout.
2. Full `npm run test`.
3. `npm run lint`, `npm run typecheck`, `npm run check:docs`, `npm run check:generated` and
   `npm run build`.
4. `npm run eval -- --fake-agent` followed by `npm run eval:check`, so the hermetic summary names a
   run produced by this implementation digest. Keep real trial records under
   `eval-results/pilots/<runId>/`, separate from `eval-results/latest.json`.
5. Green CI for that exact commit, not merely for the base branch. The archive of the hermetic run
   must name that exact candidate commit.
6. A fresh workflow-equivalent pack of the scoped CLI tarball as described above, installed with
   `--ignore-scripts` in a clean consumer. Record the tarball SHA-256 and the source SHA.
   Smoke-test the installed artifact itself, not a checkout build, against the
   installed-consumer acceptance matrix below. The release workflow's own installed smoke
   covers `version`, `doctor --json` and the MCP handshake only; it does not exercise the
   dashboard, Office, ship probing or verification evidence, so it cannot stand in for this
   step.
7. A review against the frozen acceptance list, after all of the above exist, and a **CLEAN**
   verdict. A review that ends BLOCKED, or that leaves any item unverified, is not a release
   approval even if every other step is green. The shipped bytes must be the same tarball this
   review accepted; rebuilding after review invalidates it.

### Installed-consumer acceptance matrix

Run every case below with the **installed executable** from the retained tarball. This
expands the plan's required installed-artifact acceptance, and each case must be observed,
not inferred from a passing unit test.

| Area                                    | Required observation                                                                                                                                                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity and basics                     | `version --json` agrees with manifest and source candidate; `doctor --json` retains its actual score; `ready --check`, offline `plan` and offline `brief` retain their actual results.                                                                              |
| Web/API directory-aware regression      | The original fixture with identical command text in distinct working directories: the failing API member is visible in text and JSON, a failed v2 evidence row is written, and a required ship refuses before its probe or push.                                    |
| Filtered evidence                       | Two-claim sequence: each filtered `--record` keeps the other claim's evidence byte-for-byte; an unmatched `--key` exits USAGE and leaves the evidence file unchanged.                                                                                               |
| Ship probing                            | With configuration alone (no `--probe`), the declared check runs; a failed verification prevents the push; a successful verification reaches the controlled rejecting transport; `--skip-verify` remains authoritative; failure output names the correct directory. |
| Dashboard                               | Page and snapshot responses; HEAD movement followed by an explicit refresh; a stale verdict for evidence recorded at another commit; unavailable HEAD still shows the record but cannot call it current.                                                            |
| Task Brief                              | Both entry points, all four tabs, 2D map, and snapshot-bound brief responses.                                                                                                                                                                                       |
| Work actions                            | Unknown action rejected; Claim, Verify crew and Ship remain confirmation-gated.                                                                                                                                                                                     |
| Office                                  | Availability help; the actual browser-to-terminal order path; and each specific unavailable-host explanation (unsupported platform, missing agent, unverified permission contract, containment unavailable) reported with its own reason.                           |
| Dispatch acceptance on a supported host | Permission-wait, refusal, cancellation and timeout observations required by the dispatch acceptance boundary, each with the final receipt and block state.                                                                                                          |
| MCP                                     | Actual `initialize`, `notifications/initialized` and `tools/list` exchange, validated by `scripts/check-mcp-handshake.ts`.                                                                                                                                          |
| Artifact integrity                      | Recheck the retained tarball's SHA-256 after every test: the bytes must not change.                                                                                                                                                                                 |

### Implementation-stage versus exact-candidate evidence

`eval-results/latest.json`, `eval-results/run.json` and the archived run are
implementation-stage evidence: they were generated from an uncommitted working tree and
therefore record the parent commit SHA. That is acceptable for reviewing the implementation,
but it is **not** exact-candidate evidence and cannot satisfy steps 5 or 7 above. Merely
disclosing that the archive names a parent is not equivalent to obtaining the required
exact-candidate run.

The final record must be regenerated from the clean final candidate, by running the
evaluation rather than editing `commitSha` by hand. Keep the archive's actual provenance: a
hand-edited SHA would make the evidence internally inconsistent and unusable.

## Clean-candidate discipline

Only generate the final evidence after the fixes are committed, a final candidate SHA
exists and the candidate starts clean. Use separate disposable checkouts of that same SHA
for evaluation, packaging and any evidence-generating activity that writes
repository-local files, so the original clean source identity is never disturbed.

A Task Brief is a navigation aid. Its `howToCheck` list contains only local commands with sources
and working directories; workflow steps appear as read-only `file:line` references, not commands to
run, and no row claims a pass or exhaustive CI coverage.

## Publication boundary

No publication until the maintainer explicitly approves this specific release in a separate
decision. Before publishing, re-check that the maintainer still controls the
`@anvil-workflows` npm scope, that the tag/version/source SHA agree, and that the bytes to be
published are the exact tested tarball.
Never rebuild after testing. Keep the read-only dashboard default, confirmations and CLI approval
boundaries unchanged, and flag any change to `.github/workflows/**` for explicit review.
