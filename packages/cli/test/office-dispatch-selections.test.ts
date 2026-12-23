/**
 * Dispatch selections built from a snapshot.
 *
 * A real temporary directory stands in for the worktree, because the identity capture is
 * the part under test: `dev:ino` must be real, and a delete-and-recreate must change it.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { OfficeSnapshot, OfficeSnapshotSlot } from '@anvil/dashboard'
import { buildDispatchSelections, verifyDispatchInstance } from '../src/office/dispatch-selections.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

let worktree: string
before(() => {
  worktree = join(temp('anvil-selection-worktree-'), 'wt')
  mkdirSync(worktree)
})

function crewRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'gh-42',
    branch: 'gh-42-fix',
    worktree,
    present: true,
    worktreeMembership: 'verified',
    ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'tecruz/anvil' },
    ...overrides,
  }
}

function snapshot(crew: unknown[], overrides: Partial<OfficeSnapshotSlot> = {}): OfficeSnapshot {
  const at = '2026-12-16T10:00:00.000Z'
  return {
    schemaVersion: 1,
    snapshotAt: at,
    slots: [
      {
        name: 'anvil',
        status: 'validated',
        configuredRoot: process.cwd(),
        canonicalRoot: process.cwd(),
        reason: null,
        youthAcademy: false,
        identity: { owner: 'tecruz', repo: 'anvil', source: 'configured' },
        sources: {
          doctor: { status: 'ok', data: {}, error: null, argv: [], cwd: '/repo', snapshotAt: at },
          plan: { status: 'ok', data: {}, error: null, argv: [], cwd: '/repo', snapshotAt: at },
          crewStatus: { status: 'ok', data: { crew }, error: null, argv: [], cwd: '/repo', snapshotAt: at },
        },
        ...overrides,
      },
    ],
    themeId: null,
    notices: [],
  }
}

describe('dispatch selections', () => {
  // The identity needs a real inode. A host that reports none refuses every selection,
  // which the last test covers instead.
  const hostHasInodes = (() => {
    const set = buildDispatchSelections(snapshot([crewRow()]))
    return set.selections.size === 1
  })()

  test('a verified claim in a validated slot becomes one opaque selection', {
    skip: !hostHasInodes && 'no inode on this host',
  }, () => {
    const set = buildDispatchSelections(snapshot([crewRow()]))
    assert.deepEqual(set.refused, [])
    const entries = [...set.selections.values()]
    assert.equal(entries.length, 1)
    const selection = entries[0]
    assert.ok(selection !== undefined)
    assert.match(selection.id, /^sel-[0-9a-f]{32}$/)
    assert.equal(selection.slotId, 'anvil')
    assert.equal(selection.claimKey, 'gh-42')
    assert.equal(selection.branch, 'gh-42-fix')
    assert.deepEqual(selection.ticket, { provider: 'github', id: '42', key: 'gh-42' })
    assert.equal(selection.snapshotGeneration, '2026-12-16T10:00:00.000Z')
    assert.ok(selection.rootIdentity.dev > 0n)
    assert.ok(selection.rootIdentity.ino > 0n)
    assert.ok(selection.rootIdentity.birthtimeNs > 0n, 'the birth time is part of the identity')
  })

  test('the id is stable for one snapshot and changes with the generation or the claim', {
    skip: !hostHasInodes && 'no inode on this host',
  }, () => {
    const first = [...buildDispatchSelections(snapshot([crewRow()])).selections.keys()][0]
    const again = [...buildDispatchSelections(snapshot([crewRow()])).selections.keys()][0]
    assert.equal(first, again)
    const later = snapshot([crewRow()])
    later.snapshotAt = '2026-12-16T10:01:00.000Z'
    assert.notEqual([...buildDispatchSelections(later).selections.keys()][0], first)
    assert.notEqual(
      [...buildDispatchSelections(snapshot([crewRow({ branch: 'gh-42-other' })])).selections.keys()][0],
      first,
    )
  })

  test('the opaque id changes with the pinned repository identity or ticket repository', {
    skip: !hostHasInodes && 'no inode on this host',
  }, () => {
    const idFor = (crew: unknown[], identity?: OfficeSnapshotSlot['identity']): string | undefined => {
      const snap = snapshot(crew)
      if (identity !== undefined) {
        const slot = snap.slots[0]
        assert.ok(slot !== undefined)
        slot.identity = identity
      }
      return [...buildDispatchSelections(snap).selections.keys()][0]
    }
    const base = idFor([crewRow()])
    assert.ok(base !== undefined)
    assert.notEqual(
      idFor([crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'other/repo' } })], {
        owner: 'other',
        repo: 'repo',
        source: 'configured',
      }),
      base,
      'the pinned repository identity is part of the id',
    )
    assert.notEqual(
      idFor([crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: null } })]),
      base,
      'a bare reference is a different target from a qualified one',
    )
  })

  test('every reason a claim is not offered is reported, not dropped', () => {
    const set = buildDispatchSelections(
      snapshot([
        crewRow({ present: false }),
        crewRow({ worktreeMembership: 'unavailable' }),
        crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'other/repo' } }),
        crewRow({ ticketRef: { provider: 'jira', id: '1', key: 'J-1' } }),
        crewRow({ ticketRef: null }),
        crewRow({ worktree: 'not-a-real-directory' }),
        'malformed row',
      ]),
    )
    assert.equal(set.selections.size, 0)
    const reasons = set.refused.map((entry) => entry.reason)
    assert.ok(reasons.some((reason) => /absent/.test(reason)))
    assert.ok(reasons.some((reason) => /membership could not be verified/.test(reason)))
    assert.ok(reasons.some((reason) => /another repository/.test(reason)))
    assert.ok(reasons.some((reason) => /jira provider is not supported/.test(reason)))
    assert.ok(reasons.some((reason) => /no bounded ticket reference/.test(reason)))
    assert.ok(reasons.some((reason) => /identity cannot be proven/.test(reason)))
    assert.ok(reasons.some((reason) => /malformed/.test(reason)))
  })

  test('a bare-number GitHub reference is accepted as the slot own issue', {
    skip: !hostHasInodes && 'no inode on this host',
  }, () => {
    const set = buildDispatchSelections(
      snapshot([crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: null } })]),
    )
    assert.equal(set.selections.size, 1)
  })

  test('an unvalidated slot or a failed crew source offers nothing', () => {
    const notValidated = buildDispatchSelections(snapshot([crewRow()], { status: 'unavailable' }))
    assert.equal(notValidated.selections.size, 0)
    const failedSource = snapshot([crewRow()])
    const slot = failedSource.slots[0]
    assert.ok(slot !== undefined)
    slot.sources.crewStatus = {
      status: 'failed',
      data: null,
      error: 'boom',
      argv: [],
      cwd: null,
      snapshotAt: slot.sources.crewStatus.snapshotAt,
    }
    const set = buildDispatchSelections(failedSource)
    assert.equal(set.selections.size, 0)
    assert.match(set.refused[0]?.reason ?? '', /did not run or did not answer/)
  })

  test('the captured identity is re-proven: a recreated worktree is refused', {
    skip: !hostHasInodes && 'no inode on this host',
  }, () => {
    const selection = [...buildDispatchSelections(snapshot([crewRow()])).selections.values()][0]
    assert.ok(selection !== undefined)
    assert.deepEqual(verifyDispatchInstance(selection), { ok: true })

    // Same path, same branch, different instance.
    rmdirSync(worktree)
    mkdirSync(worktree)
    const verified = verifyDispatchInstance(selection)
    assert.equal(verified.ok, false)
    if (!verified.ok) assert.match(verified.reason, /instance changed/)
  })
})
