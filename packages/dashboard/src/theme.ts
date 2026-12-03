/**
 * The Office theme contract.
 *
 * ADR-0029 limits a theme to presentation: one PNG atlas and four optional room labels.
 * This module owns the closed v1 manifest schema, the fixed atlas slot table, the PNG
 * header checks startup can make without decoding pixels, and the bundled default atlas.
 *
 * Nothing here changes repository facts, room membership or status meanings. The private
 * loader in `@anvil-workflows/cli` applies the filesystem boundary; these parsers only
 * decide whether a document or header is acceptable at all.
 */

import { readFileSync } from 'node:fs'
import * as zlib from 'node:zlib'

/** The only label keys ADR-0029 allows, in the order the canonical rooms are listed. */
export const OFFICE_THEME_LABEL_KEYS = ['presidency', 'dressingRoom', 'medical', 'youthAcademy'] as const

export type OfficeThemeLabelKey = (typeof OFFICE_THEME_LABEL_KEYS)[number]

/** Maximum `theme.json` size, measured in bytes. */
export const OFFICE_THEME_MAX_JSON_BYTES = 16 * 1024

/** Maximum private `office.png` size, measured in bytes. */
export const OFFICE_THEME_MAX_PNG_BYTES = 2 * 1024 * 1024

/** Maximum width or height of either atlas. */
export const OFFICE_THEME_MAX_SIDE = 4096

/** Maximum total pixels of either atlas (8 megapixels). */
export const OFFICE_THEME_MAX_PIXELS = 8_000_000

/** Maximum bundled default atlas size, measured in bytes (48 KiB). */
export const OFFICE_DEFAULT_ATLAS_MAX_BYTES = 48 * 1024

/** A private atlas must at least cover the default 8 by 8 grid. */
export const OFFICE_ATLAS_COLUMNS = 8
export const OFFICE_ATLAS_ROWS = 8
export const OFFICE_ATLAS_CELL_SIZE = 64
export const OFFICE_ATLAS_TILE_WIDTH = 64
export const OFFICE_ATLAS_TILE_HEIGHT = 32
export const OFFICE_THEME_MIN_ATLAS_SIDE = OFFICE_ATLAS_COLUMNS * OFFICE_ATLAS_CELL_SIZE

/** Maximum display-text length, counted in Unicode code points after NFC normalisation. */
export const OFFICE_THEME_MAX_TEXT_CODE_POINTS = 40

export interface OfficeThemeManifest {
  version: 1
  name: string
  labels: Partial<Record<OfficeThemeLabelKey, string>>
}

export interface OfficePngHeader {
  width: number
  height: number
}

export interface OfficeAtlasSlot {
  col: number
  row: number
}

/**
 * The fixed atlas slots. Private atlases use the same table; coordinates are never read
 * from `theme.json`.
 *
 * Each cell is 64 by 64 pixels in an 8 by 8 grid. Floor diamonds are 64 by 32 inside
 * their cell. The first four floor slots are the rooms, the next six are the shared
 * furniture and one distinctive prop per room, and the last four are agent states plus
 * the independent orphan overlay.
 */
export const OFFICE_ATLAS_SLOTS = Object.freeze({
  floorPresidency: { col: 0, row: 0 },
  floorDressingRoom: { col: 1, row: 0 },
  floorMedical: { col: 2, row: 0 },
  floorYouthAcademy: { col: 3, row: 0 },
  presidencyTaskBoard: { col: 0, row: 1 },
  dressingRoomLockers: { col: 1, row: 1 },
  medicalCot: { col: 2, row: 1 },
  youthAcademyCones: { col: 3, row: 1 },
  sharedDesk: { col: 4, row: 1 },
  sharedChair: { col: 5, row: 1 },
  agentAlive: { col: 0, row: 2 },
  agentNotRunning: { col: 1, row: 2 },
  agentUnknown: { col: 2, row: 2 },
  agentOrphanOverlay: { col: 3, row: 2 },
} satisfies Record<string, OfficeAtlasSlot>)

export type OfficeAtlasSlotName = keyof typeof OFFICE_ATLAS_SLOTS

/** The rejection categories both parsers can report. The loader maps them to notices. */
export type OfficeThemeErrorCategory =
  | 'theme.json too large'
  | 'theme.json invalid'
  | 'invalid label text'
  | 'image too large'
  | 'image not a PNG'
  | 'image dimensions too small'
  | 'image dimensions too large'

export class OfficeThemeError extends Error {
  readonly category: OfficeThemeErrorCategory

  constructor(category: OfficeThemeErrorCategory, message: string) {
    super(message)
    this.name = 'OfficeThemeError'
    this.category = category
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLabelKey(value: string): value is OfficeThemeLabelKey {
  return (OFFICE_THEME_LABEL_KEYS as readonly string[]).includes(value)
}

type JsonFrame = { kind: 'object'; keys: Set<string>; expectKey: boolean } | { kind: 'array' }

/**
 * Reject duplicate object keys at any depth.
 *
 * `JSON.parse` silently keeps the last value, which lets a manifest depend on member order
 * in a way the author cannot see. This is a small RFC 8259 scanner over text that
 * `JSON.parse` has already accepted: it only walks strings and object/array depth, and it
 * decodes each key with `JSON.parse` so spellings such as `a` and `\u0061` compare equal.
 * Values still come from `JSON.parse`, so valid unique-key input parses exactly as before.
 */
function assertNoDuplicateObjectKeys(text: string): void {
  const stack: JsonFrame[] = []
  let index = 0
  while (index < text.length) {
    const char = text.charCodeAt(index)
    if (char === 0x22) {
      // A JSON string. Find its closing quote without being fooled by an escaped quote.
      const start = index
      index++
      while (index < text.length) {
        const code = text.charCodeAt(index)
        if (code === 0x5c) {
          index += 2
          continue
        }
        index++
        if (code === 0x22) break
      }
      const frame = stack[stack.length - 1]
      if (frame?.kind === 'object' && frame.expectKey) {
        const key = JSON.parse(text.slice(start, index)) as string
        if (frame.keys.has(key)) {
          throw new OfficeThemeError('theme.json invalid', `duplicate object key "${key}"`)
        }
        frame.keys.add(key)
        frame.expectKey = false
      }
      continue
    }
    if (char === 0x7b) {
      stack.push({ kind: 'object', keys: new Set(), expectKey: true })
      index++
      continue
    }
    if (char === 0x5b) {
      stack.push({ kind: 'array' })
      index++
      continue
    }
    if (char === 0x7d || char === 0x5d) {
      stack.pop()
      index++
      continue
    }
    if (char === 0x2c) {
      const frame = stack[stack.length - 1]
      if (frame?.kind === 'object') frame.expectKey = true
    }
    index++
  }
}

/**
 * Markup-like and invisible characters ADR-0029 rejects in display text.
 *
 * This rejects `<` and `>` together with the Unicode general categories `Cc` (C0/C1
 * controls, including tab and newline), `Cf` (format characters, including bidi controls,
 * zero-width characters and a byte-order mark), `Zl` and `Zp` (line and paragraph
 * separators), and any code point in `Default_Ignorable_Code_Point` (fillers, variation
 * selectors and other characters a renderer may hide). Using Unicode properties instead
 * of a fixed list keeps newly assigned format characters rejected without edits.
 *
 * Ordinary ampersands, quotes, accents, combining marks, other Unicode letters and emoji
 * remain allowed. Two exceptions are carved out of those properties: emoji variation
 * selectors U+FE0E and U+FE0F, and tag characters U+E0020-U+E007F, which subdivision flag
 * emoji need.
 */
const FORBIDDEN_DISPLAY_TEXT =
  /[<>]|(?![\uFE0E\uFE0F\u{E0020}-\u{E007F}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u

/**
 * Validate one display string and return its NFC-normalised form.
 *
 * Length is counted in code points, not UTF-16 code units, so an emoji is one character.
 * Leading and trailing whitespace is rejected rather than trimmed: the author's text is
 * preserved, and a value that only differs by invisible padding is a mistake worth showing.
 */
function parseDisplayText(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new OfficeThemeError('theme.json invalid', `${field} must be a string`)
  }
  if (value.trim() === '') {
    throw new OfficeThemeError('invalid label text', `${field} must not be empty or whitespace only`)
  }
  if (value.trim() !== value) {
    throw new OfficeThemeError('invalid label text', `${field} must not have leading or trailing whitespace`)
  }
  if (FORBIDDEN_DISPLAY_TEXT.test(value)) {
    throw new OfficeThemeError('invalid label text', `${field} contains markup or an invisible control character`)
  }
  const normalized = value.normalize('NFC')
  if (Array.from(normalized).length > OFFICE_THEME_MAX_TEXT_CODE_POINTS) {
    throw new OfficeThemeError(
      'invalid label text',
      `${field} must be at most ${OFFICE_THEME_MAX_TEXT_CODE_POINTS} characters`,
    )
  }
  return normalized
}

/**
 * Parse and validate a closed v1 `theme.json` document.
 *
 * The top-level object has exactly `version`, `name` and `labels`; `labels` may be empty
 * but may contain only the four room keys. Any unknown key, wrong type or invalid text
 * rejects the whole document. `id` is the selected directory name and is deliberately
 * absent from the manifest, as are colours, URLs, CSS and sprite coordinates.
 */
export function parseOfficeThemeDocument(bytes: Uint8Array): OfficeThemeManifest {
  if (bytes.byteLength > OFFICE_THEME_MAX_JSON_BYTES) {
    throw new OfficeThemeError(
      'theme.json too large',
      `theme.json must be at most ${OFFICE_THEME_MAX_JSON_BYTES} bytes`,
    )
  }

  let text: string
  try {
    // `ignoreBOM: true` keeps a leading BOM in the string so the text grammar rejects it;
    // the default decoder would silently consume it.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new OfficeThemeError('theme.json invalid', 'theme.json must be valid UTF-8')
  }

  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new OfficeThemeError('theme.json invalid', 'theme.json must be valid JSON')
  }
  assertNoDuplicateObjectKeys(text)
  if (!isRecord(value)) {
    throw new OfficeThemeError('theme.json invalid', 'theme.json must contain a JSON object')
  }

  const allowedTopLevel = new Set(['version', 'name', 'labels'])
  const topLevelKeys = Object.keys(value)
  if (topLevelKeys.length !== allowedTopLevel.size || topLevelKeys.some((key) => !allowedTopLevel.has(key))) {
    throw new OfficeThemeError('theme.json invalid', 'theme.json must have exactly version, name and labels')
  }
  if (value.version !== 1) {
    throw new OfficeThemeError('theme.json invalid', 'version must be the number 1')
  }

  const name = parseDisplayText(value.name, 'name')
  if (!isRecord(value.labels)) {
    throw new OfficeThemeError('theme.json invalid', 'labels must be an object')
  }

  const labels: Partial<Record<OfficeThemeLabelKey, string>> = {}
  for (const key of Object.keys(value.labels)) {
    if (!isLabelKey(key)) {
      throw new OfficeThemeError('theme.json invalid', `unknown label key "${key}"`)
    }
    labels[key] = parseDisplayText(value.labels[key], `labels.${key}`)
  }

  return { version: 1, name, labels }
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const

const VALID_BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
}

let crcTable: Uint32Array | undefined

/** CRC-32 fallback for Node versions without `zlib.crc32` (it is available from 22.2). */
function fallbackCrc32(bytes: Uint8Array): number {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256)
    for (let index = 0; index < 256; index++) {
      let value = index
      for (let bit = 0; bit < 8; bit++) {
        value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      }
      crcTable[index] = value >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of bytes) {
    const tableValue = crcTable[(crc ^ byte) & 0xff]
    crc = (crc >>> 8) ^ (tableValue ?? 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngCrc32(bytes: Uint8Array): number {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes) >>> 0
  return fallbackCrc32(bytes)
}

function notPng(): OfficeThemeError {
  return new OfficeThemeError('image not a PNG', 'office.png is not a valid PNG')
}

/**
 * Validate the PNG signature and first IHDR chunk, and return its dimensions.
 *
 * Pixel data is deliberately not decoded here. The checks are the ones startup can make:
 * signature, a 13-byte IHDR with a valid CRC, a legal bit-depth/colour-type combination,
 * compression 0, filter method 0, interlace 0 or 1, and the agreed dimension bounds. A
 * browser decode failure is a later, separate fallback.
 */
export function parseOfficePngHeader(bytes: Uint8Array): OfficePngHeader {
  if (bytes.byteLength > OFFICE_THEME_MAX_PNG_BYTES) {
    throw new OfficeThemeError('image too large', `office.png must be at most ${OFFICE_THEME_MAX_PNG_BYTES} bytes`)
  }
  // Signature (8) + length/type (8) + 13-byte IHDR data + CRC (4).
  if (bytes.byteLength < 33) throw notPng()
  for (let index = 0; index < PNG_SIGNATURE.length; index++) {
    if (bytes[index] !== PNG_SIGNATURE[index]) throw notPng()
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunkLength = view.getUint32(8)
  const chunkType = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0)
  if (chunkLength !== 13 || chunkType !== 'IHDR') throw notPng()

  const width = view.getUint32(16)
  const height = view.getUint32(20)
  const bitDepth = bytes[24] ?? 0
  const colorType = bytes[25] ?? 0
  const compression = bytes[26] ?? 0
  const filter = bytes[27] ?? 0
  const interlace = bytes[28] ?? 0

  const storedCrc = view.getUint32(29)
  const computedCrc = pngCrc32(bytes.subarray(12, 29))
  if (storedCrc !== computedCrc) throw notPng()

  const allowedDepths = VALID_BIT_DEPTHS[colorType]
  if (allowedDepths === undefined || !allowedDepths.includes(bitDepth)) throw notPng()
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) throw notPng()
  if (width === 0 || height === 0) throw notPng()

  if (width > OFFICE_THEME_MAX_SIDE || height > OFFICE_THEME_MAX_SIDE || width * height > OFFICE_THEME_MAX_PIXELS) {
    throw new OfficeThemeError(
      'image dimensions too large',
      `office.png must be at most ${OFFICE_THEME_MAX_SIDE}px per side and ${OFFICE_THEME_MAX_PIXELS} pixels`,
    )
  }
  if (width < OFFICE_THEME_MIN_ATLAS_SIDE || height < OFFICE_THEME_MIN_ATLAS_SIDE) {
    throw new OfficeThemeError(
      'image dimensions too small',
      `office.png must be at least ${OFFICE_THEME_MIN_ATLAS_SIDE} by ${OFFICE_THEME_MIN_ATLAS_SIDE} pixels`,
    )
  }

  return { width, height }
}

/**
 * The bundled default atlas.
 *
 * The build replaces `__ANVIL_OFFICE_ATLAS_BASE64__` with the committed PNG's Base64
 * bytes. Running from source (tests, the type-checker) leaves the identifier undefined and
 * falls back to the committed file, so both paths return the same bytes.
 */
declare const __ANVIL_OFFICE_ATLAS_BASE64__: string

function committedOfficeAtlas(): Buffer {
  return readFileSync(new URL('../art/office.png', import.meta.url))
}

export function bundledOfficeAtlas(): Buffer {
  if (typeof __ANVIL_OFFICE_ATLAS_BASE64__ === 'string') {
    return Buffer.from(__ANVIL_OFFICE_ATLAS_BASE64__, 'base64')
  }
  return committedOfficeAtlas()
}
