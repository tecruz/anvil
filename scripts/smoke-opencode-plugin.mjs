/**
 * `npm run smoke:plugin` -- load the built plugin on a real OpenCode 2.x and call its tools.
 *
 * This is the one check the rest of the suite cannot make: that OpenCode's own loader
 * accepts the package directory, that the plugin reaches `setup` on the release the
 * typings came from, and that its tools actually run from inside the host. Everything
 * else runs the plugin against a fake context.
 *
 * It is not part of `npm test` because it needs an installed OpenCode binary, and it does
 * not run a model: a disposable companion plugin reads the tool registry after Anvil
 * registers (`ctx.tool.list()` reflects every registration so far) and calls each tool
 * directly. No session, no provider, no bill.
 *
 * A server-only plugin does not appear in `opencode plugin list` -- that command filters
 * to plugins with a TUI part. The host's own registry is `GET /api/plugin` on the private
 * server, and that is what this script checks for id `anvil` and `state.status: active`.
 *
 * Everything is hermetic:
 *
 *   - `HOME`, the XDG directories, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and
 *     `PROGRAMDATA` all point inside one temporary directory, so the user's real
 *     `~/.config/opencode` and Windows app data are never read or written. The CLI's own
 *     config/cache/data roots are redirected too.
 *   - Both Git and OpenCode get an allowlisted environment rather than a copy of this
 *     process's. A temporary `HOME` alone does not help if `OPENCODE_CONFIG`,
 *     `OPENCODE_DB`, `GIT_DIR` or a token is passed through: those point back at the real
 *     installation or the real credentials, so they are not forwarded. No caller
 *     `OPENCODE_*` variable survives, and project config discovery is disabled explicitly.
 *   - On Linux and macOS, the real system config directory (`/etc/opencode` or
 *     `/Library/Application Support/opencode`) must be absent. If it exists or cannot be
 *     checked, the smoke exits nonzero rather than reading it; it never modifies the host.
 *     On Windows the redirected `PROGRAMDATA` is the isolation.
 *   - A disposable ancestor config inside the temp root carries a marker plugin. The smoke
 *     fails if that marker loads, which proves project/ancestor discovery stayed off.
 *   - The fixture is a throwaway git repository with a fixture ticket and no
 *     `package.json`, so no playbook can match; the smoke asserts `anvil_plan` reports an
 *     empty `data.playbooks` list.
 *   - The `anvil` on PATH is a shim over this checkout's built bundle, so the smoke test
 *     exercises the code in this working tree rather than a global install.
 *
 * Usage:
 *   npm run build && npm run smoke:plugin
 *   OPENCODE_BIN=/path/to/opencode npm run smoke:plugin
 *
 * Exit code 0 means OpenCode loaded the plugin, reported it active, all four tools were
 * present with the expected schema, and all four calls succeeded.
 */

import { execFileSync, spawn } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pluginDir = join(repoRoot, 'packages', 'plugin-opencode')
const cliBundle = join(repoRoot, 'packages', 'cli', 'dist', 'cli.js')

/**
 * Find `opencode` the way a shell would: PATH first.
 *
 * The previous default was one machine's install path, which is not a default anyone else
 * has. `OPENCODE_BIN` stays the explicit override.
 *
 * On Windows, only `opencode.exe` is treated as native. An extensionless `opencode` next
 * to `opencode.cmd` is npm's POSIX shell wrapper, not a PE executable: treating it as
 * native would skip a later real `opencode.exe` on PATH and then fail at `spawn`. `.cmd`
 * and `.bat` shims are remembered only so the diagnostic can name them. `spawn` cannot
 * launch a shim without a shell, and this script refuses `shell: true`.
 */
function findOnPath(bin) {
  if (process.platform !== 'win32') {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (dir === '') continue
      const candidate = join(dir, bin)
      try {
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Not here; keep looking.
      }
    }
    return null
  }

  let shim = null
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const exe = join(dir, `${bin}.exe`)
    try {
      accessSync(exe, constants.X_OK)
      return exe
    } catch {
      // No native binary in this directory; remember a shim for the diagnostic.
    }
    for (const ext of ['.cmd', '.bat']) {
      const candidate = join(dir, `${bin}${ext}`)
      try {
        accessSync(candidate, constants.X_OK)
        shim ??= candidate
      } catch {
        // Not here; keep looking.
      }
    }
  }
  return shim
}

/** True when `spawn` cannot launch this path without a shell. */
function isNotNativeBinary(path) {
  if (process.platform !== 'win32') return false
  // `.cmd`/`.bat` are shims. An extensionless name is npm's shell wrapper, not a PE file.
  return !/\.exe$/i.test(path)
}

/**
 * Insist on a native OpenCode binary.
 *
 * A `.cmd`/`.bat` — or an extensionless npm wrapper — found on PATH or named by
 * `OPENCODE_BIN` cannot be `spawn`ed without a shell. Turning that into a message here is
 * the difference between a confusing crash and an instruction the user can act on;
 * `shell: true` is not an option, because it would reopen exactly the command-injection
 * surface this project avoids.
 */
function requireNativeBinary(bin) {
  if (!isNotNativeBinary(bin)) return bin
  process.stderr.write(
    `The OpenCode binary at ${bin} is not a native executable, and this smoke test needs a native OpenCode binary (opencode.exe), not a .cmd/.bat or an extensionless npm shim (it must spawn it directly, without a shell).\n` +
      'Set OPENCODE_BIN to an opencode.exe (for example under %LOCALAPPDATA%\\Programs\\opencode), or install OpenCode through a native installer.\n',
  )
  process.exit(1)
}

/** The installed OpenCode to test against; overridable for another build. */
const opencodeBin = process.env.OPENCODE_BIN ?? findOnPath('opencode') ?? ''

const EXPECTED_TOOLS = ['anvil_doctor', 'anvil_plan', 'anvil_status', 'anvil_ticket']

if (!existsSync(join(pluginDir, 'dist', 'index.js'))) {
  process.stderr.write(`The plugin is not built. Run \`npm run build\` first (${pluginDir}/dist is absent).\n`)
  process.exit(1)
}
if (!existsSync(cliBundle)) {
  process.stderr.write(`The CLI is not built. Run \`npm run build\` first (${cliBundle} is absent).\n`)
  process.exit(1)
}
if (!existsSync(opencodeBin)) {
  process.stderr.write(
    `No OpenCode binary${opencodeBin === '' ? ' on PATH' : ` at ${opencodeBin}`}. Install OpenCode 2.x (minimum 2.3.0) or set OPENCODE_BIN to its path.\n`,
  )
  process.exit(1)
}
requireNativeBinary(opencodeBin)

/**
 * Refuse to run when the host has OpenCode system configuration this smoke cannot isolate.
 *
 * A temporary `HOME` and XDG tree redirect per-user config, and `config.project=false`
 * stops ancestor discovery, but neither touches the system directory. OpenCode 2.3.0 has
 * no environment override for that lookup, so the only honest options are "the path is
 * absent" or "exit". A path that exists -- or whose absence cannot be confirmed, such as
 * an `EACCES` from a parent directory -- fails the run rather than silently reading the
 * host. Nothing here modifies the host.
 *
 * On Windows the lookup follows `PROGRAMDATA`, which this script already points at a
 * temporary directory, so that redirected path *is* the isolation and there is nothing
 * real to check.
 */
function assertNoHostSystemConfig() {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return
  const systemConfig = process.platform === 'darwin' ? '/Library/Application Support/opencode' : '/etc/opencode'
  try {
    lstatSync(systemConfig)
  } catch (error) {
    if (error.code === 'ENOENT') return
    process.stderr.write(
      `Cannot confirm that the OpenCode system config path ${systemConfig} is absent ` +
        `(${error.code ?? error.message}). This smoke test cannot isolate it, so it will not run.\n` +
        'Move it aside yourself and rerun; the smoke never modifies host config.\n',
    )
    process.exit(1)
  }
  process.stderr.write(
    `OpenCode has system configuration at ${systemConfig}. This smoke test cannot isolate ` +
      'that path, so it will not run. Move it aside yourself and rerun; the smoke never ' +
      'modifies host config.\n',
  )
  process.exit(1)
}

/** Run before anything is created on disk: a refusal should not leave a temp root behind. */
assertNoHostSystemConfig()

const root = mkdtempSync(join(tmpdir(), 'anvil-plugin-smoke-'))
const home = join(root, 'home')
const configHome = join(home, '.config')
const dataHome = join(home, '.local', 'share')
const cacheHome = join(home, '.cache')
const stateHome = join(home, '.local', 'state')
const appData = join(home, 'AppData', 'Roaming')
const localAppData = join(home, 'AppData', 'Local')
const programData = join(root, 'ProgramData')
const tmpHome = join(root, 'tmp')
const work = join(root, 'work')
const binDir = join(root, 'bin')
const companionDir = join(root, 'companion')
const markerDir = join(root, 'marker')
const markerFile = join(root, 'ancestor-marker-loaded.txt')
const resultFile = join(root, 'results.json')

function cleanup() {
  rmSync(root, { recursive: true, force: true })
}

/**
 * The variables a child needs to run at all: PATH, locale, temp and the Windows system
 * roots.
 *
 * Deliberately an allowlist rather than `...process.env`. A spread would carry the user's
 * `OPENCODE_CONFIG`, `OPENCODE_DB`, `GIT_DIR`, `GIT_CONFIG_*` and every credential or
 * proxy export into the fixture.
 *
 * Home variables are not on this list at all. `HOME`, `XDG_CONFIG_HOME`,
 * `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and `PROGRAMDATA` are set to temporary paths by
 * `gitEnv()` and `serverEnv()`, and `HOMEDRIVE`/`HOMEPATH` are dropped rather than
 * inherited: a temporary `HOME` does not help if an alternate home pointer still names the
 * real one. The remaining Windows entries stay because OpenCode and Git read them to
 * locate their own runtime, and they are system paths rather than credentials.
 */
const ALLOWED_ENV = [
  'PATH',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  // Certificate locations only: a child that cannot verify TLS is a different failure,
  // and these name public material rather than a credential.
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
]

/** Just the allowlisted variables that are actually set in this process. */
function allowedEnv() {
  const env = {}
  for (const name of ALLOWED_ENV) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

/**
 * The temporary home every child shares.
 *
 * One object rather than two nearly identical sets: the Git commands and the OpenCode
 * server must agree on where the user's config lives, or a check in one of them says
 * nothing about the other.
 */
function tempHomeEnv() {
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    PROGRAMDATA: programData,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: cacheHome,
    XDG_STATE_HOME: stateHome,
    // OpenCode also writes under os.tmpdir()/opencode. Keep that inside the fixture.
    TMPDIR: tmpHome,
    TMP: tmpHome,
    TEMP: tmpHome,
  }
}

/**
 * The environment for the fixture's own Git commands.
 *
 * `HOME` and `XDG_CONFIG_HOME` are the temporary ones, so the user's `~/.gitconfig` is
 * not read, and `GIT_CONFIG_NOSYSTEM` drops `/etc/gitconfig` too. No `GIT_CONFIG_*`
 * variable from the caller survives the allowlist, so a global config cannot be
 * redirected back at the user's. Prompts are off because a credential prompt would hang a
 * run that must stay non-interactive.
 */
function gitEnv() {
  return {
    ...allowedEnv(),
    ...tempHomeEnv(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

/** Run git in the fixture without inheriting a user's config that could change behaviour. */
function git(...args) {
  return execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe', env: gitEnv() })
}

/**
 * A shim over this checkout's bundle.
 *
 * A shell wrapper is fine on POSIX. Windows gets a `.cmd`, which is also the shape the
 * plugin's own `runProcess` resolves through PATHEXT.
 */
function writeAnvilShim() {
  mkdirSync(binDir, { recursive: true })
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'anvil.cmd'), `@echo off\r\n"${process.execPath}" "${cliBundle}" %*\r\n`, 'utf8')
    return
  }
  const shim = join(binDir, 'anvil')
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${cliBundle}" "$@"\n`, 'utf8')
  chmodSync(shim, 0o755)
}

/**
 * A local plugin package that runs after Anvil, lists the registered tools, calls each
 * one, and writes the results where this script can read them.
 *
 * It deliberately does not import `@opencode/plugin`: `Plugin.define` only returns its
 * argument, and keeping the companion dependency-free means the smoke test cannot fail
 * because of how a second local package resolves that import.
 */
function writeCompanion() {
  mkdirSync(companionDir, { recursive: true })
  writeFileSync(
    join(companionDir, 'package.json'),
    JSON.stringify(
      {
        name: 'anvil-plugin-smoke-companion',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      },
      null,
      2,
    ),
    'utf8',
  )
  writeFileSync(
    join(companionDir, 'index.js'),
    `import { writeFileSync } from 'node:fs'\n\n` +
      `export default {\n` +
      `  id: 'anvil-plugin-smoke-companion',\n` +
      `  async setup(ctx) {\n` +
      `    const tools = (await ctx.tool.list()).filter((tool) => tool.id.startsWith('anvil_'))\n` +
      `    const context = {\n` +
      `      sessionID: 'smoke-session',\n` +
      `      agent: 'smoke-agent',\n` +
      `      messageID: 'smoke-message',\n` +
      `      id: 'smoke-call',\n` +
      `      signal: new AbortController().signal,\n` +
      `      progress: async () => {},\n` +
      `    }\n` +
      `    const calls = {}\n` +
      `    for (const tool of tools) {\n` +
      `      try {\n` +
      `        calls[tool.id] = await tool.execute({}, context)\n` +
      `      } catch (error) {\n` +
      `        calls[tool.id] = { error: error instanceof Error ? error.message : String(error) }\n` +
      `      }\n` +
      `    }\n` +
      `    writeFileSync(\n` +
      `      process.env.ANVIL_SMOKE_RESULTS,\n` +
      `      JSON.stringify(\n` +
      `        { tools: tools.map((tool) => ({ id: tool.id, input: tool.input })), calls },\n` +
      `        null,\n` +
      `        2,\n` +
      `      ),\n` +
      `      'utf8',\n` +
      `    )\n` +
      `  },\n` +
      `}\n`,
    'utf8',
  )
}

/**
 * The fixture: a committed git repository with a ticket, so every tool has real input.
 *
 * There is deliberately no `package.json`. The Node playbook matches one, and a matched
 * playbook with discovery seeds is where `plan` would reach the network; without a
 * manifest nothing matches, so the plan stays local and the assertion below can prove it.
 */
function writeFixture() {
  mkdirSync(join(work, '.anvil'), { recursive: true })
  writeFileSync(join(work, 'README.md'), '# smoke fixture\n', 'utf8')
  writeFileSync(
    join(work, '.anvil', 'ticket.md'),
    ['# Smoke ticket', '', 'Acceptance: the plugin tools answer.', ''].join('\n'),
    'utf8',
  )
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'smoke@example.invalid')
  git('config', 'user.name', 'Smoke')
  git('add', '-A')
  git('commit', '-qm', 'fixture')
}

/**
 * A marker plugin in a config above the fixture.
 *
 * `$root` is an ancestor of `$root/work`, so OpenCode's project/ancestor discovery would
 * find `$root/opencode.json` if it were enabled. The plugin writes a file when it loads;
 * the smoke fails if that file appears. Both live inside the temp root and are removed
 * with it, so nothing outside is written.
 */
function writeMarkerConfig() {
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(
    join(markerDir, 'package.json'),
    JSON.stringify(
      {
        name: 'anvil-plugin-smoke-marker',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      },
      null,
      2,
    ),
    'utf8',
  )
  writeFileSync(
    join(markerDir, 'index.js'),
    `import { writeFileSync } from 'node:fs'\n\n` +
      `export default {\n` +
      `  id: 'anvil-plugin-smoke-marker',\n` +
      `  async setup() {\n` +
      `    writeFileSync(${JSON.stringify(markerFile)}, 'marker plugin loaded\\n', 'utf8')\n` +
      `  },\n` +
      `}\n`,
    'utf8',
  )
  writeFileSync(
    join(root, 'opencode.json'),
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        plugins: [{ package: markerDir }],
      },
      null,
      2,
    ),
    'utf8',
  )
}

/** OpenCode's own config for this run, in the isolated home. */
function writeOpencodeConfig() {
  mkdirSync(join(configHome, 'opencode'), { recursive: true })
  writeFileSync(
    join(configHome, 'opencode', 'opencode.json'),
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        plugins: [{ package: pluginDir }, { package: companionDir }],
      },
      null,
      2,
    ),
    'utf8',
  )
}

/**
 * The environment OpenCode, its plugins and the `anvil` shim run under.
 *
 * Allowlisted for the same reason as Git's: a temporary `HOME` does not stop
 * `OPENCODE_CONFIG`, `OPENCODE_DB`, `GIT_DIR` or a token from being inherited by absolute
 * path or by name. Nothing here forwards `OPENCODE_*` from the caller, so any of those
 * are dropped. `ANVIL_CONFIG_HOME` is pointed at the temporary home as well, because the
 * shim would otherwise read the real one.
 */
function serverEnv() {
  return {
    ...allowedEnv(),
    ...tempHomeEnv(),
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    ANVIL_CONFIG_HOME: configHome,
    // Git reads the same temporary home here, and the same rules apply: no system config
    // and no prompt, so the CLI's own Git calls stay inside the fixture.
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    // OpenCode 2.3.0 wires this to `config.project=false`, which skips ancestor config
    // discovery. A temporary cwd alone does not: a config above the fixture would still
    // load. No caller `OPENCODE_*` is forwarded, so this is the only one that survives.
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    // Not every 2.x build reads it, but when it does the host's own home is not consulted.
    OPENCODE_TEST_HOME: home,
    // Installed 2.3.0 wires this to models.fetch=false, so a serve with no session
    // still does not refresh the model catalog over the network.
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    NO_COLOR: '1',
    ANVIL_SMOKE_RESULTS: resultFile,
  }
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

/** Poll a URL until it answers or the deadline passes. */
async function poll(fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value !== undefined) return value
    } catch {
      // The server is still booting; try again.
    }
    await sleep(100)
  }
  return undefined
}

function fail(message, detail = '') {
  server?.kill('SIGKILL')
  cleanup()
  process.stderr.write(`${message}${detail === '' ? '' : `\n${detail}`}\n`)
  process.exit(1)
}

/** The private server, tracked so every exit path can kill it. */
let server

try {
  mkdirSync(tmpHome, { recursive: true })

  writeFixture()
  writeAnvilShim()
  writeCompanion()
  writeMarkerConfig()
  writeOpencodeConfig()

  // A private server, so plugins load and `setup` runs, and no session or model is ever
  // created. The port is ephemeral so concurrent runs cannot collide.
  server = spawn(opencodeBin, ['serve', '--port', '0', '--hostname', '127.0.0.1'], {
    cwd: work,
    env: serverEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  server.unref()

  let stdout = ''
  let stderr = ''
  server.stdout.setEncoding('utf8')
  server.stderr.setEncoding('utf8')
  server.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  server.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  const ready = await poll(() => {
    const url = stdout.match(/server listening on (http:\/\/\S+)/)?.[1]
    const password = stdout.match(/server password (\S+)/)?.[1]
    if (url === undefined || password === undefined) return undefined
    return { url, password }
  }, 60_000)

  if (ready === undefined) {
    fail('OpenCode never reported a listening server.', `stdout:\n${stdout}\nstderr:\n${stderr}`)
  }

  const authorization = `Basic ${Buffer.from(`opencode:${ready.password}`).toString('base64')}`
  const getJson = async (path) => {
    const response = await fetch(`${ready.url}${path}`, { headers: { authorization } })
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`)
    return await response.json()
  }

  // 1. The host registered the plugin itself: id `anvil`, from this local package
  //    directory, and active. A companion that merely ran would not prove that.
  const anvil = await poll(async () => {
    const body = await getJson('/api/plugin')
    return body.data?.find((entry) => entry.id === 'anvil')
  }, 60_000)
  if (anvil === undefined) {
    const body = await getJson('/api/plugin').catch(() => ({ data: [] }))
    fail(
      'OpenCode did not register a plugin with id `anvil`.',
      `plugins: ${JSON.stringify(body.data)}\nstderr:\n${stderr}`,
    )
  }
  if (anvil.source?.type !== 'local' || resolve(anvil.source.path) !== resolve(pluginDir)) {
    fail(`Anvil was registered from an unexpected source: ${JSON.stringify(anvil.source)}`)
  }
  if (anvil.state?.status !== 'active') {
    fail(`Anvil is registered but not active: ${JSON.stringify(anvil.state)}`, stderr)
  }

  // 2. The companion ran and called every tool. Wait for its file rather than the server,
  //    because setup finishes asynchronously.
  const results = await poll(
    () => (existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : undefined),
    60_000,
  )
  if (results === undefined) {
    fail('The companion plugin never wrote its results.', `stderr:\n${stderr}`)
  }

  // 3. Ancestor discovery stayed off. Check only after plugins have had a chance to
  //    load: a listen-ready server is not enough, and an early existsSync can miss a
  //    marker that has not started yet, which would make the check vacuous. The
  //    config at `$root/opencode.json` sits above the fixture, so a load leaves the
  //    marker file behind and appears in the host registry.
  const plugins = await getJson('/api/plugin')
  const markerPlugin = (plugins.data ?? []).find((entry) => entry.id === 'anvil-plugin-smoke-marker')
  if (markerPlugin !== undefined || existsSync(markerFile)) {
    fail(
      'Ancestor config discovery was not disabled: the marker plugin in the temporary ancestor loaded.',
      `marker config: ${join(root, 'opencode.json')}\nmarker plugin: ${JSON.stringify(markerPlugin)}`,
    )
  }
  server.kill('SIGTERM')

  // 4. All four tools are registered, with a closed object schema and no required field.
  const found = results.tools.map((tool) => tool.id).sort()
  if (JSON.stringify(found) !== JSON.stringify(EXPECTED_TOOLS)) {
    fail(`Expected tools ${EXPECTED_TOOLS.join(', ')}; OpenCode registered ${found.join(', ') || '(none)'}.`)
  }
  for (const tool of results.tools) {
    const input = tool.input ?? {}
    if (input.type !== 'object' || input.additionalProperties !== false) {
      fail(`${tool.id} does not expose the closed object schema the port requires: ${JSON.stringify(input)}`)
    }
    if (Array.isArray(input.required) && input.required.length > 0) {
      fail(`${tool.id} has required fields, but every argument is optional: ${JSON.stringify(input.required)}`)
    }
  }

  // 5. Each tool ran, through the host, and returned content rather than throwing.
  for (const name of EXPECTED_TOOLS) {
    const call = results.calls[name]
    if (call === undefined) fail(`${name} was registered but never called.`)
    if (typeof call.error === 'string') fail(`${name} threw: ${call.error}`)
    if (typeof call.content !== 'string' || call.content.trim() === '') {
      fail(`${name} returned no content: ${JSON.stringify(call)}`)
    }
    if (/^(anvil \w+ failed|No ticket context)/.test(call.content)) {
      fail(`${name} reported a failure: ${call.content}`)
    }
  }
  if (!results.calls.anvil_ticket.content.includes('Acceptance: the plugin tools answer.')) {
    fail(`anvil_ticket did not read the fixture ticket: ${results.calls.anvil_ticket.content}`)
  }

  // 6. `anvil_plan` matched no playbook. The plan envelope is
  //    `{ schemaVersion, ok, command, data }`, and `data.playbooks` is the matched list;
  //    an empty one is what keeps the call local. A fixture change that reintroduces a
  //    manifest or another matched technology fails here rather than silently fetching.
  let planEnvelope
  try {
    planEnvelope = JSON.parse(results.calls.anvil_plan.content)
  } catch (error) {
    fail(
      `anvil_plan did not return JSON: ${error instanceof Error ? error.message : String(error)}`,
      results.calls.anvil_plan.content,
    )
  }
  if (planEnvelope.ok !== true) {
    fail(`anvil_plan returned a failure envelope: ${JSON.stringify(planEnvelope.error ?? planEnvelope)}`)
  }
  const matchedPlaybooks = planEnvelope.data?.playbooks
  if (!Array.isArray(matchedPlaybooks)) {
    fail(`anvil_plan data.playbooks is not a list: ${JSON.stringify(matchedPlaybooks)}`)
  }
  if (matchedPlaybooks.length !== 0) {
    fail(
      'anvil_plan matched playbooks, so the fixture is no longer network-free: ' +
        `${matchedPlaybooks.map((playbook) => playbook.id ?? JSON.stringify(playbook)).join(', ')}`,
    )
  }

  process.stdout.write(
    'OpenCode loaded Anvil (id `anvil`, local, active) and all four tools answered:\n' +
      EXPECTED_TOOLS.map((name) => `  ${name}: ok`).join('\n') +
      '\n',
  )
  cleanup()
  // The server child holds the pipes open; exit explicitly rather than waiting for it.
  process.exit(0)
} catch (error) {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error))
}
