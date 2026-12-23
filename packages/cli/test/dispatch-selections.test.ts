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
import { git } from '@anvil/git'
import { type Claim, writeClaims } from '@anvil/worktrees'
import {
  buildDispatchSelections,
  type DispatchSelection,
  verifyDispatchRepository,
  verifyDispatchSelection,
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

  test('a recorded live or indeterminate agent is refused, never selectable', () => {
    assert.match(refused(snapshot([row({ agentPid: process.pid, agentAlive: true })])), /still running/)
    assert.match(refused(snapshot([row({ agentPid: process.pid, agentAlive: null })])), /liveness.*unknown/)
    assert.match(refused(snapshot([row({ agentPid: process.pid })])), /liveness.*unknown/)
    assert.match(refused(snapshot([row({ agentPid: 'not-a-pid', agentAlive: false })])), /malformed/)
    assert.match(refused(snapshot([row({ agentPid: 0, agentAlive: false })])), /malformed/)
    assert.match(refused(snapshot([row({ agentPidState: 'malformed' })])), /malformed/)
  })

  test('a pending launch and an explicitly inactive claim are refused', () => {
    assert.match(refused(snapshot([row({ launchPending: true })])), /launch is pending/)
    assert.match(refused(snapshot([row({ state: 'released' })])), /claim is released/)
    assert.match(refused(snapshot([row({ state: 'shipped' })])), /claim is shipped/)
  })

  test('a recorded agent proven dead, and no recorded agent at all, stay eligible', () => {
    for (const overrides of [
      { agentPid: 999_999, agentAlive: false },
      { agentPid: null, agentAlive: null },
    ]) {
      const built = buildDispatchSelections(snapshot([row(overrides)]))
      assert.equal(built.selections.size, 1, JSON.stringify(overrides))
      assert.deepEqual(built.refused, [])
    }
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
    ticket: {
      provider: 'github',
      id: '42',
      key: 'gh-42',
      url: 'https://github.com/tecruz/anvil/issues/42',
    },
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

describe('complete target revalidation', () => {
  interface FullFixture {
    root: string
    worktree: string
    selection: DispatchSelection
    git: (...args: string[]) => string
    rewriteClaim: (overrides: Partial<Claim>) => void
  }

  function fullFixture(options: { detected?: boolean } = {}): FullFixture {
    const root = temp('anvil-full-root-')
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
    git('init', '--quiet', '--initial-branch=main')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Anvil review')
    git('remote', 'add', 'origin', 'https://github.com/tecruz/anvil.git')
    git('commit', '--quiet', '--allow-empty', '-m', 'init')

    const worktree = join(temp('anvil-full-wt-'), 'wt')
    mkdirSync(worktree)
    execFileSync('git', ['init', '--quiet', '--initial-branch=gh-42-fix', worktree], { stdio: 'pipe' })

    const base: Claim = {
      key: 'gh-42',
      branch: 'gh-42-fix',
      baseBranch: 'main',
      baseRef: 'main',
      worktreePath: worktree,
      worktreeId: null,
      ticket: {
        provider: 'github',
        id: '42',
        key: 'gh-42',
        url: 'https://github.com/tecruz/anvil/issues/42',
      },
      state: 'active',
      createdAt: '2026-12-17T09:00:00.000Z',
    }
    writeClaims(root, { schemaVersion: 1, claims: [base] })
    const snap = snapshot([row({ worktree })], {}, root)
    const slot = snap.slots[0]
    assert.ok(slot !== undefined)
    slot.identity = { owner: 'tecruz', repo: 'anvil', source: options.detected === true ? 'detected' : 'configured' }
    const selection = [...buildDispatchSelections(snap).selections.values()][0]
    assert.ok(selection, 'the fixture must be selectable')
    return {
      root,
      worktree,
      selection,
      git,
      rewriteClaim: (overrides) => writeClaims(root, { schemaVersion: 1, claims: [{ ...base, ...overrides }] }),
    }
  }

  test('a matching repository, ticket and registered claim passes the full check', async () => {
    const fixture = fullFixture()
    assert.deepEqual(await verifyDispatchSelection(fixture.selection), { ok: true })
  })

  test('a changed, removed or duplicated origin refuses the pinned repository', async () => {
    const changed = fullFixture()
    changed.git('remote', 'set-url', 'origin', 'https://github.com/evil/anvil.git')
    assert.equal((await verifyDispatchRepository(changed.selection)).ok, false)

    const removed = fullFixture()
    removed.git('remote', 'remove', 'origin')
    assert.equal((await verifyDispatchRepository(removed.selection)).ok, false)

    const duplicated = fullFixture()
    duplicated.git('remote', 'set-url', '--add', 'origin', 'https://github.com/tecruz/anvil.git')
    assert.equal((await verifyDispatchRepository(duplicated.selection)).ok, false)
  })

  test('an insteadOf rewrite to another repository refuses the effective origin', async () => {
    const fixture = fullFixture()
    fixture.git('config', '--local', 'url.https://github.com/evil/anvil.insteadOf', 'https://github.com/tecruz/anvil')
    const check = await verifyDispatchRepository(fixture.selection)
    assert.equal(check.ok === false ? check.code : null, 'repository-identity-changed')
  })

  test('a detected identity that silently names another repository refuses', async () => {
    const fixture = fullFixture({ detected: true })
    assert.deepEqual(await verifyDispatchRepository(fixture.selection), { ok: true })
    fixture.git('remote', 'set-url', 'origin', 'https://github.com/evil/anvil.git')
    const check = await verifyDispatchRepository(fixture.selection)
    assert.equal(check.ok === false ? check.code : null, 'repository-identity-changed')
  })

  test('a ticket URL repository change, malformed URL or bare-versus-qualified change refuses', async () => {
    const changed = fullFixture()
    changed.rewriteClaim({
      ticket: { provider: 'github', id: '42', key: 'gh-42', url: 'https://github.com/evil/anvil/issues/42' },
    })
    const changedCheck = await verifyDispatchSelection(changed.selection)
    assert.equal(changedCheck.ok === false ? changedCheck.code : null, 'claim-ticket-changed')

    const malformed = fullFixture()
    malformed.rewriteClaim({ ticket: { provider: 'github', id: '42', key: 'gh-42', url: 'not a url' } })
    const malformedCheck = await verifyDispatchSelection(malformed.selection)
    assert.equal(malformedCheck.ok === false ? malformedCheck.code : null, 'claim-ticket-changed')

    const bare = fullFixture()
    bare.rewriteClaim({ ticket: { provider: 'github', id: '42', key: 'gh-42' } })
    const bareCheck = await verifyDispatchSelection(bare.selection)
    assert.equal(bareCheck.ok === false ? bareCheck.code : null, 'claim-ticket-changed')
  })

  test('a branch switched in place is refused through the public full validator', async () => {
    const fixture = fullFixture()
    assert.deepEqual(await verifyDispatchSelection(fixture.selection), { ok: true })
    execFileSync('git', ['switch', '--quiet', '--create', 'other'], { cwd: fixture.worktree, stdio: 'pipe' })
    const check = await verifyDispatchSelection(fixture.selection)
    assert.equal(check.ok === false ? check.code : null, 'claim-worktree-branch-changed')
  })

  test('a pending launch or malformed recorded pid refuses the registered claim', async () => {
    const pending = fullFixture()
    pending.rewriteClaim({ agent: { runner: 'opencode', launchPending: true } })
    const pendingCheck = await verifyDispatchSelection(pending.selection)
    assert.equal(pendingCheck.ok === false ? pendingCheck.code : null, 'claim-launch-pending')

    const malformed = fullFixture()
    malformed.rewriteClaim({ agent: { runner: 'opencode', pid: -1 } })
    const malformedCheck = await verifyDispatchSelection(malformed.selection)
    assert.equal(malformedCheck.ok === false ? malformedCheck.code : null, 'claim-agent-pid-malformed')
  })

  test('a claim mutated during the asynchronous membership check is refused by the final synchronous proof', async () => {
    const cases: Array<{ name: string; mutate: (base: Claim) => Claim; code: string }> = [
      {
        name: 'a recorded live agent',
        mutate: (base) => ({ ...base, agent: { runner: 'opencode', pid: process.pid } }),
        code: 'claim-agent-alive',
      },
      {
        name: 'a branch association',
        mutate: (base) => ({ ...base, branch: 'other-branch' }),
        code: 'claim-branch-changed',
      },
      {
        name: 'a ticket reference',
        mutate: (base) => ({ ...base, ticket: { provider: 'github', id: '99', key: 'gh-99' } }),
        code: 'claim-ticket-changed',
      },
    ]
    for (const item of cases) {
      const root = temp('anvil-membership-race-root-')
      const runGitRaw = (...args: string[]): string =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
      runGitRaw('init', '--quiet', '--initial-branch=main')
      runGitRaw('config', 'user.email', 'test@example.invalid')
      runGitRaw('config', 'user.name', 'Anvil review')
      runGitRaw('remote', 'add', 'origin', 'https://github.com/tecruz/anvil.git')
      runGitRaw('commit', '--quiet', '--allow-empty', '-m', 'init')
      const claimWorktree = join(temp('anvil-membership-race-wt-'), 'wt')
      runGitRaw('worktree', 'add', '--quiet', '-b', 'gh-42-fix', claimWorktree)

      const base: Claim = {
        key: 'gh-42',
        branch: 'gh-42-fix',
        baseBranch: 'main',
        baseRef: 'main',
        worktreePath: claimWorktree,
        worktreeId: null,
        ticket: {
          provider: 'github',
          id: '42',
          key: 'gh-42',
          url: 'https://github.com/tecruz/anvil/issues/42',
        },
        state: 'active',
        createdAt: '2026-12-17T09:00:00.000Z',
      }
      writeClaims(root, { schemaVersion: 1, claims: [base] })
      const selection = [
        ...buildDispatchSelections(snapshot([row({ worktree: claimWorktree })], {}, root)).selections.values(),
      ][0]
      assert.ok(selection, 'the linked fixture must be selectable')
      assert.deepEqual(await verifyDispatchSelection(selection, { verifyMembership: true }), { ok: true })

      let mutated = false
      const check = await verifyDispatchSelection(selection, {
        verifyMembership: true,
        runGit: async (args, options) => {
          // Mutate exactly while the membership listing is awaited, after the earlier
          // registered-claim check has already passed.
          if (!mutated && args.includes('worktree') && args.includes('list')) {
            mutated = true
            writeClaims(root, { schemaVersion: 1, claims: [item.mutate(base)] })
          }
          return git(args, options)
        },
      })
      assert.equal(mutated, true, item.name)
      assert.equal(check.ok === false ? check.code : null, item.code, item.name)
    }
  })
})
