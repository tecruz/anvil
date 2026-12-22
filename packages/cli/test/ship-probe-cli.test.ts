/**
 * `ship` probing through the built CLI.
 *
 * These tests pin the complete precedence contract: `--skip-verify` wins over `--probe`,
 * which wins over `features.probeCommands`, which wins over off. `features.requireCurrentVerification`
 * is checked independently of that decision, so neither flag can waive it.
 *
 * The fixture is {@link createVerificationCliFixture}: a real Git repository with linked
 * worktrees and local tickets, the bundled `dist/cli.js`, and shims for `gh` and
 * `git push`. The fake push always fails with {@link PUSH_SENTINEL}; reaching it is the
 * positive control that proves the transport interception works, without pretending a
 * successful PR lifecycle happened.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import {
  createVerificationCliFixture,
  type VerificationCliFixture,
  type VerificationCliFixtureOptions,
} from './verification-cli-fixture.ts'

const PUSH_SENTINEL = 'ANVIL_FIXTURE_PUSH_REACHED_SENTINEL'

const created: VerificationCliFixture[] = []
after(async () => {
  for (const fixture of created) await fixture.cleanup()
})

async function make(options: VerificationCliFixtureOptions = {}): Promise<VerificationCliFixture> {
  const fixture = await createVerificationCliFixture({
    claims: 1,
    pushSentinel: PUSH_SENTINEL,
    ...options,
  })
  created.push(fixture)
  return fixture
}

interface ShipStage {
  name: string
  ok: boolean
  detail: string
  hint?: string
}

interface ShipVerification {
  command: string
  ok: boolean
  detail?: string
  dir?: string
}

interface ShipData {
  ok: boolean
  stages: ShipStage[]
  commandsRun: string[]
  verification: ShipVerification[] | null
  verifiedCommit: string | null
}

function shipData(run: { envelope: { data?: Record<string, unknown> } | null }): ShipData {
  const data = run.envelope?.data
  assert.ok(data !== null && data !== undefined, 'no ship data in the envelope')
  return data as unknown as ShipData
}

function combined(run: { stdout: string; stderr: string }): string {
  return `${run.stdout}\n${run.stderr}`
}

function stage(data: ShipData, name: string): ShipStage | undefined {
  return data.stages.find((entry) => entry.name === name)
}

/** A failing declared check in `api`, and the config that makes probing implicit. */
const FAILING_API: VerificationCliFixtureOptions = {
  probeCommands: true,
  requireCurrentVerification: false,
  commands: [{ kind: 'test', cmd: 'node check.cjs', dir: 'api' }],
  files: { 'api/check.cjs': 'process.exit(1)\n' },
}

/** A passing declared check, for rows that need evidence or a clean probe. */
const PASSING_ROOT: VerificationCliFixtureOptions = {
  commands: [{ kind: 'test', cmd: 'node pass.cjs', dir: '' }],
  files: { 'pass.cjs': 'process.exit(0)\n' },
}

describe('configured probing through the built CLI', () => {
  test('features.probeCommands runs the declared check without --probe, and a failure stops before push', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make(FAILING_API)
    const ticketBefore = readFileSync(join(fixture.ticketsDir, '1.md'), 'utf8')

    const json = await fixture.runJson(['ship', 'local-1', '--json'])

    // Real argument parsing and config loading: this is the ship command's JSON envelope,
    // not a usage error, and the probe ran although no --probe was passed.
    assert.notEqual(json.status, 0, combined(json))
    assert.equal(json.status, 5, combined(json))
    assert.equal(json.envelope.ok, false)
    const data = shipData(json)
    assert.equal(data.ok, false)
    assert.ok(data.commandsRun.includes('node check.cjs'), JSON.stringify(data.commandsRun))
    const verify = stage(data, 'verify')
    assert.equal(verify?.ok, false)
    assert.match(verify?.detail ?? '', /node check\.cjs in api/)
    assert.match(json.envelope.error?.message ?? '', /node check\.cjs in api/)
    // The JSON record keeps the command and its directory as separate data.
    assert.deepEqual(
      data.verification?.map((entry) => [entry.command, entry.dir, entry.ok]),
      [['node check.cjs', 'api', false]],
    )
    // The transport and the forge were never reached.
    assert.deepEqual(fixture.pushAttempts(), [])
    assert.deepEqual(fixture.ghAttempts(), [])
    assert.equal(readFileSync(join(fixture.ticketsDir, '1.md'), 'utf8'), ticketBefore, 'the ticket was not updated')

    const text = await fixture.run(['ship', 'local-1'])
    assert.equal(text.status, 5, combined(text))
    assert.match(combined(text), /error .*node check\.cjs in api/)
    assert.deepEqual(fixture.pushAttempts(), [])
  })
})

describe('the probe and evidence precedence table', () => {
  test('off, no flags, no required evidence: no probe, and the controlled push is reached', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make({
      ...PASSING_ROOT,
      probeCommands: false,
      requireCurrentVerification: false,
    })

    const run = await fixture.runJson(['ship', 'local-1', '--json'])
    const data = shipData(run)

    assert.equal(run.envelope.ok, false, 'the deliberate push failure is the expected end')
    assert.match(stage(data, 'verify')?.detail ?? '', /not run/)
    assert.deepEqual(data.commandsRun, [])
    assert.equal(fixture.pushAttempts().length, 1)
    assert.match(stage(data, 'push')?.detail ?? '', new RegExp(PUSH_SENTINEL))
    assert.equal(stage(data, 'pr'), undefined, 'a failed push opens no pull request')
  })

  test('on, no flags, no required evidence: probes and stops on failure', { timeout: 180_000 }, async () => {
    const fixture = await make(FAILING_API)

    const run = await fixture.runJson(['ship', 'local-1', '--json'])
    const data = shipData(run)

    assert.equal(stage(data, 'verify')?.ok, false)
    assert.deepEqual(data.commandsRun, ['node check.cjs'])
    assert.deepEqual(fixture.pushAttempts(), [])
  })

  test('off, --probe, no required evidence: probes and stops on failure', { timeout: 180_000 }, async () => {
    const fixture = await make({
      ...FAILING_API,
      probeCommands: false,
    })

    const run = await fixture.runJson(['ship', 'local-1', '--probe', '--json'])
    const data = shipData(run)

    assert.equal(stage(data, 'verify')?.ok, false)
    assert.deepEqual(data.commandsRun, ['node check.cjs'])
    assert.deepEqual(fixture.pushAttempts(), [])
  })

  test('on, --probe, no required evidence: probes exactly once', { timeout: 180_000 }, async () => {
    const fixture = await make(FAILING_API)

    const run = await fixture.runJson(['ship', 'local-1', '--probe', '--json'])
    const data = shipData(run)

    assert.equal(stage(data, 'verify')?.ok, false)
    assert.equal(
      data.commandsRun.filter((command) => command === 'node check.cjs').length,
      1,
      'the flag and the setting are one decision, not two runs',
    )
    assert.deepEqual(fixture.pushAttempts(), [])
  })

  test('on, --skip-verify, no required evidence: skip wins and the controlled push is reached', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make({
      ...FAILING_API,
      // The check would fail if it ran, so reaching the push proves it did not.
      requireCurrentVerification: false,
    })

    const run = await fixture.runJson(['ship', 'local-1', '--skip-verify', '--json'])
    const data = shipData(run)

    assert.match(stage(data, 'verify')?.detail ?? '', /skipped/)
    assert.deepEqual(data.commandsRun, [])
    assert.equal(fixture.pushAttempts().length, 1)
    assert.match(stage(data, 'push')?.detail ?? '', new RegExp(PUSH_SENTINEL))
  })

  test('on, --probe --skip-verify, no required evidence: skip still wins', { timeout: 180_000 }, async () => {
    const fixture = await make(FAILING_API)

    const run = await fixture.runJson(['ship', 'local-1', '--probe', '--skip-verify', '--json'])
    const data = shipData(run)

    assert.match(stage(data, 'verify')?.detail ?? '', /skipped/)
    assert.deepEqual(data.commandsRun, [])
    assert.equal(fixture.pushAttempts().length, 1)
  })

  for (const [label, probeCommands, prepare] of [
    [
      'missing evidence',
      false,
      async (): Promise<void> => {
        // Nothing recorded.
      },
    ],
    [
      'stale evidence',
      true,
      async (fixture: VerificationCliFixture): Promise<void> => {
        const recorded = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
        assert.equal(recorded.status, 0, combined(recorded))
        // Move the branch after verification: the record now names an older commit.
        const worktree = fixture.worktreeFor('local-1')
        fixture.git(worktree, 'commit', '--allow-empty', '-q', '-m', 'after verification')
      },
    ],
  ] as const) {
    test(`required evidence with --skip-verify refuses before push (${label})`, { timeout: 180_000 }, async () => {
      const fixture = await make({
        ...PASSING_ROOT,
        probeCommands,
        requireCurrentVerification: true,
      })
      await prepare(fixture)

      const run = await fixture.runJson(['ship', 'local-1', '--skip-verify', '--json'])
      const data = shipData(run)

      assert.notEqual(run.status, 0)
      assert.equal(stage(data, 'refuse')?.ok, false)
      assert.equal(stage(data, 'push'), undefined)
      assert.deepEqual(fixture.pushAttempts(), [])
      assert.equal(data.commandsRun.length, 0, 'the refusal is before verification')
    })
  }

  test('required failed evidence with --probe refuses before active verification', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make({
      ...FAILING_API,
      requireCurrentVerification: true,
    })
    const recorded = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(recorded.status, 6, combined(recorded))

    const run = await fixture.runJson(['ship', 'local-1', '--probe', '--json'])
    const data = shipData(run)

    assert.notEqual(run.status, 0)
    assert.match(run.envelope.error?.message ?? '', /Verification for local-1 is failed, not current/)
    assert.equal(stage(data, 'refuse')?.ok, false)
    assert.equal(stage(data, 'verify'), undefined, 'the evidence gate runs before the active probe')
    assert.deepEqual(data.commandsRun, [])
    assert.deepEqual(fixture.pushAttempts(), [])
  })

  test('on, no flags, current required evidence: checks the pinned commit and runs the configured probe', {
    timeout: 180_000,
  }, async () => {
    const fixture = await make({
      ...PASSING_ROOT,
      probeCommands: true,
      requireCurrentVerification: true,
    })
    const recorded = await fixture.runJson(['crew', 'verify', '--key', 'local-1', '--record', '--json'])
    assert.equal(recorded.status, 0, combined(recorded))
    const commit = fixture.git(fixture.worktreeFor('local-1'), 'rev-parse', 'HEAD').trim()

    const run = await fixture.runJson(['ship', 'local-1', '--json'])
    const data = shipData(run)

    assert.equal(stage(data, 'refuse')?.ok, true)
    assert.equal(stage(data, 'verify')?.ok, true, 'the configured probe ran')
    assert.deepEqual(data.commandsRun, ['node pass.cjs'])
    assert.equal(fixture.pushAttempts().length, 1)
    assert.match(fixture.pushAttempts()[0] ?? '', new RegExp(`${commit}:refs/heads/`), 'the push pins evidence')
    assert.match(stage(data, 'push')?.detail ?? '', new RegExp(PUSH_SENTINEL))
  })
})
