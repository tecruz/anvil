/**
 * A release must not remove a claim worktree a dispatch may still be using.
 *
 * A real repository, a real linked worktree and a real protected order store; the CLI
 * runs as a separate process, exactly as an operator's `anvil release` would. No agent is
 * started: the durable block is the state a launch leaves behind.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { writeClaims } from '@anvil/worktrees'
import { buildDispatchSelections } from '../src/office/dispatch-selections.ts'
import {
  createDispatchBlock,
  createOrder,
  dispatchClaimIdentity,
  prepareDispatchStore,
  readOrder,
  recordDispatchResolution,
  releaseDispatchBlock,
  transitionOrder,
  withDispatchLock,
} from '../src/office/dispatch-store.ts'
import {
  describeDispatchChild,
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

describe('release versus an Office dispatch', () => {
  test('a claim with an unresolved dispatch block is kept, and released after resolution', {
    timeout: 120_000,
  }, async () => {
    const base = temp('anvil-release-dispatch-')
    const repo = join(base, 'app')
    const worktree = join(base, 'claim')
    const env = { ...process.env, ANVIL_ORDER_HOME: join(base, 'orders'), ANVIL_CONFIG_HOME: join(base, 'config') }
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', env }).trim()
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, ...args, '--json'], { cwd: repo, encoding: 'utf8', env, timeout: 60_000 })

    execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo], { env })
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Anvil review')
    execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: repo, env })
    execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'fixture', worktree], { cwd: repo, env })

    const key = 'gh-42'
    const ticket = { provider: 'github', id: '42', key }
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key,
          branch: 'fixture',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: git('rev-parse', 'HEAD'),
          ticket,
          state: 'active',
          createdAt: new Date().toISOString(),
        },
      ],
    })

    const store = prepareDispatchStore(repo, env)
    const at = '2026-12-17T10:00:00.000Z'
    const selection = [
      ...buildDispatchSelections({
        schemaVersion: 1,
        snapshotAt: at,
        slots: [
          {
            name: 'anvil',
            status: 'validated',
            configuredRoot: repo,
            canonicalRoot: repo,
            reason: null,
            youthAcademy: false,
            identity: { owner: 'tecruz', repo: 'anvil', source: 'configured' },
            sources: {
              doctor: { status: 'ok', data: {}, error: null, argv: [], cwd: repo, snapshotAt: at },
              plan: { status: 'ok', data: {}, error: null, argv: [], cwd: repo, snapshotAt: at },
              crewStatus: {
                status: 'ok',
                data: {
                  crew: [
                    {
                      key,
                      branch: 'fixture',
                      worktree,
                      present: true,
                      worktreeMembership: 'verified',
                      state: 'active',
                      agentPid: null,
                      agentAlive: null,
                      ticketRef: { ...ticket, repository: 'tecruz/anvil' },
                    },
                  ],
                },
                error: null,
                argv: [],
                cwd: repo,
                snapshotAt: at,
              },
            },
          },
        ],
        themeId: null,
        notices: [],
      }).selections.values(),
    ][0]
    assert.ok(selection !== undefined, 'the fixture claim must be selectable')
    const order = createOrder({ store, target: selection, instruction: 'Fix the failing test.' })
    transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    transitionOrder({ store, orderId: order.orderId, to: 'DISPATCHED-UNCERTAIN' })
    assert.equal(
      createDispatchBlock({ store, claimIdentity: dispatchClaimIdentity(selection), orderId: order.orderId }),
      'created',
    )

    // The child may still be running: a release must refuse and leave the worktree.
    const refused = run('release', key)
    assert.notEqual(refused.status, 0, refused.stdout + refused.stderr)
    const envelope = JSON.parse(refused.stdout) as { ok: boolean; error?: { message?: string } }
    assert.equal(envelope.ok, false)
    assert.match(envelope.error?.message ?? '', new RegExp(order.orderId))
    assert.equal(existsSync(worktree), true, 'the worktree survives a refused release')

    // A damaged order record behind the block is a refusal too: it may name a running
    // child, and skipping it would release the worktree anyway.
    const orderPath = join(store.orders, order.orderId, 'order.json')
    const saved = readFileSync(orderPath)
    writeFileSync(orderPath, '{not json')
    const unreadable = run('release', key)
    assert.notEqual(unreadable.status, 0, unreadable.stdout + unreadable.stderr)
    assert.match(unreadable.stdout, /dispatch block cannot be read/)
    assert.equal(existsSync(worktree), true)
    writeFileSync(orderPath, saved)

    // What `anvil dispatch resolve` records: the operator inspected it and the block ends.
    recordDispatchResolution({ store, orderId: order.orderId, child: { pid: null, alive: null }, note: 'inspected' })
    assert.equal(
      releaseDispatchBlock({
        store,
        claimIdentity: dispatchClaimIdentity(selection),
        orderId: order.orderId,
      }),
      'released',
    )
    const released = run('release', key)
    assert.equal(released.status, 0, released.stdout + released.stderr)
    assert.equal(existsSync(worktree), false, 'a resolved claim can be released')
    const read = readOrder(store, order.orderId)
    assert.equal(read.state === 'present' ? read.order.state : read.state, 'DISPATCHED-UNCERTAIN')
  })

  test('an order store that cannot be inspected refuses the release', () => {
    // existsSync would be false for this path too, which is exactly why the guard never
    // treats an unreadable store as an absent one it may skip.
    const base = temp('anvil-release-unreadable-')
    const repo = join(base, 'app')
    const env = { ...process.env, ANVIL_ORDER_HOME: join(base, 'orders'), ANVIL_CONFIG_HOME: join(base, 'config') }
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo], { env })
    // A fresh environment may have no global identity (Linux CI), so set it here.
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'], { env })
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Anvil review'], { env })
    execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: repo, env })
    mkdirSync(join(base, 'orders'), { recursive: true })
    // The store's v1 directory is a plain file: it cannot be inspected.
    writeFileSync(join(base, 'orders', 'v1'), 'not a directory')
    const result = spawnSync(process.execPath, [CLI, 'release', 'gh-42', '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env,
      timeout: 60_000,
    })
    assert.notEqual(result.status, 0, result.stdout + result.stderr)
    // The store path is a file, so preparing the shared lock refuses it: a release never
    // treats an unreadable store as permission to skip coordination.
    assert.match(result.stdout, /not a directory/)
  })

  test('a release holds the dispatch lock through its destructive step, even on first use', {
    timeout: 180_000,
  }, async (t) => {
    // The regression: with no order store yet, release used to skip the lock entirely, so
    // a dispatch could create the store and start between release's check and removal.
    const base = temp('anvil-release-first-use-')
    const repo = join(base, 'app')
    const worktree = join(base, 'claim')
    const orderHome = join(base, 'orders')
    const env = { ...process.env, ANVIL_ORDER_HOME: orderHome, ANVIL_CONFIG_HOME: join(base, 'config') }
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo], { env })
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'], { env })
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Anvil review'], { env })
    execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: repo, env })
    execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'fixture', worktree], { cwd: repo, env })
    const key = 'gh-7'
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key,
          branch: 'fixture',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', env }).trim(),
          ticket: { provider: 'github', id: '7', key },
          state: 'active',
          createdAt: new Date().toISOString(),
        },
      ],
    })
    assert.equal(existsSync(orderHome), false, 'the store starts absent')

    const entered = join(base, 'entered')
    const finish = join(base, 'finish')
    const script = join(base, 'release-hold.mjs')
    writeFileSync(
      script,
      `
import { existsSync, writeFileSync } from 'node:fs'
import { releaseWithDispatchGuard } from ${JSON.stringify(new URL('../src/commands/work.ts', import.meta.url).href)}
await releaseWithDispatchGuard({
  repoRoot: process.env.REPO_ROOT,
  key: process.env.CLAIM_KEY,
  force: true,
  deleteBranch: false,
  release: async (claim) => {
    writeFileSync(process.env.ENTERED, claim.key)
    // Bounded on purpose: a failed assertion in the parent must not leave this gate
    // holding the dispatch lock forever.
    const deadline = Date.now() + Number(process.env.GATE_TIMEOUT_MS)
    while (!existsSync(process.env.FINISH)) {
      if (Date.now() >= deadline) throw new Error('the release gate was never opened')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return { claim, worktreeRemoved: true, branchDeleted: false }
  },
})
`,
    )
    const children: ManagedDispatchChild[] = []
    let dispatched: Promise<void> | undefined
    let dispatchedSettled: Promise<void> | undefined
    let finishWritten = false
    await withDispatchChildren(children, async () => {
      const release = startDispatchChild({
        file: process.execPath,
        args: [script],
        env: { ...env, REPO_ROOT: repo, CLAIM_KEY: key, ENTERED: entered, FINISH: finish, GATE_TIMEOUT_MS: '120000' },
        role: 'release holder',
      })
      children.push(release)
      try {
        await waitForMarker({ path: entered, child: release, timeoutMs: 120_000, signal: t.signal })

        // The release is now between its check and its removal, holding the lock. A dispatch
        // that starts here must wait, not create a block and spawn.
        const store = prepareDispatchStore(repo, env)
        let dispatchEntered = false
        dispatched = withDispatchLock({ store, claimIdentity: 'a'.repeat(64) }, async () => {
          dispatchEntered = true
        })
        // Observe a rejection even if an intervening assertion fails before awaiting it.
        dispatchedSettled = dispatched.then(
          () => undefined,
          () => undefined,
        )
        await new Promise((resolve) => setTimeout(resolve, 300))
        assert.equal(dispatchEntered, false, 'the release still holds the dispatch lock')
        writeFileSync(finish, '')
        finishWritten = true
        await dispatched
        assert.equal(dispatchEntered, true, 'the dispatch proceeds once the release is done')
        const result = await release.closedWithin(120_000, t.signal)
        assert.equal(result.code, 0, describeDispatchChild(release.role, result))
      } finally {
        // Open the gate first so a live release can finish, then settle the pending lock
        // operation. A failed gate write must still terminate the release: its lock is what
        // lets the dispatch settle. `withDispatchChildren` surfaces a termination failure.
        if (!finishWritten) {
          try {
            writeFileSync(finish, '')
            finishWritten = true
          } catch {
            await release.stop().catch(() => {
              // The cached stop failure is reported by `withDispatchChildren`.
            })
          }
        }
        await Promise.allSettled([dispatched, dispatchedSettled])
      }
    })
  })
})
