/**
 * The readiness report: what an AI needs to work in this repository, and whether it is here.
 *
 * `anvil profile` answers "what is this repository". `anvil doctor` answers "is this
 * repository ready for an agent to change". This answers a third question, the one an
 * engineer asks on their first day: *what does this project need from this machine, and is
 * any of it missing?*
 *
 * Four rules shape it, and they are the same rules the rest of anvil runs on:
 *
 *  1. **A declaration is not a verification.** A command the owner wrote in
 *     `anvil.config.json` is recorded as `declared` and `unknown` until something observes
 *     it. Readiness never runs the project's build or tests.
 *  2. **Not checked and checked-and-missing are different answers.** Without `--check`
 *     every tool is `unknown`; with it, a tool is `available`, `missing` or `unavailable`,
 *     and nothing is guessed in between.
 *  3. **`--check` never runs repository-controlled code.** A bare tool name that resolves
 *     outside the repository is probed with a bounded, tool-specific command, run against the
 *     exact path that was checked. A path-shaped tool (`. ./gradlew`), a bare name that
 *     resolves *inside* the repository (a `node_modules/.bin` shim), or a committed symlink
 *     whose target is elsewhere, is only checked for existence and runnability; it is never
 *     executes it, so a committed config cannot turn a read-only report into code execution. A
 *     Windows shim runs through an interpreter anvil resolves to an absolute path and pins
 *     itself, and refuses one it cannot resolve or that lives inside the repository.
 *  4. **anvil proposes, it never installs.** A setup action carries `requiresApproval` and
 *     is text. The only install command that appears is one the owner wrote down.
 *  5. **Credentials and access are never verified, and hardware is a process snapshot.**
 *     A credential or restricted access is at most `declared`: presence of an environment
 *     variable name is not authorization, and nothing is contacted to check it. Hardware is
 *     compared against the running process, not the physical host, and GPUs are never
 *     observed at all.
 */

import { lookup } from 'node:dns/promises'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isIP, Socket } from 'node:net'
import { availableParallelism, machine, totalmem } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  type DeclaredAccess,
  type DeclaredAccessKind,
  type DeclaredCommand,
  type DeclaredCredential,
  type DeclaredEnvVar,
  type DeclaredHardware,
  type DeclaredReference,
  type DeclaredReferenceScope,
  type DeclaredService,
  isSafeDevicePath,
  type ProjectConfig,
  parseVersion,
  resolveCommand,
  runProcess,
  satisfiesVersionRange,
  WINDOWS_EXECUTABLE_EXTENSIONS,
} from '@anvil/core'
import type { MatchResult } from '@anvil/playbooks'
import type { CommandSource, ProjectProfile } from '@anvil/profile'

/** The three answers the objective asks for, and the only ones a reader should branch on. */
export type ReadinessState = 'verified' | 'blocked' | 'unknown'

/** A command's origin, including `declared`, which the profile itself never carries. */
export type ReadyCommandSource = CommandSource | 'declared'

export interface ReadyCommand {
  kind: string
  cmd: string
  /** Repo-relative working directory the command runs from. `''` means the repository root. */
  dir: string
  /** `declared` is the owner's word, not yet observed. The rest come from the profile. */
  source: ReadyCommandSource
  evidence: string | null
  status: ReadinessState
}

/** How a tool's presence and version were decided. */
export type ReadyToolStatus = 'available' | 'incompatible' | 'missing' | 'unavailable' | 'unknown'

export interface ReadyTool {
  /** Stable id, and the binary probed unless it differs. */
  id: string
  bin: string
  /**
   * True when the tool is repository-controlled: a path (`./gradlew`), or a bare name that
   * resolves inside the repository. A repository-controlled tool is never executed.
   */
  path: boolean
  /** The repo-relative directory the tool is looked up from. `''` means the repository root. */
  dir: string
  reason: string | null
  /** True when the project cannot be verified without it. */
  required: boolean
  /** `declared` from config, `command` from the project's own commands, `playbook` from guidance. */
  source: 'declared' | 'command' | 'playbook'
  status: ReadyToolStatus
  /** The version the probe reported, or null when it could not be read. */
  version: string | null
  /** The version range the owner declared, or null when no range was required. */
  versionRange: string | null
  /** The install command the owner declared, if any. Never run by anvil. */
  install: string | null
}

export interface ReadyContext {
  id: string
  label: string
  detail: string
  status: ReadinessState
  evidence: string[]
}

/**
 * How an environment variable's presence was decided.
 *
 * `present` means the process environment defines it with a non-empty value; `empty` means
 * the name is defined but the value is empty, which is a misconfiguration rather than a pass.
 * Only presence is observed, so a present value is never evidence that the credential behind
 * it is valid.
 */
export type ReadyEnvStatus = 'present' | 'empty' | 'missing' | 'unknown'

/** One owner-declared environment variable and whether it is present. Its value is never read. */
export interface ReadyEnvVar {
  /** The variable name. Anvil never reads or reports a value. */
  name: string
  reason: string | null
  required: boolean
  status: ReadyEnvStatus
}

/**
 * A name a CI workflow references, as a citation rather than a verified requirement.
 *
 * Anvil does not read a workflow's value or decide whether the workflow needs the name at
 * this moment: it reports what the files say, so a reviewer can open the cited line. A name
 * here never decides the report's status -- a CI secret is not a local need.
 */
export interface ReadyCiEnvironment {
  /** The environment variable or secret name. Anvil never reads a value. */
  name: string
  /** Repo-relative `file:line` citations, deduplicated and in workflow order. */
  evidence: string[]
  /**
   * True when `anvil.config.json` declares the same name as an environment variable,
   * credential or access requirement, so another section already carries its observed
   * status. A name only referenced by a workflow stays unverified.
   */
  declared: boolean
}

/**
 * Whether something is accepting connections on a declared service's port.
 *
 * `reachable` is not `healthy`: it says a socket opened, not that the service is ready to
 * serve requests, speaks the expected protocol, or would accept the credentials at hand.
 */
export type ReadyServiceStatus = 'reachable' | 'unreachable' | 'unknown'

/** One owner-declared local service and whether anything is listening. */
export interface ReadyService {
  id: string
  /** The loopback host that was connected to. */
  host: string
  port: number
  reason: string | null
  required: boolean
  status: ReadyServiceStatus
}

/** The result of one bounded connect: open, refused, or not decided before the timeout. */
export interface ServiceProbe {
  state: 'open' | 'closed' | 'inconclusive'
}

/** Whether an approved context document is where the owner said it is. */
export type ReadyReferenceStatus = 'present' | 'missing' | 'unknown'

/** One owner-approved context document. Only its existence is checked; it is never read. */
export interface ReadyReference {
  id: string
  /** Repo-relative path, as declared. */
  path: string
  /** What kind of document it is, kept so its authority stays visible. */
  scope: DeclaredReferenceScope
  reason: string | null
  required: boolean
  status: ReadyReferenceStatus
}

/**
 * How far a declared credential or access requirement was decided.
 *
 * `declared`: everything observable was checked and present; the rest is the owner's word.
 * Never verified: a present environment variable is not authorization.
 */
export type ReadyRequirementStatus = 'missing' | 'empty' | 'declared' | 'unknown'

/** One env var name used as local evidence, with its presence. Its value is never read. */
export interface ReadyRequirementEvidence {
  name: string
  status: ReadyEnvStatus
}

/** One owner-declared credential. Only the presence of the named variables is observed. */
export interface ReadyCredential {
  id: string
  reason: string | null
  required: boolean
  /** Who grants it, as the owner wrote it. Shown, never acted on. */
  grantedBy: string | null
  env: ReadyRequirementEvidence[]
  status: ReadyRequirementStatus
}

/** One owner-declared restricted access. `target` is a label; nothing is contacted. */
export interface ReadyAccess {
  id: string
  kind: DeclaredAccessKind
  target: string | null
  reason: string | null
  required: boolean
  grantedBy: string | null
  env: ReadyRequirementEvidence[]
  status: ReadyRequirementStatus
}

/** How one hardware constraint was decided against the process snapshot. */
export type ReadyHardwareCheckStatus = 'satisfied' | 'unsatisfied' | 'unknown'

export interface ReadyHardwareCheck {
  constraint: 'platform' | 'arch' | 'cpus' | 'memory' | 'gpu' | 'device'
  expected: string
  observed: string | null
  status: ReadyHardwareCheckStatus
}

/** One owner-declared hardware requirement and each constraint compared against it. */
export interface ReadyHardware {
  id: string
  reason: string | null
  required: boolean
  checks: ReadyHardwareCheck[]
  status: ReadyHardwareCheckStatus
}

/** A snapshot of the process environment, not a guarantee about the physical host. */
export interface HostSnapshot {
  platform: string
  arch: string
  machine: string | null
  cpus: number | null
  memoryBytes: number | null
}

/** Whether a declared `/dev` node exists. Never opened or read, only stat'ed on POSIX. */
export type ReadyDeviceStatus = 'present' | 'missing' | 'unknown'

export interface ReadyAction {
  id: string
  summary: string
  /** The command to run, or `null` when anvil can only describe the action. */
  command: string | null
  /** Always true. Nothing in this report ran, and nothing will run without a person. */
  requiresApproval: true
  reason: string
}

export interface ReadyReport {
  schemaVersion: 1
  root: string
  /** The directory the project's commands run from. `''` means the repository root. */
  projectDir: string
  /** True when the environment was probed (`--check`). False means tools and env are `unknown`. */
  checked: boolean
  status: ReadinessState
  summary: { verified: number; blocked: number; unknown: number }
  commands: ReadyCommand[]
  tools: ReadyTool[]
  env: ReadyEnvVar[]
  services: ReadyService[]
  references: ReadyReference[]
  credentials: ReadyCredential[]
  access: ReadyAccess[]
  hardware: ReadyHardware[]
  context: ReadyContext[]
  /**
   * Names CI workflows reference, with their lines. Informational: they are never required,
   * never verified, and never decide `status` or the summary.
   */
  ciEnvironment: ReadyCiEnvironment[]
  actions: ReadyAction[]
  warnings: string[]
}

/** The probe result for one tool: whether it ran, and the version it reported. */
export interface ToolProbe {
  ok: boolean
  version: string | null
  /**
   * True when the probe could not complete — a timeout or a spawn failure — as opposed to a
   * tool that ran and failed. Inconclusive is `unknown`, never a blocker: on a slow machine
   * even `npm --version` can exceed a short budget, and a slow tool is not a broken one.
   */
  inconclusive?: boolean
}

/**
 * Probe arguments per tool, because `--version` is not universal.
 *
 * `go --version` exits 2; `go version` is the supported form. `xcodebuild` takes a single
 * dash. Every tool not listed uses `--version`, which is the overwhelming majority.
 */
const PROBE_ARGS: Readonly<Record<string, readonly string[]>> = {
  go: ['version'],
  xcodebuild: ['-version'],
}

/** The arguments that ask `bin` for its version. */
export function probeArgsFor(bin: string): readonly string[] {
  const base = bin
    .replace(/^.*[\\/]/, '')
    .replace(/\.(exe|cmd|bat|com)$/i, '')
    .toLowerCase()
  return PROBE_ARGS[base] ?? ['--version']
}

/** True when `candidate` is inside `root`, following symlinks when they can be read. */
export function isInsideRepository(root: string, candidate: string): boolean {
  const from = safeRealpath(root)
  const to = safeRealpath(candidate)
  const rel = relative(from, to)
  // `..foo` is a directory name inside the repository, not a step out of it; only `..` and
  // `../...` escape. Matching a bare `startsWith('..')` would treat a committed `..tools`
  // directory as external and let its binary be executed.
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** True when `target` is `base` or lives under it. Used for containment, not tool identity. */
function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * True when `candidate` belongs to the repository, by any spelling of its path or directory.
 *
 * A committed symlink can point outside the repository while the entry the repository
 * controls sits inside it, so the directory that holds the executable is the decisive check,
 * canonicalized to follow directory aliases. Walking the lexical ancestors with `realpath`
 * also catches a repository reached through a directory alias under a different spelling.
 */
function isRepositoryControlled(root: string, candidate: string): boolean {
  const rootReal = safeRealpath(root)
  const lexical = resolve(candidate)
  if (isWithin(resolve(root), lexical)) return true
  if (isWithin(rootReal, safeRealpath(candidate))) return true
  let dir = dirname(lexical)
  for (;;) {
    if (isWithin(rootReal, safeRealpath(dir))) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/** The environment checks the report needs, injected so tests never spawn a process. */
export interface ReadyEnvironment {
  /** The absolute path a bare binary name resolves to on PATH, or null when it is not there. */
  resolve(bin: string): string | null
  /**
   * Run the already-resolved `execPath` with its version probe. The caller passes the path it
   * checked, not the bare name, so the binary that is executed is the one that was inspected:
   * re-resolving the name here would let PATH change between the check and the run.
   */
  probe(execPath: string): Promise<ToolProbe>
  /** True when a path names a runnable executable. Never executes it. */
  isRunnable(absPath: string): boolean
  /**
   * The presence of an environment variable, by name. Never returns the value.
   *
   * Optional so a test that declares no variables need not implement it; when absent and a
   * variable is declared, the answer is `unknown`, which is the fail-closed direction.
   */
  envStatus?(name: string): ReadyEnvStatus
  /**
   * Whether something accepts a TCP connection on `host:port`, within a bounded time.
   *
   * Optional like {@link envStatus}: absent, and a declared service is `unknown` rather than
   * assumed reachable. Never sends a byte, so it cannot carry credentials to the service.
   */
  checkService?(host: string, port: number): Promise<ServiceProbe>
  /**
   * Whether a repo-relative path names a file inside the repository.
   *
   * Repository-local, never a spawn, and the file is not read: the check answers "is the
   * owner's pointer still good". `unknown` is the honest answer when the path cannot be
   * decided -- a permission error, no repository root, or a link that leaves the repository.
   */
  fileStatus?(relPath: string): ReadyReferenceStatus
  /**
   * A snapshot of the process environment: platform, architecture, CPUs and memory.
   *
   * Optional like {@link envStatus}: absent, and every hardware check is `unknown` rather
   * than assumed satisfied. This is a process view, not the physical host, and it never
   * spawns a process or touches the network.
   */
  host?(): HostSnapshot
  /**
   * The existence of a POSIX `/dev` node, by absolute path.
   *
   * Optional so a test without a `/dev` need not implement it; absent, and a declared
   * device is `unknown`. A best-effort `lstat` walk, one path component at a time, that is
   * `unknown` on a link or a directory not exclusively root's: the node is never opened, and on
   * Windows the answer is always `unknown` because a UNC path could reach the network.
   */
  deviceStatus?(absPath: string): ReadyDeviceStatus
}

/** True when an executable file at `absPath` can actually be launched. */
export function isRunnableExecutable(absPath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(absPath)
    if (!stat.isFile()) return false
    if (platform === 'win32') {
      return WINDOWS_EXECUTABLE_EXTENSIONS.some((ext) => absPath.toLowerCase().endsWith(ext))
    }
    return (stat.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** Where a version can begin: at least `major.minor`, optionally `v`-prefixed. */
const VERSION_START = /(?<![\d.])v?\d+\.\d/

/** The characters a version token can contain, so a malformed tail is swallowed whole. */
const VERSION_TOKEN = /[0-9A-Za-z._+-]+/y

/**
 * Read the version a `--version` output reports, or null when it cannot be read.
 *
 * Deliberately not a global scan. A regex with `g` would reject `1.2.3-rc_4.5.6`, then resume
 * and happily match the `4.5.6` inside that same malformed token -- or a dependency version
 * named later in the output -- and report a pass against a range the tool never satisfied.
 *
 * So this takes the *first* `major.minor` candidate, reads the whole contiguous token, and
 * refuses it if the token does not parse. `Python 3.13.0rc1`, `10.0.19045.3803`,
 * `1.2.3-rc_4.5.6` and a bare `1.2.3+` all become `unknown` rather than a shorter number.
 * Two components are accepted because some tools report only those (`Xcode 15.0`), and the
 * token class includes `_`, `+` and `-` so a malformed suffix is part of the candidate
 * rather than a boundary that ends it.
 */
function readVersion(output: string): string | null {
  const start = VERSION_START.exec(output)
  if (start === null) return null
  VERSION_TOKEN.lastIndex = start.index
  const token = VERSION_TOKEN.exec(output)?.[0]
  if (token === undefined) return null
  // `parseVersion` accepts a `v` prefix, but the report has always shown the bare version.
  const candidate = /^[vV]/.test(token) ? token.slice(1) : token
  return parseVersion(candidate) === null ? null : candidate
}

/** True when the name already ends in an extension Windows can launch. */
function hasWindowsExtension(name: string): boolean {
  return /\.(exe|cmd|bat|com)$/i.test(name)
}

/**
 * Find `name` on PATH exactly as written, without PATHEXT substitution.
 *
 * A configured interpreter that already names its extension is a complete filename, not a
 * stem. Looking it up with {@link resolveCommand} would append PATHEXT (`cmd.exe.exe`) and,
 * after stripping the extension, would try every PATHEXT entry (`cmd.com` before `cmd.exe`).
 * Either can select a file the configuration did not name.
 */
function resolveExactName(
  name: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): string | null {
  const env = options.env ?? process.env
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter((d) => d !== '')
  for (const dir of dirs) {
    const candidate = join(dir, name)
    try {
      if (statSync(candidate).isFile()) return resolve(candidate)
    } catch {
      // Not in this directory; the next PATH entry can still contain it.
    }
  }
  return null
}

/**
 * Resolve a shim interpreter to an absolute path, or null when none can be trusted.
 *
 * A configured interpreter can be an absolute path or a bare name; a bare name must be
 * resolved here so the spawn never receives a name whose lookup the current directory or
 * `PATH` can redirect. The default is the system `cmd`.
 */
function resolveInterpreter(
  configured: string | undefined,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): string | null {
  if (configured !== undefined && configured !== '') {
    if (isAbsolute(configured) || configured.includes('/') || configured.includes('\\')) {
      return resolveCommand(configured, options) === null ? null : resolve(configured)
    }
    if (hasWindowsExtension(configured)) {
      // `cmd.exe` must resolve to `cmd.exe`, never to `cmd.exe.exe` or `cmd.com`.
      return resolveExactName(configured, options)
    }
    const resolved = resolveCommand(configured, options)
    return resolved === null ? null : resolve(resolved.path)
  }
  const fallback = resolveCommand('cmd', options)
  return fallback === null ? null : resolve(fallback.path)
}

/**
 * The own key in `env` that holds `name`, or `undefined` when it is not present.
 *
 * `env[name]` is wrong twice over: it walks the prototype chain, so an absent variable named
 * `constructor` reads as the inherited function and is reported `present`, and it is
 * case-sensitive even on Windows, where the OS and a child process treat variable names
 * case-insensitively. Looking at own keys only, with a case-insensitive match on Windows,
 * makes the answer the same thing a spawned process would see.
 *
 * When a hand-built map holds several casings of one name, the key a child receives is the
 * one that sorts first by code unit -- Node orders the child environment that way, and the
 * code-unit-smallest match is the survivor. Picking it (rather than the first inserted or the
 * case-exact match) keeps a duplicate casing from verifying a value the process never reads.
 */
function findEnvKey(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return Object.hasOwn(env, name) ? name : undefined
  const target = name.toLowerCase()
  let found: string | undefined
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== target) continue
    if (found === undefined || key < found) found = key
  }
  return found
}

/** How long a service connect may take before it is `unknown` rather than a blocker. */
const SERVICE_TIMEOUT_MS = 1_000

/**
 * True when `address` is a loopback IP literal.
 *
 * Checked on the *resolved* address, not on the configured name: `localhost` is whatever the
 * resolver says it is, and a committed config must not be able to send the connect to a
 * non-loopback host through a name that merely looks local.
 */
export function isLoopbackAddress(address: string): boolean {
  if (address === '::1') return true
  if (isIP(address) === 4) return address.startsWith('127.')
  return /^::ffff:127\./i.test(address)
}

/**
 * Whether a socket error is a confirmed refusal.
 *
 * Only `ECONNREFUSED` means "nothing is listening". A timeout, an unreachable network or a
 * resolver failure could not be decided, and reporting them as down would turn a slow or
 * misconfigured machine into a false blocker.
 */
export function connectErrorState(error: unknown): 'closed' | 'inconclusive' {
  const code = (error as { code?: string } | null)?.code
  return code === 'ECONNREFUSED' ? 'closed' : 'inconclusive'
}

/** True when a filesystem error means the path simply is not there. */
function isAbsentError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * `path` with every link resolved, or null when it cannot be canonicalized.
 *
 * Unlike {@link safeRealpath}, a failure is *not* papered over with the lexical path: a
 * containment decision made on an unresolved path can only guess where it points.
 */
function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/**
 * The deepest part of `path` (itself when it exists) that can be resolved, or null when the
 * path cannot be placed.
 *
 * A reference may name a file that is not there yet, so the final component cannot be
 * canonicalized. Its containing directory can still be a link that leaves the repository,
 * though, so containment is decided against the deepest ancestor that exists. A path whose
 * stat fails for a reason other than absence -- a permission error, or a link that cannot be
 * followed -- is undecidable and yields null.
 */
function containmentBase(path: string): string | null {
  let current = resolve(path)
  for (;;) {
    try {
      statSync(current)
      return current
    } catch (error) {
      if (!isAbsentError(error)) return null
    }
    // `lstat` does not follow the final component, so a link whose target cannot be reached
    // (a broken or unresolvable link) is visible here. Where such a link leads is unknown.
    try {
      if (lstatSync(current).isSymbolicLink()) return null
    } catch (error) {
      // An absent entry means the parent can still be checked. Any other error -- a permission
      // failure, an I/O error -- leaves the path undecidable: reporting it `missing` would
      // accuse the owner of losing a document that may be present but unreadable.
      if (!isAbsentError(error)) return null
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** `promise` or null when it does not settle within `ms`. Never rejects. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

/** Resolve a hostname to every address the system reports for it. */
function defaultResolve(host: string): Promise<readonly { address: string }[]> {
  return lookup(host, { all: true })
}

/**
 * Every numeric loopback address `host` may be reached at, or null when none can be pinned.
 *
 * An IP literal is used as given, and must itself be loopback. A name is resolved first, and
 * only loopback answers are kept; the returned addresses are numeric, so the socket never
 * performs a second, unpinned resolution. Every answer is kept, not just the first: a name
 * that resolves to both `::1` and `127.0.0.1` is reachable through either, and a listener on
 * one family must not be reported as down because the other answered first.
 */
async function resolveLoopback(
  host: string,
  resolve: (host: string) => Promise<readonly { address: string }[]>,
): Promise<string[] | null> {
  if (isIP(host) !== 0) return isLoopbackAddress(host) ? [host] : null
  const answers = await withTimeout(resolve(host), SERVICE_TIMEOUT_MS)
  if (answers === null) return null
  const loopback = answers.map((answer) => answer.address).filter(isLoopbackAddress)
  return loopback.length > 0 ? loopback : null
}

/**
 * Connect to a pinned loopback `address:port` and immediately close, sending nothing.
 *
 * A refused connection is a real answer (`closed`); a timeout is not, and neither is any
 * other socket error, so those are `inconclusive` rather than a blocker -- a slow machine
 * must not turn a running service into a failure.
 */
function connectLoopback(address: string, port: number): Promise<ServiceProbe> {
  return new Promise((resolve) => {
    const socket = new Socket()
    let settled = false
    const finish = (state: ServiceProbe['state']): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ state })
    }
    socket.setTimeout(SERVICE_TIMEOUT_MS)
    socket.once('connect', () => finish('open'))
    socket.once('timeout', () => finish('inconclusive'))
    socket.once('error', (error) => finish(connectErrorState(error)))
    // The address is numeric, so this cannot re-resolve through DNS.
    socket.connect({ host: address, port })
  })
}

/**
 * Try each pinned loopback address until one answers.
 *
 * `open` wins as soon as it is seen. `closed` is reported only when *every* candidate
 * refused; if any candidate could not be decided, the answer is `inconclusive` rather than a
 * refusal, because a listener on the undecided address would make a refusal a false blocker.
 */
async function connectCandidates(addresses: readonly string[], port: number): Promise<ServiceProbe> {
  let sawClosed = false
  let sawInconclusive = false
  for (const address of addresses) {
    const probe = await connectLoopback(address, port)
    if (probe.state === 'open') return probe
    if (probe.state === 'closed') sawClosed = true
    else sawInconclusive = true
  }
  if (sawInconclusive) return { state: 'inconclusive' }
  return { state: sawClosed ? 'closed' : 'inconclusive' }
}

/** Resolve `host` to its loopback addresses, then connect to the first that answers. */
async function connectService(
  host: string,
  port: number,
  resolve: (host: string) => Promise<readonly { address: string }[]>,
): Promise<ServiceProbe> {
  const addresses = await resolveLoopback(host, resolve)
  if (addresses === null) return { state: 'inconclusive' }
  return connectCandidates(addresses, port)
}

/** The readers a host snapshot is built from. Injected so tests never read the real host. */
export interface HostReaders {
  platform?: () => string
  arch?: () => string
  machine?: () => string
  availableParallelism?: () => number
  totalmem?: () => number
  constrainedMemory?: () => number | undefined
}

/**
 * An `lstat` result as far as a device check needs it: the node's type, never its contents.
 * A link is reported as a link, never followed.
 */
export interface DeviceStat {
  isCharacterDevice(): boolean
  isBlockDevice(): boolean
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  /**
   * The node's permission bits, as `lstat` reports them. Read only for directories on the
   * walk; absent or not an integer, and the check cannot rule out a writable directory, so
   * it is `unknown`.
   */
  mode?: number
  /**
   * The node's owner, as `lstat` reports it. Read only for directories on the walk, which
   * must be owned by root (uid 0); absent or not an integer, and the answer is `unknown`.
   */
  uid?: number
}

/** Members of the directory's group may create or rename entries (`g+w`). */
const GROUP_WRITABLE = 0o020
/** Anyone may create or rename entries in a directory with this bit (`o+w`). */
const WORLD_WRITABLE = 0o002
/** The sticky bit: set on shared scratch directories such as `/dev/shm` and `/dev/mqueue`. */
const STICKY = 0o1000

/**
 * True when only root can change what a directory on a device walk contains: it is owned by
 * uid 0 and is not group-writable, world-writable or sticky. Anything unreported is false.
 */
function isRootOnlyDirectory(node: DeviceStat): boolean {
  const { mode, uid } = node
  if (typeof mode !== 'number' || !Number.isInteger(mode)) return false
  if (typeof uid !== 'number' || !Number.isInteger(uid)) return false
  if (uid !== 0) return false
  return (mode & (GROUP_WRITABLE | WORLD_WRITABLE | STICKY)) === 0
}

/** The real environment: PATH lookup, a bounded probe, and a non-executing path check. */
export function systemEnvironment(
  options: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    containmentRoot?: string
    /** Overridable for tests: the launcher. Defaults to {@link runProcess}. */
    runner?: typeof runProcess
    /** Overridable for tests: the service connect. Defaults to {@link connectService}. */
    serviceRunner?: (host: string, port: number) => Promise<ServiceProbe>
    /** Overridable for tests: name resolution for a service host. Defaults to DNS. */
    lookupRunner?: (host: string) => Promise<readonly { address: string }[]>
    /** Overridable for tests: the process snapshot readers. Defaults to the real process. */
    hostReaders?: HostReaders
    /**
     * Overridable for tests: the per-component device `lstat`. Defaults to {@link lstatSync}.
     * It must not follow links; the check relies on that to stay inside `/dev`.
     */
    lstatRunner?: (path: string) => DeviceStat
  } = {},
): ReadyEnvironment {
  const platform = options.platform ?? process.platform
  const runner = options.runner ?? runProcess
  const resolve = options.lookupRunner ?? defaultResolve
  const serviceRunner = options.serviceRunner ?? ((host, port) => connectService(host, port, resolve))
  const readers = options.hostReaders ?? {}
  const lstatRunner = options.lstatRunner ?? lstatSync
  return {
    resolve(bin) {
      return resolveCommand(bin, options)?.path ?? null
    },
    async probe(execPath) {
      try {
        const env = options.env ?? process.env
        let launchEnv: NodeJS.ProcessEnv | undefined = options.env
        // A `.cmd`/`.bat` shim is run through an interpreter. Decide which one *here* and pin
        // it: the bare `cmd.exe` fallback is resolved against PATH and the current directory,
        // which can be the repository itself. Only a shim needs an interpreter, so a native
        // executable is never affected by a repository-local `ComSpec`.
        if (platform === 'win32' && /\.(cmd|bat)$/i.test(execPath)) {
          // The interpreter is always an absolute path by the time it is pinned, so the spawn
          // never falls back to a bare `cmd.exe` that the current directory or PATH can decide.
          const interpreter = resolveInterpreter(env.ComSpec ?? env.COMSPEC, options)
          if (
            interpreter === null ||
            (options.containmentRoot !== undefined && isRepositoryControlled(options.containmentRoot, interpreter))
          ) {
            return { ok: false, version: null, inconclusive: true }
          }
          launchEnv = { ...env, ComSpec: interpreter }
        }
        const result = await runner(execPath, [...probeArgsFor(execPath)], {
          maxBuffer: 64 * 1024,
          // Generous on purpose: `npm --version` through a Windows shim can take seconds, and a
          // tight budget turns a working tool into a false "unavailable".
          timeoutMs: 10_000,
          platform,
          ...(launchEnv === undefined ? {} : { env: launchEnv }),
        })
        if (result.exitCode !== 0) return { ok: false, version: null }
        return { ok: true, version: readVersion(`${result.stdout}\n${result.stderr}`) }
      } catch {
        // A timeout or a spawn failure is inconclusive, not evidence that the tool is broken.
        return { ok: false, version: null, inconclusive: true }
      }
    },
    isRunnable(absPath) {
      return isRunnableExecutable(absPath, platform)
    },
    envStatus(name) {
      const env = options.env ?? process.env
      const key = findEnvKey(env, name, platform)
      if (key === undefined) return 'missing'
      const value = env[key]
      // An own entry can hold `undefined` and still appear in `Object.keys`; a child process
      // does not receive it, so it is missing rather than present.
      if (value === undefined) return 'missing'
      // An empty value is not a configured value: it would be exported and then read as an
      // empty credential, so it is reported distinctly rather than as present.
      return value === '' ? 'empty' : 'present'
    },
    checkService(host, port) {
      // A runner that rejects *or throws synchronously* is inconclusive, never a refusal:
      // `Promise.resolve` normalises both before `.catch` can be reached.
      try {
        return Promise.resolve(serviceRunner(host, port)).catch((): ServiceProbe => ({ state: 'inconclusive' }))
      } catch {
        return Promise.resolve({ state: 'inconclusive' })
      }
    },
    fileStatus(relPath) {
      const root = options.containmentRoot
      // Without a root there is nothing to contain the path against, so nothing is asserted.
      if (root === undefined) return 'unknown'
      // The repository boundary must itself resolve: a root that cannot be canonicalized (it
      // is gone, or a link on the way cannot be read) leaves containment undecidable.
      const rootReal = realpathOrNull(root)
      if (rootReal === null) return 'unknown'
      const candidate = join(root, relPath)
      // Decide containment before existence. A link can leave the repository while the entry
      // itself sits inside it, so a path that resolves outside -- or cannot be resolved -- is
      // `unknown` even when the file is absent, rather than a `missing` that accuses the owner.
      const base = containmentBase(candidate)
      if (base === null) return 'unknown'
      const baseReal = realpathOrNull(base)
      if (baseReal === null || !isWithin(rootReal, baseReal)) return 'unknown'
      try {
        // The path is inside the repository, so its existence is now a decidable fact. A path
        // that is genuinely absent is `missing`; anything else (a permission error, a broken
        // chain) could not be decided, so it is `unknown` rather than an accusation.
        return statSync(candidate).isFile() ? 'present' : 'missing'
      } catch (error) {
        return isAbsentError(error) ? 'missing' : 'unknown'
      }
    },
    host() {
      // Every reader is contained: a platform that cannot report one fact still reports the
      // rest, and a throwing reader is an absent fact rather than a failed report.
      const safe = <T>(reader: () => T): T | null => {
        try {
          return reader()
        } catch {
          return null
        }
      }
      const hostPlatform = safe(readers.platform ?? (() => options.platform ?? process.platform)) ?? ''
      const hostArch = safe(readers.arch ?? (() => process.arch)) ?? ''
      const hostMachine = safe(readers.machine ?? (() => machine()))
      const cpuCount = safe(readers.availableParallelism ?? (() => availableParallelism()))
      const cpus = typeof cpuCount === 'number' && Number.isInteger(cpuCount) && cpuCount >= 1 ? cpuCount : null
      const total = safe(readers.totalmem ?? (() => totalmem()))
      const totalBytes = typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : null
      // A container can cap memory below the host's total. A cap that is absent, zero or at
      // least the total is no constraint; only a smaller positive cap is the honest figure.
      let memoryBytes = totalBytes
      const constrained = safe(readers.constrainedMemory ?? (() => process.constrainedMemory()))
      if (
        totalBytes !== null &&
        typeof constrained === 'number' &&
        Number.isFinite(constrained) &&
        constrained > 0 &&
        constrained < totalBytes
      ) {
        memoryBytes = constrained
      }
      return {
        platform: hostPlatform,
        arch: hostArch,
        machine: hostMachine === '' ? null : hostMachine,
        cpus,
        memoryBytes,
      }
    },
    deviceStatus(absPath) {
      // Never stat on Windows: a UNC path could reach the network, and `/dev` is POSIX-only.
      if (platform === 'win32') return 'unknown'
      // The config loader already rejects these; check again so a caller that skips it (or a
      // path that changed shape) still cannot reach `/dev/fd/<n>/...` or leave `/dev`.
      if (!isSafeDevicePath(absPath)) return 'unknown'
      // Walk the path one component at a time with `lstat`, so no link is followed partway:
      // `/dev/fd` is a link to `/proc/self/fd` on Linux, and following it could land on any
      // file the process has open. A link anywhere -- including the final node -- cannot be
      // shown to stay inside `/dev`, so it is `unknown`. Nothing is opened or read.
      //
      // Each step re-resolves the whole path, so a directory checked a moment ago could be
      // swapped for a link before the next `lstat`. Only someone who can write to a directory
      // on the path can do that, so every directory on it must be owned by root and be
      // neither group-writable, world-writable nor sticky (which rules out `/dev/shm` and
      // `/dev/mqueue`); anything else is `unknown`. Only root can then race the walk.
      const segments = absPath.split('/').slice(1)
      let current = ''
      for (let index = 0; index < segments.length; index++) {
        current += `/${segments[index]}`
        let node: DeviceStat
        try {
          node = lstatRunner(current)
        } catch (error) {
          return isAbsentError(error) ? 'missing' : 'unknown'
        }
        if (node.isSymbolicLink()) return 'unknown'
        // Only a plain directory can lead further. Anything else partway is not a path to a
        // device node anvil can vouch for, so it is undecided rather than an accusation.
        if (index < segments.length - 1) {
          if (!node.isDirectory()) return 'unknown'
          // Fail closed: an owner or mode that was not reported cannot rule out a directory
          // someone other than root could change.
          if (!isRootOnlyDirectory(node)) return 'unknown'
        }
      }
      // Existence is the whole check: any non-link node type counts.
      return 'present'
    },
  }
}

export interface BuildReadyOptions {
  profile: ProjectProfile
  matches: readonly MatchResult[]
  /** Owner-declared capabilities, already validated by the config loader. */
  declared: ProjectConfig
  /** Opt in to probing the environment. When false, no process is spawned. */
  check: boolean
  /** Overridable for tests. Defaults to {@link systemEnvironment}. */
  environment?: ReadyEnvironment
}

const KIND_ORDER = ['install', 'build', 'test', 'testFast', 'lint', 'format', 'typecheck', 'run']

function kindRank(kind: string): number {
  const index = KIND_ORDER.indexOf(kind)
  return index === -1 ? KIND_ORDER.length : index
}

/** The first token of a command, when it names a tool rather than a path. */
function toolFromCommand(cmd: string): { bin: string; path: boolean } | null {
  const first = cmd.trim().split(/\s+/)[0] ?? ''
  if (first === '') return null
  const path = first.includes('/') || first.includes('\\') || isAbsolute(first)
  if (path) return { bin: first, path: true }
  if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(first)) return null
  return { bin: first, path: false }
}

export async function buildReadyReport(options: BuildReadyOptions): Promise<ReadyReport> {
  const { profile, matches, declared, check } = options
  const environment = options.environment ?? systemEnvironment({ containmentRoot: profile.root })

  const commands = collectCommands(profile, declared.commands)
  const tools = await collectTools(profile, matches, declared, check, environment)
  const env = collectEnv(declared.env, check, environment)
  const services = await collectServices(declared.services, check, environment)
  const references = collectReferences(declared.references, environment)
  const credentials = collectCredentials(declared.credentials, check, environment)
  const access = collectAccess(declared.access, check, environment)
  const hardware = collectHardware(declared.hardware, check, environment)
  const context = collectContext(profile)
  const ciEnvironment = collectCiEnvironment(profile, declared)
  const warnings = collectWarnings(profile, declared.commands)
  const actions = proposeActions(tools, env, services, references, credentials, access, hardware, context)
  // Only required needs decide the status. An optional, playbook-suggested tool or a
  // non-required variable or service is guidance, not a need: its absence must not turn a
  // ready repository into an unknown one.
  const requiredReadiness = tools.filter((t) => t.required).map(toolState)
  const requiredEnvReadiness = env.filter((e) => e.required).map(envState)
  const requiredServiceReadiness = services.filter((s) => s.required).map(serviceState)
  const requiredReferenceReadiness = references.filter((r) => r.required).map(referenceState)
  const requiredCredentialReadiness = credentials.filter((c) => c.required).map(requirementState)
  const requiredAccessReadiness = access.filter((a) => a.required).map(requirementState)
  const requiredHardwareReadiness = hardware.filter((h) => h.required).map(hardwareState)
  const hasRequiredNeeds =
    tools.some((t) => t.required) ||
    env.some((e) => e.required) ||
    services.some((s) => s.required) ||
    references.some((r) => r.required) ||
    credentials.some((c) => c.required) ||
    access.some((a) => a.required) ||
    hardware.some((h) => h.required)
  const status = overallStatus(
    commands,
    [
      ...requiredReadiness,
      ...requiredEnvReadiness,
      ...requiredServiceReadiness,
      ...requiredReferenceReadiness,
      ...requiredCredentialReadiness,
      ...requiredAccessReadiness,
      ...requiredHardwareReadiness,
    ],
    context,
    warnings,
    hasRequiredNeeds,
  )

  const states: ReadinessState[] = [
    ...commands.map((c) => c.status),
    ...requiredReadiness,
    ...requiredEnvReadiness,
    ...requiredServiceReadiness,
    ...requiredReferenceReadiness,
    ...requiredCredentialReadiness,
    ...requiredAccessReadiness,
    ...requiredHardwareReadiness,
    ...context.map((c) => c.status),
  ]

  return {
    schemaVersion: 1,
    root: profile.root,
    projectDir: profile.projectDir,
    checked: check,
    status,
    summary: {
      verified: states.filter((s) => s === 'verified').length,
      blocked: states.filter((s) => s === 'blocked').length,
      unknown: states.filter((s) => s === 'unknown').length,
    },
    commands,
    tools,
    env,
    services,
    references,
    credentials,
    access,
    hardware,
    context,
    ciEnvironment,
    actions,
    warnings,
  }
}

function collectCommands(profile: ProjectProfile, declared: readonly DeclaredCommand[]): ReadyCommand[] {
  const out: ReadyCommand[] = []

  // Declared commands first: an owner who wrote a command down is overriding the detected
  // one for that kind, and the report keeps both so the overlap is visible rather than
  // silently resolved.
  for (const entry of declared) {
    out.push({
      kind: entry.kind,
      cmd: entry.cmd,
      dir: entry.dir ?? profile.projectDir,
      source: 'declared',
      evidence: 'anvil.config.json',
      // A declaration is the owner's word. It has not been observed, so it is not verified.
      status: 'unknown',
    })
  }

  for (const kind of Object.keys(profile.commands).sort((a, b) => kindRank(a) - kindRank(b))) {
    for (const entry of profile.commands[kind as keyof typeof profile.commands] ?? []) {
      out.push({
        kind,
        cmd: entry.cmd,
        dir: profile.projectDir,
        // The real source, kept: an inferred command is a guess and must not read as verified.
        source: entry.source,
        evidence: entry.evidence ?? null,
        status: entry.source === 'inferred' ? 'unknown' : 'verified',
      })
    }
  }

  return out
}

interface ToolDraft {
  id: string
  bin: string
  path: boolean
  dir: string
  reason: string | null
  required: boolean
  source: 'declared' | 'command' | 'playbook'
  versionRange: string | null
  install: string | null
}

async function collectTools(
  profile: ProjectProfile,
  matches: readonly MatchResult[],
  declared: ProjectConfig,
  check: boolean,
  environment: ReadyEnvironment,
): Promise<ReadyTool[]> {
  const tools = new Map<string, ToolDraft>()

  const add = (draft: ToolDraft, key: string): void => {
    const existing = tools.get(key)
    if (existing !== undefined) {
      if (existing.source === 'declared') return
      // The first reason wins, and an optional entry is only replaced by a required one: a
      // runner needed by several commands keeps the first command that named it.
      if (existing.required || !draft.required) return
    }
    tools.set(key, draft)
  }

  const addCommand = (cmd: string, dir: string, required: boolean, reason: string): void => {
    const tool = toolFromCommand(cmd)
    if (tool === null) return
    add(
      {
        id: tool.bin,
        bin: tool.bin,
        path: tool.path,
        dir,
        reason,
        required,
        source: 'command',
        versionRange: null,
        install: null,
      },
      tool.path ? `path:${dir}::${tool.bin}` : `bin:${tool.bin}`,
    )
  }

  // The effective command per kind decides what is required: the owner's declaration wins over
  // the detected command, which wins over a convention anvil inferred. A candidate or an
  // inferred command is kept as non-blocking information rather than a need.
  const kinds = [...new Set([...Object.keys(profile.commands), ...declared.commands.map((c) => c.kind)])].sort(
    (a, b) => kindRank(a) - kindRank(b),
  )
  for (const kind of kinds) {
    const declaredForKind = declared.commands.filter((c) => c.kind === kind)
    const entries = profile.commands[kind as keyof typeof profile.commands] ?? []
    if (declaredForKind.length > 0) {
      // Only the first declared command for a kind is the one anvil treats as needed. A second
      // declaration of the same kind is an alternative the owner offered, and a missing
      // alternative must not block a report the primary command satisfies.
      declaredForKind.forEach((entry, index) => {
        addCommand(
          entry.cmd,
          entry.dir ?? profile.projectDir,
          index === 0,
          index === 0 ? `runs the declared ${kind} command` : `an alternative declared ${kind} command`,
        )
      })
      for (const entry of entries) {
        addCommand(entry.cmd, profile.projectDir, false, `an alternative ${kind} command`)
      }
    } else {
      entries.forEach((entry, index) => {
        const inferred = entry.source === 'inferred'
        addCommand(
          entry.cmd,
          profile.projectDir,
          index === 0 && !inferred,
          inferred ? `an inferred ${kind} command` : `runs the ${kind} command`,
        )
      })
    }
  }

  // Tools the owner explicitly declared. Authoritative: they carry the install hint and the
  // required flag, and override a same-named entry from the commands above.
  for (const tool of declared.tools) {
    const bin = tool.bin ?? tool.id
    const path = bin.includes('/') || bin.includes('\\') || isAbsolute(bin)
    tools.set(path ? `path:${profile.projectDir}::${bin}` : `bin:${bin}`, {
      id: tool.id,
      bin,
      path,
      dir: profile.projectDir,
      reason: tool.reason ?? null,
      required: tool.required ?? true,
      source: 'declared',
      versionRange: tool.version ?? null,
      install: tool.install ?? null,
    })
  }

  // Tools a matched playbook's verify step suggests. Optional: the repository may run its
  // suite another way, and a missing suggestion must not block the report.
  for (const match of matches) {
    for (const cmds of Object.values(match.playbook.verify)) {
      for (const cmd of cmds) {
        const tool = toolFromCommand(cmd)
        if (tool === null) continue
        const key = tool.path ? `path:${profile.projectDir}::${tool.bin}` : `bin:${tool.bin}`
        if (tools.has(key)) continue
        tools.set(key, {
          id: tool.bin,
          bin: tool.bin,
          path: tool.path,
          dir: profile.projectDir,
          reason: `used by a ${match.playbook.id} verify command`,
          required: false,
          source: 'playbook',
          versionRange: null,
          install: null,
        })
      }
    }
  }

  const drafts = [...tools.values()]
  if (!check) return drafts.map((draft) => toTool(draft, 'unknown', null))
  return Promise.all(drafts.map((draft) => checkTool(draft, profile, environment)))
}

function toTool(draft: ToolDraft, status: ReadyToolStatus, version: string | null): ReadyTool {
  return {
    id: draft.id,
    bin: draft.bin,
    path: draft.path,
    dir: draft.dir,
    reason: draft.reason,
    required: draft.required,
    source: draft.source,
    status,
    version,
    versionRange: draft.versionRange,
    install: draft.install,
  }
}

/**
 * Decide a tool's status from its probe.
 *
 * A version requirement adds one honest third answer: when the tool ran but reported no
 * comparable version, compatibility is `unknown`, not `available` and not `incompatible`.
 */
function probeState(draft: ToolDraft, probe: ToolProbe): ReadyTool {
  if (!probe.ok) {
    if (probe.inconclusive === true) {
      // Could not be decided: a timeout or spawn failure is not evidence the tool is missing.
      return toTool(draft, 'unknown', null)
    }
    // The tool ran and failed: distinct from "not installed", and not a pass.
    return toTool(draft, 'unavailable', null)
  }
  if (draft.versionRange === null) return toTool(draft, 'available', probe.version)
  if (probe.version === null || parseVersion(probe.version) === null) {
    return toTool(draft, 'unknown', probe.version)
  }
  const satisfied = satisfiesVersionRange(probe.version, draft.versionRange)
  return toTool(draft, satisfied ? 'available' : 'incompatible', probe.version)
}

async function checkTool(draft: ToolDraft, profile: ProjectProfile, environment: ReadyEnvironment): Promise<ReadyTool> {
  if (draft.path) {
    // A path-shaped tool is repository-controlled. Existence and runnability are checked from
    // the directory its command runs in; it is never executed. An absolute path is already
    // rooted, so joining the repository onto it would fabricate a path that cannot exist.
    const absPath = isAbsolute(draft.bin) ? draft.bin : join(profile.root, draft.dir, draft.bin)
    if (!environment.isRunnable(absPath)) return toTool(draft, 'missing', null)
    // A version requirement on an unexecutable tool cannot be compared: available is not
    // justified, and calling it incompatible would invent a version.
    return toTool(draft, draft.versionRange === null ? 'available' : 'unknown', null)
  }
  const resolved = environment.resolve(draft.bin)
  if (resolved === null) return toTool(draft, 'missing', null)
  if (isRepositoryControlled(profile.root, resolved)) {
    // A bare name that resolves inside the repository is repository-controlled code (a shim in
    // `node_modules/.bin`, or a committed symlink whose target is elsewhere). Its existence is
    // checked; it is never executed.
    const runnable = environment.isRunnable(resolved)
    if (!runnable) return toTool({ ...draft, path: true }, 'missing', null)
    return toTool({ ...draft, path: true }, draft.versionRange === null ? 'available' : 'unknown', null)
  }
  // Probe the path that was checked, not the bare name: re-resolving here would let PATH change
  // between the containment check and the run.
  return probeState(draft, await environment.probe(resolved))
}

function toolState(tool: ReadyTool): ReadinessState {
  if (tool.status === 'available') return 'verified'
  // Not checked is `unknown`; checked-and-missing or checked-and-broken is `blocked`.
  if (tool.status === 'unknown') return 'unknown'
  return 'blocked'
}

/**
 * Read the presence of each declared variable. No value is read into the report.
 *
 * Without `--check` the answer is `unknown`: whether a variable is set is an environment
 * fact, and the read-only default does not consult the environment.
 */
function collectEnv(declared: readonly DeclaredEnvVar[], check: boolean, environment: ReadyEnvironment): ReadyEnvVar[] {
  return declared.map((entry) => ({
    name: entry.name,
    reason: entry.reason ?? null,
    required: entry.required ?? true,
    status: check ? (environment.envStatus?.(entry.name) ?? 'unknown') : 'unknown',
  }))
}

function envState(item: ReadyEnvVar): ReadinessState {
  if (item.status === 'present') return 'verified'
  if (item.status === 'unknown') return 'unknown'
  // `missing` and `empty` both block: an empty value is not a usable configuration.
  return 'blocked'
}

/**
 * Names the CI workflows reference, grouped by name.
 *
 * A workflow name is not a requirement: it may be optional, runner-provided, or already
 * declared. Grouping keeps one entry per name with every citing line, and a declared name
 * is marked so the report does not present the same need twice as unrelated facts.
 */
function collectCiEnvironment(profile: ProjectProfile, declared: ProjectConfig): ReadyCiEnvironment[] {
  const declaredNames = new Set([
    ...declared.env.map((entry) => entry.name),
    ...declared.credentials.flatMap((entry) => entry.env ?? []),
    ...declared.access.flatMap((entry) => entry.env ?? []),
  ])
  const byName = new Map<string, string[]>()
  // Additive in schema version 1: an older profile has no field, which is an empty list
  // here, never a reason to fail the report.
  for (const reference of profile.workflowEnvironment ?? []) {
    const citation = `${reference.file}:${reference.line}`
    const citations = byName.get(reference.name) ?? []
    if (!citations.includes(citation)) citations.push(citation)
    byName.set(reference.name, citations)
  }
  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, evidence]) => ({ name, evidence, declared: declaredNames.has(name) }))
}

/**
 * The presence of each declared evidence variable, by name. No value is read.
 *
 * Without `--check`, nothing is consulted and every name is `unknown`.
 */
function collectRequirementEvidence(
  names: readonly string[] | undefined,
  check: boolean,
  environment: ReadyEnvironment,
): ReadyRequirementEvidence[] {
  return (names ?? []).map((name) => ({
    name,
    status: check ? (environment.envStatus?.(name) ?? 'unknown') : 'unknown',
  }))
}

/**
 * Decide a credential or access requirement from its local evidence.
 *
 * A present variable is `declared`, never verified: anvil cannot tell a valid, authorized
 * credential from an exported placeholder. With no evidence declared there is nothing to
 * observe, so the requirement is `declared` as soon as it is checked.
 */
function requirementStatus(env: readonly ReadyRequirementEvidence[], check: boolean): ReadyRequirementStatus {
  if (!check) return 'unknown'
  if (env.some((item) => item.status === 'present')) return 'declared'
  if (env.some((item) => item.status === 'unknown')) return 'unknown'
  // An empty value is a misconfiguration, not a present credential.
  if (env.some((item) => item.status === 'empty')) return 'empty'
  if (env.length > 0) return 'missing'
  return 'declared'
}

/** Credentials are never verified: missing or empty evidence blocks, everything else is unknown. */
function requirementState(item: ReadyCredential | ReadyAccess): ReadinessState {
  if (item.status === 'missing' || item.status === 'empty') return 'blocked'
  return 'unknown'
}

function collectCredentials(
  declared: readonly DeclaredCredential[],
  check: boolean,
  environment: ReadyEnvironment,
): ReadyCredential[] {
  return declared.map((entry) => {
    const env = collectRequirementEvidence(entry.env, check, environment)
    return {
      id: entry.id,
      reason: entry.reason ?? null,
      required: entry.required ?? true,
      grantedBy: entry.grantedBy ?? null,
      env,
      status: requirementStatus(env, check),
    }
  })
}

function collectAccess(
  declared: readonly DeclaredAccess[],
  check: boolean,
  environment: ReadyEnvironment,
): ReadyAccess[] {
  return declared.map((entry) => {
    const env = collectRequirementEvidence(entry.env, check, environment)
    return {
      id: entry.id,
      kind: entry.kind,
      target: entry.target ?? null,
      reason: entry.reason ?? null,
      required: entry.required ?? true,
      grantedBy: entry.grantedBy ?? null,
      env,
      status: requirementStatus(env, check),
    }
  })
}

/** Normalise an `os.machine()` answer to the architecture vocabulary the config uses. */
function normaliseMachine(machineName: string): string | null {
  switch (machineName.trim().toLowerCase()) {
    case 'x86_64':
    case 'amd64':
      return 'x64'
    case 'aarch64':
    case 'arm64':
      return 'arm64'
    case 'i386':
    case 'i686':
    case 'x86':
      return 'ia32'
    case 'armv7l':
    case 'armv6l':
    case 'arm':
      return 'arm'
    default:
      return null
  }
}

/** The snapshot, or null when it is unavailable or cannot be read. */
function safeHost(environment: ReadyEnvironment): HostSnapshot | null {
  if (environment.host === undefined) return null
  try {
    return environment.host()
  } catch {
    // A snapshot that cannot be read is an absent fact, never a pass or a blocker.
    return null
  }
}

/** A device's existence, or `unknown` when the seam is absent or cannot answer. */
function safeDeviceStatus(environment: ReadyEnvironment, device: string): ReadyDeviceStatus {
  if (environment.deviceStatus === undefined) return 'unknown'
  try {
    return environment.deviceStatus(device)
  } catch {
    return 'unknown'
  }
}

function hardwareCheckStatus(checks: readonly ReadyHardwareCheck[]): ReadyHardwareCheckStatus {
  if (checks.some((check) => check.status === 'unsatisfied')) return 'unsatisfied'
  if (checks.some((check) => check.status === 'unknown')) return 'unknown'
  return 'satisfied'
}

const GIB = 1024 ** 3

/**
 * Compare each hardware constraint against a snapshot of this process.
 *
 * A GPU check is always `unknown`: anvil does not observe GPUs, and a present `/dev/nvidia0`
 * is not evidence of a working device. Without `--check` or without a host seam every check
 * is `unknown`, the fail-closed direction.
 */
function collectHardware(
  declared: readonly DeclaredHardware[],
  check: boolean,
  environment: ReadyEnvironment,
): ReadyHardware[] {
  // Read the host only when some entry compares against it. With no hardware declared, or
  // only GPU and device constraints, no host reader runs at all.
  const needsHost = declared.some(
    (entry) =>
      entry.platform !== undefined ||
      entry.arch !== undefined ||
      entry.minCpus !== undefined ||
      entry.minMemoryGiB !== undefined,
  )
  const host = check && needsHost ? safeHost(environment) : null
  return declared.map((entry) => {
    const checks: ReadyHardwareCheck[] = []
    const observedPlatform = host?.platform ?? null

    if (entry.platform !== undefined) {
      const status: ReadyHardwareCheckStatus =
        observedPlatform === null || observedPlatform === ''
          ? 'unknown'
          : (entry.platform as readonly string[]).includes(observedPlatform)
            ? 'satisfied'
            : 'unsatisfied'
      checks.push({
        constraint: 'platform',
        expected: entry.platform.join(' | '),
        observed: observedPlatform,
        status,
      })
    }

    if (entry.arch !== undefined) {
      let observed = host?.arch ?? null
      let status: ReadyHardwareCheckStatus = 'unknown'
      if (observed !== null && observed !== '') {
        const declaredArch = entry.arch as readonly string[]
        const hostMachine = host?.machine ?? null
        if (hostMachine === null) {
          status = declaredArch.includes(observed) ? 'satisfied' : 'unsatisfied'
        } else {
          const normalised = normaliseMachine(hostMachine)
          if (normalised === null || normalised !== observed) {
            // The process architecture differs from the OS machine type (for example 32-bit
            // Node on a 64-bit OS), or the machine type is not one anvil can map. Which one
            // the project needs cannot be decided, so this is neither a pass nor a failure.
            observed = `${observed} (machine ${hostMachine})`
          } else {
            status = declaredArch.includes(observed) ? 'satisfied' : 'unsatisfied'
          }
        }
      }
      checks.push({ constraint: 'arch', expected: entry.arch.join(' | '), observed, status })
    }

    if (entry.minCpus !== undefined) {
      const observed = host?.cpus ?? null
      checks.push({
        constraint: 'cpus',
        expected: `>= ${entry.minCpus}`,
        observed: observed === null ? null : String(observed),
        status: observed === null ? 'unknown' : observed >= entry.minCpus ? 'satisfied' : 'unsatisfied',
      })
    }

    if (entry.minMemoryGiB !== undefined) {
      const bytes = host?.memoryBytes ?? null
      checks.push({
        constraint: 'memory',
        expected: `>= ${entry.minMemoryGiB} GiB`,
        observed: bytes === null ? null : `${(bytes / GIB).toFixed(1)} GiB`,
        status: bytes === null ? 'unknown' : bytes >= entry.minMemoryGiB * GIB ? 'satisfied' : 'unsatisfied',
      })
    }

    if (entry.gpu !== undefined) {
      // A GPU is never observed. A present device node does not make this satisfied.
      checks.push({ constraint: 'gpu', expected: entry.gpu.vendor ?? 'any', observed: null, status: 'unknown' })
    }

    for (const device of entry.devices ?? []) {
      // A device check needs only its own seam: without `--check`, without the seam, or when
      // the seam throws, the answer is `unknown` rather than a pass or a blocker.
      const deviceStatus = check ? safeDeviceStatus(environment, device) : 'unknown'
      checks.push({
        constraint: 'device',
        expected: device,
        observed: deviceStatus,
        status: deviceStatus === 'present' ? 'satisfied' : deviceStatus === 'missing' ? 'unsatisfied' : 'unknown',
      })
    }

    return {
      id: entry.id,
      reason: entry.reason ?? null,
      required: entry.required ?? true,
      checks,
      status: hardwareCheckStatus(checks),
    }
  })
}

function hardwareState(item: ReadyHardware): ReadinessState {
  if (item.status === 'satisfied') return 'verified'
  if (item.status === 'unsatisfied') return 'blocked'
  return 'unknown'
}

/**
 * Decide each declared service's reachability. Without `--check` nothing is contacted.
 *
 * A connect that could not be decided (`inconclusive`) is `unknown`, never a blocker: a slow
 * machine must not report a running service as down.
 */
async function collectServices(
  declared: readonly DeclaredService[],
  check: boolean,
  environment: ReadyEnvironment,
): Promise<ReadyService[]> {
  return Promise.all(
    declared.map(async (entry) => {
      // `[::1]` is the URL spelling of the IPv6 loopback; the socket wants it unbracketed.
      const host = (entry.host ?? '127.0.0.1').replace(/^\[(.*)\]$/, '$1')
      const service: ReadyService = {
        id: entry.id,
        host,
        port: entry.port,
        reason: entry.reason ?? null,
        required: entry.required ?? true,
        status: 'unknown',
      }
      if (!check || environment.checkService === undefined) return service
      const probe = await environment.checkService(host, entry.port)
      service.status = probe.state === 'open' ? 'reachable' : probe.state === 'closed' ? 'unreachable' : 'unknown'
      return service
    }),
  )
}

function serviceState(service: ReadyService): ReadinessState {
  if (service.status === 'reachable') return 'verified'
  if (service.status === 'unknown') return 'unknown'
  return 'blocked'
}

/**
 * Check each approved reference is where the owner said it is.
 *
 * Repository-local and non-executing, so it is checked whether or not `--check` is passed:
 * `--check` governs the environment, and the repository is already read to build the report.
 * The file is never opened, so an approved-but-sensitive document is not read, copied or
 * summarized merely because it was referenced.
 */
function collectReferences(declared: readonly DeclaredReference[], environment: ReadyEnvironment): ReadyReference[] {
  return declared.map((entry) => ({
    id: entry.id,
    path: entry.path,
    scope: entry.scope ?? 'other',
    reason: entry.reason ?? null,
    required: entry.required ?? true,
    status: environment.fileStatus?.(entry.path) ?? 'unknown',
  }))
}

function referenceState(reference: ReadyReference): ReadinessState {
  if (reference.status === 'present') return 'verified'
  if (reference.status === 'unknown') return 'unknown'
  return 'blocked'
}

function collectContext(profile: ProjectProfile): ReadyContext[] {
  // A global instruction file is the developer's, not the repository's, and is not shipped
  // with the code: it is not evidence that this repository has project context.
  const shipped = profile.instructions.filter((i) => i.category !== 'global')

  if (shipped.length > 0) {
    return [
      {
        id: 'instructions',
        label: 'Agent instructions',
        detail: shipped.map((i) => i.path).join(', '),
        status: 'verified',
        evidence: shipped.map((i) => i.path),
      },
    ]
  }

  return [
    {
      id: 'instructions',
      label: 'Agent instructions',
      detail:
        profile.instructions.length > 0
          ? 'Only a global instruction file is present, which is not shipped with the repository'
          : 'No agent instruction file: an agent starts with no project context',
      // A global-only setup is not a failure, but it is not repository context either, so it
      // is unknown rather than verified.
      status: profile.instructions.length > 0 ? 'unknown' : 'blocked',
      evidence: profile.instructions.map((i) => i.path),
    },
  ]
}

function collectWarnings(profile: ProjectProfile, declared: readonly DeclaredCommand[]): string[] {
  const warnings: string[] = []

  if (profile.diagnostics.truncated) {
    warnings.push(
      `the file walk stopped at ${profile.diagnostics.fileLimit} files, so this report is about an unknown subset of the repository`,
    )
  }
  for (const failed of profile.diagnostics.failedDetectors) {
    warnings.push(`detector ${failed.id} failed: ${failed.error}`)
  }

  const detectedKinds = new Set(Object.keys(profile.commands))
  for (const entry of declared) {
    if (!detectedKinds.has(entry.kind)) continue
    const detected = (profile.commands[entry.kind as keyof typeof profile.commands] ?? []).map((c) => c.cmd)
    warnings.push(
      `declared ${entry.kind} command \`${entry.cmd}\` overrides the detected \`${detected.join('`, `')}\` from anvil.config.json`,
    )
  }

  return warnings
}

/** The reason suffix shared by credential and access actions: who to ask, never a value. */
function requestSuffix(requirement: ReadyCredential | ReadyAccess): string {
  const reason = requirement.reason === null ? '' : ` (${requirement.reason})`
  const ask = requirement.grantedBy === null ? '; request it from whoever grants it' : `; ask ${requirement.grantedBy}`
  return `${reason}${ask}`
}

/** The action for a required credential or access requirement, or null when it is not due. */
function requirementAction(item: ReadyCredential | ReadyAccess, summary: string): ReadyAction | null {
  if (!item.required) return null
  if (item.status === 'declared') {
    return {
      id: `request:${item.id}`,
      summary,
      command: null,
      requiresApproval: true,
      reason: `${item.id} is required and anvil cannot verify it; presence is not authorization${requestSuffix(item)}`,
    }
  }
  if (item.status !== 'missing' && item.status !== 'empty') return null
  const names = item.env.map((evidence) => evidence.name).join(', ')
  // The names are evidence, never values: anvil has no value to put in a reason.
  const state =
    item.status === 'empty'
      ? `its declared evidence (${names}) is set only to empty values`
      : `none of its declared evidence (${names}) is set`
  return {
    id: `request:${item.id}`,
    summary,
    command: null,
    requiresApproval: true,
    reason: `${item.id} is required but ${state}${requestSuffix(item)}`,
  }
}

function proposeActions(
  tools: readonly ReadyTool[],
  env: readonly ReadyEnvVar[],
  services: readonly ReadyService[],
  references: readonly ReadyReference[],
  credentials: readonly ReadyCredential[],
  access: readonly ReadyAccess[],
  hardware: readonly ReadyHardware[],
  context: readonly ReadyContext[],
): ReadyAction[] {
  const actions: ReadyAction[] = []

  for (const tool of tools) {
    if (!tool.required || tool.path) continue
    if (tool.status === 'incompatible') {
      actions.push({
        id: `upgrade:${tool.id}`,
        summary: `Upgrade ${tool.id}`,
        // Still only the owner's command, never a guessed package-manager line.
        command: tool.install,
        requiresApproval: true,
        reason: `${tool.id} requires ${tool.versionRange ?? 'a different version'}, but ${
          tool.version ?? 'an unreadable version'
        } was found${tool.reason === null ? '' : ` (${tool.reason})`}; install a supported version or update your configuration`,
      })
      continue
    }
    if (tool.status !== 'missing') continue
    if (tool.install !== null) {
      actions.push({
        id: `install:${tool.id}`,
        summary: `Install ${tool.id}`,
        command: tool.install,
        requiresApproval: true,
        reason: tool.reason ?? `${tool.id} is required and was not found on PATH`,
      })
    } else {
      actions.push({
        id: `provide:${tool.id}`,
        summary: `Provide ${tool.id}`,
        // No fabricated command: anvil does not know this project's package manager, and a
        // guessed install line is exactly the kind of confident wrong answer this tool refuses.
        command: null,
        requiresApproval: true,
        reason: `${tool.id} is required and was not found on PATH${
          tool.reason === null ? '' : ` (${tool.reason})`
        }; install it, or declare an \`install\` command for it in anvil.config.json`,
      })
    }
  }

  for (const item of env) {
    if (!item.required) continue
    if (item.status === 'missing' || item.status === 'empty') {
      const state = item.status === 'empty' ? 'is set to an empty value' : 'is not set'
      actions.push({
        id: `set:${item.name}`,
        summary: `Provide ${item.name}`,
        // No command: anvil cannot set an environment variable it has never seen a value
        // for, and a guessed `export` line would be a secret written into a report.
        command: null,
        requiresApproval: true,
        reason: `${item.name} is required and ${state}${
          item.reason === null ? '' : ` (${item.reason})`
        }; set it in your environment before running this project`,
      })
    }
  }

  for (const service of services) {
    if (!service.required || service.status !== 'unreachable') continue
    actions.push({
      id: `start:${service.id}`,
      summary: `Start ${service.id}`,
      // No command: anvil does not know whether this is Docker, Compose or a local process,
      // and a guessed startup line is the kind of confident wrong answer it refuses.
      command: null,
      requiresApproval: true,
      reason: `${service.id} is required but nothing is accepting connections on ${service.host}:${service.port}${
        service.reason === null ? '' : ` (${service.reason})`
      }; start the service before running this project`,
    })
  }

  for (const reference of references) {
    if (!reference.required || reference.status !== 'missing') continue
    actions.push({
      id: `restore:${reference.id}`,
      summary: `Restore ${reference.path}`,
      // No command: anvil does not know what the document should contain.
      command: null,
      requiresApproval: true,
      reason: `${reference.path} is approved as ${reference.scope} context but does not exist${
        reference.reason === null ? '' : ` (${reference.reason})`
      }; restore it or remove the declaration`,
    })
  }

  for (const credential of credentials) {
    const action = requirementAction(credential, `Request ${credential.id}`)
    if (action !== null) actions.push(action)
  }

  for (const requirement of access) {
    const action = requirementAction(requirement, `Request ${requirement.kind} access: ${requirement.id}`)
    if (action !== null) actions.push(action)
  }

  for (const requirement of hardware) {
    if (!requirement.required || requirement.status !== 'unsatisfied') continue
    const failed = requirement.checks
      .filter((check) => check.status === 'unsatisfied')
      .map((check) => `${check.constraint} expected ${check.expected}, observed ${check.observed ?? 'unknown'}`)
      .join('; ')
    actions.push({
      id: `provide-hardware:${requirement.id}`,
      summary: `Provide hardware for ${requirement.id}`,
      // No command: anvil cannot change the machine a person is on.
      command: null,
      requiresApproval: true,
      reason: `${requirement.id} is required but ${failed}${
        requirement.reason === null ? '' : ` (${requirement.reason})`
      }; provide hardware that satisfies it`,
    })
  }

  for (const item of context) {
    if (item.id !== 'instructions' || item.status === 'verified') continue
    actions.push({
      id: 'init-context',
      summary: 'Stage an agent instructions file',
      command: 'anvil init',
      requiresApproval: true,
      reason: 'this repository ships no agent context; `anvil init` stages AGENTS.md and a verify skill for review',
    })
  }

  return actions
}

function overallStatus(
  commands: readonly ReadyCommand[],
  requiredTools: readonly ReadinessState[],
  context: readonly ReadyContext[],
  warnings: readonly string[],
  hasRequiredTools: boolean,
): ReadinessState {
  const states = [...commands.map((c) => c.status), ...requiredTools, ...context.map((c) => c.status)]
  if (states.includes('blocked')) return 'blocked'
  // Nothing identified and nothing required is an unknown answer, not a pass: a repository
  // anvil cannot describe has not been shown to be ready.
  if (commands.length === 0 && !hasRequiredTools) return 'unknown'
  // An incomplete profile is an unknown answer even when every rule that ran passed, for the
  // same reason `doctor --strict` refuses to score it: the report is about a subset.
  if (warnings.length > 0 || states.includes('unknown')) return 'unknown'
  return 'verified'
}
