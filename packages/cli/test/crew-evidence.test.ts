import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import type { GitRunner } from '@anvil/git'
import type { CrewVerifyResult } from '@anvil/worktrees/crew'
import { crewVerify } from '@anvil/worktrees/crew'
import {
  currentRecordFor,
  type EvidenceStore,
  headRevision,
  invalidationRecordFor,
  legacyRecordFor,
  recordVerificationEvidence,
  verificationEvidencePath,
} from '../src/commands/crew.ts'
import {
  isCurrentEvidenceRecord,
  isEvidenceInvalidation,
  mergeVerificationRecords,
  planDigestForEntries,
  verdictFor,
} from '../src/verification-evidence.ts'

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const store: EvidenceStore = { root: '/repo', key: '0123456789abcdef' }

function result(overrides: Partial<CrewVerifyResult['results'][number]> = {}): CrewVerifyResult['results'][number] {
  return {
    key: 'local-1',
    worktree: '/repo-worktrees/local-1',
    ok: true,
    completedAt: '2026-11-26T10:00:05.000Z',
    commands: [
      {
        command: 'npm test',
        cwd: '/repo-worktrees/local-1',
        ok: true,
        code: 0,
        exitObserved: true,
        revision: COMMIT,
        revisionAfter: COMMIT,
        startedAt: '2026-11-26T10:00:00.000Z',
        completedAt: '2026-11-26T10:00:05.000Z',
        detail: '',
      },
    ],
    ...overrides,
  }
}

describe('crew verification recording', () => {
  test('commands in different directories keep their own directory in the evidence', () => {
    const base = result().commands[0]!
    const mixed = result({
      commands: [
        { ...base, command: 'npm run verify:ci', logicalCwd: 'ci' },
        { ...base, command: 'npm test', logicalCwd: 'packages/api' },
      ],
    })

    const record = currentRecordFor(mixed, store)
    assert.ok(record !== null)
    assert.equal(record.cwd, 'ci', 'the top-level cwd stays readable for older readers')
    assert.deepEqual(
      record.commands.map((command) => command.dir),
      ['ci', 'packages/api'],
    )
    assert.equal(
      record.planDigest,
      planDigestForEntries([
        { cmd: 'npm run verify:ci', dir: 'ci' },
        { cmd: 'npm test', dir: 'packages/api' },
      ]),
    )
    assert.notEqual(
      record.planDigest,
      planDigestForEntries([
        { cmd: 'npm run verify:ci', dir: '' },
        { cmd: 'npm test', dir: 'packages/api' },
      ]),
      'a changed directory is a different plan',
    )
    assert.equal(verdictFor(record, COMMIT), 'current')
  })

  test('a branch that moved during the check cannot yield a current record', () => {
    const base = result().commands[0]!
    const moved = result({
      commands: [{ ...base, logicalCwd: 'packages/api', revisionAfter: 'f'.repeat(40) }],
    })
    assert.equal(currentRecordFor(moved, store), null)
  })

  test('a clean, stable worktree produces a current record bound to its own directory', () => {
    const record = currentRecordFor(result(), store)
    assert.ok(record !== null)
    assert.equal(isCurrentEvidenceRecord(record), true)
    assert.equal(record.cwd, '')
    assert.equal(record.commit, COMMIT)
    assert.equal(record.clean, true)
    assert.equal(record.planDigest, planDigestForEntries([{ cmd: 'npm test', dir: '' }]))
    assert.equal(verdictFor(record, COMMIT), 'current')
  })

  test('a nested project directory is recorded relative to the worktree', () => {
    const nested = result({
      commands: [
        {
          command: 'node verify.js',
          cwd: '/repo-worktrees/local-1/packages/sub',
          ok: true,
          code: 0,
          exitObserved: true,
          revision: COMMIT,
          revisionAfter: COMMIT,
          startedAt: '2026-11-26T10:00:00.000Z',
          completedAt: '2026-11-26T10:00:05.000Z',
          detail: '',
        },
      ],
    })
    const record = currentRecordFor(nested, store)
    assert.equal(record?.cwd, 'packages/sub')
  })

  test('a dirty or moved tree records no current commit', () => {
    const dirty = currentRecordFor(
      result({
        commands: [
          { ...result().commands[0]!, revision: `${COMMIT}-dirty`, revisionAfter: `${COMMIT}-dirty` },
          { ...result().commands[0]!, revision: `${COMMIT}-dirty`, revisionAfter: `${COMMIT}-dirty` },
        ],
      }),
      store,
    )
    assert.equal(dirty?.clean, false)
    assert.equal(dirty?.commit, null)
    assert.equal(verdictFor(dirty!, COMMIT), 'stale')

    const moved = currentRecordFor(
      result({
        commands: [{ ...result().commands[0]!, revisionAfter: 'ffffffffffffffffffffffffffffffffffffffff' }],
      }),
      store,
    )
    assert.equal(moved, null)
  })

  test('an unobserved exit is not written as a legacy row its own reader rejects', () => {
    // The writer used to store exitCode: null here, which isLegacyEvidenceRecord refuses;
    // the next `--record` run then failed on "unreadable entries" in its own file.
    const unobserved = { ...result().commands[0]!, exitObserved: false, code: 1 }
    assert.equal(legacyRecordFor(unobserved, '2026-11-26T10:00:05.000Z'), null)
    const observed = legacyRecordFor(result().commands[0]!, 'fallback')
    assert.equal(observed?.exitCode, 0)
  })

  test('an unobserved exit is recorded without inventing a zero', () => {
    const record = currentRecordFor(
      result({
        ok: false,
        commands: [{ ...result().commands[0]!, ok: false, exitObserved: false, code: 1 }],
      }),
      store,
    )
    assert.equal(record?.commands[0]?.exitCode, null)
    assert.equal(record?.commands[0]?.exitObserved, false)
    assert.equal(verdictFor(record!, COMMIT), 'incomplete')
  })

  test('a failed attempt with no sampled revision still records a failed, non-current record', () => {
    const base = result().commands[0]!
    // Snapshot preparation can fail before any revision exists. The failure is still a fact
    // about this claim, and dropping it would leave an earlier pass looking current.
    const unsampled = result({
      ok: false,
      commands: [{ ...base, ok: false, code: 1, revision: null, revisionAfter: null, exitObserved: false }],
    })
    const record = currentRecordFor(unsampled, store)
    assert.ok(record !== null)
    assert.equal(record.commit, null)
    assert.equal(record.clean, false)
    assert.equal(record.outcome, 'failed')
    assert.equal(record.commands[0]?.exitCode, null, 'an unobserved exit stays null')
    assert.equal(record.commands[0]?.exitObserved, false)
    assert.equal(verdictFor(record, COMMIT), 'stale')
  })

  test('a failed attempt whose revision moved records the failure without a commit', () => {
    const base = result().commands[0]!
    const moved = result({
      ok: false,
      commands: [{ ...base, ok: false, code: 1, revisionAfter: 'f'.repeat(40) }],
    })
    const record = currentRecordFor(moved, store)
    assert.ok(record !== null)
    assert.equal(record.commit, null)
    assert.equal(record.clean, false)
    assert.equal(record.outcome, 'failed')
    assert.equal(record.commands[0]?.exitCode, 1, 'the observed exit is preserved')
  })

  test('a zero-command failure leaves a bounded invalidation marker, not a fabricated record', () => {
    const empty = result({ ok: false, commands: [], error: 'no verify command detected' })
    assert.equal(currentRecordFor(empty, store), null)
    const marker = invalidationRecordFor(empty, store)
    assert.ok(marker !== null)
    assert.equal(isEvidenceInvalidation(marker), true)
    assert.equal(isCurrentEvidenceRecord(marker), false)
    assert.equal(marker.claim, 'local-1')
    assert.equal(marker.repository, store.key)
    assert.equal(marker.reason, 'no verify command detected')
    assert.equal(marker.completedAt, empty.completedAt)
  })

  test('a successful or representable failure leaves no invalidation marker', () => {
    assert.equal(invalidationRecordFor(result(), store), null)
    const representable = result({
      ok: false,
      commands: [{ ...result().commands[0]!, ok: false, code: 1 }],
    })
    assert.equal(invalidationRecordFor(representable, store), null)
  })

  test('an invalid v2 candidate still yields a marker, so an older pass cannot survive', () => {
    const base = result().commands[0]!
    const cases = [
      // More than the 200-character command bound: a record is constructed but rejected.
      result({ ok: false, commands: [{ ...base, command: 'x'.repeat(201), ok: false, code: 1 }] }),
      // A directory outside the worktree cannot be a repo-relative plan directory.
      result({ ok: false, commands: [{ ...base, cwd: '/etc', ok: false, code: 1 }] }),
    ]
    for (const failed of cases) {
      const candidate = currentRecordFor(failed, store)
      assert.equal(isCurrentEvidenceRecord(candidate), false, 'no valid record is accepted')
      assert.ok(invalidationRecordFor(failed, store) !== null)
    }
  })

  test('a marker invalidates an older pass for the same claim', () => {
    const olderPass = currentRecordFor(
      result({
        completedAt: '2026-11-26T10:00:01.000Z',
        commands: [{ ...result().commands[0]!, completedAt: '2026-11-26T10:00:01.000Z' }],
      }),
      store,
    )
    assert.ok(olderPass !== null)
    const failed = result({
      ok: false,
      completedAt: '2026-11-26T10:00:09.000Z',
      commands: [],
      error: 'no verify command detected',
    })
    const marker = invalidationRecordFor(failed, store)
    assert.ok(marker !== null)
    const merged = mergeVerificationRecords([olderPass], [marker])
    assert.equal(merged.length, 1)
    assert.equal(isEvidenceInvalidation(merged[0]), true, 'the newer failure wins')
  })

  test('a slow sibling cannot make an earlier zero-command failure overwrite a newer pass', () => {
    // Run A: claim X has no command and fails at t=1, but its sibling is slow, so A writes
    // last. Run B passes X at t=9. The per-claim timestamp keeps B's pass.
    const failedA = result({
      ok: false,
      completedAt: '2026-11-26T10:00:01.000Z',
      commands: [],
      error: 'no verify command detected',
    })
    const passedB = result({
      completedAt: '2026-11-26T10:00:09.000Z',
      commands: [{ ...result().commands[0]!, completedAt: '2026-11-26T10:00:09.000Z' }],
    })
    const marker = invalidationRecordFor(failedA, store)
    const pass = currentRecordFor(passedB, store)
    assert.ok(marker !== null)
    assert.ok(pass !== null)
    // A is written after B in both possible interleavings; the merge is order-independent.
    for (const records of [mergeVerificationRecords([pass], [marker]), mergeVerificationRecords([marker], [pass])]) {
      assert.equal(records.length, 1)
      const winner = records[0]
      assert.ok(winner !== undefined && isCurrentEvidenceRecord(winner), 'the newer pass wins')
      assert.equal(verdictFor(winner, COMMIT), 'current')
    }
  })

  test('a real zero-command failure written last cannot overwrite a newer passing verification', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-crew-reversed-writer-'))
    try {
      const keys = ['local-1', 'local-2'] as const
      for (const key of keys) mkdirSync(join(root, 'repo-worktrees', key), { recursive: true })
      mkdirSync(join(root, '.anvil'), { recursive: true })
      writeFileSync(
        join(root, '.anvil', 'claims.json'),
        `${JSON.stringify({
          schemaVersion: 1,
          claims: keys.map((key, index) => ({
            key,
            ticket: { provider: 'local', id: String(index + 1), key },
            branch: `${key}-fix`,
            baseBranch: 'main',
            baseRef: 'main',
            worktreePath: join(root, 'repo-worktrees', key),
            worktreeId: null,
            state: 'active',
            createdAt: '2026-11-26T09:00:00.000Z',
          })),
        })}\n`,
      )
      const evidenceStore: EvidenceStore = { root, key: store.key }

      // The older invocation runs two claims. local-1 fails immediately with an empty
      // plan; only after that does local-2 start and is held inside its command, so the
      // invocation stays in flight long after local-1's failure completed. Sequential
      // scheduling makes "the failure completed first" a fact, not a race.
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let markSiblingStarted: () => void = () => {}
      const siblingStarted = new Promise<void>((resolve) => {
        markSiblingStarted = resolve
      })
      const olderRun = crewVerify({
        repoRoot: root,
        keys: [...keys],
        jobs: 1,
        forceParallel: true,
        verification: (profile) => (profile.root.includes('local-1') ? [] : [{ cmd: 'hold', dir: '' }]),
        run: async (command, cwd) => {
          assert.equal(command, 'hold')
          assert.match(cwd, /local-2/)
          markSiblingStarted()
          await gate
          return {
            ok: true,
            code: 0,
            stdout: '',
            stderr: '',
            revision: COMMIT,
            revisionAfter: COMMIT,
            startedAt: '2026-11-26T10:00:00.000Z',
            completedAt: '2026-11-26T10:00:20.000Z',
          }
        },
      })
      await siblingStarted
      // The failure was recorded before the sibling even started. Give the real clock one
      // tick so the pass below is strictly later; no future timestamp is manufactured.
      await new Promise((resolve) => setTimeout(resolve, 5))

      // The newer passing invocation for local-1 completes while the older one still
      // waits on local-2, and its evidence is persisted first.
      const passed = await crewVerify({
        repoRoot: root,
        keys: ['local-1'],
        verification: () => [{ cmd: 'npm test', dir: '' }],
        run: async () => ({
          ok: true,
          code: 0,
          stdout: '',
          stderr: '',
          revision: COMMIT,
          revisionAfter: COMMIT,
          startedAt: '2026-11-26T10:00:00.000Z',
        }),
      })
      const pass = passed.results[0]
      assert.ok(pass !== undefined)
      assert.equal(pass.ok, true)
      const passCompletedAt = pass.completedAt
      await recordVerificationEvidence(passed, evidenceStore)

      // Release the slow sibling and let the older invocation finish, then persist its
      // evidence last: the reversed write order that used to let the failure win.
      release()
      const failed = await olderRun
      const failure = failed.results.find((entry) => entry.key === 'local-1')
      assert.ok(failure !== undefined)
      assert.equal(failure.ok, false)
      assert.deepEqual(failure.commands, [])
      assert.equal(failure.error, 'no verify command detected')
      // This is the regression guard: the failure's timestamp is its own completion, so it
      // stays earlier than the pass. If production stamped it at the end of the older
      // invocation (after the sibling), this would now be later and fail.
      assert.ok(
        Date.parse(failure.completedAt) < Date.parse(passCompletedAt),
        `failure ${failure.completedAt} must precede pass ${passCompletedAt}`,
      )
      await recordVerificationEvidence(failed, evidenceStore)

      const persisted = JSON.parse(readFileSync(verificationEvidencePath(evidenceStore), 'utf8')) as unknown[]
      // The legacy row has no claim identity and stays as history; the claim-bound
      // records are what supersede each other.
      const current = persisted.filter(isCurrentEvidenceRecord).filter((record) => record.claim === 'local-1')
      assert.equal(current.length, 1, 'one claim has one surviving v2 record')
      assert.equal(current[0]?.completedAt, passCompletedAt, 'the newer pass is still the persisted winner')
      assert.equal(verdictFor(current[0]!, COMMIT), 'current')
      assert.equal(
        persisted.some((record) => isEvidenceInvalidation(record) && record.claim === 'local-1'),
        false,
        'the older failure left no marker behind',
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('head revision sampling', () => {
  test('an older Git refuses the object read instead of risking an implicit fetch', async () => {
    const calls: string[][] = []
    const run: GitRunner = async (args) => {
      calls.push(args)
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '', exitCode: 0 }
      return { stdout: `${COMMIT}\n`, stderr: '', exitCode: 0 }
    }
    await assert.rejects(() => headRevision('/tmp', { PATH: '/bin' }, run), /2\.45/)
    // Only the capability probe ran: `rev-parse HEAD^{commit}` may read objects and was
    // never allowed to start without the operation-level no-fetch guard.
    assert.deepEqual(calls, [['--version']])
  })

  test('the capability probe and the revision read share one runner, cwd and environment', async () => {
    const calls: Array<{ args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = []
    const run: GitRunner = async (args, options) => {
      calls.push({
        args,
        ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options?.env === undefined ? {} : { env: options.env }),
      })
      if (args[0] === '--version') return { stdout: 'git version 2.45.0\n', stderr: '', exitCode: 0 }
      return { stdout: `${COMMIT}\n`, stderr: '', exitCode: 0 }
    }
    assert.equal(await headRevision('/tmp', { PATH: '/bin' }, run), COMMIT)
    assert.equal(calls[0]?.args[0], '--version')
    assert.deepEqual(calls[1]?.args.slice(0, 2), ['--no-optional-locks', '--no-lazy-fetch'])
    for (const call of calls) {
      assert.equal(call.cwd, '/tmp')
      assert.equal(call.env?.GIT_NO_LAZY_FETCH, '1')
    }
  })
})
