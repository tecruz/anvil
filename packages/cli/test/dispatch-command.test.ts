/**
 * `anvil dispatch resolve`: the operator's separate resolution for an uncertain order.
 *
 * A real protected store in the temp area; the CLI runs as a child process with
 * ANVIL_ORDER_HOME pointed at it. No agent, no launch and no sandbox is involved.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { probeChildLiveness } from '../src/commands/dispatch.ts'
import {
  createDispatchBlock,
  createOrder,
  type DispatchStore,
  prepareDispatchStore,
  readDispatchBlock,
  readOrder,
  transitionOrder,
} from '../src/office/dispatch-store.ts'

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
  writeFileSync(
    join(store.orders, orderId, 'child.json'),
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
})
