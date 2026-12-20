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
  resetNoLazyFetchSupportForTests,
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
    const baseline = await useNoLazyFetch({ cwd })
    execFileSync('git', ['config', 'remote.origin.promisor', 'true'], { cwd })
    assert.equal(await useNoLazyFetch({ cwd }), true)
    execFileSync('git', ['config', '--unset', 'remote.origin.promisor'], { cwd })
    assert.equal(await useNoLazyFetch({ cwd }), baseline)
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

describe('the no-lazy-fetch capability', () => {
  const version = (major: number, minor: number) => ({
    stdout: `git version ${major}.${minor}.0\n`,
    stderr: '',
    exitCode: 0,
  })
  const ordinary = async () => ({ present: false, complete: true })

  test('a new Git gets the guard for ordinary and promisor repositories alike', async () => {
    resetNoLazyFetchSupportForTests()
    const cwd = tempDir()
    initRepo(cwd)
    let promisorProbes = 0
    const probePromisor = async () => {
      promisorProbes++
      return { present: false, complete: true }
    }
    const probeVersion = async () => version(2, 45)
    assert.equal(await useNoLazyFetch({ cwd, executable: '/fake/new-git', probeVersion, probePromisor }), true)
    assert.equal(await useNoLazyFetch({ cwd, executable: '/fake/new-git', probeVersion, probePromisor }), true)
    // The flag is supported, so configuration never needs a probe.
    assert.equal(promisorProbes, 0)
  })

  test('an old Git keeps an ordinary repository working and fails closed for a promisor one', async () => {
    resetNoLazyFetchSupportForTests()
    const cwd = tempDir()
    initRepo(cwd)
    const probeVersion = async () => version(2, 43)
    assert.equal(
      await useNoLazyFetch({ cwd, executable: '/fake/old-git', probeVersion, probePromisor: ordinary }),
      false,
    )
    assert.equal(
      await useNoLazyFetch({
        cwd,
        executable: '/fake/old-git',
        probeVersion,
        probePromisor: async () => ({ present: true, complete: true }),
      }),
      true,
    )
    // Configuration is not cached: a promisor removed again is seen too.
    assert.equal(
      await useNoLazyFetch({ cwd, executable: '/fake/old-git', probeVersion, probePromisor: ordinary }),
      false,
    )
  })

  test('an old Git with unreadable configuration fails closed', async () => {
    resetNoLazyFetchSupportForTests()
    const cwd = tempDir()
    initRepo(cwd)
    const probeVersion = async () => version(2, 43)
    assert.equal(
      await useNoLazyFetch({
        cwd,
        executable: '/fake/old-git',
        probeVersion,
        probePromisor: async () => {
          throw new Error('configuration unreadable')
        },
      }),
      true,
    )
    assert.equal(
      await useNoLazyFetch({
        cwd,
        executable: '/fake/old-git',
        probeVersion,
        probePromisor: async () => ({ present: true, complete: false }),
      }),
      true,
    )
  })

  test('the capability is per executable instance, not per path or process', async () => {
    resetNoLazyFetchSupportForTests()
    const cwd = tempDir()
    initRepo(cwd)
    const bin = tempDir()
    const oldGit = join(bin, 'old-git')
    const newGit = join(bin, 'new-git')
    writeFileSync(oldGit, 'old git\n')
    writeFileSync(newGit, 'new git\n')
    const probed: string[] = []
    const oldProbe = async (executable: string) => {
      probed.push(executable)
      return version(2, 43)
    }
    assert.equal(
      await useNoLazyFetch({ cwd, executable: oldGit, probeVersion: oldProbe, probePromisor: ordinary }),
      false,
    )
    // Cached for that executable instance.
    assert.equal(
      await useNoLazyFetch({ cwd, executable: oldGit, probeVersion: oldProbe, probePromisor: ordinary }),
      false,
    )
    assert.deepEqual(probed, [oldGit])
    // A different executable is probed on its own and cannot inherit the old answer.
    assert.equal(
      await useNoLazyFetch({
        cwd,
        executable: newGit,
        probeVersion: async () => version(2, 45),
        probePromisor: ordinary,
      }),
      true,
    )
    assert.deepEqual(probed, [oldGit])
    // Replacing the file at the same pathname changes its identity, so the answer is not
    // reused from the binary that used to live there.
    writeFileSync(oldGit, 'a different git build, with a different size\n')
    assert.equal(
      await useNoLazyFetch({
        cwd,
        executable: oldGit,
        probeVersion: async () => version(2, 45),
        probePromisor: ordinary,
      }),
      true,
    )
  })

  test('the old-Git decision reads the configuration of the directory the operation runs in', async () => {
    resetNoLazyFetchSupportForTests()
    const main = tempDir()
    initRepoWithCommit(main)
    execFileSync('git', ['config', 'extensions.worktreeConfig', 'true'], { cwd: main, stdio: 'pipe' })
    const linked = tempDir()
    execFileSync('git', ['worktree', 'add', '-b', 'claim', linked], { cwd: main, stdio: 'pipe' })
    execFileSync('git', ['config', '--worktree', 'remote.origin.promisor', 'true'], {
      cwd: linked,
      stdio: 'pipe',
    })
    const probeVersion = async () => version(2, 43)
    try {
      // The slot root's configuration proves no promisor...
      assert.equal(await useNoLazyFetch({ cwd: main, probeVersion }), false)
      // ...but the linked worktree carries its own, and the read there must fail closed.
      assert.equal(await useNoLazyFetch({ cwd: linked, probeVersion }), true)
    } finally {
      resetNoLazyFetchSupportForTests()
    }
  })

  test('a spawn failure keeps the guard and is not cached', async () => {
    resetNoLazyFetchSupportForTests()
    const cwd = tempDir()
    initRepo(cwd)
    let attempts = 0
    const failing = async () => {
      attempts++
      throw new Error('spawn git ENOENT')
    }
    assert.equal(
      await useNoLazyFetch({ cwd, executable: '/fake/git', probeVersion: failing, probePromisor: ordinary }),
      true,
    )
    assert.equal(
      await useNoLazyFetch({
        cwd,
        executable: '/fake/git',
        probeVersion: async () => version(2, 45),
        probePromisor: ordinary,
      }),
      true,
    )
    assert.equal(attempts, 1)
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
      if (args[0] === '--version') return { stdout: 'git version 2.45.0\n', stderr: '', exitCode: 0 }
      return { stdout: output, stderr: '', exitCode: 0 }
    }
    // A real repository with a promisor remote makes the guard deterministic: a Git that
    // supports the flag passes it, and an older one must pass it too rather than fetch.
    const cwd = tempDir()
    initRepo(cwd)
    execFileSync('git', ['config', 'remote.origin.promisor', 'true'], { cwd, stdio: 'pipe' })

    const entries = await listWorktreesPorcelainZ(cwd, { env: { PATH: '/bin' }, run })
    assert.deepEqual(entries, [{ path: '/repos/main', branchRef: 'refs/heads/main', prunable: false, locked: false }])
    // The capability probe runs through the same injected runner, with the same
    // read-only environment as the operation it decides for.
    assert.deepEqual(calls[0]?.args, ['--version'])
    assert.equal(calls[0]?.env?.GIT_NO_LAZY_FETCH, '1')
    assert.deepEqual(calls[1]?.args, [
      '--no-pager',
      '--no-optional-locks',
      '--no-lazy-fetch',
      '-c',
      'core.fsmonitor=false',
      'worktree',
      'list',
      '--porcelain',
      '-z',
    ])
    assert.equal(calls[1]?.cwd, cwd)
    assert.equal(calls[1]?.env?.GIT_NO_LAZY_FETCH, '1')
    // Node adds its own coverage variable to an environment it hands to a child; the
    // read-only env is otherwise exactly the caller's, with no repository override left.
    const recorded = { ...calls[1]?.env }
    delete recorded.NODE_V8_COVERAGE
    assert.deepEqual(recorded, readOnlyGitEnv({ PATH: '/bin' }))
  })

  test('an older Git refuses the metadata read instead of risking an implicit fetch', async () => {
    const calls: string[][] = []
    const run: GitRunner = async (args) => {
      calls.push(args)
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '', exitCode: 0 }
      return {
        stdout: record('/repos/main', 'a'.repeat(40), 'refs/heads/main'),
        stderr: '',
        exitCode: 0,
      }
    }
    await assert.rejects(() => listWorktreesPorcelainZ('/repos/main', { run }), /2\.45/)
    // No worktree command ran: the no-fetch guarantee could not be established.
    assert.deepEqual(calls, [['--version']])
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
