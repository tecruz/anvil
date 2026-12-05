# ADR-0031: Windows cancellation uses a job-object shepherd

- Status: accepted
- Date: 2026-12-05
- Reopens and replaces: the 2026-11-30 maintainer decision recorded in issue #122, which kept
  the status quo (bounded `taskkill /T` with its documented limitation) and named `node:ffi` as
  the preferred future fix once the Windows Node floor reaches a version where it is available
  (experimental from Node 26.1, requires `--allow-ffi`).
- Does not amend: [ADR-0007](0007-distribution-git-install.md). ADR-0007's decision is
  distribution layout; its zero-runtime-dependency property stands.
- Relates to: [ADR-0006](0006-single-file-bundle-location.md) and
  [ADR-0007](0007-distribution-git-install.md) for the single-file bundle, and
  [ADR-0019](0019-approval-authority-is-a-user-owned-store.md) for the user-owned store pattern.
- Milestone: Windows cancellation (#122)

> **This ADR reopens and replaces the 2026-11-30 decision in issue #122.** That decision said, in
> substance: "keep the status quo. Windows cancellation stays as the bounded `taskkill /T` with
> its documented limitation, and this issue stays open", and named "a job object through
> `node:ffi`, once the Windows Node floor is raised" as the preferred future fix. The facts
> behind it still hold, but the maintainer has reopened it and chosen the mechanism below.
>
> This ADR does not amend ADR-0007. ADR-0007 decides distribution layout; zero runtime
> dependencies stands. To be explicit: anvil will compile and run an unsigned, locally compiled
> helper executable on the user's Windows machine, with no npm dependency, no native addon, no
> ffi package and no committed binary.

A search of `docs/adr` and `docs/ARCHITECTURE.md` finds no other statement of the Windows
cancellation limitation, so no other ADR is edited. `docs/ARCHITECTURE.md` does not describe it
today.

## Context

PR #121 (closing #120) added opt-in cooperative cancellation to `runProcess` in
[`packages/core/src/exec.ts`](../../packages/core/src/exec.ts). A caller passes `options.signal`;
`runProcess` routes that call to `runProcessWithSignal`, and an abort rejects with an `AbortError`.
Without a signal the original `execFile` implementation is unchanged. On POSIX the signal path
makes the child a process-group leader and signals the whole group, including after the leader
has exited, with a PID-reuse guard before the group signal.

On Windows the same path is a bounded, asynchronous `taskkill /T`. `killWindowsTree` launches
`systemTaskkillPath()` with `/PID <pid> /T /F`. `systemTaskkillPath` resolves a drive-absolute
path under `SystemRoot` (or `windir`), falling back to `C:\Windows`, and deliberately does not
resolve through `PATH`, so a checkout-local `taskkill.exe` cannot win. The asynchronous helper
call has a fixed deadline, `TASKKILL_DEADLINE_MS = 5_000`; on launch failure, a non-zero helper
exit or the deadline, the direct child is stopped as the fallback. `taskkill /T` walks the process tree from the root PID,
so when the leader has already exited there is no live root to walk and any surviving
descendants are left running. That is the limitation this ADR removes.

The only production caller that passes a signal is the OpenCode plugin's `runAnvil` in
[`packages/plugin-opencode/src/index.ts`](../../packages/plugin-opencode/src/index.ts), used by
the `anvil_doctor`, `anvil_plan` and `anvil_status` tools. Everything else calls `runProcess`
without a signal, and that path is not changed by this decision. The blast radius is therefore
small: cancellation of those tool calls on Windows.

The alternatives do not satisfy the requirement on the current floor:

- Node cannot create or assign a Windows job object without native code. `child_process` exposes
  no job handle, no process handle and no suspended spawn.
- `node:ffi` is experimental from Node 26.1 and requires `--allow-ffi`. The supported floor is
  `>=22.18.0` in `package.json`, so it cannot be the mechanism on the versions anvil supports.
- A process-tree walk (CIM, WMIC or tasklist) is best effort only: it misses descendants spawned
  after the last snapshot, can be confused by PID reuse, and does not meet the leader-exit
  requirement.

## Decision

**1. Reopen and replace the 2026-11-30 decision (1A).** This ADR supersedes the status-quo
decision recorded in issue #122. The issue stays open until the implementation and docs PRs
land, as described in the PR plan.

**2. Use a job-object shepherd, race-free (2B, 3B).** On the Windows signal path, anvil spawns a
small helper process, the shepherd, instead of the target directly. The shepherd creates a job
object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, creates the target with `CREATE_SUSPENDED`,
assigns the target to the job while it is suspended, and only then resumes it. There is no
window in which the target can spawn a descendant before assignment. An abort terminates the
shepherd; Windows closes the shepherd's job handle, and the job's kill-on-close limit terminates
every descendant, whether the leader is still alive or has already exited. Normal completion
waits for the job to become empty and reports the target's exit status.

**3. Embed the C# source; compile with in-box `csc.exe` (4A, 5A).** The helper is C# source
embedded in the TypeScript source, so it survives the single-file bundle described by ADR-0006
and ADR-0007. The enabling implementation compiles it once per machine with the in-box .NET
Framework `csc.exe`, resolved by a drive-absolute, `SystemRoot`-based path exactly like
`systemTaskkillPath`: never through `PATH`, never from a checkout-local compiler. The compiler is
`csc.exe` only. PowerShell `Add-Type` and `pwsh` are not used: Constrained Language Mode can
block `Add-Type`, AMSI scans it, it has a per-launch cost, and `pwsh` is not in-box on client
Windows.

**4. Cache under the user's profile with an ownership and integrity contract (15A).** The
compiled helper is cached under `%LOCALAPPDATA%\anvil\helpers\` by default, or under the
`ANVIL_CONFIG_HOME` location when that variable is set (subject to the in-checkout rule below),
owner-only, with the file name derived from the source hash. The cache is verified
before every use; a mismatch or corruption triggers recompilation. The exact directory creation,
ACL checks and verification mechanism are decided in the enabling implementation PR, but they
must satisfy these properties:

- The helper directory is owned by the current user and is not inside any git checkout and not
  in a shared or writable-by-others location.
- The helper path is never resolved through `PATH`, and no executable is placed in a shared
  temporary directory.
- The source-hash integrity check detects corruption and cross-user tampering while the
  owner-only ACL holds.
- Same-user write access to the user's own profile is an accepted residual, not a hidden one.
  It has the same shape as the same-user residual in
  [ADR-0030](0030-office-handoff-to-opencode.md) and ADR-0019's user-owned store.
- ADR-0019 found that `ANVIL_CONFIG_HOME` may point inside a repository. The enabling PR must
  refuse or relocate a helper directory that resolves inside a git checkout; how it does so is
  decided there.

**5. Pass stdio through and report through the exit code (14A).** The shepherd hands its own
inherited stdin, stdout and stderr handles to the target. Bytes are never decoded, re-encoded or
relayed, so encoding, line endings, binary-ish output and `maxBuffer` accounting behave as they
do today. Status is reported through the shepherd's exit code, which carries the target's exit
code, plus a reserved exit-code range or a stderr marker for shepherd-internal failures. There
is no control file. The exact reserved codes or marker text are decided in the enabling PR, and
the choice must be unambiguous with a target that genuinely exits with such a code; that
disambiguation requirement is part of the protocol, not a detail that may be skipped.

**6. Fall back loudly, and decide at spawn time (6A, 13A).** Whenever the helper cannot be used
— `csc.exe` missing, denied or slow; the cache unusable and recompilation failing; antivirus or
policy blocking the helper; job assignment refused; or any other reason — the run falls back to
today's bounded `taskkill /T` path and emits a one-time warning naming the reason. The choice is
made at spawn time, never at abort time, so an abort never discovers a weaker mechanism
mid-flight. anvil never fails closed and never falls back silently. Non-Windows platforms are
not affected.

If the child is already inside a job, the shepherd checks at spawn time. Windows 8 and later
nest jobs, so assignment normally succeeds; if `AssignProcessToJobObject` fails, that run uses
the fallback. No `CREATE_BREAKAWAY_FROM_JOB` flag is requested, because breakaway would change
how the parent job accounts for anvil's process and the parent may forbid it.

**7. Enable by default on the Windows signal path, with a kill switch (7A).** The job-object
shepherd is the default only for runs that pass an `AbortSignal` on Windows. The environment
variable `ANVIL_WINDOWS_TREE_KILL=taskkill` selects the fallback path instead. The no-signal path
is unchanged under every setting, and POSIX behaviour is unchanged.

**8. Compile once, within a latency budget (11A).** The first Windows signal-path spawn may pay a
one-time compile of up to 30 seconds (a starting value) and then about 10–30 ms extra per
launch. A compile that exceeds the budget uses the fallback for that run and reports why. The
enabling PR may refine the exact budget, but it must keep the first compile bounded and the
steady-state cost in the tens of milliseconds, not seconds.

**9. Treat antivirus, SmartScreen and Defender as expected failure modes.** A freshly compiled
unsigned executable may be flagged or blocked. That is why the fallback is loud and why the
product never fails closed. The helper is deterministic from in-repo source, so its provenance
is reviewable even though the compiled artifact is unsigned.

**10. Keep the change scoped.** Non-cancellable runs (no signal) are out of scope. The standalone
`taskkill` uses in `scripts/eval.ts` and `scripts/verified-patch-run.ts` are development-script
uses with the same limitation and are out of scope; they can be a separate follow-up. POSIX is
out of scope because its process-group path already has the required guarantee.

## Consequences

- The single-file bundle grows by the embedded C# source. It remains one file, with no runtime
  dependency and no committed binary; the enabling PR records the measured size delta.
- A new protocol surface exists: the exit-code convention for the target's status and
  shepherd-internal failures. It has to be documented, tested and kept stable, including the
  ambiguity case with a target that legitimately uses a reserved code.
- A small C# file becomes maintained source. Changes to it change the source hash and force a
  recompile on the next run; the source is reviewable in the repository even though the compiled
  artifact is not committed.
- On machines without `csc.exe`, or where the helper is blocked, the guarantee stays the
  documented weaker one. It is now conditional and reported at spawn time instead of being the
  only behaviour.
- The success path no longer depends on `taskkill`'s deadline on Windows. The existing bounded
  `taskkill /T` machinery remains for the fallback, so the failure behaviour that exists today is
  still covered.
- Antivirus or enterprise policy can keep a machine on the fallback permanently. That is an
  accepted residual: the user sees the reason, and the run still stops its direct child.
- No-signal runs and POSIX runs are unaffected. The only production callers affected are the
  OpenCode plugin's `anvil_doctor`, `anvil_plan` and `anvil_status` tool calls.

## Testing

This ADR is accepted with these tests as the bar for the enabling implementation PRs.

**Cross-OS unit tests with injected hooks.** These run on every OS, including Linux, and cover
decisions rather than a Windows-only artifact:

- The capability decision: helper available, `csc.exe` missing, compiler denied, compile slow,
  cache unusable and recompile failing, and job assignment refused each choose the expected path.
- The fallback reasons are reported once, and an abort uses the mechanism chosen at spawn time.
- The `ANVIL_WINDOWS_TREE_KILL=taskkill` kill switch selects the fallback, and the no-signal path
  is unchanged under every setting.
- Cache hash verification accepts a matching helper and rejects corruption, a mismatch and a
  helper directory that resolves inside a git checkout.
- Argument and command-line construction is identical to today's, including the cmd-shim refusal
  rules, the shim command line, verbatim-arguments handling and every metacharacter refusal.
- Exit-code mapping covers the target's status, the reserved shepherd-failure representation,
  and the case where the target genuinely exits with a code in the reserved range; that case must
  stay unambiguous.

**Real Windows tests on the existing matrix legs.** The current matrix already runs Windows on
both Node lanes — `windows-latest` at the `22.18.0` floor and `windows-latest (Node LTS)` — each
with the full `npm run check`. These tests run there without changing `.github/`:

- The leader exits, then an abort kills the surviving descendant that inherited stdio.
- The leader is still alive when the abort fires, and the whole tree stops.
- The child is already inside an outer job; assignment nests, or the run uses the reported
  fallback if it is refused.
- The fallback is used when `csc.exe` is unavailable (injected), and a corrupted cache is
  recompiled.
- Stdout, stderr and exit codes match a direct spawn, including multibyte UTF-8 output.

Timing budgets are generous enough for CI. Readiness stays loopback-based rather than
sleep-based. The existing Windows early return in the leader-exit test in
[`packages/core/test/exec.test.ts`](../../packages/core/test/exec.test.ts) is replaced by a real
assertion that the descendant disconnects after the abort, and the Windows teardown-resolution
assertion earlier in the same test (that the run resolves once the leader exits) is re-derived
from the mechanism and the probe, because that behaviour exists only because no job object
holds the descendants today.

No `.github/` change is planned: the existing Windows matrix legs run the full `npm run check`.
If the enabling PR finds that a CI change is required, it stops and asks first; `.github/` is a
high-risk path under `AGENTS.md`.

### Evidence plan

Step 0 of the enabling PR is a CI probe on the Windows legs that records whether the child
already runs inside a job and, if so, with which limits. The result is saved as a note under
`docs/evidence/`, in the repository's evidence style, for example
`docs/evidence/2026-12-*-windows-job-probe.md`. The design rests on that observation, not on
recollection. The same step records the measured compile time and the per-launch overhead on the
runner.

## PR plan

1. **This PR: the ADR only.** `Refs #122`. No code, tests, `.github/`, dependency or changelog
   changes.
2. **Core implementation.** Start with the evidence probe above, then add the embedded helper
   source, the cache and verification, the spawn-time capability decision, the kill switch, and
   the cross-OS and real Windows tests. The issue's acceptance criteria are exercised here.
3. **Docs.** Remove the documented limitation from the code and test comments, describe the
   uniform signal-path guarantee, and add the missing changelog entries.

Issue #122 closes only with the last implementation/docs PR, not with this ADR.

### Docs plan (later PR)

- Remove or rewrite the documented limitation in the `packages/core/src/exec.ts` comments and in
  the `packages/core/test/exec.test.ts` comments; keep the limitation text only as the
  conditional fallback statement.
- Add a tool-cancellation paragraph to `docs/USAGE.md` stating the uniform signal-path guarantee
  on every OS, and the Windows fallback with its warning.
- Add the corresponding line to the OpenCode plugin README.
- Add `CHANGELOG.md` entries for this fix and for the missing #121 cancellation entry.
- Leave `docs/ARCHITECTURE.md` alone unless the docs PR changes it to describe the fallback; the
  current document does not state the Windows limitation.

## Alternatives rejected

- **PowerShell `Add-Type`, assigning after spawn.** It has a race between spawn and assignment,
  exactly when a `.cmd` shim starts its real child; Constrained Language Mode can block
  `Add-Type`; AMSI scans it; and it pays a per-launch cost.
- **`node:ffi`.** It needs Node 26.1 or later and `--allow-ffi`, is experimental, and is blocked
  by the `>=22.18.0` floor. It may become attractive when the floor moves; it is not available
  now.
- **`taskkill /T` plus PID-tree snapshots.** It is best effort, misses descendants spawned after
  a snapshot, can be confused by PID reuse, and fails the leader-exit requirement by design.
- **Keep the status quo.** It leaves the acceptance criterion unmet. It was the earlier
  decision, and this ADR replaces it.
- **Compile the helper on every launch.** It gives up the cache and pays the compile cost on
  every cancellable tool call, which the latency decision rejects.
- **A control-file result protocol.** It adds a per-run file to secure, clean up and test where
  the exit code plus a reserved representation is sufficient.
- **Fail closed when the helper is unavailable.** It would break the plugin's tools on
  constrained hosts and contradict the existing contract that the direct child always stops.
- **Opt-in only.** The acceptance criterion describes what the signal path should do, not an
  option; the kill switch covers the escape hatch.
- **Commit a prebuilt binary.** It violates the spirit of ADR-0007 and the reviewability of the
  artifact, and it would have to be rebuilt and trusted for every platform and revision.
- **A wrapper that calls `CreateProcess` without suspending the target.** It reintroduces the
  same spawn/assign race as the PowerShell option while adding the helper's complexity.
