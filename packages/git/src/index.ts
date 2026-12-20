/**
 * Git operations for worktree-based parallel work.
 *
 * Two rules govern everything here:
 *
 *  1. **Never invoke a shell.** Every call is `execFile` with an argument array. A remote
 *     URL, a branch name and a ticket title are all attacker-controlled in a repository
 *     you do not own; through a shell they are command injection.
 *  2. **Normalize paths at the boundary.** Git reports forward slashes and, on Windows,
 *     may lower-case the drive. Left alone, those paths never compare equal to Node-native
 *     ones, and the failure surfaces much later as mysterious worktree-matching bugs.
 *
 * Git failures are returned as exit codes rather than thrown, because almost every
 * caller needs to *decide* what a non-zero exit means (branch exists, worktree already
 * registered, nothing to fetch) rather than abort.
 */

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { AnvilError, ErrorCode, pathWithin, resolveCommand, runProcess } from '@anvil/core'
import { withDirectoryLock } from './lock.ts'

export interface RunResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  maxBuffer?: number
  /**
   * Kill the command after this many milliseconds. Defaults to {@link GIT_TIMEOUT_MS};
   * callers that know their operation is slower (a large clone, a slow remote) raise it.
   */
  timeoutMs?: number
  /**
   * Prepend `--no-lazy-fetch` (Git 2.45+). Metadata reads pass this only when a promisor
   * remote is configured; on older Git the unknown option fails the command closed instead
   * of letting it fetch missing objects.
   */
  noLazyFetch?: boolean
}

/**
 * Upper bound for one git invocation.
 *
 * Without one, a credential helper or a promisor remote can hold a command open forever,
 * and every caller above it waits with no way to tell a slow remote from a hung process.
 * Five minutes is far above a normal local command and a deliberately generous remote
 * fetch; a genuinely slower operation passes its own `timeoutMs`.
 */
export const GIT_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Environment for metadata-only reads.
 *
 * A promisor remote makes commands such as `rev-parse` or `status` spawn an implicit
 * `git fetch` when an object is absent locally. Discovery and setup must never fetch:
 * they report what the local repository contains, and an unavailable object is unknown.
 * Copying the caller's environment keeps its overrides while forcing the guard on.
 *
 * `GIT_NO_LAZY_FETCH` only exists in Git 2.45 and later, so callers that read objects must
 * also ask for `--no-lazy-fetch` via {@link RunOptions.noLazyFetch} when
 * {@link hasPromisorRemote} is true. See that function for why the flag is conditional.
 */
export function readOnlyGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GIT_NO_LAZY_FETCH: '1' }
}

/**
 * Environment variables that select or redirect the repository Git operates on.
 *
 * A dashboard started from a shell that exports one of these would otherwise read a
 * different checkout than `--repo` names, including for its action runners. Clearing this
 * targeted list keeps ordinary values such as `PATH`, `HOME` and `ANVIL_CONFIG_HOME`, and
 * leaves the no-lazy-fetch guard in {@link readOnlyGitEnv} intact.
 */
export const GIT_REPOSITORY_OVERRIDE_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
] as const

/**
 * A copy of `env` with repository-selection overrides removed.
 *
 * Windows environment names are case-insensitive, so `git_dir` selects the same repository
 * as `GIT_DIR`. Match every key by its upper-case form rather than deleting only the exact
 * spelling; a mixed-case selector left behind would still redirect the process.
 */
export function clearGitRepositoryOverrides(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = { ...env }
  const overrides = new Set<string>(GIT_REPOSITORY_OVERRIDE_VARS)
  for (const key of Object.keys(copy)) {
    if (overrides.has(key.toUpperCase())) delete copy[key]
  }
  return copy
}

/**
 * The version support seen per Git execution identity.
 *
 * The key includes the executable's file identity (not just its pathname), the directory
 * and environment the probe ran in, and which runner function will execute. Replacing the
 * binary or switching wrappers therefore cannot inherit an obsolete answer.
 */
const noLazyFetchSupport = new Map<string, boolean>()
const runnerIdentities = new WeakMap<GitRunner, number>()
let nextRunnerIdentity = 0

function runnerIdentity(run: GitRunner | undefined): string {
  if (run === undefined) return 'default'
  let identity = runnerIdentities.get(run)
  if (identity === undefined) {
    nextRunnerIdentity += 1
    identity = nextRunnerIdentity
    runnerIdentities.set(run, identity)
  }
  return String(identity)
}

/** A cache key for this exact execution, or null when the executable cannot be identified. */
function noLazyFetchCacheKey(options: NoLazyFetchOptions, executable: string): string | null {
  let instance: string
  try {
    const real = realpathSync.native(executable)
    const info = statSync(real, { bigint: true })
    instance = [real, info.dev, info.ino, info.size, info.mtimeNs].join(':')
  } catch {
    // A path that does not name a real file cannot be checked for replacement, so its
    // answer is never reused.
    return null
  }
  const env = options.env ?? process.env
  const environment = Object.keys(env)
    .sort()
    .map((name) => `${name}=${env[name] ?? ''}`)
    .join('\0')
  return [instance, options.cwd, environment, runnerIdentity(options.run)].join('\0')
}

/** Test seam: forget the cached version answers. */
export function resetNoLazyFetchSupportForTests(): void {
  noLazyFetchSupport.clear()
}

export interface NoLazyFetchOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  /** The Git executable the operation will run; resolved from `env` when omitted. */
  executable?: string
  /**
   * The exact runner the operation will use. When supplied, both the version probe and
   * the promisor probe run through it, so an injected Git cannot disagree with the one
   * whose capabilities were checked.
   */
  run?: GitRunner
  /**
   * Refuse (throw) when this Git predates `--no-lazy-fetch`. Without it the call keeps the
   * older compatibility answer: no flag for an ordinary repository, the flag (and thus a
   * failed command) for a promisor one. Object-reading callers set this.
   */
  requireSupported?: boolean
  /** Test seam: the `git --version` probe for that executable. */
  probeVersion?: (executable: string, options: RunOptions) => Promise<RunResult>
  /** Test seam: the promisor configuration probe for that repository. */
  probePromisor?: (cwd: string, options: { env?: NodeJS.ProcessEnv }) => Promise<PromisorRemoteProbe>
}

/**
 * Whether `--no-lazy-fetch` may be passed in this environment.
 *
 * The flag is Git 2.45+. On an older Git an ordinary repository must keep working, so the
 * flag is dropped -- but a configured promisor remote still asks for it: the read then
 * fails closed instead of triggering an implicit fetch.
 *
 * Capability is scoped to the Git executable this operation will actually run, resolved
 * from its own environment and cached per executable: a process started with a modern Git
 * must not decide for a call whose PATH selects an older one. The version probe runs with
 * the operation's cwd and environment, and the promisor probe runs against the same
 * executable and the operation's own directory -- a linked worktree can carry its own
 * configuration and conditional includes. Only Git version support is cached: repository
 * configuration can change between dashboard refreshes.
 *
 * On an older Git the promisor answer is only a point-in-time read: configuration changed
 * between the probe and the read cannot be seen, because that Git has no flag to bind the
 * two. That is sufficient for callers that only need a conservative best effort, but not
 * for object-reading operations. Those call {@link noLazyFetchArgs}, which sets
 * `requireSupported` and refuses instead of promising a no-fetch guarantee this Git
 * cannot enforce.
 */
export async function useNoLazyFetch(options: NoLazyFetchOptions): Promise<boolean> {
  const env = options.env ?? process.env
  const executable = options.executable ?? resolveCommand('git', { env })?.path ?? 'git'
  const cacheKey = noLazyFetchCacheKey(options, executable)
  let supported = cacheKey === null ? undefined : noLazyFetchSupport.get(cacheKey)
  if (supported === undefined) {
    const probe =
      options.probeVersion ??
      (options.run === undefined
        ? (file: string, runOptions: RunOptions) => runProcess(file, ['--version'], runOptions)
        : (_file: string, runOptions: RunOptions) => options.run!(['--version'], runOptions))
    let version: RunResult
    try {
      version = await probe(executable, gitProcessOptions({ cwd: options.cwd, env }))
    } catch {
      // Git cannot be started with this environment. Keep the guard (fail closed) and do
      // not cache the answer: a later call with a usable PATH must be able to probe again.
      return true
    }
    const match = /git version (\d+)\.(\d+)/.exec(version.stdout)
    supported =
      version.exitCode !== 0 || match === null
        ? true
        : Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 45)
    if (cacheKey !== null) noLazyFetchSupport.set(cacheKey, supported)
  }
  if (supported) return true
  if (options.requireSupported === true) {
    // On Git before 2.45 there is no operation-level way to forbid an implicit lazy
    // fetch. Proceeding on a point-in-time configuration observation would be a promise
    // this Git cannot keep, so an object-reading caller refuses instead.
    throw new AnvilError(
      ErrorCode.PreflightFailed,
      'This Git is older than 2.45 and cannot guarantee a metadata read will not fetch missing objects',
      {
        hint: 'Upgrade Git to 2.45 or newer before retrying this operation.',
      },
    )
  }
  try {
    // Same execution as the version probe: configuration is read through the runner that
    // will run the operation, not from whichever `git` happens to be first on another PATH.
    const promisor =
      options.probePromisor === undefined
        ? await probePromisorRemote(options.cwd, {
            env,
            ...(options.run === undefined ? {} : { run: options.run }),
          })
        : await options.probePromisor(options.cwd, { env })
    return promisor.present
  } catch {
    // An unreadable configuration cannot prove a promisor remote absent.
    return true
  }
}

/**
 * The argv prefix an object-reading Git operation must use.
 *
 * Either Git supports `--no-lazy-fetch`, or this throws rather than run an operation that
 * an older Git could allow to fetch through a mutable configuration.
 */
export async function noLazyFetchArgs(options: NoLazyFetchOptions): Promise<string[]> {
  return (await useNoLazyFetch({ ...options, requireSupported: true })) ? ['--no-lazy-fetch'] : []
}

/** The process options {@link git} runs with. Exported so the timeout policy is testable. */
export function gitProcessOptions(options: RunOptions = {}): {
  cwd?: string
  env?: NodeJS.ProcessEnv
  maxBuffer: number
  timeoutMs: number
} {
  return {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
  }
}

/** Run a git subcommand with an argument array. Never invokes a shell. */
export async function git(args: string[], options: RunOptions = {}): Promise<RunResult> {
  const argv = options.noLazyFetch === true ? ['--no-lazy-fetch', ...args] : args
  return runProcess('git', argv, gitProcessOptions(options))
}

/** The shape of {@link git}, so callers can inject a runner in tests. */
export type GitRunner = (args: string[], options?: RunOptions) => Promise<RunResult>

/** True when `git config --get-regexp` proved the pattern had no matches. */
function noConfigMatch(result: RunResult): boolean {
  return result.exitCode === 1 && result.stderr.trim() === '' && result.stdout.trim() === ''
}

/**
 * Result of probing local configuration for a promisor remote.
 */
export interface PromisorRemoteProbe {
  /** A promisor remote may exist, so `--no-lazy-fetch` must be requested. */
  present: boolean
  /** Both configuration reads completed without warnings or unexpected results. */
  complete: boolean
}

/**
 * Probe this repository for a promisor remote.
 *
 * Lazy fetching is driven by configuration, not by the presence of promisor packs: Git
 * consults `remote.<name>.promisor` (and the partial-clone keys around it) before deciding
 * to run an implicit fetch. Detecting it locally needs no object access and no network.
 *
 * The answer is deliberately fail-closed in two separate ways. `present` is true whenever
 * configuration cannot prove absence, so callers enable the fetch guard. `complete` is
 * false whenever a read warned or returned something unexpected, so callers must keep
 * reporting the repository as unknown instead of treating the probe as a clean fact.
 * Non-promisor repositories return `{ present: false, complete: true }`, which keeps them
 * working on Git versions that do not know about `--no-lazy-fetch`.
 */
export async function probePromisorRemote(
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; run?: GitRunner } = {},
): Promise<PromisorRemoteProbe> {
  const run = options.run ?? git
  const env = options.env ?? process.env
  const [promisor, partial] = await Promise.all([
    run(['config', '--bool', '--null', '--get-regexp', '^remote\\..*\\.promisor$'], { cwd, env }),
    run(['config', '--null', '--get-regexp', '^(extensions|core)\\.partialclone$|^remote\\..*\\.partialclonefilter$'], {
      cwd,
      env,
    }),
  ])
  const incomplete = (): PromisorRemoteProbe => ({ present: true, complete: false })
  // A warning means the configuration was only partly read, even when the exit code was 0.
  if (promisor.stderr.trim() !== '' || partial.stderr.trim() !== '') return incomplete()
  let present = false
  if (!noConfigMatch(promisor)) {
    // An unreadable configuration cannot prove the absence of a promisor remote.
    if (promisor.exitCode !== 0 || promisor.stdout.trim() === '') return incomplete()
    for (const entry of promisor.stdout.split('\0')) {
      if (entry === '') continue
      // Entries are `key\nvalue\0`; anything unexpected is treated as promisor presence.
      const separator = entry.indexOf('\n')
      if (separator === -1) return incomplete()
      const value = entry.slice(separator + 1).trim()
      if (value === 'true') present = true
      else if (value !== 'false') return incomplete()
    }
  }
  // A partial-clone filter or extension names a promisor source even without the flag.
  if (!noConfigMatch(partial)) {
    if (partial.exitCode !== 0) return incomplete()
    present = true
  }
  return { present, complete: true }
}

/** Convenience wrapper for callers that only need the fetch guard. */
export async function hasPromisorRemote(
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; run?: GitRunner } = {},
): Promise<boolean> {
  return (await probePromisorRemote(cwd, options)).present
}

export async function gitOrThrow(args: string[], options: RunOptions = {}): Promise<string> {
  const result = await git(args, options)
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`
    throw new AnvilError(ErrorCode.Internal, `git ${args.join(' ')} failed: ${detail}`, {
      details: { exitCode: result.exitCode },
    })
  }
  return result.stdout
}

// ---------------------------------------------------------------------------
// Path normalization
// ---------------------------------------------------------------------------

/**
 * Normalize a path git reported. Uses `realpath.native` so the drive letter casing and
 * separator style match what Node produces from `join`.
 */
export function normalizeGitPath(raw: string): string {
  const trimmed = raw.trim()
  try {
    return realpathSync.native(trimmed)
  } catch {
    return resolve(trimmed)
  }
}

/**
 * Compare canonical physical paths with the host's rules.
 *
 * Canonicalization happens at the call site with `realpathSync.native`. Windows compares
 * case-insensitively because its filesystem does; POSIX compares exactly. The platform is a
 * parameter so the policy can be tested on every host.
 */
export function sameCanonicalPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** Bounded, non-blocking read of a small git metadata file; never follows a final link. */
function readBoundedGitFile(path: string, maxBytes = 8 * 1024): string | null {
  let fd: number | null = null
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink() || !info.isFile()) return null
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) return null
    const size = stat.size
    const buffer = Buffer.allocUnsafe(size + 1)
    if (readSync(fd, buffer, 0, buffer.length, 0) !== size) return null
    return buffer.subarray(0, size).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // A descriptor that cannot be closed cannot change the verdict.
      }
    }
  }
}

/**
 * Read the common Git metadata directory of a repository without starting a process.
 *
 * A linked worktree has a `.git` file naming its private gitdir, whose `commondir` points back to
 * the main `.git`. Every resolved path goes through {@link normalizeGitPath}, so a gitdir written
 * with a different drive-letter case or separator style still identifies the same physical
 * directory. Consumers that must be process-free (the dashboard) use this rather than parsing the
 * metadata themselves; callers that can afford a process should prefer `discoverRepo`.
 */
export function gitDirFromMetadata(repoRoot: string): string | null {
  try {
    const dotGit = join(repoRoot, '.git')
    if (!existsSync(dotGit)) return null
    const info = lstatSync(dotGit)
    if (info.isSymbolicLink()) return null
    let gitDir = normalizeGitPath(dotGit)
    if (info.isFile()) {
      const text = readBoundedGitFile(dotGit)
      if (text === null) return null
      const match = /^gitdir:\s*(.+)$/i.exec(text.trim())
      if (match === null) return null
      gitDir = normalizeGitPath(
        isAbsolute((match[1] as string).trim())
          ? (match[1] as string).trim()
          : join(repoRoot, (match[1] as string).trim()),
      )
    } else if (!info.isDirectory()) {
      return null
    }
    const commonFile = join(gitDir, 'commondir')
    if (existsSync(commonFile)) {
      const commonRaw = readBoundedGitFile(commonFile)
      if (commonRaw === null || commonRaw.trim() === '') return null
      const common = commonRaw.trim()
      gitDir = normalizeGitPath(isAbsolute(common) ? common : join(gitDir, common))
    }
    return gitDir
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Repository discovery
// ---------------------------------------------------------------------------

export interface GitRepoInfo {
  /** Absolute, normalized. */
  root: string
  /** Current branch, or null when HEAD is detached. */
  branch: string | null
  /** Primary remote URL, or null. */
  remote: string | null
  /** Default branch per the remote HEAD, or null. */
  defaultBranch: string | null
  /** True when this directory is a linked worktree rather than the main one. */
  isWorktree: boolean
  /** `git worktree list` id, unique per worktree. Used for reliable removal. */
  worktreeId: string | null
}

export async function discoverRepo(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<GitRepoInfo | null> {
  const readEnv = readOnlyGitEnv(env)
  const toplevel = await git(['rev-parse', '--show-toplevel'], { cwd, env: readEnv })
  if (toplevel.exitCode !== 0) return null
  const root = normalizeGitPath(toplevel.stdout)
  if (root === '') return null

  const [branchRes, remoteRes, headRes, commonRes, gitDirRes] = await Promise.all([
    git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, env: readEnv }),
    git(['remote', 'get-url', 'origin'], { cwd, env: readEnv }),
    git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
      cwd,
      env: readEnv,
    }),
    git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, env: readEnv }),
    git(['rev-parse', '--path-format=absolute', '--absolute-git-dir'], {
      cwd,
      env: readEnv,
    }),
  ])

  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : null
  const remote = remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : null
  const defaultBranch = headRes.exitCode === 0 ? headRes.stdout.trim() : null

  // The common git dir is the main repository's .git. A linked worktree has a different
  // absolute git dir but shares the common one, so they being equal means "main worktree".
  const commonDir = commonRes.exitCode === 0 ? normalizeGitPath(commonRes.stdout) : null
  const gitDir = gitDirRes.exitCode === 0 ? normalizeGitPath(gitDirRes.stdout) : null
  const isWorktree = commonDir !== null && gitDir !== null && commonDir !== gitDir

  return {
    root,
    branch: branch === 'HEAD' || branch === '' ? null : branch,
    remote: remote === '' ? null : remote,
    defaultBranch: defaultBranch === '' ? null : defaultBranch,
    isWorktree,
    worktreeId: gitDir,
  }
}

export async function discoverRepoOrThrow(cwd: string): Promise<GitRepoInfo> {
  const info = await discoverRepo(cwd)
  if (info === null) {
    throw new AnvilError(ErrorCode.NotAGitRepo, `${cwd} is not inside a git repository`, {
      hint: 'Run `git init`, or cd into an existing repository.',
    })
  }
  return info
}

/**
 * The **main** worktree's root, from any worktree of the same repository.
 *
 * Shared state -- tickets, the claim registry -- must live in the main worktree, not in
 * whatever worktree anvil happens to be running from. A disposable worktree must not
 * hold the registry that tracks the other worktrees, and `anvil issue refresh` run inside
 * a worktree must find the same tickets as `anvil claim` did outside it.
 *
 * Derived from the common git dir, which is `<main>/.git`.
 */
export async function mainWorktreeRoot(cwd: string): Promise<string | null> {
  const res = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })
  if (res.exitCode !== 0) return null
  const commonDir = normalizeGitPath(res.stdout)
  const parent = dirname(commonDir)
  // The common dir is `<main>/.git`; be defensive about a bare repository or a custom
  // layout rather than returning a path that does not exist.
  return basename(commonDir) === '.git' ? parent : null
}

/** The common git directory (`<main>/.git`), shared by every worktree. */
export async function commonGitDir(cwd: string): Promise<string | null> {
  const res = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })
  if (res.exitCode !== 0) return null
  const trimmed = res.stdout.trim()
  return trimmed === '' ? null : normalizeGitPath(trimmed)
}

/**
 * The directory git runs hooks from, before anvil overrides it for a worktree.
 *
 * `core.hooksPath` may be relative, and git resolves a relative hooks path against the
 * top level of the working tree for a non-bare repository -- so that is what this does.
 * When the key is unset, git's default is `<common git dir>/hooks`, shared by every
 * worktree; the claim installs a per-worktree path instead of writing into that one.
 */
export async function effectiveHooksDir(cwd: string): Promise<string | null> {
  const configured = await git(['config', '--get', 'core.hooksPath'], { cwd })
  const value = configured.exitCode === 0 ? configured.stdout.trim() : ''
  if (value !== '') return normalizeGitPath(isAbsolute(value) ? value : join(cwd, value))
  const common = await commonGitDir(cwd)
  return common === null ? null : join(common, 'hooks')
}

/**
 * Enable `config.worktree`, the mechanism that lets one worktree carry configuration the
 * others do not. Without it, `core.hooksPath` is repository-wide and a hook installed for
 * a claim would refuse pushes from the main worktree too.
 */
export async function enableWorktreeConfig(cwd: string): Promise<RunResult> {
  return git(['config', 'extensions.worktreeConfig', 'true'], { cwd })
}

/**
 * Set a worktree-local config value.
 *
 * Forward slashes are deliberate: git accepts them on every platform, and a backslash in a
 * config value is an escape character in some parsers. The value itself is absolute, so a
 * relative `core.hooksPath` cannot resolve differently depending on where the hook runs.
 */
export async function setWorktreeHooksPath(cwd: string, hooksPath: string): Promise<RunResult> {
  return git(['config', '--worktree', 'core.hooksPath', hooksPath.replace(/\\/g, '/')], { cwd })
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const local = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd })
  if (local.exitCode === 0) return true
  const remote = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd })
  return remote.exitCode === 0
}

export async function revExists(cwd: string, ref: string): Promise<boolean> {
  const res = await git(['rev-parse', '--verify', '--quiet', ref], { cwd })
  return res.exitCode === 0
}

export async function hasRemote(cwd: string, name = 'origin'): Promise<boolean> {
  const res = await git(['remote', 'get-url', name], { cwd })
  return res.exitCode === 0
}

/**
 * Resolve a base ref for a new branch, preferring the remote tracking branch so a claim
 * is not created from a stale local default.
 */
export async function resolveBaseRef(
  cwd: string,
  preferred: string | null,
): Promise<{ ref: string; resolved: string }> {
  const candidates: string[] = []
  if (preferred !== null) candidates.push(`origin/${preferred}`, preferred)
  const info = await discoverRepo(cwd)
  if (info?.defaultBranch != null) candidates.push(`origin/${info.defaultBranch}`, info.defaultBranch)
  if (info?.branch != null) candidates.push(`origin/${info.branch}`, info.branch)
  candidates.push('origin/main', 'main', 'origin/master', 'master')

  for (const ref of candidates) {
    if (await revExists(cwd, ref)) return { ref, resolved: ref }
  }
  // A user-recoverable condition (no branch, no remote, nothing fetched), so it must not
  // report as Internal -- that exit code means "bug in anvil, report it".
  throw new AnvilError(ErrorCode.PreflightFailed, 'Cannot resolve a base branch to branch from', {
    hint: 'Fetch first (`git fetch --all`), or pass --base <branch>.',
  })
}

// ---------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------

export interface WorktreeEntry {
  /** The worktree's absolute path, normalized. */
  path: string
  /** The `HEAD` line from porcelain output: the commit sha the worktree points at. */
  ref: string | null
  /** Short branch name, or null when detached. */
  branch: string | null
  /** Porcelain's `HEAD` value (a commit sha), or the path when absent. */
  id: string
  /** True for the main worktree. */
  isMain: boolean
  /** Reason recorded for a prunable/locked worktree. */
  prunable: boolean
  locked: boolean
}

/** Parse `git worktree list --porcelain`, whose records are line-oriented. */
export async function listWorktrees(cwd: string): Promise<WorktreeEntry[]> {
  const res = await gitOrThrow(['worktree', 'list', '--porcelain'], { cwd })
  const out: WorktreeEntry[] = []

  for (const block of res.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim() !== '')
    if (lines.length === 0) continue

    const get = (prefix: string): string | null => {
      const line = lines.find((l) => l.startsWith(prefix))
      return line === undefined ? null : line.slice(prefix.length).trim()
    }

    const rawPath = get('worktree ')
    if (rawPath === null) continue
    const branchRef = get('branch ')

    out.push({
      path: normalizeGitPath(rawPath),
      ref: get('HEAD '),
      branch: branchRef === null ? null : branchRef.replace(/^refs\/heads\//, ''),
      id: get('HEAD ') ?? rawPath,
      // `git worktree list` always lists the main worktree first, so the entry order is
      // the reliable signal. Deriving it from paths would break inside a worktree.
      isMain: false,
      prunable: get('prunable') !== null,
      locked: get('locked') !== null,
    })
  }

  if (out.length > 0) out[0]!.isMain = true
  return out
}

/** One complete record from `git worktree list --porcelain -z`. */
export interface WorktreePorcelainEntry {
  /** Untrimmed absolute path; a path may contain spaces or newlines. */
  path: string
  /** The checked-out ref, e.g. `refs/heads/feat/task`; null when HEAD is detached. */
  branchRef: string | null
  /** Git considers the registration stale, usually because its directory is gone. */
  prunable: boolean
  /** The registration is locked against pruning. */
  locked: boolean
}

/**
 * Parse NUL-delimited `git worktree list --porcelain -z` output strictly.
 *
 * Every record ends with a blank line, which `-z` represents as two NUL terminators. Paths
 * are preserved byte-for-byte (only the field separator is removed), because a leading or
 * trailing space is a valid filename character. Anything incomplete, duplicated or shaped
 * unexpectedly throws: a worktree list that cannot be proven complete must not be used to
 * establish membership.
 */
export function parseWorktreeListPorcelainZ(output: string): WorktreePorcelainEntry[] {
  if (output === '') return []
  if (!output.endsWith('\0\0')) {
    throw new Error('git worktree list output is not completely NUL-terminated')
  }
  const body = output.slice(0, -2)
  if (body === '') throw new Error('git worktree list output has an empty record')

  const entries: WorktreePorcelainEntry[] = []
  for (const record of body.split('\0\0')) {
    if (record === '') throw new Error('git worktree list output has an empty record')
    const fields = record.split('\0')
    let path: string | null = null
    let branchRef: string | null = null
    let hasHead = false
    let prunable = false
    let locked = false
    for (const field of fields) {
      if (field === '') throw new Error('git worktree list output has an empty field')
      const separator = field.indexOf(' ')
      const key = separator === -1 ? field : field.slice(0, separator)
      const value = separator === -1 ? '' : field.slice(separator + 1)
      if (key === 'worktree') {
        if (path !== null || value === '') throw new Error('git worktree list has an invalid worktree path')
        path = value
      } else if (key === 'HEAD') {
        if (hasHead || value === '') throw new Error('git worktree list has an invalid HEAD')
        hasHead = true
      } else if (key === 'branch') {
        if (branchRef !== null || value === '') throw new Error('git worktree list has an invalid branch')
        branchRef = value
      } else if (key === 'prunable') {
        // Git permits a reason after the marker; the marker itself is what membership needs.
        prunable = true
      } else if (key === 'locked') {
        locked = true
      } else if (key === 'bare' || key === 'detached') {
        // Allowed metadata; the branch/detached checks below use these fields directly.
      } else {
        throw new Error(`git worktree list has an unknown field: ${key}`)
      }
    }
    if (path === null || !hasHead) throw new Error('git worktree list record is incomplete')
    // `branch` is absent for a detached HEAD, and `detached` / `bare` must not be combined
    // with a branch ref. This keeps the branch answer unambiguous.
    if (branchRef === null && !fields.includes('detached') && !fields.includes('bare')) {
      throw new Error('git worktree list record has no branch or detached marker')
    }
    if (branchRef !== null && (fields.includes('detached') || fields.includes('bare'))) {
      throw new Error('git worktree list record has both a branch and a detached marker')
    }
    entries.push({ path, branchRef, prunable, locked })
  }
  return entries
}

/**
 * List registered worktrees through the read-only NUL-safe porcelain form.
 *
 * This is separate from {@link listWorktrees} so existing line-oriented callers keep their
 * behavior. A non-zero exit, any warning on stderr, or malformed output throws: membership
 * must fail closed rather than treat an incomplete list as an empty answer.
 */
export async function listWorktreesPorcelainZ(
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; run?: GitRunner } = {},
): Promise<WorktreePorcelainEntry[]> {
  const run = options.run ?? git
  const env = readOnlyGitEnv(options.env ?? process.env)
  // The capability probe gets the same environment the operation runs with: a runner or
  // wrapper that selects behaviour from the environment must not see a different context.
  const lazyGuard = await noLazyFetchArgs({ cwd, env, run })
  const result = await run(
    [
      '--no-pager',
      '--no-optional-locks',
      ...lazyGuard,
      '-c',
      'core.fsmonitor=false',
      'worktree',
      'list',
      '--porcelain',
      '-z',
    ],
    { cwd, env },
  )
  if (result.exitCode !== 0 || result.stderr.trim() !== '') {
    const detail = result.stderr.trim() || `exit ${result.exitCode}`
    throw new Error(`git worktree list --porcelain -z failed: ${detail}`)
  }
  return parseWorktreeListPorcelainZ(result.stdout)
}

export interface AddWorktreeOptions {
  cwd: string
  path: string
  branch: string
  /** Ref to branch from. */
  baseRef: string
}

export async function addWorktree(options: AddWorktreeOptions): Promise<RunResult> {
  return git(['worktree', 'add', '-b', options.branch, options.path, options.baseRef], { cwd: options.cwd })
}

export async function removeWorktree(cwd: string, path: string, force = false): Promise<RunResult> {
  return git(['worktree', 'remove', ...(force ? ['--force'] : []), path], {
    cwd,
  })
}

export async function pruneWorktrees(cwd: string): Promise<void> {
  await git(['worktree', 'prune'], { cwd })
}

// ---------------------------------------------------------------------------
// Worktree state
// ---------------------------------------------------------------------------

/**
 * Parse a single path from Git's line output without trimming filename whitespace.
 *
 * A leading or trailing space is a valid filename character and changes which directory
 * Git reads, so only the terminating newline is removed. Output that cannot be parsed
 * unambiguously (no terminator, or an embedded newline) stays `null` and thus `unknown`.
 */
function outputPath(result: RunResult): string | null {
  if (!result.stdout.endsWith('\n')) return null
  const path = result.stdout.slice(0, -1)
  return path === '' || /[\r\n]/.test(path) ? null : path
}

export type SplitIndexState = 'active' | 'clear' | 'unknown'

/** The answer to a split-index safety probe, with the reason when the index is not clear. */
export interface SplitIndexProbe {
  state: SplitIndexState
  reason: string | null
}

export interface SplitIndexOptions {
  /**
   * Portfolio reads also require the index file itself to be a regular file inside the Git
   * directory Git reports. Setup keeps its existing index-file semantics.
   */
  containIndex?: boolean
}

const SPLIT_INDEX_ACTIVE_REASON = 'the Git index uses a split index; refusing to read it'
const SPLIT_INDEX_UNKNOWN_REASON = 'could not verify whether the Git index uses a split index; refusing to read status'

/**
 * Strictly validate `git config --bool` output. Only the literal booleans can establish a
 * fact; a warning, another value or a non-zero exit other than "unset" stays unknown.
 */
function splitIndexSetting(value: string): 'true' | 'false' | null {
  const match = /^(true|false)\r?\n?$/.exec(value)
  return match === null ? null : (match[1] as 'true' | 'false')
}

/**
 * A split index is rewritten (its `sharedindex.*` mtime is refreshed) by merely reading
 * it, even with `--no-optional-locks`. Detect it before any command that reads the index.
 *
 * `sharedindex.*` is not guaranteed to sit beside the index. A relocated `GIT_INDEX_FILE`
 * can point outside the Git directory while the shared index stays in the Git directory,
 * and a linked index resolves elsewhere again, so both the index directory (as Git was
 * given it, without following links) and the resolved Git directory are checked.
 *
 * Shared with `setup.ts`; both callers refuse on anything other than a proven clear index.
 * Portfolio reads additionally use `containIndex` so the index file itself cannot be a
 * link or resolve outside the Git directory Git reported.
 */
export async function splitIndexActive(
  root: string,
  call: (args: string[]) => Promise<RunResult>,
  options: SplitIndexOptions = {},
): Promise<SplitIndexProbe> {
  const [config, indexPath, gitDirPath] = await Promise.all([
    call(['config', '--bool', '--get', 'core.splitIndex']),
    // No --path-format: Git falls back to a shared index beside the index path *as given*,
    // and the canonical form resolves a symlinked index away from that directory.
    call(['rev-parse', '--git-path', 'index']),
    call(['rev-parse', '--path-format=absolute', '--absolute-git-dir']),
  ])
  // A warning means the setting was only partly read, and an unexpected value cannot prove
  // either active or clear. Only exact `true`/`false` are facts; exit 1 means "unset" only
  // when Git printed nothing, and exit 0 must have printed a value.
  if (config.stderr.trim() !== '') return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
  if (config.exitCode === 0) {
    if (config.stdout === '') return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
    const setting = splitIndexSetting(config.stdout)
    if (setting === 'true') return { state: 'active', reason: SPLIT_INDEX_ACTIVE_REASON }
    if (setting !== 'false') return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
  } else if (config.exitCode === 1) {
    if (config.stdout !== '') return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
  } else {
    // The setting cannot be read, so the index cannot be proven safe to read either.
    return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
  }
  const pathOutputOk = (result: RunResult): boolean => result.exitCode === 0 && result.stderr.trim() === ''
  if (!pathOutputOk(indexPath) || !pathOutputOk(gitDirPath)) {
    return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
  }
  const reportedIndex = outputPath(indexPath)
  const reportedGitDir = outputPath(gitDirPath)
  // Ambiguous output cannot be scanned safely, so the index is not read.
  if (reportedIndex === null || reportedGitDir === null) {
    return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
  }
  const indexLiteral = isAbsolute(reportedIndex) ? reportedIndex : `${root}${sep}${reportedIndex}`
  try {
    const gitDir = realpathSync.native(reportedGitDir)
    if (options.containIndex === true) {
      const info = lstatSync(indexLiteral, { throwIfNoEntry: false })
      if (info !== undefined) {
        // A link or junction means the path Git will read is not the one just verified.
        if (info.isSymbolicLink()) {
          return { state: 'unknown', reason: 'the Git index is a link; refusing to read status' }
        }
        // `git status` opens and locks the index. A FIFO, socket, device or directory at that
        // path can block or fail in ways lstat cannot bound, so only a regular file is read.
        // A missing index is fine: Git treats it as an empty index and never blocks on it.
        if (!info.isFile()) {
          return {
            state: 'unknown',
            reason: 'the Git index is not a regular file; refusing to read status',
          }
        }
        const indexReal = realpathSync.native(indexLiteral)
        if (!pathWithin(gitDir, indexReal)) {
          return {
            state: 'unknown',
            reason: 'the Git index resolves outside the Git directory; refusing to read status',
          }
        }
      }
    }
    // Resolve the *parent* with filesystem semantics, not `resolve()`, which collapses
    // `..` lexically. With `link -> /outside/child`, `/repo/link/../index` is really
    // `/outside/index`, and Git looks for a shared index beside `/outside`. Keeping the
    // final component unresolved also preserves the directory a linked index was named in.
    const lexicalParent = dirname(indexLiteral)
    // No `normalizeGitPath` here: its fallback collapses `..` lexically when realpath
    // fails, which could scan the wrong directory. A failure must stay `unknown`.
    const indexParent = realpathSync.native(lexicalParent)
    const dirs = new Set([indexParent, gitDir])
    for (const dir of dirs) {
      // A case-insensitive filesystem can open `sharedindex.*` under any casing, so any
      // casing is treated as a shared index rather than risk reading one.
      if (readdirSync(dir).some((name) => name.toLowerCase().startsWith('sharedindex.'))) {
        return { state: 'active', reason: SPLIT_INDEX_ACTIVE_REASON }
      }
    }
    return { state: 'clear', reason: null }
  } catch {
    return { state: 'unknown', reason: SPLIT_INDEX_UNKNOWN_REASON }
  }
}

/** A validated set of filter overrides, or why the configuration cannot be overridden safely. */
export type FilterOverrideResult = { ok: true; args: string[] } | { ok: false; reason: string }

const FILTER_OUTPUT_UNKNOWN_REASON = 'could not parse configured Git filter names; refusing to read status'
const FILTER_NAME_UNSAFE_REASON =
  'a configured Git filter name cannot be represented safely in -c; refusing to read status'

/**
 * Overrides for every configured filter driver, from NUL-delimited `config --name-only` output.
 *
 * Names only: the configured command may contain credentials and is never copied out. A
 * filter can be invoked by `status` even when it is marked optional, so every attribute
 * that could run a helper is neutralised and `required` is cleared.
 *
 * The output is validated before any override is built. `-c key=value` splits on `=`, so a
 * legal subsection such as `foo=bar` cannot be written as `filter.foo=bar.clean=` without
 * becoming a different key; such a name is rejected instead of leaving the real driver
 * active. A subsection may contain dots, so the driver name is everything between the first
 * `filter.` and the *last* dot. Any malformed or unterminated record is rejected too.
 *
 * The array overload is kept for callers that already split the output; it performs the same
 * name validation but cannot check NUL termination. Production readers pass the raw output.
 */
export function filterOverrideArgs(configOutput: string): FilterOverrideResult
/** @deprecated Pass the raw NUL-delimited output so termination is validated too. */
export function filterOverrideArgs(configNames: readonly string[]): string[]
export function filterOverrideArgs(input: string | readonly string[]): FilterOverrideResult | string[] {
  if (typeof input !== 'string') {
    const parsed = validatedFilterOverrideArgs(input.map((name) => `${name}\0`).join(''))
    if (!parsed.ok) throw new Error(parsed.reason)
    return parsed.args
  }
  return validatedFilterOverrideArgs(input)
}

function validatedFilterOverrideArgs(configOutput: string): FilterOverrideResult {
  const records: string[] = []
  if (configOutput !== '') {
    // `--null` terminates every record with NUL. Without the final terminator the tail may
    // be truncated, so it cannot prove which filter names are configured.
    if (!configOutput.endsWith('\0')) return { ok: false, reason: FILTER_OUTPUT_UNKNOWN_REASON }
    records.push(...configOutput.slice(0, -1).split('\0'))
  }

  const names = new Set<string>()
  for (const record of records) {
    if (record === '' || !record.startsWith('filter.')) {
      return { ok: false, reason: FILTER_OUTPUT_UNKNOWN_REASON }
    }
    const rest = record.slice('filter.'.length)
    const lastDot = rest.lastIndexOf('.')
    if (lastDot <= 0 || lastDot === rest.length - 1) {
      return { ok: false, reason: FILTER_OUTPUT_UNKNOWN_REASON }
    }
    const name = rest.slice(0, lastDot)
    // An empty name cannot be overridden; `=` changes the meaning of the whole -c
    // argument; NUL or a line break cannot appear in one argument at all.
    if (name === '' || name.includes('=') || name.includes('\0') || name.includes('\n') || name.includes('\r')) {
      return { ok: false, reason: FILTER_NAME_UNSAFE_REASON }
    }
    const variable = rest.slice(lastDot + 1)
    if (variable === 'clean' || variable === 'smudge' || variable === 'process' || variable === 'required') {
      names.add(name)
    }
  }

  const args: string[] = []
  for (const name of names) {
    args.push(
      '-c',
      `filter.${name}.clean=`,
      '-c',
      `filter.${name}.smudge=`,
      '-c',
      `filter.${name}.process=`,
      '-c',
      `filter.${name}.required=false`,
    )
  }
  return { ok: true, args }
}

export interface WorktreeStatusOptions {
  /**
   * Office/portfolio hard boundary: disable configured filters, fsmonitor and the
   * untracked cache, ignore submodules, and refuse to read a split index.
   */
  portfolioRead?: boolean
  /** Environment for the probe; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
}

export interface WorktreeStatus {
  /** Uncommitted changes in the worktree. */
  dirty: boolean
  /** Lines from `git status --porcelain`, empty when a successful probe found nothing. */
  changes: string[]
  /** False when `git status --porcelain` failed, so `changes` is unknown rather than empty. */
  statusReadOk: boolean
  /** Why the status probe failed, or null when it succeeded. */
  statusReadError: string | null
  /** Commits present locally but not on the upstream branch. */
  unpushed: number | null
  /** True when the branch has an upstream configured. */
  hasUpstream: boolean
  /** Age in seconds of the last commit, or null for an empty worktree. */
  lastCommitAgeSeconds: number | null
  lastCommitSubject: string | null
}

function unknownWorktreeStatus(reason: string): WorktreeStatus {
  return {
    dirty: false,
    changes: [],
    statusReadOk: false,
    statusReadError: reason,
    unpushed: null,
    hasUpstream: false,
    lastCommitAgeSeconds: null,
    lastCommitSubject: null,
  }
}

/**
 * Turn a rejected safety probe into a status reason without echoing absolute paths.
 *
 * A GitRunner can reject for reasons outside Git's exit-code model (spawn failure, output
 * buffer overflow), and the rejection message may name paths. Keep only the first line and
 * replace path-shaped fragments; the status is unknown either way.
 */
function sanitizedProbeFailure(action: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? ''
  const sanitized = firstLine
    .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s"']*/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
  return sanitized === ''
    ? `could not ${action}; refusing to read status`
    : `could not ${action} (${sanitized}); refusing to read status`
}

/**
 * Worktree state, with the two "would lose work" conditions reported **separately**.
 *
 * Collapsing them into one `dirty` flag is a real trap: uncommitted changes and unpushed
 * commits need different handling, and a crew that reports "clean" while commits sit
 * unpushed will happily release a worktree and lose them.
 *
 * A failed status probe is not a clean worktree: `statusReadOk` is false and
 * `statusReadError` explains why. The injected runner lets tests force that failure without
 * making a broken repository.
 */
export async function worktreeStatus(
  cwd: string,
  run: GitRunner = git,
  options: WorktreeStatusOptions = {},
): Promise<WorktreeStatus> {
  // The dashboard calls this on every load/refresh, so every probe must be read-only: no index
  // refresh, no fsmonitor/filter helpers, no lazy fetch. `--no-lazy-fetch` exists only in Git
  // 2.45+, so an older Git gets it only when a promisor remote makes the read worth failing
  // closed: dropping it there would let an implicit fetch run.
  const readEnv = readOnlyGitEnv(options.env ?? process.env)
  // The probe and the operation share one environment, so a wrapper cannot observe a
  // different execution context while deciding capability.
  const lazyGuard = await noLazyFetchArgs({ cwd, env: readEnv, run })
  const base = ['--no-optional-locks', ...lazyGuard, '-c', 'core.fsmonitor=false']
  const optionsWithEnv = { cwd, env: readEnv }
  let call: (args: string[]) => Promise<RunResult>

  if (options.portfolioRead === true) {
    const probeBase = ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false']
    let filters: RunResult
    try {
      filters = await run(
        [...probeBase, 'config', '--null', '--name-only', '--get-regexp', '^filter\\.'],
        optionsWithEnv,
      )
    } catch (error) {
      // A rejected runner (spawn failure, output overflow) is not a clean status.
      return unknownWorktreeStatus(sanitizedProbeFailure('verify configured Git filters', error))
    }
    // A warning means the configuration was only partly read. Exit 0 means filters were
    // printed, so empty stdout is inconsistent; exit 1 means "none" only when stdout is
    // empty. Anything else cannot prove either presence or absence and must stay unknown.
    const filtersPrinted = filters.exitCode === 0 && filters.stdout !== ''
    const filtersAbsent = filters.exitCode === 1 && filters.stdout === ''
    if (filters.stderr.trim() !== '' || !(filtersPrinted || filtersAbsent)) {
      return unknownWorktreeStatus(
        filters.stderr.trim() ||
          `could not verify configured Git filters (exit ${filters.exitCode}); refusing to read status`,
      )
    }
    const overrides = filterOverrideArgs(filtersPrinted ? filters.stdout : '')
    if (!overrides.ok) return unknownWorktreeStatus(overrides.reason)

    const guardedCall = async (args: string[]): Promise<RunResult> => run([...base, ...args], optionsWithEnv)
    let split: SplitIndexProbe
    try {
      split = await splitIndexActive(cwd, guardedCall, { containIndex: true })
    } catch (error) {
      return unknownWorktreeStatus(sanitizedProbeFailure('inspect the Git index', error))
    }
    if (split.state !== 'clear') {
      return unknownWorktreeStatus(split.reason ?? SPLIT_INDEX_UNKNOWN_REASON)
    }

    call = (args: string[]) =>
      run(
        [
          '--no-pager',
          '--no-optional-locks',
          ...lazyGuard,
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.untrackedCache=false',
          ...overrides.args,
          ...args,
        ],
        optionsWithEnv,
      )
  } else {
    call = (args: string[]) => run([...base, ...args], optionsWithEnv)
  }

  const statusArgs =
    options.portfolioRead === true ? ['status', '--porcelain', '--ignore-submodules=all'] : ['status', '--porcelain']
  let statusRes: RunResult
  try {
    statusRes = await call(statusArgs)
  } catch (error) {
    // A rejected runner (spawn failure, output overflow) never becomes a clean status. Only
    // portfolio reads degrade it; ordinary callers keep the existing rejection behaviour.
    if (options.portfolioRead !== true) throw error
    return unknownWorktreeStatus(sanitizedProbeFailure('read Git status', error))
  }
  // In portfolio mode Git can exit 0 while warning that it could not open a directory; that
  // is not clean. Ordinary callers keep their existing exit-code-only contract.
  const statusReadOk = statusRes.exitCode === 0 && (options.portfolioRead !== true || statusRes.stderr.trim() === '')
  const changes = statusReadOk ? statusRes.stdout.split('\n').filter((l) => l.trim() !== '') : []
  const statusReadError = statusReadOk
    ? null
    : statusRes.stderr.trim() || statusRes.stdout.trim() || `git status exited ${statusRes.exitCode}`

  // Metadata is secondary to the status verdict: a rejected probe degrades the field it
  // feeds instead of rejecting the whole portfolio read. Unmarked runs still propagate.
  const optionalCall = async (args: string[]): Promise<RunResult | null> => {
    try {
      return await call(args)
    } catch (error) {
      if (options.portfolioRead !== true) throw error
      return null
    }
  }

  const upstreamRes = await optionalCall(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  const hasUpstream = upstreamRes !== null && upstreamRes.exitCode === 0
  let unpushed: number | null = null
  if (hasUpstream) {
    const count = await optionalCall(['rev-list', '--count', '@{upstream}..HEAD'])
    if (count !== null && count.exitCode === 0) {
      const n = Number.parseInt(count.stdout.trim(), 10)
      unpushed = Number.isFinite(n) ? n : null
    }
  }

  const log = await optionalCall(['log', '-1', '--format=%ct%x00%s'])
  let lastCommitAgeSeconds: number | null = null
  let lastCommitSubject: string | null = null
  if (log !== null && log.exitCode === 0) {
    const [ts, subject] = log.stdout.trim().split('\0')
    const parsed = Number.parseInt(ts ?? '', 10)
    if (Number.isFinite(parsed)) lastCommitAgeSeconds = Math.max(0, Math.floor(Date.now() / 1000) - parsed)
    lastCommitSubject = subject ?? null
  }

  return {
    dirty: changes.length > 0,
    changes,
    statusReadOk,
    statusReadError,
    unpushed,
    hasUpstream,
    lastCommitAgeSeconds,
    lastCommitSubject,
  }
}

export async function currentBranch(cwd: string, run: GitRunner = git): Promise<string | null> {
  const res = await run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })
  if (res.exitCode !== 0) return null
  const b = res.stdout.trim()
  return b === 'HEAD' || b === '' ? null : b
}

export async function deleteBranch(cwd: string, branch: string, force = true): Promise<RunResult> {
  return git(['branch', ...(force ? ['-D'] : ['-d']), branch], { cwd })
}

// ---------------------------------------------------------------------------
// Repository locks
// ---------------------------------------------------------------------------

/**
 * Serialize work that mutates shared repository state across processes.
 *
 * Worktrees have isolated indexes but **share** refs and the per-repository state file
 * anvil keeps beside the common git dir. Two concurrent fetches race on refs, and two
 * concurrent claim registrations race on a read-modify-write cycle. A lock directory with a
 * bounded wait turns both into a short pause.
 *
 * The lock is advisory and per-repository, stored beside the common git dir so every
 * worktree of the same repo contends on the same file.
 *
 * A process killed between acquiring and releasing leaves its unique record behind, and without
 * recovery every later operation in that repository waits out the timeout and fails until
 * someone deletes it by hand. Dead contenders are removed by the next waiter. Unique
 * record names prevent two stale observers from accidentally removing a live successor.
 */
export interface LockOptions {
  cwd: string
  timeoutMs?: number
  pollMs?: number
}

export interface RepoLockOptions extends LockOptions {
  /** Lock file stem, e.g. `fetch` or `claims`. Internal names only, never user input. */
  name: string
}

export async function withRepoLock<T>(options: RepoLockOptions, fn: () => Promise<T>): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 20_000
  const pollMs = options.pollMs ?? 100
  if (!/^[a-z][a-z0-9-]*$/.test(options.name)) {
    throw new AnvilError(ErrorCode.Internal, `Invalid repository lock name: ${options.name}`, {
      hint: 'Lock names are fixed identifiers chosen by anvil, not paths.',
    })
  }
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: options.cwd })
  if (common.exitCode !== 0) {
    throw new AnvilError(ErrorCode.NotAGitRepo, 'Cannot locate the repository git directory', {
      hint: 'Run this from inside a git repository.',
    })
  }
  const commonDir = normalizeGitPath(common.stdout)
  const dir = join(commonDir, 'anvil-locks')
  const lockPath = join(dir, `${options.name}.lock`)
  // The lock directory is created one component at a time from the common git dir, so a
  // pre-existing link or junction cannot redirect lock records outside the repository.
  return withDirectoryLock(lockPath, { root: commonDir, timeoutMs, pollMs, name: options.name }, fn)
}

/**
 * The bakery directory lock, for callers that coordinate around a directory of their own
 * (the Office order store) rather than a repository.
 */
export { withDirectoryLock } from './lock.ts'

/** Serialize `git fetch` across processes. */
export async function withFetchLock<T>(options: LockOptions, fn: () => Promise<T>): Promise<T> {
  return withRepoLock({ ...options, name: 'fetch' }, fn)
}

/** Fetch, serialized. Returns the raw result so callers can decide on a non-zero exit. */
export async function fetchLocked(cwd: string, remote = 'origin'): Promise<RunResult> {
  return withFetchLock({ cwd }, () => git(['fetch', remote, '--prune'], { cwd }))
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

export interface PreflightCheck {
  name: string
  ok: boolean
  level: 'block' | 'warn'
  detail: string
  hint?: string
}

export interface PreflightResult {
  ok: boolean
  checks: PreflightCheck[]
}

/**
 * Windows caps a path at 260 characters by default, and git worktrees add a long
 * `.git/worktrees/<name>` companion path. The failure shows up on *removal* long after a
 * successful create, which is why the estimate is checked up front.
 */
export const WINDOWS_SAFE_PATH_BUDGET = 180

export function estimateWorktreePathLength(target: string): number {
  // The companion administrative path git creates alongside the worktree.
  const companion = 24 // '/.git/worktrees/' + a ~10 char name + '/'
  return target.length + companion
}

export interface PreflightInput {
  root: string
  targetPath: string
  branch: string
  /** True when the main worktree has uncommitted changes; null when its status could not be read. */
  baseDirty: boolean | null
  /** Why the base status could not be read, when baseDirty is null. */
  baseStatusError?: string | null
  platform?: NodeJS.Platform
}

/**
 * Refuse a claim that would fail later, or lose work now.
 *
 * Order matters: the cheapest and most decisive checks first, so a clear refusal message
 * comes out before a slow filesystem probe.
 */
export function preflightClaim(input: PreflightInput): PreflightResult {
  const platform = input.platform ?? process.platform
  const checks: PreflightCheck[] = []

  // 1. Dirty base worktree. Claiming does not switch the base worktree's branch, so a
  //    dirty tree is not fatal -- but it is worth saying, because a user who switches
  //    branches next will lose work and blame anvil. A failed probe is not clean: the
  //    claim is refused rather than claiming a state anvil could not verify.
  if (input.baseDirty === null) {
    const reason =
      input.baseStatusError === null || input.baseStatusError === undefined ? '' : `: ${input.baseStatusError}`
    checks.push({
      name: 'base-worktree-clean',
      ok: false,
      level: 'block',
      detail: `Cannot read the main worktree status${reason}`,
      hint: 'Inspect the main worktree with `git status`, repair the problem, then retry the claim.',
    })
  } else if (input.baseDirty) {
    checks.push({
      name: 'base-worktree-clean',
      ok: false,
      level: 'warn',
      detail: 'The main worktree has uncommitted changes.',
      hint: 'anvil does not switch your main worktree, but commit or stash before working there.',
    })
  } else {
    checks.push({
      name: 'base-worktree-clean',
      ok: true,
      level: 'warn',
      detail: 'Main worktree is clean.',
    })
  }

  // 2. Path budget. Checked on both create and remove, because remove is where
  //    ENAMETOOLONG actually bites.
  const estimated = estimateWorktreePathLength(input.targetPath)
  if (platform === 'win32' && estimated > WINDOWS_SAFE_PATH_BUDGET) {
    checks.push({
      name: 'path-length',
      ok: false,
      level: 'block',
      detail: `Worktree path would be about ${estimated} characters, over the ${WINDOWS_SAFE_PATH_BUDGET} safe budget for Windows.`,
      hint: 'Set git.worktreeRoot in anvil.config.json to a short path such as C:\\wt.',
    })
  } else {
    checks.push({
      name: 'path-length',
      ok: true,
      level: 'block',
      detail: `Worktree path budget ~${estimated} characters.`,
    })
  }

  // 3. A path that already exists as a non-empty directory.
  if (existsSync(input.targetPath)) {
    checks.push({
      name: 'target-free',
      ok: false,
      level: 'block',
      detail: `${input.targetPath} already exists.`,
      hint: 'Choose a different worktree root, or remove the directory.',
    })
  } else {
    checks.push({
      name: 'target-free',
      ok: true,
      level: 'block',
      detail: 'Target path is free.',
    })
  }

  // 4. Branch name validity, checked before git so the error is ours and actionable.
  if (!isValidBranchName(input.branch)) {
    checks.push({
      name: 'branch-name',
      ok: false,
      level: 'block',
      detail: `"${input.branch}" is not a valid git branch name.`,
      hint: 'Branch names cannot contain spaces, ~, ^, :, ?, *, [, \\, or start with - or end with .lock.',
    })
  } else {
    checks.push({
      name: 'branch-name',
      ok: true,
      level: 'block',
      detail: 'Branch name is valid.',
    })
  }

  return { ok: !checks.some((c) => c.level === 'block' && !c.ok), checks }
}

/**
 * `git check-ref-format` semantics, approximated.
 *
 * Approximated deliberately: shelling out to git for a name we generated ourselves is
 * wasteful, and being slightly stricter than git is safe. Being *looser* would not be,
 * which is why the rules below are the full set git enforces.
 */
export function isValidBranchName(name: string): boolean {
  if (name === '') return false
  if (name.length > 255) return false
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return false
  if (name.endsWith('.') || name.endsWith('.lock')) return false
  if (name.includes('..') || name.includes('//')) return false
  if (name.includes('@{')) return false
  if (name.includes(' ')) return false
  if (/[~^:?*[\]\\]/.test(name)) return false
  // Control characters and DEL are rejected by git, and would corrupt a filesystem path
  // on Windows long before anvil noticed.
  if (/[\u0000-\u001f\u007f]/.test(name)) return false
  return true
}

/** Facts that change how a worktree behaves and are worth surfacing rather than ignoring. */
export async function environmentNotes(cwd: string): Promise<string[]> {
  const notes: string[] = []
  const submodules = await git(['config', '--file', '.gitmodules', '--get-regexp', 'path'], { cwd })
  if (submodules.exitCode === 0 && submodules.stdout.trim() !== '') {
    notes.push(
      'This repository has submodules. Each new worktree needs `git submodule update --init` before it builds.',
    )
  }
  const lfs = await git(['config', '--get', 'lfs.repositoryformatversion'], {
    cwd,
  })
  if (lfs.exitCode === 0) {
    notes.push(
      'Git LFS is configured. `git worktree add` shares the LFS object store, so parallel builds will contend on it.',
    )
  }
  const sparse = await git(['config', '--get', 'core.sparseCheckout'], { cwd })
  if (sparse.exitCode === 0 && sparse.stdout.trim() === 'true') {
    notes.push(
      'Sparse checkout is enabled; a new worktree inherits the sparse settings but starts with an empty index.',
    )
  }
  return notes
}
