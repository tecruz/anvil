/**
 * `anvil dashboard` — an explicit, local-only overview of a repository.
 *
 * The command is the only thing that knows how anvil stores state. The dashboard package
 * receives a read-only staging view and a CLI invoker. The page is read-only by default; the
 * three confirm-gated Work-view actions call that same invoker with fixed CLI argv, so all
 * approval checks stay in the CLI. It never fetches guidance from the network.
 */

import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { AnvilError, ErrorCode, parseCliArgs } from '@anvil/core'
import { createDashboardServer, type DashboardInvoke, type StagedFileView, type StagedView } from '@anvil/dashboard'
import { diffFile, inspectStaging, readRepoFile, readStaged, renderUnifiedDiff, summarize } from '@anvil/derive'
import { clearGitRepositoryOverrides } from '@anvil/git'
import { createCliInvoker, DASHBOARD_ACTION_TIMEOUT_MS } from '../mcp.ts'
import { dashboardViewPreference, officeConfigHomeFromEnv, readOfficeConfig } from '../office/config.ts'
import { officeStartupNote, startOffice } from '../office/launch.ts'
import { parseOfficeOptions } from '../office/options.ts'
import { resolveDashboardView } from '../office/view.ts'
import { evidenceStore, headRevision, readVerificationEvidence } from './crew.ts'
import type { Command } from './types.ts'

function parsePort(value: unknown): number {
  if (value === undefined) return 0
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new AnvilError(ErrorCode.Usage, `Invalid --port: ${String(value)}`, {
      hint: 'Expected a port number between 0 and 65535; 0 asks the OS for a free port.',
    })
  }
  const port = Number(value)
  if (port > 65535) {
    throw new AnvilError(ErrorCode.Usage, `Invalid --port: ${value}`, {
      hint: 'Expected a port number between 0 and 65535.',
    })
  }
  return port
}

/** Read the staging bundle without changing it. A per-file read failure stays an error. */
export function stagedView(repoRoot: string): StagedView {
  const state = inspectStaging(repoRoot)
  const manifest = state.manifest
  if (!state.exists || manifest === null) {
    return { exists: false, createdAt: null, inputHash: null, files: [], summary: { files: 0, added: 0, removed: 0 } }
  }

  const diffs = []
  const files: StagedFileView[] = []
  for (const file of manifest.files) {
    const edited = state.tampered.includes(file.path)
    const staged = readStaged(repoRoot, file)
    if (staged === null) {
      // A missing, unreadable or unsafe staged file is not an empty file. Rendering an empty
      // file would fabricate a deletion diff and make a broken bundle look intentionally edited.
      files.push({
        path: file.path,
        diff: '',
        edited,
        error: `Staged file could not be read: ${file.stagedPath}`,
      })
      continue
    }
    const before = readRepoFile(repoRoot, file.path)
    const diff = diffFile({ path: file.path, before, after: staged })
    if (diff !== null) diffs.push(diff)
    files.push({
      path: file.path,
      diff: diff === null ? '' : renderUnifiedDiff([diff]),
      edited,
      error: null,
    })
  }
  return {
    exists: true,
    createdAt: manifest.createdAt,
    inputHash: manifest.inputHash,
    files,
    summary: summarize(diffs),
  }
}

export interface DashboardInvokers {
  /** Short runner for the read-only snapshot sources. */
  invoke: DashboardInvoke
  /** Long runner for the three gated actions, which may run multi-minute verification. */
  invokeAction: DashboardInvoke
}

/**
 * Two invokers, one transport. Snapshot reads stay fast; an action gets enough time for the
 * CLI's ten-minute-per-check verification budget. The timeouts and entry are injectable so
 * tests can prove a slow check survives on the action runner with a short wait.
 */
export function dashboardInvokers(
  options: { entry?: string; snapshotTimeoutMs?: number; actionTimeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): DashboardInvokers {
  const { entry, snapshotTimeoutMs, actionTimeoutMs = DASHBOARD_ACTION_TIMEOUT_MS } = options
  // exactOptionalPropertyTypes: omit undefined keys rather than passing them through.
  const invokeOptions = {
    ...(entry === undefined ? {} : { entry }),
    ...(snapshotTimeoutMs === undefined ? {} : { timeoutMs: snapshotTimeoutMs }),
    env: clearGitRepositoryOverrides(options.env ?? process.env),
  }
  return {
    invoke: createCliInvoker(invokeOptions),
    invokeAction: createCliInvoker({ ...invokeOptions, timeoutMs: actionTimeoutMs }),
  }
}

export const dashboardCommand: Command = {
  name: 'dashboard',
  summary: 'Start a local overview with a task brief, readiness, context and work, with gated actions.',
  usage:
    'anvil dashboard [--repo <dir>] [--single] [--port <n>] | anvil dashboard --office [--office-slot <slot>=<root>]... [--theme <id>] [--port <n>]',
  details: [
    'Serves a small page over the same JSON contracts the CLI prints. It does not replace any',
    'command. Refresh re-reads the CLI output; the page is a snapshot, not a live agent view.',
    '',
    'The Task brief is the entry point: paste a ticket or task text, or pick a repository',
    'suggestion. The brief names files to start from, checks, approval gates quoted from the',
    'task, blockers and unknowns. It reads only the cached snapshot, stores nothing and never',
    'starts a CLI process. Repository, Context and Work stay available as read-only views.',
    '',
    'The page is read-only by default. The Work view offers three explicit, confirm-gated',
    'actions: Claim <ticket>, Verify crew, and Ship <claim key> --probe. Each runs the same',
    'CLI command through the same approval checks; a refusal is shown beside the snapshot.',
    'See ADR-0026.',
    '',
    'The server binds to 127.0.0.1 only. Open the one-time URL it prints; the session token',
    'is then kept in an HttpOnly cookie. Stop it with Ctrl+C.',
    '',
    '--office starts the opt-in Office portfolio board instead. It does not query the launch',
    'directory for a repository. Configure the three fixed checkouts with repeatable',
    '--office-slot anvil=<root>, --office-slot CountryTracker=<root> and',
    '--office-slot cannon-clash=<root>, or in office.json under ANVIL_CONFIG_HOME. Slot roots',
    'must be absolute; ~ is not expanded. --theme selects a local PNG theme for this launch;',
    'without it, the office.json theme is used. A bare `anvil dashboard` also opens the Office',
    'when office.json sets "defaultView": "office"; --repo and --single always open the',
    'single-repo view, and --office with --single is an error. A rejected office.json never',
    'selects the Office and is surfaced as a notice. Open the printed URL and use the hand-off',
    'shown on a validated card to open that repository in the single-repo dashboard. The page',
    'also answers a closed list of four questions about the current snapshot: incomplete doctor',
    'audits, partial plans, orphaned claims, and claims with unknown recorded-PID liveness.',
    'Asking is local and does not refresh, run a command or call a model. A separate panel can',
    'preview and copy a plain-text prompt for an existing registered claim; copying starts no',
    'process, makes no request and does not enable dispatch.',
    '',
    '--repo <dir>        repository to show; defaults to the current repository',
    '--single            open the single-repo view even when office.json selects the Office',
    '--port <n>          port to bind; 0 (the default) asks the OS for a free port',
    '--office            start the portfolio Office board instead of the single-repo view',
    '--office-slot <slot>=<root>  set one fixed slot root; repeat once per slot',
    '--theme <id>        local theme id from ANVIL_CONFIG_HOME/themes/<id>',
    '--dispatch          opt in, for this session only, to dispatch orders when the',
    '                    Office is the view (--office or defaultView): the page can',
    '                    create a pending order, and this terminal must type its id',
    '                    before the fixed OpenCode agent may launch in the claim',
    '                    worktree. A launch needs demonstrated OS containment, an',
    '                    implemented platform profile and a verified permission-event',
    '                    contract: Linux with bubblewrap is the only containment today,',
    '                    and the pinned OpenCode 2.3.0 contract is unverified, so a',
    '                    production launch is gated with a specific reason. macOS and',
    '                    Windows refuse too, and the order ends REFUSED with no launch',
    '                    receipt. Off by default; no config file can enable it. An',
    '                    error with --single or --repo.',
  ].join('\n'),
  flags: {
    json: { type: 'boolean', short: 'j' },
    help: { type: 'boolean', short: 'h' },
    repo: { type: 'string' },
    single: { type: 'boolean' },
    port: { type: 'string' },
    office: { type: 'boolean' },
    'office-slot': { type: 'string', multiple: true },
    theme: { type: 'string' },
    dispatch: { type: 'boolean' },
  },

  async run(ctx, rawArgs) {
    const args = parseCliArgs(rawArgs, dashboardCommand.flags)
    const port = parsePort(args.values.port)
    const office = args.values.office === true
    const hasOfficeSlot = args.values['office-slot'] !== undefined
    const hasTheme = args.values.theme !== undefined
    const hasDispatch = args.values.dispatch === true

    // ADR-0032: resolve the view before anything else, from the one read main.ts already
    // did when it was available. Only a loaded office.json selects the Office; a rejected
    // file leaves the preference unknown and never redirects anyone silently.
    const read = ctx.officeConfigRead ?? readOfficeConfig({ configHome: officeConfigHomeFromEnv() })
    const preference = dashboardViewPreference(read)
    const view = resolveDashboardView({
      office,
      single: args.values.single === true,
      repo: args.values.repo !== undefined,
      preference,
    })

    if (view === 'single') {
      if (hasOfficeSlot || hasTheme || hasDispatch) {
        throw new AnvilError(ErrorCode.Usage, '--office-slot, --theme and --dispatch require --office', {
          hint:
            args.values.single === true
              ? 'Drop --single, or drop the Office-only flags for the single-repo view.'
              : args.values.repo !== undefined
                ? 'Drop the Office-only flags. --office-slot, --theme and --dispatch belong to an Office launch, and --office cannot be combined with --repo.'
                : 'Pass --office, or set "defaultView": "office" in office.json and run a bare `anvil dashboard`.',
        })
      }
      // A rejected file has no preference, so a bare dashboard opens the classic page with a
      // visible notice. --repo and --single stay quiet: the ADR-0030 hand-off and an explicit
      // override must not gain output. JSON mode is unchanged (ctx.say is a no-op there).
      if (read.fileState === 'rejected' && args.values.repo === undefined && args.values.single !== true) {
        ctx.say(
          [
            ...read.notices,
            'The office.json preference is unknown; the single-repo view opened. Fix the file or pass --office.',
          ].join('\n'),
        )
      }
      return runSingleRepoDashboard(ctx, port, args.values.repo)
    }

    if (args.values.repo !== undefined) {
      throw new AnvilError(ErrorCode.Usage, '--office cannot be combined with --repo', {
        hint: 'Configure Office roots with --office-slot <slot>=<root> instead.',
      })
    }
    const officeOptions = parseOfficeOptions(args)
    const launched = await startOffice({
      slots: officeOptions.slots,
      themeId: officeOptions.themeId,
      dispatch: officeOptions.dispatch,
      port,
      readConfig: () => read,
    })

    const configuredSlots = launched.config.slots
    const startupNotices = [...launched.configNotices, ...launched.theme.notices]
    const note = officeStartupNote(launched.dispatch, launched.dispatchAvailability)
    ctx.out(
      {
        schemaVersion: 1,
        url: launched.server.url,
        office: true,
        slots: configuredSlots,
        themeId: launched.theme.themeId,
        themeSource: launched.theme.source,
        configFileState: launched.configFileState,
        notices: startupNotices,
        note,
      },
      () =>
        [
          `${ctx.style.green('office')} ${launched.server.url}`,
          `  mode    portfolio (${launched.configFileState === 'missing' ? 'flags only' : 'office.json'})`,
          `  slots   ${renderOfficeSlots(configuredSlots)}`,
          `  theme   ${launched.theme.themeId === null ? 'default' : launched.theme.themeId} (${launched.theme.source})`,
          ...(startupNotices.length === 0 ? [] : ['  notices', ...startupNotices.map((notice) => `    ${notice}`)]),
          '',
          `  ${note}`,
        ].join('\n'),
    )

    return await launched.wait()
  },
}

function renderOfficeSlots(slots: readonly { id: string; root: string | null }[]): string {
  return slots.length === 0
    ? 'none configured'
    : slots.map((slot) => `${slot.id}=${slot.root ?? '(root not configured)'}`).join(', ')
}

async function runSingleRepoDashboard(
  ctx: Parameters<Command['run']>[0],
  port: number,
  repoValue: string | boolean | string[] | undefined,
): Promise<number | void> {
  const target = typeof repoValue === 'string' ? repoValue : undefined
  const repoRoot = target === undefined ? ctx.repoRoot : resolve(ctx.cwd, target)
  if (repoRoot === null || repoRoot === '') {
    throw new AnvilError(ErrorCode.NotAGitRepo, 'Not inside a git repository', {
      hint: 'Run `anvil dashboard` inside a repository, or pass --repo <dir>.',
    })
  }
  if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) {
    throw new AnvilError(ErrorCode.NotAGitRepo, `No such repository directory: ${repoRoot}`, {
      hint: 'Pass an existing repository root to --repo.',
    })
  }

  // Resolve the bounded evidence store and sample the HEAD commit with read-only Git flags.
  // A page load never launches Git, and a cached brief only reads the snapshot; an explicit
  // refresh re-samples the revision so a moved branch cannot keep an old check "current".
  const store = evidenceStore(repoRoot)
  // The revision is provenance, not a gate. A missing or broken Git (ToolMissing, a failed
  // probe, a non-repository worktree) must not stop the read-only dashboard from listening:
  // leave currentRevision null so the snapshot reports verification as explicitly unknown.
  let currentRevision: string | null = null
  try {
    currentRevision = await headRevision(repoRoot, clearGitRepositoryOverrides())
  } catch {
    currentRevision = null
  }
  const { invoke, invokeAction } = dashboardInvokers()
  const server = await createDashboardServer({
    cwd: repoRoot,
    port,
    invoke,
    invokeAction,
    readStaged: () => stagedView(repoRoot),
    currentRevision,
    // An explicit refresh re-samples HEAD with the same read-only flags as startup. A
    // failure stays "unknown", never the previous commit: the page must not keep calling
    // an old check current after the branch moved.
    readCurrentRevision: () => headRevision(repoRoot, clearGitRepositoryOverrides()).catch(() => null),
    ...(store === null
      ? {}
      : {
          readVerification: () => readVerificationEvidence(store),
          // Only this repository's claim-bound records may aggregate into its verdict.
          verificationRepository: store.key,
        }),
  })

  ctx.out(
    {
      schemaVersion: 1,
      url: server.url,
      repository: repoRoot,
      note: 'Local; read-only by default with three confirm-gated Work actions. Open the URL once; stop with Ctrl+C.',
    },
    () =>
      [
        `${ctx.style.green('dashboard')} ${server.url}`,
        `  repository  ${repoRoot}`,
        '',
        '  Local; read-only by default. Open the URL once; stop with Ctrl+C.',
      ].join('\n'),
  )
}
