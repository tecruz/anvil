/**
 * Failure-path regressions for the managed dispatch child fixtures.
 *
 * Each test uses a real Node child and short coordination deadlines, so the bug (a leaked
 * holder, a stranded lock, a watchdog reported as success) reproduces without needing
 * Windows ACL verification to be slow.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { buildDispatchSelections } from '../src/office/dispatch-selections.ts'
import { createOrder, prepareDispatchStore, transitionOrder, withDispatchLock } from '../src/office/dispatch-store.ts'
import {
  describeDispatchChild,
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

function snapshot(worktree: string): OfficeSnapshot {
  const key = 'gh-holder'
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
                  ticketRef: { provider: 'github', id: '42', key, repository: 'tecruz/anvil' },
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

describe('managed dispatch child fixtures', () => {
  test('a readiness timeout is bounded and stops the holder', async () => {
    const dir = temp('anvil-helper-timeout-')
    const marker = join(dir, 'never-written')
    const script = join(dir, 'stays-alive.mjs')
    writeFileSync(script, 'setInterval(() => {}, 250)\n')
    const children: ManagedDispatchChild[] = []
    const startedAt = Date.now()
    await assert.rejects(
      withDispatchChildren(children, async () => {
        const holder = startDispatchChild({
          file: process.execPath,
          args: [script],
          env: process.env,
          role: 'stubborn holder',
        })
        children.push(holder)
        await waitForMarker({ path: marker, child: holder, timeoutMs: 150, pollMs: 5 })
      }),
      /timed out after 150ms waiting for stubborn holder/,
    )
    assert.ok(
      Date.now() - startedAt < 10_000,
      'the marker deadline is short; cleanup does not wait for the outer test timeout',
    )
    const result = children[0]?.settled()
    assert.ok(result !== null && result !== undefined, 'cleanup awaited the child close event')
    assert.ok(result.signal !== null || result.code !== null, 'the fixture process actually terminated')
  })

  test('an early child failure is reported immediately with its status and stderr', async () => {
    const dir = temp('anvil-helper-failure-')
    const marker = join(dir, 'never-written')
    const script = join(dir, 'fails-early.mjs')
    writeFileSync(script, "process.stderr.write('distinctive early failure\\n'); process.exitCode = 7\n")
    const children: ManagedDispatchChild[] = []
    const startedAt = Date.now()
    await withDispatchChildren(children, async () => {
      const child = startDispatchChild({
        file: process.execPath,
        args: [script],
        env: process.env,
        role: 'failing child',
      })
      children.push(child)
      await assert.rejects(waitForMarker({ path: marker, child, timeoutMs: 30_000, pollMs: 5 }), (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /failing child ended/)
        assert.match(error.message, /code=7/)
        assert.match(error.message, /distinctive early failure/)
        assert.doesNotMatch(error.message, /timed out/)
        return true
      })
      assert.ok(Date.now() - startedAt < 10_000, 'the exit is detected without waiting for the deadline')
      // `closed` settles normally: an early exit never leaves a temporarily unhandled rejection.
      const result = await child.closed
      assert.equal(result.code, 7)
      assert.equal(result.stderr.trim(), 'distinctive early failure')
    })
  })

  test('a failed competitor cannot strand a lock holder', async () => {
    const orderHome = temp('anvil-helper-lock-orders-')
    const store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: orderHome })
    const claimIdentity = 'a'.repeat(64)
    const dir = temp('anvil-helper-lock-')
    const ready = join(dir, 'ready')
    const storeUrl = new URL('../src/office/dispatch-store.ts', import.meta.url).href
    const holderScript = join(dir, 'holder.mjs')
    writeFileSync(
      holderScript,
      `
import { writeFileSync } from 'node:fs'
import { prepareDispatchStore, withDispatchLock } from ${JSON.stringify(storeUrl)}
const store = prepareDispatchStore(process.env.REPO_ROOT, { ANVIL_ORDER_HOME: process.env.ORDER_HOME })
await withDispatchLock({ store, claimIdentity: process.env.CLAIM }, async () => {
  writeFileSync(process.env.READY, 'ready')
  await new Promise(() => {
    setInterval(() => {}, 250)
  })
})
`,
    )
    const competitorScript = join(dir, 'competitor.mjs')
    writeFileSync(
      competitorScript,
      "process.stderr.write('competitor failed before signalling the holder\\n'); process.exitCode = 3\n",
    )
    const children: ManagedDispatchChild[] = []
    let holderChild: ManagedDispatchChild | undefined
    try {
      await assert.rejects(
        withDispatchChildren(children, async () => {
          const holder = startDispatchChild({
            file: process.execPath,
            args: [holderScript],
            env: {
              ...process.env,
              REPO_ROOT: process.cwd(),
              ORDER_HOME: orderHome,
              CLAIM: claimIdentity,
              READY: ready,
            },
            role: 'dispatch lock holder',
          })
          holderChild = holder
          children.push(holder)
          await waitForMarker({ path: ready, child: holder, timeoutMs: 120_000 })
          const competitor = startDispatchChild({
            file: process.execPath,
            args: [competitorScript],
            env: process.env,
            role: 'dispatch competitor',
          })
          children.push(competitor)
          // The competitor's failure rejects this body; `withDispatchChildren` must then stop
          // the still-running holder before the rejection reaches the caller.
          await Promise.all([holder.succeededWithin(120_000), competitor.succeededWithin(120_000)])
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /dispatch competitor ended/)
          assert.match(error.message, /code=3/)
          assert.match(error.message, /competitor failed before signalling the holder/)
          return true
        },
      )
      assert.ok(holderChild !== undefined, 'the holder was started')
      const holderResult = holderChild.settled()
      assert.ok(holderResult !== null, 'cleanup awaited the holder close event')
      assert.ok(holderResult.signal !== null || holderResult.code !== null, 'the holder process actually terminated')
      // The holder was terminated and awaited, so its lock records are now reapable. A forced
      // termination may leave a stale ticket directory; reacquisition is what matters.
      let acquired = false
      await withDispatchLock({ store, claimIdentity, timeoutMs: 2_000, pollMs: 20 }, async () => {
        acquired = true
      })
      assert.equal(acquired, true)
    } finally {
      // Fallback cleanup: a future regression must not leave the persistent holder running.
      await holderChild?.stop()
    }
  })

  test('a holder watchdog cannot masquerade as success', async () => {
    const worktree = join(temp('anvil-helper-worktree-'), 'wt')
    mkdirSync(worktree)
    const snap = snapshot(worktree)
    const selection = [...buildDispatchSelections(snap).selections.values()][0]
    assert.ok(selection)
    const store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-helper-orders-') })
    const order = createOrder({ store, target: selection, instruction: 'Fixture only.' })
    transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })

    const dir = temp('anvil-helper-watchdog-')
    const snapshotPath = join(dir, 'snapshot.json')
    const holding = join(dir, 'holding')
    const script = join(dir, 'holder.mjs')
    writeFileSync(snapshotPath, JSON.stringify(snap))
    writeFileSync(
      script,
      dispatchHolderScript({
        launchUrl: new URL('../src/office/dispatch-launch.ts', import.meta.url).href,
        selectionsUrl: new URL('../src/office/dispatch-selections.ts', import.meta.url).href,
        storeUrl: new URL('../src/office/dispatch-store.ts', import.meta.url).href,
      }),
    )
    const children: ManagedDispatchChild[] = []
    await withDispatchChildren(children, async () => {
      const holder = startDispatchChild({
        file: process.execPath,
        args: [script],
        env: {
          ...process.env,
          SNAPSHOT_PATH: snapshotPath,
          SLOT_NAME: 'anvil',
          ORDER_ID: order.orderId,
          ORDER_HOME: dirname(store.root),
          REPO_ROOT: process.cwd(),
          HOLDING: holding,
          HOLD_UNTIL: join(dir, 'never-started'),
          HOLD_TIMEOUT_MS: '500',
        },
        role: 'watchdog holder',
      })
      children.push(holder)
      await waitForMarker({ path: holding, child: holder, timeoutMs: 120_000 })
      const result = await holder.closedWithin(120_000)
      // launchDispatchOrder classifies the unclassified injected error as UNCERTAIN; the
      // holder must still fail because the competitor marker was never observed.
      assert.equal(result.code, 1, describeDispatchChild(holder.role, result))
      assert.match(result.stderr, /the competing launch never signalled/)
      assert.match(result.stderr, /outcome=UNCERTAIN/)
      assert.match(result.stderr, /competitorObserved=false/)
    })
  })
})
