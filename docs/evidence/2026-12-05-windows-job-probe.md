# Windows job-object shepherd probe — 2026-12-05

Status: **recorded**. Values below were copied from the GitHub Actions logs of CI run
`47536144632` (commit `d48c0df`, PR #138), jobs `windows-latest` and `windows-latest (Node LTS)`.

This is Step 0 of the enabling implementation for
[ADR-0031](../adr/0031-windows-job-object-shepherd.md). The design depends on what the Windows
runners report about anvil's existing job and whether a nested job can be assigned, so those
observations are recorded rather than recalled.

## What was probed

The real, compiled shepherd was run with `--probe`. The probe reports:

- whether the shepherd process is already inside a job (`inJob`);
- the current job's `LimitFlags`, as a hex string, or `null` when it is not in a job;
- whether the job allows breakaway (`breakawayOk`, `silentBreakawayOk`);
- whether the job is killed when its last handle closes (`killOnJobClose`);
- whether a fresh `KILL_ON_JOB_CLOSE` job can hold a suspended child while the current process
  is itself in a job (`nestedAssignOk`);
- the Windows version string (`osVersion`).

The same test also measures the one-time compile of the embedded C# source.

## How

The cross-platform decision tests run on every OS:

```text
node --test --test-reporter=spec packages/core/test/windows-job.test.ts
```

On Windows, the test `Windows job shepherd: real helper > compiles, probes the job, and passes
stdio and exit status through` in that file compiles the embedded source with the in-box
`csc.exe`, runs `--probe`, and then runs real commands through the shepherd. The CI log lines to
copy from each Windows leg are:

```text
ANVIL_JOB_PROBE {"inJob":...,"jobLimitFlags":...,"breakawayOk":...,"silentBreakawayOk":...,"killOnJobClose":...,"nestedAssignOk":...,"osVersion":"..."}
ANVIL_JOB_COMPILE_MS <n>
```

No workflow change is needed: the existing `windows-latest` and `windows-latest (Node LTS)`
legs run the full `npm run check`, which includes this test file. Both legs are on the same
runner image family, but the Node version can change what `process.exit` reports for a large
exit code, which is why the tests compare the shepherd result with a direct spawn.

## Results per Windows leg

| Leg                      | Node    | inJob | jobLimitFlags | breakawayOk | silentBreakawayOk | killOnJobClose | nestedAssignOk | osVersion                         |
| ------------------------ | ------- | ----- | ------------- | ----------- | ----------------- | -------------- | -------------- | --------------------------------- |
| `windows-latest` (floor) | 22.18.0 | true  | `0x00003C00`  | true        | true              | true           | true           | `Microsoft Windows NT 6.2.9200.0` |
| `windows-latest` (LTS)   | 26.14.0 | true  | `0x00003C00`  | true        | true              | true           | true           | `Microsoft Windows NT 6.2.9200.0` |

The raw probe line was identical on both legs:

```text
ANVIL_JOB_PROBE {"inJob":true,"jobLimitFlags":"0x00003C00","breakawayOk":true,"silentBreakawayOk":true,"killOnJobClose":true,"nestedAssignOk":true,"osVersion":"Microsoft Windows NT 6.2.9200.0"}
```

## Compile time and per-launch overhead

| Leg                      | `ANVIL_JOB_COMPILE_MS` | Steady-state runs       |
| ------------------------ | ---------------------- | ----------------------- |
| `windows-latest` (floor) | 240                    | not measured separately |
| `windows-latest` (LTS)   | 472                    | not measured separately |

An earlier run on the same day (`47534013581`, commit `a9909e6`) recorded 333 ms and 429 ms.
The steady-state overhead is not reported as a number: the real-helper tests that run commands
through the shepherd (including a `.cmd` shim, a leader-exit-then-abort tree and a live-tree
abort) each completed in roughly 0.4 to 0.8 seconds including Node start-up and the test's own
socket handshakes, so CI timing cannot isolate a tens-of-milliseconds launch cost.

The ADR's latency budget is a first compile of at most 30 seconds and steady-state launches in
the tens of milliseconds. The test records the compile time; the per-launch number is only
filled in if the CI timing is reliable enough to report.

## Interpretation

- **The probe runs inside a job on both legs.** `0x00003C00` is
  `DIE_ON_UNHANDLED_EXCEPTION | BREAKAWAY_OK | SILENT_BREAKAWAY_OK | KILL_ON_JOB_CLOSE`, which
  matches the job libuv creates for the children of a Node process. The probe was started by
  the test's Node process, the same position the shepherd occupies in production (a
  non-detached child of Node). Because that job has `SILENT_BREAKAWAY_OK`, a process the
  shepherd creates is not held by it; anvil's own job is what holds the tree.
- **Nested assignment works on both legs** (`nestedAssignOk: true`): a fresh
  `KILL_ON_JOB_CLOSE` job could take a suspended child, so the shepherd path, not the
  `taskkill /T` fallback, is what the Windows legs exercise. The real-helper tests confirm it:
  the leader-exit test takes the shepherd branch and the descendant disconnects after abort.
- **The compile budget has ample headroom:** 240 to 472 ms against the 30 second budget.
- **`osVersion` is not the real build.** .NET Framework reports `6.2.9200` to an executable
  without a compatibility manifest; it is recorded as reported and no decision depends on it.
