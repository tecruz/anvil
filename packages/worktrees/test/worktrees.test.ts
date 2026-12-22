import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  type BigIntStats,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { after, describe, test } from 'node:test'

import {
  addWorktree,
  branchExists,
  currentBranch,
  discoverRepo,
  estimateWorktreePathLength,
  type GitRunner,
  isValidBranchName,
  listWorktrees,
  mainWorktreeRoot,
  preflightClaim,
  removeWorktree,
  resolveBaseRef,
  git as runGit,
  sameCanonicalPath,
  WINDOWS_SAFE_PATH_BUDGET,
  withFetchLock,
  worktreeStatus,
} from '@anvil/git'
import { buildProfile } from '@anvil/profile'
import { LocalTicketProvider, parseTicketFile, renderTicketFile } from '@anvil/providers'
import { branchNameFor, parseRef, slugify, type Ticket } from '@anvil/tickets'
import { AGENTS_OVERLAY, CONTEXT_FILE, renderAgentsOverlay, renderContextBundle } from '@anvil/tickets/context'
import {
  captureClaimWorktreeRootIdentity,
  claimRegistryOpenFlags,
  claimStatuses,
  claimTicket,
  defaultWorktreeRoot,
  findOrphanWorktrees,
  readAgentSessionForPortfolio,
  readClaims,
  releaseClaim,
  updateClaims,
  verifyClaimWorktreeMembership,
  verifyClaimWorktreeRootIdentity,
  verifyRegistryFile,
  writeClaims,
} from '@anvil/worktrees'

const temps: string[] = []
after(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

/**
 * Canonicalize a path for an injected filesystem seam, even when its leaf does not exist.
 *
 * Production canonicalizes the worktree root before probing, so the seam sees the real path
 * (`/private/var/...` on macOS, long names on Windows), not the raw temp path. Resolving the
 * parent keeps a missing session file comparable to the same canonical form.
 */
function canonicalSeamPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    try {
      return join(realpathSync.native(dirname(path)), basename(path))
    } catch {
      return resolve(path)
    }
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
}

/** Replace a worktree's `.git` metadata so `git status` fails.
 *
 * A linked worktree's `.git` is a file, and on Windows it may be hidden or read-only, so a
 * direct overwrite can raise EPERM. Remove it first (clearing those attributes on Windows)
 * and write a regular file in its place.
 */
function breakWorktreeGit(worktreePath: string): void {
  const gitPath = join(worktreePath, '.git')
  if (process.platform === 'win32') {
    try {
      execFileSync('attrib', ['-R', '-H', '-S', gitPath], { stdio: 'ignore' })
    } catch {
      // Clearing attributes is best-effort; rmSync may still succeed.
    }
  }
  rmSync(gitPath, { recursive: true, force: true })
  writeFileSync(gitPath, 'not a gitdir\n', 'utf8')
}

function fakeLock(repo: string, name: string, pid: number): string {
  const path = join(repo, '.git', 'anvil-locks', `${name}.lock`, `${pid}-00000000-0000-0000-0000-000000000001`)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'ticket-1'), '')
  return path
}

/** The link kind that needs no elevation: a junction on Windows, a directory symlink elsewhere. */
const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

/**
 * Whether this machine can create a directory link at all.
 *
 * Windows only allows symlinks with Developer Mode or elevation; junctions usually work but
 * can be blocked by policy. The containment test skips rather than failing where the
 * capability is absent, because the guard's behaviour is only meaningful if a link can exist.
 */
function canCreateDirectoryLink(): boolean {
  const probe = temp('anvil-link-probe-')
  const target = join(probe, 'target')
  mkdirSync(target)
  try {
    symlinkSync(target, join(probe, 'link'), directoryLinkType)
    return true
  } catch {
    return false
  }
}

/**
 * Run one registry append in a separate process.
 *
 * The write is a real read-modify-write against shared state, and the sync sleep widens the
 * window between the read and the write. Without a cross-process lock every writer reads
 * the same registry and only the last one survives; with it, the appends serialize.
 */
function appendClaimFromAnotherProcess(repo: string, key: string): Promise<void> {
  const moduleUrl = new URL('../src/index.ts', import.meta.url).href
  // A shared start time lines the reads up, so a missing lock loses updates instead of
  // sometimes winning by process-startup order.
  const startAt = Date.now() + 2_500
  const script = `
import { updateClaims } from ${JSON.stringify(moduleUrl)}
const key = process.env.ANVIL_TEST_KEY
const startAt = Number(process.env.ANVIL_TEST_START_AT)
await new Promise((resolve) => setTimeout(resolve, Math.max(0, startAt - Date.now())))
await updateClaims(process.env.ANVIL_TEST_REPO, (registry) => {
  registry.claims.push({
    key,
    ticket: { provider: 'local', id: key, key },
    branch: 'feat/' + key,
    baseBranch: 'main',
    baseRef: 'refs/heads/main',
    worktreePath: process.env.ANVIL_TEST_REPO + '-wt-' + key,
    worktreeId: null,
    state: 'active',
    createdAt: new Date().toISOString(),
  })
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
})
`
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        ANVIL_TEST_REPO: repo,
        ANVIL_TEST_KEY: key,
        ANVIL_TEST_START_AT: String(startAt),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`writer for ${key} exited ${String(code)}: ${stderr}`))
    })
  })
}

/**
 * Start one registry mutation in another process and return the markers it writes.
 *
 * The child writes `ready` before taking the claims lock and `done` after its update is
 * durable. A release that holds the lock can therefore prove the mutation is still
 * waiting, then let it finish and inspect what survived.
 */
function startClaimsUpdate(
  repo: string,
  body: string,
  prefix: string,
): { ready: string; done: string; exited: Promise<void> } {
  const moduleUrl = new URL('../src/index.ts', import.meta.url).href
  const dir = temp(prefix)
  const ready = join(dir, 'ready')
  const done = join(dir, 'done')
  const script = `
import { writeFileSync } from 'node:fs'
import { updateClaims } from ${JSON.stringify(moduleUrl)}
writeFileSync(process.env.ANVIL_TEST_READY, 'ready')
await updateClaims(process.env.ANVIL_TEST_REPO, (registry) => {
  ${body}
})
writeFileSync(process.env.ANVIL_TEST_DONE, 'done')
`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      ANVIL_TEST_REPO: repo,
      ANVIL_TEST_READY: ready,
      ANVIL_TEST_DONE: done,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })
  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`claims writer exited ${String(code)}: ${stderr}`)),
    )
  })
  return { ready, done, exited }
}

async function waitForFile(path: string, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A real repository with one commit, so worktrees can branch from it. */
function makeRepo(): string {
  const dir = temp('anvil-m3-repo-')
  git(dir, 'init', '--initial-branch=main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

const ticket = (over: Partial<Ticket> = {}): Ticket => ({
  ref: { provider: 'local', id: '1', key: 'local-1' },
  title: 'Add login redirect',
  body: 'Users land on /dashboard after login.',
  acceptance: ['Redirects to /dashboard', 'Preserves the returnTo param'],
  normalizedState: 'todo',
  ...over,
})

// ===========================================================================
// Refs, slugs, branch names
// ===========================================================================

describe('refs and slugs', () => {
  test('parses a bare number', () => {
    assert.deepEqual(parseRef('42', 'local'), {
      provider: 'local',
      id: '42',
      key: 'local-42',
    })
  })

  test('parses #42 and a prefixed key', () => {
    assert.equal(parseRef('#7', 'local').id, '7')
    assert.equal(parseRef('PROJ-123').key, 'proj-123')
  })

  test('parses a GitHub issue URL into a github ref', () => {
    const ref = parseRef('https://github.com/acme/app/issues/42')
    assert.equal(ref.provider, 'github')
    assert.equal(ref.id, '42')
    assert.equal(ref.key, 'gh-42')
  })

  test('parses a GitLab issue URL', () => {
    const ref = parseRef('https://gitlab.com/acme/app/-/issues/9')
    assert.equal(ref.provider, 'gitlab')
    assert.equal(ref.id, '9')
  })

  test('a Jira browse URL on a recognisably Jira host parses to its issue key', () => {
    const ref = parseRef('https://jira.acme.internal/browse/PROJ-9')
    assert.equal(ref.provider, 'jira')
    assert.equal(ref.id, 'PROJ-9')
    assert.equal(ref.key, 'PROJ-9')
  })

  test('an unknown host falls back to a verbatim key rather than guessing', () => {
    const ref = parseRef('https://tickets.acme.internal/browse/PROJ-9')
    assert.equal(ref.id, 'https://tickets.acme.internal/browse/PROJ-9')
  })

  test('slugify produces branch-safe text', () => {
    assert.equal(slugify('Add login redirect'), 'add-login-redirect')
    assert.equal(slugify('Fix  the /thing/ (again)!'), 'fix-the-thing-again')
  })

  test('slugify truncates on a word boundary, not mid-word', () => {
    const slug = slugify('implement extremely thorough validation for every request', 30)
    assert.ok(slug.length <= 30, slug)
    assert.ok(!slug.endsWith('-'))
  })

  test('branch names are feat/<key>-<slug> by default', () => {
    assert.equal(branchNameFor(ticket().ref, 'Add login redirect'), 'feat/local-1-add-login-redirect')
  })

  test('branch prefix is configurable', () => {
    assert.equal(branchNameFor(ticket().ref, 'Add login redirect', 'fix'), 'fix/local-1-add-login-redirect')
  })

  test('a title with no usable characters still yields a valid branch', () => {
    const name = branchNameFor(ticket().ref, '!!! ???', 'spike')
    assert.ok(isValidBranchName(name), name)
  })
})

// ===========================================================================
// Preflight
// ===========================================================================

describe('preflight', () => {
  const base = {
    root: '/repo',
    targetPath: '/wt/local-1',
    branch: 'feat/local-1-add-login',
    baseDirty: false,
    platform: 'linux' as NodeJS.Platform,
  }

  test('passes a clean claim', () => {
    const result = preflightClaim(base)
    // `target-free` cannot pass in a test without a real empty path, so only assert the
    // checks that do not touch the filesystem.
    const names = result.checks.map((c) => c.name)
    assert.ok(names.includes('path-length'))
    assert.ok(names.includes('branch-name'))
    assert.equal(preflightClaim({ ...base, targetPath: join(temp('anvil-empty-'), 'x') }).ok, true)
    void result
  })

  test('blocks a path over the Windows budget', () => {
    const long = `C:\\${'a'.repeat(WINDOWS_SAFE_PATH_BUDGET + 40)}`
    const result = preflightClaim({
      ...base,
      targetPath: long,
      platform: 'win32',
    })
    assert.equal(result.ok, false)
    const check = result.checks.find((c) => c.name === 'path-length')
    assert.equal(check?.ok, false)
    assert.match(check?.hint ?? '', /worktreeRoot/)
  })

  test('the path budget is not enforced off Windows', () => {
    const long = `/${'a'.repeat(WINDOWS_SAFE_PATH_BUDGET + 40)}`
    const check = preflightClaim({
      ...base,
      targetPath: long,
      platform: 'linux',
    }).checks.find((c) => c.name === 'path-length')
    assert.equal(check?.ok, true)
  })

  test('warns, but does not block, on a dirty base worktree', () => {
    const result = preflightClaim({
      ...base,
      baseDirty: true,
      targetPath: join(temp('anvil-empty2-'), 'x'),
    })
    const check = result.checks.find((c) => c.name === 'base-worktree-clean')
    assert.equal(check?.ok, false)
    assert.equal(check?.level, 'warn')
    assert.equal(result.ok, true, 'a dirty base worktree must not block a claim')
  })

  test('blocks an unreadable base status instead of calling the worktree clean', () => {
    const result = preflightClaim({
      ...base,
      baseDirty: null,
      baseStatusError: 'fatal: cannot read the index',
      targetPath: join(temp('anvil-empty-unreadable-'), 'x'),
    })
    const check = result.checks.find((c) => c.name === 'base-worktree-clean')
    assert.equal(check?.ok, false)
    assert.equal(check?.level, 'block')
    assert.match(check?.detail ?? '', /Cannot read the main worktree status/)
    assert.match(check?.detail ?? '', /cannot read the index/)
    assert.match(check?.hint ?? '', /git status/)
    assert.equal(result.ok, false, 'an unknown base status must refuse the claim')
  })

  test('blocks an occupied target path', () => {
    const occupied = temp('anvil-occupied-')
    writeFileSync(join(occupied, 'file.txt'), 'x', 'utf8')
    const result = preflightClaim({ ...base, targetPath: occupied })
    const check = result.checks.find((c) => c.name === 'target-free')
    assert.equal(check?.ok, false)
    assert.equal(result.ok, false)
  })

  test('rejects invalid branch names', () => {
    for (const bad of ['has space', 'has~tilde', 'ends.lock', '-leading', 'has..dots', 'a:b', 'a*b']) {
      const check = preflightClaim({ ...base, branch: bad }).checks.find((c) => c.name === 'branch-name')
      assert.equal(check?.ok, false, `expected "${bad}" to be rejected`)
    }
  })

  test('accepts valid branch names', () => {
    for (const good of ['feat/local-1-add-login', 'fix/PROJ-123_x', 'main', 'release-1.2']) {
      assert.ok(isValidBranchName(good), good)
    }
  })

  test("the path estimate leaves room for git's companion path", () => {
    assert.ok(estimateWorktreePathLength('C:\\wt\\x') > 'C:\\wt\\x'.length)
  })
})

// ===========================================================================
// Worktree lifecycle against real git
// ===========================================================================

describe('worktree lifecycle', () => {
  test('creates, lists, and removes a worktree', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-wt-'), 'local-1')

    const added = await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/local-1-add-login',
      baseRef: 'main',
    })
    assert.equal(added.exitCode, 0, added.stderr)

    assert.ok(existsSync(wt))
    assert.equal(await currentBranch(wt), 'feat/local-1-add-login')

    const list = await listWorktrees(repo)
    assert.equal(list.length, 2)
    assert.equal(list[0]?.isMain, true)
    assert.equal(list[1]?.branch, 'feat/local-1-add-login')

    const removed = await removeWorktree(repo, wt)
    assert.equal(removed.exitCode, 0, removed.stderr)
    assert.equal(existsSync(wt), false)
  })

  test('a worktree is a full checkout, not a shallow one', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-wt2-'), 'local-1')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/deep',
      baseRef: 'main',
    })
    assert.ok(existsSync(join(wt, 'README.md')), 'the worktree should contain the repo')
    // Each worktree has its own index and HEAD, which is what makes them independent.
    assert.notEqual(git(wt, 'rev-parse', '--git-dir').trim(), git(repo, 'rev-parse', '--git-dir').trim())
  })

  test('discoverRepo identifies a linked worktree', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-wt3-'), 'local-1')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/x',
      baseRef: 'main',
    })

    const main = await discoverRepo(repo)
    const linked = await discoverRepo(wt)
    assert.equal(main?.isWorktree, false)
    assert.equal(linked?.isWorktree, true)
    assert.equal(linked?.branch, 'feat/x')
  })

  test('git refuses a duplicate branch, and we detect it before trying', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-wt4-'), 'local-1')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/dup',
      baseRef: 'main',
    })
    assert.equal(await branchExists(repo, 'feat/dup'), true)
    assert.equal(await branchExists(repo, 'feat/nope'), false)
  })

  test('resolves the base ref from a local branch when there is no remote', async () => {
    const repo = makeRepo()
    const resolved = await resolveBaseRef(repo, null)
    assert.equal(resolved.ref, 'main')
  })

  test('a worktree reports uncommitted and unpushed separately', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-wt5-'), 'local-1')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/status',
      baseRef: 'main',
    })

    const clean = await worktreeStatus(wt)
    assert.equal(clean.statusReadOk, true)
    assert.equal(clean.statusReadError, null)
    assert.equal(clean.dirty, false)
    assert.deepEqual(clean.changes, [], 'a successful empty status is verified clean')
    assert.equal(clean.unpushed, null, 'no upstream, so no unpushed count')

    writeFileSync(join(wt, 'new.txt'), 'x', 'utf8')
    const dirty = await worktreeStatus(wt)
    assert.equal(dirty.statusReadOk, true)
    assert.equal(dirty.dirty, true)
    assert.equal(dirty.changes.length, 1)
  })

  test('worktreeStatus reports a failed status probe instead of a clean worktree', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-status-fail-'), 'local-1')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/status-fail',
      baseRef: 'main',
    })
    const failing: GitRunner = async (args) => {
      if (args.includes('status')) {
        return { stdout: '', stderr: 'fatal: index file is unreadable', exitCode: 128 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    }

    const status = await worktreeStatus(wt, failing)
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /index file is unreadable/)
    assert.deepEqual(status.changes, [])
    assert.equal(status.dirty, false, 'dirty stays a valid-read field, guarded by statusReadOk')
  })

  test('unpushed commits are counted once an upstream exists', async () => {
    const repo = makeRepo()
    // A bare clone to act as the remote, so an upstream can be real.
    const origin = temp('anvil-m3-origin-')
    execFileSync('git', ['init', '--bare', '--initial-branch=main', origin], {
      stdio: 'pipe',
    })
    git(repo, 'remote', 'add', 'origin', origin)
    git(repo, 'push', '-u', 'origin', 'main')

    const wt = join(temp('anvil-m3-wt6-'), 'local-1')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/push',
      baseRef: 'main',
    })
    git(wt, 'push', '-u', 'origin', 'feat/push')
    assert.equal((await worktreeStatus(wt)).unpushed, 0)

    writeFileSync(join(wt, 'a.txt'), 'a', 'utf8')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'second')
    const status = await worktreeStatus(wt)
    assert.equal(status.unpushed, 1, 'one commit not on the upstream')
    assert.equal(status.dirty, false, 'committed, so nothing uncommitted')
  })

  test('the fetch lock serializes concurrent callers', async () => {
    const repo = makeRepo()
    let concurrent = 0
    let maxConcurrent = 0
    const task = async (): Promise<void> => {
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise((r) => setTimeout(r, 40))
      concurrent--
    }
    await Promise.all([withFetchLock({ cwd: repo }, task), withFetchLock({ cwd: repo }, task)])
    assert.equal(maxConcurrent, 1, 'the lock must serialize, not just exist')
  })

  test('a lock left by a dead process is broken, so a later fetch does not block', async () => {
    const repo = makeRepo()
    const stale = fakeLock(repo, 'fetch', 999999999)

    const result = await withFetchLock({ cwd: repo, timeoutMs: 2_000, pollMs: 10 }, async () => 'ran')
    assert.equal(result, 'ran')
    assert.equal(existsSync(stale), false, 'the stale record is removed')
    assert.deepEqual(readdirSync(join(repo, '.git', 'anvil-locks', 'fetch.lock')), [])
  })

  test('a lock held by a live process is not broken', async () => {
    const repo = makeRepo()
    const held = fakeLock(repo, 'fetch', process.pid)

    await assert.rejects(
      () => withFetchLock({ cwd: repo, timeoutMs: 80, pollMs: 10 }, async () => 'ran'),
      /Timed out waiting for the fetch lock/,
    )
    assert.ok(existsSync(held), 'a live owner keeps its record')
  })
})

// ===========================================================================
// The local provider
// ===========================================================================

describe('local ticket provider', () => {
  test('round-trips a ticket through a file', async () => {
    const dir = temp('anvil-m3-tickets-')
    const provider = new LocalTicketProvider({ dir })
    const ref = await provider.create({
      title: 'Fix login redirect',
      body: 'Details here.',
    })
    const fetched = await provider.fetch(ref)
    assert.equal(fetched.title, 'Fix login redirect')
    assert.match(fetched.body ?? '', /Details here/)
    assert.equal(fetched.normalizedState, 'todo')
  })

  test('assigns incrementing ids', async () => {
    const dir = temp('anvil-m3-tickets2-')
    const provider = new LocalTicketProvider({ dir })
    assert.equal((await provider.create({ title: 'one' })).id, '1')
    assert.equal((await provider.create({ title: 'two' })).id, '2')
  })

  test('a comment appends without rewriting the ticket', async () => {
    const dir = temp('anvil-m3-tickets3-')
    const provider = new LocalTicketProvider({ dir })
    const ref = await provider.create({ title: 'one', body: 'Original body.' })
    await provider.comment(ref, 'A new consideration.')
    const after = await provider.fetch(ref)
    assert.match(after.body ?? '', /Original body\./, 'the original body must survive')
    assert.match(after.body ?? '', /A new consideration\./)
  })

  test('transitions change the recorded state', async () => {
    const dir = temp('anvil-m3-tickets4-')
    const provider = new LocalTicketProvider({ dir })
    const ref = await provider.create({ title: 'one' })
    await provider.transition(ref, 'in_progress')
    assert.equal((await provider.fetch(ref)).normalizedState, 'in_progress')
  })

  test('an unknown state is rejected rather than stored', async () => {
    const dir = temp('anvil-m3-tickets5-')
    const provider = new LocalTicketProvider({ dir })
    const ref = await provider.create({ title: 'one' })
    await assert.rejects(() => provider.transition(ref, 'nonsense' as never))
  })

  test('rejects an id that tries to escape the tickets directory', async () => {
    const dir = temp('anvil-m3-tickets6-')
    const provider = new LocalTicketProvider({ dir })
    await assert.rejects(
      () => provider.fetch({ provider: 'local', id: '../../etc/passwd', key: 'x' }),
      /Invalid ticket id/,
    )
  })

  test('lists and filters by state', async () => {
    const dir = temp('anvil-m3-tickets7-')
    const provider = new LocalTicketProvider({ dir })
    const a = await provider.create({ title: 'a' })
    const b = await provider.create({ title: 'b' })
    await provider.transition(b, 'done')
    assert.equal((await provider.list()).length, 2)
    const done = await provider.list({ state: 'done' })
    assert.deepEqual(
      done.map((r) => r.id),
      [b.id],
    )
    assert.deepEqual(
      (await provider.list({ state: 'todo' })).map((r) => r.id),
      [a.id],
    )
  })

  test('authStatus fails cleanly when the directory is missing', async () => {
    const provider = new LocalTicketProvider({
      dir: join(temp('anvil-m3-none-'), 'nope'),
    })
    const status = await provider.authStatus()
    assert.equal(status.ok, false)
    assert.match(status.remediation ?? '', /anvil issue create/)
  })

  test('parses acceptance criteria and a base branch', () => {
    const text = renderTicketFile({
      title: 'Fix it',
      body: '- [ ] first\n- [ ] second',
      state: 'todo',
      labels: ['bug'],
      baseBranch: 'develop',
    })
    const parsed = parseTicketFile(text, { provider: 'local', id: '1', key: 'local-1' }, '/x/1.md')
    assert.deepEqual(parsed.acceptance, ['first', 'second'])
    assert.equal(parsed.baseBranch, 'develop')
    assert.deepEqual(parsed.labels, ['bug'])
  })
})

// ===========================================================================
// Context bundle
// ===========================================================================

describe('context bundle', () => {
  test('carries the task, criteria, verify commands and risks', () => {
    const dir = makeRepo()
    const profile = buildProfile(dir, {
      root: dir,
      host: null,
      remote: null,
      defaultBranch: null,
    }).profile
    const bundle = renderContextBundle({
      ticket: ticket(),
      profile,
      branch: 'feat/local-1-add-login',
    })
    assert.match(bundle.content, /Add login redirect/)
    assert.match(bundle.content, /\[ \] Redirects to \/dashboard/)
    assert.match(bundle.content, /Working on local-1/)
    assert.match(bundle.content, /feat\/local-1-add-login/)
  })

  test('never states a command the profile did not detect', () => {
    const dir = makeRepo()
    const profile = buildProfile(dir, {
      root: dir,
      host: null,
      remote: null,
      defaultBranch: null,
    }).profile
    const bundle = renderContextBundle({
      ticket: ticket(),
      profile,
      branch: 'b',
    })
    // This repo has no test tooling at all, so the bundle must not invent any.
    assert.doesNotMatch(bundle.content, /`npm test`/)
  })

  test('marks a command that is only inferred', () => {
    const dir = makeRepo()
    const profile = buildProfile(dir, {
      root: dir,
      host: null,
      remote: null,
      defaultBranch: null,
    }).profile
    const withInferred: typeof profile = {
      ...profile,
      commands: { test: [{ cmd: 'cargo test', source: 'inferred' }] },
    }
    const bundle = renderContextBundle({
      ticket: ticket(),
      profile: withInferred,
      branch: 'b',
    })
    assert.match(bundle.content, /inferred/)
  })

  test('the AGENTS overlay points at the bundle rather than restating the repo', () => {
    const dir = makeRepo()
    const profile = buildProfile(dir, {
      root: dir,
      host: null,
      remote: null,
      defaultBranch: null,
    }).profile
    const overlay = renderAgentsOverlay({ ticket: ticket(), profile })
    assert.match(overlay.content, /ticket\.md/)
    assert.match(overlay.content, /AGENTS\.md/)
    assert.match(overlay.content, /still applies/)
  })
})

// ===========================================================================
// Claims, end to end
// ===========================================================================

describe('claims', () => {
  test('the worktree root is a short sibling, not inside the repo', () => {
    const root = defaultWorktreeRoot(join(temp('anvil-m3-wtr-'), 'acme-app'), null)
    assert.ok(!root.includes(join('acme-app', 'acme-app')), 'must not nest inside the repository')
    assert.match(root, /acme-app-worktrees$/)
  })

  test('a configured worktree root wins', () => {
    // Absolute *on this platform*, and compared against `resolve` because that is what the
    // function does with it: `C:/wt` is a relative path on Linux, so the original assertion
    // passed on Windows and failed on the two other CI runners.
    const configured = process.platform === 'win32' ? 'C:/wt' : '/wt'
    assert.equal(defaultWorktreeRoot('/repo', configured), resolve(configured))
  })

  test('claim creates a warm worktree and records it', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-cw-'), 'wt'),
    })

    assert.ok(existsSync(result.claim.worktreePath))
    assert.equal(result.claim.branch, 'feat/local-1-add-login-redirect')
    assert.equal(await currentBranch(result.claim.worktreePath), 'feat/local-1-add-login-redirect')

    // Warm: the context bundle and the overlay are both there.
    assert.ok(existsSync(join(result.claim.worktreePath, CONTEXT_FILE)))
    assert.ok(existsSync(join(result.claim.worktreePath, AGENTS_OVERLAY)))

    // And the ticket context is kept out of git, because it is company-internal.
    // This must NOT dirty the worktree: an edit to .gitignore would make every claim look
    // uncommitted, and `release` would then always refuse.
    const ignoreCheck = execFileSync('git', ['status', '--porcelain'], {
      cwd: result.claim.worktreePath,
      encoding: 'utf8',
    })
    assert.equal(ignoreCheck.trim(), '', 'a fresh claim must leave the worktree clean')

    const registry = readClaims(repo)
    assert.equal(registry.claims.length, 1)
    assert.equal(registry.claims[0]?.key, 'local-1')
  })

  test('a claim refuses when the base worktree status cannot be read', async () => {
    const repo = makeRepo()
    const wtRoot = join(temp('anvil-m3-base-status-fail-'), 'wt')
    const failing: GitRunner = async (args) => {
      if (args.includes('status')) {
        return { stdout: '', stderr: 'fatal: index file is unreadable', exitCode: 128 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    }

    await assert.rejects(
      () =>
        claimTicket({
          repoRoot: repo,
          ticket: ticket(),
          worktreeRoot: wtRoot,
          statusRunner: failing,
        }),
      /Cannot read the main worktree status: fatal: index file is unreadable/,
    )

    assert.equal(existsSync(join(wtRoot, 'local-1')), false, 'an unknown base status must not create a worktree')
    assert.deepEqual(readClaims(repo).claims, [], 'a refused claim must register nothing')
  })

  test('a claim can warm the worktree with optional resources', async () => {
    const repo = makeRepo()
    const seen: string[] = []
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-cwr-'), 'wt'),
      recommend: (worktreePath) => {
        seen.push(worktreePath)
        return [
          {
            kind: 'skill',
            label: 'testing-setup',
            why: 'Android test strategy and coverage.',
            location: 'C:/skills/testing-setup/SKILL.md',
            trust: 'installed locally',
            provenance: 'live',
          },
        ]
      },
    })

    // The callback is handed the worktree that was created, not the caller's checkout, so the
    // ranking reads the tree the work actually happens in.
    assert.deepEqual(seen, [result.claim.worktreePath])
    assert.ok(existsSync(seen[0] ?? ''))
    const bundle = readFileSync(join(result.claim.worktreePath, CONTEXT_FILE), 'utf8')
    assert.match(bundle, /## Recommended resources \(optional\)/)
    assert.match(bundle, /\*\*skill: testing-setup\*\* \(installed locally\)/)
    assert.match(bundle, /C:\/skills\/testing-setup\/SKILL\.md/)
  })

  test('a claim records the runner version, so the state is reproducible later', async () => {
    const repo = makeRepo()
    const bin = temp('anvil-m3-runner-')
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'opencode.cmd'), '@echo off\r\necho 1.2.3\r\n', 'utf8')
    } else {
      const stub = join(bin, 'opencode')
      writeFileSync(stub, '#!/bin/sh\necho 1.2.3\n', 'utf8')
      chmodSync(stub, 0o755)
    }

    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-cwv-'), 'wt'),
      runner: 'opencode',
      env: { ...process.env, PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` },
    })

    assert.equal(result.claim.agent?.runner, 'opencode')
    assert.equal(result.claim.agent?.version, '1.2.3')
    const stored = readClaims(repo).claims[0]
    assert.equal(stored?.agent?.version, '1.2.3')
  })

  test('an unreadable version is omitted rather than failing the claim', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-cwv2-'), 'wt'),
      runner: 'opencode',
      // An empty PATH means the probe cannot resolve the runner; the claim still succeeds.
      env: { ...process.env, PATH: '' },
    })

    assert.equal(result.claim.agent?.runner, 'opencode')
    assert.equal(result.claim.agent?.version, undefined)
  })

  test('claiming twice for the same ticket is refused, not renamed', async () => {
    const repo = makeRepo()
    const wtRoot = join(temp('anvil-m3-cw2-'), 'wt')
    await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: wtRoot,
    })
    await assert.rejects(
      () => claimTicket({ repoRoot: repo, ticket: ticket(), worktreeRoot: wtRoot }),
      /already exists/,
    )
  })

  test('an active claim is never replaced through a different branch prefix or worktree root', async () => {
    const repo = makeRepo()
    const first = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-cw2a-'), 'wt'),
    })
    await assert.rejects(
      () =>
        claimTicket({
          repoRoot: repo,
          ticket: ticket(),
          prefix: 'fix',
          worktreeRoot: join(temp('anvil-m3-cw2b-'), 'wt'),
        }),
      /active claim already exists/,
    )
    const registry = readClaims(repo)
    assert.equal(registry.claims.length, 1)
    assert.equal(registry.claims[0]?.createdAt, first.claim.createdAt)
    assert.equal(registry.claims[0]?.branch, first.claim.branch)
    assert.equal(registry.claims[0]?.state, 'active')
  })

  test('a branch that already exists is refused, not suffixed', async () => {
    const repo = makeRepo()
    // Something else -- a stale claim, or a human -- already made this branch.
    git(repo, 'branch', 'feat/local-1-add-login-redirect')
    await assert.rejects(
      () =>
        claimTicket({
          repoRoot: repo,
          ticket: ticket(),
          worktreeRoot: join(temp('anvil-m3-cw3-'), 'wt'),
        }),
      /already exists/,
    )
    assert.equal(readClaims(repo).claims.length, 0, 'a refused claim must register nothing')
  })

  test('two tickets with the same title get distinct branches', async () => {
    const repo = makeRepo()
    const wtRoot = join(temp('anvil-m3-cw3b-'), 'wt')
    await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: wtRoot,
    })
    const other = ticket({
      ref: { provider: 'local', id: '2', key: 'local-2' },
    })
    const second = await claimTicket({
      repoRoot: repo,
      ticket: other,
      worktreeRoot: wtRoot,
    })
    assert.equal(second.claim.branch, 'feat/local-2-add-login-redirect')
  })

  test('a preflight block creates nothing', async () => {
    const repo = makeRepo()
    const wtRoot = join(temp('anvil-m3-cw4-'), 'wt')
    mkdirSync(join(wtRoot, 'local-1'), { recursive: true })
    await assert.rejects(
      () => claimTicket({ repoRoot: repo, ticket: ticket(), worktreeRoot: wtRoot }),
      /Refusing to claim/,
    )
    // The blocked claim must not have created a branch or registered a worktree.
    assert.equal(await branchExists(repo, 'feat/local-1-add-login'), false)
    assert.equal(readClaims(repo).claims.length, 0)
  })

  test('a claim that fails while warming the worktree removes the worktree and branch it created', async () => {
    const repo = makeRepo()
    // A committed file named `.anvil` makes the first warm-up write fail after
    // `git worktree add` has already succeeded. No permission change is needed.
    writeFileSync(join(repo, '.anvil'), 'a file, not a directory\n', 'utf8')
    git(repo, 'add', '.anvil')
    git(repo, 'commit', '-m', 'block the state directory')
    const wtRoot = join(temp('anvil-m3-cfail-'), 'wt')

    await assert.rejects(
      () => claimTicket({ repoRoot: repo, ticket: ticket(), worktreeRoot: wtRoot }),
      /worktree and branch were removed/,
    )

    assert.equal(existsSync(join(wtRoot, 'local-1')), false, 'the half-warm worktree must be gone')
    assert.equal(await branchExists(repo, 'feat/local-1-add-login-redirect'), false)
    // The state path is a file, so the registry is unreadable rather than verifiably empty.
    assert.throws(() => readClaims(repo), /unsafe path/)
    await assert.rejects(() => findOrphanWorktrees(repo), /unsafe path/)
  })

  test('a claim that cannot record itself removes the worktree and branch', async () => {
    const repo = makeRepo()
    // A directory where claims.json belongs makes the atomic registry write fail. The
    // worktree is warm by then, so this is the late boundary after every other write.
    mkdirSync(join(repo, '.anvil', 'claims.json'), { recursive: true })
    const wtRoot = join(temp('anvil-m3-cfail2-'), 'wt')

    await assert.rejects(
      () => claimTicket({ repoRoot: repo, ticket: ticket(), worktreeRoot: wtRoot }),
      /worktree and branch were removed/,
    )

    assert.equal(existsSync(join(wtRoot, 'local-1')), false)
    assert.equal(await branchExists(repo, 'feat/local-1-add-login-redirect'), false)
    // The registry path is a directory, so the read fails loudly instead of looking empty.
    assert.throws(() => readClaims(repo), /unsafe claim registry/)
    await assert.rejects(() => findOrphanWorktrees(repo), /unsafe claim registry/)
  })

  test('the registry writer refuses a linked .anvil instead of writing through it', (t) => {
    if (!canCreateDirectoryLink()) {
      t.skip('this machine cannot create a directory link without elevation')
      return
    }
    const repo = makeRepo()
    const outside = temp('anvil-m3-link-out-')
    symlinkSync(outside, join(repo, '.anvil'), directoryLinkType)

    assert.throws(() => writeClaims(repo, { schemaVersion: 1, claims: [] }), /through a link/)
    assert.deepEqual(readdirSync(outside), [], 'a linked state directory must receive nothing')
  })

  test('a claim that would write through a linked .anvil removes the worktree and branch', async (t) => {
    if (!canCreateDirectoryLink()) {
      t.skip('this machine cannot create a directory link without elevation')
      return
    }
    const repo = makeRepo()
    const outside = temp('anvil-m3-link-out2-')
    symlinkSync(outside, join(repo, '.anvil'), directoryLinkType)
    const wtRoot = join(temp('anvil-m3-clink-'), 'wt')

    await assert.rejects(
      () => claimTicket({ repoRoot: repo, ticket: ticket(), worktreeRoot: wtRoot }),
      /worktree and branch were removed/,
    )

    assert.deepEqual(readdirSync(outside), [], 'the claim wrote nothing outside the repository')
    assert.equal(existsSync(join(wtRoot, 'local-1')), false)
    assert.equal(await branchExists(repo, 'feat/local-1-add-login-redirect'), false)
    assert.throws(() => readClaims(repo), /unsafe path/)
    await assert.rejects(() => findOrphanWorktrees(repo), /unsafe path/)
  })

  test('concurrent registrations from separate processes do not lose a claim', async () => {
    const repo = makeRepo()
    const keys = Array.from({ length: 6 }, (_, i) => `proc-${i + 1}`)

    await Promise.all(keys.map((key) => appendClaimFromAnotherProcess(repo, key)))

    const stored = readClaims(repo)
      .claims.map((c) => c.key)
      .sort()
    assert.deepEqual(stored, keys, 'every process-owned claim must survive')
    assert.deepEqual(
      readdirSync(join(repo, '.git', 'anvil-locks', 'claims.lock')),
      [],
      'every lock record must be released',
    )
  })

  test('a claims lock left by a dead process is broken instead of blocking the next writer', async () => {
    const repo = makeRepo()
    const stale = fakeLock(repo, 'claims', 999999999)

    await updateClaims(repo, (registry) => {
      registry.claims = []
    })

    assert.equal(existsSync(stale), false, 'the stale record is removed')
    assert.deepEqual(readdirSync(join(repo, '.git', 'anvil-locks', 'claims.lock')), [])
  })

  test('status reports uncommitted and unpushed separately', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-st-'), 'wt'),
    })
    writeFileSync(join(result.claim.worktreePath, 'scratch.txt'), 'x', 'utf8')

    const [status] = await claimStatuses(repo)
    assert.equal(status?.uncommitted, 1, "only the test's own scratch file")
    assert.equal(status?.unpushed, null, 'no upstream yet')
    assert.equal(status?.orphaned, false)
  })

  test('status marks a claim whose worktree vanished as orphaned', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-st2-'), 'wt'),
    })
    rmSync(result.claim.worktreePath, { recursive: true, force: true })

    const [status] = await claimStatuses(repo)
    assert.equal(status?.present, false)
    assert.equal(status?.orphaned, true, 'an active claim with no worktree is orphaned')
    assert.equal(status?.uncommitted, null, 'an absent worktree has no verified count')
    assert.equal(status?.statusProbe, 'unavailable')
  })

  test('status reports a failed worktree probe as unknown, not zero', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-st3-'), 'wt'),
    })
    // The directory exists but its Git metadata does not resolve, so `git status` fails.
    breakWorktreeGit(result.claim.worktreePath)

    const [status] = await claimStatuses(repo)
    assert.equal(status?.present, true)
    assert.equal(status?.uncommitted, null)
    assert.equal(status?.statusProbe, 'unavailable')
  })

  test('a rejected portfolio safety probe is unknown, not a rejected claim status', async () => {
    const repo = makeRepo()
    await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-probe-fail-'), 'wt'),
    })
    const failing: GitRunner = async (args) => {
      if (args.includes('--get-regexp')) throw new Error('spawn failed at /tmp/private/probe')
      return { stdout: '', stderr: '', exitCode: 0 }
    }

    const [status] = await claimStatuses(repo, { portfolioRead: true, statusRunner: failing })
    assert.equal(status?.statusReadOk, false)
    assert.match(status?.statusReason ?? '', /could not verify configured Git filters/i)
    assert.doesNotMatch(status?.statusReason ?? '', /\/tmp\/private\/probe/)
    assert.equal(status?.uncommitted, null)
    assert.equal(status?.statusProbe, 'unavailable')
  })

  test('a rejected portfolio status command is unknown, not a rejected claim status', async () => {
    const repo = makeRepo()
    await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-status-throw-'), 'wt'),
    })
    const failing: GitRunner = async (args, options) => {
      if (args.includes('status')) throw new Error('spawn failed at /tmp/private/status')
      return runGit(args, options)
    }

    const [status] = await claimStatuses(repo, { portfolioRead: true, statusRunner: failing })
    assert.equal(status?.statusReadOk, false)
    assert.match(status?.statusReason ?? '', /could not read Git status/i)
    assert.doesNotMatch(status?.statusReason ?? '', /\/tmp\/private\/status/)
    assert.equal(status?.uncommitted, null)
    assert.equal(status?.statusProbe, 'unavailable')
  })

  test('a rejected portfolio branch probe does not reject claim status', async () => {
    const repo = makeRepo()
    await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-branch-throw-'), 'wt'),
    })
    const failing: GitRunner = async (args, options) => {
      if (args.includes('rev-parse') && args.includes('--abbrev-ref')) {
        throw new Error('spawn failed at /tmp/private/branch')
      }
      return runGit(args, options)
    }

    const [status] = await claimStatuses(repo, { portfolioRead: true, statusRunner: failing })
    assert.equal(status?.statusReadOk, true, status?.statusReason ?? '')
    assert.equal(status?.branchMismatch, false, 'an unreadable branch cannot prove a mismatch')
  })

  test('a rejected portfolio metadata probe degrades only that field', async () => {
    const repo = makeRepo()
    await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-log-throw-'), 'wt'),
    })
    const failing: GitRunner = async (args, options) => {
      if (args.includes('log')) throw new Error('spawn failed at /tmp/private/log')
      return runGit(args, options)
    }

    const [status] = await claimStatuses(repo, { portfolioRead: true, statusRunner: failing })
    assert.equal(status?.statusReadOk, true, status?.statusReason ?? '')
    assert.equal(status?.uncommitted, 0)
    assert.equal(status?.lastCommitSubject, null)
    assert.equal(status?.lastCommitAgeSeconds, null)
  })

  test('release refuses to discard uncommitted work, and says why', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel-'), 'wt'),
    })
    writeFileSync(join(result.claim.worktreePath, 'scratch.txt'), 'important', 'utf8')

    const rel = await releaseClaim({ repoRoot: repo, key: 'local-1' })
    assert.equal(rel.worktreeRemoved, false)
    assert.match(rel.retainedBecause ?? '', /uncommitted/)
    assert.ok(existsSync(result.claim.worktreePath), 'the worktree must survive')
  })

  test('release refuses a worktree whose status could not be read', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel-unreadable-'), 'wt'),
    })
    const path = result.claim.worktreePath
    breakWorktreeGit(path)

    const rel = await releaseClaim({ repoRoot: repo, key: 'local-1' })
    assert.equal(rel.worktreeRemoved, false)
    assert.match(rel.retainedBecause ?? '', /status could not be read/)
    assert.ok(existsSync(path), 'an unreadable worktree must survive')
  })

  test('release refuses to discard a commit on a branch with no upstream', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel4-'), 'wt'),
    })
    const path = result.claim.worktreePath
    writeFileSync(join(path, 'work.txt'), 'committed but not pushed', 'utf8')
    git(path, 'add', 'work.txt')
    git(path, 'commit', '-m', 'work')

    // No upstream exists, so `git rev-list @{upstream}..HEAD` cannot report the commit.
    // Releasing here would delete the branch's only copy of the work.
    const rel = await releaseClaim({ repoRoot: repo, key: 'local-1' })
    assert.equal(rel.worktreeRemoved, false)
    assert.match(rel.retainedBecause ?? '', /1 unpushed commit/)
    assert.ok(existsSync(path), 'the worktree must survive')
  })

  test('release --force discards and removes', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel2-'), 'wt'),
    })
    writeFileSync(join(result.claim.worktreePath, 'scratch.txt'), 'junk', 'utf8')

    const rel = await releaseClaim({
      repoRoot: repo,
      key: 'local-1',
      force: true,
      deleteBranch: true,
    })
    assert.equal(rel.worktreeRemoved, true)
    assert.equal(rel.branchDeleted, true)
    assert.equal(existsSync(result.claim.worktreePath), false)
    assert.equal(await branchExists(repo, 'feat/local-1-add-login'), false)
  })

  test('releasing a clean claim works without --force', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel3-'), 'wt'),
    })
    const rel = await releaseClaim({ repoRoot: repo, key: 'local-1' })
    assert.equal(rel.worktreeRemoved, true)
    assert.equal(existsSync(result.claim.worktreePath), false)
  })

  test('a release never tears down a replacement that took the same key', async () => {
    // The dispatch guard resolves a claim under its lock, then the destructive step runs.
    // If the registry is replaced in between, releasing the new incarnation would remove
    // a worktree the block check never described.
    const repo = makeRepo()
    const claimed = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m2-rel-'), 'wt'),
    })
    const validated = claimed.claim
    const replacement = join(temp('anvil-m2-replacement-'), 'wt')
    mkdirSync(replacement, { recursive: true })
    const registry = readClaims(repo)
    writeClaims(repo, {
      ...registry,
      claims: registry.claims.map((entry) =>
        entry.key === validated.key
          ? {
              ...entry,
              branch: 'replacement-branch',
              worktreePath: replacement,
              createdAt: new Date(Date.now() + 1_000).toISOString(),
            }
          : entry,
      ),
    })
    await assert.rejects(
      releaseClaim({ repoRoot: repo, key: validated.key, force: true, claim: validated }),
      /changed after it was validated/,
    )
    assert.ok(existsSync(validated.worktreePath), 'the validated worktree is untouched')
    assert.ok(existsSync(replacement), 'the replacement is untouched')
  })

  test('a forced release of a locked worktree preserves the worktree, branch and active claim', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel5-'), 'wt'),
    })
    const path = result.claim.worktreePath
    git(repo, 'worktree', 'lock', path)

    await assert.rejects(
      () => releaseClaim({ repoRoot: repo, key: 'local-1', force: true, deleteBranch: true }),
      /worktree remove failed/,
    )

    // The removal failed, so nothing else may have happened: the branch is still in use,
    // the worktree is still on disk, and the registry still says the claim is active.
    assert.ok(existsSync(path))
    assert.equal(await branchExists(repo, result.claim.branch), true)
    assert.equal(readClaims(repo).claims[0]?.state, 'active')

    git(repo, 'worktree', 'unlock', path)
    const retry = await releaseClaim({ repoRoot: repo, key: 'local-1', force: true, deleteBranch: true })
    assert.equal(retry.worktreeRemoved, true, 'unlocking makes the same release retryable')
    assert.equal(retry.branchDeleted, true)
    assert.equal(existsSync(path), false)
  })

  test('a failed branch deletion is reported without pretending the release failed', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel6-'), 'wt'),
    })

    const rel = await releaseClaim({
      repoRoot: repo,
      key: 'local-1',
      deleteBranch: true,
      operations: {
        deleteBranch: async () => ({ exitCode: 1, stdout: '', stderr: 'branch is protected' }),
      },
    })

    assert.equal(rel.worktreeRemoved, true)
    assert.equal(rel.branchDeleted, false)
    assert.match(rel.branchRetainedBecause ?? '', /branch is protected/)
    assert.equal(existsSync(result.claim.worktreePath), false)
    assert.equal(readClaims(repo).claims[0]?.state, 'released')
  })

  test('a failed registry write after removal names the stale claim it leaves behind', async () => {
    const repo = makeRepo()
    const result = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-m3-rel7-'), 'wt'),
    })

    await assert.rejects(
      () =>
        releaseClaim({
          repoRoot: repo,
          key: 'local-1',
          operations: {
            writeRegistry: () => {
              throw new Error('disk full')
            },
          },
        }),
      /Released local-1 but could not update the claim registry: disk full/,
    )

    assert.equal(existsSync(result.claim.worktreePath), false, 'the worktree was already removed')
    const [status] = await claimStatuses(repo)
    assert.equal(status?.claim.state, 'active', 'the old registry survived the failed write')
    assert.equal(status?.orphaned, true, 'status identifies the stale claim for cleanup')
  })

  test('a registry replacement waits for the destructive release, then survives it', async () => {
    const repo = makeRepo()
    const worktreeRoot = join(temp('anvil-release-reclaim-'), 'wt')
    const claimed = await claimTicket({ repoRoot: repo, ticket: ticket(), worktreeRoot })
    const replacement = join(temp('anvil-release-replacement-'), 'wt')
    mkdirSync(replacement, { recursive: true })
    let writer: ReturnType<typeof startClaimsUpdate> | undefined
    await releaseClaim({
      repoRoot: repo,
      key: 'local-1',
      operations: {
        removeWorktree: async (...args) => {
          // The child announces itself, then blocks on the claims lock the release holds.
          writer = startClaimsUpdate(
            repo,
            `const current = registry.claims.find((claim) => claim.key === 'local-1')
             if (current) {
               current.branch = 'replacement-branch'
               current.worktreePath = ${JSON.stringify(replacement)}
               current.createdAt = new Date(Date.now() + 1000).toISOString()
               current.state = 'active'
             }`,
            'anvil-release-replacement-writer-',
          )
          await waitForFile(writer.ready, 'the replacement writer')
          await new Promise((resolve) => setTimeout(resolve, 200))
          assert.equal(existsSync(writer.done), false, 'replacement must not run during the destructive release')
          return removeWorktree(...args)
        },
      },
    })
    assert.ok(writer !== undefined)
    await writer.exited
    const saved = readClaims(repo).claims[0]
    assert.equal(saved?.branch, 'replacement-branch')
    assert.equal(saved?.state, 'active')
    assert.equal(saved?.worktreePath, replacement)
    assert.equal(existsSync(claimed.claim.worktreePath), false, 'the released incarnation is gone')
  })

  test('a real re-claim after release leaves a consistent replacement worktree', async () => {
    // The lock-timing regression above replaces the registry entry synthetically. This
    // keeps the original test's end-to-end check: after the release, claim the same key
    // again for real and verify the replacement exists on its own branch.
    const repo = makeRepo()
    const first = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-reclaim-first-'), 'wt'),
    })
    await releaseClaim({ repoRoot: repo, key: 'local-1', deleteBranch: true })
    assert.equal(existsSync(first.claim.worktreePath), false)
    assert.equal(await branchExists(repo, first.claim.branch), false)

    const second = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: join(temp('anvil-reclaim-second-'), 'wt'),
    })
    assert.notEqual(second.claim.worktreePath, first.claim.worktreePath)
    assert.equal(existsSync(second.claim.worktreePath), true, 'the replacement worktree exists')
    assert.equal(await currentBranch(second.claim.worktreePath), second.claim.branch)
    const [status] = await claimStatuses(repo)
    assert.equal(status?.claim.key, 'local-1')
    assert.equal(status?.orphaned, false)
    assert.equal(status?.branchMismatch, false)
  })

  test('release keeps concurrent launch metadata written while it removes the worktree', async () => {
    const repo = makeRepo()
    await claimTicket({ repoRoot: repo, ticket: ticket(), worktreeRoot: join(temp('anvil-release-launch-'), 'wt') })
    let writer: ReturnType<typeof startClaimsUpdate> | undefined
    await releaseClaim({
      repoRoot: repo,
      key: 'local-1',
      operations: {
        removeWorktree: async (...args) => {
          writer = startClaimsUpdate(
            repo,
            `if (registry.claims[0]) registry.claims[0].agent = { runner: 'opencode', pid: 12345 }`,
            'anvil-release-metadata-writer-',
          )
          await waitForFile(writer.ready, 'the metadata writer')
          await new Promise((resolve) => setTimeout(resolve, 200))
          assert.equal(existsSync(writer.done), false, 'the metadata update waits for the release lock')
          return removeWorktree(...args)
        },
      },
    })
    assert.ok(writer !== undefined)
    await writer.exited
    const saved = readClaims(repo).claims[0]
    assert.equal(saved?.state, 'released')
    assert.equal(saved?.agent?.pid, 12345)
  })

  test('three claims coexist with no cross-contamination', async () => {
    const repo = makeRepo()
    const wtRoot = join(temp('anvil-m3-crew-'), 'wt')
    const paths: string[] = []
    for (const n of [1, 2, 3]) {
      const t = ticket({
        ref: { provider: 'local', id: String(n), key: `local-${n}` },
        title: `Task number ${n}`,
      })
      const r = await claimTicket({
        repoRoot: repo,
        ticket: t,
        worktreeRoot: wtRoot,
      })
      paths.push(r.claim.worktreePath)
    }

    assert.equal(new Set(paths).size, 3, 'each claim gets its own worktree')
    assert.equal(readClaims(repo).claims.length, 3)

    // A write in one worktree must not appear in another.
    writeFileSync(join(paths[0] as string, 'only-here.txt'), 'x', 'utf8')
    assert.ok(existsSync(join(paths[0] as string, 'only-here.txt')))
    assert.equal(existsSync(join(paths[1] as string, 'only-here.txt')), false)
    assert.equal(existsSync(join(paths[2] as string, 'only-here.txt')), false)

    // And each is on its own branch.
    assert.equal(await currentBranch(paths[0] as string), 'feat/local-1-task-number-1')
    assert.equal(await currentBranch(paths[1] as string), 'feat/local-2-task-number-2')
    assert.equal(await currentBranch(paths[2] as string), 'feat/local-3-task-number-3')

    // The main worktree is untouched by all of it.
    assert.equal(await currentBranch(repo), 'main')
  })

  test('orphan worktrees are found', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-orphan-'), 'stray')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/stray',
      baseRef: 'main',
    })
    const orphans = await findOrphanWorktrees(repo)
    assert.equal(orphans.length, 1)
    assert.ok((orphans[0] ?? '').endsWith('stray'))
  })

  test('a missing claim registry is a verified empty registry', async () => {
    const repo = makeRepo()
    assert.equal(existsSync(join(repo, '.anvil')), false)
    assert.deepEqual(readClaims(repo), { schemaVersion: 1, claims: [] })
    assert.equal(existsSync(join(repo, '.anvil')), false, 'a missing .anvil stays missing')
  })

  test('a corrupt claims file is an error, not an empty registry', async () => {
    const repo = makeRepo()
    const registry = join(repo, '.anvil', 'claims.json')
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    writeFileSync(registry, 'not json at all', 'utf8')
    assert.throws(() => readClaims(repo), /not valid JSON/)
    assert.equal(readFileSync(registry, 'utf8'), 'not json at all', 'the corrupt file is not overwritten')
  })

  test('a claims file without a claims array is a corrupt registry', async () => {
    const repo = makeRepo()
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    writeFileSync(join(repo, '.anvil', 'claims.json'), JSON.stringify({ schemaVersion: 1, claims: 'nope' }), 'utf8')
    assert.throws(() => readClaims(repo), /corrupt/)
  })

  test('a registry with an unsupported schemaVersion is corrupt', async () => {
    const repo = makeRepo()
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    writeFileSync(join(repo, '.anvil', 'claims.json'), JSON.stringify({ schemaVersion: 2, claims: [] }), 'utf8')
    assert.throws(() => readClaims(repo), /corrupt: schemaVersion must be 1/)
  })

  test('a registry with a malformed claim is corrupt and a release does not rewrite it', async () => {
    const repo = makeRepo()
    const registry = join(repo, '.anvil', 'claims.json')
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    const bytes = `${JSON.stringify(
      {
        schemaVersion: 1,
        claims: [
          {
            key: 'local-1',
            ticket: { provider: 'local', id: '1', key: 'local-1' },
            branch: 'feat/one',
            baseBranch: 'main',
            baseRef: 'main',
            worktreePath: join(repo, 'wt'),
            worktreeId: null,
            state: 'not-a-state',
            createdAt: new Date().toISOString(),
          },
        ],
      },
      null,
      2,
    )}\n`
    writeFileSync(registry, bytes, 'utf8')

    await assert.rejects(() => releaseClaim({ repoRoot: repo, key: 'local-1' }), /corrupt: claims\[0\] state/)
    assert.equal(readFileSync(registry, 'utf8'), bytes, 'a failed read must not rewrite the registry')
  })

  test('a symlinked .anvil directory is an unsafe registry path', async (t) => {
    const repo = makeRepo()
    const outside = temp('anvil-claims-outside-')
    writeFileSync(join(outside, 'claims.json'), JSON.stringify({ schemaVersion: 1, claims: [] }), 'utf8')
    if (!canCreateDirectoryLink()) {
      t.skip('directory links unavailable without elevation')
      return
    }
    symlinkSync(outside, join(repo, '.anvil'), directoryLinkType)
    assert.throws(() => readClaims(repo), /unsafe path/)
  })

  test('a symlinked claims file is an unsafe registry path', async (t) => {
    const repo = makeRepo()
    const outside = temp('anvil-claims-file-outside-')
    const target = join(outside, 'claims.json')
    writeFileSync(target, JSON.stringify({ schemaVersion: 1, claims: [] }), 'utf8')
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    try {
      symlinkSync(target, join(repo, '.anvil', 'claims.json'), 'file')
    } catch {
      t.skip('file symlinks unavailable without elevation')
      return
    }
    assert.throws(() => readClaims(repo), /unsafe claim registry/)
  })

  test('a non-regular claims file is an unsafe registry path', async () => {
    const repo = makeRepo()
    mkdirSync(join(repo, '.anvil', 'claims.json'), { recursive: true })
    assert.throws(() => readClaims(repo), /unsafe claim registry/)
  })

  test('the registry open never waits on a swapped-in FIFO and still refuses a link', () => {
    const flags = claimRegistryOpenFlags()
    assert.equal(flags & (constants.O_WRONLY | constants.O_RDWR), 0, 'the registry is opened read-only')
    if (typeof constants.O_NOFOLLOW === 'number') {
      assert.notEqual(flags & constants.O_NOFOLLOW, 0, 'a link swapped in before open must be refused')
    }
    if (typeof constants.O_NONBLOCK === 'number') {
      assert.notEqual(flags & constants.O_NONBLOCK, 0, 'a FIFO swapped in before open must not block')
    }
  })

  test('the post-read registry check refuses a replaced, missing or linked file', () => {
    const repo = makeRepo()
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    const path = join(repo, '.anvil', 'claims.json')
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, claims: [] }), 'utf8')
    const opened = lstatSync(path)
    assert.doesNotThrow(() => verifyRegistryFile(path, opened))

    const other = join(repo, '.anvil', 'other.json')
    writeFileSync(other, JSON.stringify({ schemaVersion: 1, claims: [] }), 'utf8')
    assert.throws(() => verifyRegistryFile(path, lstatSync(other)), /unsafe claim registry/)

    rmSync(path)
    assert.throws(() => verifyRegistryFile(path, opened), /unsafe claim registry/)

    writeFileSync(path, JSON.stringify({ schemaVersion: 1, claims: [] }), 'utf8')
    const current = lstatSync(path)
    try {
      rmSync(path)
      symlinkSync(other, path, 'file')
    } catch {
      // File symlinks need elevation or Developer Mode on some Windows runners.
      return
    }
    assert.throws(() => verifyRegistryFile(path, current), /unsafe claim registry/)
  })
})

describe('shared state resolves against the main worktree', () => {
  // A disposable worktree must not own the registry that tracks the other worktrees, and
  // `anvil issue refresh` run inside a worktree must find the same tickets `anvil claim`
  // did outside it. Both were broken before mainWorktreeRoot existed.
  test('mainWorktreeRoot returns the main repo from inside a worktree', async () => {
    const repo = makeRepo()
    const wt = join(temp('anvil-m3-main-'), 'local-1')
    await addWorktree({
      cwd: repo,
      path: wt,
      branch: 'feat/x',
      baseRef: 'main',
    })

    const fromMain = await mainWorktreeRoot(repo)
    const fromWorktree = await mainWorktreeRoot(wt)
    assert.ok(fromWorktree !== null)
    assert.equal(
      fromWorktree?.toLowerCase(),
      fromMain?.toLowerCase(),
      'a worktree must resolve to the same main root as the repo itself',
    )
  })

  test('the claims registry is shared: a claim made from a worktree is visible outside', async () => {
    const repo = makeRepo()
    const wtRoot = join(temp('anvil-m3-shared-'), 'wt')
    const first = await claimTicket({
      repoRoot: repo,
      ticket: ticket(),
      worktreeRoot: wtRoot,
    })
    assert.equal(readClaims(repo).claims.length, 1)

    // Status run against the worktree's own path must still find the registry in the
    // main worktree, not look for one inside the worktree.
    const seenFromWorktree = await claimStatuses((await mainWorktreeRoot(first.claim.worktreePath)) ?? repo)
    assert.equal(seenFromWorktree.length, 1)
    assert.equal(seenFromWorktree[0]?.claim.key, 'local-1')
  })

  test('tickets written in the main repo are readable from a worktree', async () => {
    const repo = makeRepo()
    const dir = join(repo, '.anvil', 'tickets')
    const provider = new LocalTicketProvider({ dir })
    await provider.create({ title: 'Shared ticket' })
    assert.equal((await provider.fetch({ provider: 'local', id: '1', key: 'local-1' })).title, 'Shared ticket')
  })
})

// ===========================================================================
// Portfolio claim membership and session containment
// ===========================================================================

describe('claim worktree membership', () => {
  function repoWithWorktree(branch = 'feat/local-1') {
    const repo = makeRepo()
    const root = temp('anvil-membership-')
    const worktree = join(root, 'worktree')
    git(repo, 'worktree', 'add', '-b', branch, worktree)
    return { repo, root, worktree }
  }

  test('verifies a registered worktree on the claim branch', async () => {
    const { repo, worktree } = repoWithWorktree()
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'feat/local-1', worktreePath: worktree })
    assert.equal(result.status, 'verified')
    assert.equal(result.canonicalWorktreePath, realpathSync.native(worktree))
    assert.equal(result.reason, null)
  })

  test('the slot main root is not a claim worktree', async () => {
    const repo = makeRepo()
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'main', worktreePath: repo })
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason ?? '', /not a registered worktree/)
  })

  test('a wrong branch is unavailable', async () => {
    const { repo, worktree } = repoWithWorktree('feat/other')
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'feat/local-1', worktreePath: worktree })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'claim branch is not checked out')
  })

  test('a detached worktree is unavailable', async () => {
    const repo = makeRepo()
    const root = temp('anvil-membership-detached-')
    const worktree = join(root, 'worktree')
    git(repo, 'worktree', 'add', '--detach', worktree)
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'feat/local-1', worktreePath: worktree })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'claim branch is not checked out')
  })

  test('a subdirectory of a registered worktree is not the registered root', async () => {
    const { repo, worktree } = repoWithWorktree()
    const subdirectory = join(worktree, 'nested')
    mkdirSync(subdirectory)
    const result = await verifyClaimWorktreeMembership(repo, {
      branch: 'feat/local-1',
      worktreePath: subdirectory,
    })
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason ?? '', /not a registered worktree/)
  })

  test('a removed worktree is not present', async () => {
    const { repo, worktree } = repoWithWorktree()
    git(repo, 'worktree', 'remove', '--force', worktree)
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'feat/local-1', worktreePath: worktree })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'claim worktree is not present')
  })

  test('a path reused by another repository is not a registered worktree', async () => {
    const { repo } = repoWithWorktree()
    const other = makeRepo()
    const otherRoot = temp('anvil-membership-other-')
    const otherWorktree = join(otherRoot, 'worktree')
    // A linked worktree of another repository, on the same branch name.
    git(other, 'worktree', 'add', '-b', 'feat/local-1', otherWorktree)

    for (const candidate of [other, otherWorktree]) {
      const result = await verifyClaimWorktreeMembership(repo, {
        branch: 'feat/local-1',
        worktreePath: candidate,
      })
      assert.equal(result.status, 'unavailable')
      assert.match(result.reason ?? '', /not a registered worktree/)
    }
  })

  test('a prunable registration over a replacement repository never runs Git from that path', async () => {
    const { repo, worktree } = repoWithWorktree()
    // Delete the worktree directory (not its registration) and put a different repository
    // at the same path. On hosts that mark the stale registration prunable, membership must
    // reject it before any Git command is run inside the replacement.
    rmSync(worktree, { recursive: true, force: true })
    mkdirSync(worktree)
    git(worktree, 'init', '--initial-branch=main')
    git(worktree, 'config', 'user.email', 'test@example.com')
    git(worktree, 'config', 'user.name', 'Test')
    writeFileSync(join(worktree, 'README.md'), '# replacement\n', 'utf8')
    git(worktree, 'add', '.')
    git(worktree, 'commit', '-m', 'replacement')
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch: 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })

    const head = git(repo, 'rev-parse', 'HEAD').trim()
    const listing = [
      `worktree ${repo}\0HEAD ${head}\0branch refs/heads/main\0\0`,
      `worktree ${worktree}\0HEAD ${head}\0branch refs/heads/feat/local-1\0prunable gitdir file points to non-existent location\0\0`,
    ].join('')
    const calls: Array<{ args: string[]; cwd?: string }> = []
    const membershipRunner: GitRunner = async (args, options) => {
      calls.push({ args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) })
      if (args.includes('worktree') && args.includes('list')) {
        return { stdout: listing, stderr: '', exitCode: 0 }
      }
      return runGit(args, options)
    }
    let statusCalls = 0
    const statusRunner: GitRunner = async (args, options) => {
      statusCalls += 1
      return runGit(args, options)
    }

    const [status] = await claimStatuses(repo, { portfolioRead: true, membershipRunner, statusRunner })
    assert.equal(statusCalls, 0)
    assert.equal(status?.worktreeMembership, 'unavailable')
    assert.equal(status?.worktreeMembershipReason, 'claim worktree is not present')
    assert.equal(status?.canonicalWorktreePath, null)
    assert.ok(calls.length > 0)
    assert.equal(
      calls.every(
        (call) =>
          call.cwd !== undefined && !sameCanonicalPath(realpathSync.native(call.cwd), realpathSync.native(worktree)),
      ),
      true,
      'the replacement path must never be used to resolve Git metadata',
    )
  })

  test('a root replaced after the listing is never probed from the candidate', async (t) => {
    const { repo, worktree } = repoWithWorktree()
    const canonicalWorktree = realpathSync.native(worktree)
    const probe = lstatSync(canonicalWorktree, { throwIfNoEntry: false, bigint: true })
    if (probe === undefined || probe.ino === 0n) {
      t.skip('this host does not expose a stable inode')
      return
    }
    const swappedInode = (stat: BigIntStats): BigIntStats =>
      new Proxy(stat, {
        get(target, property, receiver) {
          if (property === 'ino') return target.ino + 1n
          return Reflect.get(target, property, receiver)
        },
      })
    let captures = 0
    const rootLstat = (path: string): BigIntStats | undefined => {
      const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
      if (stat === undefined || !sameCanonicalPath(path, canonicalWorktree)) return stat
      captures += 1
      // The first capture happens before the listing; a replacement after the listing must be
      // visible to the re-capture that follows the registered-root match.
      return captures === 1 ? stat : swappedInode(stat)
    }
    const calls: Array<{ args: string[]; cwd?: string }> = []
    const membershipRunner: GitRunner = async (args, options) => {
      calls.push({ args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) })
      return runGit(args, options)
    }

    const result = await verifyClaimWorktreeMembership(
      repo,
      { branch: 'feat/local-1', worktreePath: worktree },
      { rootLstat, run: membershipRunner },
    )
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason ?? '', /root changed/)
    assert.ok(captures > 0, 'the root identity seam fired')
    assert.equal(
      calls.some((call) => call.args.includes('worktree') && call.args.includes('list')),
      true,
      'the slot listing still runs',
    )
    assert.equal(
      calls.some(
        (call) => call.cwd !== undefined && sameCanonicalPath(realpathSync.native(call.cwd), canonicalWorktree),
      ),
      false,
      'no Git command may run from a root replaced after the listing',
    )
  })

  test('a root swapped between candidate probes stops the next probe', async (t) => {
    for (const boundary of ['toplevel', 'common'] as const) {
      const { repo, worktree } = repoWithWorktree()
      const canonicalWorktree = realpathSync.native(worktree)
      const probe = lstatSync(canonicalWorktree, { throwIfNoEntry: false, bigint: true })
      if (probe === undefined || probe.ino === 0n) {
        t.skip('this host does not expose a stable inode')
        return
      }
      let swapped = false
      let rootChecks = 0
      const rootLstat = (path: string): BigIntStats | undefined => {
        const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
        if (stat === undefined || !sameCanonicalPath(path, canonicalWorktree)) return stat
        rootChecks += 1
        if (!swapped) return stat
        return new Proxy(stat, {
          get(target, property, receiver) {
            if (property === 'ino') return target.ino + 1n
            return Reflect.get(target, property, receiver)
          },
        })
      }
      const calls: Array<{ args: string[]; cwd?: string }> = []
      const membershipRunner: GitRunner = async (args, options) => {
        calls.push({ args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) })
        const result = await runGit(args, options)
        const isCandidate =
          options?.cwd !== undefined && sameCanonicalPath(realpathSync.native(options.cwd), canonicalWorktree)
        const isBoundary =
          boundary === 'toplevel' ? args.includes('--show-toplevel') : args.includes('--git-common-dir')
        if (isCandidate && isBoundary) swapped = true
        return result
      }

      const result = await verifyClaimWorktreeMembership(
        repo,
        { branch: 'feat/local-1', worktreePath: worktree },
        { rootLstat, run: membershipRunner },
      )
      assert.equal(result.status, 'unavailable', boundary)
      assert.match(result.reason ?? '', /root changed/, boundary)
      assert.ok(rootChecks > 0, `${boundary}: the root identity seam fired`)
      const candidateCalls = calls.filter(
        (call) => call.cwd !== undefined && sameCanonicalPath(realpathSync.native(call.cwd), canonicalWorktree),
      )
      // The capability probe runs through the same runner from the candidate too, so the
      // count includes it before the boundary probe that triggers the swap.
      assert.equal(candidateCalls.length, boundary === 'toplevel' ? 2 : 3, boundary)
      assert.equal(
        candidateCalls.some((call) => call.args.includes('symbolic-ref')),
        false,
        `${boundary}: the probe after the swap must not run`,
      )
    }
  })

  test('a replacement repository at a stale registered path is unavailable', async () => {
    const { repo, worktree } = repoWithWorktree()
    rmSync(worktree, { recursive: true, force: true })
    mkdirSync(worktree)
    git(worktree, 'init', '--initial-branch=main')
    git(worktree, 'config', 'user.email', 'test@example.com')
    git(worktree, 'config', 'user.name', 'Test')
    writeFileSync(join(worktree, 'README.md'), '# replacement\n', 'utf8')
    git(worktree, 'add', '.')
    git(worktree, 'commit', '-m', 'replacement')

    const result = await verifyClaimWorktreeMembership(repo, {
      branch: 'feat/local-1',
      worktreePath: worktree,
    })
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason ?? '', /different Git repository/)
    assert.equal(result.rootIdentity, null)
  })

  test('a directory link to the registered worktree passes and uses its canonical target', async (t) => {
    if (!canCreateDirectoryLink()) {
      t.skip('directory links are not available on this host')
      return
    }
    const { repo, worktree } = repoWithWorktree()
    const alias = join(temp('anvil-membership-alias-'), 'alias')
    try {
      symlinkSync(worktree, alias, directoryLinkType)
    } catch {
      t.skip('directory links are not available on this host')
      return
    }
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'feat/local-1', worktreePath: alias })
    assert.equal(result.status, 'verified')
    assert.equal(result.canonicalWorktreePath, realpathSync.native(worktree))
  })

  test('an 8.3 short path to the registered worktree verifies', async (t) => {
    if (process.platform !== 'win32') {
      t.skip('8.3 short paths are a Windows filesystem feature')
      return
    }
    const { repo, worktree } = repoWithWorktree()
    const probe = spawnSync('cmd', ['/d', '/c', `for %I in ("${worktree}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
    })
    if (probe.status !== 0) {
      t.skip('could not obtain an 8.3 short path on this host')
      return
    }
    const short = (probe.stdout ?? '').trim()
    if (short === '') {
      t.skip('could not obtain an 8.3 short path on this host')
      return
    }
    // The valid alias canonicalizes to the long path, so compare the raw strings instead.
    // Skip only when the command did not produce a distinct alias at all.
    if (win32.normalize(short).toLowerCase() === win32.normalize(worktree).toLowerCase()) {
      t.skip('8.3 short names are disabled on this host')
      return
    }
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'feat/local-1', worktreePath: short })
    assert.equal(result.status, 'verified')
    assert.equal(result.canonicalWorktreePath, realpathSync.native(worktree))
  })

  test('a directory link to an unregistered checkout fails', async (t) => {
    if (!canCreateDirectoryLink()) {
      t.skip('directory links are not available on this host')
      return
    }
    const { repo } = repoWithWorktree()
    const unregistered = makeRepo()
    const alias = join(temp('anvil-membership-unregistered-alias-'), 'alias')
    try {
      symlinkSync(unregistered, alias, directoryLinkType)
    } catch {
      t.skip('directory links are not available on this host')
      return
    }
    const result = await verifyClaimWorktreeMembership(repo, { branch: 'feat/local-1', worktreePath: alias })
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason ?? '', /not a registered worktree/)
  })

  test('an unregistered path runs Git only from the slot root and never probes status', async () => {
    const { repo, worktree } = repoWithWorktree()
    const subdirectory = join(worktree, 'nested')
    mkdirSync(subdirectory)
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch: 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: subdirectory,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    const calls: Array<{ args: string[]; cwd?: string }> = []
    const membershipRunner: GitRunner = async (args, options) => {
      calls.push({ args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) })
      return runGit(args, options)
    }
    let statusCalls = 0
    const statusRunner: GitRunner = async (args, options) => {
      statusCalls += 1
      return runGit(args, options)
    }

    const [status] = await claimStatuses(repo, { portfolioRead: true, membershipRunner, statusRunner })
    assert.equal(statusCalls, 0)
    assert.match(status?.worktreeMembershipReason ?? '', /not a registered worktree/)
    assert.ok(calls.length > 0)
    const canonicalSubdirectory = realpathSync.native(subdirectory)
    assert.equal(
      calls.every(
        (call) => call.cwd === undefined || !sameCanonicalPath(realpathSync.native(call.cwd), canonicalSubdirectory),
      ),
      true,
      'the candidate path must never be used to resolve Git metadata',
    )
    assert.equal(
      calls.every(
        (call) => call.cwd !== undefined && sameCanonicalPath(realpathSync.native(call.cwd), realpathSync.native(repo)),
      ),
      true,
    )
  })

  test('a rejected membership probe is unavailable without a status probe', async () => {
    const { repo, worktree } = repoWithWorktree()
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch: 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    let statusCalls = 0
    const membershipRunner: GitRunner = async () => {
      throw new Error('membership spawn failed')
    }
    const statusRunner: GitRunner = async (args, options) => {
      statusCalls += 1
      return runGit(args, options)
    }

    const [status] = await claimStatuses(repo, { portfolioRead: true, membershipRunner, statusRunner })
    assert.equal(statusCalls, 0)
    assert.equal(status?.worktreeMembership, 'unavailable')
    assert.equal(status?.worktreeMembershipReason, 'claim worktree membership could not be verified')
  })

  test('a filesystem error while checking membership is unavailable without a status probe', async () => {
    const { repo, worktree } = repoWithWorktree()
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch: 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    const failures = [
      { name: 'slot root', path: realpathSync.native(repo) },
      { name: 'claim path', path: realpathSync.native(worktree) },
    ]
    for (const failure of failures) {
      let statusCalls = 0
      let seamCalls = 0
      const statusRunner: GitRunner = async (args, options) => {
        statusCalls += 1
        return runGit(args, options)
      }
      const membershipLstat = (path: string) => {
        if (sameCanonicalPath(canonicalSeamPath(path), canonicalSeamPath(failure.path))) {
          seamCalls += 1
          throw Object.assign(new Error(`cannot stat ${failure.name}`), { code: 'EIO' })
        }
        return lstatSync(path, { throwIfNoEntry: false })
      }

      const [status] = await claimStatuses(repo, {
        portfolioRead: true,
        membershipLstat,
        statusRunner,
      })
      assert.ok(seamCalls > 0, `${failure.name}: the injected lstat seam fired`)
      assert.equal(statusCalls, 0, failure.name)
      assert.equal(status?.worktreeMembership, 'unavailable', failure.name)
      assert.equal(status?.worktreeMembershipReason, 'claim worktree membership could not be verified', failure.name)
      assert.equal(status?.statusProbe, 'unavailable', failure.name)
      assert.equal(status?.statusReadOk, false, failure.name)
      assert.equal(status?.uncommitted, null, failure.name)
    }
  })

  test('a root replaced after verification is unavailable before the status probe', async (t) => {
    const { repo, worktree } = repoWithWorktree()
    const canonicalWorktree = realpathSync.native(worktree)
    const probe = lstatSync(canonicalWorktree, { throwIfNoEntry: false, bigint: true })
    if (probe === undefined || probe.ino === 0n) {
      t.skip('this host does not expose a stable inode')
      return
    }
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch: 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })

    let rootChecks = 0
    const swappedInode = (stat: BigIntStats): BigIntStats =>
      new Proxy(stat, {
        get(target, property, receiver) {
          if (property === 'ino') return target.ino + 1n
          return Reflect.get(target, property, receiver)
        },
      })
    const membershipRootLstat = (path: string): BigIntStats | undefined => {
      const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
      if (stat === undefined || !sameCanonicalPath(path, canonicalWorktree)) return stat
      rootChecks += 1
      // Capture and the verifier's closing check are the first two probes. Everything after
      // that sees a different directory at the same canonical path.
      return rootChecks <= 2 ? stat : swappedInode(stat)
    }
    let statusCalls = 0
    const statusRunner: GitRunner = async (args, options) => {
      statusCalls += 1
      return runGit(args, options)
    }

    const [status] = await claimStatuses(repo, {
      portfolioRead: true,
      membershipRootLstat,
      statusRunner,
    })
    assert.equal(statusCalls, 0)
    assert.equal(status?.worktreeMembership, 'unavailable')
    assert.match(status?.worktreeMembershipReason ?? '', /root changed/)
    assert.ok(rootChecks > 0, 'the root identity seam fired')
    assert.equal(status?.statusProbe, 'unavailable')
    assert.equal(status?.statusReadOk, false)
    assert.equal(status?.uncommitted, null)
  })

  test('a root replaced during the status probe stops the next Git call', async (t) => {
    const { repo, worktree } = repoWithWorktree()
    const canonicalWorktree = realpathSync.native(worktree)
    const probe = lstatSync(canonicalWorktree, { throwIfNoEntry: false, bigint: true })
    if (probe === undefined || probe.ino === 0n) {
      t.skip('this host does not expose a stable inode')
      return
    }
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch: 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })

    let swapped = false
    let rootChecks = 0
    const membershipRootLstat = (path: string): BigIntStats | undefined => {
      const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
      if (stat === undefined || !sameCanonicalPath(path, canonicalWorktree)) return stat
      rootChecks += 1
      if (!swapped) return stat
      return new Proxy(stat, {
        get(target, property, receiver) {
          if (property === 'ino') return target.ino + 1n
          return Reflect.get(target, property, receiver)
        },
      })
    }
    let statusCalls = 0
    const statusRunner: GitRunner = async (args, options) => {
      statusCalls += 1
      const result = await runGit(args, options)
      // Replace the root after the first status-probe invocation returns. The wrapper's
      // closing check must see the change and refuse every later invocation.
      if (statusCalls === 1) swapped = true
      return result
    }

    const [status] = await claimStatuses(repo, {
      portfolioRead: true,
      membershipRootLstat,
      statusRunner,
    })
    assert.equal(statusCalls, 1)
    assert.equal(status?.worktreeMembership, 'unavailable')
    assert.equal(status?.worktreeMembershipReason, 'claim worktree root changed while it was being read')
    assert.ok(rootChecks > 0, 'the root identity seam fired')
    assert.equal(status?.statusProbe, 'unavailable')
    assert.equal(status?.statusReadOk, false)
    assert.equal(status?.uncommitted, null)
    assert.equal(status?.canonicalWorktreePath, null)
  })

  test('membership runs before any status probe', async () => {
    const { repo, worktree } = repoWithWorktree('feat/other')
    writeClaims(repo, {
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch: 'feat/local-1',
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    let statusCalls = 0
    const statusRunner: GitRunner = async (args, options) => {
      statusCalls += 1
      return runGit(args, options)
    }
    const [status] = await claimStatuses(repo, { portfolioRead: true, statusRunner })
    assert.equal(statusCalls, 0)
    assert.equal(status?.worktreeMembership, 'unavailable')
    assert.equal(status?.statusReason, 'claim branch is not checked out')
    assert.equal(status?.uncommitted, null)
  })
})

describe('portfolio agent session containment', () => {
  function sessionFixture(): string {
    const dir = temp('anvil-portfolio-session-')
    mkdirSync(join(dir, '.anvil'))
    return dir
  }

  test('a missing session file is absent', () => {
    const dir = sessionFixture()
    assert.deepEqual(readAgentSessionForPortfolio(dir), { status: 'absent', session: null, reason: null })
  })

  test('a regular session file is present', () => {
    const dir = sessionFixture()
    writeFileSync(join(dir, '.anvil', 'session.json'), JSON.stringify({ sessionId: 'ses_ok' }), 'utf8')
    const result = readAgentSessionForPortfolio(dir)
    assert.equal(result.status, 'present')
    assert.equal(result.session?.sessionId, 'ses_ok')
  })

  test('a session file link is unavailable', (t) => {
    const dir = sessionFixture()
    const outside = join(temp('anvil-portfolio-session-link-target-'), 'session.json')
    writeFileSync(outside, JSON.stringify({ sessionId: 'ses_outside' }), 'utf8')
    try {
      symlinkSync(outside, join(dir, '.anvil', 'session.json'), 'file')
    } catch {
      t.skip('file links are not available on this host')
      return
    }
    const result = readAgentSessionForPortfolio(dir)
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'session metadata is a link')
  })

  test('a linked .anvil directory is unavailable', (t) => {
    const dir = temp('anvil-portfolio-session-parent-')
    const outside = join(temp('anvil-portfolio-session-parent-target-'), 'anvil')
    mkdirSync(outside)
    writeFileSync(join(outside, 'session.json'), JSON.stringify({ sessionId: 'ses_outside' }), 'utf8')
    try {
      symlinkSync(outside, join(dir, '.anvil'), directoryLinkType)
    } catch {
      t.skip('directory links are not available on this host')
      return
    }
    const result = readAgentSessionForPortfolio(dir)
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'session metadata parent is not a real directory')
  })

  test('a non-regular session path is unavailable', () => {
    const dir = sessionFixture()
    mkdirSync(join(dir, '.anvil', 'session.json'))
    const result = readAgentSessionForPortfolio(dir)
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'session metadata is not a regular file')
  })

  test('corrupt or wrongly shaped session JSON is unavailable, not absent', () => {
    for (const text of ['{"sessionId":', JSON.stringify({ sessionId: '   ' }), JSON.stringify(['ses'])]) {
      const dir = sessionFixture()
      writeFileSync(join(dir, '.anvil', 'session.json'), text, 'utf8')
      const result = readAgentSessionForPortfolio(dir)
      assert.equal(result.status, 'unavailable')
      assert.equal(result.reason, 'session metadata is invalid')
    }
  })

  test('a filesystem error while checking a session path is unavailable', () => {
    const dir = sessionFixture()
    const sessionPath = join(dir, '.anvil', 'session.json')
    writeFileSync(sessionPath, JSON.stringify({ sessionId: 'ses_ok' }), 'utf8')
    for (const target of [join(dir, '.anvil'), sessionPath]) {
      let seamCalls = 0
      const lstat = (path: string) => {
        if (sameCanonicalPath(canonicalSeamPath(path), canonicalSeamPath(target))) {
          seamCalls += 1
          throw Object.assign(new Error('cannot stat session metadata'), { code: 'EIO' })
        }
        return lstatSync(path, { throwIfNoEntry: false })
      }
      const result = readAgentSessionForPortfolio(dir, { lstat })
      assert.ok(seamCalls > 0, `${target}: the injected lstat seam fired`)
      assert.equal(result.status, 'unavailable', target)
      assert.equal(result.reason, 'session metadata could not be read', target)
    }
  })

  test('ENOENT and ENOTDIR remain absent, not unavailable', () => {
    const dir = sessionFixture()
    const sessionPath = join(dir, '.anvil', 'session.json')
    for (const target of [join(dir, '.anvil'), sessionPath]) {
      for (const code of ['ENOENT', 'ENOTDIR']) {
        let seamCalls = 0
        const lstat = (path: string) => {
          if (sameCanonicalPath(canonicalSeamPath(path), canonicalSeamPath(target))) {
            seamCalls += 1
            throw Object.assign(new Error(code), { code })
          }
          return lstatSync(path, { throwIfNoEntry: false })
        }
        const result = readAgentSessionForPortfolio(dir, { lstat })
        assert.ok(seamCalls > 0, `${target} ${code}: the injected lstat seam fired`)
        assert.deepEqual(result, { status: 'absent', session: null, reason: null }, `${target} ${code}`)
      }
    }
  })

  test('a root replaced after verification is refused before the session read', (t) => {
    const dir = sessionFixture()
    writeFileSync(join(dir, '.anvil', 'session.json'), JSON.stringify({ sessionId: 'ses_old' }), 'utf8')
    const identity = captureClaimWorktreeRootIdentity(dir)
    assert.ok(identity)
    if (identity === null || identity.ino === null) {
      t.skip('this host does not expose a stable inode')
      return
    }

    // Move the original aside and create a new directory at the same canonical path. Keeping
    // the old directory allocated prevents the filesystem from handing the same inode back.
    const moved = `${dir}-moved`
    renameSync(dir, moved)
    temps.push(moved)
    mkdirSync(join(dir, '.anvil'), { recursive: true })
    writeFileSync(join(dir, '.anvil', 'session.json'), JSON.stringify({ sessionId: 'ses_replacement' }), 'utf8')

    const result = readAgentSessionForPortfolio(identity)
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason ?? '', /root changed/)
    assert.equal(result.session, null)
  })

  test('a root changed during the session read is unavailable afterwards', (t) => {
    const dir = sessionFixture()
    writeFileSync(join(dir, '.anvil', 'session.json'), JSON.stringify({ sessionId: 'ses_ok' }), 'utf8')
    const identity = captureClaimWorktreeRootIdentity(dir)
    assert.ok(identity)
    if (identity === null || identity.ino === null) {
      t.skip('this host does not expose a stable inode')
      return
    }

    let rootChecks = 0
    const rootLstat = (path: string): BigIntStats | undefined => {
      const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
      if (stat === undefined || !sameCanonicalPath(path, identity.path)) return stat
      rootChecks += 1
      if (rootChecks === 1) return stat
      return new Proxy(stat, {
        get(target, property, receiver) {
          if (property === 'ino') return target.ino + 1n
          return Reflect.get(target, property, receiver)
        },
      })
    }

    const result = readAgentSessionForPortfolio(identity, { rootLstat })
    assert.equal(rootChecks, 2)
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason ?? '', /root changed/)
    assert.equal(result.session, null)
  })

  test('a host without inode support still pins the canonical root path', () => {
    const dir = sessionFixture()
    writeFileSync(join(dir, '.anvil', 'session.json'), JSON.stringify({ sessionId: 'ses_ok' }), 'utf8')
    const noInode = (path: string): BigIntStats | undefined => {
      const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
      if (stat === undefined) return stat
      return new Proxy(stat, {
        get(target, property, receiver) {
          if (property === 'ino') return 0n
          return Reflect.get(target, property, receiver)
        },
      })
    }
    const identity = captureClaimWorktreeRootIdentity(dir, { lstat: noInode })
    assert.ok(identity)
    assert.equal(identity?.ino, null)
    assert.equal(verifyClaimWorktreeRootIdentity(identity!, { lstat: noInode }), true)
    const result = readAgentSessionForPortfolio(identity!, { rootLstat: noInode })
    assert.equal(result.status, 'present')
    assert.equal(result.session?.sessionId, 'ses_ok')
  })
})
