/**
 * Shared Office startup for `anvil dashboard --office`.
 *
 * One read of `office.json`, one merged slot configuration, one theme selection, one
 * long-lived portfolio (and therefore one pin map), one warm snapshot and one isolated
 * loopback listener. The command adapter only prints the result and waits for shutdown.
 *
 * This module does not register a command, route or MCP tool of its own.
 */

import { randomBytes } from 'node:crypto'
import { AnvilError, ErrorCode } from '@anvil/core'
import type { OfficeSnapshot } from '@anvil/dashboard'
import { createOfficeServer, type DashboardInvoke, type OfficeServerHandle } from '@anvil/dashboard'
import { bundledOfficeAtlas } from './atlas.ts'
import {
  OFFICE_MAX_SLOTS,
  type OfficeConfig,
  type OfficeConfigRead,
  type OfficeSlotEntry,
  officeConfigHomeFromEnv,
  readOfficeConfig,
} from './config.ts'
import { DISPATCH_MODEL_HOST } from './dispatch-agent.ts'
import type { DispatchLaunchAvailability } from './dispatch-containment.ts'
import { createDispatchRuntime, type DispatchRuntime } from './dispatch-runtime.ts'
import { verifyDispatchSelection } from './dispatch-selections.ts'
import { createDispatchSession, type DispatchSession } from './dispatch-session.ts'
import { maintainDispatchStore, prepareDispatchStore } from './dispatch-store.ts'
import type { OfficeSlotFlag } from './options.ts'
import { createOfficePortfolio, type OfficePortfolioLoad } from './portfolio-snapshot.ts'
import { loadOfficeTheme, type OfficeThemeSelection } from './theme.ts'

export interface OfficeLaunchOptions {
  /** `--office-slot` assignments, in argv order: root overrides, or new detected slots. */
  slots?: readonly OfficeSlotFlag[]
  /** `--theme` when given; null or omitted means use the office.json theme. */
  themeId?: string | null
  /** 0 asks the OS for an ephemeral port. Binding is always 127.0.0.1. */
  port?: number
  env?: NodeJS.ProcessEnv
  /** Test seam; production derives this from ANVIL_CONFIG_HOME/the user home. */
  configHome?: string
  /** Test seam; production reads office.json exactly once. */
  readConfig?: (options: { configHome: string }) => OfficeConfigRead
  /** Test seam; production spawns the CLI with the Office Git environment. */
  invoke?: DashboardInvoke
  /** Test seam; production uses the bundled atlas. */
  atlas?: Uint8Array
  /** Test seam; direct callers can avoid installing process-wide signal handlers. */
  installSignalHandlers?: boolean
  now?: () => Date
  /** Session-only dispatch opt-in (`--dispatch`). Off by default; no config can enable it. */
  dispatch?: boolean
  /** Test seam; production uses the process's own terminal. */
  dispatchInput?: NodeJS.ReadableStream & { isTTY?: boolean }
  /** Test seam; production writes the approval review to stderr. */
  dispatchOutput?: NodeJS.WritableStream
}

export interface OfficeLaunch {
  server: OfficeServerHandle
  /** The effective startup configuration (file roots plus flag overrides). */
  config: OfficeConfig
  configFileState: OfficeConfigRead['fileState']
  configNotices: string[]
  theme: OfficeThemeSelection
  /** The snapshot warmed before the listener started. */
  snapshot: OfficeSnapshot
  /** Whether dispatch was opted into for this session. */
  dispatch: boolean
  /** Whether this host can actually launch, or why it cannot; null without dispatch. */
  dispatchAvailability: DispatchLaunchAvailability | null
  /** Close the listener (and remove signal handlers). Safe to call more than once. */
  close(): Promise<void>
  /** Resolves when the listener closes; the value is the process exit status to return. */
  wait(): Promise<number>
}

const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const

/**
 * The startup line, in text and JSON alike. It says what the listener can do: the default
 * Office is read-only unless `--dispatch` is passed, and a dispatch session accepts orders
 * and launches an approved one only where containment and an implemented launch path are
 * both available.
 */
export function officeStartupNote(dispatch: boolean, availability?: DispatchLaunchAvailability | null): string {
  if (!dispatch) {
    return 'Local; read-only. Open the URL once, then select Work for a repository from a card; stop with Ctrl+C.'
  }
  if (availability !== undefined && availability !== null && !availability.available) {
    const explanation = availability.reason === null ? '' : `: ${availability.reason}`
    return `Local. Dispatch is on for this session: the page creates a pending order and this terminal can approve it, but this host cannot launch the agent (${availability.code}${explanation}). Open the URL once, then select Work for a repository from a card; stop with Ctrl+C.`
  }
  return 'Local. Dispatch is on for this session: the page creates a pending order, and an order needs a typed approval in this terminal before the fixed OpenCode agent may launch in the claim worktree (Linux only today). Open the URL once, then select Work for a repository from a card; stop with Ctrl+C.'
}

function bindFailure(error: unknown, port: number): AnvilError {
  if (error instanceof AnvilError) return error
  const detail = error instanceof Error ? error.message : String(error)
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return new AnvilError(ErrorCode.DashboardBindFailed, `Could not start the Office listener: ${detail}`, {
    hint: 'Choose another port with --port, or let the OS choose one with --port 0.',
    details: { port, ...(typeof code === 'string' ? { systemCode: code } : {}) },
    cause: error,
  })
}

/**
 * Start the Office listener.
 *
 * Config and theme problems are visible startup notices, never fatal errors. A missing
 * office.json is a normal flags-only launch. A listener bind failure is the one startup
 * failure that prevents the command from serving anything, so it becomes a stable error
 * with exit status 1 and no open listener.
 */
export async function startOffice(options: OfficeLaunchOptions = {}): Promise<OfficeLaunch> {
  // ADR-0030/ADR-0033: dispatch needs the terminal for the typed approval. Refuse before
  // reading config, probing slots or creating the order store, so a refused opt-in leaves
  // no state behind and cannot make a piped invocation look like a started session.
  const dispatchInput = options.dispatchInput ?? (process.stdin as NodeJS.ReadableStream & { isTTY?: boolean })
  if (options.dispatch === true && dispatchInput.isTTY !== true) {
    throw new AnvilError(ErrorCode.Usage, '--dispatch is unavailable: dispatch needs an interactive terminal', {
      hint: 'Dispatch needs an interactive terminal that can show the typed approval.',
    })
  }

  const configHome = options.configHome ?? officeConfigHomeFromEnv(options.env)
  const read = (options.readConfig ?? readOfficeConfig)({ configHome })

  // ADR-0028/ADR-0034: a per-slot flag overrides that slot's root, while every other file
  // slot and every Youth academy mark survives. A flag for an id the file does not name
  // adds a slot with a detected identity, in argv order, up to the board's three.
  const slots: OfficeSlotEntry[] = read.config.slots.map((entry) => ({ ...entry }))
  for (const flag of options.slots ?? []) {
    const existing = slots.find((entry) => entry.id === flag.id)
    if (existing !== undefined) existing.root = flag.root
    else slots.push({ id: flag.id, root: flag.root, repo: null })
  }
  if (slots.length > OFFICE_MAX_SLOTS) {
    throw new AnvilError(
      ErrorCode.Usage,
      `Too many Office slots: ${slots.length}; the board shows ${OFFICE_MAX_SLOTS}`,
      {
        hint: 'Remove a --office-slot flag or an office.json entry.',
      },
    )
  }
  const config: OfficeConfig = { ...read.config, slots }
  // An empty board is valid but silent otherwise: say how to put something on it.
  const emptyNotice =
    slots.length === 0
      ? 'No Office slots are configured: pass --office-slot <slot>=<root> or add slots to office.json'
      : null

  const themeId = options.themeId ?? config.themeId
  const theme = loadOfficeTheme({
    configHome,
    themeId,
    defaultAtlas: options.atlas ?? bundledOfficeAtlas(),
  })

  // The snapshot and presentation fields must name the same effective theme, including a
  // rejected override that falls back to the default. The loaded selection is the single
  // source of truth, so the portfolio never re-applies the office.json id over it.
  const effectiveConfig: OfficeConfig = { ...config, themeId: theme.themeId }
  const effectiveRead: OfficeConfigRead = {
    ...read,
    config: effectiveConfig,
    notices: emptyNotice === null ? [...read.notices] : [...read.notices, emptyNotice],
  }

  const portfolio = createOfficePortfolio({
    configHome,
    // The startup read above already happened. Give the portfolio that exact result so a
    // launch reads office.json once and never re-reads it during a refresh.
    readConfig: () => effectiveRead,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.invoke === undefined ? {} : { invoke: options.invoke }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })

  // Warm the first snapshot before binding. This validates and pins every configured root
  // and runs the three sources only for validated slots; missing checkouts stay visible as
  // unavailable cards and do not prevent the listener from starting.
  const startup = await portfolio.load()
  let warmed: OfficePortfolioLoad | null = startup

  // One session token for the listener and the dispatch session: the cookie carries it,
  // and a dispatch order must come from the same process session.
  const token = randomBytes(24).toString('base64url')

  // ADR-0030/ADR-0033: dispatch is a session-only opt-in, needs an interactive terminal for
  // the typed approval, and is never enabled by office.json or a repository value.
  let dispatchSession: DispatchSession | null = null
  let dispatchRuntime: DispatchRuntime | null = null
  if (options.dispatch === true) {
    const roots = effectiveConfig.slots
      .map((slot) => slot.root)
      .filter((root): root is string => typeof root === 'string')
    const store = prepareDispatchStore(roots.length === 0 ? [process.cwd()] : roots, options.env)
    // ADR-0033: a listener start reconciles the store it is about to serve, under the
    // global lock. Crash leftovers behind provably finished orders are cleared, pending
    // orders past their persisted deadline expire (including across a restart), and old
    // terminal records are pruned -- except an unresolved UNKNOWN, which prune keeps.
    const maintenance = options.now === undefined ? {} : { now: options.now() }
    await maintainDispatchStore({ store, ...maintenance })
    // The bridge and proxy live for the listener; a platform without containment still
    // gets a working Office, and the launch refuses each order with the reason.
    dispatchRuntime = await createDispatchRuntime({
      store,
      modelHost: DISPATCH_MODEL_HOST,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.now === undefined ? {} : { now: options.now }),
      // The complete target recheck at launch: pinned repository identity, ticket URL
      // repository and the registered claim, on top of the instance proof.
      verifyTarget: (selection) =>
        verifyDispatchSelection(selection, {
          verifyMembership: true,
          ...(options.env === undefined ? {} : { env: options.env }),
        }),
    })
    const runtime = dispatchRuntime
    dispatchSession = createDispatchSession({
      store,
      sessionId: token,
      input: dispatchInput,
      output: options.dispatchOutput ?? process.stderr,
      launch: (input) => runtime.launch(input),
      launchAvailability: runtime.availability,
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    if (dispatchSession.wiring === null) {
      throw new AnvilError(ErrorCode.Usage, `--dispatch is unavailable: ${dispatchSession.reason}`, {
        hint: 'Dispatch needs an interactive terminal that can show the typed approval.',
      })
    }
    // The startup snapshot was loaded before the session existed; offer its claims too.
    dispatchSession.update(startup.snapshot)
  }

  let server: OfficeServerHandle
  try {
    server = await createOfficeServer({
      port: options.port ?? 0,
      token,
      ...(dispatchSession?.wiring === null || dispatchSession?.wiring === undefined
        ? {}
        : { dispatch: dispatchSession.wiring }),
      theme: {
        themeId: theme.themeId,
        name: theme.name,
        labels: theme.labels,
        atlas: theme.atlas,
        notices: theme.notices,
      },
      loadSnapshot: async () => {
        let value: OfficeSnapshot
        if (warmed !== null) {
          const first = warmed
          warmed = null
          value = first.snapshot
        } else {
          value = (await portfolio.load()).snapshot
        }
        // A fresh snapshot is a fresh selection generation: old selection ids stop
        // resolving, which is the "fresh selection" rule for a changed target.
        dispatchSession?.update(value)
        return value
      },
    })
  } catch (error) {
    throw bindFailure(error, options.port ?? 0)
  }

  const removeSignalHandlers = (): void => {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
  }

  let closing: Promise<void> | null = null
  let closedCode: number | null = null
  let settle: ((code: number) => void) | null = null
  const waitPromise = new Promise<number>((resolveWait) => {
    settle = resolveWait
  })

  async function shutdown(code: number): Promise<void> {
    if (closedCode === null) closedCode = code
    try {
      closing ??= (async () => {
        // The approval queue reads the terminal; stop it before the listener goes away.
        // The listener still closes if that cleanup fails: a stuck prompt must not leave
        // the server accepting requests.
        try {
          await dispatchSession?.close()
        } finally {
          try {
            await dispatchRuntime?.close()
          } finally {
            await server.close()
          }
        }
      })().finally(removeSignalHandlers)
      await closing
    } catch {
      // A close failure cannot leave this process serving: the signal handler still
      // resolves with the signal status. The listener has already stopped accepting.
    } finally {
      const resolveWait = settle
      settle = null
      resolveWait?.(closedCode)
    }
  }

  function onSigint(): void {
    void shutdown(SIGNAL_EXIT.SIGINT)
  }

  function onSigterm(): void {
    void shutdown(SIGNAL_EXIT.SIGTERM)
  }

  if (options.installSignalHandlers !== false) {
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)
  }

  return {
    server,
    config: effectiveConfig,
    configFileState: effectiveRead.fileState,
    configNotices: [...effectiveRead.notices],
    theme,
    snapshot: startup.snapshot,
    dispatch: dispatchSession !== null,
    dispatchAvailability: dispatchRuntime?.availability ?? null,
    close: () => shutdown(0),
    wait: () => waitPromise,
  }
}
