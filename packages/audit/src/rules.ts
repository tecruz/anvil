/**
 * The readiness rules.
 *
 * Rules are data plus a predicate. Two invariants hold for every rule, and they are the
 * reason this is a rule set rather than a pile of ad-hoc checks:
 *
 *  1. **Every finding carries evidence and a concrete fix.** A finding with no fix is a
 *     to-do, not a feature. "Add tests" is not a fix; "run `npm test`, which is already
 *     defined at package.json:15" is.
 *  2. **A rule that cannot decide says `na`, not `fail`.** A docs-only repo has no build
 *     step, and reporting a missing build command there is a false positive that trains
 *     the reader to ignore the report.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { CommandEntry, ProfileReadBoundary, ProjectProfile } from '@anvil/profile'
import { globToRegExp, mentionsRunner, normalizeRelPath, parseJsonc } from '@anvil/profile'
import { estimateTokens, FAIL_INSTRUCTION_BYTES, formatBytes, WARN_INSTRUCTION_BYTES } from './budget.ts'
import type { Fix, Layer, PlaybookMatchInfo, Severity, Status } from './types.ts'

export interface RuleContext {
  profile: ProjectProfile
  /** True when the repo has a primary language (i.e. it is not docs/config only). */
  hasCode: boolean
  hasTests: boolean
  /** Agent instruction text, concatenated, for content checks. */
  instructionsText: string
  /**
   * CI workflow bodies, path to text, or `null` when the file could not be read.
   *
   * Read by the engine rather than carried in the profile: only `CI_PARITY` needs them, and
   * the plugin does not want every workflow in its JSON payload. `null` and `''` are
   * different answers: an unreadable workflow is unknown execution evidence, while an empty
   * one genuinely declares nothing.
   */
  ciWorkflows: ReadonlyMap<string, string | null>
  /** The `CODEOWNERS` body, for the rule that checks whether its owners are real. */
  codeowners: string | null
  /** The `SECURITY.md` body, for the rule that checks the contact is monitored. */
  security: string | null
  /**
   * The repository's npm scripts, name to command body.
   *
   * Also read by the engine rather than the profile, for the same reason as
   * `ciWorkflows`: it is only needed by CI_PARITY, and it would bloat the profile JSON.
   * Its purpose is to let that rule see through a composite script -- a CI step that runs
   * `npm run check` does run lint and test, because `check` does.
   */
  npmScripts: Readonly<Record<string, string>>
  /**
   * Playbooks matched to this profile, or `null` when matching was not run.
   *
   * `null` and `[]` are different answers: the first means the question was not asked,
   * the second means it was asked and the registry had nothing for this repository.
   */
  playbookMatches: readonly PlaybookMatchInfo[] | null
  /** Office-only reasons for in-scope reads that failed. */
  readFailures?: string[]
  /** Office-only recorder used by rule read helpers without a shared boundary. */
  recordReadFailure?: (path: string, error: unknown) => void
  /** Office-only containment shared with the profile walk and engine. */
  boundary?: ProfileReadBoundary
  /** Boundary failures at this context's creation, so audit reports only its own reads. */
  readFailureStart?: number
}

export interface Rule {
  id: string
  layer: Layer
  severity: Severity
  title: string
  /** Lower runs first. */
  order: number
  evaluate(ctx: RuleContext): RuleOutcome
}

export interface RuleOutcome {
  status: Status
  detail: string
  evidence?: string[]
  fix?: Fix | null
}

const pass = (detail: string, evidence: string[] = []): RuleOutcome => ({
  status: 'pass',
  detail,
  evidence,
})
const fail = (detail: string, evidence: string[], fix: Fix | null = null): RuleOutcome => ({
  status: 'fail',
  detail,
  evidence,
  fix,
})
const warn = (detail: string, evidence: string[], fix: Fix | null = null): RuleOutcome => ({
  status: 'warn',
  detail,
  evidence,
  fix,
})
const na = (detail: string): RuleOutcome => ({ status: 'na', detail })

function derived(target: string, summary: string, confidence: number): Fix {
  return {
    kind: 'create-file',
    origin: 'derived',
    target,
    summary,
    confidence,
  }
}

function install(summary: string, label: string, url: string, confidence: number): Fix {
  return {
    kind: 'install',
    origin: 'community',
    summary,
    source: { label, url },
    confidence,
  }
}

function hasCommand(ctx: RuleContext, kind: keyof ProjectProfile['commands']): boolean {
  const entries = ctx.profile.commands[kind]
  return Array.isArray(entries) && entries.length > 0
}

function commands(ctx: RuleContext, kind: keyof ProjectProfile['commands']): string[] {
  return (ctx.profile.commands[kind] ?? []).map((c) => `${c.cmd} [${c.source}]`)
}

/**
 * True when anvil cannot say anything true about how this repository is built.
 *
 * A repository whose project lives in a subdirectory -- a Rust crate under `engine/`, a
 * service under `services/api/` -- used to defeat root-level manifest detection entirely.
 * The result was `TEST` failing as a **blocker** on a perfectly good Rust project, claiming
 * "test files exist but no runnable test command was found" when the truth was that anvil
 * had not worked out what the repository was. It had not earned that sentence, and a
 * blocker an agent must act on cannot afford to be wrong about its cause.
 *
 * The subdirectory case is fixed at the source instead: `projectDirOf` resolves the project
 * and `makeResolver` routes every probe through it, so a crate under `engine/` is now a
 * detected Rust project. What is left for this guard is a repository with source files, no
 * detected stack, *and* no build system anvil recognises even by name -- and there "no
 * runnable test command was found" is a sentence about anvil's own blindness, not about the
 * repository.
 *
 * **A build system anvil has no detector for is not that.** A `Makefile` tree or a
 * `CMakeLists.txt` tree is a repository anvil understands perfectly well at the file level:
 * it found the sources, the build file and the tests. Reporting `na` there silently discards
 * a true and actionable finding on every C, C++ and shell project, which is the direction
 * this project has been fixing in every other rule. So the guard requires *both* halves:
 * nothing detected, and nothing recognisable on disk.
 */
const BUILD_SYSTEM_FILES: readonly RegExp[] = [
  /^makefile$/i,
  /^gnumakefile$/i,
  /^justfile$/i,
  /^cmakelists\.txt$/i,
  /^meson\.build$/i,
  /^configure(\.ac)?$/i,
  /^premake5?\.lua$/i,
  /^build\.zig$/i,
  /^sconstruct$/i,
  /^bazel\.bazel$/i,
  /^.*\.(cs|fs|vb)proj$/i,
  /^.*\.sln$/i,
]

/** True when a build system anvil can name exists in the tree, however well it knows it. */
function hasBuildSystem(ctx: RuleContext): boolean {
  return ctx.profile.files.some((f) => {
    const name = f.slice(f.lastIndexOf('/') + 1)
    return BUILD_SYSTEM_FILES.some((re) => re.test(name))
  })
}

function unidentified(ctx: RuleContext): boolean {
  if ((ctx.profile.stacks ?? []).length > 0) return false
  return !hasBuildSystem(ctx)
}

// ---------------------------------------------------------------------------
// Orientability
// ---------------------------------------------------------------------------

/**
 * Does the instruction text name a runnable command?
 *
 * The runner list is shared with the profile package (`COMMAND_RUNNERS`) rather than kept
 * as a second copy, because the third audit found them drifting: `./gradlew` was counted by
 * the profile but not here, and runners the detectors emit -- `mix`, `swift`, `terraform`,
 * `helm`, `bazel` -- were invisible to both. A repo documenting only `mix test` would have
 * drawn the same blocker nowinandroid did. The constrained tier keeps the English-word
 * runners (`mix`, `rake`, `bundle`, `swift`) from matching prose: "we write idiomatic
 * Swift" is not a command, `swift test` is.
 */
function mentionsCommand(text: string): boolean {
  return mentionsRunner(text)
}

const AGENTS_FILE: Rule = {
  id: 'AGENTS_FILE',
  layer: 'orientability',
  severity: 'high',
  title: 'Agent instructions file present',
  order: 10,
  evaluate(ctx) {
    const agents = ctx.profile.instructions.find((i) => i.path === 'AGENTS.md')
    if (agents !== undefined) {
      // A stub AGENTS.md is worse than none: it looks authoritative and is empty.
      if (agents.bytes < 200) {
        return warn('AGENTS.md exists but is nearly empty', ['AGENTS.md'], {
          ...derived('AGENTS.md', 'Populate AGENTS.md with build/test/lint commands and a module map', 0.6),
          kind: 'create-file',
        })
      }
      return pass(`AGENTS.md (${agents.bytes} bytes)`, ['AGENTS.md'])
    }
    const other = ctx.profile.instructions[0]
    if (other !== undefined) {
      return warn(
        `No AGENTS.md. ${other.path} is present and is loaded by some tools, but AGENTS.md is the cross-tool standard.`,
        [other.path],
        derived('AGENTS.md', 'Create AGENTS.md; it is the file every major agent tool reads', 0.9),
      )
    }
    return fail(
      'No agent instructions file. An agent starts with no idea how this repo builds or is tested.',
      [],
      derived('AGENTS.md', 'Create AGENTS.md', 0.95),
    )
  },
}

const AGENTS_COMMANDS: Rule = {
  id: 'AGENTS_COMMANDS',
  layer: 'orientability',
  severity: 'blocker',
  title: 'Instructions contain runnable commands',
  order: 11,
  evaluate(ctx) {
    // A repository with no source files has no verify commands to document, so failing
    // it would be a false positive -- and a false positive is worse than a missing
    // finding, because it teaches the reader to ignore the report. Consistent with
    // BUILD/TEST/LINT, which are all `na` for a code-less repo.
    if (!ctx.hasCode) return na('No source files, so there are no runnable commands to document')

    if (ctx.instructionsText.trim() === '') {
      return fail(
        'No instructions to inspect, and no commands documented',
        [],
        derived('AGENTS.md', 'Create AGENTS.md documenting the build, test and lint commands', 0.95),
      )
    }
    if (!mentionsCommand(ctx.instructionsText)) {
      return fail(
        'Instructions exist but name no runnable command. An agent that cannot verify its work produces unreviewable diffs.',
        ctx.profile.instructions.map((i) => i.path),
        derived('AGENTS.md', 'Add the build/test/lint commands to AGENTS.md', 0.95),
      )
    }
    return pass(
      'Instructions name runnable commands',
      ctx.profile.instructions.map((i) => i.path),
    )
  },
}

interface InstructionSource {
  /** Real repo-relative file path (never a bare directory). */
  path: string
  text: string
  /** A 1-based line to cite, derived from the file's own content. */
  line: number
}

/**
 * Instruction text read for VERIFY_DOC_COVERAGE, from the real files.
 *
 * The engine builds `ctx.instructionsText` with `readFileSync(i.path)` for every
 * instruction entry. A directory entry such as `.cursor/rules` throws EISDIR and
 * contributes nothing, so commands actually documented in `.cursor/rules/verify.mdc`
 * become invisible to a text comparison -- and the rule both warns about a gap that is
 * not there and cites the bare directory as evidence. Here directory entries are expanded
 * through `profile.files`, real file paths are kept, and a matching line is found in the
 * file's content.
 *
 * `readSomething` distinguishes a file that was read but is blank (a real gap, once there
 * are detected commands to document) from absent/unreadable instructions (nothing to
 * compare, so `na`).
 */
function verifyInstructionSources(ctx: RuleContext): {
  sources: InstructionSource[]
  text: string
  readSomething: boolean
} {
  const root = ctx.profile.root
  const sources: InstructionSource[] = []
  let readSomething = false

  for (const instruction of ctx.profile.instructions) {
    const path = instruction.path
    const members = ctx.profile.files.filter((f) => f.startsWith(`${path}/`))
    // A directory entry is expanded into the member files the walker recorded; a regular
    // file has no such members and is read directly.
    for (const member of members.length > 0 ? members : [path]) {
      const text = readRepoText(root, member, ctx)
      if (text === null) continue
      readSomething = true
      sources.push({ path: member, text, line: evidenceLine(text) })
    }
  }

  return { sources, text: sources.map((s) => s.text).join('\n'), readSomething }
}

/** The line to cite for a file: its first command mention, else its first non-empty line. */
function evidenceLine(text: string): number {
  const rows = text.split('\n')
  for (let i = 0; i < rows.length; i++) {
    if (mentionsRunner(rows[i] ?? '')) return i + 1
  }
  for (let i = 0; i < rows.length; i++) {
    if ((rows[i] ?? '').trim() !== '') return i + 1
  }
  return 1
}

/** At most this many evidence entries go in a finding. */
const EVIDENCE_CAP = 6

/**
 * Flags that turn a full-suite invocation into a narrower one.
 *
 * A `npm test -- --changed` or `npm test --watch` is a real command an agent can run, but it
 * is documentation of a *subset* command, not coverage for the full suite anvil detected.
 * Counting it as coverage is the false pass the review found: the agent follows the narrow
 * command and leaves most of the suite unrun. The list mirrors the changed-files patterns
 * used by the profile detectors, plus the watch forms a full-suite check can never use.
 */
const NARROWING_ARG =
  /(?:^|\s)(?:--\s*)?(?:--?changed\b|--changedSince\b|--watch(?:All)?(?:=[^\s]*)?|-w\b|-k(?:\s|=)|--onlyChanged\b|--tests?\b|--testNamePattern\b|-t(?:\s|=)|--grep\b|-g(?:\s|=)|--filter\b|--include\b|--path\b|--file\b|--shard\b|nextest\b)/i

/**
 * The part of the text after an invocation that still belongs to that invocation. Prose
 * punctuation (a backtick, a newline, a sentence-ending period) ends it; the rest is flags.
 */
function invocationArgs(rest: string): string {
  const cut = /[`\n;]|\.(?=\s|$)/.exec(rest)
  return cut === null ? rest : rest.slice(0, cut.index)
}

/**
 * Whether the text right after a command ends an invocation rather than extending its name.
 *
 * `:` and `.` followed by a name character continue a script (`test:fast`, `test.unit`), so
 * they cannot terminate it. A lone trailing `.` is prose punctuation and does terminate it.
 */
function endsInvocation(rest: string): boolean {
  if (rest === '') return true
  const first = rest[0] as string
  if (first === ':') return false
  if (first === '.') {
    const second = rest[1]
    return second === undefined || !/[a-z0-9:._-]/i.test(second)
  }
  return !/[a-z0-9_-]/i.test(first)
}

/**
 * The 1-based line where `normalized` is written as a complete invocation, or null.
 *
 * Each line is checked on its own: a command split across two instruction files is not a
 * command anyone can copy. A match needs a leading token boundary (so `npm test` is not found
 * inside `pnpm test`), a terminator that is not script-name punctuation, and no narrowing
 * flags in its arguments.
 */
function documentsOnLine(lines: readonly string[], normalized: string): number | null {
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(?<![a-z0-9:._-])${escaped}`, 'gi')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    for (const match of line.matchAll(pattern)) {
      const rest = line.slice((match.index ?? 0) + (match[0]?.length ?? 0))
      if (!endsInvocation(rest)) continue
      if (NARROWING_ARG.test(invocationArgs(rest))) continue
      return i + 1
    }
  }
  return null
}

/**
 * Bound a finding's evidence without losing the sources it inspected.
 *
 * A flat `.slice(0, 6)` used to drop the last instruction file once four detected commands
 * had contributed four `package.json` lines -- so a finding about three files cited two.
 * Every inspected source keeps at least one entry; only the remaining citations are capped.
 */
function capEvidence(entries: readonly string[], sources: readonly string[]): string[] {
  const unique = [...new Set(entries.filter((e) => e !== ''))]
  if (unique.length <= EVIDENCE_CAP) return unique
  const required = sources
    .map((path) => unique.find((e) => e.startsWith(`${path}:`)) ?? path)
    .filter((e, i, all) => all.indexOf(e) === i)
  const rest = unique.filter((e) => !required.includes(e))
  return [...required, ...rest].slice(0, Math.max(EVIDENCE_CAP, required.length))
}

/**
 * A repository can name one generic command in its instructions and still leave the
 * commands anvil actually detected undocumented.
 *
 * `AGENTS_COMMANDS` answers "does the text name any runnable command?" This rule answers
 * the sharper question: "does it name the specific test/build/lint/typecheck commands this
 * repository uses?" An agent that sees only `npm test` in prose but a detected
 * `cargo test --workspace` will invent the wrong verify step. `anvil init` already stages
 * those commands into AGENTS.md; this finding says when an existing file has not caught up.
 *
 * Deliberately narrow: only the primary detected command of each kind is required, declared
 * commands are considered only when already present in the report, and a bare `npm test`
 * in prose does not stand in for a specific detected runner. No command is invented.
 */
const VERIFY_DOC_COVERAGE: Rule = {
  id: 'VERIFY_DOC_COVERAGE',
  layer: 'context',
  severity: 'medium',
  title: 'Instructions document the detected verify commands',
  order: 44,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files, so there are no verify commands to document')

    const kinds = ['test', 'build', 'lint', 'typecheck'] as const
    // Collect the detected commands before looking at the instructions: with no detected
    // command there is nothing an instruction file could have failed to document, and the
    // rule stays `na` (docs-only repos included).
    const detected: Array<{ kind: string; cmd: string; evidence: string | null }> = []
    for (const kind of kinds) {
      const entries = ctx.profile.commands[kind]
      if (entries === undefined || entries.length === 0) continue
      // Only a command anvil found in this repository earns a coverage claim. An inferred
      // convention is not a fact the instructions failed to document.
      const entry = entries.find((candidate) => candidate.source === 'detected') ?? entries[0]
      if (entry === undefined || entry.source !== 'detected') continue
      const cmd = entry.cmd.trim()
      if (cmd === '') continue
      detected.push({ kind, cmd, evidence: entry.evidence ?? null })
    }
    if (detected.length === 0) return na('No detected verify command to document')

    // Read the instruction files ourselves rather than trusting ctx.instructionsText:
    // the engine's read of a directory entry throws EISDIR and contributes nothing.
    const instructions = verifyInstructionSources(ctx)
    const text = instructions.text
    const sourcePaths = instructions.sources.map((s) => s.path)
    const fallbackEvidence = (): string[] => instructions.sources.map((s) => `${s.path}:${s.line}`)
    const target =
      ctx.profile.instructions.find((i) => i.path === 'AGENTS.md')?.path ??
      instructions.sources[0]?.path ??
      ctx.profile.instructions[0]?.path ??
      'AGENTS.md'
    const commandEvidence = (): string[] =>
      detected.map((d) => d.evidence).filter((e): e is string => e !== null && e !== '')

    if (text.trim() === '') {
      if (!instructions.readSomething) {
        return na('No readable instruction text to compare against detected commands')
      }
      // A file was read successfully but is blank. With detected commands in the tree the
      // gap is real, not unknown, so this is a warning rather than `na`.
      const names = detected.map((entry) => `${entry.kind} (${entry.cmd})`).join(', ')
      return warn(
        `Instructions are blank, but the repository has detected verify commands: ${names}. An agent that cannot see the real command will invent or omit the verify step.`,
        capEvidence([...commandEvidence(), ...fallbackEvidence()], sourcePaths),
        {
          ...derived(target, `Add ${names} to ${target}, using the commands anvil detected`, 0.8),
        },
      )
    }

    const missing: Array<{ kind: string; cmd: string; evidence: string | null }> = []
    const documented: Array<{ kind: string; path: string; line: number }> = []
    // `npm run test` and `npm test` are the same command: npm has a built-in `test`
    // shorthand. `npm lint`, `npm build` and `npm typecheck` are NOT valid npm commands --
    // npm answers "Unknown command" and exits 1 -- so `run` is kept for every other
    // script. Normalizing only the genuine alias avoids claiming coverage for an
    // invocation that would fail.
    const canonical = (value: string): string =>
      value
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/\bnpm\s+run\s+test\b/g, 'npm test')
        .trim()
    // Canonicalize one line at a time: collapsing the whole file's whitespace would erase
    // the line numbers the evidence has to cite. Each source is searched separately too, so
    // a command split across two files cannot pass as documented.
    const prepared = instructions.sources.map((source) => ({
      ...source,
      lines: source.text.split('\n').map((line) => canonical(line)),
    }))
    for (const entry of detected) {
      const normalized = canonical(entry.cmd)
      let found: { path: string; line: number } | null = null
      for (const source of prepared) {
        const line = documentsOnLine(source.lines, normalized)
        if (line !== null) {
          found = { path: source.path, line }
          break
        }
      }
      if (found !== null) {
        documented.push({ kind: entry.kind, path: found.path, line: found.line })
      } else {
        missing.push(entry)
      }
    }

    const documentedEvidence = documented.map((d) => `${d.path}:${d.line}`)
    // A source that actually documents a command is already represented by that line; only
    // sources with no match need the first-command fallback to stay in the provenance.
    const documentedPaths = new Set(documented.map((d) => d.path))
    const otherEvidence = instructions.sources
      .filter((s) => !documentedPaths.has(s.path))
      .map((s) => `${s.path}:${s.line}`)

    if (missing.length === 0) {
      return pass(
        `${documented.length} detected verify command kind(s) appear in the instructions`,
        capEvidence([...documentedEvidence, ...otherEvidence], sourcePaths),
      )
    }

    const names = missing.map((entry) => `${entry.kind} (${entry.cmd})`).join(', ')
    const prefix =
      documented.length > 0
        ? `Some verify commands are documented, but ${names} are not.`
        : `Detected verify commands are not documented: ${names}.`
    return warn(
      `${prefix} An agent that cannot see the real command will invent or omit the verify step.`,
      capEvidence(
        [
          ...missing.map((d) => d.evidence).filter((e): e is string => e !== null && e !== ''),
          ...documentedEvidence,
          ...otherEvidence,
        ],
        sourcePaths,
      ),
      {
        ...derived(target, `Add ${names} to ${target}, using the commands anvil detected`, 0.8),
      },
    )
  },
}

/**
 * The instruction file's size, and where its commands are.
 *
 * Two questions, one rule, because they are the same question: is the guidance an agent
 * loads worth the tokens it costs?
 *
 * The size is the half with evidence. The position of the commands is the half that
 * decides whether the guidance works at all: arXiv:2602.11988 found that the content
 * that paid for itself was the project's own commands and non-standard tooling, so an
 * AGENTS.md that buries the commands under a wall of prose is spending its budget on the
 * part that did not help.
 *
 * The command check only runs once the file is already over the warning threshold.
 * A short file that lists its commands late is not a problem worth a finding, and a rule
 * that reports on every file it can see is a rule the reader learns to skip.
 */
const INSTRUCTION_BUDGET: Rule = {
  id: 'INSTRUCTION_BUDGET',
  layer: 'orientability',
  severity: 'medium',
  title: 'Agent instructions fit the context budget',
  order: 15,
  evaluate(ctx) {
    // A global instruction file is the developer's, not the repository's, and is not
    // shipped with the code. Counting it would make one person's setup change another
    // person's score.
    const files = ctx.profile.instructions.filter((i) => i.category !== 'global' && i.bytes > 0)
    if (files.length === 0) {
      // AGENTS_FILE already reports the absence. Repeating it here is noise.
      return na('No agent instructions file to measure')
    }

    // The budget is what one agent loads, not what the repository ships: axios keeps
    // 14.7 kB of AGENTS.md and 6.0 kB of Copilot instructions, and no tool reads both.
    // Summing them warned on a repository whose guidance is under the line.
    const largest = files.reduce((a, b) => (b.bytes > a.bytes ? b : a))
    const evidence = files.map((f) => f.path)
    const size = `${formatBytes(largest.bytes)} (~${estimateTokens(largest.bytes)} tokens)`

    if (largest.bytes <= WARN_INSTRUCTION_BYTES) {
      return pass(
        files.length === 1
          ? `${largest.path} is ${size}`
          : `Largest of ${files.length} instruction files is ${largest.path} at ${size}`,
        evidence,
      )
    }

    const overBudget = largest.bytes > FAIL_INSTRUCTION_BYTES
    const parts: string[] = [
      files.length === 1
        ? `${largest.path} is ${size}.`
        : `${files.length} instruction files; the largest is ${largest.path} at ${size}.`,
    ]

    if (overBudget) {
      parts.push(
        `Past ${formatBytes(FAIL_INSTRUCTION_BYTES)} the file is paid for on every request and most of it is never read closely.`,
      )
    } else {
      parts.push(`Past ${formatBytes(WARN_INSTRUCTION_BYTES)} detail stops landing.`)
    }

    const primary = primaryInstructionFile(files)
    if (primary !== null) {
      // Null when the primary is a directory (Cursor rules) rather than a file: there are
      // no "first 80 lines" to inspect, and saying so would be a false accusation.
      const early = firstLinesOf(ctx.profile.root, primary.path, COMMAND_LEAD_LINES, ctx)
      if (early !== null && !mentionsRunner(early)) {
        parts.push(
          `${primary.path} names no runnable command in its first ${COMMAND_LEAD_LINES} lines, which is where the guidance that pays for itself belongs.`,
        )
      }
    }

    // The fix names the file the reader actually has, because a repo whose instructions
    // live in CLAUDE.md is not helped by a suggestion to edit a file it does not ship.
    // It targets the largest source, which is the one the budget is measuring.
    const fix = budgetFix(largest.path)
    return overBudget ? fail(parts.join(' '), evidence, fix) : warn(parts.join(' '), evidence, fix)
  },
}

/**
 * The instruction file an agent actually reads first.
 *
 * The `agents` category is what opencode, Claude Code and Codex all load; when a repo
 * has no such file, the largest one is the best guess at what the agent will read.
 */
function primaryInstructionFile(
  files: ReadonlyArray<{ path: string; bytes: number; category: string }>,
): { path: string; bytes: number; category: string } | null {
  const agents = files.filter((f) => f.category === 'agents')
  if (agents.length > 0) return agents[0] ?? null
  return [...files].sort((a, b) => b.bytes - a.bytes)[0] ?? null
}

/** How many lines of the instructions count as "the top" for the command check. */
const COMMAND_LEAD_LINES = 80

/** The first N lines of a file, or null when the path is not a readable file. */
function firstLinesOf(root: string, path: string, count: number, ctx: RuleContext): string | null {
  try {
    if (ctx.boundary !== undefined) {
      const text = ctx.boundary.readText(join(root, ...path.split('/'))).text
      return text === null ? null : text.split('\n').slice(0, count).join('\n')
    }
    const absolute = join(root, ...path.split('/'))
    if (!statSync(absolute).isFile()) return null
    const text = readFileSync(absolute, 'utf8')
    return text.split('\n').slice(0, count).join('\n')
  } catch (err) {
    // Unreadable is not evidence of anything. The size half of the rule still stands.
    reportReadFailure(ctx.recordReadFailure, path, err)
    return null
  }
}

function budgetFix(path: string): Fix {
  return derived(
    path,
    `Keep ${path} to the commands, the module map and the risk paths; move the long-form detail into a skill that is read only when it is needed`,
    0.7,
  )
}

const ARCH_DOC: Rule = {
  id: 'ARCH_DOC',
  layer: 'orientability',
  severity: 'medium',
  title: 'Architecture documented',
  order: 12,
  evaluate(ctx) {
    const arch = ctx.profile.docs.architecture
    if (arch !== null) return pass('Architecture document present', [arch])
    const hasModules = ctx.profile.modules.length > 1
    if (!hasModules) {
      return na('Single-module repo: a separate architecture doc is optional')
    }
    return warn(
      `${ctx.profile.modules.length} modules detected but no architecture document. Structure has to be inferred from filenames.`,
      ctx.profile.modules.slice(0, 5).map((m) => m.path),
      derived('docs/architecture.md', 'Create docs/architecture.md with the module map', 0.7),
    )
  },
}

const MODULE_MAP: Rule = {
  id: 'MODULE_MAP',
  layer: 'orientability',
  severity: 'medium',
  title: 'Module layout documented',
  order: 13,
  evaluate(ctx) {
    const modules = ctx.profile.modules
    if (modules.length === 0) return na('No modules detected')
    if (modules.length === 1) return na('Single module: no map needed')
    const text = ctx.instructionsText
    const documented = modules.filter((m) => text.includes(m.path) || text.includes(m.id)).length
    if (documented === 0) {
      return warn(
        `None of the ${modules.length} modules are mentioned in the instructions.`,
        modules.slice(0, 5).map((m) => m.path),
        derived('AGENTS.md', 'Add a short module map to AGENTS.md', 0.75),
      )
    }
    return pass(`${documented}/${modules.length} modules mentioned in instructions`, ['AGENTS.md'])
  },
}

const CONVENTIONS: Rule = {
  id: 'CONVENTIONS',
  layer: 'orientability',
  severity: 'medium',
  title: 'Code conventions documented',
  order: 14,
  evaluate(ctx) {
    if (ctx.profile.docs.contributing !== null) return pass('CONTRIBUTING present', [ctx.profile.docs.contributing])
    const hasFormatter = ctx.profile.tooling.formatter.length > 0
    const hasLinter = ctx.profile.tooling.lint.length > 0
    if (hasFormatter && hasLinter) {
      // Tools enforce conventions; prose is a bonus, not a requirement.
      return pass(
        `Conventions enforced by tooling: ${[...ctx.profile.tooling.lint, ...ctx.profile.tooling.formatter].join(', ')}`,
        ['package.json'],
      )
    }
    return warn(
      hasLinter || hasFormatter
        ? 'Only one of lint/format is configured, so half the conventions are unenforced.'
        : 'No linter or formatter configured, and no CONTRIBUTING document.',
      [],
      derived('CONTRIBUTING.md', 'Document conventions, or configure a formatter so they are enforced', 0.6),
    )
  },
}

// ---------------------------------------------------------------------------
// Operability
// ---------------------------------------------------------------------------

const BUILD: Rule = {
  id: 'BUILD',
  layer: 'operability',
  severity: 'high',
  title: 'Build command available',
  order: 20,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files detected')
    if (unidentified(ctx)) {
      return na(
        'No ecosystem or build system identified: nothing in this tree names one, so no build command can be claimed',
      )
    }
    if (hasCommand(ctx, 'build')) return pass(commands(ctx, 'build').join(', '))
    if (hasCommand(ctx, 'test')) {
      return warn('No separate build command, but a test command exists that implies compilation', ['package.json'])
    }
    return fail(
      'No build command. An agent cannot confirm its change compiles.',
      [],
      derived('AGENTS.md', 'Document the build command', 0.7),
    )
  },
}

const TEST: Rule = {
  id: 'TEST',
  layer: 'operability',
  severity: 'blocker',
  title: 'Tests exist and are runnable',
  order: 21,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files detected')
    if (unidentified(ctx)) {
      return na(
        'No ecosystem or build system identified: nothing in this tree names one, so whether these tests are runnable is unknown',
      )
    }
    if (!hasCommand(ctx, 'test')) {
      return fail(
        ctx.hasTests ? 'Test files exist but no runnable test command was found.' : 'No tests and no test command.',
        [],
        derived('AGENTS.md', 'Add a test command to AGENTS.md', 0.9),
      )
    }
    if (!ctx.hasTests) {
      return warn('A test command exists but no test files were detected', [], {
        ...derived('AGENTS.md', 'Confirm the test command runs something', 0.5),
        kind: 'manual',
      })
    }
    return pass(commands(ctx, 'test').join(', '))
  },
}

/**
 * TEST_FAST: a *documented* changed-files subset, per the plan's detection spec.
 *
 * A capable toolchain with no documented fast path is `info`, not a failure: the finding
 * is a prompt to add one, not evidence that one exists. This distinction is what keeps
 * the "no false blockers" criterion testable.
 */
const TEST_FAST: Rule = {
  id: 'TEST_FAST',
  layer: 'operability',
  severity: 'high',
  title: 'A changed-files test subset is documented',
  order: 22,
  evaluate(ctx) {
    if (!ctx.hasCode || !hasCommand(ctx, 'test')) return na('No test command to narrow')

    // Only a command the repository actually shows counts as a documented subset. An
    // `inferred` entry is a guess -- often one anvil generated itself from a playbook -- and
    // three real Gradle repositories were reported as having a fast subset because of it,
    // with a `--tests "*Changed*"` command that names a task none of them defines. A pass
    // is a claim that the repository can run a narrow suite; it has to rest on evidence
    // from the repository.
    const entries = (ctx.profile.commands.testFast ?? []).filter((c) => c.source !== 'inferred')
    if (entries.length > 0)
      return pass(entries.map((c) => `${c.cmd} [${c.source}]`).join(', '), commandEvidence(ctx, entries))

    // Documented in prose but not detected as a command: report the prose, not the guess.
    if (
      mentionsCommand(ctx.instructionsText) &&
      /(--changed|-k\s|--onlyChanged|nextest|test:fast|test-changed)/i.test(ctx.instructionsText)
    ) {
      return pass('A changed-files test subset is described in the instructions', ['AGENTS.md'])
    }

    // "Is there a test runner?" cannot be answered from the tooling list alone. That list
    // names the runners the detectors recognise, and it is silent about plenty of them --
    // a Rust project whose documented command is `cargo test` was reported as having *no
    // test runner*, and the rule then failed a repository whose tests run fine. A documented
    // or detected test command is itself proof that a runner exists.
    //
    // What the detail says is the command, not a runner name guessed from its first token:
    // `npm run test` proves npm is on the path, and calling npm a test runner is a
    // confidently-wrong claim in a high-severity finding.
    const named = ctx.profile.tooling.test
    const testEntries = ctx.profile.commands.test ?? []
    const detected = testEntries.filter((e) => e.source !== 'inferred')
    const what = [...new Set([...named, ...detected.map((e) => e.cmd)])]

    if (what.length > 0) {
      return warn(
        `A test command is available (${what.join(', ')}) but no changed-files subset is documented. Full-suite feedback on every iteration makes agents unusable.`,
        // Evidence is a file, or the file that declares the commands. Never a tool name and
        // never an empty string: `Finding.evidence` is a published contract, and a claim
        // that cannot be opened is not evidence.
        commandEvidence(ctx, [...detected, ...testEntries]),
        derived('AGENTS.md', 'Document a changed-files test command', 0.8),
      )
    }
    // Only an inferred command with no recognised runner reaches here, and the plan is
    // explicit about this case: "a toolchain with a changed-files capability but no
    // documented subset is a prompt for the agent to *add* a fast path, not evidence that
    // one exists" -- so it must not fail. It is reported as a warning whose detail says
    // plainly that nothing is proven missing.
    //
    // The plan's wording for this case is `info`, but `Finding.status` is a published
    // contract of `pass | warn | fail | na` and the JSON schema the opencode plugin reads.
    // Adding a fifth status to express "soft warning" would ripple through scoring, the
    // report shape and the plugin, so the distinction is carried in the detail text
    // instead -- and the requirement that actually matters, never failing, is met.
    return warn(
      'No changed-files test subset is documented. Adding one is the single highest-leverage change for agent usability; nothing here is proven missing.',
      commandEvidence(ctx, testEntries),
      derived('AGENTS.md', 'Document a changed-files test command', 0.8),
    )
  },
}

/**
 * Evidence for a command-shaped finding: the files the commands were read from.
 *
 * Falls back to the manifest that declares the project's commands, because a finding with
 * no evidence at all is a to-do rather than a finding -- and an inferred command carries no
 * evidence of its own by design.
 */
function commandEvidence(ctx: RuleContext, entries: readonly CommandEntry[]): string[] {
  const own = entries.map((e) => e.evidence).filter((e): e is string => typeof e === 'string' && e !== '')
  if (own.length > 0) return [...new Set(own)]
  const manifest = ctx.profile.files.find((f) =>
    /(^|\/)(package\.json|Cargo\.toml|go\.mod|pyproject\.toml|Gemfile|composer\.json|mix\.exs|Package\.swift|pom\.xml|build\.gradle(\.kts)?|MODULE\.bazel)$/.test(
      f,
    ),
  )
  return manifest === undefined ? [] : [manifest]
}

const LINT: Rule = {
  id: 'LINT',
  layer: 'operability',
  severity: 'medium',
  title: 'Linter configured',
  order: 23,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files detected')
    if (unidentified(ctx)) {
      return na(
        'No ecosystem or build system identified: linters are declared in ecosystem-specific config, and none was found',
      )
    }
    if (ctx.profile.tooling.lint.length === 0) {
      return fail(
        'No linter configured. Nothing catches the mistakes an agent makes most often.',
        [],
        derived('AGENTS.md', 'Configure a linter and document the command', 0.7),
      )
    }
    return pass(ctx.profile.tooling.lint.join(', '), ['package.json'])
  },
}

const FORMAT: Rule = {
  id: 'FORMAT',
  layer: 'operability',
  severity: 'low',
  title: 'Formatter configured',
  order: 24,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files detected')
    if (ctx.profile.tooling.formatter.length === 0) {
      return warn(
        'No formatter configured; agents reformat by hand and produce noisy diffs',
        [],
        derived('AGENTS.md', 'Configure a formatter and document the command', 0.6),
      )
    }
    return pass(ctx.profile.tooling.formatter.join(', '), ['package.json'])
  },
}

const TYPECHECK: Rule = {
  id: 'TYPECHECK',
  layer: 'operability',
  severity: 'low',
  title: 'Static analysis available',
  order: 25,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files detected')
    if (ctx.profile.tooling.typecheck.length === 0) return warn('No type checker detected', [])
    return pass(ctx.profile.tooling.typecheck.join(', '), ['package.json'])
  },
}

const CI: Rule = {
  id: 'CI',
  layer: 'operability',
  severity: 'medium',
  title: 'CI configured',
  order: 26,
  evaluate(ctx) {
    if (ctx.profile.tooling.ci.length === 0) {
      return fail('No CI workflow found. Nothing catches a change that only breaks the build.', [], {
        // `derived`, not `official`: the *action* comes from this repo's own gap. The docs
        // link is supporting material, and calling the whole fix "official" would put a
        // repo-specific task in the external-guidance tier.
        kind: 'link-doc',
        origin: 'derived',
        summary: 'Add a CI workflow that runs the documented verify commands',
        source: {
          label: 'GitHub Actions docs',
          url: 'https://docs.github.com/actions',
        },
        confidence: 0.85,
      })
    }
    return pass(`${ctx.profile.tooling.ci.length} workflow file(s)`, ctx.profile.tooling.ci)
  },
}

/**
 * Strip a YAML comment from one line, respecting quoted scalars.
 *
 * `# npm test` in a workflow is a note to a reader, and a step named `npm test` runs
 * whatever its `run:` says. Searching raw file text let both satisfy a parity check that
 * is supposed to prove a command executes.
 */
function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let index = 0; index < line.length; index++) {
    const char = line[index]
    if (quote !== null) {
      if (quote === '"' && char === '\\') {
        index++
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1] as string))) {
      return line.slice(0, index)
    }
  }
  return line
}

/** One executable workflow line: where it came from, its display text, and its argv. */
export interface WorkflowRunLine {
  file: string
  line: number
  text: string
  /**
   * The commands this line actually runs, as structured words.
   *
   * A shell tokenizer already removed quoting here (`npm run "test report"` is three
   * words, the last one `test report`). Consumers must use these words rather than
   * splitting `text` again, or a quoted argument loses its boundary.
   */
  commands: string[][]
}

/**
 * Drop display-only shell segments: the arguments of `echo` and `printf` are output, not
 * commands. A compound line keeps its other segments (`echo done && npm test` still runs
 * the test), so this filters per `&&`/`||`/`;`/`|` segment rather than per line.
 */
function stripDisplayOnlySegments(command: string, depth = 0): string[][] | null {
  const kept: string[][] = []
  let quote = ''
  let start = 0
  for (let i = 0; i <= command.length; i++) {
    const c = command[i]
    if (c === '\\' && quote !== "'") {
      if (++i === command.length) return null
    } else if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === undefined || c === '&' || c === '|' || c === ';' || c === '\n') {
      const segment = command.slice(start, i).trim()
      if (segment !== '') {
        const executable = executableSegment(segment, depth)
        if (executable === null) return null
        kept.push(...executable)
      }
      start = i + 1
    }
  }
  return quote ? null : kept
}

/** Split one shell segment into words, dropping quotes; null when a quote never closes. */
function shellWords(segment: string): string[] | null {
  const words: string[] = []
  let word = ''
  let started = false
  let quote = ''
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] as string
    if (c === '\\' && quote !== "'") {
      const next = segment[++i]
      if (next === undefined) return null
      word += next
      started = true
    } else if (quote !== '') {
      if (c === quote) quote = ''
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (/\s/.test(c)) {
      if (started) words.push(word)
      word = ''
      started = false
    } else {
      word += c
      started = true
    }
  }
  if (quote !== '') return null
  if (started) words.push(word)
  return words
}

/**
 * What one segment actually executes, or '' when it only displays text.
 *
 * This is a shallow reading of the common shapes, not a shell: wrappers that only set up
 * the real command (`env`, `npx`, `VAR=value`), display commands, inline code
 * (`node -e "..."`, `python -c "..."`) and a nested shell program (`bash -lc "..."`,
 * parsed recursively) are handled. The result is the command as words, so a token is
 * matched at the start of what runs rather than anywhere in an argument list.
 */
function executableSegment(segment: string, depth: number): string[][] | null {
  const words = shellWords(segment)
  if (words === null) return null
  let index = 0
  for (;;) {
    const word = (words[index] ?? '').toLowerCase()
    if (word === 'env') {
      index++
      // Options first (`-i`, `-u NAME`), then `VAR=value` assignments.
      while ((words[index] ?? '').startsWith('-')) {
        index += words[index] === '-u' || words[index] === '--unset' ? 2 : 1
      }
      continue
    }
    if (word === 'command' || word === 'exec' || word === 'nohup' || word === 'npx' || word === 'pnpx') {
      index++
      continue
    }
    if (/^[a-z_][a-z0-9_]*=/i.test(words[index] ?? '')) {
      index++
      continue
    }
    break
  }
  // `/bin/echo` is the same command as `echo`.
  const head = (words[index] ?? '').toLowerCase().split(/[\\/]/).pop() ?? ''
  if (head === '') return []
  if (head === 'echo' || head === 'printf' || head === 'write-host' || head === 'write-output') return []
  const rest = words.slice(index + 1)
  // Inline code is a program in a string: whatever it names is not a workflow command.
  if (
    head === 'node' &&
    rest.some((word) => word === '-e' || word === '--eval' || word === '-p' || word === '--print')
  ) {
    return []
  }
  if (/^python(\d(\.\d+)?)?$/.test(head) && rest[0] === '-c') return []
  if ((head === 'ruby' || head === 'perl') && rest[0] === '-e') return []
  // A nested shell program is executable: `bash -lc "npm test"` runs the test. Combined
  // flags count (`-lc`), and the command follows the flag that carries `c`.
  if (depth < 2) {
    const posix = ['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(head)
    const powershell = head === 'pwsh' || head === 'powershell'
    if (posix || powershell) {
      const at = rest.findIndex((word) =>
        posix ? /^-[a-z]*c[a-z]*$/.test(word) : word === '-c' || word.toLowerCase() === '-command',
      )
      const nested = at < 0 ? undefined : rest[at + 1]
      if (nested !== undefined) return stripDisplayOnlySegments(stripYamlComment(nested), depth + 1)
    }
  }
  return [words.slice(index)]
}

// Inline YAML quotes surround the entire shell program. Block scalar lines are
// already shell text and must not go through this decoding step.
function inlineRun(value: string): string | null {
  const scalar = stripYamlComment(value).trim()
  if (scalar.startsWith("'")) {
    return /^'(?:[^']|'')*'$/.test(scalar) ? scalar.slice(1, -1).replaceAll("''", "'") : null
  }
  if (!scalar.startsWith('"')) return scalar
  try {
    return JSON.parse(scalar)
  } catch {
    return null
  }
}

/** One structural reason a workflow could not be inspected conservatively. */
export interface WorkflowUnsupported {
  file: string
  line: number
  reason: string
}

/**
 * The executable reading of one workflow file, with its uncertainty kept explicit.
 *
 * `commands` is only what could be read safely. `unsupported` is every execution-relevant
 * construct this line-based parser cannot interpret without guessing -- a flow collection, an
 * anchor, a heredoc, malformed quoting -- so a consumer can answer `na` instead of turning
 * partial evidence into a confident pass or warning.
 */
export interface WorkflowInspection {
  commands: WorkflowRunLine[]
  /** A `run:` step key was structurally present, whether or not its value was readable. */
  hasRunSteps: boolean
  unsupported: WorkflowUnsupported[]
}

interface WorkflowKeyFrame {
  indent: number
  key: string
  /** The key already has a complete scalar value, so an indented child is malformed. */
  scalar: boolean
  /** What this ancestor structurally is, independent of what it is named. */
  role: WorkflowFrameRole
}

/**
 * The structural roles an ancestor can have.
 *
 * Names alone are not roles: a job may legitimately be called `env`, `with` or `steps`, and
 * a step key named `env` is metadata while a job key named `env` is still a job. The role is
 * assigned from the parent's role, never from the key's spelling alone.
 */
type WorkflowFrameRole = 'jobs' | 'job' | 'steps' | 'step-key' | 'data' | 'nested' | 'other'

/** Keys a GitHub Actions step mapping actually defines. */
const WORKFLOW_STEP_KEYS: ReadonlySet<string> = new Set([
  'id',
  'if',
  'name',
  'uses',
  'run',
  'working-directory',
  'shell',
  'with',
  'env',
  'continue-on-error',
  'timeout-minutes',
])

/**
 * The role of a mapping key given its structural parent.
 *
 * `jobs -> <job id>` is always a job, whatever the id is called. Only below a job (or a
 * step) does a name like `env` or `with` mean a metadata container.
 */
function workflowFrameRole(parent: WorkflowKeyFrame | undefined, key: string): WorkflowFrameRole {
  // `defaults.run` (at the workflow root or under a job) configures every step's shell
  // and working directory; it is metadata, not a step command.
  if (parent?.key === 'defaults' && key === 'run') return 'data'
  switch (parent?.role) {
    case 'data':
      // Everything inside metadata is metadata, whatever it is named.
      return 'data'
    case 'jobs':
      return 'job'
    case 'job':
      if (key === 'steps') return 'steps'
      return WORKFLOW_DATA_KEYS.has(key) ? 'data' : 'other'
    case 'steps':
      return WORKFLOW_DATA_KEYS.has(key) ? 'data' : 'step-key'
    case 'step-key':
    case 'nested':
    case 'other':
      return WORKFLOW_DATA_KEYS.has(key) ? 'data' : 'nested'
    default:
      // Root-level key.
      if (key === 'jobs') return 'jobs'
      return WORKFLOW_DATA_KEYS.has(key) ? 'data' : 'other'
  }
}

interface ParsedWorkflowKey {
  key: string
  value: string
  quoted: boolean
  /** Whitespace sat between the key and its `:` (outside the strict subset). */
  spaced: boolean
  /** A backslash escape appeared in a double-quoted key (outside the strict subset). */
  escaped: boolean
}

/** Containers whose contents are data or action input, never the workflow's own executable. */
const WORKFLOW_DATA_KEYS: ReadonlySet<string> = new Set([
  'with',
  'env',
  'matrix',
  'include',
  'exclude',
  'secrets',
  'services',
  'container',
  'outputs',
])

/**
 * One mapping key line, or null.
 *
 * Plain keys are the workflow vocabulary (`run`, `steps`, `node-version`), with no
 * whitespace before the `:`. A quoted key is returned too -- `quoted: true` -- because
 * `"run":` is still a run key to YAML, and the caller has to decide whether it can trust
 * its own reading of it. A key outside the strict subset (whitespace before the colon, or
 * a backslash escape in a quoted key) is still returned, with the reason recorded, so its
 * value can be inspected and the unsupported diagnostic is never lost.
 */
function parseWorkflowKey(text: string): ParsedWorkflowKey | null {
  const plain = /^([A-Za-z0-9_.-]+):(?:[ \t]+(.*))?$/.exec(text)
  if (plain !== null) {
    return { key: plain[1] as string, value: plain[2] ?? '', quoted: false, spaced: false, escaped: false }
  }
  if (text.startsWith('<<')) {
    const merge = /^<<\s*:(?:\s+(.*))?$/.exec(text)
    if (merge !== null) {
      return { key: '<<', value: merge[1] ?? '', quoted: false, spaced: false, escaped: false }
    }
  }
  // A plain key with whitespace before its colon (`other : …`). YAML allows it; this
  // parser deliberately does not, and says so instead of silently reading it as a value.
  const spaced = /^([^\s:#][^:]*?)[ \t]+:(?:[ \t]+(.*))?$/.exec(text)
  if (spaced !== null) {
    return {
      key: (spaced[1] as string).trim(),
      value: spaced[2] ?? '',
      quoted: false,
      spaced: true,
      escaped: false,
    }
  }
  const quote = text[0]
  if (quote !== '"' && quote !== "'") return null
  let index = 1
  let escaped = false
  for (; index < text.length; index++) {
    const char = text[index]
    if (quote === '"' && char === '\\') {
      escaped = true
      index++
      continue
    }
    if (char !== quote) continue
    // YAML escapes a single quote inside a single-quoted scalar by doubling it.
    if (quote === "'" && text[index + 1] === "'") {
      index++
      continue
    }
    break
  }
  if (index >= text.length) return null
  const after = /^([ \t]*):(?:[ \t]+(.*))?$/.exec(text.slice(index + 1))
  if (after === null) return null
  return {
    key: text.slice(1, index),
    value: after[2] ?? '',
    quoted: true,
    spaced: (after[1] ?? '') !== '',
    escaped,
  }
}

/**
 * Escape every control character and bound one diagnostic string to a single short line.
 *
 * C0, DEL and C1 (`\u0080-\u009f`, which terminals may interpret as escape introducers) are
 * all escaped, as are the Unicode line and paragraph separators. Workflow-provided text is
 * never trusted to be terminal-safe just because it is short.
 */
function boundedDiagnostic(reason: string): string {
  const escaped = Array.from(reason.slice(0, 400))
    .map((char) => {
      const code = char.codePointAt(0) ?? 0
      const control = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
      return control ? `\\u${code.toString(16).padStart(4, '0')}` : char
    })
    .join('')
  return escaped.length <= 200 ? escaped : `${escaped.slice(0, 197)}...`
}

/** A workflow-provided key, safely quotable in a diagnostic: no control characters, bounded. */
function boundedWorkflowKey(name: string): string {
  return boundedDiagnostic(name.trim())
}

/**
 * The result of scanning one line of flow content.
 *
 * A numeric depth is not enough to establish a boundary: `{FOO: [bar}` has depth one at its
 * end, exactly like a valid half-closed mapping. Keeping the delimiter type of every open
 * collection makes a mismatched closer visible immediately.
 */
interface FlowScan {
  /** Open flow collections, innermost last. Empty means the line closed cleanly. */
  stack: Array<'{' | '['>
  /** A quoted scalar still open at the end of the line. */
  quote: '"' | "'" | null
  /** A closer had no matching opener, so no boundary on the line can be trusted. */
  invalid: boolean
  /** A YAML node property (anchor, alias or tag) appeared; what it binds is not modelled. */
  property: boolean
  /** Whitespace separated a flow mapping key from its `:` (outside the strict subset). */
  spacedKey: boolean
  /** A quoted flow mapping key contained a backslash escape (outside the strict subset). */
  escapedKey: boolean
  /** A flow mapping used the explicit `?` key indicator (outside the strict subset). */
  explicitKey: boolean
}

/**
 * One open flow collection and, for a mapping, where its key/value reader is.
 *
 * Only strict mapping keys are supported: a plain key with no whitespace before its
 * `:`, or an escape-free quoted key. Tracking the key context lets the scanner report
 * the forms it cannot trust instead of silently reading them.
 */
interface FlowContext {
  opener: '{' | '['
  /** A mapping expects a key (true) or a value (false); always false for a sequence. */
  key: boolean
  /** The current key token has begun. */
  started: boolean
  /** The current key token has ended; only whitespace may precede its `:`. */
  done: boolean
  /** Whitespace followed the key token. */
  gap: boolean
  /** This collection is itself a key of the enclosing mapping. */
  asKey: boolean
}

/** YAML separation whitespace. JavaScript's `\s` also matches U+00A0 and other non-YAML spaces. */
function yamlSpace(char: string | undefined): boolean {
  return char === ' ' || char === '\t'
}

/**
 * Whether a `:` at `index` separates a key from its value (or otherwise ends a plain
 * scalar) rather than sitting inside one: YAML requires whitespace, end of line or a flow
 * indicator after it. `https://example.com` and `a:b` stay whole plain scalars.
 */
function flowSeparatorAt(line: string, index: number): boolean {
  if (index >= line.length) return true
  const next = line[index] as string
  return yamlSpace(next) || next === ',' || next === '{' || next === '}' || next === '[' || next === ']'
}

/**
 * Whether `char` ends a YAML node property token (`&anchor`, `*alias`, `!tag`).
 */
function propertyTerminator(char: string | undefined): boolean {
  return (
    char === undefined ||
    yamlSpace(char) ||
    char === ',' ||
    char === '{' ||
    char === '}' ||
    char === '[' ||
    char === ']' ||
    char === '"' ||
    char === "'"
  )
}

/**
 * Scan one line of YAML flow content, tracking the open-delimiter stack and scalar context.
 *
 * The scanner tracks YAML's scalar contexts rather than just the last character: between
 * tokens (idle), inside a plain scalar, inside a single-quoted scalar and inside a
 * double-quoted scalar. A quote only *opens* a quoted scalar from the idle state, so an
 * apostrophe or double quote inside a plain scalar -- even after whitespace
 * (`rock 'n roll`, `say "hi"`) -- is ordinary text, not a quote. A plain scalar runs
 * until flow structure (`,`, `[`, `]`, `{`, `}`), a `:` followed by whitespace or a flow
 * indicator, a separation-whitespace-preceded `#` comment, or the end of the line.
 * Single-quoted `''` and double-quoted `\"`/`\\` escapes are honoured. A `#` after YAML
 * separation whitespace ends the line outside a quote, so a bracket in a trailing comment
 * never opens a fictitious collection, and a nonbreaking space before `#` stays scalar text.
 *
 * In YAML 1.2 a `:` immediately after a JSON-like key -- a quoted scalar or a closed
 * flow collection, optionally followed by separation whitespace -- is always a
 * key/value separator, even when the value starts right after it (`{"FOO":"a # b"}`).
 * `afterJsonLikeKey` records that context so the value's opening quote is not mistaken
 * for plain-scalar text.
 *
 * Node properties (`&anchor`, `*alias`, `!tag`, `!!tag`, `!<verbatim>`) are recognized as
 * properties, not as the start of a plain scalar: the token after one is still scanned
 * with its real quoting. They are reported through `property` because this parser cannot
 * follow what they bind.
 *
 * A closing delimiter must match the innermost open collection. A mismatch -- or a closer
 * with nothing open -- sets `invalid` and stops the scan: after that point no boundary on
 * the line can be trusted, even if later brackets would balance a numerical depth.
 *
 * The scan is deliberately single-line. A collection or quoted scalar still open at the
 * end is reported as such and the next line is parsed as ordinary block YAML: carrying
 * flow state across lines is what let one malformed flow swallow the executable lines
 * after it.
 */
function scanFlowLine(line: string): FlowScan {
  const stack: Array<'{' | '['> = []
  const contexts: FlowContext[] = []
  let quote: '"' | "'" | null = null
  /** The open quote belongs to a mapping key, so its escapes are key escapes. */
  let keyQuote = false
  let plain = false
  let afterJsonLikeKey = false
  let invalid = false
  let property = false
  let spacedKey = false
  let escapedKey = false
  let explicitKey = false
  const commented = (index: number): boolean => index === 0 || yamlSpace(line[index - 1])
  /** The innermost mapping, when it is reading a key. */
  const keyContext = (): FlowContext | undefined => {
    const top = contexts[contexts.length - 1]
    return top?.opener === '{' && top.key ? top : undefined
  }
  const endKey = (): void => {
    const key = keyContext()
    if (key === undefined) return
    key.key = false
    key.started = false
    key.done = false
    key.gap = false
  }
  for (let index = 0; index < line.length; index++) {
    const char = line[index] as string
    if (quote === '"') {
      if (char === '\\') {
        if (keyQuote) escapedKey = true
        index++
      } else if (char === '"') {
        quote = null
        afterJsonLikeKey = true
        if (keyQuote) {
          const key = keyContext()
          if (key !== undefined) key.done = true
          keyQuote = false
        }
      }
      continue
    }
    if (quote === "'") {
      if (char === "'") {
        if (line[index + 1] === "'") index++
        else {
          quote = null
          afterJsonLikeKey = true
          if (keyQuote) {
            const key = keyContext()
            if (key !== undefined) key.done = true
            keyQuote = false
          }
        }
      }
      continue
    }
    if (plain) {
      if (char === ',' || char === '}' || char === ']' || char === '{' || char === '[') {
        // The scalar ends; the delimiter is handled below as flow structure.
        plain = false
      } else if (char === ':' && flowSeparatorAt(line, index + 1)) {
        plain = false
        if (keyContext() !== undefined) {
          // A plain key ends at its `:`; trailing whitespace is the spaced-key form.
          if (yamlSpace(line[index - 1])) spacedKey = true
          endKey()
        }
        continue
      } else if (char === '#' && commented(index)) {
        break
      } else {
        // Spaces, tabs and quotes are all part of a plain scalar.
        continue
      }
    }
    if (char === '#' && commented(index)) break
    const key = keyContext()
    if (char === '"' || char === "'") {
      quote = char
      afterJsonLikeKey = false
      keyQuote = key !== undefined
      if (key !== undefined) key.started = true
    } else if (char === '?' && key !== undefined && !key.started && !key.done && flowSeparatorAt(line, index + 1)) {
      // The explicit key indicator is outside the strict subset.
      explicitKey = true
    } else if (char === '[' || char === '{') {
      if (key !== undefined) key.started = true
      contexts.push({
        opener: char,
        key: char === '{',
        started: false,
        done: false,
        gap: false,
        asKey: key !== undefined,
      })
      stack.push(char)
      afterJsonLikeKey = false
    } else if (char === ']' || char === '}') {
      const opener = char === ']' ? '[' : '{'
      if (stack[stack.length - 1] !== opener) {
        // A stray or mismatched closing delimiter: no reliable boundary follows.
        invalid = true
        break
      }
      stack.pop()
      const closed = contexts.pop()
      if (closed?.asKey) {
        const parent = keyContext()
        if (parent !== undefined) parent.done = true
      }
      afterJsonLikeKey = true
    } else if (char === '&' || char === '*' || char === '!') {
      // A node property. Skip its token so the value it decorates is scanned normally.
      property = true
      afterJsonLikeKey = false
      if (char === '!' && line[index + 1] === '<') {
        const end = line.indexOf('>', index + 2)
        index = end === -1 ? line.length : end
      } else {
        while (!propertyTerminator(line[index + 1])) index++
      }
    } else if (char === ',') {
      afterJsonLikeKey = false
      const top = contexts[contexts.length - 1]
      if (top?.opener === '{') {
        top.key = true
        top.started = false
        top.done = false
        top.gap = false
      }
    } else if (yamlSpace(char)) {
      // Still between tokens; a pending JSON-like key may still meet its `:`.
      if (key !== undefined && (key.started || key.done)) key.gap = true
    } else if (char === ':') {
      if (afterJsonLikeKey || flowSeparatorAt(line, index + 1)) {
        afterJsonLikeKey = false
        if (key !== undefined) {
          if (key.gap) spacedKey = true
          endKey()
        }
      } else {
        plain = true
        afterJsonLikeKey = false
        if (key !== undefined) key.started = true
      }
    } else {
      plain = true
      afterJsonLikeKey = false
      if (key !== undefined) key.started = true
    }
  }
  return { stack, quote, invalid, property, spacedKey, escapedKey, explicitKey }
}

interface WorkflowNodeProperties {
  /** Leading node property tokens, in source order (`&anchor`, `*alias`, `!tag`). */
  properties: string[]
  /** The value text after the properties. */
  rest: string
}

/**
 * Split leading YAML node properties from a value.
 *
 * `&anchor`, `*alias`, `!tag`, `!!tag` and `!<verbatim>` decorate the node that follows.
 * Keeping them separate lets a caller see the real value shape (`!!map {…}` is still a
 * flow mapping) without pretending it can follow what the property binds.
 */
function splitWorkflowProperties(value: string): WorkflowNodeProperties {
  const properties: string[] = []
  let rest = value.trimStart()
  for (;;) {
    const match = /^!<[^>]*>|^[&*!][^\s,[\]{}]*/.exec(rest)
    if (match === null || match[0] === '') break
    // `!cancelled()` is a GitHub Actions expression, not a YAML tag: a tag token does not
    // carry expression parentheses. Treating it as a property made `if: !cancelled()` look
    // like a tagged node.
    if (match[0].startsWith('!') && match[0].includes('(')) break
    properties.push(match[0])
    rest = rest.slice(match[0].length).trimStart()
  }
  return { properties, rest }
}

/**
 * Whether a standalone flow value or node property in this position can hide executable
 * commands.
 *
 * It is structural, not name-based: a value directly under `jobs`, a job id, `steps` or a
 * step key is execution-relevant, while one under `env`, `with` or `matrix` is metadata --
 * even when a job or key happens to be named like one of those containers.
 */
function executableStandaloneBoundary(keys: readonly WorkflowKeyFrame[], sequenceItem: boolean): boolean {
  const parent = keys[keys.length - 1]
  if (parent === undefined) return true
  switch (parent.role) {
    case 'jobs':
    case 'job':
    case 'steps':
    case 'step-key':
      return true
    case 'data':
      return false
    default:
      if (sequenceItem && keys.some((entry) => entry.role === 'steps')) return true
      return (
        parent.key === 'uses' || parent.key === 'run' || parent.key === 'shell' || parent.key === 'working-directory'
      )
  }
}

/**
 * Only the executable part of a workflow, with the file and line each command came from.
 *
 * Step names, `name:` fields, comments and other display text are not commands. Block
 * scalars (`run: |`) are collected to their own indentation so a multi-line script keeps
 * every line. A workflow whose commands live only in `uses:` contributes nothing, which
 * is the honest answer: this rule cannot see inside another action.
 *
 * A `run:` key is a command only when it is a step key. The same text nested under
 * `with:`, `env:` or inside another key's block scalar (`with: body: |`) is action input
 * or data, not something the workflow executes, so it is skipped rather than cited.
 *
 * This is deliberately a conservative subset of YAML, not a YAML parser. Anything whose
 * execution meaning depends on a feature it does not model -- flow collections, anchors,
 * quoted structural keys, heredocs, folded scalars, dynamic executables -- is recorded as
 * unsupported instead of being partially read.
 */
export function workflowInspection(text: string, file = ''): WorkflowInspection {
  // Normalize every line ending first: a CR-only file is still a workflow, and a stray
  // `\r` must not stay glued to the last token of a line.
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const commands: WorkflowRunLine[] = []
  const unsupported: WorkflowUnsupported[] = []
  let hasRunSteps = false
  const mark = (line: number, reason: string): void => {
    // Diagnostics are terminal output: keep each reason a bounded single line no matter
    // what the workflow text contained.
    unsupported.push({ file, line, reason: boundedDiagnostic(reason) })
  }
  const push = (lineNumber: number, command: string, diagnosticLine = lineNumber): boolean => {
    const parsed = stripDisplayOnlySegments(stripYamlComment(command))
    if (parsed === null) {
      mark(diagnosticLine, 'shell quoting cannot be read')
      return false
    }
    // A GitHub expression can change which program a segment runs, so no command from
    // this scalar is trustworthy once one appears in an executable segment. Checked after
    // decoding and per segment, so quoted inline values, literal blocks and later
    // `&&` segments are all covered.
    if (parsed.some((words) => words.join(' ').includes('${{'))) {
      mark(diagnosticLine, 'dynamic executable expression')
      return false
    }
    if (parsed.length > 0) {
      commands.push({
        file,
        line: lineNumber,
        text: parsed.map((words) => words.join(' ')).join('\n'),
        commands: parsed,
      })
    }
    return true
  }
  // Every strict-subset violation inside a flow collection is sticky: the collection is
  // still scanned for the executable text it may contain, but it is never trusted.
  const markFlowScan = (lineNumber: number, scanned: FlowScan): void => {
    if (scanned.property) mark(lineNumber, 'anchor, alias or tag in flow collection')
    if (scanned.spacedKey) mark(lineNumber, 'whitespace before a mapping colon')
    if (scanned.escapedKey) mark(lineNumber, 'quoted mapping key with a backslash escape')
    if (scanned.explicitKey) mark(lineNumber, 'explicit mapping key')
  }

  // The mapping keys enclosing the current line, by the column of the key itself. Used to
  // tell a step's `run:` from a `run` field under `with:`/`env:` or a job output.
  const keys: WorkflowKeyFrame[] = []
  // The current `steps:` sequence item. A `run` without one is a mapping field that merely
  // happens to be named `run`, not a step. `keyIndent` stays unresolved after a standalone
  // `-`: YAML lets the mapping that follows be indented anywhere past the dash, so the first
  // actual mapping key decides it.
  let stepItem: { dashIndent: number; keyIndent: number | null; line: number } | null = null
  // True after an unreadable flow forced the pending step mapping to be re-established. The
  // step did have a mapping; it is just no longer trustworthy, so it must not be reported as
  // a bare dash.
  let recoveringStep = false
  // A block scalar's body is data for every key except an accepted `run:`.
  let block: {
    indent: number
    collectsCommands: boolean
    begin: number
    headerLine: number
  } | null = null
  // After an unreadable flow, the frames it opened cannot be trusted to describe what
  // later lines are nested under. Drop back to the enclosing steps sequence and let the
  // next mapping key re-establish the step mapping, so executable lines that follow are
  // still inspected instead of being swallowed by the malformed continuation.
  const recoverStep = (): void => {
    let stepsAt = -1
    for (let at = keys.length - 1; at >= 0; at--) {
      if ((keys[at] as WorkflowKeyFrame).role === 'steps') {
        stepsAt = at
        break
      }
    }
    if (stepsAt < 0) return
    keys.length = stepsAt + 1
    if (stepItem !== null) {
      // Keep the step mapping's own column: a continuation of the malformed flow is not
      // allowed to overwrite it. A step whose mapping column was never resolved stays
      // unresolved, and `recoveringStep` lets the next real step key re-establish it.
      recoveringStep = true
    }
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string
    const lineNumber = index + 1
    if (block !== null) {
      const candidateIndent = line.length - line.trimStart().length
      if (line.trim() === '' || candidateIndent > block.indent) {
        if (block.collectsCommands) {
          // A heredoc or a trailing continuation makes the whole scalar ambiguous: a later
          // line may be data for an earlier one, so none of it is kept as a command.
          if (line.includes('<<') || /\\\s*$/.test(line)) {
            mark(
              block.headerLine,
              line.includes('<<') ? 'heredoc in a run scalar' : 'shell continuation in a run scalar',
            )
            block.collectsCommands = false
            commands.length = block.begin
          } else if (!push(lineNumber, line, block.headerLine)) {
            block.collectsCommands = false
            commands.length = block.begin
          }
        }
        continue
      }
      block = null
    }

    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const leading = /^[ \t]*/.exec(line)?.[0] ?? ''
    if (leading.includes('\t')) {
      // A tab is not YAML indentation; the structure after it cannot be known.
      mark(lineNumber, 'tab indentation')
      continue
    }
    const content = line.slice(leading.length)
    const indent: number = leading.length
    const sequenceItem = /^-(?:[ \t]|$)/.test(content)

    // Pop stale indentation frames before classifying the line. A mapping key at the
    // same column as an ancestor is that ancestor's sibling, and a sequence item is a
    // sibling of the previous item. Doing this first keeps a metadata frame (`env`)
    // from suppressing the structural line that follows it.
    while (keys.length > 0) {
      const top = keys[keys.length - 1] as WorkflowKeyFrame
      // A block sequence may sit at its parent key's own column, so a sequence item
      // only pops frames that are strictly deeper.
      if (sequenceItem ? top.indent > indent : top.indent >= indent) keys.pop()
      else break
    }

    let rest = content
    let restIndent: number = indent
    if (sequenceItem) {
      const after = content.slice(1)
      const spaces = /^[ \t]*/.exec(after)?.[0] ?? ''
      rest = after.slice(spaces.length)
      restIndent = indent + 1 + spaces.length
      // `- # comment` is a dash with nothing but a comment after it: the mapping follows
      // on the next line, exactly as for a standalone dash.
      if (rest.startsWith('#')) rest = ''
      const parent = keys[keys.length - 1]
      if (parent?.scalar && indent > parent.indent) {
        mark(lineNumber, 'nested structure under a scalar value')
      }
    }

    if (rest === '') {
      const inJobs = keys.some((entry) => entry.role === 'jobs' || entry.role === 'job')
      const inSteps = keys.some((entry) => entry.role === 'steps')
      if (inSteps) {
        if (stepItem === null || indent === stepItem.dashIndent) {
          // A previous standalone dash with no mapping was an empty step, not a structure
          // this parser can read.
          if (stepItem !== null && stepItem.keyIndent === null && !recoveringStep) {
            mark(stepItem.line, 'standalone step dash without a mapping')
          }
          stepItem = { dashIndent: indent, keyIndent: null, line: lineNumber }
          recoveringStep = false
        } else if (indent < stepItem.dashIndent || (stepItem.keyIndent !== null && indent < stepItem.keyIndent)) {
          mark(lineNumber, 'malformed step sequence indentation')
        } else if (stepItem.keyIndent === null && !recoveringStep) {
          // Content immediately after a standalone dash must be the step mapping. A nested
          // sequence here cannot be told apart from a step that was written differently.
          mark(lineNumber, 'nested sequence after a standalone step dash')
        }
        // A deeper dash is a nested metadata sequence (for example a `with:` list), not a step.
      } else {
        // A standalone dash still pending when the steps sequence is left never received a
        // mapping: diagnose it here, before the frame that would remember it is reset.
        if (stepItem !== null && stepItem.keyIndent === null && !recoveringStep) {
          mark(stepItem.line, 'standalone step dash without a mapping')
        }
        stepItem = null
        recoveringStep = false
        if (inJobs && keys.length === 1) mark(lineNumber, 'sequence item where a mapping is expected')
      }
      continue
    }

    const standalone = splitWorkflowProperties(rest)
    const standaloneFlow = standalone.rest.startsWith('{') || standalone.rest.startsWith('[')
    const strayCloser = standalone.rest.startsWith('}') || standalone.rest.startsWith(']')
    const propertyOnlyLine = standalone.properties.length > 0 && standalone.rest === ''
    if (propertyOnlyLine || standaloneFlow || strayCloser) {
      // A flow value or node property standing alone on its line belongs to whatever key
      // is above it -- or to nothing at the root. A job key's next-line `{…}` can hold the
      // whole `steps` sequence, so relevance comes from the structural parent, never from
      // the spelling of the line.
      const boundary = executableStandaloneBoundary(keys, sequenceItem)
      if (standalone.properties.length > 0) {
        // Any node property is outside the strict subset, including one decorating
        // action input or environment metadata.
        mark(
          lineNumber,
          boundary ? 'anchor, alias or merge in executable structure' : 'anchor, alias or tag in metadata',
        )
      }
      if (strayCloser) {
        mark(lineNumber, 'unbalanced flow collection')
        recoverStep()
      } else if (standaloneFlow) {
        const inSteps = keys.some((entry) => entry.role === 'steps')
        if (boundary) {
          if (inSteps && (sequenceItem || (stepItem !== null && indent > stepItem.dashIndent))) {
            mark(lineNumber, 'flow-style step mapping')
          } else {
            const owner = keys[keys.length - 1]?.key ?? 'value'
            mark(lineNumber, `flow-style ${boundedWorkflowKey(owner)} value`)
          }
        }
        const scanned = scanFlowLine(standalone.rest)
        markFlowScan(lineNumber, scanned)
        if (scanned.invalid) {
          mark(lineNumber, 'unbalanced flow collection')
          recoverStep()
        } else if (scanned.stack.length > 0 || scanned.quote !== null) {
          mark(lineNumber, 'multiline or unterminated flow collection')
          recoverStep()
        }
      }
      continue
    }

    // An explicit `? key` mapping entry is outside the subset wherever it appears.
    if (/^\?(?:[ \t]|$)/.test(standalone.rest)) mark(lineNumber, 'explicit mapping key')
    const parsed = parseWorkflowKey(standalone.rest)
    if (parsed === null) {
      if (standalone.properties.length > 0) {
        mark(
          lineNumber,
          keys.some((entry) => entry.role === 'data')
            ? 'anchor, alias or tag in metadata'
            : 'anchor, alias or merge in executable structure',
        )
      }
      const inJobs = keys.some((entry) => entry.role === 'jobs' || entry.role === 'job')
      const data = keys.some((entry) => entry.role === 'data')
      if (inJobs && !data) {
        mark(lineNumber, sequenceItem ? 'step is not a mapping' : 'unrecognized structural line')
      } else if (!inJobs && keys.length === 0) {
        // At the root mapping every line must be a plain mapping key. A `? jobs`
        // indicator, a bare `:` or loose text means the document shape is unknown, and
        // silently ignoring it could discard an entire workflow.
        mark(lineNumber, 'unrecognized root line')
      }
      continue
    }

    // Both are outside the strict subset: YAML allows them, this parser does not read
    // them. They are diagnosed here and the line is still inspected below, so the value
    // (and any executable it hides) is not lost.
    if (parsed.spaced) mark(lineNumber, 'whitespace before a mapping colon')
    if (parsed.escaped) mark(lineNumber, 'quoted mapping key with a backslash escape')
    if (standalone.properties.length > 0) mark(lineNumber, 'anchor, alias or tag before a mapping key')

    const keyIndent: number = sequenceItem ? restIndent : indent
    while (keys.length > 0 && (keys[keys.length - 1] as WorkflowKeyFrame).indent >= keyIndent) keys.pop()
    const parent = keys[keys.length - 1]
    const parentRole = parent?.role
    const keyRole = workflowFrameRole(parent, parsed.key)
    const inJobs = keys.some((entry) => entry.role === 'jobs' || entry.role === 'job')
    const stepsFrame = keys.find((entry) => entry.role === 'steps')
    const inSteps = stepsFrame !== undefined
    // The line being read is metadata too (`env: {…}` or `defaults.run:`) even before
    // its own frame is pushed.
    const inData = keyRole === 'data' || keys.some((entry) => entry.role === 'data')

    if (inSteps) {
      if (sequenceItem) {
        if (stepItem === null || indent === stepItem.dashIndent) {
          if (stepItem !== null && stepItem.keyIndent === null && !recoveringStep) {
            mark(stepItem.line, 'standalone step dash without a mapping')
          }
          stepItem = { dashIndent: indent, keyIndent: restIndent, line: lineNumber }
          recoveringStep = false
        } else if (indent < stepItem.dashIndent || (stepItem.keyIndent !== null && indent < stepItem.keyIndent)) {
          mark(lineNumber, 'malformed step sequence indentation')
        } else if (stepItem.keyIndent === null && !recoveringStep) {
          mark(lineNumber, 'nested sequence after a standalone step dash')
        }
        // A deeper dash is a nested metadata sequence, not a step.
      } else if (stepItem !== null) {
        if (stepItem.keyIndent === null) {
          // The first mapping key after a standalone dash establishes the step mapping,
          // whatever column it chose (as long as it is past the dash).
          if (keyIndent > stepItem.dashIndent) {
            stepItem.keyIndent = keyIndent
            recoveringStep = false
          } else mark(lineNumber, 'mapping key outside the step sequence item')
        } else if (keyIndent > stepItem.dashIndent && keyIndent < stepItem.keyIndent) {
          mark(lineNumber, 'malformed step mapping indentation')
        }
      }
    } else {
      // Leaving the steps sequence: a pending standalone dash never received its mapping.
      if (stepItem !== null && stepItem.keyIndent === null && !recoveringStep) {
        mark(stepItem.line, 'standalone step dash without a mapping')
      }
      stepItem = null
    }

    // A direct child of the step mapping itself, not a field nested under another key.
    // While recovering from an unreadable flow the step's own column is kept, but a
    // recognized step key indented past it is still the step's key: the continuation
    // that broke the flow must not hide the `run:` that follows it.
    const directStepKey =
      inSteps &&
      stepItem !== null &&
      parentRole === 'steps' &&
      (keyIndent === stepItem.keyIndent ||
        (recoveringStep &&
          keyIndent > (stepItem.keyIndent ?? stepItem.dashIndent) &&
          WORKFLOW_STEP_KEYS.has(parsed.key)))

    const value = parsed.value
    const bareValue = stripYamlComment(value).trim()
    const valueProperties = splitWorkflowProperties(value)
    const propertyOnly = valueProperties.properties.length > 0 && stripYamlComment(valueProperties.rest).trim() === ''

    if (directStepKey && !WORKFLOW_STEP_KEYS.has(parsed.key)) {
      // No recognized execution semantics: `mystery: execute` or a `run` nested under it
      // must never be read as a command this workflow runs.
      mark(lineNumber, `unsupported step key "${boundedWorkflowKey(parsed.key)}"`)
    }

    if (parsed.quoted) {
      const name = parsed.key.trim()
      const structural =
        name === 'jobs' ||
        name === 'steps' ||
        name === 'run' ||
        name === 'uses' ||
        name === 'with' ||
        name === 'env' ||
        name === 'shell' ||
        name === 'working-directory'
      const directJobChild = parentRole === 'jobs'
      const stepKey = directStepKey
      // A quoted ("run") key under with/env is action input or data, not an executable step.
      if ((structural && !inData) || directJobChild || (stepKey && !inData)) {
        mark(lineNumber, `quoted mapping key "${boundedWorkflowKey(name)}"`)
      }
    }

    if (parent?.scalar && keyIndent > parent.indent) {
      mark(lineNumber, 'nested structure under a scalar value')
    }
    if (
      stepsFrame !== undefined &&
      !sequenceItem &&
      keyIndent > stepsFrame.indent &&
      (stepItem === null || stepItem.keyIndent === null || keyIndent < stepItem.keyIndent)
    ) {
      mark(lineNumber, 'mapping directly under steps')
    }

    const isRun = !parsed.quoted && parsed.key === 'run' && directStepKey && !inData
    if (isRun) hasRunSteps = true

    const header = /^([|>])[0-9+-]*\s*(?:#.*)?$/.exec(bareValue)
    if (header !== null) {
      const literal = header[1] === '|'
      if (isRun && !literal) mark(lineNumber, 'folded run scalar')
      let hasBody = false
      if (isRun && literal) {
        for (let next = index + 1; next < lines.length; next++) {
          const candidate = lines[next] as string
          if (candidate.trim() === '') continue
          hasBody = candidate.length - candidate.trimStart().length > keyIndent
          break
        }
        if (!hasBody) mark(lineNumber, 'empty run scalar')
      }
      block = {
        indent: keyIndent,
        collectsCommands: isRun && literal && hasBody,
        begin: commands.length,
        headerLine: lineNumber,
      }
      keys.push({ indent: keyIndent, key: parsed.key, scalar: false, role: keyRole })
      continue
    }

    if (valueProperties.rest.startsWith('{') || valueProperties.rest.startsWith('[')) {
      // A flow value directly under a job is execution-relevant even when its key is not
      // `steps`: `other: {steps: [{run: make}]}` still describes what the job runs.
      // Node properties in front of the collection (`&anchor`, `!tag`) do not make it
      // readable: they are reported too, at the same structural boundary.
      const relevant =
        !inData &&
        (parsed.key === '<<' ||
          (parsed.key === 'jobs' && parent === undefined) ||
          (parsed.key === 'steps' && parentRole === 'job') ||
          parentRole === 'jobs' ||
          isRun ||
          (parentRole === 'job' && parsed.key === 'uses') ||
          (inSteps && (parsed.key === 'uses' || parsed.key === 'shell' || parsed.key === 'working-directory')))
      if (valueProperties.properties.length > 0) {
        mark(lineNumber, inData ? 'anchor, alias or tag in metadata' : 'anchor, alias or merge in executable structure')
      }
      if (relevant) {
        mark(lineNumber, `flow-style ${boundedWorkflowKey(parsed.key)} value`)
      }
      // The scanner reads comments itself: a `# [` in a trailing comment is text, and
      // treating it as an opening bracket would skip every executable line after it.
      const scanned = scanFlowLine(valueProperties.rest)
      markFlowScan(lineNumber, scanned)
      const unreadable = scanned.invalid || scanned.stack.length > 0 || scanned.quote !== null
      if (scanned.invalid) {
        mark(lineNumber, 'unbalanced flow collection')
      } else if (scanned.stack.length > 0 || scanned.quote !== null) {
        mark(lineNumber, 'multiline or unterminated flow collection')
      }
      if (unreadable) {
        // The key's subtree cannot be trusted, and carrying it forward would hide the
        // executable lines that follow. Resume from the enclosing steps sequence.
        recoverStep()
      } else {
        keys.push({ indent: keyIndent, key: parsed.key, scalar: true, role: keyRole })
      }
      continue
    }

    if (valueProperties.properties.length > 0) {
      // A node property is outside the strict subset wherever it decorates a value,
      // including action input and environment metadata.
      mark(lineNumber, inData ? 'anchor, alias or tag in metadata' : 'anchor, alias or merge in executable structure')
    }
    if (parsed.key === '<<' && !inData) {
      // A merge key at the job-value boundary can stand for the whole steps sequence:
      // `other: *steps` executes whatever that anchor names.
      mark(lineNumber, 'anchor, alias or merge in executable structure')
    }

    // A steps key whose value is a plain scalar is not a step sequence this parser can read.
    // Under with/env it is action input or data, not the workflow's own steps.
    if (parentRole === 'job' && parsed.key === 'steps' && bareValue !== '' && !inData) {
      mark(lineNumber, 'steps value is not a step sequence')
    }
    // `run` under a job but outside its steps is executable-looking yet not a step:
    // refuse to guess rather than silently reading it as metadata.
    if (inJobs && !inSteps && !inData && (parsed.key === 'run' || parsed.key === 'shell')) {
      mark(lineNumber, `execution key "${boundedWorkflowKey(parsed.key)}" outside a step`)
    }

    if (isRun) {
      if (bareValue === '' || /^(?:null|~)$/i.test(bareValue)) {
        mark(lineNumber, 'run step with no command')
      } else if (/^\$\{\{/.test(bareValue)) {
        mark(lineNumber, 'dynamic executable expression')
      } else if (valueProperties.properties.length > 0) {
        // Already marked above: an anchored, aliased or tagged executable is exactly
        // what this parser refuses to guess at.
      } else if (bareValue.includes('<<')) {
        mark(lineNumber, 'heredoc in an inline run value')
      } else if (/\\$/.test(bareValue)) {
        mark(lineNumber, 'shell continuation in an inline run value')
      } else {
        const decoded = inlineRun(value)
        if (decoded === null) mark(lineNumber, 'run value cannot be decoded')
        else if (decoded.trim() === '') mark(lineNumber, 'run step with no command')
        else push(lineNumber, decoded)
      }
      keys.push({ indent: keyIndent, key: parsed.key, scalar: true, role: keyRole })
      continue
    }

    const aliasOnly = propertyOnly && valueProperties.properties.every((property) => property.startsWith('*'))
    keys.push({
      indent: keyIndent,
      key: parsed.key,
      // A property alone is not a value: an anchor or tag decorates the node that follows
      // (so children are legal), while an alias is itself the complete node.
      scalar: propertyOnly ? aliasOnly : bareValue !== '',
      role: keyRole,
    })
  }

  if (stepItem !== null && stepItem.keyIndent === null && !recoveringStep) {
    // A standalone dash that never received a mapping is not a step this parser can read.
    mark(stepItem.line, 'standalone step dash without a mapping')
  }

  return { commands, hasRunSteps, unsupported }
}

/** Backwards-compatible view of {@link workflowInspection} for callers that only want lines. */
export function workflowRunCommandLines(text: string, file = '', unsupported?: () => void): WorkflowRunLine[] {
  const inspection = workflowInspection(text, file)
  if (unsupported !== undefined) {
    for (let index = 0; index < inspection.unsupported.length; index++) unsupported()
  }
  return inspection.commands
}

/** The executable workflow text, without file/line provenance. */
export function workflowRunCommands(text: string): string {
  return workflowRunCommandLines(text)
    .map((entry) => entry.text)
    .join('\n')
}

/**
 * npm options that consume the next word, so it is a value and never a subcommand or
 * script name. `npm run --workspace test report` runs `report`, not the script named
 * `test`, and `npm --prefix somewhere test` is still the `test` alias.
 */
const NPM_VALUE_OPTIONS = new Set([
  '--prefix',
  '-C',
  '--workspace',
  '-w',
  '--userconfig',
  '--globalconfig',
  '--cache',
  '--registry',
  '--tag',
  '--otp',
  '--loglevel',
  '--logs-dir',
  '--logs-max',
  '--include',
  '--omit',
  '--install-strategy',
  '--scope',
  '--location',
  '--before',
  '--save-prefix',
  '--script-shell',
  '--shell',
  '--node-options',
  '--global-style',
  '--depth',
  '--filter',
  '--pkg',
  '--package',
])

/** npm options known to take no value, so the next word is not consumed. */
const NPM_BOOLEAN_OPTIONS = new Set([
  '--silent',
  '--quiet',
  '--verbose',
  '--json',
  '--long',
  '--parseable',
  '--global',
  '-g',
  '--save',
  '-S',
  '--save-dev',
  '-D',
  '--save-prod',
  '-P',
  '--save-optional',
  '-O',
  '--save-bundle',
  '-B',
  '--force',
  '-f',
  '--dry-run',
  '--ignore-scripts',
  '--if-present',
  '--foreground-scripts',
  '--workspaces',
  '--include-workspace-root',
  '--progress',
  '--color',
  '--unicode',
  '--timing',
])

/**
 * The index of the first positional word after `from`, skipping npm options and their
 * values, or null when the argv cannot be read without guessing.
 */
function npmPositional(words: readonly string[], from: number): number | null {
  let index = from
  while (index < words.length) {
    const word = words[index] as string
    if (word === '--') return index + 1 < words.length ? index + 1 : null
    if (word === '-' || !word.startsWith('-')) return index
    if (word.includes('=')) {
      index += 1
      continue
    }
    if (word.startsWith('--')) {
      if (NPM_VALUE_OPTIONS.has(word)) {
        index += 2
        continue
      }
      if (NPM_BOOLEAN_OPTIONS.has(word) || word.startsWith('--no-')) {
        index += 1
        continue
      }
      // An unknown long option might be a flag or might consume the next word. Either
      // guess could name a script npm never runs, so decline to infer.
      return null
    }
    const short = word.slice(0, 2)
    if (NPM_VALUE_OPTIONS.has(short)) {
      // `-w pkg` and the attached `-wpkg` both take one value.
      index += word.length > 2 ? 1 : 2
      continue
    }
    // Only the exact short flag is known to take no value. `-git` is not `-g`: npm parses
    // `-git test report` as `git: test`, leaving `report` as the script, so treating the
    // prefix as a boolean flag would make the next word look like a script npm never runs.
    if (NPM_BOOLEAN_OPTIONS.has(word)) {
      index += 1
      continue
    }
    return null
  }
  return null
}

interface NpmInvocation {
  /** Script names npm would run for this invocation. */
  scripts: string[]
  /** The invocation with option values removed, for token matching. */
  canonical: string[] | null
  /** Where the case-sensitive script name sits in the argv, when there is one. */
  scriptIndex: number | null
}

/**
 * What one npm argv invokes.
 *
 * npm runs a script only for `npm run <name>` / `npm run-script <name>` and the shorthand
 * aliases `test`, `start`, `stop` and `restart`. A built-in subcommand is not a script,
 * however conveniently a repository names one: `npm ci` installs, so a `scripts.ci`
 * entry must never satisfy a documented test command. Only the invocation's own script
 * argument counts: `npm run report -- "npm test"` names only `report`. Script names keep
 * their case, because npm script keys are case-sensitive.
 */
function npmInvocation(words: readonly string[]): NpmInvocation | null {
  if ((words[0] ?? '').toLowerCase() !== 'npm') return null
  const subIndex = npmPositional(words, 1)
  if (subIndex === null) return null
  const sub = (words[subIndex] ?? '').toLowerCase()
  if (sub === 'run' || sub === 'run-script') {
    const nameIndex = npmPositional(words, subIndex + 1)
    const name = nameIndex === null ? undefined : words[nameIndex]
    if (name === undefined || name === '') return { scripts: [], canonical: null, scriptIndex: null }
    return { scripts: [name], canonical: ['npm', 'run', name], scriptIndex: nameIndex }
  }
  if (sub === 'test' || sub === 'start' || sub === 'stop' || sub === 'restart') {
    // The aliases name npm's built-in script keys exactly, so they are always lower-case.
    return { scripts: [sub], canonical: ['npm', sub], scriptIndex: null }
  }
  return { scripts: [], canonical: null, scriptIndex: null }
}

/**
 * The executable commands of one workflow line plus the bodies of the npm scripts they
 * invoke, to a bounded depth.
 *
 * Expansion is per structured command, not per joined text: in
 * `node --version && npm run verify` the second command is an npm invocation even though
 * the line does not begin with one. Keeping the argv intact is what makes
 * `npm run "test report"` one script name rather than two words. A script body is itself
 * split into structured commands, so a chain resolves transitively. The visited set and
 * the depth bound stop a script that invokes itself. Only own string properties of the
 * script map are read: `npm run constructor` runs nothing here.
 */
function expandExecutableScripts(
  commands: readonly (readonly string[])[],
  scripts: Readonly<Record<string, string>>,
  maxDepth = 3,
): string[][] {
  const out: string[][] = []
  const seen = new Set<string>()
  const visit = (words: readonly string[], depth: number): void => {
    if (words.length === 0) return
    out.push([...words])
    const invocation = npmInvocation(words)
    // The same invocation without option values: `npm --prefix x test` is `npm test` and
    // `npm run --workspace x report` is `npm run report`, for matching purposes.
    if (invocation !== null && invocation.canonical !== null) out.push(invocation.canonical)
    if (depth >= maxDepth) return
    for (const name of invocation?.scripts ?? []) {
      // Case-sensitive: npm script keys are, so TEST and test are different scripts.
      if (seen.has(name) || !Object.hasOwn(scripts, name)) continue
      const body = scripts[name]
      if (typeof body !== 'string') continue
      seen.add(name)
      const stripped = stripDisplayOnlySegments(stripYamlComment(body))
      if (stripped === null) continue
      for (const nested of stripped) visit(nested, depth + 1)
    }
  }
  for (const words of commands) visit(words, 0)
  return out
}

/**
 * CI_PARITY: does CI run the commands the instructions claim?
 *
 * The plan calls this one of only two rules carrying disproportionate weight, because
 * divergence here means every "verified" claim an agent makes is a lie waiting to happen.
 *
 * Comparison is at the level of the *runner token*, not the full command string:
 * `npm run test` in package.json legitimately surfaces in a workflow as `npm test`,
 * `npm run test`, or `npx jest`, and an exact-string comparison would report false
 * divergence on almost every real repo.
 */
const CI_PARITY: Rule = {
  id: 'CI_PARITY',
  layer: 'operability',
  severity: 'high',
  title: 'CI runs the documented commands',
  order: 27,
  evaluate(ctx) {
    if (ctx.profile.tooling.ci.length === 0) return na('No CI to compare against')

    // Each documented command kind maps to the tokens that would satisfy it in CI.
    const CHECKS: Array<{
      kind: keyof ProjectProfile['commands']
      label: string
      tokens: string[]
    }> = [
      {
        kind: 'test',
        label: 'test',
        tokens: [
          'npm test',
          'npm run test',
          'yarn test',
          'pnpm test',
          'pytest',
          'go test',
          'cargo test',
          'dotnet test',
          'gradlew test',
          './gradlew test',
          'gradlew kover',
          'gradlew check',
          'mvn test',
          './mvnw test',
          'jest',
          'vitest',
          'nextest',
        ],
      },
      {
        kind: 'build',
        label: 'build',
        tokens: [
          'npm run build',
          'npm run build',
          'yarn build',
          'pnpm build',
          'cargo build',
          'dotnet build',
          'gradlew build',
          './gradlew build',
          'gradlew assemble',
          'go build',
          'mvn package',
          'tsc',
        ],
      },
      {
        kind: 'lint',
        label: 'lint',
        tokens: [
          'npm run lint',
          'npm run lint',
          'yarn lint',
          'eslint',
          'ruff check',
          'golangci-lint',
          'cargo clippy',
          'dotnet format',
          'gradlew detekt',
          'gradlew spotlesscheck',
          'gradlew ktlint',
          'gradlew lint',
          'gradlew check',
        ],
      },
      {
        kind: 'typecheck',
        label: 'typecheck',
        tokens: ['tsc --noEmit', 'npm run typecheck', 'mypy', 'pyright'],
      },
    ]

    // Only executable `run:` values count. A step named `npm test`, a comment mentioning
    // it, or a workflow that merely displays the command is not CI running it.
    //
    // A composite script then hides what it runs from a token search. `npm run check` is
    // the most common setup there is, and reading it as "CI runs nothing" produces a
    // specific, confident, false gap -- the one kind of wrong output this tool exists to
    // prevent. So each executable segment carries the bodies of the scripts it invokes,
    // expanded independently and to a bounded depth, because a script may chain
    // (`check` -> `verify` -> `test:unit`). Each line keeps its file and line, so a
    // matched token can be cited at the workflow line that actually runs it.
    //
    // The inspection, not a raw regex over the file text, decides whether there were run
    // steps: a nested data field named `run` is not an executable step.
    const inspections = [...ctx.ciWorkflows.entries()].map(([file, text]) =>
      text === null
        ? {
            file,
            commands: [] as WorkflowRunLine[],
            hasRunSteps: false,
            unsupported: [{ file, line: 1, reason: 'workflow could not be read' }],
          }
        : { file, ...workflowInspection(text, file) },
    )
    const executable = inspections.flatMap((inspection) =>
      inspection.commands.map((entry) => ({
        ...entry,
        // Case is preserved: an npm script name is case-sensitive, and so is the
        // distinction between `npm run TEST` and `npm run test`.
        segments: expandExecutableScripts(entry.commands, ctx.npmScripts),
      })),
    )
    const unsupported = inspections
      .flatMap((inspection) => inspection.unsupported)
      // A node property inside action input or env metadata is reported by the
      // inspection (the strict subset admits none), but it cannot change which workflow
      // commands execute: it is not uncertainty about the executable reading.
      .filter((note) => note.reason !== 'anchor, alias or tag in metadata')
    if (unsupported.length > 0) {
      // Uncertainty outranks both a confident pass and a confident warning: a workflow
      // that may run something this parser cannot read must not be reported as covered,
      // nor as a specific missing command. Only bounded diagnostics, never file contents.
      const shown = unsupported
        .slice(0, 3)
        .map((note) => boundedDiagnostic(`${note.file}:${note.line} ${note.reason}`))
        .join('; ')
      const more = unsupported.length > 3 ? ` (+${unsupported.length - 3} more)` : ''
      return na(`CI contains structure that cannot be inspected conservatively: ${shown}${more}`)
    }
    if (executable.length === 0 && !inspections.some((inspection) => inspection.hasRunSteps)) {
      // A workflow built only from `uses:` steps cannot be inspected: this rule cannot see
      // inside another action, so it says it does not know. A workflow with `run:` steps
      // whose text is all display-only is different: CI exists and runs no comparable
      // command, so the documented commands are reported unsatisfied below.
      return na(
        'CI workflow files declare no executable run commands; steps that only use another action cannot be inspected',
      )
    }

    const satisfied: string[] = []
    const citations: string[] = []
    const unsatisfied: Array<{ label: string; evidence: string[] }> = []

    // A token must start what a segment runs, not appear anywhere in its arguments:
    // `grep npm test README.md` must not satisfy the test check. Expanded npm scripts are
    // segments of their own and are checked the same way. The token also ends at a word
    // boundary, so `npm run testimony` does not satisfy `npm run test`; Gradle alone
    // matches task prefixes, because Gradle itself runs `assembleDebug` for `assemble`.
    //
    // Comparison is case-insensitive except for an npm script name: npm script keys are
    // case-sensitive, so `npm run TEST` must not satisfy a documented `npm run test`.
    const comparableWords = (words: readonly string[]): string[] => {
      const normalized = words.map((word) => word.toLowerCase())
      const invocation = npmInvocation(words)
      if (invocation !== null && invocation.scriptIndex !== null) {
        const name = words[invocation.scriptIndex]
        if (name !== undefined) normalized[invocation.scriptIndex] = name
      }
      return normalized
    }
    const runsToken = (segments: string[][], token: string): boolean => {
      const rawTokenWords = shellWords(token)
      const tokenWords = rawTokenWords === null ? undefined : comparableWords(rawTokenWords)
      if (tokenWords === undefined || tokenWords.length === 0) return false
      return segments.some((segment) => {
        const words = comparableWords(segment)
        const prefixes = [tokenWords, [`./${tokenWords[0]}`, ...tokenWords.slice(1)]]
        for (const prefix of prefixes) {
          if (prefix.length > words.length) continue
          // Gradle itself accepts a task prefix, so `gradlew assemble` runs
          // `assembleDebug`; the prefix stays within the task word.
          if (
            prefix.length === 2 &&
            /^(?:\.\/)?gradlew$/.test(prefix[0] as string) &&
            words[0] === prefix[0] &&
            (words[1] ?? '').startsWith(prefix[1] as string)
          ) {
            return true
          }
          if (!prefix.every((word, index) => words[index] === word)) continue
          // Matching whole argv words always ends at a boundary; extra arguments are
          // arguments to the matched runner, not another command.
          return true
        }
        return false
      })
    }

    for (const check of CHECKS) {
      const entries = ctx.profile.commands[check.kind] ?? []
      if (entries.length === 0) continue
      const hit = check.tokens.find((t) => executable.some((entry) => runsToken(entry.segments, t.toLowerCase())))
      const source =
        hit === undefined ? undefined : executable.find((entry) => runsToken(entry.segments, hit.toLowerCase()))
      if (hit !== undefined && source !== undefined) {
        satisfied.push(`${check.label} (${hit})`)
        const at = `${source.file}:${source.line}`
        if (!citations.includes(at)) citations.push(at)
      } else {
        unsatisfied.push({
          label: check.label,
          evidence: entries.map((e) => e.evidence ?? ''),
        })
      }
    }

    if (satisfied.length === 0 && unsatisfied.length === 0) return na('No comparable commands documented')

    if (unsatisfied.length === 0) {
      return pass(`CI runs every documented command: ${satisfied.join(', ')}`, citations)
    }

    // Divergence on a subset is a real finding: an agent is told `lint` verifies the
    // change, CI never runs it, and the breakage reaches main.
    return warn(
      `CI does not appear to run: ${unsatisfied.map((u) => u.label).join(', ')}. Matched: ${satisfied.join(', ') || 'none'}. An agent told these commands verify its work would be lying.`,
      [...ctx.profile.tooling.ci, ...citations, ...unsatisfied.flatMap((u) => u.evidence)],
      {
        kind: 'manual',
        origin: 'derived',
        summary: `Make CI run the documented ${unsatisfied.map((u) => u.label).join(', ')} command(s), or stop documenting them`,
        confidence: 0.7,
      },
    )
  },
}

const LOCKFILE: Rule = {
  id: 'LOCKFILE',
  layer: 'operability',
  severity: 'medium',
  title: 'Dependencies are locked',
  order: 28,
  evaluate(ctx) {
    const lockfiles = [
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'bun.lockb',
      'Cargo.lock',
      'poetry.lock',
      'uv.lock',
      'go.sum',
      'Gemfile.lock',
      'gradle.lockfile',
    ]
    const found = lockfiles.filter((f) => ctx.profile.files.includes(f))
    if (found.length === 0) return na('No lockfile convention for this ecosystem detected')
    if (found.length > 1) {
      return fail(
        `${found.length} lockfiles present (${found.join(', ')}). Builds are not reproducible and a second lockfile usually means a second package manager.`,
        found,
        {
          kind: 'manual',
          origin: 'derived',
          summary: `Remove the unused lockfile(s), keep one of: ${found.join(', ')}`,
          confidence: 0.8,
        },
      )
    }
    return pass(found[0] as string, [found[0] as string])
  },
}

const PRECOMMIT: Rule = {
  id: 'PRECOMMIT',
  layer: 'operability',
  severity: 'low',
  title: 'Pre-commit hooks configured',
  order: 29,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files detected')
    if (ctx.profile.tooling.hooks.length === 0) {
      return warn('No pre-commit hooks; formatting and lint fixes land as review noise', [], {
        kind: 'install',
        origin: 'community',
        summary: 'Add a pre-commit framework so the formatter runs before review',
        source: { label: 'pre-commit', url: 'https://pre-commit.com' },
        confidence: 0.7,
      })
    }
    return pass(ctx.profile.tooling.hooks.join(', '), ['package.json'])
  },
}

const INSTALL_DOC: Rule = {
  id: 'INSTALL_DOC',
  layer: 'operability',
  severity: 'medium',
  title: 'Install command documented',
  order: 30,
  evaluate(ctx) {
    if (!ctx.hasCode) return na('No source files detected')
    if (hasCommand(ctx, 'install')) return pass(commands(ctx, 'install').join(', '))
    return warn(
      'No documented dependency-install command',
      [],
      derived('AGENTS.md', 'Document how to install dependencies', 0.7),
    )
  },
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const PLAYBOOK: Rule = {
  id: 'PLAYBOOK',
  layer: 'context',
  severity: 'medium',
  title: 'Stack matched to known technology guidance',
  order: 40,
  evaluate(ctx) {
    if (ctx.playbookMatches === null) {
      return na('Playbook matching was not run')
    }

    if (ctx.playbookMatches.length > 0) {
      const ids = [...new Set(ctx.playbookMatches.map((m) => m.id))]
      const evidence = [...new Set(ctx.playbookMatches.flatMap((m) => m.evidence))].slice(0, 4)
      return pass(`Matched: ${ids.join(', ')}`, evidence)
    }

    const detected = [...new Set([...ctx.profile.stacks.map((s) => s.id), ...ctx.profile.languages.map((l) => l.id)])]
    if (detected.length === 0) return na('No stack detected')

    return warn(
      `Detected: ${detected.join(', ')}. No matching playbook in the registry.`,
      ctx.profile.stacks.flatMap((s) => s.evidence).slice(0, 4),
    )
  },
}

const MCP: Rule = {
  id: 'MCP',
  layer: 'context',
  severity: 'low',
  title: 'MCP servers or agent config present',
  order: 41,
  evaluate(ctx) {
    const configured = ctx.profile.files.filter(
      (f) =>
        f === '.mcp.json' ||
        f === 'opencode.json' ||
        f === 'opencode.jsonc' ||
        f === '.vscode/mcp.json' ||
        f === '.cursor/mcp.json',
    )
    const hasSkills = ctx.profile.files.some(
      (f) => f.startsWith('.agents/skills/') || f.startsWith('.opencode/skills/') || f.startsWith('.claude/skills/'),
    )
    if (configured.length > 0 || hasSkills) {
      return pass([...configured, hasSkills ? 'project skills' : ''].filter(Boolean).join(', '), configured)
    }
    return warn('No MCP servers or project skills configured. The agent has no repo-specific tools.', [], {
      kind: 'install',
      origin: 'community',
      summary: 'Configure an MCP server relevant to this stack',
      confidence: 0.5,
    })
  },
}

const STYLE_GUIDE: Rule = {
  id: 'STYLE_GUIDE',
  layer: 'context',
  severity: 'low',
  title: 'Architecture decision records present',
  order: 42,
  evaluate(ctx) {
    if (ctx.profile.docs.adr !== null) return pass('ADR / decision records present', [ctx.profile.docs.adr])
    return warn('No architecture decision records. Conventions are inherited but not justified.', [], null)
  },
}

/**
 * Agent configuration goes stale silently.
 *
 * A command file naming an npm script that was deleted, an `instructions[]` glob that
 * matches nothing, a skill linking to a document that moved -- none of these fail loudly.
 * The agent loads the config, follows the instruction, and discovers the truth only when
 * the command fails. That is the same class of bug as a stale `AGENTS.md` command, and it
 * belongs in the same report rather than in a quarterly cleanup.
 *
 * The scan reads `.opencode` and the other instruction sources directly because the profile
 * walker deliberately skips hidden config directories and can be truncated. It only reports
 * references that can be resolved: a missing `package.json` under a `cd` target proves
 * nothing about the script, so that case is left alone rather than turned into a guess.
 */
const AGENT_CONFIG: Rule = {
  id: 'AGENT_CONFIG',
  layer: 'context',
  severity: 'medium',
  title: 'Agent config references resolve',
  order: 43,
  evaluate(ctx) {
    const root = ctx.profile.root
    const commands = filesUnder(root, '.opencode/commands', ctx).filter((f) => f.endsWith('.md'))
    const opencodeFiles = filesUnder(root, '.opencode', ctx)
    const skills = [
      ...new Set([
        ...filesUnder(root, '.agents/skills', ctx),
        ...filesUnder(root, '.claude/skills', ctx),
        ...filesUnder(root, '.opencode/skills', ctx),
      ]),
    ].filter((f) => f.endsWith('/SKILL.md'))
    // Other instruction sources an agent actually loads. Read from disk, not from the
    // profile walk: a truncated walk would otherwise make a stale CLAUDE.md invisible.
    const instructionFiles = [
      ...['CLAUDE.md', '.github/copilot-instructions.md', '.cursorrules'].filter((rel) =>
        relativeExists(root, rel, ctx),
      ),
      ...filesUnder(root, '.cursor/rules', ctx),
    ]
    const config = readInstructionsConfig(root, ctx)

    if (commands.length === 0 && skills.length === 0 && instructionFiles.length === 0 && config.patterns.length === 0) {
      return na('No agent commands, skills, instruction files or instruction globs to check')
    }

    const issues: string[] = []
    const evidence: string[] = []
    const note = (path: string, line: number | null, what: string): void => {
      const at = line === null ? path : `${path}:${line}`
      issues.push(`${at} ${what}`)
      evidence.push(at)
    }

    for (const file of [...commands, ...skills, ...instructionFiles]) {
      const text = readRepoText(root, file, ctx)
      // A file that was listed and then disappeared between walk and read is not evidence
      // of a stale reference; it is evidence that the tree moved while we looked at it.
      if (text === null) continue

      const rows = text.split('\n')
      for (let index = 0; index < rows.length; index++) {
        const row = (rows[index] ?? '').replace(/`/g, '').trim().replace(/^!/, '')
        if (row === '') continue

        // A command that runs in another package resolves its scripts from that directory.
        // Absolute and parent-traversing `cd`s are skipped: the target is outside the tree
        // this rule can make a claim about.
        const cd = row.match(/\bcd\s+([^\s;&|]+)\s*&&/)
        let dir = ''
        let skip = false
        if (cd !== null) {
          const target = (cd[1] ?? '').replace(/^["']|["']$/g, '')
          if (target === '' || target.startsWith('/') || target.startsWith('~') || target.split('/').includes('..')) {
            skip = true
          } else {
            dir = posix.normalize(target).replace(/^\.\//, '').replace(/\/$/, '')
            if (dir === '.') dir = ''
          }
        }
        if (skip) continue

        const scripts = scriptsIn(root, dir, ctx)
        if (scripts === null) continue
        for (const match of row.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run|run-script)\s+([A-Za-z0-9:._-]+)/g)) {
          // A script name can contain dots, but the full stop ending the sentence is not
          // part of it: `npm run lint.` names `lint`.
          const name = (match[1] as string).replace(/\.+$/, '')
          if (!(name in scripts)) {
            note(file, index + 1, `names npm script "${name}", which ${packageJsonPath(dir)} does not define`)
          }
        }

        // `npm test` and `pnpm test` are script shorthand, not built-ins. Bun's `test` is
        // its own runner, so it is not checked against package.json.
        if (/\b(?:npm|pnpm|yarn)\s+test(?:\s|$)/.test(row) && !('test' in scripts)) {
          note(
            file,
            index + 1,
            `runs \`${row.match(/\b(?:npm|pnpm|yarn)\s+test/)?.at(0) ?? 'test'}\`, but ${packageJsonPath(dir)} defines no test script`,
          )
        }
      }

      // Markdown links are the explicit file references in these files. Bare prose paths
      // are not checked: they are usually examples, and a false stale-reference finding
      // teaches the reader to ignore the rule.
      for (const match of text.matchAll(/\]\(\s*([^)\s]+)\s*\)/g)) {
        const raw = match[1] ?? ''
        if (/^(?:https?:|mailto:|#|\/\/)/i.test(raw) || raw.includes('%')) continue
        const target = raw.split('#')[0] ?? ''
        if (target === '' || /[*?{}[\]$]/.test(target)) continue
        const resolved = target.startsWith('/')
          ? normalizeRelPath(target)
          : posix.normalize(posix.join(posix.dirname(file), target))
        if (resolved.startsWith('..') || resolved === '') continue
        // Blocked or unreadable targets are unknown, not stale: the walker intentionally
        // does not look inside a nested checkout or through a link.
        if (relativePathState(root, resolved, ctx) === 'missing') {
          note(file, lineAt(text, match.index ?? 0), `links to "${target}", which does not exist`)
        }
      }
    }

    if (config.path !== '') {
      const localFiles = [...new Set([...ctx.profile.files, ...opencodeFiles])]
      for (const pattern of config.patterns) {
        if (/^(?:https?:|~\/|\/|[A-Za-z]:[\\/])/i.test(pattern) || pattern.startsWith('!')) continue
        const normalized = normalizeRelPath(pattern)
        const line = lineContaining(config.text, pattern)
        if (!/[*?{}[\]]/.test(normalized)) {
          // Blocked or unreadable targets are unknown, not missing.
          if (relativePathState(root, normalized, ctx) === 'missing') {
            note(config.path, line, `instructions entry "${pattern}" does not exist`)
          }
          continue
        }
        // A truncated walk cannot prove that a glob matched nothing. Office mode excludes
        // nested checkouts and directory links from the walk, so a glob that matched only
        // an excluded path looks identical to one that matched nothing; leave both alone.
        if (ctx.profile.diagnostics.truncated) continue
        if (ctx.boundary !== undefined) continue
        const re = globToRegExp(normalized)
        if (!localFiles.some((f) => re.test(f))) {
          note(config.path, line, `instructions entry "${pattern}" matches no tracked file`)
        }
      }
    }

    if (issues.length > 0) {
      const target = (evidence[0] ?? 'opencode.json').replace(/:\d+$/, '')
      return warn(
        `${issues.length} stale agent-config reference(s): ${issues.slice(0, 3).join('; ')}${issues.length > 3 ? '; ...' : ''}. The agent will follow instructions for a layout that no longer exists.`,
        [...new Set(evidence)].slice(0, 6),
        {
          kind: 'manual',
          origin: 'derived',
          target,
          summary: 'Update or remove the stale references, or restore what they name',
          confidence: 0.75,
        },
      )
    }

    const scanned = commands.length + skills.length + instructionFiles.length + (config.path === '' ? 0 : 1)
    const sources = [...commands, ...skills, ...instructionFiles, ...(config.path === '' ? [] : [config.path])]
    return pass(`${scanned} agent-config source(s) resolve`, sources.slice(0, 6))
  },
}

/** Files under a repo-relative directory, bounded so a pathological config tree cannot hang the audit. */
const CONFIG_SCAN_LIMIT = 500

type RelativePathState = 'exists' | 'missing' | 'unknown'

/**
 * Repo-relative existence, distinguishing absence from a deliberate exclusion.
 *
 * In Office mode a blocked path (nested checkout, directory link, outside link) or an
 * unreadable in-scope path answers `unknown`, not `missing`: the walker was told not to
 * look there, so the rule cannot turn that into negative evidence. An unreadable in-scope
 * path is still recorded on the boundary and surfaces as a degraded reason.
 */
function relativePathState(root: string, rel: string, ctx: RuleContext): RelativePathState {
  const path = join(root, ...rel.split('/'))
  if (ctx.boundary === undefined) return existsSync(path) ? 'exists' : 'missing'
  const kind = ctx.boundary.lstat(path)
  if (kind === 'missing') return 'missing'
  if (kind === 'blocked' || kind === 'error') return 'unknown'
  return 'exists'
}

/** Repo-relative existence for positive detection, bounded in Office mode. */
function relativeExists(root: string, rel: string, ctx: RuleContext): boolean {
  return relativePathState(root, rel, ctx) === 'exists'
}

function filesUnder(root: string, relDir: string, ctx: RuleContext): string[] {
  const out: string[] = []
  const dirPath = (rel: string): string => join(root, ...rel.split('/'))
  const walk = (rel: string, depth: number): void => {
    if (depth > 8 || out.length >= CONFIG_SCAN_LIMIT) return
    let entries: Array<import('node:fs').Dirent> | null
    if (ctx.boundary === undefined) {
      try {
        entries = readdirSync(dirPath(rel), { withFileTypes: true })
      } catch (err) {
        reportReadFailure(ctx.recordReadFailure, rel, err)
        return
      }
    } else {
      // A directory link or a nested checkout is deliberately out of scope: it supplies
      // no files and no failure. An unreadable in-scope directory is recorded by the
      // boundary and becomes a degraded reason.
      entries = ctx.boundary.readDirectory(dirPath(rel))
      if (entries === null) return
    }
    for (const entry of entries) {
      if (out.length >= CONFIG_SCAN_LIMIT) return
      const child = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(child, depth + 1)
      else if (entry.isFile()) out.push(child)
    }
  }
  walk(relDir, 0)
  return out
}

function reportReadFailure(
  onFailure: ((path: string, error: unknown) => void) | undefined,
  path: string,
  error: unknown,
): void {
  const code = (error as NodeJS.ErrnoException).code
  // A file that disappeared between the walk and the read is not a failed in-scope read.
  if (code === 'ENOENT' || code === 'ENOTDIR') return
  onFailure?.(path, error)
}

function readRepoText(root: string, rel: string, ctx: RuleContext): string | null {
  const path = join(root, ...rel.split('/'))
  if (ctx.boundary !== undefined) return ctx.boundary.readText(path).text
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    reportReadFailure(ctx.recordReadFailure, rel, err)
    return null
  }
}

/** The scripts block of the package.json in `dir`, or null when there is nothing to judge. */
function scriptsIn(root: string, dir: string, ctx: RuleContext): Record<string, string> | null {
  const text = readRepoText(root, packageJsonPath(dir), ctx)
  if (text === null) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return null
    const scripts = (parsed as { scripts?: unknown }).scripts
    if (typeof scripts !== 'object' || scripts === null) return {}
    const out: Record<string, string> = {}
    for (const [name, body] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof body === 'string') out[name] = body
    }
    return out
  } catch {
    return null
  }
}

function packageJsonPath(dir: string): string {
  return dir === '' ? 'package.json' : `${dir}/package.json`
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length
}

function lineContaining(text: string, needle: string): number | null {
  const index = text.split('\n').findIndex((line) => line.includes(needle))
  return index === -1 ? null : index + 1
}

interface InstructionsConfig {
  path: string
  text: string
  patterns: string[]
}

function readInstructionsConfig(root: string, ctx: RuleContext): InstructionsConfig {
  for (const rel of ['opencode.json', 'opencode.jsonc']) {
    const text = readRepoText(root, rel, ctx)
    if (text === null) continue
    const parsed = parseJsonc(text)
    if (parsed === null) continue
    const raw = parsed.instructions
    const patterns = Array.isArray(raw)
      ? raw.filter((value): value is string => typeof value === 'string' && value !== '')
      : []
    return { path: rel, text, patterns }
  }
  return { path: '', text: '', patterns: [] }
}

// ---------------------------------------------------------------------------
// Governance
// ---------------------------------------------------------------------------

/**
 * Words that mean "this is scaffolding", not "this is a person or a team".
 *
 * A CODEOWNERS rule naming a team that does not exist does not fail loudly. GitHub falls
 * back to whoever is eligible to review, so a file full of placeholders behaves exactly like
 * no file at all while reading as though review routing is configured. Presence was all this
 * rule checked, which made a template of placeholders a *pass* -- the most reassuring kind of
 * wrong.
 *
 * Matched **per hyphen/slash-separated segment, case-insensitively**, not as a substring. A
 * substring test is how `@todoist-team`, `@XXXcorp` and `@acme/replace-service` all got
 * flagged, and flagging a real owner is the expensive error here -- it teaches people to
 * ignore the rule. The list is therefore restricted to words no team names itself: `replace`
 * and `change` had to go, because "replace" and "change" are ordinary English words a real
 * service might be named after, and a false positive on a real owner costs more than a
 * missed placeholder. Segments keep every real handle in the plan's own test list passing
 * (`@acme/platform-team`, `@myorg/core`, `@the-owner`, `@nodejs`) while still catching
 * `@TODO-OWNER-default`, which is what the rule exists for.
 */
const PLACEHOLDER_HANDLE_SEGMENTS: ReadonlySet<string> = new Set([
  'todo',
  'fixme',
  'changeme',
  'placeholder',
  'replaceme',
  'your',
  'xxx',
  'tbd',
  'dummy',
  'nobody',
  'unknown',
])

/**
 * Top-level domains reserved by RFC 2606 as permanently unresolvable.
 *
 * Far better evidence than string-matching an address: `.invalid` cannot be delivered to by
 * anyone, ever, so `security@example.invalid` is a placeholder whether or not it says so.
 */
const RESERVED_TLDS: readonly string[] = ['.invalid', '.test', '.example', '.localhost']

/**
 * Whether an owner token is one GitHub can resolve to a real person or team.
 *
 * GitHub accepts `@user`, `@org/team-name` and an email address. It does *not* accept a bare
 * `org/team` or `username`, so those lines route nothing -- but they are not comments either,
 * and saying "every line is a comment or blank" about a file full of them is exactly the
 * confidently-wrong sentence this project refuses to print.
 */
function classifyCodeownerOwners(body: string): { owners: string[]; unresolved: string[]; rules: number } {
  const owners: string[] = []
  const unresolved: string[] = []
  let rules = 0
  for (const raw of body.split('\n')) {
    const line = raw.split('#')[0]?.trim() ?? ''
    if (line === '') continue
    rules++
    // The first token is the path pattern; everything after it is an owner.
    for (const token of line.split(/\s+/).slice(1)) {
      if (token.startsWith('@') && token.length > 1) owners.push(token)
      else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(token)) owners.push(token)
      else unresolved.push(token)
    }
  }
  return { owners, unresolved, rules }
}

/** A placeholder word in any hyphen/slash segment of a handle, lowercased. */
function isPlaceholderHandle(handle: string): boolean {
  const bare = handle.replace(/^@/, '').toLowerCase()
  return bare.split(/[-_/.]+/).some((segment) => segment !== '' && PLACEHOLDER_HANDLE_SEGMENTS.has(segment))
}

/**
 * A placeholder email address: a reserved TLD, or a placeholder word in the local part.
 *
 * The local part only, because the domain is where real organisations live -- matching
 * placeholder words across the whole address flagged real addresses like
 * `security@replaceme-corp.com`'s innocent cousins for no reason.
 */
function isPlaceholderAddress(address: string): boolean {
  const lower = address.toLowerCase()
  if (RESERVED_TLDS.some((tld) => lower.endsWith(tld))) return true
  const local = lower.split('@')[0] ?? ''
  return local.split(/[-_.]+/).some((segment) => segment !== '' && PLACEHOLDER_HANDLE_SEGMENTS.has(segment))
}

const CODEOWNERS: Rule = {
  id: 'CODEOWNERS',
  layer: 'governance',
  severity: 'medium',
  title: 'CODEOWNERS present',
  order: 50,
  evaluate(ctx) {
    const path = ctx.profile.docs.codeowners
    if (path === null) {
      return warn(
        'No CODEOWNERS. Review routing (including the extra reviewers a risky PR needs) has to be manual.',
        [],
        derived('CODEOWNERS', 'Add CODEOWNERS so review routing is automatic', 0.7),
      )
    }
    const body = ctx.codeowners
    if (body === null) return pass('CODEOWNERS present', [path])

    const { owners, unresolved, rules } = classifyCodeownerOwners(body)
    const handles = owners.filter((o) => o.startsWith('@'))
    const emails = owners.filter((o) => !o.startsWith('@'))

    if (handles.length === 0 && emails.length === 0) {
      if (unresolved.length > 0) {
        return warn(
          `CODEOWNERS names ${unresolved.length} owner(s) GitHub cannot resolve (${[...new Set(unresolved)].slice(0, 3).join(', ')}). It requires @user, @org/team-name or an email address, so those rules route nothing.`,
          [path],
          derived('CODEOWNERS', 'Prefix each owner with @, or use an email address', 0.8),
        )
      }
      return warn(
        'CODEOWNERS contains no owner, so it routes nothing. Every line is a comment, blank, or a path with no owner after it.',
        [path],
        derived('CODEOWNERS', 'Give each rule a real owner handle', 0.8),
      )
    }
    // A placeholder anywhere among the real owners is worth naming, but only those: printing
    // the real owners next to a warning about placeholders teaches a reader to distrust the
    // rule's evidence.
    const placeholders = owners.filter((o) => isPlaceholderHandle(o) || isPlaceholderAddress(o))
    if (placeholders.length === owners.length) {
      // Every owner is scaffolding, so the file is a template. Reported as a warning rather
      // than a pass, because it becomes correct the moment real owners replace them, and as
      // a failure because *today* it routes nothing while looking configured.
      return warn(
        `CODEOWNERS is a template: every owner is a placeholder (${placeholders.join(', ')}). GitHub does not fail on an unknown owner -- it falls back to whoever can review, so this behaves like no CODEOWNERS at all.`,
        [path],
        derived('CODEOWNERS', 'Replace the placeholder owners with real users or teams', 0.9),
      )
    }
    if (placeholders.length > 0) {
      return warn(
        `Some CODEOWNERS rules still point at placeholders (${placeholders.join(', ')}); those paths fall back to the default reviewer.`,
        [path],
        derived('CODEOWNERS', 'Replace the remaining placeholder owners', 0.7),
      )
    }
    if (unresolved.length > 0) {
      return warn(
        `${[...new Set(owners)].join(', ')} route(s) resolve, but ${unresolved.length} owner token(s) (${[...new Set(unresolved)].slice(0, 3).join(', ')}) do not: GitHub needs @user, @org/team-name or an email address.`,
        [path],
        derived('CODEOWNERS', 'Prefix every owner with @, or use an email address', 0.7),
      )
    }
    const distinct = [...new Set(owners)]
    return pass(`${distinct.length} distinct owner(s) across ${rules} rule(s): ${distinct.join(', ')}`, [path])
  },
}

const PR_TEMPLATE: Rule = {
  id: 'PR_TEMPLATE',
  layer: 'governance',
  severity: 'low',
  title: 'PR template present',
  order: 51,
  evaluate(ctx) {
    if (ctx.profile.docs.prTemplate !== null) return pass('PR template present', [ctx.profile.docs.prTemplate])
    return warn('No PR template', [], derived('.github/pull_request_template.md', 'Add a PR template', 0.6))
  },
}

const ISSUE_TEMPLATE: Rule = {
  id: 'ISSUE_TEMPLATE',
  layer: 'governance',
  severity: 'low',
  title: 'Issue template present',
  order: 52,
  evaluate(ctx) {
    if (ctx.profile.docs.issueTemplate !== null) return pass('Issue template present', [ctx.profile.docs.issueTemplate])
    return warn('No issue template', [], derived('.github/ISSUE_TEMPLATE.md', 'Add an issue template', 0.5))
  },
}

const CONTRIBUTING: Rule = {
  id: 'CONTRIBUTING',
  layer: 'governance',
  severity: 'info',
  title: 'CONTRIBUTING present',
  order: 53,
  evaluate(ctx) {
    if (ctx.profile.docs.contributing !== null) return pass('CONTRIBUTING present', [ctx.profile.docs.contributing])
    return warn('No CONTRIBUTING document', [], null)
  },
}

const SECURITY_MD: Rule = {
  id: 'SECURITY_MD',
  layer: 'governance',
  severity: 'low',
  title: 'SECURITY policy present',
  order: 54,
  evaluate(ctx) {
    const path = ctx.profile.docs.security
    if (path === null) return warn('No SECURITY.md', [], null)
    const body = ctx.security
    if (body === null) return pass('SECURITY.md present', [path])

    // A security contact nobody monitors is worse than none: a researcher who reports a real
    // vulnerability and gets silence concludes the project is not worth reporting to, and
    // that conclusion is hard to undo. So a file whose address is still a placeholder is not
    // a policy yet, however official it looks.
    const addresses = [...body.matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g)].map((m) => m[0])
    // A reporting channel is not an address. GitHub's own SECURITY.md template points at the
    // private advisories page and GitLab at confidential issues, and both are monitored by
    // construction -- so a policy with no email address is often a *good* policy, and calling
    // it "nowhere to report a vulnerability" is a confident claim about the world that no
    // regex can support.
    const channel =
      /advisories\/new|security\/advisories|private vulnerabilit|confidential issue|security report|responsible disclosure/i.test(
        body,
      )
    if (addresses.length === 0) {
      if (channel) {
        return pass('SECURITY.md points reports at a private reporting channel, and names no address', [path])
      }
      return warn(
        'SECURITY.md names no contact address and no private reporting channel, so this report cannot say where a vulnerability would go.',
        [path],
        derived('SECURITY.md', 'Add a monitored security contact address or a private reporting channel', 0.8),
      )
    }
    const placeholders = addresses.filter(isPlaceholderAddress)
    if (placeholders.length === addresses.length) {
      return warn(
        `SECURITY.md still points at a placeholder address (${placeholders.join(', ')}). Reports sent there are not read.`,
        [path],
        derived('SECURITY.md', 'Replace the placeholder with a monitored address', 0.9),
      )
    }
    if (placeholders.length > 0) {
      return warn(
        `SECURITY.md lists a placeholder address (${placeholders.join(', ')}) alongside a real one; verify which one is monitored.`,
        [path],
        derived('SECURITY.md', 'Remove the placeholder address', 0.7),
      )
    }
    return pass(`Reports go to ${addresses.join(', ')}`, [path])
  },
}

const LICENSE: Rule = {
  id: 'LICENSE',
  layer: 'governance',
  severity: 'info',
  title: 'License present',
  order: 55,
  evaluate(ctx) {
    if (ctx.profile.docs.license !== null) return pass('License present', [ctx.profile.docs.license])
    return warn('No LICENSE file', [], null)
  },
}

const GITIGNORE_ENV: Rule = {
  id: 'GITIGNORE_ENV',
  layer: 'governance',
  severity: 'high',
  title: '.env files are gitignored',
  order: 56,
  evaluate(ctx) {
    if (!ctx.profile.files.includes('.gitignore'))
      return na('No .gitignore (repo is not Git-managed, or ignores nothing)')
    const hasEnv = ctx.profile.files.some((f) => /(^|\/)\.env(\..+)?$/.test(f))
    if (!hasEnv) return pass('No .env files present', ['.gitignore'])
    return warn(
      '.env-like files are tracked by git',
      ctx.profile.files.filter((f) => /(^|\/)\.env/.test(f)).slice(0, 3),
      {
        kind: 'manual',
        origin: 'derived',
        summary: 'Remove .env from git and add it to .gitignore',
        confidence: 0.95,
      },
    )
  },
}

const ENV_EXAMPLE: Rule = {
  id: 'ENV_EXAMPLE',
  layer: 'governance',
  severity: 'low',
  title: 'Environment variables documented',
  order: 57,
  evaluate(ctx) {
    const hasExample = ctx.profile.files.some((f) => /\.env\.example$|\.env\.sample$|\.env\.template$/.test(f))
    const referencesEnv =
      ctx.instructionsText.includes('.env') ||
      ctx.profile.files.some((f) => /process\.env|os\.environ|System\.getenv/.test(f))
    if (!referencesEnv) return na('No environment variable usage detected')
    if (hasExample)
      return pass(
        'Environment variables documented',
        ctx.profile.files.filter((f) => /\.env\.example$/.test(f)),
      )
    return warn(
      'Environment variables are used but no .env.example documents them',
      [],
      derived('.env.example', 'Add .env.example listing required variables with no real values', 0.8),
    )
  },
}

/** Secret scanning is filename-and-pattern based in M1; entropy scanning lands later. */
/**
 * Path segments that mean "sample data, not the product".
 *
 * A `.env`, a `.pem` or a private key under one of these is a *fixture* -- a test that
 * proves the code handles a credential, or a playground that exercises env parsing. This
 * list exists because the first audit of ten real repositories failed SECRET_SCAN on six of
 * them, every time on exactly this: expired test certificates under `tests/certs`, a
 * `.env` under `tests/test_apps`, a `.env` per playground in a bundler's fixture tree. A
 * rule that fires on every mature repository teaches its reader to ignore it, which costs
 * more than the one real leak it might catch.
 *
 * `docs` is deliberately **not** here: sample files in documentation are common, but a
 * credential committed under `docs/` is still a leak worth failing on.
 */
const TEST_DATA_SEGMENTS: ReadonlySet<string> = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'testing',
  'testdata',
  'test-data',
  'fixture',
  'fixtures',
  '__fixtures__',
  'playground',
  'playgrounds',
  'example',
  'examples',
  'sample',
  'samples',
])

function isTestDataPath(path: string): boolean {
  return path.split('/').some((segment) => TEST_DATA_SEGMENTS.has(segment.toLowerCase()))
}

/**
 * Credential files that are only suspicious by *content*.
 *
 * A committed `.npmrc` is not a leak: it usually holds a registry URL and a scope. It
 * becomes one the moment it contains an auth token, so this reads the file and decides
 * rather than guessing from the name. (`.netrc` and `.pypirc` are *meant* to hold
 * credentials, so those stay filename-based.)
 *
 * `always-auth` is deliberately absent: it is a boolean flag, not a credential, and older CI
 * configurations set it with no token in sight. Treating it as one produced a false positive
 * on a file that contained no secret at all.
 */
function npmrcHasToken(root: string, path: string, ctx: RuleContext): boolean {
  const text = readRepoText(root, path, ctx)
  // Unreadable is not evidence of a token, and guessing "secret" on an unreadable file
  // is the same false positive by another route.
  return text === null ? false : /(_authToken|_auth\s*=|_password\s*=)/i.test(text)
}

/**
 * What a `.pem`/`.key` file actually holds.
 *
 * Found by auditing plausible/analytics, which was failed by SECRET_SCAN for
 * `priv/paddle.pem` and `priv/paddle_sandbox.pem`. Both are Paddle's *webhook* public keys,
 * committed on purpose: a webhook receiver verifies a signature with the sender's public key,
 * so publishing it is the entire point. Both files contain one `PUBLIC KEY` block and
 * nothing else.
 *
 * The extension cannot tell the two apart. `paddle.pem` and a leaked `paddle.key` have the
 * same name shape, and anvil asserted a credential was committed without opening either --
 * which is the failure the second review pass recorded for this exact rule, in the opposite
 * direction: the first pass had it dismissing files by path, the fix made content decide, and
 * the remaining path-based arm is PEM.
 *
 * The asymmetry is deliberate. Only a positively identified *public* block clears a file.
 * A private key of any kind fails, an unrecognised or binary body stays flagged because
 * nothing proved otherwise, and an unreadable file is reported as unreadable rather than as
 * a secret.
 */
function pemClassification(
  root: string,
  path: string,
  ctx: RuleContext,
): 'private' | 'public' | 'opaque' | 'unreadable' {
  const text = readRepoText(root, path, ctx)
  if (text === null) return 'unreadable'
  // Checked before the public arm on purpose: a bundle holding a certificate *and* a private
  // key is a secret, and the certificate must not launder it.
  if (/-----BEGIN (?:[A-Z0-9 ]*)PRIVATE KEY-----/.test(text)) return 'private'
  const blocks = [...text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----/g)].map((m) => m[1] as string)
  if (blocks.length === 0) return 'opaque'
  // A public key and a certificate are both publishable material.
  if (blocks.every((b) => /^(?:PUBLIC KEY|CERTIFICATE|TRUSTED CERTIFICATE)$/.test(b))) {
    return 'public'
  }
  return 'opaque'
}

const SECRET_SCAN: Rule = {
  id: 'SECRET_SCAN',
  layer: 'governance',
  severity: 'high',
  title: 'No obvious committed secrets',
  order: 58,
  evaluate(ctx) {
    const shaped = ctx.profile.files.filter((f) =>
      /(^|\/)\.env(\.(local|production|prod|secret))?$|\.(pem|p12|pfx|key|keystore)$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)$|(^|\/)\.npmrc$|(^|\/)\.pypirc$|(^|\/)\.netrc$/.test(
        f,
      ),
    )

    // Split what a credential file *looks like* from what it *is*: a fixture under a test
    // path, or a config file with no token in it, is not a committed secret.
    //
    // **The content check runs first, and the order is load-bearing.** Deciding by path
    // first would let a real `_authToken` sitting in `examples/app/.npmrc` be dismissed as
    // a fixture -- and then the pass detail would assert "no committed secrets" about a file
    // nobody opened. A rule that says a credential is absent after not looking at it is the
    // most dangerous output this tool can produce, so a file whose content decides whether
    // it is a secret is always read.
    const fixtures: string[] = []
    const uninspected: string[] = []
    const tokenFree: string[] = []
    const publishable: string[] = []
    const real: string[] = []
    for (const file of shaped) {
      if (/(^|\/)\.npmrc$/.test(file)) {
        if (npmrcHasToken(ctx.profile.root, file, ctx)) real.push(file)
        else tokenFree.push(file)
        continue
      }
      if (isTestDataPath(file)) {
        // A fixture's content is not inspected, so the finding must not claim it was.
        uninspected.push(file)
        continue
      }
      if (/\.(pem|key)$/.test(file)) {
        // After the test-path exemption, so a committed fixture key is still reported as a
        // fixture rather than as a leak -- the second pass decided that on purpose. Every
        // other `.pem`/`.key` is opened before it is judged.
        const kind = pemClassification(ctx.profile.root, file, ctx)
        if (kind === 'private') real.push(file)
        else if (kind === 'public') publishable.push(file)
        else if (kind === 'unreadable') uninspected.push(file)
        else real.push(file) // opaque: nothing proved it publishable, so nothing clears it
        continue
      }
      real.push(file)
    }
    fixtures.push(...tokenFree, ...uninspected, ...publishable)

    if (real.length === 0) {
      const noted = [...new Set(fixtures)].slice(0, 4)
      const detail =
        noted.length === 0
          ? 'No secret-shaped files tracked'
          : [
              'No committed secret found in the tracked secret-shaped files.',
              tokenFree.length > 0 ? `${tokenFree.length} of them hold config with no auth token` : '',
              publishable.length > 0
                ? `${publishable.length} hold a public key or certificate, which is published by design`
                : '',
              uninspected.length > 0
                ? `${uninspected.length} sit in a test/sample path and were not content-inspected`
                : '',
              `Files: ${noted.join(', ')}${fixtures.length > noted.length ? ', ...' : ''}`,
            ]
              .filter((part) => part !== '')
              .join(' ')
      return pass(detail, noted)
    }
    return fail(
      `${real.length} secret-shaped file(s) tracked in git: ${real.slice(0, 4).join(', ')}`,
      real.slice(0, 6),
      {
        kind: 'manual',
        origin: 'derived',
        summary: 'Remove these from git, rotate any real credentials, and gitignore them',
        confidence: 0.9,
      },
    )
  },
}

/**
 * RISK_MAP: is the blast radius documented?
 *
 * The risk map is computed in the profile; this rule only asks whether the repo or its
 * instructions acknowledge it. Acting on it (risk checklists in PR bodies) is M6.
 */
const RISK_MAP: Rule = {
  id: 'RISK_MAP',
  layer: 'governance',
  severity: 'medium',
  title: 'High-risk paths identified',
  order: 59,
  evaluate(ctx) {
    const high = ctx.profile.risk.filter((r) => r.level === 'high')
    if (high.length === 0) return na('No high-risk paths detected')
    const text = ctx.instructionsText.toLowerCase()
    const mentioned = high.filter((r) => text.includes(r.reason.toLowerCase().split(' ')[0] ?? '')).length
    if (mentioned === 0) {
      return warn(
        `${high.length} high-risk path pattern(s) detected but not mentioned in the instructions. An agent will edit them with the same care as a typo fix.`,
        high.map((r) => r.glob),
        derived('AGENTS.md', 'Document which paths are high-risk and need extra review', 0.75),
      )
    }
    return pass(
      `${high.length} high-risk patterns, ${mentioned} acknowledged in instructions`,
      high.map((r) => r.glob),
    )
  },
}

export const RULES: readonly Rule[] = [
  AGENTS_FILE,
  AGENTS_COMMANDS,
  VERIFY_DOC_COVERAGE,
  INSTRUCTION_BUDGET,
  ARCH_DOC,
  MODULE_MAP,
  CONVENTIONS,
  BUILD,
  TEST,
  TEST_FAST,
  LINT,
  FORMAT,
  TYPECHECK,
  CI,
  CI_PARITY,
  LOCKFILE,
  PRECOMMIT,
  INSTALL_DOC,
  PLAYBOOK,
  MCP,
  STYLE_GUIDE,
  AGENT_CONFIG,
  CODEOWNERS,
  PR_TEMPLATE,
  ISSUE_TEMPLATE,
  CONTRIBUTING,
  SECURITY_MD,
  LICENSE,
  GITIGNORE_ENV,
  ENV_EXAMPLE,
  SECRET_SCAN,
  RISK_MAP,
].sort((a, b) => a.order - b.order)

export { install }
