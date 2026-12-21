/**
 * The typed terminal approval for a dispatch order.
 *
 * The terminal is a pair of in-memory streams, never a real TTY, so the tests type the
 * answer exactly as an operator would and nothing is launched.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import { type DispatchBinding, DispatchTokenAuthority } from '@anvil/dashboard'
import { approveDispatchOrder, escapeTerminalText, renderDispatchApproval } from '../src/office/dispatch-approval.ts'
import {
  createOrder,
  type DispatchOrder,
  type DispatchStore,
  dispatchInstructionDigest,
  prepareDispatchStore,
  readOrder,
} from '../src/office/dispatch-store.ts'

const INSTRUCTION = 'Fix the failing test and run npm test.'

let store: DispatchStore
const roots: string[] = []
before(() => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'anvil-dispatch-approval-')))
  roots.push(base)
  store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: base })
})
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

let nextOrder = 0
function pendingOrder(): DispatchOrder {
  nextOrder += 1
  return createOrder({
    store,
    target: {
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: 'gh-42',
      branch: 'gh-42-fix',
      ticket: { provider: 'github', id: '42', key: 'gh-42' },
    },
    instruction: INSTRUCTION,
    orderId: nextOrder.toString(16).padStart(32, 'b'),
  })
}

function bindingFor(order: DispatchOrder): DispatchBinding {
  return {
    selectionId: 'sel-1',
    snapshotGeneration: 'gen-1',
    instructionDigest: dispatchInstructionDigest(order.instruction),
    sessionId: 'session-secret',
  }
}

function authority(): DispatchTokenAuthority {
  return new DispatchTokenAuthority({ previewTokenMs: 300_000, writeTokenMs: 60_000, approvalMs: 600_000 })
}

/** A terminal of in-memory streams; `isTTY` is set explicitly, as a real terminal would be. */
function terminal(
  answer: string,
  isTTY = true,
): { input: NodeJS.ReadableStream & { isTTY?: boolean }; output: Writable; text: () => string } {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean }
  input.isTTY = isTTY
  input.end(`${answer}\n`)
  let written = ''
  const output = new Writable({
    write(chunk, _encoding, callback) {
      written += String(chunk)
      callback()
    },
  })
  return { input, output, text: () => written }
}

describe('terminal-safe rendering', () => {
  test('control, bidi and invisible characters are escaped, never printed', () => {
    const hostile = 'a\u001b[31mred\u202Eevil\u200Bhidden\u0007'
    const escaped = escapeTerminalText(hostile)
    assert.equal(escaped, 'a\\u{001B}[31mred\\u{202E}evil\\u{200B}hidden\\u{0007}')
    assert.doesNotMatch(escaped, /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u200b]/)
  })

  test('the review shows the exact target and instruction, escaped', () => {
    const order = pendingOrder()
    const rendered = renderDispatchApproval(
      { ...order, instruction: 'line one\nline two\u202e' },
      { worktreePath: '/repo/worktrees/gh-42', launchNote: 'Approval authorizes a launch.' },
    )
    assert.match(rendered, /Worktree: {4}\/repo\/worktrees\/gh-42/)
    assert.match(rendered, /Approval authorizes a launch\./)
    assert.match(rendered, /Dispatch order b{31}1/)
    assert.match(rendered, /Repository: {2}.*\(slot anvil\)/)
    assert.match(rendered, /Issue: {7}gh-42 \(github 42\)/)
    assert.match(rendered, /Claim: {7}gh-42 on gh-42-fix/)
    assert.match(rendered, /line one\\u\{000A\}line two\\u\{202E\}/)
    // The prompt names the phrase, and one line is the whole instruction.
    assert.match(rendered, /Type the order id/)
  })
})

describe('approving a pending order', () => {
  test('the exact order id approves, and moves the order to LAUNCH-APPROVED without launching', async () => {
    const order = pendingOrder()
    const terminalState = terminal(order.orderId)
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: terminalState.input,
      output: terminalState.output,
    })
    assert.equal(result, 'approved')
    assert.match(terminalState.text(), /Approved\. The order is now LAUNCH-APPROVED/)
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'LAUNCH-APPROVED')
  })

  test('a refreshed snapshot cancels the order instead of approving it', async () => {
    const order = pendingOrder()
    const terminalState = terminal(order.orderId)
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: terminalState.input,
      output: terminalState.output,
      isCurrent: () => false,
    })
    assert.equal(result, 'refused')
    assert.match(terminalState.text(), /snapshot changed while you were reviewing/)
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
  })

  test('a wrong answer refuses and leaves the order pending', async () => {
    const order = pendingOrder()
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: terminal('not-the-id').input,
      output: terminal('').output,
    })
    assert.equal(result, 'refused')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'PENDING')
  })

  test('an empty answer refuses', async () => {
    const order = pendingOrder()
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: terminal('').input,
      output: terminal('').output,
    })
    assert.equal(result, 'refused')
  })

  test('without a terminal there is no approval at all', async () => {
    const order = pendingOrder()
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: terminal(order.orderId, false).input,
      output: terminal('').output,
    })
    assert.equal(result, 'no-terminal')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'PENDING')
  })

  test('a binding that does not match the order is refused before anything is asked', async () => {
    const order = pendingOrder()
    await assert.rejects(
      approveDispatchOrder({
        store,
        orderId: order.orderId,
        authority: authority(),
        binding: { ...bindingFor(order), instructionDigest: 'f'.repeat(64) },
        input: terminal(order.orderId).input,
        output: terminal('').output,
      }),
      /no longer matches the approved preview/,
    )
  })

  test('an order past its pending deadline is expired before anything is shown', async () => {
    const order = pendingOrder()
    const deadline = Date.parse(order.pendingExpiresAt)
    const term = terminal(order.orderId)
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      now: () => new Date(deadline),
    })
    assert.equal(result, 'refused')
    assert.match(term.text(), /expired before it was reviewed/)
    assert.doesNotMatch(term.text(), /Type the order id/, 'an expired order is never reviewed')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'EXPIRED')
  })

  test('one millisecond before the deadline the order is still reviewed', async () => {
    const order = pendingOrder()
    const deadline = Date.parse(order.pendingExpiresAt)
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: terminal('not-the-id').input,
      output: terminal('').output,
      now: () => new Date(deadline - 1),
    })
    assert.equal(result, 'refused')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'PENDING', 'a wrong answer leaves it pending')
  })

  test('a terminal approval cannot be replayed: the order is no longer pending', async () => {
    const order = pendingOrder()
    const first = terminal(order.orderId)
    await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: first.input,
      output: first.output,
    })
    await assert.rejects(
      approveDispatchOrder({
        store,
        orderId: order.orderId,
        authority: authority(),
        binding: bindingFor(order),
        input: terminal(order.orderId).input,
        output: terminal('').output,
      }),
      /Only a PENDING order can be approved/,
    )
  })
})
