/**
 * Shared Office startup for `anvil dashboard --office`.
 *
 * One read of `office.json`, one merged slot configuration, one theme selection, one
 * long-lived portfolio (and therefore one pin map), one warm snapshot and one isolated
 * loopback listener. The command adapter only prints the result and waits for shutdown.
 *
 * This module does not register a command, route or MCP tool of its own.
 */

import { AnvilError, ErrorCode } from '@anvil/core'
import type { OfficeSlotName, OfficeSnapshot } from '@anvil/dashboard'
import { createOfficeServer, type DashboardInvoke, type OfficeServerHandle } from '@anvil/dashboard'
import { bundledOfficeAtlas } from './atlas.ts'
import { type OfficeConfig, type OfficeConfigRead, officeConfigHomeFromEnv, readOfficeConfig } from './config.ts'
import { createOfficePortfolio, type OfficePortfolioLoad } from './portfolio-snapshot.ts'
import { loadOfficeTheme, type OfficeThemeSelection } from './theme.ts'

export interface OfficeLaunchOptions {
  /** Per-slot roots from `--office-slot`; these override the same keys in office.json. */
  slots?: Partial<Record<OfficeSlotName, string>>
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
  /** Close the listener (and remove signal handlers). Safe to call more than once. */
  close(): Promise<void>
  /** Resolves when the listener closes; the value is the process exit status to return. */
  wait(): Promise<number>
}

const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const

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
  const configHome = options.configHome ?? officeConfigHomeFromEnv(options.env)
  const read = (options.readConfig ?? readOfficeConfig)({ configHome })

  // ADR-0028: a per-slot flag overrides that slot's file entry, while every other file
  // slot and every Youth academy mark survives unchanged.
  const config: OfficeConfig = {
    ...read.config,
    slots: { ...read.config.slots, ...(options.slots ?? {}) },
  }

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
  const effectiveRead: OfficeConfigRead = { ...read, config: effectiveConfig }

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

  let server: OfficeServerHandle
  try {
    server = await createOfficeServer({
      port: options.port ?? 0,
      theme: {
        themeId: theme.themeId,
        name: theme.name,
        labels: theme.labels,
        atlas: theme.atlas,
        notices: theme.notices,
      },
      loadSnapshot: async () => {
        if (warmed !== null) {
          const first = warmed
          warmed = null
          return first.snapshot
        }
        return (await portfolio.load()).snapshot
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
      closing ??= server.close().finally(removeSignalHandlers)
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
    close: () => shutdown(0),
    wait: () => waitPromise,
  }
}
