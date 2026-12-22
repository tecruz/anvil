/**
 * The audit engine: run every rule, score the result, produce the ReadinessReport.
 *
 * Scoring is severity-weighted rather than a raw pass count, because a repo can pass
 * thirty cosmetic rules and still be unusable by an agent. A missing `AGENTS_COMMANDS`
 * (a blocker) has to outweigh a missing LICENSE (info).
 *
 * A rule that throws is reported as a degraded finding rather than aborting the audit. A
 * report with one broken rule and forty working ones is far more useful than none.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createProfileReadBoundary,
  type ProfileReadBoundary,
  type ProjectProfile,
  profileWarnings,
} from '@anvil/profile'
import { RULES, type Rule, type RuleContext } from './rules.ts'
import {
  type Finding,
  gradeFor,
  LAYER_TITLES,
  LAYERS,
  type Layer,
  type LayerScore,
  type PlaybookMatchInfo,
  type ReadinessReport,
  SEVERITY_WEIGHT,
  STATUS_CREDIT,
  type Status,
} from './types.ts'

export interface AuditOptions {
  /** Evaluate only these rules. */
  only?: readonly string[]
  /** Skip these rules. */
  skip?: readonly string[]
  /** Only evaluate rules in these layers. */
  layers?: readonly Layer[]
  /** Pre-read instruction text; the engine reads from disk when omitted. */
  instructionsText?: string
  /**
   * Playbooks matched to this profile. Omitted means matching was not run, which makes
   * the PLAYBOOK rule `na` rather than asserting that no guidance exists.
   */
  playbookMatches?: readonly PlaybookMatchInfo[]
  /**
   * Office-only read boundary: record failed in-scope reads as degraded reasons instead of
   * silently treating unreadable content as absent. Ordinary CLI runs leave this off.
   */
  portfolioRead?: boolean
  /**
   * The boundary the profile walk already used. Pass it so audit reads obey the same
   * containment (no outside links, directory links or nested checkouts) and feed one
   * failure list. When absent but `portfolioRead` is true, a fresh boundary is created.
   */
  boundary?: ProfileReadBoundary
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : 'UNKNOWN'
}

export function buildRuleContext(profile: ProjectProfile, options: AuditOptions = {}): RuleContext {
  const root = profile.root
  const readFailures: string[] = []
  const record = (path: string, error: unknown): void => {
    if (isMissing(error)) return
    readFailures.push(`could not read '${path}' (${errorCode(error)})`)
  }
  const boundary = options.boundary ?? (options.portfolioRead === true ? createProfileReadBoundary(root) : undefined)
  const readFailureStart = boundary?.failures.length ?? 0

  // Every repository read goes through the shared boundary when one is present. That is
  // what stops a symlink or a nested checkout from supplying audit evidence; unreadable
  // in-scope reads are recorded by the boundary and surfaced as degraded reasons later.
  const readRelative = (rel: string): string | null => {
    if (boundary !== undefined) return boundary.readText(join(root, ...rel.split('/'))).text
    try {
      return readFileSync(join(root, ...rel.split('/')), 'utf8')
    } catch (err) {
      if (options.portfolioRead === true) record(rel, err)
      return null
    }
  }

  const instructionText =
    options.instructionsText ?? profile.instructions.map((i) => readRelative(i.path) ?? '').join('\n')

  // CI workflow bodies are read here rather than stored in the profile: one rule needs
  // them and the plugin does not want every workflow in its JSON payload. A failed read is
  // kept as `null`, not substituted with `''`: an unreadable workflow is unknown execution
  // evidence, and CI_PARITY must not read it as "this workflow runs nothing".
  const ciWorkflows = new Map<string, string | null>()
  for (const path of profile.tooling.ci) {
    ciWorkflows.set(path, readRelative(path))
  }

  // The CODEOWNERS body, for the same reason as the workflows above: one rule needs the
  // *contents* -- whether the handles are real or scaffolding -- and the profile should not
  // carry the file to answer it.
  const repositoryBody = (path: string | null): string | null => (path === null ? null : readRelative(path))
  const codeowners = repositoryBody(profile.docs.codeowners)

  const hasCode = profile.languages.some((l) => l.primary && l.files > 0)
  const hasTests = profile.files.some(
    (f) =>
      /(^|\/)(tests?|__tests__|spec)\//i.test(f) ||
      /(_test\.|\.test\.|\.spec\.|Test\.java$|Tests\.cs$|_spec\.rb$)/.test(f) ||
      /(^|\/)test_[^/]+\.py$/.test(f),
  )

  return {
    profile,
    hasCode,
    hasTests,
    instructionsText: instructionText,
    ciWorkflows,
    codeowners,
    security: repositoryBody(profile.docs.security),
    npmScripts: readNpmScripts(readRelative),
    playbookMatches: options.playbookMatches ?? null,
    ...(boundary === undefined
      ? {}
      : {
          boundary,
          readFailureStart,
          readFailures,
          recordReadFailure: (path: string, error: unknown) => record(path, error),
        }),
  }
}

/**
 * The root package.json's `scripts` block, or `{}`.
 *
 * Only CI_PARITY uses it, and only to expand a composite script: a workflow step that runs
 * `npm run check` runs whatever `check` runs, and a rule that reports "CI does not appear
 * to run lint" for that is wrong in the most misleading way available -- it names a
 * specific gap that does not exist, which teaches the reader to discount the report.
 */
function readNpmScripts(readRelative: (path: string) => string | null): Record<string, string> {
  const text = readRelative('package.json')
  if (text === null) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const scripts = (parsed as { scripts?: unknown }).scripts
    if (typeof scripts !== 'object' || scripts === null) return {}
    const out: Record<string, string> = {}
    for (const [name, body] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof body === 'string') out[name] = body
    }
    return out
  } catch {
    return {}
  }
}

export function audit(profile: ProjectProfile, options: AuditOptions = {}): ReadinessReport {
  const ctx = buildRuleContext(profile, options)
  const degraded: Array<{ reason: string }> = [
    ...profileWarnings(profile).map((reason) => ({ reason })),
    ...(ctx.readFailures ?? []).map((reason) => ({ reason })),
  ]

  let rules: readonly Rule[] = RULES
  if (options.layers !== undefined) {
    const wanted = new Set(options.layers)
    rules = rules.filter((r) => wanted.has(r.layer))
  }
  if (options.only !== undefined) {
    const wanted = new Set(options.only)
    rules = rules.filter((r) => wanted.has(r.id))
  }
  if (options.skip !== undefined) {
    const unwanted = new Set(options.skip)
    rules = rules.filter((r) => !unwanted.has(r.id))
  }

  const findings: Finding[] = []
  const notApplicable: string[] = []

  for (const rule of rules) {
    try {
      const outcome = rule.evaluate(ctx)
      const status: Status = outcome.status
      if (status === 'na') {
        notApplicable.push(rule.id)
        findings.push({
          id: rule.id,
          layer: rule.layer,
          status: 'na',
          severity: rule.severity,
          title: rule.title,
          detail: outcome.detail,
          evidence: outcome.evidence ?? [],
          fix: null,
        })
        continue
      }
      findings.push({
        id: rule.id,
        layer: rule.layer,
        status,
        severity: rule.severity,
        title: rule.title,
        detail: outcome.detail,
        evidence: outcome.evidence ?? [],
        fix: outcome.fix ?? null,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      degraded.push({ reason: `rule ${rule.id} threw: ${message}` })
      findings.push({
        id: rule.id,
        layer: rule.layer,
        status: 'warn',
        severity: 'info',
        title: rule.title,
        detail: `Rule could not be evaluated: ${message}`,
        evidence: [],
        fix: null,
      })
    }
  }

  // Rule reads happen after the array snapshot above. Merge later failures (and the
  // boundary's own list) once, so an unreadable in-scope file is never silently treated
  // as an absent one and a shared profile/audit boundary cannot double-count.
  const addDegraded = (reason: string): void => {
    if (!degraded.some((entry) => entry.reason === reason)) degraded.push({ reason })
  }
  for (const reason of ctx.readFailures ?? []) addDegraded(reason)
  if (ctx.boundary !== undefined) {
    for (const failure of ctx.boundary.failures.slice(ctx.readFailureStart ?? 0)) {
      addDegraded(`could not read '${failure.path}' (${failure.code})`)
    }
  }

  return {
    schemaVersion: 1,
    score: computeScore(findings),
    grade: gradeFor(computeScore(findings)),
    layers: computeLayerScores(findings),
    findings,
    notApplicable,
    degraded,
  }
}

/**
 * Weighted score.
 *
 * Credit is earned per rule and weighted by the rule's severity, so a repo cannot buy a
 * good score with trivial passes. A blocker is worth 12 points of penalty -- roughly two
 * `high` findings -- because a repo where the agent cannot verify its own work is not
 * usable regardless of how tidy the rest is.
 */
export function computeScore(findings: readonly Finding[]): number {
  let earned = 0
  let possible = 0
  for (const finding of findings) {
    if (finding.status === 'na') continue
    const weight = SEVERITY_WEIGHT[finding.severity]
    if (weight === 0) continue
    possible += weight
    earned += weight * STATUS_CREDIT[finding.status]
  }
  if (possible === 0) return 100
  return Math.round((earned / possible) * 100)
}

export function computeLayerScores(findings: readonly Finding[]): LayerScore[] {
  return LAYERS.map((layer) => {
    const layerFindings = findings.filter((f) => f.layer === layer)
    let earned = 0
    let possible = 0
    let passing = 0
    let failing = 0
    let applicable = 0
    for (const f of layerFindings) {
      if (f.status === 'na') continue
      applicable++
      if (f.status === 'fail') failing++
      else passing++
      const weight = SEVERITY_WEIGHT[f.severity]
      if (weight === 0) continue
      possible += weight
      earned += weight * STATUS_CREDIT[f.status]
    }
    return {
      layer,
      score: possible === 0 ? 100 : Math.round((earned / possible) * 100),
      total: layerFindings.length,
      passing,
      failing,
      applicable,
    }
  })
}

export { LAYER_TITLES, LAYERS }
