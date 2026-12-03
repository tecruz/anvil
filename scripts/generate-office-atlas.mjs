#!/usr/bin/env node
/**
 * Generate the original default Office atlas.
 *
 * This is the checked-in source of `packages/dashboard/art/office.png`. It uses only Node
 * built-ins, draws every pixel deterministically, and writes a 512 by 512 RGBA PNG with
 * `node:zlib`. Running it again must reproduce the committed image pixel for pixel; the
 * compressed bytes may differ between zlib builds, so `--check` compares the decoded image
 * rather than the deflate stream.
 *
 * The fictional club, palette, crest-like floor marks and props are invented for anvil.
 * No real club name, crest, kit or look-alike palette is used, and no third-party art is
 * copied. See `packages/dashboard/art/PROVENANCE.md` for provenance and the slot table.
 *
 * Usage:
 *   node scripts/generate-office-atlas.mjs                   # rewrite the committed atlas
 *   node scripts/generate-office-atlas.mjs --check           # compare the committed atlas
 *   node scripts/generate-office-atlas.mjs --check <output>  # compare another PNG (tests)
 *   node scripts/generate-office-atlas.mjs <output>          # write somewhere else (tests)
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const SIZE = 512
const CELL = 64
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const committedAtlas = join(repoRoot, 'packages', 'dashboard', 'art', 'office.png')

const COLORS = {
  transparent: [0, 0, 0, 0],
  ink: [24, 30, 43, 255],
  outline: [12, 16, 24, 255],
  cream: [244, 239, 218, 255],
  paper: [255, 252, 238, 255],
  gold: [233, 196, 106, 255],
  goldDark: [184, 145, 55, 255],
  teal: [42, 157, 143, 255],
  tealLight: [104, 199, 181, 255],
  tealDark: [25, 101, 94, 255],
  maroon: [139, 46, 63, 255],
  maroonLight: [188, 81, 96, 255],
  maroonDark: [92, 27, 41, 255],
  navy: [27, 42, 65, 255],
  navyLight: [58, 80, 112, 255],
  slate: [101, 113, 130, 255],
  slateLight: [160, 170, 184, 255],
  wood: [146, 94, 55, 255],
  woodDark: [95, 58, 33, 255],
  white: [250, 250, 250, 255],
  green: [72, 161, 94, 255],
  red: [200, 67, 67, 255],
  amber: [222, 151, 47, 255],
  blue: [73, 121, 189, 255],
  violet: [123, 93, 181, 255],
}

const pixels = Buffer.alloc(SIZE * SIZE * 4)

function setPixel(x, y, color) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return
  const offset = (y * SIZE + x) * 4
  pixels[offset] = color[0]
  pixels[offset + 1] = color[1]
  pixels[offset + 2] = color[2]
  pixels[offset + 3] = color[3]
}

function rect(x, y, width, height, color) {
  for (let dy = 0; dy < height; dy++) {
    for (let dx = 0; dx < width; dx++) setPixel(x + dx, y + dy, color)
  }
}

function diamond(cx, cy, radiusX, radiusY, color) {
  for (let dy = -radiusY; dy <= radiusY; dy++) {
    const t = 1 - Math.abs(dy) / radiusY
    const half = Math.round(radiusX * t)
    for (let dx = -half; dx <= half; dx++) setPixel(cx + dx, cy + dy, color)
  }
}

function line(x0, y0, x1, y1, color) {
  const dx = Math.abs(x1 - x0)
  const dy = Math.abs(y1 - y0)
  const sx = x0 < x1 ? 1 : -1
  const sy = y0 < y1 ? 1 : -1
  let error = dx - dy
  let x = x0
  let y = y0
  for (;;) {
    setPixel(x, y, color)
    if (x === x1 && y === y1) return
    const doubled = error * 2
    if (doubled > -dy) {
      error -= dy
      x += sx
    }
    if (doubled < dx) {
      error += dx
      y += sy
    }
  }
}

function cellOrigin(col, row) {
  return { x: col * CELL, y: row * CELL }
}

/** A 64 by 32 isometric floor diamond with a room-specific inset pattern. */
function drawFloor(col, row, base, edge, accent, pattern) {
  const { x, y } = cellOrigin(col, row)
  const cx = x + 32
  const cy = y + 32
  diamond(cx, cy, 32, 16, COLORS.outline)
  diamond(cx, cy, 31, 15, edge)
  diamond(cx, cy, 28, 13, base)
  diamond(cx, cy, 22, 9, accent)
  line(cx - 20, cy, cx - 5, cy, edge)
  line(cx + 5, cy, cx + 20, cy, edge)

  if (pattern === 'board') {
    rect(cx - 9, cy - 3, 4, 4, COLORS.gold)
    rect(cx - 2, cy - 5, 4, 4, COLORS.cream)
    rect(cx + 5, cy - 2, 4, 4, COLORS.goldDark)
  } else if (pattern === 'lockers') {
    for (let index = 0; index < 3; index++) rect(cx - 12 + index * 9, cy - 4, 6, 8, edge)
  } else if (pattern === 'cross') {
    rect(cx - 2, cy - 7, 5, 14, COLORS.cream)
    rect(cx - 7, cy - 2, 15, 5, COLORS.cream)
  } else if (pattern === 'cones') {
    for (let index = 0; index < 3; index++) rect(cx - 11 + index * 10, cy - 3, 4, 4, COLORS.amber)
  }
}

function drawTaskBoard(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 52, 18, 5, [0, 0, 0, 90])
  rect(x + 13, y + 10, 38, 33, COLORS.woodDark)
  rect(x + 15, y + 12, 34, 29, COLORS.navy)
  rect(x + 17, y + 14, 30, 25, COLORS.cream)
  rect(x + 20, y + 17, 9, 7, COLORS.gold)
  rect(x + 32, y + 16, 11, 9, COLORS.tealLight)
  rect(x + 20, y + 27, 22, 4, COLORS.slate)
  rect(x + 20, y + 33, 15, 4, COLORS.maroonLight)
  rect(x + 19, y + 43, 4, 8, COLORS.woodDark)
  rect(x + 41, y + 43, 4, 8, COLORS.woodDark)
  rect(x + 24, y + 9, 5, 3, COLORS.red)
  rect(x + 36, y + 8, 5, 3, COLORS.blue)
}

function drawLockers(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 53, 18, 5, [0, 0, 0, 90])
  rect(x + 16, y + 10, 32, 42, COLORS.outline)
  rect(x + 18, y + 12, 28, 38, COLORS.tealDark)
  for (let index = 0; index < 2; index++) {
    rect(x + 19, y + 13 + index * 19, 12, 17, COLORS.teal)
    rect(x + 33, y + 13 + index * 19, 12, 17, COLORS.tealLight)
    rect(x + 28, y + 20 + index * 19, 2, 4, COLORS.gold)
    rect(x + 42, y + 20 + index * 19, 2, 4, COLORS.goldDark)
    rect(x + 22, y + 16 + index * 19, 5, 3, COLORS.navy)
    rect(x + 36, y + 16 + index * 19, 5, 3, COLORS.navy)
  }
}

function drawMedicalCot(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 53, 20, 5, [0, 0, 0, 90])
  rect(x + 12, y + 30, 40, 6, COLORS.slate)
  rect(x + 14, y + 20, 36, 11, COLORS.white)
  rect(x + 17, y + 18, 13, 7, COLORS.cream)
  rect(x + 31, y + 18, 14, 7, COLORS.cream)
  rect(x + 25, y + 20, 8, 3, COLORS.red)
  rect(x + 27, y + 18, 4, 7, COLORS.red)
  line(x + 14, y + 36, x + 8, y + 47, COLORS.slate)
  line(x + 50, y + 36, x + 56, y + 47, COLORS.slate)
  rect(x + 7, y + 47, 4, 3, COLORS.outline)
  rect(x + 53, y + 47, 4, 3, COLORS.outline)
  rect(x + 12, y + 14, 3, 5, COLORS.slateLight)
}

function drawTrainingCones(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 54, 22, 5, [0, 0, 0, 90])
  const cones = [
    { x: x + 16, y: y + 32, size: 13 },
    { x: x + 31, y: y + 27, size: 18 },
    { x: x + 47, y: y + 35, size: 10 },
  ]
  for (const cone of cones) {
    for (let index = 0; index < cone.size; index++) {
      const width = 3 + index
      rect(cone.x - Math.floor(width / 2), cone.y + cone.size - index, width, 1, COLORS.amber)
    }
    rect(cone.x - 2, cone.y + Math.floor(cone.size / 2), 5, 2, COLORS.cream)
    rect(cone.x - Math.floor(cone.size / 3) - 1, cone.y + cone.size, cone.size, 2, COLORS.outline)
  }
  line(x + 10, y + 48, x + 23, y + 44, COLORS.cream)
  line(x + 38, y + 49, x + 53, y + 44, COLORS.cream)
}

function drawDesk(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 53, 20, 5, [0, 0, 0, 90])
  rect(x + 10, y + 25, 44, 7, COLORS.wood)
  rect(x + 12, y + 32, 40, 4, COLORS.woodDark)
  rect(x + 14, y + 36, 5, 13, COLORS.woodDark)
  rect(x + 45, y + 36, 5, 13, COLORS.woodDark)
  rect(x + 22, y + 18, 16, 8, COLORS.paper)
  rect(x + 24, y + 20, 12, 1, COLORS.slate)
  rect(x + 24, y + 22, 8, 1, COLORS.slate)
  rect(x + 39, y + 19, 5, 5, COLORS.teal)
  rect(x + 16, y + 21, 4, 4, COLORS.gold)
}

function drawChair(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 54, 16, 4, [0, 0, 0, 90])
  rect(x + 22, y + 23, 20, 6, COLORS.navy)
  rect(x + 23, y + 15, 18, 9, COLORS.navyLight)
  rect(x + 25, y + 17, 14, 5, COLORS.teal)
  rect(x + 24, y + 29, 4, 17, COLORS.navy)
  rect(x + 36, y + 29, 4, 17, COLORS.navy)
  rect(x + 28, y + 34, 8, 3, COLORS.slate)
  rect(x + 24, y + 46, 16, 3, COLORS.outline)
}

function drawAgentAlive(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 55, 15, 4, [0, 0, 0, 90])
  // Standing figure with a raised arm; the upward chevron is the non-colour cue.
  rect(x + 26, y + 20, 12, 12, COLORS.tealLight)
  rect(x + 28, y + 22, 8, 8, COLORS.navy)
  line(x + 32, y + 31, x + 32, y + 45, COLORS.teal)
  line(x + 32, y + 35, x + 22, y + 30, COLORS.teal)
  line(x + 32, y + 35, x + 42, y + 25, COLORS.teal)
  line(x + 32, y + 45, x + 26, y + 53, COLORS.tealDark)
  line(x + 32, y + 45, x + 38, y + 53, COLORS.tealDark)
  rect(x + 28, y + 9, 8, 2, COLORS.green)
  rect(x + 31, y + 6, 2, 8, COLORS.green)
}

function drawAgentNotRunning(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 55, 15, 4, [0, 0, 0, 90])
  // Seated figure under a pause glyph.
  rect(x + 27, y + 21, 10, 10, COLORS.slateLight)
  rect(x + 29, y + 23, 6, 6, COLORS.navy)
  rect(x + 29, y + 31, 8, 10, COLORS.slate)
  line(x + 31, y + 34, x + 24, y + 39, COLORS.slate)
  line(x + 35, y + 34, x + 42, y + 39, COLORS.slate)
  line(x + 31, y + 41, x + 24, y + 48, COLORS.slate)
  line(x + 36, y + 41, x + 43, y + 48, COLORS.slate)
  rect(x + 27, y + 10, 3, 8, COLORS.ink)
  rect(x + 35, y + 10, 3, 8, COLORS.ink)
}

function drawAgentUnknown(col, row) {
  const { x, y } = cellOrigin(col, row)
  diamond(x + 32, y + 55, 15, 4, [0, 0, 0, 90])
  // A question-mark silhouette instead of a face, so unknown is not colour-only.
  rect(x + 26, y + 16, 12, 10, COLORS.violet)
  rect(x + 28, y + 18, 8, 6, COLORS.navy)
  line(x + 31, y + 18, x + 34, y + 22, COLORS.violet)
  line(x + 34, y + 22, x + 33, y + 27, COLORS.violet)
  line(x + 31, y + 30, x + 31, y + 32, COLORS.violet)
  line(x + 32, y + 31, x + 32, y + 44, COLORS.violet)
  line(x + 32, y + 44, x + 25, y + 53, COLORS.violet)
  line(x + 32, y + 44, x + 39, y + 53, COLORS.violet)
  rect(x + 30, y + 8, 4, 4, COLORS.amber)
}

function drawOrphanOverlay(col, row) {
  const { x, y } = cellOrigin(col, row)
  const cx = x + 32
  const cy = y + 32
  // A broken chain link: an integer ellipse ring with two gaps and a diagonal break.
  // Integer arithmetic keeps the generated pixels identical on every platform.
  const radiusX = 24
  const radiusY = 12
  const thickness = 4
  const outerX = radiusX * radiusX * radiusY * radiusY
  const innerX = (radiusX - thickness) * (radiusX - thickness)
  const innerY = (radiusY - thickness) * (radiusY - thickness)
  const innerLimit = innerX * innerY
  for (let dy = -radiusY; dy <= radiusY; dy++) {
    for (let dx = -radiusX; dx <= radiusX; dx++) {
      const outside = dx * dx * radiusY * radiusY + dy * dy * radiusX * radiusX > outerX
      const inside = dx * dx * innerY + dy * dy * innerX <= innerLimit
      if (outside || inside) continue
      if (dy < -4 && dx > 4) continue
      if (dy > 4 && dx < -4) continue
      setPixel(cx + dx, cy + dy, COLORS.red)
    }
  }
  line(cx - 10, cy + 11, cx + 11, cy - 11, COLORS.red)
  rect(cx - 13, cy + 10, 5, 4, COLORS.amber)
}

function renderAtlas() {
  // Floors first, in the four room cells of row 0.
  drawFloor(0, 0, COLORS.navyLight, COLORS.navy, COLORS.gold, 'board')
  drawFloor(1, 0, COLORS.teal, COLORS.tealDark, COLORS.tealLight, 'lockers')
  drawFloor(2, 0, COLORS.cream, COLORS.slate, COLORS.maroonLight, 'cross')
  drawFloor(3, 0, COLORS.maroon, COLORS.maroonDark, COLORS.gold, 'cones')

  // One distinctive prop per room, then shared furniture.
  drawTaskBoard(0, 1)
  drawLockers(1, 1)
  drawMedicalCot(2, 1)
  drawTrainingCones(3, 1)
  drawDesk(4, 1)
  drawChair(5, 1)

  // Agent states and the independent orphan overlay.
  drawAgentAlive(0, 2)
  drawAgentNotRunning(1, 2)
  drawAgentUnknown(2, 2)
  drawOrphanOverlay(3, 2)

  // Scanlines are filter type 0, the simplest and most portable PNG encoding.
  const stride = SIZE * 4
  const raw = Buffer.alloc((stride + 1) * SIZE)
  for (let y = 0; y < SIZE; y++) {
    raw[y * (stride + 1)] = 0
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(SIZE, 0)
  ihdr.writeUInt32BE(SIZE, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // truecolour with alpha
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  return {
    png: Buffer.concat([
      SIGNATURE,
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw, { level: 9 })),
      chunk('IEND', Buffer.alloc(0)),
    ]),
    ihdr,
    raw,
    // The generator emits no ancillary chunks; keep the list explicit so the check can
    // reject a committed file that grew metadata the source script does not produce.
    ancillary: [],
  }
}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body) >>> 0, 0)
  return Buffer.concat([length, body, checksum])
}

/** Parse a PNG's chunks, verifying every CRC, so the check can decode its IDAT data. */
function decodePng(bytes) {
  if (bytes.length < SIGNATURE.length || !bytes.subarray(0, SIGNATURE.length).equals(SIGNATURE)) {
    throw new Error('missing the PNG signature')
  }

  const idat = []
  const ancillary = []
  let ihdr = null
  let sawIend = false
  let offset = SIGNATURE.length
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw new Error('has a truncated chunk header')
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const chunkEnd = dataEnd + 4
    if (chunkEnd > bytes.length) throw new Error(`has a truncated ${type} chunk`)
    if (bytes.readUInt32BE(dataEnd) !== crc32(bytes.subarray(offset + 4, dataEnd)) >>> 0) {
      throw new Error(`has a bad CRC in its ${type} chunk`)
    }
    if (sawIend) throw new Error(`has a ${type} chunk after IEND`)

    const data = bytes.subarray(dataStart, dataEnd)
    if (type === 'IHDR') {
      if (ihdr !== null) throw new Error('has more than one IHDR chunk')
      if (length !== 13) throw new Error('has a malformed IHDR chunk')
      ihdr = Buffer.from(data)
    } else if (type === 'IDAT') {
      if (ihdr === null) throw new Error('has IDAT data before IHDR')
      idat.push(Buffer.from(data))
    } else if (type === 'IEND') {
      if (length !== 0) throw new Error('has a malformed IEND chunk')
      sawIend = true
    } else {
      ancillary.push(type)
    }
    offset = chunkEnd
  }

  if (ihdr === null) throw new Error('is missing its IHDR chunk')
  if (idat.length === 0) throw new Error('is missing its IDAT chunk')
  if (!sawIend) throw new Error('is missing its IEND chunk')
  return { ihdr, idat: Buffer.concat(idat), ancillary }
}

/** The PNG Paeth predictor for filter type 4. */
function paethPredictor(left, above, upperLeft) {
  const estimate = left + above - upperLeft
  const distanceLeft = Math.abs(estimate - left)
  const distanceAbove = Math.abs(estimate - above)
  const distanceUpperLeft = Math.abs(estimate - upperLeft)
  if (distanceLeft <= distanceAbove && distanceLeft <= distanceUpperLeft) return left
  if (distanceAbove <= distanceUpperLeft) return above
  return upperLeft
}

/**
 * Undo the per-row PNG filters (types 0 through 4) so two encodings can be compared by
 * pixel bytes rather than by the chosen filter or deflate stream. Interlaced images are
 * rejected because their scanline layout is not a simple sequence of filtered rows.
 */
function unfilterScanlines(filtered, ihdr) {
  if (ihdr[12] !== 0) throw new Error('is interlaced; --check only supports non-interlaced PNGs')

  const width = ihdr.readUInt32BE(0)
  const height = ihdr.readUInt32BE(4)
  const bitDepth = ihdr[8]
  const colorType = ihdr[9]
  const channelsByColorType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
  const channels = channelsByColorType[colorType]
  if (channels === undefined) throw new Error(`has unsupported colour type ${colorType}`)

  const bitsPerPixel = bitDepth * channels
  const bytesPerPixel = Math.max(1, Math.ceil(bitsPerPixel / 8))
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8)
  const expectedLength = (rowBytes + 1) * height
  if (filtered.length !== expectedLength) {
    throw new Error(`has ${filtered.length} bytes of IDAT data; expected ${expectedLength}`)
  }

  const pixels = Buffer.alloc(rowBytes * height)
  let source = 0
  let destination = 0
  let previous = Buffer.alloc(rowBytes)
  for (let y = 0; y < height; y++) {
    const filter = filtered[source]
    source += 1
    const row = filtered.subarray(source, source + rowBytes)
    source += rowBytes
    const current = pixels.subarray(destination, destination + rowBytes)

    for (let index = 0; index < rowBytes; index++) {
      const left = index >= bytesPerPixel ? current[index - bytesPerPixel] : 0
      const above = previous[index]
      const upperLeft = index >= bytesPerPixel ? previous[index - bytesPerPixel] : 0
      let predictor
      if (filter === 0) predictor = 0
      else if (filter === 1) predictor = left
      else if (filter === 2) predictor = above
      else if (filter === 3) predictor = Math.floor((left + above) / 2)
      else if (filter === 4) predictor = paethPredictor(left, above, upperLeft)
      else throw new Error(`uses unknown scanline filter type ${filter}`)

      current[index] = (row[index] + predictor) & 0xff
    }

    previous = current
    destination += rowBytes
  }
  return pixels
}

function decodedAtlasMismatch(current, generated) {
  let decoded
  try {
    decoded = decodePng(current)
  } catch (error) {
    return `cannot be decoded: ${error instanceof Error ? error.message : String(error)}`
  }
  if (decoded.ihdr[12] !== 0) return 'is interlaced; --check only supports non-interlaced PNGs'
  if (!decoded.ihdr.equals(generated.ihdr)) return 'has different IHDR fields'
  if (
    decoded.ancillary.length !== generated.ancillary.length ||
    decoded.ancillary.some((type, index) => type !== generated.ancillary[index])
  ) {
    return 'has a different ancillary chunk list'
  }

  let filtered
  try {
    filtered = inflateSync(decoded.idat)
  } catch (error) {
    return `has IDAT data that cannot be inflated: ${error instanceof Error ? error.message : String(error)}`
  }

  let actualPixels
  let expectedPixels
  try {
    actualPixels = unfilterScanlines(filtered, decoded.ihdr)
    expectedPixels = unfilterScanlines(generated.raw, generated.ihdr)
  } catch (error) {
    return `has IDAT data that cannot be decoded: ${error instanceof Error ? error.message : String(error)}`
  }
  if (!actualPixels.equals(expectedPixels)) return 'has different pixels'
  return null
}

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const outputArgument = args.find((argument) => !argument.startsWith('--'))
const output = outputArgument === undefined ? committedAtlas : resolve(outputArgument)
const generated = renderAtlas()

if (checkOnly) {
  let current
  try {
    current = readFileSync(output)
  } catch {
    console.error(`Default Office atlas is missing: ${output}`)
    process.exit(1)
  }
  const mismatch = decodedAtlasMismatch(current, generated)
  if (mismatch !== null) {
    console.error(`The committed Office atlas no longer matches its source script (${mismatch}): ${output}`)
    console.error('Run `node scripts/generate-office-atlas.mjs` and commit the result.')
    process.exit(1)
  }
  console.log(`Default Office atlas is up to date (${current.length} bytes; decoded image matches).`)
} else {
  writeFileSync(output, generated.png)
  console.log(`Generated ${output} (${generated.png.length} bytes).`)
}
