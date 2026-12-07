/**
 * The Office's separate `office.json`.
 *
 * This is deliberately not a layer of the repository config. ADR-0028 keeps the existing
 * parser and its consumers unchanged: Office settings live only in the user-global
 * `${ANVIL_CONFIG_HOME:-~/.anvil}/office.json`, never in a checkout or a merged config.
 *
 * The file is untrusted input. It is read through a no-follow descriptor with fstat identity
 * checks, capped at 16 KiB, and both the lookup path and the resolved path must be free of
 * link components and outside every Git checkout and worktree. Any of those failures rejects
 * the whole document: no roots and no Youth academy marks survive. A malformed `theme` is the
 * one exception, because ADR-0029 makes it presentation metadata rather than a slot fact.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { OFFICE_SLOT_NAMES, type OfficeSlotName } from '@anvil/dashboard'

/** The only accepted `office.json` size, measured in bytes. */
export const OFFICE_CONFIG_MAX_BYTES = 16 * 1024

const THEME_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

export interface OfficeConfig {
  version: 1
  slots: Partial<Record<OfficeSlotName, string>>
  youthAcademy: OfficeSlotName[]
  themeId: string | null
  defaultView: 'office' | 'single'
}

export interface OfficeConfigRead {
  config: OfficeConfig
  fileState: 'missing' | 'loaded' | 'rejected'
  notices: string[]
}

interface OfficeConfigDocument {
  version: 1
  slots: Partial<Record<OfficeSlotName, string>>
  youthAcademy: OfficeSlotName[]
  themeId: string | null
  defaultView: 'office' | 'single'
  themeNotice?: string
}

class OfficeConfigError extends Error {}

function defaultConfig(): OfficeConfig {
  return { version: 1, slots: {}, youthAcademy: [], themeId: null, defaultView: 'single' }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOfficeSlotName(value: string): value is OfficeSlotName {
  return (OFFICE_SLOT_NAMES as readonly string[]).includes(value)
}

function displayError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function rejected(reason: string): OfficeConfigRead {
  return {
    config: defaultConfig(),
    fileState: 'rejected',
    notices: [`office.json rejected: ${reason}`],
  }
}

function unsafePath(path: string, reason: string): OfficeConfigError {
  return new OfficeConfigError(`unsafe path ${path}: ${reason}`)
}

/**
 * Refuse any path that traverses a symbolic link or junction.
 *
 * Every component is checked with `lstat`, never with a resolved path: resolving first would
 * hide exactly the indirection this is meant to reject. Missing components end the walk; a
 * missing file is handled by the caller as the normal "no office.json" case.
 */
export function assertNoLinkComponents(path: string): void {
  const absolute = resolve(path)
  const root = parse(absolute).root
  const parts = absolute
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== '')
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat === undefined) return
    if (stat.isSymbolicLink()) throw unsafePath(path, `${part} is a link`)
  }
}

/**
 * True when a directory is a checkout or worktree root by the presence of `.git`.
 *
 * This deliberately accepts both a directory (main checkout) and a file (linked worktree),
 * and follows neither: the presence of the entry is enough to refuse the path.
 */
function hasGitEntry(directory: string): boolean {
  return lstatSync(join(directory, '.git'), { throwIfNoEntry: false }) !== undefined
}

/** Refuse a file whose directory chain contains any checkout or worktree root. */
export function assertOutsideCheckouts(path: string): void {
  let current = dirname(resolve(path))
  for (;;) {
    if (hasGitEntry(current)) throw unsafePath(path, `${current} is inside a Git checkout or worktree`)
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

/**
 * The flags used to open `office.json`.
 *
 * `O_NOFOLLOW` refuses a link swapped in after the `lstat`; `O_NONBLOCK` keeps a FIFO swapped
 * in at the same point from blocking before `fstat` can reject it. Both are unavailable on
 * Windows, where `0` is a harmless no-op.
 */
function officeConfigOpenFlags(): number {
  const optional = (flag: number | undefined): number => (typeof flag === 'number' ? flag : 0)
  return constants.O_RDONLY | optional(constants.O_NOFOLLOW) | optional(constants.O_NONBLOCK)
}

/** Re-prove that the path still names the regular file the open descriptor held. */
function verifyOfficeFile(path: string, opened: Pick<Stats, 'dev' | 'ino'>): void {
  const after = lstatSync(path, { throwIfNoEntry: false })
  if (
    after === undefined ||
    after.isSymbolicLink() ||
    !after.isFile() ||
    after.dev !== opened.dev ||
    after.ino !== opened.ino
  ) {
    throw unsafePath(path, 'the file changed while it was being read')
  }
}

/**
 * Read at most `max + 1` bytes from the descriptor.
 *
 * The extra byte is what distinguishes "exactly at the limit" from "one over" without
 * trusting the size sampled before the read. A file that grows after `fstat` still fails
 * closed instead of being truncated into valid-looking JSON.
 */
function readBounded(fd: number, max: number): Buffer {
  const buffer = Buffer.allocUnsafe(max + 1)
  let total = 0
  while (total < buffer.length) {
    const read = readSync(fd, buffer, total, buffer.length - total, total)
    if (read === 0) break
    total += read
  }
  if (total > max) throw new OfficeConfigError(`file exceeds the ${max}-byte limit`)
  return buffer.subarray(0, total)
}

function parseDocument(text: string): OfficeConfigDocument {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new OfficeConfigError(`not valid JSON: ${displayError(error)}`)
  }
  if (!isRecord(value)) throw new OfficeConfigError('the document must be a JSON object')

  const allowedTopLevel = new Set(['version', 'slots', 'theme', 'youthAcademy', 'defaultView'])
  for (const key of Object.keys(value)) {
    if (!allowedTopLevel.has(key)) throw new OfficeConfigError(`unknown top-level key "${key}"`)
  }

  if (value.version !== 1) throw new OfficeConfigError('version must be the number 1')
  if (!isRecord(value.slots)) throw new OfficeConfigError('slots must be an object')

  const slots: Partial<Record<OfficeSlotName, string>> = {}
  for (const key of Object.keys(value.slots)) {
    if (!isOfficeSlotName(key)) throw new OfficeConfigError(`unknown slot "${key}"`)
    const root = value.slots[key]
    if (typeof root !== 'string' || root === '' || !isAbsolute(root)) {
      throw new OfficeConfigError(`slots.${key} must be an absolute path string`)
    }
    slots[key] = root
  }

  const youthAcademy: OfficeSlotName[] = []
  if (Object.hasOwn(value, 'youthAcademy')) {
    const marks = value.youthAcademy
    if (!Array.isArray(marks)) throw new OfficeConfigError('youthAcademy must be an array')
    const seen = new Set<string>()
    for (const mark of marks) {
      if (typeof mark !== 'string' || !isOfficeSlotName(mark)) {
        throw new OfficeConfigError('youthAcademy must name only the fixed slots')
      }
      if (seen.has(mark)) throw new OfficeConfigError(`youthAcademy repeats "${mark}"`)
      seen.add(mark)
      youthAcademy.push(mark)
    }
  }

  // ADR-0032: the preference is part of the closed schema, so a wrong value rejects the
  // whole document. An absent key keeps the classic view and changes no existing launch.
  let defaultView: 'office' | 'single' = 'single'
  if (Object.hasOwn(value, 'defaultView')) {
    if (value.defaultView !== 'office' && value.defaultView !== 'single') {
      throw new OfficeConfigError('defaultView must be "office" or "single"')
    }
    defaultView = value.defaultView
  }

  // ADR-0029: a wrong type or malformed id is a notice, not a document error. It must not
  // discard otherwise valid roots or Youth academy marks, and it never reads theme files.
  let themeId: string | null = null
  let themeNotice: string | null = null
  if (Object.hasOwn(value, 'theme')) {
    const theme = value.theme
    if (typeof theme === 'string' && THEME_ID.test(theme)) themeId = theme
    else {
      themeNotice =
        'office.json theme ignored: expected 1-32 lowercase letters, digits or hyphens starting with a letter or digit'
    }
  }

  return { version: 1, slots, youthAcademy, themeId, defaultView, ...(themeNotice === null ? {} : { themeNotice }) }
}

/**
 * The Office config directory, without reading it.
 *
 * `ANVIL_CONFIG_HOME` is used verbatim only when non-empty, matching the existing global
 * config path rule. `homeDir` is injectable so tests never depend on the real user home.
 */
export function officeConfigHomeFromEnv(env: NodeJS.ProcessEnv = process.env, homeDir: string = homedir()): string {
  const override = env.ANVIL_CONFIG_HOME
  if (override !== undefined && override !== '') return resolve(override)
  return join(homeDir, '.anvil')
}

/**
 * The default-view preference, with one deliberate rule: only a loaded document selects the
 * Office. A missing file is "no preference", and a rejected (unsafe, unreadable or invalid)
 * file is unknown rather than an explicit "single", so a broken file never silently redirects
 * anyone (ADR-0032).
 */
export function dashboardViewPreference(read: OfficeConfigRead): 'office' | 'single' {
  return read.fileState === 'loaded' && read.config.defaultView === 'office' ? 'office' : 'single'
}

/** Read and validate `${configHome}/office.json`; never follows links and never reads a theme. */
export function readOfficeConfig(options: { configHome: string }): OfficeConfigRead {
  const lookup = join(resolve(options.configHome), 'office.json')
  let fd: number | undefined
  try {
    assertNoLinkComponents(lookup)
    assertOutsideCheckouts(lookup)

    const stat = lstatSync(lookup, { throwIfNoEntry: false })
    if (stat === undefined) return { config: defaultConfig(), fileState: 'missing', notices: [] }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw unsafePath(lookup, 'the path is not a regular file')
    }

    const resolved = realpathSync.native(lookup)
    assertNoLinkComponents(resolved)
    assertOutsideCheckouts(resolved)

    fd = openSync(lookup, officeConfigOpenFlags())
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw unsafePath(lookup, 'the file changed while it was being opened')
    }
    if (opened.size > OFFICE_CONFIG_MAX_BYTES) {
      throw new OfficeConfigError(`file exceeds the ${OFFICE_CONFIG_MAX_BYTES}-byte limit`)
    }
    const bytes = readBounded(fd, OFFICE_CONFIG_MAX_BYTES)
    verifyOfficeFile(lookup, opened)
    const { themeNotice, ...config } = parseDocument(bytes.toString('utf8'))
    return {
      config,
      fileState: 'loaded',
      notices: themeNotice === undefined ? [] : [themeNotice],
    }
  } catch (error) {
    if (error instanceof OfficeConfigError) return rejected(error.message)
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      return rejected(`unsafe path ${lookup}: the path is a symbolic link`)
    }
    return rejected(`could not be read: ${displayError(error)}`)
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
