/**
 * `anvil crew up --launch` and OpenCode.
 *
 * The launcher and the plugin are separate: `crew up --launch` starts an agent in each
 * worktree, and the `opencode-anvil` plugin is an optional v2 integration on top of that.
 * There is nothing to warn about for a recorded runner version -- the plugin supports
 * OpenCode 2.x (minimum 2.3.0), so this no longer inspects the version at all. These
 * tests use a stub `opencode` on PATH so no real agent, model or config is touched.
 */

import assert from 'node:assert/strict'
import { execFileSync, type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, describe, test } from 'node:test'

/** The source entrypoint, so the tests run the same code a user does. */
const CLI_MAIN = join(import.meta.dirname, '..', 'src', 'main.ts')

/**
 * Substrings that must never reach the user on a launch.
 *
 * The removed warning is named here rather than a generic word: the assertion is that the
 * stale V1-plugin advice is gone, not that nothing at all is written. The `run` itself is
 * silent, so stderr should be empty.
 */
const STALE_WARNING = /opencode-anvil|keep it disabled|V1 plugin|v2\.3\.0/

const temps: string[] = []
after(() => {
  const failures: Error[] = []
  for (const dir of temps) {
    try {
      // A launched stub is terminated and proven gone before its root is deleted.
      cleanupTempRoot(dir)
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'crew launch fixture cleanup could not be confirmed; temporary roots were kept')
  }
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  // Bounded: a stuck Git must fail the fixture instead of holding the run open.
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 120_000 })
}

/**
 * Sleep without a timer, so a synchronous fixture can bound its wait for a detached stub.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Wait (bounded) for a launched stub to exit before the temporary root is removed.
 *
 * A wait that expires is not a success: the stub is force-terminated and awaited, and a
 * process that still refuses to go fails the test instead of being silently abandoned.
 */
function waitForProcessExit(pid: number, timeoutMs = 15_000): void {
  const gone = (): boolean => {
    try {
      process.kill(pid, 0)
      return false
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (gone()) return
    sleepSync(25)
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    if (gone()) return
    throw new Error(`the detached stub ${pid} could not be signalled after the wait expired`)
  }
  const killDeadline = Date.now() + 5_000
  while (Date.now() < killDeadline) {
    if (gone()) return
    sleepSync(25)
  }
  throw new Error(`the detached stub ${pid} did not exit after SIGKILL`)
}

/**
 * Terminate every stub recorded under a fixture root, independently of any CLI envelope.
 *
 * The stub writes its own pid before doing anything, so a malformed JSON response or a
 * thrown parse error cannot hide a spawned agent from cleanup. Every recorded pid is
 * attempted; failures are collected so one unproven termination is not masked by another.
 */
function stopLaunchedStubs(stubDir: string, wait: (pid: number) => void = waitForProcessExit): void {
  const pidDir = join(stubDir, 'launched-pids')
  if (!existsSync(pidDir)) return
  const failures: Error[] = []
  for (const name of readdirSync(pidDir)) {
    const pid = Number(name)
    if (!/^[1-9]\d*$/.test(name) || !Number.isSafeInteger(pid)) {
      failures.push(new Error(`the stub pid record ${JSON.stringify(name)} in ${pidDir} is malformed`))
      continue
    }
    try {
      wait(pid)
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `could not confirm cleanup of launched stubs in ${pidDir}`)
  }
}

/** Remove one temporary root only after every recorded stub under it is confirmed gone. */
function cleanupTempRoot(dir: string, wait: (pid: number) => void = waitForProcessExit): void {
  stopLaunchedStubs(dir, wait)
  rmSync(dir, { recursive: true, force: true })
}

/**
 * Record a detached grandchild in `pidDir`, as a launched agent would be.
 *
 * A direct child of the test process would stay a zombie until the test reaps it, which
 * `kill(pid, 0)` cannot distinguish from a live process. The short-lived helper exits, so
 * the grandchild is reparented and its disappearance is observable.
 */
function recordDetachedGrandchild(pidDir: string, lifetimeMs: number): void {
  mkdirSync(pidDir, { recursive: true })
  const script = [
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    "const { join } = require('node:path')",
    `const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), ${lifetimeMs})'], { detached: true, stdio: 'ignore' })`,
    'child.unref()',
    `writeFileSync(join(${JSON.stringify(pidDir)}, String(child.pid)), '')`,
  ].join('\n')
  const helper = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 120_000 })
  assert.equal(helper.status, 0, helper.stderr)
}

function makeRepo(): string {
  // The repository and every generated sibling (`-worktrees`, `-orders`) stay inside one
  // tracked root, so deleting that root removes all of them.
  const root = temp('anvil-crew-launch-root-')
  const dir = join(root, 'repo')
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '--initial-branch=main')
  git(dir, 'config', 'user.email', 't@e.com')
  git(dir, 'config', 'user.name', 'T')
  writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

function writeLocalTicket(repo: string, key = '1'): void {
  const dir = join(repo, '.anvil', 'tickets')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${key}.md`),
    ['---', 'title: "Launch an agent"', 'state: todo', '---', '', '# Launch an agent', '', 'Do the work.', ''].join(
      '\n',
    ),
    'utf8',
  )
}

/**
 * An `opencode` on PATH whose `--version` output is the only thing that varies.
 *
 * The `run` invocation is a no-op: the point is the launch decision, not a model session.
 * On Windows it is a `.cmd` shim, which is the shape the launcher already handles.
 */
function stubOpencode(versionOutput: string): { dir: string; path: string } {
  const dir = temp('anvil-crew-launch-stub-')
  writeFileSync(
    join(dir, 'opencode.cjs'),
    [
      'const args = process.argv.slice(2)',
      "if (args.includes('--version')) {",
      `  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)})`,
      '  process.exit(0)',
      '}',
      // Record the real agent pid before exiting, so cleanup never depends on the CLI
      // envelope being parseable.
      "const { mkdirSync, writeFileSync } = require('node:fs')",
      "const { join } = require('node:path')",
      'const pidDir = process.env.ANVIL_FIXTURE_STUB_PID_DIR',
      'if (pidDir) {',
      '  mkdirSync(pidDir, { recursive: true })',
      '  writeFileSync(join(pidDir, String(process.pid)), "")',
      '}',
      'process.exit(0)',
      '',
    ].join('\n'),
    'utf8',
  )
  if (process.platform === 'win32') {
    const shim = join(dir, 'opencode.cmd')
    writeFileSync(shim, '@echo off\r\nnode "%~dp0opencode.cjs" %*\r\n', 'utf8')
    return { dir, path: shim }
  }
  const stub = join(dir, 'opencode')
  writeFileSync(stub, '#!/bin/sh\nexec node "$(dirname "$0")/opencode.cjs" "$@"\n', 'utf8')
  chmodSync(stub, 0o755)
  return { dir, path: stub }
}

function configHomeFor(repo: string): string {
  const home = temp('anvil-crew-launch-config-')
  writeFileSync(
    join(home, 'anvil.config.json'),
    JSON.stringify({ schemaVersion: 1, git: { worktreeRoot: `${repo}-worktrees` } }),
    'utf8',
  )
  return home
}

/** Parse and validate the envelope, instead of trusting any JSON object as one. */
function parseCrewEnvelope(result: SpawnSyncReturns<string>): CrewEnvelope {
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error(
      `crew up emitted no JSON envelope (exit ${String(result.status)})\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`crew up emitted a non-object JSON envelope: ${result.stdout}`)
  }
  const record = parsed as Record<string, unknown>
  if (typeof record.ok !== 'boolean') {
    throw new Error(`crew up envelope has no boolean ok field: ${result.stdout}`)
  }
  if (record.data !== undefined) {
    if (record.data === null || typeof record.data !== 'object' || Array.isArray(record.data)) {
      throw new Error(`crew up returned a malformed data field: ${JSON.stringify(record.data)}`)
    }
    const data = record.data as Record<string, unknown>
    for (const name of ['claims', 'failures'] as const) {
      if (data[name] !== undefined && !Array.isArray(data[name])) {
        throw new Error(`crew up returned a malformed ${name} list: ${JSON.stringify(data[name])}`)
      }
    }
    if (data.launches !== undefined) {
      if (!Array.isArray(data.launches)) {
        throw new Error(`crew up returned a malformed launch list: ${JSON.stringify(data.launches)}`)
      }
      for (const launch of data.launches) {
        if (launch === null || typeof launch !== 'object' || Array.isArray(launch)) {
          throw new Error(`crew up returned a malformed launch: ${JSON.stringify(launch)}`)
        }
        const entry = launch as Record<string, unknown>
        if (typeof entry.launched !== 'boolean') {
          throw new Error(`crew up returned a launch without a boolean launched field: ${JSON.stringify(launch)}`)
        }
        if (
          entry.pid !== undefined &&
          entry.pid !== null &&
          (typeof entry.pid !== 'number' || !Number.isInteger(entry.pid) || entry.pid <= 0)
        ) {
          throw new Error(`crew up returned a launch with an invalid pid: ${JSON.stringify(launch)}`)
        }
      }
    }
  }
  if (record.error !== undefined) {
    if (record.error === null || typeof record.error !== 'object' || Array.isArray(record.error)) {
      throw new Error(`crew up returned a malformed error field: ${JSON.stringify(record.error)}`)
    }
  }
  return record as unknown as CrewEnvelope
}

/**
 * Validate one completed `crew up`, then clean every stub it recorded.
 *
 * Cleanup is independent of the envelope: a stub that was spawned is terminated even when
 * the JSON is malformed or its launch list cannot be trusted. A cleanup failure is never
 * hidden behind a parse failure, and it keeps the temporary root for inspection.
 */
function completeCrewRun(result: SpawnSyncReturns<string>, stubDir: string): void {
  let failure: unknown
  let failed = false
  try {
    const envelope = parseCrewEnvelope(result)
    const launches = envelope.data?.launches
    if (launches === undefined) {
      if (envelope.ok) throw new Error(`crew up succeeded without a launch list: ${result.stdout}`)
    } else {
      for (const launch of launches) {
        if (!launch.launched) continue
        if (typeof launch.pid !== 'number' || !Number.isInteger(launch.pid) || launch.pid <= 0) {
          throw new Error(`crew up reported a live launch without a valid pid: ${JSON.stringify(launch)}`)
        }
        waitForProcessExit(launch.pid)
      }
    }
  } catch (error) {
    failed = true
    failure = error
  }
  let cleanup: unknown
  let cleanupFailed = false
  try {
    stopLaunchedStubs(stubDir)
  } catch (error) {
    cleanupFailed = true
    cleanup = error
  }
  if (failed && cleanupFailed) {
    throw new AggregateError([failure, cleanup], 'crew up failed and its launched stubs could not be cleaned up')
  }
  if (failed) throw failure
  if (cleanupFailed) throw cleanup
}

function runCrew(
  repo: string,
  stubDir: string,
  configHome: string,
  args: string[],
  tickets = 'local-1',
): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, [CLI_MAIN, 'crew', 'up', '--tickets', tickets, ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 120_000,
    env: {
      ...process.env,
      NO_COLOR: '1',
      ANVIL_CONFIG_HOME: configHome,
      // Isolated dispatch home: a crew launch now shares the dispatch coordination point,
      // and a test must never touch the operator's real order store.
      ANVIL_ORDER_HOME: `${repo}-orders`,
      // The stub records its own pid here, so cleanup does not depend on the envelope.
      ANVIL_FIXTURE_STUB_PID_DIR: join(stubDir, 'launched-pids'),
      PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}`,
    },
  })
  completeCrewRun(result, stubDir)
  return result
}

interface CrewEnvelope {
  ok: boolean
  data: {
    claims: Array<{ key: string; worktree: string }>
    launches: Array<{ key: string; launched: boolean; pid: number | null; detail: string }>
    failures: unknown[]
  }
}

describe('crew up --launch no longer warns about the plugin', () => {
  test('launches an `opencode` on PATH with a recorded v2 runner, and writes nothing stale', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.ok, true)
    assert.deepEqual(envelope.data.failures, [])
    assert.equal(envelope.data.launches.length, 1)
    assert.equal(envelope.data.launches[0]?.launched, true, 'the launch must succeed')
    assert.doesNotMatch(result.stderr as string, STALE_WARNING, 'the stale V1-plugin warning must be gone')
  })

  test('records the launched pid and clears the pending reservation', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--json'])
    assert.equal(result.status, 0, result.stderr)
    const registry = JSON.parse(readFileSync(join(repo, '.anvil', 'claims.json'), 'utf8')) as {
      claims: Array<{ agent?: { pid?: number; launchPending?: boolean } }>
    }
    const agent = registry.claims[0]?.agent
    assert.equal(typeof agent?.pid, 'number')
    assert.ok((agent?.pid ?? 0) > 0)
    assert.equal(agent?.launchPending, undefined)
  })

  test('an absolute path whose basename is `opencode` launches the same way', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--runner', stub.path, '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.ok, true)
    assert.equal(envelope.data.launches[0]?.launched, true)

    // The recorded runner version is still kept, because provenance outlives the warning
    // that used to read it.
    const registry = JSON.parse(readFileSync(join(repo, '.anvil', 'claims.json'), 'utf8')) as {
      claims: Array<{ agent?: { version?: string } }>
    }
    assert.equal(registry.claims[0]?.agent?.version, '2.3.0')
    assert.doesNotMatch(result.stderr as string, STALE_WARNING)
  })

  test('keeps JSON stdout clean, with no warning text in it', () => {
    for (const args of [['--launch', '--json']] as string[][]) {
      const repo = makeRepo()
      writeLocalTicket(repo)
      const stub = stubOpencode('2.3.0')
      const result = runCrew(repo, stub.dir, configHomeFor(repo), args)

      assert.equal(result.status, 0, result.stderr)
      assert.doesNotMatch(result.stdout as string, STALE_WARNING)
      // The stdout is still exactly one parseable envelope.
      assert.equal((JSON.parse(result.stdout) as CrewEnvelope).ok, true)
    }
  })

  test('a recorded v1 runner is still launched without a warning', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('1.18.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.data.launches[0]?.launched, true)
    assert.doesNotMatch(result.stderr as string, STALE_WARNING)
  })

  test('an unknown version is still launched without a warning', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('nightly build')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.data.launches[0]?.launched, true)
    assert.doesNotMatch(result.stderr as string, STALE_WARNING)
  })

  test('does not launch without --launch', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.deepEqual(envelope.data.launches, [])
  })

  test('a requested launch that does not start is a failure envelope and a nonzero exit', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), [
      '--launch',
      '--runner',
      'definitely-not-installed-runner-xyz',
      '--json',
    ])

    // Claims succeeded, but no requested agent started: that is not a success envelope.
    assert.equal(result.status, 6, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope & { error?: { code?: string } }
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error?.code, 'THRESHOLD_NOT_MET')
    assert.equal(envelope.data.launches.length, 1)
    assert.equal(envelope.data.launches[0]?.launched, false)
    // The proven no-spawn failure clears the durable reservation instead of stranding it.
    const registry = JSON.parse(readFileSync(join(repo, '.anvil', 'claims.json'), 'utf8')) as {
      claims: Array<{ agent?: { pid?: number; launchPending?: boolean } }>
    }
    assert.equal(registry.claims[0]?.agent?.launchPending, undefined)
    assert.equal(registry.claims[0]?.agent?.pid, undefined)
  })

  test('a launch whose only claim cannot be created is a failure envelope, not an empty success', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const configHome = configHomeFor(repo)
    // Claim it first without launching; the launch request must then be refused.
    const first = runCrew(repo, stub.dir, configHome, ['--json'])
    assert.equal(first.status, 0, first.stderr)

    const result = runCrew(repo, stub.dir, configHome, ['--launch', '--json'])
    assert.equal(result.status, 6, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope & { error?: { code?: string } }
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error?.code, 'THRESHOLD_NOT_MET')
    assert.deepEqual(envelope.data.claims, [])
    assert.deepEqual(envelope.data.launches, [])
    assert.equal(envelope.data.failures.length, 1, 'the refused claim is reported')
  })

  test('a partially refused multi-ticket launch keeps the started agent but fails the envelope', () => {
    const repo = makeRepo()
    writeLocalTicket(repo, '1')
    writeLocalTicket(repo, '2')
    const stub = stubOpencode('2.3.0')
    const configHome = configHomeFor(repo)
    // Occupy local-2 so only local-1 can be claimed.
    const first = runCrew(repo, stub.dir, configHome, ['--json'], 'local-2')
    assert.equal(first.status, 0, first.stderr)

    const result = runCrew(repo, stub.dir, configHome, ['--launch', '--json'], 'local-1,local-2')
    assert.equal(result.status, 6, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope & { error?: { code?: string } }
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error?.code, 'THRESHOLD_NOT_MET')
    // The partial success is preserved: one claim and its agent really exist.
    assert.equal(envelope.data.claims.length, 1)
    assert.equal(envelope.data.launches.length, 1)
    assert.equal(envelope.data.launches[0]?.launched, true)
    assert.equal(envelope.data.failures.length, 1)
  })

  test('a malformed envelope still cleans up a stub recorded by the stub itself', () => {
    const stubDir = temp('anvil-crew-launch-cleanup-')
    const pidDir = join(stubDir, 'launched-pids')
    recordDetachedGrandchild(pidDir, 300)

    const malformed = {
      pid: 1,
      output: [null, '{}', ''],
      stdout: '{}',
      stderr: '',
      status: 0,
      signal: null,
    } as SpawnSyncReturns<string>
    assert.throws(() => completeCrewRun(malformed, stubDir), /boolean ok/)
    // Cleanup ran in spite of the parse failure and awaited the recorded stub.
    const recorded = readdirSync(pidDir).map(Number)
    assert.equal(recorded.length, 1)
    assert.throws(
      () => process.kill(recorded[0] as number, 0),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
    )
  })

  test('a temporary root is kept when stub cleanup cannot be confirmed', () => {
    const root = temp('anvil-crew-launch-keep-')
    const pidDir = join(root, 'launched-pids')
    recordDetachedGrandchild(pidDir, 60_000)
    const pid = Number(readdirSync(pidDir)[0])

    try {
      assert.throws(
        () =>
          cleanupTempRoot(root, () => {
            throw new Error('cannot confirm termination')
          }),
        /could not confirm cleanup/,
      )
      assert.equal(existsSync(root), true, 'an unconfirmed cleanup must not delete the root')
    } finally {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
    // Once the stub is confirmed gone, the same root can be removed.
    cleanupTempRoot(root)
    assert.equal(existsSync(root), false)
  })
})
