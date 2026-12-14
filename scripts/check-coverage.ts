/**
 * `check:coverage` -- a per-package line-coverage ratchet.
 *
 * The suite is the evidence this project runs on, and a suite can rot quietly: a test
 * deleted, a file emptied, a package's only test skipped. Counting tests does not catch
 * it, because a skipped test still counts as one. Coverage does: when a package's lines
 * stop being executed, its number falls.
 *
 * The ratchet compares one run against a committed baseline rather than a fixed
 * threshold. A fixed number is either so low it proves nothing or so high it is red for
 * months; the baseline is what this code actually achieves, and the rule is only that it
 * never gets worse. Like `eval:check`, a missing baseline passes and says so: the first
 * run is a measurement, not a regression.
 *
 * Usage:
 *   npm run check:coverage                  # measure and compare with the baseline
 *   npm run check:coverage -- --write-baseline   # re-arm after a deliberate change
 *   npm run check:coverage -- --lcov path/to/lcov.info  # compare an existing report
 *   npm run check:coverage -- --baseline other.json     # compare against another baseline
 *
 * The default baseline file is per platform (`coverage-baseline.<platform>.json`):
 * platform-only code, such as the Windows job-object shepherd, executes on one OS and is
 * unexecuted on the others, so one shared baseline would fail on platform branches rather
 * than on regressions. A platform with no committed baseline is a measurement, and says so.
 *
 * The report comes from Node's own lcov coverage reporter, so no dependency is added.
 * Node runs each test file in its own process and every process reports the same files;
 * a line's count is therefore the maximum across records, never a sum, or one line run
 * in ten processes would read as ten lines covered.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** The same test files `npm test` runs. */
const TEST_GLOBS = ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.ts']

export function defaultBaselinePath(platform: NodeJS.Platform = process.platform): string {
  return join(repoRoot, `coverage-baseline.${platform}.json`)
}

const BASELINE_PATH = defaultBaselinePath()

/**
 * A point of slack, in percentage points.
 *
 * The baseline is the floor; this is the allowance on top of it. Coverage is not perfectly
 * identical across runs of the same tree (a Node patch, a platform branch or a
 * timing-dependent path can move a line), and the baseline was measured in one environment,
 * so 0.5 is a starting allowance, not a confirmed bound: re-check it whenever the baseline
 * is re-armed. The baseline is keyed by platform, so this does not have to cover code that
 * cannot run on this OS at all.
 */
const DEFAULT_TOLERANCE = 0.5

export interface GroupCoverage {
  hit: number
  total: number
}

export interface CoverageBaseline {
  schemaVersion: 1
  note: string
  groups: Record<string, { lines: number }>
}

const round2 = (value: number): number => Math.round(value * 100) / 100

/** Line coverage as a percentage, rounded to two decimals. No lines read as zero. */
export function linesPercent(coverage: GroupCoverage): number {
  return coverage.total === 0 ? 0 : round2((coverage.hit / coverage.total) * 100)
}

/** A repo-relative path with forward slashes, from an lcov `SF:` entry. */
function repoRelative(sf: string, root: string): string {
  if (isAbsolute(sf)) return relative(root, sf).replace(/\\/g, '/')
  return sf.replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * The ratchet group a file belongs to: `packages/<dir>`, `scripts`, or nothing.
 *
 * Test files are excluded: a suite's own coverage says nothing about the product, and
 * including it would let a well-tested file mask an untested one. Fixtures, eval data and
 * documents fall outside both prefixes and are dropped for the same reason.
 */
function groupOf(rel: string): string | null {
  if (/(^|\/)test\//.test(rel) || rel.endsWith('.test.ts')) return null
  const workspace = /^packages\/([^/]+)\//.exec(rel)
  if (workspace !== null) return `packages/${workspace[1]}`
  if (rel.startsWith('scripts/')) return 'scripts'
  return null
}

/** Parse an lcov report into per-group line counts. */
export function aggregateLcov(lcov: string, root: string = repoRoot): Record<string, GroupCoverage> {
  // file -> line -> the highest count any process reported for it.
  const lines = new Map<string, Map<number, number>>()
  let file: string | null = null
  for (const raw of lcov.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('SF:')) {
      file = repoRelative(line.slice(3), root)
    } else if (line === 'end_of_record') {
      file = null
    } else if (file !== null && line.startsWith('DA:')) {
      const [number, count] = line.slice(3).split(',')
      const lineNumber = Number(number)
      const hits = Number(count)
      if (!Number.isInteger(lineNumber) || !Number.isFinite(hits)) continue
      const per = lines.get(file) ?? new Map<number, number>()
      per.set(lineNumber, Math.max(per.get(lineNumber) ?? 0, hits))
      lines.set(file, per)
    }
  }

  const groups: Record<string, GroupCoverage> = {}
  for (const [path, per] of lines) {
    const group = groupOf(path)
    if (group === null) continue
    const entry = groups[group] ?? { hit: 0, total: 0 }
    for (const hits of per.values()) {
      entry.total += 1
      if (hits > 0) entry.hit += 1
    }
    groups[group] = entry
  }
  return groups
}

/** Read and validate a baseline file. Throws with the field that is wrong, not a stack. */
export function parseBaseline(text: string): CoverageBaseline {
  const value = JSON.parse(text) as Partial<CoverageBaseline> | null
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('coverage baseline: expected a JSON object')
  }
  if (value.schemaVersion !== 1) throw new Error('coverage baseline: expected schemaVersion 1')
  if (typeof value.groups !== 'object' || value.groups === null || Array.isArray(value.groups)) {
    throw new Error('coverage baseline: expected a groups object')
  }
  for (const [group, entry] of Object.entries(value.groups)) {
    if (typeof entry?.lines !== 'number' || !Number.isFinite(entry.lines)) {
      throw new Error(`coverage baseline: group ${group} has no numeric lines value`)
    }
    if (entry.lines < 0 || entry.lines > 100) {
      throw new Error(`coverage baseline: group ${group} has lines ${entry.lines}, outside 0..100`)
    }
  }
  return value as CoverageBaseline
}

/**
 * Every way this run is worse than the baseline, as readable lines.
 *
 * A group the baseline knows about but this run did not measure is a failure, not a skip:
 * a package whose whole suite disappeared would otherwise pass by absence.
 */
export function compareCoverage(
  measured: Record<string, GroupCoverage>,
  baseline: CoverageBaseline,
  tolerance: number = DEFAULT_TOLERANCE,
): string[] {
  const failures: string[] = []
  for (const group of Object.keys(baseline.groups).sort()) {
    const expected = baseline.groups[group]?.lines
    const actual = measured[group]
    if (expected === undefined) continue
    if (actual === undefined) {
      failures.push(`${group}: no coverage recorded; the baseline expects ${expected.toFixed(2)}%`)
      continue
    }
    const percent = linesPercent(actual)
    if (percent + tolerance < expected) {
      failures.push(`${group}: ${percent.toFixed(2)}% is below the baseline ${expected.toFixed(2)}%`)
    }
  }
  // A group this run measured but the baseline does not know is new code the ratchet
  // would otherwise ignore forever. Arming the baseline is a deliberate, reviewed step.
  for (const group of Object.keys(measured).sort()) {
    if (baseline.groups[group] !== undefined) continue
    failures.push(
      `${group}: ${linesPercent(measured[group] as GroupCoverage).toFixed(2)}% measured but not in the baseline; re-arm with --write-baseline`,
    )
  }
  return failures
}

/** A baseline document from a measurement, with stable key order and no run-specific noise. */
export function toBaseline(measured: Record<string, GroupCoverage>): CoverageBaseline {
  const groups: Record<string, { lines: number }> = {}
  for (const group of Object.keys(measured).sort()) {
    groups[group] = { lines: linesPercent(measured[group] as GroupCoverage) }
  }
  return {
    schemaVersion: 1,
    note: 'Line coverage per package. Re-arm with: npm run check:coverage -- --write-baseline',
    groups,
  }
}

/** Run the suite once with the lcov reporter and return the report text. */
function measure(): { lcov: string } | { status: number } {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-coverage-'))
  try {
    const lcovPath = join(dir, 'lcov.info')
    const result = spawnSync(
      process.execPath,
      [
        // The same compile cache `npm test` uses; without it every spawned test process
        // re-parses the suite from cold.
        '--import',
        './scripts/test-env.mjs',
        '--test',
        '--experimental-test-coverage',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=lcov',
        `--test-reporter-destination=${lcovPath}`,
        ...TEST_GLOBS,
      ],
      { cwd: repoRoot, stdio: 'inherit', windowsHide: true },
    )
    if (result.status !== 0) return { status: result.status ?? 1 }
    if (!existsSync(lcovPath)) {
      console.error('coverage: the test run wrote no lcov report')
      return { status: 1 }
    }
    return { lcov: readFileSync(lcovPath, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The value after `flag`: undefined when absent, null when the flag has no value.
 *
 * A flag with no value must be an error, not a silent fallback to the default: `--lcov`
 * alone would otherwise measure the whole suite and `--baseline` alone would compare
 * against the committed baseline, and both look like they did what was asked.
 */
function optionValue(argv: string[], flag: string): string | undefined | null {
  const index = argv.indexOf(flag)
  if (index === -1) return undefined
  return argv[index + 1] ?? null
}

function main(): number {
  const argv = process.argv.slice(2)
  const writeBaseline = argv.includes('--write-baseline')
  const lcovPath = optionValue(argv, '--lcov')
  const baselineArg = optionValue(argv, '--baseline')
  if (lcovPath === null || baselineArg === null) {
    console.error('usage: check-coverage [--write-baseline] [--lcov <path>] [--baseline <path>]')
    return 1
  }
  const baselinePath = baselineArg === undefined ? BASELINE_PATH : resolve(baselineArg)

  let lcov: string
  if (lcovPath !== undefined) {
    const path = resolve(lcovPath)
    if (!existsSync(path)) {
      console.error(`coverage: no such lcov file: ${lcovPath}`)
      return 1
    }
    lcov = readFileSync(path, 'utf8')
  } else {
    const result = measure()
    if ('status' in result) return result.status
    lcov = result.lcov
  }

  const measured = aggregateLcov(lcov)

  if (writeBaseline) {
    // An empty baseline passes forever: every group would be "unknown" and no check would
    // ever run. Refuse rather than arm a ratchet that cannot fail.
    if (Object.keys(measured).length === 0) {
      console.error('coverage: nothing measured; refusing to write an empty baseline')
      return 1
    }
    writeFileSync(baselinePath, `${JSON.stringify(toBaseline(measured), null, 2)}\n`)
    for (const [group, coverage] of Object.entries(measured).sort()) {
      console.log(
        `  ${group.padEnd(24)} ${linesPercent(coverage).toFixed(2).padStart(6)}%  (${coverage.hit}/${coverage.total} lines)`,
      )
    }
    console.log(`coverage: wrote ${relative(repoRoot, baselinePath)}`)
    return 0
  }

  if (!existsSync(baselinePath)) {
    console.log(
      'coverage ratchet: no baseline committed; this run is a measurement. Arm it with `npm run check:coverage -- --write-baseline`.',
    )
    return 0
  }

  const baseline = parseBaseline(readFileSync(baselinePath, 'utf8'))
  const failures = compareCoverage(measured, baseline)
  for (const group of Object.keys(baseline.groups).sort()) {
    const expected = baseline.groups[group]?.lines ?? 0
    const actual = measured[group]
    const percent = actual === undefined ? 'missing' : `${linesPercent(actual).toFixed(2)}%`
    const mark = failures.some((failure) => failure.startsWith(`${group}:`)) ? 'FAIL' : 'ok  '
    console.log(`  ${mark} ${group.padEnd(24)} ${String(percent).padStart(8)}  baseline ${expected.toFixed(2)}%`)
  }
  if (failures.length > 0) {
    console.error(`\ncoverage ratchet failed:\n${failures.map((failure) => `  ${failure}`).join('\n')}`)
    console.error(
      '\nA real drop is a regression; an intended one is re-armed with `--write-baseline` and reviewed like any other file.',
    )
    return 1
  }
  console.log('coverage ratchet passed: no package fell below its baseline.')
  return 0
}

// Only run when executed directly; importing the pure functions must not start a suite.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main())
}
