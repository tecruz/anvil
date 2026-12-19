/**
 * Paired analysis for verified-patch study runs.
 *
 * The unit of inference is the task, not the agent run: repetitions of one task share the
 * same repository, so they are resampled together. Every verdict is scoped to one model;
 * groups are never pooled.
 */
import { readFileSync } from 'node:fs'

export type PairOutcome = 'both' | 'anvil-only' | 'plain-only' | 'neither' | 'excluded'

export interface ArmRecord {
  task: string
  arm: 'plain' | 'anvil'
  repetition: number
  grade: string
  outOfScope?: readonly string[]
  durationMs?: number | null
}

export interface Pair {
  task: string
  repetition: number
  outcome: PairOutcome
}

const SCORED = new Set(['success', 'task-failure'])

/** Pair each repetition's two arms. A run error or a missing arm excludes the pair. */
export function pairResults(results: readonly ArmRecord[]): Pair[] {
  const key = (task: string, repetition: number, arm: string): string => `${task}\u0000${repetition}\u0000${arm}`
  const index = new Map<string, ArmRecord>()
  for (const result of results) {
    const id = key(result.task, result.repetition, result.arm)
    if (index.has(id)) {
      throw new Error(`duplicate arm record for ${result.task} repetition ${result.repetition} (${result.arm})`)
    }
    index.set(id, result)
  }
  const repetitions = new Set(results.map((result) => `${result.task}\u0000${result.repetition}`))
  const pairs: Pair[] = []
  for (const entry of repetitions) {
    const [task = '', repetitionText = '0'] = entry.split('\u0000')
    const repetition = Number(repetitionText)
    const plain = index.get(key(task, repetition, 'plain'))
    const anvil = index.get(key(task, repetition, 'anvil'))
    let outcome: PairOutcome
    if (plain === undefined || anvil === undefined || !SCORED.has(plain.grade) || !SCORED.has(anvil.grade)) {
      outcome = 'excluded'
    } else {
      const plainOk = plain.grade === 'success'
      const anvilOk = anvil.grade === 'success'
      outcome = plainOk && anvilOk ? 'both' : anvilOk ? 'anvil-only' : plainOk ? 'plain-only' : 'neither'
    }
    pairs.push({ task, repetition, outcome })
  }
  return pairs.sort((a, b) => (a.task === b.task ? a.repetition - b.repetition : a.task < b.task ? -1 : 1))
}

/** Exact two-sided McNemar test: binomial over the discordant pairs at p = 0.5. */
export function mcnemarExact(anvilOnly: number, plainOnly: number): number {
  const n = anvilOnly + plainOnly
  if (n === 0) return 1
  const smallest = Math.min(anvilOnly, plainOnly)
  let tail = 0
  let choose = 1
  for (let k = 0; k <= smallest; k++) {
    if (k > 0) choose = (choose * (n - k + 1)) / k
    tail += choose * 0.5 ** n
  }
  return Math.min(1, 2 * tail)
}

/** Deterministic PRNG so a reported interval can be reproduced exactly. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface Interval {
  point: number
  lower: number
  upper: number
  usable: number
  tasks: number
}

/**
 * Paired success-rate difference (anvil - plain), positive meaning Anvil did better.
 * Tasks are resampled with replacement; all repetitions of a sampled task travel together.
 */
export function clusterBootstrap(pairs: readonly Pair[], seed = 1, iterations = 10_000): Interval {
  const usable = pairs.filter((pair) => pair.outcome !== 'excluded')
  const byTask = new Map<string, Pair[]>()
  for (const pair of usable) {
    const list = byTask.get(pair.task) ?? []
    list.push(pair)
    byTask.set(pair.task, list)
  }
  const tasks = [...byTask.keys()].sort()
  const difference = (sample: readonly Pair[]): number => {
    const anvil = sample.filter((pair) => pair.outcome === 'anvil-only').length
    const plain = sample.filter((pair) => pair.outcome === 'plain-only').length
    return sample.length === 0 ? 0 : (anvil - plain) / sample.length
  }
  const point = difference(usable)
  if (tasks.length === 0) return { point, lower: 0, upper: 0, usable: usable.length, tasks: 0 }
  const random = mulberry32(seed)
  const draws: number[] = []
  for (let i = 0; i < iterations; i++) {
    const sample: Pair[] = []
    for (let j = 0; j < tasks.length; j++) {
      const picked = tasks[Math.floor(random() * tasks.length)] ?? tasks[0] ?? ''
      sample.push(...(byTask.get(picked) ?? []))
    }
    draws.push(difference(sample))
  }
  draws.sort((a, b) => a - b)
  const at = (quantile: number): number => draws[Math.min(draws.length - 1, Math.floor(quantile * draws.length))] ?? 0
  return { point, lower: at(0.025), upper: at(0.975), usable: usable.length, tasks: tasks.length }
}

export type Verdict = 'supports-anvil' | 'regression' | 'inconclusive'

/** The minimum number of usable pairs a verdict may rest on. */
export const MIN_USABLE_PAIRS = 5
/** The minimum number of independent tasks: repetitions of one task are not new evidence. */
export const MIN_TASKS = 5

/** Exact two-sided binomial tail for `wins` out of `n` trials at p = 0.5. */
function binomialTwoSided(wins: number, n: number): number {
  if (n === 0) return 1
  const smallest = Math.min(wins, n - wins)
  let tail = 0
  let choose = 1
  for (let k = 0; k <= smallest; k++) {
    if (k > 0) choose = (choose * (n - k + 1)) / k
    tail += choose * 0.5 ** n
  }
  return Math.min(1, 2 * tail)
}

/**
 * Task-level exact sign test. Each task contributes one direction: more Anvil-only wins,
 * more plain-only wins, or a tie. Unlike McNemar over every repetition, repeating one task
 * cannot manufacture significance, because one task is one observation.
 */
export function taskSignP(perTask: ReadonlyArray<{ anvilOnly: number; plainOnly: number }>): number {
  let anvil = 0
  let plain = 0
  for (const task of perTask) {
    if (task.anvilOnly > task.plainOnly) anvil += 1
    else if (task.plainOnly > task.anvilOnly) plain += 1
  }
  return binomialTwoSided(anvil, anvil + plain)
}

/**
 * The predeclared rule: at least five usable pairs from at least five tasks, a task-level
 * sign-test p below 0.05, a 10-point effect, and a 95% interval excluding zero. The p-value
 * condition keeps a handful of one-sided wins from being read as a direction.
 */
export function verdict(interval: Interval, signP: number): Verdict {
  if (interval.usable < MIN_USABLE_PAIRS || interval.tasks < MIN_TASKS) return 'inconclusive'
  if (signP >= 0.05) return 'inconclusive'
  if (interval.point >= 0.1 && interval.lower > 0) return 'supports-anvil'
  if (interval.point <= -0.1 && interval.upper < 0) return 'regression'
  return 'inconclusive'
}

export interface ModelSummary {
  model: string
  pairs: number
  usable: number
  excluded: number
  both: number
  anvilOnly: number
  plainOnly: number
  neither: number
  anvilRate: number
  plainRate: number
  difference: Interval
  /** Descriptive McNemar p over all repetitions (repetitions are not independent). */
  mcnemarP: number
  /** The task-level exact sign test that the verdict uses. */
  taskSignP: number
  verdict: Verdict
  perTask: Array<{
    task: string
    both: number
    anvilOnly: number
    plainOnly: number
    neither: number
    excluded: number
  }>
  outOfScope: { plain: number; anvil: number }
  medianSuccessMs: { plain: number | null; anvil: number | null }
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? 0)
}

export function summarize(model: string, results: readonly ArmRecord[], seed = 1): ModelSummary {
  const pairs = pairResults(results)
  const usable = pairs.filter((pair) => pair.outcome !== 'excluded')
  const count = (outcome: PairOutcome): number => usable.filter((pair) => pair.outcome === outcome).length
  const anvilOnly = count('anvil-only')
  const plainOnly = count('plain-only')
  const both = count('both')
  const neither = count('neither')
  const tasks = [...new Set(pairs.map((pair) => pair.task))].sort()
  const durationOf = (arm: 'plain' | 'anvil'): number[] =>
    results
      .filter((result) => result.arm === arm && result.grade === 'success' && typeof result.durationMs === 'number')
      .map((result) => result.durationMs as number)
  const outOfScope = (arm: 'plain' | 'anvil'): number =>
    results.filter((result) => result.arm === arm).reduce((sum, result) => sum + (result.outOfScope?.length ?? 0), 0)
  const interval = clusterBootstrap(pairs, seed)
  const mcnemarP = mcnemarExact(anvilOnly, plainOnly)
  const perTask = tasks.map((task) => {
    const own = pairs.filter((pair) => pair.task === task)
    const tally = (outcome: PairOutcome): number => own.filter((pair) => pair.outcome === outcome).length
    return {
      task,
      both: tally('both'),
      anvilOnly: tally('anvil-only'),
      plainOnly: tally('plain-only'),
      neither: tally('neither'),
      excluded: tally('excluded'),
    }
  })
  const signP = taskSignP(perTask)
  return {
    model,
    pairs: pairs.length,
    usable: usable.length,
    excluded: pairs.length - usable.length,
    both,
    anvilOnly,
    plainOnly,
    neither,
    anvilRate: usable.length === 0 ? 0 : (both + anvilOnly) / usable.length,
    plainRate: usable.length === 0 ? 0 : (both + plainOnly) / usable.length,
    difference: interval,
    mcnemarP,
    taskSignP: signP,
    verdict: verdict(interval, signP),
    perTask,
    outOfScope: { plain: outOfScope('plain'), anvil: outOfScope('anvil') },
    medianSuccessMs: { plain: median(durationOf('plain')), anvil: median(durationOf('anvil')) },
  }
}

export function formatSummary(summary: ModelSummary): string {
  const percent = (value: number): string => `${(value * 100).toFixed(1)}%`
  const lines = [
    `model ${summary.model}`,
    `  pairs          ${summary.pairs} (${summary.usable} usable, ${summary.excluded} excluded)`,
    `  success        anvil ${percent(summary.anvilRate)}, plain ${percent(summary.plainRate)}`,
    `  paired diff    ${percent(summary.difference.point)} [95% CI ${percent(summary.difference.lower)}, ${percent(summary.difference.upper)}]`,
    `  discordant     anvil-only ${summary.anvilOnly}, plain-only ${summary.plainOnly} (McNemar p=${summary.mcnemarP.toFixed(4)}, descriptive)`,
    `  task sign      p=${summary.taskSignP.toFixed(4)}`,
    `  verdict        ${summary.verdict}`,
    ...(summary.anvilOnly + summary.plainOnly === 0 && summary.usable > 0
      ? [
          `  note           no discordant pairs: the interval is degenerate and this group is uninformative about direction`,
        ]
      : []),
    `  out-of-scope   plain ${summary.outOfScope.plain} file(s), anvil ${summary.outOfScope.anvil} file(s)`,
    `  median time    plain ${summary.medianSuccessMs.plain ?? 'unknown'}ms, anvil ${summary.medianSuccessMs.anvil ?? 'unknown'}ms`,
    '  per task',
    ...summary.perTask.map(
      (task) =>
        `    ${task.task.padEnd(24)} both ${task.both} anvil ${task.anvilOnly} plain ${task.plainOnly} neither ${task.neither} excluded ${task.excluded}`,
    ),
  ]
  return lines.join('\n')
}

function main(args: readonly string[]): number {
  const paths = args.filter((arg) => !arg.startsWith('--'))
  const json = args.includes('--json')
  if (paths.length === 0) {
    console.error('usage: node scripts/verified-patch-analyze.ts <run.json> [more run.json ...] [--json]')
    return 2
  }
  const summaries = paths.map((path) => {
    const run = JSON.parse(readFileSync(path, 'utf8')) as { model?: string; results?: ArmRecord[] }
    return summarize(run.model ?? path, run.results ?? [])
  })
  console.log(json ? JSON.stringify(summaries, null, 2) : summaries.map(formatSummary).join('\n\n'))
  return 0
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replaceAll('\\', '/'))) {
  process.exitCode = main(process.argv.slice(2))
}
