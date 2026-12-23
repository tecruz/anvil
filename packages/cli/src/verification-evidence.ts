/**
 * Versioned verification evidence: a fact about a check that ran, not a claim about a commit.
 *
 * The original evidence file was a flat array of `{ command, revision, exitCode, timestamp }`
 * rows. Those rows carry a `-dirty` suffix that describes a worktree, not an immutable tree, so
 * two different dirty states of the same commit cannot be told apart. We keep reading them as
 * legacy history, but only a version 2 record with a clean commit and a bound check plan can be
 * described as *current* verification.
 *
 * This module is pure: no process spawning, no file access, and no clock. The CLI owns the I/O
 * and the dashboard owns its own bounded reader; the contract and the verdict live here so the
 * wording cannot drift between them.
 */

import { createHash } from 'node:crypto'

export const VERIFICATION_EVIDENCE_SCHEMA = 2
export const VERIFICATION_EVIDENCE_MAX_BYTES = 64 * 1024
export const VERIFICATION_EVIDENCE_MAX_RECORDS = 20

export type LegacyEvidenceRecord = {
  command: string
  revision: string | null
  /** The reader only accepts a nonnegative safe integer: an unobserved exit has no legacy row. */
  exitCode: number
  timestamp: string
}

export type EvidenceCommand = {
  command: string
  /** Null is an honest "no exit was observed", never a zero. */
  exitCode: number | null
  exitObserved: boolean
  /** Repo-relative directory this command ran in. Present on records that bind a mixed plan. */
  dir?: string
}

export type CurrentEvidenceRecord = {
  schemaVersion: 2
  /** Claim key the check ran for; never inferred from a file name. */
  claim: string
  /** Stable key derived from the repository's Git metadata directory. */
  repository: string
  /** Commit the check ran against, or null when it could not be sampled. */
  commit: string | null
  /** True only when the worktree was clean before the first command started. */
  clean: boolean
  /** Repo-relative working directory shared by every command in the check plan. */
  cwd: string
  commands: EvidenceCommand[]
  /** Digest of cwd and the exact commands, so a changed plan cannot inherit a result. */
  planDigest: string
  startedAt: string
  completedAt: string
  outcome: 'passed' | 'failed'
}

/**
 * A bounded failure marker for an attempted verification that cannot be represented as a
 * version 2 command record, such as a run with no verify command at all.
 *
 * It carries the same identity fields as a current record plus the completion timestamp, so
 * the merge can order it against an earlier pass. It is never a verification result: readers
 * may show it as history, but it can never produce a current verdict.
 */
export type EvidenceInvalidation = {
  schemaVersion: 2
  kind: 'invalidation'
  claim: string
  repository: string
  completedAt: string
  reason: string
}

export type EvidenceRecord = LegacyEvidenceRecord | CurrentEvidenceRecord
/** Everything the evidence store may hold: a current record, legacy history, or a failure marker. */
export type EvidenceEntry = EvidenceRecord | EvidenceInvalidation
export type VerificationVerdict = 'current' | 'stale' | 'failed' | 'incomplete' | 'legacy'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false
  try {
    return new Date(value).toISOString() === value
  } catch {
    return false
  }
}

function validHex(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && new RegExp(`^[0-9a-f]{${min},${max}}$`, 'i').test(value)
}

function validBoundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

/** Repo-relative, contained directories only; an absolute path or `..` cannot be a plan cwd. */
export function validCwd(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 240) return false
  if (value === '') return true
  if (/^[/\\]|^[A-Za-z]:/.test(value)) return false
  return value.split(/[/\\]/).every((part) => part !== '' && part !== '..' && part !== '.')
}

function validCommand(value: unknown): value is EvidenceCommand {
  if (!isRecord(value)) return false
  const exitValid =
    value.exitCode === null
      ? value.exitObserved === false
      : Number.isSafeInteger(value.exitCode) &&
        (value.exitCode as number) >= 0 &&
        (value.exitCode as number) <= 0x7fffffff
  return (
    validBoundedText(value.command, 200) &&
    exitValid &&
    typeof value.exitObserved === 'boolean' &&
    (value.dir === undefined || validCwd(value.dir))
  )
}

export function isCurrentEvidenceRecord(value: unknown): value is CurrentEvidenceRecord {
  if (!isRecord(value) || value.schemaVersion !== VERIFICATION_EVIDENCE_SCHEMA) return false
  return (
    validBoundedText(value.claim, 120) &&
    validHex(value.repository, 16, 16) &&
    (value.commit === null || validHex(value.commit, 7, 64)) &&
    typeof value.clean === 'boolean' &&
    validCwd(value.cwd) &&
    Array.isArray(value.commands) &&
    value.commands.length >= 1 &&
    value.commands.length <= 20 &&
    value.commands.every(validCommand) &&
    validHex(value.planDigest, 64, 64) &&
    validTimestamp(value.startedAt) &&
    validTimestamp(value.completedAt) &&
    (value.outcome === 'passed' || value.outcome === 'failed')
  )
}

export function isLegacyEvidenceRecord(value: unknown): value is LegacyEvidenceRecord {
  if (!isRecord(value) || 'schemaVersion' in value) return false
  return (
    validBoundedText(value.command, 200) &&
    (value.revision === null ||
      (typeof value.revision === 'string' && validHex(value.revision.replace(/-dirty$/i, ''), 7, 64))) &&
    Number.isSafeInteger(value.exitCode) &&
    (value.exitCode as number) >= 0 &&
    (value.exitCode as number) <= 0x7fffffff &&
    validTimestamp(value.timestamp)
  )
}

/** Validate a bounded failure marker. It is history, never a verification result. */
export function isEvidenceInvalidation(value: unknown): value is EvidenceInvalidation {
  if (!isRecord(value) || value.schemaVersion !== VERIFICATION_EVIDENCE_SCHEMA || value.kind !== 'invalidation') {
    return false
  }
  return (
    validBoundedText(value.claim, 120) &&
    validHex(value.repository, 16, 16) &&
    validTimestamp(value.completedAt) &&
    validBoundedText(value.reason, 240)
  )
}

/** Everything a reader or writer of the store may keep. */
export function isEvidenceEntry(value: unknown): value is EvidenceEntry {
  return isCurrentEvidenceRecord(value) || isLegacyEvidenceRecord(value) || isEvidenceInvalidation(value)
}

/** A digest over the exact commands and directory, so a changed plan is a different plan. */
export function planDigestFor(cwd: string, commands: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify({ cwd, commands })).digest('hex')
}

/**
 * Digest for a plan whose commands can live in different directories.
 *
 * The single-`cwd` digest above cannot distinguish `npm test` in `ci` from the same command in
 * `packages/api`, so a mixed-directory plan needs the directory bound per command. The record
 * still carries a top-level `cwd` for older readers, but this digest is the identity the CLI
 * checks before shipping.
 */
export function planDigestForEntries(entries: readonly { cmd: string; dir: string }[]): string {
  return createHash('sha256')
    .update(JSON.stringify({ commands: entries.map((entry) => ({ cmd: entry.cmd, dir: entry.dir })) }))
    .digest('hex')
}

/**
 * Whether a record describes the given plan, ignoring the commit.
 *
 * Both the original single-directory digest and the per-directory digest are accepted, so
 * evidence written before mixed-directory plans were supported stays readable. A record that
 * names per-command directories must match every one of them, not just the first.
 */
export function evidencePlanMatches(record: EvidenceRecord, plan: readonly { cmd: string; dir: string }[]): boolean {
  if (!isCurrentEvidenceRecord(record)) return false
  const entries = plan.map((entry) => ({ cmd: entry.cmd, dir: normalizePlanDir(entry.dir) }))
  const expectedCwd = entries[0]?.dir ?? ''
  const digests = new Set<string>([planDigestForEntries(entries)])
  // The single-directory digest only describes a plan whose entries all share one
  // directory. Adding it for a mixed plan would let a record written for `web` authorize
  // the same commands moved to `api`, since the digest never saw the later directories.
  if (entries.every((entry) => entry.dir === expectedCwd)) {
    digests.add(
      planDigestFor(
        expectedCwd,
        entries.map((entry) => entry.cmd),
      ),
    )
  }
  if (!digests.has(record.planDigest)) return false
  if (!record.commands.some((command) => command.dir !== undefined)) {
    // Older evidence has one cwd and no per-command directories. It can only describe a
    // plan where every command ran in that one directory, and it must name the same
    // commands: a one-command record must not authorize a two-command plan whose digest
    // happens to be readable.
    const recordedCwd = normalizePlanDir(record.cwd)
    return (
      record.commands.length === entries.length &&
      record.commands.every((command, index) => command.command === entries[index]?.cmd) &&
      entries.every((entry) => entry.dir === recordedCwd)
    )
  }
  return (
    record.commands.length === entries.length &&
    // The digest proves the plan the record was written for, not the commands it names:
    // compare each recorded command and directory with its planned entry. A record that
    // names any directory must name every one, including an explicit '' for the root:
    // an omitted field is "not recorded", never "the repository root".
    record.commands.every(
      (command, index) =>
        command.command === entries[index]?.cmd &&
        command.dir !== undefined &&
        normalizePlanDir(command.dir) === entries[index]?.dir,
    )
  )
}

/**
 * One spelling for a repo-relative plan directory, so `a\b`, `a/b/` and `a/b` compare equal.
 * A trailing slash is dropped; the repository root is spelled `''` everywhere else.
 */
function normalizePlanDir(dir: string): string {
  return dir.replaceAll('\\', '/').replace(/\/+$/, '')
}

/** A record satisfies the plan *and* is current for the independently sampled commit. */
export function evidenceMatchesPlan(
  record: EvidenceRecord,
  plan: readonly { cmd: string; dir: string }[],
  currentCommit: string | null,
): boolean {
  return evidencePlanMatches(record, plan) && verdictFor(record, currentCommit) === 'current'
}

/**
 * The verdict is a function of the record and the commit sampled independently by the CLI.
 *
 * Absence is never a pass: a record that cannot prove a clean tree, a known commit, an observed
 * exit and the same plan is stale. A legacy row can never be current, whatever its commit says.
 */
export function verdictFor(record: EvidenceRecord, currentCommit: string | null): VerificationVerdict {
  if (!isCurrentEvidenceRecord(record)) return 'legacy'
  if (record.commit === null || !record.clean) return 'stale'
  if (currentCommit === null || record.commit.toLowerCase() !== currentCommit.toLowerCase()) return 'stale'
  if (record.commands.some((command) => !command.exitObserved || command.exitCode === null)) return 'incomplete'
  const failed = record.outcome === 'failed' || record.commands.some((command) => command.exitCode !== 0)
  return failed ? 'failed' : 'current'
}

function byteLength(records: readonly EvidenceEntry[]): number {
  return Buffer.byteLength(`${JSON.stringify(records, null, 2)}\n`)
}

/** Completion time of anything ordered: a v2 record, a marker, or a legacy row. */
function evidenceOrder(record: EvidenceEntry): string {
  if (isEvidenceInvalidation(record)) return record.completedAt
  if (isCurrentEvidenceRecord(record)) return record.completedAt
  return (record as LegacyEvidenceRecord).timestamp
}

/** A failure, an unobserved exit or a marker: the result a capped tail must not hide. */
function isFailureOrIncomplete(record: EvidenceEntry): boolean {
  if (isEvidenceInvalidation(record)) return true
  if (isCurrentEvidenceRecord(record)) {
    return (
      record.outcome === 'failed' ||
      record.commands.some((command) => !command.exitObserved || command.exitCode === null || command.exitCode !== 0)
    )
  }
  return (record as LegacyEvidenceRecord).exitCode !== 0
}

/**
 * The shared newest-record decision: newer completion wins; at the same timestamp a
 * failing or incomplete result wins over a pass, so a delayed writer cannot erase a failure.
 * Positive means `left` is preferred.
 */
export function compareEvidencePreference(left: EvidenceEntry, right: EvidenceEntry): number {
  const a = evidenceOrder(left)
  const b = evidenceOrder(right)
  if (a !== b) return a < b ? -1 : 1
  return Number(isFailureOrIncomplete(left)) - Number(isFailureOrIncomplete(right))
}

/** The preferred record, or null for an empty list. */
export function newestEvidenceRecord(records: readonly EvidenceEntry[]): EvidenceEntry | null {
  let newest: EvidenceEntry | null = null
  for (const record of records) {
    if (newest === null || compareEvidencePreference(record, newest) > 0) newest = record
  }
  return newest
}

/**
 * Keep the bounded tail, prefer displayable records and real facts over rejected rows.
 *
 * Completion order wins over claim order: a record written later describes a later check. A
 * same-millisecond tie keeps the failure so a capped tail cannot hide the interesting outcome.
 */
export function selectVerificationRecords(all: readonly EvidenceEntry[]): EvidenceEntry[] {
  const displayable = (record: EvidenceEntry): boolean =>
    isCurrentEvidenceRecord(record) || isLegacyEvidenceRecord(record) || isEvidenceInvalidation(record)
  // Ascending preference: oldest (and, at one timestamp, a pass) first, so `slice(-N)`
  // keeps the newest result and a failure survives the retention boundary.
  const ordered = [...all].sort(compareEvidencePreference)
  const valid = ordered.filter(displayable)
  const incomplete = ordered.filter((record) => !displayable(record))
  const validKept = valid.slice(-VERIFICATION_EVIDENCE_MAX_RECORDS)
  const quota = VERIFICATION_EVIDENCE_MAX_RECORDS - validKept.length
  const incompleteKept = quota > 0 ? incomplete.slice(-quota) : []
  let records = [...validKept, ...incompleteKept].sort(compareEvidencePreference)
  while (byteLength(records) > VERIFICATION_EVIDENCE_MAX_BYTES && records.length > 0) {
    const rejected = records.findIndex((record) => !displayable(record))
    records = rejected >= 0 ? records.filter((_, index) => index !== rejected) : records.slice(1)
  }
  return records
}

/** Repository plus claim: the identity a newer record supersedes. Legacy rows have none. */
function evidenceIdentity(record: EvidenceEntry): { repository: string; claim: string } | null {
  if (isCurrentEvidenceRecord(record) || isEvidenceInvalidation(record)) {
    return { repository: record.repository, claim: record.claim }
  }
  return null
}

/**
 * Merge one run's records into what the store already holds.
 *
 * Records are grouped by repository and claim, and only the newest completion survives for
 * each identity -- a pass is never kept beside a newer failure, and a same-timestamp tie
 * keeps the failure. A marker supersedes an earlier pass and a later pass supersedes the
 * marker. Claims this run did not touch keep their records, so a filtered `--key` run or one
 * that verified nothing cannot erase another claim's evidence. Legacy rows have no claim
 * field and stay as history. The result is bounded by {@link selectVerificationRecords}.
 */
export function mergeVerificationRecords(
  existing: readonly EvidenceEntry[],
  fresh: readonly EvidenceEntry[],
): EvidenceEntry[] {
  const winners = new Map<string, EvidenceEntry>()
  const unbound: EvidenceEntry[] = []
  for (const record of [...existing, ...fresh]) {
    const identity = evidenceIdentity(record)
    if (identity === null) {
      unbound.push(record)
      continue
    }
    const key = `${identity.repository}\u0000${identity.claim}`
    const current = winners.get(key)
    if (current === undefined || compareEvidencePreference(record, current) > 0) winners.set(key, record)
  }
  return selectVerificationRecords([...unbound, ...winners.values()])
}
