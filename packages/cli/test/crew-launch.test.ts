/**
 * `anvil crew up --launch` and OpenCode.
 *
 * The launcher and the plugin are separate: `crew up --launch` starts an agent in each
 * worktree, and the `opencode-anvil` plugin is an optional v2 integration on top of that.
 * There is nothing to warn about for a recorded runner version -- the plugin supports
 * OpenCode 2.x (minimum 2.3.0), so this no longer inspects the version at all. These
 * tests use a stub `opencode` on PATH so no real agent, model or config is touched.
 */

import assert from 'node:assert/strict'
import { execFileSync, type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, describe, test } from 'node:test'

/** The source entrypoint, so the tests run the same code a user does. */
const CLI_MAIN = join(import.meta.dirname, '..', 'src', 'main.ts')

/**
 * Substrings that must never reach the user on a launch.
 *
 * The removed warning is named here rather than a generic word: the assertion is that the
 * stale V1-plugin advice is gone, not that nothing at all is written. The `run` itself is
 * silent, so stderr should be empty.
 */
const STALE_WARNING = /opencode-anvil|keep it disabled|V1 plugin|v2\.3\.0/

const temps: string[] = []
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
}

function makeRepo(): string {
  const dir = temp('anvil-crew-launch-repo-')
  git(dir, 'init', '--initial-branch=main')
  git(dir, 'config', 'user.email', 't@e.com')
  git(dir, 'config', 'user.name', 'T')
  writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

function writeLocalTicket(repo: string): void {
  const dir = join(repo, '.anvil', 'tickets')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, '1.md'),
    ['---', 'title: "Launch an agent"', 'state: todo', '---', '', '# Launch an agent', '', 'Do the work.', ''].join(
      '\n',
    ),
    'utf8',
  )
}

/**
 * An `opencode` on PATH whose `--version` output is the only thing that varies.
 *
 * The `run` invocation is a no-op: the point is the launch decision, not a model session.
 * On Windows it is a `.cmd` shim, which is the shape the launcher already handles.
 */
function stubOpencode(versionOutput: string): { dir: string; path: string } {
  const dir = temp('anvil-crew-launch-stub-')
  writeFileSync(
    join(dir, 'opencode.cjs'),
    [
      'const args = process.argv.slice(2)',
      "if (args.includes('--version')) {",
      `  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)})`,
      '  process.exit(0)',
      '}',
      'process.exit(0)',
      '',
    ].join('\n'),
    'utf8',
  )
  if (process.platform === 'win32') {
    const shim = join(dir, 'opencode.cmd')
    writeFileSync(shim, '@echo off\r\nnode "%~dp0opencode.cjs" %*\r\n', 'utf8')
    return { dir, path: shim }
  }
  const stub = join(dir, 'opencode')
  writeFileSync(stub, '#!/bin/sh\nexec node "$(dirname "$0")/opencode.cjs" "$@"\n', 'utf8')
  chmodSync(stub, 0o755)
  return { dir, path: stub }
}

function configHomeFor(repo: string): string {
  const home = temp('anvil-crew-launch-config-')
  writeFileSync(
    join(home, 'anvil.config.json'),
    JSON.stringify({ schemaVersion: 1, git: { worktreeRoot: `${repo}-worktrees` } }),
    'utf8',
  )
  return home
}

function runCrew(repo: string, stubDir: string, configHome: string, args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI_MAIN, 'crew', 'up', '--tickets', 'local-1', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 120_000,
    env: {
      ...process.env,
      NO_COLOR: '1',
      ANVIL_CONFIG_HOME: configHome,
      PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}`,
    },
  })
}

interface CrewEnvelope {
  ok: boolean
  data: {
    claims: Array<{ key: string; worktree: string }>
    launches: Array<{ key: string; launched: boolean; pid: number | null; detail: string }>
    failures: unknown[]
  }
}

describe('crew up --launch no longer warns about the plugin', () => {
  test('launches an `opencode` on PATH with a recorded v2 runner, and writes nothing stale', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.ok, true)
    assert.deepEqual(envelope.data.failures, [])
    assert.equal(envelope.data.launches.length, 1)
    assert.equal(envelope.data.launches[0]?.launched, true, 'the launch must succeed')
    assert.doesNotMatch(result.stderr as string, STALE_WARNING, 'the stale V1-plugin warning must be gone')
  })

  test('an absolute path whose basename is `opencode` launches the same way', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--runner', stub.path, '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.ok, true)
    assert.equal(envelope.data.launches[0]?.launched, true)

    // The recorded runner version is still kept, because provenance outlives the warning
    // that used to read it.
    const registry = JSON.parse(readFileSync(join(repo, '.anvil', 'claims.json'), 'utf8')) as {
      claims: Array<{ agent?: { version?: string } }>
    }
    assert.equal(registry.claims[0]?.agent?.version, '2.3.0')
    assert.doesNotMatch(result.stderr as string, STALE_WARNING)
  })

  test('keeps JSON stdout clean, with no warning text in it', () => {
    for (const args of [['--launch', '--json']] as string[][]) {
      const repo = makeRepo()
      writeLocalTicket(repo)
      const stub = stubOpencode('2.3.0')
      const result = runCrew(repo, stub.dir, configHomeFor(repo), args)

      assert.equal(result.status, 0, result.stderr)
      assert.doesNotMatch(result.stdout as string, STALE_WARNING)
      // The stdout is still exactly one parseable envelope.
      assert.equal((JSON.parse(result.stdout) as CrewEnvelope).ok, true)
    }
  })

  test('a recorded v1 runner is still launched without a warning', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('1.18.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.data.launches[0]?.launched, true)
    assert.doesNotMatch(result.stderr as string, STALE_WARNING)
  })

  test('an unknown version is still launched without a warning', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('nightly build')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--launch', '--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.equal(envelope.data.launches[0]?.launched, true)
    assert.doesNotMatch(result.stderr as string, STALE_WARNING)
  })

  test('does not launch without --launch', () => {
    const repo = makeRepo()
    writeLocalTicket(repo)
    const stub = stubOpencode('2.3.0')
    const result = runCrew(repo, stub.dir, configHomeFor(repo), ['--json'])

    assert.equal(result.status, 0, result.stderr)
    const envelope = JSON.parse(result.stdout) as CrewEnvelope
    assert.deepEqual(envelope.data.launches, [])
  })
})
