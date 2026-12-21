/**
 * The typed terminal approval for a dispatch order (ADR-0030, ADR-0033 slice 2).
 *
 * A launch needs a human to type a confirmation in the terminal that started the Office
 * listener, in the same process session. No browser value can stand in for it. This module
 * renders the exact target and instruction for review, reads the answer from the terminal,
 * consumes the single-use approval, and moves the order to `LAUNCH-APPROVED`.
 *
 * It starts nothing itself: it ends at `LAUNCH-APPROVED`, and the dispatch session decides
 * whether a launch follows.
 */

import { createInterface } from 'node:readline'
import { AnvilError, ErrorCode } from '@anvil/core'
import type { DispatchBinding, DispatchTokenAuthority } from '@anvil/dashboard'
import { type DispatchOrder, type DispatchStore, readOrder, transitionOrder } from './dispatch-store.ts'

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

/**
 * Read one line from the terminal, or give up when the listener shuts down.
 *
 * A stream that is not a TTY is refused before anything is asked: a pipe is not a review,
 * and ADR-0030 says no interactive TTY means no dispatch. `null` means the read was
 * cancelled by the shutdown signal, which is not the operator refusing.
 */
function readLine(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream,
  signal?: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null)
      return
    }
    const iface = createInterface({ input, output, terminal: false })
    let answered = false
    const finish = (line: string | null): void => {
      if (answered) return
      answered = true
      signal?.removeEventListener('abort', onAbort)
      iface.close()
      resolve(line)
    }
    const onAbort = (): void => finish(null)
    signal?.addEventListener('abort', onAbort, { once: true })
    iface.once('line', (line) => finish(line))
    iface.once('close', () => finish(''))
  })
}

/**
 * At or past the persisted pending deadline, the order is over.
 *
 * The exact boundary expires, matching expirePendingOrders: a deadline belongs to the
 * order, not to when its approval prompt happens to be shown, so a prompt that waited in the
 * queue cannot reset it.
 */
function expireIfPastDeadline(store: DispatchStore, order: DispatchOrder, now: Date): boolean {
  if (Date.parse(order.pendingExpiresAt) > now.getTime()) return false
  const latest = readOrder(store, order.orderId)
  if (latest.state === 'present' && latest.order.state === 'PENDING') {
    try {
      transitionOrder({ store, orderId: order.orderId, to: 'EXPIRED', now, detail: 'pending-order-expired' })
    } catch {
      // Another process moved it between the read and the transition. It is no longer a
      // pending order either way, so the refusal below is still the honest answer.
    }
  }
  return true
}

export type DispatchApprovalResult = 'approved' | 'refused' | 'no-terminal' | 'cancelled'

/**
 * Ask for, and consume, the typed approval of one `PENDING` order.
 *
 * The order is re-read after the answer: a selection or instruction that changed while the
 * operator was typing is refused rather than approved. A refreshed snapshot invalidates
 * the review too, so `isCurrent` is checked before the order can move. On approval the
 * order moves to `LAUNCH-APPROVED`; the caller decides whether a launch follows.
 */
export async function approveDispatchOrder(options: {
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
}): Promise<DispatchApprovalResult> {
  const input = options.input ?? (process.stdin as NodeJS.ReadableStream & { isTTY?: boolean })
  const output = options.output ?? process.stderr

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

  const now = options.now?.() ?? new Date()
  if (expireIfPastDeadline(options.store, before.order, now)) {
    output.write('\nDispatch not approved: the order expired before it was reviewed.\n')
    return 'refused'
  }

  const approval = options.authority.issueApproval(options.binding, before.order.orderId)
  output.write(
    renderDispatchApproval(before.order, {
      ...(options.worktreePath === undefined ? {} : { worktreePath: options.worktreePath }),
      ...(options.launchNote === undefined ? {} : { launchNote: options.launchNote }),
    }),
  )
  const typed = await readLine(input, output, options.signal)
  if (typed === null) {
    output.write('\nDispatch cancelled: the Office is shutting down.\n')
    return 'cancelled'
  }

  const verdict = options.authority.typeApproval(approval.id, typed.trim())
  if (verdict !== 'approved') {
    output.write('\nDispatch not approved.\n')
    return 'refused'
  }
  if (options.isCurrent !== undefined && !options.isCurrent()) {
    // The operator reviewed a target that a refresh replaced. Cancel rather than leave a
    // pending order nobody will approve: its review can never be reproduced from this page.
    try {
      transitionOrder({
        store: options.store,
        orderId: options.orderId,
        to: 'CANCELLED',
        detail: 'snapshot-changed-during-review',
      })
    } catch {
      // Another process moved it first; the refusal below is still the answer.
    }
    output.write('\nDispatch not approved: the snapshot changed while you were reviewing it.\n')
    return 'refused'
  }
  if (!options.authority.consumeApproval(approval.id, options.binding)) {
    output.write('\nDispatch not approved: the selection changed.\n')
    return 'refused'
  }

  // Revalidate after the approval, before acting on it: the same binding, still pending,
  // and not past its deadline while the operator was typing.
  const after = readOrder(options.store, options.orderId)
  if (
    after.state !== 'present' ||
    after.order.state !== 'PENDING' ||
    after.order.instructionDigest !== options.binding.instructionDigest ||
    expireIfPastDeadline(options.store, after.order, options.now?.() ?? new Date())
  ) {
    output.write('\nDispatch not approved: the order changed or expired while you were typing.\n')
    return 'refused'
  }

  transitionOrder({
    store: options.store,
    orderId: options.orderId,
    to: 'LAUNCH-APPROVED',
    detail: 'typed-terminal-approval',
  })
  output.write('\nApproved. The order is now LAUNCH-APPROVED.\n')
  return 'approved'
}
