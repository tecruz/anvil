/**
 * User-global guidance inputs are optional; the portfolio boundary is not.
 *
 * ADR-0028 allows playbooks and installed skills to be read in portfolio mode only while
 * they resolve outside every Git checkout and worktree. A user may keep `ANVIL_PLAYBOOKS`,
 * `ANVIL_CONFIG_HOME` or an installed-skill directory inside a repository being worked on
 * (including a fourth sibling checkout). Reading it would let that checkout supply guidance
 * to an unrelated slot, so the source is ignored for the refresh and a notice is recorded.
 *
 * Resolution is deliberately physical: relative paths are resolved against the subprocess
 * working directory, and symlink aliases are resolved before ancestry is checked. Both a
 * `.git` directory (main checkout) and a `.git` file (linked worktree or submodule) mark a
 * boundary. Missing paths are checked through their nearest existing ancestor so a path
 * that would be read later cannot be mistaken for safe.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { skillSearchRoots } from '@anvil/discovery'
import { userPlaybookDir } from '@anvil/playbooks'

export interface PortfolioGuidancePolicy {
  /** True when a playbook directory, skill root or skill file may be read. */
  isAllowedPath(path: string, cwd: string): boolean
  /** One deduplicated notice per rejected source, in a stable order. */
  notices: string[]
}

export interface PortfolioGuidancePolicyOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
}

type GitEntryState = 'present' | 'absent' | 'unknown'

function gitEntryState(directory: string): GitEntryState {
  try {
    return lstatSync(join(directory, '.git'), { throwIfNoEntry: false }) !== undefined ? 'present' : 'absent'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Absence is not a checkout. Any other failure cannot prove the guidance source is
    // safe, so it is treated the same as finding a checkout boundary.
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent'
    return 'unknown'
  }
}

/**
 * Resolve symlinks for an existing path, or for its nearest existing ancestor.
 *
 * The path is walked as written, never passed through `resolve()` first: that would
 * collapse `..` lexically before the link is resolved, so `/tmp/link/../playbooks` with a
 * link into a checkout would be checked as `/tmp/playbooks`. Walking leftwards lets
 * `realpath` apply the link before the `..`, and the missing suffix is then appended to
 * the canonical prefix.
 */
function physicalPath(path: string, base?: string): string {
  // A relative path is joined to the base *as written*; resolving it first would collapse
  // `link/../x` lexically before the link is resolved.
  let current =
    isAbsolute(path) || base === undefined ? (isAbsolute(path) ? path : resolve(path)) : `${base}${sep}${path}`
  const trailing: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return trailing.length === 0 ? real : join(real, ...trailing.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return current
      trailing.push(basename(current))
      current = parent
    }
  }
}

/** True when `path` is a checkout root or lies below one. */
export function resolvesInsideCheckout(path: string, cwd: string): boolean {
  const target = physicalPath(path, cwd)
  let current = target
  for (;;) {
    // An unreadable `.git` probe is not evidence of safety, so it rejects the source.
    if (gitEntryState(current) !== 'absent') return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

/** Whether `candidate` is `root` or lies below it, using platform path semantics. */
function pathWithin(root: string, candidate: string): boolean {
  const base = process.platform === 'win32' ? root.toLowerCase() : root
  const target = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function sourceNotice(source: string, path: string): string {
  // Environment variables are named exactly as the user set them; filesystem sources name
  // the concrete directory or file that was ignored.
  const label = source.startsWith('ANVIL_') || source === path ? source : `${source} '${path}'`
  return `Global guidance ignored: ${label} resolves inside a Git checkout or worktree.`
}

/**
 * Build the policy for one portfolio read.
 *
 * The notices are derived from the same environment the command will use, so a rejected
 * source is named even when its directory does not exist yet. An explicit
 * `ANVIL_CONFIG_HOME` is reported once; the playbook and skill paths under it are implied
 * by that notice rather than repeated for every child path.
 */
export function createPortfolioGuidancePolicy(options: PortfolioGuidancePolicyOptions): PortfolioGuidancePolicy {
  const env = options.env ?? process.env
  const cwd = options.cwd
  const notices: string[] = []
  const seen = new Set<string>()
  // Physical paths already named by a source-level notice. Neither that directory nor
  // anything under it is reported again when its reader asks about a child path.
  const rejectedPaths = new Set<string>()

  const reject = (source: string, path: string): void => {
    rejectedPaths.add(physicalPath(path, cwd))
    const key = `${source}\0${path}`
    if (seen.has(key)) return
    seen.add(key)
    notices.push(sourceNotice(source, path))
  }

  /**
   * A stable label for a path rejected while a consumer was reading it. The skill name is
   * the directory holding `SKILL.md`, not the absolute install path, so the notice does not
   * leak the user's home directory and stays the same across machines.
   */
  const rejectedLabel = (path: string): string => {
    const name = basename(path)
    if (name === 'SKILL.md') return `skill file '${basename(dirname(path))}'`
    if (/\.ya?ml$/i.test(name)) return `playbook file '${name}'`
    return `guidance directory '${name}'`
  }

  const rejectPath = (path: string, base: string): void => {
    // The same skill file is probed once per matching playbook, and a directory may be
    // rejected both by the policy and by its reader. A source-level rejection already names
    // its directory, so its children are implied by that notice. Notice strings are the
    // dedupe key for everything else.
    const label = rejectedLabel(path)
    const physical = physicalPath(path, base)
    if ([...rejectedPaths].some((root) => pathWithin(root, physical)) || seen.has(label)) return
    seen.add(label)
    notices.push(`Global guidance ignored: ${label} resolves inside a Git checkout or worktree.`)
  }

  const allowed = (path: string, base: string = cwd): boolean => !resolvesInsideCheckout(path, base)

  const override = env.ANVIL_PLAYBOOKS
  if (override !== undefined && override !== '') {
    if (!allowed(override)) reject('ANVIL_PLAYBOOKS', override)
  }

  const configHome = env.ANVIL_CONFIG_HOME
  const configHomeRejected = configHome !== undefined && configHome !== '' && !allowed(configHome)
  if (configHomeRejected) {
    reject('ANVIL_CONFIG_HOME', configHome as string)
  }

  if (!configHomeRejected) {
    const userDir = userPlaybookDir(env)
    if (!allowed(userDir)) reject('user playbook directory', userDir)
    for (const root of skillSearchRoots(env)) {
      if (!allowed(root)) reject('installed skill directory', root)
    }
  }

  return {
    notices,
    isAllowedPath(path: string, policyCwd: string = cwd): boolean {
      if (allowed(path, policyCwd)) return true
      rejectPath(path, policyCwd)
      return false
    },
  }
}
