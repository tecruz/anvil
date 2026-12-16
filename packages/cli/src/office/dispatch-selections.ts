/**
 * Office dispatch selections (Phase C, enablement wiring).
 *
 * A selection is the only thing the page can name: an opaque, server-issued id for one
 * claim in one validated slot. Everything an order needs - the canonical root, the claim,
 * the branch, the ticket - is resolved server-side from the snapshot the page is already
 * showing, never from the request (ADR-0030).
 *
 * The worktree instance identity (`dev:ino`) is captured here and re-proven on submit.
 * Path-and-branch equality is not enough: a worktree deleted and recreated at the same
 * path and branch is a different instance (ADR-0030, ADR-0033).
 */

import { createHash } from 'node:crypto'
import type { OfficeDispatchSelection, OfficeSnapshot } from '@anvil/dashboard'
import { OFFICE_SLOT_IDENTITIES } from '@anvil/dashboard'
import {
  type ClaimWorktreeRootIdentity,
  captureClaimWorktreeRootIdentity,
  verifyClaimWorktreeRootIdentity,
} from '@anvil/worktrees'

/** A selectable claim: what the page names, plus what submit re-proves. */
export interface DispatchSelection extends OfficeDispatchSelection {
  /** The captured worktree instance identity. Never sent to the page. */
  rootIdentity: ClaimWorktreeRootIdentity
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
    const identity = OFFICE_SLOT_IDENTITIES[slot.name]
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
      if (ticket.repository !== null && ticket.repository !== `${identity.owner}/${identity.repo}`) {
        refuse('the ticket belongs to another repository')
        continue
      }
      if (worktree === null) {
        refuse('the claim has no worktree path')
        continue
      }
      const rootIdentity = captureClaimWorktreeRootIdentity(worktree)
      if (rootIdentity === null || rootIdentity.dev === null || rootIdentity.ino === null) {
        refuse('the worktree instance identity cannot be captured on this host')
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
  if (!verifyClaimWorktreeRootIdentity(selection.rootIdentity)) {
    return { ok: false, reason: 'the worktree instance changed since the selection was made' }
  }
  return { ok: true }
}
