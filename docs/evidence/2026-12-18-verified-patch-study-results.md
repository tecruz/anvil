# Verified-patch study results

Status: **executed** on 2026-12-18 against the predeclared
[protocol](2026-12-18-verified-patch-study-plan.md). Both model groups are **inconclusive**.
No effectiveness claim is made.

## Runs

| group | model                               | run record                                                          | spec hash       | pairs |
| ----- | ----------------------------------- | ------------------------------------------------------------------- | --------------- | ----- |
| A     | `openai/gpt-5.6-luna-fast`          | `eval-results/pilots/012247f8-685e-40d1-9247-4eb6aac51136/run.json` | `aa63bfa7…b583` | 27    |
| B     | `opencode/deepseek-v4.1-flash-free` | `eval-results/pilots/899ef860-28c1-445d-a3a5-2acc46bf2405/run.json` | `5e338f0e…abca` | 27    |

Calibration `d1ddbc61-b311-4a6d-a858-299c37e9270a` passed both arms and is not analyzed.
The full 108-run matrix completed before analysis: no optional stopping, no reruns, and no
pairs were excluded (all arms produced a scored grade; zero run errors or timeouts).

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

Group B's task set split into four tasks both arms solve and five both arms fail: the model
produced no in-scope patch and ran no check on those five. That is a capability floor, not an
Anvil effect. One Anvil arm (`nested-project-helper`, repetition 0) produced a correct patch
that passed hidden acceptance but never ran a captured check, so it is a task failure; it
shows the workflow can still leave verification undone.

## Secondary metrics

- Out-of-scope files changed: **0** in every arm of both groups.
- Median time of successful runs: A plain 20.5s vs Anvil 26.6s; B plain 23.8s vs Anvil 25.8s.
  Descriptive only; the Anvil arm also runs `anvil init` twice. Time and cost never change a
  verdict.
- Cost: unknown (no provider ledger); recorded as `null`, never zero.

## What the study supports

- The runner, broker and grader work end to end on real agents: 108 graded arms, no harness
  faults.
- On these fixtures and models, no Anvil effect on task success was detected. This is not
  evidence of no effect: nine small synthetic tasks, two cheap models, and saturated or
  floor-bound groups give wide uncertainty.
- A better study needs tasks in the discriminating band for the chosen models, or a model
  paired with tasks it can sometimes solve, before spending more.

## Notes

- During calibration the agent ran `npm test` while only `npm run test` was shimmed; the broker
  now captures both approved forms. The change predates the analyzed runs.
- The approval hashes were frozen before a formatting-only Biome pass over the study scripts;
  the retained run records are bound to the pre-format bytes.
- All four scripts' offline controls pass after the pass: 34 tests, 0 failures; typecheck clean.
