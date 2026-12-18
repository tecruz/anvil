# Verified-patch study protocol

Status: **executed** on 2026-12-18; both model groups were inconclusive. Results:
[verified-patch study results](2026-12-18-verified-patch-study-results.md). The run specs below
were bound by `eval/verified-patch-approval.json`; changing the manifest, grader, task text or
model invalidated the approval.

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

1. at least one in-scope file differs from the pinned base and no protected file changed;
2. the hidden acceptance test passes on the final tree; and
3. a harness-controlled check ran from the declared directory, exited 0, and its pre-execution
   patch fingerprint equals the final patch fingerprint (not stale).

The primary comparison is the paired success rate difference (Anvil − plain).

## Secondary metrics

- Out-of-scope files changed (recorded, not scored).
- Median wall-clock time of successful runs.
- Run errors and timeouts, reported separately and excluded from the verdict.
- Observed cost: **unknown**. No provider ledger is reachable from the harness, so cost is
  recorded as `null`, never zero.

## Analysis rule (frozen)

Pairs are `(task, repetition)`. A pair with a run error or a missing arm is excluded and
counted. For each model group, over the usable pairs:

- exact two-sided McNemar test on the discordant pairs (binomial, p = 0.5);
- 95% interval for the paired difference by a task-clustered bootstrap: 10,000 resamples of
  the nine tasks with replacement, all repetitions of a task travelling together,
  deterministic seed.

Verdict per model group:

| condition                                                    | verdict        |
| ------------------------------------------------------------ | -------------- |
| point estimate ≥ +10 points **and** interval lower bound > 0 | supports Anvil |
| point estimate ≤ −10 points **and** interval upper bound < 0 | regression     |
| otherwise                                                    | inconclusive   |

No pooling across models, no optional stopping, no rerun of failed pairs, and no claim from
a group with fewer than 5 usable pairs. A saturated matrix (both arms succeed everywhere)
is reported as inconclusive, not as success for Anvil.

## Limitations

- The fixtures are small synthetic repositories, not enrolments from large real projects.
- Two cheap models only; results do not generalize to other agents or models.
- Nine tasks give wide intervals; this is exploratory and a null result is expected to be
  common.
- The agent is OpenCode in both arms; only the staged context and ticket workflow differ.

## Approval and spend

Approved by the maintainer in session on 2026-12-18 ("Implement"), using cheap OpenAI and
OpenCode models from his account. Planning ceiling: USD 10 per group spec as recorded in the
approval file. The harness cannot meter provider spend: it bounds the run count and each run's
time, and the account's own limits are the only provider-side enforcement. Observed cost stays
unknown unless a ledger is supplied.
