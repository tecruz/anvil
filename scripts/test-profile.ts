/**
 * `npm run test:profile` -- attribute suite time to the file that spent it.
 *
 * The spec reporter prints durations next to test names, so "what makes the suite slow?"
 * had no direct answer: the top entries are scenario names, not files. Node's junit
 * reporter emits one `<testcase>` per test with its time and class name (the test file),
 * so this runs the suite through it once and aggregates by file.
 *
 * Usage:
 *   npm run test:profile                 # the same globs `npm test` runs
 *   npm run test:profile -- <glob...>     # a subset, for a quick check
 *
 * It is a measurement, not a gate: it exits with the suite's status and prints the
 * ranking. Duration budgets can be set from its output once they are justified, and the
 * single-machine caveat from docs/evidence/2026-12-12-test-duration-profile.md applies.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_GLOBS = ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.ts']

/** One timed test, as the junit report describes it. */
export interface TimedTest {
  file: string
  ms: number
}

/**
 * Parse the `<testcase>` elements of a junit report.
 *
 * Entries with no time or no file are dropped: a suite-level case carries neither, and
 * counting it would attribute its time to a file that never ran it.
 */
export function parseJunit(xml: string): TimedTest[] {
  const tests: TimedTest[] = []
  for (const match of xml.matchAll(/<testcase\b([^>]*)>/g)) {
    const attrs = match[1] ?? ''
    const time = /time="([\d.]+)"/.exec(attrs)?.[1]
    const file = /file="([^"]+)"/.exec(attrs)?.[1] ?? /classname="([^"]+)"/.exec(attrs)?.[1]
    if (time === undefined || file === undefined) continue
    tests.push({ file, ms: Math.round(Number.parseFloat(time) * 1000) })
  }
  return tests
}

/** Sum the tests of each file and rank the files, slowest first. */
export function totalByFile(tests: TimedTest[]): Array<{ file: string; ms: number }> {
  const totals = new Map<string, number>()
  for (const { file, ms } of tests) totals.set(file, (totals.get(file) ?? 0) + ms)
  return [...totals.entries()]
    .map(([file, ms]) => ({ file, ms }))
    .sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file))
}

function main(globs: string[]): number {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-profile-'))
  const report = join(dir, 'junit.xml')
  try {
    const result = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=junit', `--test-reporter-destination=${report}`, ...globs],
      { cwd: resolve(import.meta.dirname, '..'), stdio: 'inherit', windowsHide: true },
    )
    const rows = totalByFile(parseJunit(readFileSync(report, 'utf8')))
    const total = rows.reduce((sum, row) => sum + row.ms, 0)
    process.stdout.write(`\nper-file duration: top 20 of ${rows.length}, ${(total / 1000).toFixed(1)}s total\n`)
    for (const row of rows.slice(0, 20)) {
      process.stdout.write(`${String(row.ms).padStart(9)} ms  ${row.file}\n`)
    }
    return result.status ?? 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_GLOBS)
}
