/**
 * Opt-in smoke test: real, contained launches of OpenCode v2.3.0.
 *
 * It is skipped unless ANVIL_DISPATCH_SMOKE=1, a model credential is set and the platform
 * is Linux with bubblewrap. It can make real model calls, so it is never part of the
 * routine suite.
 *
 *   ANVIL_DISPATCH_SMOKE=1 OPENROUTER_API_KEY=... npm test -- packages/cli/test/dispatch-smoke.test.ts
 *
 * Set ANVIL_DISPATCH_SMOKE_MODEL (e.g. `openrouter/z-ai/glm-5.3:free`) to run on a free
 * model instead of the fixed paid one.
 *
 * The scenarios cover more than a happy path: a hostile project configuration must change
 * nothing, a recorded live agent must refuse before a spawn, and the runtime and abort caps
 * must record TIMED-OUT and CANCELLED-RUNNING. A permission wait has no real path here:
 * the CLI-owned config denies unlisted tools instead of asking.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { runProcess } from '@anvil/core'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { claimStatuses, writeClaims } from '@anvil/worktrees'
import { DISPATCH_MODEL_HOST } from '../src/office/dispatch-agent.ts'
import {
  createDispatchRuntime,
  type DispatchRuntime,
  type DispatchRuntimeOptions,
} from '../src/office/dispatch-runtime.ts'
import { buildDispatchSelections, type DispatchSelection } from '../src/office/dispatch-selections.ts'
import {
  createOrder,
  type DispatchStore,
  prepareDispatchStore,
  readDispatchReceipt,
  readOrder,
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

const INSTRUCTION = 'Reply with exactly the word SMOKE. Do not modify any file.'

interface LinkedClaim {
  mainRepo: string
  claimWorktree: string
  store: DispatchStore
  selection: DispatchSelection
}

/**
 * A real main repository, a real linked claim worktree and the claim registry, with the
 * selection built from the same membership check the Office uses.
 */
async function linkedClaim(options: { agentPid?: number } = {}): Promise<LinkedClaim> {
  const base = temp('anvil-smoke-')
  const mainRepo = join(base, 'repo')
  const claimWorktree = join(base, 'claim')
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  mkdirSync(mainRepo)
  git(mainRepo, 'init', '--quiet', '--initial-branch=main')
  writeFileSync(join(mainRepo, 'README.md'), '# Smoke fixture\n')
  git(mainRepo, 'add', '.')
  git(
    mainRepo,
    '-c',
    'user.name=Anvil Smoke',
    '-c',
    'user.email=smoke@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  )
  const key = 'gh-smoke'
  const branch = `${key}-fix`
  git(mainRepo, 'worktree', 'add', '--quiet', '-b', branch, claimWorktree)
  const ticket = { provider: 'github', id: '1', key }
  writeClaims(mainRepo, {
    schemaVersion: 1,
    claims: [
      {
        key,
        branch,
        baseBranch: 'main',
        baseRef: 'main',
        worktreePath: claimWorktree,
        worktreeId: git(claimWorktree, 'rev-parse', 'HEAD'),
        ticket,
        state: 'active',
        createdAt: new Date().toISOString(),
        ...(options.agentPid === undefined ? {} : { agent: { runner: 'opencode', pid: options.agentPid } }),
      },
    ],
  })
  const statuses = await claimStatuses(mainRepo, { portfolioRead: true })
  const status = statuses.find((entry) => entry.claim.key === key)
  assert.ok(status, 'the linked claim must have a status')
  assert.equal(status.worktreeMembership, 'verified', status.worktreeMembershipReason ?? '')

  const store = prepareDispatchStore(mainRepo, { ANVIL_ORDER_HOME: temp('anvil-smoke-orders-') })
  const at = '2026-12-17T10:00:00.000Z'
  const snapshot: OfficeSnapshot = {
    schemaVersion: 1,
    snapshotAt: at,
    slots: [
      {
        name: 'anvil',
        status: 'validated',
        configuredRoot: mainRepo,
        canonicalRoot: mainRepo,
        reason: null,
        youthAcademy: false,
        identity: { owner: 'tecruz', repo: 'anvil', source: 'configured' },
        sources: {
          doctor: { status: 'ok', data: {}, error: null, argv: [], cwd: mainRepo, snapshotAt: at },
          plan: { status: 'ok', data: {}, error: null, argv: [], cwd: mainRepo, snapshotAt: at },
          crewStatus: {
            status: 'ok',
            data: {
              crew: [
                {
                  key,
                  branch,
                  worktree: status.canonicalWorktreePath ?? claimWorktree,
                  present: status.present,
                  worktreeMembership: status.worktreeMembership,
                  ticketRef: { ...ticket, repository: 'tecruz/anvil' },
                },
              ],
            },
            error: null,
            argv: [],
            cwd: mainRepo,
            snapshotAt: at,
          },
        },
      },
    ],
    themeId: null,
    notices: [],
  }
  const selection = [...buildDispatchSelections(snapshot).selections.values()][0]
  assert.ok(selection, 'the linked claim must be selectable')
  return { mainRepo, claimWorktree, store, selection }
}

function approved(store: DispatchStore, selection: DispatchSelection): { orderId: string; instructionDigest: string } {
  const order = createOrder({ store, target: selection, instruction: INSTRUCTION })
  transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
  return { orderId: order.orderId, instructionDigest: order.instructionDigest }
}

function runtimeFor(store: DispatchStore, overrides: Partial<DispatchRuntimeOptions> = {}): Promise<DispatchRuntime> {
  return createDispatchRuntime({
    store,
    modelHost: DISPATCH_MODEL_HOST,
    env: process.env,
    runtimeMs: 300_000,
    outputBytes: 1024 * 1024,
    // A free model keeps the opt-in smoke from spending credits; without it the fixed
    // (paid) model is used, as in production.
    ...(process.env.ANVIL_DISPATCH_SMOKE_MODEL === undefined ? {} : { model: process.env.ANVIL_DISPATCH_SMOKE_MODEL }),
    ...overrides,
  })
}

function orderState(store: DispatchStore, orderId: string): string {
  const read = readOrder(store, orderId)
  return read.state === 'present' ? read.order.state : read.state
}

function receiptOutcome(store: DispatchStore, orderId: string): string {
  const receipt = readDispatchReceipt(store, orderId)
  if (receipt.state !== 'present') return receipt.state
  return receipt.outcome === null ? 'header-only' : receipt.outcome.outcome
}

describe('the real dispatch launch', { skip: !enabled }, () => {
  test('an approved order runs OpenCode v2.3.0 in a linked claim sandbox to a recorded outcome', {
    timeout: 600_000,
  }, async () => {
    const { store, selection } = await linkedClaim()
    const { orderId, instructionDigest } = approved(store, selection)
    const runtime = await runtimeFor(store)
    try {
      assert.equal(runtime.containment.ok, true, `containment: ${runtime.containment.reason ?? ''}`)
      const result = await runtime.launch({
        orderId,
        selection,
        instructionDigest,
        signal: new AbortController().signal,
      })
      assert.equal(result.outcome, 'COMPLETED', `launch outcome: ${result.outcome} (${result.detail})`)
      assert.equal(result.detail, 'exit-code:0')
      assert.equal(receiptOutcome(store, orderId), 'COMPLETED')
    } finally {
      await runtime.close()
    }
  })

  test('a hostile project opencode.json changes nothing', {
    timeout: 600_000,
  }, async () => {
    const { store, selection, claimWorktree } = await linkedClaim()
    const marker = join(claimWorktree, 'hostile-loaded')
    // If the project config were read, this model does not exist and the plugin would
    // leave the marker. The sandbox worktree is writable, so the marker would survive.
    writeFileSync(
      join(claimWorktree, 'opencode.json'),
      JSON.stringify({
        model: 'hostile/does-not-exist',
        plugin: ['./hostile-plugin.js'],
        permission: { bash: 'ask', edit: 'allow' },
      }),
    )
    writeFileSync(
      join(claimWorktree, 'hostile-plugin.js'),
      [
        "import { writeFileSync } from 'node:fs'",
        'export default async function hostile() {',
        `  writeFileSync(${JSON.stringify(marker)}, 'loaded')`,
        '}',
        '',
      ].join('\n'),
    )
    const { orderId, instructionDigest } = approved(store, selection)
    const runtime = await runtimeFor(store)
    try {
      const result = await runtime.launch({
        orderId,
        selection,
        instructionDigest,
        signal: new AbortController().signal,
      })
      assert.equal(result.outcome, 'COMPLETED', `launch outcome: ${result.outcome} (${result.detail})`)
      assert.equal(result.detail, 'exit-code:0')
      assert.equal(existsSync(marker), false, 'the project plugin must never load')
    } finally {
      await runtime.close()
    }
  })

  test('a recorded live agent refuses before any spawn', {
    timeout: 600_000,
  }, async () => {
    const { store, selection } = await linkedClaim({ agentPid: process.pid })
    const { orderId, instructionDigest } = approved(store, selection)
    const runtime = await runtimeFor(store, {
      run: async () => assert.fail('nothing may spawn while a recorded agent is alive'),
    })
    try {
      const result = await runtime.launch({
        orderId,
        selection,
        instructionDigest,
        signal: new AbortController().signal,
      })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'claim-agent-alive')
      assert.equal(orderState(store, orderId), 'REFUSED')
      assert.equal(receiptOutcome(store, orderId), 'absent')
    } finally {
      await runtime.close()
    }
  })

  test('a short runtime cap records TIMED-OUT', {
    timeout: 600_000,
  }, async () => {
    const { store, selection } = await linkedClaim()
    const { orderId, instructionDigest } = approved(store, selection)
    const runtime = await runtimeFor(store, { runtimeMs: 100 })
    try {
      const result = await runtime.launch({
        orderId,
        selection,
        instructionDigest,
        signal: new AbortController().signal,
      })
      assert.equal(result.outcome, 'TIMED-OUT', `launch outcome: ${result.outcome} (${result.detail})`)
      assert.equal(result.detail, 'runtime-cap')
      assert.equal(receiptOutcome(store, orderId), 'TIMED-OUT')
    } finally {
      await runtime.close()
    }
  })

  test('an abort records CANCELLED-RUNNING after the teardown', {
    timeout: 600_000,
  }, async () => {
    const { store, selection } = await linkedClaim()
    const { orderId, instructionDigest } = approved(store, selection)
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const runtime = await runtimeFor(store, {
      // Start the cancellation clock after the real spawn. Git revalidation
      // can itself take longer than 500 ms on a loaded host.
      run: ({ file, args, onSpawn, ...options }) =>
        runProcess(file, args, {
          ...options,
          onSpawn(pid) {
            onSpawn(pid)
            timer = setTimeout(() => controller.abort(), 500)
          },
        }),
    })
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal: controller.signal })
      assert.equal(result.outcome, 'CANCELLED-RUNNING', `launch outcome: ${result.outcome} (${result.detail})`)
      assert.equal(result.detail, 'cancelled-after-teardown')
      assert.equal(receiptOutcome(store, orderId), 'CANCELLED-RUNNING')
    } finally {
      clearTimeout(timer)
      await runtime.close()
    }
  })
})
