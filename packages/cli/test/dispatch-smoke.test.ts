/**
 * Opt-in smoke test: a real, contained launch of OpenCode v2.3.0.
 *
 * It is skipped unless ANVIL_DISPATCH_SMOKE=1, a model credential is set, OpenCode is on
 * PATH, and the platform is Linux with bubblewrap. It makes a real model call (and costs
 * money), so it is never part of the routine suite.
 *
 *   ANVIL_DISPATCH_SMOKE=1 OPENROUTER_API_KEY=... npm test -- packages/cli/test/dispatch-smoke.test.ts
 *
 * Set ANVIL_DISPATCH_SMOKE_MODEL (e.g. `openrouter/z-ai/glm-5.3:free`) to run on a free
 * model instead of the fixed paid one.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { DISPATCH_MODEL_HOST } from '../src/office/dispatch-agent.ts'
import { createDispatchRuntime } from '../src/office/dispatch-runtime.ts'
import { buildDispatchSelections } from '../src/office/dispatch-selections.ts'
import {
  createOrder,
  prepareDispatchStore,
  readDispatchReceipt,
  transitionOrder,
} from '../src/office/dispatch-store.ts'

const enabled =
  process.env.ANVIL_DISPATCH_SMOKE === '1' &&
  (process.env.OPENROUTER_API_KEY ?? '') !== '' &&
  process.platform === 'linux'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

describe('the real dispatch launch', { skip: !enabled }, () => {
  test('an approved order runs OpenCode v2.3.0 in the sandbox to a recorded outcome', {
    timeout: 600_000,
  }, async () => {
    // A real claim worktree: a committed git repository, which is what OpenCode expects.
    const worktree = join(temp('anvil-smoke-worktree-'), 'wt')
    mkdirSync(worktree)
    execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: worktree })
    writeFileSync(join(worktree, 'README.md'), '# Smoke fixture\n')
    execFileSync('git', ['add', '.'], { cwd: worktree })
    execFileSync(
      'git',
      ['-c', 'user.name=Anvil Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '--quiet', '-m', 'fixture'],
      { cwd: worktree },
    )
    const orderHome = temp('anvil-smoke-orders-')
    const store = prepareDispatchStore(worktree, { ANVIL_ORDER_HOME: orderHome })

    const at = '2026-12-17T10:00:00.000Z'
    const snapshot: OfficeSnapshot = {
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
                    key: 'gh-smoke',
                    branch: 'gh-smoke-fix',
                    worktree,
                    present: true,
                    worktreeMembership: 'verified',
                    ticketRef: { provider: 'github', id: '1', key: 'gh-smoke', repository: 'tecruz/anvil' },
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
    const built = buildDispatchSelections(snapshot)
    const selection = [...built.selections.values()][0]
    assert.ok(selection, 'the fixture claim must be selectable')

    const order = createOrder({
      store,
      target: selection,
      instruction: 'Reply with exactly the word SMOKE. Do not modify any file.',
    })
    transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })

    const runtime = await createDispatchRuntime({
      store,
      modelHost: DISPATCH_MODEL_HOST,
      env: process.env,
      runtimeMs: 300_000,
      outputBytes: 1024 * 1024,
      // A free model keeps the opt-in smoke test from spending credits; without it the
      // fixed (paid) model is used, as in production.
      ...(process.env.ANVIL_DISPATCH_SMOKE_MODEL === undefined
        ? {}
        : { model: process.env.ANVIL_DISPATCH_SMOKE_MODEL }),
    })
    try {
      assert.equal(runtime.containment.ok, true, `containment: ${runtime.containment.reason ?? ''}`)
      const result = await runtime.launch({
        orderId: order.orderId,
        selection,
        signal: new AbortController().signal,
      })
      assert.equal(result.outcome, 'COMPLETED', `launch outcome: ${result.outcome} (${result.detail})`)
      assert.equal(result.detail, 'exit-code:0')
      const receipt = readDispatchReceipt(store, order.orderId)
      assert.equal(receipt.state, 'present')
      assert.equal(receipt.state === 'present' ? receipt.outcome?.outcome : null, 'COMPLETED')
    } finally {
      await runtime.close()
    }
  })
})
