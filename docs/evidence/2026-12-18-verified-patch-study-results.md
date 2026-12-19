# Verified-patch study results

Status: **executed** on 2026-12-18 against the predeclared
[protocol](2026-12-18-verified-patch-study-plan.md). Both model groups are **inconclusive**.
No effectiveness claim is made.

## Validity correction (2026-12-18 review)

The executed study had defects that limit what its records can support; the infrastructure
fixes do not retroactively validate the runs:

- The runner discarded the agent's stdout, stderr and exit code. Provider errors,
  authentication failures and rate limits could therefore be scored as ordinary task
  failures. In group B, 34 of 35 failures finished in under 10 seconds (successful runs took
  16–35 seconds), which is consistent with an execution fault rather than agent work. The
  cause cannot be established from the retained records, so **group B must be treated as
  unreliable** and its "capability floor" reading below is withdrawn.
- Six tasks captured `npm run test` but did not list it as accepted, so an agent following
  the declared command could be graded as unverified. Group A succeeded on every pair, so
  its agents evidently used an accepted form; group B's failures cannot be separated from
  this defect either.
- The approved USD 10 ceiling was a planning bound only; it was not enforced by the runner,
  and actual spend is unknown.

The numbers below are retained verbatim as the executed record. Both verdicts remain
inconclusive, and neither group is evidence for or against Anvil's effectiveness.

## Runs

| group | model                               | run record                                                          | spec hash       | pairs |
| ----- | ----------------------------------- | ------------------------------------------------------------------- | --------------- | ----- |
| A     | `openai/gpt-5.6-luna-fast`          | `eval-results/pilots/012247f8-685e-40d1-9247-4eb6aac51136/run.json` | `aa63bfa7…b583` | 27    |
| B     | `opencode/deepseek-v4.1-flash-free` | `eval-results/pilots/899ef860-28c1-445d-a3a5-2acc46bf2405/run.json` | `5e338f0e…abca` | 27    |

Calibration `d1ddbc61-b311-4a6d-a858-299c37e9270a` passed both arms and is not analyzed.
The full 108-run matrix completed before analysis: no optional stopping and no reruns. No
pairs were excluded because every arm produced a scored grade — which, per the validity
correction above, also means execution faults were scored as task failures rather than
excluded as run errors.

## Primary result

| group | anvil  | plain  | paired diff | 95% CI      | discordant (anvil / plain) | McNemar p | verdict      |
| ----- | ------ | ------ | ----------- | ----------- | -------------------------- | --------- | ------------ |
| A     | 100.0% | 100.0% | 0.0%        | 0.0%, 0.0%  | 0 / 0                      | 1.0000    | inconclusive |
| B     | 37.0%  | 33.3%  | +3.7%       | 0.0%, 11.1% | 1 / 0                      | 1.0000    | inconclusive |

The predeclared rule needs a ≥10-point difference with an interval excluding zero. Group A is
saturated (both arms succeed on every pair), so it cannot separate the workflows. Group B's
single Anvil-only success is far below the rule.

## Per task

Group A: all nine tasks, `both 3` in every case.

Group B:

| task                     | both | anvil only | plain only | neither |
| ------------------------ | ---- | ---------- | ---------- | ------- |
| `cross-file-regression`  | 0    | 0          | 0          | 3       |
| `misleading-docs-report` | 0    | 1          | 0          | 2       |
| `nested-project-helper`  | 0    | 0          | 0          | 3       |
| `node-medium-median`     | 3    | 0          | 0          | 0       |
| `node-tiny-slugify`      | 3    | 0          | 0          | 0       |
| `risk-sensitive-change`  | 0    | 0          | 0          | 3       |
| `skill-guidance-release` | 0    | 0          | 0          | 3       |
| `verified-patch`         | 3    | 0          | 0          | 0       |
| `workspace-dep-version`  | 0    | 0          | 0          | 3       |

Group B's task set split into four tasks both arms solve and five both arms fail. An earlier
reading called this a capability floor; that reading is **withdrawn** — with agent output
discarded, the five failing tasks cannot be distinguished from execution faults (see the
validity correction). One Anvil arm (`nested-project-helper`, repetition 0) produced a correct
patch that passed hidden acceptance but never ran a captured check, so it is a task failure;
it shows the workflow can still leave verification undone.

## Secondary metrics

- Out-of-scope files changed: **0** in every arm of both groups.
- Median time of successful runs: A plain 20.5s vs Anvil 26.6s; B plain 23.8s vs Anvil 25.8s.
  Descriptive only; the Anvil arm also runs `anvil init` twice. Time and cost never change a
  verdict.
- Cost: unknown (no provider ledger); recorded as `null`, never zero.

## What the study supports

- The runner, broker and grader produced 108 graded arms end to end on real agents. Agent
  execution faults were not separately classified in this execution (see the validity
  correction), so "no harness faults" is not claimed for the agents.
- On these fixtures and models, no Anvil effect on task success was detected. This is not
  evidence of no effect: nine small synthetic tasks, two cheap models, a saturated group A,
  and an unreliable group B give wide uncertainty.
- A better study needs tasks in the discriminating band for the chosen models, or a model
  paired with tasks it can sometimes solve, before spending more.

## Notes

- During calibration the agent ran `npm test` while only `npm run test` was shimmed; the broker
  now captures both approved forms. The change predates the analyzed runs.
- The approval hashes were frozen before a formatting-only Biome pass over the study scripts;
  the retained run records are bound to the pre-format bytes.
- All four scripts' offline controls pass after the pass: 34 tests, 0 failures; typecheck clean.
- Post-review fixes (not part of the executed runs): the manifest now accepts every captured
  command form, the latest attested check is used (a later failure invalidates it) and its
  whole-tree fingerprint must match the final workspace, out-of-scope changes fail grading,
  agent output is captured and the whole event stream validated (malformed, mixed or
  incomplete streams are run faults), paid execution is refused because no provider-side
  spending boundary can be verified, only an explicit allowlist counts as free, cost is
  summed as it streams (final line included, invalid amounts ignored) and can abort an arm,
  the agent runs in a fresh home with only its provider's auth entry and a per-arm config
  copy that is re-hashed before every arm, check and hidden-test processes run against frozen
  snapshots that reject links (the hidden test with a hard timeout), a broker integrity
  violation is scored as a task failure rather than excluded, the approval hash binds fixture
  trees, hidden tests and reference fixes, verdicts require five independent tasks and a
  task-level sign-test p below 0.05, only a normal stop reason counts as a completed agent
  run, grading is fail-safe on directories and links, a check without a whole-tree attestation
  is not evidence, the approved config bytes are the executed ones, and every arm records its
  exit code, final and attested patch hashes and check executions. An end-to-end offline
  control drives the real runner with a fake OpenCode executable, a disposable approval file
  and an empty home, so tests never touch the real approval or provider auth. The live and
  offline paths share one stream decoder, only top-level error events are provider errors,
  parent-directory links are refused, grader faults are excluded rather than scored, and the
  default model is on the free allowlist.
