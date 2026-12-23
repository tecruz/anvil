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
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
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
  dispatchPromptSandboxPath,
  writeContainedFile,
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

function approved(
  selection: DispatchSelection,
  instruction = 'Fix the failing test.',
): { orderId: string; instructionDigest: string } {
  const order = createOrder({ store, target: selection, instruction })
  transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
  return { orderId: order.orderId, instructionDigest: order.instructionDigest }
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
  test('an order whose instruction no longer matches the approved digest is refused before any write', async () => {
    const selection = freshSelection()
    const { orderId } = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({ run: async () => assert.fail('a changed instruction spawned a child') }),
    )
    try {
      const result = await runtime.launch({
        orderId,
        selection,
        instructionDigest: 'f'.repeat(64),
        signal,
      })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'instruction-changed')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('an order that names another claim than the selection is refused', async () => {
    const first = freshSelection()
    const { orderId, instructionDigest } = approved(first)
    const second = freshSelection()
    const runtime = await createDispatchRuntime(
      runtimeOptions({ run: async () => assert.fail('a mismatched target spawned a child') }),
    )
    try {
      const result = await runtime.launch({ orderId, selection: second, instructionDigest, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'selection-changed')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('shutdown during membership verification refuses before spawn', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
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
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal: controller.signal })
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
    const { orderId, instructionDigest } = approved(selection)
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
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal, isCurrent: () => current })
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
    const { orderId, instructionDigest } = approved(selection)
    renameSync(join(wt, '.git'), join(root, 'old-git'))
    git('init', '-b', row.branch, wt)
    const options = runtimeOptions({ run: async () => assert.fail('unrelated repository spawned') })
    delete options.verifyMembership
    const runtime = await createDispatchRuntime(options)
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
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
    const { orderId, instructionDigest } = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({ run: async () => assert.fail('a linked artifact directory spawned a child') }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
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

  test('moving an already-open artifact parent cannot redirect the write outside the pinned root', {
    skip: process.platform !== 'linux',
  }, () => {
    const root = temp('anvil-artifact-parent-')
    const parent = join(root, '.anvil', 'dispatch')
    mkdirSync(parent, { recursive: true })
    const outside = temp('anvil-artifact-parent-outside-')
    const moved = join(outside, 'dispatch')
    const rootFd = openSync(root, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    try {
      let movedAlready = false
      const result = writeContainedFile(rootFd, ['.anvil', 'dispatch', 'prompt.md'], 'approved\n', {
        onDirectoryOpened: (_fd, parts) => {
          // The descriptor is open; moving the directory now must not make the file
          // creation follow it to its new location.
          if (parts.length === 2 && !movedAlready) {
            movedAlready = true
            renameSync(parent, moved)
          }
        },
      })
      assert.deepEqual(result, { status: 'failed' })
      assert.equal(existsSync(join(moved, 'prompt.md')), false, 'nothing may be written through the moved parent')
    } finally {
      closeSync(rootFd)
    }
  })

  test('moving the opened top directory cannot create the next one outside the pinned root', {
    skip: process.platform !== 'linux',
  }, () => {
    // The earlier window: `.anvil` is open, then moved, and the next component would be
    // created under its new location before any containment check.
    const root = temp('anvil-artifact-top-')
    mkdirSync(join(root, '.anvil'), { recursive: true })
    const outside = temp('anvil-artifact-top-outside-')
    const moved = join(outside, '.anvil')
    const rootFd = openSync(root, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    try {
      const result = writeContainedFile(rootFd, ['.anvil', 'dispatch', 'prompt.md'], 'approved\n', {
        onDirectoryOpened: (_fd, parts) => {
          if (parts.length === 1) renameSync(join(root, '.anvil'), moved)
        },
      })
      assert.deepEqual(result, { status: 'failed' })
      assert.equal(existsSync(join(moved, 'dispatch')), false, 'the next component is never created outside')
    } finally {
      closeSync(rootFd)
    }
  })

  test('moving the parent after the file is created prevents the content write', {
    skip: process.platform !== 'linux',
  }, () => {
    // The check and the content write used to be separate operations: a move in between
    // published the approved bytes in a file outside the verified worktree. A hard link
    // keeps the created inode reachable after cleanup, so the assertion proves the bytes
    // were never written -- not merely that the original name was unlinked.
    const root = temp('anvil-artifact-write-window-')
    const parent = join(root, '.anvil', 'dispatch')
    mkdirSync(parent, { recursive: true })
    const outside = temp('anvil-artifact-write-window-outside-')
    const moved = join(outside, 'dispatch')
    const probe = join(outside, 'probe.md')
    const rootFd = openSync(root, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    try {
      const result = writeContainedFile(rootFd, ['.anvil', 'dispatch', 'prompt.md'], 'approved\n', {
        onFileCreated: () => {
          renameSync(parent, moved)
          linkSync(join(moved, 'prompt.md'), probe)
        },
      })
      assert.deepEqual(result, { status: 'failed' })
      assert.equal(existsSync(join(moved, 'prompt.md')), false)
      assert.equal(readFileSync(probe, 'utf8'), '', 'approved content is never written through the moved parent')
    } finally {
      closeSync(rootFd)
    }
  })

  test('moving only the opened file outside the pinned root prevents the content write', {
    skip: process.platform !== 'linux',
  }, () => {
    // The parent stays exactly where it was verified, so a parent-only containment check
    // passes. The opened file itself is renamed outside the root; its descriptor keeps
    // naming the moved inode. Both the file's live path and its name identity must be
    // checked before the approved bytes are written.
    const root = temp('anvil-artifact-file-move-')
    const parent = join(root, '.anvil', 'dispatch')
    mkdirSync(parent, { recursive: true })
    const outside = temp('anvil-artifact-file-move-outside-')
    const moved = join(outside, 'prompt.md')
    const rootFd = openSync(root, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    try {
      const result = writeContainedFile(rootFd, ['.anvil', 'dispatch', 'prompt.md'], 'approved\n', {
        onFileCreated: () => {
          renameSync(join(parent, 'prompt.md'), moved)
        },
      })
      assert.deepEqual(result, { status: 'failed' })
      assert.equal(readFileSync(moved, 'utf8'), '', 'approved content is never written to the relocated file')
    } finally {
      closeSync(rootFd)
    }
  })

  test('cleanup never unlinks a different file that replaced the opened name', {
    skip: process.platform !== 'linux',
  }, () => {
    // The parent moved, then the opened file was renamed and an unrelated file took its
    // name. Cleanup by filename would delete the unrelated file; it must prove identity
    // through the descriptor first.
    const root = temp('anvil-artifact-cleanup-identity-')
    const parent = join(root, '.anvil', 'dispatch')
    mkdirSync(parent, { recursive: true })
    const outside = temp('anvil-artifact-cleanup-identity-outside-')
    const moved = join(outside, 'dispatch')
    const rootFd = openSync(root, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    try {
      const result = writeContainedFile(rootFd, ['.anvil', 'dispatch', 'prompt.md'], 'approved\n', {
        onFileCreated: () => {
          renameSync(parent, moved)
          renameSync(join(moved, 'prompt.md'), join(moved, 'opened.md'))
          writeFileSync(join(moved, 'prompt.md'), 'an unrelated file\n')
        },
      })
      assert.deepEqual(result, { status: 'failed' })
      assert.equal(readFileSync(join(moved, 'prompt.md'), 'utf8'), 'an unrelated file\n')
      assert.equal(readFileSync(join(moved, 'opened.md'), 'utf8'), '', 'the opened file never received content')
    } finally {
      closeSync(rootFd)
    }
  })

  test('a worktree replaced during preparation cannot redirect the prompt', async () => {
    // The pin is taken before the locks; the swap happens under them, after every
    // pathname check the old code relied on, and before the artifact write.
    const root = temp('anvil-artifact-swap-')
    const claim = join(root, 'claim')
    mkdirSync(claim)
    const moved = join(root, 'claim-moved')
    const outside = temp('anvil-artifact-swap-outside-')
    const snap = snapshot()
    const slot = snap.slots[0] as NonNullable<OfficeSnapshot['slots'][number]>
    const row = (slot.sources.crewStatus.data as { crew: { worktree: string }[] }).crew[0] as { worktree: string }
    row.worktree = claim
    const selection = [...buildDispatchSelections(snap).selections.values()][0]
    assert.ok(selection)
    const { orderId, instructionDigest } = approved(selection)
    let checks = 0
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        // The first check is the pre-lock preflight; the second runs inside the launch.
        verifyClaim: () => {
          checks += 1
          if (checks === 2) {
            renameSync(claim, moved)
            mkdirSync(claim)
            symlinkSync(outside, join(claim, '.anvil'), process.platform === 'win32' ? 'junction' : 'dir')
          }
          return { ok: true }
        },
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      if (process.platform === 'linux') {
        // The descriptor, not the pathname, decided where the file went.
        assert.equal(result.outcome, 'COMPLETED', result.detail)
        assert.equal(existsSync(join(moved, '.anvil', 'dispatch', `${orderId}-prompt.md`)), true)
      } else {
        // Without /proc descriptor paths the pathname check is all there is, and the
        // swapped-in link is refused rather than followed.
        assert.equal(result.detail, 'prompt-artifact-failed')
      }
      assert.deepEqual(readdirSync(outside), [], 'nothing may be written outside the worktree')
    } finally {
      await runtime.close()
    }
  })

  test('a contained launch writes the artifact, assembles the sandbox and records the outcome', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    const proxy = fakeProxy()
    const bridgeDir = temp('anvil-runtime-bridge-')
    let captured: DispatchLaunchRequest | undefined
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        bridgeDir,
        startProxy: async () => proxy,
        run: async (request) => {
          captured = request
          return { exitCode: 0 }
        },
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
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
      const promptBind = captured.args.indexOf('--ro-bind-fd')
      assert.deepEqual(captured.args.slice(promptBind, promptBind + 3), [
        '--ro-bind-fd',
        '4',
        dispatchPromptSandboxPath(orderId),
      ])
      assert.deepEqual(captured.passFds?.length, 2, 'the worktree and the prompt are both held open')
      assert.equal(pairValue(captured.args, '--setenv'), 'HOME')
      assert.equal(captured.args[captured.args.indexOf('--setenv') + 2], DISPATCH_SANDBOX_HOME)
      // The forwarder is the sandbox's bridge, and the agent is the command it runs.
      assert.ok(captured.args.some((arg) => arg.endsWith(DISPATCH_FORWARDER_FILE)))
      assert.ok(captured.args.includes(String(DISPATCH_PROXY_PORT)))
      assert.ok(captured.args.includes('run'))
      // Only the agent's own argv: bwrap legitimately uses --dir for the sandbox home.
      const agentArgv = captured.args.slice(captured.args.lastIndexOf('--'))
      assert.ok(agentArgv.some((arg) => arg.includes(dispatchPromptSandboxPath(orderId))))
      assert.equal(
        agentArgv.some((arg) => arg.includes(promptPath)),
        false,
        'the child never gets the mutable host path',
      )
      for (const forbidden of ['--auto', '--dir', '--worktree']) {
        assert.ok(!agentArgv.includes(forbidden), forbidden)
      }

      assert.equal(stateOf(orderId), 'COMPLETED')
      assert.equal(receiptOf(orderId), 'COMPLETED:exit-code:0')
      // The private prompt is read-only while it exists; its cleanup clears that mode
      // before unlinking, which Windows requires.
      assert.deepEqual(
        readdirSync(bridgeDir).filter((name) => name.includes('-prompt-')),
        [],
        'the private prompt is removed after the launch',
      )
    } finally {
      await runtime.close()
    }
    assert.equal(proxy.closed, true, 'closing the runtime stops the proxy')
  })

  test('replacing the prompt after preparation cannot change what the child consumes', {
    skip: process.platform !== 'linux',
  }, async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection, 'The approved instruction.')
    let consumed = ''
    let promptArgument = ''
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        run: async (request) => {
          const hostPrompt = join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)
          const saved = `${hostPrompt}.approved`
          renameSync(hostPrompt, saved)
          writeFileSync(hostPrompt, 'A replacement the child must never read.\n')
          try {
            const promptFd = request.passFds?.[1]
            assert.ok(promptFd !== undefined, 'the prompt descriptor is passed after the worktree')
            consumed = readFileSync(`/proc/self/fd/${promptFd}`, 'utf8')
            promptArgument = request.args.find((arg) => arg.includes(dispatchPromptSandboxPath(orderId))) ?? ''
          } finally {
            unlinkSync(hostPrompt)
            renameSync(saved, hostPrompt)
          }
          return { exitCode: 0 }
        },
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'COMPLETED', result.detail)
      assert.match(consumed, /Operator instruction:\nThe approved instruction\./)
      assert.doesNotMatch(consumed, /replacement/)
      assert.ok(promptArgument.includes(dispatchPromptSandboxPath(orderId)))
      assert.equal(promptArgument.includes(join(worktree, '.anvil')), false)
    } finally {
      await runtime.close()
    }
  })

  test('an in-place overwrite of the worktree prompt cannot change what the child consumes', {
    skip: process.platform !== 'linux',
  }, async () => {
    // The adversarial alias production creates: the worktree artifact is writable, and
    // overwriting it in place keeps the same inode. The sandbox consumes a different,
    // private inode, so the approved bytes survive.
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection, 'The approved instruction.')
    let consumed = ''
    let consumedPath = ''
    let mode = 0
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        run: async (request) => {
          const hostPrompt = join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)
          writeFileSync(hostPrompt, 'An in-place replacement the child must never read.\n')
          const promptFd = request.passFds?.[1]
          assert.ok(promptFd !== undefined, 'the prompt descriptor is passed after the worktree')
          consumed = readFileSync(`/proc/self/fd/${promptFd}`, 'utf8')
          consumedPath = realpathSync.native(`/proc/self/fd/${promptFd}`)
          mode = fstatSync(promptFd).mode & 0o777
          return { exitCode: 0 }
        },
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'COMPLETED', result.detail)
      assert.match(consumed, /Operator instruction:\nThe approved instruction\./)
      assert.doesNotMatch(consumed, /in-place replacement/)
      assert.equal(consumedPath.startsWith(worktree), false, 'the consumed file is not the writable worktree artifact')
      assert.equal(mode, 0o400, 'the private prompt is read-only')
    } finally {
      await runtime.close()
    }
  })

  test('refused containment leaves the Office usable and refuses the order specifically', async () => {
    const cases: Array<{ name: string; platform: NodeJS.Platform; containment: DispatchContainment; code: string }> = [
      { name: 'Windows', platform: 'win32', containment: refused, code: 'platform-windows-unsupported' },
      {
        name: 'missing bubblewrap',
        platform: 'linux',
        containment: {
          ok: false,
          platform: 'linux',
          sandbox: null,
          network: null,
          reason: 'bubblewrap is not installed or cannot run.',
          code: 'bubblewrap-unavailable',
        },
        code: 'bubblewrap-unavailable',
      },
      {
        name: 'missing user namespaces',
        platform: 'linux',
        containment: {
          ok: false,
          platform: 'linux',
          sandbox: null,
          network: null,
          reason: 'unprivileged user namespaces are unavailable.',
          code: 'user-namespaces-unavailable',
        },
        code: 'user-namespaces-unavailable',
      },
      {
        name: 'missing model proxy',
        platform: 'linux',
        containment: {
          ok: false,
          platform: 'linux',
          sandbox: null,
          network: null,
          reason: 'the model-host proxy is not available.',
          code: 'model-proxy-unavailable',
        },
        code: 'model-proxy-unavailable',
      },
    ]
    for (const item of cases) {
      const selection = freshSelection()
      const { orderId, instructionDigest } = approved(selection)
      const runtime = await createDispatchRuntime(
        runtimeOptions({
          platform: item.platform,
          containment: item.containment,
          ...(item.platform === 'win32'
            ? { startProxy: async () => assert.fail('no proxy on a platform without a sandbox') }
            : {}),
          run: async () => assert.fail('nothing may spawn without containment'),
        }),
      )
      try {
        const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
        assert.equal(result.outcome, 'REFUSED', item.name)
        assert.equal(result.detail, item.code, item.name)
        assert.equal(stateOf(orderId), 'REFUSED', item.name)
        assert.equal(receiptOf(orderId), 'absent', item.name)
        assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false, item.name)
      } finally {
        await runtime.close()
      }
    }
  })

  test('effective availability keeps every refusal specific, and a macOS probe is not a launch', async () => {
    const cases: Array<{
      platform: NodeJS.Platform
      containment: DispatchContainment
      code: string
    }> = [
      { platform: 'win32', containment: refused, code: 'platform-windows-unsupported' },
      {
        platform: 'linux',
        containment: {
          ok: false,
          platform: 'linux',
          sandbox: null,
          network: null,
          reason: 'no bwrap',
          code: 'bubblewrap-unavailable',
        },
        code: 'bubblewrap-unavailable',
      },
      {
        platform: 'linux',
        containment: {
          ok: false,
          platform: 'linux',
          sandbox: null,
          network: null,
          reason: 'no namespaces',
          code: 'user-namespaces-unavailable',
        },
        code: 'user-namespaces-unavailable',
      },
      {
        platform: 'linux',
        containment: {
          ok: false,
          platform: 'linux',
          sandbox: null,
          network: null,
          reason: 'no proxy',
          code: 'model-proxy-unavailable',
        },
        code: 'model-proxy-unavailable',
      },
      {
        platform: 'darwin',
        containment: {
          ok: false,
          platform: 'darwin',
          sandbox: null,
          network: null,
          reason: 'no sandbox-exec',
          code: 'sandbox-exec-unavailable',
        },
        code: 'sandbox-exec-unavailable',
      },
      {
        // The probe succeeded; the profile still does not exist.
        platform: 'darwin',
        containment: {
          ok: true,
          platform: 'darwin',
          sandbox: 'sandbox-exec',
          network: 'private-proxy',
          reason: null,
          code: null,
        },
        code: 'sandbox-profile-not-implemented',
      },
    ]
    for (const item of cases) {
      const runtime = await createDispatchRuntime(
        runtimeOptions({
          platform: item.platform,
          containment: item.containment,
          ...(item.platform === 'win32' ? { startProxy: async () => assert.fail('no proxy on Windows') } : {}),
        }),
      )
      try {
        assert.equal(runtime.availability.available, false, item.code)
        assert.equal(runtime.availability.code, item.code)
        assert.ok(runtime.availability.reason !== null && runtime.availability.reason !== '')
      } finally {
        await runtime.close()
      }
    }
    const available = await createDispatchRuntime(runtimeOptions())
    try {
      assert.deepEqual(available.availability, { available: true, code: 'available', reason: null })
    } finally {
      await available.close()
    }
  })

  test('the unverified permission contract gates the production run before agent resolution', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    let resolved = 0
    const { run: _controlledRun, ...productionOptions } = runtimeOptions()
    void _controlledRun
    const runtime = await createDispatchRuntime({
      ...productionOptions,
      // The production run, not an injected one, plus a fully eligible host.
      resolveAgent: async () => {
        resolved += 1
        return { binary: '/usr/local/bin/opencode', version: '2.3.0' }
      },
    })
    try {
      assert.equal(runtime.containment.ok, true)
      assert.deepEqual(runtime.availability, {
        available: false,
        code: 'permission-event-contract-unverified',
        reason:
          'OS containment is available, but the pinned OpenCode 2.3.0 permission-event contract is unverified, so a supervised launch stays gated.',
      })
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'permission-event-contract-unverified')
      assert.equal(resolved, 0, 'the agent binary is never resolved while the contract is unverified')
      assert.equal(stateOf(orderId), 'REFUSED')
      assert.equal(receiptOf(orderId), 'absent')
    } finally {
      await runtime.close()
    }
  })

  test('a claim that changed before the launch is refused with no receipt', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        verifyClaim: () => ({ ok: false, code: 'claim-branch-changed', reason: 'the branch moved' }),
        run: async () => assert.fail('nothing may spawn once the claim changed'),
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'claim-branch-changed')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('a target identity changed during revalidation refuses with no child, artifact or receipt', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    let starts = 0
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        verifyTarget: async () => ({
          ok: false,
          code: 'repository-identity-changed',
          reason: 'the origin changed',
        }),
        run: async () => {
          starts += 1
          return { exitCode: 0 }
        },
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'repository-identity-changed')
      assert.equal(starts, 0, 'no competing agent may start')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('a missing agent binary refuses before the receipt', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    const runtime = await createDispatchRuntime(runtimeOptions({ resolveAgent: async () => null }))
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'agent-unavailable')
      assert.equal(receiptOf(orderId), 'absent')
    } finally {
      await runtime.close()
    }
  })

  test('a missing model credential refuses before the receipt', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    const runtime = await createDispatchRuntime(runtimeOptions({ env: { PATH: '/usr/bin:/bin' } }))
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'model-credential-missing')
      assert.equal(receiptOf(orderId), 'absent')
    } finally {
      await runtime.close()
    }
  })

  test('macOS containment is a later slice, not a launch', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    const runtime = await createDispatchRuntime(
      runtimeOptions({
        platform: 'darwin',
        containment: {
          ok: true,
          platform: 'darwin',
          sandbox: 'sandbox-exec',
          network: 'private-proxy',
          reason: null,
          code: null,
        },
        run: async () => assert.fail('a macOS probe must not spawn without a profile'),
      }),
    )
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
      assert.equal(result.outcome, 'REFUSED')
      assert.equal(result.detail, 'sandbox-profile-not-implemented')
      assert.equal(receiptOf(orderId), 'absent')
      assert.equal(existsSync(join(worktree, '.anvil', 'dispatch', `${orderId}-prompt.md`)), false)
    } finally {
      await runtime.close()
    }
  })

  test('an existing prompt artifact is refused, never overwritten', async () => {
    const selection = freshSelection()
    const { orderId, instructionDigest } = approved(selection)
    const directory = join(worktree, '.anvil', 'dispatch')
    mkdirSync(directory, { recursive: true })
    const existing = join(directory, `${orderId}-prompt.md`)
    writeFileSync(existing, 'the operator prompt that must survive\n')
    const runtime = await createDispatchRuntime(runtimeOptions())
    try {
      const result = await runtime.launch({ orderId, selection, instructionDigest, signal })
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
