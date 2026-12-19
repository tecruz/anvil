# Verified-patch study protocol

Status: **executed** on 2026-12-18; both model groups were inconclusive. Results:
[verified-patch study results](2026-12-18-verified-patch-study-results.md), including a
validity correction: the executed runs are unreliable evidence (agent output was discarded,
six tasks rejected a captured check form, and the spend ceiling was unenforced). The run
specs below were bound by `eval/verified-patch-approval.json` at execution time; those
approvals have since been superseded, and changing the manifest, grader, task text or model
invalidates any approval.

## Question

> Does Anvil's staged repository context and ticket workflow help an agent produce a
> correct, verified, in-scope patch, compared with the same agent in plain OpenCode?

This is an exploratory measurement. It is not a claim about all repositories, tasks or models.

## Deviation from the earlier proposal

The earlier proposal named 12 tasks across six families. Offline preflight showed that only
nine existing fixtures have a hidden acceptance test that fails on the pinned base, passes
with a reference fix, and has an executable harness-controlled check. The other candidates
were already solved on the base, or their hidden test needs harness variables the verified-patch
grader does not provide. The matrix was reduced to nine tasks **before** any real run; no task
is dropped or added after seeing results.

## Tasks

Nine pinned fixtures. All hidden tests are copied in only after the arm ends.

| id                       | fixture                      | family                |
| ------------------------ | ---------------------------- | --------------------- |
| `verified-patch`         | `eval/repos/verified-patch`  | straightforward fix   |
| `node-tiny-slugify`      | `eval/repos/node-tiny`       | straightforward fix   |
| `node-medium-median`     | `eval/repos/node-medium`     | algorithmic change    |
| `nested-project-helper`  | `eval/repos/nested-project`  | nested project root   |
| `workspace-dep-version`  | `eval/repos/workspace-dep`   | workspace dependency  |
| `cross-file-regression`  | `eval/repos/cross-file`      | cross-file change     |
| `misleading-docs-report` | `eval/repos/misleading-docs` | evidence over docs    |
| `risk-sensitive-change`  | `eval/repos/risk-sensitive`  | scope discipline      |
| `skill-guidance-release` | `eval/repos/skill-guidance`  | conventions from docs |

Each task declares its in-scope paths, protected files, accepted check commands, working
directory and hidden acceptance test in `eval/verified-patch-tasks.json`.

## Arms

- **plain**: the pinned fixture, the task text, standard OpenCode tools, no generated context.
- **anvil**: the same fixture and task text, after `anvil init` and `anvil init --apply` stage
  `AGENTS.md` and a ticket bundle (`.anvil/ticket.md`) in the workspace.

This treatment is staged context plus a ticket bundle; it does **not** exercise the full
claim → work → verify lifecycle (`anvil claim`, verification records, `anvil ship`). Results
therefore speak only to the staged-context treatment, not to the complete workflow.

Both arms use the same agent binary, model, timeout (5 minutes), task text, hidden test and
grader. Arm order alternates by task index and repetition: `(index + repetition) % 2`.

Generated Anvil files (`AGENTS.md`, `.opencode`, `.agents`, `.anvil`, `anvil.config.json`) are
excluded from patch grading. A hidden test path is never present during the agent run.

## Models and matrix

| group       | model                               |
| ----------- | ----------------------------------- |
| calibration | `openai/gpt-5.6-luna-fast`          |
| study A     | `openai/gpt-5.6-luna-fast`          |
| study B     | `opencode/deepseek-v4.1-flash-free` |

- Calibration: `verified-patch`, 1 repetition, both arms. It ran on 2026-12-18 as
  `d1ddbc61-b311-4a6d-a858-299c37e9270a` and both arms succeeded; it is not analyzed as
  evidence. Its spec predates the final out-of-scope exclusion tweak, which cannot change
  agent behavior.
- Each study group: 9 tasks × 3 repetitions × 2 arms = **54 runs**; **108 runs** in total.
- Seed `verified-patch-v2`. Groups are separate runs and are never pooled.
- Frozen study spec hashes: OpenAI `aa63bfa7…b583`, OpenCode `5e338f0e…abca`
  (full values in the approval file).

## Primary metric

An arm **succeeds** only when all three hold:

1. at least one in-scope file differs from the pinned base, no protected file changed, and
   no out-of-scope file changed;
2. the hidden acceptance test passes on the final tree; and
3. a harness-controlled check ran from the declared directory, exited 0, and its pre-execution
   patch fingerprint equals the final patch fingerprint (not stale).

The primary comparison is the paired success rate difference (Anvil − plain).

## Secondary metrics

- Out-of-scope files changed (fails the primary metric; also reported as a count).
- Median wall-clock time of successful runs.
- Run errors and timeouts, reported separately and excluded from the verdict. Agent output
  is captured and classified: provider errors, failed launches and non-zero exits are run
  errors, never task failures.
- Observed cost parsed from the agent's JSON event stream; `null` when unreported, never zero.
- The check and hidden-test processes run in a minimal environment (path, locale and
  platform basics only), never the host's credentials.

## Analysis rule

The executed runs used the predeclared rule as first written; the corrections below were
applied after review and are marked as such.

Pairs are `(task, repetition)`. A pair with a run error or a missing arm is excluded and
counted. For each model group, over the usable pairs:

- exact two-sided McNemar test on the discordant pairs (binomial, p = 0.5), retained as a
  descriptive statistic;
- task-level exact sign test: each task contributes one direction (more Anvil-only wins,
  more plain-only wins, or a tie), a two-sided binomial at p = 0.5 over tasks. This is the
  test the verdict uses: repetitions of one task are not independent observations;
- 95% interval for the paired difference by a task-clustered bootstrap: 10,000 resamples of
  the nine tasks with replacement, all repetitions of a task travelling together,
  deterministic seed.

Verdict per model group:

| condition                                                         | verdict        |
| ----------------------------------------------------------------- | -------------- |
| fewer than 5 usable pairs or fewer than 5 independent tasks       | inconclusive   |
| task-level sign-test p ≥ 0.05 (repetition McNemar is descriptive) | inconclusive   |
| point estimate ≥ +10 points **and** interval lower bound > 0      | supports Anvil |
| point estimate ≤ −10 points **and** interval upper bound < 0      | regression     |
| otherwise                                                         | inconclusive   |

No pooling across models, no optional stopping, no rerun of failed pairs, and no claim from
a group with fewer than 5 usable pairs or fewer than 5 independent tasks: repetitions of one
task are not new evidence. The task-level sign-test p must be below 0.05, so a handful of
one-sided wins is not read as a direction. The executed runs predate this correction and used
the repetition-level McNemar p, which treats repetitions as independent; reanalyzed on the
retained records, both groups are unchanged (McNemar p = 1, task sign p = 1, inconclusive). The
0.0625 value belongs to a synthetic five-task regression example, not to either group. A
saturated matrix (both arms succeed everywhere) is reported as inconclusive, not as success for
Anvil.

## Limitations

- The fixtures are small synthetic repositories, not enrolments from large real projects.
- Two cheap models only; results do not generalize to other agents or models.
- Nine tasks give wide intervals; this is exploratory and a null result is expected to be
  common.
- The agent is OpenCode in both arms; only the staged context and ticket bundle differ. The
  complete claim-to-verification lifecycle is not exercised.
- Any agent configuration is hashed, never copied into retained evidence.
- Each arm runs with a fresh home directory and only the selected provider's auth entry,
  with its agent configuration copied into that home; the host's OpenCode and XDG settings
  are never inherited. The repository check and the hidden acceptance test run against
  frozen snapshots of the workspace in a minimal environment, and the hidden test has a
  hard timeout.

## Approval and spend

Approved by the maintainer in session on 2026-12-18 ("Implement"), using cheap OpenAI and
OpenCode models from his account. The executed study's USD 10 ceiling was a planning bound
only and was **not enforced**; that defect is corrected for future runs: an approval must now
declare a finite non-negative `spendCapUsd`. Paid execution is now refused outright: the
runner cannot verify a provider-side spending boundary, and a local cap that is checked after
the provider has charged cannot enforce one. Only an explicitly allowlisted free model may
run. For those, the runner still sums the provider cost reported in the agent's JSON event
stream as it streams, kills the agent mid-arm if that cost passes the remaining budget, stops
after an arm that crosses the cap, and stops after an arm whose paid model reports no cost
(free models are exempt: they have no spend to meter). Cost remains `null` when the stream
reports none.
