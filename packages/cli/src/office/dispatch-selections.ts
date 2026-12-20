/**
 * Office dispatch selections (Phase C, enablement wiring).
 *
 * A selection is the only thing the page can name: an opaque, server-issued id for one
 * claim in one validated slot. Everything an order needs - the canonical root, the claim,
 * the branch, the ticket - is resolved server-side from the snapshot the page is already
 * showing, never from the request (ADR-0030).
 *
 * The worktree instance identity is captured here and re-proven on submit.
 * Path-and-branch equality is not enough: a worktree deleted and recreated at the same
 * path and branch is a different instance (ADR-0030, ADR-0033).
 */

import { createHash } from 'node:crypto'
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { OfficeDispatchSelection, OfficeSnapshot } from '@anvil/dashboard'
import { claimAgentPid, readClaims } from '@anvil/worktrees'
import { probeProcessLiveness } from '@anvil/worktrees/crew'

/**
 * A worktree instance, captured at selection time and re-proven on submit.
 *
 * `dev:ino` alone is not an instance identity: ext4 reuses a freed inode, so a worktree
 * deleted and recreated at the same path and branch was observed in CI to keep the same
 * device and inode. The birth time is therefore part of the identity, and a filesystem
 * that cannot report one is refused rather than trusted on path and inode.
 */
export interface WorktreeInstanceIdentity {
  /** Canonical worktree root. */
  path: string
  dev: bigint
  ino: bigint
  birthtimeNs: bigint
}

/** A selectable claim: what the page names, plus what submit re-proves. */
export interface DispatchSelection extends OfficeDispatchSelection {
  /** The captured worktree instance identity. Never sent to the page. */
  rootIdentity: WorktreeInstanceIdentity
}

/** Why a claim that appeared on the board is not selectable. */
export interface RefusedClaim {
  slotId: string
  claimKey: string | null
  reason: string
}

export interface DispatchSelectionSet {
  /** The snapshot this set was built from; a refresh replaces the whole set. */
  generation: string
  selections: ReadonlyMap<string, DispatchSelection>
  refused: RefusedClaim[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** Opaque and deterministic: the page never learns anything from the id's structure. */
function selectionId(parts: readonly (string | null)[]): string {
  return `sel-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`
}

/**
 * Capture a worktree instance, or null when one cannot be proven.
 *
 * Refused when the path is not a real directory, is reached as a link, reports a zero
 * inode (a filesystem with no identity) or a zero birth time (a filesystem that cannot
 * tell a recreated directory from the old one).
 */
function captureInstance(path: string): WorktreeInstanceIdentity | null {
  let canonical: string
  try {
    canonical = realpathSync.native(path)
  } catch {
    return null
  }
  let stat: BigIntStats
  try {
    stat = lstatSync(canonical, { bigint: true })
  } catch {
    return null
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null
  if (stat.ino === 0n || stat.birthtimeNs === 0n) return null
  return { path: canonical, dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs }
}

/**
 * Re-prove that the selected worktree is still the same instance.
 *
 * Every field must match: a different canonical path, device, inode or birth time is a
 * different worktree, however equal its path and branch look.
 */
function verifyInstance(identity: WorktreeInstanceIdentity): boolean {
  const now = captureInstance(identity.path)
  if (now === null) return false
  return (
    now.path === identity.path &&
    now.dev === identity.dev &&
    now.ino === identity.ino &&
    now.birthtimeNs === identity.birthtimeNs
  )
}

/**
 * Build the selectable set from one snapshot.
 *
 * Conservative by construction: a claim is offered only when its slot is validated with a
 * canonical root, its crew row is present and its worktree membership was verified, its
 * ticket is a GitHub reference that belongs to the slot's repository (or a bare number),
 * and its worktree instance identity can actually be captured with a device and inode. Every
 * other claim is refused with a reason rather than silently dropped.
 */
export function buildDispatchSelections(snapshot: OfficeSnapshot): DispatchSelectionSet {
  const selections = new Map<string, DispatchSelection>()
  const refused: RefusedClaim[] = []
  const generation = snapshot.snapshotAt

  for (const slot of snapshot.slots) {
    if (slot.status !== 'validated' || slot.canonicalRoot === null) continue
    const crew = slot.sources.crewStatus
    if (crew.status !== 'ok' || !isRecord(crew.data) || !Array.isArray(crew.data.crew)) {
      refused.push({
        slotId: slot.name,
        claimKey: null,
        reason: 'the crew status source did not run or did not answer',
      })
      continue
    }
    // The identity the snapshot validated: an operator-configured one, or the checkout's
    // detected origin. No table of repository names lives here any more (ADR-0034).
    const identity = slot.identity ?? null
    if (identity === null) {
      refused.push({
        slotId: slot.name,
        claimKey: null,
        reason: 'the slot has no GitHub identity, so a ticket cannot be matched to it',
      })
      continue
    }
    for (const row of crew.data.crew) {
      if (!isRecord(row)) {
        refused.push({ slotId: slot.name, claimKey: null, reason: 'a crew row is malformed' })
        continue
      }
      const claimKey = text(row.key)
      const refuse = (reason: string): void => {
        refused.push({ slotId: slot.name, claimKey, reason })
      }
      const branch = text(row.branch)
      const worktree = text(row.worktree)
      if (claimKey === null || branch === null) {
        refuse('the claim has no key or branch')
        continue
      }
      if (row.present !== true) {
        refuse('the worktree is absent')
        continue
      }
      if (row.worktreeMembership !== 'verified') {
        refuse('the worktree membership could not be verified')
        continue
      }
      const ticketRef = row.ticketRef
      const ticket = isRecord(ticketRef)
        ? {
            provider: text(ticketRef.provider),
            id: text(ticketRef.id),
            key: text(ticketRef.key),
            repository: text(ticketRef.repository),
          }
        : null
      if (ticket === null || ticket.provider === null || ticket.id === null || ticket.key === null) {
        refuse('the claim has no bounded ticket reference')
        continue
      }
      if (ticket.provider !== 'github') {
        refuse(`the ${ticket.provider} provider is not supported for dispatch`)
        continue
      }
      if (
        ticket.repository !== null &&
        ticket.repository.toLowerCase() !== `${identity.owner}/${identity.repo}`.toLowerCase()
      ) {
        refuse('the ticket belongs to another repository')
        continue
      }
      if (worktree === null) {
        refuse('the claim has no worktree path')
        continue
      }
      const rootIdentity = captureInstance(worktree)
      if (rootIdentity === null) {
        refuse('the worktree instance identity cannot be proven on this host')
        continue
      }
      const id = selectionId([generation, slot.name, slot.canonicalRoot, claimKey, branch, ticket.provider, ticket.id])
      selections.set(id, {
        id,
        snapshotGeneration: generation,
        slotId: slot.name,
        repositoryRoot: slot.canonicalRoot,
        claimKey,
        branch,
        ticket: { provider: ticket.provider, id: ticket.id, key: ticket.key },
        rootIdentity,
      })
    }
  }

  return { generation, selections, refused }
}

/**
 * Re-prove a selection immediately before it is used.
 *
 * The worktree must still be the same instance (same device and inode at the same canonical
 * path) and still under the slot's canonical root. Any change is a refusal, never a
 * retarget.
 */
export function verifyDispatchSelection(selection: DispatchSelection): { ok: true } | { ok: false; reason: string } {
  if (!verifyInstance(selection.rootIdentity)) {
    return { ok: false, reason: 'the worktree instance changed since the selection was made' }
  }
  return { ok: true }
}

export type DispatchClaimCheck = { ok: true } | { ok: false; code: string; reason: string }

/**
 * The branch the worktree actually has checked out, read from its own Git metadata.
 *
 * The registry records the branch a claim was created on, but nothing stops an operator
 * (or another agent) from switching the checkout in place, which keeps the same directory
 * instance. Reading HEAD is process-free and follows a linked worktree's `.git` file to its
 * private gitdir; a detached HEAD, a missing file or a link is an unreadable answer, never
 * a guess. `gitDirFromMetadata` cannot be used here because it resolves the *common* gitdir,
 * whose HEAD belongs to the main worktree.
 */
function checkedOutBranch(worktree: string): string | null {
  const dotGit = join(worktree, '.git')
  let info: ReturnType<typeof lstatSync>
  try {
    info = lstatSync(dotGit)
  } catch {
    return null
  }
  if (info.isSymbolicLink()) return null
  let gitDir = dotGit
  if (info.isFile()) {
    const pointer = readBoundedMetadata(dotGit)
    if (pointer === null) return null
    const match = /^gitdir:\s*(.+)$/im.exec(pointer)
    if (match === null) return null
    const named = (match[1] as string).trim()
    gitDir = isAbsolute(named) ? named : join(worktree, named)
  } else if (!info.isDirectory()) {
    return null
  }
  // The named metadata destination is used only as a real directory; HEAD inside it is a
  // bounded regular file, never a link and never read past the bound.
  try {
    const target = lstatSync(gitDir)
    if (target.isSymbolicLink() || !target.isDirectory()) return null
  } catch {
    return null
  }
  const head = readBoundedMetadata(join(gitDir, 'HEAD'))
  if (head === null) return null
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head.trim())
  return ref === null ? null : (ref[1] as string).trim()
}

/** The largest Git metadata file (HEAD, a gitdir pointer) this reader accepts. */
const MAX_GIT_METADATA_BYTES = 4 * 1024

/**
 * Read one bounded regular metadata file without following a link.
 *
 * lstat and open are two lookups, so the descriptor is checked against the inspected file
 * afterwards: O_NOFOLLOW refuses a link swapped in between, and O_NONBLOCK keeps a FIFO
 * from blocking before that check. The read itself is capped, so a file that grows after
 * the check cannot consume unbounded memory either.
 */
function readBoundedMetadata(path: string): string | null {
  let fd: number | undefined
  try {
    const inspected = lstatSync(path)
    if (inspected.isSymbolicLink() || !inspected.isFile() || inspected.size > MAX_GIT_METADATA_BYTES) return null
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== inspected.dev || opened.ino !== inspected.ino) return null
    const buffer = Buffer.alloc(MAX_GIT_METADATA_BYTES + 1)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    if (read > MAX_GIT_METADATA_BYTES) return null
    return buffer.toString('utf8', 0, read)
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Re-prove a selection against the live claim registry and the worktree itself,
 * immediately before launch.
 *
 * The snapshot is a picture from before the order existed. Between it and the spawn, the
 * claim can be released, its branch switched, its worktree recreated or an agent started
 * in it, and a launch into that is at best wasted and at worst concurrent with another
 * agent. The instance check above catches a recreated directory; this catches the registry
 * facts around it and the branch actually checked out. A recorded agent PID that is alive
 * or cannot be probed is refused (ADR-0030): two agents in one worktree is exactly what
 * the block and this check exist to prevent. No recorded PID means no agent was started
 * through `crew`, not "unknown".
 */
export function verifyRegisteredClaim(
  selection: DispatchSelection,
  options: { probe?: (pid: number) => 'alive' | 'dead' | 'unknown' } = {},
): DispatchClaimCheck {
  let claims: ReturnType<typeof readClaims>
  try {
    claims = readClaims(selection.repositoryRoot)
  } catch (error) {
    return {
      ok: false,
      code: 'claim-registry-unreadable',
      reason: `the claim registry cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const claim = claims.claims.find((entry) => entry.key === selection.claimKey)
  if (claim === undefined) {
    return { ok: false, code: 'claim-not-registered', reason: 'the claim is no longer in the registry' }
  }
  if (claim.state !== 'active') {
    return { ok: false, code: 'claim-not-active', reason: `the claim is ${claim.state}` }
  }
  if (claim.branch !== selection.branch) {
    return {
      ok: false,
      code: 'claim-branch-changed',
      reason: `the claim branch is ${claim.branch}, not ${selection.branch}`,
    }
  }
  let path: string
  try {
    path = realpathSync.native(claim.worktreePath)
  } catch {
    return { ok: false, code: 'claim-worktree-gone', reason: 'the claim worktree no longer exists' }
  }
  if (path !== selection.rootIdentity.path) {
    return { ok: false, code: 'claim-worktree-changed', reason: 'the claim now names a different worktree' }
  }
  // The registry's branch is what the claim was created with; HEAD is what a command in
  // this directory would actually run on. A switch in place keeps the instance, so the
  // instance check alone cannot see it.
  const checkedOut = checkedOutBranch(path)
  if (checkedOut === null) {
    return {
      ok: false,
      code: 'claim-worktree-head-unreadable',
      reason: 'the claim worktree has no readable branch (missing metadata or detached HEAD)',
    }
  }
  if (checkedOut !== selection.branch) {
    return {
      ok: false,
      code: 'claim-worktree-branch-changed',
      reason: `the claim worktree is on ${checkedOut}, not ${selection.branch}`,
    }
  }
  const ticket = selection.ticket
  if (
    ticket !== null &&
    (claim.ticket.provider !== ticket.provider || claim.ticket.id !== ticket.id || claim.ticket.key !== ticket.key)
  ) {
    return { ok: false, code: 'claim-ticket-changed', reason: 'the claim ticket reference changed' }
  }
  const pid = claimAgentPid(claim)
  if (pid !== null) {
    const liveness = (options.probe ?? probeProcessLiveness)(pid)
    if (liveness === 'alive') {
      return { ok: false, code: 'claim-agent-alive', reason: `an agent is still running (pid ${pid})` }
    }
    if (liveness === 'unknown') {
      return {
        ok: false,
        code: 'claim-agent-unknown',
        reason: `the liveness of the recorded agent (pid ${pid}) is unknown`,
      }
    }
  }
  return { ok: true }
}
