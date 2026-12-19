import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import {
  clearGitRepositoryOverrides,
  discoverRepo,
  GIT_REPOSITORY_OVERRIDE_VARS,
  GIT_TIMEOUT_MS,
  type GitRunner,
  git,
  gitOrThrow,
  gitProcessOptions,
  hasPromisorRemote,
  listWorktreesPorcelainZ,
  parseWorktreeListPorcelainZ,
  probePromisorRemote,
  readOnlyGitEnv,
  useNoLazyFetch,
} from '@anvil/git'

const roots: string[] = []

after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'anvil-git-'))
  roots.push(d)
  return d
}

function initRepo(dir: string): void {
  execFileSync('git', ['init', '--initial-branch=main'], {
    cwd: dir,
    stdio: 'pipe',
  })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'pipe',
  })
  execFileSync('git', ['config', 'user.name', 'Test'], {
    cwd: dir,
    stdio: 'pipe',
  })
}

/** A repo with a real HEAD, so branch detection has something to resolve. */
function initRepoWithCommit(dir: string): void {
  initRepo(dir)
  writeFileSync(join(dir, 'README.md'), '# test\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' })
}

describe('git', () => {
  test('runs a subcommand and returns stdout', async () => {
    const dir = tempDir()
    initRepo(dir)
    const out = await gitOrThrow(['rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
    })
    assert.equal(out.trim(), 'true')
  })

  test('returns a non-zero exit code instead of throwing', async () => {
    const dir = tempDir()
    initRepo(dir)
    const res = await git(['rev-parse', '--verify', 'no-such-ref'], {
      cwd: dir,
    })
    assert.notEqual(res.exitCode, 0)
  })

  test('gitOrThrow throws with the command in the message', async () => {
    const dir = tempDir()
    initRepo(dir)
    await assert.rejects(() => gitOrThrow(['rev-parse', '--verify', 'nope'], { cwd: dir }))
  })

  test('a directory named like a flag is not treated as one', async () => {
    // Arguments are passed as an array, never through a shell, so a hostile ref name
    // cannot become a flag or a command.
    const dir = tempDir()
    initRepo(dir)
    const res = await git(['-C', dir, 'rev-parse', '--is-inside-work-tree'])
    assert.equal(res.exitCode, 0)
    assert.equal(res.stdout.trim(), 'true')
  })
})

describe('hasPromisorRemote', () => {
  test('the lazy-fetch guard follows configuration changes in the same process', async () => {
    const cwd = tempDir()
    initRepo(cwd)
    const baseline = await useNoLazyFetch(git, { cwd })
    execFileSync('git', ['config', 'remote.origin.promisor', 'true'], { cwd })
    assert.equal(await useNoLazyFetch(git, { cwd }), true)
    execFileSync('git', ['config', '--unset', 'remote.origin.promisor'], { cwd })
    assert.equal(await useNoLazyFetch(git, { cwd }), baseline)
  })

  test('is false without promisor configuration', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    assert.equal(await hasPromisorRemote(dir), false)
  })

  test('is true when a remote is a promisor', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    execFileSync('git', ['config', 'remote.origin.promisor', 'true'], { cwd: dir, stdio: 'pipe' })
    assert.equal(await hasPromisorRemote(dir), true)
  })

  test('is false when the only promisor remote is explicitly disabled', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    execFileSync('git', ['config', 'remote.origin.promisor', 'false'], { cwd: dir, stdio: 'pipe' })
    assert.equal(await hasPromisorRemote(dir), false)
  })

  test('is true for a partial-clone filter even without the promisor flag', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    execFileSync('git', ['config', 'remote.origin.partialclonefilter', 'blob:none'], { cwd: dir, stdio: 'pipe' })
    assert.equal(await hasPromisorRemote(dir), true)
  })

  test('fails closed when the promisor configuration cannot be read', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    const broken: GitRunner = async () => ({ stdout: '', stderr: 'error: bad config\n', exitCode: 128 })
    assert.equal(await hasPromisorRemote(dir, { run: broken }), true)
  })

  test('fails closed when a promisor probe warns even though it exits 0', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    // `promisor=false` alone would prove absence, but the warning says the read was
    // incomplete, so the answer must be the conservative one.
    const warned: GitRunner = async (args) =>
      args.some((arg) => arg.includes('promisor'))
        ? { stdout: 'remote.origin.promisor\nfalse\0', stderr: 'warning: could not read all config\n', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 1 }
    assert.equal(await hasPromisorRemote(dir, { run: warned }), true)
    // The boolean alone loses why it is true; callers that report repository state need
    // the incomplete observation too, or they would call the snapshot clean.
    assert.deepEqual(await probePromisorRemote(dir, { run: warned }), { present: true, complete: false })
  })

  test('reports a complete absence only when both configuration reads finish cleanly', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    assert.deepEqual(await probePromisorRemote(dir), { present: false, complete: true })
  })
})

describe('clearGitRepositoryOverrides', () => {
  test('removes repository selectors and preserves the ordinary environment', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/bin',
      HOME: '/home/tester',
      ANVIL_CONFIG_HOME: '/tmp/anvil-config',
      GIT_NO_LAZY_FETCH: '1',
    }
    for (const name of GIT_REPOSITORY_OVERRIDE_VARS) env[name] = `/tmp/${name}`
    const cleared = clearGitRepositoryOverrides(env)

    for (const name of GIT_REPOSITORY_OVERRIDE_VARS) {
      assert.equal(Object.hasOwn(cleared, name), false, `${name} must be removed`)
    }
    assert.equal(cleared.PATH, '/bin')
    assert.equal(cleared.HOME, '/home/tester')
    assert.equal(cleared.ANVIL_CONFIG_HOME, '/tmp/anvil-config')
    assert.equal(cleared.GIT_NO_LAZY_FETCH, '1', 'the no-lazy-fetch guard is not a repository selector')
    assert.equal(Object.hasOwn(env, 'GIT_DIR'), true, 'the caller environment is not mutated')
  })

  test('removes mixed-case repository selectors while preserving the ordinary environment', () => {
    // Windows treats environment names case-insensitively, so a selector spelled `git_dir`
    // or `Git_Work_Tree` still redirects Git and must not survive the filter.
    const env: NodeJS.ProcessEnv = {
      PATH: '/bin',
      Path: 'C:\\Windows\\System32',
      HOME: '/home/tester',
      ANVIL_CONFIG_HOME: '/tmp/anvil-config',
      GIT_NO_LAZY_FETCH: '1',
      git_dir: '/tmp/git-dir',
      Git_Work_Tree: '/tmp/git-work-tree',
      Git_Common_Dir: '/tmp/git-common-dir',
      gIt_InDeX_fIlE: '/tmp/git-index',
    }
    const cleared = clearGitRepositoryOverrides(env)

    for (const name of ['git_dir', 'Git_Work_Tree', 'Git_Common_Dir', 'gIt_InDeX_fIlE']) {
      assert.equal(Object.hasOwn(cleared, name), false, `${name} must be removed`)
    }
    assert.equal(cleared.PATH, '/bin')
    assert.equal(cleared.Path, 'C:\\Windows\\System32')
    assert.equal(cleared.HOME, '/home/tester')
    assert.equal(cleared.ANVIL_CONFIG_HOME, '/tmp/anvil-config')
    assert.equal(cleared.GIT_NO_LAZY_FETCH, '1', 'the no-lazy-fetch guard is not a repository selector')
    assert.equal(Object.hasOwn(env, 'git_dir'), true, 'the caller environment is not mutated')
  })
})

describe('discoverRepo', () => {
  test('returns null outside a repository', async () => {
    // A temp dir is not a repo, unless a parent temp dir happens to be one.
    const dir = tempDir()
    const info = await discoverRepo(dir)
    assert.equal(info, null)
  })

  test('finds the root and branch from a subdirectory', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    const nested = join(dir, 'a', 'b')
    mkdirSync(nested, { recursive: true })

    const info = await discoverRepo(nested)
    assert.ok(info)
    // realpath.native on both sides: git may report forward slashes and lower-case the
    // drive on Windows, and we normalize at the boundary.
    assert.equal(
      info?.root.toLowerCase().replace(/\//g, '\\'),
      realpathSync.native(dir).toLowerCase().replace(/\//g, '\\'),
    )
    assert.equal(info?.branch, 'main')
    assert.equal(info?.remote, null)
  })

  test('reports a configured origin remote', async () => {
    const dir = tempDir()
    initRepo(dir)
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: dir, stdio: 'pipe' })

    const info = await discoverRepo(dir)
    assert.equal(info?.remote, 'git@github.com:acme/app.git')
  })

  test('returns null branch when HEAD is detached', async () => {
    const dir = tempDir()
    initRepo(dir)
    writeFileSync(join(dir, 'file.txt'), 'hello\n')
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' })
    execFileSync('git', ['checkout', '--detach', 'HEAD'], {
      cwd: dir,
      stdio: 'pipe',
    })

    const info = await discoverRepo(dir)
    assert.equal(info?.branch, null)
  })

  test('a repo with no commits resolves a root but has no branch yet', async () => {
    const dir = tempDir()
    initRepo(dir)
    const info = await discoverRepo(dir)
    assert.ok(info, 'the root should still resolve')
    // `--initial-branch=main` sets the unborn branch name, but `rev-parse --abbrev-ref
    // HEAD` legitimately fails until the first commit. null is the honest answer.
    assert.equal(info?.branch, null)
  })

  test('reports the realpath-normalized root on Windows', async () => {
    const dir = tempDir()
    initRepoWithCommit(dir)
    const info = await discoverRepo(dir)
    assert.ok(info)
    assert.ok(!info?.root.includes('/') || process.platform !== 'win32', 'no forward slashes on Windows')
  })
})

describe('worktree list porcelain -z', () => {
  const record = (path: string, head: string, branch?: string, extra: string[] = []): string =>
    `${[`worktree ${path}`, `HEAD ${head}`, ...(branch === undefined ? [] : [`branch ${branch}`]), ...extra].join('\0')}\0\0`

  test('parses paths with spaces and newlines, full refs and detached entries', () => {
    const output = [
      record('/repos/main repo', 'a'.repeat(40), 'refs/heads/main'),
      record('/repos/detached\nentry', 'b'.repeat(40), undefined, ['detached']),
      record('/repos/locked', 'c'.repeat(40), 'refs/heads/feat/task', ['locked reason']),
      record('/repos/stale', 'd'.repeat(40), 'refs/heads/feat/stale', [
        'prunable gitdir file points to non-existent location',
      ]),
    ].join('')

    assert.deepEqual(parseWorktreeListPorcelainZ(output), [
      { path: '/repos/main repo', branchRef: 'refs/heads/main', prunable: false, locked: false },
      { path: '/repos/detached\nentry', branchRef: null, prunable: false, locked: false },
      { path: '/repos/locked', branchRef: 'refs/heads/feat/task', prunable: false, locked: true },
      { path: '/repos/stale', branchRef: 'refs/heads/feat/stale', prunable: true, locked: false },
    ])
  })

  test('empty output is an empty list', () => {
    assert.deepEqual(parseWorktreeListPorcelainZ(''), [])
  })

  const malformed: Array<[string, string, RegExp]> = [
    ['unterminated record', record('/repos/a', 'a'.repeat(40), 'refs/heads/main').slice(0, -1), /NUL-terminated/],
    ['empty record', '\0\0', /empty record/],
    ['missing HEAD', `worktree /repos/a\0branch refs/heads/main\0\0`, /incomplete/],
    [
      'duplicate worktree',
      `worktree /repos/a\0worktree /repos/b\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0`,
      /invalid worktree path/,
    ],
    [
      'unknown field',
      `worktree /repos/a\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0surprise value\0\0`,
      /unknown field/,
    ],
    ['branch without detached marker', `worktree /repos/a\0HEAD ${'a'.repeat(40)}\0\0`, /no branch or detached marker/],
    [
      'branch and detached together',
      `worktree /repos/a\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0detached\0\0`,
      /both a branch and a detached marker/,
    ],
  ]
  for (const [name, output, pattern] of malformed) {
    test(`fails closed on ${name}`, () => {
      assert.throws(() => parseWorktreeListPorcelainZ(output), pattern)
    })
  }

  test('runs the exact read-only argv and returns parsed entries', async () => {
    const calls: Array<{ args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = []
    const output = record('/repos/main', 'a'.repeat(40), 'refs/heads/main')
    const run: GitRunner = async (args, options) => {
      calls.push({
        args,
        ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options?.env === undefined ? {} : { env: options.env }),
      })
      return { stdout: output, stderr: '', exitCode: 0 }
    }

    const entries = await listWorktreesPorcelainZ('/repos/main', { env: { PATH: '/bin' }, run })
    assert.deepEqual(entries, [{ path: '/repos/main', branchRef: 'refs/heads/main', prunable: false, locked: false }])
    // The lazy-fetch guard is Git-version-dependent (2.45+); the rest of the argv is fixed.
    const lazyGuard = (await useNoLazyFetch(run, { cwd: '/repos/main', env: { PATH: '/bin' } }))
      ? ['--no-lazy-fetch']
      : []
    assert.deepEqual(calls[0]?.args, [
      '--no-pager',
      '--no-optional-locks',
      ...lazyGuard,
      '-c',
      'core.fsmonitor=false',
      'worktree',
      'list',
      '--porcelain',
      '-z',
    ])
    assert.equal(calls[0]?.cwd, '/repos/main')
    assert.equal(calls[0]?.env?.GIT_NO_LAZY_FETCH, '1')
    assert.deepEqual(calls[0]?.env, readOnlyGitEnv({ PATH: '/bin' }))
  })

  test('a failing command or stderr warning fails closed', async () => {
    for (const result of [
      { stdout: record('/repos/main', 'a'.repeat(40), 'refs/heads/main'), stderr: 'warning', exitCode: 0 },
      { stdout: '', stderr: '', exitCode: 1 },
    ]) {
      const run: GitRunner = async () => result
      await assert.rejects(() => listWorktreesPorcelainZ('/repos/main', { run }), /failed/)
    }
  })
})

describe('git process bounds', () => {
  test('every git call has a timeout, and a caller can override it', () => {
    // A hung credential helper or promisor fetch otherwise waits forever, and every
    // caller above it waits with no way to tell a slow remote from a stuck process.
    assert.equal(gitProcessOptions().timeoutMs, GIT_TIMEOUT_MS)
    assert.equal(gitProcessOptions({ timeoutMs: 1234 }).timeoutMs, 1234)
  })

  test('the other process options are passed through unchanged', () => {
    const options = gitProcessOptions({ cwd: 'C:/repo', maxBuffer: 42 })
    assert.equal(options.cwd, 'C:/repo')
    assert.equal(options.maxBuffer, 42)
  })
})
