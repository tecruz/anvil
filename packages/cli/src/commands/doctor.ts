/**
 * `anvil profile` and `anvil doctor`.
 *
 * Two commands, two audiences. `profile` emits the detected facts that M2b's brief
 * builder and the opencode plugin consume. `doctor` runs the rules over those facts and
 * renders the thing a human actually reads.
 *
 * Neither runs a build, so both are safe on a repository you cannot modify.
 */

import { resolve } from 'node:path'
import {
  audit,
  LAYER_QUESTIONS,
  LAYER_TITLES,
  LAYERS,
  type Layer,
  type ReadinessReport,
  type Severity,
} from '@anvil/audit'
import { AnvilError, ErrorCode, parseCliArgs, renderTable, type Style } from '@anvil/core'
import { discoverRepo } from '@anvil/git'
import { loadPlaybooks, matchPlaybooks } from '@anvil/playbooks'
import {
  type BuildProfileResult,
  buildProfile,
  type CommandEntry,
  detectTrackerCandidates,
  type ProfileReadBoundary,
  type ProjectProfile,
  profileWarnings,
  type TrackerDetection,
  type VcsHost,
} from '@anvil/profile'
import { isPortfolioReadMode } from '../office/environment.ts'
import { createPortfolioGuidancePolicy } from '../office/read-boundary.ts'
import { toPlaybookMatchInfo } from './matches.ts'
import type { Command, CommandContext } from './types.ts'

function detectHost(remote: string): VcsHost {
  if (/github\.com|github\./i.test(remote)) return 'github'
  if (/gitlab/i.test(remote)) return 'gitlab'
  if (/bitbucket/i.test(remote)) return 'bitbucket'
  if (/dev\.azure\.com|visualstudio\.com/i.test(remote)) return 'azure'
  return null
}

/**
 * Build a profile for a directory.
 *
 * An explicit `--profile <dir>` is analysed *as given*. It is deliberately not hoisted to
 * the enclosing git repository root: a directory nested inside a repo is a normal thing to
 * point this at, and silently auditing the parent instead would report the wrong project
 * with total confidence. The enclosing repo is consulted only for provenance (host,
 * remote, default branch).
 */
async function loadProfileResult(
  ctx: CommandContext,
  target: string | undefined,
  maxFiles?: number,
  portfolioRead = false,
): Promise<BuildProfileResult> {
  const dir = target ?? ctx.repoRoot
  if (dir === undefined || dir === null) {
    throw new AnvilError(ErrorCode.NotAGitRepo, 'Not inside a git repository', {
      hint: 'Run anvil from inside a repository, or pass --profile <dir>.',
    })
  }

  const root = resolve(dir)
  const info = target === undefined ? ctx.repo : await discoverRepo(root)

  return buildProfile(
    root,
    {
      root,
      host: info?.remote == null ? null : detectHost(info.remote),
      remote: info?.remote ?? null,
      defaultBranch: info?.defaultBranch ?? null,
    },
    {
      ...(maxFiles === undefined ? {} : { maxFiles }),
      ...(portfolioRead ? { portfolioRead: true } : {}),
    },
  )
}

export async function loadProfile(
  ctx: CommandContext,
  target: string | undefined,
  maxFiles?: number,
  portfolioRead = false,
): Promise<ProjectProfile> {
  return (await loadProfileResult(ctx, target, maxFiles, portfolioRead)).profile
}

export function parseMaxFiles(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1) {
    throw new AnvilError(ErrorCode.Usage, `Invalid --max-files: ${String(value)}`, {
      hint: 'Expected a positive integer.',
    })
  }
  return Number(value)
}

// ---------------------------------------------------------------------------
// anvil profile
// ---------------------------------------------------------------------------

export const profileCommand: Command = {
  name: 'profile',
  summary: 'Detect the stack and emit a ProjectProfile.',
  usage: 'anvil profile [--json] [--profile <dir>] [--max-files <n>] [--no-files]',
  details: [
    'Reads files; never runs a build.',
    '',
    'Every command is labeled documented, detected or inferred. Only a documented',
    'command has been written down by a human, and `ship` will not execute an inferred',
    'one without --probe.',
    '',
    '--max-files <n>  cap the walk; a truncated profile is reported as incomplete',
  ].join('\n'),
  flags: {
    json: { type: 'boolean', short: 'j' },
    help: { type: 'boolean', short: 'h' },
    profile: { type: 'string' },
    'max-files': { type: 'string' },
    'no-files': { type: 'boolean' },
  },

  async run(ctx, rawArgs) {
    const args = parseCliArgs(rawArgs, profileCommand.flags)
    const target = typeof args.values.profile === 'string' ? args.values.profile : undefined
    const maxFiles = parseMaxFiles(args.values['max-files'])
    const profile = await loadProfile(ctx, target, maxFiles)
    const omitFiles = args.values['no-files'] === true

    // The file list dominates the payload, so `--no-files` replaces it with a count
    // rather than leaving the consumer to guess whether an empty array means "empty repo"
    // or "files omitted".
    const data = omitFiles ? { ...profile, files: undefined, fileCount: profile.files.length } : profile

    ctx.out(data, () => renderProfile(ctx, profile))
  },
}

/** A stack summary grouped by the directory that produced its evidence. */
export interface StackLocation {
  dir: string
  stacks: string[]
  evidence: string
}

/**
 * Group the *existing* stacks by the directory of their first evidence file. This is a
 * presentation of `ProjectProfile.stacks`, not a new detector or a second source of truth:
 * the `stacks` array, playbook matching and `--json` output are untouched.
 */
export function stackLocations(profile: ProjectProfile): StackLocation[] {
  const groups = new Map<string, { stacks: Set<string>; evidence: string | null }>()
  const locationOf = (evidence: string): string => {
    const normalized = evidence.replace(/\\/g, '/')
    const slash = normalized.lastIndexOf('/')
    return slash === -1 ? '.' : normalized.slice(0, slash)
  }
  for (const stack of profile.stacks) {
    // addStack merges by id, so one stack can be supported by evidence in several
    // directories. A shared stack belongs in every location that proves it.
    const evidencePaths = stack.evidence.length > 0 ? stack.evidence : [undefined]
    for (const evidence of evidencePaths) {
      const dir = evidence === undefined ? '.' : locationOf(evidence)
      const group = groups.get(dir) ?? { stacks: new Set<string>(), evidence: null }
      group.stacks.add(stack.id)
      if (group.evidence === null && evidence !== undefined) group.evidence = evidence
      groups.set(dir, group)
    }
  }
  return [...groups.entries()]
    .map(([dir, group]) => ({ dir, stacks: [...group.stacks].sort(), evidence: group.evidence ?? 'unknown' }))
    .sort((a, b) => a.dir.localeCompare(b.dir))
}

function renderProfile(ctx: CommandContext, p: ProjectProfile): string {
  const s = ctx.style
  const out: string[] = []

  out.push(`${s.bold('root')}       ${p.root}`)
  out.push(
    `${s.bold('vcs')}        ${p.vcs.host ?? s.dim('unknown')}${p.vcs.remote === null ? '' : ` ${s.dim(p.vcs.remote)}`}`,
  )
  out.push(`${s.bold('default')}    ${p.vcs.defaultBranch ?? s.dim('(unknown)')}`)

  out.push('')
  out.push(s.bold('Languages'))
  out.push(
    p.languages.length === 0
      ? s.dim('  (none detected)')
      : p.languages
          .map((l) => `  ${l.primary ? s.green('*') : ' '} ${l.id.padEnd(12)} ${String(l.files)} files`)
          .join('\n'),
  )

  out.push('')
  out.push(s.bold('Stack'))
  out.push(
    p.stacks.length === 0
      ? s.dim('  (none detected)')
      : p.stacks
          .map((st) => `  ${st.id.padEnd(14)} ${(st.version ?? '').padEnd(10)} ${s.dim(st.evidence[0] ?? '')}`)
          .join('\n'),
  )

  if (p.monorepo !== null) {
    out.push('')
    out.push(s.bold('Monorepo'))
    out.push(`  tool     ${p.monorepo.tool} ${s.dim(p.monorepo.evidence)}`)
    out.push(`  members  ${p.monorepo.members.length === 0 ? s.dim('(none resolved)') : p.monorepo.members.join(', ')}`)
  }

  if (p.modules.length > 0) {
    out.push('')
    out.push(s.bold('Modules'))
    const unanalysed = new Set((p.diagnostics.unanalysedDeps ?? []).map((m) => m.id))
    out.push(
      renderTable(
        ['id', 'path', 'depends on'],
        p.modules.map((m) => [
          m.id,
          m.path,
          unanalysed.has(m.id)
            ? s.dim('unknown (not analysed)')
            : m.deps.length === 0
              ? s.dim('none detected')
              : m.deps.join(', '),
        ]),
        s,
      ),
    )
  }

  const kinds = Object.keys(p.commands).sort()
  if (kinds.length > 0) {
    out.push('')
    out.push(s.bold('Commands'))
    for (const kind of kinds) {
      for (const [index, entry] of (p.commands[kind as keyof typeof p.commands] ?? []).entries()) {
        const tag =
          entry.source === 'documented'
            ? s.green('documented')
            : entry.source === 'detected'
              ? s.cyan('detected')
              : s.yellow('inferred')
        // A polyglot repo has several real runners for one kind. The first is what anvil
        // and its artifacts use; the rest are still true, and hiding them is how a
        // Playwright suite became invisible on a .NET repository.
        const role = index === 0 ? s.bold('primary') : s.dim('candidate')
        out.push(`  ${kind.padEnd(10)} ${entry.cmd.padEnd(32)} ${role} ${tag} ${s.dim(entry.evidence ?? '')}`)
      }
    }
  }

  out.push('')
  out.push(s.bold('Instructions'))
  out.push(
    p.instructions.length === 0
      ? s.dim('  (none) -- an agent has no project context')
      : p.instructions.map((i) => `  ${i.path} ${s.dim(`[${i.category}]`)}`).join('\n'),
  )

  out.push('')
  out.push(s.bold('Risk paths'))
  out.push(
    p.risk.length === 0
      ? s.dim('  (none)')
      : p.risk
          .map(
            (r) =>
              `  ${r.level === 'high' ? s.red('high  ') : s.yellow('medium')} ${r.glob.padEnd(30)} ${s.dim(r.reason)}`,
          )
          .join('\n'),
  )

  const warnings = profileWarnings(p)
  if (warnings.length > 0) {
    out.push('')
    out.push(s.yellow('Warnings'))
    for (const warning of warnings) out.push(`  ${warning}`)
  }

  return out.join('\n')
}

// ---------------------------------------------------------------------------
// anvil doctor
// ---------------------------------------------------------------------------

const SEVERITY_RANK: Record<Severity, number> = {
  blocker: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
}

export const doctorCommand: Command = {
  name: 'doctor',
  summary: 'Audit AI-readiness and score the repository.',
  usage: 'anvil doctor [--json] [--profile <dir>] [--max-files <n>] [--layer <l>] [--fail-on <sev>] [--strict]',
  details: [
    'Four layers: can the agent understand the repo, can it verify its work, does it',
    'know the technology, should it be allowed to act.',
    '',
    'Every finding carries file:line evidence and a concrete fix. Rules that cannot',
    'decide report `na` rather than failing, so the report is not padded with false',
    'positives.',
    '',
    '--fail-on <severity>  exit 6 when a finding of that severity or worse fails',
    '--strict              --fail-on high, plus fail when the profile is incomplete',
    '--max-files <n>       cap the walk; a truncated profile is reported as incomplete',
  ].join('\n'),
  flags: {
    json: { type: 'boolean', short: 'j' },
    help: { type: 'boolean', short: 'h' },
    profile: { type: 'string' },
    'max-files': { type: 'string' },
    layer: { type: 'string', multiple: true },
    'fail-on': { type: 'string' },
    strict: { type: 'boolean' },
  },

  async run(ctx, rawArgs) {
    const args = parseCliArgs(rawArgs, doctorCommand.flags)
    const target = typeof args.values.profile === 'string' ? args.values.profile : undefined
    const maxFiles = parseMaxFiles(args.values['max-files'])
    const portfolioRead = isPortfolioReadMode(process.env)
    const built = await loadProfileResult(ctx, target, maxFiles, portfolioRead)
    const profile = built.profile
    const boundary: ProfileReadBoundary | undefined = built.readBoundary

    // Unsafe global guidance is simply left out in portfolio mode; if audit coverage was
    // otherwise unchanged there is nothing to add to `degraded`.
    const guidance = portfolioRead ? createPortfolioGuidancePolicy({ cwd: ctx.cwd, env: process.env }) : null
    const { playbooks } = loadPlaybooks(
      process.env,
      guidance === null ? {} : { allowDirectory: (directory: string) => guidance.isAllowedPath(directory, ctx.cwd) },
    )
    const matches = matchPlaybooks(profile, playbooks)
    const layers = parseLayers(args.values.layer)
    const report = audit(profile, {
      ...(layers === null ? {} : { layers }),
      playbookMatches: toPlaybookMatchInfo(matches, profile),
      ...(portfolioRead ? { portfolioRead: true } : {}),
      ...(boundary === undefined ? {} : { boundary }),
    })

    const failOn = parseSeverity(args.values['fail-on']) ?? (args.values.strict === true ? 'high' : null)
    const runners = runnersOf(profile)
    const located = stackLocations(profile)
    // Advisory only: the candidate set is read-only evidence and is deliberately not a
    // Finding. It never enters the score, the grade, the threshold or the exit code.
    const trackerStart = boundary?.failures.length ?? 0
    const tracker = detectTrackerCandidates(profile.root, profile.vcs.remote, boundary)
    // A tracker read that failed in scope is lost audit coverage, not just a partial
    // candidate list: it belongs in the same `degraded` array as every other failed read.
    if (boundary !== undefined) {
      for (const failure of boundary.failures.slice(trackerStart)) {
        const reason = `could not read '${failure.path}' (${failure.code})`
        if (!report.degraded.some((entry) => entry.reason === reason)) report.degraded.push({ reason })
      }
    }
    // Additive to the readiness report, not a new contract: a caller that only knows the
    // report fields is unaffected, and a caller that wants the candidates now gets them.
    const payload = { ...report, runners, tracker }
    const breach =
      failOn === null
        ? null
        : (report.findings.find((f) => f.status === 'fail' && SEVERITY_RANK[f.severity] <= SEVERITY_RANK[failOn]) ??
          null)

    if (breach !== null) {
      const err = new AnvilError(
        ErrorCode.ThresholdNotMet,
        `Readiness threshold not met: ${breach.id} failed at severity ${breach.severity} (score ${report.score}/100, grade ${report.grade})`,
        {
          hint: 'Run `anvil doctor` without --fail-on to see every finding, or `anvil plan` for ranked fixes.',
          details: {
            rule: breach.id,
            severity: breach.severity,
            score: report.score,
            grade: report.grade,
          },
        },
      )
      // On the failure envelope, not a success one with the error nested in `data`: a caller
      // branching on `ok` is the documented contract, and this is the only payload-bearing
      // failure that was still reporting success. The report travels as the failure's payload,
      // so a consumer parsing the envelope still gets the full findings either way.
      ctx.outFailure(
        payload,
        err,
        () => `${renderReport(ctx, report, runners, tracker, located)}\n\n${renderErrorText(err, ctx.style)}`,
      )
      return err.exitCode
    }

    // A truncated walk or a detector that threw means the report is about an unknown
    // subset of the repository. `--strict` is the caller saying "do not score a partial
    // answer as a complete one", so it fails even when every evaluated rule passed.
    if (args.values.strict === true && report.degraded.length > 0) {
      const reasons = report.degraded.map((d) => d.reason)
      const err = new AnvilError(
        ErrorCode.ThresholdNotMet,
        `Readiness threshold not met: profile is incomplete (${reasons.join('; ')})`,
        {
          hint: 'Raise --max-files or fix the failing detector, then re-run.',
          details: { degraded: reasons, score: report.score, grade: report.grade },
        },
      )
      ctx.outFailure(
        payload,
        err,
        () => `${renderReport(ctx, report, runners, tracker, located)}\n\n${renderErrorText(err, ctx.style)}`,
      )
      return err.exitCode
    }

    // The report is the answer; the exit code is the verdict.
    ctx.out(payload, () => renderReport(ctx, report, runners, tracker, located))
    return undefined
  },
}

/**
 * Every kind with more than one real runner, primary first.
 *
 * `ProjectProfile.commands` already keeps the lower-priority candidates in order; this is
 * the render boundary, not a second source of truth. The doctor carries it so a reader can
 * see the suite anvil did *not* choose and the evidence that it exists.
 */
interface RunnerSummary {
  kind: string
  primary: CommandEntry
  candidates: CommandEntry[]
}

function runnersOf(profile: ProjectProfile): RunnerSummary[] {
  const out: RunnerSummary[] = []
  for (const kind of Object.keys(profile.commands).sort()) {
    const entries = profile.commands[kind as keyof typeof profile.commands] ?? []
    if (entries.length <= 1) continue
    const [primary, ...candidates] = entries
    if (primary !== undefined) out.push({ kind, primary, candidates })
  }
  return out
}

function parseLayers(value: unknown): Layer[] | null {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const cleaned = list.map((v) => (v as string).trim()).filter((v) => v !== '')
  if (cleaned.length === 0) return null
  const out: Layer[] = []
  for (const raw of cleaned) {
    if (!LAYERS.includes(raw as Layer)) {
      throw new AnvilError(ErrorCode.Usage, `Unknown layer: ${raw}`, {
        hint: `Expected one of: ${LAYERS.join(', ')}`,
      })
    }
    out.push(raw as Layer)
  }
  return out
}

const SEVERITIES: readonly Severity[] = ['blocker', 'high', 'medium', 'low', 'info']

function parseSeverity(value: unknown): Severity | null {
  if (typeof value !== 'string' || value === '') return null
  if (!SEVERITIES.includes(value as Severity)) {
    throw new AnvilError(ErrorCode.Usage, `Unknown severity: ${value}`, {
      hint: `Expected one of: ${SEVERITIES.join(', ')}`,
    })
  }
  return value as Severity
}

function statusMark(status: string, s: Style): string {
  switch (status) {
    case 'pass':
      return s.green('ok  ')
    case 'warn':
      return s.yellow('warn')
    case 'fail':
      return s.red('FAIL')
    default:
      return s.dim('na  ')
  }
}

function barFor(score: number, s: Style): string {
  const filled = Math.max(0, Math.min(10, Math.round(score / 10)))
  const bar = '█'.repeat(filled) + '░'.repeat(10 - filled)
  return score >= 70 ? s.green(bar) : score >= 40 ? s.yellow(bar) : s.red(bar)
}

/** The doctor report's stack-location block. Exported so the human output can be tested without a fixture. */
export function renderStackLocations(ctx: CommandContext, located: readonly StackLocation[]): string {
  if (located.length < 2) return ''
  const s = ctx.style
  const lines = [s.bold('Stack by location')]
  for (const entry of located) {
    lines.push(`  ${entry.dir.padEnd(24)} ${entry.stacks.join(', ')} ${s.dim(entry.evidence)}`)
  }
  return lines.join('\n')
}

function renderReport(
  ctx: CommandContext,
  report: ReadinessReport,
  runners: readonly RunnerSummary[] = [],
  tracker: TrackerDetection | null = null,
  located: readonly StackLocation[] = [],
): string {
  const s = ctx.style
  const out: string[] = []

  const grade =
    report.grade === 'A' || report.grade === 'B'
      ? s.green(report.grade)
      : report.grade === 'C'
        ? s.yellow(report.grade)
        : s.red(report.grade)
  out.push(`${s.bold('AI readiness')}  ${String(report.score)}/100  ${grade}`)
  out.push('')
  // A newcomer on a polyglot monorepo asks "which part uses what?", which the flat stack
  // list in `anvil profile` does not answer. This is a presentation of the same
  // ProjectProfile.stacks, shown only when evidence spans more than one directory.
  const stackBlock = renderStackLocations(ctx, located)
  if (stackBlock !== '') out.push(stackBlock, '')
  out.push(s.bold('By layer'))
  for (const layer of report.layers) {
    out.push(
      `  ${LAYER_TITLES[layer.layer].padEnd(14)} ${String(layer.score).padStart(3)}  ${barFor(layer.score, s)}  ${s.dim(LAYER_QUESTIONS[layer.layer])}`,
    )
  }

  for (const layer of LAYERS) {
    const findings = report.findings.filter((f) => f.layer === layer && f.status !== 'na')
    if (findings.length === 0) continue
    out.push('')
    out.push(s.bold(`${LAYER_TITLES[layer]} (${findings.length})`))
    out.push(
      renderTable(
        ['', 'rule', 'severity', 'finding'],
        findings.map((f) => [statusMark(f.status, s), f.id, f.severity, f.detail]),
        s,
      ),
    )
  }

  if (runners.length > 0) {
    out.push('')
    out.push(s.bold('Detected runners'))
    for (const runner of runners) {
      for (const [index, entry] of [runner.primary, ...runner.candidates].entries()) {
        const role = index === 0 ? s.bold('primary  ') : s.dim('candidate')
        out.push(
          `  ${(index === 0 ? runner.kind : '').padEnd(10)} ${role} ${entry.cmd} ${s.dim(`[${entry.source}] ${entry.evidence ?? ''}`)}`,
        )
      }
    }
  }

  if (tracker !== null) out.push('', renderTracker(ctx, tracker))

  const withFix = report.findings.filter((f) => f.fix !== null && f.status !== 'pass')
  if (withFix.length > 0) {
    out.push('')
    out.push(s.bold(`Suggested fixes (${withFix.length})`))
    for (const f of withFix) {
      const fix = f.fix
      if (fix === null) continue
      const origin =
        fix.origin === 'derived'
          ? s.cyan('derived')
          : fix.origin === 'official'
            ? s.green('official')
            : s.yellow('community')
      out.push(`  ${f.id.padEnd(20)} ${origin}  ${fix.summary}`)
      if (fix.source?.url !== undefined) out.push(`      ${s.dim(fix.source.url)}`)
    }
  }

  if (report.degraded.length > 0) {
    out.push('')
    out.push(s.yellow('Degraded'))
    for (const d of report.degraded) out.push(`  ${d.reason}`)
  }

  return out.join('\n')
}

/**
 * The tracker candidate section.
 *
 * This is informational prose, not a finding: a repository may use no tracker at all, and
 * `local` remains a supported answer. The section never uses a status word such as `FAIL`
 * and never contributes to the score or the threshold.
 */
function renderTracker(ctx: CommandContext, tracker: TrackerDetection): string {
  const s = ctx.style
  const out: string[] = [s.bold('Ticket tracker (informational)'), `  ${s.dim('state')}   ${tracker.state}`]
  out.push(`  ${s.dim('reason')}  ${tracker.reason}`)
  for (const candidate of tracker.candidates) {
    out.push(`  ${candidate.kind.padEnd(8)} ${candidate.confidence}`)
    for (const evidence of candidate.evidence) {
      const where = evidence.line === 0 ? evidence.file : `${evidence.file}:${String(evidence.line)}`
      out.push(`    ${where.padEnd(48)} ${s.dim(evidence.excerpt)}`)
    }
  }
  return out.join('\n')
}

function renderErrorText(err: AnvilError, s: Style): string {
  const lines = [`${s.red('error')} ${err.message}`]
  if (err.hint !== undefined) lines.push(`${s.dim('hint ')} ${err.hint}`)
  return `${lines.join('\n')}\n`
}
