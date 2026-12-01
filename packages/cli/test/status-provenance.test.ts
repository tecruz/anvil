import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const CLI_MAIN = resolve(TEST_DIR, '..', 'src', 'main.ts')
const roots: string[] = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
}

function makeRepo(): string {
  const repo = temp('anvil-status-provenance-')
  git(repo, 'init', '--initial-branch=main')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test')
  writeFileSync(join(repo, 'README.md'), '# fixture\n', 'utf8')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'init')
  return repo
}

function runAnvil(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_MAIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: process.env,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function writeClaimRegistry(repo: string, worktreePath: string, key = 'local-1'): void {
  mkdirSync(join(repo, '.anvil'), { recursive: true })
  writeFileSync(
    join(repo, '.anvil', 'claims.json'),
    JSON.stringify({
      schemaVersion: 1,
      claims: [
        {
          key,
          ticket: { provider: 'local', id: '1', key },
          branch: `feat/${key}`,
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }),
    'utf8',
  )
}

function jsonOf(result: { stdout: string }): {
  ok: boolean
  data?: Record<string, unknown>
  error?: { message?: string }
} {
  return JSON.parse(result.stdout.trim()) as {
    ok: boolean
    data?: Record<string, unknown>
    error?: { message?: string }
  }
}

interface StatusClaim {
  uncommitted: number | null
  statusProbe: 'ok' | 'unavailable'
}

describe('status provenance', () => {
  test('a failed worktree probe is unknown in JSON and text, not zero', () => {
    const repo = makeRepo()
    const worktree = join(temp('anvil-status-unreadable-'), 'present')
    mkdirSync(worktree)
    writeClaimRegistry(repo, worktree)

    const json = jsonOf(runAnvil(repo, ['status', '--json']))
    assert.equal(json.ok, true)
    const claims = (json.data?.claims ?? []) as StatusClaim[]
    assert.equal(claims[0]?.uncommitted, null)
    assert.equal(claims[0]?.statusProbe, 'unavailable')

    const text = runAnvil(repo, ['status'])
    assert.equal(text.status, 0, text.stderr)
    assert.match(text.stdout, /unknown/)
    assert.match(text.stdout, /1 claim\(s\) with unknown worktree status/)
    assert.doesNotMatch(text.stdout, /hold work that a release would discard/)
  })

  test('a successful empty probe keeps a numeric zero in status and crew status', () => {
    const repo = makeRepo()
    const worktree = temp('anvil-status-clean-')
    git(worktree, 'init', '--initial-branch=main')
    git(worktree, 'config', 'user.email', 'test@example.com')
    git(worktree, 'config', 'user.name', 'Test')
    writeFileSync(join(worktree, 'README.md'), '# clean\n', 'utf8')
    git(worktree, 'add', '.')
    git(worktree, 'commit', '-m', 'init')
    writeClaimRegistry(repo, worktree)

    const status = jsonOf(runAnvil(repo, ['status', '--json']))
    const claim = ((status.data?.claims ?? []) as StatusClaim[])[0]
    assert.equal(claim?.uncommitted, 0)
    assert.equal(claim?.statusProbe, 'ok')

    const crew = jsonOf(runAnvil(repo, ['crew', 'status', '--json']))
    assert.equal(crew.ok, true)
    const member = ((crew.data?.crew ?? []) as StatusClaim[])[0]
    assert.equal(member?.uncommitted, 0)
    assert.equal(member?.statusProbe, 'ok')
  })

  test('crew status and status report a corrupt registry as a command failure', () => {
    const repo = makeRepo()
    const registry = join(repo, '.anvil', 'claims.json')
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    const corrupt = 'not json at all'
    writeFileSync(registry, corrupt, 'utf8')

    for (const args of [
      ['crew', 'status', '--json'],
      ['status', '--json'],
    ]) {
      const result = runAnvil(repo, args)
      assert.notEqual(result.status, 0, result.stdout + result.stderr)
      const json = jsonOf(result)
      assert.equal(json.ok, false)
      assert.match(json.error?.message ?? '', /not valid JSON/)
    }
    assert.equal(readFileSync(registry, 'utf8'), corrupt, 'a failed read must not replace the registry')
  })

  test('a mutating release refuses an invalid registry without rewriting it', () => {
    const repo = makeRepo()
    const registry = join(repo, '.anvil', 'claims.json')
    mkdirSync(join(repo, '.anvil'), { recursive: true })
    const invalid = `${JSON.stringify(
      {
        schemaVersion: 1,
        claims: [
          {
            key: 'local-1',
            ticket: { provider: 'local', id: '1', key: 'local-1' },
            branch: 'feat/local-1',
            baseBranch: 'main',
            baseRef: 'main',
            worktreePath: join(repo, 'wt'),
            worktreeId: null,
            state: 'not-a-state',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      null,
      2,
    )}\n`
    writeFileSync(registry, invalid, 'utf8')

    const result = runAnvil(repo, ['release', 'local-1', '--json'])
    assert.notEqual(result.status, 0, result.stdout + result.stderr)
    const json = jsonOf(result)
    assert.equal(json.ok, false)
    assert.match(json.error?.message ?? '', /corrupt: claims\[0\] state/)
    assert.equal(readFileSync(registry, 'utf8'), invalid, 'a failed read must not rewrite the registry')
  })

  test('a missing registry stays a successful empty crew status', () => {
    const repo = makeRepo()
    const result = runAnvil(repo, ['crew', 'status', '--json'])
    assert.equal(result.status, 0, result.stderr)
    const json = jsonOf(result)
    assert.equal(json.ok, true)
    assert.deepEqual(json.data?.crew, [])
    const text = runAnvil(repo, ['crew', 'status'])
    assert.equal(text.status, 0, text.stderr)
    assert.match(text.stdout, /No claims/)
  })
})
