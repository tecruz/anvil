import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import {
  bundledOfficeAtlas,
  OFFICE_ATLAS_COLUMNS,
  OFFICE_ATLAS_ROWS,
  OFFICE_ATLAS_SLOTS,
  OFFICE_DEFAULT_ATLAS_MAX_BYTES,
  OFFICE_THEME_LABEL_KEYS,
  OFFICE_THEME_MAX_JSON_BYTES,
  OFFICE_THEME_MAX_PIXELS,
  OFFICE_THEME_MAX_PNG_BYTES,
  OFFICE_THEME_MAX_SIDE,
  OFFICE_THEME_MAX_TEXT_CODE_POINTS,
  OFFICE_THEME_MIN_ATLAS_SIDE,
  OfficeThemeError,
  parseOfficePngHeader,
  parseOfficeThemeDocument,
} from '@anvil/dashboard'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const committedAtlas = join(repoRoot, 'packages', 'dashboard', 'art', 'office.png')
const generatedAtlas = join(repoRoot, 'scripts', 'generate-office-atlas.mjs')
const temps: string[] = []
after(() => {
  for (const directory of temps) rmSync(directory, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temps.push(directory)
  return directory
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body) >>> 0, 0)
  return Buffer.concat([length, body, checksum])
}

/** Re-encode the committed atlas at another deflate level, optionally editing its filtered rows. */
function recompressedAtlas(level: number, edit?: (filtered: Buffer) => void): Buffer {
  const source = readFileSync(committedAtlas)
  let offset = 8
  let ihdr = Buffer.alloc(0)
  const idat: Buffer[] = []
  while (offset < source.length) {
    const length = source.readUInt32BE(offset)
    const type = source.toString('ascii', offset + 4, offset + 8)
    const data = source.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') ihdr = Buffer.from(data)
    if (type === 'IDAT') idat.push(Buffer.from(data))
    offset += 12 + length
  }
  const filtered = inflateSync(Buffer.concat(idat))
  edit?.(filtered)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(filtered, { level })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function paethPredictor(left: number, above: number, upperLeft: number): number {
  const estimate = left + above - upperLeft
  const distanceLeft = Math.abs(estimate - left)
  const distanceAbove = Math.abs(estimate - above)
  const distanceUpperLeft = Math.abs(estimate - upperLeft)
  if (distanceLeft <= distanceAbove && distanceLeft <= distanceUpperLeft) return left
  if (distanceAbove <= distanceUpperLeft) return above
  return upperLeft
}

/** Re-encode the committed pixels using the requested PNG filter type for each row. */
function refilteredAtlas(
  filterForRow: (row: number) => number,
  editPixels?: (pixels: Buffer, rowBytes: number) => void,
): Buffer {
  const source = readFileSync(committedAtlas)
  let offset = 8
  let ihdr = Buffer.alloc(0)
  const idat: Buffer[] = []
  while (offset < source.length) {
    const length = source.readUInt32BE(offset)
    const type = source.toString('ascii', offset + 4, offset + 8)
    const data = source.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') ihdr = Buffer.from(data)
    if (type === 'IDAT') idat.push(Buffer.from(data))
    offset += 12 + length
  }

  const filtered = inflateSync(Buffer.concat(idat))
  const width = ihdr.readUInt32BE(0)
  const height = ihdr.readUInt32BE(4)
  const bytesPerPixel = 4
  const rowBytes = width * bytesPerPixel
  const pixels = Buffer.alloc(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const start = y * (rowBytes + 1)
    assert.equal(filtered[start], 0, 'the committed atlas rows use filter type 0')
    filtered.copy(pixels, y * rowBytes, start + 1, start + 1 + rowBytes)
  }
  editPixels?.(pixels, rowBytes)

  const encoded = Buffer.alloc((rowBytes + 1) * height)
  for (let y = 0; y < height; y++) {
    const filter = filterForRow(y)
    assert.ok(filter >= 1 && filter <= 4, `unsupported test filter ${filter}`)
    const outputStart = y * (rowBytes + 1)
    const rowStart = y * rowBytes
    encoded[outputStart] = filter
    for (let index = 0; index < rowBytes; index++) {
      const value = pixels[rowStart + index] ?? 0
      const left = index >= bytesPerPixel ? (pixels[rowStart + index - bytesPerPixel] ?? 0) : 0
      const above = y > 0 ? (pixels[rowStart - rowBytes + index] ?? 0) : 0
      const upperLeft = y > 0 && index >= bytesPerPixel ? (pixels[rowStart - rowBytes + index - bytesPerPixel] ?? 0) : 0
      let predictor: number
      if (filter === 1) predictor = left
      else if (filter === 2) predictor = above
      else if (filter === 3) predictor = Math.floor((left + above) / 2)
      else predictor = paethPredictor(left, above, upperLeft)
      encoded[outputStart + 1 + index] = (value - predictor) & 0xff
    }
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(encoded, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function manifest(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ version: 1, name: 'Harbour Lantern FC', labels: {}, ...overrides }), 'utf8')
}

function pngHeader(
  width: number,
  height: number,
  overrides: Partial<{
    signature: number[]
    length: number
    type: string
    bitDepth: number
    colorType: number
    compression: number
    filter: number
    interlace: number
  }> = {},
): Buffer {
  const bytes = Buffer.alloc(33)
  Buffer.from(overrides.signature ?? [137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes, 0)
  bytes.writeUInt32BE(overrides.length ?? 13, 8)
  bytes.write(overrides.type ?? 'IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes[24] = overrides.bitDepth ?? 8
  bytes[25] = overrides.colorType ?? 6
  bytes[26] = overrides.compression ?? 0
  bytes[27] = overrides.filter ?? 0
  bytes[28] = overrides.interlace ?? 0
  bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)) >>> 0, 29)
  return bytes
}

function category(action: () => unknown): string {
  try {
    action()
  } catch (error) {
    assert.ok(error instanceof OfficeThemeError, `expected OfficeThemeError, got ${String(error)}`)
    return error.category
  }
  assert.fail('expected the parser to reject the input')
}

describe('Office theme manifest', () => {
  test('accepts the closed v1 schema with an empty labels object', () => {
    assert.deepEqual(parseOfficeThemeDocument(manifest()), {
      version: 1,
      name: 'Harbour Lantern FC',
      labels: {},
    })
  })

  test('accepts all four optional labels, ordinary punctuation, accents and emoji', () => {
    const parsed = parseOfficeThemeDocument(
      manifest({
        name: 'Café & "Friends" ⚽',
        labels: {
          presidency: 'Presidency — board',
          dressingRoom: 'Dressing room 👕',
          medical: 'Medical department',
          youthAcademy: 'Youth academy',
        },
      }),
    )
    assert.deepEqual(parsed.labels, {
      presidency: 'Presidency — board',
      dressingRoom: 'Dressing room 👕',
      medical: 'Medical department',
      youthAcademy: 'Youth academy',
    })
  })

  test('normalises text to NFC and counts code points, not UTF-16 units', () => {
    const parsed = parseOfficeThemeDocument(
      manifest({
        name: 'Cafe\u0301',
        labels: { medical: '⚽'.repeat(OFFICE_THEME_MAX_TEXT_CODE_POINTS) },
      }),
    )
    assert.equal(parsed.name, 'Café')
    assert.equal(parsed.labels.medical, '⚽'.repeat(OFFICE_THEME_MAX_TEXT_CODE_POINTS))

    assert.equal(
      category(() => parseOfficeThemeDocument(manifest({ name: '⚽'.repeat(OFFICE_THEME_MAX_TEXT_CODE_POINTS + 1) }))),
      'invalid label text',
    )
  })

  test('rejects unknown top-level keys, missing keys and wrong versions or types', () => {
    const documents: unknown[] = [
      { version: 1, name: 'Club', labels: {}, extra: true },
      { version: 1, name: 'Club' },
      { version: 1, labels: {} },
      { name: 'Club', labels: {} },
      { version: 2, name: 'Club', labels: {} },
      { version: '1', name: 'Club', labels: {} },
      { version: 1, name: 42, labels: {} },
      { version: 1, name: 'Club', labels: [] },
      { version: 1, name: 'Club', labels: null },
      { version: 1, name: 'Club', labels: { id: 'x' } },
      { version: 1, name: 'Club', labels: { presidency: 42 } },
      [],
      'not an object',
      null,
    ]
    for (const document of documents) {
      assert.equal(
        category(() => parseOfficeThemeDocument(Buffer.from(JSON.stringify(document), 'utf8'))),
        'theme.json invalid',
        JSON.stringify(document),
      )
    }
  })

  test('rejects duplicate object keys, including escaped-equivalent spellings', () => {
    const documents = [
      '{"version":1,"version":1,"name":"Club","labels":{}}',
      '{"version":1,"name":"Club","name":"Club","labels":{}}',
      '{"version":1,"name":"Club","labels":{"medical":"A","medical":"B"}}',
      '{"version":1,"name":"Club","labels":{"medical":"A","medic\\u0061l":"B"}}',
    ]
    for (const document of documents) {
      assert.equal(
        category(() => parseOfficeThemeDocument(Buffer.from(document, 'utf8'))),
        'theme.json invalid',
        document,
      )
    }
  })

  test('rejects markup, controls, bidi, zero-width characters, BOM and whitespace padding', () => {
    const bad = [
      '',
      '   ',
      '\t',
      '\n',
      ' leading',
      'trailing ',
      '<board>',
      'a > b',
      'a\u0000b',
      'a\u001fb',
      'a\u007fb',
      'a\u0085b',
      'a\u061cb',
      'a\u200eb',
      'a\u200fb',
      'a\u202ab',
      'a\u202eb',
      'a\u2066b',
      'a\u2069b',
      'a\u200bb',
      'a\u200cb',
      'a\u200db',
      'a\u2060b',
      '\ufeffname',
    ]
    for (const text of bad) {
      const value = JSON.stringify({ version: 1, name: text, labels: { presidency: text } })
      assert.equal(
        category(() => parseOfficeThemeDocument(Buffer.from(value, 'utf8'))),
        'invalid label text',
      )
      assert.equal(
        category(() =>
          parseOfficeThemeDocument(
            Buffer.from(JSON.stringify({ version: 1, name: 'Club', labels: { medical: text } })),
          ),
        ),
        'invalid label text',
      )
    }
  })

  test('rejects invisible and format characters that can hide or split display text', () => {
    const bad = [
      '\u00ad',
      '\u034f',
      '\u115f',
      '\u1160',
      '\u17b4',
      '\u17b5',
      '\u180e',
      '\u2061',
      '\u2062',
      '\u2063',
      '\u2064',
      '\u206a',
      '\u206b',
      '\u206c',
      '\u206d',
      '\u206e',
      '\u206f',
      '\u3164',
      '\uffa0',
      '\ufff9',
      '\ufffa',
      '\ufffb',
      '\u{E0001}',
      '\u{1BCA0}',
      '\u{1BCA1}',
      '\u{E0100}',
    ]
    for (const char of bad) {
      const value = `a${char}b`
      const codePoint = char.codePointAt(0)?.toString(16) ?? 'unknown'
      assert.equal(
        category(() => parseOfficeThemeDocument(manifest({ name: value }))),
        'invalid label text',
        `name U+${codePoint}`,
      )
      assert.equal(
        category(() => parseOfficeThemeDocument(manifest({ labels: { medical: value } }))),
        'invalid label text',
        `label U+${codePoint}`,
      )
    }
  })

  test('allows emoji variation selectors and subdivision flag tag characters', () => {
    const name = '\u2764\ufe0f'
    const subdivisionFlag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
    const parsed = parseOfficeThemeDocument(manifest({ name, labels: { medical: subdivisionFlag } }))
    assert.equal(parsed.name, name)
    assert.equal(parsed.labels.medical, subdivisionFlag)
  })

  test('accepts combining marks used as accents', () => {
    const parsed = parseOfficeThemeDocument(manifest({ name: 'Cafe\u0301', labels: { medical: 'Nun\u0303ez' } }))
    assert.equal(parsed.name, 'Café')
    assert.equal(parsed.labels.medical, 'Nuñez')
  })

  test('rejects invalid UTF-8, malformed JSON and a document over 16 KiB', () => {
    const invalidUtf8 = Buffer.concat([
      Buffer.from('{"version":1,"name":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('","labels":{}}'),
    ])
    assert.equal(
      category(() => parseOfficeThemeDocument(invalidUtf8)),
      'theme.json invalid',
    )
    assert.equal(
      category(() => parseOfficeThemeDocument(Buffer.from('{', 'utf8'))),
      'theme.json invalid',
    )

    const padded = Buffer.concat([manifest(), Buffer.alloc(OFFICE_THEME_MAX_JSON_BYTES, 0x20)])
    assert.equal(
      category(() => parseOfficeThemeDocument(padded)),
      'theme.json too large',
    )
  })

  test('keeps the label key list closed and ordered', () => {
    assert.deepEqual(OFFICE_THEME_LABEL_KEYS, ['presidency', 'dressingRoom', 'medical', 'youthAcademy'])
  })
})

describe('Office PNG header', () => {
  test('accepts the default size, larger atlases and both interlace methods', () => {
    assert.deepEqual(parseOfficePngHeader(pngHeader(512, 512)), { width: 512, height: 512 })
    assert.deepEqual(parseOfficePngHeader(pngHeader(1024, 768)), { width: 1024, height: 768 })
    assert.deepEqual(parseOfficePngHeader(pngHeader(512, 512, { interlace: 1 })), { width: 512, height: 512 })
    assert.deepEqual(parseOfficePngHeader(pngHeader(512, 512, { bitDepth: 1, colorType: 0 })), {
      width: 512,
      height: 512,
    })
    // 4096 by 1953 is just under the 8,000,000-pixel cap.
    assert.deepEqual(parseOfficePngHeader(pngHeader(4096, 1953)), { width: 4096, height: 1953 })
  })

  test('rejects a bad signature, IHDR, length, CRC or colour/compression/filter field', () => {
    const cases = [
      pngHeader(512, 512, { signature: [0, 0, 0, 0, 0, 0, 0, 0] }),
      pngHeader(512, 512, { type: 'IDAT' }),
      pngHeader(512, 512, { length: 12 }),
      pngHeader(512, 512, { bitDepth: 4, colorType: 6 }),
      pngHeader(512, 512, { bitDepth: 8, colorType: 1 }),
      pngHeader(512, 512, { compression: 1 }),
      pngHeader(512, 512, { filter: 1 }),
      pngHeader(512, 512, { interlace: 2 }),
      pngHeader(0, 512),
      pngHeader(512, 0),
    ]
    for (const bytes of cases)
      assert.equal(
        category(() => parseOfficePngHeader(bytes)),
        'image not a PNG',
      )

    const badCrc = pngHeader(512, 512)
    badCrc[29] = (badCrc[29] ?? 0) ^ 0xff
    assert.equal(
      category(() => parseOfficePngHeader(badCrc)),
      'image not a PNG',
    )
    assert.equal(
      category(() => parseOfficePngHeader(Buffer.alloc(10))),
      'image not a PNG',
    )
  })

  test('enforces the minimum atlas and the maximum side and pixel count', () => {
    for (const [width, height] of [
      [OFFICE_THEME_MIN_ATLAS_SIDE - 1, 512],
      [512, OFFICE_THEME_MIN_ATLAS_SIDE - 1],
    ]) {
      assert.equal(
        category(() => parseOfficePngHeader(pngHeader(width as number, height as number))),
        'image dimensions too small',
      )
    }
    assert.equal(
      category(() => parseOfficePngHeader(pngHeader(OFFICE_THEME_MAX_SIDE + 1, 512))),
      'image dimensions too large',
    )
    assert.equal(
      category(() => parseOfficePngHeader(pngHeader(512, OFFICE_THEME_MAX_SIDE + 1))),
      'image dimensions too large',
    )
    assert.equal(
      category(() => parseOfficePngHeader(pngHeader(4096, 4096))),
      'image dimensions too large',
    )
    assert.equal(
      category(() => parseOfficePngHeader(pngHeader(OFFICE_THEME_MAX_PIXELS / 512 + 1, 512))),
      'image dimensions too large',
    )
    assert.equal(
      category(() => parseOfficePngHeader(Buffer.alloc(OFFICE_THEME_MAX_PNG_BYTES + 1))),
      'image too large',
    )
  })
})

describe('v1 private-theme compatibility', () => {
  test('a synthetic 512x512 v1 atlas still loads and crops from the unchanged slot table', () => {
    assert.equal(OFFICE_THEME_MIN_ATLAS_SIDE, 512)
    assert.equal(OFFICE_ATLAS_COLUMNS * 64, 512)
    assert.equal(OFFICE_ATLAS_ROWS * 64, 512)
    const synthetic = pngHeader(512, 512)
    assert.deepEqual(parseOfficePngHeader(synthetic), { width: 512, height: 512 })
    assert.deepEqual(OFFICE_ATLAS_SLOTS, {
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
    })
  })
})

describe('bundled default atlas', () => {
  test('matches the committed PNG and stays inside the 48 KiB budget', () => {
    const committed = readFileSync(committedAtlas)
    const bundled = bundledOfficeAtlas()
    assert.ok(bundled.equals(committed), 'the bundled accessor and the committed PNG must be identical')
    assert.ok(bundled.byteLength <= OFFICE_DEFAULT_ATLAS_MAX_BYTES)
    assert.deepEqual(parseOfficePngHeader(bundled), { width: 512, height: 512 })
  })

  test('regenerating the atlas reproduces the committed decoded image', () => {
    const result = spawnSync(process.execPath, [generatedAtlas, '--check'], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  })

  test('accepts identical pixels recompressed at a different deflate level', () => {
    const output = join(temp('anvil-office-atlas-level-'), 'office.png')
    writeFileSync(output, recompressedAtlas(1))
    const result = spawnSync(process.execPath, [generatedAtlas, '--check', output], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  })

  test('accepts identical pixels re-encoded with each PNG filter type', () => {
    for (const filter of [1, 2, 3, 4]) {
      const output = join(temp(`anvil-office-atlas-filter-${filter}-`), 'office.png')
      writeFileSync(
        output,
        refilteredAtlas(() => filter),
      )
      const result = spawnSync(process.execPath, [generatedAtlas, '--check', output], { encoding: 'utf8' })
      assert.equal(result.status, 0, `filter ${filter}: ${result.stdout}\n${result.stderr}`)
    }
  })

  test('accepts identical pixels with a different filter type on every row', () => {
    const output = join(temp('anvil-office-atlas-mixed-filters-'), 'office.png')
    writeFileSync(
      output,
      refilteredAtlas((row) => (row % 4) + 1),
    )
    const result = spawnSync(process.execPath, [generatedAtlas, '--check', output], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  })

  test('rejects a one-pixel change even when the PNG is otherwise valid', () => {
    const output = join(temp('anvil-office-atlas-pixel-'), 'office.png')
    writeFileSync(
      output,
      recompressedAtlas(9, (filtered) => {
        filtered[1] = (filtered[1] ?? 0) ^ 0xff
      }),
    )
    const result = spawnSync(process.execPath, [generatedAtlas, '--check', output], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /no longer matches its source script/)
  })

  test('rejects a one-pixel change re-encoded with a non-zero filter', () => {
    const output = join(temp('anvil-office-atlas-filtered-pixel-'), 'office.png')
    writeFileSync(
      output,
      refilteredAtlas(
        () => 4,
        (pixels) => {
          pixels[0] = (pixels[0] ?? 0) ^ 0xff
        },
      ),
    )
    const result = spawnSync(process.execPath, [generatedAtlas, '--check', output], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /different pixels/)
  })

  test('the fixed slot table is unique and inside the 8 by 8 grid', () => {
    const seen = new Set<string>()
    for (const [name, slot] of Object.entries(OFFICE_ATLAS_SLOTS)) {
      assert.ok(slot.col >= 0 && slot.col < OFFICE_ATLAS_COLUMNS, `${name} column`)
      assert.ok(slot.row >= 0 && slot.row < OFFICE_ATLAS_ROWS, `${name} row`)
      const key = `${slot.col},${slot.row}`
      assert.ok(!seen.has(key), `${name} reuses slot ${key}`)
      seen.add(key)
    }
    assert.deepEqual(Object.keys(OFFICE_ATLAS_SLOTS).sort(), [
      'agentAlive',
      'agentNotRunning',
      'agentOrphanOverlay',
      'agentUnknown',
      'dressingRoomLockers',
      'floorDressingRoom',
      'floorMedical',
      'floorPresidency',
      'floorYouthAcademy',
      'medicalCot',
      'presidencyTaskBoard',
      'sharedChair',
      'sharedDesk',
      'youthAcademyCones',
    ])
  })
})
