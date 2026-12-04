/**
 * The Office view model and the browser client.
 *
 * The facts are built by plain functions so Node tests can exercise them without a browser
 * or a DOM library. The same function sources are serialized into `/app.js` with
 * `Function.prototype.toString`, so the tested view model is the one the page runs. The DOM
 * glue below only creates elements and sets `textContent`; it never inserts HTML and never
 * depends on colour, hover or animation to carry a fact.
 */

import type { OfficeSnapshot, OfficeSnapshotSlot } from './office-snapshot.ts'
import { OFFICE_SLOT_NAMES } from './office-snapshot.ts'
import type { OfficeThemeLabelKey } from './theme.ts'

export type OfficeRoomKey = OfficeThemeLabelKey

/** Canonical room order: Presidency is the visual home and comes first everywhere. */
export const OFFICE_ROOM_KEYS: readonly OfficeRoomKey[] = ['presidency', 'dressingRoom', 'medical', 'youthAcademy']

/** Canonical room names. Theme labels never replace these in the semantic list. */
export const OFFICE_ROOM_LABELS: Readonly<Record<OfficeRoomKey, string>> = Object.freeze({
  presidency: 'Presidency',
  dressingRoom: 'Dressing room',
  medical: 'Medical department',
  youthAcademy: 'Youth academy',
})

/**
 * The shared office floor footprint. It is one isometric plane, not four room cells:
 * Presidency is the central/rear spine, the Dressing room is the west wing, Medical is
 * the east wing, and the Youth academy is the front. Cells outside every zone are
 * omitted, so the footprint is intentionally irregular and still connected.
 */
export const OFFICE_FLOOR_COLUMNS = 14
export const OFFICE_FLOOR_ROWS = 10

/** The CSS-only display scale. The atlas itself stays at its native 64px cell size. */
export const OFFICE_DISPLAY_SCALE = 1.25
export const OFFICE_FLOOR_GUTTER = 16
/** The small page inset so the base floor fits a 1280px-wide window at 100%. */
export const OFFICE_PAGE_GUTTER = 8
export const OFFICE_MIN_FLOOR_WIDTH = 1150

/**
 * Compact label panel constants. The rendered pill and the reserved collision box are both
 * computed from these values, so the model cannot be smaller or larger than the visible box.
 * The bounded width wraps normal theme labels over up to two 17px lines; labels longer than
 * the normal threshold use the smaller compact class, which fits all 40 valid code points in
 * three lines inside the same reserved box.
 */
const OFFICE_LABEL_LINES = 2
const OFFICE_LABEL_LINE_HEIGHT = 20
const OFFICE_LABEL_PADDING_X = 12
const OFFICE_LABEL_PADDING_Y = 6
const OFFICE_LABEL_BORDER_WIDTH = 1
const OFFICE_LABEL_BORDER_LEFT_WIDTH = 4
const OFFICE_LABEL_HEIGHT =
  OFFICE_LABEL_LINES * OFFICE_LABEL_LINE_HEIGHT + OFFICE_LABEL_PADDING_Y * 2 + OFFICE_LABEL_BORDER_WIDTH * 2

/**
 * Labels up to this many code points use the normal 17px size. Longer labels use the
 * compact class; at 11px even a 40-code-point wide CJK label fits in three lines inside the
 * narrowest label box.
 */
export const OFFICE_LABEL_NORMAL_CODE_POINTS = 20
const OFFICE_LABEL_COMPACT_LINES = 3
const OFFICE_LABEL_COMPACT_FONT_SIZE = 11
const OFFICE_LABEL_COMPACT_LINE_HEIGHT = 13

/** The CSP-safe size class for a floor label, chosen from its Unicode code-point count. */
export function officeZoneLabelSizeClass(text: string): string {
  return Array.from(text).length > OFFICE_LABEL_NORMAL_CODE_POINTS ? 'office-zone-label-compact' : ''
}

/**
 * Shared isometric geometry constants, in displayed CSS pixels.
 *
 * The atlas cell is 64x64 and a floor diamond is 64x32. The 1.25x display scale makes a
 * tile 80x40 and a sprite cell 80x80 without changing the PNG. Labels reserve the exact
 * compact pill that CSS draws so a theme label can wrap without covering a sprite.
 */
export const OFFICE_GEOMETRY = Object.freeze({
  scale: OFFICE_DISPLAY_SCALE,
  baseTileWidth: 64,
  baseTileHeight: 32,
  baseSpriteSize: 64,
  tileWidth: 80,
  tileHeight: 40,
  spriteSize: 80,
  rowStep: 20,
  stagger: 40,
  gutter: OFFICE_FLOOR_GUTTER,
  pageGutter: OFFICE_PAGE_GUTTER,
  minFloorWidth: OFFICE_MIN_FLOOR_WIDTH,
  labelHeight: OFFICE_LABEL_HEIGHT,
  labelFontSize: 17,
  labelLineHeight: OFFICE_LABEL_LINE_HEIGHT,
  labelLines: OFFICE_LABEL_LINES,
  labelCompactFontSize: OFFICE_LABEL_COMPACT_FONT_SIZE,
  labelCompactLineHeight: OFFICE_LABEL_COMPACT_LINE_HEIGHT,
  labelCompactLines: OFFICE_LABEL_COMPACT_LINES,
  labelPaddingX: OFFICE_LABEL_PADDING_X,
  labelPaddingY: OFFICE_LABEL_PADDING_Y,
  labelBorderWidth: OFFICE_LABEL_BORDER_WIDTH,
  labelBorderLeftWidth: OFFICE_LABEL_BORDER_LEFT_WIDTH,
  labelWidths: {
    presidency: 240,
    dressingRoom: 208,
    medical: 208,
    youthAcademy: 240,
  } satisfies Record<OfficeRoomKey, number>,
})

export interface OfficeZoneBounds {
  readonly rowStart: number
  readonly rowEnd: number
  readonly colStart: number
  readonly colEnd: number
}

/** The non-overlapping base rectangles that make up the one connected floor. */
export const OFFICE_ZONE_BOUNDS = Object.freeze({
  presidency: { rowStart: 0, rowEnd: 6, colStart: 4, colEnd: 9 },
  dressingRoom: { rowStart: 3, rowEnd: 9, colStart: 0, colEnd: 3 },
  medical: { rowStart: 3, rowEnd: 9, colStart: 10, colEnd: 13 },
  youthAcademy: { rowStart: 7, rowEnd: 9, colStart: 4, colEnd: 9 },
}) satisfies Record<OfficeRoomKey, OfficeZoneBounds>

/** The floor sprite each zone uses; the first four floor slots in `OFFICE_ATLAS_SLOTS`. */
export const OFFICE_ROOM_FLOOR_SLOTS = {
  presidency: 'floorPresidency',
  dressingRoom: 'floorDressingRoom',
  medical: 'floorMedical',
  youthAcademy: 'floorYouthAcademy',
} as const satisfies Record<OfficeRoomKey, string>

/**
 * Exactly one shared desk and chair, standing in the Presidency hub; every other zone
 * keeps only its own distinctive prop.
 */
export const OFFICE_ZONE_PROP_SLOTS = {
  presidency: ['presidencyTaskBoard', 'sharedDesk', 'sharedChair'],
  dressingRoom: ['dressingRoomLockers'],
  medical: ['medicalCot'],
  youthAcademy: ['youthAcademyCones'],
} as const satisfies Record<OfficeRoomKey, readonly string[]>

/** Kept as the room-keyed name for callers that still read the prop table. */
export const OFFICE_ROOM_PROP_SLOTS = OFFICE_ZONE_PROP_SLOTS

export interface OfficePropPlacement {
  readonly room: OfficeRoomKey
  readonly row: number
  readonly col: number
}

/** One fixed floor cell for each prop on the shared plane. */
export const OFFICE_PROP_PLACEMENTS: Readonly<Record<string, OfficePropPlacement>> = Object.freeze({
  presidencyTaskBoard: { room: 'presidency', row: 1, col: 5 },
  // The shared desk and chair form one furniture group: the chair sits one isometric step
  // in front of and to the right of the desk. Both stay inside Presidency and clear of the
  // task board and every label; only this pair may overlap as a composed group.
  sharedDesk: { room: 'presidency', row: 1, col: 7 },
  sharedChair: { room: 'presidency', row: 2, col: 8 },
  dressingRoomLockers: { room: 'dressingRoom', row: 4, col: 1 },
  medicalCot: { room: 'medical', row: 4, col: 11 },
  youthAcademyCones: { room: 'youthAcademy', row: 9, col: 4 },
})

/**
 * The cell where a zone's always-visible floor label sits. These mirror the anchors that
 * `officeFloorGeometry` chooses: away from the Presidency board and Academy cones, with the
 * Academy on its front strip. The panel is clamped inside the zone, then sprites keep clear.
 * Each anchor also keeps the panel off the neighbouring zones' staggered tiles.
 */
export const OFFICE_ZONE_LABEL_CELLS = Object.freeze({
  presidency: { row: 4, col: 6 },
  dressingRoom: { row: 7, col: 0 },
  medical: { row: 7, col: 13 },
  youthAcademy: { row: 9, col: 6 },
}) satisfies Record<OfficeRoomKey, { row: number; col: number }>

export const OFFICE_HOSTED_CI_LABEL = 'Hosted CI not checked'

export const OFFICE_FALLBACK_NOTICE =
  'The office image could not be loaded, so the map is hidden and the room labels are the canonical ones. Every fact is still available in the text list below.'

export type OfficeLiveness = 'alive' | 'not-running' | 'unknown'

export type OfficeImageStatus = 'pending' | 'loaded' | 'failed'

export interface OfficeImageState {
  status: OfficeImageStatus
  /** True only after a successful load and decode. */
  sceneVisible: boolean
  /** Theme labels apply only to the visual rooms, and only after a successful decode. */
  labelsApplied: boolean
  fallbackNotice: string | null
}

export interface OfficePresentation {
  themeId?: string | null
  name?: string | null
  labels?: Partial<Record<OfficeRoomKey, string>>
  notices?: readonly string[]
}

export interface OfficeViewItem {
  kind: 'slot' | 'recommendation' | 'status' | 'claim' | 'medical' | 'youth'
  title: string
  lines: string[]
  status: string
  /** Sprite slot names from OFFICE_ATLAS_SLOTS; decorative only. */
  sprites: string[]
  slot: string | null
  liveness: OfficeLiveness | null
  orphaned: boolean
  degraded: boolean
  planState: 'recommendations' | 'complete-empty' | 'partial-empty' | 'partial' | 'unavailable' | null
}

export interface OfficeRoomView {
  key: OfficeRoomKey
  /** Canonical room name, always used by the semantic list. */
  label: string
  /** Visual heading: canonical until a theme image has decoded successfully. */
  visualLabel: string
  items: OfficeViewItem[]
  emptyText: string | null
}

export interface OfficeListEntry {
  room: OfficeRoomKey
  /** Canonical room name, never a theme label. */
  roomLabel: string
  kind: OfficeViewItem['kind']
  title: string
  lines: string[]
  text: string
}

export interface OfficeViewModel {
  snapshotAt: string
  themeId: string | null
  themeName: string | null
  notices: string[]
  hostedCi: string
  rooms: OfficeRoomView[]
  list: OfficeListEntry[]
}

export interface OfficeClaimView {
  slot: string
  claim: Record<string, unknown>
}

export interface OfficeRoomAssignment {
  presidency: OfficeSnapshotSlot[]
  dressingRoom: OfficeClaimView[]
  medical: OfficeSnapshotSlot[]
  youthAcademy: OfficeSnapshotSlot[]
}

function officeRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function officeArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function officeText(value: unknown): string {
  return value === undefined || value === null ? '' : String(value)
}

function officeReason(value: unknown): string {
  const record = officeRecord(value)
  if (record !== null && typeof record.reason === 'string') return record.reason
  return officeText(value)
}

/** Alive, confirmed absent, or unknown. A probe failure is never reported as "not running". */
export function officeLiveness(agentAlive: unknown): OfficeLiveness {
  if (agentAlive === true) return 'alive'
  if (agentAlive === false) return 'not-running'
  return 'unknown'
}

export function officeLivenessText(liveness: OfficeLiveness): string {
  if (liveness === 'alive') return 'alive'
  if (liveness === 'not-running') return 'not running'
  return 'liveness unknown'
}

export function officeLivenessSprite(liveness: OfficeLiveness): string {
  if (liveness === 'alive') return 'agentAlive'
  if (liveness === 'not-running') return 'agentNotRunning'
  return 'agentUnknown'
}

export function officeKebab(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
}

export function officeSpriteClass(slotName: string): string {
  return `sprite-${officeKebab(slotName)}`
}

/** The generated crop for a zone's 64 by 32 floor-diamond tile. */
export function officeTileClass(room: OfficeRoomKey): string {
  return `office-tile-${officeKebab(OFFICE_ROOM_FLOOR_SLOTS[room])}`
}

/** The generated isometric placement for one fixed prop in one zone. */
export function officePropClass(room: OfficeRoomKey, slotName: string): string {
  return `office-prop-${officeKebab(room)}-${officeKebab(slotName)}`
}

export interface OfficeCell {
  readonly row: number
  readonly col: number
}

/** The base zone that owns one floor cell, or null where the irregular footprint is omitted. */
export function officeZoneOfTile(row: number, col: number): OfficeRoomKey | null {
  for (const key of OFFICE_ROOM_KEYS) {
    const bounds = OFFICE_ZONE_BOUNDS[key]
    if (row >= bounds.rowStart && row <= bounds.rowEnd && col >= bounds.colStart && col <= bounds.colEnd) {
      return key
    }
  }
  return null
}

export function officeZoneWidth(zone: OfficeRoomKey): number {
  const bounds = OFFICE_ZONE_BOUNDS[zone]
  return bounds.colEnd - bounds.colStart + 1
}

/** Cells occupied by a zone's fixed props, so agent sprites never stand on the furniture. */
export function officeZoneReservedCells(zone: OfficeRoomKey): string[] {
  const reserved: string[] = []
  for (const prop of OFFICE_ZONE_PROP_SLOTS[zone]) {
    const placement = OFFICE_PROP_PLACEMENTS[prop]
    if (placement !== undefined) reserved.push(`${String(placement.row)}:${String(placement.col)}`)
  }
  return reserved
}

/** Every base cell in a zone that is not reserved for furniture, in reading order. */
export function officeZoneBaseCells(zone: OfficeRoomKey): OfficeCell[] {
  const bounds = OFFICE_ZONE_BOUNDS[zone]
  const reserved = officeZoneReservedCells(zone)
  const cells: OfficeCell[] = []
  for (let row = bounds.rowStart; row <= bounds.rowEnd; row += 1) {
    for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) {
      if (!reserved.includes(`${String(row)}:${String(col)}`)) cells.push({ row, col })
    }
  }
  return cells
}

export function officeZoneCapacity(zone: OfficeRoomKey): number {
  return officeZoneBaseCells(zone).length
}

/**
 * The Presidency spine grows toward the rear (above the base footprint); the wings and
 * the front academy grow toward the viewer. This keeps the shared columns from overlapping
 * when more than one zone is crowded.
 */
export function officeZoneGrowsRear(zone: OfficeRoomKey): boolean {
  return zone === 'presidency'
}

export function officeExtraRow(zone: OfficeRoomKey, extraIndex: number): number {
  return officeZoneGrowsRear(zone) ? -1 - extraIndex : OFFICE_FLOOR_ROWS + extraIndex
}

/**
 * Extra floor rows a zone needs so every item in it gets a cell. Extra rows are appended
 * beyond that zone's own area; no other zone's base cells move.
 */
export function officeExtraRowsNeeded(zone: OfficeRoomKey, itemCount: number): number {
  const count = Math.max(0, Math.floor(itemCount))
  const capacity = officeZoneCapacity(zone)
  if (count <= capacity) return 0
  return Math.ceil((count - capacity) / officeZoneWidth(zone))
}

/** Every cell a zone uses for a number of items: base cells first, then extra rows. */
export function officeZonePlacements(zone: OfficeRoomKey, itemCount: number): OfficeCell[] {
  const count = Math.max(0, Math.floor(itemCount))
  const cells = officeZoneBaseCells(zone).slice(0, count)
  if (cells.length >= count) return cells
  const bounds = OFFICE_ZONE_BOUNDS[zone]
  let extraIndex = 0
  while (cells.length < count) {
    const row = officeExtraRow(zone, extraIndex)
    for (let col = bounds.colStart; col <= bounds.colEnd && cells.length < count; col += 1) {
      cells.push({ row, col })
    }
    extraIndex += 1
  }
  return cells
}

export interface OfficeFloorRowRange {
  readonly firstRow: number
  readonly lastRow: number
}

/** The logical row range to render: rear extra rows first, then the base and front rows. */
export function officeFloorRowRange(counts: Partial<Record<OfficeRoomKey, number>>): OfficeFloorRowRange {
  let rear = 0
  let front = 0
  for (const key of OFFICE_ROOM_KEYS) {
    const extra = officeExtraRowsNeeded(key, counts[key] ?? 0)
    if (officeZoneGrowsRear(key)) rear = Math.max(rear, extra)
    else front = Math.max(front, extra)
  }
  return { firstRow: -rear, lastRow: OFFICE_FLOOR_ROWS - 1 + front }
}

/** The total number of logical rows the one floor renderer must emit. */
export function officeFloorRowsNeeded(counts: Partial<Record<OfficeRoomKey, number>>): number {
  const range = officeFloorRowRange(counts)
  return range.lastRow - range.firstRow + 1
}

/**
 * Which zones have tiles on a logical row. Base rows follow the shared footprint; rows
 * beyond it are the extra rows each crowded zone appended for itself.
 */
export function officeZonesOnRow(row: number, extraRows: Partial<Record<OfficeRoomKey, number>>): OfficeRoomKey[] {
  const zones: OfficeRoomKey[] = []
  if (row < 0) {
    const extraIndex = -1 - row
    for (const key of OFFICE_ROOM_KEYS) {
      if (officeZoneGrowsRear(key) && (extraRows[key] ?? 0) > extraIndex) zones.push(key)
    }
    return zones
  }
  if (row < OFFICE_FLOOR_ROWS) {
    for (const key of OFFICE_ROOM_KEYS) {
      const bounds = OFFICE_ZONE_BOUNDS[key]
      if (row >= bounds.rowStart && row <= bounds.rowEnd) zones.push(key)
    }
    return zones
  }
  const extraIndex = row - OFFICE_FLOOR_ROWS
  for (const key of OFFICE_ROOM_KEYS) {
    if (!officeZoneGrowsRear(key) && (extraRows[key] ?? 0) > extraIndex) zones.push(key)
  }
  return zones
}

export interface OfficeGeometryBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface OfficeGeometryTile extends OfficeGeometryBox {
  readonly room: OfficeRoomKey
  readonly row: number
  readonly col: number
}

export interface OfficeGeometryProp extends OfficeGeometryBox {
  readonly room: OfficeRoomKey
  readonly slot: string
  readonly anchor: OfficeCell
}

export interface OfficeGeometryAgent extends OfficeGeometryBox {
  readonly room: OfficeRoomKey
  readonly index: number
  readonly cell: OfficeCell
}

export interface OfficeGeometryLabel extends OfficeGeometryBox {
  readonly room: OfficeRoomKey
  readonly anchor: OfficeCell
}

export interface OfficeFloorGeometry {
  readonly counts: Record<OfficeRoomKey, number>
  readonly firstRow: number
  readonly lastRow: number
  readonly rows: number
  readonly extraRows: Record<OfficeRoomKey, number>
  readonly tiles: OfficeGeometryTile[]
  readonly props: OfficeGeometryProp[]
  readonly agents: OfficeGeometryAgent[]
  readonly labels: OfficeGeometryLabel[]
  readonly bounds: OfficeGeometryBox
  readonly width: number
  readonly height: number
}

export interface OfficeFloorScrollPosition {
  readonly left: number
  readonly top: number
}

export interface OfficeFloorViewportScroll {
  readonly scrollLeft: number
  readonly scrollTop: number
  readonly clientWidth: number
  readonly clientHeight: number
}

/**
 * The scrollTop/scrollLeft that bring one floor box into the local viewport. The offsets
 * mirror the generated stylesheet (plane padding and first rendered row) and are applied
 * only to `.office-floor-viewport`, so focusing a card never scrolls the page.
 */
export function officeFloorScrollOffset(
  target: OfficeGeometryBox,
  firstRow: number,
  viewport: OfficeFloorViewportScroll,
): OfficeFloorScrollPosition {
  const geometry = OFFICE_GEOMETRY
  const margin = geometry.gutter / 2
  const padTop = geometry.gutter + geometry.spriteSize / 2
  const left = geometry.gutter + target.x
  const right = left + target.width
  const top = padTop - firstRow * geometry.rowStep + target.y
  const bottom = top + target.height
  let nextLeft = viewport.scrollLeft
  let nextTop = viewport.scrollTop
  if (viewport.clientWidth > 0) {
    if (left - margin < nextLeft) nextLeft = left - margin
    else if (right + margin > nextLeft + viewport.clientWidth) nextLeft = right + margin - viewport.clientWidth
  }
  if (viewport.clientHeight > 0) {
    if (top - margin < nextTop) nextTop = top - margin
    else if (bottom + margin > nextTop + viewport.clientHeight) nextTop = bottom + margin - viewport.clientHeight
  }
  return { left: Math.max(0, nextLeft), top: Math.max(0, nextTop) }
}

/**
 * One pure projection for the whole floor.
 *
 * Every tile, prop, agent and label box is computed here, then the scene renderer and the
 * generated stylesheet read the same result. Agent placement is collision-based: a cell is
 * accepted only when its 80x80 sprite box intersects no prop, label or earlier agent.
 * Crowded zones extend their own rows until every sprite has a safe cell. The returned
 * floor bounds include a safety gutter and normalize negative rear/top coordinates.
 */
export function officeFloorGeometry(counts: Partial<Record<OfficeRoomKey, number>> = {}): OfficeFloorGeometry {
  const geometry = OFFICE_GEOMETRY
  const tileLeft = (row: number, col: number): number =>
    col * geometry.tileWidth + (Math.abs(row % 2) === 1 ? geometry.stagger : 0)
  const tileTop = (row: number): number => row * geometry.rowStep
  const tileBox = (row: number, col: number): OfficeGeometryBox => ({
    x: tileLeft(row, col),
    y: tileTop(row),
    width: geometry.tileWidth,
    height: geometry.tileHeight,
  })
  const spriteBox = (row: number, col: number): OfficeGeometryBox => ({
    x: tileLeft(row, col),
    y: tileTop(row) - geometry.spriteSize / 2,
    width: geometry.spriteSize,
    height: geometry.spriteSize,
  })
  const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max)
  // The full rendered extent of a zone's own tiles, including the odd-row stagger.
  const zoneBox = (room: OfficeRoomKey): OfficeGeometryBox => {
    const bounds = OFFICE_ZONE_BOUNDS[room]
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    for (let row = bounds.rowStart; row <= bounds.rowEnd; row += 1) {
      for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) {
        const x = tileLeft(row, col)
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x + geometry.tileWidth)
      }
    }
    const y = tileTop(bounds.rowStart)
    return {
      x: minX,
      y,
      width: maxX - minX,
      height: tileTop(bounds.rowEnd) + geometry.tileHeight - y,
    }
  }
  // Labels are centred on their anchor tile but clamped inside their own zone's tile
  // extent, so every reserved/render box is wholly inside its zone and inside the plane.
  const labelBox = (room: OfficeRoomKey, row: number, col: number): OfficeGeometryBox => {
    const width = geometry.labelWidths[room]
    const height = geometry.labelHeight
    const zone = zoneBox(room)
    const centerX = tileLeft(row, col) + geometry.tileWidth / 2
    const centerY = tileTop(row) + geometry.tileHeight / 2
    return {
      x: clamp(centerX - width / 2, zone.x, zone.x + zone.width - width),
      y: clamp(centerY - height / 2, zone.y, zone.y + zone.height - height),
      width,
      height,
    }
  }
  const intersects = (left: OfficeGeometryBox, right: OfficeGeometryBox): boolean =>
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  // The same isometric diamond hit test the browser check samples: a point is on a tile
  // when |dx| / halfWidth + |dy| / halfHeight <= 1. A label box may touch its own zone's
  // diamonds and empty floor-edge space, but never another zone's diamonds.
  const boxOverlapsTileDiamond = (box: OfficeGeometryBox, tile: OfficeGeometryBox): boolean => {
    const centerX = tile.x + tile.width / 2
    const centerY = tile.y + tile.height / 2
    const dx = Math.max(box.x - centerX, 0, centerX - (box.x + box.width))
    const dy = Math.max(box.y - centerY, 0, centerY - (box.y + box.height))
    return dx / (tile.width / 2) + dy / (tile.height / 2) <= 1
  }
  const labelCoversForeignTile = (room: OfficeRoomKey, box: OfficeGeometryBox): boolean => {
    for (const other of OFFICE_ROOM_KEYS) {
      if (other === room) continue
      const bounds = OFFICE_ZONE_BOUNDS[other]
      const firstRow = Math.max(bounds.rowStart, 0)
      const lastRow = Math.min(bounds.rowEnd, OFFICE_FLOOR_ROWS - 1)
      for (let row = firstRow; row <= lastRow; row += 1) {
        for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) {
          if (boxOverlapsTileDiamond(box, tileBox(row, col))) return true
        }
      }
    }
    return false
  }

  const safeCount = (room: OfficeRoomKey): number => {
    const value = counts[room] ?? 0
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
  }

  const props: OfficeGeometryProp[] = []
  const occupied: OfficeGeometryBox[] = []
  for (const room of OFFICE_ROOM_KEYS) {
    for (const slot of OFFICE_ZONE_PROP_SLOTS[room]) {
      const placement = OFFICE_PROP_PLACEMENTS[slot]
      if (placement === undefined) continue
      const anchor = { row: placement.row, col: placement.col }
      const box = spriteBox(anchor.row, anchor.col)
      props.push({ room, slot, anchor, ...box })
      occupied.push(box)
    }
  }

  // Labels are placed first. Their anchor is always a tile inside their own fixed R1
  // range; the Academy scans from its front strip and the other rooms scan from the rear.
  // Labels avoid every prop, every earlier label and every other zone's floor diamonds, so
  // the scene never draws a panel over furniture or a neighbouring zone. Sprites are
  // placed around the reserved panel afterwards.
  const labels: OfficeGeometryLabel[] = []
  for (const room of OFFICE_ROOM_KEYS) {
    const bounds = OFFICE_ZONE_BOUNDS[room]
    const rows: number[] = []
    if (room === 'youthAcademy') {
      for (let row = bounds.rowEnd; row >= bounds.rowStart; row -= 1) rows.push(row)
    } else {
      for (let row = bounds.rowStart; row <= bounds.rowEnd; row += 1) rows.push(row)
    }
    const cols: number[] = []
    if (room === 'medical') {
      // Medical hugs the east edge so its panel never runs past the plane on the right.
      for (let col = bounds.colEnd; col >= bounds.colStart; col -= 1) cols.push(col)
    } else {
      for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) cols.push(col)
    }
    let chosen: { row: number; col: number; box: OfficeGeometryBox } | null = null
    for (const row of rows) {
      for (const col of cols) {
        const box = labelBox(room, row, col)
        // Keep the plane origin non-negative so the generated left padding is the gutter.
        if (box.x < 0) continue
        if (labelCoversForeignTile(room, box)) continue
        if (occupied.some((candidate) => intersects(box, candidate))) continue
        chosen = { row, col, box }
        break
      }
      if (chosen !== null) break
    }
    const anchor = chosen === null ? { row: bounds.rowStart, col: bounds.colStart } : chosen
    const box = chosen === null ? labelBox(room, anchor.row, anchor.col) : chosen.box
    labels.push({ room, anchor: { row: anchor.row, col: anchor.col }, ...box })
    occupied.push(box)
  }

  const agents: OfficeGeometryAgent[] = []
  const extraRows: Record<OfficeRoomKey, number> = {
    presidency: 0,
    dressingRoom: 0,
    medical: 0,
    youthAcademy: 0,
  }
  for (const room of OFFICE_ROOM_KEYS) {
    const total = safeCount(room)
    const bounds = OFFICE_ZONE_BOUNDS[room]
    let placed = 0
    const tryPlace = (row: number, col: number): boolean => {
      if (placed >= total) return false
      const box = spriteBox(row, col)
      if (occupied.some((candidate) => intersects(box, candidate))) return false
      occupied.push(box)
      agents.push({ room, index: placed, cell: { row, col }, ...box })
      placed += 1
      return true
    }
    for (let row = bounds.rowStart; row <= bounds.rowEnd && placed < total; row += 1) {
      for (let col = bounds.colStart; col <= bounds.colEnd && placed < total; col += 1) tryPlace(row, col)
    }
    let extraIndex = 0
    // No fixed cutoff: keep appending rows until every sprite in this zone has a safe cell.
    // Each new row is farther from every existing box, so this always terminates.
    while (placed < total) {
      const row = officeExtraRow(room, extraIndex)
      for (let col = bounds.colStart; col <= bounds.colEnd && placed < total; col += 1) tryPlace(row, col)
      extraRows[room] = extraIndex + 1
      extraIndex += 1
    }
  }

  let firstRow = 0
  let lastRow = OFFICE_FLOOR_ROWS - 1
  for (const room of OFFICE_ROOM_KEYS) {
    if (officeZoneGrowsRear(room)) firstRow = Math.min(firstRow, -extraRows[room])
    else lastRow = Math.max(lastRow, OFFICE_FLOOR_ROWS - 1 + extraRows[room])
  }

  const tiles: OfficeGeometryTile[] = []
  for (let row = firstRow; row <= lastRow; row += 1) {
    for (const room of officeZonesOnRow(row, extraRows)) {
      const bounds = OFFICE_ZONE_BOUNDS[room]
      for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) {
        tiles.push({ room, row, col, ...tileBox(row, col) })
      }
    }
  }

  const boxes: OfficeGeometryBox[] = [...tiles, ...props, ...agents, ...labels]
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const box of boxes) {
    minX = Math.min(minX, box.x)
    minY = Math.min(minY, box.y)
    maxX = Math.max(maxX, box.x + box.width)
    maxY = Math.max(maxY, box.y + box.height)
  }
  if (boxes.length === 0) {
    minX = 0
    minY = 0
    maxX = 0
    maxY = 0
  }
  const naturalWidth = maxX - minX + geometry.gutter * 2
  const width = Math.max(naturalWidth, geometry.minFloorWidth)
  const bounds: OfficeGeometryBox = {
    x: minX - geometry.gutter,
    y: minY - geometry.gutter,
    width,
    height: maxY - minY + geometry.gutter * 2,
  }
  return {
    counts: {
      presidency: safeCount('presidency'),
      dressingRoom: safeCount('dressingRoom'),
      medical: safeCount('medical'),
      youthAcademy: safeCount('youthAcademy'),
    },
    firstRow,
    lastRow,
    rows: lastRow - firstRow + 1,
    extraRows,
    tiles,
    props,
    agents,
    labels,
    bounds,
    width,
    height: bounds.height,
  }
}

/** Alias for callers that read the geometry as a build step. */
export const buildOfficeGeometry = officeFloorGeometry

/** The only grades a successful doctor report may carry. */
const OFFICE_DOCTOR_GRADES = ['A', 'B', 'C', 'D', 'F'] as const
type OfficeDoctorGrade = (typeof OFFICE_DOCTOR_GRADES)[number]

interface OfficeDoctorReport {
  grade: OfficeDoctorGrade
  degraded: string[]
}

/**
 * A successful doctor payload is only usable when it carries the real report shape: a
 * grade in `A/B/C/D/F` and a `degraded` array whose entries are readable reasons. A
 * missing or malformed field is unknown completeness, never an empty, complete audit.
 */
function officeDoctorReport(slot: OfficeSnapshotSlot): OfficeDoctorReport | null {
  const source = slot.sources.doctor
  if (source.status !== 'ok') return null
  const data = officeRecord(source.data)
  if (data === null) return null
  const grade = data.grade
  if (typeof grade !== 'string' || !(OFFICE_DOCTOR_GRADES as readonly string[]).includes(grade)) return null
  if (!Array.isArray(data.degraded)) return null
  const degraded: string[] = []
  for (const value of data.degraded) {
    const record = officeRecord(value)
    const reason =
      typeof value === 'string' ? value : record !== null && typeof record.reason === 'string' ? record.reason : null
    if (reason === null) return null
    if (reason !== '') degraded.push(reason)
  }
  return { grade: grade as OfficeDoctorGrade, degraded }
}

/** True only for an `ok` doctor source whose payload failed the report-shape check. */
function officeDoctorMalformed(slot: OfficeSnapshotSlot): boolean {
  return slot.sources.doctor.status === 'ok' && officeDoctorReport(slot) === null
}

function officeGrade(slot: OfficeSnapshotSlot): OfficeDoctorGrade | null {
  return officeDoctorReport(slot)?.grade ?? null
}

function officeDegraded(slot: OfficeSnapshotSlot): string[] {
  return officeDoctorReport(slot)?.degraded ?? []
}

function officeGradeLine(slot: OfficeSnapshotSlot): string {
  const report = officeDoctorReport(slot)
  if (report !== null) return `Doctor grade: ${report.grade}`
  if (officeDoctorMalformed(slot)) {
    return 'Doctor grade: unavailable (doctor data is incomplete: no valid A/B/C/D/F grade and degraded list)'
  }
  const error = slot.sources.doctor.error
  return error === null ? 'Doctor grade: unavailable' : `Doctor grade: unavailable (${error})`
}

function officeDegradedLines(slot: OfficeSnapshotSlot): string[] {
  if (officeDoctorMalformed(slot)) {
    return ['Audit incomplete: audit completeness is unknown because the doctor data is malformed.']
  }
  const reasons = officeDegraded(slot)
  return reasons.length === 0 ? [] : [`Audit incomplete: ${reasons.join('; ')}`]
}

function officeSlotStatusText(status: string): string {
  if (status === 'not-configured') return 'Not configured'
  if (status === 'identity-mismatch') return 'Identity mismatch'
  if (status === 'unavailable') return 'Unavailable'
  return 'Validated'
}

interface OfficePlanPayload {
  warnings: string[]
  suggestions: Array<Record<string, unknown> & { id: string; title: string; detail: string }>
}

/**
 * A plan result is only usable when its payload has the shape the cards read. An `ok` source
 * with null or malformed data must not turn into an empty, complete plan.
 */
function officePlanPayload(slot: OfficeSnapshotSlot): OfficePlanPayload | null {
  const data = officeRecord(slot.sources.plan.data)
  if (data === null || !Array.isArray(data.warnings) || !Array.isArray(data.suggestions)) return null
  const warnings: string[] = []
  for (const warning of data.warnings) {
    if (typeof warning !== 'string') return null
    if (warning !== '') warnings.push(warning)
  }
  const suggestions: OfficePlanPayload['suggestions'] = []
  for (const value of data.suggestions) {
    const suggestion = officeRecord(value)
    if (suggestion === null) return null
    if (
      typeof suggestion.id !== 'string' ||
      typeof suggestion.title !== 'string' ||
      typeof suggestion.detail !== 'string'
    ) {
      return null
    }
    suggestions.push(suggestion as OfficePlanPayload['suggestions'][number])
  }
  return { warnings, suggestions }
}

function officeArgv(parts: unknown): string {
  return officeArray(parts).map(officeText).join(' ')
}

export type OfficeHandoffPlatform = 'windows' | 'posix'
export type OfficeHandoffShell = 'PowerShell' | 'cmd.exe' | 'POSIX shell'

export interface OfficeHandoffCommand {
  shell: OfficeHandoffShell
  /** The complete command, or null when this root cannot be safely quoted for the shell. */
  command: string | null
  /** A clear reason and alternative when `command` is null. */
  notice: string | null
}

/** True when a value contains a control character that no single-line card can render safely. */
function officeHandoffUnsafe(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

/**
 * Escape control characters in a displayed path.
 *
 * A root is data, not layout: a literal newline must stay on the canonical-root line rather
 * than introduce what looks like another card line. The command renderers still reject the
 * same value outright, but the readable root is shown with a visible escape.
 */
function officeHandoffDisplay(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, (character) => {
    const code = character.charCodeAt(0)
    if (code === 0x09) return '\\t'
    if (code === 0x0a) return '\\n'
    if (code === 0x0d) return '\\r'
    return `\\u${code.toString(16).padStart(4, '0')}`
  })
}

/** POSIX single-quote quoting: everything is literal, including $, backticks and quotes. */
function officePosixQuote(value: string): string | null {
  if (officeHandoffUnsafe(value)) return null
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** PowerShell single-quote quoting: a literal quote is doubled, $ and ` stay literal. */
function officePowershellQuote(value: string): string | null {
  if (officeHandoffUnsafe(value)) return null
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * cmd.exe quoting.
 *
 * Double quotes protect spaces and the command metacharacters `&`, `^`, `|`, `<`, `>`,
 * `(` and `)`. `%` and `!` are still expanded by cmd (including inside quotes), and a
 * literal `"` cannot appear in a Windows filename. For those values a quoted command would
 * be wrong, so the caller shows a notice instead. A trailing run of backslashes is doubled
 * so the closing quote is not consumed by Windows command-line parsing.
 */
function officeCmdQuote(value: string): string | null {
  if (officeHandoffUnsafe(value) || /["!%]/.test(value)) return null
  return `"${value.replace(/(\\+)$/, (match) => `${match}${match}`)}"`
}

/**
 * The shell commands for the Work hand-off at snapshot time.
 *
 * Windows cannot reliably know whether the operator will paste into PowerShell or cmd.exe,
 * so both are rendered. macOS and Linux render a POSIX shell command.
 */
export function officeHandoffCommands(root: string, platform: OfficeHandoffPlatform): OfficeHandoffCommand[] {
  const commands: OfficeHandoffCommand[] = []
  if (platform === 'windows') {
    const powershell = officePowershellQuote(root)
    commands.push({
      shell: 'PowerShell',
      command: powershell === null ? null : `anvil dashboard --repo ${powershell}`,
      notice:
        powershell === null
          ? 'This path contains control characters and cannot be shown as a safe PowerShell command.'
          : null,
    })
    const cmd = officeCmdQuote(root)
    commands.push({
      shell: 'cmd.exe',
      command: cmd === null ? null : `anvil dashboard --repo ${cmd}`,
      notice:
        cmd === null ? 'This path cannot be safely quoted for cmd.exe; use the PowerShell command instead.' : null,
    })
    return commands
  }

  const posix = officePosixQuote(root)
  commands.push({
    shell: 'POSIX shell',
    command: posix === null ? null : `anvil dashboard --repo ${posix}`,
    notice:
      posix === null
        ? 'This path contains control characters and cannot be shown as a safe POSIX shell command.'
        : null,
  })
  return commands
}

/** The browser platform is only used to choose which shell instructions to display. */
export function officeHandoffPlatform(): OfficeHandoffPlatform {
  const label = typeof navigator === 'undefined' ? '' : `${navigator.userAgent ?? ''} ${navigator.platform ?? ''}`
  return /windows|win32|win64/i.test(label) ? 'windows' : 'posix'
}

/**
 * The canonical root and official single-repo command shown on a validated card.
 *
 * The root stays on its own line and the command is text only: ADR-0028 defers a clickable
 * cross-listener link until a later change can bind it to a trusted root.
 */
export function officeHandoffLines(root: string | null, platform: OfficeHandoffPlatform): string[] {
  if (root === null || root === '') return []
  const lines = [`Canonical root (validated at snapshot time): ${officeHandoffDisplay(root)}`]
  for (const entry of officeHandoffCommands(root, platform)) {
    if (entry.command !== null) lines.push(`${entry.shell}: ${entry.command}`)
    else lines.push(`${entry.shell}: ${entry.notice ?? 'This path cannot be shown as a safe command.'}`)
  }
  lines.push('Open the printed startup URL, then select Work.')
  return lines
}

function officeItem(
  options: Partial<OfficeViewItem> & Pick<OfficeViewItem, 'kind' | 'title' | 'lines'>,
): OfficeViewItem {
  return {
    kind: options.kind,
    title: options.title,
    lines: options.lines,
    status: options.status ?? options.kind,
    sprites: options.sprites ?? [],
    slot: options.slot ?? null,
    liveness: options.liveness ?? null,
    orphaned: options.orphaned ?? false,
    degraded: options.degraded ?? false,
    planState: options.planState ?? null,
  }
}

/** Fixed board order even if a caller supplied the slots in another order. */
function officeOrderedSlots(snapshot: OfficeSnapshot): OfficeSnapshotSlot[] {
  const byName = new Map(snapshot.slots.map((slot) => [slot.name, slot]))
  const ordered: OfficeSnapshotSlot[] = []
  for (const name of OFFICE_SLOT_NAMES) {
    const slot = byName.get(name)
    if (slot !== undefined) ordered.push(slot)
  }
  return ordered
}

/** Which slots and claims belong to each room. Evidence failures never become empty membership. */
export function assignOfficeRooms(snapshot: OfficeSnapshot): OfficeRoomAssignment {
  const slots = officeOrderedSlots(snapshot)
  const presidency = slots.slice()
  const medical = slots.filter((slot) => {
    const grade = officeGrade(slot)
    return slot.sources.doctor.status === 'ok' && (grade === 'D' || grade === 'F')
  })
  const youthAcademy = slots.filter((slot) => slot.youthAcademy === true)
  const dressingRoom: OfficeClaimView[] = []
  for (const slot of slots) {
    const source = slot.sources.crewStatus
    if (source.status !== 'ok') continue
    const data = officeRecord(source.data)
    if (data === null) continue
    for (const value of officeArray(data.crew)) {
      const claim = officeRecord(value)
      if (claim !== null) dressingRoom.push({ slot: slot.name, claim })
    }
  }
  return { presidency, dressingRoom, medical, youthAcademy }
}

function officePresidencyItems(
  snapshot: OfficeSnapshot,
  platform: OfficeHandoffPlatform = officeHandoffPlatform(),
): OfficeViewItem[] {
  const items: OfficeViewItem[] = []
  for (const slot of officeOrderedSlots(snapshot)) {
    const degradedLines = officeDegradedLines(slot)
    const degraded = degradedLines.length > 0
    if (slot.status !== 'validated' || slot.canonicalRoot === null) {
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: ${officeSlotStatusText(slot.status)}`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${slot.sources.plan.snapshotAt}`,
            `Status: ${officeSlotStatusText(slot.status)}`,
            `Reason: ${slot.reason ?? (slot.status === 'not-configured' ? 'No root is configured for this slot.' : 'No reason was reported.')}`,
            officeGradeLine(slot),
            ...degradedLines,
          ],
          status: slot.status,
          sprites: ['presidencyTaskBoard'],
          slot: slot.name,
          degraded,
        }),
      )
      continue
    }

    const source = slot.sources.plan
    const handoff = officeHandoffLines(slot.canonicalRoot, platform)
    const snapshotAt = source.snapshotAt
    if (source.status !== 'ok') {
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: plan unavailable`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${snapshotAt}`,
            `Reason: ${source.error ?? (source.status === 'not-run' ? 'The plan source was not run.' : 'The plan source failed without a reason.')}`,
            officeGradeLine(slot),
            ...degradedLines,
            ...handoff,
          ],
          status: 'unavailable',
          sprites: ['presidencyTaskBoard'],
          slot: slot.name,
          degraded,
          planState: 'unavailable',
        }),
      )
      continue
    }

    const plan = officePlanPayload(slot)
    if (plan === null) {
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: plan data invalid`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${snapshotAt}`,
            'Reason: the plan payload does not have the expected warnings and suggestions shape.',
            officeGradeLine(slot),
            ...degradedLines,
            ...handoff,
          ],
          status: 'unavailable',
          sprites: ['presidencyTaskBoard'],
          slot: slot.name,
          degraded,
          planState: 'unavailable',
        }),
      )
      continue
    }

    const warnings = plan.warnings
    const suggestions = plan.suggestions
    const partial = warnings.length > 0
    if (suggestions.length === 0) {
      const planState = partial ? 'partial-empty' : 'complete-empty'
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: ${partial ? 'plan partial — no recommendations' : 'no recommendations'}`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${snapshotAt}`,
            `Plan: ${partial ? 'partial' : 'complete'}`,
            ...(partial ? [`Warnings: ${warnings.join('; ')}`] : []),
            officeGradeLine(slot),
            ...degradedLines,
            ...handoff,
          ],
          status: partial ? 'partial' : 'complete',
          sprites: ['presidencyTaskBoard'],
          slot: slot.name,
          degraded,
          planState,
        }),
      )
      continue
    }

    for (const suggestion of suggestions) {
      const id = officeText(suggestion.id) || 'suggestion'
      const title = officeText(suggestion.title) || id
      const reason = officeText(suggestion.detail) || officeText(suggestion.why) || 'No reason was reported.'
      items.push(
        officeItem({
          kind: 'recommendation',
          title: `${slot.name}: ${title}`,
          lines: [
            `Repository: ${slot.name}`,
            `Reason: ${reason}`,
            `Snapshot: ${snapshotAt}`,
            `Suggestion: ${id}`,
            `Plan: ${partial ? 'partial' : 'complete'}`,
            ...(partial ? [`Warnings: ${warnings.join('; ')}`] : []),
            `Read command: ${officeArgv(source.argv)}`,
            `Checkout root: ${officeHandoffDisplay(officeText(source.cwd))}`,
            'Context: the office clears Git repository-selection overrides and applies its read restrictions.',
            officeGradeLine(slot),
            ...degradedLines,
            ...handoff,
          ],
          status: 'recommendation',
          sprites: ['presidencyTaskBoard'],
          slot: slot.name,
          degraded,
          planState: partial ? 'partial' : 'recommendations',
        }),
      )
    }
  }
  return items
}

function officeDressingItems(snapshot: OfficeSnapshot): OfficeViewItem[] {
  const items: OfficeViewItem[] = []
  for (const slot of officeOrderedSlots(snapshot)) {
    const source = slot.sources.crewStatus
    if (source.status !== 'ok') {
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: crew status unavailable`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${source.snapshotAt}`,
            `Reason: ${source.error ?? (source.status === 'not-run' ? 'The crew status source was not run.' : 'The crew status source failed without a reason.')}`,
            'No claims are shown; this is not a verified empty claim list.',
          ],
          status: 'unavailable',
          sprites: ['agentUnknown'],
          slot: slot.name,
        }),
      )
      continue
    }

    const data = officeRecord(source.data)
    const crew = data === null ? null : data.crew
    if (!Array.isArray(crew)) {
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: crew status unavailable`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${source.snapshotAt}`,
            'Reason: the crew status payload has no readable claim list.',
            'No claims are shown; this is not a verified empty claim list.',
          ],
          status: 'unavailable',
          sprites: ['agentUnknown'],
          slot: slot.name,
        }),
      )
      continue
    }

    if (crew.length === 0) {
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: no claims`,
          lines: [`Repository: ${slot.name}`, `Snapshot: ${source.snapshotAt}`, 'No claims are registered.'],
          status: 'verified-empty',
          sprites: [],
          slot: slot.name,
        }),
      )
      continue
    }

    const claims: Record<string, unknown>[] = []
    let invalid = 0
    for (const value of crew) {
      const claim = officeRecord(value)
      if (claim === null) {
        invalid += 1
        continue
      }
      claims.push(claim)
    }

    for (const claim of claims) {
      const liveness = officeLiveness(claim.agentAlive)
      const orphaned = claim.orphaned === true
      const key = officeText(claim.key) || officeText(claim.branch) || 'claim'
      const sprites = [officeLivenessSprite(liveness)]
      if (orphaned) sprites.push('agentOrphanOverlay')
      const lines = [
        `Repository: ${slot.name}`,
        `Branch: ${officeText(claim.branch) || 'unknown'}`,
        `Worktree: ${officeText(claim.worktree) || 'unknown'}`,
        `State: ${officeText(claim.state) || 'unknown'}`,
        `Agent: ${officeLivenessText(liveness)}`,
        `Orphaned: ${orphaned ? 'yes' : 'no'}`,
        `Snapshot: ${source.snapshotAt}`,
      ]
      if (claim.present === false) lines.push('Worktree present: no')
      if (claim.worktreeMembership === 'unavailable') {
        lines.push(
          `Worktree membership unavailable: ${officeText(claim.worktreeMembershipReason) || 'no reason reported'}`,
        )
      }
      if (claim.agentSessionStatus === 'unavailable') {
        lines.push(`Session metadata unavailable: ${officeText(claim.agentSessionReason) || 'no reason reported'}`)
      }
      items.push(
        officeItem({
          kind: 'claim',
          title: key,
          lines,
          status: liveness,
          sprites,
          slot: slot.name,
          liveness,
          orphaned,
        }),
      )
    }

    // A malformed entry is unavailable data, not an absent claim. Keep every readable
    // claim above and show one counted card for the rest; never call the result empty.
    if (invalid > 0) {
      items.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: claim data invalid`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${source.snapshotAt}`,
            `Invalid claim entries: ${invalid} of ${crew.length}`,
            'Reason: one or more crew entries were not readable claim objects.',
            'This is not a verified empty claim list.',
          ],
          status: 'unavailable',
          sprites: ['agentUnknown'],
          slot: slot.name,
        }),
      )
    }
  }
  return items
}

function officeMedicalItems(snapshot: OfficeSnapshot): OfficeViewItem[] {
  const items: OfficeViewItem[] = []
  for (const slot of assignOfficeRooms(snapshot).medical) {
    const grade = officeGrade(slot)
    if (grade === null) continue
    items.push(
      officeItem({
        kind: 'medical',
        title: `${slot.name}: grade ${grade}`,
        lines: [
          `Repository: ${slot.name}`,
          `Doctor grade: ${grade}`,
          `Snapshot: ${slot.sources.doctor.snapshotAt}`,
          ...officeDegradedLines(slot),
        ],
        status: grade,
        sprites: ['medicalCot'],
        slot: slot.name,
        degraded: officeDegraded(slot).length > 0,
      }),
    )
  }
  return items
}

function officeYouthItems(snapshot: OfficeSnapshot): OfficeViewItem[] {
  return assignOfficeRooms(snapshot).youthAcademy.map((slot) =>
    officeItem({
      kind: 'youth',
      title: `${slot.name}: marked for the Youth academy`,
      lines: [
        `Repository: ${slot.name}`,
        `Status: ${officeSlotStatusText(slot.status)}`,
        `Root: ${slot.canonicalRoot ?? slot.configuredRoot ?? 'not configured'}`,
        'Youth academy membership comes only from an explicit mark; it is not inferred.',
      ],
      status: 'marked',
      sprites: ['youthAcademyCones'],
      slot: slot.name,
    }),
  )
}

function officeVisualLabel(
  key: OfficeRoomKey,
  canonical: string,
  presentation: OfficePresentation | null,
  applyThemeLabels: boolean,
): string {
  if (!applyThemeLabels || presentation === null || presentation.labels === undefined) return canonical
  const candidate = presentation.labels[key]
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate : canonical
}

function officeListEntries(rooms: OfficeRoomView[]): OfficeListEntry[] {
  const entries: OfficeListEntry[] = []
  for (const room of rooms) {
    for (const item of room.items) {
      const text = `${room.label}: ${item.title} — ${item.lines.join(' · ')}`
      entries.push({
        room: room.key,
        roomLabel: room.label,
        kind: item.kind,
        title: item.title,
        lines: item.lines.slice(),
        text,
      })
    }
  }
  return entries
}

/**
 * Build the scene and its text equivalent from one snapshot.
 *
 * The semantic list always uses canonical room names. `applyThemeLabels` is separate from
 * the presence of theme metadata: the page sets it only after the PNG has loaded and
 * decoded, so a failed image leaves the canonical labels in place.
 */
export function buildOfficeViewModel(
  snapshot: OfficeSnapshot,
  presentation: OfficePresentation | null = null,
  applyThemeLabels = false,
  platform: OfficeHandoffPlatform = officeHandoffPlatform(),
): OfficeViewModel {
  const itemsByRoom: Record<OfficeRoomKey, OfficeViewItem[]> = {
    presidency: officePresidencyItems(snapshot, platform),
    dressingRoom: officeDressingItems(snapshot),
    medical: officeMedicalItems(snapshot),
    youthAcademy: officeYouthItems(snapshot),
  }
  const emptyText: Record<OfficeRoomKey, string> = {
    presidency: 'No Presidency status is available.',
    dressingRoom: 'No claim is registered in a readable crew status.',
    medical: 'No repository has a successful doctor grade of D or F.',
    youthAcademy: 'No repository is explicitly marked for the Youth academy.',
  }
  const rooms = OFFICE_ROOM_KEYS.map((key): OfficeRoomView => {
    const label = OFFICE_ROOM_LABELS[key]
    return {
      key,
      label,
      visualLabel: officeVisualLabel(key, label, presentation, applyThemeLabels),
      items: itemsByRoom[key],
      emptyText: itemsByRoom[key].length === 0 ? emptyText[key] : null,
    }
  })
  const notices: string[] = []
  for (const notice of snapshot.notices) notices.push(notice)
  if (presentation !== null) {
    for (const notice of presentation.notices ?? []) notices.push(notice)
  }
  return {
    snapshotAt: snapshot.snapshotAt,
    themeId: presentation === null ? (snapshot.themeId ?? null) : (presentation.themeId ?? null),
    themeName: presentation === null ? null : (presentation.name ?? null),
    notices,
    hostedCi: OFFICE_HOSTED_CI_LABEL,
    rooms,
    list: officeListEntries(rooms),
  }
}

/** Alias used by callers that read the view as a whole. */
export const buildOfficeView = buildOfficeViewModel

export function initialOfficeImageState(): OfficeImageState {
  return { status: 'pending', sceneVisible: false, labelsApplied: false, fallbackNotice: null }
}

/** The fallback state machine. Failure hides art, drops labels, and keeps the text list intact. */
export function officeImageStateAfter(state: OfficeImageState, event: OfficeImageStatus): OfficeImageState {
  if (event === 'loaded') return { status: 'loaded', sceneVisible: true, labelsApplied: true, fallbackNotice: null }
  if (event === 'failed') {
    return { status: 'failed', sceneVisible: false, labelsApplied: false, fallbackNotice: OFFICE_FALLBACK_NOTICE }
  }
  return { ...state, status: 'pending' }
}

export function officeFallbackState(
  event: OfficeImageStatus,
  state: OfficeImageState = initialOfficeImageState(),
): OfficeImageState {
  return officeImageStateAfter(state, event)
}

export function officeCardsForRoom(view: OfficeViewModel, room: OfficeRoomKey): OfficeViewItem[] {
  const found = view.rooms.find((candidate) => candidate.key === room)
  return found === undefined ? [] : found.items
}

export function officeCardsForSlot(view: OfficeViewModel, slot: string): OfficeViewItem[] {
  return view.rooms.flatMap((room) => room.items).filter((item) => item.slot === slot)
}

interface OfficeClientElement {
  className: string
  id: string
  hidden: boolean
  textContent: string | null
  disabled: boolean
  scrollTop: number
  scrollLeft: number
  clientWidth: number
  clientHeight: number
  appendChild(child: OfficeClientElement): OfficeClientElement
  setAttribute(name: string, value: string): void
  addEventListener(type: string, listener: () => void): void
  replaceChildren(...children: OfficeClientElement[]): void
}

interface OfficeClientDocument {
  createElement(tag: string): OfficeClientElement
  getElementById(id: string): OfficeClientElement | null
}

interface OfficeClientImage {
  onerror: (() => void) | null
  onload: (() => void) | null
  decode?: () => Promise<void>
  src: string
}

declare const document: OfficeClientDocument
declare const Image: new () => OfficeClientImage
declare const fetch: (
  input: string,
  init?: { credentials?: string; method?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

const OFFICE_CLIENT_FUNCTIONS = [
  officeRecord,
  officeArray,
  officeText,
  officeReason,
  officeLiveness,
  officeLivenessText,
  officeLivenessSprite,
  officeKebab,
  officeSpriteClass,
  officeTileClass,
  officePropClass,
  officeZoneOfTile,
  officeZoneLabelSizeClass,
  officeZoneWidth,
  officeZoneReservedCells,
  officeZoneBaseCells,
  officeZoneCapacity,
  officeZoneGrowsRear,
  officeExtraRow,
  officeExtraRowsNeeded,
  officeZonePlacements,
  officeFloorRowRange,
  officeFloorRowsNeeded,
  officeZonesOnRow,
  officeFloorGeometry,
  officeFloorScrollOffset,
  officeDoctorReport,
  officeDoctorMalformed,
  officeGrade,
  officeDegraded,
  officeGradeLine,
  officeDegradedLines,
  officeSlotStatusText,
  officePlanPayload,
  officeArgv,
  officeHandoffUnsafe,
  officeHandoffDisplay,
  officePosixQuote,
  officePowershellQuote,
  officeCmdQuote,
  officeHandoffCommands,
  officeHandoffPlatform,
  officeHandoffLines,
  officeItem,
  officeOrderedSlots,
  assignOfficeRooms,
  officePresidencyItems,
  officeDressingItems,
  officeMedicalItems,
  officeYouthItems,
  officeVisualLabel,
  officeListEntries,
  buildOfficeViewModel,
  initialOfficeImageState,
  officeImageStateAfter,
  officeCardsForRoom,
]

/**
 * The DOM glue, kept in one function so the browser script can reuse the tested pure
 * functions above without a build step. It creates every dynamic node with
 * `createElement`/`textContent` and never sets an inline style.
 */
function startOfficeClient(): void {
  const state: {
    snapshot: OfficeSnapshot | null
    presentation: OfficePresentation | null
    image: OfficeImageState
    loading: boolean
    refreshError: string | null
  } = {
    snapshot: null,
    presentation: null,
    image: initialOfficeImageState(),
    loading: false,
    refreshError: null,
  }

  function make(tag: string, className: string | null, text?: unknown): OfficeClientElement {
    const node = document.createElement(tag)
    if (className !== null && className !== '') node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }

  function renderNotices(view: OfficeViewModel): void {
    const target = document.getElementById('office-notices')
    if (target === null) return
    target.replaceChildren()
    if (view.notices.length === 0) {
      target.hidden = true
      return
    }
    target.hidden = false
    const label = make('h2', 'office-notices-heading', 'Notices')
    target.appendChild(label)
    const list = make('ul', 'office-notice-list')
    for (const notice of view.notices) list.appendChild(make('li', null, notice))
    target.appendChild(list)
  }

  function setFloorHighlight(element: OfficeClientElement, enabled: boolean): void {
    const highlight = 'office-floor-highlight'
    const names = element.className.split(/\s+/).filter((name) => name !== '' && name !== highlight)
    if (enabled) names.push(highlight)
    element.className = names.join(' ')
  }

  function renderScene(view: OfficeViewModel): void {
    const target = document.getElementById('office-rooms')
    if (target === null) return
    target.replaceChildren()

    // One plane for the whole office. The pure geometry below is the only place coordinates
    // are calculated; the DOM only adds generated classes. Rows flow vertically, so rear
    // and front extra rows cannot shift fixed props or labels.
    const agentCounts: Record<OfficeRoomKey, number> = {
      presidency: 0,
      dressingRoom: 0,
      medical: 0,
      youthAcademy: 0,
    }
    const spriteItems: Record<OfficeRoomKey, OfficeViewItem[]> = {
      presidency: [],
      dressingRoom: [],
      medical: [],
      youthAcademy: [],
    }
    for (const room of view.rooms) {
      spriteItems[room.key] = room.items.filter((item) => item.liveness !== null)
      agentCounts[room.key] = spriteItems[room.key].length
    }
    const geometry = officeFloorGeometry(agentCounts)

    const viewport = make('div', 'office-floor-viewport')
    const plane = make('div', 'office-floor-plane')
    const rows: Record<number, OfficeClientElement> = {}
    for (let row = geometry.firstRow; row <= geometry.lastRow; row += 1) {
      const rowNode = make(
        'div',
        `office-floor-row office-floor-row-${row} office-floor-row-${Math.abs(row % 2) === 1 ? 'odd' : 'even'}`,
      )
      plane.appendChild(rowNode)
      rows[row] = rowNode
    }

    for (const tile of geometry.tiles) {
      const node = make(
        'span',
        `office-tile office-cell-r${tile.row}-c${tile.col} office-col-${tile.col} ${officeTileClass(tile.room)}`,
      )
      node.setAttribute('aria-hidden', 'true')
      rows[tile.row]?.appendChild(node)
    }

    const propElements: Record<string, OfficeClientElement> = {}
    const propBoxes: Record<string, OfficeGeometryBox> = {}
    for (const prop of geometry.props) {
      const node = make('span', `office-prop ${officePropClass(prop.room, prop.slot)} ${officeSpriteClass(prop.slot)}`)
      node.setAttribute('aria-hidden', 'true')
      propElements[prop.slot] = node
      propBoxes[prop.slot] = prop
      rows[prop.anchor.row]?.appendChild(node)
    }

    const agentElements: Record<OfficeRoomKey, OfficeClientElement[]> = {
      presidency: [],
      dressingRoom: [],
      medical: [],
      youthAcademy: [],
    }
    const agentBoxes: Record<OfficeRoomKey, OfficeGeometryBox[]> = {
      presidency: [],
      dressingRoom: [],
      medical: [],
      youthAcademy: [],
    }
    for (const placement of geometry.agents) {
      const item = spriteItems[placement.room][placement.index]
      if (item === undefined) continue
      const cell = placement.cell
      const sprite = officeLivenessSprite(item.liveness ?? 'unknown')
      const agent = make(
        'span',
        `office-agent office-cell-r${cell.row}-c${cell.col} office-col-${cell.col} ${officeSpriteClass(sprite)}`,
      )
      agent.setAttribute('aria-hidden', 'true')
      // The orphan marker is an independent overlay stacked on the same agent, never a
      // replacement sprite and never a separate tab stop.
      if (item.orphaned) {
        const overlay = make('span', `office-agent-overlay ${officeSpriteClass('agentOrphanOverlay')}`)
        overlay.setAttribute('aria-hidden', 'true')
        agent.appendChild(overlay)
      }
      agentElements[placement.room][placement.index] = agent
      agentBoxes[placement.room][placement.index] = placement
      rows[cell.row]?.appendChild(agent)
    }

    const labelElements: Record<OfficeRoomKey, OfficeClientElement> = {
      presidency: make('span', ''),
      dressingRoom: make('span', ''),
      medical: make('span', ''),
      youthAcademy: make('span', ''),
    }
    const labelBoxes: Record<OfficeRoomKey, OfficeGeometryBox> = {
      presidency: { x: 0, y: 0, width: 0, height: 0 },
      dressingRoom: { x: 0, y: 0, width: 0, height: 0 },
      medical: { x: 0, y: 0, width: 0, height: 0 },
      youthAcademy: { x: 0, y: 0, width: 0, height: 0 },
    }
    for (const label of geometry.labels) {
      const labelText =
        view.rooms.find((room) => room.key === label.room)?.visualLabel ?? OFFICE_ROOM_LABELS[label.room]
      const sizeClass = officeZoneLabelSizeClass(labelText)
      const node = make(
        'span',
        `office-zone-label office-zone-label-${officeKebab(label.room)}${sizeClass === '' ? '' : ` ${sizeClass}`}`,
        labelText,
      )
      labelElements[label.room] = node
      labelBoxes[label.room] = label
      rows[label.anchor.row]?.appendChild(node)
    }

    viewport.appendChild(plane)
    target.appendChild(viewport)

    const rail = make('div', 'office-details-rail')
    for (const room of view.rooms) {
      const section = make('section', `office-details office-zone-cards office-zone-cards-${room.key}`)
      section.id = `scene-room-${room.key}`
      const headingId = `scene-room-${room.key}-heading`
      section.setAttribute('aria-labelledby', headingId)
      const heading = make('h2', 'office-details-heading', room.visualLabel)
      heading.id = headingId
      section.appendChild(heading)

      const plaques = make('div', 'office-plaques')
      if (room.items.length === 0) {
        plaques.appendChild(make('p', 'office-empty', room.emptyText ?? 'No item is available.'))
      }
      let agentIndex = 0
      for (const item of room.items) {
        const card = make('article', 'office-card')
        card.setAttribute('tabindex', '0')
        card.setAttribute('aria-label', `${room.label}: ${item.title}`)
        const cardHeading = make('h3', 'office-card-heading', item.title)
        card.appendChild(cardHeading)
        for (const line of item.lines) card.appendChild(make('p', 'office-card-line', line))

        // Focus scrolls the floor viewport, never a new tab stop and never the page:
        // claims use their matching agent, furniture-backed cards use that prop, and the
        // rest fall back to the zone label.
        let focusTarget = labelElements[room.key]
        let focusBox = labelBoxes[room.key]
        if (item.liveness !== null) {
          const agent = agentElements[room.key][agentIndex]
          const box = agentBoxes[room.key][agentIndex]
          agentIndex += 1
          if (agent !== undefined && box !== undefined) {
            focusTarget = agent
            focusBox = box
          }
        } else {
          for (const sprite of item.sprites) {
            const prop = propElements[sprite]
            const box = propBoxes[sprite]
            if (prop !== undefined && box !== undefined) {
              focusTarget = prop
              focusBox = box
              break
            }
          }
        }
        const targetElement = focusTarget
        const targetBox = focusBox
        card.addEventListener('focus', () => {
          setFloorHighlight(targetElement, true)
          const next = officeFloorScrollOffset(targetBox, geometry.firstRow, viewport)
          viewport.scrollLeft = next.left
          viewport.scrollTop = next.top
        })
        card.addEventListener('blur', () => {
          setFloorHighlight(targetElement, false)
        })
        plaques.appendChild(card)
      }
      section.appendChild(plaques)
      rail.appendChild(section)
    }
    target.appendChild(rail)
  }

  function renderList(view: OfficeViewModel): void {
    const target = document.getElementById('office-list-body')
    if (target === null) return
    target.replaceChildren()
    target.appendChild(make('p', 'office-meta', `Snapshot: ${view.snapshotAt} · ${view.hostedCi}`))
    for (const room of view.rooms) {
      const section = make('section', 'office-list-room')
      section.id = `list-room-${room.key}`
      section.setAttribute('tabindex', '-1')
      const headingId = `list-room-${room.key}-heading`
      section.setAttribute('aria-labelledby', headingId)
      const heading = make('h3', 'office-list-room-heading', room.label)
      heading.id = headingId
      heading.setAttribute('tabindex', '-1')
      section.appendChild(heading)
      if (room.items.length === 0) {
        section.appendChild(make('p', 'office-empty', room.emptyText ?? 'No item is available.'))
      }
      for (const item of room.items) {
        const card = make('article', 'office-list-item')
        card.appendChild(make('h4', 'office-list-item-heading', item.title))
        for (const line of item.lines) card.appendChild(make('p', 'office-list-line', line))
        section.appendChild(card)
      }
      target.appendChild(section)
    }
  }

  function paint(): void {
    const scene = document.getElementById('office-scene')
    const fallback = document.getElementById('office-fallback')
    const refreshError = document.getElementById('office-refresh-error')
    const theme = document.getElementById('office-theme')
    if (refreshError !== null) {
      refreshError.textContent = state.refreshError ?? ''
      refreshError.hidden = state.refreshError === null
    }
    if (fallback !== null) {
      fallback.textContent = state.image.fallbackNotice ?? ''
      fallback.hidden = state.image.status !== 'failed'
    }
    if (scene !== null) scene.hidden = state.image.status !== 'loaded'
    if (state.snapshot === null) {
      if (theme !== null) theme.textContent = ''
      return
    }
    const view = buildOfficeViewModel(state.snapshot, state.presentation, state.image.labelsApplied)
    if (theme !== null) {
      theme.textContent = view.themeName === null ? '' : `Theme: ${view.themeName}`
    }
    renderNotices(view)
    const stamp = document.getElementById('office-stamp')
    if (stamp !== null) stamp.textContent = `Snapshot ${view.snapshotAt}`
    if (scene !== null && state.image.status === 'loaded') renderScene(view)
    renderList(view)
  }

  async function load(refresh: boolean): Promise<void> {
    if (state.loading) return
    state.loading = true
    const button = document.getElementById('office-refresh')
    if (button !== null) button.disabled = true
    try {
      const response = await fetch(`/api/snapshot${refresh ? '?refresh=1' : ''}`, { credentials: 'same-origin' })
      if (!response.ok) throw new Error(`snapshot request failed: ${response.status}`)
      const next = (await response.json()) as OfficeSnapshot & { presentation?: OfficePresentation | null }
      state.snapshot = next
      state.presentation = next.presentation ?? null
      state.refreshError = null
      paint()
    } catch (error) {
      // Keep the last good snapshot and its list on screen. The error gets its own line.
      state.refreshError = error instanceof Error ? error.message : String(error)
      paint()
    } finally {
      state.loading = false
      if (button !== null) button.disabled = false
    }
  }

  function probeImage(): void {
    const image = new Image()
    let settled = false
    function success(): void {
      if (settled) return
      settled = true
      state.image = officeImageStateAfter(state.image, 'loaded')
      paint()
    }
    function failure(): void {
      if (settled) return
      settled = true
      state.image = officeImageStateAfter(state.image, 'failed')
      paint()
    }
    // An authorization failure or any other non-200 image response is a fallback even when
    // the image element itself never fires a useful decode event.
    fetch('/assets/office.png', { method: 'HEAD', credentials: 'same-origin' }).then((response) => {
      if (!response.ok) {
        failure()
        return
      }
      image.onerror = failure
      image.onload = () => {
        if (typeof image.decode === 'function') image.decode().then(success, failure)
        else success()
      }
      image.src = '/assets/office.png'
    }, failure)
  }

  const refresh = document.getElementById('office-refresh')
  if (refresh !== null)
    refresh.addEventListener('click', () => {
      void load(true)
    })
  probeImage()
  void load(false)
}

const OFFICE_CLIENT_CONSTANTS = [
  `const OFFICE_SLOT_NAMES = ${JSON.stringify(OFFICE_SLOT_NAMES)};`,
  `const OFFICE_DOCTOR_GRADES = ${JSON.stringify(OFFICE_DOCTOR_GRADES)};`,
  `const OFFICE_ROOM_KEYS = ${JSON.stringify(OFFICE_ROOM_KEYS)};`,
  `const OFFICE_ROOM_LABELS = ${JSON.stringify(OFFICE_ROOM_LABELS)};`,
  `const OFFICE_ROOM_FLOOR_SLOTS = ${JSON.stringify(OFFICE_ROOM_FLOOR_SLOTS)};`,
  `const OFFICE_ZONE_BOUNDS = ${JSON.stringify(OFFICE_ZONE_BOUNDS)};`,
  `const OFFICE_ZONE_PROP_SLOTS = ${JSON.stringify(OFFICE_ZONE_PROP_SLOTS)};`,
  `const OFFICE_PROP_PLACEMENTS = ${JSON.stringify(OFFICE_PROP_PLACEMENTS)};`,
  `const OFFICE_ZONE_LABEL_CELLS = ${JSON.stringify(OFFICE_ZONE_LABEL_CELLS)};`,
  `const OFFICE_FLOOR_COLUMNS = ${JSON.stringify(OFFICE_FLOOR_COLUMNS)};`,
  `const OFFICE_FLOOR_ROWS = ${JSON.stringify(OFFICE_FLOOR_ROWS)};`,
  `const OFFICE_GEOMETRY = ${JSON.stringify(OFFICE_GEOMETRY)};`,
  `const OFFICE_LABEL_NORMAL_CODE_POINTS = ${JSON.stringify(OFFICE_LABEL_NORMAL_CODE_POINTS)};`,
  `const OFFICE_HOSTED_CI_LABEL = ${JSON.stringify(OFFICE_HOSTED_CI_LABEL)};`,
  `const OFFICE_FALLBACK_NOTICE = ${JSON.stringify(OFFICE_FALLBACK_NOTICE)};`,
]

/** The exact browser source served as `/app.js`, built from the functions above. */
export const OFFICE_CLIENT_SCRIPT = [
  `'use strict';`,
  ...OFFICE_CLIENT_CONSTANTS,
  ...OFFICE_CLIENT_FUNCTIONS.map((fn) => fn.toString()),
  `const buildOfficeView = buildOfficeViewModel;`,
  startOfficeClient.toString(),
  'startOfficeClient();',
  '',
].join('\n\n')
