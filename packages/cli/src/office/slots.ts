/**
 * Fixed Office slots and their local Git validation.
 *
 * There are exactly three slots, in board order. A slot is a checkout only when the
 * configured root is the main worktree's canonical top level and both the repo-local
 * `remote.origin.url` and the effective URL Git reports after `insteadOf` rewrites name the
 * same GitHub repository. A missing checkout, a non-repository or a linked worktree is
 * unavailable; a top-level or origin failure is an identity mismatch.
 *
 * Every metadata read is an argument array through the injected Git runner. Nothing here
 * fetches, writes, uses a shell or enumerates siblings. The first successful validation pins
 * the canonical physical root for the lifetime of this manager instance; later refreshes
 * revalidate against that pin rather than adopting a new root.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { OfficeSlotName, OfficeSlotValidation } from '@anvil/dashboard'
import { OFFICE_SLOT_NAMES } from '@anvil/dashboard'
import { type GitRunner, git, normalizeGitPath, type RunResult, readOnlyGitEnv } from '@anvil/git'
import { officeGitEnvironment } from './environment.ts'

export type { OfficeSlotValidation }

const SLOT_IDENTITIES: Record<OfficeSlotName, { owner: string; repo: string }> = {
  anvil: { owner: 'tecruz', repo: 'anvil' },
  CountryTracker: { owner: 'tecruz', repo: 'CountryTracker' },
  'cannon-clash': { owner: 'tecruz', repo: 'cannon-clash' },
}

export interface OfficeSlotManager {
  validate(options: {
    roots: Partial<Record<OfficeSlotName, string>>
    youthAcademy: readonly OfficeSlotName[]
  }): Promise<OfficeSlotValidation[]>
}

export interface CreateOfficeSlotManagerOptions {
  env?: NodeJS.ProcessEnv
  runGit?: GitRunner
}

/**
 * Compare canonical physical paths with the host's rules.
 *
 * Canonicalization happens at the call site with `realpathSync.native`. Windows compares
 * case-insensitively because its filesystem does; POSIX compares exactly. The platform is a
 * parameter so the policy can be tested on every host.
 */
export function sameCanonicalPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * The closed GitHub remote grammar approved for Office slot identity.
 *
 * Accepted forms, each with an optional lowercase `.git` suffix and at most one trailing `/`:
 *
 *   https://github.com/<owner>/<repo>          (:443 is the only allowed https port)
 *   git@github.com:<owner>/<repo>              (scp-style; no port)
 *   ssh://git@github.com/<owner>/<repo>        (:22 is the only allowed ssh port)
 *
 * Host and owner/repo are case-insensitive. Everything else is fail-closed: another scheme
 * or host, any userinfo/credentials other than the exact SSH user `git`, a query, fragment,
 * extra or empty path segment, percent-encoding, or any non-default port is rejected.
 */
export function matchesGithubIdentity(url: string, owner: string, repo: string): boolean {
  if (typeof url !== 'string' || url === '') return false
  if (/[\u0000-\u001f\u007f\s]/.test(url)) return false
  if (url.includes('%') || url.includes('?') || url.includes('#')) return false

  let rest: string
  if (url.startsWith('https://')) {
    const afterScheme = url.slice('https://'.length)
    const slash = afterScheme.indexOf('/')
    if (slash <= 0) return false
    const authority = afterScheme.slice(0, slash)
    if (authority.includes('@') || authority.includes('\\')) return false
    const lowerAuthority = authority.toLowerCase()
    if (lowerAuthority !== 'github.com' && lowerAuthority !== 'github.com:443') return false
    rest = afterScheme.slice(slash + 1)
  } else if (url.startsWith('ssh://')) {
    const afterScheme = url.slice('ssh://'.length)
    const slash = afterScheme.indexOf('/')
    if (slash <= 0) return false
    const authority = afterScheme.slice(0, slash)
    const userParts = authority.split('@')
    if (userParts.length !== 2 || userParts[0] !== 'git') return false
    let host = userParts[1] as string
    if (host.includes(':')) {
      const portParts = host.split(':')
      if (portParts.length !== 2 || portParts[1] !== '22') return false
      host = portParts[0] as string
    }
    if (host.toLowerCase() !== 'github.com') return false
    rest = afterScheme.slice(slash + 1)
  } else if (url.startsWith('git@')) {
    const colon = url.indexOf(':')
    if (colon <= 'git@'.length) return false
    const authority = url.slice(0, colon)
    const userParts = authority.split('@')
    if (userParts.length !== 2 || userParts[0] !== 'git') return false
    if ((userParts[1] as string).toLowerCase() !== 'github.com') return false
    rest = url.slice(colon + 1)
    if (rest.includes(':')) return false
  } else {
    return false
  }

  let path = rest
  if (path.endsWith('/')) path = path.slice(0, -1)
  if (path === '' || path.includes('\\') || path.includes(':')) return false
  if (path.endsWith('.git')) path = path.slice(0, -'.git'.length)
  const parts = path.split('/')
  if (parts.length !== 2) return false
  const pathOwner = parts[0] as string
  const pathRepo = parts[1] as string
  if (pathOwner === '' || pathRepo === '') return false
  return pathOwner.toLowerCase() === owner.toLowerCase() && pathRepo.toLowerCase() === repo.toLowerCase()
}

function unavailable(
  name: OfficeSlotName,
  configuredRoot: string | null,
  pinnedRoot: string | null,
  youthAcademy: boolean,
  reason: string,
): OfficeSlotValidation {
  return {
    name,
    status: 'unavailable',
    configuredRoot,
    canonicalRoot: null,
    pinnedRoot,
    reason,
    youthAcademy,
  }
}

function identityMismatch(
  name: OfficeSlotName,
  configuredRoot: string | null,
  pinnedRoot: string | null,
  youthAcademy: boolean,
  reason: string,
): OfficeSlotValidation {
  return {
    name,
    status: 'identity-mismatch',
    configuredRoot,
    canonicalRoot: null,
    pinnedRoot,
    reason,
    youthAcademy,
  }
}

function outputLines(stdout: string): string[] {
  const lines = stdout.replace(/\r\n/g, '\n').split('\n')
  // Git terminates the last value with a newline. Remove only that terminator: an empty
  // value in the middle is still a value and must count toward "exactly one".
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Create a slot manager with one process-lifetime pin map.
 *
 * The manager is intentionally the unit that owns the pins. A caller that wants to refresh
 * the board reuses the same manager; a new process or a new manager starts with no pins.
 */
export function createOfficeSlotManager(options: CreateOfficeSlotManagerOptions = {}): OfficeSlotManager {
  const pins = new Map<OfficeSlotName, string>()
  const runGit = options.runGit ?? git
  const env = officeGitEnvironment(readOnlyGitEnv(options.env ?? process.env))

  const run = async (args: string[], cwd: string): Promise<RunResult | null> => {
    try {
      return await runGit(args, { cwd, env })
    } catch {
      return null
    }
  }

  const validateOne = async (
    name: OfficeSlotName,
    rawRoot: string | undefined,
    youthAcademy: boolean,
  ): Promise<OfficeSlotValidation> => {
    const configuredRoot = typeof rawRoot === 'string' ? rawRoot : null
    const pin = pins.get(name) ?? null
    const target = pin ?? configuredRoot
    if (target === null) {
      return {
        name,
        status: 'not-configured',
        configuredRoot: null,
        canonicalRoot: null,
        pinnedRoot: null,
        reason: null,
        youthAcademy,
      }
    }

    let canonical: string
    try {
      canonical = realpathSync.native(target)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return unavailable(name, configuredRoot, pin, youthAcademy, `checkout is not available: ${detail}`)
    }

    const targetStat = lstatSync(canonical, { throwIfNoEntry: false })
    if (targetStat === undefined || !targetStat.isDirectory()) {
      return unavailable(name, configuredRoot, pin, youthAcademy, 'the configured root is not a directory')
    }
    // The pin is a physical path. A link introduced at the same path must not silently move
    // validation to another directory for the rest of the process.
    if (pin !== null && !sameCanonicalPath(canonical, pin)) {
      return unavailable(name, configuredRoot, pin, youthAcademy, 'the pinned canonical root changed')
    }

    const topLevelResult = await run(['rev-parse', '--show-toplevel'], canonical)
    if (topLevelResult === null || topLevelResult.exitCode !== 0) {
      const detail = topLevelResult?.stderr.trim() || topLevelResult?.stdout.trim() || 'git could not read it'
      return unavailable(name, configuredRoot, pin, youthAcademy, `not a Git checkout: ${detail}`)
    }
    const topLevel = normalizeGitPath(topLevelResult.stdout)

    const commonResult = await run(['rev-parse', '--path-format=absolute', '--git-common-dir'], canonical)
    const gitDirResult = await run(['rev-parse', '--path-format=absolute', '--absolute-git-dir'], canonical)
    if (commonResult === null || commonResult.exitCode !== 0 || gitDirResult === null || gitDirResult.exitCode !== 0) {
      return unavailable(name, configuredRoot, pin, youthAcademy, 'Git metadata could not be read')
    }
    const commonDir = normalizeGitPath(commonResult.stdout)
    const gitDir = normalizeGitPath(gitDirResult.stdout)

    // A linked worktree has its own absolute git dir but shares the main repository's common
    // dir. It is explicitly unavailable; it is never redirected to the main worktree root.
    if (!sameCanonicalPath(commonDir, gitDir)) {
      return unavailable(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        'the configured root is a linked worktree; configure the main worktree root instead',
      )
    }

    if (!sameCanonicalPath(topLevel, canonical)) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: Git top level ${topLevel} does not match the configured root`,
      )
    }

    const mainRoot = basename(commonDir) === '.git' ? dirname(commonDir) : null
    if (mainRoot === null) {
      return unavailable(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        'the main worktree root could not be derived from the common Git directory',
      )
    }
    if (!sameCanonicalPath(mainRoot, canonical)) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: main worktree root ${mainRoot} does not match the configured root`,
      )
    }

    const rawResult = await run(['config', '--local', '--get-all', 'remote.origin.url'], canonical)
    const effectiveResult = await run(['ls-remote', '--get-url', 'origin'], canonical)
    const identity = SLOT_IDENTITIES[name]
    if (rawResult === null || rawResult.exitCode !== 0) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: ${name} has no repo-local remote.origin.url`,
      )
    }
    const rawUrls = outputLines(rawResult.stdout)
    if (rawUrls.length !== 1) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: expected exactly one repo-local remote.origin.url, found ${rawUrls.length}`,
      )
    }
    if (!matchesGithubIdentity(rawUrls[0] as string, identity.owner, identity.repo)) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: remote.origin.url is not github.com/${identity.owner}/${identity.repo}`,
      )
    }

    if (effectiveResult === null || effectiveResult.exitCode !== 0) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: the effective origin could not be read`,
      )
    }
    const effectiveUrls = outputLines(effectiveResult.stdout)
    if (effectiveUrls.length !== 1) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: expected exactly one effective origin URL, found ${effectiveUrls.length}`,
      )
    }
    if (!matchesGithubIdentity(effectiveUrls[0] as string, identity.owner, identity.repo)) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        `identity mismatch: the effective origin is not github.com/${identity.owner}/${identity.repo}`,
      )
    }

    pins.set(name, canonical)
    return {
      name,
      status: 'validated',
      configuredRoot,
      canonicalRoot: canonical,
      pinnedRoot: canonical,
      reason: null,
      youthAcademy,
    }
  }

  return {
    async validate(validateOptions): Promise<OfficeSlotValidation[]> {
      const marks = new Set<string>(validateOptions.youthAcademy)
      const results: OfficeSlotValidation[] = []
      for (const name of OFFICE_SLOT_NAMES) {
        results.push(await validateOne(name, validateOptions.roots[name], marks.has(name)))
      }
      return results
    },
  }
}
