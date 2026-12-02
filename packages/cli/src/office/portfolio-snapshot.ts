/**
 * The internal Office portfolio join.
 *
 * This module connects the three unexposed pieces: the user-global `office.json` reader,
 * the fixed-slot Git validator and the dashboard snapshot loader. Nothing registers a CLI
 * command, flag, route or MCP tool; callers inside the CLI can later supply the result to the
 * Office listener once the read-safety slices are complete.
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
}

export interface OfficePortfolioLoad {
  config: OfficeConfig
  fileState: OfficeConfigRead['fileState']
  notices: string[]
  snapshot: OfficeSnapshot
}

export interface OfficePortfolio {
  /** Read config, revalidate every slot against the same pin map, then load three sources. */
  load(): Promise<OfficePortfolioLoad>
}

/** The production source invoker: the normal CLI process with command-scope Git injectors cleared. */
export function createOfficeDashboardInvoker(env: NodeJS.ProcessEnv = process.env): DashboardInvoke {
  return createCliInvoker({ env: officeGitEnvironment(env) })
}

/**
 * Create a portfolio that keeps its pin map across `load()` calls.
 *
 * Reusing this object is what makes the pin last "until restart": calling `load()` again
 * revalidates Git identity but never adopts a different canonical root. A one-shot
 * {@link loadOfficePortfolio} call creates a fresh manager and therefore starts unpinned.
 */
export function createOfficePortfolio(options: OfficePortfolioOptions = {}): OfficePortfolio {
  const configHome = options.configHome ?? officeConfigHomeFromEnv(options.env)
  const manager = createOfficeSlotManager({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.runGit === undefined ? {} : { runGit: options.runGit }),
  })
  const invoke = options.invoke ?? createOfficeDashboardInvoker(options.env)

  return {
    async load(): Promise<OfficePortfolioLoad> {
      const read = readOfficeConfig({ configHome })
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

/** One startup/refresh-style load with a fresh manager. */
export async function loadOfficePortfolio(options: OfficePortfolioOptions = {}): Promise<OfficePortfolioLoad> {
  return createOfficePortfolio(options).load()
}
