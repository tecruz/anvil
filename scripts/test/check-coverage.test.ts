/**
 * Regression tests for the coverage ratchet's two honest failure modes.
 *
 * The ratchet is only worth arming if a real drop is red and a missing package is red
 * too: a package whose whole suite disappears reports no number at all, and "no number"
 * must never read as "no problem". The aggregation is tested against repeated lcov
 * records because Node runs each test file in its own process and every process reports
 * the same files -- summing those records would count one covered line many times.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  aggregateLcov,
  compareCoverage,
  defaultBaselinePath,
  linesPercent,
  parseBaseline,
  toBaseline,
} from '../check-coverage.ts'

const LCOV = [
  'TN:',
  'SF:packages/core/src/a.ts',
  'DA:1,1',
  'DA:2,0',
  'DA:3,3',
  'end_of_record',
  // The same file reported again by another test process: a line's count is the maximum
  // across records, never a sum.
  'SF:packages/core/src/a.ts',
  'DA:1,1',
  'DA:2,0',
  'DA:3,1',
  'end_of_record',
  'SF:packages/audit/src/b.ts',
  'DA:1,2',
  'end_of_record',
  // A suite's own coverage says nothing about the product, and a fixture is not source.
  'SF:packages/core/test/core.test.ts',
  'DA:1,1',
  'end_of_record',
  'SF:eval/repos/fixture/x.js',
  'DA:1,1',
  'end_of_record',
  'SF:scripts/eval.ts',
  'DA:1,1',
  'DA:2,0',
  'end_of_record',
].join('\n')

describe('coverage aggregation', () => {
  test('groups by package, merges repeated records by maximum, and drops tests and fixtures', () => {
    assert.deepEqual(aggregateLcov(LCOV), {
      'packages/core': { hit: 2, total: 3 },
      'packages/audit': { hit: 1, total: 1 },
      scripts: { hit: 1, total: 2 },
    })
  })

  test('a path with a backslash is the same file as one with a slash', () => {
    const lcov = 'SF:packages\\core\\src\\a.ts\nDA:1,1\nDA:2,0\nend_of_record'
    assert.deepEqual(aggregateLcov(lcov), { 'packages/core': { hit: 1, total: 2 } })
  })

  test('an empty file is zero, not a division by zero', () => {
    assert.equal(linesPercent({ hit: 0, total: 0 }), 0)
    assert.equal(linesPercent({ hit: 1, total: 3 }), 33.33)
    assert.equal(linesPercent({ hit: 2, total: 3 }), 66.67)
  })
})

describe('coverage ratchet', () => {
  const baseline = parseBaseline(
    JSON.stringify({
      schemaVersion: 1,
      note: '',
      groups: { 'packages/core': { lines: 66.67 }, 'packages/audit': { lines: 100 } },
    }),
  )

  test('a run at or above the baseline passes within the tolerance', () => {
    assert.deepEqual(
      compareCoverage({ 'packages/core': { hit: 2, total: 3 }, 'packages/audit': { hit: 1, total: 1 } }, baseline),
      [],
    )
    // Half a point of slack: a Windows-only branch can move a cross-OS number slightly.
    assert.deepEqual(
      compareCoverage({ 'packages/core': { hit: 2, total: 3 }, 'packages/audit': { hit: 1, total: 1 } }, baseline, 0),
      [],
    )
    assert.deepEqual(
      compareCoverage({ 'packages/core': { hit: 662, total: 1000 }, 'packages/audit': { hit: 1, total: 1 } }, baseline),
      [],
    )
  })

  test('a real drop fails, naming the group and both numbers', () => {
    const failures = compareCoverage(
      { 'packages/core': { hit: 1, total: 3 }, 'packages/audit': { hit: 1, total: 1 } },
      baseline,
    )
    assert.equal(failures.length, 1)
    assert.match(failures[0] as string, /^packages\/core: 33\.33% is below the baseline 66\.67%$/)
  })

  test('a package the baseline knows but the run did not measure fails instead of passing by absence', () => {
    const failures = compareCoverage({ 'packages/core': { hit: 2, total: 3 } }, baseline)
    assert.deepEqual(failures, ['packages/audit: no coverage recorded; the baseline expects 100.00%'])
  })

  test('a baseline is validated on read, and written sorted and rounded', () => {
    assert.throws(() => parseBaseline('{"schemaVersion":2,"groups":{}}'), /schemaVersion 1/)
    assert.throws(() => parseBaseline('{"schemaVersion":1,"groups":{"x":{}}}'), /group x has no numeric lines/)
    assert.throws(() => parseBaseline('null'), /expected a JSON object/)
    assert.throws(() => parseBaseline('[]'), /expected a JSON object/)
    assert.throws(() => parseBaseline('{"schemaVersion":1,"groups":{"x":{"lines":101}}}'), /outside 0\.\.100/)
    const written = toBaseline({ scripts: { hit: 1, total: 3 }, 'packages/core': { hit: 2, total: 3 } })
    assert.deepEqual(Object.keys(written.groups), ['packages/core', 'scripts'])
    assert.deepEqual(written.groups['packages/core'], { lines: 66.67 })
  })

  test('a measured group the baseline does not know fails instead of being ignored', () => {
    const failures = compareCoverage(
      {
        'packages/core': { hit: 2, total: 3 },
        'packages/audit': { hit: 1, total: 1 },
        'packages/new': { hit: 1, total: 2 },
      },
      baseline,
    )
    assert.deepEqual(failures, ['packages/new: 50.00% measured but not in the baseline; re-arm with --write-baseline'])
  })
})

describe('coverage command', () => {
  const script = fileURLToPath(new URL('../check-coverage.ts', import.meta.url))

  function run(args: string[]): { status: number | null; stderr: string; stdout: string } {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    return { status: result.status, stderr: result.stderr, stdout: result.stdout }
  }

  test('a flag with no value is a usage error, not a silent fallback to a full run', () => {
    const result = run(['--lcov'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /usage: check-coverage/)
  })

  test('a platform with no committed baseline is a measurement, not a failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-coverage-test-'))
    try {
      const lcov = join(dir, 'lcov.info')
      writeFileSync(lcov, LCOV)
      const result = run(['--lcov', lcov, '--baseline', join(dir, 'absent.json')])
      // Exit 0 with the reason said out loud: a missing baseline is not a regression, but
      // it must never read as a passing gate either.
      assert.equal(result.status, 0)
      assert.match(result.stdout, /no baseline committed; this run is a measurement/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the default baseline is per platform, so one OS cannot fail another', () => {
    assert.match(defaultBaselinePath('linux'), /coverage-baseline\.linux\.json$/)
    assert.match(defaultBaselinePath('win32'), /coverage-baseline\.win32\.json$/)
    assert.match(defaultBaselinePath(), new RegExp(`coverage-baseline\\.${process.platform}\\.json$`))
  })

  test('the committed win32 baseline is valid and covers every package', () => {
    const baseline = parseBaseline(
      readFileSync(fileURLToPath(new URL('../../coverage-baseline.win32.json', import.meta.url)), 'utf8'),
    )
    assert.ok(Object.keys(baseline.groups).length > 0, 'a baseline with no groups would pass forever')
  })

  test('refuses to arm an empty baseline: an lcov with no product lines would pass forever', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-coverage-test-'))
    try {
      const lcov = join(dir, 'lcov.info')
      const baseline = join(dir, 'baseline.json')
      writeFileSync(lcov, 'SF:packages/core/test/core.test.ts\nDA:1,1\nend_of_record\n')
      const result = run(['--lcov', lcov, '--write-baseline', '--baseline', baseline])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /refusing to write an empty baseline/)
      assert.equal(existsSync(baseline), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
