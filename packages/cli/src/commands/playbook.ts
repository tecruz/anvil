/**
 * `anvil playbook` -- inspect the registry, discover what is new, and check it for rot.
 *
 * Four subcommands, and the split is deliberate:
 *
 *   - `list` and `show` are **offline and read-only**. They answer "what guidance does
 *     anvil have for this technology, and where did it come from", which is the question
 *     `plan` answers from the other end. Cheap, deterministic, always available.
 *
 *   - `discover` is the one command that **writes**, and what it writes is a cache in the
 *     user's home directory -- never `registry/playbooks/`, which stays hand-maintained.
 *     `--propose` prints YAML instead of installing anything.
 *
 *   - `check` is the mitigation the plan's risk table promised and never built: it
 *     validates the registry, and with `--probe` (on by default when online) it asks the
 *     network whether every URL is still there. The plan also said it validates "version
 *     ranges"; the schema has no version-range field, so there is nothing to validate and
 *     the promise is narrowed rather than faked.
 *
 * Exit codes: 0 clean, 6 (threshold) when something is wrong, 2 for usage. A rot check that
 * always exits 0 is a report, not a check. `discover` does not use 6: a source being
 * unreachable is a partial result, not a failed run.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { AnvilError, ErrorCode, ExitCode, type FlagSpecs, parseCliArgs, renderTable } from '@anvil/core'
import {
  BUILTIN_PLAYBOOK_SOURCE,
  type CheckReport,
  checkPlaybooks,
  checkStructure,
  loadPlaybooks,
  type Playbook,
  type Problem,
  type ProblemLevel,
  parsePlaybook,
  userPlaybookDir,
} from '@anvil/playbooks'
import { runDiscover } from './discover.ts'
import type { Command, CommandContext } from './types.ts'

const SUBCOMMANDS = ['list', 'show', 'check', 'add', 'discover'] as const
type Subcommand = (typeof SUBCOMMANDS)[number]

/**
 * The most a fetched playbook may be, in bytes.
 *
 * A playbook is a few kilobytes of hand-written YAML. A cap is not about politeness to the
 * server: without one, `anvil playbook add <url>` is an unbounded download that a mistyped
 * link can turn into a multi-gigabyte fetch into memory.
 */
const MAX_PLAYBOOK_BYTES = 256 * 1024

function load(env: NodeJS.ProcessEnv = process.env): { playbooks: Playbook[]; warnings: string[] } {
  return loadPlaybooks(env)
}

/** A playbook's resources, flattened for display, with the section each came from. */
function resourceRows(playbook: Playbook): Array<[string, string, string]> {
  const groups: Array<[string, Array<{ label: string; url: string }>]> = [
    ['doc', playbook.official.docs],
    ['skill', playbook.official.skills],
    ['agent', playbook.official.agents],
    ['mcp', playbook.official.mcp],
    ['style', playbook.official.styleGuides],
    ['migration', playbook.official.migrationGuides],
    ['community', playbook.community],
  ]
  const rows: Array<[string, string, string]> = []
  for (const [kind, list] of groups) {
    for (const r of list) rows.push([kind, r.label, r.url])
  }
  return rows
}

function parseCount(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  const n = Number.parseInt(String(value), 10)
  if (!Number.isFinite(n) || n < 1) {
    throw new AnvilError(ErrorCode.Usage, `Invalid --${name}: ${String(value)}`, {
      hint: 'Expected a positive integer.',
    })
  }
  return n
}

const FLAGS: FlagSpecs = {
  json: { type: 'boolean', short: 'j' },
  help: { type: 'boolean', short: 'h' },
  id: { type: 'string' },
  offline: { type: 'boolean' },
  // Declared because the help text and the plan both document it, and an option the tool
  // advertises but does not accept is a usage error the reader hits on their first try.
  // Probing is on by default when online; `--probe` states that explicitly, and wins over
  // `--offline` because it is the more specific request.
  probe: { type: 'boolean' },
  concurrency: { type: 'string' },
  timeout: { type: 'string' },
  warnings: { type: 'boolean' },
  force: { type: 'boolean' },
  refresh: { type: 'boolean' },
  'local-only': { type: 'boolean' },
  propose: { type: 'boolean' },
  all: { type: 'boolean' },
  limit: { type: 'string' },
}

export const playbookCommand: Command = {
  name: 'playbook',
  summary: 'Inspect the playbook registry, discover new resources, and check it for rot.',
  usage: 'anvil playbook <list|show|check|add|discover> [flags]',
  details: [
    'list       every playbook, where it came from, and what it matches',
    'show       one playbook in full, with every resource and its url',
    'check      validate the registry; with --probe, whether every url still resolves',
    'add        install a playbook from a file or an https url, into your own directory',
    'discover   look for agent tooling and community resources a playbook does not list yet',
    '',
    'check is the mitigation for playbook rot. It exits 6 when something is wrong, so it',
    'is usable as a CI gate rather than a report nobody reads.',
    '',
    'add validates the playbook before writing it, and refuses to replace an existing id',
    'without --force. Your playbooks live in your home directory, never in the repository',
    'you are standing in: a company playbook is shared by being installed, not by being',
    "committed to someone else's project.",
    '',
    'discover answers what a curated registry cannot: what has the ecosystem published since',
    'a human last edited the file. It writes a cache under ~/.anvil/cache/discovery and',
    'never touches registry/playbooks/. --propose prints the additions as YAML for you to',
    'merge by hand. Results feed `plan` and `brief`, ranked below curated entries and',
    'labelled live, so a fetched suggestion never outranks one a person reviewed. A fresh',
    'cache is reused; --refresh asks for a new answer, and --local-only merges its partial',
    'view into the cache instead of replacing it.',
    '',
    '--offline            skip the network; run only the structural checks',
    '--probe              force the url probes (the default unless --offline)',
    '--concurrency <n>    parallel url probes (default 6)',
    '--timeout <ms>       per-request timeout (default 15000)',
    '--warnings           exit non-zero on warnings as well as errors',
    '--force              overwrite an existing playbook with the same id',
    '--id <playbook-id>   name the playbook by flag instead of position (show, discover)',
    '',
    'discover flags:',
    '--refresh            ignore the cache and fetch again',
    '--local-only         scan installed agent skills only; never touch the network',
    '--offline            the same as --local-only here: the network sources are skipped',
    '--propose            print the proposed YAML instead of writing the cache',
    "--all                every playbook, not just this repository's",
    '--limit <n>          cap the proposals printed (default 5 playbooks)',
  ].join('\n'),
  flags: FLAGS,

  async run(ctx: CommandContext, rawArgs) {
    const args = parseCliArgs(rawArgs, playbookCommand.flags)
    const sub = (args.positionals[0] ?? 'list') as Subcommand
    if (!SUBCOMMANDS.includes(sub)) {
      throw new AnvilError(ErrorCode.Usage, `Unknown playbook subcommand: ${sub}`, {
        hint: `Expected one of: ${SUBCOMMANDS.join(', ')}`,
      })
    }

    const { playbooks, warnings } = load()

    if (sub === 'discover') {
      const id = args.positionals[1]
      const flagId = typeof args.values.id === 'string' ? args.values.id : undefined
      return runDiscover(ctx, playbooks, id ?? flagId, args.values)
    }

    if (sub === 'list') return runList(ctx, playbooks, warnings)
    if (sub === 'show') {
      // The id may be positional (`show terraform`) or a flag (`show --id terraform`);
      // accepting only one of them is the kind of small friction that makes people guess.
      const positional = args.positionals[1]
      const flag = typeof args.values.id === 'string' ? args.values.id : undefined
      return runShow(ctx, playbooks, flag ?? positional)
    }
    if (sub === 'add') {
      const source = args.positionals[1]
      if (source === undefined) {
        throw new AnvilError(ErrorCode.Usage, 'playbook add needs a path or url', {
          hint: 'e.g. `anvil playbook add ./acme.yaml` or `anvil playbook add https://example.com/acme.yaml`',
        })
      }
      return runAdd(ctx, playbooks, source, args.values.force === true, process.env)
    }
    return runCheck(ctx, playbooks, warnings, args.values)
  },
}

interface AddResult {
  id: string
  path: string
  replaced: boolean
  resources: number
}

/**
 * Install a playbook from a file or an https URL into the user's own directory.
 *
 * The order is the whole design: obtain, **validate, then write**. A playbook is executable
 * configuration -- its globs decide which files the tool calls high risk, and its verify
 * commands are what a crew runs -- so installing an unvalidated one is installing untested
 * behaviour. Validation happens before anything touches the filesystem, and a failure names
 * the path in the file so the error is actionable.
 */
async function runAdd(
  ctx: CommandContext,
  existing: readonly Playbook[],
  source: string,
  force: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<undefined> {
  const isUrl = /^https?:\/\//i.test(source)
  let text: string
  let origin: string

  if (isUrl) {
    if (!/^https:\/\//i.test(source)) {
      throw new AnvilError(ErrorCode.Usage, `Refusing to fetch a playbook over http: ${source}`, {
        hint: 'Use https. The playbook becomes trusted configuration, and it is fetched over a network anvil does not control.',
      })
    }
    ;({ text, origin } = await fetchPlaybook(source))
  } else {
    const path = isAbsolute(source) ? source : resolve(process.cwd(), source)
    if (!existsSync(path)) {
      throw new AnvilError(ErrorCode.Usage, `No such file: ${path}`, {
        hint: 'Pass a path to a .yaml playbook, or an https URL.',
      })
    }
    // `existsSync` passes for a directory, and a user typo is a usage error rather than a
    // bug in anvil: the raw EISDIR used to escape as INTERNAL/70, which tells a newcomer the
    // tool is broken when they passed a folder to a command that wants a file.
    text = readFileOrFail(path, 'read')
    if (Buffer.byteLength(text) > MAX_PLAYBOOK_BYTES) {
      throw new AnvilError(ErrorCode.Usage, `Playbook is larger than ${MAX_PLAYBOOK_BYTES} bytes: ${path}`)
    }
    origin = path
  }

  // `parsePlaybook` throws with every issue, and throws on anything outside the supported
  // YAML subset, so this is the gate: nothing is written until the document is a playbook.
  const playbook = parsePlaybook(text, origin)

  // The structural half of `playbook check` is the same gate, and running it here is what
  // stops `add` from installing a registry that `check` immediately calls broken -- a
  // resource URL over http, a `file://` path, an empty title. It is offline and
  // deterministic, so it cannot cry wolf about the network, and the URLs it rejects would
  // otherwise be *probed by default* on the next `playbook check`, which turns installing a
  // company playbook into an outbound request to whatever host it names.
  const structural = checkStructure([playbook]).filter((p) => p.level === 'error')
  if (structural.length > 0) {
    throw new AnvilError(
      ErrorCode.Usage,
      `That playbook is not installable: ${structural.map((p) => `${p.where} ${p.message}`).join('; ')}`,
      {
        hint: `Fix it, or install with --force if you are deliberately shipping it anyway. ${structural[0]?.fix ?? ''}`.trim(),
        details: { problems: structural },
      },
    )
  }

  const clash = existing.find((p) => p.id === playbook.id)
  const dir = userPlaybookDir(env)
  if (clash !== undefined) {
    // Precedence is built-ins -> user directory -> `$ANVIL_PLAYBOOKS`, later winning. Writing
    // to the user directory while a *higher* layer owns the id installs a file the loader
    // will never read, so there is no version of this that succeeds -- refused even with
    // --force, because the whole point of `add` is a playbook that is active afterwards.
    if (clash.source !== undefined && !isInside(dir, clash.source) && clash.source !== BUILTIN_PLAYBOOK_SOURCE) {
      throw new AnvilError(ErrorCode.Usage, `"${playbook.id}" is already provided by ${clash.source}`, {
        hint: `$ANVIL_PLAYBOOKS takes precedence over your own directory, so installing this there would write a file that is never read. Edit ${clash.source}, or install this one under a different id.`,
        details: { id: playbook.id, existingSource: clash.source },
      })
    }
    if (!force) {
      throw new AnvilError(ErrorCode.Usage, `A playbook with id "${playbook.id}" is already installed`, {
        hint: `It came from ${
          clash.source ?? 'the built-in registry'
        }. Re-run with --force to replace it, or edit that file.`,
        details: { id: playbook.id, existingSource: clash.source ?? 'built-in' },
      })
    }
  }

  mkdirOrFail(dir, 'create')
  // The filename is the id, which the schema already constrains to lowercase
  // alphanumerics and hyphens -- so it cannot escape the directory or collide on a
  // case-insensitive filesystem in a way the id check would miss.
  const target = join(dir, `${playbook.id}.yaml`)
  writeFileOrFail(target, text)

  const result: AddResult = {
    id: playbook.id,
    path: target,
    replaced: clash !== undefined,
    resources: resourceRows(playbook).length,
  }
  const data = { schemaVersion: 1, added: result }
  ctx.out(data, () => {
    const s = ctx.style
    return [
      `${s.green(result.replaced ? 'replaced' : 'installed')} ${result.id}`,
      `  ${result.path}`,
      `  ${result.resources} resource(s), priority ${playbook.priority}`,
      '',
      s.dim(`It is active immediately. \`anvil playbook show ${result.id}\` to read it back.`),
    ].join('\n')
  })
  return undefined
}

/**
 * Filesystem failures as usage errors.
 *
 * Every one of these is something a user did -- a path that is a directory, a home directory
 * that is read-only, a name the filesystem refuses -- so reporting them as `INTERNAL` exit
 * 70 ("Bug in anvil. Report it") is both wrong and the fastest way to train a reader to
 * ignore the error class that matters.
 */
function readFileOrFail(path: string, verb: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    throw new AnvilError(
      ErrorCode.Usage,
      `Cannot ${verb} ${path}: ${err instanceof Error ? err.message : String(err)}`,
      {
        hint: 'Check the path is a readable .yaml file, and that it is a file rather than a directory.',
      },
    )
  }
}

function mkdirOrFail(path: string, verb: string): void {
  try {
    mkdirSync(path, { recursive: true })
  } catch (err) {
    throw new AnvilError(
      ErrorCode.Usage,
      `Cannot ${verb} ${path}: ${err instanceof Error ? err.message : String(err)}`,
      { hint: 'Check your home directory is writable.' },
    )
  }
}

function writeFileOrFail(path: string, text: string): void {
  try {
    writeFileSync(path, text, 'utf8')
  } catch (err) {
    throw new AnvilError(ErrorCode.Usage, `Cannot write ${path}: ${err instanceof Error ? err.message : String(err)}`, {
      hint: 'Check the path is writable and within any length limit your filesystem has.',
    })
  }
}

/** True when `file` resolves inside `dir`. Both are expected to be absolute. */
function isInside(dir: string, file: string): boolean {
  const rel = relative(resolve(dir), resolve(file))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Fetch a playbook over https, with a timeout and a cap enforced *while streaming*.
 *
 * Three things the obvious implementation gets wrong, all of them found by reading what the
 * code actually did rather than what it meant to do:
 *
 *  1. `content-length` is advisory. A chunked response, or any server that omits the header,
 *     reaches the body unread -- so the cap is enforced by counting bytes as they arrive and
 *     aborting, not by measuring a buffer that is already in memory. The 15s timeout bounds
 *     the *time*, not the size, and a fast connection fills gigabytes in that window.
 *  2. The scheme check has to happen on the *final* URL. `https://…` answering `302` to
 *     `http://…` is followed by default, and the content that comes back is installed as
 *     trusted configuration. Checking the string the user typed is not the same check.
 *  3. A `200` with a body that is not YAML fails in `parsePlaybook`, which is the right place
 *     for that error, so nothing here tries to be clever about content types.
 */
async function fetchPlaybook(url: string): Promise<{ text: string; origin: string }> {
  let response: Response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
      headers: { 'user-agent': 'anvil-playbook-add', accept: 'text/yaml, text/plain, */*' },
    })
  } catch (err) {
    throw new AnvilError(
      ErrorCode.Usage,
      `Could not fetch ${url}: ${err instanceof Error ? err.message : String(err)}`,
      {
        hint: 'Check the URL and your network. Anvil has a 15s timeout on this request.',
      },
    )
  }
  if (response.status !== 200) {
    throw new AnvilError(ErrorCode.Usage, `Could not fetch ${url}: HTTP ${response.status}`, {
      hint: 'The URL must resolve to the playbook YAML itself, not to a page linking to it.',
    })
  }
  const finalUrl = response.url === '' ? url : response.url
  if (!/^https:\/\//i.test(finalUrl)) {
    throw new AnvilError(ErrorCode.Usage, `Refusing to accept a playbook redirected off https: ${url} -> ${finalUrl}`, {
      hint: 'A playbook becomes trusted configuration; fetch it over https all the way.',
    })
  }

  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_PLAYBOOK_BYTES) {
    throw new AnvilError(ErrorCode.Usage, `Refusing a ${declared}-byte playbook: ${url}`, {
      hint: `A playbook is a few kB. The cap is ${MAX_PLAYBOOK_BYTES} bytes.`,
    })
  }

  const body = response.body
  if (body === null) {
    // No streaming body to read (an injected or stubbed fetch). Buffer it, then measure.
    const text = await response.text()
    if (Buffer.byteLength(text) > MAX_PLAYBOOK_BYTES) {
      throw new AnvilError(ErrorCode.Usage, `Refusing a playbook larger than ${MAX_PLAYBOOK_BYTES} bytes: ${url}`)
    }
    return { text, origin: finalUrl }
  }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    const buf = Buffer.from(chunk)
    total += buf.length
    if (total > MAX_PLAYBOOK_BYTES) {
      await body.cancel().catch(() => {})
      throw new AnvilError(ErrorCode.Usage, `Refusing a playbook larger than ${MAX_PLAYBOOK_BYTES} bytes: ${url}`, {
        hint: `Stopped reading at the cap. A playbook is a few kB; a ${declared || 'large'}-byte response is not one.`,
      })
    }
    chunks.push(buf)
  }
  return { text: Buffer.concat(chunks).toString('utf8'), origin: finalUrl }
}

function runList(ctx: CommandContext, playbooks: readonly Playbook[], warnings: readonly string[]): undefined {
  const rows = playbooks
    .slice()
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
    .map((p) => [
      p.id,
      String(p.priority),
      `${p.match.files.length} file / ${p.match.deps.length} dep`,
      String(resourceRows(p).length),
      p.source ?? 'built-in',
    ])

  const data = {
    schemaVersion: 1,
    count: playbooks.length,
    playbooks: playbooks.map((p) => ({
      id: p.id,
      title: p.title,
      priority: p.priority,
      match: p.match,
      resources: resourceRows(p).length,
      source: p.source ?? 'built-in',
    })),
    warnings: [...warnings],
  }

  ctx.out(data, () => {
    const s = ctx.style
    const out: string[] = []
    out.push(
      `${s.bold('Playbooks')} ${playbooks.length}${warnings.length === 0 ? '' : s.yellow(`  (${warnings.length} warning(s))`)}`,
    )
    out.push('')
    out.push(renderTable(['id', 'prio', 'matches', 'res', 'source'], rows, s))
    if (warnings.length > 0) {
      out.push('')
      out.push(s.yellow('Warnings'))
      for (const w of warnings) out.push(`  ${w}`)
    }
    out.push('')
    out.push(s.dim('Detail: anvil playbook show <id>   Validate: anvil playbook check'))
    return out.join('\n')
  })
  return undefined
}

function runShow(ctx: CommandContext, playbooks: readonly Playbook[], id: string | undefined): undefined {
  if (id === undefined || id === '') {
    throw new AnvilError(ErrorCode.Usage, 'playbook show needs an id', {
      hint: 'Run `anvil playbook list` to see the ids, then `anvil playbook show <id>`.',
    })
  }
  const playbook = playbooks.find((p) => p.id === id)
  if (playbook === undefined) {
    throw new AnvilError(ErrorCode.Usage, `No playbook "${id}"`, {
      hint: 'Run `anvil playbook list` to see the ids.',
    })
  }

  const data = {
    schemaVersion: 1,
    playbook,
    resources: resourceRows(playbook).map(([kind, label, url]) => ({ kind, label, url })),
  }

  ctx.out(data, () => {
    const s = ctx.style
    const out: string[] = []
    out.push(`${s.bold(playbook.title)}  ${s.dim(`(${playbook.id}, priority ${playbook.priority})`)}`)
    out.push('')
    out.push(s.bold('Matches'))
    for (const f of playbook.match.files) out.push(`  file  ${f}`)
    for (const d of playbook.match.deps) out.push(`  dep   ${d}`)
    out.push('')
    if (Object.values(playbook.verify).some((v) => v.length > 0)) {
      out.push(s.bold('Verify commands'))
      for (const [kind, commands] of Object.entries(playbook.verify)) {
        for (const c of commands) out.push(`  ${kind.padEnd(10)} ${c}`)
      }
      out.push('')
    }
    if (playbook.riskGlobs.length > 0) {
      out.push(s.bold('High-risk paths'))
      for (const g of playbook.riskGlobs) out.push(`  ${g}`)
      out.push('')
    }
    if (playbook.conventions.reviewFocus.length > 0) {
      out.push(s.bold('Review focus'))
      for (const f of playbook.conventions.reviewFocus) out.push(`  ${f}`)
      out.push('')
    }
    out.push(s.bold(`Resources (${resourceRows(playbook).length})`))
    out.push(renderTable(['kind', 'label', 'url'], resourceRows(playbook), s))
    const seeds = playbook.discover
    const domains = seeds.officialDomains ?? []
    if (seeds.officialOrgs.length + seeds.keywords.length + seeds.mcp.length + domains.length > 0) {
      out.push('')
      out.push(s.bold('Discovery seeds'))
      if (seeds.officialOrgs.length > 0) out.push(`  orgs      ${seeds.officialOrgs.join(', ')}`)
      if (domains.length > 0) out.push(`  domains   ${domains.join(', ')}`)
      if (seeds.keywords.length > 0) out.push(`  keywords  ${seeds.keywords.join(', ')}`)
      if (seeds.mcp.length > 0) out.push(`  mcp       ${seeds.mcp.join(', ')}`)
      out.push(s.dim('  `anvil playbook discover` searches these; results stay in a cache.'))
    }
    return out.join('\n')
  })
  return undefined
}

async function runCheck(
  ctx: CommandContext,
  playbooks: readonly Playbook[],
  warnings: readonly string[],
  values: Record<string, string | boolean | string[] | undefined>,
): Promise<number | void> {
  // Probing is on by default when online, because a rot check that quietly skips the network
  // is a rot check nobody runs; `--offline` is how a locked-down environment opts out, and
  // `--probe` states the default explicitly (and wins over `--offline`, being the more
  // specific request).
  const offline = values.offline === true
  const probe = values.probe === true ? true : !offline
  const concurrency = parseCount(values.concurrency, 'concurrency')
  const timeout = parseCount(values.timeout, 'timeout')
  const report: CheckReport = await checkPlaybooks(playbooks, {
    probe,
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(timeout === undefined ? {} : { timeoutMs: timeout }),
  })

  // A load warning is a broken playbook file, and unlike a 403 or a timeout it has a right
  // answer on this machine: a typo'd company playbook that fails to parse silently removes
  // its guidance from every plan while the rot gate stays green. So it fails, and the
  // "don't cry wolf" bias that governs the network half does not apply to it.
  const failed = report.counts.error > 0 || warnings.length > 0 || (values.warnings === true && report.counts.warn > 0)
  const data = {
    schemaVersion: 1,
    ok: !failed,
    probed: probe,
    playbooks: playbooks.length,
    urls: report.urls,
    problems: report.problems,
    counts: { ...report.counts, loadWarnings: warnings.length },
    warnings: [...warnings],
  }

  if (failed) {
    // A failure with a full report is the whole point of this command, so the report
    // travels on the failure envelope rather than being printed to stderr and lost.
    const err = new AnvilError(
      ErrorCode.ThresholdNotMet,
      `${report.counts.error} error(s), ${report.counts.warn} warning(s), ${warnings.length} load problem(s) in the playbook registry`,
      {
        hint: 'Fix the dead links and structural errors. `anvil playbook show <id>` for detail, `--warnings` to fail on warnings too.',
        details: { problems: report.problems, loadWarnings: warnings },
      },
    )
    ctx.outFailure(data, err, () => renderCheck(ctx, report, warnings, true, values.warnings === true))
    return ExitCode.Threshold
  }

  ctx.out(data, () => renderCheck(ctx, report, warnings, false, false))
  return undefined
}

function renderCheck(
  ctx: CommandContext,
  report: CheckReport,
  warnings: readonly string[],
  failed: boolean,
  failOnWarnings: boolean,
): string {
  const s = ctx.style
  const out: string[] = []
  const probed = report.urls.some((u) => !u.detail.startsWith('not probed'))

  out.push(
    failed
      ? `${s.red('playbook check failed')}  ${report.counts.error} error(s), ${report.counts.warn} warning(s), ${report.counts.info} note(s)`
      : `${s.green('playbook check clean')}  ${report.counts.warn} warning(s), ${report.counts.info} note(s)`,
  )
  out.push(
    s.dim(`  ${report.urls.length} url(s) ${probed ? 'probed over the network' : 'listed but not probed (offline)'}`),
  )

  if (report.problems.length > 0) {
    out.push('')
    out.push(s.bold('Problems'))
    const order: Record<ProblemLevel, number> = { error: 0, warn: 1, info: 2 }
    const sorted = report.problems
      .slice()
      .sort((a, b) => order[a.level] - order[b.level] || a.where.localeCompare(b.where))
    for (const p of sorted) {
      const mark = p.level === 'error' ? s.red('error') : p.level === 'warn' ? s.yellow('warn ') : s.dim('note ')
      out.push(`  ${mark}  ${s.dim(p.where)}`)
      out.push(`         ${p.message}`)
      if (p.fix !== undefined) out.push(`         ${s.dim(p.fix)}`)
    }
  }

  const gone = report.urls.filter((u) => u.outcome === 'gone')
  const unconfirmed = report.urls.filter((u) => u.outcome === 'unconfirmed')
  if (gone.length > 0 || unconfirmed.length > 0) {
    out.push('')
    out.push(s.bold(`Links (${gone.length} dead, ${unconfirmed.length} unconfirmed)`))
    for (const u of [...gone, ...unconfirmed]) {
      const mark = u.outcome === 'gone' ? s.red('dead') : s.yellow('????')
      out.push(`  ${mark}  ${u.url}`)
      out.push(`        ${s.dim(`${u.detail}  cited by ${u.citedBy.join(', ')}`)}`)
    }
    if (unconfirmed.length > 0) {
      out.push('')
      out.push(
        s.dim(
          '  Unconfirmed is not a failure: 403 from a bot wall, a rate limit, a timeout or a 5xx all land here. Re-run later.',
        ),
      )
    }
  }

  if (warnings.length > 0) {
    out.push('')
    out.push(s.yellow(`Load warnings (${warnings.length})`))
    for (const w of warnings) out.push(`  ${w}`)
  }

  if (!failed && failOnWarnings) {
    out.push('')
    out.push(s.yellow('--warnings was passed and there are warnings'))
  }
  out.push('')
  out.push(
    s.dim(
      'A dead link is a 404 or 410. Everything else is reported, not failed. A playbook that failed to load is failed: an unparseable file is a fact on this machine, not a network wobble.',
    ),
  )
  return out.join('\n')
}

/** Re-exported for the help renderer. */
export const PLAYBOOK_SUBCOMMANDS = SUBCOMMANDS
export type { Problem }
