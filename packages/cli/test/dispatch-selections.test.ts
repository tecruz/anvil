/**
 * What the dispatch page may be offered, from hostile or incomplete snapshots.
 *
 * A selection is the only thing the browser can name, so every refusal here is a
 * containment property: a claim from another repository, an unverified worktree, a
 * malformed row or a failed source must never become selectable.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { buildDispatchSelections } from '../src/office/dispatch-selections.ts'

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
  worktree = join(temp('anvil-selections-worktree-'), 'wt')
  mkdirSync(worktree)
})

const AT = '2026-12-17T10:00:00.000Z'

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function snapshot(crew: unknown[], crewSource: Record<string, unknown> = {}): OfficeSnapshot {
  return {
    schemaVersion: 1,
    snapshotAt: AT,
    slots: [
      {
        name: 'anvil',
        status: 'validated',
        configuredRoot: process.cwd(),
        canonicalRoot: process.cwd(),
        reason: null,
        youthAcademy: false,
        sources: {
          doctor: { status: 'ok', data: {}, error: null, argv: [], cwd: '/repo', snapshotAt: AT },
          plan: { status: 'ok', data: {}, error: null, argv: [], cwd: '/repo', snapshotAt: AT },
          crewStatus: {
            status: 'ok',
            data: { crew },
            error: null,
            argv: [],
            cwd: '/repo',
            snapshotAt: AT,
            ...crewSource,
          },
        },
      },
    ],
    themeId: null,
    notices: [],
  }
}

function refused(snapshotValue: OfficeSnapshot): string {
  const built = buildDispatchSelections(snapshotValue)
  assert.equal(built.selections.size, 0, 'nothing may be selectable')
  return built.refused.map((entry) => entry.reason).join('\n')
}

describe('hostile or incomplete dispatch snapshots', () => {
  test('a ticket from another repository is refused', () => {
    const reason = refused(
      snapshot([row({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'evil/anvil' } })]),
    )
    assert.match(reason, /another repository/)
  })

  test('a claim without a bounded ticket reference is refused', () => {
    assert.match(refused(snapshot([row({ ticketRef: null })])), /no bounded ticket reference/)
    assert.match(refused(snapshot([row({ ticketRef: { provider: 'github' } })])), /no bounded ticket reference/)
  })

  test('an unsupported provider is refused, by name', () => {
    const reason = refused(snapshot([row({ ticketRef: { provider: 'jira', id: 'PROJ-1', key: 'PROJ-1' } })]))
    assert.match(reason, /jira provider is not supported/)
  })

  test('an absent or unverified worktree is refused', () => {
    assert.match(refused(snapshot([row({ present: false })])), /worktree is absent/)
    assert.match(refused(snapshot([row({ worktreeMembership: 'unavailable' })])), /membership could not be verified/)
    assert.match(refused(snapshot([row({ worktree: null })])), /no worktree path/)
  })

  test('a worktree whose instance identity cannot be captured is refused', () => {
    const reason = refused(snapshot([row({ worktree: join(temp('anvil-selections-missing-'), 'gone') })]))
    assert.match(reason, /instance identity cannot be proven/)
  })

  test('a failed crew source is a refusal with a reason, not an empty set', () => {
    const built = buildDispatchSelections(
      snapshot([], { status: 'failed', data: null, error: 'gh is not authenticated' }),
    )
    assert.equal(built.selections.size, 0)
    assert.equal(built.refused[0]?.claimKey, null)
    assert.match(built.refused[0]?.reason ?? '', /did not run or did not answer/)
  })

  test('a malformed crew row is refused, not dropped', () => {
    const reason = refused(snapshot([42]))
    assert.match(reason, /malformed/)
  })

  test('a valid claim is the only thing offered, and it carries no page-visible identity', () => {
    const built = buildDispatchSelections(snapshot([row()]))
    assert.equal(built.selections.size, 1)
    assert.deepEqual(built.refused, [])
    const selection = [...built.selections.values()][0]
    assert.ok(selection)
    assert.equal(selection.claimKey, 'gh-42')
    assert.ok(selection.rootIdentity.path !== '')
  })
})
