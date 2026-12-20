/**
 * Office-only status probing.
 *
 * A configured clean filter, fsmonitor hook or split index must never turn a portfolio
 * status read into a helper execution or a misleadingly clean result.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import { filterOverrideArgs, type GitRunner, git, git as runGit, splitIndexActive, worktreeStatus } from '@anvil/git'
import { createOfficeGitFixture, type OfficeGitFixture } from '../../cli/test/helpers/office-git.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function isolated(): OfficeGitFixture {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-git-read-boundary-'))
  roots.push(dir)
  return createOfficeGitFixture(dir)
}

function makeRepo(git: OfficeGitFixture['git'], directory: string): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  return directory
}

describe('portfolio worktree status', () => {
  test('a configured clean filter is overridden and never runs', () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'repo'))
    writeFileSync(join(repo, 'tracked.txt'), 'unchanged\n', 'utf8')
    writeFileSync(join(repo, '.gitattributes'), 'tracked.txt filter=boundary\n', 'utf8')
    const script = join(repo, 'filter.cjs')
    writeFileSync(
      script,
      "const fs=require('node:fs');fs.writeFileSync('FILTER-RAN','bad');process.stdout.write(fs.readFileSync(0));",
      'utf8',
    )
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'filter fixture')
    git(repo, 'config', 'filter.boundary.clean', `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`)
    git(repo, 'config', 'filter.boundary.required', 'true')
    utimesSync(join(repo, 'tracked.txt'), new Date('2020-01-01'), new Date('2020-01-01'))

    return worktreeStatus(repo, undefined, { portfolioRead: true, env }).then((status) => {
      assert.equal(status.statusReadOk, true, status.statusReadError ?? '')
      assert.equal(status.changes.length, 0)
      assert.equal(existsSync(join(repo, 'FILTER-RAN')), false)
    })
  })

  test('a configured fsmonitor hook is disabled', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'fsmonitor-repo'))
    const hook = join(repo, 'monitor.cjs')
    writeFileSync(hook, "require('node:fs').writeFileSync('MONITOR-RAN','bad')", 'utf8')
    git(repo, 'config', 'core.fsmonitor', `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}`)

    const status = await worktreeStatus(repo, undefined, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, true, status.statusReadError ?? '')
    assert.equal(existsSync(join(repo, 'MONITOR-RAN')), false)
  })

  test('a split index is refused instead of read', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'split-index-repo'))
    git(repo, 'update-index', '--split-index')

    const status = await worktreeStatus(repo, undefined, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /split index/i)
    assert.deepEqual(status.changes, [])
  })

  test('filter override arguments neutralize every configured filter attribute', () => {
    const result = filterOverrideArgs('filter.demo.clean\0filter.demo.required\0filter.with.dot.process\0')
    assert.equal(result.ok, true, result.ok ? '' : result.reason)
    if (!result.ok) return
    assert.deepEqual(result.args, [
      '-c',
      'filter.demo.clean=',
      '-c',
      'filter.demo.smudge=',
      '-c',
      'filter.demo.process=',
      '-c',
      'filter.demo.required=false',
      '-c',
      'filter.with.dot.clean=',
      '-c',
      'filter.with.dot.smudge=',
      '-c',
      'filter.with.dot.process=',
      '-c',
      'filter.with.dot.required=false',
    ])
  })

  test('an unrepresentable filter driver name fails closed instead of building a bad -c', () => {
    const result = filterOverrideArgs('filter.foo=bar.clean\0filter.demo.clean\0')
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.reason, /filter name.*cannot be represented|represented safely/i)
  })

  test('malformed or unterminated filter output fails closed', () => {
    for (const output of ['filter.demo.clean', 'filter.demo.clean\0\0', 'not-a-filter.clean\0']) {
      const result = filterOverrideArgs(output)
      assert.equal(result.ok, false, output)
      if (result.ok) continue
      assert.match(result.reason, /parse configured Git filter names/i)
    }
  })

  test('a filter driver name containing = makes status unknown and never runs it', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'filter-equals-repo'))
    writeFileSync(join(repo, 'tracked.txt'), 'unchanged\n', 'utf8')
    writeFileSync(join(repo, '.gitattributes'), 'tracked.txt filter=foo=bar\n', 'utf8')
    const script = join(repo, 'filter.cjs')
    writeFileSync(
      script,
      "const fs=require('node:fs');fs.writeFileSync('FILTER-RAN','bad');process.stdout.write(fs.readFileSync(0));",
      'utf8',
    )
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'filter fixture')
    // Configure only after committing: Git parses `filter.foo=bar.clean` as a subsection
    // named `foo=bar`, which cannot be expressed safely as one `-c key=value` argument.
    git(repo, 'config', 'filter.foo=bar.clean', `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`)
    git(repo, 'config', 'filter.foo=bar.required', 'true')
    utimesSync(join(repo, 'tracked.txt'), new Date('2020-01-01'), new Date('2020-01-01'))

    let statusInvoked = false
    const runner: GitRunner = async (args, options) => {
      if (args.includes('status')) statusInvoked = true
      return runGit(args, options)
    }
    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /filter name.*represented safely/i)
    assert.deepEqual(status.changes, [])
    assert.equal(statusInvoked, false, 'status must not run with an incomplete filter guard')
    assert.equal(existsSync(join(repo, 'FILTER-RAN')), false)
  })

  test('a filter driver name containing dots is neutralized and never runs', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'filter-dots-repo'))
    writeFileSync(join(repo, 'tracked.txt'), 'unchanged\n', 'utf8')
    writeFileSync(join(repo, '.gitattributes'), 'tracked.txt filter=with.dot\n', 'utf8')
    const script = join(repo, 'filter.cjs')
    writeFileSync(
      script,
      "const fs=require('node:fs');fs.writeFileSync('FILTER-RAN','bad');process.stdout.write(fs.readFileSync(0));",
      'utf8',
    )
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'filter fixture')
    git(repo, 'config', 'filter.with.dot.clean', `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`)
    git(repo, 'config', 'filter.with.dot.required', 'true')
    utimesSync(join(repo, 'tracked.txt'), new Date('2020-01-01'), new Date('2020-01-01'))

    const status = await worktreeStatus(repo, undefined, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, true, status.statusReadError ?? '')
    assert.equal(status.changes.length, 0)
    assert.equal(existsSync(join(repo, 'FILTER-RAN')), false)
  })

  test('unterminated filter output makes status unknown and is not read', async () => {
    const { env } = isolated()
    const repo = join(env.HOME as string, 'malformed-filter-repo')
    mkdirSync(repo, { recursive: true })
    let statusInvoked = false
    const runner: GitRunner = async (args, options) => {
      if (args.includes('--get-regexp')) return { stdout: 'filter.demo.clean', stderr: '', exitCode: 0 }
      if (args.includes('status')) statusInvoked = true
      return git(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /parse configured Git filter names/i)
    assert.deepEqual(status.changes, [])
    assert.equal(statusInvoked, false)
  })

  test('an empty filter enumeration is unknown, not "no filters"', async () => {
    const { env } = isolated()
    const repo = join(env.HOME as string, 'empty-filter-list-repo')
    mkdirSync(repo, { recursive: true })
    let statusInvoked = false
    const runner: GitRunner = async (args, options) => {
      if (args.includes('--get-regexp')) return { stdout: '', stderr: '', exitCode: 0 }
      if (args.includes('status')) statusInvoked = true
      return git(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /could not verify configured Git filters/i)
    assert.deepEqual(status.changes, [])
    assert.equal(statusInvoked, false)
  })

  test('split-index config exit 1 with output is unknown, not clear', async () => {
    const { env, git: fixtureGit } = isolated()
    const repo = makeRepo(fixtureGit, join(env.HOME as string, 'split-config-output-repo'))
    let statusInvoked = false
    const runner: GitRunner = async (args, options) => {
      if (args.includes('--get') && args.includes('core.splitIndex')) {
        return { stdout: 'false\n', stderr: '', exitCode: 1 }
      }
      if (args.includes('status')) statusInvoked = true
      return runGit(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /could not verify/i)
    assert.deepEqual(status.changes, [])
    assert.equal(statusInvoked, false)
  })

  test('split-index detection reports a warning as unknown, not active or clear', async () => {
    const result = await splitIndexActive('/tmp', async (args) => {
      if (args[0] === 'config') return { stdout: 'false\n', stderr: 'warning', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 1 }
    })
    assert.equal(result.state, 'unknown')
    assert.match(result.reason ?? '', /could not verify/i)
    assert.doesNotMatch(result.reason ?? '', /^the Git index uses a split index/i)
  })

  test('an unexpected split-index value is unknown, not clear', async () => {
    const result = await splitIndexActive('/tmp', async (args) => {
      if (args[0] === 'config') return { stdout: 'yes\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    assert.equal(result.state, 'unknown')
    assert.match(result.reason ?? '', /could not verify/i)
  })

  test('an unexpected split-index exit is unknown, not clear', async () => {
    const result = await splitIndexActive('/tmp', async (args) => {
      if (args[0] === 'config') return { stdout: '', stderr: '', exitCode: 128 }
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    assert.equal(result.state, 'unknown')
    assert.match(result.reason ?? '', /could not verify/i)
  })

  test('an index file linked outside the Git directory is refused without reading status', (t) => {
    const { env, git: runGit } = isolated()
    const repo = makeRepo(runGit, join(env.HOME as string, 'index-link-repo'))
    const outside = join(env.HOME as string, 'outside-index')
    renameSync(join(repo, '.git', 'index'), outside)
    try {
      symlinkSync(outside, join(repo, '.git', 'index'), 'file')
    } catch {
      t.skip('file links are not available on this host')
      return
    }

    return worktreeStatus(repo, undefined, { portfolioRead: true, env }).then((status) => {
      assert.equal(status.statusReadOk, false)
      assert.match(status.statusReadError ?? '', /index.*link|link.*index/i)
      assert.deepEqual(status.changes, [])
    })
  })

  test('an existing non-regular index is refused without reading status', (t) => {
    if (process.platform === 'win32') {
      t.skip('named pipes are not available on this host')
      return
    }
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'index-fifo-repo'))
    const index = join(repo, '.git', 'index')
    rmSync(index, { force: true })
    try {
      execFileSync('mkfifo', [index])
    } catch {
      t.skip('mkfifo is not available on this host')
      return
    }

    let statusInvoked = false
    const runner: GitRunner = async (args, options) => {
      if (args.includes('status')) {
        statusInvoked = true
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return runGit(args, options)
    }

    return worktreeStatus(repo, runner, { portfolioRead: true, env }).then((status) => {
      assert.equal(status.statusReadOk, false)
      assert.match(status.statusReadError ?? '', /not a regular file/i)
      assert.deepEqual(status.changes, [])
      assert.equal(statusInvoked, false, 'status must not run against a FIFO index')
    })
  })

  test('unexpected split-index output makes status unknown and is not read', async () => {
    const { env } = isolated()
    const repo = join(env.HOME as string, 'unexpected-split-repo')
    mkdirSync(repo, { recursive: true })
    let statusRead = false
    const runner: GitRunner = async (args, options) => {
      if (args.includes('--get') && args.includes('core.splitIndex')) {
        return { stdout: 'yes\n', stderr: '', exitCode: 0 }
      }
      if (args.includes('status')) {
        statusRead = true
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return runGit(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /could not verify/i)
    assert.doesNotMatch(status.statusReadError ?? '', /^the Git index uses a split index/i)
    assert.equal(statusRead, false)
  })

  test('a rejected safety probe becomes unknown status instead of rejecting', async () => {
    const { env } = isolated()
    const repo = join(env.HOME as string, 'throwing-probe-repo')
    mkdirSync(repo, { recursive: true })
    const runner: GitRunner = async (args) => {
      if (args.includes('--get-regexp')) throw new Error('spawn failed at /tmp/private/probe')
      return git(args)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /could not verify configured Git filters/i)
    assert.doesNotMatch(status.statusReadError ?? '', /\/tmp\/private\/probe/)
    assert.deepEqual(status.changes, [])
  })

  test('a rejected status command becomes unknown status instead of rejecting', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'status-throw-repo'))
    const runner: GitRunner = async (args, options) => {
      if (args.includes('status')) throw new Error('spawn failed at /tmp/private/status')
      return runGit(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, false)
    assert.match(status.statusReadError ?? '', /could not read Git status/i)
    assert.doesNotMatch(status.statusReadError ?? '', /\/tmp\/private\/status/)
    assert.deepEqual(status.changes, [])
    assert.equal(status.dirty, false, 'dirty stays a valid-read field, guarded by statusReadOk')
  })

  test('a rejected upstream probe degrades upstream metadata, not the status', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'upstream-throw-repo'))
    const runner: GitRunner = async (args, options) => {
      if (args.includes('rev-parse') && args.includes('@{upstream}')) {
        throw new Error('spawn failed at /tmp/private/upstream')
      }
      return runGit(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, true, status.statusReadError ?? '')
    assert.equal(status.hasUpstream, false)
    assert.equal(status.unpushed, null)
    assert.equal(status.lastCommitSubject, 'init')
  })

  test('a rejected unpushed count degrades only that count', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'rev-list-throw-repo'))
    const runner: GitRunner = async (args, options) => {
      if (args.includes('rev-parse') && args.includes('@{upstream}')) {
        return { stdout: 'origin/main\n', stderr: '', exitCode: 0 }
      }
      if (args.includes('rev-list')) throw new Error('spawn failed at /tmp/private/rev-list')
      return runGit(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, true, status.statusReadError ?? '')
    assert.equal(status.hasUpstream, true)
    assert.equal(status.unpushed, null)
  })

  test('a rejected log probe degrades last-commit metadata, not the status', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'log-throw-repo'))
    const runner: GitRunner = async (args, options) => {
      if (args.includes('log')) throw new Error('spawn failed at /tmp/private/log')
      return runGit(args, options)
    }

    const status = await worktreeStatus(repo, runner, { portfolioRead: true, env })
    assert.equal(status.statusReadOk, true, status.statusReadError ?? '')
    assert.equal(status.lastCommitSubject, null)
    assert.equal(status.lastCommitAgeSeconds, null)
  })

  test('capability probing uses the injected runner and refuses an older Git', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'old-git-repo'))
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = []
    const runner: GitRunner = async (args, options) => {
      calls.push({ args, ...(options?.env === undefined ? {} : { env: options.env }) })
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '', exitCode: 0 }
      return runGit(args, options)
    }
    await assert.rejects(() => worktreeStatus(repo, runner, { portfolioRead: true, env }), /2\.45/)
    // The version probe went through the runner the operation would have used, with the
    // same read-only environment, and no object-reading command ran once the no-fetch
    // guarantee was unavailable.
    assert.deepEqual(
      calls.map((call) => call.args),
      [['--version']],
    )
    assert.equal(calls[0]?.env?.GIT_NO_LAZY_FETCH, '1')
  })

  test('an unmarked rejected status still rejects as before', async () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(env.HOME as string, 'unmarked-status-throw-repo'))
    const runner: GitRunner = async (args, options) => {
      if (args.includes('status')) throw new Error('spawn failed at /tmp/private/status')
      return runGit(args, options)
    }

    await assert.rejects(() => worktreeStatus(repo, runner, { env }), /spawn failed/)
  })
})
