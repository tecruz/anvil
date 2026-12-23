/**
 * End-to-end verification regressions through the built CLI.
 *
 * These tests use {@link createVerificationCliFixture}: a real Git repository with real
 * linked worktrees and local tickets, the bundled `dist/cli.js`, and executable shims for
 * `gh` and `git push`. Nothing here reaches a network forge.
 */

import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { withDirectoryLock } from '@anvil/git'
import { evidenceStore } from '../src/commands/crew.ts'
import {
  type CurrentEvidenceRecord,
  isCurrentEvidenceRecord,
  isEvidenceInvalidation,
  planDigestForEntries,
  VERIFICATION_EVIDENCE_MAX_BYTES,
} from '../src/verification-evidence.ts'
import {
  type CliRun,
  createVerificationCliFixture,
  terminateChild,
  type VerificationCliFixture,
  type VerificationCliFixtureOptions,
} from './verification-cli-fixture.ts'

const created: VerificationCliFixture[] = []
after(async () => {
  for (const fixture of created) await fixture.cleanup()
})

async function make(options: VerificationCliFixtureOptions = {}): Promise<VerificationCliFixture> {
  const fixture = await createVerificationCliFixture(options)
  created.push(fixture)
  return fixture
}

/** A fixture whose declared check always passes, for sequences that need successful records. */
const PASSING: VerificationCliFixtureOptions = {
  commands: [{ kind: 'test', cmd: 'node pass.cjs', dir: '' }],
  files: { 'pass.cjs': 'process.exit(0)\n' },
}

interface VerifyCommand {
  command: string
  cwd: string
  logicalCwd?: string
  ok: boolean
  code: number
  exitObserved: boolean
  revision: string | null
  revisionAfter: string | null
  startedAt: string | null
  completedAt: string | null
}

interface VerifyResultRow {
  key: string
  worktree: string
  ok: boolean
  commands: VerifyCommand[]
  error?: string
}

interface VerifyData {
  ok: boolean
  results: VerifyResultRow[]
  skipped: Array<{ key: string; reason: string }>
  unmatchedKeys: string[]
  concurrency: { jobs: number; reason: string }
}

interface ShipStage {
  name: string
  ok: boolean
  detail: string
  hint?: string
}

interface ShipData {
  ok: boolean
  stages: ShipStage[]
  commandsRun: string[]
  verification: unknown
}

function verifyData(run: CliRun): VerifyData {
  const data = run.envelope?.data
  assert.ok(data !== null && data !== undefined, `no verification data in ${run.stdout}`)
  return data as unknown as VerifyData
}

function shipData(run: CliRun): ShipData {
  const data = run.envelope?.data
  assert.ok(data !== null && data !== undefined, `no ship data in ${run.stdout}`)
  return data as unknown as ShipData
}

function currentRecords(fixture: VerificationCliFixture): CurrentEvidenceRecord[] {
  return fixture.readEvidence().filter(isCurrentEvidenceRecord)
}

function recordFor(fixture: VerificationCliFixture, claim: string): CurrentEvidenceRecord | undefined {
  return currentRecords(fixture).find((record) => record.claim === claim)
}

function combined(run: CliRun): string {
  return `${run.stdout}\n${run.stderr}`
}

async function waitFor<T>(probe: () => T | null, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== null) return value
    if (Date.now() >= deadline) throw new Error('timed out waiting for the fixture condition')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const WEB_API_PLAN = [
  { cmd: 'node check.cjs', dir: 'web' },
  { cmd: 'node check.cjs', dir: 'api' },
]

describe('the directory-aware verification regression through the built CLI', () => {
  test('identical web and api commands record the failing directory and cannot authorize ship --probe', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make()

    const verify = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    // Requirement 2: a failed member is the exit verdict, not a green envelope.
    assert.equal(verify.status, 6, combined(verify))
    assert.equal(verify.envelope.ok, false)
    assert.equal(verify.envelope.error?.code, 'THRESHOLD_NOT_MET')
    const data = verifyData(verify)
    assert.equal(data.ok, false)
    assert.equal(data.results.length, 1)
    const row = data.results[0]
    assert.ok(row !== undefined)
    assert.equal(row.key, 'local-1')
    assert.equal(row.ok, false)

    // Requirement 1 and 3: both commands ran, in plan order, in distinct logical dirs.
    assert.deepEqual(
      row.commands.map((command) => command.command),
      ['node check.cjs', 'node check.cjs'],
    )
    assert.deepEqual(
      row.commands.map((command) => command.logicalCwd),
      ['web', 'api'],
    )
    assert.equal(new Set(row.commands.map((command) => command.logicalCwd)).size, 2)
    assert.deepEqual(
      row.commands.map((command) => command.code),
      [0, 1],
    )
    assert.deepEqual(
      row.commands.map((command) => command.exitObserved),
      [true, true],
    )

    // Requirement 4, 5 and 6: the recorded v2 evidence keeps both directories and exits,
    // the outcome is failed, and its digest is the complete mixed-directory plan.
    const recorded = recordFor(fixture, 'local-1')
    assert.ok(recorded !== undefined, 'the failing run must still record version 2 evidence')
    assert.equal(recorded.outcome, 'failed')
    assert.deepEqual(
      recorded.commands.map((command) => [command.dir, command.exitCode]),
      [
        ['web', 0],
        ['api', 1],
      ],
    )
    assert.equal(recorded.planDigest, planDigestForEntries(WEB_API_PLAN))

    // Requirement 9: the human-readable report names the failing directory.
    const text = await fixture.run(['crew', 'verify', '--key', 'local-1'])
    assert.equal(text.status, 6)
    assert.match(combined(text), /failed in api/)

    // Requirement 7 and 8: required ship refuses at the evidence gate, before its probe,
    // and the push transport is never reached.
    const ship = await fixture.runJson(['ship', 'local-1', '--probe', '--json'])
    assert.notEqual(ship.status, 0)
    assert.equal(ship.envelope.ok, false)
    assert.match(ship.envelope.error?.message ?? '', /Verification for local-1 is failed, not current/)
    const stages = shipData(ship).stages
    assert.equal(stages[0]?.name, 'refuse')
    assert.equal(stages[0]?.ok, false)
    assert.deepEqual(
      stages.map((stage) => stage.name),
      ['refuse'],
      'the evidence gate stops the pipeline before the probe or push',
    )
    assert.deepEqual(fixture.pushAttempts(), [])
    assert.deepEqual(fixture.ghAttempts(), [])
  })
})

describe('filtered, empty and concurrent recording through the built CLI', () => {
  test('sequential filtered recording keeps both claims and the first evidence bytes', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make(PASSING)
    const first = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(first.status, 0, combined(first))
    const firstRecord = recordFor(fixture, 'local-1')
    assert.ok(firstRecord !== undefined)

    const second = await fixture.runJson(['crew', 'verify', '--key', 'local-2', '--record', '--json'])
    assert.equal(second.status, 0, combined(second))
    const records = currentRecords(fixture)
    assert.deepEqual(records.map((record) => record.claim).sort(), ['local-1', 'local-2'])
    assert.deepEqual(recordFor(fixture, 'local-1'), firstRecord, 'the first claim is preserved exactly')
  })

  test('missing keys exit USAGE and leave the evidence file byte-identical', { timeout: 180_000 }, async () => {
    const fixture = await make(PASSING)
    assert.equal((await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])).status, 0)
    assert.equal((await fixture.runJson(['crew', 'verify', '--key', 'local-2', '--record', '--json'])).status, 0)
    const before = fixture.readEvidenceText()
    assert.notEqual(before, null)

    const missing = await fixture.runJson(['crew', 'verify', '--key', 'local-missing', '--record', '--json'])
    assert.equal(missing.status, 2, combined(missing))
    assert.equal(missing.envelope.ok, false)
    assert.equal(missing.envelope.error?.code, 'USAGE')
    assert.deepEqual(verifyData(missing).unmatchedKeys, ['local-missing'])
    assert.deepEqual(verifyData(missing).results, [])
    assert.equal(fixture.readEvidenceText(), before, 'a run that verified nothing must not rewrite the file')
  })

  test('a mixed valid and missing selection keeps the pass visible but fails the invocation', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make(PASSING)
    const mixed = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--key', 'local-missing', '--json'])
    assert.equal(mixed.status, 2, combined(mixed))
    assert.equal(mixed.envelope.ok, false)
    const data = verifyData(mixed)
    assert.equal(data.ok, false, 'a partial selection is not a successful invocation')
    assert.deepEqual(data.unmatchedKeys, ['local-missing'])
    assert.deepEqual(
      data.results.map((row) => [row.key, row.ok]),
      [['local-1', true]],
      'the valid result is retained',
    )

    const text = await fixture.run(['crew', 'verify', '--key', 'local-1', '--key', 'local-missing'])
    assert.equal(text.status, 2)
    const textOutput = combined(text)
    assert.doesNotMatch(textOutput, /all worktrees verified/)
    assert.match(textOutput, /verification failed/)
    assert.match(textOutput, /local-1\s+pass/, 'the passing row stays individually visible')
    assert.match(textOutput, /local-missing/)
  })

  test('every unknown explicit key appears in text and JSON', { timeout: 180_000 }, async () => {
    const fixture = await make(PASSING)
    const unknown = ['local-alpha', 'local-beta']
    const json = await fixture.runJson(['crew', 'verify', '--key', unknown[0]!, '--key', unknown[1]!, '--json'])
    assert.equal(json.status, 2)
    assert.deepEqual(verifyData(json).unmatchedKeys, unknown)
    const text = await fixture.run(['crew', 'verify', '--key', unknown[0]!, '--key', unknown[1]!])
    assert.equal(text.status, 2)
    for (const key of unknown) assert.match(combined(text), new RegExp(key))
  })

  test('an empty crew exits zero with a neutral headline and preserves previous evidence', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make({ claims: 0 })
    const previous = {
      schemaVersion: 2,
      claim: 'local-1',
      repository: '0123456789abcdef',
      commit: 'a'.repeat(40),
      clean: true,
      cwd: '',
      commands: [{ command: 'node pass.cjs', exitCode: 0, exitObserved: true, dir: '' }],
      planDigest: planDigestForEntries([{ cmd: 'node pass.cjs', dir: '' }]),
      startedAt: '2026-11-26T10:00:00.000Z',
      completedAt: '2026-11-26T10:00:05.000Z',
      outcome: 'passed',
    }
    fixture.writeEvidence([previous])
    const before = fixture.readEvidenceText()

    const json = await fixture.runJson(['crew', 'verify', '--record', '--json'])
    assert.equal(json.status, 0, combined(json))
    assert.equal(json.envelope.ok, true)
    assert.deepEqual(verifyData(json).results, [])
    const text = await fixture.run(['crew', 'verify'])
    assert.equal(text.status, 0)
    assert.match(text.stdout, /no worktrees verified/)
    assert.doesNotMatch(text.stdout, /all worktrees verified/)
    assert.equal(fixture.readEvidenceText(), before)
  })

  test('a selected but absent worktree is skipped, not unmatched, and keeps prior evidence', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make(PASSING)
    assert.equal((await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])).status, 0)
    const before = fixture.readEvidenceText()
    rmSync(fixture.worktreeFor('local-2'), { recursive: true, force: true })

    const gone = await fixture.runJson(['crew', 'verify', '--key', 'local-2', '--record', '--json'])
    assert.equal(gone.status, 0, combined(gone))
    const data = verifyData(gone)
    assert.deepEqual(
      data.skipped.map((entry) => entry.key),
      ['local-2'],
    )
    assert.match(data.skipped[0]?.reason ?? '', /worktree is gone/)
    assert.deepEqual(data.unmatchedKeys, [], 'a registered but absent worktree is not an unknown key')
    assert.equal(fixture.readEvidenceText(), before)
  })

  test('two independent writers for different claims both survive', { timeout: 180_000 }, async () => {
    const fixture = await make(PASSING)
    const [first, second] = await Promise.all([
      fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json']),
      fixture.runJson(['crew', 'verify', '--key', 'local-2', '--record', '--json']),
    ])
    assert.equal(first.status, 0, combined(first))
    assert.equal(second.status, 0, combined(second))
    assert.deepEqual(
      currentRecords(fixture)
        .map((record) => record.claim)
        .sort(),
      ['local-1', 'local-2'],
    )
  })

  test('an older pass cannot overwrite a newer completed failure', { timeout: 180_000 }, async () => {
    const fixture = await make(PASSING)
    const store = evidenceStore(fixture.repo)
    assert.ok(store !== null)
    const head = fixture.git(fixture.worktreeFor('local-1'), 'rev-parse', 'HEAD').trim()
    const future = '2999-01-01T00:00:00.000Z'
    fixture.writeEvidence([
      {
        schemaVersion: 2,
        claim: 'local-1',
        repository: store.key,
        commit: head,
        clean: true,
        cwd: '',
        commands: [{ command: 'node pass.cjs', exitCode: 1, exitObserved: true, dir: '' }],
        planDigest: planDigestForEntries([{ cmd: 'node pass.cjs', dir: '' }]),
        startedAt: future,
        completedAt: future,
        outcome: 'failed',
      },
    ])

    // The pass is written later in wall-clock order but names an earlier completion.
    const pass = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(pass.status, 0, combined(pass))
    const records = currentRecords(fixture).filter((record) => record.claim === 'local-1')
    assert.equal(records.length, 1)
    assert.equal(records[0]?.outcome, 'failed', 'the newer completed failure wins')

    const ship = await fixture.runJson(['ship', 'local-1', '--probe', '--json'])
    assert.notEqual(ship.status, 0)
    assert.equal(shipData(ship).stages[0]?.ok, false)
    assert.deepEqual(fixture.pushAttempts(), [])
  })

  test('a failed attempt without a trustworthy commit makes earlier passing evidence unusable', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make(PASSING)
    const first = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(first.status, 0, combined(first))
    assert.equal(recordFor(fixture, 'local-1')?.outcome, 'passed')

    // A dirty worktree has no immutable tree to snapshot, so the second attempt fails
    // before it can sample a revision.
    writeFileSync(join(fixture.worktreeFor('local-1'), 'uncommitted.txt'), 'dirty\n', 'utf8')
    const failed = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(failed.status, 6, combined(failed))
    const records = currentRecords(fixture).filter((record) => record.claim === 'local-1')
    assert.equal(records.length, 1)
    assert.equal(records[0]?.outcome, 'failed')
    assert.equal(records[0]?.commit, null)
    assert.equal(records[0]?.clean, false)

    const ship = await fixture.runJson(['ship', 'local-1', '--probe', '--json'])
    assert.notEqual(ship.status, 0)
    assert.match(ship.envelope.error?.message ?? '', /Verification for local-1 is (stale|failed), not current/)
    assert.equal(shipData(ship).stages[0]?.ok, false)
    assert.deepEqual(fixture.pushAttempts(), [])
  })

  test('recording another claim does not disturb ship policy for the first', { timeout: 180_000 }, async () => {
    const fixture = await make(PASSING)
    assert.equal((await fixture.runJson(['crew', 'verify', '--key', 'local-2', '--record', '--json'])).status, 0)
    assert.equal((await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])).status, 0)

    const ship = await fixture.runJson(['ship', 'local-1', '--probe', '--json'])
    const stages = shipData(ship).stages
    assert.equal(stages.find((stage) => stage.name === 'refuse')?.ok, true, 'local-1 evidence is still current')
    assert.equal(stages.find((stage) => stage.name === 'verify')?.ok, true)
    // The push transport is the only thing that fails, and it is recorded outside the
    // worktree: the evidence policy let the ship through to it.
    assert.equal(fixture.pushAttempts().length, 1)
    assert.equal(stages.find((stage) => stage.name === 'push')?.ok, false)
  })
})

describe('deterministic evidence lock contention', () => {
  test('two built CLI writers wait on the same bakery lock and both records survive', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make(PASSING)
    const anvilDir = join(fixture.repo, '.anvil')
    mkdirSync(anvilDir, { recursive: true })
    const lockDir = fixture.evidenceLockPath()
    const before = fixture.readEvidenceText()
    let runs: Array<Promise<CliRun>> = []

    try {
      await withDirectoryLock(
        lockDir,
        { root: anvilDir, timeoutMs: 20_000, pollMs: 20, name: 'verification evidence' },
        async () => {
          runs = [
            fixture.run(['crew', 'verify', '--key', 'local-1', '--record', '--json']),
            fixture.run(['crew', 'verify', '--key', 'local-2', '--record', '--json']),
          ]
          // Observe the real PID-stamped contender directories and their published tickets.
          const contenders = await waitFor(() => {
            const entries = readdirSync(lockDir, { withFileTypes: true })
              .filter((entry) => entry.isDirectory())
              .map((entry) => entry.name)
              .filter((name) => !name.startsWith(`${process.pid}-`))
            if (entries.length !== 2) return null
            const published = entries.map((name) =>
              readdirSync(join(lockDir, name)).filter((file) => /^ticket-[1-9]\d*$/.test(file)),
            )
            // Registration (mkdir) and publication (ticket file) are separate steps; wait
            // for both contenders to have published before calling them waiting.
            if (published.some((files) => files.length !== 1)) return null
            return published.map((files) => files[0] as string)
          })
          // Both published a ticket, so both are waiting on the same held lock, and neither
          // has replaced the evidence file while blocked.
          const numbers = contenders.map((ticket) => Number(ticket.slice(7)))
          assert.ok(
            numbers.every((number) => number >= 2),
            `contenders must queue behind the holder: ${numbers}`,
          )
          assert.equal(fixture.readEvidenceText(), before)
          assert.equal(fixture.evidencePath(), null)
        },
      )

      const completed = await Promise.all(runs)
      for (const run of completed) assert.equal(run.status, 0, combined(run))
      const records = currentRecords(fixture)
      assert.deepEqual(records.map((record) => record.claim).sort(), ['local-1', 'local-2'])
      assert.ok(records.length <= 20)
      assert.ok(Buffer.byteLength(fixture.readEvidenceText() ?? '') <= VERIFICATION_EVIDENCE_MAX_BYTES)
      // The lock directory is permanent by design; the completed contenders are gone.
      assert.deepEqual(readdirSync(lockDir), [])
    } finally {
      await Promise.allSettled(runs)
    }
  })
})

describe('fixture child process cleanup', () => {
  test('an exited leader with a surviving descendant is terminated before the root is removed', {
    timeout: 180_000,
  }, async () => {
    // The command exits, but its child outlives it. On POSIX the child keeps the inherited
    // pipes open, so the invocation can only settle by terminating the process group; on
    // Windows the job-object containment reaps the descendant when the target exits. Either
    // way the descendant must be gone before the fixture root is removed.
    const fixture = await createVerificationCliFixture({
      commands: [{ kind: 'test', cmd: 'node spawn-survivor.cjs', dir: '' }],
      files: {
        'spawn-survivor.cjs': [
          "const { spawn } = require('node:child_process')",
          "const { writeFileSync } = require('node:fs')",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })",
          'child.unref()',
          "writeFileSync('leader.pid', String(process.pid))",
          "writeFileSync('survivor.pid', String(child.pid))",
          '',
        ].join('\n'),
      },
    })
    const gone = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return false
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH'
      }
    }
    const readPid = (path: string): number | null => {
      if (!existsSync(path)) return null
      const pid = Number(readFileSync(path, 'utf8'))
      return Number.isInteger(pid) && pid > 0 ? pid : null
    }
    let survivor: number | null = null
    let startupSettled: (() => void) | undefined
    try {
      const worktree = fixture.worktreeFor('local-1')
      // The command needs as long as a loaded machine requires to publish its artifacts;
      // only after the leader is gone does the termination deadline start.
      const startup = new Promise<void>((resolve) => {
        startupSettled = resolve
      })
      // The invocation settles either by the command's own exit or by the fixture's
      // bounded termination. Both outcomes are kept, so an unexpected error is asserted
      // instead of disappearing into a resolved promise.
      const invocation = fixture
        .run(['crew', 'verify', '--key', 'local-1'], { timeoutMs: 10_000, timeoutAfter: startup })
        .then(
          (run) => ({ kind: 'completed' as const, run }),
          (error: unknown) => ({ kind: 'failed' as const, error }),
        )
      // Bounded well past a loaded full-suite run; a missing artifact still fails.
      const leader = await waitFor(() => readPid(join(worktree, 'leader.pid')), 60_000)
      survivor = await waitFor(() => readPid(join(worktree, 'survivor.pid')), 60_000)
      // The descendant is what can still hold the tree open: the leader itself is gone.
      await waitFor(() => (gone(leader) ? true : null), 60_000)
      startupSettled?.()

      const outcome = await invocation
      if (outcome.kind === 'completed') {
        // A completed invocation must itself be a successful verification, not an
        // unrelated command failure that happens to leave the artifacts behind.
        assert.equal(outcome.run.status, 0, combined(outcome.run))
      } else {
        // Only the bounded termination may end it: a teardown failure is a real failure.
        assert.match(String(outcome.error), /exceeded 10000ms/, 'a failed invocation is the bounded timeout')
      }

      // Termination must reach the descendant, and must not remove the root by itself.
      await fixture.terminate()
      await waitFor(() => (survivor !== null && gone(survivor) ? true : null), 15_000)
      assert.equal(existsSync(fixture.base), true, 'termination alone does not remove the root')

      await fixture.cleanup()
      assert.equal(existsSync(fixture.base), false, 'the root is removed only after confirmed closure')
    } finally {
      // A failed assertion must not leave the root or a process behind; a second cleanup
      // is safe after a successful one.
      if (survivor !== null && !gone(survivor)) {
        try {
          process.kill(survivor, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      await fixture.cleanup().catch(() => {})
    }
  })

  test('a failed tree termination survives the leader close and keeps the root', {
    // The injection replaces the negative-PID process-group signal, which only the
    // POSIX branch uses. Windows terminates with `taskkill`, exercised separately below.
    skip: process.platform === 'win32',
    timeout: 120_000,
  }, async () => {
    // The POSIX process-group signal fails (simulated EPERM), so teardown is not
    // established. The leader then exits on its own; its `close` must not erase the
    // failure or let cleanup delete the root.
    const fixture = await createVerificationCliFixture({
      commands: [{ kind: 'test', cmd: 'node slow-exit.cjs', dir: '' }],
      files: { 'slow-exit.cjs': 'setTimeout(() => process.exit(0), 300)\n' },
    })
    created.push(fixture)
    const realKill = process.kill
    try {
      process.kill = ((pid: number, signal?: string | number) => {
        if (pid < 0) {
          const error = new Error('operation not permitted') as NodeJS.ErrnoException
          error.code = 'EPERM'
          throw error
        }
        return realKill(pid, signal)
      }) as typeof process.kill
      await assert.rejects(
        () => fixture.run(['crew', 'verify', '--key', 'local-1'], { timeoutMs: 50 }),
        /process group .* could not be terminated/,
      )
      // Let the direct child exit by itself. Under the old tracking, this `close` removed
      // the entry even though teardown had failed.
      await new Promise((resolve) => setTimeout(resolve, 600))
      await assert.rejects(() => fixture.cleanup(), /could not confirm termination/)
      assert.equal(existsSync(fixture.base), true, 'the root is kept while teardown is unproven')
    } finally {
      process.kill = realKill
    }
    // With a working signal, the retained entry is retried and only then is the root gone.
    await fixture.cleanup()
    assert.equal(existsSync(fixture.base), false)
  })
})

describe('platform-specific fixture teardown', () => {
  test('a failed Windows taskkill is reported on every host', async () => {
    // The platform and the killer are injected, so this exercises the Windows branch
    // even on POSIX (and vice versa) without spawning a real process.
    const killer = new EventEmitter() as unknown as ChildProcess
    await assert.rejects(
      () =>
        terminateChild({ pid: 4321 } as ChildProcess, Promise.resolve(), {
          platform: 'win32',
          spawnTaskkill: () => {
            setImmediate(() => killer.emit('close', 1))
            return killer
          },
        }),
      /taskkill for the fixture child 4321 exited with 1/,
    )
  })

  test('taskkill exit 128 is a confirmed absence, not a failure', async () => {
    const killer = new EventEmitter() as unknown as ChildProcess
    await terminateChild({ pid: 4322 } as ChildProcess, Promise.resolve(), {
      platform: 'win32',
      boundMs: 50,
      spawnTaskkill: () => {
        setImmediate(() => killer.emit('close', 128))
        return killer
      },
    })
  })

  test('a taskkill spawn error is reported on every host', async () => {
    const killer = new EventEmitter() as unknown as ChildProcess
    await assert.rejects(
      () =>
        terminateChild({ pid: 4323 } as ChildProcess, Promise.resolve(), {
          platform: 'win32',
          spawnTaskkill: () => {
            setImmediate(() => killer.emit('error', new Error('taskkill is unavailable')))
            return killer
          },
        }),
      /taskkill for the fixture child 4323 failed: taskkill is unavailable/,
    )
  })
})

describe('invalidation markers through the built CLI', () => {
  test('a zero-command failure is persisted as a marker, not as a fabricated pass', {
    timeout: 180_000,
  }, async () => {
    // A repository with no declared or detected verify command: `crew verify --record`
    // fails the claim without a single command to describe.
    const fixture = await make({ commands: [], files: { 'README.extra.md': 'nothing to run\n' } })
    const failed = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(failed.status, 6, combined(failed))
    const data = verifyData(failed)
    assert.equal(data.results[0]?.error, 'no verify command detected')
    const markers = fixture.readEvidence().filter(isEvidenceInvalidation)
    assert.equal(markers.length, 1)
    assert.equal(markers[0]?.claim, 'local-1')
    assert.equal(markers[0]?.reason, 'no verify command detected')
    assert.deepEqual(fixture.pushAttempts(), [])
  })

  test('an oversized command failure invalidates an older pass instead of leaving it current', {
    timeout: 180_000,
  }, async () => {
    // Over the 200-character bound: a v2 candidate is constructed but rejected by the
    // validator, which used to suppress the marker. The command still runs and fails.
    const longCommand = `node -e "process.exit(1)" ${'1'.repeat(200)}`
    const fixture = await make({ commands: [{ kind: 'test', cmd: longCommand, dir: '' }] })
    const store = evidenceStore(fixture.repo)
    assert.ok(store !== null)
    const head = fixture.git(fixture.worktreeFor('local-1'), 'rev-parse', 'HEAD').trim()
    fixture.writeEvidence([
      {
        schemaVersion: 2,
        claim: 'local-1',
        repository: store.key,
        commit: head,
        clean: true,
        cwd: '',
        commands: [{ command: 'node pass.cjs', exitCode: 0, exitObserved: true, dir: '' }],
        planDigest: planDigestForEntries([{ cmd: 'node pass.cjs', dir: '' }]),
        startedAt: '2000-01-01T00:00:00.000Z',
        completedAt: '2000-01-01T00:00:01.000Z',
        outcome: 'passed',
      },
    ])

    const failed = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(failed.status, 6, combined(failed))
    const entries = fixture.readEvidence()
    assert.equal(entries.filter(isCurrentEvidenceRecord).length, 0, 'the older pass is no longer current')
    const markers = entries.filter(isEvidenceInvalidation)
    assert.equal(markers.length, 1)
    assert.equal(markers[0]?.claim, 'local-1')
  })
})
