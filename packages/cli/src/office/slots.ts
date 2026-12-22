/**
 * Office slots and their local Git validation (ADR-0034).
 *
 * A slot is a checkout only when its configured root is the main worktree's canonical top
 * level. When the operator configured a GitHub identity, both the repo-local
 * `remote.origin.url` and the effective URL Git reports after `insteadOf` rewrites must
 * match it, and any failure there is an identity mismatch. Without one, the identity is
 * detected from those URLs and labelled as detected: the slot can still be read, but a
 * detected identity is never presented as an operator-declared trust anchor. A missing
 * checkout, a non-repository or a linked worktree stays unavailable.
 *
 * Every metadata read is an argument array through the injected Git runner. Nothing here
 * fetches, writes, uses a shell or enumerates siblings. The first successful validation pins
 * the canonical physical root for the lifetime of this manager instance; later refreshes
 * revalidate against that pin rather than adopting a new root.
 */

import { lstatSync, realpathSync } from 'node:fs'
import type { OfficeSlotIdentity, OfficeSlotName, OfficeSlotValidation } from '@anvil/dashboard'
import { type GitRunner, git, normalizeGitPath, type RunResult, readOnlyGitEnv, sameCanonicalPath } from '@anvil/git'
import { officeGitEnvironment } from './environment.ts'

export type { OfficeSlotValidation }
export { sameCanonicalPath }

/** One configured slot root and the identity the operator expects it to be. */
export interface OfficeSlotConfig {
  id: string
  root: string | null
  /** Expected `owner/name` on github.com; null detects it from the checkout's origin. */
  repo: string | null
}

export interface OfficeSlotManager {
  validate(options: {
    slots: readonly OfficeSlotConfig[]
    youthAcademy: readonly OfficeSlotName[]
  }): Promise<OfficeSlotValidation[]>
}

export interface CreateOfficeSlotManagerOptions {
  env?: NodeJS.ProcessEnv
  runGit?: GitRunner
  /** Revalidation seam: start from an already-pinned canonical root map. */
  initialPins?: ReadonlyMap<OfficeSlotName, string>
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
  const parsed = parseGithubIdentity(url)
  return (
    parsed !== null &&
    parsed.owner.toLowerCase() === owner.toLowerCase() &&
    parsed.repo.toLowerCase() === repo.toLowerCase()
  )
}

/**
 * The `owner/repo` a GitHub remote names, or null when it is not the closed grammar.
 *
 * One parser for both the configured-identity comparison and the detected identity: two
 * grammars would eventually disagree about which URL is a GitHub origin.
 */
export function parseGithubIdentity(url: string): { owner: string; repo: string } | null {
  if (typeof url !== 'string' || url === '') return null
  if (/[\u0000-\u001f\u007f\s]/.test(url)) return null
  if (url.includes('%') || url.includes('?') || url.includes('#')) return null

  let rest: string
  if (url.startsWith('https://')) {
    const afterScheme = url.slice('https://'.length)
    const slash = afterScheme.indexOf('/')
    if (slash <= 0) return null
    const authority = afterScheme.slice(0, slash)
    if (authority.includes('@') || authority.includes('\\')) return null
    const lowerAuthority = authority.toLowerCase()
    if (lowerAuthority !== 'github.com' && lowerAuthority !== 'github.com:443') return null
    rest = afterScheme.slice(slash + 1)
  } else if (url.startsWith('ssh://')) {
    const afterScheme = url.slice('ssh://'.length)
    const slash = afterScheme.indexOf('/')
    if (slash <= 0) return null
    const authority = afterScheme.slice(0, slash)
    const userParts = authority.split('@')
    if (userParts.length !== 2 || userParts[0] !== 'git') return null
    let host = userParts[1] as string
    if (host.includes(':')) {
      const portParts = host.split(':')
      if (portParts.length !== 2 || portParts[1] !== '22') return null
      host = portParts[0] as string
    }
    if (host.toLowerCase() !== 'github.com') return null
    rest = afterScheme.slice(slash + 1)
  } else if (url.startsWith('git@')) {
    const colon = url.indexOf(':')
    if (colon <= 'git@'.length) return null
    const authority = url.slice(0, colon)
    const userParts = authority.split('@')
    if (userParts.length !== 2 || userParts[0] !== 'git') return null
    if ((userParts[1] as string).toLowerCase() !== 'github.com') return null
    rest = url.slice(colon + 1)
    if (rest.includes(':')) return null
  } else {
    return null
  }

  let path = rest
  if (path.endsWith('/')) path = path.slice(0, -1)
  if (path === '' || path.includes('\\') || path.includes(':')) return null
  if (path.endsWith('.git')) path = path.slice(0, -'.git'.length)
  const parts = path.split('/')
  if (parts.length !== 2) return null
  const pathOwner = parts[0] as string
  const pathRepo = parts[1] as string
  if (pathOwner === '' || pathRepo === '') return null
  return { owner: pathOwner, repo: pathRepo }
}

function unavailable(
  name: OfficeSlotName,
  configuredRoot: string | null,
  pinnedRoot: string | null,
  youthAcademy: boolean,
  identity: OfficeSlotIdentity | null,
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
    identity,
  }
}

function identityMismatch(
  name: OfficeSlotName,
  configuredRoot: string | null,
  pinnedRoot: string | null,
  youthAcademy: boolean,
  identity: OfficeSlotIdentity | null,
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
    identity,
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
 * `owner/name` as a configured identity, or null when the value is not exactly that.
 *
 * The config parser already rejects a malformed value; this keeps the slot manager safe
 * when it is called directly, as tests and future callers do.
 */
function configuredIdentity(repo: string | null): OfficeSlotIdentity | null {
  if (repo === null) return null
  const slash = repo.indexOf('/')
  if (slash <= 0 || slash === repo.length - 1 || repo.indexOf('/', slash + 1) !== -1) return null
  return { owner: repo.slice(0, slash), repo: repo.slice(slash + 1), source: 'configured' }
}

/**
 * Create a slot manager with one process-lifetime pin map.
 *
 * The manager is intentionally the unit that owns the pins. A caller that wants to refresh
 * the board reuses the same manager; a new process or a new manager starts with no pins.
 */
export function createOfficeSlotManager(options: CreateOfficeSlotManagerOptions = {}): OfficeSlotManager {
  const pins = new Map<OfficeSlotName, string>(options.initialPins ?? [])
  const runGit = options.runGit ?? git
  const env = officeGitEnvironment(readOnlyGitEnv(options.env ?? process.env))

  const run = async (args: string[], cwd: string): Promise<RunResult | null> => {
    try {
      return await runGit(args, { cwd, env })
    } catch {
      return null
    }
  }

  const validateOne = async (slot: OfficeSlotConfig, youthAcademy: boolean): Promise<OfficeSlotValidation> => {
    const name = slot.id
    const configuredRoot = slot.root
    const declared = configuredIdentity(slot.repo)
    if (slot.repo !== null && declared === null) {
      return identityMismatch(
        name,
        configuredRoot,
        null,
        youthAcademy,
        null,
        'identity mismatch: the configured repository is not owner/name',
      )
    }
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
        identity: declared,
      }
    }

    let canonical: string
    try {
      canonical = realpathSync.native(target)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return unavailable(name, configuredRoot, pin, youthAcademy, declared, `checkout is not available: ${detail}`)
    }

    const targetStat = lstatSync(canonical, { throwIfNoEntry: false })
    if (targetStat === undefined || !targetStat.isDirectory()) {
      return unavailable(name, configuredRoot, pin, youthAcademy, declared, 'the configured root is not a directory')
    }
    // The pin is a physical path. A link introduced at the same path must not silently move
    // validation to another directory for the rest of the process.
    if (pin !== null && !sameCanonicalPath(canonical, pin)) {
      return unavailable(name, configuredRoot, pin, youthAcademy, declared, 'the pinned canonical root changed')
    }

    const topLevelResult = await run(['rev-parse', '--show-toplevel'], canonical)
    if (topLevelResult === null || topLevelResult.exitCode !== 0) {
      const detail = topLevelResult?.stderr.trim() || topLevelResult?.stdout.trim() || 'git could not read it'
      return unavailable(name, configuredRoot, pin, youthAcademy, declared, `not a Git checkout: ${detail}`)
    }
    const topLevel = normalizeGitPath(topLevelResult.stdout)

    const commonResult = await run(['rev-parse', '--path-format=absolute', '--git-common-dir'], canonical)
    const gitDirResult = await run(['rev-parse', '--path-format=absolute', '--absolute-git-dir'], canonical)
    if (commonResult === null || commonResult.exitCode !== 0 || gitDirResult === null || gitDirResult.exitCode !== 0) {
      return unavailable(name, configuredRoot, pin, youthAcademy, declared, 'Git metadata could not be read')
    }
    const commonDir = normalizeGitPath(commonResult.stdout)
    const gitDir = normalizeGitPath(gitDirResult.stdout)

    // A linked worktree has its own absolute git dir but shares the main repository's common
    // dir. A main worktree -- including one created with `git init --separate-git-dir` -- has
    // a git dir equal to its common dir. Comparing the two physical directories is the whole
    // test: never derive the root from the common dir's basename or parent, because a
    // separate metadata directory need not be named `.git` or sit inside the worktree.
    if (!sameCanonicalPath(gitDir, commonDir)) {
      return unavailable(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        declared,
        'the configured root is a linked worktree; configure the main worktree root instead',
      )
    }

    // For a main worktree the canonical top level Git reports *is* the main worktree root.
    // It must still equal the canonical configured root or the existing pin.
    if (!sameCanonicalPath(topLevel, canonical)) {
      return identityMismatch(
        name,
        configuredRoot,
        pin,
        youthAcademy,
        declared,
        `identity mismatch: Git top level ${topLevel} does not match the configured root`,
      )
    }

    const rawResult = await run(['config', '--local', '--get-all', 'remote.origin.url'], canonical)
    const effectiveResult = await run(['ls-remote', '--get-url', 'origin'], canonical)
    const rawUrls = rawResult === null || rawResult.exitCode !== 0 ? null : outputLines(rawResult.stdout)
    const effectiveUrls =
      effectiveResult === null || effectiveResult.exitCode !== 0 ? null : outputLines(effectiveResult.stdout)

    let identity: OfficeSlotIdentity | null = declared
    if (declared !== null) {
      // A configured identity is the trust anchor: every origin read must agree with it.
      if (rawUrls === null) {
        return identityMismatch(
          name,
          configuredRoot,
          pin,
          youthAcademy,
          declared,
          `identity mismatch: ${name} has no repo-local remote.origin.url`,
        )
      }
      if (rawUrls.length !== 1) {
        return identityMismatch(
          name,
          configuredRoot,
          pin,
          youthAcademy,
          declared,
          `identity mismatch: expected exactly one repo-local remote.origin.url, found ${rawUrls.length}`,
        )
      }
      if (!matchesGithubIdentity(rawUrls[0] as string, declared.owner, declared.repo)) {
        return identityMismatch(
          name,
          configuredRoot,
          pin,
          youthAcademy,
          declared,
          `identity mismatch: remote.origin.url is not github.com/${declared.owner}/${declared.repo}`,
        )
      }
      if (effectiveUrls === null) {
        return identityMismatch(
          name,
          configuredRoot,
          pin,
          youthAcademy,
          declared,
          'identity mismatch: the effective origin could not be read',
        )
      }
      if (effectiveUrls.length !== 1) {
        return identityMismatch(
          name,
          configuredRoot,
          pin,
          youthAcademy,
          declared,
          `identity mismatch: expected exactly one effective origin URL, found ${effectiveUrls.length}`,
        )
      }
      if (!matchesGithubIdentity(effectiveUrls[0] as string, declared.owner, declared.repo)) {
        return identityMismatch(
          name,
          configuredRoot,
          pin,
          youthAcademy,
          declared,
          `identity mismatch: the effective origin is not github.com/${declared.owner}/${declared.repo}`,
        )
      }
    } else {
      // No configured identity: describe what the checkout is, and never upgrade that
      // description to a trust anchor. An ambiguous or disagreeing origin is null, not a
      // guess; a raw/effective disagreement is a refusal, because a rewrite points elsewhere.
      const raw = rawUrls?.length === 1 ? parseGithubIdentity(rawUrls[0] as string) : null
      const effective = effectiveUrls?.length === 1 ? parseGithubIdentity(effectiveUrls[0] as string) : null
      if (raw !== null && effective !== null) {
        if (
          raw.owner.toLowerCase() !== effective.owner.toLowerCase() ||
          raw.repo.toLowerCase() !== effective.repo.toLowerCase()
        ) {
          return identityMismatch(
            name,
            configuredRoot,
            pin,
            youthAcademy,
            null,
            'identity mismatch: the repo-local origin and the effective origin name different repositories',
          )
        }
        identity = { owner: effective.owner, repo: effective.repo, source: 'detected' }
      } else {
        identity = null
      }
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
      identity,
    }
  }

  return {
    async validate(validateOptions): Promise<OfficeSlotValidation[]> {
      const marks = new Set<string>(validateOptions.youthAcademy)
      const results: OfficeSlotValidation[] = []
      for (const slot of validateOptions.slots) {
        results.push(await validateOne(slot, marks.has(slot.id)))
      }
      return results
    },
  }
}

/**
 * Revalidate one slot against a pinned canonical root.
 *
 * Used by dispatch to recheck the exact repository a selection was made from without
 * rebuilding (or refreshing) the whole portfolio. The pin makes a moved or relinked
 * configured root a refusal rather than a silently different repository.
 */
export async function validateOfficeSlot(
  slot: OfficeSlotConfig,
  options: CreateOfficeSlotManagerOptions & { pinnedRoot?: string | null; youthAcademy?: boolean } = {},
): Promise<OfficeSlotValidation> {
  const pins = new Map<OfficeSlotName, string>()
  if (options.pinnedRoot !== undefined && options.pinnedRoot !== null) pins.set(slot.id, options.pinnedRoot)
  const manager = createOfficeSlotManager({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.runGit === undefined ? {} : { runGit: options.runGit }),
    initialPins: pins,
  })
  const [result] = await manager.validate({
    slots: [slot],
    youthAcademy: options.youthAcademy === true ? [slot.id] : [],
  })
  if (result === undefined) {
    return unavailable(slot.id, slot.root, options.pinnedRoot ?? null, false, null, 'the slot did not validate')
  }
  return result
}
