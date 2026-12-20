/**
 * What the dispatch page may be offered, from hostile or incomplete snapshots.
 *
 * A selection is the only thing the browser can name, so every refusal here is a
 * containment property: a claim from another repository, an unverified worktree, a
 * malformed row or a failed source must never become selectable.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { type Claim, writeClaims } from '@anvil/worktrees'
import {
  buildDispatchSelections,
  type DispatchSelection,
  verifyRegisteredClaim,
} from '../src/office/dispatch-selections.ts'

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
  // A real claim worktree has Git metadata: the live branch check reads HEAD from it.
  execFileSync('git', ['init', '--quiet', '--initial-branch=gh-42-fix', worktree], { stdio: 'pipe' })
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

function snapshot(crew: unknown[], crewSource: Record<string, unknown> = {}, root = process.cwd()): OfficeSnapshot {
  return {
    schemaVersion: 1,
    snapshotAt: AT,
    slots: [
      {
        name: 'anvil',
        status: 'validated',
        configuredRoot: root,
        canonicalRoot: root,
        reason: null,
        youthAcademy: false,
        identity: { owner: 'tecruz', repo: 'anvil', source: 'configured' },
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

describe('revalidating the registered claim before a launch', () => {
  const claim = (overrides: Partial<Claim> = {}): Claim => ({
    key: 'gh-42',
    branch: 'gh-42-fix',
    baseBranch: 'main',
    baseRef: 'main',
    worktreePath: worktree,
    worktreeId: null,
    ticket: { provider: 'github', id: '42', key: 'gh-42' },
    state: 'active',
    createdAt: '2026-12-17T09:00:00.000Z',
    ...overrides,
  })

  function registered(overrides: Partial<Claim> = {}): { root: string; selection: DispatchSelection } {
    const root = temp('anvil-claim-registry-')
    writeClaims(root, { schemaVersion: 1, claims: [claim(overrides)] })
    const selection = [...buildDispatchSelections(snapshot([row()], {}, root)).selections.values()][0]
    assert.ok(selection, 'the fixture claim must be selectable')
    return { root, selection }
  }

  test('a matching claim passes', () => {
    const { selection } = registered()
    assert.deepEqual(verifyRegisteredClaim(selection), { ok: true })
  })

  test('a released or missing claim is refused', () => {
    const { root, selection } = registered()
    writeClaims(root, { schemaVersion: 1, claims: [] })
    const check = verifyRegisteredClaim(selection)
    assert.equal(check.ok, false)
    assert.equal(check.ok === false ? check.code : null, 'claim-not-registered')
  })

  test('an inactive claim, a moved branch or a changed ticket is refused by name', () => {
    const inactive = registered({ state: 'released' })
    const branch = registered({ branch: 'other' })
    const ticket = registered({ ticket: { provider: 'github', id: '99', key: 'gh-99' } })
    const code = (selection: DispatchSelection): string | null => {
      const check = verifyRegisteredClaim(selection)
      return check.ok ? null : check.code
    }
    assert.equal(code(inactive.selection), 'claim-not-active')
    assert.equal(code(branch.selection), 'claim-branch-changed')
    assert.equal(code(ticket.selection), 'claim-ticket-changed')
  })

  test('a worktree that now names another directory is refused', () => {
    const other = join(temp('anvil-claim-other-'), 'wt')
    mkdirSync(other)
    const { selection } = registered({ worktreePath: other })
    const check = verifyRegisteredClaim(selection)
    assert.equal(check.ok === false ? check.code : null, 'claim-worktree-changed')
  })

  test('a branch switched in place is refused, even though the directory instance is unchanged', () => {
    // The registry still says gh-42-fix, but the checkout was switched to another branch.
    // Path and inode are identical, so only reading HEAD can see it.
    const root = temp('anvil-claim-switch-')
    const switched = join(root, 'wt')
    mkdirSync(switched)
    execFileSync('git', ['init', '--quiet', '--initial-branch=gh-42-fix', switched], { stdio: 'pipe' })
    writeClaims(root, { schemaVersion: 1, claims: [claim({ worktreePath: switched })] })
    const selection = [
      ...buildDispatchSelections(snapshot([row({ worktree: switched })], {}, root)).selections.values(),
    ][0]
    assert.ok(selection)
    assert.deepEqual(verifyRegisteredClaim(selection), { ok: true })
    execFileSync('git', ['switch', '--quiet', '--create', 'other'], { cwd: switched, stdio: 'pipe' })
    const check = verifyRegisteredClaim(selection)
    assert.equal(check.ok === false ? check.code : null, 'claim-worktree-branch-changed')
  })

  test('HEAD is read as a bounded regular file, never through a link', () => {
    const root = temp('anvil-claim-head-')
    const wt = join(root, 'wt')
    mkdirSync(wt)
    execFileSync('git', ['init', '--quiet', '--initial-branch=gh-42-fix', wt], { stdio: 'pipe' })
    writeClaims(root, { schemaVersion: 1, claims: [claim({ worktreePath: wt })] })
    const selection = [...buildDispatchSelections(snapshot([row({ worktree: wt })], {}, root)).selections.values()][0]
    assert.ok(selection)
    assert.deepEqual(verifyRegisteredClaim(selection), { ok: true })
    const head = join(wt, '.git', 'HEAD')
    const outside = join(root, 'outside-head')
    writeFileSync(outside, 'ref: refs/heads/gh-42-fix\n')
    rmSync(head)
    symlinkSync(outside, head)
    const linked = verifyRegisteredClaim(selection)
    assert.equal(linked.ok === false ? linked.code : null, 'claim-worktree-head-unreadable')
    // An oversized HEAD is refused rather than read into memory.
    rmSync(head)
    writeFileSync(head, 'x'.repeat(8 * 1024))
    const huge = verifyRegisteredClaim(selection)
    assert.equal(huge.ok === false ? huge.code : null, 'claim-worktree-head-unreadable')
  })

  test('a recorded agent that is alive or of unknown liveness is refused', () => {
    const alive = registered({ agent: { runner: 'opencode', pid: process.pid } })
    const aliveCheck = verifyRegisteredClaim(alive.selection)
    assert.equal(aliveCheck.ok === false ? aliveCheck.code : null, 'claim-agent-alive')
    const unknownCheck = verifyRegisteredClaim(alive.selection, { probe: () => 'unknown' })
    assert.equal(unknownCheck.ok === false ? unknownCheck.code : null, 'claim-agent-unknown')
    const deadCheck = verifyRegisteredClaim(alive.selection, { probe: () => 'dead' })
    assert.deepEqual(deadCheck, { ok: true }, 'a recorded agent that is gone does not block')
  })
})
