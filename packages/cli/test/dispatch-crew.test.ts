/**
 * The two-process crew-versus-Office race, in both directions.
 *
 * Each side is a real production entry point in its own process: `crewUp` with a controlled
 * launcher (which does spawn a real long-lived child), and `launchDispatchOrder` for the
 * Office side. They share one order home, so the bakery global lock is the real coordination
 * point. Contender records in the lock directory -- not sleeps -- decide when each side has
 * actually reached it.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, describe, test } from 'node:test'
import type { Ticket } from '@anvil/tickets'
import { claimTicket, readClaims } from '@anvil/worktrees'
import { probeProcessLiveness } from '@anvil/worktrees/crew'
import { buildDispatchSelections } from '../src/office/dispatch-selections.ts'
import {
  createOrder,
  prepareDispatchStore,
  readDispatchBlock,
  readOrder,
  transitionOrder,
} from '../src/office/dispatch-store.ts'
import {
  type ManagedDispatchChild,
  startDispatchChild,
  waitForMarker,
  withDispatchChildren,
} from './dispatch-process-helper.ts'

const roots: string[] = []
const agents = new Set<number>()
/**
 * PID-discovery failures that never produced an entry in `agents`.
 *
 * They are persisted here, not just thrown, because the final hook must still keep the
 * temporary roots: a malformed, missing or unreadable PID record may name a live process
 * that no later probe can be trusted to rule out.
 */
const unresolvedPidFailures: Error[] = []

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Wait, bounded, for a pid to disappear.
 *
 * Only `ESRCH` proves it is gone. `EPERM` means the process exists but cannot be signalled,
 * so it is still alive; any other probe error is likewise not evidence of disappearance.
 */
async function waitForProcessGone(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    }
    if (Date.now() >= deadline) return false
    await sleep(25)
  }
}

/** Kill one agent and await its exit; never leave it running past the fixture. */
async function stopProcess(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return
    throw new Error(
      `the agent process ${pid} could not be signalled (${code ?? String(error)}); it may still be running`,
    )
  }
  if (!(await waitForProcessGone(pid))) throw new Error(`the agent process ${pid} did not exit after SIGKILL`)
}

/** The cleanup state one test can own, so a regression never poisons the file's final hook. */
interface CrewCleanup {
  /** Pids that may still be running. */
  agents: Set<number>
  /** PID-discovery failures that never produced an `agents` entry. */
  failures: Error[]
  /** Temporary roots removed only after every process is confirmed gone. */
  roots: string[]
}

const crewCleanup: CrewCleanup = { agents, failures: unresolvedPidFailures, roots }

/** Read the recorded agent pid even when the test body rejected before registering it. */
async function stopAgentPid(
  path: string,
  launchMarker?: string,
  cleanup: Pick<CrewCleanup, 'agents' | 'failures'> = crewCleanup,
): Promise<void> {
  const record = (message: string, cause?: unknown): Error => {
    const failure = new Error(message, cause === undefined ? undefined : { cause })
    cleanup.failures.push(failure)
    return failure
  }
  if (!existsSync(path)) {
    // A launcher that reached its spawn boundary must have recorded a pid; a missing file
    // then means the stub may exist untracked, which cleanup must report, not ignore.
    if (launchMarker !== undefined && existsSync(launchMarker)) {
      throw record(`an agent launch was attempted (${launchMarker} exists) but no pid was recorded at ${path}`)
    }
    return
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8').trim()
  } catch (error) {
    // A directory in place of the record, a permission denial or any other read failure
    // says nothing about the process it might name: retain it instead of deleting roots.
    throw record(
      `the recorded agent pid at ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
  const pid = Number(raw)
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(pid)) {
    throw record(`the recorded agent pid at ${path} is malformed: ${JSON.stringify(raw.slice(0, 80))}`)
  }
  cleanup.agents.add(pid)
  // Only a confirmed stop untracks the agent. A failed cleanup stays in the set so the
  // final hook retries it and keeps the temporary roots when it still cannot be proven.
  await stopProcess(pid)
  cleanup.agents.delete(pid)
}

/** The final verdict: any unproven teardown keeps every temporary root for inspection. */
async function cleanupCrewFixture(cleanup: CrewCleanup = crewCleanup): Promise<void> {
  // A PID-discovery failure has no agent entry to retry, but it may still describe a live
  // process: carry it into the final verdict so the roots are retained.
  const failures: Error[] = [...cleanup.failures]
  for (const pid of [...cleanup.agents]) {
    try {
      await stopProcess(pid)
      cleanup.agents.delete(pid)
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'crew fixture cleanup could not be confirmed; temporary roots were kept')
  }
  // Termination is awaited above before anything under the temporary roots is removed.
  for (const root of cleanup.roots) rmSync(root, { recursive: true, force: true })
}

after(async () => {
  await cleanupCrewFixture()
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function makeRepo(): string {
  const dir = temp('anvil-crew-race-repo-')
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe', timeout: 120_000 }).trim()
  git('init', '--quiet', '--initial-branch=main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'Anvil review')
  git('remote', 'add', 'origin', 'https://github.com/tecruz/anvil.git')
  writeFileSync(join(dir, 'README.md'), '# repo\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'init')
  return dir
}

function ticket(key: string, id: string): Ticket {
  return {
    ref: { provider: 'github', id, key, url: `https://github.com/tecruz/anvil/issues/${id}` },
    title: `Race ${key}`,
    body: 'Do the work.',
    normalizedState: 'todo',
  }
}

/**
 * A `gh` on PATH for the real crew CLI, so it can resolve `gh-1` without a network or a
 * real GitHub login. It answers auth and issue view only.
 */
function ghOnPath(): string {
  const dir = temp('anvil-crew-race-gh-')
  writeFileSync(
    join(dir, 'gh.cjs'),
    [
      'const args = process.argv.slice(2)',
      "if (args[0] === 'auth') {",
      "  process.stdout.write('Logged in to github.com account octocat\\n')",
      '  process.exit(0)',
      '}',
      "if (args[0] === 'issue' && args[1] === 'view') {",
      '  process.stdout.write(JSON.stringify({',
      "    number: 1, title: 'Race gh-1', body: 'Do the work.', state: 'OPEN',",
      '    labels: [], assignees: [], milestone: null, comments: [],',
      "    url: 'https://github.com/tecruz/anvil/issues/1',",
      '  }) + "\\n")',
      '  process.exit(0)',
      '}',
      "process.stderr.write('stub gh does not implement: ' + args.join(' ') + '\\n')",
      'process.exit(1)',
      '',
    ].join('\n'),
    'utf8',
  )
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'gh.cmd'), '@echo off\r\nnode "%~dp0gh.cjs" %*\r\n', 'utf8')
  } else {
    const shim = join(dir, 'gh')
    writeFileSync(shim, '#!/bin/sh\nexec node "$(dirname "$0")/gh.cjs" "$@"\n', 'utf8')
    chmodSync(shim, 0o755)
  }
  return dir
}

/**
 * An `opencode` on PATH that records every invocation.
 *
 * The refusal must happen before any runner is started, so the log staying absent is the
 * assertion; recording the arguments makes a regression say what was attempted.
 */
function recordingRunner(log: string): string {
  const dir = temp('anvil-crew-race-runner-')
  writeFileSync(
    join(dir, 'opencode.cjs'),
    [
      "const { appendFileSync } = require('node:fs')",
      `appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')`,
      'process.exit(0)',
      '',
    ].join('\n'),
    'utf8',
  )
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'opencode.cmd'), '@echo off\r\nnode "%~dp0opencode.cjs" %*\r\n', 'utf8')
  } else {
    const shim = join(dir, 'opencode')
    writeFileSync(shim, '#!/bin/sh\nexec node "$(dirname "$0")/opencode.cjs" "$@"\n', 'utf8')
    chmodSync(shim, 0o755)
  }
  return dir
}

/**
 * An `opencode` on PATH that stays alive long enough to observe post-launcher survival.
 *
 * The stub records its own real pid before sleeping, so the test can distinguish the
 * Windows shim wrapper recorded by the crew from the node process that is the agent.
 */
function sleepingRunner(): string {
  const dir = temp('anvil-crew-race-long-runner-')
  writeFileSync(
    join(dir, 'opencode.cjs'),
    [
      'const args = process.argv.slice(2)',
      "if (args.includes('--version')) {",
      "  process.stdout.write('2.3.0\\n')",
      '  process.exit(0)',
      '}',
      "const { writeFileSync } = require('node:fs')",
      'const pidFile = process.env.ANVIL_FIXTURE_LONG_RUNNER_PID',
      'if (pidFile) writeFileSync(pidFile, String(process.pid))',
      'setTimeout(() => process.exit(0), 60000)',
      '',
    ].join('\n'),
    'utf8',
  )
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'opencode.cmd'), '@echo off\r\nnode "%~dp0opencode.cjs" %*\r\n', 'utf8')
  } else {
    const shim = join(dir, 'opencode')
    writeFileSync(shim, '#!/bin/sh\nexec node "$(dirname "$0")/opencode.cjs" "$@"\n', 'utf8')
    chmodSync(shim, 0o755)
  }
  return dir
}

/** A snapshot of one real claim, as the Office would have warmed it. */
function snapshotFor(
  repo: string,
  claimKey: string,
  branch: string,
  worktree: string,
  launchPending = false,
  ticketId = '1',
): object {
  const at = '2026-12-17T10:00:00.000Z'
  // The Office warms a slot with a real canonical root. A temporary directory may not be
  // canonical on its own (macOS /var -> /private/var, Windows 8.3 short names), and the
  // repository re-proof compares the resolved configured root against this pinned value.
  const canonicalRoot = realpathSync.native(repo)
  return {
    schemaVersion: 1,
    snapshotAt: at,
    slots: [
      {
        name: 'anvil',
        status: 'validated',
        configuredRoot: repo,
        canonicalRoot,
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
                  key: claimKey,
                  branch,
                  worktree,
                  present: true,
                  worktreeMembership: 'verified',
                  state: 'active',
                  agentPid: null,
                  agentAlive: false,
                  launchPending,
                  ticketRef: { provider: 'github', id: ticketId, key: claimKey, repository: 'tecruz/anvil' },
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
  }
}

/**
 * Wait until `pid` has published a contender against the bakery lock.
 *
 * This is the explicit protocol marker: registration (mkdir) and ticket publication are
 * atomic, so its presence proves the process reached the coordination point.
 */
async function waitForContender(options: {
  lockDir: string
  pid: number | undefined
  child: ManagedDispatchChild
  timeoutMs?: number
}): Promise<void> {
  assert.ok(options.pid !== undefined, 'the child has a pid')
  const prefix = `${String(options.pid)}-`
  const deadline = Date.now() + (options.timeoutMs ?? 120_000)
  for (;;) {
    const entries = existsSync(options.lockDir) ? readdirSync(options.lockDir) : []
    if (entries.some((entry) => entry.startsWith(prefix))) return
    const settled = options.child.settled()
    if (settled !== null) {
      throw new Error(`the child exited before contending: code=${String(settled.code)} stderr=${settled.stderr}`)
    }
    if (Date.now() >= deadline) throw new Error('the child never published a lock contender')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Fixture {
  repo: string
  worktreeRoot: string
  orderHome: string
  lockDir: string
  crewScript: string
  officeScript: string
}

function fixture(): Fixture {
  const repo = makeRepo()
  const base = temp('anvil-crew-race-')
  const orderHome = join(base, 'orders')
  mkdirSync(orderHome, { recursive: true })
  const lockDir = join(orderHome, 'v1', 'locks', 'global.lock')
  const crewScript = join(base, 'crew.mjs')
  const officeScript = join(base, 'office.mjs')
  writeFileSync(
    crewScript,
    `
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { crewUp } from ${JSON.stringify(new URL('../../worktrees/src/crew.ts', import.meta.url).href)}
import { withCrewDispatchGuard } from ${JSON.stringify(new URL('../src/commands/crew.ts', import.meta.url).href)}

const waitFor = async (path) => {
  const deadline = Date.now() + 120000
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + path)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
writeFileSync(process.env.STARTED, '')
const ticket = JSON.parse(process.env.TICKET_JSON)
const result = await withCrewDispatchGuard(
  { repositoryRoot: process.env.REPO_ROOT, tickets: [ticket], timeoutMs: 120000 },
  async () =>
    crewUp({
      repoRoot: process.env.REPO_ROOT,
      tickets: [ticket],
      launch: true,
      runner: 'opencode',
      worktreeRoot: process.env.WT_ROOT,
      launcher: async () => {
        writeFileSync(process.env.LAUNCHING, '')
        if (process.env.BLOCK_RELEASE) await waitFor(process.env.BLOCK_RELEASE)
        // Independent lifetime bound: even if cleanup never reaches it, the stub exits
        // rather than running forever. Detached as the production launcher now is on every
        // platform, so the agent stands in for one that outlives the launcher.
        const child = spawn(
          process.execPath,
          ['-e', 'setTimeout(() => process.exit(0), 20000); setInterval(() => {}, 1000)'],
          { stdio: 'ignore', detached: true },
        )
        child.unref()
        writeFileSync(process.env.AGENT_PID, String(child.pid))
        return { pid: child.pid, detail: 'controlled agent' }
      },
    }),
)
writeFileSync(process.env.DONE, JSON.stringify({
  claims: result.claims.map((claim) => claim.key),
  launches: result.launches,
  failures: result.failures,
}))
`,
  )
  writeFileSync(
    officeScript,
    `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { launchDispatchOrder } from ${JSON.stringify(new URL('../src/office/dispatch-launch.ts', import.meta.url).href)}
import { verifyDispatchSelection, verifyRegisteredClaim, buildDispatchSelections, verifyDispatchRepository } from ${JSON.stringify(new URL('../src/office/dispatch-selections.ts', import.meta.url).href)}
import { prepareDispatchStore } from ${JSON.stringify(new URL('../src/office/dispatch-store.ts', import.meta.url).href)}

const waitFor = async (path) => {
  const deadline = Date.now() + 120000
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + path)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const snapshot = JSON.parse(readFileSync(process.env.SNAPSHOT_PATH, 'utf8'))
const selection = [...buildDispatchSelections(snapshot).selections.values()][0]
if (selection === undefined) throw new Error('no selection')
const store = prepareDispatchStore(process.env.REPO_ROOT, { ANVIL_ORDER_HOME: process.env.ORDER_HOME })
const containment = { ok: true, platform: 'linux', sandbox: 'bubblewrap', network: 'private-proxy', reason: null, code: null }
const result = await launchDispatchOrder({
  store,
  orderId: process.env.ORDER_ID,
  selection,
  command: { file: process.execPath, args: ['-e', '0'], cwd: selection.rootIdentity.path, env: { PATH: process.env.PATH ?? '' } },
  containment,
  agentVersion: '2.3.0',
  verifyTarget: () => verifyDispatchSelection(selection),
  verifyClaim: () => {
    const check = verifyRegisteredClaim(selection)
    return check.ok ? { ok: true } : { ok: false, detail: check.code }
  },
  run: async () => {
    if (process.env.RUN_MODE === 'refuse') throw new Error('the run must not start for a live agent')
    writeFileSync(process.env.HOLDING, '')
    await waitFor(process.env.HOLD_RELEASE)
    if (process.env.RUN_MODE === 'uncertain') throw new Error('unknown transport failure')
    return { exitCode: 0 }
  },
})
writeFileSync(process.env.OFFICE_DONE, JSON.stringify({
  ...result,
  repoCheck: result.outcome === 'REFUSED' ? await verifyDispatchRepository(selection) : null,
}))
`,
  )
  return { repo, worktreeRoot: join(base, 'worktrees'), orderHome, lockDir, crewScript, officeScript }
}

function startCrew(item: Fixture, env: Record<string, string | undefined>): ManagedDispatchChild {
  return startDispatchChild({
    file: process.execPath,
    args: [item.crewScript],
    env: {
      ...process.env,
      REPO_ROOT: item.repo,
      WT_ROOT: item.worktreeRoot,
      ANVIL_ORDER_HOME: item.orderHome,
      ANVIL_CONFIG_HOME: join(item.orderHome, 'config'),
      TICKET_JSON: JSON.stringify(ticket('gh-1', '1')),
      ...env,
    },
    role: 'crew launch',
  })
}

function startOffice(item: Fixture, env: Record<string, string | undefined>): ManagedDispatchChild {
  return startDispatchChild({
    file: process.execPath,
    args: [item.officeScript],
    env: {
      ...process.env,
      REPO_ROOT: item.repo,
      ORDER_HOME: item.orderHome,
      ...env,
    },
    role: 'Office launch',
  })
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

describe('crew launch versus Office dispatch coordination', { concurrency: false }, () => {
  test('Office first: the real crew up --launch CLI refuses a retained dispatch hold', {
    timeout: 180_000,
  }, async (t) => {
    const item = fixture()
    // One claim, shared by the Office dispatch and the crew CLI: both name ticket gh-1.
    const claim = await claimTicket({
      repoRoot: item.repo,
      ticket: ticket('gh-1', '1'),
      worktreeRoot: item.worktreeRoot,
    })
    const snapshot = snapshotFor(item.repo, claim.claim.key, claim.claim.branch, claim.claim.worktreePath, false, '1')
    const selection = [...buildDispatchSelections(snapshot as never).selections.values()][0]
    assert.ok(selection)
    const store = prepareDispatchStore(item.repo, { ANVIL_ORDER_HOME: item.orderHome })
    const order = createOrder({ store, target: selection, instruction: 'Hold the coordination point.' })
    transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
    const snapshotPath = join(item.orderHome, 'snapshot.json')
    writeFileSync(snapshotPath, JSON.stringify(snapshot))

    const holding = join(item.orderHome, 'office-holding')
    const holdRelease = join(item.orderHome, 'office-release')
    const officeDone = join(item.orderHome, 'office-done')
    const ghDir = ghOnPath()

    const children: ManagedDispatchChild[] = []
    await withDispatchChildren(children, async () => {
      const office = startOffice(item, {
        SNAPSHOT_PATH: snapshotPath,
        ORDER_ID: order.orderId,
        RUN_MODE: 'uncertain',
        HOLDING: holding,
        HOLD_RELEASE: holdRelease,
        OFFICE_DONE: officeDone,
      })
      children.push(office)
      await waitForMarker({ path: holding, child: office, timeoutMs: 120_000, signal: t.signal })

      // The real CLI entry point, not a hand-assembled guard around crewUp. A controlled
      // runner records any attempted invocation: the refusal must happen before one.
      const runnerLog = join(item.orderHome, 'runner-invocations.log')
      const runnerDir = recordingRunner(runnerLog)
      const crew = startDispatchChild({
        file: process.execPath,
        args: [
          join(import.meta.dirname, '..', 'src', 'main.ts'),
          'crew',
          'up',
          '--launch',
          '--tickets',
          'gh-1',
          '--json',
        ],
        cwd: item.repo,
        env: {
          ...process.env,
          NO_COLOR: '1',
          PATH: `${runnerDir}${delimiter}${ghDir}${delimiter}${process.env.PATH ?? ''}`,
          ANVIL_ORDER_HOME: item.orderHome,
          ANVIL_CONFIG_HOME: join(item.orderHome, 'config'),
        },
        role: 'crew up --launch CLI',
      })
      children.push(crew)
      // It reached the coordination point while the Office still owns the lock.
      await waitForContender({ lockDir: item.lockDir, pid: crew.child.pid, child: crew })

      writeFileSync(holdRelease, '')
      await office.succeededWithin(120_000, t.signal)
      const crewResult = await crew.closedWithin(120_000, t.signal)
      assert.notEqual(crewResult.code, 0, 'a refused launch is not a success')
      const refusal = JSON.parse(crewResult.stdout) as {
        ok?: boolean
        error?: { message?: string; details?: { orderId?: string; state?: string } }
      }
      assert.equal(refusal.ok, false)
      assert.match(
        refusal.error?.message ?? '',
        /Refusing to launch a crew/,
        'the refusal comes from the dispatch coordination point, not a claim collision',
      )
      assert.equal(refusal.error?.details?.orderId, order.orderId, 'the refusal names the retained order')
      assert.equal(refusal.error?.details?.state, 'DISPATCHED-UNCERTAIN', 'the refusal names its state')
      assert.equal(existsSync(runnerLog), false, 'no runner invocation may be attempted before the refusal')
    })

    // The Office kept its durable hold: an ambiguous run is not a resolved outcome.
    const office = readJson<{ outcome: string; detail: string }>(officeDone)
    assert.equal(office.outcome, 'UNCERTAIN')
    assert.equal(office.detail, 'ambiguous-outcome')
    const after = readOrder(store, order.orderId)
    assert.equal(after.state === 'present' ? after.order.state : after.state, 'DISPATCHED-UNCERTAIN')
    const block = readDispatchBlock(store, order.claimIdentity)
    assert.equal(block.state, 'present')
    assert.equal(block.state === 'present' ? block.block.orderId : null, order.orderId)
    // The original claim is untouched, and no second agent was recorded.
    const claims = readClaims(item.repo).claims.filter((entry) => entry.key === 'gh-1')
    assert.equal(claims.length, 1)
    assert.equal(claims[0]?.branch, claim.claim.branch)
    assert.equal(claims[0]?.worktreePath, claim.claim.worktreePath)
    assert.equal(claims[0]?.agent, undefined)
  })

  test('agent survives after the crew up --launch process exits', {
    skip: process.platform !== 'win32',
    timeout: 180_000,
  }, async (t) => {
    const item = fixture()
    const runnerLog = join(item.orderHome, 'agent-self-pid')
    const runnerDir = sleepingRunner()
    const ghDir = ghOnPath()
    const configHome = join(item.orderHome, 'config')
    mkdirSync(configHome, { recursive: true })
    writeFileSync(
      join(configHome, 'anvil.config.json'),
      JSON.stringify({ schemaVersion: 1, git: { worktreeRoot: item.worktreeRoot } }),
    )
    let recordedPid: number | undefined
    let selfPid: number | undefined
    try {
      const crew = startDispatchChild({
        file: process.execPath,
        args: [
          join(import.meta.dirname, '..', 'src', 'main.ts'),
          'crew',
          'up',
          '--launch',
          '--tickets',
          'gh-1',
          '--json',
        ],
        cwd: item.repo,
        env: {
          ...process.env,
          NO_COLOR: '1',
          PATH: `${runnerDir}${delimiter}${ghDir}${delimiter}${process.env.PATH ?? ''}`,
          ANVIL_ORDER_HOME: item.orderHome,
          ANVIL_CONFIG_HOME: configHome,
          ANVIL_FIXTURE_LONG_RUNNER_PID: runnerLog,
        },
        role: 'crew up --launch CLI',
      })
      await withDispatchChildren([crew], async () => {
        const result = await crew.succeededWithin(120_000, t.signal)
        assert.equal(result.code, 0, `crew up failed: ${result.stderr}`)
      })
      // The CLI process is gone before either liveness observation below.
      const deadline = Date.now() + 30_000
      while (!existsSync(runnerLog)) {
        if (Date.now() >= deadline) throw new Error('the runner never recorded its own pid')
        await sleep(25)
      }
      selfPid = Number(readFileSync(runnerLog, 'utf8').trim())
      assert.ok(Number.isInteger(selfPid) && selfPid > 0, 'the runner recorded a pid')
      agents.add(selfPid)
      const claim = readClaims(item.repo).claims.find((entry) => entry.key === 'gh-1')
      assert.ok(claim !== undefined, 'crew up recorded the claim')
      recordedPid = claim.agent?.pid
      assert.ok(
        typeof recordedPid === 'number' && Number.isInteger(recordedPid) && recordedPid > 0,
        'crew up recorded the agent pid',
      )
      agents.add(recordedPid)
      assert.equal(probeProcessLiveness(selfPid), 'alive', 'the agent process outlives the launcher')
      assert.equal(probeProcessLiveness(recordedPid), 'alive', 'the recorded agent pid outlives the launcher')
    } finally {
      if (selfPid !== undefined) await stopAgentPid(runnerLog)
      if (recordedPid !== undefined && agents.has(recordedPid)) {
        await stopProcess(recordedPid)
        agents.delete(recordedPid)
      }
    }
  })

  test('crew first: the durable reservation and recorded PID make the Office refuse the live agent', {
    timeout: 180_000,
  }, async (t) => {
    const item = fixture()
    const started = join(item.orderHome, 'crew-started')
    const launching = join(item.orderHome, 'crew-launching')
    const crewDone = join(item.orderHome, 'crew-done')
    const agentPidFile = join(item.orderHome, 'agent-pid')
    const blockRelease = join(item.orderHome, 'crew-release')
    const officeDone = join(item.orderHome, 'office-done')

    const children: ManagedDispatchChild[] = []
    try {
      await withDispatchChildren(children, async () => {
        const crew = startCrew(item, {
          STARTED: started,
          LAUNCHING: launching,
          DONE: crewDone,
          AGENT_PID: agentPidFile,
          BLOCK_RELEASE: blockRelease,
        })
        children.push(crew)
        await waitForMarker({ path: launching, child: crew, timeoutMs: 120_000, signal: t.signal })
        // Durable reservation before any PID exists.
        const during = readClaims(item.repo).claims.find((entry) => entry.key === 'gh-1')
        assert.equal(during?.agent?.launchPending, true)
        assert.equal(during?.agent?.pid, undefined)
        assert.ok(during !== undefined)

        // Build the Office selection from a snapshot taken just before the reservation: the
        // page's picture is stale by design, and the launch must revalidate the live registry.
        const snapshot = snapshotFor(item.repo, during.key, during.branch, during.worktreePath, false, during.ticket.id)
        const selection = [...buildDispatchSelections(snapshot as never).selections.values()][0]
        assert.ok(selection)
        const store = prepareDispatchStore(item.repo, { ANVIL_ORDER_HOME: item.orderHome })
        const order = createOrder({ store, target: selection, instruction: 'Must refuse a live agent.' })
        transitionOrder({ store, orderId: order.orderId, to: 'LAUNCH-APPROVED' })
        const snapshotPath = join(item.orderHome, 'snapshot.json')
        writeFileSync(snapshotPath, JSON.stringify(snapshot))

        // The Office process reaches the same lock while the crew still holds it.
        const office = startOffice(item, {
          SNAPSHOT_PATH: snapshotPath,
          ORDER_ID: order.orderId,
          RUN_MODE: 'refuse',
          OFFICE_DONE: officeDone,
        })
        children.push(office)
        await waitForContender({ lockDir: item.lockDir, pid: office.child.pid, child: office })

        // Let the launcher finish: it records the real detached child PID and releases the
        // lock. The launcher may exit before the Office validates the recorded PID.
        writeFileSync(blockRelease, '')
        await crew.succeededWithin(120_000, t.signal)
        await office.succeededWithin(120_000, t.signal)
      })
    } finally {
      // The agent is detached from the crew handle, so it is stopped from its recorded pid
      // even when an assertion failed before any registration ran.
      await stopAgentPid(agentPidFile, launching)
    }

    const office = readJson<{ outcome: string; detail: string }>(officeDone)
    assert.equal(office.outcome, 'REFUSED')
    assert.equal(office.detail, 'claim-agent-alive')
    const claim = readClaims(item.repo).claims.find((entry) => entry.key === 'gh-1')
    assert.ok(claim !== undefined)
    assert.equal(claim.agent?.launchPending, undefined)
    assert.equal(typeof claim.agent?.pid, 'number')
  })
})

describe('agent pid discovery failures retain the temporary roots', () => {
  const localCleanup = (root: string): CrewCleanup => ({
    agents: new Set<number>(),
    failures: [],
    roots: [root],
  })

  test('a missing pid record after a launch attempt is retained', async () => {
    const root = temp('anvil-crew-pid-missing-')
    const marker = join(root, 'launching')
    writeFileSync(marker, '')
    const cleanup = localCleanup(root)
    await assert.rejects(() => stopAgentPid(join(root, 'agent.pid'), marker, cleanup), /no pid was recorded/)
    assert.equal(cleanup.failures.length, 1)
    await assert.rejects(() => cleanupCrewFixture(cleanup), /could not be confirmed/)
    assert.equal(existsSync(root), true, 'an unresolved discovery keeps the root')
    rmSync(root, { recursive: true, force: true })
  })

  test('a malformed pid record is retained', async () => {
    const root = temp('anvil-crew-pid-malformed-')
    writeFileSync(join(root, 'agent.pid'), 'not-a-pid\n')
    const cleanup = localCleanup(root)
    await assert.rejects(() => stopAgentPid(join(root, 'agent.pid'), undefined, cleanup), /malformed/)
    assert.equal(cleanup.failures.length, 1)
    await assert.rejects(() => cleanupCrewFixture(cleanup), /could not be confirmed/)
    assert.equal(existsSync(root), true)
    rmSync(root, { recursive: true, force: true })
  })

  test('an unreadable pid record is retained instead of throwing past the failure record', async () => {
    const root = temp('anvil-crew-pid-unreadable-')
    const path = join(root, 'agent.pid')
    // A directory fails readFileSync on every platform, including Windows and root.
    mkdirSync(path)
    const cleanup = localCleanup(root)
    await assert.rejects(() => stopAgentPid(path, undefined, cleanup), /could not be read/)
    assert.equal(cleanup.failures.length, 1)
    await assert.rejects(() => cleanupCrewFixture(cleanup), /could not be confirmed/)
    assert.equal(existsSync(root), true)
    rmSync(root, { recursive: true, force: true })
  })
})
