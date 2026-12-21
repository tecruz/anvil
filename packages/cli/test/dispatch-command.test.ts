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
  dispatchClaimIdentity,
  prepareDispatchStore,
  readDispatchBlock,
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
    const discarded = run(['reconcile', '--discard-block', token, '--accept-uncertainty', '--json'])
    assert.equal(discarded.status, 0, `${discarded.stdout}\n${discarded.stderr}`)
    assert.equal(readDispatchBlock(store, claimIdentity).state, 'absent')
  })
})
