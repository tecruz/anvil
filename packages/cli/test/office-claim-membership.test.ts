/**
 * Portfolio claim membership and session containment, exercised through the real CLI.
 *
 * Every fixture is a real repository and real Git worktree; no test writes a `.git`
 * gitfile in place. The marked runs use only the private portfolio marker, exactly as the
 * Office invoker does, and the unmarked assertions prove ordinary crew status is unchanged.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PORTFOLIO_READ_MARKER } from '../src/office/environment.ts'
import { createOfficeGitFixture, type OfficeGitFixture } from './helpers/office-git.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const CLI_MAIN = resolve(TEST_DIR, '..', 'src', 'main.ts')
const roots: string[] = []
const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function isolated(): OfficeGitFixture {
  return createOfficeGitFixture(temp('anvil-claim-membership-git-'))
}

function makeRepo(git: OfficeGitFixture['git'], directory: string): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  return directory
}

function addWorktree(git: OfficeGitFixture['git'], repo: string, root: string, branch = 'feat/local-1'): string {
  const worktree = join(root, 'worktree')
  git(repo, 'worktree', 'add', '-b', branch, worktree)
  return worktree
}

function writeClaim(
  repo: string,
  worktree: string,
  options: { branch?: string; pid?: number; ticket?: Record<string, unknown> } = {},
): void {
  mkdirSync(join(repo, '.anvil'), { recursive: true })
  writeFileSync(
    join(repo, '.anvil', 'claims.json'),
    JSON.stringify({
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: options.ticket ?? { provider: 'local', id: '1', key: 'local-1' },
          branch: options.branch ?? 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
          ...(options.pid === undefined ? {} : { agent: { runner: 'opencode', pid: options.pid } }),
        },
      ],
    }),
    'utf8',
  )
}

function writeSession(worktree: string, value: unknown | string): void {
  mkdirSync(join(worktree, '.anvil'), { recursive: true })
  writeFileSync(
    join(worktree, '.anvil', 'session.json'),
    typeof value === 'string' ? value : JSON.stringify(value),
    'utf8',
  )
}

function portfolioEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, [PORTFOLIO_READ_MARKER]: '1' }
}

function run(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_MAIN, ...args], { cwd, env, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

interface CrewMember {
  present?: boolean
  worktreeMembership?: 'verified' | 'unavailable'
  worktreeMembershipReason?: string | null
  agentSessionStatus?: 'present' | 'absent' | 'unavailable'
  agentSessionReason?: string | null
  agentSessionId?: string | null
  agentAlive?: boolean | null
  statusProbe?: 'ok' | 'unavailable'
  statusReadOk?: boolean
  uncommitted?: number | null
  ticketRef?: { provider: string; id: string; key: string; repository?: string | null } | null
  ticketRefReason?: string | null
}

function successful(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[] = ['crew', 'status', '--json'],
): { member: CrewMember; data: Record<string, unknown> } {
  const result = run(cwd, args, env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const parsed = JSON.parse(result.stdout.trim()) as { ok: boolean; data?: Record<string, unknown> }
  assert.equal(parsed.ok, true, JSON.stringify(parsed))
  const data = parsed.data ?? {}
  return { member: ((data.crew ?? []) as CrewMember[])[0] as CrewMember, data }
}

function canCreateDirectoryLink(): boolean {
  const probe = temp('anvil-claim-membership-link-probe-')
  const target = join(probe, 'target')
  mkdirSync(target)
  try {
    symlinkSync(target, join(probe, 'link'), directoryLinkType)
    return true
  } catch {
    return false
  }
}

describe('portfolio claim membership through crew status', () => {
  test('a registered worktree on the claim branch reports present session metadata', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-happy-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeSession(worktree, { sessionId: 'ses_happy', recordedAt: '2026-01-01T00:00:00.000Z' })
    writeClaim(repo, worktree)

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.worktreeMembership, 'verified')
    assert.equal(member.worktreeMembershipReason, null)
    assert.equal(member.agentSessionStatus, 'present')
    assert.equal(member.agentSessionId, 'ses_happy')
    assert.equal(member.agentSessionReason, null)
    assert.equal(member.statusReadOk, true)
  })

  test('a missing session file is absent, not unavailable', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-no-session-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeClaim(repo, worktree)

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.worktreeMembership, 'verified')
    assert.equal(member.agentSessionStatus, 'absent')
    assert.equal(member.agentSessionId, null)
    assert.equal(member.agentSessionReason, null)
  })

  test('membership failure keeps PID liveness and never reads a rejected session', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-wrong-branch-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root, 'feat/other')
    // If the session reader ran, this link would produce its own "is a link" reason.
    const outside = join(temp('anvil-claim-membership-session-target-'), 'session.json')
    writeFileSync(outside, JSON.stringify({ sessionId: 'ses_outside' }), 'utf8')
    mkdirSync(join(worktree, '.anvil'), { recursive: true })
    let linkCreated = true
    try {
      symlinkSync(outside, join(worktree, '.anvil', 'session.json'), 'file')
    } catch {
      linkCreated = false
    }
    writeClaim(repo, worktree, { pid: process.pid })

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.worktreeMembership, 'unavailable')
    assert.equal(member.worktreeMembershipReason, 'claim branch is not checked out')
    assert.equal(member.statusProbe, 'unavailable')
    assert.equal(member.statusReadOk, false)
    assert.equal(member.uncommitted, null)
    assert.equal(member.agentAlive, true)
    assert.equal(member.agentSessionStatus, 'unavailable')
    assert.equal(member.agentSessionId, null)
    assert.equal(member.agentSessionReason, 'claim branch is not checked out')
    if (linkCreated) {
      // The session file was not read: its own rejection reason did not replace membership's.
      assert.notEqual(member.agentSessionReason, 'session metadata is a link')
    }
  })

  test('a subdirectory of the registered worktree is unavailable', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-subdir-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    const subdirectory = join(worktree, 'nested')
    mkdirSync(subdirectory)
    writeClaim(repo, subdirectory)

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.worktreeMembership, 'unavailable')
    assert.match(member.worktreeMembershipReason ?? '', /not a registered worktree/)
    assert.equal(member.statusProbe, 'unavailable')
    assert.equal(member.agentSessionStatus, 'unavailable')
  })

  test('a removed worktree is unavailable', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-removed-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    git(repo, 'worktree', 'remove', '--force', worktree)
    writeClaim(repo, worktree)

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.worktreeMembership, 'unavailable')
    assert.equal(member.worktreeMembershipReason, 'claim worktree is not present')
    assert.equal(member.present, false)
  })

  test('a stale registration over a replacement repository never reads its session', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-replaced-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    // Delete the worktree directory but leave Git's registration, then put a different
    // repository at the same path. The replacement's session file must never be read.
    rmSync(worktree, { recursive: true, force: true })
    makeRepo(git, worktree)
    writeSession(worktree, { sessionId: 'ses_replacement' })
    writeClaim(repo, worktree, { pid: process.pid })

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.worktreeMembership, 'unavailable')
    assert.equal(member.statusProbe, 'unavailable')
    assert.equal(member.statusReadOk, false)
    assert.equal(member.uncommitted, null)
    assert.equal(member.agentAlive, true)
    assert.equal(member.agentSessionStatus, 'unavailable')
    assert.equal(member.agentSessionId, null)
    assert.equal(member.agentSessionReason, member.worktreeMembershipReason)
  })

  test('a directory link to the registered worktree passes, and to an unregistered checkout fails', (t) => {
    if (!canCreateDirectoryLink()) {
      t.skip('directory links are not available on this host')
      return
    }
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-alias-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeSession(worktree, { sessionId: 'ses_real' })
    const alias = join(root, 'alias')
    symlinkSync(worktree, alias, directoryLinkType)
    writeClaim(repo, alias)

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.worktreeMembership, 'verified')
    assert.equal(member.agentSessionStatus, 'present')
    assert.equal(member.agentSessionId, 'ses_real')

    const unregistered = makeRepo(git, join(temp('anvil-claim-membership-unregistered-'), 'repo'))
    const unregisteredAlias = join(root, 'unregistered-alias')
    symlinkSync(unregistered, unregisteredAlias, directoryLinkType)
    writeClaim(repo, unregisteredAlias)

    const failed = successful(repo, portfolioEnv(env))
    assert.equal(failed.member.worktreeMembership, 'unavailable')
    assert.match(failed.member.worktreeMembershipReason ?? '', /not a registered worktree/)
  })

  test('a rejected session file makes only session metadata unavailable and keeps PID liveness', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-session-rejected-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)

    const cases: Array<{ name: string; setup: () => boolean; reason: string }> = [
      {
        name: 'session file symlink',
        setup: () => {
          const outside = join(temp('anvil-claim-membership-session-link-'), 'session.json')
          writeFileSync(outside, JSON.stringify({ sessionId: 'ses_outside' }), 'utf8')
          mkdirSync(join(worktree, '.anvil'), { recursive: true })
          try {
            symlinkSync(outside, join(worktree, '.anvil', 'session.json'), 'file')
            return true
          } catch {
            return false
          }
        },
        reason: 'session metadata is a link',
      },
      {
        name: 'symlinked .anvil',
        setup: () => {
          rmSync(join(worktree, '.anvil'), { recursive: true, force: true })
          const outside = join(temp('anvil-claim-membership-anvil-link-'), 'anvil')
          mkdirSync(outside)
          writeFileSync(join(outside, 'session.json'), JSON.stringify({ sessionId: 'ses_outside' }), 'utf8')
          try {
            symlinkSync(outside, join(worktree, '.anvil'), directoryLinkType)
            return true
          } catch {
            return false
          }
        },
        reason: 'session metadata parent is not a real directory',
      },
      {
        name: 'non-regular session file',
        setup: () => {
          rmSync(join(worktree, '.anvil'), { recursive: true, force: true })
          mkdirSync(join(worktree, '.anvil', 'session.json'), { recursive: true })
          return true
        },
        reason: 'session metadata is not a regular file',
      },
      {
        name: 'corrupt JSON',
        setup: () => {
          rmSync(join(worktree, '.anvil'), { recursive: true, force: true })
          writeSession(worktree, '{"sessionId":')
          return true
        },
        reason: 'session metadata is invalid',
      },
      {
        name: 'invalid session shape',
        setup: () => {
          rmSync(join(worktree, '.anvil'), { recursive: true, force: true })
          writeSession(worktree, { sessionId: '   ' })
          return true
        },
        reason: 'session metadata is invalid',
      },
    ]

    for (const entry of cases) {
      if (!entry.setup()) {
        // File links may need elevation on Windows; the remaining cases still run.
        continue
      }
      writeClaim(repo, worktree, { pid: process.pid })
      const { member } = successful(repo, portfolioEnv(env))
      assert.equal(member.worktreeMembership, 'verified', entry.name)
      assert.equal(member.statusReadOk, true, entry.name)
      assert.equal(member.agentAlive, true, entry.name)
      assert.equal(member.agentSessionStatus, 'unavailable', entry.name)
      assert.equal(member.agentSessionId, null, entry.name)
      assert.equal(member.agentSessionReason, entry.reason, entry.name)
    }
  })

  test('an unreadable session path is unavailable and keeps PID liveness', (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      t.skip('permission-based filesystem errors need a non-root POSIX host')
      return
    }
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-session-unreadable-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeSession(worktree, { sessionId: 'ses_unreadable' })
    writeClaim(repo, worktree, { pid: process.pid })
    const stateDir = join(worktree, '.anvil')
    chmodSync(stateDir, 0o000)
    try {
      const { member } = successful(repo, portfolioEnv(env))
      assert.equal(member.worktreeMembership, 'verified')
      // The same permissions can make Git status unknown too; the session verdict and PID
      // liveness must still be reported independently of that probe.
      assert.equal(member.agentAlive, true)
      assert.equal(member.agentSessionStatus, 'unavailable')
      assert.equal(member.agentSessionId, null)
      assert.equal(member.agentSessionReason, 'session metadata could not be read')
    } finally {
      chmodSync(stateDir, 0o755)
    }
  })

  test('an unsafe claim registry is a command failure, never an empty crew', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-registry-')
    const repo = makeRepo(git, join(root, 'repo'))
    const registry = join(repo, '.anvil', 'claims.json')
    mkdirSync(join(repo, '.anvil'), { recursive: true })

    const cases: Array<{ name: string; setup: () => boolean }> = [
      {
        name: 'claims.json symlink',
        setup: () => {
          rmSync(registry, { recursive: true, force: true })
          const outside = join(temp('anvil-claim-membership-registry-link-'), 'claims.json')
          writeFileSync(outside, JSON.stringify({ schemaVersion: 1, claims: [] }), 'utf8')
          try {
            symlinkSync(outside, registry, 'file')
            return true
          } catch {
            return false
          }
        },
      },
      {
        name: 'symlinked .anvil',
        setup: () => {
          rmSync(join(repo, '.anvil'), { recursive: true, force: true })
          const outside = join(temp('anvil-claim-membership-anvil-dir-'), 'anvil')
          mkdirSync(outside)
          writeFileSync(join(outside, 'claims.json'), JSON.stringify({ schemaVersion: 1, claims: [] }), 'utf8')
          try {
            symlinkSync(outside, join(repo, '.anvil'), directoryLinkType)
            return true
          } catch {
            return false
          }
        },
      },
      {
        name: 'non-regular claims.json',
        setup: () => {
          rmSync(join(repo, '.anvil'), { recursive: true, force: true })
          mkdirSync(join(repo, '.anvil', 'claims.json'), { recursive: true })
          return true
        },
      },
    ]

    for (const entry of cases) {
      if (!entry.setup()) {
        // File links may need elevation on Windows; the remaining cases still run.
        continue
      }
      const result = run(repo, ['crew', 'status', '--json'], portfolioEnv(env))
      assert.notEqual(result.status, 0, `${entry.name}: ${result.stdout}${result.stderr}`)
      const parsed = JSON.parse(result.stdout.trim()) as { ok: boolean; error?: { message?: string } }
      assert.equal(parsed.ok, false, entry.name)
      assert.match(
        parsed.error?.message ?? '',
        /unsafe claim registry|unsafe path|cannot read the claim registry/i,
        entry.name,
      )
      assert.equal(existsSync(registry), true, entry.name)
    }
  })

  test('portfolio status refuses a cwd that is not the validated root', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-linked-cwd-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    const subdirectory = join(repo, 'nested')
    mkdirSync(subdirectory)
    writeClaim(repo, worktree)

    for (const cwd of [worktree, subdirectory]) {
      const result = run(cwd, ['crew', 'status', '--json'], portfolioEnv(env))
      assert.notEqual(result.status, 0, result.stdout + result.stderr)
      const parsed = JSON.parse(result.stdout.trim()) as { ok: boolean; error?: { message?: string } }
      assert.equal(parsed.ok, false)
      assert.match(parsed.error?.message ?? '', /validated portfolio root/)
    }
  })
})

describe('portfolio ticket references in crew status', () => {
  test('a portfolio row carries the bounded registry repository, never the URL or its credentials', () => {
    const { env, git } = isolated()
    const root = temp('anvil-ticket-ref-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeClaim(repo, worktree, {
      ticket: {
        provider: 'github',
        id: '42',
        key: 'gh-42',
        url: 'https://user:secret@github.com/tecruz/anvil/issues/42?token=hidden#fragment',
      },
    })

    const { member } = successful(repo, portfolioEnv(env))
    assert.deepEqual(member.ticketRef, {
      provider: 'github',
      id: '42',
      key: 'gh-42',
      repository: 'tecruz/anvil',
    })
    assert.equal(member.ticketRefReason, null)
    assert.equal('url' in (member.ticketRef ?? {}), false)
    const serialized = JSON.stringify(member.ticketRef)
    assert.doesNotMatch(serialized, /secret|token=hidden|fragment|https?:|github\.com/)
  })

  test('a foreign-repository URL is emitted as its owner/repo, not presented as the slot', () => {
    const { env, git } = isolated()
    const root = temp('anvil-ticket-ref-foreign-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeClaim(repo, worktree, {
      ticket: {
        provider: 'github',
        id: '42',
        key: 'gh-42',
        url: 'https://github.com/other/repo/issues/42',
      },
    })

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.ticketRef?.repository, 'other/repo')
    assert.equal(member.ticketRefReason, null)
  })

  test('a bare-number GitHub reference carries a null repository', () => {
    const { env, git } = isolated()
    const root = temp('anvil-ticket-ref-bare-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeClaim(repo, worktree, {
      ticket: { provider: 'github', id: '42', key: 'gh-42' },
    })

    const { member } = successful(repo, portfolioEnv(env))
    assert.equal(member.ticketRef?.repository, null)
    assert.equal(member.ticketRefReason, null)
  })

  test('an unparseable GitHub URL is refused instead of being passed through', () => {
    const { env, git } = isolated()
    const root = temp('anvil-ticket-ref-unparseable-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    const cases = ['https://gitlab.com/tecruz/anvil/-/issues/42', 'https://github.com/tecruz/anvil', 'not a URL']
    for (const url of cases) {
      writeClaim(repo, worktree, {
        ticket: { provider: 'github', id: '42', key: 'gh-42', url },
      })
      const { member } = successful(repo, portfolioEnv(env))
      assert.equal(member.ticketRef, null, url)
      assert.match(member.ticketRefReason ?? '', /does not name a GitHub repository/, url)
    }
  })

  test('the reference is refused with a reason instead of being emitted partially', () => {
    const { env, git } = isolated()
    const root = temp('anvil-ticket-ref-bounds-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    const cases: Array<{ name: string; ticket: Record<string, unknown>; reason: RegExp }> = [
      {
        name: 'over the field cap',
        ticket: { provider: 'local', id: '1', key: 'k'.repeat(201) },
        reason: /key exceeds 200 characters/,
      },
      {
        name: 'a control character',
        ticket: { provider: 'local', id: '1', key: 'bad\u0007key' },
        reason: /key contains a control character/,
      },
      {
        name: 'a blank field',
        ticket: { provider: 'local', id: '1', key: '   ' },
        reason: /key is missing or not a non-empty string/,
      },
    ]

    for (const entry of cases) {
      writeClaim(repo, worktree, { ticket: entry.ticket })
      const { member } = successful(repo, portfolioEnv(env))
      assert.equal(member.ticketRef, null, entry.name)
      assert.match(member.ticketRefReason ?? '', entry.reason, entry.name)
    }
  })
})

describe('unmarked crew status', () => {
  test('keeps the existing session reader and emits no portfolio-only fields', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-unmarked-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    writeSession(worktree, { sessionId: 'ses_unmarked' })
    writeClaim(repo, worktree, { pid: process.pid })

    const { member } = successful(repo, env)
    assert.equal(member.agentSessionId, 'ses_unmarked')
    assert.equal(member.agentAlive, true)
    assert.equal('worktreeMembership' in member, false)
    assert.equal('worktreeMembershipReason' in member, false)
    assert.equal('agentSessionStatus' in member, false)
    assert.equal('agentSessionReason' in member, false)
    assert.equal('statusReadOk' in member, false)
    assert.equal('statusReason' in member, false)
    assert.equal('ticketRef' in member, false)
    assert.equal('ticketRefReason' in member, false)
  })

  test('an unmarked run still probes a worktree that portfolio mode would reject', () => {
    const { env, git } = isolated()
    const root = temp('anvil-claim-membership-unmarked-subdir-')
    const repo = makeRepo(git, join(root, 'repo'))
    const worktree = addWorktree(git, repo, root)
    const subdirectory = join(worktree, 'nested')
    mkdirSync(subdirectory)
    writeClaim(repo, subdirectory)

    const { member } = successful(repo, env)
    assert.equal(member.statusProbe, 'ok')
    assert.equal(member.uncommitted, 0)
    assert.equal('worktreeMembership' in member, false)
  })
})
