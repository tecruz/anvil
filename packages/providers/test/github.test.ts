/**
 * `GhForgeTransport.pushBranch` is the one place anvil pushes, and the one place the
 * claimed worktree's pre-push hook must be opened. The hook itself is tested with real git
 * in `@anvil/worktrees`; this pins the other half of the contract -- that the push runs
 * with the marker and only for this command.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { SHIP_GUARD_ENV } from '@anvil/core'
import { GhForgeTransport, parseGhIssue, type RunResult } from '@anvil/providers'

describe('the forge push transport', () => {
  test('pushes the branch and sets its upstream with the ship marker', async () => {
    const calls: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = []
    const transport = new GhForgeTransport({
      runGit: async (args, options): Promise<RunResult> => {
        calls.push({ args, ...options })
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const result = await transport.pushBranch({ cwd: '/tmp/wt', branch: 'feat/local-1' })

    assert.equal(result.ok, true)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]?.args, ['push', '-u', 'origin', 'feat/local-1'])
    assert.equal(calls[0]?.cwd, '/tmp/wt')
    assert.equal(calls[0]?.env[SHIP_GUARD_ENV], '1')
  })

  test('pushes the pinned commit to the branch ref instead of the local branch tip', async () => {
    const calls: string[][] = []
    const transport = new GhForgeTransport({
      runGit: async (args): Promise<RunResult> => {
        calls.push(args)
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const result = await transport.pushBranch({
      cwd: '/tmp/wt',
      branch: 'feat/local-1',
      commit: 'abcdef1234567890',
    })

    assert.equal(result.ok, true)
    assert.deepEqual(calls[0], ['push', '-u', 'origin', 'abcdef1234567890:refs/heads/feat/local-1'])
    assert.match(result.detail, /at abcdef1/)
  })

  test('refuses a non-commit value instead of building an arbitrary refspec', async () => {
    let called = false
    const transport = new GhForgeTransport({
      runGit: async (): Promise<RunResult> => {
        called = true
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const result = await transport.pushBranch({ cwd: '/tmp/wt', branch: 'feat/local-1', commit: '--delete' })

    assert.equal(result.ok, false)
    assert.match(result.detail, /not a commit id/)
    assert.equal(called, false)
  })

  test('reports the git failure instead of claiming the push happened', async () => {
    const transport = new GhForgeTransport({
      runGit: async (): Promise<RunResult> => ({
        stdout: '',
        stderr: 'remote: denied',
        exitCode: 1,
      }),
    })

    const result = await transport.pushBranch({ cwd: '/tmp/wt', branch: 'feat/local-1' })

    assert.equal(result.ok, false)
    assert.match(result.detail, /remote: denied/)
  })
})

describe('reading a gh issue payload', () => {
  test('list fields of the wrong type are dropped instead of throwing', () => {
    // `gh` is an external tool: a field changing shape must degrade, not crash the read.
    const ticket = parseGhIssue(JSON.stringify({ number: 7, title: 'T', labels: 'oops', comments: {}, assignees: 3 }), {
      provider: 'github',
      id: '7',
      key: 'gh-7',
    })
    assert.deepEqual(ticket.labels, [])
    assert.deepEqual(ticket.comments, [])
    assert.equal(ticket.ref.key, 'gh-7')
  })
})
