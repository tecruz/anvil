/**
 * The dispatch session (ADR-0033 enablement wiring).
 *
 * The pieces of Office dispatch that live in the CLI process: the selectable set derived
 * from the snapshot, the listener wiring, and the queue that hands each created order to
 * the typed terminal approval one at a time.
 *
 * It starts no process itself: after a typed approval it hands the order to the launch
 * step, and without one the order stops at `LAUNCH-APPROVED`. Without an interactive
 * terminal there is no session at all.
 */

import type { DispatchBinding, OfficeDispatchSelection, OfficeDispatchWiring, OfficeSnapshot } from '@anvil/dashboard'
import { DispatchTokenAuthority } from '@anvil/dashboard'
import { approveDispatchOrder, type DispatchApprovalResult } from './dispatch-approval.ts'
import {
  buildDispatchSelections,
  type DispatchSelection,
  type RefusedClaim,
  verifyDispatchSelection,
} from './dispatch-selections.ts'
import {
  createOrder,
  DISPATCH_LIMITS,
  type DispatchStore,
  dispatchClaimIdentity,
  readOrder,
  releaseDispatchBlock,
  transitionOrder,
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
   * The launch step, run once after a typed approval moved the order to
   * `LAUNCH-APPROVED`. The Office command wires the real launch; omitted means approval
   * only (the order stops at `LAUNCH-APPROVED`). The signal aborts when the Office shuts
   * down, so a running launch is cancelled rather than waited for forever.
   */
  launch?: (input: {
    orderId: string
    selection: DispatchSelection
    /** The instruction digest the operator approved. */
    instructionDigest: string
    isCurrent: () => boolean
    signal: AbortSignal
  }) => Promise<{ outcome: string; detail: string }>
}

export interface DispatchSession {
  /** The listener wiring, or null when the terminal cannot host dispatch. */
  wiring: OfficeDispatchWiring | null
  /** Why there is no wiring, when there is none. */
  reason: string | null
  /** Replace the selectable set, as a fresh snapshot does. */
  update(snapshot: OfficeSnapshot): void
  /** Wait for the queued approvals to finish. */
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
  let draining: Promise<void> = Promise.resolve()
  let closed = false
  // Shutdown has to interrupt the prompt that is waiting for a keystroke, not just the
  // queue behind it: an operator who walks away must not keep the listener's process open.
  const shutdown = new AbortController()
  const results: DispatchApprovalResult[] = []

  const enqueue = (orderId: string, binding: DispatchBinding): void => {
    if (closed) return
    // One at a time, in order: two prompts interleaved on one terminal would be unreadable.
    // Each step observes its own failure and the chain always stays resolved, so one failed
    // approval cannot skip every later prompt or make close() reject.
    draining = draining.then(async () => {
      if (closed) return
      // The queue can wait behind another approval while the page refreshes. Recheck the
      // review this order was queued for before showing its prompt: an obsolete order is
      // cancelled silently instead of asking for a confirmation that no longer means
      // anything (and cannot name its worktree).
      const reviewed = current.selections.get(binding.selectionId)
      if (reviewed === undefined || current.generation !== binding.snapshotGeneration) {
        try {
          transitionOrder({ store: options.store, orderId, to: 'CANCELLED', detail: 'selection-changed-before-review' })
        } catch {
          // The order was already resolved or expired; nothing is left to cancel.
        }
        return
      }
      let approvedSelection: DispatchSelection | undefined
      try {
        // The prompt names the worktree it is about and what approval permits, so the
        // operator is not asked to type an id for an unstated action.
        const result = await approveDispatchOrder({
          store: options.store,
          orderId,
          authority,
          binding,
          input: options.input,
          output: options.output,
          signal: shutdown.signal,
          // A refresh replaces the whole selection set, so an approval typed against the
          // old one is cancelled instead of quietly applying to a new review.
          isCurrent: () => current.generation === binding.snapshotGeneration,
          worktreePath: reviewed.rootIdentity.path,
          launchNote:
            options.launch === undefined
              ? 'This session has no launch step: approval only, nothing starts.'
              : 'Approval authorizes a launch of the fixed OpenCode agent in this worktree where OS containment is available. The browser cannot approve or launch.',
          ...(options.now === undefined ? {} : { now: options.now }),
        })
        results.push(result)
        if (result !== 'approved' || options.launch === undefined) return
        if (closed) {
          // Shutdown raced the approval: the order was approved but this session can no
          // longer launch it. Leave it in a terminal pre-launch state, not approved forever.
          try {
            transitionOrder({ store: options.store, orderId, to: 'REFUSED', detail: 'session-shutdown' })
          } catch {
            // Resolved elsewhere; nothing is left to clean up here.
          }
          return
        }
        // The approval belongs to the selection it was shown for. A snapshot that replaced
        // the set since then has no entry, and the launch is never retargeted. The order
        // ends REFUSED, a terminal pre-launch state, so it cannot sit approved forever.
        const selection = current.selections.get(binding.selectionId)
        if (selection === undefined) {
          try {
            transitionOrder({
              store: options.store,
              orderId,
              to: 'REFUSED',
              detail: 'selection-changed-after-approval',
            })
          } catch {
            // The order was already resolved elsewhere; the message below still holds.
          }
          options.output.write('\nDispatch not launched: the selection changed after it was approved.\n')
          return
        }
        approvedSelection = selection
        const launched = await options.launch({
          orderId,
          selection,
          instructionDigest: binding.instructionDigest,
          signal: shutdown.signal,
          isCurrent: () =>
            !closed &&
            current.generation === binding.snapshotGeneration &&
            current.selections.get(binding.selectionId) === selection,
        })
        options.output.write(`\nDispatch ${orderId}: ${launched.outcome} (${launched.detail}).\n`)
      } catch (error) {
        options.output.write(`\nDispatch approval failed: ${error instanceof Error ? error.message : String(error)}\n`)
        // An approved order that never reached the launch would otherwise stay
        // LAUNCH-APPROVED forever: nothing expires or prunes it. That state proves no
        // child started (a spawn moves it to DISPATCHED-UNCERTAIN first), so resolve it
        // and drop the block a failed attempt may have taken.
        try {
          // The same global lock as a launch or a reconciliation: the order is re-read
          // and the block removed as one protocol, never between another writer's check
          // and its replacement.
          await withDispatchGlobalLock(options.store, async () => {
            const read = readOrder(options.store, orderId)
            if (read.state === 'present' && read.order.state === 'LAUNCH-APPROVED') {
              transitionOrder({ store: options.store, orderId, to: 'REFUSED', detail: 'launch-failed' })
              if (approvedSelection !== undefined) {
                releaseDispatchBlock({
                  store: options.store,
                  claimIdentity: dispatchClaimIdentity(approvedSelection),
                  orderId,
                })
              }
            }
          })
        } catch {
          // The order moved or the store is unreadable; nothing more can be proven here.
        }
      }
    })
  }

  const wiring: OfficeDispatchWiring = {
    authority,
    instructionChars: DISPATCH_LIMITS.instructionChars,
    instructionBytes: DISPATCH_LIMITS.instructionBytes,
    bodyBytes: DISPATCH_LIMITS.requestBodyBytes,
    resolveSelection: (selectionId) => {
      const selection = current.selections.get(selectionId)
      if (selection === undefined) return null
      const verified = verifyDispatchSelection(selection)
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
      if (closed) throw new Error('The Office is shutting down; no new order was created.')
      const selection = current.selections.get(input.selection.id)
      if (selection === undefined) {
        throw new Error('The selection is no longer available.')
      }
      const claimIdentity = dispatchClaimIdentity(selection)
      // The lock is held from revalidation until the order exists, and the same lock is
      // what a release or removal of this claim must take.
      return withDispatchLock({ store: options.store, claimIdentity }, async () => {
        // The lock may have waited behind a launch or a release. Recheck what was true
        // before waiting: the session may be shutting down, or a refresh may have replaced
        // the selection this order would be created from.
        if (closed) throw new Error('The Office is shutting down; no new order was created.')
        if (current.selections.get(selection.id) !== selection) {
          throw new Error('The selection is no longer available.')
        }
        const again = verifyDispatchSelection(selection)
        if (!again.ok) {
          current.selections.delete(selection.id)
          throw new Error(again.reason)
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
    },
  }

  return {
    wiring,
    reason: null,
    update(snapshot) {
      const built = buildDispatchSelections(snapshot)
      current = { generation: built.generation, selections: new Map(built.selections), refused: [...built.refused] }
    },
    async close() {
      closed = true
      shutdown.abort()
      await draining
    },
  }
}
