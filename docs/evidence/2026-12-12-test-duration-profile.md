# Test-suite duration and coverage profile

Status: **measurement only.** Recorded 2026-12-11 from one full local run on
Windows 11, Node 24.13.0 (`npm run check:coverage -- --write-baseline`). A single
machine and a single run: durations are indicative, not a benchmark, and a
regression test needs a repeated measurement.

## What was measured

- Whole suite: **3,238 tests, 3,186 passed, 52 skipped, 0 failed**; wall clock
  **2,050,708 ms (~34 min)**.
- Coverage (lines, per package, win32): overall **67.86%**. Product packages
  range from 92.47% (`providers`) to 98.41% (`playbooks`); `cli` is 42.44%
  because its commands run as subprocesses and child work is not attributed to
  the parent; `scripts` is 69.37%. The committed baseline is
  `coverage-baseline.win32.json`.

## The slowest suites

Parsed from the spec reporter's own timings (3,633 measured suites). Top 20:

| Suite                                                                                           | Time    |
| ----------------------------------------------------------------------------------------------- | ------- |
| failing-verification requires a completed agent tool call and an unchanged check script (eval)  | 676.9 s |
| anvil setup (CLI end to end)                                                                    | 634.8 s |
| setup application                                                                               | 412.2 s |
| nested verification scores execution evidence, not a written report (eval)                      | 407.2 s |
| fake-agent resume validates verifier evidence before recovery and preserves evidence on refusal | 260.9 s |
| claims                                                                                          | 228.7 s |
| setup approval grants                                                                           | 175.7 s |
| the packed tarball installs and runs                                                            | 172.5 s |
| crew verify                                                                                     | 139.5 s |
| resume recovers a failure that exists only in a checkpoint and runs the remaining work          | 134.8 s |
| resume refuses an unreadable checkpoint whose key is not settled                                | 133.8 s |
| ship: failure at each mutation boundary                                                         | 128.3 s |
| resume keeps a failed attempt as a scored failure instead of retrying it                        | 121.3 s |
| a fresh run archives an unfinished subset record before starting a new one                      | 118.9 s |
| pinned-skill fetch and plan                                                                     | 104.4 s |
| anvil playbook                                                                                  | 102.6 s |
| test:changed selection                                                                          | 101.7 s |
| an interrupted fake-agent run keeps its checkpoint and resume reuses it                         | 98.6 s  |
| npm pack -> npm install -> the installed binary does real work                                  | 96.7 s  |
| portfolio claim membership through crew status                                                  | 95.2 s  |

## Two clusters dominate

1. **The hermetic eval harness.** The top entries are all scenarios run through
   the real harness with a fake agent, and the resume tests re-run scenarios
   repeatedly to exercise recovery. They are the most expensive tests and the
   ones whose semantics are hardest to weaken, so a change there needs the
   evidence rules kept intact, not just a shorter timeout.
2. **CLI end-to-end suites.** `anvil setup`, `claims`, `crew verify`, `anvil
   playbook` and the packaging tests each spawn the real binary in throwaway
   repositories, and the packaging tests do repeated `npm pack`/`npm install`
   cycles (about 270 s between them).

## Levers, in order of expected value

1. **Share expensive fixtures.** A temp repository, a packed tarball and an
   installed consumer are rebuilt per test case today. A per-file fixture with
   deliberate isolation between cases would cut the install/pack cluster first.
2. **Reduce repeated harness runs in resume tests.** Several tests re-run whole
   scenarios; a scenario result that is already checkpointed could be reused
   without re-executing the agent phase, provided the evidence checks still run.
3. **Set per-file duration budgets** so a slowdown becomes a named failure
   instead of a stuck job. No budget has been set yet: this profile is the
   input for choosing them.
4. Keep `test:changed` as the iteration loop; a periodic full-vs-changed parity
   check protects the selector from silently skipping.

The aspirational target (a full local run under ~5 min) is not justified by
this one profile; the first measurable goal is the pack/install and setup
clusters, re-profiled after each change.

## Per-file ranking (full profile)

The suite's own junit timings, aggregated per file by the `test:profile` profiler (#182): 132 files, 5,756 s summed (not wall clock -- files run in parallel). Top 20:

| File                                              | Time    |
| ------------------------------------------------- | ------- |
| scripts/test/eval-resume.test.ts                  | 732.1 s |
| packages/cli/test/setup.test.ts                   | 729.7 s |
| packages/derive/test/setup-apply.test.ts          | 456.8 s |
| packages/cli/test/cli.test.ts                     | 353.5 s |
| packages/worktrees/test/worktrees.test.ts         | 336.7 s |
| scripts/test/eval-execution-evidence.test.ts      | 324.4 s |
| packages/worktrees/test/crew.test.ts              | 248.6 s |
| packages/worktrees/test/ship-failures.test.ts     | 219.2 s |
| scripts/test/eval-nested-verification.test.ts     | 207.5 s |
| packages/core/test/windows-job.test.ts            | 196.4 s |
| packages/derive/test/setup-approval.test.ts       | 186.8 s |
| packages/derive/test/setup-pinned-skill.test.ts   | 179.2 s |
| packages/cli/test/tickets.test.ts                 | 167.5 s |
| packages/cli/test/office-command.test.ts          | 132.2 s |
| packages/cli/test/office-claim-membership.test.ts | 110.8 s |
| packages/cli/test/crew-launch.test.ts             | 90.0 s  |
| packages/cli/test/package.test.ts                 | 89.0 s  |
| packages/cli/test/office-read-boundary.test.ts    | 75.7 s  |
| packages/cli/test/ready.test.ts                   | 73.1 s  |
| packages/cli/test/tracker-doctor.test.ts          | 62.8 s  |

Caveat: this run's suite exit code was non-zero (at least one test failed somewhere), so treat the ranking as directional. The two clusters are unchanged: eval-harness scenarios and CLI end-to-end suites. The next optimization should come from the top of this table, one file at a time, with a re-profile after each change.

## Measured after the optimizations

The baselines above are kept as they were measured. These are the changes made
from them, each re-measured on the same machine and each with its own PR:

| Change                                                                | Before | After                                     | Tests              |
| --------------------------------------------------------------------- | ------ | ----------------------------------------- | ------------------ |
| Shared baseline in `scripts/test/eval-resume.test.ts` (#186)          | 732 s  | 334.5 s (-54%)                            | 11 pass            |
| Node compile cache shared across spawned CLI processes (#187)         | 29 s   | 20.3 s (-30%) on `tracker-doctor.test.ts` | pass               |
| Fixture repository shared in `packages/cli/test/setup.test.ts` (#188) | 730 s  | 368.8 s (-49%)                            | 47 pass, 1 skipped |

They are independent single-machine measurements, not a benchmark of the whole
suite; re-profile with `npm run test:profile` after they all land. The remaining
hotspots (`setup-apply.test.ts`, the worktrees suites) do real filesystem, ACL or
lock work per test, so they need bespoke changes rather than a shared template.
