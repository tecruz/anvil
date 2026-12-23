/**
 * The dispatch session: selections, order creation under the lock, and the approval queue.
 *
 * A real protected store and a real temporary worktree, with an in-memory terminal. No
 * HTTP server and no process.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { OfficeDispatchRefusal } from '@anvil/dashboard'
import { readClaims, writeClaims } from '@anvil/worktrees'
import { buildDispatchSelections } from '../src/office/dispatch-selections.ts'
import { createDispatchSession } from '../src/office/dispatch-session.ts'
import {
  type DispatchStore,
  dispatchClaimIdentity,
  dispatchInstructionDigest,
  listOrderIds,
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
let repoRoot: string
let store: DispatchStore
before(() => {
  // A main worktree is the only valid slot root, so the fixture is a real repository with
  // a matching origin rather than this test process's checkout (which may itself be a
  // linked worktree).
  repoRoot = temp('anvil-session-repo-')
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' })
  git('init', '--quiet', '--initial-branch=main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'Anvil review')
  git('remote', 'add', 'origin', 'https://github.com/tecruz/anvil.git')
  execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: repoRoot })
  worktree = join(temp('anvil-session-worktree-'), 'wt')
  execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'gh-42-fix', worktree], { cwd: repoRoot })
  writeClaims(repoRoot, {
    schemaVersion: 1,
    claims: [
      {
        key: 'gh-42',
        branch: 'gh-42-fix',
        baseBranch: 'main',
        baseRef: 'main',
        worktreePath: worktree,
        worktreeId: null,
        ticket: {
          provider: 'github',
          id: '42',
          key: 'gh-42',
          url: 'https://github.com/tecruz/anvil/issues/42',
        },
        state: 'active',
        createdAt: '2026-12-16T09:00:00.000Z',
      },
    ],
  })
  store = prepareDispatchStore(repoRoot, { ANVIL_ORDER_HOME: temp('anvil-session-store-') })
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
        configuredRoot: repoRoot,
        canonicalRoot: repoRoot,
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
      assert.equal('repositoryIdentity' in (listed.selections[0] ?? {}), false)
      assert.equal('ticketRepository' in (listed.selections[0] ?? {}), false)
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
      assert.equal(
        after.state === 'present' ? after.order.state : null,
        'REFUSED',
        'approval without a launch step is refused, never left approved',
      )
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
      // The prompt is waiting; a fresh snapshot replaces every selection id and must
      // interrupt the open prompt immediately, without an answer.
      await new Promise((resolve) => setImmediate(resolve))
      const refreshed = snapshot()
      refreshed.snapshotAt = '2026-12-16T10:00:01.000Z'
      session.update(refreshed)
      await session.close()
      assert.equal(launches, 0)
      assert.match(term.text(), /snapshot changed while you were reviewing/)
      const read = readOrder(store, orderId)
      assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
    } finally {
      await session.close()
    }
  })

  test('a shutdown while the approval waits for its lock still settles the pending order', async () => {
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
      const read = readOrder(store, orderId)
      assert.ok(read.state === 'present')

      // Hold the approval's global and claim locks, so it is provably waiting for them.
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let holding: () => void = () => {}
      const held = new Promise<void>((resolve) => {
        holding = resolve
      })
      const holder = withDispatchLock({ store, claimIdentity: read.order.claimIdentity }, async () => {
        holding()
        await gate
      })
      await held
      term.input.write(`${orderId}\n`)
      await new Promise((resolve) => setImmediate(resolve))

      // Shutdown aborts the review while it waits; it is rechecked inside the lock.
      const closing = session.close()
      release()
      await closing
      await holder
      assert.equal(launches, 0)
      const after = readOrder(store, orderId)
      assert.equal(after.state === 'present' ? after.order.state : null, 'CANCELLED')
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
      assert.equal(after.state === 'present' ? after.order.state : null, 'REFUSED', term.text())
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
    let launched = 0
    const session = createDispatchSession({
      store,
      sessionId: 's',
      input: term.input,
      output: term.output,
      launch: (input) =>
        new Promise((_resolve, reject) => {
          launched += 1
          // In flight when shutdown arrives: it cannot start a child, and the rejection
          // must still settle the already-approved order.
          input.signal.addEventListener('abort', () => reject(new Error('shutdown before launch')), {
            once: true,
          })
        }),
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
      term.input.write(`${orderId}\n`)
      // Wait for the approval to be committed, so the shutdown is provably after it.
      const deadline = Date.now() + 10_000
      while (!term.text().includes('Approved. The order is now LAUNCH-APPROVED.')) {
        if (Date.now() >= deadline) assert.fail(`the approval never committed: ${term.text()}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await session.close()
      assert.equal(launched, 1)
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
          'CANCELLED',
          'shutdown approves and launches nothing, and leaves no pending order',
        )
      }
    } finally {
      term.input.end()
      await session.close()
    }
  })

  test('a queued cancellation of a vanished order is reported, not silently skipped', async () => {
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
      const second = await create()
      await new Promise((resolve) => setImmediate(resolve))
      // The queued order's record disappears before shutdown drains the queue.
      rmSync(join(store.orders, second), { recursive: true, force: true })
      await session.close()
      assert.match(term.text(), new RegExp(`Dispatch cleanup failed for ${second}: the order is missing`))
      const read = readOrder(store, first)
      assert.equal(read.state === 'present' ? read.order.state : null, 'CANCELLED')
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

  test('a claim, ticket, agent or origin mutated after preview creates no order and no prompt', async () => {
    const originalOrigin = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim()
    const original = readClaims(repoRoot)
    const mutations: Array<{ name: string; mutate: () => void; restore?: () => void; reason: RegExp }> = [
      {
        name: 'branch',
        mutate: () => {
          const registry = readClaims(repoRoot)
          const claim = registry.claims[0]
          assert.ok(claim !== undefined)
          claim.branch = 'switched-elsewhere'
          writeClaims(repoRoot, registry)
        },
        reason: /branch/,
      },
      {
        name: 'ticket URL repository',
        mutate: () => {
          const registry = readClaims(repoRoot)
          const claim = registry.claims[0]
          assert.ok(claim !== undefined)
          claim.ticket = { ...claim.ticket, url: 'https://github.com/evil/anvil/issues/42' }
          writeClaims(repoRoot, registry)
        },
        reason: /ticket repository/,
      },
      {
        name: 'live agent pid',
        mutate: () => {
          const registry = readClaims(repoRoot)
          const claim = registry.claims[0]
          assert.ok(claim !== undefined)
          claim.agent = { runner: 'opencode', pid: process.pid }
          writeClaims(repoRoot, registry)
        },
        reason: /agent is still running/,
      },
      {
        name: 'pending launch',
        mutate: () => {
          const registry = readClaims(repoRoot)
          const claim = registry.claims[0]
          assert.ok(claim !== undefined)
          claim.agent = { runner: 'opencode', launchPending: true }
          writeClaims(repoRoot, registry)
        },
        reason: /launch is pending/,
      },
      {
        name: 'origin',
        mutate: () => {
          execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/evil/anvil.git'], {
            cwd: repoRoot,
          })
        },
        restore: () => {
          execFileSync('git', ['remote', 'set-url', 'origin', originalOrigin], { cwd: repoRoot })
        },
        reason: /identity/,
      },
    ]

    for (const mutation of mutations) {
      const term = terminal()
      const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
      try {
        session.update(snapshot())
        const wiring = session.wiring
        assert.ok(wiring !== null)
        const id = [...buildDispatchSelections(snapshot()).selections.keys()][0]
        assert.ok(id !== undefined)
        const selection = wiring.resolveSelection(id)
        assert.ok(selection !== null)
        const before = listOrderIds(store).length
        mutation.mutate()
        await assert.rejects(
          wiring.createPendingOrder({
            selection,
            instruction: INSTRUCTION,
            instructionDigest: dispatchInstructionDigest(INSTRUCTION),
            sessionId: 's',
          }),
          (error: unknown) => {
            // The page-safe message is generic; the CLI-side diagnostic keeps the reason.
            assert.ok(error instanceof OfficeDispatchRefusal)
            assert.match(error.diagnostic ?? '', mutation.reason)
            return true
          },
          mutation.name,
        )
        assert.equal(listOrderIds(store).length, before, `${mutation.name}: no order may be created`)
        assert.doesNotMatch(term.text(), /Type the order id/, `${mutation.name}: no prompt may appear`)
      } finally {
        mutation.restore?.()
        if (mutation.name !== 'origin') writeClaims(repoRoot, original)
        term.input.end()
        await session.close()
      }
    }
  })

  test('the review states whether this host can launch, with the specific reason', async () => {
    const views: Array<{ availability: { available: boolean; code: string; reason: string | null } }> = [
      { availability: { available: false, code: 'bubblewrap-unavailable', reason: 'bubblewrap is not installed.' } },
      { availability: { available: true, code: 'available', reason: null } },
    ]
    for (const view of views) {
      const term = terminal()
      const session = createDispatchSession({
        store,
        sessionId: 's',
        input: term.input,
        output: term.output,
        launch: async () => ({ outcome: 'REFUSED', detail: 'test' }),
        launchAvailability: view.availability,
      })
      try {
        session.update(snapshot())
        const wiring = session.wiring
        assert.ok(wiring !== null)
        const selection = wiring.resolveSelection(
          [...buildDispatchSelections(snapshot()).selections.keys()][0] as string,
        )
        assert.ok(selection !== null)
        await wiring.createPendingOrder({
          selection,
          instruction: INSTRUCTION,
          instructionDigest: dispatchInstructionDigest(INSTRUCTION),
          sessionId: 's',
        })
        await new Promise((resolve) => setImmediate(resolve))
        if (view.availability.available) {
          assert.match(term.text(), /Approval authorizes a launch/)
          assert.doesNotMatch(term.text(), /cannot launch/)
        } else {
          assert.match(term.text(), /cannot launch the agent/)
          assert.match(term.text(), /bubblewrap-unavailable/)
          assert.match(term.text(), /bubblewrap is not installed/)
        }
        term.input.write('wrong\n')
      } finally {
        await session.close()
      }
    }
  })

  test('close is idempotent and awaited by every caller', async () => {
    const term = terminal()
    const session = createDispatchSession({ store, sessionId: 's', input: term.input, output: term.output })
    session.update(snapshot())
    await Promise.all([session.close(), session.close()])
    await session.close()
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

      rmSync(worktree, { recursive: true, force: true })
      mkdirSync(worktree)
      assert.equal(wiring.resolveSelection(id), null)
      // And it stays dropped.
      assert.equal(wiring.resolveSelection(id), null)
    } finally {
      await session.close()
    }
  })
})
