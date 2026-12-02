import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface OfficeGitFixture {
  env: NodeJS.ProcessEnv
  git(cwd: string, ...args: string[]): string
}

/**
 * Build a Git environment that no host setting can redirect.
 *
 * Office validation deliberately honors the user's Git configuration, including
 * `url.<base>.insteadOf` rewrites, so a test that inherited the real environment would
 * depend on the machine running it. Start from `process.env`, drop every `GIT_*` value
 * (Windows names are case-insensitive), and point Git at an empty per-test global config
 * plus a temporary home. Tests may add their own hostile values on top to prove those
 * values cannot redirect validation.
 *
 * `directory` is a test-owned scratch directory; this helper writes only inside it.
 */
export function createOfficeGitFixture(directory: string): OfficeGitFixture {
  const home = join(directory, 'home')
  const configHome = join(directory, 'xdg-config')
  mkdirSync(home, { recursive: true })
  mkdirSync(configHome, { recursive: true })
  const configFile = join(directory, 'gitconfig')
  writeFileSync(configFile, '', 'utf8')

  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key]
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: configHome,
    GIT_CONFIG_GLOBAL: configFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Anvil Test',
    GIT_AUTHOR_EMAIL: 'anvil@example.invalid',
    GIT_COMMITTER_NAME: 'Anvil Test',
    GIT_COMMITTER_EMAIL: 'anvil@example.invalid',
  })

  return {
    env,
    git(cwd: string, ...args: string[]): string {
      return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' })
    },
  }
}
