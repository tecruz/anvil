/**
 * The private Office theme loader.
 *
 * ADR-0029 allows one local PNG theme, selected at startup. This module validates the
 * selected id and reads exactly `${configHome}/themes/<id>/{theme.json,office.png}`. It
 * never scans the themes directory, never reads an unselected id, and never lets a
 * malformed, missing or unsafe override discard the default theme silently: the whole
 * override is replaced by the default atlas and empty label overrides, with one notice
 * from a closed category set.
 *
 * PR 3 deliberately does not wire this loader into the Office refresh loop. PR 4 renders
 * the selection and PR 5 owns the CLI flag/config lifecycle.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  OFFICE_THEME_MAX_JSON_BYTES,
  OFFICE_THEME_MAX_PNG_BYTES,
  OfficeThemeError,
  type OfficeThemeErrorCategory,
  type OfficeThemeLabelKey,
  type OfficeThemeManifest,
  parseOfficePngHeader,
  parseOfficeThemeDocument,
} from '@anvil/dashboard'
import { assertNoLinkComponents, assertOutsideCheckouts } from './config.ts'
import { resolvesInsideCheckout } from './read-boundary.ts'

/** Theme ids are 1-32 lowercase ASCII letters, digits or hyphens, starting alphanumeric. */
export const OFFICE_THEME_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

export type OfficeThemeRejectionCategory =
  | 'invalid theme id'
  | 'theme file missing'
  | 'unsafe theme path'
  | OfficeThemeErrorCategory

export interface OfficeThemeSelection {
  /** Null means the default art and canonical labels are active. */
  themeId: string | null
  source: 'default' | 'private'
  name: string | null
  labels: Partial<Record<OfficeThemeLabelKey, string>>
  atlas: Buffer
  notices: string[]
}

export interface LoadOfficeThemeOptions {
  configHome: string
  themeId: string | null
  defaultAtlas: Uint8Array
  /**
   * Test-only: run after the ancestor identity snapshot and before the first theme read.
   *
   * Production callers never set this. Tests use it to replace a parent directory with a
   * link at a deterministic point, proving the loader re-checks the ancestors it walked
   * before opening a file.
   */
  afterThemeBoundaryCheck?: () => void
}

class ThemeLoadError extends Error {
  readonly category: OfficeThemeRejectionCategory

  constructor(category: OfficeThemeRejectionCategory, message: string) {
    super(message)
    this.name = 'ThemeLoadError'
    this.category = category
  }
}

function defaultSelection(defaultAtlas: Uint8Array): OfficeThemeSelection {
  return {
    themeId: null,
    source: 'default',
    name: null,
    labels: {},
    atlas: Buffer.from(defaultAtlas),
    notices: [],
  }
}

function rejectedSelection(
  defaultAtlas: Uint8Array,
  category: OfficeThemeRejectionCategory,
  themeId?: string,
): OfficeThemeSelection {
  const notice =
    themeId === undefined
      ? `Theme rejected: ${category}; using the default theme.`
      : `Theme '${themeId}' rejected: ${category}; using the default theme.`
  return { ...defaultSelection(defaultAtlas), notices: [notice] }
}

/** Windows may expose the same path through a verbatim (`\\?\`) namespace prefix. */
function stripVerbatimPrefix(path: string): string {
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`
  if (path.startsWith('\\\\?\\')) return path.slice(4)
  if (path.startsWith('//?/UNC/')) return `//${path.slice(8)}`
  if (path.startsWith('//?/')) return path.slice(4)
  return path
}

/**
 * A comparable spelling of one existing path.
 *
 * Windows can name the same tree with a long path, an 8.3 alias or a verbatim prefix. Resolve
 * physically, drop the verbatim namespace and case-fold before comparing components, so a
 * valid alias is not mistaken for an escape. POSIX paths keep their exact spelling.
 */
function comparablePath(path: string): string {
  const resolved = stripVerbatimPrefix(realpathSync.native(path))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Whether `candidate` is `root` or lies below it, after canonicalizing both sides. */
function pathWithin(root: string, candidate: string): boolean {
  const rel = relative(comparablePath(root), comparablePath(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * The flags used to open a theme file. `O_NOFOLLOW` refuses a link swapped in after the
 * `lstat`; `O_NONBLOCK` keeps a FIFO swapped in at the same point from blocking before
 * `fstat` can reject it. Both are unavailable on Windows, where 0 is a harmless no-op.
 */
function themeOpenFlags(): number {
  const optional = (flag: number | undefined): number => (typeof flag === 'number' ? flag : 0)
  return constants.O_RDONLY | optional(constants.O_NOFOLLOW) | optional(constants.O_NONBLOCK)
}

/** Re-prove that the path still names the regular file the open descriptor held. */
function verifyThemeFile(path: string, opened: Pick<Stats, 'dev' | 'ino'>): void {
  const after = lstatSync(path, { throwIfNoEntry: false })
  if (
    after === undefined ||
    after.isSymbolicLink() ||
    !after.isFile() ||
    after.dev !== opened.dev ||
    after.ino !== opened.ino
  ) {
    throw new ThemeLoadError('unsafe theme path', 'the theme file changed while it was being read')
  }
}

/**
 * The identity of one directory that must stay put while a theme is read.
 *
 * A null identity records that the directory was absent during the initial walk; if the
 * same name appears later, that is itself an identity change. Comparing dev/ino keeps a
 * Windows 8.3 alias or other spelling of the same unchanged directory acceptable.
 */
interface ThemeDirectorySnapshot {
  path: string
  identity: { dev: number; ino: number } | null
}

function snapshotThemeDirectory(path: string): ThemeDirectorySnapshot {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) return { path, identity: null }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ThemeLoadError('unsafe theme path', 'the theme path is not a directory')
  }
  return { path, identity: { dev: stat.dev, ino: stat.ino } }
}

/**
 * Re-prove that every ancestor still names the same directory the initial walk saw.
 *
 * `lstat` is applied to the ancestor path itself, so a symlink or junction that now
 * occupies that name is rejected instead of followed. The boundary walk is repeated on
 * both the lexical and physical spellings for the same reason.
 */
function verifyThemeDirectories(snapshots: readonly ThemeDirectorySnapshot[]): void {
  for (const { path, identity } of snapshots) {
    const current = lstatSync(path, { throwIfNoEntry: false })
    if (identity === null) {
      if (current !== undefined) {
        throw new ThemeLoadError('unsafe theme path', 'the theme path changed while it was being read')
      }
      assertSafeBoundary(path)
      continue
    }
    if (
      current === undefined ||
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino
    ) {
      throw new ThemeLoadError('unsafe theme path', 'the theme path changed while it was being read')
    }
    assertSafeBoundary(path)
    assertSafeBoundary(realpathSync.native(path))
  }
}

/** Read at most `max + 1` bytes, so a file that grows after `fstat` still fails closed. */
function readBounded(fd: number, max: number, tooLarge: OfficeThemeRejectionCategory): Buffer {
  const buffer = Buffer.allocUnsafe(max + 1)
  let total = 0
  while (total < buffer.length) {
    const read = readSync(fd, buffer, total, buffer.length - total, total)
    if (read === 0) break
    total += read
  }
  if (total > max) throw new ThemeLoadError(tooLarge, `file exceeds the ${max}-byte limit`)
  return buffer.subarray(0, total)
}

/** Refuse any path with a link component, checkout ancestry or unreadable boundary probe. */
function assertSafeBoundary(path: string): void {
  assertNoLinkComponents(path)
  assertOutsideCheckouts(path)
  if (resolvesInsideCheckout(path, process.cwd())) {
    throw new ThemeLoadError('unsafe theme path', 'the path resolves inside a Git checkout or worktree')
  }
}

/**
 * Read one regular theme file with the same no-follow descriptor pattern as `office.json`.
 *
 * The containing root is checked physically as well as lexically, so a file cannot escape
 * the themes root even if a link appears between validation and opening.
 */
function readThemeFile(options: {
  path: string
  allowedRoot: string
  directories: readonly ThemeDirectorySnapshot[]
  maxBytes: number
  tooLarge: OfficeThemeRejectionCategory
}): Buffer {
  const { path, allowedRoot, directories, maxBytes, tooLarge } = options
  let fd: number | undefined
  try {
    verifyThemeDirectories(directories)
    assertSafeBoundary(path)

    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat === undefined) throw new ThemeLoadError('theme file missing', 'the theme file is missing')
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ThemeLoadError('unsafe theme path', 'the path is not a regular file')
    }

    const resolved = realpathSync.native(path)
    const resolvedRoot = realpathSync.native(allowedRoot)
    assertSafeBoundary(resolved)
    if (!pathWithin(resolvedRoot, resolved)) {
      throw new ThemeLoadError('unsafe theme path', 'the file resolves outside the themes root')
    }

    verifyThemeDirectories(directories)
    fd = openSync(path, themeOpenFlags())
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new ThemeLoadError('unsafe theme path', 'the file changed while it was being opened')
    }
    if (opened.size > maxBytes) throw new ThemeLoadError(tooLarge, `file exceeds the ${maxBytes}-byte limit`)
    const bytes = readBounded(fd, maxBytes, tooLarge)
    verifyThemeFile(path, opened)
    verifyThemeDirectories(directories)
    return bytes
  } catch (error) {
    if (error instanceof ThemeLoadError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ThemeLoadError('theme file missing', 'the theme file is missing')
    }
    throw new ThemeLoadError('unsafe theme path', 'the theme path is unsafe')
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // A descriptor that cannot be closed cannot change the verdict.
      }
    }
  }
}

/**
 * Load and validate the selected private theme, or the complete default theme.
 *
 * A null id performs no filesystem read and produces no notice. Any selected-theme
 * failure returns the full default (empty label overrides and the supplied default atlas)
 * plus one sanitised notice; no path or OS error text is exposed.
 */
export function loadOfficeTheme(options: LoadOfficeThemeOptions): OfficeThemeSelection {
  const { themeId, defaultAtlas } = options
  if (themeId === null) return defaultSelection(defaultAtlas)

  if (!OFFICE_THEME_ID.test(themeId)) {
    return rejectedSelection(defaultAtlas, 'invalid theme id')
  }

  const configHome = resolve(options.configHome)
  const themesRoot = join(configHome, 'themes')
  const themeDirectory = join(themesRoot, themeId)
  const themeJsonPath = join(themeDirectory, 'theme.json')
  const officePngPath = join(themeDirectory, 'office.png')

  try {
    // Check the roots before touching a selected file. `assertSafeBoundary` also covers
    // the selected directory and both file paths; a missing path is still probed through
    // its nearest existing ancestor.
    for (const path of [configHome, themesRoot, themeDirectory, themeJsonPath, officePngPath]) {
      assertSafeBoundary(path)
    }

    // Snapshot the ancestors that must not be replaced before the files are opened. The
    // theme directory itself is included so a link swapped in at that name is rejected.
    const directories = [configHome, themesRoot, themeDirectory].map(snapshotThemeDirectory)
    options.afterThemeBoundaryCheck?.()

    const themeJsonBytes = readThemeFile({
      path: themeJsonPath,
      allowedRoot: themesRoot,
      directories,
      maxBytes: OFFICE_THEME_MAX_JSON_BYTES,
      tooLarge: 'theme.json too large',
    })
    const manifest: OfficeThemeManifest = parseOfficeThemeDocument(themeJsonBytes)

    const pngBytes = readThemeFile({
      path: officePngPath,
      allowedRoot: themeDirectory,
      directories,
      maxBytes: OFFICE_THEME_MAX_PNG_BYTES,
      tooLarge: 'image too large',
    })
    parseOfficePngHeader(pngBytes)

    return {
      themeId,
      source: 'private',
      name: manifest.name,
      labels: manifest.labels,
      atlas: Buffer.from(pngBytes),
      notices: [],
    }
  } catch (error) {
    if (error instanceof ThemeLoadError) return rejectedSelection(defaultAtlas, error.category, themeId)
    if (error instanceof OfficeThemeError) return rejectedSelection(defaultAtlas, error.category, themeId)
    return rejectedSelection(defaultAtlas, 'unsafe theme path', themeId)
  }
}

/**
 * The directory a selected theme would live in. Exported for tests and later wiring.
 *
 * The id is validated before it is joined so a traversal value such as `../outside` can
 * never escape `themes/`, even by a caller that has not read `office.json` through the loader.
 */
export function officeThemeDirectory(configHome: string, themeId: string): string {
  if (!OFFICE_THEME_ID.test(themeId)) {
    throw new Error(`invalid theme id: ${JSON.stringify(themeId)}`)
  }
  return join(resolve(configHome), 'themes', themeId)
}

/** The two file names a selected theme must provide. */
export const OFFICE_THEME_FILES = Object.freeze(['theme.json', 'office.png'] as const)

/** The directory name check, shared with callers that need the same syntax rule. */
export function isOfficeThemeId(value: string): boolean {
  return OFFICE_THEME_ID.test(value)
}
