/**
 * The internal Office portfolio join.
 *
 * This module connects the three unexposed pieces: the user-global `office.json` reader,
 * the fixed-slot Git validator and the dashboard snapshot loader. Nothing registers a CLI
 * command, flag, route or MCP tool; callers inside the CLI can later supply the result to the
 * Office listener once the read-safety slices are complete.
 *
 * ADR-0028 and ADR-0029 select the configured roots, Youth academy marks, theme and notices
 * at startup. A portfolio therefore reads `office.json` exactly once when it is created and
 * keeps that read for its lifetime; refreshes only revalidate the cached roots against the
 * existing pin map and rerun the three sources.
 *
 * The production invoker is the existing CLI invoker with the Office Git environment. It is
 * created here only so a future caller does not have to remember the environment rule; no
 * user-reachable path reaches this module yet.
 */

import { type DashboardInvoke, loadOfficeSnapshot, type OfficeSnapshot } from '@anvil/dashboard'
import type { GitRunner } from '@anvil/git'
import { createCliInvoker } from '../mcp.ts'
import { type OfficeConfig, type OfficeConfigRead, officeConfigHomeFromEnv, readOfficeConfig } from './config.ts'
import { officeGitEnvironment } from './environment.ts'
import { createOfficeSlotManager } from './slots.ts'

export interface OfficePortfolioOptions {
  configHome?: string
  env?: NodeJS.ProcessEnv
  runGit?: GitRunner
  invoke?: DashboardInvoke
  now?: () => Date
  /** The startup config reader. Tests can wrap it to observe that creation reads once. */
  readConfig?: (options: { configHome: string }) => OfficeConfigRead
}

export interface OfficePortfolioLoad {
  config: OfficeConfig
  fileState: OfficeConfigRead['fileState']
  notices: string[]
  snapshot: OfficeSnapshot
}

export interface OfficePortfolio {
  /**
   * Revalidate every slot from the startup config against the same pin map, then load three
   * sources. The config, file state and notices do not change after creation.
   */
  load(): Promise<OfficePortfolioLoad>
}

/** The production source invoker: the normal CLI process with command-scope Git injectors cleared. */
export function createOfficeDashboardInvoker(env: NodeJS.ProcessEnv = process.env): DashboardInvoke {
  return createCliInvoker({ env: officeGitEnvironment(env) })
}

/**
 * Create a portfolio that reads its startup config once and keeps its pin map across `load()` calls.
 *
 * ADR-0028 and ADR-0029 decide the configured roots, Youth academy marks, theme and notices at
 * startup, so creation reads `office.json` and caches the whole {@link OfficeConfigRead}. Every
 * later `load()` revalidates Git identity from that same config but never adopts a different
 * canonical root. A one-shot {@link loadOfficePortfolio} call creates a fresh portfolio and
 * therefore starts unpinned with its own single startup read.
 */
export function createOfficePortfolio(options: OfficePortfolioOptions = {}): OfficePortfolio {
  const configHome = options.configHome ?? officeConfigHomeFromEnv(options.env)
  const readConfig = options.readConfig ?? readOfficeConfig
  const read = readConfig({ configHome })
  const manager = createOfficeSlotManager({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.runGit === undefined ? {} : { runGit: options.runGit }),
  })
  const invoke = options.invoke ?? createOfficeDashboardInvoker(options.env)

  return {
    async load(): Promise<OfficePortfolioLoad> {
      const slots = await manager.validate({
        roots: read.config.slots,
        youthAcademy: read.config.youthAcademy,
      })
      const snapshot = await loadOfficeSnapshot({
        slots,
        invoke,
        themeId: read.config.themeId,
        notices: read.notices,
        ...(options.now === undefined ? {} : { now: options.now }),
      })
      return {
        config: read.config,
        fileState: read.fileState,
        notices: [...read.notices],
        snapshot,
      }
    },
  }
}

/** One startup-style load with a fresh portfolio, so `office.json` is read once. */
export async function loadOfficePortfolio(options: OfficePortfolioOptions = {}): Promise<OfficePortfolioLoad> {
  return createOfficePortfolio(options).load()
}
