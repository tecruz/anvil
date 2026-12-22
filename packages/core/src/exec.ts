/**
 * Cross-platform process execution.
 *
 * The rule everywhere else in anvil is "never through a shell", because ticket text, branch
 * names and commit bodies are all attacker-controlled in a repo you do not own. That rule
 * has one unavoidable exception on **Windows**, and this module is where it is handled.
 *
 * The problem: on Windows, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `mvn`, `gradlew.bat` and
 * friends are `.cmd`/`.bat` shims, not executables. Node's `uv_spawn` does not resolve
 * PATHEXT, so `execFile('npm', ...)` fails with ENOENT. This is not hypothetical -- it
 * breaks every verify command, every `gh` call and every agent launch on Windows.
 *
 * The temptation is `shell: true`, which reopens command injection: a PR body or a ticket
 * title containing `; whoami` would execute. So instead:
 *
 *  1. Resolve the binary on PATH ourselves, trying each PATHEXT extension.
 *  2. If it is a real executable (`.exe`, `.com`), `execFile` it directly with an argument
 *     array. Nothing is re-parsed, so nothing can be injected. This is the path taken by
 *     `gh` and `git` on Windows, so most calls never reach step 3.
 *  3. If it is a shim (`.cmd`, `.bat`), `cmd.exe` is unavoidable -- the OS has no other way
 *     to run one. The command line is then built by quoting every argument, and any
 *     argument containing a character cmd would treat as a metacharacter is **refused**
 *     rather than escaped.
 *
 * Step 3's last part is the important design decision: refuse, do not attempt to escape.
 * A metacharacter that we cannot prove is inert is an error with a clear message, not a
 * best-effort string. The tool would rather decline to run a command than run the wrong
 * one.
 */

import { type ChildProcess, execFile, type StdioOptions, spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { AnvilError, ErrorCode } from './errors.ts'
import {
  cancellationHooks,
  decideWindowsTreeKill,
  noteWindowsShepherdFallback,
  parseWindowsShepherdUnavailable,
  systemRootPath,
  type WindowsRunPlan,
  type WindowsShepherdTarget,
} from './windows-job.ts'

export { cancellationHooks, windowsTreeKillMode } from './windows-job.ts'

const execFileAsync = promisify(execFile)

export interface ProcessResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface RunProcessOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  maxBuffer?: number
  timeoutMs?: number
  /**
   * Cancels the run.
   *
   * A caller can stop waiting (an interrupted agent tool, a cancelled command) without leaving
   * the process running. An abort rejects with an `AbortError` (`ABORT_ERR`) rather than an
   * exit code: a cancelled command did not finish, so its caller has to decide what that
   * means instead of reading a made-up status.
   *
   * Omitting the signal keeps the original implementation, byte for byte.
   */
  signal?: AbortSignal
  /**
   * Called once with the direct child's pid as soon as it exists, before any output is
   * read. It must not throw.
   *
   * On Windows with the job-object shepherd the direct child is the shepherd, not the
   * target, so a recorded pid means "this tree may be running", never "this is the agent".
   */
  onSpawn?: (pid: number | undefined) => void
  /**
   * Extra file descriptors to keep open in the child, as child fds 3, 4, ... in order.
   *
   * A launch uses this to hand a pinned directory descriptor to a sandbox helper, so the
   * helper binds the verified filesystem instance rather than a path that can be renamed
   * under it. A spawn path is used even without a signal, because `execFile` cannot
   * express extra descriptors.
   */
  passFds?: readonly number[]
  /**
   * Observe child output as it is read, one decoded chunk at a time.
   *
   * The observer is bounded by the same per-stream `maxBuffer` as the retained result: it
   * sees what was captured, never an unbounded transcript of its own. It must not throw;
   * an exception is isolated so a broken observer cannot fail or hang the run. Asking for
   * an observer uses the cancellable spawn path, which is the only one that reports
   * incremental output.
   */
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void
  /** Overridable for tests. Defaults to the real platform. */
  platform?: NodeJS.Platform
}

/** Extensions Windows treats as executable, in PATHEXT order. */
export const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat'] as const

/**
 * Characters cmd.exe interprets even inside double quotes, or that break quoting.
 *
 * `%` is excluded on purpose: it survives quoting and still triggers variable expansion,
 * but it is legitimate in real commands (`%PATH%`, npm's `%npm_config_*%`), and the
 * arguments reaching here are script names and flags from manifests, not prose. Excluding
 * it would refuse `mvn -Dfoo=%bar%` for no safety gain. `!` and backtick and caret are
 * refused because they are expansion metacharacters with no legitimate use here.
 */
const UNSAFE_ARG_CHARS = /["&|<>^`!\0\r\n]/

export function isUnsafeArgument(arg: string): boolean {
  return UNSAFE_ARG_CHARS.test(arg)
}

/**
 * Quote one argument for a cmd.exe command line.
 *
 * Only called for arguments that already passed `isUnsafeArgument`, so this is about
 * correctness (spaces, wildcards, parens) rather than safety.
 */
export function quoteForCmd(arg: string): string {
  if (arg === '') return '""'
  if (/^[A-Za-z0-9_.:/\\=@,+%-]+$/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"')}"`
}

function buildCmdLine(bin: string, args: readonly string[]): string {
  // The binary path is quoted too, not just the arguments. On a default Windows install
  // that path is `C:\Program Files\nodejs\npm.cmd`, and an unquoted command line makes
  // cmd treat `C:\Program` as the program.
  return [quoteForCmd(bin), ...args.map(quoteForCmd)].join(' ')
}

/**
 * The argv for launching a shim through cmd.exe.
 *
 * Two Windows quirks have to be satisfied at once, and both are load-bearing:
 *
 *  1. **Node escapes embedded quotes.** By default, `execFile` turns a `"` in an argument
 *     into `\"` on the way to CreateProcess, so cmd receives a literal backslash-quote and
 *     reports `'"C:\Program Files\...\npm.CMD"' is not recognized`, quotes included.
 *     `windowsVerbatimArguments` passes argv through untouched, which is what lets the
 *     real quoting reach cmd.
 *  2. **Do not pass `/s`.** With `/s`, cmd strips the first and last quote of the command
 *     line, which removes the *inner* quotes around a spaced path instead of the outer
 *     pair. `/d /c` with one wrapping pair of quotes is the shape that works.
 *
 * The wrapping quotes are required for the spaced path; the inner ones are what make cmd
 * treat `C:\Program Files\...` as a single program.
 */
function cmdShimArgs(bin: string, args: readonly string[]): string[] {
  return ['/d', '/c', `"${buildCmdLine(bin, args)}"`]
}

/** Split a PATH entry list, honouring PATHEXT. */
function pathExtensions(env: NodeJS.ProcessEnv): string[] {
  const pathext = env.PATHEXT
  if (pathext === undefined || pathext === '') return [...WINDOWS_EXECUTABLE_EXTENSIONS]
  return pathext.split(';').filter((e) => e !== '')
}

export interface ResolvedCommand {
  /** The path to execute. */
  path: string
  /** True when the target is a cmd/bat shim and must be launched through cmd.exe. */
  isShim: boolean
}

/**
 * Find a command on PATH.
 *
 * On Windows this is the step `execFile` refuses to do. On other platforms it just checks
 * that the thing exists before we bother spawning.
 */
export function resolveCommand(
  bin: string,
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): ResolvedCommand | null {
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform

  // An explicit path is used as given, if it is a file.
  if (bin.includes('/') || bin.includes('\\') || isAbsolute(bin)) {
    if (!isExecutableFile(bin)) return null
    const isShim = platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
    return { path: bin, isShim }
  }

  const pathValue = env.PATH ?? env.Path ?? ''
  const dirs = pathValue.split(delimiter).filter((d) => d !== '')

  if (platform !== 'win32') {
    for (const dir of dirs) {
      const candidate = join(dir, bin)
      if (isExecutableFile(candidate)) return { path: candidate, isShim: false }
    }
    return null
  }

  for (const dir of dirs) {
    for (const ext of pathExtensions(env)) {
      const candidate = join(dir, `${bin}${ext}`)
      if (isExecutableFile(candidate)) return { path: candidate, isShim: /\.(cmd|bat)$/i.test(ext) }
    }
  }
  return null
}

/**
 * Refuse an argument that cmd would interpret, rather than trying to escape it.
 *
 * Escaping is the wrong tool here: the arguments include ticket titles, PR bodies and file
 * paths, all of which are user input, and a tool that runs the wrong command is worse than
 * one that declines. The refusal names the argument so it is obvious which value to fix.
 */
function assertSafeArgument(arg: string, bin: string, platform: NodeJS.Platform): void {
  if (!isUnsafeArgument(arg)) return
  const detail =
    platform === 'win32'
      ? 'an argument contains a character Windows cmd would interpret'
      : 'an argument contains a character that would need shell escaping'
  throw new AnvilError(ErrorCode.Usage, `Refusing to run \`${bin}\`: ${detail}: ${JSON.stringify(arg)}`, {
    hint: 'This is a shell-metacharacter safety check, not a bug. anvil only runs commands whose arguments it can verify are inert.',
  })
}

/**
 * The argv for launching a binary in a way that does not wait for it.
 *
 * Same shim handling as {@link runProcess}, and for the same reason: `spawn('opencode')`
 * fails with ENOENT on Windows because the npm-installed `opencode` is a `.CMD` shim.
 * An agent launcher that silently fails to start is worse than one that refuses, because
 * the crew reports success and nothing is working.
 */
export function spawnArgv(
  bin: string,
  args: readonly string[] = [],
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): { file: string; args: string[]; resolved: ResolvedCommand } {
  const platform = opts.platform ?? process.platform
  const resolved = resolveCommand(bin, {
    ...(opts.env === undefined ? {} : { env: opts.env }),
    platform,
  })
  if (resolved === null) {
    throw new AnvilError(ErrorCode.ToolMissing, `Command not found: ${bin}`, {
      hint: hintFor(bin, platform),
    })
  }
  if (resolved.isShim) {
    for (const arg of args) assertSafeArgument(arg, bin, platform)
  }
  const env = opts.env ?? process.env
  const file = resolved.isShim ? (env.ComSpec ?? 'cmd.exe') : resolved.path
  const spawnArgs = resolved.isShim ? cmdShimArgs(resolved.path, args) : [...args]
  return { file, args: spawnArgs, resolved }
}

/** True when a launch needs `windowsVerbatimArguments` to keep its quoting intact. */
export function needsVerbatimArguments(
  bin: string,
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): boolean {
  const platform = opts.platform ?? process.platform
  const resolved = resolveCommand(bin, {
    ...(opts.env === undefined ? {} : { env: opts.env }),
    platform,
  })
  // Not `resolved?.isShim`: this returns `boolean`, and an optional chain would widen it
  // to `boolean | undefined` -- a lie about a question that always has an answer.
  if (resolved === null) return false
  return resolved.isShim
}

/** The per-stream cap `execFile` applies when `maxBuffer` is omitted. */
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024

/** How long the Windows tree-kill helper may run before the direct child is used instead. */
const TASKKILL_DEADLINE_MS = 5_000

/**
 * Spawn errno codes that mean the shepherd executable never started the target, so retrying
 * through the fallback cannot run the command twice. `UNKNOWN` is what Windows returns for
 * several antivirus and policy blocks.
 */
const SPAWN_FALLBACK_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'UNKNOWN'])

/**
 * The error a cancelled run produces.
 *
 * `execFile` rejects an aborted call with this shape, and callers branch on the name rather
 * than the message, so a pre-spawn abort has to look the same as a mid-run one.
 */
function abortError(): Error {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

/** An abort that happened before any child existed: nothing can still be running. */
function preSpawnAbortError(): Error {
  return markProcessTermination(abortError(), { preSpawn: true })
}

/**
 * The absolute path to Windows' own `taskkill.exe`.
 *
 * A bare `taskkill` is resolved against PATH, so a checkout-local `taskkill.exe` could win
 * and be run in the caller's place. The system copy lives under `%SystemRoot%\System32`;
 * `C:\Windows` is the fallback when the variable is absent or is not a drive-absolute path.
 */
export function systemTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return `${systemRootPath(env)}\\System32\\taskkill.exe`
}

function isLive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

/** Whether a bounded teardown positively established that the process tree stopped. */
export type TeardownResult = 'established' | 'uncertain'

/** The code on the error a run rejects with when teardown could not be established. */
export const TEARDOWN_UNCERTAIN_CODE = 'TEARDOWN_UNCERTAIN'

/**
 * What a runner error proves about the process it ran.
 *
 * This is the affirmative, structured fact a caller may classify an abort, a timeout or an
 * output cap with. It is deliberately not derived from an error message: arbitrary text
 * that happens to say "aborted" or "timed out" proves nothing about a process tree, and a
 * caller that treats it as proof can release a claim while a child is still running.
 */
export interface ProcessTerminationFacts {
  /** No child process existed, so there is nothing that could still be running. */
  readonly preSpawn?: boolean
  /** The child never started (a spawn failure), so there is nothing that could still be running. */
  readonly spawnFailed?: boolean
  /** A bounded teardown positively proved the direct child and its process group stopped. */
  readonly teardown?: 'established'
}

/**
 * The key the facts live under.
 *
 * A module-private symbol, not a string field: an unrelated error cannot acquire these
 * facts by naming a property, and code outside this module gets them only by calling
 * {@link markProcessTermination}.
 */
const PROCESS_TERMINATION = Symbol('anvil.core.process-termination')

/**
 * Attach structured termination facts to an error.
 *
 * Exported for the runner itself and for tests that stand in for it: a caller classifying
 * a run outcome uses {@link processTerminationEstablished}, never an error message.
 */
export function markProcessTermination<T extends Error>(error: T, facts: ProcessTerminationFacts): T {
  const existing = processTerminationFacts(error)
  Object.defineProperty(error, PROCESS_TERMINATION, {
    value: Object.freeze({ ...existing, ...facts }),
    configurable: true,
  })
  return error
}

/** The structured termination facts an error carries, if any. */
export function processTerminationFacts(error: unknown): ProcessTerminationFacts | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const facts = (error as Record<symbol, unknown>)[PROCESS_TERMINATION]
  if (facts === null || typeof facts !== 'object') return undefined
  return facts as ProcessTerminationFacts
}

/**
 * True only when the error affirmatively proves that nothing it started is still running.
 *
 * A pre-spawn abort and a spawn failure prove that no child existed. A cancellation,
 * timeout or output cap proves it only after the bounded teardown established that the
 * direct child and its process group are gone.
 */
export function processTerminationEstablished(error: unknown): boolean {
  const facts = processTerminationFacts(error)
  if (facts === undefined) return false
  return facts.preSpawn === true || facts.spawnFailed === true || facts.teardown === 'established'
}

/**
 * The rejection for a cancellation whose process-tree termination could not be proved.
 *
 * It keeps the original termination reason as its cause, so a caller can still tell an
 * abort from a timeout from an output cap, while the outer code says what is uncertain:
 * the child or one of its descendants may still be running. It deliberately carries no
 * termination facts of its own -- the reason's facts are not proof for the tree.
 */
function teardownUncertainError(reason: Error): Error {
  return Object.assign(new Error(`Process-tree termination could not be established after: ${reason.message}`), {
    name: 'TeardownUncertainError',
    code: TEARDOWN_UNCERTAIN_CODE,
    cause: reason,
  })
}

/**
 * How long a teardown may spend proving that the direct child and its POSIX process group
 * are gone. A signal only asks; this bound is what separates "sent" from "established".
 */
const TEARDOWN_ESTABLISH_DEADLINE_MS = 2_000

function teardownDeadlineMs(): number {
  return cancellationHooks.teardownDeadlineMs ?? TEARDOWN_ESTABLISH_DEADLINE_MS
}

function directChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** Wait, bounded, for the direct child's actual exit. A successful signal is not an exit. */
function waitForDirectChildExit(child: ChildProcess, deadlineMs: number): Promise<boolean> {
  if (directChildExited(child)) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (exited: boolean): void => {
      if (done) return
      done = true
      clearTimeout(deadline)
      child.removeListener('exit', onExit)
      resolve(exited)
    }
    const onExit = (): void => finish(true)
    const deadline = setTimeout(() => finish(directChildExited(child)), deadlineMs)
    child.once('exit', onExit)
    // An exit that landed between the first check and the listener would otherwise wait
    // out the deadline for an event that already happened.
    if (directChildExited(child)) finish(true)
  })
}

/** Whether the process group is gone. Only `ESRCH` proves that; `EPERM` means it exists. */
function processGroupIsGone(pid: number): boolean {
  const probe = cancellationHooks.pidGroupIsLive
  if (probe !== undefined) return !probe(pid)
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** Wait, bounded, for the whole process group to disappear. */
function waitForProcessGroupGone(pid: number, deadlineMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const startedAt = Date.now()
    const poll = (): void => {
      if (processGroupIsGone(pid)) {
        resolve(true)
        return
      }
      const remaining = deadlineMs - (Date.now() - startedAt)
      if (remaining <= 0) {
        resolve(false)
        return
      }
      setTimeout(poll, Math.min(10, remaining))
    }
    poll()
  })
}

/** Stop the direct child, reporting only whether a signal could be attempted. */
function stopDirectChild(child: ChildProcess): boolean {
  if (!isLive(child)) return true
  try {
    return child.kill('SIGKILL')
  } catch {
    // A signal that raced the child's exit is a successful stop; anything else is not.
    return !isLive(child)
  }
}

/** Stop a helper process, reporting whether it is known to be gone. */
function stopHelper(helper: ChildProcess): boolean {
  if (!isLive(helper)) return true
  try {
    return helper.kill('SIGKILL')
  } catch {
    return !isLive(helper)
  }
}

/**
 * Stop a POSIX child and its process group.
 *
 * `detached: true` on the signal path makes the child a process-group leader, so signalling
 * `-pid` reaches descendants that a direct `kill()` would leave running. The group is
 * signalled even after the leader has exited: `runProcess` waits for `close`, not `exit`,
 * and a descendant that inherited stdio can keep the pipes open after the leader is gone.
 * If the group is already empty, `kill` throws and is ignored.
 *
 * If the leader has already been reaped and that pid is live again, the number has been
 * reused. Signalling `-pid` would then target a different process group, so the group
 * signal is skipped. A pid that is not live cannot have been reused as a group leader
 * (a new group would have a process with that pid), so remaining members are still ours.
 *
 * If the group signal fails -- no such group, a permission boundary -- the direct child
 * handle is still used when it is live, because leaving it running is worse than a
 * partial stop.
 */
function pidIsCurrentlyLive(pid: number): boolean {
  const probe = cancellationHooks.pidIsLive
  if (probe !== undefined) return probe(pid)
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function killPosixTree(child: ChildProcess): Promise<TeardownResult> {
  const deadlineMs = teardownDeadlineMs()
  const pid = child.pid
  // Nothing was ever started, so there is no process or group to prove gone.
  if (pid === undefined) return 'established'
  // The leader was reaped and its pid is live again: `-pid` is somebody else's group now.
  // We deliberately do not signal it, and we cannot prove anything about our old tree.
  if (!isLive(child) && pidIsCurrentlyLive(pid)) return 'uncertain'

  let groupProvenGone = false
  let groupUnproven = false
  const signalGroup = cancellationHooks.killProcessGroup ?? process.kill
  try {
    signalGroup(-pid, 'SIGKILL')
  } catch (error) {
    // ESRCH means the group is already empty, which is established. A permission
    // boundary or any other failure leaves descendants unproven.
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') groupProvenGone = true
    else groupUnproven = true
  }

  stopDirectChild(child)

  // A delivered signal is not an exit: wait for the direct child to actually go, then
  // prove the group is gone before calling the teardown established.
  if (!(await waitForDirectChildExit(child, deadlineMs))) return 'uncertain'
  if (groupUnproven) return 'uncertain'
  if (groupProvenGone) return 'established'
  return (await waitForProcessGroupGone(pid, deadlineMs)) ? 'established' : 'uncertain'
}

/**
 * Stop a Windows child and its descendants with the system `taskkill.exe`.
 *
 * This is the fallback path, used when the job-object shepherd could not be used. It walks
 * the live process tree from the root PID, so it cannot reach descendants after the leader
 * has exited. The shepherd path below removes that limitation; this one remains because a
 * machine without `csc.exe` (or with the helper blocked) still has to stop the direct child.
 *
 * Asynchronous on purpose: the old synchronous call could block the event loop for as long
 * as taskkill took, and on a wedged tree that was forever. The helper gets a fixed deadline;
 * at the deadline it is stopped and the direct child is killed, so an abort always settles.
 */
function killWindowsTree(child: ChildProcess, pid: number): Promise<TeardownResult> {
  return new Promise<TeardownResult>((resolve) => {
    let done = false
    let helper: ChildProcess | undefined

    const settle = (fallback: boolean, established = false): void => {
      if (done) return
      done = true
      clearTimeout(deadline)
      if (fallback) {
        if (helper !== undefined) stopHelper(helper)
        stopDirectChild(child)
        resolve('uncertain')
        return
      }
      if (!established) {
        resolve('uncertain')
        return
      }
      // taskkill reporting success is still only a request: prove the direct child
      // actually exited before calling the teardown established.
      void waitForDirectChildExit(child, teardownDeadlineMs()).then((exited) =>
        resolve(exited ? 'established' : 'uncertain'),
      )
    }

    const deadline = setTimeout(() => settle(true), cancellationHooks.taskkillDeadlineMs ?? TASKKILL_DEADLINE_MS)

    const launch = cancellationHooks.spawnTaskkill ?? spawn
    try {
      helper = launch(systemTaskkillPath(), ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      })
    } catch {
      // Failed to launch: the direct child is all we can still stop, and its descendants
      // are not proven.
      settle(true)
      return
    }

    helper.once('error', () => settle(true))
    helper.once('exit', (code) => settle(code !== 0, code === 0))
  })
}

/**
 * Stop the shepherd. TerminateProcess on the shepherd closes the only job handle, and
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` then kills every process in the job whether the leader
 * is alive or already gone. The bounded deadline falls back to `taskkill /T` on the shepherd
 * pid only if the direct stop does not settle.
 */
function stopWindowsShepherd(child: ChildProcess): Promise<TeardownResult> {
  if (!isLive(child)) return Promise.resolve('established')
  const pid = child.pid
  // Never spawned: no exit event will come, so do not wait out the deadline.
  if (pid === undefined) {
    return Promise.resolve(stopDirectChild(child) ? 'established' : 'uncertain')
  }
  const deadlineMs =
    cancellationHooks.shepherdDeadlineMs ?? cancellationHooks.taskkillDeadlineMs ?? TASKKILL_DEADLINE_MS
  return new Promise<TeardownResult>((resolve) => {
    let done = false
    const finish = (result: TeardownResult): void => {
      if (done) return
      done = true
      clearTimeout(deadline)
      resolve(result)
    }
    const deadline = setTimeout(() => {
      if (done) return
      done = true
      clearTimeout(deadline)
      if (!isLive(child)) {
        stopDirectChild(child)
        resolve('established')
        return
      }
      void killWindowsTree(child, pid).then((result) => resolve(result))
    }, deadlineMs)
    child.once('exit', () => finish('established'))
    try {
      child.kill('SIGKILL')
    } catch {
      // Already gone between the liveness check and the signal.
    }
    // An exit that landed between the liveness check and the listener attachment would
    // otherwise leave the deadline armed against a pid the OS may already have reused.
    if (!isLive(child)) finish('established')
  })
}

function timeoutError(bin: string, timeoutMs: number): Error {
  return Object.assign(new Error(`Command timed out after ${timeoutMs}ms: ${bin}`), {
    killed: true,
    signal: 'SIGKILL',
  })
}

function maxBufferError(stream: 'stdout' | 'stderr'): Error {
  return Object.assign(new Error(`${stream} maxBuffer length exceeded`), {
    code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  })
}

/**
 * The longest UTF-8 prefix of `chunk` within `maxBytes`.
 *
 * Slicing a string by code units can exceed a byte budget; slicing its buffer can end
 * inside a multibyte character. The replacement character a truncated sequence decodes to
 * is dropped, so re-encoding the result never grows past the budget.
 */
function boundedUtf8(chunk: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(chunk, 'utf8')
  if (bytes.length <= maxBytes) return chunk
  const text = bytes.subarray(0, maxBytes).toString('utf8')
  return text.endsWith('\uFFFD') ? text.slice(0, -1) : text
}

/**
 * The cancellable spawn.
 *
 * The signal is deliberately not passed to Node's child API: its built-in abort kills the
 * direct child only, which on Windows is `cmd.exe` for a shim and leaves the real program
 * running. Everything else mirrors `execFileAsync` -- UTF-8 output, a numeric exit code,
 * the per-stream buffer cap and the timeout -- with the teardown above used for aborts and
 * limit failures alike.
 *
 * On Windows the mechanism was already chosen at spawn time by `windows-job.ts`: either the
 * job-object shepherd (the default when a verified helper exists) or the bounded taskkill
 * fallback. An abort never re-decides, so it cannot discover a weaker mechanism mid-flight.
 */
function spawnCancellable(
  bin: string,
  argv: { file: string; args: string[]; resolved: ResolvedCommand },
  options: RunProcessOptions,
  signal: AbortSignal,
  windowsPlan?: WindowsRunPlan,
): Promise<ProcessResult> {
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER
  const timeoutMs = options.timeoutMs
  const windows = windowsPlan !== undefined
  const posix = !windows && process.platform !== 'win32'
  const shepherd = windowsPlan?.mode === 'shepherd' ? windowsPlan : undefined

  return new Promise<ProcessResult>((resolve, reject) => {
    // Never start a child for a signal that has already fired, even though the caller
    // checked a moment ago -- that promise is the cancellation contract, not a race window.
    if (signal.aborted) {
      reject(preSpawnAbortError())
      return
    }

    const stdout: string[] = []
    const stderr: string[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let stopping = false
    let timer: NodeJS.Timeout | undefined

    let child: ChildProcess
    try {
      const launch = cancellationHooks.spawn ?? spawn
      const base = {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
        windowsHide: true,
        // Only the signal path detaches: it is what gives POSIX a process group to signal,
        // and the no-signal path must keep its original behaviour.
        detached: posix,
        ...(options.passFds === undefined || options.passFds.length === 0
          ? {}
          : // The child sees them as 3, 4, ...; the parent's numbers are not inherited.
            { stdio: ['pipe', 'pipe', 'pipe', ...options.passFds] as StdioOptions }),
      }
      if (
        shepherd !== undefined &&
        shepherd.exePath !== undefined &&
        shepherd.nonce !== undefined &&
        shepherd.applicationPath !== undefined &&
        shepherd.targetCommandLine !== undefined
      ) {
        // The raw command line is `"<shepherd>" <nonce> "<application>" <target command line>`.
        // Node joins the explicit quoted argv0 and these two arguments verbatim, leaving the
        // target's own command line untouched.
        child = launch(
          shepherd.exePath,
          [shepherd.nonce, `"${shepherd.applicationPath}" ${shepherd.targetCommandLine}`],
          {
            ...base,
            windowsVerbatimArguments: true,
            argv0: `"${shepherd.exePath}"`,
          },
        )
      } else {
        child = launch(argv.file, argv.args, {
          ...base,
          // Only for the shim path, where it is what lets our quoting survive to cmd.
          ...(argv.resolved.isShim ? { windowsVerbatimArguments: true } : {}),
        })
      }
    } catch (err) {
      // The spawn itself failed, so no child exists to have to stop.
      reject(err instanceof Error ? markProcessTermination(err, { spawnFailed: true }) : err)
      return
    }

    // The observer runs before output is read, so a caller that records the pid durably
    // has it before any result can be mistaken for a completed run. A throwing observer
    // must not leak the child it was told about.
    try {
      options.onSpawn?.(child.pid)
    } catch (observerError) {
      child.kill()
      reject(observerError)
      return
    }

    let abortListener: ReturnType<typeof addAbortListener> | undefined

    function cleanup(): void {
      abortListener?.[Symbol.dispose]()
      abortListener = undefined
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      child.stdout?.destroy()
      child.stderr?.destroy()
    }

    function settleReject(error: Error): void {
      if (settled) return
      settled = true
      const e = error as Error & { stdout?: string; stderr?: string }
      e.stdout = stdout.join('')
      e.stderr = stderr.join('')
      cleanup()
      reject(error)
    }

    function stopThen(error: Error): void {
      if (settled || stopping) return
      stopping = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      const prepare =
        cancellationHooks.beforeKill === undefined ? Promise.resolve() : Promise.resolve(cancellationHooks.beforeKill())
      void prepare
        .then((): Promise<TeardownResult> => {
          if (shepherd !== undefined) return stopWindowsShepherd(child)
          if (!posix) {
            if (child.pid === undefined) return Promise.resolve(stopDirectChild(child) ? 'established' : 'uncertain')
            return killWindowsTree(child, child.pid)
          }
          return killPosixTree(child)
        })
        .then(
          // The termination reason and the termination result are separate facts: an
          // abort, timeout or output cap that could not prove the tree stopped is not a
          // resolved outcome, it is an uncertain one.
          (result) =>
            settleReject(
              result === 'established'
                ? markProcessTermination(error, { teardown: 'established' })
                : teardownUncertainError(error),
            ),
          () => settleReject(teardownUncertainError(error)),
        )
    }

    function onAbort(): void {
      stopThen(abortError())
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    let observedStdoutBytes = 0
    let observedStderrBytes = 0
    const capture = (stream: 'stdout' | 'stderr', chunks: string[], chunk: string): void => {
      // Once teardown has started, do not keep growing the retained buffers: a Windows
      // helper can run until its deadline, and a child can keep writing until it dies.
      if (settled || stopping) return
      // The observer runs on the same bounded chunks, and its failure is isolated: an
      // observer bug must never turn a completed process into a failed one. It is also
      // bounded by maxBuffer: the whole oversized chunk is never handed over just because
      // it arrived in one read.
      const observed = stream === 'stdout' ? observedStdoutBytes : observedStderrBytes
      const remaining = Math.max(0, maxBuffer - observed)
      if (remaining > 0 && options.onOutput !== undefined) {
        const bounded = boundedUtf8(chunk, remaining)
        if (bounded !== '') {
          try {
            options.onOutput(stream, bounded)
          } catch {
            // Deliberately ignored.
          }
          const delivered = Buffer.byteLength(bounded, 'utf8')
          if (stream === 'stdout') observedStdoutBytes += delivered
          else observedStderrBytes += delivered
        }
      }
      if (stream === 'stdout') {
        stdoutBytes += Buffer.byteLength(chunk, 'utf8')
        chunks.push(chunk)
        if (stdoutBytes > maxBuffer) stopThen(maxBufferError('stdout'))
        return
      }
      stderrBytes += Buffer.byteLength(chunk, 'utf8')
      chunks.push(chunk)
      if (stderrBytes > maxBuffer) stopThen(maxBufferError('stderr'))
    }
    child.stdout?.on('data', (chunk: string) => capture('stdout', stdout, chunk))
    child.stderr?.on('data', (chunk: string) => capture('stderr', stderr, chunk))

    child.once('error', (err) => {
      if (settled || stopping) return
      settled = true
      cleanup()
      // No pid means CreateProcess never started the target, so nothing is running.
      reject(child.pid === undefined ? markProcessTermination(err, { spawnFailed: true }) : err)
    })

    child.once('close', (code, signalName) => {
      // Once abort or a limit failure has won, a later exit is not a normal result.
      if (settled || stopping) return
      if (code === null) {
        settleReject(new Error(`Command failed: ${bin}${signalName === null ? '' : ` (${signalName})`}`))
        return
      }
      settled = true
      const result = { stdout: stdout.join(''), stderr: stderr.join(''), exitCode: code }
      cleanup()
      resolve(result)
    })

    // A timeout of 0 disables the timer on the execFile path; keep that here too.
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => stopThen(timeoutError(bin, timeoutMs)), timeoutMs)
    }

    // addAbortListener is not suppressed by stopImmediatePropagation on another listener,
    // which addEventListener('abort') is.
    abortListener = addAbortListener(signal, onAbort)
    // The signal may abort between the caller's check and this listener being attached.
    if (signal.aborted) onAbort()
  })
}

async function runProcessWithSignal(
  bin: string,
  args: readonly string[],
  options: RunProcessOptions,
  signal: AbortSignal,
): Promise<ProcessResult> {
  // An already-cancelled call must not spawn at all: an `execFile` that notices the signal
  // still creates (and then kills) a child, and the plugin's contract is that a cancelled
  // tool starts nothing.
  if (signal.aborted) throw preSpawnAbortError()

  // execFile rejects a timeout that is not an unsigned integer. `timeoutMs > 0` would
  // treat -1 and NaN as "no timer"; refuse them the same way the no-signal path does.
  if (options.timeoutMs !== undefined && options.timeoutMs !== 0) {
    const timeoutMs = options.timeoutMs
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
      const err = new RangeError(
        `The value of "timeout" is out of range. It must be an unsigned integer. Received ${timeoutMs}`,
      )
      throw new AnvilError(ErrorCode.Internal, `Failed to run ${bin}: ${err.message}`, { cause: err })
    }
  }

  const argv = spawnArgv(bin, args, {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  })

  // Resolution can take a moment; a signal that fired during it must still win.
  if (signal.aborted) throw preSpawnAbortError()

  // `options.platform` stays resolution-only. A POSIX host that passes platform: 'win32'
  // must still take the POSIX process-group path exactly as before.
  const decisionPlatform = cancellationHooks.platform ?? process.platform
  let windowsPlan: WindowsRunPlan | undefined
  if (decisionPlatform === 'win32') {
    const target: WindowsShepherdTarget = {
      file: argv.file,
      args: argv.args,
      isShim: argv.resolved.isShim,
      resolvedPath: argv.resolved.path,
    }
    windowsPlan = await decideWindowsTreeKill(target, options.env ?? process.env, options.cwd, signal)
  }

  // Measured after the spawn-time decision on purpose: the one-time helper compile has its own
  // budget (ADR-0031), so `timeoutMs` covers running the command, not preparing the helper.
  const startedAt = Date.now()
  const retryInTaskkillMode = async (reason: string): Promise<ProcessResult> => {
    noteWindowsShepherdFallback(reason)
    if (signal.aborted) throw preSpawnAbortError()
    let retryOptions = options
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      const remaining = options.timeoutMs - (Date.now() - startedAt)
      if (remaining <= 0) throw timeoutError(bin, options.timeoutMs)
      retryOptions = { ...options, timeoutMs: remaining }
    }
    return spawnCancellable(bin, argv, retryOptions, signal, { mode: 'taskkill', reason })
  }

  try {
    if (windowsPlan === undefined) return await spawnCancellable(bin, argv, options, signal)
    if (windowsPlan.mode === 'taskkill') return await spawnCancellable(bin, argv, options, signal, windowsPlan)

    let first: ProcessResult
    try {
      first = await spawnCancellable(bin, argv, options, signal, windowsPlan)
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) throw err
      // A spawn error means CreateProcess never started the target, so retrying cannot run
      // the command twice. Antivirus and policy blocking the helper surface here.
      const code = (err as { code?: unknown }).code
      if (typeof code === 'string' && SPAWN_FALLBACK_CODES.has(code)) {
        // Awaited inside the try: a bare `return` would let the retry's rejection escape the
        // catch below, losing the AnvilError wrapper and the structured cause it records.
        return await retryInTaskkillMode(`helper-spawn-${code.toLowerCase()}`)
      }
      throw err
    }

    const unavailable = parseWindowsShepherdUnavailable(first, windowsPlan.nonce ?? '')
    if (unavailable === null) return first

    // The shepherd failed before resuming the target, so the target never ran. Retry the same
    // run in taskkill mode once, honouring the original signal and what is left of the timeout.
    //
    // Residual: a malicious target can read its parent shepherd's command line, forge this
    // run's nonce marker and cause one re-execution through this retry. It already ran
    // arbitrary code, so no boundary is crossed; this is a named residual, not a hole.
    //
    // Awaited inside the try for the same reason as the spawn retry above.
    return await retryInTaskkillMode(unavailable.reason)
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err
    // A cancellation whose teardown could not be established keeps its own code: wrapping
    // it as INTERNAL would erase the one fact its caller has to act on.
    if (err instanceof Error && (err as { code?: unknown }).code === TEARDOWN_UNCERTAIN_CODE) throw err
    const e = err as {
      code?: number | string
      stdout?: string
      stderr?: string
      message?: string
    }
    if (e !== null && typeof e === 'object' && typeof e.code === 'number') {
      return {
        stdout: e.stdout ?? '',
        stderr: e.stderr ?? e.message ?? '',
        exitCode: e.code,
      }
    }
    throw new AnvilError(ErrorCode.Internal, `Failed to run ${bin}: ${e?.message ?? String(err)}`, { cause: err })
  }
}

/**
 * Run a program with an argument array, safely, on any platform.
 *
 * Returns the exit code rather than throwing on a non-zero exit, because almost every
 * caller needs to *decide* what a failure means.
 */
export async function runProcess(
  bin: string,
  args: readonly string[] = [],
  options: RunProcessOptions = {},
): Promise<ProcessResult> {
  // Cancellation is an opt-in path. Without a signal, execution below is unchanged --
  // unless the caller asks for the spawn observer or extra descriptors, which only the
  // cancellable path reports.
  if (options.signal !== undefined) return runProcessWithSignal(bin, args, options, options.signal)
  if (options.onSpawn !== undefined || options.onOutput !== undefined || (options.passFds?.length ?? 0) > 0) {
    return runProcessWithSignal(bin, args, options, new AbortController().signal)
  }

  const platform = options.platform ?? process.platform
  const resolved = resolveCommand(bin, {
    ...(options.env === undefined ? {} : { env: options.env }),
    platform,
  })

  if (resolved === null) {
    throw new AnvilError(ErrorCode.ToolMissing, `Command not found: ${bin}`, {
      hint: hintFor(bin, platform),
    })
  }

  // On Windows a shim must go through cmd.exe. Refuse anything we cannot prove inert.
  if (resolved.isShim) {
    for (const arg of args) assertSafeArgument(arg, bin, platform)
  }

  const env = options.env ?? process.env
  const execPath = resolved.isShim ? (env.ComSpec ?? 'cmd.exe') : resolved.path
  const execArgs = resolved.isShim ? cmdShimArgs(resolved.path, args) : [...args]

  try {
    const { stdout, stderr } = await execFileAsync(execPath, execArgs, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      windowsHide: true,
      // Only for the shim path, where it is what lets our quoting survive to cmd.
      ...(resolved.isShim ? { windowsVerbatimArguments: true } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    })
    return { stdout, stderr, exitCode: 0 }
  } catch (err) {
    const e = err as {
      code?: number | string
      stdout?: string
      stderr?: string
      message?: string
    }
    if (e !== null && typeof e === 'object' && typeof e.code === 'number') {
      return {
        stdout: e.stdout ?? '',
        stderr: e.stderr ?? e.message ?? '',
        exitCode: e.code,
      }
    }
    throw new AnvilError(ErrorCode.Internal, `Failed to run ${bin}: ${e?.message ?? String(err)}`, { cause: err })
  }
}

/**
 * Resolve the version a command reports for `--version`, or null when it cannot be read.
 *
 * Version output is for provenance, never for a decision, so every failure -- missing tool,
 * non-zero exit, timeout, unparseable text -- is silence rather than an error. A claim on a
 * machine with a broken agent binary is still a useful claim; the version field is how a
 * later reader knows what produced the work.
 */
export async function probeCommandVersion(
  bin: string,
  options: Pick<RunProcessOptions, 'cwd' | 'env' | 'timeoutMs' | 'platform'> = {},
): Promise<string | null> {
  try {
    const result = await runProcess(bin, ['--version'], {
      maxBuffer: 64 * 1024,
      timeoutMs: 3_000,
      ...options,
    })
    if (result.exitCode !== 0) return null
    const output = `${result.stdout}\n${result.stderr}`
    const match = output.match(/\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)
    return match?.[1] ?? null
  } catch {
    // A missing binary or a spawn failure is not a claim failure. The runner path is still
    // recorded; the version is simply unknown.
    return null
  }
}

function hintFor(bin: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return `Is ${bin} installed and on PATH?`
  const base = bin.replace(/\.(cmd|bat|exe)$/i, '')
  return `Is ${base} installed and on PATH? On Windows anvil resolves ${base}.exe, ${base}.cmd and ${base}.bat.`
}

/**
 * True when a path is a file rather than a directory.
 *
 * Used by `resolveCommand` because `existsSync` is not enough: a directory named `npm.exe`
 * on PATH satisfies `existsSync`, and the result is an `EISDIR` at spawn time reported as
 * `INTERNAL` exit 70 ("Bug in anvil") instead of a clean "command not found" with exit 7 --
 * or, on the agent-launch path, a directory handed to `spawn` as the program.
 */
export function isExecutableFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
