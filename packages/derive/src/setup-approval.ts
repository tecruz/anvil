/**
 * Approval grants.
 *
 * An approval grant is the authority to apply one already-reviewed `local-skill/v1`
 * execution plan, exactly once. It is deliberately separate from the plan: a plan digest is
 * a change detector, not approval, and a grant is stored outside the repository because a
 * repository anvil does not own must not be able to mint its own authority.
 *
 * This slice issues, inspects, reserves and revokes grants. It does not apply them: there is
 * no writer, journal or verifier here, and nothing in this module mutates the repository.
 *
 * Authority model: the protected user-owned store is the authority, not the digest. A store
 * that another user can write, that lives inside the repository it approves, or that a
 * symlink can redirect is not authority, so every read and write checks the store's
 * ownership, permissions and containment, and reads never follow links. The terminal states
 * (revoked, consumed) are decided by a single no-replace record, so two transitions cannot
 * both win. This does not defend against another process running as the same user.
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { AnvilError, ErrorCode } from '@anvil/core'
import { canonicalJson, digestJson } from './canonical.ts'
import type { SetupRepositoryState } from './setup.ts'
import { findSetupAdapterById, findSetupAdapterForPlan } from './setup-adapter-queries.ts'
import {
  buildSetupExecutionPlan,
  isSafeSetupExecutionPath,
  LOCAL_SKILL_ADAPTER,
  MAX_SKILL_NAME_LENGTH,
  MAX_SOURCE_BYTES,
  SetupExecutionError,
  type SetupExecutionPlan,
} from './setup-execution.ts'
import { approvalStoreDir } from './setup-store.ts'
import { SKILL_NAME_PATTERN } from './validate.ts'

export const SETUP_APPROVAL_KIND = 'setup-approval'
export const SETUP_APPROVAL_GRANT_KIND = 'setup-approval-grant'
export const SETUP_APPROVAL_PERMISSION = 'apply-local-skill-once'
/** Grant v2 applies to any registered adapter, so its permission names no one adapter. */
export const SETUP_APPROVAL_V2_PERMISSION = 'apply-setup-plan-once'

/** Grants are short-lived: ten minutes is enough to review and re-run the command. */
export const SETUP_APPROVAL_TTL_MS = 10 * 60 * 1000

const GRANT_FILE = 'grant.json'
/** One file decides the terminal state, so consume and revoke cannot both win. */
const TRANSITION_FILE = 'transition.json'
const MAX_RECORD_BYTES = 64 * 1024
const GRANT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** Group/other write bits: the store must not be writable by anyone but its owner. */
const STORE_FORBIDDEN_BITS = 0o022
/** Private modes, applied explicitly so a permissive umask cannot widen the store. */
const PRIVATE_DIRECTORY_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600
/** A grant cannot be issued in the future; a little slack absorbs a clock adjustment. */
const ISSUED_AT_SKEW_MS = 5_000

const GRANT_KEYS = [
  'adapter',
  'adapterFingerprint',
  'expiresAt',
  'id',
  'issuedAt',
  'kind',
  'maxAttempts',
  'operationsDigest',
  'permission',
  'planDigest',
  'repository',
  'schemaVersion',
  'skill',
  'source',
] as const
const GRANT_V2_KEYS = [
  'adapter',
  'adapterFingerprint',
  'bindings',
  'bindingsDigest',
  'expiresAt',
  'id',
  'issuedAt',
  'kind',
  'maxAttempts',
  'operationsDigest',
  'permission',
  'planDigest',
  'repository',
  'schemaVersion',
] as const
const REPOSITORY_KEYS = ['head', 'root'] as const
const SOURCE_KEYS = ['bytes', 'path', 'sha256'] as const
const SKILL_KEYS = ['destination', 'name'] as const

/**
 * Grant v1: the shipped `local-skill/v1` shape. It stays byte-identical so saved plans and
 * in-flight grants survive later adapters.
 */
export interface SetupLocalSkillApprovalGrant {
  schemaVersion: 1
  kind: typeof SETUP_APPROVAL_GRANT_KIND
  id: string
  permission: typeof SETUP_APPROVAL_PERMISSION
  planDigest: string
  adapter: typeof LOCAL_SKILL_ADAPTER
  adapterFingerprint: string
  repository: { root: string; head: string }
  source: { path: string; sha256: string; bytes: number }
  skill: { name: string; destination: string }
  /** Binds the ordered operations, including their preconditions. */
  operationsDigest: string
  issuedAt: string
  expiresAt: string
  maxAttempts: 1
}

/**
 * Grant v2: any registered adapter.
 *
 * `bindings` is the adapter's canonical binding object (for pinned-skill: origin, frozen
 * content identity and destination). `bindingsDigest` is recomputed on read, so an edited
 * binding is refused rather than graded.
 */
export interface SetupApprovalGrantV2 {
  schemaVersion: 2
  kind: typeof SETUP_APPROVAL_GRANT_KIND
  id: string
  permission: typeof SETUP_APPROVAL_V2_PERMISSION
  planDigest: string
  adapter: string
  adapterFingerprint: string
  repository: { root: string; head: string }
  bindings: Record<string, unknown>
  bindingsDigest: string
  /** Binds the ordered operations, including their preconditions. */
  operationsDigest: string
  issuedAt: string
  expiresAt: string
  maxAttempts: 1
}

export type SetupApprovalGrant = SetupLocalSkillApprovalGrant | SetupApprovalGrantV2

/**
 * `consumed` means an application attempt has been reserved and cannot be reused; it is
 * terminal, like `revoked`. `stale` means current inputs no longer match the approved ones.
 */
export type SetupApprovalStatus = 'active' | 'expired' | 'revoked' | 'consumed' | 'stale' | 'invalid' | 'unknown'

export interface SetupApprovalRecord {
  schemaVersion: 1
  kind: typeof SETUP_APPROVAL_KIND
  id: string
  status: SetupApprovalStatus
  /** Inspecting a grant executes nothing; the application journal records an attempt. */
  executed: false
  /** The grant can be applied through `setup apply`; it is not itself execution. */
  executionSupported: true
  reason: string
  grant: SetupApprovalGrant | null
}

/** The result of reserving an attempt: `reserved` is true only for the call that won it. */
export interface SetupApprovalConsumption {
  record: SetupApprovalRecord
  reserved: boolean
}

export interface SetupApprovalStoreOptions {
  env?: NodeJS.ProcessEnv
  now?: Date
}

export interface SetupApprovalGrantOptions {
  now?: Date
  ttlMs?: number
  id?: string
}

export interface SetupApprovalVerdict {
  ok: boolean
  status: 'active' | 'stale'
  reason: string
}

export { approvalStoreDir } from './setup-store.ts'

/**
 * Create the approval store if needed and make it private, returning its path. Exposed so a
 * caller can prepare the store before the first grant, and so tests can build a usable store
 * without issuing a grant.
 */
export function prepareSetupApprovalStore(env: NodeJS.ProcessEnv = process.env): string {
  return ensureStoreRootAt(approvalStoreDir(env), APPROVAL_STORE_IDENTITY)
}

/** The ordered operations, canonicalized, so a precondition change invalidates a grant. */
export function setupApprovalOperationsDigest(plan: SetupExecutionPlan): string {
  return digestJson(plan.operations)
}

/**
 * Build the grant for one validated plan. The plan must come from a clean commit; a grant
 * that cannot name a commit cannot be checked later, so it is refused rather than recorded
 * with a placeholder.
 */
export function buildSetupApprovalGrant(
  plan: SetupExecutionPlan,
  options: SetupApprovalGrantOptions = {},
): SetupApprovalGrant {
  if (plan.repository.head === null || plan.repository.worktree !== 'clean') {
    throw new AnvilError(ErrorCode.PreflightFailed, 'An approval grant needs a clean repository commit', {
      hint: 'Generate and validate the plan from a clean commit before approving it.',
    })
  }
  const now = options.now ?? new Date()
  const ttlMs = options.ttlMs ?? SETUP_APPROVAL_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new AnvilError(ErrorCode.Internal, 'The approval lifetime must be a positive number of milliseconds')
  }
  const id = options.id ?? randomUUID()
  if (!GRANT_ID_PATTERN.test(id)) {
    throw new AnvilError(ErrorCode.Internal, 'The approval grant id is malformed')
  }
  const common = {
    kind: SETUP_APPROVAL_GRANT_KIND as typeof SETUP_APPROVAL_GRANT_KIND,
    id,
    planDigest: plan.digest,
    adapterFingerprint: plan.adapterFingerprint,
    repository: { root: plan.repository.root, head: plan.repository.head },
    operationsDigest: setupApprovalOperationsDigest(plan),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    maxAttempts: 1 as const,
  }
  if (plan.adapter === LOCAL_SKILL_ADAPTER) {
    return {
      ...common,
      schemaVersion: 1,
      permission: SETUP_APPROVAL_PERMISSION,
      adapter: LOCAL_SKILL_ADAPTER,
      source: { path: plan.source.path, sha256: plan.source.sha256, bytes: plan.source.bytes },
      skill: { name: plan.skill.name, destination: plan.skill.destination },
    }
  }
  const adapter = findSetupAdapterForPlan(plan)
  if (adapter === null) {
    throw new AnvilError(ErrorCode.Internal, 'The plan names an unregistered setup adapter.')
  }
  const bindings = adapter.bindings(plan)
  if (adapter.parseBindings(bindings) === null) {
    throw new AnvilError(ErrorCode.Internal, 'The adapter produced bindings it cannot parse back.')
  }
  return {
    ...common,
    schemaVersion: 2,
    permission: SETUP_APPROVAL_V2_PERMISSION,
    adapter: adapter.id,
    bindings,
    bindingsDigest: digestJson(bindings),
  }
}

/**
 * Compare a grant with a freshly rebuilt plan. Every field the grant duplicates is checked,
 * so a record whose digest was left in place but whose other fields were edited is caught;
 * the plan digest check is the backstop.
 *
 * Grant v1 is local-skill only. Grant v2 compares the adapter's canonical binding object, so
 * an edited origin, content hash or destination is `stale`, and a malformed binding is
 * refused at read time rather than graded.
 */
export function gradeSetupApprovalGrant(grant: SetupApprovalGrant, plan: SetupExecutionPlan): SetupApprovalVerdict {
  const stale = (reason: string): SetupApprovalVerdict => ({ ok: false, status: 'stale', reason })
  if (grant.adapter !== plan.adapter) return stale('The grant names a different adapter.')
  if (grant.adapterFingerprint !== plan.adapterFingerprint) {
    return stale('The adapter behaviour changed since this grant was issued.')
  }
  if (grant.repository.root !== plan.repository.root) return stale('The grant was approved for a different repository.')
  if (grant.repository.head !== plan.repository.head)
    return stale('The repository HEAD changed since this grant was issued.')
  if (grant.operationsDigest !== setupApprovalOperationsDigest(plan)) {
    return stale('The planned operations changed since this grant was issued.')
  }
  if (grant.planDigest !== plan.digest) return stale('The plan changed since this grant was issued.')

  if (grant.schemaVersion === 1) {
    if (plan.adapter !== LOCAL_SKILL_ADAPTER) return stale('The grant names a different adapter.')
    if (grant.source.path !== plan.source.path || grant.source.sha256 !== plan.source.sha256) {
      return stale('The source file changed since this grant was issued.')
    }
    if (grant.source.bytes !== plan.source.bytes) return stale('The source size changed since this grant was issued.')
    if (grant.skill.name !== plan.skill.name || grant.skill.destination !== plan.skill.destination) {
      return stale('The destination changed since this grant was issued.')
    }
    return { ok: true, status: 'active', reason: 'The grant matches the current plan.' }
  }

  const adapter = findSetupAdapterForPlan(plan)
  if (adapter === null) return stale('The plan names an unregistered setup adapter.')
  const bindings = adapter.parseBindings(grant.bindings)
  if (bindings === null) return stale('The grant bindings are malformed.')
  if (canonicalJson(bindings) !== canonicalJson(adapter.bindings(plan))) {
    return stale('The approved binding changed since this grant was issued.')
  }
  return { ok: true, status: 'active', reason: 'The grant matches the current plan.' }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/** True only for a plain object carrying exactly these keys; unknown keys are rejected. */
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

/**
 * Parse an untrusted grant record. Every field is checked, the key set is exact (an unknown
 * field is a rejection, not an oversight) and the id must match the directory it was read
 * from, so a record swapped between directories is refused. A record issued in the future is
 * malformed, not a long-lived grant.
 */
function parseLocalSkillApprovalGrant(
  value: unknown,
  expectedId: string,
  nowMs: number,
): SetupLocalSkillApprovalGrant | null {
  if (!isPlainObject(value) || !hasExactKeys(value, GRANT_KEYS)) return null
  if (value.schemaVersion !== 1 || value.kind !== SETUP_APPROVAL_GRANT_KIND) return null
  if (value.id !== expectedId || typeof value.id !== 'string') return null
  if (value.permission !== SETUP_APPROVAL_PERMISSION) return null
  if (value.adapter !== LOCAL_SKILL_ADAPTER) return null
  if (value.maxAttempts !== 1) return null
  if (!isHex64(value.planDigest) || !isHex64(value.adapterFingerprint) || !isHex64(value.operationsDigest)) return null
  if (!isIsoDate(value.issuedAt) || !isIsoDate(value.expiresAt)) return null
  if (Date.parse(value.expiresAt) <= Date.parse(value.issuedAt)) return null
  if (Date.parse(value.issuedAt) > nowMs + ISSUED_AT_SKEW_MS) return null

  const repository = value.repository
  if (
    !isPlainObject(repository) ||
    !hasExactKeys(repository, REPOSITORY_KEYS) ||
    typeof repository.root !== 'string' ||
    repository.root === '' ||
    typeof repository.head !== 'string' ||
    repository.head === ''
  ) {
    return null
  }
  const source = value.source
  if (
    !isPlainObject(source) ||
    !hasExactKeys(source, SOURCE_KEYS) ||
    typeof source.path !== 'string' ||
    !isSafeSetupExecutionPath(source.path)
  ) {
    return null
  }
  if (!isHex64(source.sha256) || typeof source.bytes !== 'number' || !Number.isInteger(source.bytes)) return null
  if (source.bytes < 0 || source.bytes > MAX_SOURCE_BYTES) return null
  const skill = value.skill
  if (
    !isPlainObject(skill) ||
    !hasExactKeys(skill, SKILL_KEYS) ||
    typeof skill.name !== 'string' ||
    skill.name.length > MAX_SKILL_NAME_LENGTH ||
    !SKILL_NAME_PATTERN.test(skill.name)
  ) {
    return null
  }
  if (skill.destination !== `.agents/skills/${skill.name}/SKILL.md`) return null

  return value as unknown as SetupLocalSkillApprovalGrant
}

/** Parse a grant v2: exact keys, a registered adapter and bindings its parser accepts. */
function parseApprovalGrantV2(
  value: Record<string, unknown>,
  expectedId: string,
  nowMs: number,
): SetupApprovalGrantV2 | null {
  if (!hasExactKeys(value, GRANT_V2_KEYS)) return null
  if (value.schemaVersion !== 2 || value.kind !== SETUP_APPROVAL_GRANT_KIND) return null
  if (value.id !== expectedId || typeof value.id !== 'string') return null
  if (value.permission !== SETUP_APPROVAL_V2_PERMISSION) return null
  if (typeof value.adapter !== 'string' || value.adapter === '') return null
  const adapter = findSetupAdapterById(value.adapter)
  if (adapter === null) return null
  if (value.maxAttempts !== 1) return null
  if (
    !isHex64(value.planDigest) ||
    !isHex64(value.adapterFingerprint) ||
    !isHex64(value.operationsDigest) ||
    !isHex64(value.bindingsDigest)
  ) {
    return null
  }
  if (!isIsoDate(value.issuedAt) || !isIsoDate(value.expiresAt)) return null
  if (Date.parse(value.expiresAt) <= Date.parse(value.issuedAt)) return null
  if (Date.parse(value.issuedAt) > nowMs + ISSUED_AT_SKEW_MS) return null

  const repository = value.repository
  if (
    !isPlainObject(repository) ||
    !hasExactKeys(repository, REPOSITORY_KEYS) ||
    typeof repository.root !== 'string' ||
    repository.root === '' ||
    typeof repository.head !== 'string' ||
    repository.head === ''
  ) {
    return null
  }
  if (!isPlainObject(value.bindings) || value.bindings === null) return null
  let bindingsDigest: string
  try {
    bindingsDigest = digestJson(value.bindings)
  } catch {
    return null
  }
  if (bindingsDigest !== value.bindingsDigest) return null
  if (adapter.parseBindings(value.bindings) === null) return null
  return value as unknown as SetupApprovalGrantV2
}

/**
 * Parse an untrusted grant record in either supported shape. The id must match the directory
 * it was read from; a v2 record naming an unregistered adapter or carrying bindings its own
 * adapter cannot parse is malformed, not authority.
 */
function parseSetupApprovalGrant(value: unknown, expectedId: string, nowMs: number): SetupApprovalGrant | null {
  if (!isPlainObject(value)) return null
  if (value.schemaVersion === 2) return parseApprovalGrantV2(value, expectedId, nowMs)
  return parseLocalSkillApprovalGrant(value, expectedId, nowMs)
}

/** Read a regular, singly-linked file, bounded, refusing symlinks. Null when absent or unsafe. */
function readRegularBytes(path: string, maxBytes: number): Buffer | null {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch {
    return null
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return null
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes) return null
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
    }
    if (length > maxBytes) return null
    return buffer.subarray(0, length)
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Read a regular, singly-linked UTF-8 file, bounded, refusing symlinks. Null when absent or unsafe. */
function readRegularFile(path: string, maxBytes: number): string | null {
  return readRegularBytes(path, maxBytes)?.toString('utf8') ?? null
}

/**
 * Write a record without ever replacing an existing one.
 *
 * A temporary file is written first and linked into place: `link` is atomic and fails when
 * the target exists, which is exactly the no-replace guarantee a one-shot grant needs. On a
 * filesystem without hard links, an exclusive create is the fallback.
 */
function writeExclusive(path: string, data: string | Buffer): 'written' | 'exists' {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  writeFileSync(temp, data, { flag: 'wx', mode: PRIVATE_FILE_MODE })
  try {
    linkSync(temp, path)
    return 'written'
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return 'exists'
    try {
      writeFileSync(path, data, { flag: 'wx', mode: PRIVATE_FILE_MODE })
      return 'written'
    } catch (fallback) {
      if ((fallback as NodeJS.ErrnoException).code === 'EEXIST') return 'exists'
      throw fallback
    }
  } finally {
    try {
      rmSync(temp, { force: true })
    } catch {
      // A leftover temp file is inert; the record itself is already in place.
    }
  }
}

function writeExclusiveJson(path: string, value: unknown): 'written' | 'exists' {
  return writeExclusive(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** Why a path is not a plain, inspectable directory or file, or null when it is. */
function structureProblem(path: string, kind: 'directory' | 'file'): string | null {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch {
    return `The approval ${kind} cannot be inspected.`
  }
  if (stat.isSymbolicLink()) return `The approval ${kind} is a symbolic link or junction.`
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) {
    return `The approval ${kind} is not a ${kind}.`
  }
  return null
}

/**
 * The root-level symbolic links that are known operating-system aliases and safe to follow. On
 * macOS `/var`, `/tmp` and `/etc` are links into `/private`; a link at the top of an arbitrary
 * volume is not on this list and is refused.
 */
const SYSTEM_PATH_ALIASES = new Set(['/var', '/tmp', '/etc'])

/** Whether a root-level symbolic link is a known operating-system alias that may be followed. */
export function isTrustedRootAlias(linkPath: string): boolean {
  return SYSTEM_PATH_ALIASES.has(linkPath)
}

/**
 * Why the store path passes through a symbolic link or junction anvil does not accept, or null.
 *
 * The final component is checked separately. This walks the ancestors and refuses any link
 * except a known operating-system alias directly under the filesystem root (macOS's
 * `/var` -> `/private/var`); a link anywhere else could redirect the store anywhere, so it is
 * refused. The walk stops at the first component that does not exist, because nothing below it
 * can exist either.
 */
function ancestorLinkProblem(path: string): string | null {
  const root = parse(path).root
  let current = root
  for (const segment of relative(root, path).split(sep)) {
    if (segment === '') continue
    current = join(current, segment)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(current)
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === 'ENOENT'
        ? null
        : `The approval store path cannot be inspected at ${current}.`
    }
    if (stat.isSymbolicLink() && (dirname(current) !== root || !isTrustedRootAlias(current))) {
      return `The approval store passes through a link or junction at ${current}.`
    }
  }
  return null
}

/**
 * POSIX ownership and mode for one record: it must belong to this user and must not be
 * writable by group or other. On Windows these bits are meaningless and the ACL check below
 * governs instead, so this returns null there.
 */
function posixProtectionProblem(path: string, kind: 'directory' | 'file'): string | null {
  if (process.platform === 'win32') return null
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch {
    return `The approval ${kind} cannot be inspected.`
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && stat.uid !== uid) return `The approval ${kind} is not owned by the current user.`
  if ((stat.mode & STORE_FORBIDDEN_BITS) !== 0) {
    return `The approval ${kind} is writable by group or other users.`
  }
  return null
}

/**
 * One protection check's verdict. A timed-out ACL query is separated from every other refusal
 * so a caller can say which happened without re-inspecting the message text.
 */
interface ProtectionInspection {
  /** Why the record is not private, or null when it is. */
  problem: string | null
  /** True when the ACL query was bounded out, which is a refusal, not a pass. */
  timedOut: boolean
  /** The bound that fired, or 0 when the check did not time out. */
  timeoutMs: number
}

/** A refusal that names the bound that fired, rather than an unreadable record. */
function timeoutReason(subject: string, timeoutMs: number): string {
  return `${subject} could not be read within ${timeoutMs} ms; it is refused rather than trusted.`
}

/**
 * Inspect one record path. The check applies to the store, every grant directory and every
 * record file, not only the store root. POSIX uses ownership and mode bits; Windows uses the
 * object's access control list, because a Windows `lstat` reports no meaningful owner or mode.
 */
function inspectProtection(
  path: string,
  kind: 'directory' | 'file',
  io: ApprovalInspectionIo = {},
): ProtectionInspection {
  const structure = structureProblem(path, kind)
  if (structure !== null) return { problem: structure, timedOut: false, timeoutMs: 0 }
  if ((io.platform ?? process.platform) === 'win32') return windowsProtectionProblem(path, kind, io)
  return { problem: posixProtectionProblem(path, kind), timedOut: false, timeoutMs: 0 }
}

/** Why one record path is not private, or null when it is. */
function protectionProblem(path: string, kind: 'directory' | 'file', io: ApprovalInspectionIo = {}): string | null {
  return inspectProtection(path, kind, io).problem
}

/** The `<domain>\<user>` name Windows uses for the current user's account. */
function windowsSelfPrincipal(): string | null {
  const user = process.env.USERNAME ?? userInfo().username
  if (user === undefined || user === '') return null
  const domain = process.env.USERDOMAIN ?? process.env.COMPUTERNAME ?? ''
  return domain === '' ? user : `${domain}\\${user}`
}

/** An absolute path to a Windows system tool: never a PATH or working-directory lookup. */
function windowsSystemExecutable(...segments: string[]): string | null {
  const root = process.env.SystemRoot ?? process.env.windir
  if (root === undefined || root === '') return null
  return join(root, 'System32', ...segments)
}

/** The absolute path to Windows PowerShell, which ships with every supported Windows. */
function windowsPowerShell(): string | null {
  return windowsSystemExecutable('WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * The default bound for a Windows system tool call.
 *
 * A cold Windows PowerShell can start slowly on a loaded runner: the 2026-11-14 merge-gate
 * run recorded a 20,053 ms failure consistent with the old 20-second cap (issue #45). The
 * bound is larger but still finite, and a timeout is a refusal, not a pass.
 */
export const WINDOWS_TOOL_TIMEOUT_MS = 60_000
/** An operator may raise the bound for a slow host, but never above this. */
const MAX_WINDOWS_TOOL_TIMEOUT_MS = 300_000

/**
 * The Windows tool timeout for this process.
 *
 * `ANVIL_APPROVAL_TOOL_TIMEOUT_MS` exists because a slow Windows host, or a test that needs to
 * prove the timeout branch without waiting a minute, cannot change a compiled constant. It is
 * a process-level override, not configuration a repository can set. An invalid value falls
 * back to the default rather than disabling the bound.
 */
function windowsToolTimeoutMs(): number {
  const raw = process.env.ANVIL_APPROVAL_TOOL_TIMEOUT_MS
  if (raw === undefined || raw.trim() === '') return WINDOWS_TOOL_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_WINDOWS_TOOL_TIMEOUT_MS) return WINDOWS_TOOL_TIMEOUT_MS
  return parsed
}

type WindowsToolRun =
  | { ok: true; output: string; timeoutMs: number }
  | { ok: false; timedOut: boolean; timeoutMs: number }

/**
 * Run a Windows system tool from its own directory, returning its output or a classified
 * failure. The executable path is absolute and the working directory holds no repository, so
 * neither the search path nor a checked-out binary can be chosen by a repository.
 *
 * A timeout is kept distinct from every other failure: the old implementation returned `null`
 * for both, so a slow runner was indistinguishable from an ACL that genuinely cannot be read.
 * Both still refuse approval.
 */
function runWindowsTool(executable: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): WindowsToolRun {
  const timeoutMs = windowsToolTimeoutMs()
  try {
    const output = execFileSync(executable, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      cwd: dirname(executable),
      env: { ...process.env, ...extraEnv },
    })
    return { ok: true, output, timeoutMs }
  } catch (cause) {
    return { ok: false, timedOut: (cause as NodeJS.ErrnoException).code === 'ETIMEDOUT', timeoutMs }
  }
}

/**
 * A fixed PowerShell program that reports the current user's SID, an object's owner SID and the
 * SID of every allow entry.
 *
 * Reading the .NET security objects returns SIDs rather than the localized display names
 * `icacls` prints, so the check cannot be fooled by a name that merely ends with the current
 * user's name. The object path is handed over in the environment and never interpolated into
 * the program, so a path can never become code.
 */
const WINDOWS_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:ANVIL_APPROVAL_ACL_PATH',
  "Write-Output ('S:' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)",
  '$acl = if ([System.IO.Directory]::Exists($p)) { [System.IO.Directory]::GetAccessControl($p) } else { [System.IO.File]::GetAccessControl($p) }',
  "Write-Output ('O:' + $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value)",
  'foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {',
  "  Write-Output ('A:' + $rule.AccessControlType.ToString() + ':' + $rule.IdentityReference.Value)",
  '}',
].join('\n')

interface WindowsAcl {
  self: string
  owner: string
  allow: string[]
}

/** The current user, owner and allow SIDs of one object, or why they could not be read. */
type WindowsAclRead = { ok: true; acl: WindowsAcl } | { ok: false; timedOut: boolean; timeoutMs: number }

/**
 * Test seams for the protection check.
 *
 * `readAcl` lets a test prove the timeout reason on any platform, with a stubbed reader rather
 * than a real one-millisecond deadline that only a slow host reproduces. `platform` lets a
 * POSIX host exercise the Windows branch. Neither is reachable from repository configuration,
 * so neither can weaken a real check.
 */
export interface ApprovalProtectionIo {
  readAcl?: (path: string) => WindowsAclRead
}

export interface ApprovalInspectionIo extends ApprovalProtectionIo {
  platform?: NodeJS.Platform
}

function readWindowsAcl(path: string): WindowsAclRead {
  const shell = windowsPowerShell()
  if (shell === null) return { ok: false, timedOut: false, timeoutMs: windowsToolTimeoutMs() }
  const run = runWindowsTool(
    shell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_ACL_SCRIPT],
    { ANVIL_APPROVAL_ACL_PATH: path },
  )
  if (!run.ok) return run
  const acl: WindowsAcl = { self: '', owner: '', allow: [] }
  for (const rawLine of run.output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('S:')) acl.self = line.slice(2)
    else if (line.startsWith('O:')) acl.owner = line.slice(2)
    else if (line.startsWith('A:Allow:')) acl.allow.push(line.slice('A:Allow:'.length))
  }
  if (acl.self === '' || acl.owner === '') return { ok: false, timedOut: false, timeoutMs: run.timeoutMs }
  return { ok: true, acl }
}

/**
 * The SIDs an allow entry or owner may name without being another user: SYSTEM, the built-in
 * Administrators group and the two owner pseudo-accounts. Administrators can already take
 * ownership of anything, so naming them adds no authority; naming another ordinary user does.
 */
const WINDOWS_TRUSTED_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4'])

/**
 * Whether a Windows object denies everyone but the current user.
 *
 * Node cannot read a Windows ACL, so a system PowerShell reads it and reports SIDs. The owner
 * and every allow entry must name the current user (or a trusted system account): the owner of
 * an object can always rewrite its access control list, so a foreign owner is a refusal even
 * when the current list looks private. Output that cannot be read is also a refusal, which
 * keeps the check fail-closed.
 */
function windowsProtectionProblem(
  path: string,
  kind: 'directory' | 'file',
  io: ApprovalProtectionIo = {},
): ProtectionInspection {
  const readAcl = io.readAcl ?? readWindowsAcl
  const read = readAcl(path)
  if (!read.ok) {
    // A timeout is still a refusal: an ACL that could not be read in time might name any
    // principal. Saying so separately keeps a slow host from looking like a broken store.
    return read.timedOut
      ? {
          problem: `${timeoutReason(`The approval ${kind} access control list`, read.timeoutMs)} It could name any principal, so it is not treated as private.`,
          timedOut: true,
          timeoutMs: read.timeoutMs,
        }
      : {
          problem: `The approval ${kind} access control list cannot be read.`,
          timedOut: false,
          timeoutMs: read.timeoutMs,
        }
  }
  const acl = read.acl
  if (acl.owner !== acl.self && !WINDOWS_TRUSTED_SIDS.has(acl.owner)) {
    return { problem: `The approval ${kind} is owned by ${acl.owner}.`, timedOut: false, timeoutMs: 0 }
  }
  if (acl.allow.length === 0) {
    return { problem: `The approval ${kind} has no access control entry for its owner.`, timedOut: false, timeoutMs: 0 }
  }
  for (const sid of acl.allow) {
    if (sid === acl.self || WINDOWS_TRUSTED_SIDS.has(sid)) continue
    return { problem: `The approval ${kind} grants access to ${sid}.`, timedOut: false, timeoutMs: 0 }
  }
  return { problem: null, timedOut: false, timeoutMs: 0 }
}

/** Restrict a Windows store to the current user, dropping every inherited entry. */
function hardenWindowsStore(storeDir: string): string | null {
  const principal = windowsSelfPrincipal()
  if (principal === null) return 'The current Windows user cannot be identified.'
  const icacls = windowsSystemExecutable('icacls.exe')
  if (icacls === null) return 'The Windows icacls tool cannot be located.'
  const run = runWindowsTool(icacls, [storeDir, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`])
  if (!run.ok) {
    return run.timedOut
      ? `The approval store access control list could not be restricted within ${run.timeoutMs} ms.`
      : 'The approval store access control list could not be restricted.'
  }
  return null
}

/**
 * Resolve a path even when its tail does not exist yet, by resolving the deepest existing
 * ancestor and re-appending the missing components. System aliases such as macOS's
 * `/var` -> `/private/var` are followed; a caller path through a link is judged by where it
 * actually lands.
 */
function resolveThroughExisting(path: string): string {
  let current = resolve(path)
  const suffix: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return suffix.length === 0 ? real : join(real, ...suffix)
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      suffix.unshift(basename(current))
      current = parent
    }
  }
}

/** True when `target` is `root` itself or lies beneath it. */
function isInsideOrEqual(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/**
 * How a protected store names itself in messages, and the process-level env var that
 * overrides its location. Never a value a config file can set.
 */
export interface ProtectedStoreIdentity {
  /** The name in a message, e.g. "approval store". */
  label: string
  /** The override read from the environment. */
  envVar: string
}

/** The setup-approval store's identity. */
export const APPROVAL_STORE_IDENTITY: ProtectedStoreIdentity = {
  label: 'approval store',
  envVar: 'ANVIL_APPROVAL_HOME',
}

/**
 * Refuse to keep authority for a repository inside that repository, before anything is
 * created.
 *
 * Both paths are resolved through their deepest existing ancestor rather than requiring the
 * repository to still exist, so a record stays inspectable -- and revocable -- after its
 * checkout has been removed. Containment is still decided physically, so a store reached
 * through a link inside the repository is still refused.
 */
function assertStoreOutsideRepository(
  storeDir: string,
  repositoryRoot: string,
  identity: ProtectedStoreIdentity,
): void {
  if (isInsideOrEqual(resolveThroughExisting(repositoryRoot), resolveThroughExisting(storeDir))) {
    throw new AnvilError(ErrorCode.PreflightFailed, `The ${identity.label} must live outside the repository`, {
      hint: `Set ${identity.envVar} to a directory outside the repository, or use the default under your home.`,
    })
  }
}

type LocatedStore = { dir: string } | { unsafe: string } | null

/** Locate the store without creating it. A non-`dir` object means it exists but is not usable authority. */
function locateStore(env: NodeJS.ProcessEnv | undefined): LocatedStore {
  const dir = approvalStoreDir(env)
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(dir)
  } catch {
    return null
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return { unsafe: 'it is not a real directory.' }
  if (ancestorLinkProblem(dir) !== null) return { unsafe: 'it is reached through a link or junction.' }
  const problem = protectionProblem(dir, 'directory')
  return problem === null ? { dir } : { unsafe: problem }
}

/**
 * Create every missing component of `dir`, returning the directories this call created, deepest
 * last. A component that already exists is left alone and not reported.
 */
function createMissingDirectories(dir: string, identity: ProtectedStoreIdentity): string[] {
  const root = parse(dir).root
  const created: string[] = []
  let current = root
  for (const segment of relative(root, dir).split(sep)) {
    if (segment === '') continue
    current = join(current, segment)
    try {
      mkdirSync(current, { mode: PRIVATE_DIRECTORY_MODE })
      created.push(current)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') {
        removeCreatedDirectories(created)
        throw new AnvilError(ErrorCode.PreflightFailed, `Cannot create the ${identity.label} at ${dir}`, {
          hint: `Set ${identity.envVar} to a writable directory outside the repository, or use the default under your home.`,
          cause,
        })
      }
    }
  }
  return created
}

/** Remove directories this call created, deepest first; only empty ones can be removed. */
function removeCreatedDirectories(created: string[]): void {
  for (const path of [...created].reverse()) {
    try {
      rmdirSync(path)
    } catch {
      // Another process may have used it, or it is not empty; leave it rather than fail.
    }
  }
}

/**
 * Prepare the store and return it.
 *
 * Everything is validated before anything is modified, so a refusal never changes a permission.
 * Only a directory this call created is made private, and only newly created directories are
 * removed again if initialization then fails, so a refusal leaves nothing behind. A store that
 * already exists must already be private and is refused rather than repaired, because changing
 * the access control list of a directory anvil did not create is not authority. On Windows,
 * replacing the inherited entries of a store anvil did create is what makes it private.
 */
/**
 * Prepare any protected store root at `dir` and return it.
 *
 * The setup-approval store and the Office order store share this: owner-only, no links,
 * outside every checkout, and refused rather than repaired when already unsafe. The
 * identity names the store in messages and its process-level override.
 */
function ensureStoreRootAt(dir: string, identity: ProtectedStoreIdentity): string {
  const link = ancestorLinkProblem(dir)
  if (link !== null) {
    throw new AnvilError(ErrorCode.PreflightFailed, `Refusing the ${identity.label} at ${dir}: ${link}`, {
      hint: `The ${identity.label} must be reached without passing through a link or junction.`,
    })
  }

  const created = createMissingDirectories(dir, identity)
  try {
    // Reject a store that is not a real directory before touching its access control list: a
    // refused store must never be modified.
    const structure = structureProblem(dir, 'directory')
    if (structure !== null) {
      throw new AnvilError(ErrorCode.PreflightFailed, `Refusing the ${identity.label} at ${dir}: ${structure}`, {
        hint: `The ${identity.label} must be a real directory, not a link or a file.`,
      })
    }
    if (created.includes(dir)) {
      const hardening = process.platform === 'win32' ? hardenWindowsStore(dir) : null
      if (hardening !== null) {
        throw new AnvilError(ErrorCode.PreflightFailed, `Refusing the ${identity.label} at ${dir}: ${hardening}`, {
          hint: `The ${identity.label} must be a private directory for your user. Choose a location you own.`,
        })
      }
    }
    const problem = protectionProblem(dir, 'directory')
    if (problem !== null) {
      throw new AnvilError(ErrorCode.PreflightFailed, `Refusing the ${identity.label} at ${dir}: ${problem}`, {
        hint: `The ${identity.label} must be a real directory owned by your user, not writable by group or other.`,
      })
    }
    return dir
  } catch (cause) {
    removeCreatedDirectories(created)
    throw cause
  }
}

/**
 * Prepare the protected approval store for a repository and return its root.
 *
 * Containment is checked *before* anything is created, so a store inside the repository it
 * would approve leaves nothing behind. The fetch cache and any future adapter store live under
 * this root and inherit the same ownership, ACL and link checks.
 */
export function prepareSetupStore(repositoryRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return prepareProtectedStore(approvalStoreDir(env), repositoryRoot, APPROVAL_STORE_IDENTITY)
}

/**
 * Prepare any protected store for a repository and return its root.
 *
 * Containment is checked before anything is created, so a store inside the repository it
 * would serve leaves nothing behind. The order store of Office dispatch uses this with its
 * own identity; the protections are the setup-approval store's, unchanged.
 */
export function prepareProtectedStore(dir: string, repositoryRoot: string, identity: ProtectedStoreIdentity): string {
  assertStoreOutsideRepository(dir, repositoryRoot, identity)
  return ensureStoreRootAt(dir, identity)
}

/**
 * Create (or accept) one private subdirectory under a prepared store root.
 *
 * Each component is a fixed ASCII name from anvil, never caller input. A component that is a
 * link, not a directory, or reachable by another user is refused rather than repaired: an
 * existing unsafe directory is not authority.
 */
export function ensurePrivateStoreDirectory(storeDir: string, segments: readonly string[]): string {
  let current = storeDir
  for (const segment of segments) {
    if (!/^[a-z][a-z0-9-]*$/.test(segment)) {
      throw new AnvilError(ErrorCode.Internal, `Invalid protected store directory name: ${segment}`)
    }
    current = join(current, segment)
    try {
      mkdirSync(current, { mode: PRIVATE_DIRECTORY_MODE })
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new AnvilError(ErrorCode.PreflightFailed, `Cannot create the protected store directory "${segment}"`, {
          hint: 'Choose a writable approval store outside the repository.',
          cause,
        })
      }
    }
    const structure = structureProblem(current, 'directory')
    if (structure !== null) {
      throw new AnvilError(ErrorCode.PreflightFailed, `Refusing the protected store at ${current}: ${structure}`)
    }
    const problem = protectionProblem(current, 'directory')
    if (problem !== null) {
      throw new AnvilError(ErrorCode.PreflightFailed, `Refusing the protected store at ${current}: ${problem}`, {
        hint: 'The store must be a private directory owned by your user.',
      })
    }
  }
  return current
}

/** Write one content-addressed file into the protected store, never replacing an existing one. */
export function writePrivateStoreFileOnce(path: string, data: string | Buffer): 'written' | 'exists' {
  return writeExclusive(path, data)
}

export type SetupStoreRecordRead =
  | { state: 'absent' }
  | { state: 'present'; bytes: Buffer }
  | { state: 'unknown'; reason: string }

/**
 * Why a record cannot be reached through the store's own directories, or null when it can.
 *
 * The record file itself is checked separately. This checks every directory between the store
 * root and that file, because a link or another user's directory *above* a record can redirect
 * the read just as effectively as a link on the record: `lstat` follows the parent components,
 * so the final file can look regular while the path leads somewhere the store does not own.
 */
function storeParentProblem(storeRoot: string, path: string): string | null {
  const relativePath = relative(storeRoot, path)
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return 'it is outside the store that owns it.'
  }
  const link = ancestorLinkProblem(storeRoot)
  if (link !== null) return link
  const directories = [storeRoot]
  let current = storeRoot
  for (const segment of relativePath.split(sep).slice(0, -1)) {
    current = join(current, segment)
    directories.push(current)
  }
  // Checked in order, so the reported problem names the first directory that is not trusted.
  for (const directory of directories) {
    const problem = protectionProblem(directory, 'directory')
    if (problem !== null) return problem
  }
  return null
}

/**
 * Read one file from the protected store. A link, a multiply-linked file, a file another user
 * could rewrite, or a path reached through a directory that is not the store's own is
 * `unknown`, never trusted bytes.
 */
export function readPrivateStoreRecord(
  storeRoot: string,
  path: string,
  maxBytes = MAX_RECORD_BYTES,
): SetupStoreRecordRead {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'unknown', reason: 'The protected store record cannot be inspected.' }
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    return { state: 'unknown', reason: 'The protected store record is a link or not a regular file.' }
  }
  const parentProblem = storeParentProblem(storeRoot, path)
  if (parentProblem !== null) {
    return { state: 'unknown', reason: `The protected store record cannot be trusted: ${parentProblem}` }
  }
  const protection = inspectProtection(path, 'file')
  if (protection.problem !== null) {
    return {
      state: 'unknown',
      reason: protection.timedOut
        ? timeoutReason('The protected store record protection check', protection.timeoutMs)
        : `The protected store record is not private to the current user: ${protection.problem}`,
    }
  }
  const bytes = readRegularBytes(path, maxBytes)
  if (bytes === null) return { state: 'unknown', reason: 'The protected store record cannot be read.' }
  return { state: 'present', bytes }
}

function assertGrantId(id: string): void {
  if (!GRANT_ID_PATTERN.test(id)) {
    throw new AnvilError(ErrorCode.ConfigInvalid, `Invalid approval grant id: ${id}`, {
      hint: 'Pass the id printed when the grant was created.',
    })
  }
}

export type ReadSetupApprovalGrantResult =
  | { ok: true; grant: SetupApprovalGrant; dir: string }
  | { ok: false; status: 'invalid' | 'unknown'; reason: string }

/** Read one grant record, refusing links, multiply-linked files and an unprotected store. */
export function readSetupApprovalGrant(
  id: string,
  options: SetupApprovalStoreOptions = {},
): ReadSetupApprovalGrantResult {
  assertGrantId(id)
  const located = locateStore(options.env)
  if (located === null) return { ok: false, status: 'invalid', reason: 'No such approval grant.' }
  if ('unsafe' in located) {
    return {
      ok: false,
      status: 'unknown',
      reason: `The approval store is not a private, user-owned directory: ${located.unsafe}`,
    }
  }
  const dir = join(located.dir, id)
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(dir)
  } catch {
    return { ok: false, status: 'invalid', reason: 'No such approval grant.' }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { ok: false, status: 'unknown', reason: 'The approval record is a symlink or not a directory.' }
  }
  // A record directory another user can write is not a record anvil can trust, even when the
  // store root itself is private.
  const dirProblem = protectionProblem(dir, 'directory')
  if (dirProblem !== null) {
    return { ok: false, status: 'unknown', reason: `The approval record is not private: ${dirProblem}` }
  }
  const grantPath = join(dir, GRANT_FILE)
  const raw = readRegularFile(grantPath, MAX_RECORD_BYTES)
  if (raw === null)
    return { ok: false, status: 'invalid', reason: 'The approval grant record is missing or unreadable.' }
  const fileProblem = protectionProblem(grantPath, 'file')
  if (fileProblem !== null) {
    return { ok: false, status: 'unknown', reason: `The approval grant record is not private: ${fileProblem}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, status: 'invalid', reason: 'The approval grant record is not valid JSON.' }
  }
  const nowMs = (options.now ?? new Date()).getTime()
  const grant = parseSetupApprovalGrant(parsed, id, nowMs)
  if (grant === null) {
    return { ok: false, status: 'invalid', reason: 'The approval grant record is malformed or does not match its id.' }
  }
  // A store the approved repository could itself write is not authority; refuse it rather
  // than read a grant a repository may have planted.
  try {
    assertStoreOutsideRepository(located.dir, grant.repository.root, APPROVAL_STORE_IDENTITY)
  } catch {
    return { ok: false, status: 'unknown', reason: 'The approval store is inside the repository it approves.' }
  }
  return { ok: true, grant, dir }
}

/** Persist a grant. Refuses an existing id and a store inside the approved repository. */
export function saveSetupApprovalGrant(
  grant: SetupApprovalGrant,
  options: SetupApprovalStoreOptions = {},
): SetupApprovalGrant {
  assertGrantId(grant.id)
  // Containment is checked before anything is created, so a rejected store cannot leave a
  // directory behind inside the repository.
  assertStoreOutsideRepository(approvalStoreDir(options.env), grant.repository.root, APPROVAL_STORE_IDENTITY)
  const storeDir = ensureStoreRootAt(approvalStoreDir(options.env), APPROVAL_STORE_IDENTITY)
  const dir = join(storeDir, grant.id)
  try {
    mkdirSync(dir, { mode: PRIVATE_DIRECTORY_MODE })
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new AnvilError(ErrorCode.PreflightFailed, `An approval grant ${grant.id} already exists.`, {
        hint: 'Issue a new approval instead of reusing an existing id.',
      })
    }
    throw new AnvilError(ErrorCode.PreflightFailed, 'Cannot create the approval record directory.', { cause })
  }
  try {
    if (writeExclusiveJson(join(dir, GRANT_FILE), grant) !== 'written') {
      throw new AnvilError(ErrorCode.PreflightFailed, `An approval grant ${grant.id} already exists.`)
    }
  } catch (cause) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Leave an inert, grant-less directory rather than masking the original failure.
    }
    throw cause instanceof AnvilError
      ? cause
      : new AnvilError(ErrorCode.PreflightFailed, 'Could not write the approval grant.', { cause })
  }
  return grant
}

export type SetupApprovalTransitionState = 'none' | 'revoked' | 'consumed' | 'unknown'

/**
 * A terminal-state read plus why it was uninspectable.
 *
 * The state alone cannot say whether a timeout, another user's access or corrupt JSON made a
 * record `unknown`. Callers that report a reason use this; callers that only branch on the
 * state can keep using the state itself.
 */
export interface SetupApprovalTransitionInspection {
  state: SetupApprovalTransitionState
  /** Why the state is `unknown`, or null for a known state. */
  reason: string | null
}

/**
 * Read the single terminal-state record and say why it could not be inspected.
 *
 * A caller that holds the repository lock can read this to distinguish a reservation that
 * won the grant from one that never did; an `unknown` record is corruption once the writer
 * that would have published it can no longer be in flight. A timed-out ACL query stays
 * `unknown` and says so, rather than being reported as a corrupt record.
 */
export function inspectSetupApprovalTransition(
  dir: string,
  io: ApprovalInspectionIo = {},
): SetupApprovalTransitionInspection {
  const path = join(dir, TRANSITION_FILE)
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'none', reason: null }
      : { state: 'unknown', reason: 'The grant state record cannot be inspected.' }
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    return {
      state: 'unknown',
      reason: 'The grant state record cannot be inspected: it is a link or not a regular file.',
    }
  }
  // A transition record another user can rewrite could revoke or consume a grant at will.
  const protection = inspectProtection(path, 'file', io)
  if (protection.problem !== null) {
    return {
      state: 'unknown',
      reason: protection.timedOut
        ? `The grant state record cannot be inspected: ${timeoutReason('its protection check', protection.timeoutMs)}`
        : `The grant state record cannot be inspected: it is not private to the current user. ${protection.problem}`,
    }
  }
  const raw = readRegularFile(path, MAX_RECORD_BYTES)
  if (raw === null) return { state: 'unknown', reason: 'The grant state record cannot be read.' }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isPlainObject(parsed) && (parsed.kind === 'revoked' || parsed.kind === 'consumed') && isIsoDate(parsed.at)) {
      return { state: parsed.kind, reason: null }
    }
  } catch {
    // Fall through to unknown.
  }
  return {
    state: 'unknown',
    reason: 'The grant state record cannot be inspected: it is not a valid terminal-state record.',
  }
}

/** The terminal state alone. See {@link inspectSetupApprovalTransition} for the reason. */
export function readSetupApprovalTransition(dir: string, io: ApprovalInspectionIo = {}): SetupApprovalTransitionState {
  return inspectSetupApprovalTransition(dir, io).state
}

function writeTransition(dir: string, kind: 'revoked' | 'consumed', now: Date): 'written' | 'exists' {
  return writeExclusiveJson(join(dir, TRANSITION_FILE), { schemaVersion: 1, kind, at: now.toISOString() })
}

/**
 * A grant may own auxiliary records beside its immutable grant file. The application journal
 * is one; it records what a reserved attempt actually did, so an interrupted or failed run
 * cannot be confused with one that never started.
 */
export type GrantRecordRead =
  | { state: 'absent' }
  | { state: 'present'; value: unknown }
  | { state: 'unknown'; reason: string }

function checkedRecordName(name: string): void {
  if (!/^[a-z][a-z0-9.-]*$/.test(name)) {
    throw new AnvilError(ErrorCode.Internal, `Invalid grant record name: ${name}`)
  }
}

/**
 * Read an auxiliary record from a validated grant directory. A link, a multiply-linked file
 * or a record another user could rewrite is `unknown`, never trusted JSON.
 */
export function readGrantRecord(
  dir: string,
  name: string,
  maxBytes = MAX_RECORD_BYTES,
  io: ApprovalInspectionIo = {},
): GrantRecordRead {
  checkedRecordName(name)
  const path = join(dir, name)
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'unknown', reason: 'The grant record cannot be inspected.' }
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    return { state: 'unknown', reason: 'The grant record is a link or not a regular file.' }
  }
  // A timeout is not a permissions problem: an ACL query that ran out of time says nothing
  // about who may write the record, and misreporting it hides a slow host behind a refusal
  // that looks like tampering.
  const protection = inspectProtection(path, 'file', io)
  if (protection.problem !== null) {
    return {
      state: 'unknown',
      reason: protection.timedOut
        ? timeoutReason('The grant record protection check', protection.timeoutMs)
        : `The grant record is not private to the current user: ${protection.problem}`,
    }
  }
  const raw = readRegularFile(path, maxBytes)
  if (raw === null) return { state: 'unknown', reason: 'The grant record cannot be read.' }
  try {
    return { state: 'present', value: JSON.parse(raw) }
  } catch {
    return { state: 'unknown', reason: 'The grant record is not valid JSON.' }
  }
}

/** Create an auxiliary record once. An existing record is never replaced. */
export function writeGrantRecordOnce(dir: string, name: string, value: unknown): 'written' | 'exists' {
  checkedRecordName(name)
  return writeExclusiveJson(join(dir, name), value)
}

/** Atomically replace an auxiliary record this grant directory already owns. */
export function replaceGrantRecord(dir: string, name: string, value: unknown): void {
  checkedRecordName(name)
  const path = join(dir, name)
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`)
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: PRIVATE_FILE_MODE,
  })
  try {
    renameSync(temp, path)
  } finally {
    try {
      rmSync(temp, { force: true })
    } catch {
      // The rename succeeded, or the temp file is inert.
    }
  }
}

function approvalRecord(
  id: string,
  status: SetupApprovalStatus,
  reason: string,
  grant: SetupApprovalGrant | null,
): SetupApprovalRecord {
  return {
    schemaVersion: 1,
    kind: SETUP_APPROVAL_KIND,
    id,
    status,
    executed: false,
    executionSupported: true,
    reason,
    grant,
  }
}

/**
 * Inspect a grant against current inputs. Pass the current repository state to confirm
 * freshness; with `null`, a grant that is not already terminal is `unknown`, because the
 * inputs that decide `active` cannot be checked.
 *
 * Terminal states are reported first: a revoked or already-used grant never becomes active,
 * and an expired grant is reported without touching the repository.
 */
export function inspectSetupApproval(
  id: string,
  current: SetupRepositoryState | null,
  options: SetupApprovalStoreOptions = {},
): SetupApprovalRecord {
  const read = readSetupApprovalGrant(id, options)
  if (!read.ok) return approvalRecord(id, read.status, read.reason, null)
  const { grant, dir } = read

  const transition = inspectSetupApprovalTransition(dir)
  if (transition.state === 'unknown') {
    return approvalRecord(id, 'unknown', transition.reason ?? 'The grant state record cannot be inspected.', grant)
  }
  if (transition.state === 'revoked') return approvalRecord(id, 'revoked', 'The grant was revoked.', grant)
  if (transition.state === 'consumed') {
    return approvalRecord(
      id,
      'consumed',
      'An application attempt has already started; the grant cannot be reused.',
      grant,
    )
  }

  const now = options.now ?? new Date()
  const expiresAt = Date.parse(grant.expiresAt)
  if (Number.isNaN(expiresAt)) return approvalRecord(id, 'invalid', 'The grant expiry is malformed.', grant)
  if (expiresAt <= now.getTime())
    return approvalRecord(id, 'expired', `The grant expired at ${grant.expiresAt}.`, grant)

  if (current === null) {
    return approvalRecord(id, 'unknown', 'The current repository state is required to confirm a grant.', grant)
  }
  if (current.head === null || current.worktree !== 'clean') {
    return approvalRecord(id, 'unknown', 'A clean repository commit is needed to check a grant.', grant)
  }
  let plan: SetupExecutionPlan
  try {
    if (grant.schemaVersion === 1) {
      plan = buildSetupExecutionPlan({ repository: current, sourcePath: grant.source.path, name: grant.skill.name })
    } else {
      const adapter = findSetupAdapterById(grant.adapter)
      if (adapter === null) {
        return approvalRecord(id, 'invalid', 'The grant names an unregistered adapter.', grant)
      }
      const bindings = adapter.parseBindings(grant.bindings)
      if (bindings === null) return approvalRecord(id, 'invalid', 'The grant bindings are malformed.', grant)
      plan = adapter.planFromBindings(current, bindings, options.env === undefined ? {} : { env: options.env })
    }
  } catch (cause) {
    if (cause instanceof SetupExecutionError) {
      return approvalRecord(id, cause.validationStatus === 'unknown' ? 'unknown' : 'stale', cause.message, grant)
    }
    if (cause instanceof AnvilError) return approvalRecord(id, 'invalid', cause.message, grant)
    throw cause
  }
  const verdict = gradeSetupApprovalGrant(grant, plan)
  if (!verdict.ok) return approvalRecord(id, verdict.status, verdict.reason, grant)

  return approvalRecord(id, 'active', 'The grant is active: it authorizes one application of this plan.', grant)
}

/**
 * Revoke a grant. Terminal and idempotent: revoking a revoked grant reports `revoked`, but a
 * consumed grant already started its attempt and cannot be revoked. The terminal state is a
 * single no-replace record, so a revoke racing a consume cannot both win.
 */
export function revokeSetupApproval(id: string, options: SetupApprovalStoreOptions = {}): SetupApprovalRecord {
  const read = readSetupApprovalGrant(id, options)
  if (!read.ok) return approvalRecord(id, read.status, read.reason, null)
  const { grant, dir } = read

  const transition = inspectSetupApprovalTransition(dir)
  if (transition.state === 'unknown') {
    return approvalRecord(id, 'unknown', transition.reason ?? 'The grant state record cannot be inspected.', grant)
  }
  if (transition.state === 'consumed') {
    return approvalRecord(
      id,
      'consumed',
      'An application attempt has already started, so the grant cannot be revoked.',
      grant,
    )
  }
  if (transition.state === 'revoked') return approvalRecord(id, 'revoked', 'The grant was already revoked.', grant)

  const now = options.now ?? new Date()
  let written: 'written' | 'exists'
  try {
    written = writeTransition(dir, 'revoked', now)
  } catch (cause) {
    throw new AnvilError(ErrorCode.PreflightFailed, 'Could not record the revocation.', { cause })
  }
  if (written === 'written') {
    return approvalRecord(id, 'revoked', 'The grant was revoked. It can no longer authorize an application.', grant)
  }
  // Another transition won the race; report whichever terminal state it wrote.
  const after = inspectSetupApprovalTransition(dir)
  if (after.state === 'consumed') {
    return approvalRecord(
      id,
      'consumed',
      'An application attempt has already started, so the grant cannot be revoked.',
      grant,
    )
  }
  if (after.state === 'revoked') return approvalRecord(id, 'revoked', 'The grant was already revoked.', grant)
  return approvalRecord(id, 'unknown', after.reason ?? 'The grant state record cannot be inspected.', grant)
}

/**
 * Report a reservation that lost to a transition written after the pre-check.
 *
 * The winner's record is re-read so the refusal names what actually happened. A record that
 * cannot be inspected (including a protection check that timed out) stays `unknown` with its
 * own reason, never "already used": both refuse the attempt, but only one is true.
 */
export function reservationCollisionRecord(
  id: string,
  after: SetupApprovalTransitionInspection,
  grant: SetupApprovalGrant,
): SetupApprovalRecord {
  if (after.state === 'revoked') {
    return approvalRecord(id, 'revoked', 'The grant was revoked before the attempt could be reserved.', grant)
  }
  if (after.state === 'consumed') return approvalRecord(id, 'consumed', 'This grant has already been used.', grant)
  return approvalRecord(
    id,
    'unknown',
    after.reason ?? 'The grant state record cannot be inspected after a competing write.',
    grant,
  )
}

/**
 * Reserve the single application attempt. Application code must call this after full
 * revalidation and *before* its first repository mutation, so a crash or failure burns the
 * attempt and cannot be retried without fresh approval. The state is written as a single
 * no-replace record, so two concurrent callers cannot both reserve it, `reserved` is true
 * only for the call that won the attempt.
 */
export function consumeSetupApproval(
  id: string,
  current: SetupRepositoryState | null,
  options: SetupApprovalStoreOptions = {},
): SetupApprovalConsumption {
  const read = readSetupApprovalGrant(id, options)
  if (!read.ok) return { record: approvalRecord(id, read.status, read.reason, null), reserved: false }
  const { grant, dir } = read

  const transition = inspectSetupApprovalTransition(dir)
  if (transition.state === 'unknown') {
    return {
      record: approvalRecord(id, 'unknown', transition.reason ?? 'The grant state record cannot be inspected.', grant),
      reserved: false,
    }
  }
  if (transition.state === 'consumed') {
    return { record: approvalRecord(id, 'consumed', 'This grant has already been used.', grant), reserved: false }
  }
  if (transition.state === 'revoked') {
    return { record: approvalRecord(id, 'revoked', 'The grant was revoked.', grant), reserved: false }
  }

  const inspection = inspectSetupApproval(id, current, options)
  if (inspection.status !== 'active') return { record: inspection, reserved: false }

  const now = options.now ?? new Date()
  let written: 'written' | 'exists'
  try {
    written = writeTransition(dir, 'consumed', now)
  } catch (cause) {
    throw new AnvilError(ErrorCode.PreflightFailed, 'Could not reserve the application attempt.', { cause })
  }
  if (written === 'exists') {
    return { record: reservationCollisionRecord(id, inspectSetupApprovalTransition(dir), grant), reserved: false }
  }
  return {
    record: approvalRecord(
      id,
      'consumed',
      'The single application attempt is reserved. No automatic retry is allowed.',
      grant,
    ),
    reserved: true,
  }
}
