/**
 * Cross-OS tests for the Windows job-object shepherd.
 *
 * The helper itself is Windows-only, but every decision around it -- capability, cache,
 * quoting, protocol, fallback -- is plain Node code and is tested here on every platform.
 * The real compiler and the real job object are exercised by the Windows-only tests at the
 * bottom, which log `ANVIL_JOB_PROBE` and `ANVIL_JOB_COMPILE_MS` for the evidence note.
 */

import assert from 'node:assert/strict'
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { promisify } from 'node:util'

import { runProcess, spawnArgv, systemTaskkillPath, windowsTreeKillMode } from '@anvil/core'
import { cancellationHooks } from '../src/exec.ts'
import {
  checkWindowsHelperPrivacy,
  decideWindowsTreeKill,
  ensureWindowsShepherd,
  evaluateWindowsHelperDacls,
  isInsideGitCheckout,
  parseWhoamiCsvSid,
  parseWindowsAclSave,
  parseWindowsDaclSddl,
  parseWindowsShepherdCommandLine,
  parseWindowsShepherdUnavailable,
  resetWindowsJobStateForTests,
  systemRootPath,
  verifyWindowsShepherd,
  WINDOWS_SHEPHERD_COMPILE_TIMEOUT_MS,
  WINDOWS_SHEPHERD_EXIT_CODE,
  WINDOWS_SHEPHERD_MARKER,
  WINDOWS_SHEPHERD_SOURCE,
  WINDOWS_SHEPHERD_SOURCE_SHA256,
  type WindowsDaclEntry,
  type WindowsShepherdResult,
  type WindowsShepherdTarget,
  windowsCommandLine,
  windowsCscCandidates,
  windowsHelperBaseKind,
  windowsHelperDir,
  windowsHelperLocation,
  windowsHelperPrivacyDetail,
  windowsQuoteArg,
  windowsShepherdCommandLine,
  windowsShepherdMarker,
  windowsShepherdNames,
  windowsTargetCommandLine,
} from '../src/windows-job.ts'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-windows-job-'))
  tempDirs.push(dir)
  return dir
}

function clearHooks(): void {
  delete cancellationHooks.spawn
  delete cancellationHooks.spawnTaskkill
  delete cancellationHooks.taskkillDeadlineMs
  delete cancellationHooks.shepherdDeadlineMs
  delete cancellationHooks.privacyGateBudgetMs
  delete cancellationHooks.killProcessGroup
  delete cancellationHooks.pidIsLive
  delete cancellationHooks.beforeKill
  delete cancellationHooks.platform
  delete cancellationHooks.warn
  delete cancellationHooks.prepareWindowsShepherd
  delete cancellationHooks.compileWindowsShepherd
  delete cancellationHooks.windowsCscPath
  delete cancellationHooks.checkWindowsHelperDir
  delete cancellationHooks.applyWindowsHelperDirAcl
  delete cancellationHooks.windowsEnv
  delete cancellationHooks.runWindowsTool
  delete cancellationHooks.windowsLstat
}

beforeEach(() => {
  resetWindowsJobStateForTests()
  clearHooks()
})

afterEach(() => {
  clearHooks()
  resetWindowsJobStateForTests()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function target(overrides: Partial<WindowsShepherdTarget> = {}): WindowsShepherdTarget {
  return {
    file: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['-e', '1'],
    isShim: false,
    resolvedPath: 'C:\\Program Files\\nodejs\\node.exe',
    ...overrides,
  }
}

function abortSignal(): AbortSignal {
  return new AbortController().signal
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

interface FakeChild {
  child: ChildProcess
  finish: (code: number, stdout?: string, stderr?: string) => void
  settle: (code: number | null, signal: NodeJS.Signals | null) => void
  onKill: (handler: () => void) => void
}

/** A ChildProcess-shaped object whose output and exit we control, for cross-OS retry tests. */
function fakeChild(): FakeChild {
  const emitter = new EventEmitter()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let killHandler: (() => void) | undefined

  const child = emitter as unknown as ChildProcess
  Object.assign(child, {
    stdout,
    stderr,
    stdin: null,
    pid: 4242,
    exitCode: null,
    signalCode: null,
  })
  child.kill = (() => {
    killHandler?.()
    return true
  }) as ChildProcess['kill']
  const mutable = child as unknown as { exitCode: number | null; signalCode: NodeJS.Signals | null }
  const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
    mutable.exitCode = code
    mutable.signalCode = signal
    emitter.emit('exit', code, signal)
    emitter.emit('close', code, signal)
  }

  return {
    child,
    settle,
    finish: (code, out = '', err = '') => {
      mutable.exitCode = code
      // Data is delivered directly so it cannot race the close event.
      if (out !== '') stdout.emit('data', out)
      if (err !== '') stderr.emit('data', err)
      emitter.emit('close', code, null)
    },
    onKill: (handler) => {
      killHandler = handler
    },
  }
}

/** Install the cache seams so `ensureWindowsShepherd` never touches a real compiler. */
function stubCache(options: { checkDir?: boolean; compile?: () => void } = {}): () => number {
  let compiles = 0
  cancellationHooks.applyWindowsHelperDirAcl = async () => {}
  cancellationHooks.windowsCscPath = () => 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  cancellationHooks.checkWindowsHelperDir = async () => options.checkDir ?? true
  cancellationHooks.compileWindowsShepherd = async (request) => {
    compiles += 1
    options.compile?.()
    writeFileSync(request.exePath, `helper-binary-${compiles}`, 'utf8')
  }
  return () => compiles
}

const TEST_USER_SID = 'S-1-5-21-111-222-333-1001'
const CLEAN_USER_DACL = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${TEST_USER_SID})`
const EVERYONE_MODIFY_DACL = 'D:PAI(A;OICI;FA;;;WD)'

/**
 * Install a fake System32 tool runner. `icacls /save` is simulated by writing the same
 * UTF-16LE BOM file the real tool writes, so the production parser is still exercised.
 */
function stubWindowsTool(
  options: {
    whoami?: string
    daclFor?: (path: string) => string
    onCall?: (file: string, args: string[]) => void
  } = {},
): void {
  cancellationHooks.runWindowsTool = async (file, args) => {
    options.onCall?.(file, args)
    if (/whoami\.exe$/i.test(file)) {
      return { stdout: options.whoami ?? `"DOMAIN\\user","${TEST_USER_SID}"\r\n`, stderr: '' }
    }
    if (/icacls\.exe$/i.test(file)) {
      const path = args[0] ?? ''
      const saveFile = args[2] ?? ''
      writeFileSync(saveFile, `\uFEFF${path}\r\n${options.daclFor?.(path) ?? CLEAN_USER_DACL}\r\n`, 'utf16le')
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected Windows tool: ${file}`)
  }
}

function stubWindowsLstat(existing: Iterable<string>, symlinks: Iterable<string> = []): void {
  const present = new Set(existing)
  const links = new Set(symlinks)
  cancellationHooks.windowsLstat = (path) => {
    if (!present.has(path)) {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    }
    return { isSymbolicLink: () => links.has(path) }
  }
}

function daclEntry(
  path: string,
  aces: WindowsDaclEntry['aces'],
  options: { protected?: boolean; preCreateParent?: boolean } = {},
): WindowsDaclEntry {
  return {
    path,
    protected: options.protected ?? false,
    preCreateParent: options.preCreateParent ?? false,
    aces,
  }
}

describe('Windows job shepherd: capability decision', () => {
  test('a verified helper selects the shepherd and builds the libuv command line', async () => {
    let preparedWith: NodeJS.ProcessEnv | undefined
    cancellationHooks.windowsEnv = { ANVIL_CONFIG_HOME: 'C:\\Users\\me\\.anvil' }
    cancellationHooks.prepareWindowsShepherd = async (env) => {
      preparedWith = env
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }

    const plan = await decideWindowsTreeKill(
      target(),
      { ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
      undefined,
      abortSignal(),
    )

    assert.equal(plan.mode, 'shepherd')
    assert.equal(plan.exePath, 'C:\\helpers\\shepherd.exe')
    assert.match(plan.nonce ?? '', /^[0-9a-f]{32}$/)
    assert.equal(plan.applicationPath, 'C:\\Program Files\\nodejs\\node.exe')
    assert.equal(plan.targetCommandLine, '"C:\\Program Files\\nodejs\\node.exe" -e 1')
    assert.deepEqual(preparedWith, { ANVIL_CONFIG_HOME: 'C:\\Users\\me\\.anvil' })
    assert.deepEqual(windowsTreeKillMode(), { mode: 'shepherd', reason: null })
  })

  test('missing csc.exe falls back with csc-missing and warns once', async () => {
    const warnings: string[] = []
    const root = tempDir()
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.windowsEnv = { ANVIL_CONFIG_HOME: root }
    cancellationHooks.applyWindowsHelperDirAcl = async () => {}
    cancellationHooks.windowsCscPath = () => null

    const first = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
    const second = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())

    assert.equal(first.mode, 'taskkill')
    assert.equal(first.reason, 'csc-missing')
    assert.equal(second.reason, 'csc-missing')
    assert.equal(warnings.length, 1, 'the same fallback reason must warn only once per process')
    assert.match(warnings[0] ?? '', /csc-missing/)
    assert.match(warnings[0] ?? '', /taskkill/)
  })

  test('a denied compiler falls back as compile-failed', async () => {
    const warnings: string[] = []
    const root = tempDir()
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.windowsEnv = { ANVIL_CONFIG_HOME: root }
    cancellationHooks.applyWindowsHelperDirAcl = async () => {}
    cancellationHooks.windowsCscPath = () => 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
    cancellationHooks.compileWindowsShepherd = async () => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    }

    const plan = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
    assert.equal(plan.mode, 'taskkill')
    assert.equal(plan.reason, 'compile-failed')
    assert.equal(warnings.length, 1)
  })

  test('a compile that overruns its budget falls back as compile-timeout', async () => {
    const root = tempDir()
    cancellationHooks.warn = () => {}
    cancellationHooks.windowsEnv = { ANVIL_CONFIG_HOME: root }
    cancellationHooks.applyWindowsHelperDirAcl = async () => {}
    cancellationHooks.windowsCscPath = () => 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
    cancellationHooks.compileWindowsShepherd = async () => {
      throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })
    }

    const plan = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
    assert.equal(plan.mode, 'taskkill')
    assert.equal(plan.reason, 'compile-timeout')
  })

  test('an unusable cache plus a failed recompile falls back with the compile reason', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const compiles = stubCache()
    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    const firstExe = first.exePath
    assert.ok(firstExe !== undefined)
    writeFileSync(firstExe, 'corrupted', 'utf8')
    cancellationHooks.compileWindowsShepherd = async () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' })
    }
    resetWindowsJobStateForTests()

    const second = await ensureWindowsShepherd(env)
    assert.equal(second.ok, false)
    assert.equal(second.reason, 'compile-failed')
    assert.equal(compiles(), 1, 'the first, successful compile happened once')
  })

  test('an unusable helper directory is reported, never used', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    stubCache()
    cancellationHooks.checkWindowsHelperDir = async () => false

    const result = await ensureWindowsShepherd(env)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'helper-dir-not-private')
  })

  test('a directory that cannot be locked down is reported, never used', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    stubCache()
    cancellationHooks.applyWindowsHelperDirAcl = async () => {
      throw new Error('icacls denied')
    }

    const result = await ensureWindowsShepherd(env)
    assert.deepEqual(result, { ok: false, reason: 'helper-dir-not-private' })
  })

  test('a helper directory inside a git checkout is refused before it is created', async () => {
    const root = tempDir()
    mkdirSync(join(root, '.git'))
    const env = { ANVIL_CONFIG_HOME: root }

    const result = await ensureWindowsShepherd(env)
    assert.deepEqual(result, { ok: false, reason: 'helper-dir-in-checkout' })
    assert.equal(existsSync(join(root, 'helpers')), false, 'nothing may be created inside the checkout')
  })

  test('an invalid LOCALAPPDATA falls back instead of writing anywhere', async () => {
    const result = await ensureWindowsShepherd({})
    assert.deepEqual(result, { ok: false, reason: 'localappdata-invalid' })
  })

  test('an application path that cannot be made absolute falls back with the named reason', async () => {
    const warnings: string[] = []
    let prepared = false
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.prepareWindowsShepherd = async () => {
      prepared = true
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }

    const missing = await decideWindowsTreeKill(
      target({ file: 'node.exe', resolvedPath: 'node.exe' }),
      { PATH: '' },
      undefined,
      abortSignal(),
    )
    assert.equal(missing.mode, 'taskkill')
    assert.equal(missing.reason, 'app-path-not-absolute')

    const quoted = await decideWindowsTreeKill(
      target({ file: 'C:\\bad"path\\node.exe', resolvedPath: 'C:\\bad"path\\node.exe' }),
      {},
      undefined,
      abortSignal(),
    )
    assert.equal(quoted.mode, 'taskkill')
    assert.equal(quoted.reason, 'app-path-contains-quote')

    assert.equal(prepared, false, 'an unusable application path must not compile the helper')
    assert.equal(warnings.length, 2, 'each distinct reason warns once')
  })

  test('a relative application path is refused instead of resolved against options.cwd', async () => {
    let prepared = false
    cancellationHooks.warn = () => {}
    cancellationHooks.prepareWindowsShepherd = async () => {
      prepared = true
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }

    const relative = await decideWindowsTreeKill(
      target({ file: '.\\build\\tool.exe', resolvedPath: '.\\build\\tool.exe' }),
      {},
      'C:\\other',
      abortSignal(),
    )
    assert.equal(relative.mode, 'taskkill')
    assert.equal(relative.reason, 'app-path-not-absolute')
    assert.equal(prepared, false, 'a relative application path must not compile the helper')
  })

  test('every helper-preparation failure reason falls back and warns once per reason', async () => {
    const reasons = [
      'helper-verify-failed',
      'compile-failed',
      'compile-timeout',
      'csc-missing',
      'helper-dir-in-checkout',
      'helper-dir-not-private',
      'helper-dir-create-failed',
      'localappdata-invalid',
      'job-assign-failed',
      'job-create-failed',
    ]
    const warnings: string[] = []
    let reason = ''
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: false, reason })

    for (const candidate of reasons) {
      reason = candidate
      const first = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
      const second = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
      assert.equal(first.mode, 'taskkill', candidate)
      assert.equal(first.reason, candidate)
      assert.equal(second.reason, candidate)
    }
    assert.equal(warnings.length, reasons.length, 'one warning per reason, never per run')
    for (const candidate of reasons) {
      assert.ok(
        warnings.some((message) => message.includes(candidate)),
        `the warning should name ${candidate}`,
      )
    }
  })

  test('a helper directory that cannot be created falls back instead of using another path', async () => {
    const root = tempDir()
    const notADirectory = join(root, 'not-a-directory')
    writeFileSync(notADirectory, 'x', 'utf8')
    cancellationHooks.warn = () => {}

    const result = await ensureWindowsShepherd({ ANVIL_CONFIG_HOME: notADirectory })
    assert.deepEqual(result, { ok: false, reason: 'helper-dir-create-failed' })
  })
})

describe('Windows job shepherd: helper-directory privacy', () => {
  // Recorded verbatim from the windows-latest runner (CI run 47543127909, ANVIL_ACL_PROBE).
  const RUNNER_CHAIN: { path: string; sddl: string }[] = [
    {
      path: 'C:\\',
      sddl: 'D:AI(A;;0x1000a1;;;S-1-15-3-65536-1888954469-739942743-1668119174-2468466756-4239452838-1296943325-355587736-700089176)(A;;LC;;;AU)(A;OICIIO;SDGXGWGR;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)S:PAI(ML;OINPIO;NW;;;HI)',
    },
    {
      path: 'C:\\Users',
      sddl: 'D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;WD)(A;OICIIO;GXGR;;;WD)(A;;0x100021;;;S-1-15-3-65536-4045685566-1323397456-4055816110-285687253-194181-4019357623-1925838800-191844675)S:AINO_ACCESS_CONTROL',
    },
    {
      path: 'C:\\Users\\RUNNER~1',
      sddl: 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)(A;;0x100020;;;S-1-15-3-65536-599108337-2355189375-1353122160-3480128286-3345335107-485756383-4087318168-230526575)',
    },
    { path: 'C:\\Users\\RUNNER~1\\AppData', sddl: 'D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)' },
    { path: 'C:\\Users\\RUNNER~1\\AppData\\Local', sddl: 'D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)' },
    { path: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp', sddl: 'D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)' },
    {
      path: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\anvil-job-acl-x',
      sddl: 'D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)',
    },
  ]
  const RUNNER_TRUSTED = ['S-1-5-21-1-2-3-500', 'S-1-5-18', 'S-1-5-32-544', 'LA']

  test('a SACL suffix ends the DACL and its ACE types are not parsed as DACL entries', () => {
    const root = parseWindowsDaclSddl(RUNNER_CHAIN[0]?.sddl ?? '')
    assert.ok(root !== null)
    assert.equal(root.length, 6)
    assert.ok(root.every((ace) => ace.type === 'allow'))
    const users = parseWindowsDaclSddl(RUNNER_CHAIN[1]?.sddl ?? '')
    assert.ok(users !== null)
    assert.equal(users.length, 7)
    assert.equal(parseWindowsDaclSddl('D:(A;;FA;;;SY'), null, 'an unterminated ACE is unreadable')
  })

  test('the recorded GitHub runner chain is private when the base is the temp directory', () => {
    const entries: WindowsDaclEntry[] = RUNNER_CHAIN.map(({ path, sddl }, index) => ({
      path,
      protected: index >= RUNNER_CHAIN.length - 2,
      preCreateParent: index === RUNNER_CHAIN.length - 1,
      aces: parseWindowsDaclSddl(sddl),
    }))
    assert.equal(evaluateWindowsHelperDacls(entries, RUNNER_TRUSTED), null)
  })

  test('the built-in Administrator alias is the only alias trusted; Everyone write is still refused', () => {
    const dirty: WindowsDaclEntry[] = [
      {
        path: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',
        protected: true,
        preCreateParent: true,
        aces: parseWindowsDaclSddl('D:(A;OICI;FA;;;LA)(A;OICI;0x1301bf;;;WD)'),
      },
    ]
    assert.equal(evaluateWindowsHelperDacls(dirty, RUNNER_TRUSTED), 'helper-dir-not-private')
    const guest: WindowsDaclEntry[] = [
      { path: 'C:\\x', protected: true, preCreateParent: false, aces: parseWindowsDaclSddl('D:(A;;FA;;;LG)') },
    ]
    assert.equal(evaluateWindowsHelperDacls(guest, RUNNER_TRUSTED), 'helper-dir-not-private')
  })

  test('parses the real default C:\\ DACL', () => {
    const aces = parseWindowsDaclSddl(
      'D:PAI(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)',
    )
    assert.ok(aces !== null)
    assert.equal(aces.length, 5)
    assert.deepEqual(aces[0], {
      type: 'allow',
      flags: 'OICIIO',
      inheritOnly: true,
      rights: 0x10000 | 0x20000000 | 0x40000000 | 0x80000000,
      sid: 'S-1-5-11',
    })
    assert.equal(aces[1]?.rights, 0x4)
    assert.equal(aces[2]?.sid, 'S-1-5-18')
    assert.equal(aces[3]?.sid, 'S-1-5-32-544')
    assert.equal(aces[4]?.rights, 0x1200a9)
    assert.equal(aces[4]?.sid, 'S-1-5-32-545')
  })

  test('accepts a profile DACL with only the user, System and Administrators', () => {
    const aces = parseWindowsDaclSddl(CLEAN_USER_DACL)
    assert.ok(aces !== null)
    assert.equal(
      evaluateWindowsHelperDacls(
        [daclEntry('dir', aces, { protected: true })],
        [TEST_USER_SID, 'S-1-5-18', 'S-1-5-32-544'],
      ),
      null,
    )
  })

  test('refuses Everyone-modify, unknown rights, unknown aliases and non-inherit-only CO/OW', () => {
    const cases = [
      'D:PAI(A;OICI;FA;;;WD)',
      'D:PAI(A;;ZZ;;;WD)',
      'D:PAI(A;;FA;;;QQ)',
      'D:PAI(A;;FA;;;CO)',
      'D:PAI(A;;FA;;;OW)',
    ]
    for (const sddl of cases) {
      const aces = parseWindowsDaclSddl(sddl)
      assert.ok(aces !== null, sddl)
      assert.equal(
        evaluateWindowsHelperDacls([daclEntry('dir', aces, { protected: true })], [TEST_USER_SID]),
        'helper-dir-not-private',
        sddl,
      )
    }
  })

  test('ignores deny ACEs and inherit-only ACEs on the object itself', () => {
    for (const sddl of ['D:PAI(D;;FA;;;WD)', 'D:PAI(A;IO;FA;;;WD)', 'D:PAI(A;OICIIO;FA;;;CO)']) {
      const aces = parseWindowsDaclSddl(sddl)
      assert.ok(aces !== null, sddl)
      assert.equal(evaluateWindowsHelperDacls([daclEntry('dir', aces, { protected: true })], [TEST_USER_SID]), null)
    }
  })

  test('applies the ancestor rule above the base and the stricter rule at and below it', () => {
    const aces = (mask: string): WindowsDaclEntry['aces'] => parseWindowsDaclSddl(`D:PAI(A;;${mask};;;WD)`)
    const clean = (mask: string, options: { protected?: boolean; preCreateParent?: boolean }): string | null =>
      evaluateWindowsHelperDacls([daclEntry('path', aces(mask), options)], [TEST_USER_SID])

    // Adding a file or subdirectory is normal on an ancestor such as C:\.
    assert.equal(clean('0x2', {}), null)
    assert.equal(clean('0x4', {}), null)
    // Deleting or re-permissioning below an ancestor is not.
    for (const mask of ['0x40', '0x10000', '0x40000', '0x80000', '0x10000000', '0x40000000']) {
      assert.equal(clean(mask, {}), 'helper-dir-not-private', mask)
    }
    // At and below the base, add-file/add-subdirectory are write-class too.
    assert.equal(clean('0x2', { protected: true }), 'helper-dir-not-private')
    assert.equal(clean('0x4', { protected: true }), 'helper-dir-not-private')
    // On the parent of a component about to be created, add-file/add-subdirectory are
    // refused as well, because another account could pre-create that component.
    assert.equal(clean('0x2', { preCreateParent: true }), 'helper-dir-not-private')
    assert.equal(clean('0x4', { preCreateParent: true }), 'helper-dir-not-private')
  })

  test('parses the icacls save file and whoami CSV, including a comma in the account name', () => {
    const dacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${TEST_USER_SID})`
    assert.equal(parseWindowsAclSave(`\uFEFFC:\\Users\\Public\r\n${dacl}\r\n`), dacl)
    assert.equal(parseWindowsAclSave('C:\\Users\\Public\r\nnot-a-dacl\r\n'), null)
    assert.equal(parseWhoamiCsvSid(`"DOMAIN\\Last, First","${TEST_USER_SID}"\r\n`), TEST_USER_SID)
    assert.equal(parseWhoamiCsvSid('"DOMAIN\\user","not-a-sid"\r\n'), null)
  })

  test('a reparse point below the base is refused before the ACL runner runs', async () => {
    const base = 'C:\\Users\\Public\\cfg'
    const dir = `${base}\\helpers`
    const chain = ['C:\\', 'C:\\Users', 'C:\\Users\\Public', base, dir]
    stubWindowsLstat(chain, [dir])
    let runnerCalls = 0
    cancellationHooks.runWindowsTool = async () => {
      runnerCalls += 1
      throw new Error('the ACL runner must not run for a reparse point')
    }

    const reason = await checkWindowsHelperPrivacy(base, dir, `${dir}\\helper.exe`, `${dir}\\helper.json`, {})
    assert.equal(reason, 'helper-dir-reparse-point')
    assert.equal(runnerCalls, 0)
  })

  test('a non-drive-absolute base is refused', async () => {
    assert.equal(
      await checkWindowsHelperPrivacy('relative\\cfg', 'relative\\cfg\\helpers', 'x.exe', 'x.json', {}),
      'helper-dir-not-private',
    )
  })

  test('a dirty pre-existing helper dir is refused before any icacls write or exec', async () => {
    const base = 'C:\\Users\\Public\\cfg'
    const location = windowsHelperLocation({ ANVIL_CONFIG_HOME: base })
    assert.equal(location.ok, true)
    if (!location.ok) return
    const { dir } = location
    const names = windowsShepherdNames()
    const exePath = `${dir}\\${names.exe}`
    const sidecarPath = `${dir}\\${names.sidecar}`
    const chain = ['C:\\', 'C:\\Users', 'C:\\Users\\Public', base, dir]
    stubWindowsLstat(chain)
    stubWindowsTool({
      daclFor: (path) => (path === dir ? EVERYONE_MODIFY_DACL : CLEAN_USER_DACL),
    })
    let aclWrites = 0
    let compiles = 0
    let helperExecs = 0
    cancellationHooks.applyWindowsHelperDirAcl = async () => {
      aclWrites += 1
    }
    cancellationHooks.compileWindowsShepherd = async () => {
      compiles += 1
    }
    cancellationHooks.checkWindowsHelperDir = async () => {
      helperExecs += 1
      return true
    }

    const result = await ensureWindowsShepherd({ ANVIL_CONFIG_HOME: base })
    assert.deepEqual(result, { ok: false, reason: 'helper-dir-not-private' })
    assert.equal(aclWrites, 0, 'icacls must not rewrite a dirty pre-existing directory')
    assert.equal(compiles, 0, 'nothing may be compiled in a dirty directory')
    assert.equal(helperExecs, 0, 'nothing from a dirty directory may be executed')
    assert.equal(existsSync(exePath), false)
    assert.equal(existsSync(sidecarPath), false)
  })

  test('a clean pre-existing directory is accepted and the gate runs before the helper', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    stubCache()
    stubWindowsTool()

    const result = await ensureWindowsShepherd(env)
    assert.equal(result.ok, true)
  })
})

describe('Windows job shepherd: kill switch and warning policy', () => {
  test('ANVIL_WINDOWS_TREE_KILL=taskkill selects the fallback with no warning', async () => {
    const warnings: string[] = []
    let prepared = false
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.windowsEnv = { ANVIL_WINDOWS_TREE_KILL: 'taskkill' }
    cancellationHooks.prepareWindowsShepherd = async () => {
      prepared = true
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }

    const plan = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
    assert.equal(plan.mode, 'taskkill')
    assert.equal(plan.reason, 'kill-switch')
    assert.equal(prepared, false, 'the kill switch must not even prepare the helper')
    assert.deepEqual(warnings, [])
    assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'kill-switch' })
  })

  test('an unknown kill-switch value warns once and keeps the default path', async () => {
    const warnings: string[] = []
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.windowsEnv = { ANVIL_WINDOWS_TREE_KILL: 'TASKKILL' }
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: 'C:\\helpers\\shepherd.exe' })

    const first = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
    const second = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())

    assert.equal(first.mode, 'shepherd')
    assert.equal(second.mode, 'shepherd')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /not a recognised value/)
  })

  test('the no-signal path is unchanged under every kill-switch setting', async () => {
    const warnings: string[] = []
    let helperCalls = 0
    cancellationHooks.platform = 'win32'
    cancellationHooks.windowsEnv = { ANVIL_WINDOWS_TREE_KILL: 'taskkill' }
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.prepareWindowsShepherd = async () => {
      helperCalls += 1
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }
    cancellationHooks.compileWindowsShepherd = async () => {
      helperCalls += 1
    }
    cancellationHooks.windowsCscPath = () => {
      helperCalls += 1
      return null
    }
    cancellationHooks.checkWindowsHelperDir = async () => {
      helperCalls += 1
      return true
    }
    cancellationHooks.applyWindowsHelperDirAcl = async () => {
      helperCalls += 1
    }

    const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("no-signal")'])
    assert.deepEqual(result, { stdout: 'no-signal', stderr: '', exitCode: 0 })
    assert.deepEqual(warnings, [], 'the no-signal path must not consult the Windows decision at all')
    assert.equal(helperCalls, 0, 'the no-signal path must not prepare the helper')
    assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'undecided' })
  })

  test('a POSIX host passing options.platform win32 still takes the POSIX process-group path', async () => {
    if (process.platform === 'win32') return
    let helperCalls = 0
    let groupCalls = 0
    let launched: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      launched = resolve
    })
    cancellationHooks.prepareWindowsShepherd = async () => {
      helperCalls += 1
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }
    cancellationHooks.warn = () => {}
    cancellationHooks.spawn = (...args) => {
      const child = spawn(...args)
      launched?.()
      return child
    }
    cancellationHooks.killProcessGroup = (pid) => {
      groupCalls += 1
      return process.kill(pid, 'SIGKILL')
    }

    const controller = new AbortController()
    const run = runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      signal: controller.signal,
      platform: 'win32',
    })
    await withinJob(started, 10_000, 'the POSIX child to launch')
    controller.abort()
    await assert.rejects(withinJob(run, 10_000, 'the POSIX abort'), isAbortError)
    assert.equal(helperCalls, 0, 'options.platform must not select the Windows mechanism')
    assert.equal(groupCalls, 1, 'the POSIX process group must be signalled')
    assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'undecided' })
  })

  test('the non-Windows signal path never consults the Windows helper', async () => {
    const warnings: string[] = []
    let helperCalls = 0
    cancellationHooks.platform = 'linux'
    cancellationHooks.windowsEnv = { ANVIL_WINDOWS_TREE_KILL: 'taskkill' }
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.prepareWindowsShepherd = async () => {
      helperCalls += 1
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }
    cancellationHooks.compileWindowsShepherd = async () => {
      helperCalls += 1
    }
    cancellationHooks.windowsCscPath = () => {
      helperCalls += 1
      return null
    }
    cancellationHooks.checkWindowsHelperDir = async () => {
      helperCalls += 1
      return true
    }
    cancellationHooks.applyWindowsHelperDirAcl = async () => {
      helperCalls += 1
    }

    const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("signal")'], {
      signal: abortSignal(),
    })
    assert.deepEqual(result, { stdout: 'signal', stderr: '', exitCode: 0 })
    assert.deepEqual(warnings, [])
    assert.equal(helperCalls, 0, 'the non-Windows signal path must not prepare the helper')
    assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'undecided' })
  })
})

describe('Windows job shepherd: command-line construction', () => {
  test('quote_cmd_arg matches libuv exactly', () => {
    assert.equal(windowsQuoteArg(''), '""')
    assert.equal(windowsQuoteArg('plain'), 'plain')
    assert.equal(windowsQuoteArg('a b'), '"a b"')
    assert.equal(windowsQuoteArg('hello"world'), '"hello\\"world"')
    assert.equal(windowsQuoteArg('hello""world'), '"hello\\"\\"world"')
    assert.equal(windowsQuoteArg('hello\\world'), 'hello\\world')
    assert.equal(windowsQuoteArg('hello\\\\world'), 'hello\\\\world')
    assert.equal(windowsQuoteArg('hello\\"world'), '"hello\\\\\\"world"')
    assert.equal(windowsQuoteArg('hello\\\\"world'), '"hello\\\\\\\\\\"world"')
    assert.equal(windowsQuoteArg('hello world\\'), '"hello world\\\\"')
  })

  test('a non-shim command line is quote(file) plus each quoted argument', () => {
    assert.equal(
      windowsCommandLine('C:\\Program Files\\nodejs\\node.exe', ['-e', 'a b', 'x"y']),
      '"C:\\Program Files\\nodejs\\node.exe" -e "a b" "x\\"y"',
    )
  })

  test('a shim reproduces [ComSpec, ...spawnArgs].join(" ")', () => {
    const dir = tempDir()
    const shim = join(dir, 'tool.cmd')
    writeFileSync(shim, '@echo off\n', 'utf8')
    const env = { ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATHEXT: '.CMD' }
    const argv = spawnArgv(shim, ['run', 'a b'], { platform: 'win32', env })
    assert.equal(argv.resolved.isShim, true)
    assert.equal(
      windowsTargetCommandLine({
        file: argv.file,
        args: argv.args,
        isShim: true,
        resolvedPath: argv.resolved.path,
      }),
      [argv.file, ...argv.args].join(' '),
    )
  })

  test('the cmd-shim metacharacter refusal still runs before quoting', () => {
    const dir = tempDir()
    const shim = join(dir, 'tool.cmd')
    writeFileSync(shim, '@echo off\n', 'utf8')
    const env = { ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATHEXT: '.CMD' }
    assert.throws(() => spawnArgv(shim, ['a&b'], { platform: 'win32', env }), /would interpret/)
  })

  test('a non-drive-absolute or quoted ComSpec falls back instead of searching PATH', async () => {
    let prepared = false
    cancellationHooks.prepareWindowsShepherd = async () => {
      prepared = true
      return { ok: true, exePath: 'C:\\helpers\\shepherd.exe' }
    }
    cancellationHooks.warn = () => {}

    const bare = await decideWindowsTreeKill(
      target({
        file: 'cmd.exe',
        args: ['/d', '/c', '"C:\\Program Files\\tool.cmd" run'],
        isShim: true,
        resolvedPath: 'C:\\Program Files\\tool.cmd',
      }),
      { PATH: process.env.PATH ?? '', PATHEXT: '.EXE', ComSpec: 'cmd.exe' },
      undefined,
      abortSignal(),
    )
    assert.equal(bare.mode, 'taskkill')
    assert.equal(bare.reason, 'app-path-not-absolute')

    const quoted = await decideWindowsTreeKill(
      target({
        file: 'C:\\bad"cmd\\cmd.exe',
        args: [],
        isShim: true,
        resolvedPath: 'C:\\Program Files\\tool.cmd',
      }),
      {},
      undefined,
      abortSignal(),
    )
    assert.equal(quoted.mode, 'taskkill')
    assert.equal(quoted.reason, 'app-path-not-absolute')
    assert.equal(prepared, false, 'an unusable ComSpec must not compile the helper')
  })
})

describe('Windows job shepherd: cache and integrity', () => {
  test('the source hash names both cache files', () => {
    const names = windowsShepherdNames()
    assert.match(names.exe, /^anvil-shepherd-[0-9a-f]{32}\.exe$/)
    assert.match(names.sidecar, /^anvil-shepherd-[0-9a-f]{32}\.json$/)
    assert.ok(names.exe.includes(WINDOWS_SHEPHERD_SOURCE_SHA256.slice(0, 32)))
  })

  test('verification accepts a matching pair and rejects every kind of corruption', () => {
    const dir = tempDir()
    const exe = join(dir, 'helper.exe')
    const sidecar = join(dir, 'helper.json')
    const bytes = Buffer.from('helper-binary', 'utf8')
    writeFileSync(exe, bytes)
    const exeSha = createHash('sha256').update(bytes).digest('hex')
    const writeSidecar = (overrides: Record<string, unknown> = {}): void => {
      writeFileSync(
        sidecar,
        JSON.stringify({ schema: 1, sourceSha256: WINDOWS_SHEPHERD_SOURCE_SHA256, exeSha256: exeSha, ...overrides }),
        'utf8',
      )
    }

    writeSidecar()
    assert.deepEqual(verifyWindowsShepherd(exe, sidecar), { ok: true })

    writeFileSync(exe, 'tampered')
    assert.deepEqual(verifyWindowsShepherd(exe, sidecar), { ok: false, reason: 'exe-sha' })

    writeFileSync(exe, bytes)
    writeSidecar({ sourceSha256: '0'.repeat(64) })
    assert.deepEqual(verifyWindowsShepherd(exe, sidecar), { ok: false, reason: 'source' })

    writeSidecar({ schema: 2 })
    assert.deepEqual(verifyWindowsShepherd(exe, sidecar), { ok: false, reason: 'schema' })

    writeSidecar({ exeSha256: 'not-a-hash' })
    assert.deepEqual(verifyWindowsShepherd(exe, sidecar), { ok: false, reason: 'sidecar' })

    rmSync(sidecar)
    assert.deepEqual(verifyWindowsShepherd(exe, sidecar), { ok: false, reason: 'missing' })
  })

  test('the cache is verified before every use, and corruption recompiles', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const compiles = stubCache()
    const location = windowsHelperDir(env)
    assert.equal(location.ok, true)
    const dir = location.ok ? location.dir : ''

    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    const firstExe = first.exePath
    assert.ok(firstExe !== undefined)
    assert.equal(compiles(), 1)
    assert.equal(existsSync(dir), true)
    assert.equal(existsSync(firstExe.replace(/\.exe$/, '.json')), true)

    resetWindowsJobStateForTests()
    const second = await ensureWindowsShepherd(env)
    assert.equal(second.ok, true)
    assert.equal(compiles(), 2, 'a verified cache is reused; the custom base compiles one vetter')

    writeFileSync(firstExe, 'corrupted', 'utf8')
    resetWindowsJobStateForTests()
    const third = await ensureWindowsShepherd(env)
    assert.equal(third.ok, true)
    assert.equal(compiles(), 3, 'a mismatched executable is recompiled, then checked by itself')
  })

  test('a sidecar schema or source mismatch recompiles instead of trusting the cache', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const compiles = stubCache()

    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    const exe = first.exePath
    assert.ok(exe !== undefined)
    const sidecar = exe.replace(/\.exe$/, '.json')
    const exeSha = createHash('sha256').update(readFileSync(exe)).digest('hex')

    writeFileSync(
      sidecar,
      JSON.stringify({ schema: 2, sourceSha256: WINDOWS_SHEPHERD_SOURCE_SHA256, exeSha256: exeSha }),
    )
    resetWindowsJobStateForTests()
    const second = await ensureWindowsShepherd(env)
    assert.equal(second.ok, true)
    assert.equal(compiles(), 2, 'a schema mismatch is recompiled')

    const replacedExeSha = createHash('sha256').update(readFileSync(exe)).digest('hex')
    writeFileSync(sidecar, JSON.stringify({ schema: 1, sourceSha256: '0'.repeat(64), exeSha256: replacedExeSha }))
    resetWindowsJobStateForTests()
    const third = await ensureWindowsShepherd(env)
    assert.equal(third.ok, true)
    assert.equal(compiles(), 3, 'a source-hash mismatch is recompiled')
  })

  test('concurrent preparation compiles the helper once', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const compiles = stubCache()
    const [a, b] = await Promise.all([ensureWindowsShepherd(env), ensureWindowsShepherd(env)])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(compiles(), 1)
  })

  test('temporary compile files are unique per attempt and cleaned up', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    stubCache()
    const sources: string[] = []
    cancellationHooks.compileWindowsShepherd = async (request) => {
      sources.push(request.sourcePath)
      throw Object.assign(new Error('denied'), { code: 'EACCES' })
    }

    await ensureWindowsShepherd(env)
    resetWindowsJobStateForTests()
    await ensureWindowsShepherd(env)

    assert.equal(sources.length, 2)
    assert.notEqual(sources[0], sources[1])
    for (const source of sources) {
      assert.match(basename(source), /^\.anvil-shepherd-src-/)
      assert.equal(existsSync(source), false, 'the temporary source must be removed on failure')
    }
  })

  test('the compile request carries the 30 second budget', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    let timeoutMs: number | undefined
    cancellationHooks.applyWindowsHelperDirAcl = async () => {}
    cancellationHooks.windowsCscPath = () => 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
    cancellationHooks.checkWindowsHelperDir = async () => true
    cancellationHooks.compileWindowsShepherd = async (request) => {
      timeoutMs = request.timeoutMs
      writeFileSync(request.exePath, 'binary', 'utf8')
    }

    const result = await ensureWindowsShepherd(env)
    assert.equal(result.ok, true)
    assert.equal(timeoutMs, WINDOWS_SHEPHERD_COMPILE_TIMEOUT_MS)
    assert.equal(WINDOWS_SHEPHERD_COMPILE_TIMEOUT_MS, 30_000)
  })

  test('LOCALAPPDATA and ANVIL_CONFIG_HOME resolve to the documented directories', () => {
    assert.deepEqual(windowsHelperDir({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }), {
      ok: true,
      dir: 'C:\\Users\\me\\AppData\\Local\\anvil\\helpers',
    })
    assert.deepEqual(windowsHelperDir({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local\\' }), {
      ok: true,
      dir: 'C:\\Users\\me\\AppData\\Local\\anvil\\helpers',
    })
    const configHome = join(tempDir(), 'cfg')
    assert.deepEqual(windowsHelperDir({ ANVIL_CONFIG_HOME: configHome }), {
      ok: true,
      dir: join(configHome, 'helpers'),
    })
    assert.deepEqual(windowsHelperDir({}), { ok: false, reason: 'localappdata-invalid' })
  })

  test('isInsideGitCheckout walks ancestors and tolerates a .git file', () => {
    const root = tempDir()
    const nested = join(root, 'a', 'b')
    mkdirSync(nested, { recursive: true })
    assert.equal(isInsideGitCheckout(nested), false)
    writeFileSync(join(root, '.git'), 'gitdir: elsewhere\n', 'utf8')
    assert.equal(isInsideGitCheckout(nested), true)
    assert.equal(isInsideGitCheckout(root), true)
  })

  test('SystemRoot resolution is shared with taskkill and prefers the 64-bit compiler', () => {
    assert.equal(systemRootPath({ SystemRoot: 'D:\\Windows\\' }), 'D:\\Windows')
    assert.equal(systemRootPath({ windir: 'E:\\Win' }), 'E:\\Win')
    assert.equal(systemRootPath({ SystemRoot: 'relative' }), 'C:\\Windows')
    assert.deepEqual(windowsCscCandidates({ SystemRoot: 'D:\\Windows' }), [
      'D:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'D:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
    ])
  })
})

describe('Windows job shepherd: custom-base vetter', () => {
  test('classifies a default profile base and every custom variant', () => {
    const profile = 'C:\\Users\\me'
    const local = 'C:\\Users\\me\\AppData\\Local'
    assert.equal(windowsHelperBaseKind({ LOCALAPPDATA: local, USERPROFILE: profile }), 'default')
    assert.equal(
      windowsHelperBaseKind({ LOCALAPPDATA: 'c:\\users\\ME\\appdata\\local', USERPROFILE: 'C:\\USERS\\ME' }),
      'default',
      'the comparison is case-insensitive',
    )
    assert.equal(
      windowsHelperBaseKind({ ANVIL_CONFIG_HOME: '', LOCALAPPDATA: local, USERPROFILE: profile }),
      'default',
      'an empty ANVIL_CONFIG_HOME is unset',
    )
    assert.equal(
      windowsHelperBaseKind({ LOCALAPPDATA: 'C:\\Users\\bobby\\AppData\\Local', USERPROFILE: 'C:\\Users\\bob' }),
      'custom',
      'a prefix that is not a path-separator boundary is not inside the profile',
    )
    assert.equal(windowsHelperBaseKind({ LOCALAPPDATA: local }), 'custom', 'a missing USERPROFILE is custom')
    assert.equal(
      windowsHelperBaseKind({ LOCALAPPDATA: local, USERPROFILE: 'D:\\Users\\me' }),
      'custom',
      'LOCALAPPDATA outside the profile is custom',
    )
    assert.equal(
      windowsHelperBaseKind({ LOCALAPPDATA: 'relative\\Local', USERPROFILE: profile }),
      'custom',
      'a relative LOCALAPPDATA is custom',
    )
    assert.equal(
      windowsHelperBaseKind({ ANVIL_CONFIG_HOME: 'C:\\cfg', LOCALAPPDATA: local, USERPROFILE: profile }),
      'custom',
      'a set ANVIL_CONFIG_HOME is custom',
    )
  })

  test('a custom base vets a pre-existing cache before the cached exe is ever executed', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const compiles = stubCache()
    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    const cachedExe = first.exePath
    assert.ok(cachedExe !== undefined)
    assert.equal(compiles(), 1)

    const checks: { executable: string; dir: string; targetExe: string }[] = []
    cancellationHooks.checkWindowsHelperDir = async (executable, dir, targetExe) => {
      checks.push({ executable, dir, targetExe })
      return true
    }
    resetWindowsJobStateForTests()

    const second = await ensureWindowsShepherd(env)
    assert.equal(second.ok, true)
    assert.equal(compiles(), 2, 'the helper is reused and one vetter is compiled')
    const location = windowsHelperDir(env)
    assert.equal(location.ok, true)
    const vetter = checks.find((check) => check.executable !== cachedExe)
    assert.ok(vetter !== undefined, 'the check must run through a vetter, not the cached exe')
    assert.equal(vetter.dir, location.ok ? location.dir : '')
    assert.equal(vetter.targetExe, cachedExe)
    assert.match(basename(vetter.executable), /^anvil-vetter\.exe$/)
    assert.equal(
      checks.some((check) => check.executable === cachedExe),
      false,
      'the cached exe must never be the executable before vetting succeeds',
    )
    assert.equal(existsSync(dirname(vetter.executable)), false, 'the vetter directory is removed')
  })

  test('a vetter refusal is helper-dir-not-private with the vetter token as detail', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    stubCache()
    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    resetWindowsJobStateForTests()

    cancellationHooks.checkWindowsHelperDir = async (executable) => {
      if (basename(executable) === 'anvil-vetter.exe') {
        throw Object.assign(new Error('refused'), { stderr: 'check-dir-exe-owner\n' })
      }
      return true
    }
    const result = await ensureWindowsShepherd(env)
    assert.deepEqual(result, { ok: false, reason: 'helper-dir-not-private' })
    assert.match(windowsHelperPrivacyDetail() ?? '', /check-dir-exe-owner/)
  })

  test('a vetter compile failure falls back as helper-vetter-failed', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    stubCache()
    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    resetWindowsJobStateForTests()

    cancellationHooks.compileWindowsShepherd = async () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' })
    }
    const result = await ensureWindowsShepherd(env)
    assert.deepEqual(result, { ok: false, reason: 'helper-vetter-failed' })
  })

  test('an executable this process compiled skips the vetter', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const compiles = stubCache()
    const executables: string[] = []
    cancellationHooks.checkWindowsHelperDir = async (executable) => {
      executables.push(executable)
      return true
    }

    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    const exe = first.exePath
    assert.ok(exe !== undefined)
    assert.equal(compiles(), 1)
    assert.deepEqual(executables, [exe])

    const second = await ensureWindowsShepherd(env)
    assert.equal(second.ok, true)
    assert.equal(compiles(), 1, 'a self-compiled helper is never vetted again')
    assert.deepEqual(executables, [exe])
  })

  test('concurrent custom-base preparations share one vetter compile', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const compiles = stubCache()
    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    resetWindowsJobStateForTests()

    const [a, b] = await Promise.all([ensureWindowsShepherd(env), ensureWindowsShepherd(env)])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(compiles(), 2, 'one cached helper compile plus one shared vetter compile')
  })

  test('a default base keeps the cached helper check and never compiles a vetter', async () => {
    const previousCwd = process.cwd()
    process.chdir(tempDir())
    try {
      // The base must be inside USERPROFILE to count as default, and it must be writable.
      // A literal `C:\Users\me` is only creatable by an admin -- a CI runner is one, a
      // developer machine is not -- so on Windows the profile is the real temp directory.
      // On POSIX the drive-letter form is kept: the code parses Windows paths there too,
      // and it resolves as an ordinary relative path.
      const profile = process.platform === 'win32' ? tempDir() : 'C:\\Users\\me'
      const env = { LOCALAPPDATA: `${profile}\\AppData\\Local`, USERPROFILE: profile }
      const compiles = stubCache()
      const executables: string[] = []
      cancellationHooks.checkWindowsHelperDir = async (executable) => {
        executables.push(executable)
        return true
      }

      const result = await ensureWindowsShepherd(env)
      assert.equal(result.ok, true, result.ok ? '' : String(result.reason))
      const exe = result.exePath
      assert.ok(exe !== undefined)
      assert.equal(compiles(), 1)
      assert.deepEqual(executables, [exe], 'the cached helper checks itself, with no vetter')
    } finally {
      process.chdir(previousCwd)
    }
  })
})

describe('Windows job shepherd: privacy-gate budget', () => {
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  function helperPaths(env: NodeJS.ProcessEnv): { dir: string; exePath: string } | null {
    const location = windowsHelperDir(env)
    if (!location.ok) return null
    return { dir: location.dir, exePath: join(location.dir, windowsShepherdNames().exe) }
  }

  test('a zero budget refuses immediately without any tool, directory or compile', async () => {
    const root = tempDir()
    const env = { ANVIL_CONFIG_HOME: root }
    const paths = helperPaths(env)
    assert.ok(paths !== null)
    if (paths === null) return
    const calls: string[] = []
    let aclWrites = 0
    let compiles = 0
    let helperExecs = 0
    cancellationHooks.privacyGateBudgetMs = 0
    cancellationHooks.runWindowsTool = async (file) => {
      calls.push(file)
      throw new Error('the privacy gate must not call a tool with no budget')
    }
    cancellationHooks.applyWindowsHelperDirAcl = async () => {
      aclWrites += 1
    }
    cancellationHooks.compileWindowsShepherd = async () => {
      compiles += 1
    }
    cancellationHooks.checkWindowsHelperDir = async () => {
      helperExecs += 1
      return true
    }

    const result = await ensureWindowsShepherd(env)
    assert.deepEqual(result, { ok: false, reason: 'privacy-gate-timeout' })
    assert.deepEqual(calls, [])
    assert.equal(aclWrites, 0)
    assert.equal(compiles, 0)
    assert.equal(helperExecs, 0)
    assert.equal(existsSync(paths.dir), false)
    assert.equal(existsSync(paths.exePath), false)
  })

  test('a budget that expires mid-chain refuses the next call before it starts', async () => {
    const env = { ANVIL_CONFIG_HOME: tempDir() }
    const calls: { file: string; args: string[] }[] = []
    cancellationHooks.privacyGateBudgetMs = 50
    cancellationHooks.runWindowsTool = async (file, args) => {
      calls.push({ file, args })
      await sleep(250)
      return { stdout: `"DOMAIN\\user","${TEST_USER_SID}"\r\n`, stderr: '' }
    }

    const result = await ensureWindowsShepherd(env)
    assert.deepEqual(result, { ok: false, reason: 'privacy-gate-timeout' })
    assert.equal(calls.length, 1, 'the sleeping first call runs; the second is refused')
    assert.match(calls[0]?.file ?? '', /whoami\.exe$/i)
    const detail = windowsHelperPrivacyDetail() ?? ''
    assert.match(detail, /gate budget of 50 ms exhausted before icacls \/save /)
    assert.match(detail, /\(after \d+ ms\)/)
  })

  test('spawn-time selection uses taskkill and warns once with the budget detail', async () => {
    const env = { ANVIL_CONFIG_HOME: tempDir() }
    const warnings: string[] = []
    let toolCalls = 0
    cancellationHooks.windowsEnv = env
    cancellationHooks.privacyGateBudgetMs = 0
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.runWindowsTool = async () => {
      toolCalls += 1
      throw new Error('no tool may run with an exhausted budget')
    }

    const first = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
    assert.deepEqual(first, { mode: 'taskkill', reason: 'privacy-gate-timeout' })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /privacy-gate-timeout/)
    assert.match(warnings[0] ?? '', /gate budget of 0 ms exhausted before whoami\.exe/)
    assert.match(warnings[0] ?? '', /taskkill \/T cannot reach descendants after the leader exits/)

    const second = await decideWindowsTreeKill(target(), {}, undefined, abortSignal())
    assert.deepEqual(second, { mode: 'taskkill', reason: 'privacy-gate-timeout' })
    assert.equal(warnings.length, 1, 'the warning is one-time per reason')
    assert.equal(toolCalls, 0)
  })

  test('an exhausted budget runs the end-to-end signal path in taskkill mode', async () => {
    const env = { ANVIL_CONFIG_HOME: tempDir() }
    let spawns = 0
    cancellationHooks.platform = 'win32'
    cancellationHooks.windowsEnv = env
    cancellationHooks.privacyGateBudgetMs = 0
    cancellationHooks.warn = () => {}
    cancellationHooks.runWindowsTool = async () => {
      throw new Error('no tool may run with an exhausted budget')
    }
    cancellationHooks.spawn = () => {
      spawns += 1
      const fake = fakeChild()
      setImmediate(() => fake.finish(0, 'ran', ''))
      return fake.child
    }

    const result = await runProcess(process.execPath, ['-e', '1'], { signal: abortSignal() })
    assert.deepEqual(result, { stdout: 'ran', stderr: '', exitCode: 0 })
    assert.equal(spawns, 1)
    assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'privacy-gate-timeout' })
  })

  test('a compile is not charged against the gate budget', async () => {
    const env = { ANVIL_CONFIG_HOME: tempDir() }
    // The compile has to be longer than the whole budget: if it were charged, the gate
    // would be exhausted. Both values are well above the stubbed calls' cost, because a
    // loaded CI runner can add hundreds of milliseconds of scheduling between them (a
    // 250 ms budget once failed before the simulated compile had even finished sleeping).
    cancellationHooks.privacyGateBudgetMs = 5_000
    stubCache()
    stubWindowsTool()
    cancellationHooks.compileWindowsShepherd = async (request) => {
      await sleep(6_000)
      writeFileSync(request.exePath, 'helper-binary', 'utf8')
    }

    const result = await ensureWindowsShepherd(env)
    assert.equal(result.ok, true, result.ok ? '' : String(result.reason))
  })

  test('a memoised private directory never expires', async () => {
    const env = { ANVIL_CONFIG_HOME: tempDir() }
    stubCache()
    stubWindowsTool()
    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)

    let toolCalls = 0
    cancellationHooks.privacyGateBudgetMs = 0
    cancellationHooks.runWindowsTool = async () => {
      toolCalls += 1
      throw new Error('a memoised directory must not run the gate again')
    }

    const second = await ensureWindowsShepherd(env)
    assert.equal(second.ok, true)
    assert.equal(second.exePath, first.exePath)
    assert.equal(toolCalls, 0)
  })

  test('a pre-existing custom-base cache is refused before the vetter on an exhausted budget', async () => {
    const env = { ANVIL_CONFIG_HOME: tempDir() }
    const compiles = stubCache()
    stubWindowsTool()
    const first = await ensureWindowsShepherd(env)
    assert.equal(first.ok, true)
    assert.equal(compiles(), 1)
    assert.ok(first.exePath !== undefined)
    assert.equal(existsSync(first.exePath), true)

    resetWindowsJobStateForTests()
    cancellationHooks.privacyGateBudgetMs = 0
    cancellationHooks.runWindowsTool = async () => {
      throw new Error('no tool may run with an exhausted budget')
    }

    const second = await ensureWindowsShepherd(env)
    assert.deepEqual(second, { ok: false, reason: 'privacy-gate-timeout' })
    assert.equal(compiles(), 1, 'the vetter never compiles after the budget is gone')
  })
})

describe('Windows job shepherd: protocol', () => {
  test('the C# source carries the same reserved exit code and marker as TypeScript', () => {
    const code = /RESERVED_EXIT_CODE\s*=\s*unchecked\(\(int\)(0x[0-9A-Fa-f]+)\)/.exec(WINDOWS_SHEPHERD_SOURCE)
    assert.ok(code !== null, 'the C# reserved exit code constant is present')
    assert.equal(Number.parseInt(code[1] ?? '', 16), WINDOWS_SHEPHERD_EXIT_CODE)
    assert.ok(WINDOWS_SHEPHERD_SOURCE.includes(`"${WINDOWS_SHEPHERD_MARKER} "`), 'the C# marker matches')
  })

  test('the marker is the reserved shape and carries the nonce', () => {
    assert.equal(
      windowsShepherdMarker('0123456789abcdef0123456789abcdef', 'job-assign', 5),
      `${WINDOWS_SHEPHERD_MARKER} 0123456789abcdef0123456789abcdef job-assign 5`,
    )
    assert.ok(WINDOWS_SHEPHERD_EXIT_CODE > 0)
    assert.ok(WINDOWS_SHEPHERD_EXIT_CODE <= 0x7fffffff)
  })

  test('only a reserved exit code, empty stdout and this run nonce is a failure', () => {
    const nonce = '0123456789abcdef0123456789abcdef'
    const marker = `${windowsShepherdMarker(nonce, 'job-assign', 5)}\n`
    assert.deepEqual(
      parseWindowsShepherdUnavailable({ stdout: '', stderr: marker, exitCode: WINDOWS_SHEPHERD_EXIT_CODE }, nonce),
      { reason: 'job-assign', error: '5' },
    )
    assert.equal(
      parseWindowsShepherdUnavailable({ stdout: '', stderr: marker, exitCode: 5 }, nonce),
      null,
      'an ordinary exit code is never a shepherd failure',
    )
    assert.equal(
      parseWindowsShepherdUnavailable(
        { stdout: 'output', stderr: marker, exitCode: WINDOWS_SHEPHERD_EXIT_CODE },
        nonce,
      ),
      null,
      'a target that wrote stdout was not stopped before it ran',
    )
    assert.equal(
      parseWindowsShepherdUnavailable(
        {
          stdout: '',
          stderr: `${windowsShepherdMarker('f'.repeat(32), 'job-assign', 5)}\n`,
          exitCode: WINDOWS_SHEPHERD_EXIT_CODE,
        },
        nonce,
      ),
      null,
      'a marker for another run must not be accepted',
    )
    assert.equal(
      parseWindowsShepherdUnavailable(
        { stdout: '', stderr: `${marker}second line\n`, exitCode: WINDOWS_SHEPHERD_EXIT_CODE },
        nonce,
      )?.reason,
      'job-assign',
      'the marker is the first line even when more lines follow',
    )
    assert.equal(
      parseWindowsShepherdUnavailable(
        { stdout: '', stderr: `not the marker\n${marker}`, exitCode: WINDOWS_SHEPHERD_EXIT_CODE },
        nonce,
      ),
      null,
      'a marker that is not the first line is not a shepherd failure',
    )
    assert.equal(
      parseWindowsShepherdUnavailable({ stdout: '', stderr: '', exitCode: WINDOWS_SHEPHERD_EXIT_CODE }, nonce),
      null,
      'the reserved code without the marker is an ordinary target result',
    )
    assert.equal(
      parseWindowsShepherdUnavailable(
        { stdout: '', stderr: 'nothing here\n', exitCode: WINDOWS_SHEPHERD_EXIT_CODE },
        nonce,
      ),
      null,
      'ordinary stderr with the reserved code is an ordinary target result',
    )
  })

  test('a target that genuinely exits with the reserved code is reported unchanged', async () => {
    let calls = 0
    cancellationHooks.platform = 'win32'
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: 'C:\\helpers\\shepherd.exe' })
    cancellationHooks.spawn = () => {
      calls += 1
      const fake = fakeChild()
      setImmediate(() => fake.finish(WINDOWS_SHEPHERD_EXIT_CODE, '', 'ordinary failure\n'))
      return fake.child
    }

    const result = await runProcess(process.execPath, ['-e', '1'], { signal: abortSignal() })
    assert.equal(result.exitCode, WINDOWS_SHEPHERD_EXIT_CODE)
    assert.equal(result.stderr, 'ordinary failure\n')
    assert.equal(calls, 1, 'without the nonce marker there is no retry')
  })

  test('an unambiguous shepherd failure retries taskkill exactly once', async () => {
    const warnings: string[] = []
    let calls = 0
    cancellationHooks.platform = 'win32'
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: 'C:\\helpers\\shepherd.exe' })
    cancellationHooks.spawn = (_file, args) => {
      calls += 1
      const fake = fakeChild()
      if (calls === 1) {
        const nonce = String(args[0])
        setImmediate(() =>
          fake.finish(WINDOWS_SHEPHERD_EXIT_CODE, '', `${windowsShepherdMarker(nonce, 'job-assign', 5)}\n`),
        )
      } else {
        setImmediate(() => fake.finish(0, 'retried', ''))
      }
      return fake.child
    }

    const result = await runProcess(process.execPath, ['-e', '1'], { signal: abortSignal() })
    assert.deepEqual(result, { stdout: 'retried', stderr: '', exitCode: 0 })
    assert.equal(calls, 2, 'the fallback runs once, never in a loop')
    assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'job-assign' })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /job-assign/)
  })

  test('a helper that cannot be launched falls back before running the target', async () => {
    const warnings: string[] = []
    let calls = 0
    cancellationHooks.platform = 'win32'
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: 'C:\\helpers\\shepherd.exe' })
    cancellationHooks.spawn = () => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })
      const fake = fakeChild()
      setImmediate(() => fake.finish(0, 'fallback', ''))
      return fake.child
    }

    const result = await runProcess(process.execPath, ['-e', '1'], { signal: abortSignal() })
    assert.deepEqual(result, { stdout: 'fallback', stderr: '', exitCode: 0 })
    assert.equal(calls, 2)
    assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'helper-spawn-eacces' })
    assert.equal(warnings.length, 1)
  })

  test('abort uses the mechanism chosen at spawn time and never retries', async () => {
    let spawns = 0
    let taskkills = 0
    let shepherdKilled = 0
    cancellationHooks.platform = 'win32'
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: 'C:\\helpers\\shepherd.exe' })
    cancellationHooks.spawnTaskkill = () => {
      taskkills += 1
      throw new Error('taskkill must not be used for a shepherd-mode abort')
    }
    let spawned: FakeChild | undefined
    cancellationHooks.spawn = () => {
      spawns += 1
      const fake = fakeChild()
      fake.onKill(() => {
        shepherdKilled += 1
        setImmediate(() => fake.settle(1, null))
      })
      spawned = fake
      return fake.child
    }

    const controller = new AbortController()
    const run = runProcess(process.execPath, ['-e', '1'], { signal: controller.signal })
    while (spawns === 0) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(windowsTreeKillMode().mode, 'shepherd')
    controller.abort()

    await assert.rejects(run, isAbortError)
    assert.equal(spawns, 1)
    assert.equal(shepherdKilled, 1)
    assert.equal(taskkills, 0)
    assert.ok(spawned !== undefined)
  })

  test('a shepherd that does not settle on kill escalates to the bounded taskkill /T', async () => {
    let spawns = 0
    let shepherdKilled = 0
    let killProcessGroupCalls = 0
    let shepherd: FakeChild | undefined
    const launches: { file: string; args: string[] }[] = []
    const warnings: string[] = []
    cancellationHooks.platform = 'win32'
    cancellationHooks.warn = (message) => warnings.push(message)
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: 'C:\\helpers\\shepherd.exe' })
    cancellationHooks.shepherdDeadlineMs = 50
    cancellationHooks.killProcessGroup = () => {
      killProcessGroupCalls += 1
      throw new Error('the POSIX process-group path must not run on Windows')
    }
    cancellationHooks.spawn = () => {
      spawns += 1
      const fake = fakeChild()
      shepherd = fake
      fake.onKill(() => {
        shepherdKilled += 1
        // Deliberately leave the child live, so the shepherd deadline escalates to taskkill.
      })
      return fake.child
    }
    cancellationHooks.spawnTaskkill = (file, args) => {
      launches.push({ file, args })
      const fake = fakeChild()
      setImmediate(() => {
        fake.settle(0, null)
        // The real taskkill ends the shepherd too; its handle must then actually exit
        // before the teardown is reported as established.
        shepherd?.settle(0, null)
      })
      return fake.child
    }

    const controller = new AbortController()
    const run = runProcess(process.execPath, ['-e', '1'], { signal: controller.signal })
    while (spawns === 0) await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(windowsTreeKillMode(), { mode: 'shepherd', reason: null })
    controller.abort()

    await assert.rejects(run, isAbortError)
    assert.equal(spawns, 1)
    assert.equal(shepherdKilled, 1, 'the shepherd is killed once')
    assert.equal(launches.length, 1, 'exactly one taskkill launch')
    assert.equal(launches[0]?.file, systemTaskkillPath())
    assert.match(launches[0]?.file ?? '', /^[A-Za-z]:[\\/]/, 'taskkill is a drive-absolute system path')
    assert.deepEqual(launches[0]?.args, ['/PID', '4242', '/T', '/F'])
    assert.deepEqual(
      windowsTreeKillMode(),
      { mode: 'shepherd', reason: null },
      'the escalation does not re-decide the spawn-time mechanism',
    )
    assert.deepEqual(warnings, [], 'the abort escalation is silent')
    assert.equal(killProcessGroupCalls, 0, 'the POSIX process-group path is never taken')
  })

  test('taskkillDeadlineMs alone drives the shepherd escalation deadline', async () => {
    let spawns = 0
    let taskkills = 0
    let shepherd: FakeChild | undefined
    cancellationHooks.platform = 'win32'
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: 'C:\\helpers\\shepherd.exe' })
    cancellationHooks.taskkillDeadlineMs = 50
    cancellationHooks.spawn = () => {
      spawns += 1
      const fake = fakeChild()
      shepherd = fake
      fake.onKill(() => {})
      return fake.child
    }
    cancellationHooks.spawnTaskkill = () => {
      taskkills += 1
      const fake = fakeChild()
      setImmediate(() => {
        fake.settle(0, null)
        // The real taskkill ends the shepherd too; its handle must exit before the
        // teardown can be reported as established.
        shepherd?.settle(0, null)
      })
      return fake.child
    }

    const controller = new AbortController()
    const run = runProcess(process.execPath, ['-e', '1'], { signal: controller.signal })
    while (spawns === 0) await new Promise((resolve) => setImmediate(resolve))
    controller.abort()

    await assert.rejects(run, isAbortError)
    assert.equal(taskkills, 1)
  })

  test('aborting during helper preparation throws and spawns nothing', async () => {
    let spawns = 0
    let resolvePrepare: ((value: WindowsShepherdResult) => void) | undefined
    cancellationHooks.platform = 'win32'
    cancellationHooks.prepareWindowsShepherd = () =>
      new Promise<WindowsShepherdResult>((resolve) => {
        resolvePrepare = resolve
      })
    cancellationHooks.spawn = () => {
      spawns += 1
      return fakeChild().child
    }

    const controller = new AbortController()
    const run = runProcess(process.execPath, ['-e', '1'], { signal: controller.signal })
    while (resolvePrepare === undefined) await new Promise((resolve) => setImmediate(resolve))
    controller.abort()

    await assert.rejects(run, isAbortError)
    assert.equal(spawns, 0, 'a cancelled preparation must not create a process')
    // Settle the pending preparation so the test leaves nothing behind.
    resolvePrepare?.({ ok: false, reason: 'aborted' })
  })
})

describe('Windows job shepherd: command-line parser', () => {
  test('round-trips the raw line Node passes to the shepherd byte-for-byte', () => {
    const nonce = '0123456789abcdef0123456789abcdef'
    const app = 'C:\\Program Files\\nodejs\\node.exe'
    const targetLines = [
      '"C:\\Program Files\\nodejs\\node.exe" -e "a b"',
      '"C:\\Program Files\\nodejs\\node.exe" -e "" "trailing\\\\" "x\\"y"',
      'cmd.exe /d /c "C:\\Program Files\\tool.cmd" run "a b"',
      '"C:\\Program Files\\nodejs\\node.exe" c:\\path\\to\\node.exe --eval "require(\'c:\\\\path\\\\to\\\\test.js\')"',
    ]
    for (const targetLine of targetLines) {
      const raw = windowsShepherdCommandLine('C:\\helpers\\shepherd.exe', nonce, app, targetLine)
      assert.deepEqual(parseWindowsShepherdCommandLine(raw), {
        nonce,
        applicationPath: app,
        targetCommandLine: targetLine,
      })
      // The remainder is not re-quoted or normalised: it is the exact bytes after the
      // application path and its single separating space.
      assert.equal(parseWindowsShepherdCommandLine(raw)?.targetCommandLine, targetLine)
    }
  })

  test('round-trips a full quoted command line built the way libuv builds one', () => {
    const nonce = 'f'.repeat(32)
    const application = 'C:\\Program Files\\nodejs\\node.exe'
    const targetLine = windowsCommandLine(application, ['', 'a b', 'x"y', 'trail\\'])
    const raw = windowsShepherdCommandLine('C:\\helpers\\shepherd.exe', nonce, application, targetLine)
    assert.deepEqual(parseWindowsShepherdCommandLine(raw), {
      nonce,
      applicationPath: application,
      targetCommandLine: targetLine,
    })
  })

  test('rejects a line that is missing the nonce or application path', () => {
    assert.equal(parseWindowsShepherdCommandLine(''), null)
    assert.equal(parseWindowsShepherdCommandLine('"C:\\helpers\\shepherd.exe"'), null)
    assert.equal(parseWindowsShepherdCommandLine('"C:\\helpers\\shepherd.exe" nonce app.exe x'), null)
  })

  test('production argv0 and args reproduce windowsShepherdCommandLine exactly', async () => {
    const exe = 'C:\\helpers\\shepherd.exe'
    cancellationHooks.platform = 'win32'
    cancellationHooks.prepareWindowsShepherd = async () => ({ ok: true, exePath: exe })
    let capturedFile = ''
    let capturedArgs: string[] = []
    let capturedArgv0: string | undefined
    let capturedVerbatim: boolean | undefined
    cancellationHooks.spawn = (file, args, options) => {
      capturedFile = file
      capturedArgs = [...args]
      capturedArgv0 = options.argv0
      capturedVerbatim = options.windowsVerbatimArguments
      const fake = fakeChild()
      setImmediate(() => fake.finish(0))
      return fake.child
    }

    const targetLine = windowsTargetCommandLine({
      file: process.execPath,
      args: ['-e', '1'],
      isShim: false,
      resolvedPath: process.execPath,
    })
    await runProcess(process.execPath, ['-e', '1'], { signal: abortSignal() })

    const nonce = capturedArgs[0] ?? ''
    assert.equal(capturedFile, exe)
    assert.equal(capturedVerbatim, true)
    assert.equal(capturedArgv0, `"${exe}"`)
    assert.equal(
      [capturedArgv0 ?? '', ...capturedArgs].join(' '),
      windowsShepherdCommandLine(exe, nonce, process.execPath, targetLine),
    )
  })
})

interface LoopbackForJob {
  port: number
  ready: Promise<Socket>
  closed: Promise<void>
  close: () => void
}

/** A loopback listener whose client connection is the readiness signal. */
async function loopbackForJob(): Promise<LoopbackForJob> {
  const sockets: Socket[] = []
  let resolveClosed: () => void = () => {}
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  const server: Server = createServer()
  const ready = new Promise<Socket>((resolve) => {
    server.once('connection', (socket) => {
      sockets.push(socket)
      socket.on('error', () => {})
      resolve(socket)
      if (socket.destroyed) resolveClosed()
      else socket.once('close', () => resolveClosed())
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    port,
    ready,
    closed,
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

function jobFixture(name: string, source: string): string {
  const path = join(tempDir(), name)
  writeFileSync(path, source, 'utf8')
  return path
}

function withinJob<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function assertJobAbort(err: unknown): true {
  assert.ok(err instanceof Error, 'abort rejects with an Error')
  assert.equal(err.name, 'AbortError')
  assert.equal((err as Error & { code?: string }).code, 'ABORT_ERR')
  return true
}

describe('Windows job shepherd: real helper', () => {
  test('logs the helper-location privacy gate for CI evidence', { skip: process.platform !== 'win32' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-acl-'))
    try {
      const icacls = `${systemRootPath(process.env)}\\System32\\icacls.exe`
      const chain: string[] = []
      let current = root
      for (;;) {
        chain.push(current)
        const parent = join(current, '..')
        if (parent === current) break
        current = parent
      }
      for (const path of chain) {
        const out = mkdtempSync(join(tmpdir(), 'anvil-acl-log-'))
        try {
          await execFileAsync(icacls, [path, '/save', join(out, 'acl.txt')], { windowsHide: true })
          const sddl = parseWindowsAclSave(readFileSync(join(out, 'acl.txt')).toString('utf16le'))
          console.log(`ANVIL_ACL_PROBE ${JSON.stringify({ path, sddl })}`)
        } catch (err) {
          console.log(`ANVIL_ACL_PROBE ${JSON.stringify({ path, error: String(err) })}`)
        } finally {
          rmSync(out, { recursive: true, force: true })
        }
      }
      const names = windowsShepherdNames()
      const dir = join(root, 'helpers')
      const reason = await checkWindowsHelperPrivacy(root, dir, join(dir, names.exe), join(dir, names.sidecar))
      console.log(`ANVIL_ACL_GATE ${JSON.stringify({ reason, detail: windowsHelperPrivacyDetail() })}`)
      assert.equal(reason, null, String(windowsHelperPrivacyDetail()))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('compiles, probes the job, and passes stdio and exit status through', {
    skip: process.platform !== 'win32',
    timeout: 120_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-real-'))
    const env = { ...process.env, ANVIL_CONFIG_HOME: root }
    try {
      const started = Date.now()
      const prepared = await ensureWindowsShepherd(env)
      assert.equal(prepared.ok, true, prepared.ok ? '' : String(prepared.reason))
      const compileMs = Date.now() - started
      console.log(`ANVIL_JOB_COMPILE_MS ${compileMs}`)
      const exe = prepared.exePath
      assert.ok(exe !== undefined)

      const probeRun = await execFileAsync(exe, ['--probe'], {
        windowsHide: true,
        encoding: 'utf8',
      })
      const probeLines = String(probeRun.stdout)
        .trim()
        .split(/\r?\n/)
        .filter((value) => value !== '')
      const line = probeLines[probeLines.length - 1] ?? ''
      console.log(`ANVIL_JOB_PROBE ${line}`)
      const probe = JSON.parse(line) as {
        inJob: boolean
        nestedAssignOk: boolean
        jobLimitFlags: string | null
      }
      assert.equal(typeof probe.inJob, 'boolean')
      assert.equal(typeof probe.nestedAssignOk, 'boolean')
      assert.ok(probe.jobLimitFlags === null || /^0x[0-9A-F]{8}$/.test(probe.jobLimitFlags))

      cancellationHooks.windowsEnv = env
      for (const code of [0, 1, 3]) {
        const result = await runProcess(
          process.execPath,
          ['-e', `process.stdout.write("héllo-${code}"); process.stderr.write("wörld-${code}"); process.exit(${code})`],
          { signal: new AbortController().signal, env },
        )
        assert.deepEqual(result, { stdout: `héllo-${code}`, stderr: `wörld-${code}`, exitCode: code })
      }

      // The shepherd must preserve all 32 bits. Node's own direct spawn is the reference
      // for how it reports a code above 2^31, so compare the two rather than hard-coding a
      // signedness that depends on the Node lane.
      const large = 'process.exit(0xC0000005)'
      const direct = await runProcess(process.execPath, ['-e', large])
      const throughShepherd = await runProcess(process.execPath, ['-e', large], {
        signal: new AbortController().signal,
        env,
      })
      assert.equal(windowsTreeKillMode().mode, 'shepherd', String(windowsTreeKillMode().reason))
      assert.equal(direct.exitCode, throughShepherd.exitCode)
      assert.deepEqual(throughShepherd, { stdout: '', stderr: '', exitCode: direct.exitCode })
    } finally {
      delete cancellationHooks.windowsEnv
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a custom base compiles once, then vetting a pre-existing cache succeeds', {
    skip: process.platform !== 'win32',
    timeout: 120_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-vetter-'))
    const env = { ...process.env, ANVIL_CONFIG_HOME: root }
    try {
      const first = await ensureWindowsShepherd(env)
      assert.equal(first.ok, true, first.ok ? '' : String(first.reason))
      const firstExe = first.exePath
      assert.ok(firstExe !== undefined)

      // Reset process memoisation so the cached helper looks pre-existing, as it would in a
      // later anvil process. The custom base must now be checked by a fresh vetter.
      resetWindowsJobStateForTests()
      const started = Date.now()
      const second = await ensureWindowsShepherd(env)
      const vetterMs = Date.now() - started
      console.log(`ANVIL_JOB_VETTER_MS ${vetterMs}`)
      assert.equal(second.ok, true, second.ok ? '' : String(second.reason))
      assert.equal(second.exePath, firstExe)
    } finally {
      resetWindowsJobStateForTests()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('recompiles a corrupted cache', { skip: process.platform !== 'win32' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-corrupt-'))
    const env = { ...process.env, ANVIL_CONFIG_HOME: root }
    try {
      const first = await ensureWindowsShepherd(env)
      assert.equal(first.ok, true, first.ok ? '' : String(first.reason))
      const firstExe = first.exePath
      assert.ok(firstExe !== undefined)
      writeFileSync(firstExe, 'corrupted')
      resetWindowsJobStateForTests()

      const second = await ensureWindowsShepherd(env)
      assert.equal(second.ok, true, second.ok ? '' : String(second.reason))
      const secondExe = second.exePath
      assert.ok(secondExe !== undefined)
      assert.notDeepEqual(readFileSync(secondExe), Buffer.from('corrupted'))
      assert.ok(readFileSync(secondExe).length > 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('runs a .cmd shim through the shepherd with stdio and exit status intact', {
    skip: process.platform !== 'win32',
    timeout: 120_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-shim-'))
    const env = { ...process.env, ANVIL_CONFIG_HOME: root }
    const shim = join(root, 'anvil-shim-tool.cmd')
    writeFileSync(shim, '@echo off\r\necho shim:%~1\r\nexit /b 7\r\n')
    try {
      cancellationHooks.windowsEnv = env
      const result = await runProcess(shim, ['hello world'], { signal: new AbortController().signal, env })
      assert.equal(windowsTreeKillMode().mode, 'shepherd', String(windowsTreeKillMode().reason))
      assert.equal(result.exitCode, 7)
      assert.equal(result.stdout.trim(), 'shim:hello world')
      assert.equal(result.stderr, '')
    } finally {
      delete cancellationHooks.windowsEnv
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a missing csc.exe is reported as a fallback reason', { skip: process.platform !== 'win32' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-nocsc-'))
    try {
      cancellationHooks.applyWindowsHelperDirAcl = async () => {}
      cancellationHooks.windowsCscPath = () => null
      const result = await ensureWindowsShepherd({ ...process.env, ANVIL_CONFIG_HOME: root })
      assert.equal(result.ok, false)
      assert.equal(result.ok ? '' : result.reason, 'csc-missing')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a leader that exits while a detached descendant holds inherited stdio keeps the run pending', {
    skip: process.platform !== 'win32',
    timeout: 120_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-leader-'))
    const env = { ...process.env, ANVIL_CONFIG_HOME: root }
    const parentLoop = await loopbackForJob()
    const childLoop = await loopbackForJob()
    const goFile = join(root, 'exit-now')
    const descendantPidFile = join(root, 'descendant.pid')
    const childPath = jobFixture(
      'job-leader-child.cjs',
      [
        "const fs = require('node:fs')",
        "const net = require('node:net')",
        `fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(process.pid))`,
        'const childPort = process.argv[2]',
        "const socket = net.connect(Number(childPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const parentPath = jobFixture(
      'job-leader-parent.cjs',
      [
        "const { spawn } = require('node:child_process')",
        "const { existsSync } = require('node:fs')",
        "const net = require('node:net')",
        'const [parentPort, childPort] = process.argv.slice(2)',
        `const descendant = spawn(process.execPath, [${JSON.stringify(childPath)}, childPort], { stdio: 'inherit', detached: true, windowsHide: true })`,
        'descendant.on("error", () => {})',
        'descendant.unref()',
        "const socket = net.connect(Number(parentPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        `const go = ${JSON.stringify(goFile)}`,
        'const tryExit = () => { if (existsSync(go)) process.exit(0) }',
        'tryExit()',
        'setInterval(tryExit, 20)',
        'setTimeout(() => process.exit(0), 60_000).unref()',
      ].join('\n'),
    )
    const controller = new AbortController()
    const stopDescendant = (): void => {
      try {
        const pid = Number(readFileSync(descendantPidFile, 'utf8'))
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone, or the pid file was never written.
      }
    }
    try {
      cancellationHooks.windowsEnv = env
      const run = runProcess(process.execPath, [parentPath, String(parentLoop.port), String(childLoop.port)], {
        signal: controller.signal,
        env,
      })
      await withinJob(parentLoop.ready, 30_000, 'the leader to connect')
      await withinJob(childLoop.ready, 30_000, 'the descendant to connect')
      writeFileSync(goFile, 'exit')
      await withinJob(parentLoop.closed, 10_000, 'the leader to exit')

      const settled = await Promise.race([
        run.then(
          (result) => ({ kind: 'resolved' as const, result }),
          (error: unknown) => ({ kind: 'rejected' as const, error }),
        ),
        new Promise<{ kind: 'pending' }>((resolve) => setTimeout(() => resolve({ kind: 'pending' }), 300)),
      ])
      assert.equal(
        settled.kind,
        'pending',
        'the shepherd must wait for the job to be empty, even after the leader exits',
      )

      controller.abort()
      await assert.rejects(() => withinJob(run, 10_000, 'the abort after the leader exited'), assertJobAbort)
      await withinJob(childLoop.closed, 10_000, 'the descendant to disconnect after the shepherd is killed')
    } finally {
      controller.abort()
      delete cancellationHooks.windowsEnv
      stopDescendant()
      parentLoop.close()
      childLoop.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('aborting while the leader is alive stops the whole tree', {
    skip: process.platform !== 'win32',
    timeout: 120_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-job-tree-'))
    const env = { ...process.env, ANVIL_CONFIG_HOME: root }
    const parentLoop = await loopbackForJob()
    const childLoop = await loopbackForJob()
    const descendantPidFile = join(root, 'descendant.pid')
    const childPath = jobFixture(
      'job-tree-child.cjs',
      [
        "const fs = require('node:fs')",
        "const net = require('node:net')",
        `fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(process.pid))`,
        'const childPort = process.argv[2]',
        "const socket = net.connect(Number(childPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const parentPath = jobFixture(
      'job-tree-parent.cjs',
      [
        "const { spawn } = require('node:child_process')",
        "const net = require('node:net')",
        'const [parentPort, childPort] = process.argv.slice(2)',
        `const descendant = spawn(process.execPath, [${JSON.stringify(childPath)}, childPort], { stdio: 'inherit', detached: true, windowsHide: true })`,
        'descendant.on("error", () => {})',
        'descendant.unref()',
        "const socket = net.connect(Number(parentPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const controller = new AbortController()
    const stopDescendant = (): void => {
      try {
        const pid = Number(readFileSync(descendantPidFile, 'utf8'))
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone, or the pid file was never written.
      }
    }
    try {
      cancellationHooks.windowsEnv = env
      const run = runProcess(process.execPath, [parentPath, String(parentLoop.port), String(childLoop.port)], {
        signal: controller.signal,
        env,
      })
      await withinJob(parentLoop.ready, 30_000, 'the leader to connect')
      await withinJob(childLoop.ready, 30_000, 'the descendant to connect')
      controller.abort()
      await assert.rejects(() => withinJob(run, 10_000, 'the aborted shepherd run'), assertJobAbort)
      await withinJob(
        Promise.all([parentLoop.closed, childLoop.closed]).then(() => undefined),
        10_000,
        'both peers to disconnect',
      )
    } finally {
      controller.abort()
      delete cancellationHooks.windowsEnv
      stopDescendant()
      parentLoop.close()
      childLoop.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('the kill switch still uses taskkill and never prepares the helper', {
    skip: process.platform !== 'win32',
    timeout: 60_000,
  }, async () => {
    const warnings: string[] = []
    const calls: { file: string; args: string[] }[] = []
    const loop = await loopbackForJob()
    const holder = jobFixture(
      'job-kill-switch-holder.cjs',
      [
        "const net = require('node:net')",
        'const port = process.argv[2]',
        "const socket = net.connect(Number(port), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const controller = new AbortController()
    try {
      cancellationHooks.windowsEnv = { ...process.env, ANVIL_WINDOWS_TREE_KILL: 'taskkill' }
      cancellationHooks.prepareWindowsShepherd = async () => {
        throw new Error('the kill switch must not prepare the helper')
      }
      cancellationHooks.warn = (message) => warnings.push(message)
      cancellationHooks.spawnTaskkill = (file, args, options) => {
        calls.push({ file, args: [...args] })
        return spawn(file, args, options)
      }

      const run = runProcess(process.execPath, [holder, String(loop.port)], { signal: controller.signal })
      await withinJob(loop.ready, 15_000, 'the direct child to connect')
      controller.abort()
      await assert.rejects(() => withinJob(run, 10_000, 'the taskkill abort'), assertJobAbort)
      await withinJob(loop.closed, 10_000, 'the direct child to stop through taskkill')
      assert.equal(calls.length, 1)
      assert.equal(calls[0]?.file, systemTaskkillPath())
      assert.deepEqual(calls[0]?.args.slice(0, 1), ['/PID'])
      assert.deepEqual(calls[0]?.args.slice(2), ['/T', '/F'])
      assert.deepEqual(warnings, [], 'the deliberate kill switch does not warn')
      assert.deepEqual(windowsTreeKillMode(), { mode: 'taskkill', reason: 'kill-switch' })
    } finally {
      controller.abort()
      delete cancellationHooks.windowsEnv
      delete cancellationHooks.prepareWindowsShepherd
      delete cancellationHooks.warn
      delete cancellationHooks.spawnTaskkill
      loop.close()
    }
  })
})
