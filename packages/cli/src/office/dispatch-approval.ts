/**
 * The typed terminal approval for a dispatch order (ADR-0030, ADR-0033 slice 2).
 *
 * A launch needs a human to type a confirmation in the terminal that started the Office
 * listener, in the same process session. No browser value can stand in for it. This module
 * renders the exact target and instruction for review, reads the answer from the terminal,
 * consumes the single-use approval, and moves the order to `LAUNCH-APPROVED`.
 *
 * Every way a review can end is persisted: a wrong or empty answer, end of input, a
 * shutdown, a refresh and the pending deadline all leave a terminal pre-launch state or the
 * deadline's `EXPIRED`, never a pending order nobody will ever review again.
 */

import { createInterface } from 'node:readline'
import { AnvilError, ErrorCode } from '@anvil/core'
import type { DispatchBinding, DispatchTokenAuthority } from '@anvil/dashboard'
import {
  type DispatchOrder,
  type DispatchOrderState,
  type DispatchStore,
  dispatchClaimIdentity,
  readOrder,
  transitionOrder,
  withDispatchLock,
} from './dispatch-store.ts'

/**
 * Characters that can move the cursor, rewrite the line, or reorder the text a reviewer
 * sees: C0 and C1 controls, the bidirectional overrides and isolates, zero-width
 * characters and the BOM. Every one is escaped, so what is printed is exactly what was
 * approved.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

/** Render untrusted text for a terminal: no control, bidi or invisible character survives. */
export function escapeTerminalText(text: string): string {
  return text.replace(UNSAFE, (character) => {
    const code = character.codePointAt(0) ?? 0
    return `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`
  })
}

/**
 * The review text printed before the operator types.
 *
 * Every field that could come from a repository, a ticket or the operator is escaped; the
 * order id is anvil's own hex but is escaped too, so the rule is uniform.
 */
export function renderDispatchApproval(
  order: DispatchOrder,
  extras: { worktreePath?: string; launchNote?: string } = {},
): string {
  const ticket = order.ticket === null ? 'none' : `${order.ticket.key} (${order.ticket.provider} ${order.ticket.id})`
  const lines = [
    '',
    `Dispatch order ${escapeTerminalText(order.orderId)}`,
    `  Repository:  ${escapeTerminalText(order.repositoryRoot)} (slot ${escapeTerminalText(order.slotId)})`,
    `  Issue:       ${escapeTerminalText(ticket)}`,
    `  Claim:       ${escapeTerminalText(order.claimKey)} on ${escapeTerminalText(order.branch)}`,
    ...(extras.worktreePath === undefined ? [] : [`  Worktree:    ${escapeTerminalText(extras.worktreePath)}`]),
    '  Instruction:',
    `    ${escapeTerminalText(order.instruction)}`,
    '',
    `Type the order id (${escapeTerminalText(order.orderId)}) to approve.`,
    'Anything else, including an empty line, refuses it.',
    ...(extras.launchNote === undefined ? [] : ['', escapeTerminalText(extras.launchNote)]),
    '',
    '> ',
  ]
  return lines.join('\n')
}

/** How one terminal read ended. Only `line` carries an answer. */
type TerminalRead = { kind: 'line'; line: string } | { kind: 'eof' } | { kind: 'aborted' } | { kind: 'deadline' }

/**
 * Read one line from the terminal, or give up when the listener shuts down or the
 * order's persisted pending deadline passes.
 *
 * A stream that is not a TTY is refused before anything is asked: a pipe is not a review,
 * and ADR-0030 says no interactive TTY means no dispatch. The deadline is the order's, not
 * the prompt's: a review that waited in the queue cannot outlive it by waiting for a
 * keystroke that never comes.
 */
function readLine(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream,
  options: { signal?: AbortSignal; deadlineMs?: number } = {},
): Promise<TerminalRead> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ kind: 'aborted' })
      return
    }
    const iface = createInterface({ input, output, terminal: false })
    let answered = false
    let timer: NodeJS.Timeout | undefined
    const finish = (result: TerminalRead): void => {
      if (answered) return
      answered = true
      options.signal?.removeEventListener('abort', onAbort)
      if (timer !== undefined) clearTimeout(timer)
      iface.close()
      resolve(result)
    }
    const onAbort = (): void => finish({ kind: 'aborted' })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    iface.once('line', (line) => finish({ kind: 'line', line }))
    iface.once('close', () => finish({ kind: 'eof' }))
    if (options.deadlineMs !== undefined && options.deadlineMs > 0) {
      // Not unref'd: the deadline is the bound on an awaited read, and it must fire even
      // when the terminal is the only thing left in an otherwise idle event loop.
      timer = setTimeout(() => finish({ kind: 'deadline' }), options.deadlineMs)
    }
  })
}

export type PendingCancelResult = 'cancelled' | 'not-pending' | 'absent' | 'unknown'

/**
 * Cancel one still-pending order, guarded by a re-read.
 *
 * The transition is journaled and atomic, so two writers racing the same order are safe:
 * the loser sees a state that is no longer `PENDING` and reports that instead of treating
 * its own failed write as a successful cancellation. A persistence failure while the order
 * is still pending is thrown -- callers must never print "cancelled" for an order that is
 * still waiting for review.
 */
export function cancelPendingOrder(options: {
  store: DispatchStore
  orderId: string
  detail: string
  now?: Date
  /** Test seam: the write, so a partial persistence failure can be exercised. */
  transition?: typeof transitionOrder
}): PendingCancelResult {
  const read = readOrder(options.store, options.orderId)
  // An absent order is not the same observed fact as a readable order that left
  // PENDING: the record may have been lost while a child exists.
  if (read.state === 'absent') return 'absent'
  if (read.state === 'unknown') return 'unknown'
  if (read.order.state !== 'PENDING') return 'not-pending'
  try {
    ;(options.transition ?? transitionOrder)({
      store: options.store,
      orderId: options.orderId,
      to: 'CANCELLED',
      ...(options.now === undefined ? {} : { now: options.now }),
      detail: options.detail,
    })
    return 'cancelled'
  } catch (cause) {
    // Only a readable, persisted competing state may suppress this failure. An order
    // that still reads PENDING, or one that is now absent or unreadable (a journal append
    // without its state replacement), does not prove anything was cancelled.
    const again = readOrder(options.store, options.orderId)
    if (again.state === 'present' && again.order.state !== 'PENDING') return 'not-pending'
    throw cause
  }
}

/** Cancel and turn anything but a proved cancellation into a reported failure. */
function cancelOrReport(options: {
  store: DispatchStore
  orderId: string
  detail: string
  now?: Date
}): 'cancelled' | 'not-pending' {
  const result = cancelPendingOrder(options)
  if (result === 'unknown' || result === 'absent') {
    throw new AnvilError(
      ErrorCode.Usage,
      result === 'absent'
        ? `No dispatch order ${options.orderId}, so it could not be cancelled`
        : `The dispatch order ${options.orderId} cannot be read, so it could not be cancelled`,
      { hint: 'Inspect the order directory; a missing or damaged order is never treated as cancelled.' },
    )
  }
  return result
}

/** What a deadline check observed, so a caller never reports an expiry that did not happen. */
export type DispatchExpiry =
  | { kind: 'not-due' }
  | { kind: 'expired' }
  | { kind: 'competing'; state: DispatchOrderState }

/**
 * At or past the persisted pending deadline, the order is over.
 *
 * The exact boundary expires, matching expirePendingOrders: a deadline belongs to the
 * order, not to when its approval prompt happens to be shown, so a prompt that waited in the
 * queue cannot reset it.
 */
function expireIfPastDeadline(
  store: DispatchStore,
  order: DispatchOrder,
  now: Date,
  /** Test seam: the write, so a storage failure can be distinguished from a competed transition. */
  transition: typeof transitionOrder = transitionOrder,
): DispatchExpiry {
  if (Date.parse(order.pendingExpiresAt) > now.getTime()) return { kind: 'not-due' }
  const latest = readOrder(store, order.orderId)
  // Absent or unreadable storage is not a completed expiry. Reporting it as one would
  // claim the deadline ended the order when nothing durable proves that.
  if (latest.state === 'absent') {
    throw new AnvilError(ErrorCode.Usage, `No dispatch order ${order.orderId}, so its expiry cannot be confirmed`, {
      hint: 'Inspect the order directory; a missing order is not an expired one.',
    })
  }
  if (latest.state === 'unknown') {
    throw new AnvilError(ErrorCode.Usage, `The dispatch order ${order.orderId} cannot be trusted: ${latest.reason}`, {
      hint: 'Inspect the order directory; a damaged order is not an expired one.',
    })
  }
  if (latest.order.state === 'PENDING') {
    try {
      transition({ store, orderId: order.orderId, to: 'EXPIRED', now, detail: 'pending-order-expired' })
    } catch (cause) {
      // A failed write is not evidence that another writer completed the transition. Only
      // an observed different persisted state may be treated as resolved; a still-pending,
      // absent or unreadable order propagates the failure.
      const again = readOrder(store, order.orderId)
      if (again.state === 'present' && again.order.state !== 'PENDING') {
        return { kind: 'competing', state: again.order.state }
      }
      throw cause
    }
    return { kind: 'expired' }
  }
  // Another writer already moved it: report that persisted state, never a claimed expiry.
  return { kind: 'competing', state: latest.order.state }
}

export { expireIfPastDeadline }

export type DispatchApprovalResult = 'approved' | 'refused' | 'no-terminal' | 'cancelled'

/**
 * Ask for, and consume, the typed approval of one `PENDING` order.
 *
 * The order is re-read after the answer: a selection or instruction that changed while the
 * operator was typing is refused rather than approved. A refreshed snapshot invalidates
 * the review too, so `isCurrent` is checked before the order can move.
 *
 * `onApproved` is the atomic handoff to a launch. When it is given, the approval is not
 * committed on its own: the global and per-claim dispatch locks are taken first, the order,
 * binding and deadline are re-read, `LAUNCH-APPROVED` is persisted, and the callback runs
 * under the same coordination ownership. Startup recovery takes that same global lock, so
 * it can never steal an approval that a live listener is just about to launch.
 */
export async function approveDispatchOrder<T = void>(options: {
  store: DispatchStore
  orderId: string
  authority: DispatchTokenAuthority
  binding: DispatchBinding
  input?: NodeJS.ReadableStream & { isTTY?: boolean }
  output?: NodeJS.WritableStream
  /** Aborted when the Office shuts down; the prompt then resolves without an answer. */
  signal?: AbortSignal
  /**
   * Whether the selection this order was created from is still the current one. A
   * refreshed snapshot replaces every selection id, so a review that spanned a refresh is
   * no longer a review of what would launch.
   */
  isCurrent?: () => boolean
  /** The worktree the order would run in, shown in the review. */
  worktreePath?: string
  /** What approval permits in this session, shown in the review. */
  launchNote?: string
  /** Injected by tests, so the pending deadline can be pinned. */
  now?: () => Date
  /**
   * Continue under the approval's locks after `LAUNCH-APPROVED` is persisted. It must not
   * take the dispatch locks again; the approval still owns them.
   */
  onApproved?: (order: DispatchOrder) => Promise<T>
}): Promise<DispatchApprovalResult> {
  const input = options.input ?? (process.stdin as NodeJS.ReadableStream & { isTTY?: boolean })
  const output = options.output ?? process.stderr
  const now = options.now ?? (() => new Date())

  const before = readOrder(options.store, options.orderId)
  if (before.state !== 'present') {
    throw new AnvilError(
      ErrorCode.Usage,
      before.state === 'absent'
        ? `No dispatch order ${options.orderId}`
        : `The dispatch order ${options.orderId} cannot be trusted: ${before.reason}`,
    )
  }
  if (before.order.state !== 'PENDING') {
    throw new AnvilError(ErrorCode.Usage, `Only a PENDING order can be approved; this one is ${before.order.state}`)
  }
  if (before.order.instructionDigest !== options.binding.instructionDigest) {
    throw new AnvilError(ErrorCode.Usage, 'The order instruction no longer matches the approved preview')
  }

  if (input.isTTY !== true) return 'no-terminal'

  const startedAt = now()
  const earlyExpiry = expireIfPastDeadline(options.store, before.order, startedAt)
  if (earlyExpiry.kind !== 'not-due') {
    output.write(
      earlyExpiry.kind === 'expired'
        ? '\nDispatch not approved: the order expired before it was reviewed.\n'
        : `\nDispatch not approved: the order is ${earlyExpiry.state}.\n`,
    )
    return 'refused'
  }

  const approval = options.authority.issueApproval(options.binding, before.order.orderId)
  output.write(
    renderDispatchApproval(before.order, {
      ...(options.worktreePath === undefined ? {} : { worktreePath: options.worktreePath }),
      ...(options.launchNote === undefined ? {} : { launchNote: options.launchNote }),
    }),
  )
  const typedRead = await readLine(input, output, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    deadlineMs: Date.parse(before.order.pendingExpiresAt) - startedAt.getTime(),
  })
  if (typedRead.kind === 'aborted') {
    // Shutdown or a refresh is an outcome, not an unanswered prompt: persist it before
    // saying so. The abort reason decides which one, never the elapsed time.
    const selectionChanged = options.signal?.reason === 'selection-changed'
    cancelOrReport({
      store: options.store,
      orderId: options.orderId,
      detail: selectionChanged ? 'snapshot-changed-during-review' : 'session-shutdown-during-review',
      ...(options.now === undefined ? {} : { now: now() }),
    })
    output.write(
      selectionChanged
        ? '\nDispatch cancelled: the snapshot changed while you were reviewing.\n'
        : '\nDispatch cancelled: the Office is shutting down.\n',
    )
    return 'cancelled'
  }
  if (typedRead.kind === 'deadline') {
    // The timer measured real time from the persisted deadline, so the order is over even
    // when an injected clock is pinned for a test. Record the expiry at the deadline.
    const latest = readOrder(options.store, options.orderId)
    if (latest.state === 'absent') {
      throw new AnvilError(ErrorCode.Usage, `No dispatch order ${options.orderId}, so its expiry cannot be confirmed`, {
        hint: 'Inspect the order directory; a missing order is not an expired one.',
      })
    }
    if (latest.state === 'unknown') {
      throw new AnvilError(
        ErrorCode.Usage,
        `The dispatch order ${options.orderId} cannot be trusted: ${latest.reason}`,
        {
          hint: 'Inspect the order directory; a damaged order is not an expired one.',
        },
      )
    }
    if (latest.order.state === 'PENDING') {
      const at = Math.max(now().getTime(), Date.parse(latest.order.pendingExpiresAt))
      try {
        transitionOrder({
          store: options.store,
          orderId: options.orderId,
          to: 'EXPIRED',
          now: new Date(at),
          detail: 'pending-order-expired',
        })
      } catch (cause) {
        // Only an observed competing transition is resolved by the other writer; a still
        // pending, absent or unreadable order with a failed write is reported, never
        // silently dropped.
        const again = readOrder(options.store, options.orderId)
        if (!(again.state === 'present' && again.order.state !== 'PENDING')) throw cause
        // The other writer's persisted state wins; do not claim this prompt expired it.
        output.write(`\nDispatch not approved: the order is ${again.order.state}.\n`)
        return 'refused'
      }
      output.write('\nDispatch not approved: the order expired while it was being reviewed.\n')
      return 'refused'
    }
    // The order already left PENDING: say what is persisted instead of claiming it expired.
    output.write(`\nDispatch not approved: the order is ${latest.order.state}.\n`)
    return 'refused'
  }
  const typed = typedRead.kind === 'line' ? typedRead.line : ''

  const verdict = options.authority.typeApproval(approval.id, typed.trim())
  if (verdict !== 'approved') {
    cancelOrReport({
      store: options.store,
      orderId: options.orderId,
      detail: verdict === 'missing' ? 'approval-expired' : 'wrong-approval-answer',
      ...(options.now === undefined ? {} : { now: now() }),
    })
    output.write('\nDispatch not approved.\n')
    return 'refused'
  }
  if (options.isCurrent !== undefined && !options.isCurrent()) {
    // The operator reviewed a target that a refresh replaced. Cancel rather than leave a
    // pending order nobody will approve: its review can never be reproduced from this page.
    cancelOrReport({
      store: options.store,
      orderId: options.orderId,
      detail: 'snapshot-changed-during-review',
      ...(options.now === undefined ? {} : { now: now() }),
    })
    output.write('\nDispatch not approved: the snapshot changed while you were reviewing it.\n')
    return 'refused'
  }
  const consumeOrCancel = (): boolean => {
    if (options.authority.consumeApproval(approval.id, options.binding)) return true
    // The token was already used or expired, or the binding changed. The order itself may
    // still be trustworthy, but this review can never authorize it: close it, don't strand it.
    cancelOrReport({
      store: options.store,
      orderId: options.orderId,
      detail: 'approval-consumption-failed',
      ...(options.now === undefined ? {} : { now: now() }),
    })
    output.write('\nDispatch not approved: the approval was no longer valid.\n')
    return false
  }

  // Revalidate after the approval, before acting on it: the same binding, still pending,
  // and not past its deadline while the operator was typing.
  const after = readOrder(options.store, options.orderId)
  if (after.state !== 'present') {
    // Absent or unreadable storage is reported explicitly, never presented as a completed
    // approval outcome.
    throw new AnvilError(
      ErrorCode.Usage,
      after.state === 'absent'
        ? `No dispatch order ${options.orderId}, so the approval cannot be confirmed`
        : `The dispatch order ${options.orderId} cannot be trusted: ${after.reason}`,
      { hint: 'Inspect the order directory; a missing or damaged order is not an approved one.' },
    )
  }
  const afterExpiry =
    after.order.state === 'PENDING'
      ? expireIfPastDeadline(options.store, after.order, now())
      : { kind: 'not-due' as const }
  if (
    after.order.state !== 'PENDING' ||
    after.order.instructionDigest !== options.binding.instructionDigest ||
    afterExpiry.kind !== 'not-due'
  ) {
    if (after.order.state === 'PENDING') {
      cancelOrReport({
        store: options.store,
        orderId: options.orderId,
        detail: 'order-changed-during-review',
        ...(options.now === undefined ? {} : { now: now() }),
      })
    }
    output.write(
      afterExpiry.kind === 'competing'
        ? `\nDispatch not approved: the order is ${afterExpiry.state}.\n`
        : '\nDispatch not approved: the order changed or expired while you were typing.\n',
    )
    return 'refused'
  }

  const onApproved = options.onApproved
  if (onApproved === undefined) {
    if (!consumeOrCancel()) return 'refused'
    transitionOrder({
      store: options.store,
      orderId: options.orderId,
      to: 'LAUNCH-APPROVED',
      detail: 'typed-terminal-approval',
    })
    output.write('\nApproved. The order is now LAUNCH-APPROVED.\n')
    return 'approved'
  }

  let result: DispatchApprovalResult = 'approved'
  await withDispatchLock({ store: options.store, claimIdentity: dispatchClaimIdentity(after.order) }, async () => {
    // The locks may have waited behind a launch, a release or a recovery. Re-read
    // everything the review was about before committing the typed approval.
    const locked = readOrder(options.store, options.orderId)
    if (locked.state !== 'present') {
      // Absent or unreadable storage after the wait is a storage failure, not an
      // observed competing state and not an ordinary refusal: nothing durable was
      // established, so the caller's failure reporting must run.
      throw new AnvilError(
        ErrorCode.Usage,
        locked.state === 'absent'
          ? `No dispatch order ${options.orderId}, so the approval cannot be confirmed`
          : `The dispatch order ${options.orderId} cannot be trusted: ${locked.reason}`,
        { hint: 'Inspect the order directory; a missing or damaged order is not a refusal.' },
      )
    }
    if (locked.order.state !== 'PENDING') {
      // A competing writer moved it; report the persisted state instead of pretending
      // this approval refused it.
      output.write(`\nDispatch not approved: the order is ${locked.order.state}.\n`)
      result = 'refused'
      return
    }
    // Shutdown or a refresh while this waited for the lock is checked again here: the
    // state that was true before the wait is not the state the approval commits under.
    if (options.signal?.aborted) {
      const selectionChanged = options.signal.reason === 'selection-changed'
      cancelOrReport({
        store: options.store,
        orderId: options.orderId,
        detail: selectionChanged ? 'snapshot-changed-during-review' : 'session-shutdown-during-review',
        ...(options.now === undefined ? {} : { now: now() }),
      })
      result = 'cancelled'
      return
    }
    if (locked.order.instructionDigest !== options.binding.instructionDigest) {
      cancelOrReport({
        store: options.store,
        orderId: options.orderId,
        detail: 'order-changed-before-approval',
        ...(options.now === undefined ? {} : { now: now() }),
      })
      result = 'refused'
      return
    }
    const lockedExpiry = expireIfPastDeadline(options.store, locked.order, now())
    if (lockedExpiry.kind !== 'not-due') {
      output.write(
        lockedExpiry.kind === 'expired'
          ? '\nDispatch not approved: the order expired before it could be approved.\n'
          : `\nDispatch not approved: the order is ${lockedExpiry.state}.\n`,
      )
      result = 'refused'
      return
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      cancelOrReport({
        store: options.store,
        orderId: options.orderId,
        detail: 'snapshot-changed-during-review',
        ...(options.now === undefined ? {} : { now: now() }),
      })
      output.write('\nDispatch not approved: the snapshot changed while you were reviewing it.\n')
      result = 'refused'
      return
    }
    // The authority is consumed under the same ownership that persists the approval and
    // launches it, so a token is never spent on an order that then cannot be settled.
    if (!consumeOrCancel()) {
      result = 'refused'
      return
    }
    transitionOrder({
      store: options.store,
      orderId: options.orderId,
      to: 'LAUNCH-APPROVED',
      ...(options.now === undefined ? {} : { now: now() }),
      detail: 'typed-terminal-approval',
    })
    output.write('\nApproved. The order is now LAUNCH-APPROVED.\n')
    await onApproved(locked.order)
  })
  return result
}
