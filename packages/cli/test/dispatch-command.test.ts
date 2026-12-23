/**
 * `anvil dispatch resolve`: the operator's separate resolution for an uncertain order.
 *
 * A real protected store in the temp area; the CLI runs as a child process with
 * ANVIL_ORDER_HOME pointed at it. No agent, no launch and no sandbox is involved.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { probeChildLiveness } from '../src/commands/dispatch.ts'
import {
  createDispatchBlock,
  createOrder,
  type DispatchStore,
  dispatchClaimIdentity,
  findUnresolvedDispatchForClaim,
  listOrderIds,
  prepareDispatchStore,
  readDispatchBlock,
  readDispatchResolution,
  readOrder,
  transitionOrder,
} from '../src/office/dispatch-store.ts'
import {
  type ManagedDispatchChild,
  startDispatchChild,
  waitForMarker,
  withDispatchChildren,
} from './dispatch-process-helper.ts'

const CLI = join(import.meta.dirname, '..', 'src', 'main.ts')

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

let orderHome: string
let store: DispatchStore
before(() => {
  orderHome = temp('anvil-dispatch-command-orders-')
  store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: orderHome })
})

interface Run {
  status: number
  stdout: string
  stderr: string
  json: Record<string, unknown> | null
}

function run(args: string[], env: Record<string, string> = {}): Run {
  try {
    const stdout = execFileSync(process.execPath, [CLI, 'dispatch', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...process.env,
        NO_COLOR: '1',
        ANVIL_CONFIG_HOME: temp('anvil-dispatch-command-config-'),
        ANVIL_ORDER_HOME: orderHome,
        ...env,
      },
    })
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) as Record<string, unknown> }
  } catch (cause) {
    const failure = cause as { status: number; stdout: string; stderr: string }
    return {
      status: failure.status,
      stdout: failure.stdout,
      stderr: failure.stderr,
      json: failure.stdout.trim() === '' ? null : (JSON.parse(failure.stdout) as Record<string, unknown>),
    }
  }
}

/** Run dispatch without assuming a JSON envelope, for help text. */
function runText(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, 'dispatch', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...process.env,
        NO_COLOR: '1',
        ANVIL_CONFIG_HOME: temp('anvil-dispatch-command-config-'),
        ANVIL_ORDER_HOME: orderHome,
      },
    })
    return { status: 0, stdout, stderr: '' }
  } catch (cause) {
    const failure = cause as { status: number; stdout: string; stderr: string }
    return { status: failure.status, stdout: failure.stdout, stderr: failure.stderr }
  }
}

let sequence = 0
function uncertain(state: 'UNKNOWN' | 'DISPATCHED-UNCERTAIN' = 'UNKNOWN'): { orderId: string; claimIdentity: string } {
  sequence += 1
  const key = `gh-${sequence}`
  const order = createOrder({
    store,
    target: {
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: key,
      branch: `${key}-fix`,
      ticket: { provider: 'github', id: String(sequence), key },
    },
    instruction: 'Fixture only.',
  })
  transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
  transitionOrder({ store, orderId: order.orderId, to: 'DISPATCHED-UNCERTAIN' })
  if (state === 'UNKNOWN') transitionOrder({ store, orderId: order.orderId, to: 'UNKNOWN' })
  return { orderId: order.orderId, claimIdentity: order.claimIdentity }
}

function recordChild(orderId: string, pid: number | null): void {
  recordChildIn(store, orderId, pid)
}

function recordChildIn(own: DispatchStore, orderId: string, pid: number | null): void {
  writeFileSync(
    join(own.orders, orderId, 'child.json'),
    `${JSON.stringify({ schemaVersion: 1, orderId, pid, startedAt: new Date().toISOString() })}\n`,
  )
}

function errorOf(result: Run): { code?: string; message?: string; hint?: string } {
  const error = result.json?.error
  return error !== null && typeof error === 'object'
    ? (error as { code?: string; message?: string; hint?: string })
    : {}
}

describe('dispatch resolve', () => {
  test('liveness is alive, gone or unknown, never a guess', () => {
    assert.equal(probeChildLiveness(process.pid), true)
    assert.equal(probeChildLiveness(null), null)
    assert.equal(probeChildLiveness(2_147_483_646), false)
  })

  test('an UNKNOWN order without a recorded PID needs --accept-uncertainty, then resolves and releases', () => {
    const { orderId, claimIdentity } = uncertain()
    createDispatchBlock({ store, claimIdentity, orderId })

    const refused = run(['resolve', orderId, '--json'])
    assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`)
    assert.match(errorOf(refused).message ?? '', /No child PID was recorded/)
    assert.match(errorOf(refused).hint ?? '', /--accept-uncertainty/)
    assert.equal(readDispatchBlock(store, claimIdentity).state, 'present', 'a refusal changes nothing')

    const accepted = run(['resolve', orderId, '--accept-uncertainty', '--note', 'inspected the worktree', '--json'])
    assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`)
    const data = accepted.json?.data as
      | { block: string; resolution: { child: { pid: number | null; alive: boolean | null } }; orderState: string }
      | undefined
    assert.equal(data?.block, 'released')
    assert.deepEqual(data?.resolution.child, { pid: null, alive: null })
    assert.equal(data?.orderState, 'UNKNOWN', 'the resolution never rewrites the order into success')
    // The order keeps its state; only the block is gone.
    const read = readOrder(store, orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'UNKNOWN')
    assert.equal(readDispatchBlock(store, claimIdentity).state, 'absent')
  })

  test('a child that is still alive is refused and keeps the block', () => {
    const { orderId, claimIdentity } = uncertain('DISPATCHED-UNCERTAIN')
    createDispatchBlock({ store, claimIdentity, orderId })
    recordChild(orderId, process.pid)

    const refused = run(['resolve', orderId, '--json'])
    assert.equal(refused.status, 2)
    assert.match(errorOf(refused).message ?? '', /still running/)
    assert.equal(readDispatchBlock(store, claimIdentity).state, 'present')
  })

  test('a PENDING order is not an uncertain order', () => {
    const order = createOrder({
      store,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: 'gh-pending',
        branch: 'gh-pending-fix',
        ticket: null,
      },
      instruction: 'Fixture only.',
    })
    const refused = run(['resolve', order.orderId, '--json'])
    assert.equal(refused.status, 2)
    assert.match(errorOf(refused).message ?? '', /is PENDING, not an uncertain order/)
  })

  test('a missing order store is a clear refusal, not an empty success', () => {
    const refused = run(['resolve', 'a'.repeat(32), '--json'], {
      ANVIL_ORDER_HOME: temp('anvil-dispatch-command-empty-'),
    })
    assert.equal(refused.status, 2)
    assert.match(errorOf(refused).message ?? '', /No dispatch order store/)
  })

  test('the subcommand is required and known', () => {
    const missing = run(['--json'])
    assert.equal(missing.status, 2)
    assert.match(errorOf(missing).message ?? '', /Unknown dispatch subcommand/)
    const unknown = run(['launch', '--json'])
    assert.equal(unknown.status, 2)
    assert.match(errorOf(unknown).hint ?? '', /resolve/)
  })

  test('help limits --accept-uncertainty to readable child records and warns that discard cannot probe', () => {
    const help = runText(['--help'])
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /An unreadable child record is refused/)
    assert.match(help.stdout, /only damaged-order recovery/)
    assert.match(
      help.stdout,
      /never probes child liveness, whether the block itself is unreadable\s+or the order it names is missing or unreadable/,
      'discard warns that it does not probe, for an unreadable block or a missing/unreadable order alike',
    )
    assert.match(
      help.stdout,
      /unreadable order is\s+recovered with `dispatch resolve <order-id> --accept-uncertainty`/,
      'damaged-order resolution stays the recommended route for an unreadable order',
    )
    assert.doesNotMatch(
      help.stdout,
      /malformed probe or an\s+unreadable child record/,
      'normal resolution must not advertise unreadable child records as acceptable',
    )
  })

  test('a resolution is recorded once', () => {
    const { orderId, claimIdentity } = uncertain('DISPATCHED-UNCERTAIN')
    createDispatchBlock({ store, claimIdentity, orderId })
    recordChild(orderId, 2_147_483_646)
    const first = run(['resolve', orderId, '--json'])
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
    assert.equal(existsSync(join(store.locks, `${claimIdentity}.block`)), false)
    const second = run(['resolve', orderId, '--json'])
    assert.equal(second.status, 2)
    assert.match(errorOf(second).message ?? '', /already exists/)
  })

  test('an approved order that never spawned is refused and its block released', () => {
    sequence += 1
    const key = `gh-approved-${sequence}`
    const order = createOrder({
      store,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: { provider: 'github', id: String(sequence), key },
      },
      instruction: 'Fixture only.',
    })
    transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    createDispatchBlock({ store, claimIdentity: order.claimIdentity, orderId: order.orderId })
    const result = run(['resolve', order.orderId, '--json'])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const data = result.json?.data as { orderState: string; block: string } | undefined
    assert.equal(data?.orderState, 'REFUSED')
    assert.equal(data?.block, 'released')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'REFUSED')
    assert.equal(readDispatchBlock(store, order.claimIdentity).state, 'absent')
  })

  test('resolve shares the pre-spawn recovery for an approval with no block', () => {
    sequence += 1
    const key = `gh-approved-blockless-${sequence}`
    const order = createOrder({
      store,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: null,
      },
      instruction: 'Fixture only.',
    })
    transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    const result = run(['resolve', order.orderId, '--json'])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const data = result.json?.data as { orderState: string; block: string } | undefined
    assert.equal(data?.orderState, 'REFUSED')
    assert.equal(data?.block, 'absent', 'there was no block to release')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'REFUSED')
  })

  /** A dedicated protected store, so a global unreadable scan starts from a known state. */
  function freshStore(): { store: DispatchStore; home: string; run: (args: string[]) => Run } {
    const home = temp('anvil-dispatch-command-recovery-')
    const own = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: home })
    return { store: own, home, run: (args) => run(args, { ANVIL_ORDER_HOME: home }) }
  }

  let recoverySequence = 0
  function approvedIn(own: DispatchStore): {
    orderId: string
    claimIdentity: string
    order: ReturnType<typeof createOrder>
  } {
    recoverySequence += 1
    const key = `gh-recovery-${recoverySequence}`
    const order = createOrder({
      store: own,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: { provider: 'github', id: String(recoverySequence), key },
      },
      instruction: 'Fixture only.',
    })
    transitionOrder({ store: own, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    return { orderId: order.orderId, claimIdentity: order.claimIdentity, order }
  }

  function uncertainIn(
    own: DispatchStore,
    state: 'UNKNOWN' | 'DISPATCHED-UNCERTAIN',
  ): { orderId: string; claimIdentity: string } {
    recoverySequence += 1
    const key = `gh-uncertain-${recoverySequence}`
    const order = createOrder({
      store: own,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: { provider: 'github', id: String(recoverySequence), key },
      },
      instruction: 'Fixture only.',
    })
    transitionOrder({ store: own, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    transitionOrder({ store: own, orderId: order.orderId, to: 'DISPATCHED-UNCERTAIN' })
    if (state === 'UNKNOWN') transitionOrder({ store: own, orderId: order.orderId, to: 'UNKNOWN' })
    return { orderId: order.orderId, claimIdentity: order.claimIdentity }
  }

  test('resolve does not bypass the block inventory for a matching plus contradictory block', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    const otherClaim = dispatchClaimIdentity({
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: 'gh-other',
      branch: 'gh-other-fix',
      ticket: { provider: 'github', id: '999', key: 'gh-other' },
    })
    createDispatchBlock({ store: own, claimIdentity, orderId })
    createDispatchBlock({ store: own, claimIdentity: otherClaim, orderId })

    const result = runIn(['resolve', orderId, '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /another claim identity names this order/)
    const read = readOrder(own, orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'LAUNCH-APPROVED')
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')
    assert.equal(readDispatchBlock(own, otherClaim).state, 'present')
    assert.equal(readDispatchResolution(own, orderId).state, 'absent')
  })

  test('resolve refuses an approved order named by a block at another identity', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId } = approvedIn(own)
    const otherClaim = dispatchClaimIdentity({
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: 'gh-other',
      branch: 'gh-other-fix',
      ticket: { provider: 'github', id: '998', key: 'gh-other' },
    })
    createDispatchBlock({ store: own, claimIdentity: otherClaim, orderId })
    const result = runIn(['resolve', orderId, '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /another claim identity names this order/)
    assert.equal(readDispatchBlock(own, otherClaim).state, 'present')
    const read = readOrder(own, orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'LAUNCH-APPROVED')
  })

  test('ownership conflict plus child evidence still refuses an explicit approval resolution', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    const otherClaim = dispatchClaimIdentity({
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: 'gh-other-child',
      branch: 'gh-other-child-fix',
      ticket: { provider: 'github', id: '997', key: 'gh-other-child' },
    })
    createDispatchBlock({ store: own, claimIdentity, orderId })
    createDispatchBlock({ store: own, claimIdentity: otherClaim, orderId })
    // The child record makes the automatic refusal preserve before it walks the inventory.
    recordChildIn(own, orderId, 2_147_483_646)

    const result = runIn(['resolve', orderId, '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /contradict each other|another claim identity names this order/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')
    assert.equal(readDispatchBlock(own, otherClaim).state, 'present')
    assert.equal(readDispatchResolution(own, orderId).state, 'absent')
  })

  test('ownership conflict plus receipt evidence still refuses an explicit approval resolution', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    const otherClaim = dispatchClaimIdentity({
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: 'gh-other-receipt',
      branch: 'gh-other-receipt-fix',
      ticket: { provider: 'github', id: '996', key: 'gh-other-receipt' },
    })
    createDispatchBlock({ store: own, claimIdentity, orderId })
    createDispatchBlock({ store: own, claimIdentity: otherClaim, orderId })
    // A receipt, even an unreadable one, is spawn evidence for the explicit path.
    writeFileSync(join(own.receipts, `${orderId}.jsonl`), '{not a receipt\n')

    const result = runIn(['resolve', orderId, '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /contradict each other|another claim identity names this order/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')
    assert.equal(readDispatchBlock(own, otherClaim).state, 'present')
    assert.equal(readDispatchResolution(own, orderId).state, 'absent')
  })

  test('an uncertain order with contradictory ownership is not resolved', () => {
    const { store: own, run: runIn } = freshStore()
    recoverySequence += 1
    const key = `gh-uncertain-own-${recoverySequence}`
    const order = createOrder({
      store: own,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: { provider: 'github', id: String(recoverySequence), key },
      },
      instruction: 'Fixture only.',
    })
    transitionOrder({ store: own, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    transitionOrder({ store: own, orderId: order.orderId, to: 'DISPATCHED-UNCERTAIN' })
    const otherClaim = dispatchClaimIdentity({
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: 'gh-uncertain-other',
      branch: 'gh-uncertain-other-fix',
      ticket: { provider: 'github', id: '995', key: 'gh-uncertain-other' },
    })
    createDispatchBlock({ store: own, claimIdentity: order.claimIdentity, orderId: order.orderId })
    createDispatchBlock({ store: own, claimIdentity: otherClaim, orderId: order.orderId })

    const result = runIn(['resolve', order.orderId, '--accept-uncertainty', '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /contradict each other|another claim identity names this order/)
    assert.equal(readDispatchBlock(own, order.claimIdentity).state, 'present')
    assert.equal(readDispatchBlock(own, otherClaim).state, 'present')
    assert.equal(readDispatchResolution(own, order.orderId).state, 'absent')
  })

  test('a damaged order with a live recorded child is refused even with --accept-uncertainty', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    recordChildIn(own, orderId, process.pid)
    writeFileSync(join(own.orders, orderId, 'order.json'), '{not an order\n')

    const result = runIn(['resolve', orderId, '--accept-uncertainty', '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /still running/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present', 'a live child keeps its block')
    assert.equal(readDispatchResolution(own, orderId).state, 'absent', 'no resolution is recorded')
  })

  test('a damaged order records the independently read child facts', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    recordChildIn(own, orderId, 2_147_483_646)
    writeFileSync(join(own.orders, orderId, 'order.json'), '{not an order\n')

    const result = runIn(['resolve', orderId, '--accept-uncertainty', '--json'])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const data = result.json?.data as { child: { pid: number | null; alive: boolean | null } } | undefined
    assert.deepEqual(data?.child, { pid: 2_147_483_646, alive: false })
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'absent')
    const resolution = readDispatchResolution(own, orderId)
    assert.equal(resolution.state, 'present')
    assert.deepEqual(resolution.state === 'present' ? resolution.resolution.child : null, {
      pid: 2_147_483_646,
      alive: false,
    })
  })

  test('a readable uncertain order with an unreadable child record is refused even with --accept-uncertainty', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = uncertainIn(own, 'DISPATCHED-UNCERTAIN')
    createDispatchBlock({ store: own, claimIdentity, orderId })
    writeFileSync(join(own.orders, orderId, 'child.json'), '{not a child\n')

    const result = runIn(['resolve', orderId, '--accept-uncertainty', '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /child record for .* cannot be trusted/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present', 'the block is retained')
    assert.equal(readDispatchResolution(own, orderId).state, 'absent', 'no resolution is recorded')
  })

  test('a preserved approval with an unreadable child record is refused even with --accept-uncertainty', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    // A receipt is spawn evidence, so the approval is preserved rather than refused.
    writeFileSync(join(own.receipts, `${orderId}.jsonl`), '{not a receipt\n')
    writeFileSync(join(own.orders, orderId, 'child.json'), '{not a child\n')

    const result = runIn(['resolve', orderId, '--accept-uncertainty', '--json'])
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(errorOf(result).message ?? '', /child record for .* cannot be trusted/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')
    assert.equal(readDispatchResolution(own, orderId).state, 'absent')
  })

  test('damaged-order recovery accepts an unreadable child record that normal resolution refuses', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    writeFileSync(join(own.orders, orderId, 'child.json'), '{not a child\n')
    writeFileSync(join(own.orders, orderId, 'order.json'), '{not an order\n')

    const result = runIn(['resolve', orderId, '--accept-uncertainty', '--json'])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const data = result.json?.data as { child: { pid: number | null; alive: boolean | null } } | undefined
    assert.deepEqual(data?.child, { pid: null, alive: null })
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'absent')
    assert.equal(readDispatchResolution(own, orderId).state, 'present')
  })

  test('reconciliation recognizes an already-resolved approval on every later pass', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    recordChildIn(own, orderId, 2_147_483_646)
    const resolved = runIn(['resolve', orderId, '--json'])
    assert.equal(resolved.status, 0, `${resolved.stdout}\n${resolved.stderr}`)

    for (const attempt of ['first', 'second']) {
      const reconciled = runIn(['reconcile', '--json'])
      assert.equal(reconciled.status, 0, `${reconciled.stdout}\n${reconciled.stderr}`)
      const data = reconciled.json?.data as { preservedOrders: Array<{ orderId: string }> } | undefined
      assert.equal(
        data?.preservedOrders.some((entry) => entry.orderId === orderId),
        false,
        `${attempt} reconcile must not report the resolved approval as preserved again`,
      )
    }
    const read = readOrder(own, orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'LAUNCH-APPROVED')
  })

  test('a preserved approval blocks its claim, refuses a live child, then resolves via the CLI', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity, order } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    recordChildIn(own, orderId, 2_147_483_646)

    // 1. The preserved approval blocks a competing operation for its claim.
    const hold = findUnresolvedDispatchForClaim(own, {
      repositoryRoot: process.cwd(),
      claimKey: order.claimKey,
      branch: order.branch,
      ticket: order.ticket,
    })
    assert.equal(hold?.kind, 'held')

    // 2. A live recorded child prevents resolution.
    recordChildIn(own, orderId, process.pid)
    const live = runIn(['resolve', orderId, '--json'])
    assert.equal(live.status, 2, `${live.stdout}\n${live.stderr}`)
    assert.match(errorOf(live).message ?? '', /still running/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')
    assert.equal(readDispatchResolution(own, orderId).state, 'absent')

    // 3. After inspection proves the child is gone, the operator command resolves it.
    recordChildIn(own, orderId, 2_147_483_646)
    const resolved = runIn(['resolve', orderId, '--note', 'inspected', '--json'])
    assert.equal(resolved.status, 0, `${resolved.stdout}\n${resolved.stderr}`)
    const data = resolved.json?.data as
      | { orderState: string; block: string; child: { pid: number | null; alive: boolean | null } }
      | undefined
    assert.equal(data?.orderState, 'LAUNCH-APPROVED', 'the order keeps its state, never rewritten into success')
    assert.equal(data?.block, 'released')
    assert.deepEqual(data?.child, { pid: 2_147_483_646, alive: false })
    assert.equal(readDispatchResolution(own, orderId).state, 'present')

    // 4. The intended claim is usable again.
    assert.equal(
      findUnresolvedDispatchForClaim(own, {
        repositoryRoot: process.cwd(),
        claimKey: order.claimKey,
        branch: order.branch,
        ticket: order.ticket,
      }),
      null,
    )
  })

  test('a preserved approval without a recorded child needs --accept-uncertainty', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    // A finalized receipt is spawn evidence, but no PID was recorded, so liveness is unknown.
    writeFileSync(join(own.receipts, `${orderId}.jsonl`), '{not a receipt\n')

    const refused = runIn(['resolve', orderId, '--json'])
    assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`)
    assert.match(errorOf(refused).message ?? '', /No child PID was recorded/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')

    const accepted = runIn(['resolve', orderId, '--accept-uncertainty', '--json'])
    assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'absent')
  })

  test('an explicitly recovered damaged record no longer disables unrelated repositories', () => {
    const { store: own, run: runIn } = freshStore()
    const { orderId, claimIdentity } = approvedIn(own)
    createDispatchBlock({ store: own, claimIdentity, orderId })
    // Damage the order after its block exists: it can no longer be read or matched.
    writeFileSync(join(own.orders, orderId, 'order.json'), '{not an order\n')

    const unrelated = {
      repositoryRoot: process.cwd(),
      claimKey: 'gh-unrelated',
      branch: 'gh-unrelated-fix',
      ticket: { provider: 'github' as const, id: '1', key: 'gh-unrelated' },
    }
    assert.equal(findUnresolvedDispatchForClaim(own, unrelated)?.kind, 'unreadable')

    const unguarded = runIn(['resolve', orderId, '--json'])
    assert.equal(unguarded.status, 2, `${unguarded.stdout}\n${unguarded.stderr}`)
    assert.match(errorOf(unguarded).message ?? '', /cannot be trusted/)
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'present')

    const recovered = runIn(['resolve', orderId, '--accept-uncertainty', '--json'])
    assert.equal(recovered.status, 0, `${recovered.stdout}\n${recovered.stderr}`)
    assert.equal(readDispatchResolution(own, orderId).state, 'present')
    assert.equal(readDispatchBlock(own, claimIdentity).state, 'absent')
    assert.equal(findUnresolvedDispatchForClaim(own, unrelated), null, 'the damaged record is no longer a global hold')
  })
})

describe('dispatch resolution coordination', () => {
  test('a replacement block cannot appear between the resolver validating and removing its block', {
    timeout: 240_000,
  }, async (t) => {
    // The interprocess race: a resolver validated block A, then a reconciler released A,
    // created B on the same claim, and the resolver unlinked B. Holding the global lock
    // across the whole resolution is what prevents it; this pauses the resolver exactly
    // in that window and proves the replacement waits.
    //
    // A dedicated store keeps this race's block and lock state away from the command
    // tests above, so a failure here cannot contaminate their assertions.
    const raceHome = temp('anvil-dispatch-race-orders-')
    const raceStore = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: raceHome })
    const target = {
      slotId: 'anvil',
      repositoryRoot: process.cwd(),
      claimKey: `gh-race-${++sequence}`,
      branch: `gh-race-${sequence}-fix`,
      ticket: null,
    }
    const claim = dispatchClaimIdentity(target)
    const orderA = createOrder({ store: raceStore, target, instruction: 'First incarnation.' })
    transitionOrder({ store: raceStore, orderId: orderA.orderId, to: 'LAUNCH-APPROVED' })
    transitionOrder({ store: raceStore, orderId: orderA.orderId, to: 'DISPATCHED-UNCERTAIN' })
    createDispatchBlock({ store: raceStore, claimIdentity: claim, orderId: orderA.orderId })
    const orderB = createOrder({ store: raceStore, target, instruction: 'Replacement incarnation.' })

    const dir = temp('anvil-dispatch-race-')
    const validated = join(dir, 'validated')
    const finish = join(dir, 'finish')
    const attempting = join(dir, 'attempting')
    const replaced = join(dir, 'replaced')
    const storeUrl = new URL('../src/office/dispatch-store.ts', import.meta.url).href
    const commandUrl = new URL('../src/commands/dispatch.ts', import.meta.url).href
    const resolverScript = join(dir, 'resolver.mjs')
    writeFileSync(
      resolverScript,
      `
import { existsSync, writeFileSync } from 'node:fs'
import { prepareDispatchStore } from ${JSON.stringify(storeUrl)}
import { resolveUncertainDispatch } from ${JSON.stringify(commandUrl)}
const store = prepareDispatchStore(process.env.REPO_ROOT, { ANVIL_ORDER_HOME: process.env.ORDER_HOME })
await resolveUncertainDispatch({
  store,
  orderId: process.env.ORDER_A,
  acceptUncertainty: true,
  onBlockValidated: () => {
    writeFileSync(process.env.VALIDATED, '')
    // Atomics.wait() is synchronous: the deadline must be checked in this loop, because
    // an ordinary timer watchdog cannot interrupt it.
    const deadline = Date.now() + Number(process.env.GATE_TIMEOUT_MS)
    const cell = new Int32Array(new SharedArrayBuffer(4))
    while (!existsSync(process.env.FINISH)) {
      if (Date.now() >= deadline) throw new Error('the resolver gate was never released')
      Atomics.wait(cell, 0, 0, 10)
    }
  },
})
`,
    )
    const replacerScript = join(dir, 'replacer.mjs')
    writeFileSync(
      replacerScript,
      `
import { writeFileSync } from 'node:fs'
import {
  createDispatchBlock,
  prepareDispatchStore,
  reconcileDispatchBlocks,
  withDispatchGlobalLock,
} from ${JSON.stringify(storeUrl)}
const store = prepareDispatchStore(process.env.REPO_ROOT, { ANVIL_ORDER_HOME: process.env.ORDER_HOME })
writeFileSync(process.env.ATTEMPTING, '')
await withDispatchGlobalLock(store, async () => {
  reconcileDispatchBlocks({ store })
  if (createDispatchBlock({ store, claimIdentity: process.env.CLAIM, orderId: process.env.ORDER_B }) !== 'created') {
    throw new Error('the replacement block was not created')
  }
  writeFileSync(process.env.REPLACED, '')
})
`,
    )
    const childEnv = {
      ...process.env,
      REPO_ROOT: process.cwd(),
      ORDER_HOME: raceHome,
      ORDER_A: orderA.orderId,
      ORDER_B: orderB.orderId,
      CLAIM: claim,
      VALIDATED: validated,
      FINISH: finish,
      ATTEMPTING: attempting,
      REPLACED: replaced,
      GATE_TIMEOUT_MS: '120000',
    }
    const children: ManagedDispatchChild[] = []
    await withDispatchChildren(children, async () => {
      const resolver = startDispatchChild({
        file: process.execPath,
        args: [resolverScript],
        env: childEnv,
        role: 'dispatch resolver',
      })
      children.push(resolver)
      try {
        await waitForMarker({
          path: validated,
          child: resolver,
          timeoutMs: 120_000,
          signal: t.signal,
        })
        const replacer = startDispatchChild({
          file: process.execPath,
          args: [replacerScript],
          env: childEnv,
          role: 'dispatch replacement',
        })
        children.push(replacer)
        await waitForMarker({
          path: attempting,
          child: replacer,
          peers: [resolver],
          timeoutMs: 120_000,
          signal: t.signal,
        })
        await new Promise((resolve) => setTimeout(resolve, 300))
        assert.equal(existsSync(replaced), false, 'the replacement waits while the resolver holds the lock')
        writeFileSync(finish, '')
        await Promise.all([resolver.succeededWithin(120_000, t.signal), replacer.succeededWithin(120_000, t.signal)])
      } finally {
        // Release the synchronous gate before the managed cleanup stops the resolver. A
        // failed write must not mask an earlier failure; cleanup still terminates the child.
        try {
          writeFileSync(finish, '')
        } catch {
          // The managed cleanup below still terminates the children.
        }
      }
    })
    const block = readDispatchBlock(raceStore, claim)
    assert.equal(block.state, 'present')
    assert.equal(block.state === 'present' ? block.block.orderId : null, orderB.orderId)
  })
})

describe('approval handoff coordination', () => {
  test('startup maintenance cannot steal a live approval during the approval-to-launch handoff', {
    timeout: 240_000,
  }, async (t) => {
    // The race: an approval is persisted, then the launch prepares its block. If restore
    // recovery scanned approved orders without sharing the handoff's lock, a second
    // process could refuse the order while the first listener is still preparing it.
    const orderHome = temp('anvil-dispatch-handoff-orders-')
    const configHome = temp('anvil-dispatch-handoff-config-')
    const handoffStore = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: orderHome })
    const order = createOrder({
      store: handoffStore,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: `gh-handoff-${++sequence}`,
        branch: `gh-handoff-${sequence}-fix`,
        ticket: null,
      },
      instruction: 'Fixture only.',
    })

    const dir = temp('anvil-dispatch-handoff-')
    const holding = join(dir, 'holding')
    const release = join(dir, 'release')
    const approverScript = join(dir, 'approver.mjs')
    writeFileSync(
      approverScript,
      `
import { existsSync, writeFileSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import { DispatchTokenAuthority } from ${JSON.stringify(new URL('../../dashboard/src/index.ts', import.meta.url).href)}
import { approveDispatchOrder } from ${JSON.stringify(new URL('../src/office/dispatch-approval.ts', import.meta.url).href)}
import { prepareDispatchStore, readOrder, transitionOrder } from ${JSON.stringify(new URL('../src/office/dispatch-store.ts', import.meta.url).href)}

const store = prepareDispatchStore(process.env.REPO_ROOT, { ANVIL_ORDER_HOME: process.env.ORDER_HOME })
const orderId = process.env.ORDER_ID
const read = readOrder(store, orderId)
if (read.state !== 'present') throw new Error('order missing')
const input = new PassThrough()
input.isTTY = true
input.end(orderId + '\\n')
const output = new Writable({ write(_chunk, _encoding, callback) { callback() } })
const authority = new DispatchTokenAuthority({ previewTokenMs: 300000, writeTokenMs: 60000, approvalMs: 600000 })
await approveDispatchOrder({
  store,
  orderId,
  authority,
  binding: {
    selectionId: 'sel-1',
    snapshotGeneration: 'gen-1',
    instructionDigest: read.order.instructionDigest,
    sessionId: 'session',
  },
  input,
  output,
  onApproved: async () => {
    writeFileSync(process.env.HOLDING, '')
    const deadline = Date.now() + Number(process.env.HOLD_TIMEOUT_MS)
    while (!existsSync(process.env.RELEASE)) {
      if (Date.now() >= deadline) throw new Error('the handoff was never released')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // The launch continues under the same ownership after the block/pre-spawn decision.
    transitionOrder({ store, orderId, to: 'DISPATCHED-UNCERTAIN', detail: 'simulated-spawn' })
  },
})
`,
    )

    const childEnv = {
      ...process.env,
      REPO_ROOT: process.cwd(),
      ORDER_HOME: orderHome,
      ORDER_ID: order.orderId,
      HOLDING: holding,
      RELEASE: release,
      HOLD_TIMEOUT_MS: '120000',
    }
    const children: ManagedDispatchChild[] = []
    await withDispatchChildren(children, async () => {
      const approver = startDispatchChild({
        file: process.execPath,
        args: [approverScript],
        env: childEnv,
        role: 'dispatch approver',
      })
      children.push(approver)
      await waitForMarker({ path: holding, child: approver, timeoutMs: 120_000, signal: t.signal })

      // A separate process runs the real reconcile command while the handoff holds the lock.
      const reconciler = startDispatchChild({
        file: process.execPath,
        args: [CLI, 'dispatch', 'reconcile', '--json'],
        env: {
          ...childEnv,
          // The CLI reads ANVIL_ORDER_HOME, not the fixture's ORDER_HOME alias.
          ANVIL_ORDER_HOME: orderHome,
          ANVIL_CONFIG_HOME: configHome,
        },
        role: 'dispatch reconciler',
      })
      children.push(reconciler)
      // Wait until the reconciler has really joined the bakery queue for the handoff's
      // global lock, rather than assuming a sleep was long enough. Its contender record is
      // PID-stamped under the lock directory.
      const lockDir = join(orderHome, 'v1', 'locks', 'global.lock')
      const deadline = Date.now() + 60_000
      for (;;) {
        const entries = existsSync(lockDir) ? readdirSync(lockDir) : []
        if (entries.some((entry) => entry.startsWith(`${String(reconciler.child.pid)}-`))) break
        if (reconciler.settled() !== null) {
          assert.fail(`reconcile exited before contending for the lock: ${reconciler.stderr()}`)
        }
        if (Date.now() >= deadline) assert.fail('reconcile never published a lock contender')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      // It must still be waiting, not have refused the order.
      assert.equal(reconciler.settled(), null, 'reconcile must wait for the live handoff')
      const during = readOrder(handoffStore, order.orderId)
      assert.equal(during.state === 'present' ? during.order.state : during.state, 'LAUNCH-APPROVED')

      writeFileSync(release, '')
      await Promise.all([approver.succeededWithin(120_000, t.signal), reconciler.succeededWithin(120_000, t.signal)])
      // The reconciler ran against the fixture store and found nothing to recover: the
      // handoff had already moved the order past the pre-spawn state.
      const reconciled = JSON.parse(reconciler.stdout()) as {
        ok: boolean
        data: { recovered: unknown[]; preservedOrders: unknown[] }
      }
      assert.equal(reconciled.ok, true)
      assert.deepEqual(reconciled.data.recovered, [])
      assert.deepEqual(reconciled.data.preservedOrders, [])
    })
    const final = readOrder(handoffStore, order.orderId)
    assert.equal(
      final.state === 'present' ? final.order.state : final.state,
      'DISPATCHED-UNCERTAIN',
      'the handoff, not recovery, decided the order outcome',
    )
    assert.deepEqual(listOrderIds(handoffStore), [order.orderId], 'no second order was created')
    assert.equal(
      readDispatchBlock(handoffStore, order.claimIdentity).state,
      'absent',
      'the handoff left no durable block behind',
    )
  })
})

describe('dispatch reconcile', () => {
  test('a block with no order is preserved, and only an explicit discard removes it', () => {
    sequence += 1
    const claimIdentity = `b${String(sequence).padStart(63, '0')}`
    createDispatchBlock({ store, claimIdentity, orderId: sequence.toString(16).padStart(32, '0') })
    const kept = run(['reconcile', '--json'])
    assert.equal(kept.status, 0, `${kept.stdout}\n${kept.stderr}`)
    const keptData = kept.json?.data as
      | { preserved: Array<{ claimIdentity: string; recoveryToken?: string }> }
      | undefined
    const token = keptData?.preserved.find((entry) => entry.claimIdentity === claimIdentity)?.recoveryToken
    assert.ok(token)
    assert.equal(readDispatchBlock(store, claimIdentity).state, 'present')
    const discarded = run(['reconcile', '--discard-block', token, '--json'])
    assert.equal(discarded.status, 0, `${discarded.stdout}\n${discarded.stderr}`)
    const discardedData = discarded.json?.data as { discarded: Array<{ claimIdentity: string }> } | undefined
    assert.ok(discardedData?.discarded.some((entry) => entry.claimIdentity === claimIdentity))
    assert.equal(readDispatchBlock(store, claimIdentity).state, 'absent')
  })

  test('a blockless approved order is recovered and reported, not just released blocks', () => {
    sequence += 1
    const key = `gh-reconcile-approved-${sequence}`
    const order = createOrder({
      store,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: null,
      },
      instruction: 'Fixture only.',
    })
    transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    const result = run(['reconcile', '--json'])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const data = result.json?.data as { recovered: Array<{ orderId: string }>; released: unknown[] } | undefined
    assert.ok(
      data?.recovered.some((entry) => entry.orderId === order.orderId),
      'the order recovery is reported',
    )
    assert.deepEqual(data?.released, [], 'there was no block to release')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'REFUSED')
  })

  test('a possibly spawned order keeps its block and its protection', () => {
    sequence += 1
    const key = `gh-reconcile-uncertain-${sequence}`
    const order = createOrder({
      store,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: null,
      },
      instruction: 'Fixture only.',
    })
    for (const to of ['LAUNCH-APPROVED', 'DISPATCHED-UNCERTAIN'] as const) {
      transitionOrder({ store, orderId: order.orderId, to })
    }
    createDispatchBlock({ store, claimIdentity: order.claimIdentity, orderId: order.orderId })
    const result = run(['reconcile', '--json'])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const data = result.json?.data as { preserved: Array<{ orderId: string }> } | undefined
    assert.ok(data?.preserved.some((entry) => entry.orderId === order.orderId))
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : null, 'DISPATCHED-UNCERTAIN')
    assert.equal(readDispatchBlock(store, order.claimIdentity).state, 'present')
  })

  test('a malformed block is recovered only with its token and explicit uncertainty', () => {
    const claimIdentity = `e${String(sequence).padStart(63, '0')}`
    writeFileSync(join(store.locks, `${claimIdentity}.block`), '{not json\n')
    const kept = run(['reconcile', '--json'])
    assert.equal(kept.status, 0, `${kept.stdout}\n${kept.stderr}`)
    const keptData = kept.json?.data as
      | { preserved: Array<{ claimIdentity: string; recoveryToken?: string }> }
      | undefined
    const token = keptData?.preserved.find((entry) => entry.claimIdentity === claimIdentity)?.recoveryToken
    assert.ok(token)
    const refused = run(['reconcile', '--discard-block', token, '--json'])
    assert.notEqual(refused.status, 0)
    assert.match(errorOf(refused).message ?? '', /accept-uncertainty/)
    assert.match(errorOf(refused).hint ?? '', /NO child-liveness probe/)
    assert.match(errorOf(refused).hint ?? '', /--accept-uncertainty records that you inspected/)
    const discarded = run(['reconcile', '--discard-block', token, '--accept-uncertainty', '--json'])
    assert.equal(discarded.status, 0, `${discarded.stdout}\n${discarded.stderr}`)
    assert.equal(readDispatchBlock(store, claimIdentity).state, 'absent')
  })

  test('a readable block over an unreadable order is discarded without probing the child', () => {
    sequence += 1
    const key = `gh-reconcile-damaged-order-${sequence}`
    const order = createOrder({
      store,
      target: {
        slotId: 'anvil',
        repositoryRoot: process.cwd(),
        claimKey: key,
        branch: `${key}-fix`,
        ticket: null,
      },
      instruction: 'Fixture only.',
    })
    createDispatchBlock({ store, claimIdentity: order.claimIdentity, orderId: order.orderId })
    // A live child record beside the order would refuse `dispatch resolve`. Token-based
    // discard does not read it: the block is readable, but the order it names is not.
    recordChild(order.orderId, process.pid)
    writeFileSync(join(store.orders, order.orderId, 'order.json'), '{not json\n')

    const kept = run(['reconcile', '--json'])
    assert.equal(kept.status, 0, `${kept.stdout}\n${kept.stderr}`)
    const keptData = kept.json?.data as
      | { preserved: Array<{ claimIdentity: string; recoveryToken?: string }> }
      | undefined
    const token = keptData?.preserved.find((entry) => entry.claimIdentity === order.claimIdentity)?.recoveryToken
    assert.ok(token, 'the readable block is preserved with a recovery token')

    const keptText = runText(['reconcile'])
    assert.equal(keptText.status, 0, `${keptText.stdout}\n${keptText.stderr}`)
    assert.match(keptText.stdout, /preserved block may guard a running child/i)
    assert.match(keptText.stdout, /NO child-liveness probe/, 'the footer states that discard does not probe')
    assert.match(
      keptText.stdout,
      /dispatch resolve <order-id> --accept-uncertainty/,
      'the footer names the damaged-order resolution route',
    )

    const refused = run(['reconcile', '--discard-block', token, '--json'])
    assert.notEqual(refused.status, 0)
    const refusal = errorOf(refused)
    assert.match(refusal.message ?? '', /the order cannot be read/)
    assert.match(refusal.hint ?? '', /NO child-liveness probe/, 'the hint states that discard does not probe')
    assert.match(
      refusal.hint ?? '',
      /dispatch resolve <order-id> --accept-uncertainty/,
      'the hint recommends damaged-order resolution',
    )
    assert.match(refusal.hint ?? '', /--accept-uncertainty records that you inspected/)
    assert.equal(readDispatchBlock(store, order.claimIdentity).state, 'present')

    const discarded = run(['reconcile', '--discard-block', token, '--accept-uncertainty', '--json'])
    assert.equal(discarded.status, 0, `${discarded.stdout}\n${discarded.stderr}`)
    const discardedData = discarded.json?.data as { discarded: Array<{ claimIdentity: string }> } | undefined
    assert.ok(discardedData?.discarded.some((entry) => entry.claimIdentity === order.claimIdentity))
    assert.equal(readDispatchBlock(store, order.claimIdentity).state, 'absent')
  })
})
