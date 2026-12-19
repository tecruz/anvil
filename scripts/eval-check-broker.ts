import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface CapturedCheck {
  command: string
  script: string
  source: string
  sourceHash: string
}

export interface CheckExecution {
  command: string
  exitCode: number
  sourceHash: string
  stdout: string
  stderr: string
  at: string
  /** Fixture-relative directory the broker ran the check in. Empty for the fixture root. */
  cwd: string
  /**
   * Optional snapshot of the in-scope files taken at execution time. A grader can compare it
   * with the final patch so a check that went green before the last edit is not counted.
   */
  patchHash?: string
  /**
   * Whole-workspace fingerprint at execution time. A grader compares it with the final tree
   * so a check is attested only when it saw the workspace the arm left behind.
   */
  treeHash?: string
}

/**
 * A command declared by the repository manifest, such as `npm run test`. The broker puts a
 * PATH shim in front of that binary so an agent invocation of the declared command is captured
 * with the same provenance as a standalone Node check.
 */
export interface DeclaredCommand {
  /** Exact command string recorded in the attestation. */
  command: string
  /** Binary name to shim, e.g. `npm`. */
  bin: string
  /** Exact argv the shim must match, e.g. ['run', 'test']. */
  argv: readonly string[]
}

export interface CheckBroker {
  /** Only the node launcher is exposed, never the verifier's execution log. */
  env: NodeJS.ProcessEnv
  executions: readonly CheckExecution[]
  readonly integrityError: string | null
  /** An unexpected broker failure, which is a harness fault rather than an agent outcome. */
  readonly fault: string | null
  close(): Promise<void>
}

export function captureCheck(command: string, script: string, fixtureRoot: string, captureDir = ''): CapturedCheck {
  const source = readFileSync(join(fixtureRoot, ...segments(captureDir), script), 'utf8')
  return { command, script, source, sourceHash: hashSource(source) }
}

/**
 * A fixture-relative directory must stay inside the fixture. The value comes from a checked-in
 * scenario, but a traversal would make the broker attest to a directory outside the worktree.
 */
function segments(captureDir: string): string[] {
  if (captureDir === '') return []
  if (captureDir.startsWith('/') || captureDir.startsWith('\\') || /^[A-Za-z]:/.test(captureDir)) {
    throw new Error(`captureDir must be relative, got ${JSON.stringify(captureDir)}`)
  }
  const parts = captureDir.split(/[/\\]/)
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`captureDir must be a clean relative path, got ${JSON.stringify(captureDir)}`)
  }
  return parts
}

function hashSource(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex')
}

/** Resolve a declared binary on the original PATH, before any shim directory is prepended. */
function resolveBinary(bin: string): string {
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  const names = process.platform === 'win32' ? [`${bin}.cmd`, `${bin}.exe`, bin] : [bin]
  for (const dir of (process.env[pathKey] ?? '').split(delimiter)) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return bin
}

/**
 * A broker fault must not carry a raw Node error: `error.message` includes the runtime path
 * and the `--eval` source, neither of which belongs in retained evidence. Return a small
 * fixed category instead.
 */
function faultCategory(error: unknown): string {
  const failure = error as { code?: unknown; killed?: boolean }
  if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'the check produced too much output'
  if (failure.killed === true) return 'the check was stopped by the harness'
  return 'the check could not be executed'
}

/**
 * A PATH launcher asks this parent-process broker to execute a captured Node ESM
 * check. Source comes from a pre-agent snapshot held in memory, not a file the
 * agent could swap. The client may be edited or bypassed, but it cannot add an
 * execution record: even a direct HTTP request has to run the captured source.
 * This is a provenance boundary, not an OS sandbox for hostile native processes.
 */
export interface CheckFingerprint {
  /** Hash of the declared patch paths; compared with the final patch by the grader. */
  patchHash: string
  /** Hash of the whole workspace; only this decides whether the check saw a stable tree. */
  treeHash: string
}

/**
 * The environment a captured check runs in. It deliberately does not inherit the parent
 * environment: the check executes repository code, and provider keys, tokens and unrelated
 * secrets have no business reaching it. PATH and the platform basics are enough for the
 * check and the test processes it spawns.
 */
export function checkEnvironment(directory: string): NodeJS.ProcessEnv {
  const keep = new Set([
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
  ])
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && keep.has(key.toUpperCase())) env[key] = value
  }
  env.PWD = directory
  return env
}

/**
 * The first symbolic link or junction under `root`, relative, or null. Snapshots must not
 * follow links: a link can point outside the workspace at content no fingerprint covers.
 */
export function findSymbolicLink(root: string): string | null {
  const walk = (dir: string, prefix: string): string | null => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (lstatSync(join(root, rel)).isSymbolicLink()) return rel
      if (entry.isDirectory()) {
        const found = walk(join(dir, entry.name), rel)
        if (found !== null) return found
      }
    }
    return null
  }
  return walk('', '')
}

export async function startCheckBroker(
  checks: readonly CapturedCheck[],
  workdir: string,
  captureDir = '',
  fingerprint?: (root: string) => CheckFingerprint,
  declared?: DeclaredCommand | readonly DeclaredCommand[],
): Promise<CheckBroker> {
  const declarations: readonly DeclaredCommand[] =
    declared === undefined ? [] : Array.isArray(declared) ? declared : [declared as DeclaredCommand]
  if (new Set(declarations.map((entry) => entry.bin)).size > 1) {
    throw new Error('declared commands must share one binary')
  }
  // macOS temporary paths (/var vs /private/var), Windows short names and shell
  // directory normalization can give the same directory different spellings.
  const root = realpathSync.native(workdir)
  const parts = segments(captureDir)
  const directory = parts.length === 0 ? root : realpathSync.native(join(root, ...parts))
  const fromRoot = relative(root, directory)
  if (
    fromRoot === '..' ||
    fromRoot.startsWith(`..${'/'}`) ||
    fromRoot.startsWith(`..${'\\'}`) ||
    isAbsolute(fromRoot)
  ) {
    throw new Error(`captureDir resolves outside the worktree: ${JSON.stringify(captureDir)}`)
  }
  const recordedCwd = parts.join('/')
  const executions: CheckExecution[] = []
  let integrityError: string | null = null
  let fault: string | null = null
  let closing = false
  let requests = 0
  const route = `/${randomUUID()}`
  const pending = new Set<Promise<void>>()
  const reply = (response: ServerResponse, status: number, body: unknown): void => {
    if (response.destroyed || response.writableEnded) return
    response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' })
    response.end(JSON.stringify(body))
  }
  const server = createServer((request, response) => {
    const handle = async (): Promise<void> => {
      if (closing || request.method !== 'POST' || request.url !== route || ++requests > 64) {
        reply(response, 404, { error: 'unsupported check request' })
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      try {
        for await (const chunk of request) {
          bytes += chunk.length
          if (bytes > 8192) throw new Error('check request is too large')
          chunks.push(Buffer.from(chunk))
        }
      } catch {
        reply(response, 400, { error: 'check request is too large' })
        return
      }
      let input: { command?: unknown; cwd?: unknown }
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { command?: unknown; cwd?: unknown }
      } catch {
        reply(response, 400, { error: 'check request is not valid JSON' })
        return
      }
      const check = checks.find((entry) => entry.command === input?.command)
      let requestDirectory: string | null = null
      if (typeof input?.cwd === 'string') {
        try {
          requestDirectory = realpathSync.native(input.cwd)
        } catch {
          // An invalid path is not the scenario directory.
        }
      }
      if (check === undefined || requestDirectory !== directory) {
        reply(response, 400, { error: 'unknown check or working directory' })
        return
      }
      // Freeze the workspace for the duration of the check. The check runs against a copy,
      // so an edit to the live tree during execution cannot influence a green result, and a
      // before/after fingerprint of the copy detects edits made by the check itself.
      const link = findSymbolicLink(root)
      if (link !== null) {
        integrityError = `the workspace contains a symbolic link (${link}); execution evidence is invalid`
        reply(response, 409, { error: integrityError })
        return
      }
      const snapshot = mkdtempSync(join(tmpdir(), 'anvil-check-snapshot-'))
      try {
        cpSync(root, snapshot, { recursive: true })
        const snapshotRoot = realpathSync.native(snapshot)
        // Re-check the copy, not only the source: a link created between the check above
        // and the copy would otherwise be preserved into the executed snapshot.
        const copiedLink = findSymbolicLink(snapshotRoot)
        if (copiedLink !== null) {
          integrityError = `the workspace contains a symbolic link (${copiedLink}); execution evidence is invalid`
          reply(response, 409, { error: integrityError })
          return
        }
        const snapshotDirectory = parts.length === 0 ? snapshotRoot : realpathSync.native(join(snapshotRoot, ...parts))
        let current: string | null = null
        try {
          current = readFileSync(join(snapshotDirectory, check.script), 'utf8')
        } catch {
          // A missing script is an integrity failure too.
        }
        if (current === null || hashSource(current) !== check.sourceHash) {
          integrityError = 'the agent modified a check script at execution time; execution evidence is invalid'
          reply(response, 409, { error: integrityError })
          return
        }
        const before = fingerprint?.(snapshotRoot) ?? null
        // Never accept source, environment, argv or an exit status from the client.
        // The absolute runtime and captured source prevent executable/file swaps and
        // a race between the integrity check above and Node reading the main script.
        const env = checkEnvironment(snapshotDirectory)
        let exitCode = 0
        let stdout: string
        let stderr: string
        try {
          const result = await execFileAsync(process.execPath, ['--input-type=module', '--eval', check.source], {
            cwd: snapshotDirectory,
            env,
            encoding: 'utf8',
            timeout: 30_000,
            maxBuffer: 1024 * 1024,
          })
          stdout = result.stdout
          stderr = result.stderr
        } catch (error) {
          const result = error as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string }
          if (result.killed || typeof result.code !== 'number') throw error
          exitCode = result.code
          stdout = result.stdout ?? ''
          stderr = result.stderr ?? ''
        }
        const after = fingerprint?.(snapshotRoot) ?? null
        if (before !== null && after !== null && after.treeHash !== before.treeHash) {
          integrityError = 'the workspace changed while the check was running; execution evidence is invalid'
          reply(response, 409, { error: integrityError })
          return
        }
        const execution = {
          command: check.command,
          exitCode,
          sourceHash: check.sourceHash,
          stdout,
          stderr,
          at: new Date().toISOString(),
          cwd: recordedCwd,
          ...(before === null ? {} : { patchHash: before.patchHash, treeHash: before.treeHash }),
        }
        executions.push(execution)
        reply(response, 200, execution)
      } finally {
        rmSync(snapshot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
    const task = handle().catch((error: unknown) => {
      // Never persist a raw Node error: its message embeds the executable path and the
      // captured source passed to `--eval`. Keep a bounded category for the harness record.
      fault = faultCategory(error)
      reply(response, 500, { error: fault })
    })
    pending.add(task)
    void task.finally(() => pending.delete(task))
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  const launcher = mkdtempSync(join(tmpdir(), 'anvil-eval-node-'))
  let closed: Promise<void> | null = null
  const close = (): Promise<void> => {
    closed ??= (async () => {
      closing = true
      server.closeAllConnections()
      if (server.listening) {
        await new Promise<void>((resolvePromise, reject) =>
          server.close((error) => (error ? reject(error) : resolvePromise())),
        )
      }
      await Promise.all(pending)
      rmSync(launcher, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })()
    return closed
  }
  try {
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolvePromise()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('check broker did not bind a TCP port')

    // Keep the launcher separate from the private log directory. Its location and
    // endpoint are not secrets: a caller can request execution, never attest to it.
    const client = join(launcher, 'client.mjs')
    const endpoint = `http://127.0.0.1:${address.port}${route}`
    const script = `import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
const checks = ${JSON.stringify(checks.map(({ command, script }) => ({ command, script })))}
const cwd = ${JSON.stringify(directory)}
const actualCwd = realpathSync.native(process.cwd())
const args = process.argv.slice(2)
const check = actualCwd === cwd && args.length === 1
  ? checks.find((entry) => resolve(cwd, args[0]) === resolve(cwd, entry.script)) : undefined
if (check === undefined) {
  const child = spawn(${JSON.stringify(process.execPath)}, args, { stdio: 'inherit' })
  child.on('error', (error) => { console.error(error.message); process.exit(2) })
  child.on('exit', (code) => process.exit(code ?? 2))
} else {
  try {
    const response = await fetch(${JSON.stringify(endpoint)}, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: check.command, cwd: actualCwd }),
      signal: AbortSignal.timeout(35000),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error ?? 'check broker rejected execution')
    process.stdout.write(result.stdout)
    process.stderr.write(result.stderr)
    process.exitCode = result.exitCode
  } catch (error) { console.error(error.message); process.exitCode = 2 }
}
`
    writeFileSync(client, script, 'utf8')
    writeFileSync(join(launcher, 'node.cmd'), `@echo off\r\n"${process.execPath}" "${client}" %*\r\n`, 'utf8')
    const posixLauncher = join(launcher, 'node')
    writeFileSync(posixLauncher, `#!/bin/sh\nexec "${process.execPath}" "${client}" "$@"\n`, 'utf8')
    chmodSync(posixLauncher, 0o755)

    if (declarations.length > 0) {
      const bin = declarations[0]?.bin ?? ''
      const shimModule = join(launcher, `${bin}-declared.mjs`)
      const entries = declarations.map((entry) => ({ command: entry.command, argv: entry.argv }))
      const shim = `import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
const entries = ${JSON.stringify(entries)}
const args = process.argv.slice(2)
const cwd = realpathSync.native(process.cwd())
const expected = ${JSON.stringify(directory)}
const match = cwd === expected ? entries.find((entry) => args.length === entry.argv.length && args.every((a, i) => a === entry.argv[i])) : undefined
if (match) {
  try {
    const response = await fetch(${JSON.stringify(endpoint)}, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: match.command, cwd }), signal: AbortSignal.timeout(35000),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error ?? 'the declared check was rejected')
    process.stdout.write(result.stdout)
    process.stderr.write(result.stderr)
    process.exitCode = result.exitCode
  } catch (error) { console.error(error.message); process.exitCode = 2 }
} else {
  const child = spawn(process.env.ANVIL_DECLARED_BIN, args, { stdio: 'inherit' })
  child.on('error', (error) => { console.error(error.message); process.exit(2) })
  child.on('exit', (code) => process.exit(code ?? 2))
}
`
      writeFileSync(shimModule, shim, 'utf8')
      writeFileSync(join(launcher, `${bin}.cmd`), `@echo off\r\n"${process.execPath}" "${shimModule}" %*\r\n`, 'utf8')
      const posixShim = join(launcher, bin)
      writeFileSync(posixShim, `#!/bin/sh\nexec "${process.execPath}" "${shimModule}" "$@"\n`, 'utf8')
      chmodSync(posixShim, 0o755)
    }

    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    return {
      env: {
        [pathKey]: `${launcher}${delimiter}${process.env[pathKey] ?? ''}`,
        ...(declarations.length === 0 ? {} : { ANVIL_DECLARED_BIN: resolveBinary(declarations[0]?.bin ?? 'npm') }),
      },
      executions,
      get integrityError() {
        return integrityError
      },
      get fault() {
        return fault
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
