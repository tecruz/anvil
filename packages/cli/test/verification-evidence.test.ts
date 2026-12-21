import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  type CurrentEvidenceRecord,
  evidenceMatchesPlan,
  evidencePlanMatches,
  isCurrentEvidenceRecord,
  isLegacyEvidenceRecord,
  type LegacyEvidenceRecord,
  mergeVerificationRecords,
  planDigestFor,
  planDigestForEntries,
  selectVerificationRecords,
  VERIFICATION_EVIDENCE_MAX_BYTES,
  verdictFor,
} from '../src/verification-evidence.ts'

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

function record(overrides: Partial<CurrentEvidenceRecord> = {}): CurrentEvidenceRecord {
  return {
    schemaVersion: 2,
    claim: 'local-1',
    repository: '0123456789abcdef',
    commit: COMMIT,
    clean: true,
    cwd: 'packages/sub',
    commands: [{ command: 'npm test', exitCode: 0, exitObserved: true }],
    planDigest: planDigestFor('packages/sub', ['npm test']),
    startedAt: '2026-11-26T10:00:00.000Z',
    completedAt: '2026-11-26T10:00:05.000Z',
    outcome: 'passed',
    ...overrides,
  }
}

function legacy(overrides: Partial<LegacyEvidenceRecord> = {}): LegacyEvidenceRecord {
  return {
    command: 'npm test',
    revision: `${COMMIT}-dirty`,
    exitCode: 0,
    timestamp: '2026-11-26T10:00:05.000Z',
    ...overrides,
  }
}

describe('verification evidence contract', () => {
  test('a clean, observed, matching check is current', () => {
    assert.equal(verdictFor(record(), COMMIT), 'current')
  })

  test('a dirty tree can never be current, even at the same commit', () => {
    assert.equal(verdictFor(record({ clean: false, commit: null }), COMMIT), 'stale')
    assert.equal(verdictFor(record({ clean: false }), COMMIT), 'stale')
  })

  test('an unknown commit or an unobserved exit cannot be current', () => {
    assert.equal(verdictFor(record({ commit: null }), COMMIT), 'stale')
    assert.equal(verdictFor(record(), null), 'stale')
    assert.equal(
      verdictFor(record({ commands: [{ command: 'npm test', exitCode: null, exitObserved: false }] }), COMMIT),
      'incomplete',
    )
  })

  test('a different commit is stale and a changed plan has a different digest', () => {
    assert.equal(verdictFor(record(), 'ffffffffffffffffffffffffffffffffffffffff'), 'stale')
    assert.notEqual(planDigestFor('packages/sub', ['npm test']), planDigestFor('packages/sub', ['npm run test']))
    assert.notEqual(planDigestFor('packages/sub', ['npm test']), planDigestFor('', ['npm test']))
    assert.equal(isCurrentEvidenceRecord(record({ planDigest: 'not-a-digest' })), false)
  })

  test('a failed command is failed, not current', () => {
    assert.equal(
      verdictFor(
        record({
          outcome: 'failed',
          commands: [{ command: 'npm test', exitCode: 1, exitObserved: true }],
        }),
        COMMIT,
      ),
      'failed',
    )
  })

  test('legacy rows are history and never current', () => {
    assert.equal(verdictFor(legacy(), COMMIT), 'legacy')
    assert.equal(isLegacyEvidenceRecord(legacy()), true)
    assert.equal(isCurrentEvidenceRecord(legacy()), false)
    // The legacy type has no null exit: the reader rejects an unobserved one.
    assert.equal(isLegacyEvidenceRecord({ ...legacy(), exitCode: null }), false)
  })

  test('a record whose command or directory changed is rejected outright', () => {
    const bad = record({ cwd: '../outside' })
    assert.equal(isCurrentEvidenceRecord(bad), false)
    const unknownExit = record({ commands: [{ command: 'npm test', exitCode: null, exitObserved: true }] })
    assert.equal(isCurrentEvidenceRecord(unknownExit), false)
  })

  test('selection keeps the newest bounded facts and drops incomplete rows under pressure', () => {
    const rows = [legacy({ timestamp: '2026-11-26T09:00:00.000Z' }), record()]
    const selected = selectVerificationRecords(rows)
    assert.equal(selected.length, 2)
    const huge = record({
      commands: Array.from({ length: 20 }, () => ({ command: 'x'.repeat(200), exitCode: 0, exitObserved: true })),
    })
    const bounded = selectVerificationRecords([huge, ...rows])
    assert.ok(Buffer.byteLength(`${JSON.stringify(bounded, null, 2)}\n`) <= VERIFICATION_EVIDENCE_MAX_BYTES)
  })
})

describe('plan matching for mixed directories', () => {
  const plan = [
    { cmd: 'npm run verify:ci', dir: 'ci' },
    { cmd: 'npm test', dir: 'packages/api' },
  ]
  const mixed = (): CurrentEvidenceRecord =>
    record({
      cwd: 'ci',
      planDigest: planDigestForEntries(plan),
      commands: plan.map((entry) => ({ command: entry.cmd, exitCode: 0, exitObserved: true, dir: entry.dir })),
    })

  test('a mixed-directory plan matches only when every directory matches', () => {
    assert.equal(evidencePlanMatches(mixed(), plan), true)
    assert.equal(evidenceMatchesPlan(mixed(), plan, COMMIT), true)
    assert.equal(
      evidencePlanMatches(mixed(), [
        { cmd: 'npm run verify:ci', dir: '' },
        { cmd: 'npm test', dir: 'packages/api' },
      ]),
      false,
    )
    assert.equal(
      evidencePlanMatches(mixed(), [
        { cmd: 'npm run verify:ci', dir: 'ci' },
        { cmd: 'npm test', dir: 'other' },
      ]),
      false,
    )
  })

  test('a stale commit never satisfies the plan', () => {
    assert.equal(evidencePlanMatches(mixed(), plan), true, 'the plan still matches')
    assert.equal(evidenceMatchesPlan(mixed(), plan, 'f'.repeat(40)), false, 'but the verdict is stale')
    assert.equal(evidenceMatchesPlan(mixed(), plan, null), false, 'an unknown commit is stale too')
  })

  test('pre-mixed evidence written with a single cwd stays readable', () => {
    const old = record({ cwd: 'packages/sub', planDigest: planDigestFor('packages/sub', ['npm test']) })
    assert.equal(evidencePlanMatches(old, [{ cmd: 'npm test', dir: 'packages/sub' }]), true)
    assert.equal(evidenceMatchesPlan(old, [{ cmd: 'npm test', dir: 'packages/sub' }], COMMIT), true)
  })

  test('a single-cwd record cannot authorize a command moved to another directory', () => {
    // Regression: the old digest was accepted with the first directory alone, so this
    // record matched a plan whose second command now ran somewhere else.
    const commands = ['npm run verify:ci', 'npm test']
    const old = record({
      cwd: 'ci',
      planDigest: planDigestFor('ci', commands),
      commands: commands.map((command) => ({ command, exitCode: 0, exitObserved: true })),
    })
    const unchanged = [
      { cmd: commands[0] as string, dir: 'ci' },
      { cmd: commands[1] as string, dir: 'ci' },
    ]
    const moved = [
      { cmd: commands[0] as string, dir: 'ci' },
      { cmd: commands[1] as string, dir: 'packages/api' },
    ]
    assert.equal(evidencePlanMatches(old, unchanged), true, 'the same plan is still readable')
    assert.equal(evidencePlanMatches(old, moved), false, 'a moved command is a different plan')
    assert.equal(evidenceMatchesPlan(old, moved, COMMIT), false)
  })

  test('a single-cwd record must name the same command list', () => {
    // Regression: a one-command record whose digest was computed over the two-command plan
    // matched because only the directory was compared.
    const commands = ['npm test', 'npm run lint']
    const truncated = record({
      cwd: 'web',
      planDigest: planDigestFor('web', commands),
      commands: [{ command: commands[0] as string, exitCode: 0, exitObserved: true }],
    })
    const plan = commands.map((cmd) => ({ cmd, dir: 'web' }))
    assert.equal(evidencePlanMatches(truncated, plan), false)
  })

  test('a mixed record must name the planned commands, not just the planned directories', () => {
    // Regression: the per-command branch compared directories only, after trusting the
    // digest, so a record that named other commands still authorized the plan.
    const forged = record({
      cwd: 'ci',
      planDigest: planDigestForEntries(plan),
      commands: [
        { command: 'node --version', exitCode: 0, exitObserved: true, dir: 'ci' },
        { command: 'node --version', exitCode: 0, exitObserved: true, dir: 'packages/api' },
      ],
    })
    assert.equal(evidencePlanMatches(forged, plan), false)
    assert.equal(evidenceMatchesPlan(forged, plan, COMMIT), false)
  })

  test('a per-command record with one wrong directory is rejected even at a shared cwd', () => {
    const plan = [
      { cmd: 'npm test', dir: 'web' },
      { cmd: 'npm run lint', dir: 'web' },
    ]
    const wrong = record({
      cwd: 'web',
      planDigest: planDigestForEntries(plan),
      commands: [
        { command: 'npm test', exitCode: 0, exitObserved: true, dir: 'web' },
        { command: 'npm run lint', exitCode: 0, exitObserved: true, dir: 'api' },
      ],
    })
    assert.equal(evidencePlanMatches(wrong, plan), false)
  })

  test('a mixed record that omits one directory does not authorize a root command', () => {
    // Regression: a missing `dir` was normalized to '' and accepted as an explicit
    // repository root, so a record that never said where the second command ran
    // authorized a plan whose second command ran at the root.
    const plan = [
      { cmd: 'npm test', dir: 'web' },
      { cmd: 'npm test', dir: '' },
    ]
    const partial = record({
      cwd: 'web',
      planDigest: planDigestForEntries(plan),
      commands: [
        { command: 'npm test', exitCode: 0, exitObserved: true, dir: 'web' },
        { command: 'npm test', exitCode: 0, exitObserved: true },
      ],
    })
    assert.equal(evidencePlanMatches(partial, plan), false)
    assert.equal(evidenceMatchesPlan(partial, plan, COMMIT), false)
    // An explicit '' is the complete representation of the same plan, and it matches.
    const explicit = record({
      cwd: 'web',
      planDigest: planDigestForEntries(plan),
      commands: [
        { command: 'npm test', exitCode: 0, exitObserved: true, dir: 'web' },
        { command: 'npm test', exitCode: 0, exitObserved: true, dir: '' },
      ],
    })
    assert.equal(evidencePlanMatches(explicit, plan), true)
  })
})

describe('merging one run into the stored evidence', () => {
  const pass = (claim: string): CurrentEvidenceRecord => record({ claim })
  const failure = (claim: string): CurrentEvidenceRecord =>
    record({
      claim,
      outcome: 'failed',
      commands: [{ command: 'npm test', exitCode: 1, exitObserved: true }],
    })

  test('a filtered run keeps the other claims', () => {
    const existing = [pass('local-1'), pass('local-2')]
    const merged = mergeVerificationRecords(existing, [pass('local-1')])
    assert.deepEqual(
      merged
        .filter(isCurrentEvidenceRecord)
        .map((entry) => entry.claim)
        .sort(),
      ['local-1', 'local-2'],
    )
  })

  test('an empty run erases nothing', () => {
    const existing = [pass('local-1'), pass('local-2')]
    assert.deepEqual(mergeVerificationRecords(existing, []), existing)
  })

  test('a newer record supersedes the older ones for its own claim, failure included', () => {
    const merged = mergeVerificationRecords([pass('local-1'), pass('local-2')], [failure('local-1')])
    const current = merged.filter(isCurrentEvidenceRecord)
    assert.equal(current.filter((entry) => entry.claim === 'local-1').length, 1)
    assert.equal(current.find((entry) => entry.claim === 'local-1')?.outcome, 'failed')
    assert.equal(current.find((entry) => entry.claim === 'local-2')?.outcome, 'passed')
  })

  test('legacy rows stay as history', () => {
    const old = legacy()
    const merged = mergeVerificationRecords([old], [pass('local-1')])
    assert.ok(merged.includes(old))
  })
})
