/**
 * The typed terminal approval for a dispatch order.
 *
 * The terminal is a pair of in-memory streams, never a real TTY, so the tests type the
 * answer exactly as an operator would and nothing is launched.
 */

import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import { type DispatchBinding, DispatchTokenAuthority } from '@anvil/dashboard'
import {
  approveDispatchOrder,
  cancelPendingOrder,
  escapeTerminalText,
  expireIfPastDeadline,
  renderDispatchApproval,
} from '../src/office/dispatch-approval.ts'
import {
  createOrder,
  type DispatchOrder,
  type DispatchStore,
  dispatchClaimIdentity,
  dispatchInstructionDigest,
  prepareDispatchStore,
  readOrder,
  transitionOrder,
  withDispatchLock,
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
  const sink = collector()
  return { input, output: sink.output, text: sink.text }
}

/** A terminal that has not answered yet, so a test can abort or wait out the deadline. */
function openTerminal(isTTY = true): {
  input: PassThrough & { isTTY?: boolean }
  output: Writable
  text: () => string
} {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean }
  input.isTTY = isTTY
  const sink = collector()
  return { input, output: sink.output, text: sink.text }
}

function collector(): { output: Writable; text: () => string } {
  let value = ''
  const output = new Writable({
    write(chunk, _encoding, callback) {
      value += String(chunk)
      callback()
    },
  })
  return { output, text: () => value }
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

  test('a wrong answer cancels the order instead of leaving it pending', async () => {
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
    assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
  })

  test('an empty answer cancels the order', async () => {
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
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
  })

  test('EOF without a line cancels the order too', async () => {
    const order = pendingOrder()
    const term = openTerminal()
    term.input.end()
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
    })
    assert.equal(result, 'refused')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
  })

  test('a shutdown while the prompt waits persists CANCELLED', async () => {
    const order = pendingOrder()
    const term = openTerminal()
    const shutdown = new AbortController()
    const pending = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      signal: shutdown.signal,
    })
    setImmediate(() => shutdown.abort())
    const result = await pending
    assert.equal(result, 'cancelled')
    assert.match(term.text(), /shutting down/)
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
  })

  test('the persisted deadline ends a review that is waiting for a keystroke', async () => {
    const order = pendingOrder()
    const deadline = Date.parse(order.pendingExpiresAt)
    const term = openTerminal()
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      // Ten real milliseconds remain, and no answer will ever arrive.
      now: () => new Date(deadline - 10),
    })
    assert.equal(result, 'refused')
    assert.match(term.text(), /expired while it was being reviewed/)
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'EXPIRED')
  })

  test('a failed expiry write is reported while the order is still pending', () => {
    const order = pendingOrder()
    const at = new Date(Date.parse(order.pendingExpiresAt) + 1)
    assert.throws(
      () =>
        expireIfPastDeadline(store, order, at, () => {
          throw new Error('disk full')
        }),
      /disk full/,
    )
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'PENDING')
  })

  test('a competing expiry is an observed transition, not a storage failure', () => {
    const order = pendingOrder()
    const at = new Date(Date.parse(order.pendingExpiresAt) + 1)
    let observed: ReturnType<typeof expireIfPastDeadline> | undefined
    assert.doesNotThrow(() => {
      observed = expireIfPastDeadline(store, order, at, (options) => {
        // Another writer completed the transition; this writer's own write then failed.
        transitionOrder(options)
        throw new Error('raced with another writer')
      })
    })
    assert.deepEqual(observed, { kind: 'competing', state: 'EXPIRED' })
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'EXPIRED')
  })

  test('a journal append without its state replacement is reported, not treated as a competing expiry', () => {
    const order = pendingOrder()
    const at = new Date(Date.parse(order.pendingExpiresAt) + 1)
    assert.throws(
      () =>
        expireIfPastDeadline(store, order, at, () => {
          // The journal line is durable, then the order.json replacement fails. The order
          // now reads unknown: neither an expiry nor a competing transition is proven.
          appendFileSync(
            join(store.orders, order.orderId, 'journal.jsonl'),
            `${JSON.stringify({ at: new Date().toISOString(), from: 'PENDING', to: 'EXPIRED' })}\n`,
          )
          throw new Error('state replacement failed')
        }),
      /state replacement failed/,
    )
    assert.equal(readOrder(store, order.orderId).state, 'unknown')
  })

  test('a cancellation whose state replacement failed is reported, not returned as not-pending', () => {
    const order = pendingOrder()
    assert.throws(
      () =>
        cancelPendingOrder({
          store,
          orderId: order.orderId,
          detail: 'cancel-test',
          transition: () => {
            appendFileSync(
              join(store.orders, order.orderId, 'journal.jsonl'),
              `${JSON.stringify({ at: new Date().toISOString(), from: 'PENDING', to: 'CANCELLED' })}\n`,
            )
            throw new Error('state replacement failed')
          },
        }),
      /state replacement failed/,
    )
    assert.equal(readOrder(store, order.orderId).state, 'unknown')
  })

  test('a cancellation whose order disappeared during the failed write is reported, not not-pending', () => {
    const order = pendingOrder()
    assert.throws(
      () =>
        cancelPendingOrder({
          store,
          orderId: order.orderId,
          detail: 'cancel-test',
          transition: () => {
            rmSync(join(store.orders, order.orderId), { recursive: true, force: true })
            throw new Error('state replacement failed')
          },
        }),
      /state replacement failed/,
    )
  })

  test('a competing cancellation is an observed transition, not a storage failure', () => {
    const order = pendingOrder()
    assert.equal(
      cancelPendingOrder({
        store,
        orderId: order.orderId,
        detail: 'cancel-test',
        transition: (options) => {
          transitionOrder(options)
          throw new Error('raced with another writer')
        },
      }),
      'not-pending',
    )
  })

  test('a cancellation of a missing order reports absence, not not-pending', () => {
    assert.equal(cancelPendingOrder({ store, orderId: 'a'.repeat(32), detail: 'cancel-test' }), 'absent')
  })

  test('a cancellation of an unreadable order reports unknown', () => {
    const order = pendingOrder()
    writeFileSync(join(store.orders, order.orderId, 'order.json'), '{not an order\n')
    assert.equal(cancelPendingOrder({ store, orderId: order.orderId, detail: 'cancel-test' }), 'unknown')
  })

  test('expiry does not report success when the fresh order is absent', () => {
    const order = pendingOrder()
    const at = new Date(Date.parse(order.pendingExpiresAt) + 1)
    rmSync(join(store.orders, order.orderId), { recursive: true, force: true })
    assert.throws(() => expireIfPastDeadline(store, order, at), /No dispatch order/)
  })

  test('expiry does not report success when the fresh order is unreadable', () => {
    const order = pendingOrder()
    const at = new Date(Date.parse(order.pendingExpiresAt) + 1)
    writeFileSync(join(store.orders, order.orderId, 'order.json'), '{not an order\n')
    assert.throws(() => expireIfPastDeadline(store, order, at), /cannot be trusted/)
  })

  test('a deadline with a vanished order is reported, never printed as an expiry', async () => {
    const order = pendingOrder()
    const deadline = Date.parse(order.pendingExpiresAt)
    const term = openTerminal()
    const pending = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      now: () => new Date(deadline - 10),
    })
    // The prompt is already waiting on its deadline; the record disappears under it.
    rmSync(join(store.orders, order.orderId), { recursive: true, force: true })
    await assert.rejects(pending, /No dispatch order/)
    assert.doesNotMatch(term.text(), /expired while it was being reviewed/)
  })

  test('a deadline with an unreadable order is reported, never printed as an expiry', async () => {
    const order = pendingOrder()
    const deadline = Date.parse(order.pendingExpiresAt)
    const term = openTerminal()
    const pending = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      now: () => new Date(deadline - 10),
    })
    writeFileSync(join(store.orders, order.orderId, 'order.json'), '{not an order\n')
    await assert.rejects(pending, /cannot be trusted/)
    assert.doesNotMatch(term.text(), /expired while it was being reviewed/)
  })

  test('an approval waiting behind the dispatch lock commits after it is released', async () => {
    const order = pendingOrder()
    const term = terminal(order.orderId)
    let approvedRuns = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      holding = resolve
    })
    const holder = withDispatchLock({ store, claimIdentity: dispatchClaimIdentity(order) }, async () => {
      holding()
      await gate
    })
    await held
    const approving = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      onApproved: async () => {
        approvedRuns += 1
      },
    })
    // Let the line be read and the approval reach the held lock.
    await new Promise((resolve) => setImmediate(resolve))
    release()
    assert.equal(await approving, 'approved')
    await holder
    assert.equal(approvedRuns, 1)
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'LAUNCH-APPROVED')
  })

  test('an order that disappears while the approval waits for the lock is a storage failure, not a refusal', async () => {
    const order = pendingOrder()
    const term = terminal(order.orderId)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      holding = resolve
    })
    const holder = withDispatchLock({ store, claimIdentity: dispatchClaimIdentity(order) }, async () => {
      holding()
      await gate
    })
    await held
    const approving = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      onApproved: async () => {},
    })
    await new Promise((resolve) => setImmediate(resolve))
    rmSync(join(store.orders, order.orderId), { recursive: true, force: true })
    release()
    await assert.rejects(approving, /No dispatch order/)
    await holder
    // A storage failure is reported, never printed as an ordinary refusal.
    assert.doesNotMatch(term.text(), /Dispatch not approved/)
  })

  test('an order that becomes unreadable while the approval waits for the lock is a storage failure', async () => {
    const order = pendingOrder()
    const term = terminal(order.orderId)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      holding = resolve
    })
    const holder = withDispatchLock({ store, claimIdentity: dispatchClaimIdentity(order) }, async () => {
      holding()
      await gate
    })
    await held
    const approving = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      onApproved: async () => {},
    })
    await new Promise((resolve) => setImmediate(resolve))
    writeFileSync(join(store.orders, order.orderId, 'order.json'), '{not an order\n')
    release()
    await assert.rejects(approving, /cannot be trusted/)
    await holder
    assert.doesNotMatch(term.text(), /Dispatch not approved/)
  })

  test('a competing state observed after the lock wait is reported as persisted, not as an expiry', async () => {
    const order = pendingOrder()
    const term = terminal(order.orderId)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      holding = resolve
    })
    const holder = withDispatchLock({ store, claimIdentity: dispatchClaimIdentity(order) }, async () => {
      holding()
      await gate
    })
    await held
    const approving = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      onApproved: async () => {},
    })
    await new Promise((resolve) => setImmediate(resolve))
    transitionOrder({ store, orderId: order.orderId, to: 'CANCELLED' })
    release()
    assert.equal(await approving, 'refused')
    await holder
    assert.match(term.text(), /the order is CANCELLED/)
    assert.doesNotMatch(term.text(), /expired/)
  })

  test('a deadline that fires after another writer cancelled the order reports that persisted state', async () => {
    const order = pendingOrder()
    const term = openTerminal()
    const deadline = Date.parse(order.pendingExpiresAt)
    const pending = approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: authority(),
      binding: bindingFor(order),
      input: term.input,
      output: term.output,
      now: () => new Date(deadline - 10),
    })
    // Another writer cancels the order while the prompt waits for its deadline. The
    // prompt then observes CANCELLED instead of claiming it expired the order.
    transitionOrder({ store, orderId: order.orderId, to: 'CANCELLED' })
    assert.equal(await pending, 'refused')
    assert.match(term.text(), /the order is CANCELLED/)
    assert.doesNotMatch(term.text(), /expired while it was being reviewed/)
  })

  test('a failed approval consumption cancels the order instead of stranding it', async () => {
    const order = pendingOrder()
    const real = authority()
    const broken = {
      issueApproval: (binding: DispatchBinding, phrase: string) => real.issueApproval(binding, phrase),
      typeApproval: (id: string, typed: string) => real.typeApproval(id, typed),
      consumeApproval: () => false,
    } as unknown as DispatchTokenAuthority
    const result = await approveDispatchOrder({
      store,
      orderId: order.orderId,
      authority: broken,
      binding: bindingFor(order),
      input: terminal(order.orderId).input,
      output: terminal('').output,
    })
    assert.equal(result, 'refused')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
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
    assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED', 'a wrong answer cancels it')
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
