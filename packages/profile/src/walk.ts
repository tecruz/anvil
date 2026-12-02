/**
 * Repo file walking.
 *
 * Detection is signature-based: we read filenames and a small number of config files,
 * never execute the build. That is what makes `anvil profile` safe to run against a repo
 * you have never seen and cannot modify.
 *
 * The walk skips vendored, generated and VCS directories. This is not only a speed
 * concern -- `node_modules` and `target` contain millions of files whose *extensions*
 * would otherwise dominate a naive language count and make the primary-language
 * determination confidently wrong.
 */

import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { normalizeRelPath, type ProfileReadFailure, toPosix } from './types.ts'

export type { ProfileReadFailure }

/**
 * Office-only containment for profile reads.
 *
 * `walkFiles` skips nested checkouts and directory links without following them. Every
 * other read goes through this boundary so a file swapped for a link outside the canonical
 * root contributes no evidence. A final-component file link to an in-root regular file is
 * followed; every other link is refused. Ordinary CLI/profile runs do not construct one.
 */
export interface ProfileReadBoundary {
  /** Canonical physical root every read is compared against. */
  root: string
  /** Every failed in-scope read, deduplicated by path and code. */
  failures: ProfileReadFailure[]
  /**
   * True when a read is in scope: inside the canonical root, with no directory link or
   * nested checkout anywhere between the root and the path.
   */
  contains(path: string): boolean
  isFile(path: string): boolean
  exists(path: string): boolean
  /**
   * `lstat` without following a final link, refused when out of scope.
   *
   * An out-of-scope path is `blocked` and is not probed further; an in-scope unreadable
   * path is recorded as a failed read and reported as `error`. Callers that need to know
   * whether something is a link (rather than a file) use this instead of `isFile`.
   */
  lstat(path: string): ProfileLstatKind
  readText(path: string): ReadTextResult
  /** Read a directory, refusing links and nested checkouts and recording failures. */
  readDirectory(path: string): Dirent[] | null
  /** Record a failed in-scope read, whether the path names a file or a directory. */
  recordFailure(path: string, error: unknown, directory?: boolean): void
  recordDirectoryFailure(path: string, error: unknown): void
}

/**
 * The answer to a boundary-aware `lstat`, without exposing `fs.Stats` to callers.
 *
 * `blocked` is an intentional exclusion (outside the root, a directory link or a nested
 * checkout) and is silent. `missing` is ordinary absence. `error` is an unreadable
 * in-scope path, already recorded on the boundary.
 */
export type ProfileLstatKind = 'file' | 'directory' | 'symlink' | 'other' | 'missing' | 'blocked' | 'error'

type GitEntryState = 'present' | 'absent' | 'unknown'

interface GitEntryProbe {
  state: GitEntryState
  error?: unknown
}

function probeGitEntry(path: string): GitEntryProbe {
  try {
    return {
      state: lstatSync(join(path, '.git'), { throwIfNoEntry: false }) !== undefined ? 'present' : 'absent',
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Absence is not a boundary. Any other failure means the probe itself did not answer,
    // so this directory cannot be proven to be outside a checkout.
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' }
    return { state: 'unknown', error }
  }
}

/**
 * Resolve a path with filesystem semantics, including `..` after a symlink.
 *
 * `resolve()` collapses `..` lexically before any link is resolved, so `/tmp/link/../x`
 * becomes `/tmp/x` even when `link` points into a checkout. Walking leftwards from the
 * path *as written* lets `realpath` apply the link before the `..`, then the missing
 * suffix is appended to the canonical prefix.
 */
function physicalPath(path: string): string {
  let current = isAbsolute(path) ? path : resolve(path)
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

function within(root: string, candidate: string): boolean {
  const base = process.platform === 'win32' ? root.toLowerCase() : root
  const target = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Whether the text of a link target stays on ordinary directories.
 *
 * The filesystem applies a target one component at a time, so `..` after a directory link is
 * resolved by that link rather than lexically. Walk the text the same way, `lstat`ing each
 * component before moving through it: any link/junction, missing component, escape from the
 * root or nested checkout refuses the target. Only the final component may name the regular
 * file already verified through `realpath`.
 */
function linkTargetStaysInRoot(link: string, targetText: string, lexicalRoot: string, canonicalRoot: string): boolean {
  const inside = (candidate: string): boolean => within(lexicalRoot, candidate) || within(canonicalRoot, candidate)
  const separators = process.platform === 'win32' ? /[\\/]+/ : /\/+/
  let current: string
  let components: string[]
  if (isAbsolute(targetText)) {
    // An absolute target outside both spellings of the root is an escape before its
    // component walk even begins.
    if (!inside(targetText)) return false
    const absoluteRoot = parse(targetText).root
    current = absoluteRoot
    components = targetText.slice(absoluteRoot.length).split(separators)
  } else {
    current = dirname(link)
    components = targetText.split(separators)
  }

  for (const [index, component] of components.entries()) {
    if (component === '' || component === '.') continue
    if (component === '..') {
      current = dirname(current)
      // `..` is resolved after any link component, so leaving the root here is an escape even
      // if a later component would return to it.
      if (!inside(current)) return false
      continue
    }
    current = join(current, component)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(current, { throwIfNoEntry: false })
    } catch {
      return false
    }
    if (stat === undefined || stat.isSymbolicLink()) return false
    if (index === components.length - 1) {
      if (!stat.isFile()) return false
    } else {
      if (!stat.isDirectory()) return false
      // Probe for a nested checkout only below the root. A system prefix above the root is
      // not a nested checkout and must not make an otherwise in-root absolute target fail.
      if (
        current !== lexicalRoot &&
        current !== canonicalRoot &&
        (within(lexicalRoot, current) || within(canonicalRoot, current))
      ) {
        if (probeGitEntry(current).state !== 'absent') return false
      }
    }
  }

  // A trailing `.` or empty segment leaves `current` on a directory; the link must still name
  // the regular file that `realpath` verified.
  let final: ReturnType<typeof lstatSync>
  try {
    final = lstatSync(current, { throwIfNoEntry: false })
  } catch {
    return false
  }
  if (final === undefined || final.isSymbolicLink() || !final.isFile()) return false
  return inside(current)
}

/**
 * Whether a final-component file link is a normal in-root reference rather than an escape.
 *
 * A link is permitted only when its physical target is a regular file inside the canonical
 * root, not under a nested checkout, and the path written in the link does not itself route
 * through a directory link. Directory links, links out of the root and links into a nested
 * checkout stay blocked: those are deliberate exclusions, not files the walker can trust.
 */
function permittedFinalFileLink(link: string, lexicalRoot: string, canonicalRoot: string): boolean {
  let resolved: string
  try {
    resolved = realpathSync.native(link)
  } catch {
    return false
  }
  if (!within(canonicalRoot, resolved)) return false
  let target: ReturnType<typeof statSync>
  try {
    target = statSync(resolved)
  } catch {
    return false
  }
  if (!target.isFile()) return false

  // Inspect the target as written, before any lexical normalization hides a directory link
  // followed by `..` on the way to an otherwise in-root file.
  let targetText: string
  try {
    targetText = readlinkSync(link)
  } catch {
    return false
  }
  if (!linkTargetStaysInRoot(link, targetText, lexicalRoot, canonicalRoot)) return false

  // `resolved` contains no links, so probing each directory below the canonical root is
  // enough to prove the target is not inside a nested checkout.
  const rel = relative(canonicalRoot, resolved)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  let current = canonicalRoot
  for (const segment of rel.split(sep)) {
    current = join(current, segment)
    if (current === resolved) break
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(current, { throwIfNoEntry: false })
    } catch {
      return false
    }
    if (stat === undefined || !stat.isDirectory()) return false
    if (probeGitEntry(current).state !== 'absent') return false
  }
  return true
}

export function createProfileReadBoundary(root: string): ProfileReadBoundary {
  const lexicalRoot = resolve(root)
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync.native(lexicalRoot)
  } catch {
    canonicalRoot = lexicalRoot
  }
  const failures: ProfileReadFailure[] = []
  const seen = new Set<string>()

  const record = (path: string, error: unknown, directory: boolean): void => {
    const absolute = physicalPath(path)
    if (!within(canonicalRoot, absolute)) return
    const rel = relative(canonicalRoot, absolute)
    const posix = rel === '' ? '.' : toPosix(rel)
    const display = directory ? (posix === '.' ? './' : `${posix}/`) : posix
    const code =
      error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string'
        ? ((error as NodeJS.ErrnoException).code as string)
        : 'UNKNOWN'
    // Missing is not a failed read: absence is the answer every caller already handles.
    if (code === 'ENOENT' || code === 'ENOTDIR') return
    const key = `${display}\0${code}`
    if (seen.has(key)) return
    seen.add(key)
    failures.push({ path: display, code })
  }

  /**
   * A read is out of scope when the path escapes the canonical root, or when a component
   * between the root and the target is a directory link/junction or a nested checkout
   * (a directory holding a `.git` file or directory).
   *
   * The literal path is walked -- not its realpath -- because resolving a link first loses
   * the fact that it was a link at all. Walking the components before the physical check
   * also means a link that leads outside is refused without resolving its target.
   */
  const blocked = (path: string): boolean => {
    const literal = resolve(path)
    // A lexically escaping path is already out of scope; refuse before touching anything
    // outside the root.
    if (!within(lexicalRoot, literal)) return true
    const rel = relative(lexicalRoot, literal)
    if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      const segments = rel.split(sep)
      let current = lexicalRoot
      for (const [index, segment] of segments.entries()) {
        current = join(current, segment)
        let stat: ReturnType<typeof lstatSync>
        try {
          stat = lstatSync(current, { throwIfNoEntry: false })
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          // A missing component is not a boundary: let the read fail as absent, exactly as
          // it would without a boundary. An error on an in-scope path is a failed read, not
          // a deliberate exclusion, so it must stay visible to doctor and plan.
          if (code === 'ENOENT' || code === 'ENOTDIR') return false
          record(current, error, current !== literal)
          return true
        }
        if (stat === undefined) return false
        if (stat.isSymbolicLink()) {
          // A final file link whose physical target is an in-root regular file is a normal
          // reference. Every other link -- directory links, links out of the root and links
          // into a nested checkout -- is a deliberate exclusion.
          const final = index === segments.length - 1
          if (final && permittedFinalFileLink(current, lexicalRoot, canonicalRoot)) continue
          return true
        }
        if (current !== lexicalRoot && stat.isDirectory()) {
          const git = probeGitEntry(current)
          if (git.state === 'present') return true
          if (git.state === 'unknown') {
            // An unreadable `.git` probe cannot prove this is not a checkout. Refuse the
            // whole target and record the failure so doctor and plan see lost coverage.
            // Record at the path being read: for a directory walk that is the directory,
            // for a file probe it is the file, matching what the read would have reported.
            record(literal, git.error, literal === current)
            return true
          }
        }
      }
    }
    return !within(canonicalRoot, physicalPath(literal))
  }

  return {
    root: canonicalRoot,
    failures,
    contains(path: string): boolean {
      return !blocked(path)
    },
    isFile(path: string): boolean {
      if (blocked(path)) return false
      const literal = resolve(path)
      try {
        return statSync(literal).isFile()
      } catch (error) {
        record(literal, error, false)
        return false
      }
    },
    exists(path: string): boolean {
      if (blocked(path)) return false
      const literal = resolve(path)
      try {
        return lstatSync(literal, { throwIfNoEntry: false }) !== undefined
      } catch (error) {
        record(literal, error, false)
        return false
      }
    },
    lstat(path: string): ProfileLstatKind {
      if (blocked(path)) return 'blocked'
      const literal = resolve(path)
      let stat: ReturnType<typeof lstatSync>
      try {
        stat = lstatSync(literal, { throwIfNoEntry: false })
      } catch (error) {
        record(literal, error, false)
        return 'error'
      }
      if (stat === undefined) return 'missing'
      if (stat.isSymbolicLink()) return 'symlink'
      if (stat.isFile()) return 'file'
      if (stat.isDirectory()) return 'directory'
      return 'other'
    },
    readText(path: string): ReadTextResult {
      if (blocked(path)) return { text: null, bytes: 0 }
      const literal = resolve(path)
      try {
        const stat = statSync(literal)
        if (!stat.isFile()) return { text: null, bytes: 0 }
        const text = readFileSync(literal, 'utf8')
        if (text.includes('\0')) return { text: null, bytes: 0 }
        return { text, bytes: Buffer.byteLength(text) }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') record(literal, err, false)
        return { text: null, bytes: 0 }
      }
    },
    readDirectory(path: string): Dirent[] | null {
      if (blocked(path)) return null
      const literal = resolve(path)
      try {
        return readdirSync(literal, { withFileTypes: true })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') record(literal, err, true)
        return null
      }
    },
    recordFailure(path: string, error: unknown, directory = false): void {
      record(path, error, directory)
    },
    recordDirectoryFailure(path: string, error: unknown): void {
      record(path, error, true)
    },
  }
}

/** Directories never descended into. */
export const SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.anvil',
  'node_modules',
  'bower_components',
  'vendor',
  'target',
  'build',
  'out',
  'dist',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.gradle',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.idea',
  '.vscode',
  '.cache',
  '.terraform',
  'coverage',
  'Pods',
  'DerivedData',
  'bin',
  'obj',
])

/**
 * Directories that hold *test data* rather than the product.
 *
 * Distinct from {@link SKIP_DIRS}, which is all about build output. A `fixtures/` tree is
 * a set of miniature repositories that exist to be detected, so walking one makes the
 * parent repo claim stacks it does not have: anvil pointed at itself reported `vue`,
 * `dotnet` and `terraform`, and offered `dotnet test` as a verify command, purely from
 * its own fixtures. Confident-and-wrong is the outcome this tool exists to prevent, and
 * this is the one place it produced exactly that.
 *
 * These names are the conventional spelling of "sample data" across ecosystems, and they
 * are skipped on the same reasoning as `node_modules`: contents there are not the code an
 * agent will be asked to change. A repository whose real source lives under one of these
 * names is rare, and the direction of the error is the safe one -- a missing stack is
 * recoverable, a fabricated one is not.
 */
export const SKIP_TEST_DATA_DIRS: ReadonlySet<string> = new Set([
  'fixtures',
  'fixture',
  '__fixtures__',
  'test-fixtures',
  'testdata',
  'test-data',
  'test_data',
])

export interface WalkOptions {
  /** Hard cap on files returned, to keep a pathological repo bounded. */
  maxFiles?: number
  /** Maximum directory depth. */
  maxDepth?: number
  /** File extensions to collect. Empty means every file. */
  extensions?: ReadonlySet<string>
  /** Extra directory names to skip, on top of SKIP_DIRS. */
  extraSkipDirs?: ReadonlySet<string>
  /**
   * Names that are not build output but share a build-output name. `dist` is output in
   * JS projects and source in some others; a project can legitimately commit it.
   */
  followDirs?: ReadonlySet<string>
  /** Office-only containment boundary. Absent for ordinary profile runs. */
  boundary?: ProfileReadBoundary
}

export interface WalkResult {
  /** Repo-relative POSIX paths, sorted. */
  files: string[]
  /** True when the walk stopped early at maxFiles. */
  truncated: boolean
  /** Failed in-scope reads observed while walking. Empty when no boundary was supplied. */
  readFailures: ProfileReadFailure[]
}

export const DEFAULT_MAX_FILES = 20_000
const DEFAULT_MAX_DEPTH = 12

/**
 * Files a detector needs even when their directory is skipped.
 *
 * `.vscode` is in `SKIP_DIRS` because editor state is usually noise, but `.vscode/mcp.json`
 * is project configuration. A full `.vscode` walk would trade one known file for every
 * settings file in every repository, so the one file is probed directly instead.
 */
const PROBED_FILES: readonly string[] = ['.vscode/mcp.json']

/**
 * Hidden directories are almost always tooling rather than source, so they are skipped
 * by default. These are the ones a detector may legitimately need to read.
 *
 * `.githooks` and `.husky` are here for the same reason `.github` is: they are where a
 * repository's own git hooks live, and "does this repository run a hook on commit" is
 * unanswerable while the directory containing the answer is skipped. Skipping them meant
 * this repository reported "no pre-commit hooks" about itself while shipping one, and meant
 * every husky project in the world was reported as having no hooks at all.
 */
export const HIDDEN_DIR_ALLOW: ReadonlySet<string> = new Set([
  '.github',
  '.githooks',
  '.husky',
  // CircleCI's config is CI evidence, and `detectGenericTooling` already looks for it.
  // Skipping the hidden directory made that check unreachable.
  '.circleci',
  // The documented home of Maestro's flows. Skipping it made the `maestro` and `qa`
  // playbooks unmatchable, because the only file that identifies a Maestro project was
  // inside a directory the walk refused to enter.
  '.maestro',
  '.config',
  '.devcontainer',
  '.claude',
  '.cursor',
  '.agents',
])

export function walkFiles(root: string, options: WalkOptions = {}): WalkResult {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const extensions = options.extensions
  const extraSkip = options.extraSkipDirs
  const follow = options.followDirs
  const boundary = options.boundary
  const files: string[] = []
  let truncated = false

  const skipDir = (name: string): boolean => {
    if (follow?.has(name)) return false
    if (SKIP_DIRS.has(name)) return true
    if (SKIP_TEST_DATA_DIRS.has(name)) return true
    if (extraSkip?.has(name)) return true
    if (name.startsWith('.') && !HIDDEN_DIR_ALLOW.has(name)) return true
    return false
  }

  const walk = (dir: string, rel: string, depth: number): void => {
    if (truncated || depth > maxDepth) return

    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      // Unreadable directory (permissions, or a race with a running build): skip it
      // rather than fail the whole profile. In portfolio mode the failure stays visible
      // instead of silently narrowing the evidence.
      boundary?.recordDirectoryFailure(dir, error)
      return
    }

    for (const entry of entries) {
      if (truncated) return
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`

      // In portfolio mode neither a file nor a directory link is traversed or read. Unmarked
      // traversal keeps its previous handling: a directory link or junction that readdir
      // reports as a directory is walked exactly as it was before the boundary existed.
      if (boundary !== undefined && entry.isSymbolicLink()) continue

      if (entry.isDirectory()) {
        if (skipDir(entry.name)) continue
        const childPath = join(dir, entry.name)
        if (boundary !== undefined) {
          // A nested checkout (including a .git file for a submodule or linked worktree) and
          // a junction that reports itself as a directory are both deliberately out of scope;
          // they contribute no evidence and no warning. Going through the boundary keeps the
          // `.git` probe itself from following a link outside the root.
          if (!boundary.contains(childPath)) continue
        }
        walk(childPath, childRel, depth + 1)
        continue
      }

      if (!entry.isFile()) continue

      if (extensions && extensions.size > 0) {
        const ext = extensionOf(entry.name)
        if (ext !== null && !extensions.has(ext)) continue
      }
      if (boundary !== undefined && !boundary.contains(join(dir, entry.name))) continue

      files.push(childRel)
      if (files.length >= maxFiles) {
        truncated = true
        return
      }
    }
  }

  walk(root, '', 0)

  for (const rel of PROBED_FILES) {
    if (files.includes(rel)) continue
    if (extensions && extensions.size > 0) {
      const ext = extensionOf(rel)
      if (ext !== null && !extensions.has(ext)) continue
    }
    try {
      const probe = join(root, rel)
      const isFile = boundary === undefined ? statSync(probe).isFile() : boundary.isFile(probe)
      if (isFile) files.push(rel)
    } catch {
      // Absent or unreadable: the same answer every caller already handles.
    }
  }

  files.sort()
  return { files, truncated, readFailures: boundary === undefined ? [] : [...boundary.failures] }
}

/** Lowercased extension including the dot, or null for dotfiles with no extension. */
export function extensionOf(name: string): string | null {
  const idx = name.lastIndexOf('.')
  if (idx <= 0) return null
  return name.slice(idx).toLowerCase()
}

export interface ReadTextResult {
  text: string | null
  bytes: number
}

/** Read a text file, tolerating absence, permission errors and binary content. */
export function readText(path: string): ReadTextResult {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return { text: null, bytes: 0 }
    const text = readFileSync(path, 'utf8')
    // A NUL in the first block means binary; a manifest that is binary is not a manifest.
    if (text.includes('\0')) return { text: null, bytes: 0 }
    return { text, bytes: Buffer.byteLength(text) }
  } catch {
    return { text: null, bytes: 0 }
  }
}

/** Find the first existing path from a list, as a repo-relative POSIX path. */
export function firstExisting(
  root: string,
  candidates: readonly string[],
  boundary?: ProfileReadBoundary,
): string | null {
  for (const candidate of candidates) {
    const path = join(root, candidate)
    if (boundary === undefined ? existsSync(path) : boundary.exists(path)) return normalizeRelPath(candidate)
  }
  return null
}

// ---------------------------------------------------------------------------
// Project directory
// ---------------------------------------------------------------------------

/**
 * Files that identify a project, used *only* to choose the project directory below.
 *
 * Deliberately not the whole set of files a detector probes: a linter's config is not a
 * statement of where the project lives. A name missing from this list costs a resolution,
 * which degrades to the previous behaviour (project not detected) rather than to a wrong
 * directory.
 */
const PROJECT_MANIFESTS: ReadonlySet<string> = new Set([
  'Cargo.toml',
  'go.mod',
  'go.work',
  'package.json',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'requirements.txt',
  'Pipfile',
  'Gemfile',
  'composer.json',
  'mix.exs',
  'pubspec.yaml',
  'Package.swift',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'build.sbt',
  'Project.toml',
  'MODULE.bazel',
  'WORKSPACE',
  'WORKSPACE.bazel',
  'BUILD.bazel',
  'deno.json',
  'deno.jsonc',
  'CMakeLists.txt',
])

/** Manifests whose name is not fixed: one per project, matched by extension. */
const PROJECT_MANIFEST_EXTENSIONS: ReadonlySet<string> = new Set(['.csproj', '.fsproj', '.vbproj', '.sln'])

function isProjectManifest(relPath: string): boolean {
  const name = relPath.slice(relPath.lastIndexOf('/') + 1)
  if (PROJECT_MANIFESTS.has(name)) return true
  const dot = name.lastIndexOf('.')
  return dot > 0 && PROJECT_MANIFEST_EXTENSIONS.has(name.slice(dot))
}

/**
 * The directory holding the project, when it is not the repository root.
 *
 * A Rust crate under `engine/` -- `engine/Cargo.toml`, `engine/src/lib.rs`,
 * `engine/tests/it.rs`, and nothing at the root but a README -- is a real and ordinary
 * layout, and it defeated root-level detection completely: no stack, no commands, and a
 * `TEST` blocker claiming the tests could not be run. They run `cargo test`.
 *
 * Two conditions, both required, because the failure mode of guessing is worse than not
 * guessing:
 *
 * 1. The root holds no manifest. If it does, the root *is* the project, and every existing
 *    behaviour is preserved exactly -- this is why the ten audited repositories are
 *    unaffected.
 * 2. Exactly one directory at the shallowest manifest depth holds one. A tree with
 *    `svc/go.mod` and `web/package.json` is two projects, and choosing either would mean
 *    confidently reporting a stack for a repository that has two.
 *
 * Returns `''` for the ordinary case, which makes every call site a no-op.
 */
export function projectDirOf(files: ReadonlySet<string>): string {
  let shallowest = Number.POSITIVE_INFINITY
  let candidate = ''
  let ambiguous = false
  for (const f of files) {
    if (!isProjectManifest(f)) continue
    const slash = f.lastIndexOf('/')
    if (slash < 0) return '' // the root holds a manifest: it is the project
    const dir = f.slice(0, slash)
    const depth = dir.split('/').length
    if (depth < shallowest) {
      shallowest = depth
      candidate = dir
      ambiguous = false
    } else if (depth === shallowest && dir !== candidate) {
      ambiguous = true
    }
  }
  if (ambiguous || candidate === '') return ''
  return candidate
}

/**
 * Resolve a probed root-relative name to the file that actually exists.
 *
 * Root first, then the project directory, then the name unchanged. Returning the name
 * unchanged when nothing matches is what keeps this safe: every caller was already
 * handling "absent" for that name, so an unresolved probe behaves exactly as it did before.
 *
 * Resolution is confined to the single chosen project directory, so a probe cannot pick up
 * a same-named file in an unrelated `examples/` tree.
 */
export function makeResolver(files: ReadonlySet<string>, projectDir: string): (rel: string) => string {
  if (projectDir === '') return (rel) => rel
  const prefix = `${projectDir}/`
  return (rel) => {
    if (files.has(rel)) return rel
    const nested = prefix + rel
    return files.has(nested) ? nested : rel
  }
}

export { toPosix }
