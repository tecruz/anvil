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
 * The scenarios cover more than a happy path: the full Office acceptance path (HTTP
 * preview/accept/order, then the typed terminal review), a hostile project configuration
 * that must change nothing, a recorded live agent that must refuse before a spawn, and the
 * runtime and abort caps that must record TIMED-OUT and CANCELLED-RUNNING. A permission
 * wait has no fabricated case here: the pinned 2.3.0 permission-event contract is not yet
 * established, and a synthetic fixture would not be real-binary evidence.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { after, describe, test } from 'node:test'
import { runProcess } from '@anvil/core'
import { createOfficeServer, type OfficeServerHandle, type OfficeSnapshot } from '@anvil/dashboard'
import { claimStatuses, readClaims, writeClaims } from '@anvil/worktrees'
import { DISPATCH_MODEL_HOST } from '../src/office/dispatch-agent.ts'
import {
  createDispatchRuntime,
  type DispatchRuntime,
  type DispatchRuntimeOptions,
} from '../src/office/dispatch-runtime.ts'
import {
  buildDispatchSelections,
  type DispatchSelection,
  verifyDispatchSelection,
} from '../src/office/dispatch-selections.ts'
import { createDispatchSession } from '../src/office/dispatch-session.ts'
import {
  createOrder,
  type DispatchStore,
  dispatchClaimIdentity,
  prepareDispatchStore,
  readDispatchBlock,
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
  snapshot: OfficeSnapshot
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
  git(mainRepo, 'remote', 'add', 'origin', 'https://github.com/tecruz/anvil.git')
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
  const ticket = { provider: 'github', id: '1', key, url: 'https://github.com/tecruz/anvil/issues/1' }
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
  return { mainRepo, claimWorktree, store, selection, snapshot }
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
    // The opt-in acceptance harness is a controlled execution path: it is the run that
    // collects the pinned-contract evidence, so it may declare the contract verified.
    // Production wiring never sets this.
    permissionContractVerified: true,
    // The same complete target revalidation the production Office wiring supplies.
    verifyTarget: (selection) => verifyDispatchSelection(selection, { verifyMembership: true }),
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

function receiptDetail(store: DispatchStore, orderId: string): string | null {
  const receipt = readDispatchReceipt(store, orderId)
  return receipt.state === 'present' ? (receipt.outcome?.detail ?? null) : null
}

/** One dispatch POST to the real listener, with the session cookie and exact origin. */
function post(
  server: OfficeServerHandle,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(new URL(path, server.url), {
    method: 'POST',
    headers: {
      cookie: `${server.cookieName}=${server.token}`,
      origin: `http://127.0.0.1:${server.port}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

/** Wait for the order to leave the pre-spawn states; the launch records exactly one outcome. */
async function waitForTerminal(store: DispatchStore, orderId: string, timeoutMs = 600_000): Promise<string> {
  const terminal = new Set(['COMPLETED', 'TIMED-OUT', 'CANCELLED-RUNNING', 'REFUSED', 'UNKNOWN'])
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const read = readOrder(store, orderId)
    if (read.state === 'present' && terminal.has(read.order.state)) return read.order.state
    if (Date.now() >= deadline) {
      assert.fail(`the order did not reach a terminal outcome: ${JSON.stringify(read)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

describe('the real dispatch launch', { skip: !enabled }, () => {
  test('the Office acceptance path creates, approves and launches through its real interfaces', {
    timeout: 900_000,
  }, async () => {
    const { store, selection, snapshot } = await linkedClaim()
    const runtime = await runtimeFor(store)
    const terminal = new PassThrough() as PassThrough & { isTTY?: boolean }
    terminal.isTTY = true
    let review = ''
    const reviewOutput = new Writable({
      write(chunk, _encoding, callback) {
        review += String(chunk)
        callback()
      },
    })
    const session = createDispatchSession({
      store,
      sessionId: 'smoke-session',
      input: terminal,
      output: reviewOutput,
      launch: (input) => runtime.launch(input),
      launchAvailability: runtime.availability,
    })
    session.update(snapshot)
    assert.ok(session.wiring, 'the in-memory terminal hosts a dispatch session')
    const server = await createOfficeServer({
      loadSnapshot: async () => snapshot,
      theme: {
        themeId: null,
        name: null,
        labels: {},
        atlas: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        notices: [],
      },
      token: 'smoke-session',
      dispatch: session.wiring,
    })
    try {
      assert.equal(runtime.containment.ok, true, `containment: ${runtime.containment.reason ?? ''}`)
      // The page names an opaque selection id; the server owns the target.
      const snapshotResponse = await fetch(new URL('/api/snapshot', server.url), {
        headers: { cookie: `${server.cookieName}=${server.token}` },
      })
      const page = (await snapshotResponse.json()) as { dispatch: { selections: Array<{ id: string }> } }
      const selectionId = page.dispatch.selections[0]?.id
      assert.ok(selectionId, 'the Office offered the linked claim')
      const body = { selectionId, instruction: INSTRUCTION }

      const preview = await post(server, '/api/dispatch/preview', body)
      assert.equal(preview.status, 200, await preview.clone().text())
      const { previewToken } = (await preview.json()) as { previewToken: string }
      const accept = await post(server, '/api/dispatch/accept', body, {
        'x-anvil-preview-token': previewToken,
      })
      assert.equal(accept.status, 200, await accept.clone().text())
      const { writeToken } = (await accept.json()) as { writeToken: string }
      const created = await post(server, '/api/dispatch/order', body, { 'x-anvil-write-token': writeToken })
      assert.equal(created.status, 201, await created.clone().text())
      const { orderId } = (await created.json()) as { orderId: string }

      // The terminal review is the real one: type the returned order id.
      terminal.write(`${orderId}\n`)
      const final = await waitForTerminal(store, orderId)
      assert.equal(final, 'COMPLETED', `order state; review output: ${review}`)
      assert.equal(receiptOutcome(store, orderId), 'COMPLETED')
      assert.equal(receiptDetail(store, orderId), 'exit-code:0', 'the expected process exit is recorded')
      assert.match(review, new RegExp(`Dispatch ${orderId}: COMPLETED \\(exit-code:0\\)`), 'the terminal reports it')
      const block = readDispatchBlock(store, dispatchClaimIdentity(selection))
      assert.equal(block.state, 'absent', 'the completed order released its claim')
    } finally {
      terminal.end()
      await session.close()
      await server.close()
      await runtime.close()
    }
  })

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
      assert.equal(receiptDetail(store, orderId), 'exit-code:0')
      assert.equal(readDispatchBlock(store, dispatchClaimIdentity(selection)).state, 'absent')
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
    const { store, selection, mainRepo } = await linkedClaim()
    // The agent appears after the selection was made: the launch-time recheck, not the
    // selection snapshot, is what must refuse it.
    const registry = readClaims(mainRepo)
    const claim = registry.claims[0]
    assert.ok(claim !== undefined)
    claim.agent = { runner: 'opencode', pid: process.pid }
    writeClaims(mainRepo, registry)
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
      assert.equal(receiptDetail(store, orderId), 'runtime-cap')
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
      assert.equal(receiptDetail(store, orderId), 'cancelled-after-teardown')
    } finally {
      clearTimeout(timer)
      await runtime.close()
    }
  })
})
