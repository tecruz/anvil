/**
 * Managed child processes for the interprocess dispatch race fixtures.
 *
 * These children are direct Node processes running a generated script with an injected
 * seam, not an agent tree. Keeping the real ChildProcess handle lets a failed marker wait
 * terminate and await every child, so an abandoned fixture cannot keep a dispatch lock
 * (or the test process) alive. Completion is observed on `close`, after stderr drained.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

/** How long a fixture may take to exit after an ordinary termination signal. */
const TERMINATION_GRACE_MS = 2_000
/** How long a fixture may take to exit after SIGKILL before cleanup reports failure. */
const TERMINATION_KILL_MS = 5_000
const DEFAULT_POLL_MS = 10

export interface DispatchChildResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  error?: Error
}

export interface ManagedDispatchChild {
  /** The real handle, kept so callers can inspect or signal it directly. */
  child: ChildProcess
  /** The role used in diagnostics, such as `dispatch holder`. */
  role: string
  /** Settles on `close`; it never rejects, so an early failure cannot go unhandled. */
  closed: Promise<DispatchChildResult>
  /** The completion result once `closed` has settled, otherwise null. */
  settled: () => DispatchChildResult | null
  /** Everything the child wrote to stderr so far. */
  stderr: () => string
  /** Everything the child wrote to stdout so far (for CLI JSON assertions). */
  stdout: () => string
  /** Wait for closure, rejecting on the deadline or the abort signal. */
  closedWithin: (timeoutMs: number, signal?: AbortSignal) => Promise<DispatchChildResult>
  /** Wait for a successful closure, rejecting immediately on abnormal completion. */
  succeededWithin: (timeoutMs: number, signal?: AbortSignal) => Promise<DispatchChildResult>
  /** Idempotent termination that resolves only after the child closed. */
  stop: () => Promise<void>
}

export interface StartDispatchChildOptions {
  file: string
  args: readonly string[]
  env: NodeJS.ProcessEnv
  role: string
  cwd?: string
}

function stderrText(value: string): string {
  return value.trim() === '' ? '(none)' : value.trim()
}

function throwIfAborted(role: string, signal?: AbortSignal): void {
  if (signal?.aborted !== true) return
  const reason: unknown = signal.reason
  const detail = reason instanceof Error ? reason.message : String(reason ?? 'aborted')
  throw new Error(`${role} wait aborted: ${detail}`)
}

/** A stable one-line diagnostic for an exited fixture child. */
export function describeDispatchChild(role: string, result: DispatchChildResult): string {
  const error = result.error === undefined ? '' : ` error=${result.error.message}`
  return `${role} ended (code=${String(result.code)} signal=${String(result.signal)})${error}; stderr: ${stderrText(result.stderr)}`
}

export function startDispatchChild(options: StartDispatchChildOptions): ManagedDispatchChild {
  const child = spawn(options.file, [...options.args], {
    cwd: options.cwd ?? process.cwd(),
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk
  })

  let current: DispatchChildResult | null = null
  let spawnError: Error | undefined
  child.on('error', (error) => {
    // 'close' still follows a spawn error, so record it and settle there with drained stderr.
    spawnError = error
  })
  const closed = new Promise<DispatchChildResult>((resolve) => {
    child.on('close', (code, signal) => {
      const result: DispatchChildResult = {
        code,
        signal,
        stdout,
        stderr,
        ...(spawnError === undefined ? {} : { error: spawnError }),
      }
      current = result
      resolve(result)
    })
  })

  const closedWithin = async (timeoutMs: number, signal?: AbortSignal): Promise<DispatchChildResult> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (current !== null) return current
      throwIfAborted(options.role, signal)
      if (Date.now() >= deadline) {
        throw new Error(`${options.role} did not exit within ${timeoutMs}ms; stderr: ${stderrText(stderr)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, DEFAULT_POLL_MS))
    }
  }

  const succeededWithin = async (timeoutMs: number, signal?: AbortSignal): Promise<DispatchChildResult> => {
    const result = await closedWithin(timeoutMs, signal)
    if (result.code !== 0 || result.signal !== null || result.error !== undefined) {
      throw new Error(describeDispatchChild(options.role, result))
    }
    return result
  }

  const terminate = async (): Promise<void> => {
    if (current !== null) return
    child.kill()
    try {
      await closedWithin(TERMINATION_GRACE_MS)
      return
    } catch {
      // The fixture ignored an ordinary signal; escalate below.
    }
    child.kill('SIGKILL')
    await closedWithin(TERMINATION_KILL_MS)
  }

  let stopping: Promise<void> | null = null
  const stop = (): Promise<void> => {
    stopping ??= terminate()
    return stopping
  }

  return {
    child,
    role: options.role,
    closed,
    settled: () => current,
    stderr: () => stderr,
    stdout: () => stdout,
    closedWithin,
    succeededWithin,
    stop,
  }
}

export interface WaitForMarkerOptions {
  path: string
  child: ManagedDispatchChild
  /** Already-running siblings that must stay alive while `child` writes the marker. */
  peers?: readonly ManagedDispatchChild[]
  timeoutMs: number
  signal?: AbortSignal
  pollMs?: number
}

/**
 * Wait until a fixture child writes `path`.
 *
 * A child that exits first fails the wait immediately with its status and stderr, rather
 * than being misreported as a timeout. Any already-running sibling that exits during the
 * wait fails it too: a surviving peer must not be left waiting on a dead process. The wait
 * is bounded and observes the test's abort signal, so the caller's cleanup always gets
 * control back.
 */
export async function waitForMarker(options: WaitForMarkerOptions): Promise<void> {
  const deadline = Date.now() + options.timeoutMs
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  for (;;) {
    if (existsSync(options.path)) return
    throwIfAborted(options.child.role, options.signal)
    const result = options.child.settled()
    if (result !== null) {
      throw new Error(`${describeDispatchChild(options.child.role, result)} before writing ${options.path}`)
    }
    for (const peer of options.peers ?? []) {
      const peerResult = peer.settled()
      if (peerResult !== null) {
        throw new Error(
          `${describeDispatchChild(peer.role, peerResult)} while waiting for ` +
            `${options.child.role} to write ${options.path}`,
        )
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out after ${options.timeoutMs}ms waiting for ${options.child.role} to write ${options.path}; ` +
          `the child is still running; stderr: ${stderrText(options.child.stderr())}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/** Stop every child, collecting cleanup failures instead of failing the first one. */
export async function stopDispatchChildren(children: readonly ManagedDispatchChild[]): Promise<readonly Error[]> {
  const results = await Promise.allSettled(children.map((child) => child.stop()))
  return results.flatMap((result) =>
    result.status === 'rejected'
      ? [result.reason instanceof Error ? result.reason : new Error(String(result.reason))]
      : [],
  )
}

/**
 * Run `body` with managed children, guaranteeing every one is stopped afterwards.
 *
 * A cleanup failure never replaces the body's failure: the original diagnostics are kept
 * and cleanup is reported beside them. When the body succeeded, cleanup failure is the
 * test failure.
 */
export async function withDispatchChildren<T>(children: ManagedDispatchChild[], body: () => Promise<T>): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; cause: unknown }
  try {
    outcome = { ok: true, value: await body() }
  } catch (cause) {
    // Normalize a synchronous throw too, so cleanup always runs.
    outcome = { ok: false, cause }
  }
  const cleanup = await stopDispatchChildren(children)
  if (!outcome.ok) {
    for (const cause of cleanup) {
      process.stderr.write(`dispatch fixture cleanup failed: ${cause.message}\n`)
    }
    throw outcome.cause
  }
  if (cleanup.length > 0) {
    throw new AggregateError(cleanup, 'Failed to stop dispatch fixture children')
  }
  return outcome.value
}

export interface DispatchHolderScriptOptions {
  /** URL of dispatch-launch.ts. */
  launchUrl: string
  /** URL of dispatch-selections.ts. */
  selectionsUrl: string
  /** URL of dispatch-store.ts. */
  storeUrl: string
}

/**
 * The holder half of the two-process launch race, generated as a script.
 *
 * It signals readiness from inside the locked run, waits for the competitor marker with a
 * deadline, then fails ambiguously on purpose. `competitorObserved` is set only after the
 * marker exists: launchDispatchOrder() classifies an unclassified injected error as
 * UNCERTAIN, so a watchdog expiry must not look like the deliberate ambiguous failure.
 */
export function dispatchHolderScript(options: DispatchHolderScriptOptions): string {
  return `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { launchDispatchOrder } from ${JSON.stringify(options.launchUrl)}
import { buildDispatchSelections } from ${JSON.stringify(options.selectionsUrl)}
import { prepareDispatchStore } from ${JSON.stringify(options.storeUrl)}

const snapshot = JSON.parse(readFileSync(process.env.SNAPSHOT_PATH, 'utf8'))
snapshot.slots[0].name = process.env.SLOT_NAME
const selection = [...buildDispatchSelections(snapshot).selections.values()][0]
if (selection === undefined) throw new Error('no selection')
const store = prepareDispatchStore(process.env.REPO_ROOT, { ANVIL_ORDER_HOME: process.env.ORDER_HOME })
const containment = { ok: true, platform: 'linux', sandbox: 'bubblewrap', network: 'private-proxy', reason: null, code: null }
let competitorObserved = false
const result = await launchDispatchOrder({
  store,
  orderId: process.env.ORDER_ID,
  selection,
  command: {
    file: process.execPath,
    args: ['-e', '0'],
    cwd: selection.rootIdentity.path,
    env: { PATH: process.env.PATH ?? '' },
  },
  containment,
  agentVersion: '2.3.0',
  run: async () => {
    // Prove this process is inside the locked run before the competitor starts, so the
    // competition is simultaneous, not a replay after this one exited.
    writeFileSync(process.env.HOLDING, 'holding')
    const deadline = Date.now() + Number(process.env.HOLD_TIMEOUT_MS ?? 120000)
    while (!existsSync(process.env.HOLD_UNTIL)) {
      if (Date.now() >= deadline) {
        console.error('the competing launch never signalled before the hold deadline')
        throw new Error('the competing launch never signalled')
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    competitorObserved = true
    throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  },
})
if (result.outcome !== 'UNCERTAIN' || !competitorObserved) {
  console.error(\`holder failed: outcome=\${result.outcome} competitorObserved=\${competitorObserved}\`)
  process.exitCode = 1
}
`
}
