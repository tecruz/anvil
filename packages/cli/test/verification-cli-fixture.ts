/**
 * A reusable built-CLI fixture for verification integration tests.
 *
 * The product under test is the bundled `dist/cli.js`, invoked through `process.execPath`.
 * A source fallback would hide a bundling problem, so a missing build is an error here.
 *
 * The repository is real: real Git, real linked worktrees and real local tickets. Only the
 * network forge is replaced -- `gh` by an executable shim, and the actual push by a
 * rejecting `pre-receive` hook on the local bare remote. Native Git stays on `PATH` for
 * ordinary repository operations, so production argument validation (which refuses some
 * arguments when the resolved executable is a `.cmd` shim) sees exactly the real binary.
 * Everything the fixture creates lives under one temporary directory, removed by
 * {@link VerificationCliFixture.cleanup}.
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evidenceStore, verificationEvidencePath } from '../src/commands/crew.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
export const CLI_BUNDLE = resolve(TEST_DIR, '..', 'dist', 'cli.js')

/** How long bounded termination and directory removal may take before giving up. */
const TERMINATION_BOUND_MS = 5_000

export interface CliEnvelope {
  schemaVersion?: number
  ok: boolean
  command?: string
  data?: Record<string, unknown>
  error?: {
    code?: string
    message?: string
    hint?: string
    details?: Record<string, unknown>
  }
}

export interface CliRun {
  args: string[]
  status: number
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  /** The parsed JSON envelope, when the command emitted one. */
  envelope: CliEnvelope | null
}

export interface DeclaredCommand {
  kind: string
  cmd: string
  dir: string
}

export interface VerificationCliFixtureOptions {
  /** Declared verification commands. Defaults to the identical web/api `node check.cjs` plan. */
  commands?: DeclaredCommand[]
  /** Extra files committed into the repository before the claims are made. */
  files?: Record<string, string>
  /** Whether `features.requireCurrentVerification` is on. Defaults to true. */
  requireCurrentVerification?: boolean
  /** Whether `features.probeCommands` is on. Defaults to false. */
  probeCommands?: boolean
  /** The stderr the rejecting push transport writes when it is reached. */
  pushSentinel?: string
  /** Number of local tickets, and therefore claims, to create. Defaults to 2. */
  claims?: number
  /** Per-invocation timeout for the built CLI. */
  timeoutMs?: number
}

export interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /**
   * Hold the bounded timeout until this settles.
   *
   * Startup readiness and the termination deadline are separate: waiting for artifacts a
   * child publishes must not consume the time allowed for a stopped invocation to close.
   */
  timeoutAfter?: Promise<unknown>
}

export interface VerificationCliFixture {
  base: string
  repo: string
  remote: string
  worktreeRoot: string
  binDir: string
  ticketsDir: string
  pushLog: string
  ghLog: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** Real Git, never a recording shim. */
  git(cwd: string, ...args: string[]): string
  run(args: string[], options?: RunOptions): Promise<CliRun>
  runJson(args: string[], options?: RunOptions): Promise<CliRun & { envelope: CliEnvelope }>
  claims(): Array<{ key: string; worktreePath: string }>
  worktreeFor(key: string): string
  pushAttempts(): string[]
  ghAttempts(): string[]
  evidencePath(): string | null
  evidenceLockPath(): string
  readEvidence(): unknown[]
  readEvidenceText(): string | null
  writeEvidence(records: unknown[]): void
  /** Terminate every tracked child tree and confirm closure, without removing the root. */
  terminate(): Promise<void>
  cleanup(): Promise<void>
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, 'utf8')
  chmodSync(path, 0o755)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function cleanGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env }
  for (const key of Object.keys(copy)) {
    if (key.toUpperCase().startsWith('GIT_')) delete copy[key]
  }
  return copy
}

/**
 * Injectable platform controls for the teardown regressions.
 *
 * The Windows `taskkill` branch cannot be reached on POSIX by injecting a failing
 * `process.kill`, so the branch's inputs are parameters here: a regression can exercise
 * either platform's failure path on every host without spawning a real process.
 */
export interface TerminationDependencies {
  /** Platform whose termination strategy is used. Defaults to the real one. */
  platform?: NodeJS.Platform
  /** The Windows tree killer. Defaults to spawning the real `taskkill`. */
  spawnTaskkill?: (pid: number) => ChildProcess
  /** The POSIX signal function. Defaults to `process.kill`. */
  kill?: typeof process.kill
  /** Bound for one termination attempt. */
  boundMs?: number
}

/**
 * Kill one child and, where the platform offers it, its whole process tree.
 *
 * POSIX children are started as their own process group, so a negative PID reaches every
 * descendant that could still hold the inherited pipes. Windows uses `taskkill /T`.
 * Termination is attempted even when the leader has already exited: `exit` is not
 * `close`, and descendants may keep the inherited descriptors open. The wait for closure
 * is bounded, and an unproven closure is an error -- never silently treated as clean.
 */
export async function terminateChild(
  child: ChildProcess,
  closed: Promise<void>,
  dependencies: TerminationDependencies = {},
): Promise<void> {
  const platform = dependencies.platform ?? process.platform
  const boundMs = dependencies.boundMs ?? TERMINATION_BOUND_MS
  const kill = dependencies.kill ?? process.kill
  if (platform === 'win32' && child.pid !== undefined) {
    const pid = child.pid
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const killer =
        dependencies.spawnTaskkill !== undefined
          ? dependencies.spawnTaskkill(pid)
          : spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            })
      let timer: ReturnType<typeof setTimeout> | undefined
      let settled = false
      const settle = (error?: Error): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        if (error === undefined) resolvePromise()
        else rejectPromise(error)
      }
      timer = setTimeout(() => {
        try {
          killer.kill('SIGKILL')
        } catch {
          // Already gone.
        }
        settle(new Error(`taskkill for the fixture child ${pid} did not finish within ${boundMs}ms`))
      }, boundMs)
      killer.on('close', (code) => {
        // 128 is taskkill's "no such process": already gone is a confirmed absence.
        if (code === 0 || code === 128) settle()
        else settle(new Error(`taskkill for the fixture child ${pid} exited with ${String(code)}`))
      })
      killer.on('error', (error) => {
        settle(new Error(`taskkill for the fixture child ${pid} failed: ${error.message}`))
      })
    })
  } else if (child.pid !== undefined) {
    const pid = child.pid
    try {
      // The child leads its own process group when detached. Signal the group even if
      // the leader is gone, because its descendants may still be running.
      kill(-pid, 'SIGKILL')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // `ESRCH` is the one error that proves the whole group is gone. Anything else
      // (notably `EPERM`) means members may still exist, so falling back to the leader
      // alone would claim a teardown that was not established.
      if (code !== 'ESRCH') {
        throw new Error(
          `the fixture process group ${pid} could not be terminated (${code ?? String(error)}); descendants may still be running`,
        )
      }
    }
  } else {
    try {
      child.kill('SIGKILL')
    } catch {
      // Already gone.
    }
  }
  const confirmed = await Promise.race([closed.then(() => true), delay(boundMs).then(() => false)])
  if (!confirmed) {
    throw new Error(`the fixture child ${String(child.pid)} did not close within ${boundMs}ms after termination`)
  }
}

function parseEnvelope(stdout: string): CliEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(stdout.trim())
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (typeof record.ok !== 'boolean') return null
    return record as unknown as CliEnvelope
  } catch {
    return null
  }
}

/**
 * Create an isolated repository with linked worktrees and local tickets.
 *
 * Claims are made by the built CLI itself (`crew up`), then each worktree gets one commit
 * beyond its base so it is a clean, shippable branch rather than the base commit.
 */
export async function createVerificationCliFixture(
  options: VerificationCliFixtureOptions = {},
): Promise<VerificationCliFixture> {
  if (!existsSync(CLI_BUNDLE)) {
    throw new Error(`the built CLI is required at ${CLI_BUNDLE}; run \`npm run build\` before this test`)
  }
  const base = mkdtempSync(join(tmpdir(), 'anvil-verification-cli-'))
  // Every live child with the promise that settles on its `close`, plus its independent
  // teardown state. A leader's close proves nothing about descendants, so an in-flight or
  // failed termination is never erased by it.
  interface TrackedChild {
    child: ChildProcess
    closed: Promise<void>
    /** The in-flight teardown, if any. Reset when it settles so a later cleanup retries. */
    termination: Promise<void> | null
    /** The last teardown failure, kept until a retry succeeds. */
    failure: Error | null
  }
  const children = new Set<TrackedChild>()
  const terminateTracked = (entry: TrackedChild): Promise<void> => {
    if (entry.termination !== null) return entry.termination
    const attempt = terminateChild(entry.child, entry.closed).then(
      () => {
        entry.termination = null
        entry.failure = null
        // Only a confirmed teardown untracks the child.
        children.delete(entry)
      },
      (error: unknown) => {
        entry.termination = null
        entry.failure = error instanceof Error ? error : new Error(String(error))
        throw entry.failure
      },
    )
    entry.termination = attempt
    return attempt
  }
  const terminateAll = async (): Promise<void> => {
    const failures: Error[] = []
    await Promise.all(
      [...children].map(async (entry) => {
        try {
          await terminateTracked(entry)
        } catch (error) {
          failures.push(error instanceof Error ? error : new Error(String(error)))
        }
      }),
    )
    if (failures.length > 0) {
      throw new Error(
        `could not confirm termination of ${failures.length} fixture child process(es); the fixture root is kept: ${failures
          .map((error) => error.message)
          .join('; ')}`,
      )
    }
  }
  const cleanupBase = async (): Promise<void> => {
    await terminateAll()
    // Bounded retries: on Windows an inherited handle can delay removal for a moment.
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }

  try {
    const repo = join(base, 'repo')
    const remote = join(base, 'remote.git')
    const worktreeRoot = join(base, 'worktrees')
    const ticketsDir = join(base, 'tickets')
    const binDir = join(base, 'bin')
    const home = join(base, 'home')
    const configHome = join(base, 'config-home')
    const orderHome = join(base, 'order-home')
    const pushLog = join(base, 'pushes.log')
    const ghLog = join(base, 'gh.log')
    const gitConfig = join(base, 'gitconfig')
    const timeoutMs = options.timeoutMs ?? 120_000
    const pushSentinel = options.pushSentinel ?? 'refusing network push in fixture'
    for (const dir of [repo, worktreeRoot, ticketsDir, binDir, home, configHome, orderHome]) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(gitConfig, '', 'utf8')
    writeFileSync(pushLog, '', 'utf8')
    writeFileSync(ghLog, '', 'utf8')

    const inherited = cleanGitEnv(process.env)
    for (const key of Object.keys(inherited)) {
      if (key.toLowerCase() === 'path') delete inherited[key]
    }
    const env: NodeJS.ProcessEnv = {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: configHome,
      ANVIL_CONFIG_HOME: configHome,
      ANVIL_ORDER_HOME: orderHome,
      ANVIL_TICKETS_DIR: ticketsDir,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ANVIL_FIXTURE_PUSH_LOG: pushLog,
      ANVIL_FIXTURE_GH_LOG: ghLog,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    }

    const git = (cwd: string, ...args: string[]): string =>
      // Bounded: a stuck Git (a credential prompt, a hung hook) must fail the fixture, not
      // hold the whole test run open forever.
      execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 120_000 })
    const evidenceFilePath = (): string => {
      const store = evidenceStore(repo)
      if (store === null) throw new Error('the fixture repository has no readable Git metadata')
      return verificationEvidencePath(store)
    }

    // Only `gh` is shimmed. Git is the real executable for every operation; the actual push
    // is observed and refused by the remote's pre-receive hook instead of a PATH wrapper.
    if (process.platform === 'win32') {
      // No parenthesized conditional block: cmd.exe parses unescaped `)` in an echoed
      // message as the end of the block.
      writeExecutable(
        join(binDir, 'gh.cmd'),
        [
          '@echo off',
          'if "%~1"=="auth" if "%~2"=="status" goto auth',
          'echo gh %*>>"%ANVIL_FIXTURE_GH_LOG%"',
          'echo unexpected forge operation in fixture: gh %* 1>&2',
          'exit /b 1',
          ':auth',
          'echo Logged in to github.com account fixture (oauth_token)',
          'exit /b 0',
          '',
        ].join('\r\n'),
      )
    } else {
      writeExecutable(
        join(binDir, 'gh'),
        [
          '#!/bin/sh',
          'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
          '  echo "Logged in to github.com account fixture (oauth_token)"',
          '  exit 0',
          'fi',
          'printf \'gh\\t%s\\n\' "$*" >> "$ANVIL_FIXTURE_GH_LOG"',
          'echo "unexpected forge operation in fixture: gh $*" >&2',
          'exit 1',
          '',
        ].join('\n'),
      )
    }

    const commands: DeclaredCommand[] = options.commands ?? [
      { kind: 'testFast', cmd: 'node check.cjs', dir: 'web' },
      { kind: 'test', cmd: 'node check.cjs', dir: 'api' },
    ]
    const files: Record<string, string> = options.files ?? {
      'web/check.cjs': 'process.exit(0)\n',
      'api/check.cjs': 'process.exit(1)\n',
    }
    git(repo, 'init', '-q', '--initial-branch=main')
    git(repo, 'config', 'user.email', 'fixture@example.invalid')
    git(repo, 'config', 'user.name', 'Anvil Fixture')
    writeFileSync(join(repo, 'README.md'), '# fixture repository\n', 'utf8')
    writeFileSync(
      join(repo, 'anvil.config.json'),
      `${JSON.stringify(
        {
          features: {
            probeCommands: options.probeCommands ?? false,
            requireCurrentVerification: options.requireCurrentVerification ?? true,
          },
          git: { worktreeRoot },
          project: { commands },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    for (const [rel, content] of Object.entries(files)) {
      const path = join(repo, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf8')
    }
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'fixture base')
    git(repo, 'init', '-q', '--bare', remote)
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-q', 'origin', 'main')

    // Installed after the fixture's own seed push. The hook records each attempted ref
    // update and refuses it, which is the only network boundary the tests need.
    const hook = join(remote, 'hooks', 'pre-receive')
    writeExecutable(
      hook,
      [
        '#!/bin/sh',
        'status=0',
        'while read -r old new ref; do',
        '  printf \'push\\t%s:%s\\n\' "$new" "$ref" >> "$ANVIL_FIXTURE_PUSH_LOG"',
        '  status=1',
        'done',
        `echo "${pushSentinel.replace(/["\\$`]/g, '\\$&')}" >&2`,
        'exit $status',
        '',
      ].join('\n'),
    )

    const claimCount = options.claims ?? 2
    for (let id = 1; id <= claimCount; id++) {
      writeFileSync(
        join(ticketsDir, `${id}.md`),
        [
          '---',
          `title: "Fixture task ${id}"`,
          'state: todo',
          '---',
          '',
          `# Fixture task ${id}`,
          '',
          'Do the thing.',
          '',
        ].join('\n'),
        'utf8',
      )
    }

    const run = (args: string[], runOptions: RunOptions = {}): Promise<CliRun> =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [CLI_BUNDLE, ...args], {
          cwd: runOptions.cwd ?? repo,
          env: runOptions.env ?? env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // A POSIX process group lets termination reach descendants that hold the pipes.
          detached: process.platform !== 'win32',
        })
        const closed = new Promise<void>((resolveClosed) => child.once('close', () => resolveClosed()))
        const entry: TrackedChild = { child, closed, termination: null, failure: null }
        children.add(entry)
        let stdout = ''
        let stderr = ''
        let timedOut = false
        let settled = false
        let timer: NodeJS.Timeout | undefined
        const armTimeout = (): void => {
          if (settled || timer !== undefined) return
          const timeout = runOptions.timeoutMs ?? timeoutMs
          timer = setTimeout(() => {
            timedOut = true
            // Bounded tree termination owns this invocation's outcome: it settles first,
            // and a failed teardown is reported as such (the child stays tracked, so final
            // cleanup retries it and keeps the root until termination is established).
            void terminateTracked(entry).then(
              () => {
                if (settled) return
                settled = true
                rejectPromise(new Error(`anvil ${args.join(' ')} exceeded ${String(timeout)}ms\n${stdout}\n${stderr}`))
              },
              (error: unknown) => {
                if (settled) return
                settled = true
                rejectPromise(error instanceof Error ? error : new Error(String(error)))
              },
            )
          }, timeout)
        }
        if (runOptions.timeoutAfter === undefined) armTimeout()
        else void runOptions.timeoutAfter.then(armTimeout, armTimeout)
        child.stdout?.setEncoding('utf8')
        child.stderr?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => {
          stdout += chunk
        })
        child.stderr?.on('data', (chunk: string) => {
          stderr += chunk
        })
        child.on('error', (error) => {
          if (timer !== undefined) clearTimeout(timer)
          if (settled) return
          settled = true
          // An error alone does not prove the process is gone. Keep tracking it so cleanup
          // terminates it and confirms closure before deleting anything.
          entry.failure = error
          rejectPromise(error)
        })
        child.on('close', (status, signal) => {
          if (timer !== undefined) clearTimeout(timer)
          // A timed-out invocation is settled by its termination chain, and a pending or
          // failed teardown outlives this leader's close. Only an ordinary close with
          // nothing left to prove untracks the child.
          if (timedOut || entry.termination !== null || entry.failure !== null) return
          children.delete(entry)
          if (settled) return
          settled = true
          const result: CliRun = {
            args,
            status: status ?? -1,
            signal,
            stdout,
            stderr,
            envelope: parseEnvelope(stdout),
          }
          resolvePromise(result)
        })
      })

    const fixture: VerificationCliFixture = {
      base,
      repo,
      remote,
      worktreeRoot,
      binDir,
      ticketsDir,
      pushLog,
      ghLog,
      env,
      timeoutMs,
      git,
      run,
      async runJson(args, runOptions) {
        const result = await run(args, runOptions)
        if (result.envelope === null) {
          throw new Error(`anvil ${args.join(' ')} emitted no JSON envelope\n${result.stdout}\n${result.stderr}`)
        }
        return { ...result, envelope: result.envelope }
      },
      claims() {
        const path = join(repo, '.anvil', 'claims.json')
        if (!existsSync(path)) return []
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
          claims?: Array<{ key?: unknown; worktreePath?: unknown; state?: unknown }>
        }
        return (parsed.claims ?? [])
          .filter((claim) => claim.state === 'active')
          .map((claim) => ({ key: String(claim.key), worktreePath: String(claim.worktreePath) }))
      },
      worktreeFor(key) {
        const claim = fixture.claims().find((entry) => entry.key === key)
        if (claim === undefined) throw new Error(`the fixture has no active claim ${key}`)
        return claim.worktreePath
      },
      pushAttempts() {
        return readFileSync(pushLog, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim() !== '')
      },
      ghAttempts() {
        return readFileSync(ghLog, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim() !== '')
      },
      evidencePath() {
        const path = evidenceFilePath()
        return existsSync(path) ? path : null
      },
      evidenceLockPath() {
        return join(repo, '.anvil', 'verification-evidence.lock')
      },
      readEvidence() {
        const path = evidenceFilePath()
        if (!existsSync(path)) return []
        try {
          const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
          return Array.isArray(parsed) ? parsed : []
        } catch {
          return []
        }
      },
      readEvidenceText() {
        const path = evidenceFilePath()
        return existsSync(path) ? readFileSync(path, 'utf8') : null
      },
      writeEvidence(records) {
        const path = evidenceFilePath()
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, `${JSON.stringify(records, null, 2)}\n`, 'utf8')
      },
      terminate: terminateAll,
      cleanup: cleanupBase,
    }

    if (claimCount > 0) {
      const tickets = Array.from({ length: claimCount }, (_, index) => `local-${index + 1}`)
      const up = await fixture.runJson(['crew', 'up', '--tickets', tickets.join(','), '--json'])
      if (up.status !== 0 || up.envelope.ok !== true) {
        throw new Error(`the fixture could not create claims (exit ${String(up.status)})\n${up.stdout}\n${up.stderr}`)
      }
    }
    // One commit beyond each claim's base, so the branch is clean and ship has something to
    // diff and push. The file name is per-worktree so the commits are distinct.
    for (const claim of fixture.claims()) {
      writeFileSync(join(claim.worktreePath, `work-${claim.key}.txt`), `${claim.key}\n`, 'utf8')
      git(claim.worktreePath, 'add', '.')
      git(claim.worktreePath, 'commit', '-q', '-m', `work for ${claim.key}`)
    }
    return fixture
  } catch (error) {
    // Covers the first filesystem operation onwards: a failed Git setup or claim creation
    // still terminates children and removes the temporary root with bounded retries. When
    // termination cannot be confirmed, both the setup failure and the cleanup failure are
    // reported and the root is kept for inspection.
    try {
      await cleanupBase()
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'the verification CLI fixture failed and its cleanup could not be confirmed',
      )
    }
    throw error
  }
}
