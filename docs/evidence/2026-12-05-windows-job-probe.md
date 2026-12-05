# Windows job-object shepherd probe — 2026-12-05

Status: **placeholder**. The CI probe has not been recorded yet. The Windows rows below are
marked `TO BE FILLED FROM CI`; nothing in this document is a measured result.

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

| Leg | Node | inJob | jobLimitFlags | breakawayOk | silentBreakawayOk | killOnJobClose | nestedAssignOk | osVersion |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `windows-latest` (floor) | 22.18.0 | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI |
| `windows-latest` (LTS) | LTS | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI | TO BE FILLED FROM CI |

## Compile time and per-launch overhead

| Leg | `ANVIL_JOB_COMPILE_MS` | Steady-state runs |
| --- | --- | --- |
| `windows-latest` (floor) | TO BE FILLED FROM CI | TO BE FILLED FROM CI |
| `windows-latest` (LTS) | TO BE FILLED FROM CI | TO BE FILLED FROM CI |

The ADR's latency budget is a first compile of at most 30 seconds and steady-state launches in
the tens of milliseconds. The test records the compile time; the per-launch number is only
filled in if the CI timing is reliable enough to report.

## Interpretation

TO BE FILLED FROM CI. In particular, this section must state whether `nestedAssignOk` is true
on both legs, and whether the runner is already inside a job with limits that affect the design.
A false `nestedAssignOk` is the expected case that exercises the reported `taskkill /T`
fallback; it is not a failed probe.
