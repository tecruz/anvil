/**
 * `anvil crew` -- run several tickets in parallel.
 *
 * `crew up` claims N tickets and optionally starts an agent in each worktree; `crew verify`
 * runs every worktree's verification under a concurrency policy the tool will explain.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import {
  AnvilError,
  ErrorCode,
  ExitCode,
  loadConfig,
  parseCliArgs,
  renderTable,
  runProcess,
  tokenizeCommand,
} from '@anvil/core'
import {
  type GitRunner,
  git,
  gitDirFromMetadata,
  noLazyFetchArgs,
  readOnlyGitEnv,
  sameCanonicalPath,
  withDirectoryLock,
} from '@anvil/git'
import { buildProfile, verificationPlan } from '@anvil/profile'
import { requireCapability } from '@anvil/providers'
import type { Ticket, TicketRef } from '@anvil/tickets'
import {
  claimAgentPid,
  claimAgentPidState,
  claimLaunchPending,
  claimStatuses,
  readAgentSession,
  readAgentSessionForPortfolio,
  readClaims,
} from '@anvil/worktrees'
import {
  type CrewVerifyResult,
  crewUp,
  crewVerify,
  mapWithConcurrency,
  probeProcessLiveness,
} from '@anvil/worktrees/crew'
import { formatCost, lookupSessionCosts } from '../cost.ts'
import {
  type DispatchStore,
  findUnresolvedDispatchForTicket,
  withDispatchOperationGuard,
} from '../office/dispatch-store.ts'
import { isPortfolioReadMode } from '../office/environment.ts'
import { boundedTicketRef } from '../office/ticket-ref.ts'
import { ticketProviderFor } from '../tickets.ts'
import {
  type CurrentEvidenceRecord,
  type EvidenceEntry,
  type EvidenceInvalidation,
  isCurrentEvidenceRecord,
  isEvidenceEntry,
  isEvidenceInvalidation,
  isLegacyEvidenceRecord,
  type LegacyEvidenceRecord,
  mergeVerificationRecords,
  planDigestForEntries,
  VERIFICATION_EVIDENCE_MAX_BYTES,
  validCwd,
} from '../verification-evidence.ts'
import { prepareVerificationSnapshot, type VerificationSnapshot, worktreeRootFor } from '../verification-snapshot.ts'
import { recommendForWorktree } from './recommend.ts'
import type { Command, CommandContext } from './types.ts'

const GLOBAL_ONLY = {
  json: { type: 'boolean', short: 'j' },
  help: { type: 'boolean', short: 'h' },
} as const

export const CREW_SUBCOMMANDS = ['up', 'status', 'verify'] as const

/** How long a launching crew waits for a dispatch or release before refusing. */
const DISPATCH_CREW_LOCK_MS = 20_000

/**
 * The coordination a launching crew shares with Office dispatch and release.
 *
 * Exported because it is the production entry point the interprocess regression drives:
 * the same function, not a hand-assembled copy of the guard, wraps `crewUp` in
 * `crewUpFlow`. It resolves any dispatch hold for the tickets before a claim becomes
 * visible, and holds the global dispatch lock until the launched agents and their PID
 * registrations have settled.
 */
export async function withCrewDispatchGuard<T>(
  options: {
    repositoryRoot: string
    tickets: readonly Ticket[]
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
  },
  run: (store: DispatchStore) => Promise<T>,
): Promise<T> {
  return withDispatchOperationGuard(
    {
      repositoryRoot: options.repositoryRoot,
      ...(options.env === undefined ? {} : { env: options.env }),
      timeoutMs: options.timeoutMs ?? DISPATCH_CREW_LOCK_MS,
    },
    async (store) => {
      // Resolve holds before any claim becomes visible or any agent starts. The check is by
      // ticket, because the branch is chosen later and a renamed branch must not hide an
      // earlier dispatch that may still be running.
      for (const ticket of options.tickets) {
        const hold = findUnresolvedDispatchForTicket(store, {
          repositoryRoot: options.repositoryRoot,
          ticket: { provider: ticket.ref.provider, id: ticket.ref.id, key: ticket.ref.key },
        })
        if (hold === null) continue
        if (hold.kind === 'unreadable') {
          throw new AnvilError(
            ErrorCode.PreflightFailed,
            `Refusing to launch a crew: a dispatch block cannot be read (${hold.reason})`,
            { hint: 'Inspect the dispatch store before starting another agent for this ticket.' },
          )
        }
        throw new AnvilError(
          ErrorCode.PreflightFailed,
          `Refusing to launch a crew: dispatch order ${hold.orderId} is ${hold.state}`,
          {
            hint: `Inspect it, then record the outcome: anvil dispatch resolve ${hold.orderId}`,
            details: { orderId: hold.orderId, state: hold.state },
          },
        )
      }
      return run(store)
    },
  )
}

export const crewCommand: Command = {
  name: 'crew',
  summary: 'Claim several tickets at once, start agents, and verify them together.',
  usage: 'anvil crew [up|status|verify] [flags]',
  details: [
    'up       claim N tickets in one command, optionally starting an agent in each',
    'status   every claim, whether its agent is still alive, and what would be lost',
    "verify   run every worktree's verify commands under a concurrency policy",
    '         (no subcommand means status)',
    '',
    'Claims are created one at a time, because `git worktree add` mutates the',
    "repository's shared administrative area. Agents then start in parallel, because each",
    'one only touches its own worktree.',
    '',
    'verify picks its concurrency from the toolchain: Gradle, Maven, npm, pnpm, Yarn and',
    'Bazel all keep mutable state in a shared home-directory cache, so those serialize to',
    'one at a time. Go and Cargo are content-addressed or self-locking, so they run',
    'concurrently. The decision is always printed.',
    '',
    'verify exits 0 when every worktree that ran passed, including an empty or',
    'fully skipped selection (it reports the skips and claims no verification); 6 when',
    'one failed, and 2 when an explicit --key matched no active claim. A mixed request',
    'prints the passing rows but still exits 2 instead of claiming "all worktrees verified".',
    '',
    '--launch          start an agent in each new worktree',
    '                  (the OpenCode launcher only; the optional opencode-anvil plugin',
    '                  is separate and supports OpenCode 2.x, minimum 2.3.0,',
    '                  smoke-tested on 2.3.0)',
    '--runner <r>      agent binary, default `opencode`',
    '--provider <p>    ticket provider for the whole crew: local (default), github or jira',
    '--tickets <a,b>   with `up`: claim these tickets instead of every ticket in todo',
    '--limit <n>       with `up`: cap the number of automatically selected tickets',
    '--prefix <p>      with `up`: branch prefix (default `feat`)',
    '--base <b>        with `up`: branch from this instead of the ticket or default branch',
    '--key <k>         with `verify`: verify only these claim keys (repeatable);',
    '                  an unmatched key is a usage failure (exit 2), while the',
    '                  matching keys still report their own results',
    '--jobs <n>        concurrent verify runs (overrides the cache policy only with --force-parallel)',
    '--force-parallel  ignore the cache policy and use --jobs literally',
    '--record          with `verify`, write bounded revision-bound evidence for the dashboard',
    '--cost            with `status`, show what each agent session cost',
    '',
    'Cost is read from ccusage, which prices the usage logs the agents already wrote on',
    'this machine. Nothing is uploaded, and a missing ccusage is a note, not a failure.',
  ].join('\n'),
  flags: {
    ...GLOBAL_ONLY,
    tickets: { type: 'string' },
    limit: { type: 'string' },
    launch: { type: 'boolean' },
    runner: { type: 'string' },
    provider: { type: 'string' },
    prefix: { type: 'string' },
    base: { type: 'string' },
    jobs: { type: 'string' },
    'force-parallel': { type: 'boolean' },
    record: { type: 'boolean' },
    cost: { type: 'boolean' },
    key: { type: 'string', multiple: true },
  },

  async run(ctx, rawArgs) {
    const args = parseCliArgs(rawArgs, crewCommand.flags)
    const sub = args.positionals[0] ?? 'status'
    if (!(CREW_SUBCOMMANDS as readonly string[]).includes(sub)) {
      throw new AnvilError(ErrorCode.Usage, `Unknown crew subcommand: ${sub}`, {
        hint: `Expected one of: ${CREW_SUBCOMMANDS.join(', ')}`,
      })
    }

    const repoRoot = await mainRootFor(ctx)
    if (sub === 'up') return crewUpFlow(ctx, repoRoot, args)
    if (sub === 'verify') return crewVerifyFlow(ctx, repoRoot, args)
    return crewStatusFlow(ctx, repoRoot, args)
  },
}

// ---------------------------------------------------------------------------
// crew up
// ---------------------------------------------------------------------------

/**
 * `crew up`.
 */
async function crewUpFlow(
  ctx: CommandContext,
  repoRoot: string,
  args: ReturnType<typeof parseCliArgs>,
): Promise<number | undefined> {
  const explicit = typeof args.values.provider === 'string' ? args.values.provider : null
  // One config read for the whole crew: the provider selection and the worktree root come
  // from the same layer, so they cannot disagree.
  const { config } = loadConfig({ repoRoot })
  // Resolve the selection before anything else, so an unknown `--provider` is refused with
  // the supported list rather than wrapped in a per-ticket error.
  const base = await ticketProviderFor(repoRoot, { provider: explicit }, { config })
  // An explicit list stays textual (each entry is resolved on its own, so a mixed list is
  // respected); an automatic list keeps the provider's own refs. Re-parsing a display key
  // loses non-numeric ids: `local-incident` is not `local-` plus an id.
  const refs: Array<string | TicketRef> = splitRefs(args.values.tickets)
  if (refs.length === 0) {
    // No explicit list: take the ready work. A crew is most useful when you do not have to
    // enumerate the tickets yourself.
    requireCapability(base.provider, 'list', 'list tickets')
    // Ask the provider for exactly the requested number of ready tickets: listing more than
    // that only to slice it would make a large backlog look incomplete for no reason.
    const requested = typeof args.values.limit === 'string' ? parsePositiveInt(args.values.limit) : null
    const all =
      (await base.provider.list?.(requested === null ? { state: 'todo' } : { state: 'todo', limit: requested })) ?? []
    const limit = requested ?? all.length
    if (all.length === 0) {
      throw new AnvilError(ErrorCode.Usage, 'No tickets in state `todo`', {
        hint: 'Name them explicitly with --tickets 1,2,3, or create one with `anvil issue create`.',
      })
    }
    refs.push(...all.slice(0, limit))
  }

  const tickets: Ticket[] = []
  for (const raw of refs) {
    const key = typeof raw === 'string' ? raw : raw.key
    try {
      if (typeof raw !== 'string') {
        tickets.push(await base.provider.fetch(raw))
        continue
      }
      // Resolved per reference, so `--tickets 1,gh-2` mixes providers exactly as the
      // selection rule says it should.
      const resolved = await ticketProviderFor(repoRoot, { ref: raw, provider: explicit }, { config })
      if (resolved.ref === undefined) throw new Error('no reference was resolved')
      tickets.push(await resolved.provider.fetch(resolved.ref))
    } catch (err) {
      throw new AnvilError(
        ErrorCode.Usage,
        `Cannot read ticket "${key}": ${err instanceof Error ? err.message : String(err)}`,
        {
          // Keep the underlying remediation (the supported provider list, a login command,
          // the file that was missing) instead of replacing it.
          hint:
            err instanceof AnvilError && err.hint !== undefined
              ? err.hint
              : 'Run `anvil issue list` to see what is available.',
        },
      )
    }
  }

  const runner = typeof args.values.runner === 'string' ? args.values.runner : 'opencode'

  const runCrew = () =>
    crewUp({
      repoRoot,
      tickets,
      launch: args.values.launch === true,
      runner,
      worktreeRoot: config.git.worktreeRoot,
      // Ranked per ticket, against the worktree it is created in -- not this checkout, which may
      // be a different branch than the claim's base.
      recommend: (ticket, worktreePath) => recommendForWorktree(worktreePath, ticket),
      ...(typeof args.values.prefix === 'string' ? { prefix: args.values.prefix } : {}),
      ...(typeof args.values.base === 'string' ? { base: args.values.base } : {}),
    })

  // A launching crew is a competing agent start, so it shares the dispatch coordination
  // point: no Office launch or release may cross the reservation/launch/PID-registration
  // boundary. Tickets and configuration are already resolved above; the lock is taken
  // before the first claim becomes visible and held until every launcher settles.
  let result: Awaited<ReturnType<typeof runCrew>>
  try {
    result =
      args.values.launch === true
        ? await withCrewDispatchGuard({ repositoryRoot: repoRoot, tickets }, runCrew)
        : await runCrew()
  } catch (error) {
    if (error instanceof AnvilError && /Timed out waiting for the dispatch lock/.test(error.message)) {
      throw new AnvilError(
        ErrorCode.PreflightFailed,
        'Refusing to launch a crew: an Office dispatch or a release is in progress',
        {
          hint: 'Finish or stop the Office operation, then retry. A crew launch never starts an agent beside a dispatch.',
          cause: error,
        },
      )
    }
    throw error
  }

  const failedLaunches = result.launches.filter((launch) => !launch.launched)
  // A requested launch is only a success when every requested agent started. A claim
  // that could not be created is just as much a failed request as a launcher that did
  // not spawn: both mean an agent the operator asked for is not running.
  const launchFailed = args.values.launch === true && (failedLaunches.length > 0 || result.failures.length > 0)
  const data = {
    schemaVersion: 1,
    ok: !launchFailed,
    claims: result.claims.map((c) => ({
      key: c.key,
      branch: c.branch,
      worktree: c.worktreePath,
    })),
    launches: result.launches,
    failures: result.failures,
  }

  const renderUp = (): string => {
    const s = ctx.style
    const out: string[] = []
    out.push(`${s.green('crew up')} ${result.claims.length} claim(s)`)
    for (const c of result.claims) {
      out.push(`  ${c.key.padEnd(14)} ${c.branch}`)
      out.push(`  ${''.padEnd(14)} ${s.dim(c.worktreePath)}`)
    }
    if (result.launches.length > 0) {
      out.push('')
      out.push(s.bold('Agents'))
      for (const l of result.launches) {
        const mark = l.launched ? s.green('started') : s.red('failed')
        out.push(`  ${l.key.padEnd(14)} ${mark} ${s.dim(l.detail)}`)
      }
    }
    if (result.failures.length > 0) {
      out.push('')
      out.push(s.yellow(`Refused (${result.failures.length})`))
      for (const f of result.failures) out.push(`  ${f.key}: ${f.reason}`)
    }
    out.push('')
    out.push(s.dim('Watch with `anvil crew status`; verify with `anvil crew verify`.'))
    return out.join('\n')
  }

  // A requested launch that did not start is not a success, even though the claim and the
  // rest of the crew may be fine: the exit status and the JSON envelope must say so.
  if (launchFailed) {
    const reasons: string[] = []
    if (result.failures.length > 0) reasons.push(`${result.failures.length} requested claim(s) could not be created`)
    if (failedLaunches.length > 0) {
      reasons.push(`${failedLaunches.length} of ${result.launches.length} requested agent launch(es) did not start`)
    }
    const err = new AnvilError(ErrorCode.ThresholdNotMet, reasons.join(' and '), {
      hint: `Failed: ${[...result.failures.map((failure) => failure.key), ...failedLaunches.map((launch) => launch.key)].join(', ')}. Inspect with \`anvil crew status\`.`,
      details: { launches: result.launches, failures: result.failures },
    })
    ctx.outFailure(data, err, () => {
      const out = [
        `\n${ctx.style.red('error')} ${err.message}\n${err.hint === undefined ? '' : `hint  ${err.hint}\n`}\n`,
      ]
      out.push(renderUp())
      return out.join('\n')
    })
    return ExitCode.Threshold
  }

  ctx.out(data, renderUp)

  // The launcher and the plugin are separate: a crew can launch an agent without the
  // plugin installed, and the plugin is optional on top of it. Nothing here inspects the
  // recorded runner version -- launch support never depended on it.
  return undefined
}

// ---------------------------------------------------------------------------
// crew verify
// ---------------------------------------------------------------------------

/** Bounded, revision-bound verification facts produced only by an explicit `crew verify --record`. */
const VERIFICATION_EVIDENCE_PREFIX = '.anvil/verification-evidence-'

export interface EvidenceStore {
  /** The worktree root that owns the `.anvil` directory. */
  root: string
  /** A stable key derived from the Git metadata directory, so separate repositories cannot collide. */
  key: string
}

/**
 * Resolve the evidence store from Git metadata without starting a process. The metadata parser and
 * path normalization live in `@anvil/git`, the single source of truth for git paths; this command
 * only derives the store location and key. Unreadable metadata makes evidence unavailable rather
 * than preventing the dashboard from starting.
 */
export function evidenceStore(repoRoot: string): EvidenceStore | null {
  const gitDir = gitDirFromMetadata(repoRoot)
  if (gitDir === null) return null
  return {
    root: dirname(gitDir),
    key: createHash('sha256').update(gitDir).digest('hex').slice(0, 16),
  }
}

export function verificationEvidencePath(store: EvidenceStore): string {
  return join(store.root, `${VERIFICATION_EVIDENCE_PREFIX}${store.key}.json`)
}

function assertWritableDirectory(path: string): void {
  if (!existsSync(path)) return
  const info = lstatSync(path)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new AnvilError(ErrorCode.Usage, 'Refusing to write verification evidence through a link', {
      hint: `Remove or replace the entry at ${path}.`,
    })
  }
}

/**
 * Read the exact opened file, never a path that can be swapped between a stat and a read.
 *
 * `O_NOFOLLOW` rejects a final symlink and `O_NONBLOCK` stops a FIFO swapped in after an advisory
 * check from hanging the read; the `fstat` on the *opened descriptor* is the authoritative check.
 * The buffer is bounded by that stat before any bytes are read.
 */
function readBoundedFile(path: string): string {
  const parent = dirname(path)
  if (existsSync(parent)) {
    const parentInfo = lstatSync(parent)
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new Error('Verification evidence store is not a regular directory')
    }
  }
  // On Windows O_NOFOLLOW is unavailable; this check is advisory but still rejects a known link.
  const info = lstatSync(path)
  if (info.isSymbolicLink()) throw new Error('Verification evidence is not a regular file')
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size > VERIFICATION_EVIDENCE_MAX_BYTES) {
      throw new Error('Verification evidence is not a bounded regular file')
    }
    const size = stats.size
    const buffer = Buffer.allocUnsafe(size + 1)
    if (readSync(fd, buffer, 0, buffer.length, 0) !== size) {
      throw new Error('Verification evidence is not a bounded regular file')
    }
    return buffer.subarray(0, size).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** The caller passes the resolved evidence store; this reader never launches Git. */
export function readVerificationEvidence(store: EvidenceStore): unknown[] {
  const path = verificationEvidencePath(store)
  if (!existsSync(path)) return []
  try {
    const parsed: unknown = JSON.parse(readBoundedFile(path))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function worktreeRevision(worktree: string): Promise<string | null> {
  const head = await runProcess('git', ['rev-parse', 'HEAD'], { cwd: worktree })
  if (head.exitCode !== 0) return null
  const status = await runProcess('git', ['status', '--porcelain'], { cwd: worktree })
  if (status.exitCode !== 0) return null
  return `${head.stdout.trim()}${status.stdout.trim() === '' ? '' : '-dirty'}`
}

/**
 * Sample only the HEAD commit for a read-only consumer such as dashboard startup.
 *
 * `git status` can refresh the index on disk and run configured fsmonitor or filter helpers, so a
 * page load must not call it. The same read-only guards the setup probe uses are applied here; the
 * result is a commit id, never a dirty-state claim.
 */
export async function headRevision(
  worktree: string,
  env: NodeJS.ProcessEnv = process.env,
  /** Test seam: the exact Git runner the capability probe and the read would use. */
  run?: GitRunner,
): Promise<string | null> {
  const readEnv = readOnlyGitEnv(env)
  // `rev-parse HEAD^{commit}` peels to a commit and may read objects, so this is an
  // object-reading operation: it refuses an older Git rather than trusting a
  // point-in-time configuration probe it cannot enforce. The capability probe and the
  // operation share the same runner, cwd and environment.
  const lazyGuard = await noLazyFetchArgs({
    cwd: worktree,
    env: readEnv,
    ...(run === undefined ? {} : { run }),
  })
  const args = [
    '--no-optional-locks',
    ...lazyGuard,
    '-c',
    'core.fsmonitor=false',
    'rev-parse',
    '--verify',
    'HEAD^{commit}',
  ]
  const head =
    run === undefined
      ? await git(args, { cwd: worktree, env: readEnv })
      : await run(args, { cwd: worktree, env: readEnv })
  return head.exitCode === 0 ? head.stdout.trim() : null
}

export type EvidenceRun = Parameters<typeof crewVerify>[0]['run']

/**
 * The runner used by `crew verify --record`.
 *
 * With `useSnapshot`, each command runs in an isolated clone of the worktree's clean HEAD and
 * the outcome names the logical repository-relative directory, so evidence can still be matched
 * to the plan. Without it, ordinary mutable-checkout sampling is preserved.
 */
export function createEvidenceRunner(options: {
  record: boolean
  useSnapshot: boolean
  snapshots: Map<string, VerificationSnapshot>
  run: EvidenceRun
}): EvidenceRun {
  return async (command, cwd) => {
    if (!options.record) return options.run(command, cwd)
    const startedAt = new Date().toISOString()
    const completedAt = (): string => new Date().toISOString()
    const fail = (detail: string) => ({
      ok: false,
      code: 1,
      stdout: '',
      stderr: detail,
      exitObserved: false,
      revision: null,
      revisionAfter: null,
      startedAt,
      completedAt: completedAt(),
    })

    let executionCwd = cwd
    let revision: string | null
    let sampleFrom = cwd
    let logicalCwd: string | undefined

    if (options.useSnapshot) {
      const root = worktreeRootFor(cwd)
      if (root === null) return fail('Cannot resolve the worktree this check belongs to.')
      const cached = options.snapshots.get(root)
      let snapshot: VerificationSnapshot
      if (cached !== undefined) {
        snapshot = cached
      } else {
        const prepared = await prepareVerificationSnapshot(root)
        if (prepared === null) {
          return fail('Cannot snapshot a clean commit: commit your work before recording verification.')
        }
        options.snapshots.set(root, prepared)
        snapshot = prepared
      }
      logicalCwd = relative(root, cwd).replaceAll('\\', '/')
      executionCwd = logicalCwd === '' ? snapshot.root : join(snapshot.root, logicalCwd)
      revision = snapshot.commit
      sampleFrom = root
    } else {
      // Sample before and after: a check that spanned a tree change cannot bind to either tree.
      revision = await worktreeRevision(cwd)
    }

    const outcome = await options.run(command, executionCwd)
    // When the check ran in a snapshot, a branch that moved while it ran makes the record stale:
    // the sampled HEAD no longer equals the tree that was checked.
    const revisionAfter = options.useSnapshot ? await headRevision(sampleFrom) : await worktreeRevision(sampleFrom)
    return {
      ...outcome,
      ...(logicalCwd === undefined ? {} : { logicalCwd }),
      revision,
      revisionAfter,
      startedAt,
      completedAt: completedAt(),
    }
  }
}

/**
 * Build one version 2 record per worktree whose checks all ran against the same tree.
 *
 * A dirty tree or a revision that moved while the check ran cannot prove a single immutable
 * patch was checked, so no current record is emitted. Commands may live in different
 * directories; each one is bound to its own directory instead of forcing a shared cwd. Legacy
 * rows are still written alongside it for readers that expect the old format.
 */
export function currentRecordFor(
  worktree: CrewVerifyResult['results'][number],
  store: EvidenceStore,
): CurrentEvidenceRecord | null {
  if (worktree.commands.length === 0) return null
  // Worktrees live outside the repository, so the meaningful directory is relative to the
  // worktree root, not to the main checkout that owns the evidence store. A runner that used
  // an isolated snapshot supplies the logical directory explicitly. Commands may live in
  // different directories; each one is bound individually instead of forcing a single cwd.
  const dirs = worktree.commands.map((command) =>
    (command.logicalCwd ?? relative(worktree.worktree, command.cwd)).replaceAll('\\', '/'),
  )
  if (dirs.some((dir) => !validCwd(dir))) return null
  const cwd = dirs[0] ?? ''
  const before = worktree.commands.map((command) => command.revision)
  const after = worktree.commands.map((command) => command.revisionAfter)
  const revision = before[0]
  const stable =
    revision !== null &&
    revision !== undefined &&
    before.every((value) => value === revision) &&
    after.every((value) => value === revision)
  const commands = worktree.commands.map((command, index) => ({
    command: command.command,
    exitCode: command.exitObserved ? command.code : null,
    exitObserved: command.exitObserved,
    dir: dirs[index] ?? '',
  }))
  const planDigest = planDigestForEntries(
    worktree.commands.map((command, index) => ({ cmd: command.command, dir: dirs[index] ?? '' })),
  )
  const startedAt = worktree.commands[0]?.startedAt ?? new Date().toISOString()
  // The claim's per-claim completion, not the last command or the aggregate write time: a
  // zero-command failure and a slow sibling must still order by when this claim finished.
  const completedAt = worktree.completedAt
  if (!stable) {
    // A failed attempt is still a fact about this claim, even when no revision can be
    // trusted: dropping it would leave an earlier pass looking current. The record keeps
    // the observed exits (null when unobserved), the directories and the attempted plan,
    // but never invents a commit. A successful-but-unstable run stays unrecorded.
    if (worktree.ok) return null
    return {
      schemaVersion: 2,
      claim: worktree.key,
      repository: store.key,
      commit: null,
      clean: false,
      cwd,
      commands,
      planDigest,
      startedAt,
      completedAt,
      outcome: 'failed',
    }
  }
  const clean = !revision.endsWith('-dirty')
  return {
    schemaVersion: 2,
    claim: worktree.key,
    repository: store.key,
    commit: clean ? revision.replace(/-dirty$/i, '') : null,
    clean,
    cwd,
    commands,
    planDigest,
    startedAt,
    completedAt,
    outcome: worktree.ok ? 'passed' : 'failed',
  }
}

/**
 * Read the evidence file for a merge, refusing to replace what cannot be understood.
 *
 * `readVerificationEvidence` is the display reader: it treats a corrupt file as empty. A
 * writer must not: rewriting from that answer would delete every record in it.
 */
function readVerificationEvidenceForWrite(store: EvidenceStore): EvidenceEntry[] {
  const path = verificationEvidencePath(store)
  if (!existsSync(path)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readBoundedFile(path))
  } catch (cause) {
    throw new AnvilError(
      ErrorCode.Usage,
      `Refusing to replace unreadable verification evidence: ${cause instanceof Error ? cause.message : String(cause)}`,
      { hint: `Inspect or remove ${path} before recording again.` },
    )
  }
  if (!Array.isArray(parsed)) {
    throw new AnvilError(ErrorCode.Usage, 'Refusing to replace verification evidence that is not an array', {
      hint: `Inspect or remove ${path} before recording again.`,
    })
  }
  const records = parsed.filter((value): value is EvidenceEntry => isEvidenceEntry(value))
  if (records.length !== parsed.length) {
    throw new AnvilError(ErrorCode.Usage, 'Refusing to replace verification evidence with unreadable entries', {
      hint: `Inspect or remove ${path} before recording again.`,
    })
  }
  return records
}

/**
 * The legacy row for one command, or null when it cannot be represented.
 *
 * A legacy row has no way to say "no exit was observed": its schema requires a number.
 * Writing null made the file this writer produced unreadable to its own next merge, so an
 * unobserved exit is left to the version 2 record (if any).
 */
export function legacyRecordFor(
  command: CrewVerifyResult['results'][number]['commands'][number],
  fallbackTimestamp: string,
): LegacyEvidenceRecord | null {
  if (!command.exitObserved) return null
  return {
    command: command.command,
    revision: command.revision,
    exitCode: command.code,
    timestamp: command.completedAt ?? fallbackTimestamp,
  }
}

/**
 * The bounded failure marker for an attempted verification that cannot be written as a
 * command record, or null when the attempt either succeeded or is representable.
 *
 * Zero-command failures ("no verify command detected") and failures whose command
 * directories or command text cannot be described have no valid v2 record shape. A
 * constructed candidate is not enough: only a record that actually passes the v2
 * validator counts as accepted, or an invalid candidate would suppress the marker and
 * leave an earlier pass effective. The marker keeps the claim identity and the claim's
 * own completion time so the locked merge can invalidate an earlier pass.
 */
export function invalidationRecordFor(
  worktree: CrewVerifyResult['results'][number],
  store: EvidenceStore,
): EvidenceInvalidation | null {
  if (worktree.ok) return null
  if (isCurrentEvidenceRecord(currentRecordFor(worktree, store))) return null
  const reason = (
    worktree.error ??
    (worktree.commands.length === 0 ? 'no verify command detected' : 'verification failed without a recordable result')
  )
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 240)
  const marker: EvidenceInvalidation = {
    schemaVersion: 2,
    kind: 'invalidation',
    claim: worktree.key,
    repository: store.key,
    completedAt: worktree.completedAt,
    reason: reason.trim() === '' ? 'verification failed without a recordable result' : reason,
  }
  // Validate our own output: a marker that a reader rejects would not invalidate anything.
  return isEvidenceInvalidation(marker) ? marker : null
}

/**
 * Write this run's records beside the ones already stored, never over them wholesale.
 *
 * A run can cover one claim (`--key`), or none at all, so rebuilding the file from this
 * invocation alone would erase every other claim's evidence -- and with
 * `features.requireCurrentVerification` on, a pass recorded for another claim would vanish.
 * The read-merge-write runs under one lock so two concurrent runs cannot lose each other's
 * records, and a newer record supersedes the older ones for its own claim.
 */
export async function recordVerificationEvidence(result: CrewVerifyResult, store: EvidenceStore): Promise<void> {
  const fallbackTimestamp = new Date().toISOString()
  const fresh: EvidenceEntry[] = []
  for (const worktree of result.results) {
    for (const command of worktree.commands) {
      const legacy = legacyRecordFor(command, fallbackTimestamp)
      // Independently validate: an oversized legacy command would make the whole file
      // unreadable to the next writer, so it is dropped rather than appended.
      if (legacy !== null && isLegacyEvidenceRecord(legacy)) fresh.push(legacy)
    }
    const current = currentRecordFor(worktree, store)
    if (isCurrentEvidenceRecord(current)) {
      fresh.push(current)
      continue
    }
    // The attempt failed but has no *valid* command record (no command at all, an
    // oversized command, or no trustworthy directory). A timestamped marker still
    // invalidates the earlier pass for this claim, so a later reader cannot call it current.
    const marker = invalidationRecordFor(worktree, store)
    if (marker !== null) fresh.push(marker)
  }
  // A run that produced nothing to say must not rewrite (and re-lock) the evidence file.
  if (fresh.length === 0) return
  const anvilDir = join(store.root, '.anvil')
  assertWritableDirectory(anvilDir)
  const path = verificationEvidencePath(store)
  if (existsSync(path) && !lstatSync(path).isFile()) {
    throw new AnvilError(ErrorCode.Usage, 'Refusing to replace non-regular verification evidence', {
      hint: `Remove ${path} before recording again.`,
    })
  }
  mkdirSync(anvilDir, { recursive: true })
  await withDirectoryLock(
    join(anvilDir, 'verification-evidence.lock'),
    { root: anvilDir, timeoutMs: 20_000, pollMs: 50, name: 'verification evidence' },
    async () => {
      const records = mergeVerificationRecords(readVerificationEvidenceForWrite(store), fresh)
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(temp, `${JSON.stringify(records, null, 2)}\n`, { flag: 'wx' })
      try {
        renameSync(temp, path)
      } catch (cause) {
        try {
          unlinkSync(temp)
        } catch {
          // Already gone; the rename failure is the one to report.
        }
        throw cause
      }
    },
  )
}

async function crewVerifyFlow(
  ctx: CommandContext,
  repoRoot: string,
  args: ReturnType<typeof parseCliArgs>,
): Promise<number | undefined> {
  const jobs = typeof args.values.jobs === 'string' ? parsePositiveInt(args.values.jobs) : null
  if (typeof args.values.jobs === 'string' && jobs === null) {
    throw new AnvilError(ErrorCode.Usage, `Invalid --jobs: ${args.values.jobs}`, {
      hint: 'Expected a positive integer.',
    })
  }

  const keys = Array.isArray(args.values.key) ? (args.values.key as string[]) : undefined
  const { config } = loadConfig({ repoRoot })
  // With the owner's policy on, checks run in a throwaway clone of the clean commit instead of
  // the mutable checkout. Without it, ordinary dirty-worktree checks stay cheap and useful.
  const requireSnapshot = config.features.requireCurrentVerification && args.values.record === true
  const snapshots = new Map<string, VerificationSnapshot>()

  // Revision binding is only needed for evidence recording. A plain `crew verify` must not spawn
  // two extra git processes per command: the read-only verification path stays process-free.
  const runWithRevision = createEvidenceRunner({
    record: args.values.record === true,
    useSnapshot: requireSnapshot,
    snapshots,
    run: (command, cwd) => runCommand(command, cwd),
  })

  // The same plan the brief and AGENTS.md describe: owner declarations win, detected commands
  // stay visible as conflicts, and each command carries its own working directory.
  const planFor = (profile: Parameters<typeof verificationPlan>[0]) =>
    verificationPlan(profile, config.project.commands)
  const rootProfile = buildProfile(repoRoot, { root: repoRoot, host: null, remote: null, defaultBranch: null }).profile
  const conflicts = planFor(rootProfile).conflicts

  let result: CrewVerifyResult
  try {
    result = await crewVerify({
      repoRoot,
      ...(keys === undefined ? {} : { keys }),
      jobs,
      forceParallel: args.values['force-parallel'] === true,
      run: runWithRevision,
      verification: (profile) => planFor(profile).commands.map(({ cmd, dir }) => ({ cmd, dir })),
    })
  } finally {
    for (const snapshot of snapshots.values()) snapshot.dispose()
  }
  // A requested key that matched nothing is not a verification of it. The payload keeps
  // the aggregate honest too: an invocation that verified no requested claim did not succeed.
  const invocationOk = result.ok && result.unmatchedKeys.length === 0
  const data = {
    schemaVersion: 1,
    ok: invocationOk,
    concurrency: result.concurrency,
    results: result.results,
    skipped: result.skipped,
    unmatchedKeys: result.unmatchedKeys,
    verificationConflicts: conflicts,
  }
  if (args.values.record === true) {
    const store = evidenceStore(repoRoot)
    if (store !== null) await recordVerificationEvidence(result, store)
  }

  // A green aggregate must never hide a red member, so the exit code is the verdict and
  // the report is still emitted in full -- on a failure envelope, so a JSON consumer can
  // tell a partial failure from a success without reading stderr.
  if (!invocationOk) {
    const failed = result.results.filter((r) => !r.ok)
    const missing = result.unmatchedKeys.length > 0
    const err = new AnvilError(
      missing ? ErrorCode.Usage : ErrorCode.ThresholdNotMet,
      missing
        ? `No active claim for: ${result.unmatchedKeys.join(', ')}`
        : `${failed.length} of ${result.results.length} worktree(s) failed verification`,
      {
        hint: missing
          ? 'Run `anvil status` to list active claims, or drop the unknown --key.'
          : `Failed: ${failed.map((f) => f.key).join(', ')}`,
        details: missing ? { unmatchedKeys: result.unmatchedKeys } : { results: result.results },
      },
    )
    ctx.outFailure(data, err, () => {
      const out = [
        `\n${ctx.style.red('error')} ${err.message}\n${err.hint === undefined ? '' : `hint  ${err.hint}\n`}\n`,
      ]
      out.push(renderVerify(ctx, result, invocationOk, conflicts))
      return out.join('\n')
    })
    return missing ? err.exitCode : ExitCode.Threshold
  }

  ctx.out(data, () => renderVerify(ctx, result, invocationOk, conflicts))
  return undefined
}

function renderVerify(
  ctx: CommandContext,
  result: CrewVerifyResult,
  invocationOk: boolean,
  conflicts: readonly { kind: string; declared: string; detected: string }[] = [],
): string {
  const s = ctx.style
  const out: string[] = []
  // An empty run is not a green one: with nothing verified, "all worktrees verified" would
  // claim a result for work that never happened. A mixed request that verified some keys but
  // not others is a failure too: the green aggregate would hide the keys that never ran.
  const headline =
    result.results.length === 0
      ? s.yellow('no worktrees verified')
      : invocationOk && result.ok
        ? s.green('all worktrees verified')
        : s.red('verification failed')
  out.push(`${headline}  ${s.dim(result.concurrency.reason)}`)
  out.push('')
  if (result.results.length > 0) {
    out.push(
      renderTable(
        ['key', 'result', 'commands'],
        result.results.map((r) => [
          r.key,
          r.ok ? s.green('pass') : s.red('FAIL'),
          r.commands.map((c) => `${c.command}${c.ok ? '' : ` -> exit ${c.code}`}`).join('; ') || s.dim('(none)'),
        ]),
        s,
      ),
    )
  }
  if (result.unmatchedKeys.length > 0) {
    out.push(s.red(`No active claim for: ${result.unmatchedKeys.join(', ')}`))
  }
  for (const r of result.results.filter((x) => !x.ok)) {
    for (const c of r.commands.filter((x) => !x.ok)) {
      // The same command can run in several directories, so the directory is part of the
      // answer: "node check.cjs failed" alone cannot say which check to fix.
      const dir = (c.logicalCwd ?? relative(r.worktree, c.cwd)).replaceAll('\\', '/') || '.'
      out.push('')
      out.push(s.red(`  ${r.key}: ${c.command} failed in ${dir} (exit ${c.code})`))
      // Only show a detail line when there is one; some runners fail silently.
      const firstLine = (c.detail ?? '').split('\n').find((l) => l.trim() !== '')
      if (firstLine !== undefined) out.push(`    ${s.dim(firstLine.trim().slice(0, 200))}`)
    }
  }
  if (result.skipped.length > 0) {
    out.push('')
    out.push(s.yellow(`Skipped (${result.skipped.length})`))
    for (const sk of result.skipped) out.push(`  ${sk.key}: ${sk.reason}`)
  }
  for (const conflict of conflicts) {
    out.push(s.yellow(`  ${conflict.kind}: declared ${conflict.declared} overrides detected ${conflict.detected}`))
  }
  return out.join('\n')
}

// ---------------------------------------------------------------------------
// crew status
// ---------------------------------------------------------------------------

async function crewStatusFlow(
  ctx: CommandContext,
  repoRoot: string,
  args: ReturnType<typeof parseCliArgs>,
): Promise<number | undefined> {
  const portfolioRead = isPortfolioReadMode(process.env)
  const cwdRoot = ctx.cwd
  if (portfolioRead) {
    // The registry must live in the same canonical root the portfolio supplied as cwd, not
    // in a root derived from wherever the process happened to start.
    let sameRoot = false
    try {
      sameRoot = sameCanonicalPath(realpathSync.native(repoRoot), realpathSync.native(cwdRoot))
    } catch {
      sameRoot = false
    }
    if (!sameRoot) {
      throw new AnvilError(
        ErrorCode.PreflightFailed,
        'Refusing to read a claim registry outside the validated portfolio root',
        { hint: 'Portfolio reads must run from the validated slot root.' },
      )
    }
  }
  const statuses = await claimStatuses(repoRoot, portfolioRead ? { portfolioRead: true, env: process.env } : {})
  const registry = readClaims(repoRoot)

  const rows = await mapWithConcurrency(statuses, 8, async (st) => {
    const claim = st.claim
    const pid = claimAgentPid(claim)
    const liveness = pid === null ? null : probeProcessLiveness(pid)
    const alive = liveness === null ? null : liveness === 'unknown' ? null : liveness === 'alive'
    // PID liveness comes from the registry, so it survives a failed membership or session
    // read. Session metadata is only read after membership is verified, using the canonical
    // worktree root rather than the registry's raw path.
    let session: { sessionId: string } | null = null
    let sessionStatus: 'present' | 'absent' | 'unavailable' = 'absent'
    let sessionReason: string | null = null
    if (portfolioRead) {
      const identity = st.worktreeRootIdentity
      if (st.worktreeMembership === 'verified' && identity !== null && identity !== undefined) {
        const read = readAgentSessionForPortfolio(identity)
        session = read.session
        sessionStatus = read.status
        sessionReason = read.reason
      } else {
        sessionStatus = 'unavailable'
        sessionReason = st.worktreeMembershipReason ?? 'claim worktree membership could not be verified'
      }
    } else {
      // Unmarked callers keep the original reader and behavior.
      session = readAgentSession(claim.worktreePath)
      sessionStatus = session === null ? 'absent' : 'present'
    }
    return { status: st, pid, alive, sessionId: session?.sessionId ?? null, sessionStatus, sessionReason }
  })

  // Cost is opt-in and read from the host's usage ledger, so it is only looked up when
  // it is asked for.
  const wantsCost = args.values.cost === true
  const sessionIds = rows.map((r) => r.sessionId).filter((id): id is string => id !== null)
  const cost = wantsCost
    ? await lookupSessionCosts(sessionIds)
    : { available: false, reason: 'cost was not requested', sessions: new Map() }

  const data = {
    schemaVersion: 1,
    active: registry.claims.filter((c) => c.state === 'active').length,
    crew: rows.map((r) => {
      const sessionCost = r.sessionId === null ? undefined : cost.sessions.get(r.sessionId)
      return {
        key: r.status.claim.key,
        branch: r.status.claim.branch,
        worktree: r.status.claim.worktreePath,
        present: r.status.present,
        uncommitted: r.status.uncommitted,
        statusProbe: r.status.statusProbe,
        ...(portfolioRead ? { statusReadOk: r.status.statusReadOk, statusReason: r.status.statusReason } : {}),
        unpushed: r.status.unpushed,
        lastCommitAgeSeconds: r.status.lastCommitAgeSeconds,
        agentPid: r.pid,
        agentAlive: r.alive,
        agentPidState: claimAgentPidState(r.status.claim),
        launchPending: claimLaunchPending(r.status.claim),
        agentSessionId: r.sessionId,
        agentRunner: r.status.claim.agent?.runner ?? null,
        agentVersion: r.status.claim.agent?.version ?? null,
        costUsd: sessionCost?.costUsd ?? null,
        costTokens: sessionCost?.tokens ?? null,
        state: r.status.claim.state,
        orphaned: r.status.orphaned,
        pr: r.status.claim.pr ?? null,
        ...(portfolioRead
          ? {
              ...boundedTicketRef(r.status.claim.ticket),
              worktreeMembership: r.status.worktreeMembership ?? 'unavailable',
              worktreeMembershipReason: r.status.worktreeMembershipReason ?? null,
              agentSessionStatus: r.sessionStatus,
              agentSessionReason: r.sessionReason,
            }
          : {}),
      }
    }),
    cost: {
      requested: wantsCost,
      available: cost.available,
      ...(cost.reason === undefined ? {} : { reason: cost.reason }),
    },
  }

  ctx.out(data, () => {
    const s = ctx.style
    const out: string[] = []
    if (rows.length === 0) {
      out.push(s.dim('No claims. Run `anvil crew up` to start one.'))
      return out.join('\n')
    }
    const columns = wantsCost
      ? ['key', 'wt', 'uncom', 'unpush', 'last', 'agent', 'cost', 'state']
      : ['key', 'wt', 'uncom', 'unpush', 'last', 'agent', 'state']
    out.push(
      renderTable(
        columns,
        rows.map((r) => {
          const base = [
            r.status.claim.key,
            r.status.present ? s.green('ok') : s.red('gone'),
            r.status.uncommitted === null
              ? s.yellow('unknown')
              : r.status.uncommitted === 0
                ? s.dim('0')
                : s.yellow(String(r.status.uncommitted)),
            r.status.unpushed === null
              ? s.dim('-')
              : r.status.unpushed === 0
                ? s.dim('0')
                : s.yellow(String(r.status.unpushed)),
            age(r.status.lastCommitAgeSeconds),
            r.alive === null ? s.dim('-') : r.alive ? s.green(`pid ${r.pid}`) : s.red('dead'),
          ]
          const withCost = wantsCost
            ? [...base, formatCost(r.sessionId === null ? undefined : cost.sessions.get(r.sessionId))]
            : base
          return [...withCost, r.status.orphaned ? s.red('orphaned') : r.status.claim.state]
        }),
        s,
      ),
    )
    if (wantsCost) {
      const total = [...cost.sessions.values()].reduce((sum, c) => sum + (c.costUsd ?? 0), 0)
      if (cost.available) {
        out.push(s.dim(`  total ${total.toFixed(2)} across ${cost.sessions.size} session(s)`))
      } else {
        // A missing tool is a note, not a failure: the rest of the report is still true.
        out.push(s.yellow(`  no cost data: ${cost.reason ?? 'unknown reason'}`))
        // Only suggest installing ccusage when it was actually asked to price something;
        // a claim with no recorded session needs no tool, it needs an agent that records one.
        if (sessionIds.length > 0) {
          out.push(s.dim('  install ccusage (npm i -g ccusage) to price agent sessions'))
        }
      }
    }
    return out.join('\n')
  })
  return undefined
}

function age(seconds: number | null): string {
  if (seconds === null) return '-'
  if (seconds < 90) return `${seconds}s`
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`
  if (seconds < 172800) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86400)}d`
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * Run one of the project's own verify commands.
 *
 * Delegates to `runProcess`, the only place that knows about Windows shims. A naive
 * `execFile(bin, args)` fails with ENOENT on Windows for npm, pnpm, yarn, bun and
 * friends, because they are `.cmd` files and Node does not resolve PATHEXT. The command
 * is tokenized with quote awareness so a filtered invocation keeps its quotes.
 */
async function runCommand(
  command: string,
  cwd: string,
): Promise<{ ok: boolean; code: number; stdout: string; stderr: string; exitObserved: boolean }> {
  const parts = tokenizeCommand(command)
  const [bin, ...args] = parts as [string, ...string[]]
  if (bin === undefined) {
    return { ok: false, code: 1, stdout: '', stderr: 'empty command', exitObserved: false }
  }
  try {
    const result = await runProcess(bin, args, { cwd, timeoutMs: 10 * 60_000 })
    return {
      ok: result.exitCode === 0,
      code: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      exitObserved: true,
    }
  } catch (err) {
    return {
      ok: false,
      code: 1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitObserved: false,
    }
  }
}

function splitRefs(value: unknown): string[] {
  if (Array.isArray(value))
    return value
      .flatMap((v) => String(v).split(','))
      .map((v) => v.trim())
      .filter((v) => v !== '')
  if (typeof value === 'string')
    return value
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v !== '')
  return []
}

function parsePositiveInt(value: string | undefined): number | null {
  if (value === undefined || value === '') return null
  const n = Number.parseInt(value, 10)
  if (!Number.isFinite(n) || n < 1) return null
  return n
}

async function mainRootFor(ctx: CommandContext): Promise<string> {
  const cwd = ctx.repoRoot
  if (cwd === null) {
    throw new AnvilError(ErrorCode.NotAGitRepo, 'Not inside a git repository', {
      hint: 'A crew needs a repository to branch from.',
    })
  }
  const { mainWorktreeRoot } = await import('@anvil/git')
  return (await mainWorktreeRoot(cwd)) ?? cwd
}
