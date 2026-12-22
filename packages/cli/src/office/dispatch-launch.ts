/**
 * The supervised launch of one approved Office dispatch order (ADR-0030, ADR-0033 slice 3).
 *
 * This runs only after the typed terminal approval has moved a `PENDING` order to
 * `LAUNCH-APPROVED`, and it is the only code that may start the agent. Under the claim's
 * durable block it re-proves the selection, checks containment and the agent version,
 * writes the launch receipt create-only before any spawn, records the child's PID,
 * supervises the run against the runtime and output caps, and records exactly one
 * terminal outcome. An outcome that cannot be established stays `DISPATCHED-UNCERTAIN`
 * and keeps the claim blocked until the operator records a resolution -- never success.
 *
 * On Windows containment refuses before a spawn, so a real launch never starts there.
 * Tests inject the run seam; they never start an agent.
 */

import { fstatSync } from 'node:fs'
import { join } from 'node:path'
import { AnvilError, ErrorCode, processTerminationEstablished, runProcess, TEARDOWN_UNCERTAIN_CODE } from '@anvil/core'
import { readPrivateStoreRecord, writePrivateStoreFileOnce } from '@anvil/derive'
import type { DispatchContainment } from './dispatch-containment.ts'
import { DispatchEventDecoder } from './dispatch-events.ts'
import { type DispatchClaimCheck, type DispatchSelection, verifyDispatchInstance } from './dispatch-selections.ts'
import {
  createDispatchBlock,
  createDispatchReceipt,
  DISPATCH_LIMITS,
  type DispatchOrder,
  type DispatchOrderState,
  type DispatchStore,
  dispatchClaimIdentity,
  finalizeDispatchReceipt,
  findUnresolvedDispatchForClaim,
  readOrder,
  reconcileDispatchBlocks,
  releaseDispatchBlock,
  transitionOrder,
  withDispatchLock,
} from './dispatch-store.ts'

/** The only OpenCode version the launch supports (ADR-0030). */
export const DISPATCH_SUPPORTED_AGENT_VERSION = '2.3.0'

/**
 * The child descriptor a pinned worktree directory is passed as.
 *
 * {@link runProcess} hands `passFds` to the child as 3, 4, ... in order, and the launch
 * passes exactly one: the verified worktree directory.
 */
export const DISPATCH_WORKTREE_FD = 3
/** The child descriptor the approved prompt artifact is bound from, immediately after it. */
export const DISPATCH_PROMPT_FD = 4

const MAX_CHILD_BYTES = 8 * 1024

/** What was durably recorded about the spawned child, written once after spawn. */
export interface DispatchChildRecord {
  schemaVersion: 1
  orderId: string
  /** The direct child's pid. On Windows that is the shepherd, so it means "may be running". */
  pid: number | null
  startedAt: string
}

export type DispatchChildRead =
  | { state: 'absent' }
  | { state: 'present'; child: DispatchChildRecord }
  | { state: 'unknown'; reason: string }

function childPath(store: DispatchStore, orderId: string): string {
  return join(store.orders, orderId, 'child.json')
}

/** Read the recorded child, if any. Absence means nothing was recorded, not that nothing ran. */
export function readDispatchChild(store: DispatchStore, orderId: string): DispatchChildRead {
  const record = readPrivateStoreRecord(store.root, childPath(store, orderId), MAX_CHILD_BYTES)
  if (record.state === 'absent') return { state: 'absent' }
  if (record.state === 'unknown') return { state: 'unknown', reason: record.reason }
  try {
    const value = JSON.parse(record.bytes.toString('utf8')) as Record<string, unknown>
    if (value.schemaVersion !== 1) throw new Error('the child schema version is not 1')
    if (value.orderId !== orderId) throw new Error('the child record names another order')
    const pid = value.pid
    if (pid !== null && (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)) {
      throw new Error('the child pid is malformed')
    }
    if (typeof value.startedAt !== 'string') throw new Error('the child start time is malformed')
    return {
      state: 'present',
      child: { schemaVersion: 1, orderId, pid, startedAt: value.startedAt },
    }
  } catch (cause) {
    return { state: 'unknown', reason: `the child record is malformed: ${(cause as Error).message}` }
  }
}

/** One supervised run, as the launch needs it. Injected so tests start no agent. */
export interface DispatchLaunchRequest {
  file: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  maxBuffer: number
  signal: AbortSignal
  /** Directory descriptors kept open in the child as 3, 4, ... (the pinned worktree). */
  passFds?: readonly number[]
  /** Called once with the direct child's pid as soon as it exists. */
  onSpawn: (pid: number | undefined) => void
  /** Observe the child's bounded output as it is read. Never required to be called. */
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void
}

export type DispatchLaunchRun = (request: DispatchLaunchRequest) => Promise<{ exitCode: number }>

const defaultRun: DispatchLaunchRun = (request) =>
  runProcess(request.file, request.args, {
    cwd: request.cwd,
    env: request.env,
    timeoutMs: request.timeoutMs,
    maxBuffer: request.maxBuffer,
    signal: request.signal,
    ...(request.passFds === undefined ? {} : { passFds: request.passFds }),
    onSpawn: request.onSpawn,
    ...(request.onOutput === undefined ? {} : { onOutput: request.onOutput }),
  })

/** The sandboxed command, already built for this host by the caller. */
export interface DispatchLaunchCommand {
  file: string
  args: string[]
  /** The claim worktree, the child's cwd. */
  cwd: string
  /** The complete allowlisted environment, never the inherited one. */
  env: NodeJS.ProcessEnv
}

export interface LaunchDispatchOptions {
  store: DispatchStore
  orderId: string
  selection: DispatchSelection
  /** The sandboxed command. Required unless a preflight refusal stops the launch first. */
  command?: DispatchLaunchCommand
  /**
   * A refusal decided before the receipt is written, such as a missing agent binary or
   * model credential. It ends the order `REFUSED` with this detail and no receipt.
   */
  preflight?: { ok: true } | { ok: false; detail: string }
  /** The containment answer for this host; a refusal stops before any spawn. */
  containment: DispatchContainment
  /** The detected OpenCode version. Anything but {@link DISPATCH_SUPPORTED_AGENT_VERSION} refuses. */
  agentVersion: string
  /**
   * A last revalidation of the claim, run under the locks immediately before the prompt
   * artifact and receipt. Omitted by callers that have no registry (unit tests).
   */
  verifyClaim?: () => { ok: true } | { ok: false; detail: string }
  verifyMembership?: () => Promise<boolean>
  /**
   * The complete asynchronous target revalidation, run under the locks before the final
   * synchronous checks. Omitted by callers that have no live repository/registry.
   */
  verifyTarget?: () => Promise<DispatchClaimCheck>
  isCurrent?: () => boolean
  /**
   * A directory descriptor already pinned to the selected worktree. It is re-proved
   * against the selection identity here and handed to the child, so the launch binds the
   * verified filesystem instance rather than a path that another process can replace.
   */
  worktreeFd?: number
  /**
   * The instruction digest the operator approved. The locked order must still carry it,
   * so a changed order can never launch under the earlier preview.
   */
  instructionDigest?: string
  /**
   * The order-specific artifact write (the prompt), run under the locks after every
   * revalidation and the durable block, with the exact locked order it describes. A
   * refusal here launches nothing: the block is released again because no child exists.
   * On success it may return descriptors that must stay open in the child after the
   * pinned worktree descriptor; the caller owns and closes them.
   * Omitted by callers with nothing to write.
   */
  prepare?: (order: DispatchOrder) => { ok: true; passFds?: readonly number[] } | { ok: false; detail: string }
  runtimeMs?: number
  outputBytes?: number
  /**
   * How long a confirmed pending permission request may remain unanswered before the
   * launch starts bounded cancellation. It is a grace for the agent's own reply, never an
   * inference: nothing cancels without a structured request. Injected by tests.
   */
  permissionGraceMs?: number
  signal?: AbortSignal
  now?: () => Date
  run?: DispatchLaunchRun
}

export type DispatchLaunchOutcome = 'REFUSED' | 'COMPLETED' | 'TIMED-OUT' | 'CANCELLED-RUNNING' | 'UNCERTAIN'

export interface DispatchLaunchResult {
  orderId: string
  outcome: DispatchLaunchOutcome
  detail: string
  exitCode: number | null
  /**
   * What the structured stream said about permissions. `denied` is not success: the run
   * completed without an action the agent asked for, so its exit code alone must not be
   * read as the assigned work being done.
   */
  permission?: 'wait' | 'denied' | 'resolved' | null
}

/** Outcomes that mean no child may still be running, so the claim's block can end. */
const RESOLVED_OUTCOMES: readonly DispatchOrderState[] = ['REFUSED', 'COMPLETED', 'TIMED-OUT', 'CANCELLED-RUNNING']

/** The parts of an error a launch classification needs, flattened from its cause chain. */
interface DispatchErrorFacts {
  code?: string | undefined
  name?: string | undefined
  killed?: boolean | undefined
  /** True only when the runner proved that nothing it started is still running. */
  terminationEstablished: boolean
}

/**
 * One error and its causes, nearest first.
 *
 * `runProcess` wraps some child failures in an `AnvilError`, so the outer code is
 * `INTERNAL` even when the underlying failure is an abort, a timeout or a buffer cap. The
 * classification has to use what actually happened, not the wrapper.
 *
 * `terminationEstablished` is read from the structured fact the runner attaches, never
 * from a message: text that merely resembles an abort, a timeout or an output cap is not
 * evidence that a process tree stopped.
 */
function errorFactsChain(error: unknown): DispatchErrorFacts[] {
  const chain: DispatchErrorFacts[] = []
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth += 1) {
    const value = current as DispatchErrorFacts & { cause?: unknown }
    chain.push({
      code: value.code,
      name: value.name,
      killed: value.killed,
      terminationEstablished: processTerminationEstablished(value),
    })
    current = value.cause
  }
  return chain
}

function chainMatches(
  chain: readonly DispatchErrorFacts[],
  predicate: (facts: DispatchErrorFacts) => boolean,
): boolean {
  return chain.some((facts) => predicate(facts))
}

/**
 * Launch one approved order, or refuse it before a spawn.
 *
 * The whole operation holds the global and per-claim dispatch locks, so a second launch
 * (or a release) waits or is refused. The receipt is create-only and written before the
 * spawn; the order moves to `DISPATCHED-UNCERTAIN` before the child starts, because from
 * that moment a spawn may have happened.
 */
export async function launchDispatchOrder(options: LaunchDispatchOptions): Promise<DispatchLaunchResult> {
  return launchDispatchOrderWithLock(options, false)
}

/**
 * The same launch for a caller that already holds the global and claim locks.
 *
 * The approval handoff is the only caller: it committed the typed approval under those
 * locks and must continue through the pre-spawn decision and the durable block without
 * releasing them, so startup recovery cannot mistake a live approval for a crash leftover.
 * Direct tests and other callers keep using {@link launchDispatchOrder}.
 */
export async function launchDispatchOrderLocked(options: LaunchDispatchOptions): Promise<DispatchLaunchResult> {
  return launchDispatchOrderWithLock(options, true)
}

async function launchDispatchOrderWithLock(
  options: LaunchDispatchOptions,
  alreadyLocked: boolean,
): Promise<DispatchLaunchResult> {
  const now = options.now ?? (() => new Date())
  const run = options.run ?? defaultRun
  const claimIdentity = dispatchClaimIdentity(options.selection)
  const { store, orderId } = options

  const launch = async (): Promise<DispatchLaunchResult> => {
    // A crash can leave a block behind an order that is provably past it (a terminal
    // outcome, or an approval that never spawned). Reconcile before reading this order so
    // such a leftover cannot refuse a legitimate launch, and so a retried order is seen in
    // its reconciled state rather than as approved forever.
    reconcileDispatchBlocks({ store, ...(options.now === undefined ? {} : { now: now() }) })
    const read = readOrder(store, orderId)
    if (read.state !== 'present' || read.order.state !== 'LAUNCH-APPROVED') {
      throw new AnvilError(
        ErrorCode.Usage,
        `Only a LAUNCH-APPROVED order can launch; ${orderId} is ${read.state === 'present' ? read.order.state : read.state}`,
      )
    }
    const order = read.order
    const refuse = (detail: string): DispatchLaunchResult => {
      transitionOrder({ store, orderId, to: 'REFUSED', now: now(), detail })
      return { orderId, outcome: 'REFUSED', detail, exitCode: null }
    }

    // The locked order is the authority: it must still describe the selection and the
    // instruction the operator approved. parseOrder() proves internal consistency only,
    // never equality with that earlier preview.
    if (order.claimIdentity !== claimIdentity) return refuse('selection-changed')
    if (options.instructionDigest !== undefined && order.instructionDigest !== options.instructionDigest) {
      return refuse('instruction-changed')
    }
    // The descriptor is the instance the child will see: once it matches the selection,
    // no later rename can redirect the launch, so this check has no use window.
    if (options.worktreeFd !== undefined) {
      let matches = false
      try {
        const stat = fstatSync(options.worktreeFd, { bigint: true })
        const identity = options.selection.rootIdentity
        matches =
          stat.isDirectory() &&
          stat.dev === identity.dev &&
          stat.ino === identity.ino &&
          stat.birthtimeNs === identity.birthtimeNs
      } catch {
        matches = false
      }
      if (!matches) return refuse('selection-changed')
    }

    if (options.verifyTarget !== undefined && options.containment.ok && options.preflight?.ok !== false) {
      const target = await options.verifyTarget()
      if (!target.ok) return refuse(target.code)
    }
    if (options.verifyMembership && options.containment.ok && options.preflight?.ok !== false) {
      if (!verifyDispatchInstance(options.selection).ok) return refuse('selection-changed')
      try {
        if (!(await options.verifyMembership())) return refuse('claim-membership-unverified')
      } catch {
        return refuse('claim-membership-unverified')
      }
    }
    // Nothing may yield between the final snapshot/identity checks and the spawn.
    if (options.signal?.aborted) return refuse('session-shutdown')
    if (options.isCurrent && !options.isCurrent()) return refuse('selection-changed')
    const verified = verifyDispatchInstance(options.selection)
    if (!verified.ok) return refuse('selection-changed')
    if (options.verifyClaim !== undefined) {
      const claim = options.verifyClaim()
      if (!claim.ok) return refuse(claim.detail)
    }
    if (!options.containment.ok) return refuse(options.containment.code)
    // The caller's own preflight first: "no agent binary" is more precise than the
    // "unknown version" it would imply, and a bad credential is not a version problem.
    if (options.preflight !== undefined && !options.preflight.ok) return refuse(options.preflight.detail)
    if (options.agentVersion !== DISPATCH_SUPPORTED_AGENT_VERSION) return refuse('agent-version')
    const command = options.command
    if (command === undefined) return refuse('command-unavailable')

    // The per-claim lock and block are keyed by the selection identity, which includes the
    // slot id. A claim selected from a renamed slot would therefore take a different lock
    // and never see the block another unresolved order holds. Scan unresolved blocks for
    // the same repository, claim, branch and ticket first, so a renamed slot cannot start a
    // second agent in a held worktree.
    const hold = findUnresolvedDispatchForClaim(store, {
      repositoryRoot: options.selection.repositoryRoot,
      claimKey: options.selection.claimKey,
      branch: options.selection.branch,
      ticket: options.selection.ticket,
      exceptOrderId: orderId,
    })
    if (hold !== null) return refuse(hold.kind === 'unreadable' ? 'claim-blocked-unreadable' : 'claim-blocked')

    if (createDispatchBlock({ store, claimIdentity, orderId, now: now() }) === 'exists') {
      return refuse('claim-blocked')
    }

    // The prompt artifact is written only now, under the locks and after revalidation, so a
    // refused target never leaves one behind. A failure here launches nothing, so the block
    // just taken is provably safe to drop.
    let preparedFds: readonly number[] = []
    if (options.prepare !== undefined) {
      const prepared = options.prepare(order)
      if (!prepared.ok) {
        const refused = refuse(prepared.detail)
        releaseDispatchBlock({ store, claimIdentity, orderId })
        return refused
      }
      preparedFds = prepared.passFds ?? []
      if (preparedFds.length > 0 && options.worktreeFd === undefined) {
        // Descriptor numbering starts at 3, so an artifact descriptor without the first
        // one would be handed to the child under the wrong number.
        const refused = refuse('prompt-descriptor-without-worktree')
        releaseDispatchBlock({ store, claimIdentity, orderId })
        return refused
      }
    }

    let receiptWritten = false
    try {
      receiptWritten =
        createDispatchReceipt({ store, order: order, approval: { typed: order.orderId, at: now().toISOString() } }) ===
        'written'
    } catch {
      receiptWritten = false
    }
    if (!receiptWritten) {
      // No spawn happened. The order is refused first (a terminal outcome), then the block
      // just taken is provably safe to drop: there is no child to resolve.
      const refused = refuse('receipt-write-failed')
      releaseDispatchBlock({ store, claimIdentity, orderId })
      return refused
    }

    transitionOrder({ store, orderId, to: 'DISPATCHED-UNCERTAIN', now: now(), detail: 'spawn-started' })

    let exitCode: number | null = null
    let outcome: DispatchOrderState = 'UNKNOWN'
    let detail = 'ambiguous-outcome'
    let permission: DispatchLaunchResult['permission'] = null
    const events = new DispatchEventDecoder()
    const runAbort = new AbortController()
    const forwardAbort = (): void => runAbort.abort()
    if (options.signal?.aborted === true) runAbort.abort()
    options.signal?.addEventListener('abort', forwardAbort, { once: true })
    let permissionTimer: NodeJS.Timeout | undefined
    let permissionBlocked = false
    const clearPermissionTimer = (): void => {
      if (permissionTimer === undefined) return
      clearTimeout(permissionTimer)
      permissionTimer = undefined
    }
    /**
     * A structured request is the only thing that can start the bounded cancellation.
     * The grace lets the agent's own reply arrive first; nothing is inferred from silence.
     */
    const observePermissionState = (): void => {
      if (!events.hasPendingPermission()) {
        clearPermissionTimer()
        return
      }
      if (permissionTimer !== undefined || permissionBlocked) return
      permissionTimer = setTimeout(() => {
        permissionTimer = undefined
        if (!events.hasPendingPermission()) return
        permissionBlocked = true
        runAbort.abort()
      }, options.permissionGraceMs ?? 2_000)
      permissionTimer.unref?.()
    }
    try {
      const result = await run({
        file: command.file,
        args: command.args,
        cwd: command.cwd,
        env: command.env,
        timeoutMs: options.runtimeMs ?? DISPATCH_LIMITS.runtimeMs,
        maxBuffer: options.outputBytes ?? DISPATCH_LIMITS.outputBytes,
        signal: runAbort.signal,
        ...(options.worktreeFd === undefined && preparedFds.length === 0
          ? {}
          : { passFds: [...(options.worktreeFd === undefined ? [] : [options.worktreeFd]), ...preparedFds] }),
        onSpawn: (pid) => {
          try {
            writePrivateStoreFileOnce(
              childPath(store, orderId),
              `${JSON.stringify({
                schemaVersion: 1,
                orderId,
                pid: typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null,
                startedAt: now().toISOString(),
              })}\n`,
            )
          } catch {
            // An unrecorded PID is exactly the uncertain case: the order stays
            // DISPATCHED-UNCERTAIN until an outcome or a resolution is recorded.
          }
        },
        onOutput: (stream, chunk) => {
          // Only the structured stdout stream is a permission signal. Stderr text is never
          // parsed into a wait or a denial: the pinned contract does not establish one.
          if (stream !== 'stdout') return
          events.push(chunk)
          observePermissionState()
        },
      })
      exitCode = result.exitCode
      detail = `exit-code:${result.exitCode}`
      // The child finished; a non-zero exit is still a completed run, recorded with its code.
      outcome = 'COMPLETED'
    } catch (error) {
      const chain = errorFactsChain(error)
      // The *reason* is a structured fact (a name, a code, a killed flag). The *proof that
      // the process stopped* is separate: only the runner's termination fact establishes
      // it. A message that happens to say "aborted", "maxBuffer" or "timed out" is never
      // read as either.
      const aborted = chainMatches(chain, (facts) => facts.name === 'AbortError' || facts.code === 'ABORT_ERR')
      const outputCap = chainMatches(chain, (facts) => facts.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      const timedOut = chainMatches(chain, (facts) => facts.killed === true)
      const spawnFailed = chainMatches(chain, (facts) => facts.code === 'ENOENT' || facts.code === 'EACCES')
      const terminationEstablished = chainMatches(chain, (facts) => facts.terminationEstablished)
      const teardownUncertain = chainMatches(
        chain,
        (facts) => facts.code === TEARDOWN_UNCERTAIN_CODE || facts.name === 'TeardownUncertainError',
      )
      if (teardownUncertain) {
        // The reason for stopping is known, but not that the child tree stopped. Never
        // record that as a resolved cancellation, timeout or permission outcome.
        outcome = 'UNKNOWN'
        detail = permissionBlocked
          ? 'permission-wait-teardown-uncertain'
          : aborted
            ? 'cancelled-teardown-uncertain'
            : timedOut
              ? 'runtime-cap-teardown-uncertain'
              : 'teardown-uncertain'
      } else if (outputCap && terminationEstablished) {
        outcome = 'CANCELLED-RUNNING'
        detail = 'output-cap'
      } else if (permissionBlocked) {
        // This was a permission block, not an ordinary runtime expiration or an operator
        // cancellation -- but only an abort that also carries the runner's termination
        // proof is affirmative evidence that the bounded teardown completed. An
        // unclassified rejection, or a lookalike abort without that proof, after the timer
        // fired stays uncertain: it proves neither a resolved wait nor a stopped tree.
        if (aborted && terminationEstablished) {
          outcome = 'TIMED-OUT'
          detail = 'permission-wait'
        } else {
          outcome = 'UNKNOWN'
          detail = 'permission-wait-unconfirmed'
        }
      } else if (aborted && terminationEstablished) {
        // runProcess settles only after its bounded teardown, and the termination fact
        // records that it established one. This covers an Office shutdown and any other
        // cancellation, never a permission block (handled above) and never an inference
        // from elapsed time or from an error's wording.
        outcome = 'CANCELLED-RUNNING'
        detail = 'cancelled-after-teardown'
      } else if (timedOut && terminationEstablished) {
        outcome = 'TIMED-OUT'
        detail = events.hasPendingPermission() ? 'permission-wait' : 'runtime-cap'
      } else if (spawnFailed && terminationEstablished) {
        // The executable never started, so this is a known pre-spawn failure.
        outcome = 'REFUSED'
        detail = 'spawn-failed'
      } else {
        // Includes an abort, output cap or timeout without termination proof: their
        // reason is recognized, but the tree is not proven stopped, so they stay
        // uncertain rather than manufacturing a resolved outcome.
        outcome = 'UNKNOWN'
        detail = outputCap ? 'output-cap-unconfirmed' : 'ambiguous-outcome'
      }
    } finally {
      clearPermissionTimer()
      options.signal?.removeEventListener('abort', forwardAbort)
      events.end()
    }

    const observed = events.observation()
    // Overflow means requests were dropped: the stream cannot establish a positive
    // resolution, so the classification stays conservatively at "wait".
    permission = observed.overflow
      ? 'wait'
      : observed.pending.length > 0
        ? 'wait'
        : observed.denied > 0
          ? 'denied'
          : observed.granted > 0
            ? 'resolved'
            : null

    if (outcome === 'UNKNOWN') {
      // Never record success or a guess: the receipt keeps its header only, and the block
      // stays until the operator records a resolution.
      return { orderId, outcome: 'UNCERTAIN', detail, exitCode, permission }
    }

    try {
      finalizeDispatchReceipt({
        store,
        orderId,
        outcome,
        at: now().toISOString(),
        detail,
        ...(permission === null ? {} : { permission }),
      })
      transitionOrder({ store, orderId, to: outcome, now: now(), detail })
    } catch {
      // The outcome could not be recorded. The order stays uncertain, never success.
      return { orderId, outcome: 'UNCERTAIN', detail: 'outcome-record-failed', exitCode, permission }
    }
    if (RESOLVED_OUTCOMES.includes(outcome)) releaseDispatchBlock({ store, claimIdentity, orderId })
    return { orderId, outcome, detail, exitCode, permission }
  }
  if (alreadyLocked) return launch()
  return withDispatchLock({ store, claimIdentity }, launch)
}
