/**
 * Claims: a ticket, a branch, a worktree, and the state that ties them together.
 *
 * The state lives in the **main** worktree (`.anvil/claims.json`) rather than in any
 * worktree, because the worktrees are disposable and the registry must outlive them. A
 * crew of five is five worktrees and one state file, so `anvil status` can answer
 * "what is in flight" from anywhere.
 *
 * The important behaviour here is **refusal**. A claim that cannot succeed should fail
 * before it creates anything, and a claim that would silently collide should be refused
 * rather than renamed:
 *
 *  - A branch that already exists locally or on the remote is refused, not suffixed. A
 *    colliding branch is nearly always a duplicate or stale claim, and appending a
 *    counter hides exactly that.
 *  - Preflight runs before any filesystem or git mutation, so a failed claim leaves no
 *    debris to clean up.
 */

import { randomUUID } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { AnvilError, type DeclaredCommand, ErrorCode, probeCommandVersion } from '@anvil/core'
import {
  addWorktree,
  branchExists,
  currentBranch,
  deleteBranch,
  environmentNotes,
  type GitRunner,
  git,
  listWorktrees,
  listWorktreesPorcelainZ,
  noLazyFetchArgs,
  normalizeGitPath,
  type PreflightCheck,
  preflightClaim,
  type RunResult,
  readOnlyGitEnv,
  removeWorktree,
  resolveBaseRef,
  sameCanonicalPath,
  type WorktreeStatus,
  type WorktreeStatusOptions,
  withRepoLock,
  worktreeStatus,
} from '@anvil/git'
import { buildProfile } from '@anvil/profile'
import { branchNameFor, type Ticket, type TicketRef } from '@anvil/tickets'
import {
  type InjectionFinding,
  type RecommendedResource,
  renderAgentsOverlay,
  renderContextBundle,
} from '@anvil/tickets/context'
import { installPushGuard, type PushGuardResult } from './hooks.ts'
import { checkedStatePath, createStateDirectory } from './state.ts'

export type ClaimState = 'active' | 'shipped' | 'released' | 'stale'

export interface Claim {
  /** The branch-safe key, e.g. `local-3`. */
  key: string
  ticket: TicketRef
  branch: string
  baseBranch: string
  /** The ref the branch was actually created from, e.g. `origin/main`. */
  baseRef: string
  worktreePath: string
  /**
   * The `HEAD` porcelain value recorded for this worktree, for cross-referencing against
   * `git worktree list`. Not a git-assigned stable id (git has none); removal goes by path.
   */
  worktreeId: string | null
  state: ClaimState
  createdAt: string
  agent?: {
    runner: string
    /**
     * The version the runner reported when the claim was made.
     *
     * The path proves *which* binary; the version proves *what* produced the branch, which
     * is the difference between a reproducible claim and a story about one. Absent when the
     * runner could not be asked -- a broken binary must not block the claim.
     */
    version?: string
    /** The agent process id, when one was launched. */
    pid?: number
    /**
     * Legacy: the process id, as a string.
     *
     * This field was named `sessionId` and held the pid, because the launcher had nowhere
     * to put a session id and the name was not checked. Registries written before the
     * rename still carry it, so it is read as a pid and written as `pid`.
     */
    sessionId?: string
    launchedAt?: string
    /**
     * A launch was reserved but its PID is not durably recorded yet.
     *
     * Written before the launcher starts and cleared only after the PID is persisted (or a
     * launcher proves that no process started). An interrupted or indeterminate launch
     * stays set, so Office dispatch refuses the claim instead of treating a null PID as
     * "no agent".
     */
    launchPending?: boolean
    /** When the pending launch reservation was written. */
    launchPendingAt?: string
  }
  pr?: { number: number; url: string; state: string }
  lastVerifiedAt?: string
}

export interface ClaimRegistry {
  schemaVersion: 1
  claims: Claim[]
}

export function claimsPath(repoRoot: string): string {
  return join(repoRoot, '.anvil', 'claims.json')
}

const CLAIM_STATES = ['active', 'shipped', 'released', 'stale'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A required string field, rejecting empty values that cannot name a branch or path. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * Validate one claim without rejecting the shapes earlier versions wrote.
 *
 * `agent.sessionId` is the legacy name for the recorded pid and is still a string; the
 * current `agent.pid` is a number. Everything else is the current Claim shape, so a
 * registry that cannot be safely acted on fails before a command mutates anything.
 */
function claimIssue(value: unknown): string | null {
  if (!isRecord(value)) return 'the claim must be an object'
  for (const field of ['key', 'branch', 'baseBranch', 'baseRef', 'worktreePath', 'createdAt']) {
    if (!isNonEmptyString(value[field])) return `${field} must be a non-empty string`
  }
  if (value.worktreeId !== null && typeof value.worktreeId !== 'string') {
    return 'worktreeId must be a string or null'
  }
  if (!CLAIM_STATES.includes(value.state as (typeof CLAIM_STATES)[number])) {
    return `state must be one of ${CLAIM_STATES.join(', ')}`
  }

  const ticket = value.ticket
  if (!isRecord(ticket)) return 'ticket must be an object'
  for (const field of ['provider', 'id', 'key']) {
    if (!isNonEmptyString(ticket[field])) return `ticket.${field} must be a non-empty string`
  }
  if (ticket.url !== undefined && typeof ticket.url !== 'string') return 'ticket.url must be a string'

  const agent = value.agent
  if (agent !== undefined) {
    if (!isRecord(agent)) return 'agent must be an object'
    if (!isNonEmptyString(agent.runner)) return 'agent.runner must be a non-empty string'
    for (const field of ['version', 'sessionId', 'launchedAt']) {
      if (agent[field] !== undefined && typeof agent[field] !== 'string') return `agent.${field} must be a string`
    }
    if (agent.launchPending !== undefined && typeof agent.launchPending !== 'boolean') {
      return 'agent.launchPending must be a boolean'
    }
    if (agent.launchPendingAt !== undefined && typeof agent.launchPendingAt !== 'string') {
      return 'agent.launchPendingAt must be a string'
    }
    if (agent.pid !== undefined && (typeof agent.pid !== 'number' || !Number.isFinite(agent.pid))) {
      return 'agent.pid must be a finite number'
    }
  }

  const pr = value.pr
  if (pr !== undefined) {
    if (!isRecord(pr)) return 'pr must be an object'
    if (typeof pr.number !== 'number' || !Number.isFinite(pr.number)) return 'pr.number must be a finite number'
    for (const field of ['url', 'state']) {
      if (!isNonEmptyString(pr[field])) return `pr.${field} must be a non-empty string`
    }
  }

  if (value.lastVerifiedAt !== undefined && typeof value.lastVerifiedAt !== 'string') {
    return 'lastVerifiedAt must be a string'
  }
  return null
}

function registryIssue(value: unknown): string | null {
  if (!isRecord(value)) return 'the registry must be a JSON object'
  if (value.schemaVersion !== 1) {
    return `schemaVersion must be 1 (the only supported version), got ${String(value.schemaVersion)}`
  }
  if (!Array.isArray(value.claims)) return 'claims must be an array'
  for (const [index, claim] of value.claims.entries()) {
    const issue = claimIssue(claim)
    if (issue !== null) return `claims[${index}] ${issue}`
  }
  return null
}

function unsafeRegistry(path: string, reason: string): AnvilError {
  return new AnvilError(ErrorCode.PreflightFailed, `Refusing to read an unsafe claim registry: ${path}`, {
    hint: 'The claim registry must be a regular file; links and other file types are not followed.',
    details: { path, reason },
  })
}

function corruptRegistry(path: string, reason: string): AnvilError {
  return new AnvilError(ErrorCode.PreflightFailed, `The claim registry at ${path} is corrupt: ${reason}`, {
    hint: 'The file must be a schemaVersion 1 object with a valid claims array. Repair it or restore it from a backup.',
    details: { path },
  })
}

function unsafeStateDirectory(stateDir: string): AnvilError {
  return new AnvilError(
    ErrorCode.PreflightFailed,
    `Refusing to read the claim registry through an unsafe path: ${stateDir}`,
    {
      hint: 'The .anvil directory must be a real directory, not a link or another file type, and it must not change while the registry is read.',
      details: { path: stateDir },
    },
  )
}

/**
 * Re-prove that `.anvil` is still the same real directory at the expected location.
 *
 * The descriptor-based open below pins the file, but the directory is only reachable by
 * path. Comparing both dev/ino and the resolved path catches a directory replaced by a
 * link, or a real directory moved somewhere else, when either change is visible at a check.
 */
function verifyStateDirectory(stateDir: string, expected: string, before: Stats): void {
  const after = lstatSync(stateDir, { throwIfNoEntry: false })
  if (
    after === undefined ||
    after.isSymbolicLink() ||
    !after.isDirectory() ||
    after.dev !== before.dev ||
    after.ino !== before.ino
  ) {
    throw unsafeStateDirectory(stateDir)
  }

  let resolved: string
  try {
    resolved = realpathSync(stateDir)
  } catch {
    throw unsafeStateDirectory(stateDir)
  }
  if (!sameCanonicalPath(resolved, expected)) throw unsafeStateDirectory(stateDir)
}

/**
 * Re-prove that the registry path still names the same regular file the open descriptor held.
 *
 * After the descriptor is closed, later mutators use the path again. If that path now
 * points at a different file, a symlink, or is missing, returning the bytes already
 * read would let a later write overwrite the replacement. On Windows, `O_NOFOLLOW` is
 * unavailable, so a symlink that was followed at open time is also refused here by
 * `lstat`. Exported so the identity check can be tested without racing the read itself.
 */
export function verifyRegistryFile(path: string, opened: Pick<Stats, 'dev' | 'ino'>): void {
  const after = lstatSync(path, { throwIfNoEntry: false })
  if (
    after === undefined ||
    after.isSymbolicLink() ||
    !after.isFile() ||
    after.dev !== opened.dev ||
    after.ino !== opened.ino
  ) {
    throw unsafeRegistry(path, 'the file changed while it was being read')
  }
}

/**
 * Flags for opening the claim registry.
 *
 * `O_NOFOLLOW` refuses a link swapped in after the `lstat`. `O_NONBLOCK` stops a FIFO
 * swapped in at the same point from blocking the open: a FIFO opened read-only normally
 * waits for a writer, which would hang before `fstat` can reject it. Both are undefined
 * on Windows, where `0` is a no-op. Reading a regular file with `O_NONBLOCK` is unaffected.
 *
 * Exported so the platform-dependent flag mapping can be tested without racing the
 * filesystem between its `lstat` and `open`.
 */
export function claimRegistryOpenFlags(): number {
  const optional = (flag: number | undefined): number => (typeof flag === 'number' ? flag : 0)
  return constants.O_RDONLY | optional(constants.O_NOFOLLOW) | optional(constants.O_NONBLOCK)
}

export function readClaims(repoRoot: string): ClaimRegistry {
  const path = claimsPath(repoRoot)
  const stateDir = join(repoRoot, '.anvil')
  const dirStat = lstatSync(stateDir, { throwIfNoEntry: false })
  if (dirStat === undefined) {
    // A missing directory is a verified-empty registry only if it is still absent at the
    // second check. If `.anvil` appears in between, including as a symlink, fail closed
    // rather than report "no claims".
    const again = lstatSync(stateDir, { throwIfNoEntry: false })
    if (again !== undefined) throw unsafeStateDirectory(stateDir)
    return { schemaVersion: 1, claims: [] }
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw unsafeStateDirectory(stateDir)
  const expectedStateDir = join(realpathSync(repoRoot), '.anvil')
  verifyStateDirectory(stateDir, expectedStateDir, dirStat)

  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) {
    // A missing file is a verified-empty registry only if the directory and the absence are
    // still true at the second check. Otherwise the emptiness came from a path swap, not
    // from an absent registry, and must fail closed.
    verifyStateDirectory(stateDir, expectedStateDir, dirStat)
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
      throw unsafeRegistry(path, 'the file appeared while the registry was being read')
    }
    return { schemaVersion: 1, claims: [] }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw unsafeRegistry(path, 'the path is not a regular file')

  // lstat and open are two path lookups, so a file swapped between them would be read from
  // a different inode than the one that passed the link check. Open through a descriptor
  // instead: O_NOFOLLOW refuses a link on platforms that provide it (it is undefined on
  // Windows), then fstat proves the descriptor still names the same regular file. O_NONBLOCK
  // keeps a FIFO swapped in at the same point from blocking the open before fstat can reject
  // it. The parent directory and the registry path are both checked again after the read:
  // the path must still be a non-symlink regular file with the same device and inode as
  // the descriptor.
  //
  // Node has no openat or handle-relative open, so every check is still a path lookup. This
  // refuses links and non-regular files, detects a file swapped between the pre-open lstat
  // and the descriptor check, and detects a directory or file swapped before or after the
  // read. A swap-and-restore entirely between two checks is not detectable; an actor able
  // to do that can already write the registry directly.
  let text: string
  let fd: number | undefined
  let opened: Stats | undefined
  try {
    fd = openSync(path, claimRegistryOpenFlags())
    opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw unsafeRegistry(path, 'the file changed while it was being opened')
    }
    text = readFileSync(fd, 'utf8')
  } catch (err) {
    if (err instanceof AnvilError) throw err
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw unsafeRegistry(path, 'the path is a symbolic link')
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw new AnvilError(ErrorCode.PreflightFailed, `Cannot read the claim registry at ${path}: ${detail}`, {
      hint: 'Repair or remove .anvil/claims.json, or restore it from a backup.',
      cause: err,
      details: { path },
    })
  } finally {
    if (fd !== undefined) closeSync(fd)
  }

  verifyStateDirectory(stateDir, expectedStateDir, dirStat)
  if (opened === undefined) {
    throw unsafeRegistry(path, 'the file changed while it was being read')
  }
  verifyRegistryFile(path, opened)

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new AnvilError(ErrorCode.PreflightFailed, `The claim registry at ${path} is not valid JSON: ${detail}`, {
      hint: 'Repair or remove .anvil/claims.json, or restore it from a backup.',
      cause: err,
      details: { path },
    })
  }
  const issue = registryIssue(parsed)
  if (issue !== null) throw corruptRegistry(path, issue)
  return parsed as ClaimRegistry
}

/**
 * Write the claim registry atomically.
 *
 * This file is the only record that a worktree belongs to a claim. A crash or a failed
 * write in the middle of `JSON.stringify` used to leave a truncated file, which `readClaims`
 * treats as an empty registry -- every existing worktree then becomes an orphan. Writing a
 * sibling temp file and renaming it means a reader sees either the previous registry or the
 * complete new one, never half of either.
 */
export function writeClaims(repoRoot: string, registry: ClaimRegistry): void {
  const path = claimsPath(repoRoot)
  checkedStatePath(repoRoot, ['claims.json'])
  createStateDirectory(repoRoot)
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    renameSync(temporary, path)
  } catch (err) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temp file may never have been created, or may already be gone.
    }
    throw err
  }
}

/**
 * Serialize the claim registry's read-modify-write cycle across processes.
 *
 * The atomic write stops a truncated file, but not a lost update: two processes that read
 * the same registry and then write their own copy leave only one of the two claims. The
 * lock is per-repository, beside the common git dir, so claims made from different
 * worktrees of the same repository contend on the same file.
 */
export async function withClaimsLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  return withRepoLock({ cwd: repoRoot, name: 'claims' }, fn)
}

/**
 * Apply one mutation to the claim registry under the claims lock.
 *
 * The callback is synchronous on purpose: the lock must cover the read, the mutation and
 * the write, and an async callback would invite unrelated work while holding it.
 */
export async function updateClaims(
  repoRoot: string,
  mutate: (registry: ClaimRegistry) => void,
): Promise<ClaimRegistry> {
  return withClaimsLock(repoRoot, async () => {
    const registry = readClaims(repoRoot)
    mutate(registry)
    writeClaims(repoRoot, registry)
    return registry
  })
}

/**
 * The agent session running in a worktree, as recorded by the opencode plugin.
 *
 * The plugin writes `.anvil/session.json` in the worktree it runs in, because that is the
 * only place it knows for certain it is: the session id belongs to a conversation, and the
 * conversation belongs to a directory.
 *
 * The file is written by the plugin rather than by anvil because anvil launches the agent
 * and then has no way to learn which session the agent opened -- opencode chooses the id.
 */
export interface AgentSession {
  sessionId: string
  /** ISO timestamp of when the plugin recorded it. */
  recordedAt?: string
}

/** Where the plugin records the session id inside a worktree. */
export const AGENT_SESSION_FILE = join('.anvil', 'session.json')

/** The agent session recorded for a worktree, or null when there is none. */
export function readAgentSession(worktreePath: string): AgentSession | null {
  const path = join(worktreePath, AGENT_SESSION_FILE)
  if (!existsSync(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as { sessionId?: unknown; recordedAt?: unknown }
    if (typeof record.sessionId !== 'string' || record.sessionId.trim() === '') return null
    return {
      sessionId: record.sessionId,
      ...(typeof record.recordedAt === 'string' ? { recordedAt: record.recordedAt } : {}),
    }
  } catch {
    // A half-written file is not a session. The agent is still running either way.
    return null
  }
}

export type AgentSessionStatus = 'present' | 'absent' | 'unavailable'

export interface AgentSessionReadResult {
  status: AgentSessionStatus
  session: AgentSession | null
  /** Why the metadata could not be read, or null for present/absent. */
  reason: string | null
}

function sessionUnavailable(reason: string): AgentSessionReadResult {
  return { status: 'unavailable', session: null, reason }
}

function sessionAbsent(): AgentSessionReadResult {
  return { status: 'absent', session: null, reason: null }
}

/**
 * Test seam for filesystem failures in portfolio reads.
 *
 * Production callers use Node's `lstatSync`; tests inject a function that throws to prove a
 * filesystem error degrades one claim instead of rejecting the whole crew status.
 */
export type PortfolioLstat = (path: string) => Stats | undefined

function portfolioLstat(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false })
}

type LstatOutcome = { kind: 'missing' } | { kind: 'error' } | { kind: 'present'; stat: Stats }

/**
 * Treat only ENOENT/ENOTDIR as absence; every other filesystem error is uncertainty.
 *
 * `lstatSync(..., { throwIfNoEntry: false })` returns undefined for ENOENT but still throws
 * for EACCES, EIO, ELOOP and some not-a-directory path components.
 */
function safeLstat(lstat: PortfolioLstat, path: string): LstatOutcome {
  try {
    const stat = lstat(path)
    return stat === undefined ? { kind: 'missing' } : { kind: 'present', stat }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'error' }
  }
}

/**
 * Test seam for the root identity probe.
 *
 * Inodes are compared as bigints so a 64-bit inode is not silently rounded through a
 * JavaScript number. Production uses `lstatSync(..., { bigint: true })`.
 */
export type PortfolioRootLstat = (path: string) => BigIntStats | undefined

function portfolioRootLstat(path: string): BigIntStats | undefined {
  return lstatSync(path, { throwIfNoEntry: false, bigint: true })
}

type RootLstatOutcome = { kind: 'missing' } | { kind: 'error' } | { kind: 'present'; stat: BigIntStats }

function safeRootLstat(lstat: PortfolioRootLstat, path: string): RootLstatOutcome {
  try {
    const stat = lstat(path)
    return stat === undefined ? { kind: 'missing' } : { kind: 'present', stat }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'error' }
  }
}

/**
 * The identity of a verified worktree root, captured once so every later read can prove it
 * is still looking at the same directory.
 *
 * `dev`/`ino` are null when the host does not expose a usable inode (reported as 0). In
 * that case the canonical path is the only identity available, exactly as on Windows
 * filesystems without stable file ids.
 */
export interface ClaimWorktreeRootIdentity {
  /** Canonical path resolved when the identity was captured. */
  path: string
  /** Exact device id, or null when inode comparison is unsupported. */
  dev: bigint | null
  /** Exact inode, or null when inode comparison is unsupported. */
  ino: bigint | null
}

/** Capture a canonical worktree root identity, or null when the path is not a real directory. */
export function captureClaimWorktreeRootIdentity(
  path: string,
  options: { lstat?: PortfolioRootLstat } = {},
): ClaimWorktreeRootIdentity | null {
  const lstat = options.lstat ?? portfolioRootLstat
  let canonical: string
  try {
    canonical = realpathSync.native(path)
  } catch {
    return null
  }
  const probe = safeRootLstat(lstat, canonical)
  if (probe.kind !== 'present' || probe.stat.isSymbolicLink() || !probe.stat.isDirectory()) return null
  const hasInode = probe.stat.ino !== 0n
  return {
    path: canonical,
    dev: hasInode ? probe.stat.dev : null,
    ino: hasInode ? probe.stat.ino : null,
  }
}

/**
 * Re-prove that a previously verified root is still the same real directory.
 *
 * The first `lstat` does not follow links, so replacing the root with a link to its old
 * target is a change, not a match. The canonical path is checked as well, which also
 * catches a moved directory when the host exposes no inode.
 */
export function verifyClaimWorktreeRootIdentity(
  identity: ClaimWorktreeRootIdentity,
  options: { lstat?: PortfolioRootLstat } = {},
): boolean {
  const lstat = options.lstat ?? portfolioRootLstat
  const probe = safeRootLstat(lstat, identity.path)
  if (probe.kind !== 'present') return false
  const stat = probe.stat
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false
  if (identity.dev !== null && identity.ino !== null) {
    if (stat.dev !== identity.dev || stat.ino !== identity.ino) return false
  }
  try {
    return sameCanonicalPath(realpathSync.native(identity.path), identity.path)
  } catch {
    return false
  }
}

function verifySessionParent(stateDir: string, expectedStateDir: string, before: Stats): boolean {
  try {
    verifyStateDirectory(stateDir, expectedStateDir, before)
    return true
  } catch {
    return false
  }
}

/**
 * Read a verified claim worktree's `.anvil/session.json` without following links.
 *
 * Only call this after {@link verifyClaimWorktreeMembership} succeeds, with its
 * `rootIdentity`. The root is rechecked before and after the read, the parent directory and
 * the file are both checked by `lstat`, then the file is opened with
 * `O_NOFOLLOW`/`O_NONBLOCK`, its descriptor is checked with `fstat`, and both identities are
 * rechecked after the read. A missing file is a stable absent result; every unsafe path,
 * non-regular file, read failure, changed root or invalid shape is unavailable, never absent.
 */
export function readAgentSessionForPortfolio(
  verifiedWorktreeRoot: string | ClaimWorktreeRootIdentity,
  options: { lstat?: PortfolioLstat; rootLstat?: PortfolioRootLstat } = {},
): AgentSessionReadResult {
  const unavailable = () => sessionUnavailable('session metadata could not be read')
  const parentUnavailable = () => sessionUnavailable('session metadata parent is not a real directory')
  const rootChanged = () => sessionUnavailable('session metadata root changed while it was being read')
  const lstat = options.lstat ?? portfolioLstat
  const rootLstat = options.rootLstat ?? portfolioRootLstat

  const identity =
    typeof verifiedWorktreeRoot === 'string'
      ? captureClaimWorktreeRootIdentity(verifiedWorktreeRoot, { lstat: rootLstat })
      : verifiedWorktreeRoot
  if (identity === null) return unavailable()
  if (!verifyClaimWorktreeRootIdentity(identity, { lstat: rootLstat })) return rootChanged()
  const root = identity.path

  const stateDir = join(root, '.anvil')
  const expectedStateDir = join(root, '.anvil')
  const dir = safeLstat(lstat, stateDir)
  if (dir.kind === 'error') return unavailable()
  if (dir.kind === 'missing') {
    // A missing parent is a verified absence only if it is still absent at the second
    // check. Anything that appeared in between is a path swap, not a missing session.
    const again = safeLstat(lstat, stateDir)
    if (again.kind === 'error') return unavailable()
    if (again.kind !== 'missing') return parentUnavailable()
    if (!verifyClaimWorktreeRootIdentity(identity, { lstat: rootLstat })) return rootChanged()
    return sessionAbsent()
  }
  const dirStat = dir.stat
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return parentUnavailable()
  if (!verifySessionParent(stateDir, expectedStateDir, dirStat)) return parentUnavailable()

  const path = join(root, AGENT_SESSION_FILE)
  const file = safeLstat(lstat, path)
  if (file.kind === 'error') return unavailable()
  if (file.kind === 'missing') {
    if (!verifySessionParent(stateDir, expectedStateDir, dirStat)) return parentUnavailable()
    const again = safeLstat(lstat, path)
    if (again.kind === 'error') return unavailable()
    if (again.kind !== 'missing') return unavailable()
    if (!verifyClaimWorktreeRootIdentity(identity, { lstat: rootLstat })) return rootChanged()
    return sessionAbsent()
  }
  const stat = file.stat
  if (stat.isSymbolicLink()) return sessionUnavailable('session metadata is a link')
  if (!stat.isFile()) return sessionUnavailable('session metadata is not a regular file')

  let text: string
  let fd: number | undefined
  let opened: Stats | undefined
  try {
    fd = openSync(path, claimRegistryOpenFlags())
    opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return unavailable()
    text = readFileSync(fd, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') return sessionUnavailable('session metadata is a link')
    return unavailable()
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The verdict is already determined by the read above; a close failure cannot make
        // an unsafe session safe or a missing one present.
      }
    }
  }

  if (!verifySessionParent(stateDir, expectedStateDir, dirStat)) return parentUnavailable()
  if (opened === undefined) return unavailable()
  const after = safeLstat(lstat, path)
  if (
    after.kind !== 'present' ||
    after.stat.isSymbolicLink() ||
    !after.stat.isFile() ||
    after.stat.dev !== opened.dev ||
    after.stat.ino !== opened.ino
  ) {
    return unavailable()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return sessionUnavailable('session metadata is invalid')
  }
  if (!isRecord(parsed)) return sessionUnavailable('session metadata is invalid')
  const record = parsed as { sessionId?: unknown; recordedAt?: unknown }
  if (typeof record.sessionId !== 'string' || record.sessionId.trim() === '') {
    return sessionUnavailable('session metadata is invalid')
  }
  if (!verifyClaimWorktreeRootIdentity(identity, { lstat: rootLstat })) return rootChanged()
  return {
    status: 'present',
    session: {
      sessionId: record.sessionId,
      ...(typeof record.recordedAt === 'string' ? { recordedAt: record.recordedAt } : {}),
    },
    reason: null,
  }
}

/**
 * The largest PID anvil accepts. Linux's pid_max can be raised to 2^22, macOS and Windows
 * stay well below this, and the JSON/process APIs this value feeds are 32-bit signed. Any
 * larger value is malformed rather than a very large process.
 */
export const MAX_AGENT_PID = 2_147_483_647

function validAgentPid(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && value <= MAX_AGENT_PID ? value : null
  }
  // The legacy field is a string, but only a complete decimal is a PID; `parseInt` used to
  // accept `123abc` as 123, which turns a malformed registry into a probe of an unrelated
  // process.
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_AGENT_PID ? parsed : null
  }
  return null
}

/**
 * The pid of a claim's agent, whether it was recorded as a pid or as the legacy string.
 *
 * Two field names for one value, because the registry is written on disk and read back by
 * versions that disagree about the name. Only a positive integer in the supported range is a
 * PID; anything else is unknown, never a numeric prefix or a fractional value.
 */
export function claimAgentPid(claim: Claim): number | null {
  const agent = claim.agent
  if (agent === undefined) return null
  const current = validAgentPid(agent.pid)
  if (current !== null) return current
  return validAgentPid(agent.sessionId)
}

/**
 * What the registry records about a claim's agent PID.
 *
 * `malformed` is not the same as `absent`: a field exists but is not a usable PID, so
 * refusing is the only safe answer. Treating it as absent would let a dispatch start a
 * second agent beside one whose identity cannot be read.
 */
export type ClaimAgentPidState = 'absent' | 'valid' | 'malformed'

export function claimAgentPidState(claim: Claim): ClaimAgentPidState {
  const agent = claim.agent
  if (agent === undefined || (agent.pid === undefined && agent.sessionId === undefined)) return 'absent'
  return claimAgentPid(claim) === null ? 'malformed' : 'valid'
}

/** True while a launch is reserved but its PID is not durably recorded. */
export function claimLaunchPending(claim: Claim): boolean {
  return claim.agent?.launchPending === true
}

/**
 * Default worktree root.
 *
 * Deliberately *outside* the repository, in a short sibling directory. Nesting worktrees
 * inside the repo puts them on the same filesystem path budget that Windows caps, and
 * makes every recursive tool (search, lint, status) walk them.
 */
export function defaultWorktreeRoot(repoRoot: string, configured: string | null): string {
  if (configured !== null && configured !== '') return resolve(configured)
  const parent = dirname(repoRoot)
  const name = basename(repoRoot)
  return join(parent, `${name}-worktrees`)
}

export interface ClaimOptions {
  repoRoot: string
  ticket: Ticket
  /** Branch prefix; defaults to `feat`. */
  prefix?: string
  /** Override the base branch. */
  base?: string
  /** Configured worktree root, or null for the default. */
  worktreeRoot?: string | null
  /** Directory holding local tickets, for the default provider. */
  ticketsDir?: string
  /** Fetch before branching, serialized by a lock. */
  fetch?: boolean
  runner?: string
  /** Environment for the version probe; tests point PATHEXT/PATH at a stub runner. */
  env?: NodeJS.ProcessEnv
  /**
   * Optional aids for the ticket's context bundle, as a function of the worktree that was
   * created.
   *
   * A callback, not a list: the resources depend on the tree the work is done in, and the
   * caller's checkout may be a different branch than the claim's base. The worktree path is
   * only known here, after `git worktree add` has checked the base ref out, so the ranking is
   * handed the path it must read. This package does not load playbooks itself -- the CLI does,
   * inside the callback.
   */
  recommend?: (worktreePath: string) => readonly RecommendedResource[]
  /** Owner-declared commands, so the ticket bundle shows the same plan the runners use. */
  declared?: readonly DeclaredCommand[]
  /** Injected git runner for the base-worktree status probe; tests use it to force a failure. */
  statusRunner?: GitRunner
}

export interface ClaimResult {
  claim: Claim
  /** Preflight findings, including the passes, so the user can see what was checked. */
  checks: PreflightCheck[]
  /** Environment notes worth knowing, e.g. submodules need init. */
  notes: string[]
  /** True when the worktree has no upstream yet. */
  needsUpstream: boolean
  /** Instruction-like lines found in the ticket text, reported not removed. */
  injection: InjectionFinding[]
  /** Whether the worktree's pre-push guard was installed. */
  pushGuard: PushGuardResult
}

export async function claimTicket(options: ClaimOptions): Promise<ClaimResult> {
  const { repoRoot, ticket } = options
  const branch = branchNameFor(ticket.ref, ticket.title, options.prefix)

  // 1. Base ref resolution, so a claim forks from the remote rather than a stale local.
  const preferred = options.base ?? ticket.baseBranch ?? null
  const base = await resolveBaseRef(repoRoot, preferred)

  // 2. Refuse a colliding branch *before* touching anything.
  if (await branchExists(repoRoot, branch)) {
    throw new AnvilError(ErrorCode.Usage, `Branch "${branch}" already exists`, {
      hint:
        'A colliding branch is almost always a duplicate or a stale claim, so anvil refuses rather than renaming it. ' +
        'Release the old claim, or pass --prefix to use a different branch.',
      details: { branch },
    })
  }

  // 3. Worktree path, kept short, with a per-claim subdirectory.
  const root = defaultWorktreeRoot(repoRoot, options.worktreeRoot ?? null)
  const safeKey = ticket.ref.key.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
  const worktreePath = join(root, safeKey)

  // 4. Preflight, before any mutation. A failed base-status probe is unknown, never clean.
  const baseStatus = await worktreeStatus(repoRoot, options.statusRunner)
  const pre = preflightClaim({
    root: repoRoot,
    targetPath: worktreePath,
    branch,
    baseDirty: baseStatus.statusReadOk ? baseStatus.dirty : null,
    baseStatusError: baseStatus.statusReadError,
  })
  if (!pre.ok) {
    const blocking = pre.checks.filter((c) => !c.ok && c.level === 'block')
    const err = new AnvilError(
      ErrorCode.PreflightFailed,
      `Refusing to claim ${ticket.ref.key}: ${blocking.map((c) => c.detail).join('; ')}`,
      {
        hint: blocking
          .map((c) => c.hint)
          .filter(Boolean)
          .join(' '),
        details: { checks: pre.checks },
      },
    )
    throw err
  }

  // 5. Create. `git worktree add -b` is a single atomic step: a half-created worktree
  //    with no branch is a mess to clean up by hand.
  const added = await addWorktree({
    cwd: repoRoot,
    path: worktreePath,
    branch,
    baseRef: base.ref,
  })
  if (added.exitCode !== 0) {
    throw new AnvilError(
      ErrorCode.PreflightFailed,
      `git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`,
      {
        hint: 'Check that the base ref exists and the target directory is writable.',
      },
    )
  }

  // 6. From here the worktree exists. Everything between creating it and recording it is
  //    one recoverable unit: a failure must not leave an unregistered worktree and branch
  //    stranded. Nothing after `writeClaims` can fail, so it is deliberately last.
  try {
    // Make the worktree warm: ticket context, AGENTS overlay, and an exclusion so
    // company-internal ticket text stays out of git.
    const profile = buildProfile(worktreePath, {
      root: worktreePath,
      host: null,
      remote: null,
      defaultBranch: null,
    }).profile

    // The recommendation is computed from the worktree that was just created, not the
    // caller's checkout: a claim forks from a base ref that may be a different stack.
    const resources = options.recommend === undefined ? undefined : options.recommend(worktreePath)
    const context = renderContextBundle({
      ticket,
      profile,
      branch,
      ...(resources === undefined ? {} : { resources }),
      ...(options.declared === undefined ? {} : { declared: options.declared }),
    })
    const overlay = renderAgentsOverlay({ ticket, profile })
    // Validate both outputs before the first write: a real parent does not make linked
    // leaf files safe. The hook installer checks its own complete output batch too.
    const contextPath = checkedStatePath(worktreePath, [basename(context.path)])
    const overlayPath = checkedStatePath(worktreePath, [basename(overlay.path)])
    checkedStatePath(worktreePath, ['hooks'], true)
    createStateDirectory(worktreePath)
    writeFileSync(contextPath, context.content, 'utf8')
    writeFileSync(overlayPath, overlay.content, 'utf8')
    const _excluded = await excludeAnvilState(repoRoot)

    // Enforce "agents commit, humans ship" in git rather than in the prompt. A failure
    // here is reported, not fatal: a claim on an old git is still a useful worktree.
    const pushGuard = await installPushGuard({ worktreePath, key: ticket.ref.key })

    const worktrees = await listWorktrees(repoRoot)
    const entry = worktrees.find((w) => w.branch === branch)

    // The path says which binary; the version says what produced the work. Only opencode is
    // probed, because that is the runner whose version the claim is later trying to reproduce;
    // probing arbitrary user commands on every claim would be a surprise side effect.
    const resolvedVersion =
      options.runner !== undefined &&
      basename(options.runner)
        .replace(/\.(?:cmd|bat|exe)$/i, '')
        .toLowerCase() === 'opencode'
        ? await probeCommandVersion(options.runner, {
            cwd: repoRoot,
            ...(options.env === undefined ? {} : { env: options.env }),
          })
        : null

    const claim: Claim = {
      key: ticket.ref.key,
      ticket: ticket.ref,
      branch,
      baseBranch: preferred ?? base.resolved.replace(/^origin\//, ''),
      baseRef: base.ref,
      worktreePath,
      worktreeId: entry?.id ?? null,
      state: 'active',
      createdAt: new Date().toISOString(),
      ...(options.runner === undefined
        ? {}
        : { agent: { runner: options.runner, ...(resolvedVersion === null ? {} : { version: resolvedVersion }) } }),
    }

    // Read state that cannot mutate anything before the registry is written. If either
    // probe fails, the cleanup below sees a claim that was never registered.
    const notes = await environmentNotes(repoRoot)
    const needsUpstream = !(await hasUpstream(worktreePath, branch))

    // The registry update is the last fallible step, and it runs under the repository
    // claims lock so a concurrent claim in another process cannot overwrite this one.
    await updateClaims(repoRoot, (registry) => {
      // A different branch prefix or worktree root can produce a new worktree for a key
      // that is already active. Replacing it would silently invalidate the claim an Office
      // dispatch (or a running agent) is using, so an active incarnation is never replaced.
      const existing = registry.claims.find((c) => c.key === claim.key && c.state === 'active')
      if (existing !== undefined) {
        throw new AnvilError(
          ErrorCode.PreflightFailed,
          `Refusing to claim ${claim.key}: an active claim already exists for it`,
          {
            hint: 'Release the existing claim first, or use a different ticket key.',
            details: { key: claim.key, existingWorktree: existing.worktreePath, existingBranch: existing.branch },
          },
        )
      }
      registry.claims = [...registry.claims.filter((c) => c.key !== claim.key), claim]
    })

    return {
      claim,
      checks: pre.checks,
      notes,
      needsUpstream,
      injection: context.injection,
      pushGuard,
    }
  } catch (err) {
    const cleanupError = await rollbackClaimCreation(repoRoot, worktreePath, branch)
    const detail = err instanceof Error ? err.message : String(err)
    if (cleanupError !== null) {
      throw new AnvilError(
        ErrorCode.Internal,
        `Claim setup failed and cleanup was incomplete: ${detail}. ${cleanupError}`,
        {
          hint: `Inspect ${worktreePath} and branch "${branch}" before retrying; remove them manually if they are still present.`,
          cause: err,
          details: { worktreePath, branch, cleanedUp: false },
        },
      )
    }
    throw new AnvilError(
      err instanceof AnvilError ? err.code : ErrorCode.Internal,
      `Claim setup failed; the worktree and branch were removed: ${detail}`,
      {
        hint: 'Nothing was registered. Fix the reported problem and retry.',
        cause: err,
        details: { worktreePath, branch, cleanedUp: true },
      },
    )
  }
}

/**
 * Remove a worktree and branch created by a claim that failed before registration.
 *
 * Returns a description of what could not be cleaned up, or null when the rollback
 * completed. Forcing is safe here: this worktree was created moments ago and no user work
 * can be in it yet. The branch is deleted only after the worktree is gone, because git
 * refuses to delete a branch that a worktree still has checked out.
 */
async function rollbackClaimCreation(repoRoot: string, worktreePath: string, branch: string): Promise<string | null> {
  const removed = await removeWorktree(repoRoot, worktreePath, true)
  if (removed.exitCode !== 0) {
    return `git worktree remove failed: ${removed.stderr.trim() || removed.stdout.trim() || `exit ${removed.exitCode}`}`
  }
  const deleted = await deleteBranch(repoRoot, branch, true)
  if (deleted.exitCode !== 0) {
    return `git branch -D failed after the worktree was removed: ${deleted.stderr.trim() || deleted.stdout.trim() || `exit ${deleted.exitCode}`}`
  }
  return null
}

async function hasUpstream(cwd: string, branch: string): Promise<boolean> {
  // `<branch>@{upstream}` is the ref that *is* the upstream. `rev-parse --abbrev-ref
  // <branch>` just echoes the branch name back, and every anvil branch contains a `/`
  // (`feat/...`), so the old check reported true for every claim and `needsUpstream` was
  // always false.
  const res = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`], { cwd })
  return res.exitCode === 0 && res.stdout.trim() !== ''
}

/** Add an exclusion to the repository's shared `info/exclude`. Returns false if unavailable. */
export async function excludeAnvilState(repoRoot: string): Promise<boolean> {
  const res = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoRoot })
  if (res.exitCode !== 0) return false
  const infoDir = join(normalizeGitPath(res.stdout), 'info')
  const path = join(infoDir, 'exclude')
  try {
    mkdirSync(infoDir, { recursive: true })
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (existing.includes(EXCLUDE_ENTRY)) return true
    const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
    writeFileSync(path, `${prefix}${EXCLUDE_BLOCK}`, 'utf8')
    return true
  } catch {
    // Not fatal: the files are still written, they just show as untracked.
    return false
  }
}

const EXCLUDE_ENTRY = '.anvil/'

const EXCLUDE_BLOCK = `# anvil's own state. Ticket context is company-internal and regenerated
# by \`anvil issue pull\`, so it must never be committed or pushed.
.anvil/
`

export interface ReleaseOptions {
  repoRoot: string
  key: string
  /** Remove the worktree even when it has changes. */
  force?: boolean
  /** Also delete the branch. */
  deleteBranch?: boolean
  /**
   * The claim already resolved under external coordination (the dispatch release
   * guard). When provided, this exact incarnation is torn down instead of resolving the
   * key again, and the registry is rechecked against it before anything is removed.
   */
  claim?: Claim
  /**
   * Injected git operations, for failure tests. Production callers never pass this.
   *
   * A locked worktree already fails the real removal; overriding branch deletion is the
   * only way to exercise that boundary without a machine-wide permission change.
   */
  operations?: Partial<ReleaseOperations>
}

export interface ReleaseOperations {
  removeWorktree(repoRoot: string, path: string, force: boolean): Promise<RunResult>
  deleteBranch(repoRoot: string, branch: string, force: boolean): Promise<RunResult>
  writeRegistry(repoRoot: string, registry: ClaimRegistry): void
}

export interface ReleaseResult {
  claim: Claim
  worktreeRemoved: boolean
  branchDeleted: boolean
  /** Why the worktree was kept, when it was. */
  retainedBecause?: string
  /** Why the branch was kept, when deletion was requested and failed. */
  branchRetainedBecause?: string
}

/**
 * Tear a claim down.
 *
 * Refuses to remove a worktree holding uncommitted changes unless forced, and reports the
 * two "would lose work" conditions separately: uncommitted changes and unpushed commits.
 * A crew that reports "clean" while commits sit unpushed will lose them.
 *
 * Every mutation boundary has an explicit outcome: a refused removal leaves the registry
 * active, a failed branch deletion is reported without pretending the release failed, and
 * a failed registry write says which part already happened.
 */
export async function releaseClaim(options: ReleaseOptions): Promise<ReleaseResult> {
  // The claims lock spans the whole release, including the destructive Git steps. A
  // concurrent `updateClaims()` replacing this incarnation therefore either finishes
  // before the final identity check or waits until the removal and registry update are
  // done; it cannot slip between the check and the removal.
  return withClaimsLock(options.repoRoot, async () => releaseClaimLocked(options))
}

/** The identity fields that make a claim the incarnation a caller validated. */
export function sameClaimIncarnation(left: Claim, right: Claim): boolean {
  return (
    left.key === right.key &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    left.createdAt === right.createdAt &&
    left.worktreeId === right.worktreeId &&
    left.ticket.provider === right.ticket.provider &&
    left.ticket.id === right.ticket.id &&
    left.ticket.key === right.ticket.key
  )
}

async function releaseClaimLocked(options: ReleaseOptions): Promise<ReleaseResult> {
  const { repoRoot, key } = options
  const operations: ReleaseOperations = {
    removeWorktree,
    deleteBranch,
    writeRegistry: writeClaims,
    ...options.operations,
  }
  const registry = readClaims(repoRoot)
  const claim = options.claim ?? registry.claims.find((c) => c.key === key)
  if (claim === undefined) {
    throw new AnvilError(ErrorCode.Usage, `No claim for "${key}"`, {
      hint: 'Run `anvil status` to list active claims.',
    })
  }
  // The caller may have resolved this claim under coordination. Then the registry must
  // still name that exact incarnation: if it now names another one, the block check
  // described the other one, and nothing may be removed under the earlier identity.
  const assertStillValidated = (): void => {
    if (options.claim === undefined) return
    const current = readClaims(repoRoot).claims.find((c) => c.key === key)
    if (current !== undefined && sameClaimIncarnation(current, claim)) return
    throw new AnvilError(
      ErrorCode.PreflightFailed,
      `Refusing to release ${key}: the claim changed after it was validated`,
      {
        hint: 'Run `anvil status`, then retry the release for the claim it now lists.',
      },
    )
  }
  assertStillValidated()

  const exists = existsSync(claim.worktreePath)
  let status: WorktreeStatus | null = null
  if (exists) status = await worktreeStatus(claim.worktreePath)

  let unpushedCount = status?.unpushed ?? 0
  let unpushedUnknown = false
  if (status !== null && !status.hasUpstream && exists) {
    const ahead = await git(['rev-list', '--count', `${claim.baseRef}..HEAD`], { cwd: claim.worktreePath })
    if (ahead.exitCode === 0) {
      const n = Number.parseInt(ahead.stdout.trim(), 10)
      if (Number.isFinite(n)) unpushedCount = n
    } else {
      // Without an upstream there is no `@{upstream}..HEAD` to count, and the base ref can
      // itself be gone (a deleted remote branch). Refusing to remove is the safe answer:
      // `--force` is the explicit way to say the commits do not matter.
      unpushedUnknown = true
    }
  }

  const losing: string[] = []
  if (status !== null && !status.statusReadOk) {
    losing.push(`worktree status could not be read (${status.statusReadError ?? 'unknown error'})`)
  } else if (status?.dirty === true) {
    losing.push(`${status.changes.length} uncommitted change(s)`)
  }
  if (unpushedCount > 0) {
    losing.push(`${unpushedCount} unpushed commit(s)`)
  } else if (unpushedUnknown) {
    losing.push(`commits that could not be counted against ${claim.baseRef}`)
  }

  let worktreeRemoved = false
  let retainedBecause: string | undefined

  if (exists) {
    // The registry can be replaced between the dispatch guard's read and this removal;
    // recheck right before the destructive step rather than only at entry.
    assertStillValidated()
    if (losing.length > 0 && options.force !== true) {
      retainedBecause = `worktree has ${losing.join(' and ')}`
    } else {
      const removed = await operations.removeWorktree(repoRoot, claim.worktreePath, options.force === true)
      if (removed.exitCode === 0) {
        worktreeRemoved = true
      } else if (options.force === true) {
        // `git worktree remove --force` still refuses locked worktrees.
        throw new AnvilError(
          ErrorCode.PreflightFailed,
          `git worktree remove failed: ${removed.stderr.trim() || removed.stdout.trim() || `exit ${removed.exitCode}`}`,
          {
            hint: 'The worktree may be locked. Run `git worktree unlock <path>` and retry.',
            details: { worktreePath: claim.worktreePath },
          },
        )
      } else {
        retainedBecause = `git refused to remove it: ${removed.stderr.trim() || removed.stdout.trim() || `exit ${removed.exitCode}`}`
      }
    }
  } else {
    worktreeRemoved = true
  }

  let branchDeleted = false
  let branchRetainedBecause: string | undefined
  if (options.deleteBranch === true && worktreeRemoved) {
    const res = await operations.deleteBranch(repoRoot, claim.branch, true)
    branchDeleted = res.exitCode === 0
    if (!branchDeleted) {
      branchRetainedBecause = res.stderr.trim() || res.stdout.trim() || `git branch -D exited ${res.exitCode}`
    }
  }

  claim.state = worktreeRemoved ? 'released' : 'active'
  try {
    // The claims lock is already held for the whole release, so this read-modify-write
    // cannot be interleaved with another registry mutation.
    const current = readClaims(repoRoot)
    current.claims = current.claims.map((c) => (sameClaimIncarnation(c, claim) ? { ...c, state: claim.state } : c))
    operations.writeRegistry(repoRoot, current)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new AnvilError(
      ErrorCode.Internal,
      worktreeRemoved
        ? `Released ${key} but could not update the claim registry: ${detail}. The worktree was removed and the registry still lists the claim.`
        : `Could not update the claim registry for ${key}: ${detail}. The worktree was left in place.`,
      {
        hint: worktreeRemoved
          ? 'Run `anvil status --orphans` to find the stale entry, or repair .anvil/claims.json before retrying.'
          : 'Check that .anvil is writable, then retry.',
        cause: err,
        details: { worktreePath: claim.worktreePath, worktreeRemoved, branchDeleted },
      },
    )
  }

  return {
    claim,
    worktreeRemoved,
    branchDeleted,
    ...(retainedBecause === undefined ? {} : { retainedBecause }),
    ...(branchRetainedBecause === undefined ? {} : { branchRetainedBecause }),
  }
}

// ---------------------------------------------------------------------------
// Claim membership
// ---------------------------------------------------------------------------

export type ClaimMembershipStatus = 'verified' | 'unavailable'

export interface ClaimMembershipResult {
  status: ClaimMembershipStatus
  /** The canonical registered worktree root, or null when membership is unavailable. */
  canonicalWorktreePath: string | null
  /** The identity pinned at verification; null when membership is unavailable. */
  rootIdentity: ClaimWorktreeRootIdentity | null
  reason: string | null
}

const CLAIM_ROOT_CHANGED_REASON = 'claim worktree root changed while it was being read'

/** Read a single path/ref from Git output, removing exactly one final newline. */
function singleLine(stdout: string): string | null {
  if (!stdout.endsWith('\n')) return null
  const value = stdout.slice(0, -1)
  return value === '' || /[\r\n]/.test(value) ? null : value
}

/**
 * Verify that a claim's recorded path is the registered worktree of the validated slot,
 * on the claim's branch, before any status or session read is allowed.
 *
 * The worktree list is read from the slot root, not from the candidate, so a subdirectory,
 * an unrelated checkout or a path reused by another repository cannot redirect metadata
 * resolution into itself. A missing or ambiguous match fails closed without probing the
 * candidate at all.
 */
export interface ClaimMembershipOptions {
  env?: NodeJS.ProcessEnv
  run?: GitRunner
  /** Test seam for filesystem failures; production uses `lstatSync`. */
  lstat?: PortfolioLstat
  /** Test seam for the canonical root identity probe; production uses bigint `lstatSync`. */
  rootLstat?: PortfolioRootLstat
}

export async function verifyClaimWorktreeMembership(
  slotRoot: string,
  claim: Pick<Claim, 'branch' | 'worktreePath'>,
  options: ClaimMembershipOptions = {},
): Promise<ClaimMembershipResult> {
  const unavailable = (reason: string): ClaimMembershipResult => ({
    status: 'unavailable',
    canonicalWorktreePath: null,
    rootIdentity: null,
    reason,
  })
  const cannotVerify = (): ClaimMembershipResult => unavailable('claim worktree membership could not be verified')
  const rootChanged = (): ClaimMembershipResult => unavailable(CLAIM_ROOT_CHANGED_REASON)
  const run = options.run ?? git
  const env = readOnlyGitEnv(options.env ?? process.env)
  const lstat = options.lstat ?? portfolioLstat
  const rootLstat = options.rootLstat ?? portfolioRootLstat

  let canonicalSlot: string
  try {
    canonicalSlot = realpathSync.native(slotRoot)
  } catch {
    return cannotVerify()
  }
  const slotStat = safeLstat(lstat, canonicalSlot)
  if (slotStat.kind !== 'present' || slotStat.stat.isSymbolicLink() || !slotStat.stat.isDirectory()) {
    return cannotVerify()
  }

  let canonicalClaim: string
  try {
    canonicalClaim = realpathSync.native(claim.worktreePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return unavailable(
      code === 'ENOENT' || code === 'ENOTDIR'
        ? 'claim worktree is not present'
        : 'claim worktree membership could not be verified',
    )
  }
  const claimStat = safeLstat(lstat, canonicalClaim)
  if (claimStat.kind === 'error') return cannotVerify()
  if (claimStat.kind === 'missing' || claimStat.stat.isSymbolicLink() || !claimStat.stat.isDirectory()) {
    return unavailable('claim worktree is not present')
  }

  const rootIdentity = captureClaimWorktreeRootIdentity(canonicalClaim, { lstat: rootLstat })
  if (rootIdentity === null) return cannotVerify()

  let entries: Awaited<ReturnType<typeof listWorktreesPorcelainZ>>
  try {
    entries = await listWorktreesPorcelainZ(canonicalSlot, { env, run })
  } catch {
    return cannotVerify()
  }
  const matches: Array<{ index: number; branchRef: string | null; prunable: boolean }> = []
  for (const [index, entry] of entries.entries()) {
    let listed: string
    try {
      listed = realpathSync.native(entry.path)
    } catch {
      // A registered path that no longer exists cannot establish membership.
      continue
    }
    if (sameCanonicalPath(listed, canonicalClaim)) {
      matches.push({ index, branchRef: entry.branchRef, prunable: entry.prunable })
    }
  }
  if (matches.length === 0) {
    return unavailable('claim worktree is not a registered worktree of the slot repository')
  }
  if (matches.length !== 1) return cannotVerify()
  const match = matches[0] as { index: number; branchRef: string | null; prunable: boolean }
  // `git worktree list` names the main worktree first. The slot root itself is not a claim
  // worktree, even if a registry entry points at it.
  if (match.index === 0) {
    return unavailable('claim worktree is not a registered worktree of the slot repository')
  }
  // A prunable registration means the directory Git recorded is gone. If something else
  // now occupies that path, it is not the claim's worktree, and Git must not be run there
  // to find out.
  if (match.prunable) return unavailable('claim worktree is not present')

  const expectedRef = `refs/heads/${claim.branch}`
  if (match.branchRef !== expectedRef) return unavailable('claim branch is not checked out')

  // Pin the identity again now that the canonical claim path has matched a registered entry.
  // A directory that replaced the claim root during the listing is a change, not the claim's
  // worktree, so no Git command may run from that path.
  const matchedIdentity = captureClaimWorktreeRootIdentity(canonicalClaim, { lstat: rootLstat })
  if (matchedIdentity === null) return rootChanged()
  if (
    !sameCanonicalPath(matchedIdentity.path, rootIdentity.path) ||
    matchedIdentity.dev !== rootIdentity.dev ||
    matchedIdentity.ino !== rootIdentity.ino
  ) {
    return rootChanged()
  }

  // `--no-lazy-fetch` is Git 2.45+; on an older Git it is kept only for a promisor
  // repository, where failing closed beats an implicit fetch. The decision is made for
  // each directory a probe runs in: a linked worktree can carry worktree-specific
  // configuration and conditional includes, so the slot root's answer is not the
  // candidate's. A configuration probe reads no objects, but it does run Git in the
  // directory, so the candidate's is bracketed by the pinned identity like every other
  // probe there.
  let identityChanged = false
  const guardFor = async (cwd: string): Promise<string> => {
    const candidate = sameCanonicalPath(cwd, canonicalClaim)
    if (candidate && !verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: rootLstat })) {
      identityChanged = true
      return ''
    }
    const lazyGuard = await noLazyFetchArgs({ cwd, env, run })
    if (candidate && !verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: rootLstat })) {
      identityChanged = true
    }
    return lazyGuard[0] ?? ''
  }
  const candidateGuard = await guardFor(canonicalClaim)
  if (identityChanged) return rootChanged()
  const slotGuard = await guardFor(canonicalSlot)
  const read = async (cwd: string, args: string[]): Promise<string | null> => {
    const lazyGuard = sameCanonicalPath(cwd, canonicalClaim) ? candidateGuard : slotGuard
    let result: RunResult
    try {
      result = await run(
        [
          '--no-pager',
          '--no-optional-locks',
          ...(lazyGuard === '' ? [] : [lazyGuard]),
          '-c',
          'core.fsmonitor=false',
          ...args,
        ],
        { cwd, env },
      )
    } catch {
      return null
    }
    return result.exitCode === 0 && result.stderr.trim() === '' ? result.stdout : null
  }
  // Every probe whose cwd is the candidate is bracketed by the pinned identity. If the root
  // changes before or after a probe, that probe's output is untrusted and no later probe runs.
  const readCandidate = async (args: string[]): Promise<string | null> => {
    if (!verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: rootLstat })) {
      identityChanged = true
      return null
    }
    const raw = await read(canonicalClaim, args)
    if (!verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: rootLstat })) {
      identityChanged = true
      return null
    }
    return raw
  }
  const canonicalReportedPath = (raw: string): string | null => {
    const value = singleLine(raw)
    if (value === null || !isAbsolute(value)) return null
    try {
      return realpathSync.native(value)
    } catch {
      return null
    }
  }

  const topRaw = await readCandidate(['rev-parse', '--show-toplevel'])
  if (identityChanged) return rootChanged()
  const topLevel = topRaw === null ? null : canonicalReportedPath(topRaw)
  if (topLevel === null) return cannotVerify()
  if (!sameCanonicalPath(topLevel, canonicalClaim)) {
    return unavailable('claim worktree is not the Git top-level root')
  }

  const candidateCommonRaw = await readCandidate(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (identityChanged) return rootChanged()
  const slotCommonRaw = await read(canonicalSlot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const candidateCommon = candidateCommonRaw === null ? null : canonicalReportedPath(candidateCommonRaw)
  const slotCommon = slotCommonRaw === null ? null : canonicalReportedPath(slotCommonRaw)
  if (candidateCommon === null || slotCommon === null) return cannotVerify()
  if (!sameCanonicalPath(candidateCommon, slotCommon)) {
    return unavailable('claim worktree belongs to a different Git repository')
  }

  const symbolicRaw = await readCandidate(['symbolic-ref', '--quiet', 'HEAD'])
  if (identityChanged) return rootChanged()
  const symbolic = symbolicRaw === null ? null : singleLine(symbolicRaw)
  if (symbolic === null || symbolic !== expectedRef) {
    return unavailable('claim branch is not checked out')
  }
  if (!verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: rootLstat })) return rootChanged()

  return {
    status: 'verified',
    canonicalWorktreePath: canonicalClaim,
    rootIdentity,
    reason: null,
  }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export type StatusProbe = 'ok' | 'unavailable'

export interface ClaimStatus {
  claim: Claim
  /** The worktree directory still exists. */
  present: boolean
  /** Uncommitted changes, counted; null when the worktree is absent or its probe failed. */
  uncommitted: number | null
  /** Whether the uncommitted count could be sampled. */
  statusProbe: StatusProbe
  /** True only when the status probe completed and its output was trusted. */
  statusReadOk: boolean
  /** Why the status probe was refused or failed, or null when it succeeded. */
  statusReason: string | null
  /** Commits not on an upstream. */
  unpushed: number | null
  hasUpstream: boolean
  lastCommitAgeSeconds: number | null
  lastCommitSubject: string | null
  /** True when the worktree is gone but the claim is still active. */
  orphaned: boolean
  /** True when the worktree's branch no longer matches the claim. */
  branchMismatch: boolean
  /** Portfolio only: whether the claim path is the registered worktree on its branch. */
  worktreeMembership?: ClaimMembershipStatus
  /** Portfolio only: why membership is unavailable, or null when it is verified. */
  worktreeMembershipReason?: string | null
  /** Portfolio only: the canonical root used for status/session reads after verification. */
  canonicalWorktreePath?: string | null
  /** Portfolio only: the root identity pinned by membership for later reads. */
  worktreeRootIdentity?: ClaimWorktreeRootIdentity | null
}

/** Live status for every claim, reconciled against what git actually reports. */
export async function claimStatuses(
  repoRoot: string,
  options: WorktreeStatusOptions & {
    statusRunner?: GitRunner
    membershipRunner?: GitRunner
    /** Test seam for membership's filesystem probes. */
    membershipLstat?: PortfolioLstat
    /** Test seam for the membership root identity, before and after status/session reads. */
    membershipRootLstat?: PortfolioRootLstat
  } = {},
): Promise<ClaimStatus[]> {
  const registry = readClaims(repoRoot)
  const out: ClaimStatus[] = []
  const portfolioRead = options.portfolioRead === true
  const statusRunner = options.statusRunner ?? git
  const membershipRunner = options.membershipRunner ?? git
  const membershipRootLstat = options.membershipRootLstat ?? portfolioRootLstat
  const membershipUnavailable = (claim: Claim, present: boolean, reason: string): ClaimStatus => ({
    claim,
    present,
    uncommitted: null,
    statusProbe: 'unavailable',
    statusReadOk: false,
    statusReason: reason,
    unpushed: null,
    hasUpstream: false,
    lastCommitAgeSeconds: null,
    lastCommitSubject: null,
    orphaned: !present && claim.state === 'active',
    branchMismatch: false,
    worktreeMembership: 'unavailable',
    worktreeMembershipReason: reason,
    canonicalWorktreePath: null,
    worktreeRootIdentity: null,
  })

  for (const claim of registry.claims) {
    const present = existsSync(claim.worktreePath)

    if (portfolioRead) {
      // Membership is verified against the slot's registered worktrees before any status
      // probe or session read. The registry path itself is never trusted for metadata reads.
      const membership = await verifyClaimWorktreeMembership(repoRoot, claim, {
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.membershipLstat === undefined ? {} : { lstat: options.membershipLstat }),
        ...(options.membershipRootLstat === undefined ? {} : { rootLstat: options.membershipRootLstat }),
        run: membershipRunner,
      })
      if (
        membership.status !== 'verified' ||
        membership.canonicalWorktreePath === null ||
        membership.rootIdentity === null
      ) {
        const reason = membership.reason ?? 'claim worktree membership could not be verified'
        out.push(membershipUnavailable(claim, present, reason))
        continue
      }

      const canonicalPath = membership.canonicalWorktreePath
      const rootIdentity = membership.rootIdentity
      // Membership pinned a directory identity. worktreeStatus runs several Git commands, so a
      // check only around the whole call would let a replaced root answer the commands in
      // between. Bracket every invocation instead: the first change stops the next command and
      // makes the whole claim unavailable rather than trusting a status from the new occupant.
      if (!verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: membershipRootLstat })) {
        out.push(membershipUnavailable(claim, present, CLAIM_ROOT_CHANGED_REASON))
        continue
      }
      const rootChangedError = new Error(CLAIM_ROOT_CHANGED_REASON)
      let statusRootChanged = false
      const guardedStatusRunner: GitRunner = async (args, runOptions) => {
        if (statusRootChanged) throw rootChangedError
        if (!verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: membershipRootLstat })) {
          statusRootChanged = true
          throw rootChangedError
        }
        let result: RunResult
        try {
          result = await statusRunner(args, runOptions)
        } catch (err) {
          if (!verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: membershipRootLstat })) {
            statusRootChanged = true
          }
          throw err
        }
        if (!verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: membershipRootLstat })) {
          statusRootChanged = true
          throw rootChangedError
        }
        return result
      }
      const status = await worktreeStatus(canonicalPath, guardedStatusRunner, {
        portfolioRead: true,
        ...(options.env === undefined ? {} : { env: options.env }),
      })
      if (statusRootChanged || !verifyClaimWorktreeRootIdentity(rootIdentity, { lstat: membershipRootLstat })) {
        out.push(membershipUnavailable(claim, present, CLAIM_ROOT_CHANGED_REASON))
        continue
      }
      out.push({
        claim,
        present: true,
        uncommitted: status.statusReadOk ? status.changes.length : null,
        statusProbe: status.statusReadOk ? 'ok' : 'unavailable',
        statusReadOk: status.statusReadOk,
        statusReason: status.statusReadError,
        unpushed: status.unpushed,
        hasUpstream: status.hasUpstream,
        lastCommitAgeSeconds: status.lastCommitAgeSeconds,
        lastCommitSubject: status.lastCommitSubject,
        orphaned: false,
        // Membership already proved the branch. A second branch probe is neither needed nor
        // allowed to turn a valid status into a mismatch.
        branchMismatch: false,
        worktreeMembership: 'verified',
        worktreeMembershipReason: null,
        canonicalWorktreePath: canonicalPath,
        worktreeRootIdentity: rootIdentity,
      })
      continue
    }

    if (!present) {
      out.push({
        claim,
        present: false,
        uncommitted: null,
        statusProbe: 'unavailable',
        statusReadOk: false,
        statusReason: 'worktree is not present',
        unpushed: null,
        hasUpstream: false,
        lastCommitAgeSeconds: null,
        lastCommitSubject: null,
        orphaned: claim.state === 'active',
        branchMismatch: false,
      })
      continue
    }

    const status = await worktreeStatus(claim.worktreePath, statusRunner, {
      ...(options.env === undefined ? {} : { env: options.env }),
    })
    const branch = await currentBranch(claim.worktreePath)
    out.push({
      claim,
      present: true,
      uncommitted: status.statusReadOk ? status.changes.length : null,
      statusProbe: status.statusReadOk ? 'ok' : 'unavailable',
      statusReadOk: status.statusReadOk,
      statusReason: status.statusReadError,
      unpushed: status.unpushed,
      hasUpstream: status.hasUpstream,
      lastCommitAgeSeconds: status.lastCommitAgeSeconds,
      lastCommitSubject: status.lastCommitSubject,
      orphaned: false,
      branchMismatch: branch !== null && branch !== claim.branch,
    })
  }

  return out
}

/**
 * Worktrees that git knows about but no claim references.
 *
 * An orphaned worktree is invisible work: someone created it, or a claim was released
 * with a corrupt registry. Reporting them is the difference between tidying up and
 * eventually deleting someone's afternoon.
 */
export async function findOrphanWorktrees(repoRoot: string): Promise<string[]> {
  const registry = readClaims(repoRoot)
  const known = new Set(registry.claims.map((c) => c.worktreePath.toLowerCase()))
  const worktrees = await listWorktrees(repoRoot)
  return worktrees.filter((w) => !w.isMain && !known.has(w.path.toLowerCase())).map((w) => w.path)
}
