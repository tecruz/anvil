/**
 * The assembled dispatch runtime.
 *
 * A real protected store and worktree, with injected containment, proxy, agent and run
 * seams: no bubblewrap, no OpenCode and no child process is started. The assertions are
 * the ones that decide whether a launch is contained and recorded: the prompt artifact,
 * the sandbox argv, the allowlisted environment, and the order/receipt outcome.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { DISPATCH_FORWARDER_FILE, type DispatchContainment } from '../src/office/dispatch-containment.ts'
import type { DispatchLaunchRequest } from '../src/office/dispatch-launch.ts'
import type { DispatchProxy } from '../src/office/dispatch-proxy.ts'
import {
  createDispatchRuntime,
  DISPATCH_PROXY_PORT,
  DISPATCH_SANDBOX_HOME,
  type DispatchRuntimeOptions,
} from '../src/office/dispatch-runtime.ts'
import { buildDispatchSelections, type DispatchSelection } from '../src/office/dispatch-selections.ts'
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
  worktree = join(temp('anvil-runtime-worktree-'), 'wt')
  mkdirSync(worktree)
  store = prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: temp('anvil-runtime-store-') })
})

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

function approved(selection: DispatchSelection, instruction = 'Fix the failing test.'): string {
  const order = createOrder({ store, target: selection, instruction })
  transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
  return order.orderId
}

const contained: DispatchContainment = {
  ok: true,
  platform: 'linux',
  sandbox: 'bubblewrap',
  network: 'private-proxy',
  reason: null,
}
const refused: DispatchContainment = {
  ok: false,
  platform: 'win32',
  sandbox: null,
  network: null,
  reason: 'no containment',
}

interface FakeProxy extends DispatchProxy {
  closed: boolean
}

function fakeProxy(): FakeProxy {
  const proxy: FakeProxy = {
    address: '/tmp/proxy.sock',
    counts: () => ({ accepted: 0, refused: 0 }),
    closed: false,
    close: async () => {
      proxy.closed = true
    },
  }
  return proxy
}

const signal = new AbortController().signal

function runtimeOptions(overrides: Partial<DispatchRuntimeOptions> = {}): DispatchRuntimeOptions {
  return {
    store,
    modelHost: 'model.example',
    platform: 'linux',
    env: { PATH: '/usr/bin:/bin', OPENROUTER_API_KEY: 'sk-test' },
    containment: contained,
    startProxy: async () => fakeProxy(),
    resolveAgent: async () => ({ binary: '/usr/local/bin/opencode', version: '2.3.0' }),
    run: async () => ({ exitCode: 0 }),
    // The fixtures are not registered claims; the real check has its own tests in
    // dispatch-selections.test.ts. One test below injects a refusal.
    verifyClaim: () => ({ ok: true }),
    verifyMembership: async () => true,
    ...overrides,
  }
}

function stateOf(orderId: string): string {
  const read = readOrder(store, orderId)
  return read.state === 'present' ? read.order.state : read.state
}

function receiptOf(orderId: string): string {
  const read = readDispatchReceipt(store, orderId)
  if (read.state !== 'present') return read.state
  return read.outcome === null ? 'header-only' : `${read.outcome.outcome}:${read.outcome.detail ?? ''}`
}

function pairValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index < 0 ? undefined : args[index + 1]
}

describe('the dispatch runtime', () => {
  test('shutdown during membership verification refuses before spawn', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const controller = new AbortController()
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        verifyMembership: async () => {
          controller.abort()
          return true
        },
        run: async () => assert.fail('shutdown spawned a child'),
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, signal: controller.signal })
      assert.equal(result.detail, 'session-shutdown')
      assert.equal(stateOf(orderId), 'REFUSED')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('a refresh during locked membership verification invalidates approval before any write or spawn', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    let current = true
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        verifyMembership: async () => {
          current = false
          return true
        },
        run: async () => assert.fail('stale selection spawned'),
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, signal, isCurrent: () => current })
      assert.equal(result.detail, 'selection-changed')
      assert.equal(stateOf(orderId), 'REFUSED')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('replacing linked Git metadata with another repository on the same branch refuses launch', async () => {
    const root = temp('anvil-membership-')
    const repo = join(root, 'repo')
    const wt = join(root, 'claim')
    const git = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe' })
    git('init', '-b', 'main', repo)
    git(
      '-C',
      repo,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'init',
    )
    const snap = snapshot()
    const slot = snap.slots[0]!
    const row = (slot.sources.crewStatus.data as { crew: { branch: string; worktree: string }[] }).crew[0]!
    row.worktree = wt
    git('-C', repo, 'worktree', 'add', '-b', row.branch, wt)
    const selection = [
      ...buildDispatchSelections({
        ...snap,
        slots: [{ ...slot, canonicalRoot: repo, configuredRoot: repo }],
      }).selections.values(),
    ][0]
    assert.ok(selection)
    const orderId = approved(selection)
    renameSync(join(wt, '.git'), join(root, 'old-git'))
    git('init', '-b', row.branch, wt)
    const options = runtimeOptions({ run: async () => assert.fail('unrelated repository spawned') })
    delete options.verifyMembership
    const runtime = await createDispatchRuntime(options)
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.detail, 'claim-membership-unverified')
      assert.equal(stateOf(orderId), 'REFUSED')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(wt, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('a symlinked artifact directory is refused, never followed out of the worktree', async () => {
    // The worktree's `.anvil/dispatch` links outside. A recursive mkdir would write the
    // prompt through it even though the file create itself is exclusive.
    const outside = temp('anvil-artifact-outside-')
    const directory = join(worktree, '.anvil', 'dispatch')
    rmSync(join(worktree, '.anvil'), { recursive: true, force: true })
    mkdirSync(join(worktree, '.anvil'), { recursive: true })
    symlinkSync(outside, directory, process.platform === 'win32' ? 'junction' : 'dir')
    const selection = freshSelection()
    const orderId = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({ run: async () => assert.fail('a linked artifact directory spawned a child') }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.detail, 'prompt-artifact-failed')
      assert.equal(stateOf(orderId), 'REFUSED')
      assert.equal(receiptOf(orderId), 'absent')
      assert.deepEqual(readdirSync(outside), [], 'nothing may be written outside the worktree')
    } finally {
      await runtime.close()
      // Remove the link itself, never through it: a Windows junction is a directory
      // to rmSync, and a POSIX directory symlink is unlinked.
      if (process.platform === 'win32') rmdirSync(directory)
      else unlinkSync(directory)
    }
  })

  test('a contained launch writes the artifact, assembles the sandbox and records the outcome', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const proxy = fakeProxy()
    let captured: DispatchLaunchRequest | undefined
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        startProxy: async () => proxy,
        run: async (request) => {
          captured = request
          return { exitCode: 0 }
        },
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.outcome, 'COMPLETED')
      assert.equal(result.detail, 'exit-code:0')

      const promptPath = join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)
      assert.equal(existsSync(promptPath), true)
      const prompt = readFileSync(promptPath, 'utf8')
      assert.match(prompt, /Operator instruction:\nFix the failing test\./)
      assert.match(prompt, /Claim: gh-\d+ on gh-\d+-fix/)
      assert.match(prompt, /Do not push, open a pull request or release the worktree/)

      assert.ok(captured)
      assert.equal(captured.file, 'bwrap')
      assert.ok(captured.args.includes('--unshare-all'))
      assert.ok(captured.args.includes('--clearenv'))
      assert.equal(pairValue(captured.args, '--chdir'), worktree)
      assert.equal(pairValue(captured.args, '--setenv'), 'HOME')
      assert.equal(captured.args[captured.args.indexOf('--setenv') + 2], DISPATCH_SANDBOX_HOME)
      // The forwarder is the sandbox's bridge, and the agent is the command it runs.
      assert.ok(captured.args.some((arg) => arg.endsWith(DISPATCH_FORWARDER_FILE)))
      assert.ok(captured.args.includes(String(DISPATCH_PROXY_PORT)))
      assert.ok(captured.args.includes('run'))
      // Only the agent's own argv: bwrap legitimately uses --dir for the sandbox home.
      const agentArgv = captured.args.slice(captured.args.lastIndexOf('--'))
      for (const forbidden of ['--auto', '--dir', '--worktree']) {
        assert.ok(!agentArgv.includes(forbidden), forbidden)
      }

      assert.equal(stateOf(orderId), 'COMPLETED')
      assert.equal(receiptOf(orderId), 'COMPLETED:exit-code:0')
    } finally {
      await runtime.close()
    }
    assert.equal(proxy.closed, true, 'closing the runtime stops the proxy')
  })

  test('refused containment leaves the Office usable and refuses the order', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        containment: refused,
        startProxy: async () => assert.fail('no proxy on a platform without a sandbox'),
        run: async () => assert.fail('nothing may spawn without containment'),
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'containment-unavailable')
      assert.equal(stateOf(orderId), 'REFUSED')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('a claim that changed before the launch is refused with no receipt', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        verifyClaim: () => ({ ok: false, code: 'claim-branch-changed', reason: 'the branch moved' }),
        run: async () => assert.fail('nothing may spawn once the claim changed'),
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'claim-branch-changed')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('a missing agent binary refuses before the receipt', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const runtime = await createDispatchRuntime(runtimeOptions({ resolveAgent: async () => null }))
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'agent-unavailable')
      assert.equal(receiptOf(orderId), 'absent')
    } finally {
      await runtime.close()
    }
  })

  test('a missing model credential refuses before the receipt', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const runtime = await createDispatchRuntime(runtimeOptions({ env: { PATH: '/usr/bin:/bin' } }))
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'model-credential-missing')
      assert.equal(receiptOf(orderId), 'absent')
    } finally {
      await runtime.close()
    }
  })

  test('macOS containment is a later slice, not a launch', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        platform: 'darwin',
        containment: { ok: true, platform: 'darwin', sandbox: 'sandbox-exec', network: 'private-proxy', reason: null },
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'sandbox-profile-not-implemented')
      assert.equal(receiptOf(orderId), 'absent')
    } finally {
      await runtime.close()
    }
  })

  test('an existing prompt artifact is refused, never overwritten', async () => {
    const selection = freshSelection()
    const orderId = approved(selection)
    const directory = join(worktree, '.anvil', 'dispatch')
    mkdirSync(directory, { recursive: true })
    const existing = join(directory, `${orderId}-prompt.md`)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(existing, 'the operator prompt that must survive\n')
    const runtime = await createDispatchRuntime(runtimeOptions())
    try {
      const result = await runtime.launch({ orderId, selection, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'prompt-artifact-exists')
      assert.equal(readFileSync(existing, 'utf8'), 'the operator prompt that must survive\n')
      assert.equal(receiptOf(orderId), 'absent')
      // The artifact write runs after the durable block; a refusal must not leave it held.
      assert.equal(readDispatchBlock(store, dispatchClaimIdentity(selection)).state, 'absent')
    } finally {
      await runtime.close()
    }
  })
})
