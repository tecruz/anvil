/**
 * The supervised launch of one approved dispatch order.
 *
 * A real protected store and a real worktree, with an injected run seam: no agent, no
 * sandbox and no process is started. Each outcome is a different way the child can end,
 * and the order, receipt and block are asserted together, because they must agree.
 */

import assert from 'node:assert/strict'
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { AnvilError, ErrorCode, markProcessTermination } from '@anvil/core'
import type { OfficeSnapshot } from '@anvil/dashboard'
import type { DispatchContainment } from '../src/office/dispatch-containment.ts'
import { type DispatchLaunchRun, launchDispatchOrder, readDispatchChild } from '../src/office/dispatch-launch.ts'
import { buildDispatchSelections, type DispatchSelection } from '../src/office/dispatch-selections.ts'
import {
  createDispatchReceipt,
  createOrder,
  type DispatchOrder,
  type DispatchStore,
  dispatchClaimIdentity,
  prepareDispatchStore,
  readDispatchBlock,
  readDispatchReceipt,
  readOrder,
  transitionOrder,
} from '../src/office/dispatch-store.ts'
import {
  dispatchHolderScript,
  type ManagedDispatchChild,
  startDispatchChild,
  waitForMarker,
  withDispatchChildren,
} from './dispatch-process-helper.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

let worktree: string
let store: DispatchStore
let command: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }
before(() => {
  worktree = join(temp('anvil-launch-worktree-'), 'wt')
  mkdirSync(worktree)
  command = { file: process.execPath, args: ['-e', '0'], cwd: worktree, env: { PATH: process.env.PATH ?? '' } }
})

/**
 * One protected store per test. Tests that intentionally leave unresolved blocks behind
 * must not make every later launch scan and re-verify their records: on Windows each
 * inspection starts PowerShell, and the accumulated cost used to exhaust the readiness
 * deadline of the two-process test.
 */
beforeEach(() => {
  store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-launch-store-') })
})

/** Windows ACL verification is slow; these are bounded allowances, not expected durations. */
const READINESS_MS = 120_000
const COMPLETION_MS = 120_000
const HOLD_TIMEOUT_MS = 120_000

/** Each call is a different claim, so one test's durable block cannot refuse the next. */
let claimSequence = 0

function snapshot(): OfficeSnapshot {
  claimSequence += 1
  const key = `gh-${claimSequence}`
  const at = '2026-12-17T10:00:00.000Z'
  return {
    schemaVersion: 1,
    snapshotAt: at,
    slots: [
      {
        name: 'anvil',
        status: 'validated',
        configuredRoot: process.cwd(),
        canonicalRoot: process.cwd(),
        reason: null,
        youthAcademy: false,
        identity: { owner: 'tecruz', repo: 'anvil', source: 'configured' },
        sources: {
          doctor: { status: 'ok', data: {}, error: null, argv: [], cwd: '/repo', snapshotAt: at },
          plan: { status: 'ok', data: {}, error: null, argv: [], cwd: '/repo', snapshotAt: at },
          crewStatus: {
            status: 'ok',
            data: {
              crew: [
                {
                  key,
                  branch: `${key}-fix`,
                  worktree,
                  present: true,
                  worktreeMembership: 'verified',
                  ticketRef: { provider: 'github', id: String(claimSequence), key, repository: 'tecruz/anvil' },
                },
              ],
            },
            error: null,
            argv: [],
            cwd: '/repo',
            snapshotAt: at,
          },
        },
      },
    ],
    themeId: null,
    notices: [],
  }
}

function freshSelection(): DispatchSelection {
  const built = buildDispatchSelections(snapshot())
  const id = [...built.selections.keys()][0]
  assert.ok(id !== undefined)
  const selection = built.selections.get(id)
  assert.ok(selection !== undefined)
  return selection
}

function approved(selection: DispatchSelection): { orderId: string; order: DispatchOrder } {
  const order = createOrder({ store, target: selection, instruction: 'Fix the failing test.' })
  transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
  return { orderId: order.orderId, order }
}

const contained: DispatchContainment = {
  ok: true,
  platform: 'linux',
  sandbox: 'bubblewrap',
  network: 'private-proxy',
  reason: null,
  code: null,
}
const refused: DispatchContainment = {
  ok: false,
  platform: 'win32',
  sandbox: null,
  network: null,
  reason: 'no containment',
  code: 'platform-windows-unsupported',
}

function stateOf(orderId: string): string {
  const read = readOrder(store, orderId)
  return read.state === 'present' ? read.order.state : read.state
}

function blockOf(claimIdentity: string): string {
  const read = readDispatchBlock(store, claimIdentity)
  return read.state === 'present' ? `present:${read.block.orderId}` : read.state
}

function receiptOf(orderId: string): string {
  const read = readDispatchReceipt(store, orderId)
  if (read.state !== 'present') return read.state
  return read.outcome === null ? 'header-only' : `${read.outcome.outcome}:${read.outcome.detail ?? ''}`
}

function failRun(): DispatchLaunchRun {
  return async () => assert.fail('the run must not start')
}

/**
 * The structured termination proof `runProcess` attaches after its bounded teardown.
 *
 * A test that stands in for a genuine runner outcome must carry it; a lookalike error that
 * merely has an abort name or a buffer-cap code must not.
 */
function terminated<T extends Error>(error: T): T {
  return markProcessTermination(error, { teardown: 'established' })
}

describe('a supervised dispatch launch', () => {
  test('a contained, approved order runs once and records the pid, receipt and outcome', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    let spawned = 0
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async (request) => {
        spawned += 1
        request.onSpawn(4242)
        return { exitCode: 0 }
      },
    })
    assert.equal(result.outcome, 'COMPLETED')
    assert.equal(result.detail, 'exit-code:0')
    assert.equal(spawned, 1)
    assert.equal(stateOf(orderId), 'COMPLETED')
    assert.equal(receiptOf(orderId), 'COMPLETED:exit-code:0')
    const child = readDispatchChild(store, orderId)
    assert.equal(child.state === 'present' ? child.child.pid : null, 4242)
    assert.equal(blockOf(claim), 'absent')

    // The order is terminal: a second launch is refused, not run again.
    await assert.rejects(
      launchDispatchOrder({
        store,
        orderId,
        selection,
        command,
        containment: contained,
        agentVersion: '2.3.0',
        run: failRun(),
      }),
      /Only a LAUNCH-APPROVED order can launch/,
    )
  })

  test('a non-zero completion is a process outcome, not task success', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => ({ exitCode: 3 }),
    })
    assert.equal(result.outcome, 'COMPLETED')
    assert.equal(result.exitCode, 3)
    // Completion is a process fact, not a claim that the assigned work succeeded.
    assert.equal(result.permission, null)
    assert.equal(receiptOf(orderId), 'COMPLETED:exit-code:3')
  })

  test('refused containment stops before any spawn and writes no receipt', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: refused,
      agentVersion: '2.3.0',
      run: failRun(),
    })
    assert.equal(result.outcome, 'REFUSED')
    assert.equal(result.detail, 'platform-windows-unsupported')
    assert.equal(stateOf(orderId), 'REFUSED')
    assert.equal(receiptOf(orderId), 'absent')
    assert.equal(blockOf(claim), 'absent')
  })

  test('a worktree whose instance changed is refused before any spawn', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const changed: DispatchSelection = {
      ...selection,
      rootIdentity: { ...selection.rootIdentity, ino: selection.rootIdentity.ino + 1n },
    }
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection: changed,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: failRun(),
    })
    assert.equal(result.outcome, 'REFUSED')
    assert.equal(result.detail, 'selection-changed')
    assert.equal(stateOf(orderId), 'REFUSED')
  })

  test('an unsupported agent version is refused before any spawn', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.4.0',
      run: failRun(),
    })
    assert.equal(result.outcome, 'REFUSED')
    assert.equal(result.detail, 'agent-version')
  })

  test('a claim already blocked by another order is refused', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const first = approved(selection)
    // A launch that stays uncertain keeps its block.
    await launchDispatchOrder({
      store,
      orderId: first.orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
      },
    })
    assert.equal(blockOf(claim), `present:${first.orderId}`)
    const second = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId: second.orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: failRun(),
    })
    assert.equal(result.outcome, 'REFUSED')
    assert.equal(result.detail, 'claim-blocked')
  })

  test('a renamed slot cannot dispatch a claim another unresolved order holds', async () => {
    // The per-claim lock and block are keyed by a digest that includes the slot id. Before
    // the cross-slot check, renaming the slot gave a fresh identity and a second agent.
    const selection = freshSelection()
    const first = approved(selection)
    await launchDispatchOrder({
      store,
      orderId: first.orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
      },
    })
    const renamed: DispatchSelection = { ...selection, slotId: `${selection.slotId}-renamed` }
    const second = approved(renamed)
    let started = 0
    const result = await launchDispatchOrder({
      store,
      orderId: second.orderId,
      selection: renamed,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        started += 1
        return { exitCode: 0 }
      },
    })
    assert.equal(result.outcome, 'REFUSED')
    assert.equal(result.detail, 'claim-blocked')
    assert.equal(started, 0)
  })

  test('a separate process cannot dispatch a claim another process left uncertain', {
    timeout: 300_000,
  }, async (t) => {
    // One fixture, two child processes running at once. The first is inside a locked run
    // with a durable block; the second, under a renamed slot (a different per-claim lock),
    // starts while the first is still alive and must still refuse. Nothing here relies on
    // in-process memory.
    const snap = snapshot()
    const selection = [...buildDispatchSelections(snap).selections.values()][0]
    assert.ok(selection)
    const renamed: DispatchSelection = { ...selection, slotId: `${selection.slotId}-renamed` }
    const first = approved(selection).orderId
    const second = approved(renamed).orderId
    const scriptDir = temp('anvil-launch-process-')
    const holderScript = join(scriptDir, 'holder.mjs')
    const competitorScript = join(scriptDir, 'competitor.mjs')
    const snapshotPath = join(scriptDir, 'snapshot.json')
    const marker = join(scriptDir, 'spawned')
    const holding = join(scriptDir, 'holding')
    const started = join(scriptDir, 'competing-started')
    writeFileSync(snapshotPath, JSON.stringify(snap))
    writeFileSync(
      holderScript,
      dispatchHolderScript({
        launchUrl: new URL('../src/office/dispatch-launch.ts', import.meta.url).href,
        selectionsUrl: new URL('../src/office/dispatch-selections.ts', import.meta.url).href,
        storeUrl: new URL('../src/office/dispatch-store.ts', import.meta.url).href,
      }),
    )
    writeFileSync(
      competitorScript,
      `
import { readFileSync, writeFileSync } from 'node:fs'
import { launchDispatchOrder } from ${JSON.stringify(new URL('../src/office/dispatch-launch.ts', import.meta.url).href)}
import { buildDispatchSelections } from ${JSON.stringify(new URL('../src/office/dispatch-selections.ts', import.meta.url).href)}
import { prepareDispatchStore, readOrder } from ${JSON.stringify(new URL('../src/office/dispatch-store.ts', import.meta.url).href)}

const snapshot = JSON.parse(readFileSync(process.env.SNAPSHOT_PATH, 'utf8'))
snapshot.slots[0].name = process.env.SLOT_NAME
const selection = [...buildDispatchSelections(snapshot).selections.values()][0]
if (selection === undefined) throw new Error('no selection')
const store = prepareDispatchStore(process.env.REPO_ROOT, { ANVIL_ORDER_HOME: process.env.ORDER_HOME })
// The holder waits for this marker: writing it establishes that both processes overlap.
writeFileSync(process.env.STARTED, 'started')
let spawned = 0
const result = await launchDispatchOrder({
  store,
  orderId: process.env.ORDER_ID,
  selection,
  command: {
    file: process.execPath,
    args: ['-e', '0'],
    cwd: selection.rootIdentity.path,
    env: { PATH: process.env.PATH ?? '' },
  },
  containment: { ok: true, platform: 'linux', sandbox: 'bubblewrap', network: 'private-proxy', reason: null, code: null },
  agentVersion: '2.3.0',
  run: async () => {
    spawned += 1
    writeFileSync(process.env.MARKER_PATH, 'spawned')
    return { exitCode: 0 }
  },
})
const read = readOrder(store, process.env.ORDER_ID)
const state = read.state === 'present' ? read.order.state : read.state
if (result.outcome !== 'REFUSED' || result.detail !== 'claim-blocked' || spawned !== 0 || state !== 'REFUSED') {
  console.error(JSON.stringify({ result, spawned, state }))
  process.exitCode = 1
}
`,
    )
    const orderHome = dirname(store.root)
    const childEnv = {
      ...process.env,
      SNAPSHOT_PATH: snapshotPath,
      ORDER_HOME: orderHome,
      REPO_ROOT: process.cwd(),
      MARKER_PATH: marker,
      STARTED: started,
      HOLDING: holding,
      HOLD_UNTIL: started,
      HOLD_TIMEOUT_MS: String(HOLD_TIMEOUT_MS),
    }
    const children: ManagedDispatchChild[] = []
    await withDispatchChildren(children, async () => {
      // Both processes run at once: the holder is inside the locked run (its durable block
      // exists) before the competitor starts, and the competitor waits on the same locks
      // while the holder is still alive. The holder then records an uncertain outcome.
      const holder = startDispatchChild({
        file: process.execPath,
        args: [holderScript],
        env: { ...childEnv, ORDER_ID: first, SLOT_NAME: 'anvil' },
        role: 'dispatch holder',
      })
      children.push(holder)
      await waitForMarker({
        path: holding,
        child: holder,
        timeoutMs: READINESS_MS,
        signal: t.signal,
      })

      const competitor = startDispatchChild({
        file: process.execPath,
        args: [competitorScript],
        env: { ...childEnv, ORDER_ID: second, SLOT_NAME: renamed.slotId },
        role: 'dispatch competitor',
      })
      children.push(competitor)
      await waitForMarker({
        path: started,
        child: competitor,
        peers: [holder],
        timeoutMs: READINESS_MS,
        signal: t.signal,
      })

      await Promise.all([
        holder.succeededWithin(COMPLETION_MS, t.signal),
        competitor.succeededWithin(COMPLETION_MS, t.signal),
      ])
    })
    assert.equal(existsSync(marker), false, 'the competing launch must spawn nothing')
    assert.equal(existsSync(worktree), true, 'the claim worktree stays intact')
    const block = readDispatchBlock(store, dispatchClaimIdentity(selection))
    assert.equal(block.state, 'present')
    assert.equal(block.state === 'present' ? block.block.orderId : null, first)
  })

  test('the pinned worktree descriptor is the one handed to the child', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const fd = openSync(worktree, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    let seen: readonly number[] | undefined
    try {
      const result = await launchDispatchOrder({
        store,
        orderId,
        selection,
        command,
        containment: contained,
        agentVersion: '2.3.0',
        worktreeFd: fd,
        run: async (request) => {
          seen = request.passFds
          return { exitCode: 0 }
        },
      })
      assert.equal(result.outcome, 'COMPLETED')
      assert.deepEqual(seen, [fd])
    } finally {
      closeSync(fd)
    }
  })

  test('a descriptor for another directory is refused before any spawn', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const other = temp('anvil-launch-other-')
    const fd = openSync(other, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    try {
      const result = await launchDispatchOrder({
        store,
        orderId,
        selection,
        command,
        containment: contained,
        agentVersion: '2.3.0',
        worktreeFd: fd,
        run: failRun(),
      })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'selection-changed')
    } finally {
      closeSync(fd)
    }
  })

  test('a receipt that cannot be written refuses the order and leaves no block', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId, order } = approved(selection)
    createDispatchReceipt({ store, order, approval: { typed: orderId, at: new Date().toISOString() } })
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: failRun(),
    })
    assert.equal(result.outcome, 'REFUSED')
    assert.equal(result.detail, 'receipt-write-failed')
    assert.equal(stateOf(orderId), 'REFUSED')
    assert.equal(blockOf(claim), 'absent', 'nothing can run, so nothing stays blocked')
  })

  test('the runtime cap records TIMED-OUT', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw terminated(
          Object.assign(new Error('Command timed out after 5ms: x'), { killed: true, signal: 'SIGKILL' }),
        )
      },
    })
    assert.equal(result.outcome, 'TIMED-OUT')
    assert.equal(receiptOf(orderId), 'TIMED-OUT:runtime-cap')
    assert.equal(stateOf(orderId), 'TIMED-OUT')
  })

  test('the output cap records CANCELLED-RUNNING, not success', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw terminated(
          Object.assign(new Error('stdout maxBuffer length exceeded'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          }),
        )
      },
    })
    assert.equal(result.outcome, 'CANCELLED-RUNNING')
    assert.equal(receiptOf(orderId), 'CANCELLED-RUNNING:output-cap')
  })

  test('a shutdown cancellation records CANCELLED-RUNNING after the teardown', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw terminated(
          Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }),
        )
      },
    })
    assert.equal(result.outcome, 'CANCELLED-RUNNING')
    assert.equal(receiptOf(orderId), 'CANCELLED-RUNNING:cancelled-after-teardown')
  })

  test('an ambiguous failure stays uncertain, keeps the block and records no outcome', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async (request) => {
        request.onSpawn(777)
        throw Object.assign(new Error('unknown transport failure'), { code: 'ESPIPE' })
      },
    })
    assert.equal(result.outcome, 'UNCERTAIN')
    assert.equal(stateOf(orderId), 'DISPATCHED-UNCERTAIN')
    assert.equal(receiptOf(orderId), 'header-only', 'no guessed outcome is written')
    assert.equal(blockOf(claim), `present:${orderId}`, 'the claim stays blocked for resolution')
    const child = readDispatchChild(store, orderId)
    assert.equal(child.state === 'present' ? child.child.pid : null, 777)
  })

  test('a confirmed permission wait at the runtime deadline is TIMED-OUT permission-wait', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async (request) => {
        request.onOutput?.(
          'stdout',
          `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_wait', sessionID: 'ses_x', action: 'bash' } })}\n`,
        )
        // runProcess wraps a child timeout in AnvilError; the classification must see the cause.
        throw new AnvilError(ErrorCode.Internal, 'Failed to run opencode: Command timed out after 5ms', {
          cause: terminated(
            Object.assign(new Error('Command timed out after 5ms: opencode'), { killed: true, signal: 'SIGKILL' }),
          ),
        })
      },
    })
    assert.equal(result.outcome, 'TIMED-OUT')
    assert.equal(result.detail, 'permission-wait')
    assert.equal(receiptOf(orderId), 'TIMED-OUT:permission-wait')
    assert.equal(stateOf(orderId), 'TIMED-OUT')
  })

  test('a confirmed noninteractive permission block is cancelled after a bounded grace', {
    // The grace is 25ms; the timeout only proves the wait is bounded on a slow machine.
    timeout: 180_000,
  }, async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    let aborted = false
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      permissionGraceMs: 25,
      run: async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_block', sessionID: 'ses_x', action: 'edit' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            aborted = true
            reject(
              terminated(
                Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }),
              ),
            )
          })
        }),
    })
    assert.equal(aborted, true, 'the pending request started bounded cancellation')
    assert.equal(result.outcome, 'TIMED-OUT')
    assert.equal(result.detail, 'permission-wait')
    assert.equal(receiptOf(orderId), 'TIMED-OUT:permission-wait')
  })

  test('decoder overflow cannot clear the permission timer or report a resolved classification', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    let aborted = false
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      permissionGraceMs: 10,
      run: async (request) =>
        new Promise((resolve, reject) => {
          // One more request than the decoder tracks, then a reply for every tracked one.
          // The dropped request is unanswered forever, so the observation is damaged.
          for (let index = 0; index < 17; index++) {
            request.onOutput?.(
              'stdout',
              `${JSON.stringify({ type: 'permission.asked', data: { id: `per_${index}`, sessionID: 'ses_x' } })}\n`,
            )
          }
          for (let index = 0; index < 16; index++) {
            request.onOutput?.(
              'stdout',
              `${JSON.stringify({ type: 'permission.replied', data: { requestID: `per_${index}`, reply: 'once' } })}\n`,
            )
          }
          // A regression that clears the timer would let this resolve as a completed run.
          const fallback = setTimeout(() => resolve({ exitCode: 0 }), 1_000)
          request.signal.addEventListener('abort', () => {
            clearTimeout(fallback)
            aborted = true
            reject(
              terminated(
                Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }),
              ),
            )
          })
        }),
    })
    assert.equal(aborted, true, 'overflow keeps the bounded permission wait active')
    assert.equal(result.outcome, 'TIMED-OUT')
    assert.equal(result.detail, 'permission-wait')
    assert.equal(result.permission, 'wait', 'a damaged observation is never a positive resolution')
  })

  test('an ordinary runtime expiration stays TIMED-OUT runtime-cap', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw terminated(
          Object.assign(new Error('Command timed out after 5ms: x'), { killed: true, signal: 'SIGKILL' }),
        )
      },
    })
    assert.equal(result.outcome, 'TIMED-OUT')
    assert.equal(result.detail, 'runtime-cap')
    assert.equal(receiptOf(orderId), 'TIMED-OUT:runtime-cap')
  })

  test('a wrapped output-cap failure is still CANCELLED-RUNNING output-cap', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw new AnvilError(ErrorCode.Internal, 'Failed to run opencode: stdout maxBuffer length exceeded', {
          cause: terminated(
            Object.assign(new Error('stdout maxBuffer length exceeded'), {
              code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            }),
          ),
        })
      },
    })
    assert.equal(result.outcome, 'CANCELLED-RUNNING')
    assert.equal(result.detail, 'output-cap')
  })

  test('an external cancellation wins over a pending request before the grace elapses', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      permissionGraceMs: 60_000,
      run: async (request) => {
        request.onOutput?.(
          'stdout',
          `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_race', sessionID: 'ses_x' } })}\n`,
        )
        throw terminated(
          Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }),
        )
      },
    })
    assert.equal(result.outcome, 'CANCELLED-RUNNING')
    assert.equal(result.detail, 'cancelled-after-teardown')
  })

  test('a denied permission is reported separately from a zero exit code', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async (request) => {
        request.onOutput?.(
          'stdout',
          `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_deny', sessionID: 'ses_x', action: 'bash' } })}\n`,
        )
        request.onOutput?.(
          'stdout',
          `${JSON.stringify({ type: 'permission.replied', data: { requestID: 'per_deny', reply: 'reject' } })}\n`,
        )
        return { exitCode: 1 }
      },
    })
    // The process outcome is a completion with its code; the denial is carried beside it so
    // the exit code is never read as the assigned work succeeding.
    assert.equal(result.outcome, 'COMPLETED')
    assert.equal(result.detail, 'exit-code:1')
    assert.equal(result.permission, 'denied')
    const receipt = readDispatchReceipt(store, orderId)
    assert.equal(
      receipt.state === 'present' ? receipt.outcome?.permission : null,
      'denied',
      'the durable receipt keeps the typed permission classification beside the exit code',
    )
  })

  test('a pending request with an unclassifiable failure stays uncertain and blocked', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async (request) => {
        request.onOutput?.(
          'stdout',
          `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_ambiguous', sessionID: 'ses_x' } })}\n`,
        )
        throw Object.assign(new Error('unknown transport failure'), { code: 'ESPIPE' })
      },
    })
    assert.equal(result.outcome, 'UNCERTAIN')
    assert.equal(stateOf(orderId), 'DISPATCHED-UNCERTAIN')
    assert.equal(receiptOf(orderId), 'header-only')
    assert.equal(blockOf(claim), `present:${orderId}`)
  })

  test('stderr text is never parsed into a permission wait or a denial', async () => {
    // Only structured stdout events classify permissions. The pinned contract does not
    // establish any stderr wording, so none is inferred -- split across chunks or not.
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async (request) => {
        request.onOutput?.('stderr', 'permission requested: bash (command); auto-rej')
        request.onOutput?.('stderr', 'ecting\n')
        request.onOutput?.('stderr', 'permission denied by the filesystem\n')
        return { exitCode: 0 }
      },
    })
    assert.equal(result.outcome, 'COMPLETED')
    assert.equal(result.permission, null)
  })

  test('a permission-triggered abort whose teardown is uncertain stays UNCERTAIN and blocked', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      permissionGraceMs: 10,
      run: async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_uncertain', sessionID: 'ses_x' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            // The process tree could not be proven stopped: the reason is a permission
            // block, but the outcome must not be recorded as a resolved timeout.
            reject(
              Object.assign(new Error('Process-tree termination could not be established'), {
                name: 'TeardownUncertainError',
                code: 'TEARDOWN_UNCERTAIN',
                cause: Object.assign(new Error('The operation was aborted'), {
                  name: 'AbortError',
                  code: 'ABORT_ERR',
                }),
              }),
            )
          })
        }),
    })
    assert.equal(result.outcome, 'UNCERTAIN')
    assert.equal(result.detail, 'permission-wait-teardown-uncertain')
    assert.equal(result.permission, 'wait')
    assert.equal(stateOf(orderId), 'DISPATCHED-UNCERTAIN')
    assert.equal(receiptOf(orderId), 'header-only', 'no resolved outcome is recorded')
    assert.equal(blockOf(claim), `present:${orderId}`, 'the claim stays protected')
  })

  test('an unclassified failure after the permission grace stays UNCERTAIN and blocked', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      permissionGraceMs: 10,
      run: async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_unclassified', sessionID: 'ses_x' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            // The timer fired and the runner was aborted, but the rejection is not a
            // recognized abort and carries no teardown evidence: this must not become a
            // resolved permission timeout.
            reject(new Error('unknown transport failure'))
          })
        }),
    })
    assert.equal(result.outcome, 'UNCERTAIN')
    assert.equal(result.detail, 'permission-wait-unconfirmed')
    assert.equal(result.permission, 'wait')
    assert.equal(stateOf(orderId), 'DISPATCHED-UNCERTAIN')
    assert.equal(receiptOf(orderId), 'header-only', 'no resolved outcome is recorded')
    assert.equal(blockOf(claim), `present:${orderId}`, 'the claim stays protected')
  })

  test('a cancellation whose process tree could not be stopped is not a resolved outcome', async () => {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw Object.assign(new Error('Process-tree termination could not be established'), {
          name: 'TeardownUncertainError',
          code: 'TEARDOWN_UNCERTAIN',
          cause: Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }),
        })
      },
    })
    assert.equal(result.outcome, 'UNCERTAIN')
    assert.equal(result.detail, 'cancelled-teardown-uncertain')
    assert.equal(stateOf(orderId), 'DISPATCHED-UNCERTAIN')
    assert.equal(receiptOf(orderId), 'header-only')
    assert.equal(blockOf(claim), `present:${orderId}`)
  })

  test('a child that never started is a refused order with a finalized receipt', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run: async () => {
        throw markProcessTermination(Object.assign(new Error('spawn nope ENOENT'), { code: 'ENOENT' }), {
          spawnFailed: true,
        })
      },
    })
    assert.equal(result.outcome, 'REFUSED')
    assert.equal(receiptOf(orderId), 'REFUSED:spawn-failed')
    assert.equal(stateOf(orderId), 'REFUSED')
  })

  /**
   * A rejection whose text (or even name/code) resembles a runner outcome but carries no
   * structured termination proof. It must stay uncertain and keep the claim blocked: a
   * message is not evidence that a process tree stopped.
   */
  async function launchWithLookalike(
    run: DispatchLaunchRun,
    extra: { permissionGraceMs?: number } = {},
  ): Promise<{ orderId: string; claim: string; result: Awaited<ReturnType<typeof launchDispatchOrder>> }> {
    const selection = freshSelection()
    const claim = dispatchClaimIdentity(selection)
    const { orderId } = approved(selection)
    const result = await launchDispatchOrder({
      store,
      orderId,
      selection,
      command,
      containment: contained,
      agentVersion: '2.3.0',
      run,
      ...extra,
    })
    return { orderId, claim, result }
  }

  function assertUncertainAndBlocked(
    launched: { orderId: string; claim: string; result: Awaited<ReturnType<typeof launchDispatchOrder>> },
    detail: string,
  ): void {
    assert.equal(launched.result.outcome, 'UNCERTAIN', `${detail} must not be a resolved outcome`)
    assert.equal(launched.result.detail, detail)
    assert.equal(stateOf(launched.orderId), 'DISPATCHED-UNCERTAIN')
    assert.equal(receiptOf(launched.orderId), 'header-only', 'no guessed outcome is written')
    assert.equal(blockOf(launched.claim), `present:${launched.orderId}`, 'the claim stays blocked for resolution')
  }

  test('an abort-lookalike message without termination proof stays uncertain', async () => {
    const launched = await launchWithLookalike(async () => {
      throw new Error('transport operation was aborted by remote peer')
    })
    assertUncertainAndBlocked(launched, 'ambiguous-outcome')
  })

  test('an abort-lookalike after a permission block does not release the block', async () => {
    const launched = await launchWithLookalike(
      async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_lookalike_abort', sessionID: 'ses_x' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            reject(new Error('transport operation was aborted by remote peer'))
          })
        }),
      { permissionGraceMs: 10 },
    )
    assert.equal(launched.result.permission, 'wait')
    assertUncertainAndBlocked(launched, 'permission-wait-unconfirmed')
  })

  test('an abort name without termination proof is still not a resolved cancellation', async () => {
    const launched = await launchWithLookalike(async () => {
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
    })
    assertUncertainAndBlocked(launched, 'ambiguous-outcome')
  })

  test('an abort-lookalike after a permission block with an AbortError name stays uncertain', async () => {
    const launched = await launchWithLookalike(
      async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_lookalike_name', sessionID: 'ses_x' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }))
          })
        }),
      { permissionGraceMs: 10 },
    )
    assertUncertainAndBlocked(launched, 'permission-wait-unconfirmed')
  })

  test('an output-cap-lookalike message without termination proof stays uncertain', async () => {
    const launched = await launchWithLookalike(async () => {
      throw new Error('remote stdout maxBuffer length exceeded')
    })
    assertUncertainAndBlocked(launched, 'ambiguous-outcome')
  })

  test('an output-cap-lookalike message after a permission block does not release the block', async () => {
    const launched = await launchWithLookalike(
      async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_lookalike_cap_text', sessionID: 'ses_x' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            reject(new Error('remote stdout maxBuffer length exceeded'))
          })
        }),
      { permissionGraceMs: 10 },
    )
    assert.equal(launched.result.permission, 'wait')
    assertUncertainAndBlocked(launched, 'permission-wait-unconfirmed')
  })

  test('an output-cap code without termination proof does not bypass permission uncertainty', async () => {
    const launched = await launchWithLookalike(
      async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_lookalike_cap', sessionID: 'ses_x' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            // The code is recognized, but no teardown was established: this must not take
            // the output-cap branch ahead of the permission uncertainty.
            reject(
              Object.assign(new Error('remote stdout maxBuffer length exceeded'), {
                code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              }),
            )
          })
        }),
      { permissionGraceMs: 10 },
    )
    assert.equal(launched.result.permission, 'wait')
    assertUncertainAndBlocked(launched, 'permission-wait-unconfirmed')
  })

  test('an output-cap code without termination proof and without a permission block stays uncertain', async () => {
    const launched = await launchWithLookalike(async () => {
      throw Object.assign(new Error('remote stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      })
    })
    assertUncertainAndBlocked(launched, 'output-cap-unconfirmed')
  })

  test('a timeout-lookalike without termination proof stays uncertain', async () => {
    const launched = await launchWithLookalike(async () => {
      throw Object.assign(new Error('request timed out'), { killed: true })
    })
    assertUncertainAndBlocked(launched, 'ambiguous-outcome')
  })

  test('a timed-out message alone is not a timeout', async () => {
    const launched = await launchWithLookalike(async () => {
      throw new Error('request timed out')
    })
    assertUncertainAndBlocked(launched, 'ambiguous-outcome')
  })

  test('a timeout-lookalike after a permission block stays uncertain', async () => {
    const launched = await launchWithLookalike(
      async (request) =>
        new Promise((_resolve, reject) => {
          request.onOutput?.(
            'stdout',
            `${JSON.stringify({ type: 'permission.asked', data: { id: 'per_lookalike_timeout', sessionID: 'ses_x' } })}\n`,
          )
          request.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('request timed out'), { killed: true }))
          })
        }),
      { permissionGraceMs: 10 },
    )
    assertUncertainAndBlocked(launched, 'permission-wait-unconfirmed')
  })

  test('a wrapped lookalike cause is still not termination proof', async () => {
    const launched = await launchWithLookalike(async () => {
      throw new AnvilError(
        ErrorCode.Internal,
        'Failed to run opencode: transport operation was aborted by remote peer',
        {
          cause: new Error('transport operation was aborted by remote peer'),
        },
      )
    })
    assertUncertainAndBlocked(launched, 'ambiguous-outcome')
  })

  test('a wrapped output-cap lookalike cause is still not termination proof', async () => {
    const launched = await launchWithLookalike(async () => {
      throw new AnvilError(ErrorCode.Internal, 'Failed to run opencode: stdout maxBuffer length exceeded', {
        cause: Object.assign(new Error('stdout maxBuffer length exceeded'), {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        }),
      })
    })
    assertUncertainAndBlocked(launched, 'output-cap-unconfirmed')
  })

  test('a wrapped timeout lookalike cause is still not termination proof', async () => {
    const launched = await launchWithLookalike(async () => {
      throw new AnvilError(ErrorCode.Internal, 'Failed to run opencode: request timed out', {
        cause: Object.assign(new Error('request timed out'), { killed: true }),
      })
    })
    assertUncertainAndBlocked(launched, 'ambiguous-outcome')
  })
})
