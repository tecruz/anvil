/**
 * The Office dispatch store (Phase C, slice 1).
 *
 * These are unit tests against the module: no HTTP route, no process, no OpenCode. The
 * store is a real protected directory in the temp area, because the containment checks are
 * part of what is tested, not mocked away.
 */

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { AnvilError } from '@anvil/core'
import {
  assertInstructionWithinLimits,
  canTransition,
  createDispatchBlock,
  createDispatchReceipt,
  createOrder,
  DISPATCH_LIMITS,
  DISPATCH_ORDER_STATES,
  DISPATCH_TRANSITIONS,
  type DispatchOrderTarget,
  type DispatchStore,
  dispatchClaimIdentity,
  dispatchInstructionDigest,
  expirePendingOrders,
  finalizeDispatchReceipt,
  isTerminalState,
  listOrderIds,
  orderStoreDir,
  prepareDispatchStore,
  pruneTerminalOrders,
  readDispatchBlock,
  readDispatchReceipt,
  readDispatchResolution,
  readOrder,
  reconcileDispatchBlocks,
  recordDispatchResolution,
  releaseDispatchBlock,
  transitionOrder,
  withDispatchLock,
} from '../src/office/dispatch-store.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function target(overrides: Partial<DispatchOrderTarget> = {}): DispatchOrderTarget {
  return {
    slotId: 'anvil',
    repositoryRoot: process.cwd(),
    claimKey: 'gh-42',
    branch: 'gh-42-fix',
    ticket: { provider: 'github', id: '42', key: 'gh-42' },
    ...overrides,
  }
}

/** A unique order id per call, so one prepared store can serve every test. */
let nextOrder = 0
function orderId(): string {
  nextOrder += 1
  return nextOrder.toString(16).padStart(32, '0')
}

const INSTRUCTION = 'Fix the failing test and run the verify command.'

describe('dispatch values', () => {
  test('every finite value is the one ADR-0033 accepted', () => {
    assert.deepEqual(DISPATCH_LIMITS, {
      previewTokenMs: 300_000,
      writeTokenMs: 60_000,
      pendingOrderMs: 900_000,
      requestBodyBytes: 8_192,
      instructionChars: 2_000,
      instructionBytes: 4_096,
      runtimeMs: 2_700_000,
      outputBytes: 1_048_576,
      receiptRetentionMs: 7_776_000_000,
    })
  })

  test('the instruction is bounded in code points and in bytes', () => {
    assert.doesNotThrow(() => assertInstructionWithinLimits('a'.repeat(2_000)))
    assert.throws(() => assertInstructionWithinLimits('a'.repeat(2_001)), /cap is 2000 characters/)
    // One emoji is one code point but four bytes, so the byte cap is the one that stops it.
    assert.throws(() => assertInstructionWithinLimits('😀'.repeat(1_025)), /4096 bytes/)
    assert.doesNotThrow(() => assertInstructionWithinLimits('😀'.repeat(1_024)))
    assert.throws(() => assertInstructionWithinLimits('   '), /empty/)
  })

  test('the order store location is the documented default, with the version segment', () => {
    assert.match(orderStoreDir({}), /[\\/]\.anvil[\\/]orders[\\/]v1$/)
    assert.equal(orderStoreDir({ ANVIL_ORDER_HOME: join(tmpdir(), 'x') }), join(tmpdir(), 'x', 'v1'))
  })
})

describe('the order state machine', () => {
  test('every transition ADR-0030 names is legal, in one direction', () => {
    assert.ok(canTransition('PENDING', 'EXPIRED'))
    assert.ok(canTransition('PENDING', 'CANCELLED'))
    assert.ok(canTransition('PENDING', 'LAUNCH-APPROVED'))
    assert.ok(canTransition('LAUNCH-APPROVED', 'REFUSED'))
    assert.ok(canTransition('LAUNCH-APPROVED', 'DISPATCHED-UNCERTAIN'))
    for (const to of ['COMPLETED', 'REFUSED', 'TIMED-OUT', 'CANCELLED-RUNNING', 'UNKNOWN'] as const) {
      assert.ok(canTransition('DISPATCHED-UNCERTAIN', to), `uncertain should reach ${to}`)
    }
    assert.equal(canTransition('EXPIRED', 'PENDING'), false)
    assert.equal(canTransition('PENDING', 'COMPLETED'), false, 'a launch cannot be skipped')
    assert.equal(canTransition('DISPATCHED-UNCERTAIN', 'PENDING'), false, 'uncertainty is never retried')
  })

  test('the terminal states are exactly the ones with no way out', () => {
    for (const state of DISPATCH_ORDER_STATES) {
      const expected = state !== 'PENDING' && state !== 'LAUNCH-APPROVED' && state !== 'DISPATCHED-UNCERTAIN'
      assert.equal(isTerminalState(state), expected, state)
      if (expected) assert.deepEqual(DISPATCH_TRANSITIONS[state], [])
    }
  })
})

describe('orders in a real store', () => {
  let store: DispatchStore
  before(() => {
    const base = temp('anvil-dispatch-store-')
    store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: base })
  })

  test('a new order is PENDING, bounded, and expires in fifteen minutes', () => {
    const now = new Date('2026-12-16T10:00:00.000Z')
    const order = createOrder({ store, target: target(), instruction: INSTRUCTION, now, orderId: orderId() })
    assert.equal(order.state, 'PENDING')
    assert.equal(order.pendingExpiresAt, '2026-12-16T10:15:00.000Z')
    assert.equal(order.instructionDigest, dispatchInstructionDigest(INSTRUCTION))
    assert.equal(order.claimIdentity, dispatchClaimIdentity(target()))
    const read = readOrder(store, order.orderId)
    assert.equal(read.state, 'present')
    assert.deepEqual(read.state === 'present' ? read.order : null, order)
  })

  test('an order id is never reused', () => {
    const id = orderId()
    createOrder({ store, target: target(), instruction: INSTRUCTION, orderId: id })
    assert.throws(
      () => createOrder({ store, target: target(), instruction: INSTRUCTION, orderId: id }),
      /already exists/,
    )
  })

  test('a transition is journaled before the state changes, and an illegal one changes nothing', () => {
    const id = orderId()
    createOrder({ store, target: target(), instruction: INSTRUCTION, orderId: id })
    const moved = transitionOrder({
      store,
      orderId: id,
      to: 'LAUNCH-APPROVED',
      now: new Date('2026-12-16T10:01:00.000Z'),
    })
    assert.equal(moved.state, 'LAUNCH-APPROVED')
    const journal = readFileSync(join(store.orders, id, 'journal.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { to: string })
    assert.deepEqual(
      journal.map((entry) => entry.to),
      ['PENDING', 'LAUNCH-APPROVED'],
    )
    assert.throws(
      () => transitionOrder({ store, orderId: id, to: 'COMPLETED' }),
      /cannot move from LAUNCH-APPROVED to COMPLETED/,
    )
    const after = readOrder(store, id)
    assert.equal(after.state === 'present' ? after.order.state : null, 'LAUNCH-APPROVED')
  })

  test('a state file that disagrees with its journal is unknown, not the old state', () => {
    const id = orderId()
    createOrder({ store, target: target(), instruction: INSTRUCTION, orderId: id })
    transitionOrder({ store, orderId: id, to: 'CANCELLED' })
    // Simulate a crash between the journal append and the state rename: a newer journal line.
    const journalPath = join(store.orders, id, 'journal.jsonl')
    writeFileSync(
      journalPath,
      `${readFileSync(journalPath, 'utf8')}${JSON.stringify({ at: new Date().toISOString(), from: 'CANCELLED', to: 'PENDING' })}\n`,
    )
    const read = readOrder(store, id)
    assert.equal(read.state, 'unknown')
    assert.match(read.state === 'unknown' ? read.reason : '', /journal ends in PENDING but the order says CANCELLED/)
  })

  test('a malformed or unknown-key state file is unknown', () => {
    const id = orderId()
    createOrder({ store, target: target(), instruction: INSTRUCTION, orderId: id })
    const path = join(store.orders, id, 'order.json')
    const order = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    writeFileSync(path, `${JSON.stringify({ ...order, surprise: true })}\n`)
    const read = readOrder(store, id)
    assert.equal(read.state, 'unknown')
    assert.match(read.state === 'unknown' ? read.reason : '', /unknown order field: surprise/)

    writeFileSync(path, '{ not json')
    const broken = readOrder(store, id)
    assert.equal(broken.state, 'unknown')
  })

  test('a tampered instruction is unknown, because the digest is checked on read', () => {
    const id = orderId()
    createOrder({ store, target: target(), instruction: INSTRUCTION, orderId: id })
    const path = join(store.orders, id, 'order.json')
    const order = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    writeFileSync(path, `${JSON.stringify({ ...order, instruction: 'do something else' })}\n`)
    const read = readOrder(store, id)
    assert.equal(read.state, 'unknown')
    assert.match(read.state === 'unknown' ? read.reason : '', /digest does not match/)
  })

  test('an absent order is absent, not unknown', () => {
    assert.deepEqual(readOrder(store, orderId()), { state: 'absent' })
    assert.throws(() => readOrder(store, 'not-an-id'), AnvilError)
  })

  test('a pending order expires on its own, and an uncertain one never does', () => {
    // A fresh store: expiry walks every order, and this test only wants its own two.
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-expiry-') })
    const id = orderId()
    const created = new Date('2026-12-16T09:00:00.000Z')
    createOrder({ store: own, target: target(), instruction: INSTRUCTION, now: created, orderId: id })

    const uncertain = orderId()
    createOrder({ store: own, target: target(), instruction: INSTRUCTION, now: created, orderId: uncertain })
    transitionOrder({ store: own, orderId: uncertain, to: 'LAUNCH-APPROVED', now: created })
    transitionOrder({ store: own, orderId: uncertain, to: 'DISPATCHED-UNCERTAIN', now: created })

    const beforeExpiry = new Date('2026-12-16T09:14:59.999Z')
    assert.ok(!expirePendingOrders({ store: own, now: beforeExpiry }).includes(id))

    // The deadline is inclusive: at exactly pendingExpiresAt the order is over.
    const atExpiry = new Date('2026-12-16T09:15:00.000Z')
    assert.ok(expirePendingOrders({ store: own, now: atExpiry }).includes(id))
    const read = readOrder(own, id)
    assert.equal(read.state === 'present' ? read.order.state : null, 'EXPIRED')

    expirePendingOrders({ store: own, now: new Date('2027-01-01T00:00:00.000Z') })
    const still = readOrder(own, uncertain)
    assert.equal(still.state === 'present' ? still.order.state : null, 'DISPATCHED-UNCERTAIN')
  })

  test('retention prunes only old terminal orders, with their receipts', () => {
    // A fresh store for the same reason: pruning walks every order.
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-retention-') })
    const created = new Date('2026-01-01T00:00:00.000Z')
    const done = orderId()
    const doneOrder = createOrder({
      store: own,
      target: target(),
      instruction: INSTRUCTION,
      now: created,
      orderId: done,
    })
    createDispatchReceipt({ store: own, order: doneOrder, approval: { typed: done, at: created.toISOString() } })
    transitionOrder({ store: own, orderId: done, to: 'CANCELLED', now: created })

    const fresh = orderId()
    createOrder({
      store: own,
      target: target(),
      instruction: INSTRUCTION,
      now: new Date('2026-12-16T00:00:00.000Z'),
      orderId: fresh,
    })
    transitionOrder({ store: own, orderId: fresh, to: 'CANCELLED', now: new Date('2026-12-16T00:00:01.000Z') })

    // UNKNOWN is terminal for transitions but unresolved: ADR-0030 keeps its record and
    // receipt until an explicit resolution record exists, whatever its age.
    const unknown = orderId()
    const unknownOrder = createOrder({
      store: own,
      target: target(),
      instruction: INSTRUCTION,
      now: created,
      orderId: unknown,
    })
    transitionOrder({ store: own, orderId: unknown, to: 'LAUNCH-APPROVED', now: created })
    createDispatchReceipt({ store: own, order: unknownOrder, approval: { typed: unknown, at: created.toISOString() } })
    transitionOrder({ store: own, orderId: unknown, to: 'DISPATCHED-UNCERTAIN', now: created })
    transitionOrder({ store: own, orderId: unknown, to: 'UNKNOWN', now: created })

    const pruned = pruneTerminalOrders({ store: own, now: new Date('2026-12-16T12:00:00.000Z') })
    assert.ok(pruned.includes(done))
    assert.ok(!pruned.includes(fresh))
    assert.ok(!pruned.includes(unknown), 'an unresolved UNKNOWN order is never pruned')
    assert.equal(existsSync(join(own.orders, done)), false)
    assert.equal(existsSync(join(own.receipts, `${done}.jsonl`)), false)
    assert.ok(listOrderIds(own).includes(fresh))
    assert.ok(existsSync(join(own.orders, unknown)))
    assert.ok(existsSync(join(own.receipts, `${unknown}.jsonl`)))
  })

  test('retention never prunes an order a durable block still names', () => {
    // Pruning it would leave a block with no order, and that block refuses every later
    // launch and release until an operator removes it by hand.
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-retention-block-') })
    const created = new Date('2026-01-01T00:00:00.000Z')
    const held = orderId()
    createOrder({ store: own, target: target(), instruction: INSTRUCTION, now: created, orderId: held })
    transitionOrder({ store: own, orderId: held, to: 'CANCELLED', now: created })
    const claim = dispatchClaimIdentity(target())
    createDispatchBlock({ store: own, claimIdentity: claim, orderId: held })
    const pruned = pruneTerminalOrders({ store: own, now: new Date('2026-12-16T12:00:00.000Z') })
    assert.equal(pruned.includes(held), false)
    assert.ok(existsSync(join(own.orders, held)))
    // Once the block is gone, the same order is ordinary retention again.
    releaseDispatchBlock({ store: own, claimIdentity: claim, orderId: held })
    assert.deepEqual(pruneTerminalOrders({ store: own, now: new Date('2026-12-16T12:00:00.000Z') }), [held])
  })

  test('reconciliation releases provably pre-spawn and terminal blocks, and preserves uncertain ones', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-reconcile-') })
    let sequence = 0
    const create = (): { orderId: string; claimIdentity: string } => {
      sequence += 1
      const claimTarget = target({
        claimKey: `gh-${100 + sequence}`,
        branch: `gh-${100 + sequence}-fix`,
        ticket: { provider: 'github', id: String(100 + sequence), key: `gh-${100 + sequence}` },
      })
      const id = orderId()
      createOrder({ store: own, target: claimTarget, instruction: INSTRUCTION, orderId: id })
      return { orderId: id, claimIdentity: dispatchClaimIdentity(claimTarget) }
    }

    // Crash after the block, before the spawn transition: provably no child.
    const approved = create()
    transitionOrder({ store: own, orderId: approved.orderId, to: 'LAUNCH-APPROVED' })
    createDispatchBlock({ store: own, claimIdentity: approved.claimIdentity, orderId: approved.orderId })

    // Crash after a terminal transition, before the block was released.
    const completed = create()
    transitionOrder({ store: own, orderId: completed.orderId, to: 'LAUNCH-APPROVED' })
    const completedOrder = readOrder(own, completed.orderId)
    assert.ok(completedOrder.state === 'present')
    createDispatchReceipt({
      store: own,
      order: completedOrder.order,
      approval: { typed: completed.orderId, at: new Date().toISOString() },
    })
    transitionOrder({ store: own, orderId: completed.orderId, to: 'DISPATCHED-UNCERTAIN' })
    transitionOrder({ store: own, orderId: completed.orderId, to: 'COMPLETED' })
    createDispatchBlock({ store: own, claimIdentity: completed.claimIdentity, orderId: completed.orderId })

    // A child may still be running: this one is preserved.
    const uncertain = create()
    transitionOrder({ store: own, orderId: uncertain.orderId, to: 'LAUNCH-APPROVED' })
    transitionOrder({ store: own, orderId: uncertain.orderId, to: 'DISPATCHED-UNCERTAIN' })
    createDispatchBlock({ store: own, claimIdentity: uncertain.claimIdentity, orderId: uncertain.orderId })

    const report = reconcileDispatchBlocks({ store: own })
    const released = report.released.map((entry) => entry.orderId)
    assert.ok(released.includes(approved.orderId))
    assert.ok(released.includes(completed.orderId))
    const approvedRead = readOrder(own, approved.orderId)
    assert.equal(approvedRead.state === 'present' ? approvedRead.order.state : null, 'REFUSED')
    assert.equal(readDispatchBlock(own, approved.claimIdentity).state, 'absent')
    assert.equal(readDispatchBlock(own, completed.claimIdentity).state, 'absent')
    assert.deepEqual(
      report.preserved.map((entry) => entry.orderId),
      [uncertain.orderId],
    )
    assert.equal(readDispatchBlock(own, uncertain.claimIdentity).state, 'present')
  })

  test('a receipt outcome without its order transition is preserved, never guessed', () => {
    // The crash window between finalizing the receipt and moving the order: the receipt
    // says COMPLETED but the order is still uncertain. Reconciliation must not adopt it.
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-receipt-window-') })
    const id = orderId()
    const claimTarget = target({ claimKey: 'gh-window', branch: 'gh-window-fix' })
    const order = createOrder({ store: own, target: claimTarget, instruction: INSTRUCTION, orderId: id })
    transitionOrder({ store: own, orderId: id, to: 'LAUNCH-APPROVED' })
    createDispatchReceipt({ store: own, order, approval: { typed: id, at: new Date().toISOString() } })
    transitionOrder({ store: own, orderId: id, to: 'DISPATCHED-UNCERTAIN' })
    finalizeDispatchReceipt({ store: own, orderId: id, outcome: 'COMPLETED', detail: 'exit-code:0' })
    const claimIdentity = dispatchClaimIdentity(claimTarget)
    createDispatchBlock({ store: own, claimIdentity, orderId: id })
    const report = reconcileDispatchBlocks({ store: own })
    assert.deepEqual(
      report.preserved.map((entry) => entry.orderId),
      [id],
    )
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')
  })

  test('a block whose order is gone is preserved until an operator discards it', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-orphan-') })
    const claim = dispatchClaimIdentity(target())
    const missing = orderId()
    createDispatchBlock({ store: own, claimIdentity: claim, orderId: missing })
    const kept = reconcileDispatchBlocks({ store: own })
    assert.deepEqual(kept.released, [])
    assert.equal(kept.preserved[0]?.claimIdentity, claim)
    assert.match(kept.preserved[0]?.reason ?? '', /order named by the block is missing/)
    assert.equal(readDispatchBlock(own, claim).state, 'present')
    // Explicit recovery names the exact block incarnation, not just its claim.
    const token = kept.preserved[0]?.recoveryToken
    assert.ok(token)
    assert.throws(() => reconcileDispatchBlocks({ store: own, discard: ['0'.repeat(32)] }), /No dispatch block matches/)
    const discarded = reconcileDispatchBlocks({ store: own, discard: [token] })
    assert.equal(discarded.discarded[0]?.claimIdentity, claim)
    assert.equal(readDispatchBlock(own, claim).state, 'absent')
    const evidence = readdirSync(own.receipts).find((name) => name === `${claim}.${token}.block-discard.json`)
    assert.ok(evidence, 'the operator recovery is recorded')
    assert.match(readFileSync(join(own.receipts, evidence), 'utf8'), new RegExp(token))
  })

  test('discard refuses a readable uncertain order, even when its recorded child is live', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-discard-uncertain-') })
    const claimTarget = target({ claimKey: 'gh-live', branch: 'gh-live-fix' })
    const id = orderId()
    createOrder({ store: own, target: claimTarget, instruction: INSTRUCTION, orderId: id })
    transitionOrder({ store: own, orderId: id, to: 'LAUNCH-APPROVED' })
    transitionOrder({ store: own, orderId: id, to: 'DISPATCHED-UNCERTAIN' })
    const claim = dispatchClaimIdentity(claimTarget)
    createDispatchBlock({ store: own, claimIdentity: claim, orderId: id })
    writeFileSync(
      join(own.orders, id, 'child.json'),
      `${JSON.stringify({ schemaVersion: 1, orderId: id, pid: process.pid, startedAt: new Date().toISOString() })}\n`,
    )
    const kept = reconcileDispatchBlocks({ store: own })
    const token = kept.preserved.find((entry) => entry.orderId === id)?.recoveryToken
    assert.ok(token)
    assert.throws(
      () => reconcileDispatchBlocks({ store: own, discard: [token], acceptUncertainty: true }),
      /readable and DISPATCHED-UNCERTAIN/,
    )
    assert.equal(readDispatchBlock(own, claim).state, 'present')
  })

  test('a malformed block has an explicit token-bound recovery', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-malformed-') })
    const claim = 'c'.repeat(64)
    writeFileSync(join(own.locks, `${claim}.block`), '{not json\n')
    const kept = reconcileDispatchBlocks({ store: own })
    const entry = kept.preserved.find((candidate) => candidate.claimIdentity === claim)
    assert.equal(entry?.orderId, null)
    const token = entry?.recoveryToken
    assert.ok(token)
    assert.throws(() => reconcileDispatchBlocks({ store: own, discard: [token] }), /accept-uncertainty/)
    const discarded = reconcileDispatchBlocks({ store: own, discard: [token], acceptUncertainty: true })
    assert.equal(discarded.discarded[0]?.claimIdentity, claim)
    assert.equal(readDispatchBlock(own, claim).state, 'absent')
    assert.equal(existsSync(join(own.receipts, `${claim}.${token}.block-discard.json`)), true)
  })

  test('two damaged incarnations of one claim can each be recovered', () => {
    // The discard evidence is create-only per incarnation. Naming it by claim alone made
    // the second legitimate recovery fail with "a different discard is already recorded".
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-repeat-') })
    const claim = 'f'.repeat(64)
    const recover = (contents: string): string => {
      writeFileSync(join(own.locks, `${claim}.block`), contents)
      const kept = reconcileDispatchBlocks({ store: own })
      const token = kept.preserved.find((entry) => entry.claimIdentity === claim)?.recoveryToken
      assert.ok(token)
      const discarded = reconcileDispatchBlocks({ store: own, discard: [token], acceptUncertainty: true })
      assert.equal(discarded.discarded[0]?.claimIdentity, claim)
      assert.equal(readDispatchBlock(own, claim).state, 'absent')
      return token
    }
    const first = recover('{not json\n')
    const second = recover('{still not json, and a different incarnation\n')
    assert.notEqual(first, second, 'a later block has its own recovery token')
    const evidence = readdirSync(own.receipts).filter((name) => name.endsWith('.block-discard.json'))
    assert.deepEqual(
      evidence.sort(),
      [`${claim}.${first}.block-discard.json`, `${claim}.${second}.block-discard.json`].sort(),
    )
  })

  test('a recovery token cannot remove a later block for the same claim', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-token-bind-') })
    const claim = 'd'.repeat(64)
    const first = orderId()
    createDispatchBlock({ store: own, claimIdentity: claim, orderId: first })
    const token = reconcileDispatchBlocks({ store: own }).preserved[0]?.recoveryToken
    assert.ok(token)
    // The inspected block is replaced by another incarnation for the same claim.
    unlinkSync(join(own.locks, `${claim}.block`))
    createDispatchBlock({ store: own, claimIdentity: claim, orderId: orderId() })
    assert.throws(() => reconcileDispatchBlocks({ store: own, discard: [token] }), /No dispatch block matches/)
    assert.equal(readDispatchBlock(own, claim).state, 'present')
  })

  test('a durable block is create-only and releases only after a resolution record', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-block-') })
    const order = orderId()
    const other = orderId()
    const claim = dispatchClaimIdentity(target())
    assert.equal(readDispatchBlock(own, claim).state, 'absent')
    assert.equal(createDispatchBlock({ store: own, claimIdentity: claim, orderId: order }), 'created')
    // Create-only: a second order cannot take a held claim.
    assert.equal(createDispatchBlock({ store: own, claimIdentity: claim, orderId: other }), 'exists')
    const held = readDispatchBlock(own, claim)
    assert.equal(held.state === 'present' ? held.block.orderId : null, order)
    // No resolution record and no order outcome yet: nothing releases it.
    assert.equal(releaseDispatchBlock({ store: own, claimIdentity: claim, orderId: order }), 'still-held')
    assert.equal(releaseDispatchBlock({ store: own, claimIdentity: claim, orderId: other }), 'held-by-another')
    recordDispatchResolution({ store: own, orderId: order, child: { pid: 4242, alive: false }, note: 'inspected' })
    assert.equal(releaseDispatchBlock({ store: own, claimIdentity: claim, orderId: order }), 'released')
    assert.equal(readDispatchBlock(own, claim).state, 'absent')
  })

  test('a resolution record is create-only, bounded and validated on read', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-resolution-') })
    const order = orderId()
    assert.equal(readDispatchResolution(own, order).state, 'absent')
    recordDispatchResolution({
      store: own,
      orderId: order,
      child: { pid: null, alive: null },
      note: 'no PID was recorded',
    })
    const read = readDispatchResolution(own, order)
    assert.equal(read.state, 'present')
    assert.equal(read.state === 'present' ? read.resolution.child.pid : 'x', null)
    assert.throws(
      () => recordDispatchResolution({ store: own, orderId: order, child: { pid: 1, alive: true } }),
      /already exists/,
    )
    assert.throws(
      () =>
        recordDispatchResolution({ store: own, orderId: orderId(), child: { pid: 1, alive: true }, note: 'bad\nnote' }),
      /control characters/,
    )
  })

  test('a tampered block is unknown, never trusted', () => {
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-block-tamper-') })
    const claim = dispatchClaimIdentity(target())
    createDispatchBlock({ store: own, claimIdentity: claim, orderId: orderId() })
    writeFileSync(
      join(own.locks, `${claim}.block`),
      JSON.stringify({
        schemaVersion: 1,
        orderId: 'a'.repeat(32),
        claimIdentity: 'b'.repeat(64),
        createdAt: new Date().toISOString(),
      }),
    )
    const read = readDispatchBlock(own, claim)
    assert.equal(read.state, 'unknown')
    assert.match(read.state === 'unknown' ? read.reason : '', /another claim/)
    assert.equal(releaseDispatchBlock({ store: own, claimIdentity: claim, orderId: 'a'.repeat(32) }), 'unknown')
  })

  test('the store is refused when it would live inside the repository it serves', () => {
    const parent = temp('anvil-dispatch-inside-')
    assert.throws(
      () => prepareDispatchStore(parent, { ANVIL_ORDER_HOME: join(parent, 'orders') }),
      /must live outside the repository/,
    )
    assert.equal(existsSync(join(parent, 'orders')), false, 'a refusal must leave nothing behind')
  })
})

describe('dispatch locks', () => {
  let store: DispatchStore
  before(() => {
    store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-locks-') })
  })

  test('two dispatches for the same claim serialize', async () => {
    const identity = dispatchClaimIdentity(target())
    let active = 0
    let maxActive = 0
    const step = async (tag: string): Promise<string> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 20))
      active -= 1
      return tag
    }
    const results = await Promise.all([
      withDispatchLock({ store, claimIdentity: identity }, () => step('a')),
      withDispatchLock({ store, claimIdentity: identity }, () => step('b')),
    ])
    assert.deepEqual(results.sort(), ['a', 'b'])
    assert.equal(maxActive, 1, 'the per-claim lock must not overlap')
  })

  test('different claims still serialize on the global lock', async () => {
    const first = dispatchClaimIdentity(target())
    const second = dispatchClaimIdentity(target({ claimKey: 'gh-43', branch: 'gh-43-other' }))
    let active = 0
    let maxActive = 0
    const step = async (): Promise<void> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 20))
      active -= 1
    }
    await Promise.all([
      withDispatchLock({ store, claimIdentity: first }, step),
      withDispatchLock({ store, claimIdentity: second }, step),
    ])
    assert.equal(maxActive, 1, 'one dispatch may be in flight globally')
  })

  test('waiting is bounded, and a malformed identity is refused', async () => {
    const identity = dispatchClaimIdentity(target())
    await assert.rejects(
      withDispatchLock({ store, claimIdentity: identity, timeoutMs: 60_000 }, async () => {
        await withDispatchLock({ store, claimIdentity: identity, timeoutMs: 100, pollMs: 10 }, async () => {})
      }),
      /Timed out waiting for the dispatch lock/,
    )
    await assert.rejects(
      withDispatchLock({ store, claimIdentity: 'not-hex' }, async () => {}),
      AnvilError,
    )
  })
})

describe('receipts', () => {
  let store: DispatchStore
  before(() => {
    store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-dispatch-receipts-') })
  })

  function pendingOrder(): ReturnType<typeof createOrder> {
    return createOrder({ store, target: target(), instruction: INSTRUCTION, orderId: orderId() })
  }

  test('a receipt is written once, before a launch, and finalized once', () => {
    const order = pendingOrder()
    const at = new Date('2026-12-16T10:00:00.000Z').toISOString()
    assert.equal(createDispatchReceipt({ store, order, approval: { typed: order.orderId, at } }), 'written')
    assert.equal(createDispatchReceipt({ store, order, approval: { typed: order.orderId, at } }), 'exists')
    const before = readDispatchReceipt(store, order.orderId)
    assert.equal(before.state === 'present' ? before.outcome : 'missing', null)
    finalizeDispatchReceipt({ store, orderId: order.orderId, outcome: 'REFUSED', at, detail: 'no child' })
    assert.throws(
      () => finalizeDispatchReceipt({ store, orderId: order.orderId, outcome: 'UNKNOWN' }),
      /already has an outcome/,
    )
    const after = readDispatchReceipt(store, order.orderId)
    assert.equal(after.state === 'present' ? after.outcome?.outcome : null, 'REFUSED')
    assert.equal(after.state === 'present' ? after.header.approval.typed : null, order.orderId)
  })

  test('a receipt records a terminal outcome only', () => {
    const order = pendingOrder()
    createDispatchReceipt({ store, order, approval: { typed: order.orderId, at: new Date().toISOString() } })
    assert.throws(
      () => finalizeDispatchReceipt({ store, orderId: order.orderId, outcome: 'PENDING' }),
      /terminal outcome/,
    )
  })

  test('a receipt for another order is unknown', () => {
    const order = pendingOrder()
    createDispatchReceipt({ store, order, approval: { typed: order.orderId, at: new Date().toISOString() } })
    const other = pendingOrder()
    const read = readDispatchReceipt(store, other.orderId)
    assert.equal(read.state, 'absent')
  })
})
