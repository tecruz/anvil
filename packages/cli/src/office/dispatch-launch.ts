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
import { AnvilError, ErrorCode, runProcess } from '@anvil/core'
import { readPrivateStoreRecord, writePrivateStoreFileOnce } from '@anvil/derive'
import type { DispatchContainment } from './dispatch-containment.ts'
import { type DispatchSelection, verifyDispatchSelection } from './dispatch-selections.ts'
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
}

/** Outcomes that mean no child may still be running, so the claim's block can end. */
const RESOLVED_OUTCOMES: readonly DispatchOrderState[] = ['REFUSED', 'COMPLETED', 'TIMED-OUT', 'CANCELLED-RUNNING']

/**
 * Launch one approved order, or refuse it before a spawn.
 *
 * The whole operation holds the global and per-claim dispatch locks, so a second launch
 * (or a release) waits or is refused. The receipt is create-only and written before the
 * spawn; the order moves to `DISPATCHED-UNCERTAIN` before the child starts, because from
 * that moment a spawn may have happened.
 */
export async function launchDispatchOrder(options: LaunchDispatchOptions): Promise<DispatchLaunchResult> {
  const now = options.now ?? (() => new Date())
  const run = options.run ?? defaultRun
  const claimIdentity = dispatchClaimIdentity(options.selection)
  const { store, orderId } = options

  return withDispatchLock({ store, claimIdentity }, async () => {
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

    if (options.verifyMembership && options.containment.ok && options.preflight?.ok !== false) {
      if (!verifyDispatchSelection(options.selection).ok) return refuse('selection-changed')
      try {
        if (!(await options.verifyMembership())) return refuse('claim-membership-unverified')
      } catch {
        return refuse('claim-membership-unverified')
      }
    }
    // Nothing may yield between the final snapshot/identity checks and the spawn.
    if (options.signal?.aborted) return refuse('session-shutdown')
    if (options.isCurrent && !options.isCurrent()) return refuse('selection-changed')
    const verified = verifyDispatchSelection(options.selection)
    if (!verified.ok) return refuse('selection-changed')
    if (options.verifyClaim !== undefined) {
      const claim = options.verifyClaim()
      if (!claim.ok) return refuse(claim.detail)
    }
    if (!options.containment.ok) return refuse('containment-unavailable')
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
    try {
      const result = await run({
        file: command.file,
        args: command.args,
        cwd: command.cwd,
        env: command.env,
        timeoutMs: options.runtimeMs ?? DISPATCH_LIMITS.runtimeMs,
        maxBuffer: options.outputBytes ?? DISPATCH_LIMITS.outputBytes,
        signal: options.signal ?? new AbortController().signal,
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
      })
      exitCode = result.exitCode
      detail = `exit-code:${result.exitCode}`
      // The child finished; a non-zero exit is still a completed run, recorded with its code.
      outcome = 'COMPLETED'
    } catch (error) {
      const failure = error as { code?: string; name?: string; message?: string; killed?: boolean }
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        outcome = 'CANCELLED-RUNNING'
        detail = 'output-cap'
      } else if (failure.name === 'AbortError' || failure.code === 'ABORT_ERR') {
        // runProcess settles only after its bounded teardown, so the tree was stopped.
        outcome = 'CANCELLED-RUNNING'
        detail = 'cancelled-after-teardown'
      } else if (failure.killed === true || /timed out/.test(failure.message ?? '')) {
        outcome = 'TIMED-OUT'
        detail = 'runtime-cap'
      } else if (failure.code === 'ENOENT' || failure.code === 'EACCES') {
        // The executable never started, so this is a known pre-spawn failure.
        outcome = 'REFUSED'
        detail = 'spawn-failed'
      } else {
        outcome = 'UNKNOWN'
        detail = 'ambiguous-outcome'
      }
    }

    if (outcome === 'UNKNOWN') {
      // Never record success or a guess: the receipt keeps its header only, and the block
      // stays until the operator records a resolution.
      return { orderId, outcome: 'UNCERTAIN', detail, exitCode }
    }

    try {
      finalizeDispatchReceipt({ store, orderId, outcome, at: now().toISOString(), detail })
      transitionOrder({ store, orderId, to: outcome, now: now(), detail })
    } catch {
      // The outcome could not be recorded. The order stays uncertain, never success.
      return { orderId, outcome: 'UNCERTAIN', detail: 'outcome-record-failed', exitCode }
    }
    if (RESOLVED_OUTCOMES.includes(outcome)) releaseDispatchBlock({ store, claimIdentity, orderId })
    return { orderId, outcome, detail, exitCode }
  })
}
