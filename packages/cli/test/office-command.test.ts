/**
 * The real `anvil dashboard --office` command: flag validation, startup, config/theme
 * selection, listener lifetime, cross-listener isolation and the Work hand-off.
 *
 * Fixtures live under the OS temp directory and are removed afterwards. Nothing here uses a
 * fixed port: every listener asks the OS for one.
 */

import assert from 'node:assert/strict'
import { type ChildProcessByStdio, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer as createNetServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { PassThrough, Writable } from 'node:stream'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import { parseCliArgs } from '@anvil/core'
import { createDashboardServer, createOfficeServer, OFFICE_SLOT_NAMES, type OfficeSnapshot } from '@anvil/dashboard'
import { readOfficeConfig } from '../src/office/config.ts'
import { createOrder, prepareDispatchStore, readOrder, transitionOrder } from '../src/office/dispatch-store.ts'
import { officeStartupNote, startOffice } from '../src/office/launch.ts'
import { parseOfficeOptions } from '../src/office/options.ts'
import { createOfficeGitFixture, type OfficeGitFixture } from './helpers/office-git.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const SOURCE_ENTRY = resolve(TEST_DIR, '..', 'src', 'main.ts')
const SIGNAL_CHILD = resolve(TEST_DIR, 'helpers', 'office-signal-child.ts')

type StartedChild = ChildProcessByStdio<null, Readable, Readable>

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(directory)
  return directory
}

function isolated(): OfficeGitFixture {
  return createOfficeGitFixture(temp('anvil-office-command-git-'))
}

function makeRepo(git: OfficeGitFixture['git'], directory: string, origin: string | null): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main')
  git(directory, 'config', 'user.email', 'test@example.com')
  git(directory, 'config', 'user.name', 'Test')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  if (origin !== null) git(directory, 'remote', 'add', 'origin', origin)
  return realpathSync.native(directory)
}

function originFor(slot: string): string {
  return `https://github.com/tecruz/${slot}`
}

/** Direct launch tests inject a read-only source runner; validation still uses real Git. */
const fakeInvoke = async (): Promise<{ exitCode: number; stdout: string; stderr: string }> => ({
  exitCode: 0,
  stdout: JSON.stringify({
    ok: true,
    data: { grade: 'A', degraded: [], warnings: [], suggestions: [], crew: [] },
  }),
  stderr: '',
})

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(45)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes[24] = 8
  bytes[25] = 6
  bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)) >>> 0, 29)
  bytes.writeUInt32BE(0, 33)
  bytes.write('IEND', 37, 'ascii')
  bytes.writeUInt32BE(crc32(bytes.subarray(37, 41)) >>> 0, 41)
  return bytes
}

function writeTheme(configHome: string, id: string, name: string): void {
  const directory = join(configHome, 'themes', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'theme.json'),
    JSON.stringify({ version: 1, name, labels: { presidency: name } }),
    'utf8',
  )
  writeFileSync(join(directory, 'office.png'), png(512, 512))
}

function writeOffice(configHome: string, value: unknown): void {
  mkdirSync(configHome, { recursive: true })
  writeFileSync(join(configHome, 'office.json'), JSON.stringify(value), 'utf8')
}

interface GitTrace {
  env(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv
  events(): Array<Record<string, unknown>>
}

/**
 * Trace the real Git executable with trace2 events.
 *
 * Git writes one event file per process when the destination is a directory, so concurrent
 * validation and source reads cannot interleave. A `def_repo` event names the worktree Git
 * resolved for that process, which proves whether the launch checkout was queried on every
 * platform without relying on a shell wrapper that `execFile` cannot start on Windows.
 */
function gitTrace(): GitTrace {
  const directory = temp('anvil-office-command-trace-')
  return {
    env(base) {
      return { ...base, GIT_TRACE2_EVENT: directory }
    },
    events() {
      const events: Array<Record<string, unknown>> = []
      for (const entry of readdirSync(directory)) {
        const text = readFileSync(join(directory, entry), 'utf8')
        for (const line of text.split(/\r?\n/)) {
          if (line.trim() === '') continue
          events.push(JSON.parse(line) as Record<string, unknown>)
        }
      }
      return events
    },
  }
}

interface StartedOffice {
  child: StartedChild
  url: string
  stdout(): string
  stderr(): string
}

function startCommand(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<StartedOffice> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [SOURCE_ENTRY, 'dashboard', ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`dashboard --office did not print a URL in 30s: ${stderr}\n${stdout}`))
      child.kill()
    }, 30_000)
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined) rejectPromise(error)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      const match = /http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s"']+/.exec(stdout)
      if (match !== null && !settled) {
        settled = true
        clearTimeout(timer)
        resolvePromise({ child, url: match[0], stdout: () => stdout, stderr: () => stderr })
      }
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => finish(error))
    child.on('exit', (code, signal) => {
      if (!settled) finish(new Error(`dashboard --office exited (${signal ?? code}): ${stderr}\n${stdout}`))
    })
  })
}

function startSignalChild(
  configHome: string,
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<{ child: StartedChild; url: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [SIGNAL_CHILD, configHome, root], {
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    }) as StartedChild
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`Office signal child did not print a URL in 30s: ${stderr}\n${stdout}`))
      child.kill()
    }, 30_000)
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined) rejectPromise(error)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      const match = /http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s"']+/.exec(stdout)
      if (match !== null && !settled) {
        settled = true
        clearTimeout(timer)
        resolvePromise({ child, url: match[0] })
      }
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => finish(error))
    child.on('exit', (code, signal) => {
      if (!settled) finish(new Error(`Office signal child exited (${signal ?? code}): ${stderr}\n${stdout}`))
    })
  })
}

function waitExit(child: StartedChild): Promise<{ code: number | null; signal: string | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }
  return new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
}

async function stop(child: StartedChild): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = waitExit(child)
  child.kill()
  await exited
}

function portFromUrl(url: URL | string): number {
  const parsed = typeof url === 'string' ? new URL(url) : url
  return Number(parsed.port)
}

async function assertPortClosed(port: number): Promise<void> {
  await new Promise<void>((resolveClosed, rejectClosed) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      rejectClosed(new Error(`port ${port} is still listening`))
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' || error.code === 'EHOSTUNREACH') {
        resolveClosed()
        return
      }
      rejectClosed(error)
    })
  })
}

interface OfficeSnapshotBody extends OfficeSnapshot {
  presentation: { themeId: string | null; name: string | null; labels: Record<string, string>; notices: string[] }
}

async function officeSession(url: string): Promise<{ cookie: string; snapshot: OfficeSnapshotBody }> {
  const boot = await fetch(url, { redirect: 'manual' })
  assert.equal(boot.status, 302, await boot.clone().text())
  const cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  assert.notEqual(cookie, '')
  const response = await fetch(new URL('/api/snapshot', url), { headers: { cookie } })
  assert.equal(response.status, 200, await response.clone().text())
  return { cookie, snapshot: (await response.json()) as OfficeSnapshotBody }
}

function slotByName(snapshot: OfficeSnapshot, name: string) {
  const slot = snapshot.slots.find((candidate) => candidate.name === name)
  assert.ok(slot, `missing ${name} slot`)
  return slot
}

function usageAttempt(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [SOURCE_ENTRY, 'dashboard', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  })
}

describe('the Office command flags', () => {
  test('rejects the documented invalid combinations with exit 2', () => {
    const cwd = temp('anvil-office-command-flags-')
    const cases: Array<{ label: string; args: string[]; message: RegExp }> = [
      {
        label: '--office with --repo',
        args: ['--office', '--repo', cwd],
        message: /--office cannot be combined with --repo/,
      },
      {
        label: '--office with --single',
        args: ['--office', '--single'],
        message: /--office cannot be combined with --single/,
      },
      { label: 'slot without --office', args: ['--office-slot', `anvil=${cwd}`], message: /require --office/ },
      { label: 'theme without --office', args: ['--theme', 'harbour'], message: /require --office/ },
      {
        label: 'repeated slot',
        args: ['--office', '--office-slot', `anvil=${cwd}`, '--office-slot', `anvil=${cwd}`],
        message: /slot repeated/i,
      },
      {
        label: 'invalid slot id',
        args: ['--office', '--office-slot', `bad id=${cwd}`],
        message: /Invalid Office slot id/,
      },
      {
        label: 'missing equals',
        args: ['--office', '--office-slot', `anvil${cwd}`],
        message: /Invalid --office-slot/,
      },
      {
        label: 'empty root',
        args: ['--office', '--office-slot', 'anvil='],
        message: /root is empty/,
      },
      {
        label: 'relative root',
        args: ['--office', '--office-slot', 'anvil=relative/repo'],
        message: /absolute path/,
      },
      {
        label: 'tilde root is not expanded',
        args: ['--office', '--office-slot', 'anvil=~/repo'],
        message: /absolute path/,
      },
      { label: 'unexpected positional', args: ['--office', 'stray'], message: /Unexpected argument/ },
    ]
    // Isolate from the caller's office.json: once defaultView is "office", a slot or theme
    // flag without --office is a valid Office launch, and these cases would hang the suite.
    const env = { ...process.env, ANVIL_CONFIG_HOME: temp('anvil-office-flags-config-') }
    for (const entry of cases) {
      const result = usageAttempt(cwd, ['--json', ...entry.args], env)
      assert.equal(result.status, 2, `${entry.label}: ${result.stderr}\n${result.stdout}`)
      const envelope = JSON.parse(result.stdout.trim()) as { ok: boolean; error: { code: string; message: string } }
      assert.equal(envelope.ok, false, entry.label)
      assert.equal(envelope.error.code, 'USAGE', entry.label)
      assert.match(envelope.error.message, entry.message, entry.label)
    }
  })

  test('accepts a root containing = by splitting only at the first one', () => {
    const root = temp('anvil-office-command-equals-')
    const assignment = `anvil=${join(root, 'repo=with=equals')}`
    const args = parseCliArgs(['--office-slot', assignment], {
      'office-slot': { type: 'string', multiple: true },
    })
    const options = parseOfficeOptions(args)
    assert.equal(options.slots.find((slot) => slot.id === 'anvil')?.root, join(root, 'repo=with=equals'))
  })
})

describe('the Office command startup', () => {
  test('starts outside Git and inside an unlisted checkout without querying the launch directory', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-command-start-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const unlisted = makeRepo(fixture.git, join(root, 'unlisted'), originFor('anvil'))
    const bare = temp('anvil-office-command-outside-')
    const configHome = temp('anvil-office-command-start-config-')
    const trace = gitTrace()
    const env = trace.env({ ...fixture.env, ANVIL_CONFIG_HOME: configHome })

    const outside = await startCommand(bare, ['--office', '--office-slot', `anvil=${anvil}`, '--json'], env)
    try {
      const { snapshot } = await officeSession(outside.url)
      assert.equal(slotByName(snapshot, 'anvil').status, 'validated')
      // A flags-only launch has exactly the one slot it named, not a padded fixed board.
      assert.equal(snapshot.slots.length, 1)
    } finally {
      await stop(outside.child)
    }

    const inside = await startCommand(unlisted, ['--office', '--office-slot', `anvil=${anvil}`, '--json'], env)
    try {
      const { snapshot } = await officeSession(inside.url)
      assert.equal(slotByName(snapshot, 'anvil').status, 'validated')
    } finally {
      await stop(inside.child)
    }

    const events = trace.events()
    assert.ok(events.length > 0, 'expected Git trace2 events from the configured root')
    const worktrees: string[] = []
    for (const event of events) {
      if (event.event !== 'def_repo' || typeof event.worktree !== 'string') continue
      try {
        worktrees.push(realpathSync.native(event.worktree))
      } catch {
        worktrees.push(event.worktree)
      }
    }
    assert.ok(worktrees.includes(anvil), `expected Git to inspect the configured root: ${JSON.stringify(worktrees)}`)
    assert.equal(
      worktrees.some((worktree) => worktree === unlisted),
      false,
      `portfolio startup queried the launch checkout: ${JSON.stringify(worktrees)}`,
    )
  })

  test('prints one tokenized URL in text and --json, and serves the snapshot through it', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-command-output-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const configHome = temp('anvil-office-command-output-config-')
    const env = { ...fixture.env, ANVIL_CONFIG_HOME: configHome }

    const json = await startCommand(root, ['--office', '--office-slot', `anvil=${anvil}`, '--json'], env)
    try {
      const envelope = JSON.parse(json.stdout().trim()) as {
        ok: boolean
        data: {
          url: string
          office: boolean
          slots: Array<{ id: string; root: string | null }>
          themeId: string | null
        }
      }
      assert.equal(envelope.ok, true)
      assert.equal(envelope.data.office, true)
      assert.equal(envelope.data.url, json.url)
      assert.equal(envelope.data.slots.find((slot) => slot.id === 'anvil')?.root, anvil)
      assert.equal(envelope.data.themeId, null)
      const { snapshot } = await officeSession(json.url)
      assert.equal(slotByName(snapshot, 'anvil').status, 'validated')
    } finally {
      await stop(json.child)
    }

    const text = await startCommand(root, ['--office', '--office-slot', `anvil=${anvil}`], env)
    try {
      assert.match(text.stdout(), /^office http:\/\/127\.0\.0\.1:/m)
      assert.match(text.stdout(), /mode\s+portfolio/)
      assert.doesNotMatch(text.stdout(), /\btoken\s+[A-Za-z0-9_-]{16,}/)
      const { snapshot } = await officeSession(text.url)
      assert.equal(slotByName(snapshot, 'anvil').status, 'validated')
    } finally {
      await stop(text.child)
    }
  })

  test('a bind failure exits 1 with a stable structured error and leaves no listener', {
    timeout: 60_000,
  }, async () => {
    const fixture = isolated()
    const configHome = temp('anvil-office-command-bind-config-')
    const blocker = createServerForTest()
    try {
      await blocker.listen()
      const result = spawnSync(
        process.execPath,
        [SOURCE_ENTRY, 'dashboard', '--office', '--port', String(blocker.port), '--json'],
        {
          cwd: temp('anvil-office-command-bind-'),
          env: { ...fixture.env, ANVIL_CONFIG_HOME: configHome },
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        },
      )
      assert.equal(result.status, 1, result.stderr)
      const envelope = JSON.parse(result.stdout.trim()) as {
        ok: boolean
        error: { code: string; message: string; details?: { port?: number; systemCode?: string } }
      }
      assert.equal(envelope.ok, false)
      assert.equal(envelope.error.code, 'DASHBOARD_BIND_FAILED')
      assert.match(envelope.error.message, /Could not start the Office listener/)
      assert.equal(envelope.error.details?.port, blocker.port)
      assert.match(envelope.error.details?.systemCode ?? '', /EADDRINUSE|EACCES/)
    } finally {
      await blocker.close()
    }
  })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(`${signal} closes the listener and returns the signal status`, {
      timeout: 120_000,
    }, async () => {
      const fixture = isolated()
      const root = temp(`anvil-office-command-${signal.toLowerCase()}-`)
      const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
      const configHome = temp(`anvil-office-command-${signal.toLowerCase()}-config-`)
      const expected = signal === 'SIGINT' ? 130 : 143

      if (process.platform === 'win32') {
        // Windows child.kill cannot deliver SIGINT/SIGTERM to the handlers. Start the launch
        // in a child and ask it to emit the signal, so the registered shutdown path runs.
        const started = await startSignalChild(configHome, anvil, {
          ...fixture.env,
          ANVIL_CONFIG_HOME: configHome,
        })
        try {
          const port = portFromUrl(started.url)
          const exited = waitExit(started.child)
          assert.ok(started.child.send)
          started.child.send(signal)
          const result = await exited
          assert.equal(result.code, expected)
          await assertPortClosed(port)
        } finally {
          await stop(started.child)
        }
        return
      }

      const started = await startCommand(root, ['--office', '--office-slot', `anvil=${anvil}`, '--json'], {
        ...fixture.env,
        ANVIL_CONFIG_HOME: configHome,
      })
      try {
        const port = portFromUrl(started.url)
        const exited = waitExit(started.child)
        started.child.kill(signal)
        const result = await exited
        assert.equal(result.code, expected)
        await assertPortClosed(port)
      } finally {
        await stop(started.child)
      }
    })
  }
})

describe('the Office opt-in main view (ADR-0032)', () => {
  test('a usage error that names --office still never queries the launch checkout', () => {
    const fixture = isolated()
    const root = temp('anvil-office-optin-usage-')
    const unlisted = makeRepo(fixture.git, join(root, 'unlisted'), originFor('anvil'))
    const trace = gitTrace()
    const env = trace.env({ ...fixture.env, ANVIL_CONFIG_HOME: temp('anvil-office-optin-usage-config-') })
    const result = usageAttempt(unlisted, ['--json', '--office', '--single'], env)
    assert.equal(result.status, 2, `${result.stderr}\n${result.stdout}`)
    const envelope = JSON.parse(result.stdout.trim()) as { error: { code: string } }
    assert.equal(envelope.error.code, 'USAGE')
    const worktrees: string[] = []
    for (const event of trace.events()) {
      if (event.event !== 'def_repo' || typeof event.worktree !== 'string') continue
      try {
        worktrees.push(realpathSync.native(event.worktree))
      } catch {
        worktrees.push(event.worktree)
      }
    }
    assert.equal(
      worktrees.some((worktree) => worktree === unlisted),
      false,
      `an --office usage error queried the launch checkout: ${JSON.stringify(worktrees)}`,
    )
  })

  test('an Office-only flag with --single gets a hint that does not recommend the Office preference', () => {
    const cwd = temp('anvil-office-optin-hint-')
    const env = { ...process.env, ANVIL_CONFIG_HOME: temp('anvil-office-optin-hint-config-') }
    const single = usageAttempt(cwd, ['--json', '--single', '--theme', 'harbour'], env)
    assert.equal(single.status, 2)
    const singleEnvelope = JSON.parse(single.stdout.trim()) as { error: { message: string; hint?: string } }
    assert.match(singleEnvelope.error.message, /require --office/)
    assert.match(singleEnvelope.error.hint ?? '', /Drop --single/)
    assert.doesNotMatch(singleEnvelope.error.hint ?? '', /defaultView/)
    const bare = usageAttempt(cwd, ['--json', '--theme', 'harbour'], env)
    assert.equal(bare.status, 2)
    const bareEnvelope = JSON.parse(bare.stdout.trim()) as { error: { hint?: string } }
    assert.match(bareEnvelope.error.hint ?? '', /defaultView/)
    const withRepo = usageAttempt(cwd, ['--json', '--repo', cwd, '--theme', 'harbour'], env)
    assert.equal(withRepo.status, 2)
    const repoEnvelope = JSON.parse(withRepo.stdout.trim()) as { error: { hint?: string } }
    assert.match(repoEnvelope.error.hint ?? '', /cannot be combined with --repo|Drop the Office-only flags/)
    assert.doesNotMatch(repoEnvelope.error.hint ?? '', /Pass --office/)
  })

  test('a bare dashboard opens the Office from defaultView and skips launch-directory discovery', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-optin-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const unlisted = makeRepo(fixture.git, join(root, 'unlisted'), originFor('anvil'))
    const configHome = temp('anvil-office-optin-config-')
    writeOffice(configHome, { version: 1, slots: { anvil }, defaultView: 'office' })
    const trace = gitTrace()
    const env = trace.env({ ...fixture.env, ANVIL_CONFIG_HOME: configHome })

    const outside = temp('anvil-office-optin-outside-')
    const started = await startCommand(outside, ['--json'], env)
    try {
      const envelope = JSON.parse(started.stdout().trim()) as {
        ok: boolean
        data: { url: string; office: boolean; slots: Array<{ id: string; root: string | null }> }
      }
      assert.equal(envelope.ok, true)
      assert.equal(envelope.data.office, true)
      assert.equal(envelope.data.slots.find((slot) => slot.id === 'anvil')?.root, anvil)
      const { snapshot } = await officeSession(started.url)
      assert.equal(slotByName(snapshot, 'anvil').status, 'validated')
    } finally {
      await stop(started.child)
    }

    const inside = await startCommand(unlisted, ['--json'], env)
    try {
      const envelope = JSON.parse(inside.stdout().trim()) as { data: { office: boolean } }
      assert.equal(envelope.data.office, true)
    } finally {
      await stop(inside.child)
    }

    const worktrees: string[] = []
    for (const event of trace.events()) {
      if (event.event !== 'def_repo' || typeof event.worktree !== 'string') continue
      try {
        worktrees.push(realpathSync.native(event.worktree))
      } catch {
        worktrees.push(event.worktree)
      }
    }
    assert.ok(worktrees.includes(anvil), `expected Git to inspect the configured root: ${JSON.stringify(worktrees)}`)
    assert.equal(
      worktrees.some((worktree) => worktree === unlisted),
      false,
      `a preference-selected Office launch queried the launch checkout: ${JSON.stringify(worktrees)}`,
    )
  })

  test('--single and --repo open the classic page quietly even when office.json selects the Office', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-optin-override-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const target = makeRepo(fixture.git, join(root, 'target'), originFor('anvil'))
    const configHome = temp('anvil-office-optin-override-config-')
    writeOffice(configHome, { version: 1, slots: { anvil }, defaultView: 'office' })
    const env = { ...fixture.env, ANVIL_CONFIG_HOME: configHome }

    for (const args of [
      ['--json', '--single'],
      ['--json', '--repo', target],
    ]) {
      const started = await startCommand(anvil, args, env)
      try {
        const envelope = JSON.parse(started.stdout().trim()) as {
          data: { url: string; office?: boolean; repository?: string }
        }
        assert.equal(envelope.data.office, undefined, args.join(' '))
        assert.equal(typeof envelope.data.repository, 'string', args.join(' '))
      } finally {
        await stop(started.child)
      }
    }

    const text = await startCommand(anvil, ['--repo', target], env)
    try {
      // No notice of any kind: the hand-off launch prints exactly the classic output.
      assert.match(text.stdout(), /^dashboard http:/)
      assert.doesNotMatch(text.stdout(), /office\.json|preference is unknown/i)
    } finally {
      await stop(text.child)
    }
  })

  test('--office wins over the preference, and Office flags work when the preference selects the Office', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-optin-flags-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const flagAnvil = makeRepo(fixture.git, join(root, 'flag-anvil'), originFor('anvil'))
    const configHome = temp('anvil-office-optin-flags-config-')
    writeTheme(configHome, 'harbour', 'Harbour')
    writeOffice(configHome, { version: 1, slots: { anvil }, defaultView: 'single' })
    const env = { ...fixture.env, ANVIL_CONFIG_HOME: configHome }

    const forced = await startCommand(root, ['--json', '--office', '--office-slot', `anvil=${anvil}`], env)
    try {
      const envelope = JSON.parse(forced.stdout().trim()) as {
        data: { office: boolean; slots: Array<{ id: string; root: string | null }> }
      }
      assert.equal(envelope.data.office, true)
      assert.equal(envelope.data.slots.find((slot) => slot.id === 'anvil')?.root, anvil)
    } finally {
      await stop(forced.child)
    }

    writeOffice(configHome, { version: 1, slots: { anvil }, defaultView: 'office' })
    const preferred = await startCommand(
      root,
      ['--json', '--office-slot', `anvil=${flagAnvil}`, '--theme', 'harbour'],
      env,
    )
    try {
      const envelope = JSON.parse(preferred.stdout().trim()) as {
        data: { office: boolean; slots: Array<{ id: string; root: string | null }>; themeId: string | null }
      }
      assert.equal(envelope.data.office, true)
      assert.equal(envelope.data.slots.find((slot) => slot.id === 'anvil')?.root, flagAnvil)
      assert.equal(envelope.data.themeId, 'harbour')
    } finally {
      await stop(preferred.child)
    }
  })

  test('defaultView office with no slots starts with an empty board and says how to fill it', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const configHome = temp('anvil-office-optin-empty-config-')
    writeOffice(configHome, { version: 1, slots: {}, defaultView: 'office' })
    const env = { ...fixture.env, ANVIL_CONFIG_HOME: configHome }

    const started = await startCommand(temp('anvil-office-optin-empty-'), ['--json'], env)
    try {
      const envelope = JSON.parse(started.stdout().trim()) as {
        data: { office: boolean; notices: string[] }
      }
      assert.equal(envelope.data.office, true)
      assert.match(envelope.data.notices.join(' '), /No Office slots are configured/)
      const { snapshot } = await officeSession(started.url)
      assert.deepEqual(
        snapshot.slots.map((slot) => slot.status),
        [],
      )
    } finally {
      await stop(started.child)
    }
  })

  test('a broken office.json opens the classic page with a visible notice and never selects the Office', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-optin-broken-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const bare = temp('anvil-office-optin-broken-outside-')
    const configHome = temp('anvil-office-optin-broken-config-')
    mkdirSync(configHome, { recursive: true })
    writeFileSync(join(configHome, 'office.json'), '{ not json', 'utf8')
    const env = { ...fixture.env, ANVIL_CONFIG_HOME: configHome }

    const started = await startCommand(anvil, [], env)
    try {
      assert.match(started.stdout(), /office\.json rejected: /)
      assert.match(started.stdout(), /preference is unknown/)
      assert.match(started.stdout(), /^dashboard http:/m)
    } finally {
      await stop(started.child)
    }

    const outside = usageAttempt(bare, [], env)
    assert.equal(outside.status, 5, outside.stderr)
    assert.match(outside.stdout, /office\.json rejected: /)
    assert.match(outside.stderr, /Not inside a git repository/)
  })

  test('a bare dashboard with no office.json still opens the classic page and prints no notice', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-optin-classic-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const env = { ...fixture.env, ANVIL_CONFIG_HOME: temp('anvil-office-optin-classic-config-') }

    const json = await startCommand(anvil, ['--json'], env)
    try {
      const envelope = JSON.parse(json.stdout().trim()) as {
        data: { office?: boolean; repository?: string; notices?: unknown }
      }
      assert.equal(envelope.data.office, undefined)
      assert.equal(envelope.data.repository, anvil)
      assert.equal(envelope.data.notices, undefined)
    } finally {
      await stop(json.child)
    }

    const text = await startCommand(anvil, [], env)
    try {
      assert.match(text.stdout(), /^dashboard http:/)
      assert.doesNotMatch(text.stdout(), /office\.json|preference is unknown/i)
    } finally {
      await stop(text.child)
    }
  })

  test('the help names --single and defaultView', () => {
    const result = usageAttempt(temp('anvil-office-optin-help-'), ['--help'])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /--single/)
    assert.match(result.stdout, /defaultView/)
  })
})

function emptyOfficeSnapshot(): OfficeSnapshot {
  const at = '2026-12-04T10:00:00.000Z'
  return {
    schemaVersion: 1,
    snapshotAt: at,
    slots: OFFICE_SLOT_NAMES.map((name) => ({
      name,
      status: 'not-configured',
      configuredRoot: null,
      canonicalRoot: null,
      reason: null,
      youthAcademy: false,
      sources: {
        doctor: { status: 'not-run', data: null, error: null, argv: null, cwd: null, snapshotAt: at },
        plan: { status: 'not-run', data: null, error: null, argv: null, cwd: null, snapshotAt: at },
        crewStatus: { status: 'not-run', data: null, error: null, argv: null, cwd: null, snapshotAt: at },
      },
    })),
    themeId: null,
    notices: [],
  }
}

describe('Office listener isolation', () => {
  test('the Office token and cookie do not authorize the single-repo dashboard', async () => {
    const cwd = temp('anvil-office-command-isolation-')
    const office = await createOfficeServer({
      port: 0,
      token: 'office-only-token',
      theme: { themeId: null, name: null, labels: {}, atlas: Buffer.from('atlas'), notices: [] },
      loadSnapshot: async () => emptyOfficeSnapshot(),
    })
    const dashboard = await createDashboardServer({
      port: 0,
      token: 'dashboard-only-token',
      cwd,
      invoke: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }),
      readStaged: () => ({
        exists: false,
        createdAt: null,
        inputHash: null,
        files: [],
        summary: { files: 0, added: 0, removed: 0 },
      }),
      currentRevision: null,
    })
    try {
      const withOfficeCookie = await fetch(new URL('/api/snapshot', dashboard.url), {
        headers: { cookie: `${office.cookieName}=${office.token}` },
      })
      assert.equal(withOfficeCookie.status, 401)

      const withOfficeToken = await fetch(
        new URL(`/api/snapshot?token=${encodeURIComponent(office.token)}`, dashboard.url),
      )
      assert.equal(withOfficeToken.status, 401)

      const withDashboardCookie = await fetch(new URL('/api/snapshot', dashboard.url), {
        headers: { cookie: `${dashboard.cookieName}=${dashboard.token}` },
      })
      assert.equal(withDashboardCookie.status, 200)
    } finally {
      await office.close()
      await dashboard.close()
    }
  })

  test('MCP exposes no Office tool', { timeout: 60_000 }, () => {
    const request = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      '',
    ].join('\n')
    const result = spawnSync(process.execPath, [SOURCE_ENTRY, 'mcp'], {
      input: request,
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    })
    assert.equal(result.status, 0, result.stderr)
    const responses = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { id?: number; result?: { tools?: Array<{ name: string }> } })
    const listed = responses.find((response) => response.id === 2)
    assert.ok(listed?.result?.tools)
    assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), [
      'anvil_crew_status',
      'anvil_doctor',
      'anvil_plan',
    ])
    assert.equal(
      listed.result.tools.some((tool) => /office|dashboard|portfolio/i.test(tool.name)),
      false,
    )
  })
})

describe('the Work hand-off command', () => {
  test('a --repo root with spaces ignores inherited GIT_DIR and GIT_WORK_TREE', {
    timeout: 120_000,
  }, async () => {
    const fixture = isolated()
    const root = temp('anvil-office-command-handoff-')
    const target = makeRepo(fixture.git, join(root, 'repo with spaces'), originFor('anvil'))
    const decoy = makeRepo(fixture.git, join(root, 'decoy'), originFor('anvil'))
    const configHome = temp('anvil-office-command-handoff-config-')
    const env: NodeJS.ProcessEnv = {
      ...fixture.env,
      ANVIL_CONFIG_HOME: configHome,
      GIT_DIR: join(decoy, '.git'),
      GIT_WORK_TREE: decoy,
    }
    const started = await startCommand(root, ['--repo', target, '--json'], env)
    try {
      const boot = await fetch(started.url, { redirect: 'manual' })
      assert.equal(boot.status, 302)
      const cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      const response = await fetch(new URL('/api/snapshot', started.url), { headers: { cookie } })
      assert.equal(response.status, 200, await response.clone().text())
      const snapshot = (await response.json()) as {
        repository: { profile: { ok: boolean; data: { root?: string } | null } }
      }
      assert.equal(snapshot.repository.profile.ok, true)
      const reported = snapshot.repository.profile.data?.root ?? ''
      assert.equal(realpathSync.native(reported), target)
    } finally {
      await stop(started.child)
    }
  })
})

/** A tiny loopback listener used only to reserve a port for the bind-failure test. */
function createServerForTest(): { listen(): Promise<void>; close(): Promise<void>; readonly port: number } {
  let server: Server | null = null
  let port = 0
  return {
    listen() {
      server = createNetServer()
      return new Promise<void>((resolveListen, rejectListen) => {
        server?.once('error', rejectListen)
        server?.listen(0, '127.0.0.1', () => {
          const address = server?.address()
          port = address !== null && typeof address === 'object' ? address.port : 0
          resolveListen()
        })
      })
    },
    close() {
      return new Promise<void>((resolveClose, rejectClose) => {
        if (server === null) {
          resolveClose()
          return
        }
        server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)))
      })
    },
    get port() {
      return port
    },
  }
}

describe('Office config and theme selection', () => {
  test('reads office.json once, merges slot flags over file roots and keeps Youth marks', async () => {
    const fixture = isolated()
    const root = temp('anvil-office-command-precedence-')
    const fileAnvil = makeRepo(fixture.git, join(root, 'file-anvil'), originFor('anvil'))
    const flagAnvil = makeRepo(fixture.git, join(root, 'flag-anvil'), originFor('anvil'))
    const country = makeRepo(fixture.git, join(root, 'country'), originFor('CountryTracker'))
    const configHome = temp('anvil-office-command-precedence-config-')
    writeTheme(configHome, 'file-theme', 'File theme')
    writeOffice(configHome, {
      version: 1,
      slots: { anvil: fileAnvil, CountryTracker: country },
      youthAcademy: ['CountryTracker'],
      theme: 'file-theme',
    })

    let reads = 0
    const launched = await startOffice({
      configHome,
      slots: [{ id: 'anvil', root: flagAnvil }],
      env: fixture.env,
      installSignalHandlers: false,
      invoke: fakeInvoke,
      readConfig: (options) => {
        reads += 1
        return readOfficeConfig(options)
      },
    })
    try {
      assert.equal(reads, 1)
      const byId = (id: string) => launched.config.slots.find((slot) => slot.id === id)
      assert.equal(byId('anvil')?.root, flagAnvil)
      assert.equal(byId('CountryTracker')?.root, country)
      assert.deepEqual(launched.config.youthAcademy, ['CountryTracker'])
      assert.equal(launched.theme.themeId, 'file-theme')
      assert.equal(slotByName(launched.snapshot, 'anvil').canonicalRoot, flagAnvil)
      assert.equal(slotByName(launched.snapshot, 'CountryTracker').canonicalRoot, country)
      assert.equal(slotByName(launched.snapshot, 'CountryTracker').youthAcademy, true)
    } finally {
      await launched.close()
    }
  })

  test('a flag theme beats the file theme; a rejected flag falls back and keeps roots and marks', async () => {
    const fixture = isolated()
    const root = temp('anvil-office-command-theme-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const configHome = temp('anvil-office-command-theme-config-')
    writeTheme(configHome, 'file-theme', 'File theme')
    writeTheme(configHome, 'flag-theme', 'Flag theme')
    writeOffice(configHome, {
      version: 1,
      slots: { anvil },
      youthAcademy: ['anvil'],
      theme: 'file-theme',
    })

    const flag = await startOffice({
      configHome,
      slots: [],
      themeId: 'flag-theme',
      env: fixture.env,
      installSignalHandlers: false,
      invoke: fakeInvoke,
    })
    try {
      assert.equal(flag.theme.themeId, 'flag-theme')
      assert.equal(flag.theme.source, 'private')
      assert.equal(flag.theme.name, 'Flag theme')
      assert.deepEqual(flag.config.youthAcademy, ['anvil'])
      assert.equal(slotByName(flag.snapshot, 'anvil').status, 'validated')

      // The exported snapshot and the UI presentation must name the same selected theme,
      // never the overridden office.json value.
      const body = (await officeSession(flag.server.url)).snapshot
      assert.equal(body.themeId, 'flag-theme')
      assert.equal(body.presentation.themeId, 'flag-theme')
    } finally {
      await flag.close()
    }

    const rejected = await startOffice({
      configHome,
      slots: [],
      themeId: 'missing-theme',
      env: fixture.env,
      installSignalHandlers: false,
      invoke: fakeInvoke,
    })
    try {
      assert.equal(rejected.theme.themeId, null)
      assert.equal(rejected.theme.source, 'default')
      assert.match(rejected.theme.notices.join(' '), /using the default theme/)
      assert.deepEqual(rejected.config.youthAcademy, ['anvil'])
      assert.equal(slotByName(rejected.snapshot, 'anvil').status, 'validated')

      // A rejected override falls back to the default everywhere; the old file theme id
      // must not survive at the snapshot top level.
      const body = (await officeSession(rejected.server.url)).snapshot
      assert.equal(body.themeId, null)
      assert.equal(body.presentation.themeId, null)
    } finally {
      await rejected.close()
    }
  })

  test('a malformed file theme becomes a notice while roots and Youth marks survive', async () => {
    const fixture = isolated()
    const root = temp('anvil-office-command-file-theme-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const configHome = temp('anvil-office-command-file-theme-config-')
    writeOffice(configHome, {
      version: 1,
      slots: { anvil },
      youthAcademy: ['anvil'],
      theme: 'NOT A THEME',
    })

    const launched = await startOffice({
      configHome,
      slots: [],
      env: fixture.env,
      installSignalHandlers: false,
      invoke: fakeInvoke,
    })
    try {
      assert.equal(launched.theme.themeId, null)
      assert.equal(launched.theme.source, 'default')
      assert.match([...launched.configNotices, ...launched.theme.notices].join(' '), /theme ignored/)
      assert.equal(launched.config.slots.find((slot) => slot.id === 'anvil')?.root, anvil)
      assert.deepEqual(launched.config.youthAcademy, ['anvil'])
      assert.equal(slotByName(launched.snapshot, 'anvil').status, 'validated')
    } finally {
      await launched.close()
    }
  })

  test('dispatch is a session-only opt-in, and only with a terminal', async () => {
    const fixture = isolated()
    const root = temp('anvil-office-command-dispatch-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const configHome = temp('anvil-office-command-dispatch-config-')
    writeOffice(configHome, { version: 1, slots: { anvil } })
    const orderHome = temp('anvil-office-command-dispatch-orders-')
    const env = { ...fixture.env, ANVIL_ORDER_HOME: orderHome }

    // Off by default: the page is told dispatch is not offered.
    const off = await startOffice({ configHome, env, installSignalHandlers: false, invoke: fakeInvoke })
    try {
      assert.equal(off.dispatch, false)
      const body = (await officeSession(off.server.url)).snapshot as unknown as { dispatch: { enabled: boolean } }
      assert.equal(body.dispatch.enabled, false)
    } finally {
      await off.close()
    }

    // A pipe is not a review: no TTY, no dispatch, and nothing is left running.
    const piped = new PassThrough() as PassThrough & { isTTY?: boolean }
    await assert.rejects(
      startOffice({
        configHome,
        env,
        installSignalHandlers: false,
        invoke: fakeInvoke,
        dispatch: true,
        dispatchInput: piped,
        dispatchOutput: new Writable({ write: (_chunk, _encoding, callback) => callback() }),
      }),
      /dispatch needs an interactive terminal/,
    )
    // Refused before the store exists: a piped opt-in leaves no state behind.
    assert.equal(existsSync(join(orderHome, 'v1')), false, 'a piped refusal creates no order store')

    // A terminal turns it on for this session only.
    const tty = new PassThrough() as PassThrough & { isTTY?: boolean }
    tty.isTTY = true
    let written = ''
    const output = new Writable({
      write(chunk, _encoding, callback) {
        written += String(chunk)
        callback()
      },
    })
    const on = await startOffice({
      configHome,
      env,
      installSignalHandlers: false,
      invoke: fakeInvoke,
      dispatch: true,
      dispatchInput: tty,
      dispatchOutput: output,
    })
    try {
      assert.equal(on.dispatch, true)
      const body = (await officeSession(on.server.url)).snapshot as unknown as {
        dispatch: { enabled: boolean; approval: string; instructionChars: number; selections: unknown[] }
      }
      assert.equal(body.dispatch.enabled, true)
      assert.equal(body.dispatch.approval, 'terminal')
      assert.equal(body.dispatch.instructionChars, 2_000)
      // The fixture has no registered claims, so there is nothing to offer.
      assert.deepEqual(body.dispatch.selections, [])
    } finally {
      tty.end()
      await on.close()
    }
    assert.equal(written, '', 'nothing is printed until an order exists')
  })

  test('the startup note names dispatch only when it is on', () => {
    assert.match(officeStartupNote(false), /read-only/)
    assert.doesNotMatch(officeStartupNote(false), /Dispatch is on/)
    assert.match(officeStartupNote(true), /Dispatch is on for this session/)
    assert.match(officeStartupNote(true), /typed approval in this terminal/)
    assert.match(officeStartupNote(true), /may launch/)
    assert.match(officeStartupNote(true), /Linux only today/)
  })

  test('the startup note reports the specific reason a host cannot launch', () => {
    const note = officeStartupNote(true, {
      available: false,
      code: 'bubblewrap-unavailable',
      reason: 'bubblewrap is not installed or cannot run.',
    })
    assert.match(note, /this host cannot launch the agent/)
    assert.match(note, /bubblewrap-unavailable/)
    assert.match(note, /bubblewrap is not installed/)
    assert.doesNotMatch(note, /may launch/)

    const capable = officeStartupNote(true, { available: true, code: 'available', reason: null })
    assert.match(capable, /may launch/)
  })

  test('dispatch startup reconciles the order store; a read-only Office never touches it', async () => {
    const fixture = isolated()
    const root = temp('anvil-office-maintenance-')
    const anvil = makeRepo(fixture.git, join(root, 'anvil'), originFor('anvil'))
    const configHome = temp('anvil-office-maintenance-config-')
    writeOffice(configHome, { version: 1, slots: { anvil } })
    const orderHome = temp('anvil-office-maintenance-orders-')
    const env = { ...fixture.env, ANVIL_ORDER_HOME: orderHome }

    const store = prepareDispatchStore(anvil, env)
    const target = {
      slotId: 'anvil',
      repositoryRoot: anvil,
      claimKey: 'gh-42',
      branch: 'fixture',
      ticket: { provider: 'github', id: '42', key: 'gh-42' },
    }
    const old = new Date(Date.now() - 100 * 24 * 60 * 60_000)
    const makeOrder = (): string => createOrder({ store, target, instruction: 'Fixture only.', now: old }).orderId
    const pending = makeOrder()
    const cancelled = makeOrder()
    const unknown = makeOrder()
    const approved = makeOrder()
    transitionOrder({ store, orderId: cancelled, to: 'CANCELLED', now: old })
    transitionOrder({ store, orderId: approved, to: 'LAUNCH-APPROVED', now: old })
    for (const to of ['LAUNCH-APPROVED', 'DISPATCHED-UNCERTAIN', 'UNKNOWN'] as const) {
      transitionOrder({ store, orderId: unknown, to, now: old })
    }
    const stateOf = (id: string): string => {
      const read = readOrder(store, id)
      return read.state === 'present' ? read.order.state : read.state
    }

    // Read-only Office: it neither creates a store nor changes an existing order.
    const elsewhere = join(orderHome, 'untouched')
    const readOnly = await startOffice({
      configHome,
      env: { ...env, ANVIL_ORDER_HOME: elsewhere },
      installSignalHandlers: false,
      invoke: fakeInvoke,
    })
    try {
      assert.equal(existsSync(elsewhere), false, 'no order store is created without --dispatch')
      assert.equal(stateOf(pending), 'PENDING')
      assert.equal(stateOf(approved), 'LAUNCH-APPROVED', 'a read-only Office recovers nothing')
    } finally {
      await readOnly.close()
    }

    const tty = new PassThrough() as PassThrough & { isTTY?: boolean }
    tty.isTTY = true
    const launched = await startOffice({
      configHome,
      env,
      installSignalHandlers: false,
      invoke: fakeInvoke,
      dispatch: true,
      dispatchInput: tty,
      dispatchOutput: new PassThrough(),
    })
    try {
      assert.equal(stateOf(pending), 'EXPIRED', 'an overdue PENDING order expires at startup')
      assert.equal(stateOf(cancelled), 'absent', 'an old resolved terminal order is pruned')
      assert.equal(stateOf(unknown), 'UNKNOWN', 'an unresolved UNKNOWN order is kept')
      assert.equal(stateOf(approved), 'REFUSED', 'a blockless approval is recovered at startup')
    } finally {
      tty.end()
      await launched.close()
    }
  })
})
