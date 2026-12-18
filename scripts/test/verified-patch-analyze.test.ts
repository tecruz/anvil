/**
 * Offline controls for the paired study analysis. Synthetic records only.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  type ArmRecord,
  clusterBootstrap,
  mcnemarExact,
  pairResults,
  summarize,
  verdict,
} from '../verified-patch-analyze.ts'

function record(task: string, arm: 'plain' | 'anvil', repetition: number, grade: string): ArmRecord {
  return { task, arm, repetition, grade }
}

test('pairs are classified per task and repetition, and run errors exclude the pair', () => {
  const pairs = pairResults([
    record('a', 'plain', 0, 'success'),
    record('a', 'anvil', 0, 'success'),
    record('a', 'plain', 1, 'task-failure'),
    record('a', 'anvil', 1, 'success'),
    record('b', 'plain', 0, 'task-failure'),
    record('b', 'anvil', 0, 'task-failure'),
    record('b', 'plain', 1, 'run-error'),
    record('b', 'anvil', 1, 'success'),
  ])
  assert.deepEqual(
    pairs.map((pair) => `${pair.task}${pair.repetition}:${pair.outcome}`),
    ['a0:both', 'a1:anvil-only', 'b0:neither', 'b1:excluded'],
  )
})

test('the exact McNemar test matches the binomial tail', () => {
  assert.equal(mcnemarExact(0, 0), 1)
  assert.ok(Math.abs(mcnemarExact(5, 0) - 0.0625) < 1e-12)
  assert.equal(mcnemarExact(3, 3), 1)
  assert.ok(Math.abs(mcnemarExact(4, 1) - (2 * (1 + 5)) / 32) < 1e-12)
})

test('the task-clustered bootstrap is deterministic and reports the paired difference', () => {
  const pairs = pairResults(
    ['a', 'b', 'c'].flatMap((task) => [
      record(task, 'plain', 0, 'task-failure'),
      record(task, 'anvil', 0, 'success'),
      record(task, 'plain', 1, 'success'),
      record(task, 'anvil', 1, 'success'),
    ]),
  )
  const first = clusterBootstrap(pairs, 7, 2000)
  const second = clusterBootstrap(pairs, 7, 2000)
  assert.deepEqual(first, second)
  assert.equal(first.point, 0.5)
  assert.equal(first.tasks, 3)
  assert.equal(first.usable, 6)
  assert.ok(first.lower <= first.point && first.point <= first.upper)
})

test('the verdict requires a ten-point effect and an interval excluding zero', () => {
  const interval = { point: 0.2, lower: 0.01, upper: 0.4, usable: 10, tasks: 5 }
  assert.equal(verdict(interval), 'supports-anvil')
  assert.equal(verdict({ ...interval, point: -0.2, lower: -0.4, upper: -0.01 }), 'regression')
  assert.equal(verdict({ ...interval, lower: -0.01 }), 'inconclusive')
  assert.equal(verdict({ ...interval, point: 0.05 }), 'inconclusive')
  assert.equal(verdict({ ...interval, usable: 4 }), 'inconclusive')
})

test('one usable pair is insufficient evidence whatever the point estimate', () => {
  const summary = summarize('model/x', [record('a', 'plain', 0, 'task-failure'), record('a', 'anvil', 0, 'success')])
  assert.equal(summary.usable, 1)
  assert.equal(summary.difference.point, 1)
  assert.equal(summary.verdict, 'inconclusive')
})

test('duplicate arm records are refused instead of silently overwriting', () => {
  assert.throws(
    () => pairResults([record('a', 'plain', 0, 'success'), record('a', 'plain', 0, 'success')]),
    /duplicate arm record/,
  )
})

test('the summary keeps model groups separate and reports secondary metrics', () => {
  const summary = summarize(
    'model/x',
    [
      { ...record('a', 'plain', 0, 'success'), durationMs: 100, outOfScope: [] },
      { ...record('a', 'anvil', 0, 'success'), durationMs: 300, outOfScope: [] },
      { ...record('b', 'plain', 0, 'success'), durationMs: 200, outOfScope: ['scratch.txt'] },
      { ...record('b', 'anvil', 0, 'task-failure'), durationMs: 400, outOfScope: [] },
    ],
    3,
  )
  assert.equal(summary.model, 'model/x')
  assert.equal(summary.usable, 2)
  assert.equal(summary.both, 1)
  assert.equal(summary.anvilOnly, 0)
  assert.equal(summary.plainOnly, 1)
  assert.equal(summary.outOfScope.plain, 1)
  assert.equal(summary.medianSuccessMs.plain, 150)
  assert.equal(summary.medianSuccessMs.anvil, 300)
})
