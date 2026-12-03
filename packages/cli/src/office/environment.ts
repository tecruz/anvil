/**
 * The Git environment for Office reads.
 *
 * Office validation and the three snapshot sources must all see the same repository. PR 1
 * already removes the environment variables that select a repository (`GIT_DIR`,
 * `GIT_WORK_TREE`, ...). Git also accepts command-scope configuration through environment
 * variables, which can redirect repository discovery just as effectively:
 *
 *   GIT_CONFIG_COUNT=1
 *   GIT_CONFIG_KEY_0=core.worktree
 *   GIT_CONFIG_VALUE_0=/somewhere/else
 *
 * Those injectors are separate from ordinary configuration. Removing them here keeps the
 * user's real Git configuration (including `url.<base>.insteadOf` rewrites) intact, so the
 * effective origin can still be checked rather than silently normalized away.
 */

import { clearGitRepositoryOverrides } from '@anvil/git'

/** Command-scope configuration variables that Git reads from the environment. */
const GIT_CONFIG_INJECTOR = /^(?:GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS)$/i

/**
 * Private read-mode marker for portfolio subprocesses.
 *
 * This is set only by {@link officeGitEnvironment}, which is used by the Office invoker and
 * slot validation. It is deliberately not a CLI flag or documented setting: normal CLI,
 * single-repo dashboard and MCP invocations never set it and keep their existing behavior.
 */
export const PORTFOLIO_READ_MARKER = 'ANVIL_INTERNAL_PORTFOLIO_READ'

/** True when this process was started by the Office portfolio invoker. */
export function isPortfolioReadMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PORTFOLIO_READ_MARKER] === '1'
}

/**
 * A copy of `env` safe for Office validation and source subprocesses.
 *
 * Repository selectors are cleared by PR 1's helper; command-scope configuration injectors
 * are removed here, matching every key case-insensitively. Ordinary values such as `PATH`,
 * `HOME`, `ANVIL_CONFIG_HOME`, `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM` are preserved.
 */
export function officeGitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleared = clearGitRepositoryOverrides(env)
  for (const key of Object.keys(cleared)) {
    if (GIT_CONFIG_INJECTOR.test(key)) delete cleared[key]
  }
  // Environment variable names are case-insensitive on Windows. Remove every spelling of
  // an inherited marker before setting the canonical one, so a lowercase `...=0` cannot
  // survive beside it and win when the child is launched.
  for (const key of Object.keys(cleared)) {
    if (key.toLowerCase() === PORTFOLIO_READ_MARKER.toLowerCase()) delete cleared[key]
  }
  cleared[PORTFOLIO_READ_MARKER] = '1'
  return cleared
}
