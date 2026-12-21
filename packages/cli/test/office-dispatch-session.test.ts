/**
 * The dispatch session: selections, order creation under the lock, and the approval queue.
 *
 * A real protected store and a real temporary worktree, with an in-memory terminal. No
 * HTTP server and no process.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { buildDispatchSelections } from '../src/office/dispatch-selections.ts'
import { createDispatchSession } from '../src/office/dispatch-session.ts'
import {
  type DispatchStore,
  dispatchClaimIdentity,
  dispatchInstructionDigest,
  prepareDispatchStore,
  readOrder,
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

let worktree: string
let store: DispatchStore
before(() => {
  worktree = join(temp('anvil-session-worktree-'), 'wt')
  mkdirSync(worktree)
  store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-session-store-') })
})

function snapshot(): OfficeSnapshot {
  const at = '2026-12-16T10:00:00.000Z'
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
                  key: 'gh-42',
                  branch: 'gh-42-fix',
                  worktree,
                  present: true,
                  worktreeMembership: 'verified',
                  ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'tecruz/anvil' },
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

function terminal(isTTY = true): { input: PassThrough & { isTTY?: boolean }; output: Writable; text: () => string } {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean }
  input.isTTY = isTTY
  let written = ''
  const output = new Writable({
    write(chunk, _encoding, callback) {
      written += String(chunk)
      callback()
    },
  })
  return { input, output, text: () => written }
}

const INSTRUCTION = 'Fix the failing test.'

describe('the dispatch session', () => {
  test('without a terminal there is no session at all', async () => {
    const term = terminal(false)
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    assert.equal(session.wiring, null)
    assert.equal(session.reason, 'dispatch needs an interactive terminal')
    await session.close()
  })

  test('a selection resolves only while its worktree is the same instance', async () => {
    const term = terminal()
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selections = [...buildDispatchSelections(snapshot()).selections.keys()]
      const id = selections[0]
      assert.ok(id !== undefined)
      const resolved = wiring.resolveSelection(id)
      assert.equal(resolved?.claimKey, 'gh-42')
      // The page never sees the instance identity.
      assert.equal('rootIdentity' in (resolved ?? {}), false)
      assert.equal(wiring.resolveSelection('sel-unknown'), null)
    } finally {
      await session.close()
    }
  })

  test('the page is offered only labeled selections, never the worktree identity', async () => {
    const term = terminal()
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const listed = wiring.listSelections?.()
      assert.ok(listed !== undefined, 'the session offers its selections to the page')
      assert.equal(listed.selections.length, 1)
      assert.equal(listed.selections[0]?.claimKey, 'gh-42')
      assert.equal(listed.selections[0]?.ticket?.key, 'gh-42')
      assert.equal('rootIdentity' in (listed.selections[0] ?? {}), false, 'the instance identity stays in the CLI')
      // Nothing was refused in this snapshot.
      assert.deepEqual(listed.refused, [])
    } finally {
      await session.close()
    }
  })

  test('creating an order takes the lock, stores a PENDING order and queues its approval', async () => {
    const term = terminal()
    const session = createDispatchSession({
      store,
      sessionId: 'session-secret',
      input: term.input,
      output: term.output,
    })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      // The operator types the order id once the prompt is printed. It is not known yet,
      // so the terminal answers from the store: feed the line after creation.
      const created = await wiring.createPendingOrder({
        selection,
        instruction: INSTRUCTION,
        instructionDigest: dispatchInstructionDigest(INSTRUCTION),
        sessionId: 'session-secret',
      })
      assert.match(created.orderId, /^[0-9a-f]{32}$/)
      const read = readOrder(store, created.orderId)
      assert.equal(read.state === 'present' ? read.order.state : null, 'PENDING')

      // The prompt is pending on the terminal; answer with the order id and let the queue run.
      term.input.write(`${created.orderId}\n`)
      await session.close()
      const after = readOrder(store, created.orderId)
      assert.equal(after.state === 'present' ? after.order.state : null, 'LAUNCH-APPROVED')
    } finally {
      await session.close()
    }
  })

  test('a refresh during review cancels the order and launches nothing', async () => {
    const term = terminal()
    let launches = 0
    const session = createDispatchSession({
      store,
      sessionId: 's',
      input: term.input,
      output: term.output,
      launch: async () => {
        launches += 1
        return { outcome: 'COMPLETED', detail: 'exit-code:0' }
      },
    })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const { orderId } = await wiring.createPendingOrder({
        selection,
        instruction: INSTRUCTION,
        instructionDigest: dispatchInstructionDigest(INSTRUCTION),
        sessionId: 's',
      })
      // The prompt is waiting; a fresh snapshot replaces every selection id.
      await new Promise((resolve) => setImmediate(resolve))
      const refreshed = snapshot()
      refreshed.snapshotAt = '2026-12-16T10:00:01.000Z'
      session.update(refreshed)
      term.input.write(`${orderId}\n`)
      await session.close()
      assert.equal(launches, 0)
      assert.match(term.text(), /snapshot changed while you were reviewing/)
      const read = readOrder(store, orderId)
      assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
    } finally {
      await session.close()
    }
  })

  test('an approved order is launched once, with the selection it was approved for', async () => {
    const term = terminal()
    const launches: Array<{ orderId: string; selection: string }> = []
    let reachedLaunch: () => void = () => {}
    const launched = new Promise<void>((resolve) => {
      reachedLaunch = resolve
    })
    const session = createDispatchSession({
      store,
      sessionId: 's',
      input: term.input,
      output: term.output,
      launch: async (input) => {
        launches.push({ orderId: input.orderId, selection: input.selection.id })
        reachedLaunch()
        return { outcome: 'COMPLETED', detail: 'exit-code:0' }
      },
    })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const { orderId } = await wiring.createPendingOrder({
        selection,
        instruction: INSTRUCTION,
        instructionDigest: dispatchInstructionDigest(INSTRUCTION),
        sessionId: 's',
      })
      term.input.write(`${orderId}\n`)
      await launched
      await session.close()
      assert.deepEqual(launches, [{ orderId, selection: selection.id }])
      assert.match(term.text(), new RegExp(`Dispatch ${orderId}: COMPLETED \\(exit-code:0\\)`))
    } finally {
      await session.close()
    }
  })

  test('a refused approval launches nothing', async () => {
    const term = terminal()
    let launched = 0
    const session = createDispatchSession({
      store,
      sessionId: 's',
      input: term.input,
      output: term.output,
      launch: async () => {
        launched += 1
        return { outcome: 'COMPLETED', detail: 'exit-code:0' }
      },
    })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      await wiring.createPendingOrder({
        selection,
        instruction: INSTRUCTION,
        instructionDigest: dispatchInstructionDigest(INSTRUCTION),
        sessionId: 's',
      })
      term.input.write('not-the-order-id\n')
      await session.close()
      assert.equal(launched, 0)
    } finally {
      await session.close()
    }
  })

  test('a launch that throws ends the approved order instead of leaving it approved', async () => {
    const term = terminal()
    let reachedLaunch: () => void = () => {}
    const launched = new Promise<void>((resolve) => {
      reachedLaunch = resolve
    })
    const session = createDispatchSession({
      store,
      sessionId: 's',
      input: term.input,
      output: term.output,
      launch: async () => {
        reachedLaunch()
        throw new Error('Timed out waiting for the dispatch lock')
      },
    })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const { orderId } = await wiring.createPendingOrder({
        selection,
        instruction: INSTRUCTION,
        instructionDigest: dispatchInstructionDigest(INSTRUCTION),
        sessionId: 's',
      })
      term.input.write(`${orderId}\n`)
      await launched
      await session.close()
      const after = readOrder(store, orderId)
      assert.equal(after.state === 'present' ? after.order.state : null, 'REFUSED')
    } finally {
      await session.close()
    }
  })

  test('closing the session aborts a launch that is still running', async () => {
    const term = terminal()
    let aborted = false
    let isCurrent = () => false
    let reachedLaunch: () => void = () => {}
    const launched = new Promise<void>((resolve) => {
      reachedLaunch = resolve
    })
    const session = createDispatchSession({
      store,
      sessionId: 's',
      input: term.input,
      output: term.output,
      launch: (input) =>
        new Promise((resolve) => {
          isCurrent = input.isCurrent
          reachedLaunch()
          input.signal.addEventListener('abort', () => {
            aborted = true
            resolve({ outcome: 'CANCELLED-RUNNING', detail: 'cancelled-after-teardown' })
          })
        }),
    })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const { orderId } = await wiring.createPendingOrder({
        selection,
        instruction: INSTRUCTION,
        instructionDigest: dispatchInstructionDigest(INSTRUCTION),
        sessionId: 's',
      })
      term.input.write(`${orderId}\n`)
      // Wait until the launch is actually running, then shut down.
      await launched
      assert.equal(isCurrent(), true)
      session.update(snapshot())
      assert.equal(isCurrent(), false)
      await session.close()
      assert.equal(aborted, true)
    } finally {
      await session.close()
    }
  })

  test('shutdown after a typed approval ends the order, not approved forever', async () => {
    const term = terminal()
    let launches = 0
    const session = createDispatchSession({
      store,
      sessionId: 's',
      input: term.input,
      output: term.output,
      launch: async () => {
        launches += 1
        return { outcome: 'COMPLETED', detail: 'fake' }
      },
    })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const instruction = 'Fix the failing test.'
      const { orderId } = await wiring.createPendingOrder({
        selection,
        instruction,
        instructionDigest: dispatchInstructionDigest(instruction),
        sessionId: 's',
      })
      await new Promise((resolve) => setImmediate(resolve))
      // The answer and the shutdown race: the approval may be typed, but the session is
      // closed before it can launch. The order must not stay LAUNCH-APPROVED.
      term.input.write(`${orderId}\n`)
      await session.close()
      assert.equal(launches, 0)
      const read = readOrder(store, orderId)
      assert.equal(read.state === 'present' ? read.order.state : null, 'REFUSED')
    } finally {
      term.input.end()
      await session.close()
    }
  })

  test('closing the session cancels an unanswered approval and skips the queue behind it', async () => {
    const term = terminal()
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const instruction = 'Fix the failing test.'
      const create = async (): Promise<string> =>
        (
          await wiring.createPendingOrder({
            selection,
            instruction,
            instructionDigest: dispatchInstructionDigest(instruction),
            sessionId: 's',
          })
        ).orderId
      const first = await create()
      // The second order queues behind the first prompt.
      const second = await create()
      // Let the queue start reading the terminal, then shut down without a keystroke.
      await new Promise((resolve) => setImmediate(resolve))
      const settled = await Promise.race([
        session.close().then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
      ])
      assert.equal(settled, true, 'close must not wait for an answer')
      for (const orderId of [first, second]) {
        const read = readOrder(store, orderId)
        assert.equal(
          read.state === 'present' ? read.order.state : null,
          'PENDING',
          'shutdown approves and launches nothing',
        )
      }
    } finally {
      term.input.end()
      await session.close()
    }
  })

  test('a queued approval whose review was replaced is cancelled without a prompt', async () => {
    const term = terminal()
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const create = async (): Promise<string> =>
        (
          await wiring.createPendingOrder({
            selection,
            instruction: INSTRUCTION,
            instructionDigest: dispatchInstructionDigest(INSTRUCTION),
            sessionId: 's',
          })
        ).orderId
      const first = await create()
      const second = await create()
      await new Promise((resolve) => setImmediate(resolve))
      // A refresh replaces the whole selection set while the first prompt waits.
      const refreshed = snapshot()
      refreshed.snapshotAt = '2026-12-16T10:00:01.000Z'
      session.update(refreshed)
      // Answering the first prompt finds the review stale; the queued second order must
      // then be cancelled silently rather than shown as another terminal prompt.
      term.input.write(`${first}\n`)
      const deadline = Date.now() + 5_000
      for (;;) {
        const read = readOrder(store, second)
        if (read.state === 'present' && read.order.state === 'CANCELLED') break
        if (Date.now() > deadline) assert.fail(`the stale queued order was not cancelled: ${JSON.stringify(read)}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.doesNotMatch(term.text(), new RegExp(`Type the order id \\(${second}\\)`))
    } finally {
      term.input.end()
      await session.close()
    }
  })

  test('an order is not created from a selection a refresh replaced while it waited for the lock', async () => {
    const term = terminal()
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    let release: () => void = () => {}
    let lock: Promise<void> | undefined
    let lockSettled: Promise<void> | undefined
    let creating: Promise<unknown> | undefined
    let creatingSettled: Promise<unknown> | undefined
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const selection = wiring.resolveSelection([...buildDispatchSelections(snapshot()).selections.keys()][0] as string)
      assert.ok(selection !== null)
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let holding: () => void = () => {}
      const held = new Promise<void>((resolve) => {
        holding = resolve
      })
      lock = withDispatchLock({ store, claimIdentity: dispatchClaimIdentity(selection) }, async () => {
        holding()
        await gate
      })
      lockSettled = lock.then(
        () => undefined,
        () => undefined,
      )
      const lockAttempt = lock
      assert.ok(lockAttempt !== undefined)
      // If the lock rejects before entering its callback, fail now instead of hanging on `held`.
      await Promise.race([held, lockAttempt])
      creating = wiring.createPendingOrder({
        selection,
        instruction: INSTRUCTION,
        instructionDigest: dispatchInstructionDigest(INSTRUCTION),
        sessionId: 's',
      })
      // Observe a rejection even if an intervening assertion fails before awaiting it.
      creatingSettled = creating.then(
        () => undefined,
        () => undefined,
      )
      const refreshed = snapshot()
      refreshed.snapshotAt = '2026-12-16T10:00:01.000Z'
      session.update(refreshed)
      release()
      await assert.rejects(creating, /no longer available/)
      await lock
    } finally {
      // Always release the gate and settle the lock and creation attempts: an intervening
      // failure must not leave an in-process lock contender behind.
      release()
      await Promise.allSettled([lock, lockSettled, creating, creatingSettled])
      term.input.end()
      await session.close()
    }
  })

  test('a worktree recreated under the same path drops the selection', async () => {
    const term = terminal()
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    try {
      session.update(snapshot())
      const wiring = session.wiring
      assert.ok(wiring !== null)
      const id = [...buildDispatchSelections(snapshot()).selections.keys()][0]
      assert.ok(id !== undefined)
      assert.ok(wiring.resolveSelection(id) !== null)

      rmdirSync(worktree)
      mkdirSync(worktree)
      assert.equal(wiring.resolveSelection(id), null)
      // And it stays dropped.
      assert.equal(wiring.resolveSelection(id), null)
    } finally {
      await session.close()
    }
  })
})
