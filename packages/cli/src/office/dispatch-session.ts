/**
 * The dispatch session (ADR-0033 enablement wiring).
 *
 * The pieces of Office dispatch that live in the CLI process: the selectable set derived
 * from the snapshot, the listener wiring, and the queue that hands each created order to
 * the typed terminal approval one at a time.
 *
 * It starts no process itself: after a typed approval it hands the order to the launch
 * step under the same locks, and without one the order is refused rather than left
 * approved. Without an interactive terminal there is no session at all.
 */

import type { DispatchBinding, OfficeDispatchSelection, OfficeDispatchWiring, OfficeSnapshot } from '@anvil/dashboard'
import { DispatchTokenAuthority, OfficeDispatchRefusal } from '@anvil/dashboard'
import {
  approveDispatchOrder,
  cancelPendingOrder,
  type DispatchApprovalResult,
  escapeTerminalText,
} from './dispatch-approval.ts'
import {
  buildDispatchSelections,
  type DispatchClaimCheck,
  type DispatchSelection,
  type RefusedClaim,
  verifyDispatchInstance,
  verifyDispatchSelection,
  verifyRegisteredClaim,
} from './dispatch-selections.ts'
import {
  createOrder,
  DISPATCH_LIMITS,
  type DispatchStore,
  dispatchClaimIdentity,
  findUnresolvedDispatchForClaim,
  readOrder,
  refuseApprovedOrder,
  withDispatchGlobalLock,
  withDispatchLock,
} from './dispatch-store.ts'

export interface DispatchSessionOptions {
  store: DispatchStore
  /** The Office session token, which the cookie carries too. */
  sessionId: string
  /** The terminal that started the listener. Dispatch needs it, so a pipe is refused. */
  input: NodeJS.ReadableStream & { isTTY?: boolean }
  output: NodeJS.WritableStream
  /** Injected by tests. */
  now?: () => Date
  /**
   * The launch step, run once after a typed approval, under the approval's dispatch
   * locks. The Office command wires the real launch; omitted means approval only, and the
   * approved order is then refused instead of staying approved forever. The signal aborts
   * when the Office shuts down, so a running launch is cancelled rather than waited for.
   */
  launch?: (input: {
    orderId: string
    selection: DispatchSelection
    /** The instruction digest the operator approved. */
    instructionDigest: string
    isCurrent: () => boolean
    signal: AbortSignal
    /**
     * True when the caller already holds the global and claim dispatch locks (the approval
     * handoff). A launch implementation must not take them again.
     */
    locked: boolean
  }) => Promise<{ outcome: string; detail: string; permission?: 'wait' | 'denied' | 'resolved' | null }>
  /**
   * Whether this host can actually launch, from the runtime's effective availability.
   * The terminal review explains the specific reason before the operator types.
   */
  launchAvailability?: { available: boolean; code: string; reason: string | null }
  /**
   * Complete target revalidation at order creation. Defaults to the full check; tests can
   * inject a narrower one only when they are not exercising revalidation.
   */
  verifySelection?: (selection: DispatchSelection) => Promise<DispatchClaimCheck>
}

export interface DispatchSession {
  /** The listener wiring, or null when the terminal cannot host dispatch. */
  wiring: OfficeDispatchWiring | null
  /** Why there is no wiring, when there is none. */
  reason: string | null
  /** Replace the selectable set, as a fresh snapshot does. */
  update(snapshot: OfficeSnapshot): void
  /** Wait for the queued approvals to finish. Safe to call more than once. */
  close(): Promise<void>
}

/** What the page is allowed to see of a selection: no identity, no path beyond the root. */
function pageSelection(selection: DispatchSelection): OfficeDispatchSelection {
  return {
    id: selection.id,
    snapshotGeneration: selection.snapshotGeneration,
    slotId: selection.slotId,
    repositoryRoot: selection.repositoryRoot,
    claimKey: selection.claimKey,
    branch: selection.branch,
    ticket: selection.ticket,
  }
}

interface QueuedReview {
  orderId: string
  binding: DispatchBinding
}

/**
 * Create the session for one Office listener process.
 *
 * `wiring` is null on a stream that is not a terminal: ADR-0030 says no interactive TTY
 * means no dispatch, and a pipe is not a review.
 */
export function createDispatchSession(options: DispatchSessionOptions): DispatchSession {
  if (options.input.isTTY !== true) {
    return {
      wiring: null,
      reason: 'dispatch needs an interactive terminal',
      update: () => {},
      close: async () => {},
    }
  }

  const authority = new DispatchTokenAuthority({
    previewTokenMs: DISPATCH_LIMITS.previewTokenMs,
    writeTokenMs: DISPATCH_LIMITS.writeTokenMs,
    // An approval may live as long as the pending order it approves.
    approvalMs: DISPATCH_LIMITS.pendingOrderMs,
  })
  let current: { generation: string; selections: Map<string, DispatchSelection>; refused: RefusedClaim[] } = {
    generation: '',
    selections: new Map(),
    refused: [],
  }
  const queue: QueuedReview[] = []
  let activeOrderId: string | null = null
  let activeReview: { orderId: string; binding: DispatchBinding; abort: AbortController } | null = null
  let draining: Promise<void> = Promise.resolve()
  let closed = false
  let closing: Promise<void> | null = null
  const verifySelection =
    options.verifySelection ??
    ((selection: DispatchSelection) => verifyDispatchSelection(selection, { verifyMembership: true }))
  // Shutdown has to interrupt the prompt that is waiting for a keystroke, not just the
  // queue behind it: an operator who walks away must not keep the listener's process open.
  const shutdown = new AbortController()

  /**
   * Cancel one pending order and report a real failure. A cancellation that did not
   * persist is never printed as if it had: the order would still be waiting for a review
   * nobody will ever give it.
   */
  const cancelPending = (orderId: string, detail: string): void => {
    try {
      const result = cancelPendingOrder({
        store: options.store,
        orderId,
        detail,
        ...(options.now === undefined ? {} : { now: options.now() }),
      })
      // An unreadable order is not a cancellation. Reporting it is the only honest
      // outcome: the order may still be waiting for a review nobody will give it.
      if (result === 'unknown') {
        options.output.write(
          `\nDispatch cleanup failed for ${orderId}: the order cannot be read, so it may still be pending\n`,
        )
      }
      if (result === 'absent') {
        options.output.write(
          `\nDispatch cleanup failed for ${orderId}: the order is missing, so it may still be pending\n`,
        )
      }
    } catch (error) {
      options.output.write(
        `\nDispatch cleanup failed for ${orderId}: ${error instanceof Error ? error.message : String(error)}\n`,
      )
    }
  }

  /** Close an approved order that this session can no longer launch. */
  const refuseApproved = (orderId: string, detail: string): void => {
    const result = refuseApprovedOrder({
      store: options.store,
      orderId,
      detail,
      ...(options.now === undefined ? {} : { now: options.now() }),
    })
    if (result.outcome === 'preserved') {
      throw new Error(`The approved order ${orderId} could not be settled: ${result.reason}`)
    }
  }

  const launchNote = (): string => {
    if (options.launch === undefined) {
      return 'This session has no launch step: approval records the order only, and it is then refused.'
    }
    const availability = options.launchAvailability
    if (availability !== undefined && !availability.available) {
      return `This host cannot launch the agent (${availability.code}${availability.reason === null ? '' : `: ${availability.reason}`}). Approval records the order only.`
    }
    return 'Approval authorizes a launch of the fixed OpenCode agent in this worktree where OS containment is available. The browser cannot approve or launch.'
  }

  const review = async (entry: QueuedReview): Promise<void> => {
    const { orderId, binding } = entry
    if (closed) {
      // Shutdown raced this entry out of the queue: it will never be shown, so persist
      // that instead of leaving a pending order behind.
      cancelPending(orderId, 'session-shutdown')
      return
    }
    // The queue can wait behind another approval while the page refreshes. Recheck the
    // review this order was queued for before showing its prompt: an obsolete order is
    // cancelled silently instead of asking for a confirmation that no longer means
    // anything (and cannot name its worktree).
    const reviewed = current.selections.get(binding.selectionId)
    if (reviewed === undefined || current.generation !== binding.snapshotGeneration) {
      cancelPending(orderId, 'selection-changed-before-review')
      return
    }
    // A refresh or shutdown must interrupt the prompt that is already open, not just the
    // queue behind it. The abort reason names which one happened.
    const reviewAbort = new AbortController()
    const forwardShutdown = (): void => reviewAbort.abort('session-shutdown')
    if (shutdown.signal.aborted) forwardShutdown()
    else shutdown.signal.addEventListener('abort', forwardShutdown, { once: true })
    activeReview = { orderId, binding, abort: reviewAbort }
    try {
      // The prompt names the worktree it is about and what approval permits, so the
      // operator is not asked to type an id for an unstated action.
      const result: DispatchApprovalResult = await approveDispatchOrder({
        store: options.store,
        orderId,
        authority,
        binding,
        input: options.input,
        output: options.output,
        signal: reviewAbort.signal,
        // A refresh replaces the whole selection set, so an approval typed against the
        // old one is cancelled instead of quietly applying to a new review.
        isCurrent: () => current.generation === binding.snapshotGeneration,
        worktreePath: reviewed.rootIdentity.path,
        launchNote: launchNote(),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.launch === undefined
          ? {}
          : {
              // Runs under the approval's global and claim locks. The order is already
              // LAUNCH-APPROVED here, so every exit must settle it: launch, or refuse it.
              onApproved: async (): Promise<void> => {
                if (closed) {
                  refuseApproved(orderId, 'session-shutdown')
                  return
                }
                // The approval belongs to the selection it was shown for. A snapshot that
                // replaced the set since then has no entry, and the launch is never
                // retargeted; the order ends REFUSED, a terminal pre-launch state.
                const selection = current.selections.get(binding.selectionId)
                if (selection === undefined || current.generation !== binding.snapshotGeneration) {
                  refuseApproved(orderId, 'selection-changed-after-approval')
                  options.output.write('\nDispatch not launched: the selection changed after it was approved.\n')
                  return
                }
                const launched = await (options.launch as NonNullable<typeof options.launch>)({
                  orderId,
                  selection,
                  instructionDigest: binding.instructionDigest,
                  signal: shutdown.signal,
                  locked: true,
                  isCurrent: () =>
                    !closed &&
                    current.generation === binding.snapshotGeneration &&
                    current.selections.get(binding.selectionId) === selection,
                })
                const permission =
                  launched.permission === undefined || launched.permission === null
                    ? ''
                    : `; permission: ${launched.permission}`
                options.output.write(`\nDispatch ${orderId}: ${launched.outcome} (${launched.detail})${permission}.\n`)
              },
            }),
      })
      if (result !== 'approved') return
      if (options.launch === undefined) {
        // Approval is not a destination: with no launch step this session cannot run it,
        // so the order is refused under the global lock instead of staying approved.
        await withDispatchGlobalLock(options.store, async () => refuseApproved(orderId, 'launch-unavailable'))
      }
    } catch (error) {
      options.output.write(`\nDispatch approval failed: ${error instanceof Error ? error.message : String(error)}\n`)
      // The failure may have left the order pending (the lock could not be taken) or
      // approved (the launch never ran). Both are terminal-only by inspection: settle
      // exactly what the persisted state says, under the same global lock a launch or a
      // reconciliation uses, and report a cleanup failure instead of hiding it.
      try {
        await withDispatchGlobalLock(options.store, async () => {
          const read = readOrder(options.store, orderId)
          // Absent or unreadable storage means the cleanup outcome is unknown; reporting it
          // is required, silently returning would present a lost record as settled.
          if (read.state === 'absent') {
            throw new Error(`the dispatch order ${orderId} is missing, so its cleanup is unknown`)
          }
          if (read.state === 'unknown') {
            throw new Error(`the dispatch order ${orderId} cannot be read (${read.reason}), so its cleanup is unknown`)
          }
          if (read.order.state === 'PENDING') {
            const cancelled = cancelPendingOrder({
              store: options.store,
              orderId,
              detail: 'approval-failed',
              ...(options.now === undefined ? {} : { now: options.now() }),
            })
            if (cancelled === 'unknown' || cancelled === 'absent') {
              throw new Error(`the dispatch order ${orderId} cannot be read, so its cancellation is unknown`)
            }
            return
          }
          if (read.order.state === 'LAUNCH-APPROVED') {
            refuseApproved(orderId, error instanceof Error ? error.message : 'launch-failed')
          }
        })
      } catch (cleanupError) {
        options.output.write(
          `\nDispatch cleanup failed for ${orderId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`,
        )
      }
    } finally {
      shutdown.signal.removeEventListener('abort', forwardShutdown)
      if (activeReview?.abort === reviewAbort) activeReview = null
    }
  }

  const schedule = (): void => {
    // One at a time, in order: two prompts interleaved on one terminal would be unreadable.
    // Each review observes its own failure and the chain always stays resolved, so one
    // failed approval cannot skip every later prompt or make close() reject.
    draining = draining.then(async () => {
      for (;;) {
        if (closed) return
        const next = queue.shift()
        if (next === undefined) return
        activeOrderId = next.orderId
        try {
          await review(next)
        } catch (error) {
          options.output.write(`\nDispatch review failed: ${error instanceof Error ? error.message : String(error)}\n`)
        } finally {
          activeOrderId = null
        }
      }
    })
  }

  const enqueue = (orderId: string, binding: DispatchBinding): void => {
    if (closed) {
      cancelPending(orderId, 'session-shutdown')
      return
    }
    queue.push({ orderId, binding })
    schedule()
  }

  const wiring: OfficeDispatchWiring = {
    authority,
    instructionChars: DISPATCH_LIMITS.instructionChars,
    instructionBytes: DISPATCH_LIMITS.instructionBytes,
    bodyBytes: DISPATCH_LIMITS.requestBodyBytes,
    ...(options.launchAvailability === undefined ? {} : { availability: { ...options.launchAvailability } }),
    resolveSelection: (selectionId) => {
      const selection = current.selections.get(selectionId)
      if (selection === undefined) return null
      const verified = verifyDispatchInstance(selection)
      if (!verified.ok) {
        // Never retarget: a changed worktree drops the selection entirely.
        current.selections.delete(selectionId)
        return null
      }
      return pageSelection(selection)
    },
    // What the page may offer: the same page-safe projection resolveSelection returns, plus
    // the claims that were refused and why. The worktree identity never leaves the CLI.
    listSelections: () => ({
      selections: [...current.selections.values()].map(pageSelection),
      refused: current.refused.map((entry) => ({
        slotId: entry.slotId,
        claimKey: entry.claimKey,
        reason: entry.reason,
      })),
    }),
    createPendingOrder: async (input) => {
      const refuse = (code: string, reason: string): never => {
        const message =
          code === 'session-closed'
            ? 'The Office is shutting down; no order was created.'
            : code === 'selection-changed'
              ? 'The selection is no longer available.'
              : code === 'claim-held'
                ? 'Another dispatch order is unresolved for this claim.'
                : `The dispatch target changed since it was selected (${code}).`
        // The page gets the safe message; the full reason is a CLI-side diagnostic only.
        options.output.write(`\nDispatch order not created: ${escapeTerminalText(reason.slice(0, 300))}\n`)
        throw new OfficeDispatchRefusal(code, message, { diagnostic: reason })
      }
      if (closed) refuse('session-closed', 'the Office is shutting down')
      const selection = current.selections.get(input.selection.id)
      if (selection === undefined) return refuse('selection-changed', 'the selection is no longer available')
      const claimIdentity = dispatchClaimIdentity(selection)
      // The lock is held from revalidation until the order exists, and the same lock is
      // what a release or removal of this claim must take.
      try {
        return await withDispatchLock({ store: options.store, claimIdentity }, async () => {
          // The lock may have waited behind a launch or a release. Recheck what was true
          // before waiting: the session may be shutting down, or a refresh may have replaced
          // the selection this order would be created from.
          if (closed) return refuse('session-closed', 'the Office is shutting down')
          if (current.selections.get(selection.id) !== selection) {
            return refuse('selection-changed', 'the selection was replaced while waiting for the lock')
          }
          // A durable hold from an unresolved order is part of the target state: creating
          // another pending order under it would only queue a launch that must refuse.
          const hold = findUnresolvedDispatchForClaim(options.store, {
            repositoryRoot: selection.repositoryRoot,
            claimKey: selection.claimKey,
            branch: selection.branch,
            ticket: selection.ticket,
          })
          if (hold !== null) {
            return refuse(
              'claim-held',
              hold.kind === 'unreadable'
                ? 'the dispatch hold for this claim cannot be read'
                : `dispatch order ${hold.orderId} is ${hold.state} for this claim`,
            )
          }
          // Complete target revalidation, not just the directory instance: the registry,
          // branch, ticket URL repository, recorded agent and pinned slot repository must all
          // still describe the target the operator saw.
          const again = await verifySelection(selection)
          if (!again.ok) {
            current.selections.delete(selection.id)
            return refuse(again.code, again.reason)
          }
          // The verifier awaited Git and registry reads. Recheck every synchronous fact it
          // cannot see before anything durable is created -- registry, branch, ticket,
          // recorded agent and directory instance -- not just the directory.
          if (closed) return refuse('session-closed', 'the Office is shutting down')
          if (current.selections.get(selection.id) !== selection) {
            return refuse('selection-changed', 'the selection was replaced during revalidation')
          }
          const finalClaim = verifyRegisteredClaim(selection)
          if (!finalClaim.ok) {
            current.selections.delete(selection.id)
            return refuse(finalClaim.code, finalClaim.reason)
          }
          const finalInstance = verifyDispatchInstance(selection)
          if (!finalInstance.ok) {
            current.selections.delete(selection.id)
            return refuse(finalInstance.code, finalInstance.reason)
          }
          const order = createOrder({
            store: options.store,
            target: selection,
            instruction: input.instruction,
            ...(options.now === undefined ? {} : { now: options.now() }),
          })
          enqueue(order.orderId, {
            selectionId: selection.id,
            snapshotGeneration: selection.snapshotGeneration,
            instructionDigest: input.instructionDigest,
            sessionId: input.sessionId,
          })
          return { orderId: order.orderId }
        })
      } catch (error) {
        if (!(error instanceof OfficeDispatchRefusal)) {
          // Unexpected internal detail is printed here, escaped and bounded, and only the
          // generic message reaches the page.
          const detail = error instanceof Error ? error.message : String(error)
          options.output.write(`\nDispatch order failed: ${escapeTerminalText(detail.slice(0, 300))}\n`)
        }
        throw error
      }
    },
  }

  return {
    wiring,
    reason: null,
    update(snapshot) {
      const built = buildDispatchSelections(snapshot)
      current = { generation: built.generation, selections: new Map(built.selections), refused: [...built.refused] }
      // Immediately invalidate queued reviews an update made obsolete, rather than
      // waiting for their turn at the terminal.
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const entry = queue[index] as QueuedReview
        if (
          entry.binding.snapshotGeneration !== current.generation ||
          !current.selections.has(entry.binding.selectionId)
        ) {
          queue.splice(index, 1)
          cancelPending(entry.orderId, 'selection-changed-before-review')
        }
      }
      // The prompt that is already open belongs to the old set too: interrupt it now
      // instead of leaving an obsolete review waiting for an answer or its deadline.
      const active = activeReview
      if (
        active !== null &&
        (active.binding.snapshotGeneration !== current.generation ||
          !current.selections.has(active.binding.selectionId))
      ) {
        active.abort.abort('selection-changed')
      }
    },
    close() {
      if (closing !== null) return closing
      closing = (async () => {
        closed = true
        shutdown.abort()
        // Queued reviews will never be shown; cancel them durably now. The active review is
        // interrupted by the abort above: its own path persists CANCELLED when the answer
        // was not yet accepted, or REFUSED when a typed approval can no longer launch.
        for (const entry of queue.splice(0)) cancelPending(entry.orderId, 'session-shutdown')
        await draining
        // Defensive: a chain that settled with a review still marked active would otherwise
        // leave that order pending. Normally the review's own finally cleared it.
        if (activeOrderId !== null) cancelPending(activeOrderId, 'session-shutdown')
      })()
      return closing
    },
  }
}
