import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parseJunit, type TimedTest, totalByFile } from '../test-profile.ts'

describe('parsing a junit report', () => {
  const XML = [
    '<?xml version="1.0"?>',
    '<testsuites>',
    '  <testsuite name="a.test.ts">',
    '    <testcase name="one" classname="packages/a/test/a.test.ts" time="1.5"></testcase>',
    '    <testcase name="two" classname="packages/a/test/a.test.ts" time="0.25"></testcase>',
    '  </testsuite>',
    '  <testsuite name="b.test.ts">',
    '    <testcase name="three" file="packages/b/test/b.test.ts" time="2"></testcase>',
    '    <testcase name="suite summary" time="4"></testcase>',
    '  </testsuite>',
    '</testsuites>',
  ].join('\n')

  test('reads the time and the file, preferring an explicit file attribute', () => {
    const tests = parseJunit(XML)
    assert.deepEqual(tests, [
      { file: 'packages/a/test/a.test.ts', ms: 1500 },
      { file: 'packages/a/test/a.test.ts', ms: 250 },
      { file: 'packages/b/test/b.test.ts', ms: 2000 },
    ])
    // The suite-level case has no file and no classname; its time belongs to no file.
  })

  test('an entry without a time is dropped rather than counted as zero', () => {
    assert.deepEqual(parseJunit('<testcase name="x" classname="a.test.ts"></testcase>'), [])
  })

  test('a malformed report is an empty measurement, not a crash', () => {
    assert.deepEqual(parseJunit('not xml at all'), [])
  })
})

describe('ranking files by duration', () => {
  test('sums the tests of each file and sorts slowest first', () => {
    const tests: TimedTest[] = [
      { file: 'a', ms: 10 },
      { file: 'b', ms: 30 },
      { file: 'a', ms: 15 },
    ]
    assert.deepEqual(totalByFile(tests), [
      { file: 'b', ms: 30 },
      { file: 'a', ms: 25 },
    ])
  })

  test('ties are ordered by file name, so the output is stable', () => {
    assert.deepEqual(
      totalByFile([
        { file: 'z', ms: 5 },
        { file: 'a', ms: 5 },
      ]).map((row) => row.file),
      ['a', 'z'],
    )
  })

  test('no tests is an empty ranking, not an error', () => {
    assert.deepEqual(totalByFile([]), [])
  })
})
