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
  return cleared
}
