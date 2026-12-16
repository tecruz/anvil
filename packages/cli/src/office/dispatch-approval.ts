/**
 * The typed terminal approval for a dispatch order (ADR-0030, ADR-0033 slice 2).
 *
 * A launch needs a human to type a confirmation in the terminal that started the Office
 * listener, in the same process session. No browser value can stand in for it. This module
 * renders the exact target and instruction for review, reads the answer from the terminal,
 * consumes the single-use approval, and moves the order to `LAUNCH-APPROVED`.
 *
 * It starts nothing: `LAUNCH-APPROVED` is where slice 2 stops, and the supervised spawn is
 * a later slice.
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
export function renderDispatchApproval(order: DispatchOrder): string {
  const ticket = order.ticket === null ? 'none' : `${order.ticket.key} (${order.ticket.provider} ${order.ticket.id})`
  const lines = [
    '',
    `Dispatch order ${escapeTerminalText(order.orderId)}`,
    `  Repository:  ${escapeTerminalText(order.repositoryRoot)} (slot ${escapeTerminalText(order.slotId)})`,
    `  Issue:       ${escapeTerminalText(ticket)}`,
    `  Claim:       ${escapeTerminalText(order.claimKey)} on ${escapeTerminalText(order.branch)}`,
    '  Instruction:',
    `    ${escapeTerminalText(order.instruction)}`,
    '',
    `Type the order id (${escapeTerminalText(order.orderId)}) to approve.`,
    'Anything else, including an empty line, refuses it.',
    '',
    '> ',
  ]
  return lines.join('\n')
}

/**
 * Read one line from the terminal.
 *
 * A stream that is not a TTY is refused before anything is asked: a pipe is not a review,
 * and ADR-0030 says no interactive TTY means no dispatch.
 */
function readLine(input: NodeJS.ReadableStream & { isTTY?: boolean }, output: NodeJS.WritableStream): Promise<string> {
  return new Promise((resolve) => {
    const iface = createInterface({ input, output, terminal: false })
    let answered = false
    iface.once('line', (line) => {
      answered = true
      iface.close()
      resolve(line)
    })
    iface.once('close', () => {
      if (!answered) resolve('')
    })
  })
}

export type DispatchApprovalResult = 'approved' | 'refused' | 'no-terminal'

/**
 * Ask for, and consume, the typed approval of one `PENDING` order.
 *
 * The order is re-read after the answer: a selection or instruction that changed while the
 * operator was typing is refused rather than approved. On approval the order moves to
 * `LAUNCH-APPROVED`; nothing is launched.
 */
export async function approveDispatchOrder(options: {
  store: DispatchStore
  orderId: string
  authority: DispatchTokenAuthority
  binding: DispatchBinding
  input?: NodeJS.ReadableStream & { isTTY?: boolean }
  output?: NodeJS.WritableStream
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

  const approval = options.authority.issueApproval(options.binding, before.order.orderId)
  output.write(renderDispatchApproval(before.order))
  const typed = await readLine(input, output)

  const verdict = options.authority.typeApproval(approval.id, typed.trim())
  if (verdict !== 'approved') {
    output.write('\nDispatch not approved.\n')
    return 'refused'
  }
  if (!options.authority.consumeApproval(approval.id, options.binding)) {
    output.write('\nDispatch not approved: the selection changed.\n')
    return 'refused'
  }

  // Revalidate after the approval, before acting on it: the same binding and still pending.
  const after = readOrder(options.store, options.orderId)
  if (
    after.state !== 'present' ||
    after.order.state !== 'PENDING' ||
    after.order.instructionDigest !== options.binding.instructionDigest
  ) {
    output.write('\nDispatch not approved: the order changed while you were typing.\n')
    return 'refused'
  }

  transitionOrder({
    store: options.store,
    orderId: options.orderId,
    to: 'LAUNCH-APPROVED',
    detail: 'typed-terminal-approval',
  })
  output.write('\nApproved. Nothing is launched by this version.\n')
  return 'approved'
}
