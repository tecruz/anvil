/**
 * The Office view model.
 *
 * Pure functions and data: no DOM, no timers, no I/O. They are serialized into the browser
 * script with `Function.prototype.toString`, so the tested view model is exactly the one
 * the page runs. That also means a function here must not capture a module binding that is
 * not itself serialized -- `office-client.ts` owns that assembly and the DOM glue.
 */
import type { OfficeSlotName, OfficeSnapshot, OfficeSnapshotSlot } from './office-snapshot.ts'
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
 * The fixed slot to GitHub owner/repo table used to display a hand-off repository.
 *
 * This intentionally repeats `SLOT_IDENTITIES` from `packages/cli/src/office/slots.ts`
 * because the dashboard package does not depend on the CLI; a test asserts the two tables
 * are equal. A slot only appears as `validated` after the CLI has checked its configured
 * root and origin against that identity. The table is therefore a display name for the
 * already-validated slot, never ownership inferred from a claim key or issue text.
 */
export const OFFICE_SLOT_IDENTITIES: Readonly<Record<OfficeSlotName, { owner: string; repo: string }>> = Object.freeze({
  anvil: { owner: 'tecruz', repo: 'anvil' },
  CountryTracker: { owner: 'tecruz', repo: 'CountryTracker' },
  'cannon-clash': { owner: 'tecruz', repo: 'cannon-clash' },
})

/**
 * The shared office floor footprint. It is one open-plan isometric plane over a full
 * twelve-column rectangle: the Dressing room is the west band (columns 0-2, all ten
 * rows), Presidency is central/rear (columns 3-8, rows 0-6), Medical is the east band
 * (columns 9-11, all ten rows), and the Youth academy is the front strip (columns 3-8,
 * rows 7-9). Crowded zones extend the floor with complete rows; the non-Dressing cells
 * of those rows are a neutral CSS walkway rather than another room's floor.
 */
export const OFFICE_FLOOR_COLUMNS = 12
export const OFFICE_FLOOR_ROWS = 10

/** The CSS-only display scale. The atlas itself stays at its native 64px cell size. */
export const OFFICE_DISPLAY_SCALE = 1.5
export const OFFICE_FLOOR_GUTTER = 16
/** The small page inset so the base floor fits a 1280px-wide window at 100%. */
export const OFFICE_PAGE_GUTTER = 8
export const OFFICE_MIN_FLOOR_WIDTH = 1150

/**
 * The top padding is one row step: the rear row is floor-only, and the first sprite row
 * sits one step below it, so a sprite's head still has room inside the plane.
 */
export const OFFICE_FLOOR_TOP_PAD = 24
/** The bottom padding is half a diamond: room for the last row's front edge. */
export const OFFICE_FLOOR_BOTTOM_PAD = 24

/**
 * Shared isometric geometry constants, in displayed CSS pixels.
 *
 * The atlas cell is 64x64 and a floor diamond is 64x32. The 1.5x display scale makes a
 * tile 96x48 and a sprite cell 96x96 without changing the PNG. Zone names are not part of
 * the floor: they live in a legend strip above the viewport.
 */
export const OFFICE_GEOMETRY = Object.freeze({
  scale: OFFICE_DISPLAY_SCALE,
  baseTileWidth: 64,
  baseTileHeight: 32,
  baseSpriteSize: 64,
  tileWidth: 96,
  tileHeight: 48,
  spriteSize: 96,
  rowStep: 24,
  stagger: 48,
  gutter: OFFICE_FLOOR_GUTTER,
  pageGutter: OFFICE_PAGE_GUTTER,
  minFloorWidth: OFFICE_MIN_FLOOR_WIDTH,
  topPad: OFFICE_FLOOR_TOP_PAD,
  bottomPad: OFFICE_FLOOR_BOTTOM_PAD,
})

export interface OfficeZoneBounds {
  readonly rowStart: number
  readonly rowEnd: number
  readonly colStart: number
  readonly colEnd: number
}

/** The non-overlapping base rectangles that tile the full twelve-column floor. */
export const OFFICE_ZONE_BOUNDS = Object.freeze({
  presidency: { rowStart: 0, rowEnd: 6, colStart: 3, colEnd: 8 },
  dressingRoom: { rowStart: 0, rowEnd: 9, colStart: 0, colEnd: 2 },
  medical: { rowStart: 0, rowEnd: 9, colStart: 9, colEnd: 11 },
  youthAcademy: { rowStart: 7, rowEnd: 9, colStart: 3, colEnd: 8 },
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
  // task board and every sprite; only this pair may overlap as a composed group.
  sharedDesk: { room: 'presidency', row: 1, col: 7 },
  sharedChair: { room: 'presidency', row: 2, col: 8 },
  dressingRoomLockers: { room: 'dressingRoom', row: 4, col: 1 },
  medicalCot: { room: 'medical', row: 4, col: 10 },
  youthAcademyCones: { room: 'youthAcademy', row: 9, col: 4 },
})

/**
 * A representative floor cell for a zone. Cards whose old focus target was a floor label
 * now focus this cell (or, when the zone has one, its distinctive prop).
 */
export const OFFICE_ZONE_FOCUS_CELLS = Object.freeze({
  presidency: { row: 1, col: 5 },
  dressingRoom: { row: 4, col: 1 },
  medical: { row: 4, col: 10 },
  youthAcademy: { row: 9, col: 4 },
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

/** A rendered floor surface: one room's tiles or the neutral CSS-only walkway. */
export type OfficeFloorSurface = OfficeRoomKey | 'walkway'

/** The base zone that owns one floor cell. The base is a full rectangle, so this is null
 * only outside the ten-column by twelve-row footprint. */
export function officeZoneOfTile(row: number, col: number): OfficeRoomKey | null {
  if (row < 0 || row >= OFFICE_FLOOR_ROWS || col < 0 || col >= OFFICE_FLOOR_COLUMNS) return null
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

/**
 * Base cells that may hold an agent. The rear row is deliberately floor-only so the
 * plane's top padding stays compact; every other base row is available.
 */
export function officeZoneAgentCells(zone: OfficeRoomKey): OfficeCell[] {
  return officeZoneBaseCells(zone).filter((cell) => cell.row > 0)
}

export function officeZoneCapacity(zone: OfficeRoomKey): number {
  return officeZoneAgentCells(zone).length
}

/** Growth always appends complete rows in front of the base rectangle. */
export function officeZoneGrowsRear(_zone: OfficeRoomKey): boolean {
  return false
}

export function officeExtraRow(_zone: OfficeRoomKey, extraIndex: number): number {
  return OFFICE_FLOOR_ROWS + extraIndex
}

/**
 * Extra floor rows a zone needs so every item in it gets a cell. Extra rows are appended
 * after the base rectangle; collisions may require a few more and the geometry adds them
 * without a cap.
 */
export function officeExtraRowsNeeded(zone: OfficeRoomKey, itemCount: number): number {
  const count = Math.max(0, Math.floor(itemCount))
  const capacity = officeZoneCapacity(zone)
  if (count <= capacity) return 0
  return Math.ceil((count - capacity) / officeZoneWidth(zone))
}

/** Every agent cell a zone uses for a number of items: base cells first, then extra rows. */
export function officeZonePlacements(zone: OfficeRoomKey, itemCount: number): OfficeCell[] {
  const count = Math.max(0, Math.floor(itemCount))
  const cells = officeZoneAgentCells(zone).slice(0, count)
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

/** The logical row range to render: the base rectangle plus complete growth rows. */
export function officeFloorRowRange(counts: Partial<Record<OfficeRoomKey, number>> = {}): OfficeFloorRowRange {
  const geometry = officeFloorGeometry(counts)
  return { firstRow: geometry.firstRow, lastRow: geometry.lastRow }
}

/** The total number of logical rows the one floor renderer must emit. */
export function officeFloorRowsNeeded(counts: Partial<Record<OfficeRoomKey, number>>): number {
  const range = officeFloorRowRange(counts)
  return range.lastRow - range.firstRow + 1
}

/**
 * Which zones-owned cells a logical row contains. Base rows carry every zone whose bounds
 * include the row; growth rows carry only the zones that needed that extra row. The
 * renderer fills every remaining growth-row cell with the neutral walkway.
 */
export function officeZonesOnRow(row: number, extraRows: Partial<Record<OfficeRoomKey, number>>): OfficeRoomKey[] {
  if (row < 0) return []
  if (row < OFFICE_FLOOR_ROWS) {
    const zones: OfficeRoomKey[] = []
    for (const key of OFFICE_ROOM_KEYS) {
      const bounds = OFFICE_ZONE_BOUNDS[key]
      if (row >= bounds.rowStart && row <= bounds.rowEnd) zones.push(key)
    }
    return zones
  }
  const extraIndex = row - OFFICE_FLOOR_ROWS
  const zones: OfficeRoomKey[] = []
  for (const key of OFFICE_ROOM_KEYS) {
    if ((extraRows[key] ?? 0) > extraIndex) zones.push(key)
  }
  return zones
}

/** The surface at one logical cell: a zone floor tile or the neutral CSS walkway. */
export function officeFloorSurface(
  row: number,
  col: number,
  extraRows: Partial<Record<OfficeRoomKey, number>> = {},
): OfficeFloorSurface {
  if (row >= 0 && row < OFFICE_FLOOR_ROWS) return officeZoneOfTile(row, col) ?? 'walkway'
  const extraIndex = row - OFFICE_FLOOR_ROWS
  if (extraIndex < 0) return 'walkway'
  for (const key of OFFICE_ROOM_KEYS) {
    if ((extraRows[key] ?? 0) <= extraIndex) continue
    const bounds = OFFICE_ZONE_BOUNDS[key]
    if (col >= bounds.colStart && col <= bounds.colEnd) return key
  }
  return 'walkway'
}

export interface OfficeGeometryBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface OfficeGeometryTile extends OfficeGeometryBox {
  readonly surface: OfficeFloorSurface
  readonly room: OfficeRoomKey | null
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

export interface OfficeFloorGeometry {
  readonly counts: Record<OfficeRoomKey, number>
  readonly firstRow: number
  readonly lastRow: number
  readonly rows: number
  readonly extraRows: Record<OfficeRoomKey, number>
  readonly tiles: OfficeGeometryTile[]
  readonly props: OfficeGeometryProp[]
  readonly agents: OfficeGeometryAgent[]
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
  const padTop = geometry.topPad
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
 * Every tile, prop and agent box is computed here, then the scene renderer and the
 * generated stylesheet read the same result. Agent placement is collision-based: a cell is
 * accepted only when its 96x96 sprite box intersects no prop or earlier agent. Crowded zones
 * append complete rows until every sprite has a safe cell. The rear row is floor-only, so
 * the plane's top padding can stay compact while still containing every sprite.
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
  const intersects = (left: OfficeGeometryBox, right: OfficeGeometryBox): boolean =>
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y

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
      // The rear row is floor-only; a sprite there would need more top padding than the
      // shared plane reserves.
      if (row === 0) return false
      const box = spriteBox(row, col)
      if (occupied.some((candidate) => intersects(box, candidate))) return false
      occupied.push(box)
      agents.push({ room, index: placed, cell: { row, col }, ...box })
      placed += 1
      return true
    }
    for (let row = Math.max(bounds.rowStart, 1); row <= bounds.rowEnd && placed < total; row += 1) {
      for (let col = bounds.colStart; col <= bounds.colEnd && placed < total; col += 1) tryPlace(row, col)
    }
    let extraIndex = 0
    // No fixed cutoff: keep appending complete rows until every sprite in this zone has a
    // safe cell. Each new row is farther from every existing box, so this always terminates.
    while (placed < total) {
      const row = officeExtraRow(room, extraIndex)
      for (let col = bounds.colStart; col <= bounds.colEnd && placed < total; col += 1) tryPlace(row, col)
      extraRows[room] = extraIndex + 1
      extraIndex += 1
    }
  }

  const firstRow = 0
  let lastRow = OFFICE_FLOOR_ROWS - 1
  for (const room of OFFICE_ROOM_KEYS) {
    lastRow = Math.max(lastRow, OFFICE_FLOOR_ROWS - 1 + extraRows[room])
  }

  const tiles: OfficeGeometryTile[] = []
  for (let row = firstRow; row <= lastRow; row += 1) {
    for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
      const surface = officeFloorSurface(row, col, extraRows)
      tiles.push({
        surface,
        room: surface === 'walkway' ? null : surface,
        row,
        col,
        ...tileBox(row, col),
      })
    }
  }

  const boxes: OfficeGeometryBox[] = [...tiles, ...props, ...agents]
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const box of boxes) {
    maxX = Math.max(maxX, box.x + box.width)
    maxY = Math.max(maxY, box.y + box.height)
  }
  if (boxes.length === 0) {
    maxX = 0
    maxY = 0
  }
  const naturalWidth = maxX + geometry.gutter * 2
  const width = Math.max(naturalWidth, geometry.minFloorWidth)
  const bounds: OfficeGeometryBox = {
    x: -geometry.gutter,
    y: -geometry.topPad,
    width,
    height: maxY + geometry.topPad,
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
function officeDoctorReport(slot: OfficeSnapshotSlot, strict = false): OfficeDoctorReport | null {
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
    // The questions use the strict path: a blank reason is malformed data, not evidence
    // that the audit is complete. The room/list views keep their existing behaviour.
    if (strict && reason.trim() === '') return null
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
  if (status === 'validated') return 'Validated'
  if (status === 'not-configured') return 'Not configured'
  if (status === 'identity-mismatch') return 'Identity mismatch'
  if (status === 'unavailable') return 'Unavailable'
  return 'Slot status unknown'
}

/** A blank slot reason is missing evidence, not an empty explanation. */
function officeSlotReason(slot: OfficeSnapshotSlot): string {
  if (slot.reason !== null && slot.reason.trim() !== '') return slot.reason
  return 'No reason was reported.'
}

interface OfficePlanPayload {
  warnings: string[]
  suggestions: Array<Record<string, unknown> & { id: string; title: string; detail: string }>
}

/**
 * A plan result is only usable when its payload has the shape the cards read. An `ok` source
 * with null or malformed data must not turn into an empty, complete plan.
 */
function officePlanPayload(slot: OfficeSnapshotSlot, strict = false): OfficePlanPayload | null {
  const data = officeRecord(slot.sources.plan.data)
  if (data === null || !Array.isArray(data.warnings) || !Array.isArray(data.suggestions)) return null
  const warnings: string[] = []
  for (const warning of data.warnings) {
    if (typeof warning !== 'string') return null
    // The questions use the strict path: a blank warning is malformed data, not a complete
    // plan. The room/list views keep their existing behaviour.
    if (strict && warning.trim() === '') return null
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

/** The bounded provider reference the portfolio `crew status --json` carries per row. */
export interface OfficeHandoffIssueRef {
  provider: string
  id: string
  key: string
  /**
   * GitHub only. The `owner/repo` parsed from the ticket URL, or null for a bare-number
   * reference that was resolved against the slot's own remote. Absent for other providers.
   */
  repository?: string | null
}

export interface OfficeHandoffTarget {
  slot: OfficeSlotName
  owner: string
  repo: string
  canonicalRoot: string
  ticket: OfficeHandoffIssueRef
  claimKey: string
  branch: string
  worktree: string
  liveness: OfficeLiveness
  snapshotAt: string
}

export interface OfficeHandoffClaimOption {
  key: string
  label: string
}

export interface OfficeHandoffDecision {
  eligible: boolean
  /** A plain-text reason when `eligible` is false. */
  reason: string | null
  target: OfficeHandoffTarget | null
}

export interface OfficeHandoffPreview {
  lines: string[]
  prompt: string
  openCommands: OfficeHandoffCommand[]
}

const OFFICE_HANDOFF_REF_MAX = 200
const OFFICE_HANDOFF_PATH_MAX = 4096

/**
 * A bounded ticket-ref field. The CLI already bounds these; a hostile snapshot may not.
 * C0, DEL, C1 and the Unicode line/paragraph separators are refused so a field cannot
 * introduce a new prompt line.
 */
function officeHandoffRefField(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '' || value.length > OFFICE_HANDOFF_REF_MAX) return null
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return null
  return value
}

/** A readable claim field. Display escaping happens only when it is rendered. */
function officeHandoffField(value: unknown, max: number = OFFICE_HANDOFF_REF_MAX): string | null {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) return null
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return null
  return value
}

function officeHandoffIssueRef(value: unknown): OfficeHandoffIssueRef | null {
  const record = officeRecord(value)
  if (record === null) return null
  const provider = officeHandoffRefField(record.provider)
  const id = officeHandoffRefField(record.id)
  const key = officeHandoffRefField(record.key)
  if (provider === null || id === null || key === null) return null
  if (record.repository === undefined) return { provider, id, key }
  if (record.repository === null) return { provider, id, key, repository: null }
  const repository = officeHandoffRefField(record.repository)
  if (repository === null) return null
  return { provider, id, key, repository }
}

/**
 * Issue-ownership rule for Phase B.
 *
 * The row comes from the slot's own registry, and the slot's configured root and origin
 * were validated by the CLI before the snapshot was built; ownership is therefore never
 * inferred from the claim key. A GitHub reference is accepted only when its shape is
 * internally consistent with the GitHub provider (the id is all digits and the key is
 * exactly `gh-<id>`) and its repository agrees with the slot identity.
 *
 * A string repository must equal the slot's configured owner/repo (case-insensitive).
 * A null repository is the CLI's explicit marker for a bare-number reference: no URL was
 * available, so the CLI resolved the number against the slot's own remote. That is the
 * trust basis for accepting it as the slot's issue. A missing or other-typed repository
 * is malformed and refused. A local reference is accepted from that same slot registry.
 * Any other provider (for example `jira`) is unsupported, which disables the hand-off
 * with a reason rather than guessing an owner.
 */
function officeHandoffOwnershipReason(ref: OfficeHandoffIssueRef, slotName: OfficeSlotName): string | null {
  if (ref.provider === 'github') {
    if (!/^\d+$/.test(ref.id)) return 'The GitHub issue id is not numeric, so ownership cannot be verified.'
    if (ref.key !== `gh-${ref.id}`) {
      return 'The GitHub issue key does not match its id, so ownership cannot be verified.'
    }
    if (typeof ref.repository === 'string') {
      const identity = OFFICE_SLOT_IDENTITIES[slotName]
      const expected = `${identity.owner}/${identity.repo}`
      if (ref.repository.toLowerCase() !== expected.toLowerCase()) {
        return `The issue belongs to another repository (${ref.repository}), so the hand-off is disabled.`
      }
      return null
    }
    if (ref.repository === null) return null
    return 'The GitHub issue repository is malformed, so ownership cannot be verified.'
  }
  if (ref.provider === 'local') return null
  return `The issue provider "${ref.provider}" is not supported by the Office hand-off, so ownership cannot be verified.`
}

/** Readable registered claims for one slot, in the cached crew-status order. */
export function officeHandoffClaims(snapshot: OfficeSnapshot, slotName: OfficeSlotName): OfficeHandoffClaimOption[] {
  const slot = snapshot.slots.find((candidate) => candidate.name === slotName)
  if (slot === undefined || slot.sources.crewStatus.status !== 'ok') return []
  const data = officeRecord(slot.sources.crewStatus.data)
  const crew = data === null ? null : data.crew
  if (!Array.isArray(crew)) return []
  const options: OfficeHandoffClaimOption[] = []
  const seen = new Set<string>()
  for (const value of crew) {
    const claim = officeRecord(value)
    if (claim === null) continue
    const key = officeHandoffField(claim.key)
    if (key === null || seen.has(key)) continue
    seen.add(key)
    const branch = officeHandoffField(claim.branch)
    options.push({
      key,
      label: branch === null ? key : `${officeHandoffDisplay(key)} (${officeHandoffDisplay(branch)})`,
    })
  }
  return options
}

/**
 * Decide whether one slot and one registered claim may be previewed and copied.
 *
 * Liveness and the snapshot time are displayed as facts but do not on their own refuse a
 * hand-off. Everything that could make the target ambiguous does: an unvalidated slot or
 * missing root, an unreadable or malformed crew source, a missing row or worktree, an
 * unavailable membership check, and a missing, unsupported or inconsistent issue reference.
 */
export function officeHandoffDecision(
  snapshot: OfficeSnapshot,
  slotName: OfficeSlotName,
  claimKey: string,
): OfficeHandoffDecision {
  const refuse = (reason: string): OfficeHandoffDecision => ({ eligible: false, reason, target: null })
  const slot = snapshot.slots.find((candidate) => candidate.name === slotName)
  if (slot === undefined) return refuse('That slot is not one of the three fixed Office slots.')
  if (slot.status !== 'validated') {
    return refuse(`The slot is not validated (${officeSlotStatusText(slot.status)}): ${officeSlotReason(slot)}`)
  }
  if (slot.canonicalRoot === null || slot.canonicalRoot === '') {
    return refuse('The slot has no validated repository root, so the hand-off is disabled.')
  }
  const canonicalRoot = officeHandoffField(slot.canonicalRoot, OFFICE_HANDOFF_PATH_MAX)
  if (canonicalRoot === null) {
    return refuse('The slot has no validated repository root, so the hand-off is disabled.')
  }
  const source = slot.sources.crewStatus
  if (source.status !== 'ok') return refuse(officeQuestionSourceReason(source, 'crew status'))
  const data = officeRecord(source.data)
  const crew = data === null ? null : data.crew
  if (!Array.isArray(crew)) {
    return refuse('The crew status payload has no readable claim list, so the hand-off is disabled.')
  }
  if (crew.length === 0) return refuse('This slot has no registered claims.')
  const selectedKey = officeHandoffField(claimKey)
  if (selectedKey === null) return refuse('Choose a registered claim from this slot.')
  let claim: Record<string, unknown> | null = null
  for (const value of crew) {
    const candidate = officeRecord(value)
    if (candidate !== null && candidate.key === selectedKey) {
      claim = candidate
      break
    }
  }
  if (claim === null) {
    return refuse("The selected claim is not registered in this slot's crew status.")
  }
  const key = officeHandoffField(claim.key)
  const branch = officeHandoffField(claim.branch)
  const worktree = officeHandoffField(claim.worktree, OFFICE_HANDOFF_PATH_MAX)
  if (key === null || branch === null || worktree === null) {
    return refuse('The selected claim row is missing a readable key, branch or worktree.')
  }
  if (claim.present !== true) return refuse('The selected claim worktree is not present, so the hand-off is disabled.')
  if (claim.worktreeMembership !== 'verified') {
    const detail = officeText(claim.worktreeMembershipReason).trim()
    return refuse(
      `Worktree membership is unavailable, so the hand-off is disabled${detail === '' ? '.' : `: ${detail}`}`,
    )
  }
  const ticket = officeHandoffIssueRef(claim.ticketRef)
  if (ticket === null) {
    return refuse('The selected claim has no readable issue reference, so ownership cannot be verified.')
  }
  const ownership = officeHandoffOwnershipReason(ticket, slotName)
  if (ownership !== null) return refuse(ownership)
  const identity = OFFICE_SLOT_IDENTITIES[slotName]
  return {
    eligible: true,
    reason: null,
    target: {
      slot: slotName,
      owner: identity.owner,
      repo: identity.repo,
      canonicalRoot,
      ticket,
      claimKey: key,
      branch,
      worktree,
      liveness: officeLiveness(claim.agentAlive),
      snapshotAt: snapshot.snapshotAt,
    },
  }
}

/** The fixed plain-text prompt. It names ids and paths only, never issue title or body. */
export function officeHandoffPrompt(target: OfficeHandoffTarget): string {
  return [
    'Continue work in the existing Anvil claim.',
    '',
    `Repository: ${target.owner}/${target.repo}`,
    `Repository root: ${target.canonicalRoot}`,
    `Issue: ${target.ticket.provider}:${target.ticket.key} (id ${target.ticket.id})`,
    `Claim: ${target.claimKey}`,
    `Branch: ${target.branch}`,
    `Worktree: ${target.worktree}`,
    '',
    'Start here:',
    '1. Read .anvil/ticket.md for the task, acceptance criteria, and repository verify commands.',
    '2. Read the repository AGENTS.md if there is one; it still applies.',
    '',
    'When finished:',
    '- Run the verify commands from .anvil/ticket.md.',
    '- Commit your work.',
    '- Do not push, open a pull request, or release the worktree; a human runs anvil ship.',
    '- If blocked, say so rather than guessing.',
  ].join('\n')
}

/**
 * The three manual "open OpenCode here" forms, shown beside but never inside the prompt.
 *
 * They reuse the Work hand-off's quoting helpers and never add `--dir`, `--worktree` or
 * `--auto`. The browser runs none of them. When cmd.exe cannot represent the path safely,
 * no command is shown and the notice tells the operator to navigate manually.
 */
export function officeOpenCommands(worktree: string): OfficeHandoffCommand[] {
  const commands: OfficeHandoffCommand[] = []
  const posix = officePosixQuote(worktree)
  commands.push({
    shell: 'POSIX shell',
    command: posix === null ? null : `cd ${posix} && opencode`,
    notice:
      posix === null
        ? 'This path contains control characters and cannot be shown as a safe POSIX shell command; navigate to the worktree manually.'
        : null,
  })
  const powershell = officePowershellQuote(worktree)
  commands.push({
    shell: 'PowerShell',
    command: powershell === null ? null : `Set-Location -LiteralPath ${powershell}; opencode`,
    notice:
      powershell === null
        ? 'This path contains control characters and cannot be shown as a safe PowerShell command; navigate to the worktree manually.'
        : null,
  })
  const cmd = officeCmdQuote(worktree)
  commands.push({
    shell: 'cmd.exe',
    command: cmd === null ? null : `cd /d ${cmd} && opencode`,
    notice:
      cmd === null
        ? 'This path cannot be safely quoted for cmd.exe; navigate to the worktree manually and run opencode.'
        : null,
  })
  return commands
}

export function officeHandoffPreview(target: OfficeHandoffTarget): OfficeHandoffPreview {
  return {
    lines: [
      `Repository: ${target.slot} (${target.owner}/${target.repo})`,
      `Repository root (validated at snapshot time): ${officeHandoffDisplay(target.canonicalRoot)}`,
      `Issue: ${officeHandoffDisplay(target.ticket.provider)}:${officeHandoffDisplay(target.ticket.key)} (id ${officeHandoffDisplay(target.ticket.id)})`,
      `Claim: ${officeHandoffDisplay(target.claimKey)}`,
      `Branch: ${officeHandoffDisplay(target.branch)}`,
      `Worktree: ${officeHandoffDisplay(target.worktree)}`,
      `Snapshot time: ${target.snapshotAt}`,
      `Agent liveness: ${officeLivenessText(target.liveness)}`,
      'Worktree membership: verified',
    ],
    prompt: officeHandoffPrompt(target),
    openCommands: officeOpenCommands(target.worktree),
  }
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

/** The closed Phase A question catalogue. There is deliberately no free-text question. */
export const OFFICE_QUESTIONS = Object.freeze([
  { id: 'audit-incomplete', text: 'Which slots have an incomplete doctor audit?' },
  { id: 'plan-partial', text: 'Which slot plans are partial?' },
  { id: 'claim-orphaned', text: 'Which registered claims are marked orphaned?' },
  { id: 'claim-liveness-unknown', text: 'Which claims have unknown recorded-PID liveness?' },
] as const)

export type OfficeQuestionId = (typeof OFFICE_QUESTIONS)[number]['id']
export type OfficeQuestionScope = 'all' | OfficeSlotName
export type OfficeQuestionStatus = 'finding' | 'none' | 'unknown'

export interface OfficeQuestionProvenance {
  /** The captured CLI argv joined into one readable line, or an explicit not-run notice. */
  command: string
  /** The validated canonical root, or an explicit no-validated-root notice. */
  root: string
}

export interface OfficeQuestionSlotAnswer {
  slot: OfficeSlotName
  status: OfficeQuestionStatus
  /** False when unreadable entries could hide a match, even if some findings are shown. */
  complete: boolean
  lines: string[]
  provenance: OfficeQuestionProvenance
}

export interface OfficeQuestionAnswer {
  /** The requested id. It can be an unsupported string when the answer is unknown. */
  questionId: string
  question: string
  scope: OfficeQuestionScope
  snapshotAt: string
  summaryStatus: OfficeQuestionStatus
  summary: string
  slots: OfficeQuestionSlotAnswer[]
}

function officeQuestionText(questionId: OfficeQuestionId): string {
  for (const question of OFFICE_QUESTIONS) {
    if (question.id === questionId) return question.text
  }
  return ''
}

function officeQuestionSource(slot: OfficeSnapshotSlot, questionId: OfficeQuestionId) {
  if (questionId === 'audit-incomplete') return slot.sources.doctor
  if (questionId === 'plan-partial') return slot.sources.plan
  return slot.sources.crewStatus
}

function officeQuestionSourceLabel(questionId: OfficeQuestionId): string {
  if (questionId === 'audit-incomplete') return 'doctor'
  if (questionId === 'plan-partial') return 'plan'
  return 'crew status'
}

function officeQuestionCommand(source: OfficeSnapshotSlot['sources']['doctor']): string {
  if (source.status === 'not-run') return 'source did not run'
  const command = officeArgv(source.argv)
  return command === '' ? 'command not recorded' : command
}

function officeQuestionRoot(slot: OfficeSnapshotSlot): string {
  return slot.status === 'validated' && slot.canonicalRoot !== null && slot.canonicalRoot !== ''
    ? slot.canonicalRoot
    : 'no validated root'
}

function officeQuestionProvenance(slot: OfficeSnapshotSlot, questionId: OfficeQuestionId): OfficeQuestionProvenance {
  return {
    command: officeQuestionCommand(officeQuestionSource(slot, questionId)),
    root: officeQuestionRoot(slot),
  }
}

function officeQuestionUnknown(
  slot: OfficeSnapshotSlot,
  questionId: OfficeQuestionId,
  lines: string[],
): OfficeQuestionSlotAnswer {
  return {
    slot: slot.name,
    status: 'unknown',
    complete: false,
    lines,
    provenance: officeQuestionProvenance(slot, questionId),
  }
}

function officeQuestionSourceReason(source: OfficeSnapshotSlot['sources']['doctor'], label: string): string {
  if (source.status === 'not-run') return `The ${label} source did not run.`
  return source.error ?? `The ${label} source failed without a reason.`
}

function officeQuestionClaims(slot: OfficeSnapshotSlot, questionId: OfficeQuestionId): OfficeQuestionSlotAnswer {
  const source = slot.sources.crewStatus
  if (source.status !== 'ok') {
    return officeQuestionUnknown(slot, questionId, [officeQuestionSourceReason(source, 'crew status')])
  }

  const data = officeRecord(source.data)
  const crew = data === null ? null : data.crew
  if (!Array.isArray(crew)) {
    return officeQuestionUnknown(slot, questionId, [
      'The crew status payload has no readable claim list, so this result is unknown.',
    ])
  }

  const findings: string[] = []
  let invalid = 0
  for (const value of crew) {
    const claim = officeRecord(value)
    if (claim === null) {
      invalid += 1
      continue
    }
    // Match the `crew status --json` row shape for the question being asked. A row that
    // cannot answer this question may hide a match, so it belongs in the unknown remainder.
    const key = claim.key
    const branch = claim.branch
    const readableIdentity =
      typeof key === 'string' && key.trim() !== '' && typeof branch === 'string' && branch.trim() !== ''
    const readableQuestion =
      questionId === 'claim-orphaned'
        ? typeof claim.orphaned === 'boolean'
        : claim.agentAlive === null || typeof claim.agentAlive === 'boolean'
    if (!readableIdentity || !readableQuestion) {
      invalid += 1
      continue
    }
    const label = `Claim ${key} (${branch})`
    if (questionId === 'claim-orphaned') {
      if (claim.orphaned === true) findings.push(label)
    } else if (officeLiveness(claim.agentAlive) === 'unknown') {
      findings.push(`${label}: recorded-PID liveness is unknown.`)
    }
  }

  const lines = findings.slice()
  if (invalid > 0) {
    lines.push(
      `Unknown remainder: ${invalid} of ${crew.length} claim entries were not readable, so this result may be incomplete.`,
    )
  }
  let status: OfficeQuestionStatus = 'none'
  if (findings.length > 0) status = 'finding'
  else if (invalid > 0) status = 'unknown'
  return {
    slot: slot.name,
    status,
    complete: invalid === 0,
    lines,
    provenance: officeQuestionProvenance(slot, questionId),
  }
}

function officeQuestionSlotAnswer(slot: OfficeSnapshotSlot, questionId: OfficeQuestionId): OfficeQuestionSlotAnswer {
  if (slot.status !== 'validated') {
    return officeQuestionUnknown(slot, questionId, [`${officeSlotStatusText(slot.status)}: ${officeSlotReason(slot)}`])
  }
  if (slot.canonicalRoot === null || slot.canonicalRoot === '') {
    return officeQuestionUnknown(slot, questionId, ['No validated root was recorded for this slot.'])
  }

  const source = officeQuestionSource(slot, questionId)
  if (source.status !== 'ok') {
    return officeQuestionUnknown(slot, questionId, [
      officeQuestionSourceReason(source, officeQuestionSourceLabel(questionId)),
    ])
  }

  if (questionId === 'audit-incomplete') {
    const report = officeDoctorReport(slot, true)
    if (report === null) {
      return officeQuestionUnknown(slot, questionId, [
        'Audit completeness is unknown because the doctor data is malformed.',
      ])
    }
    const lines = report.degraded.map((reason) => `Audit incomplete: ${reason}`)
    return {
      slot: slot.name,
      status: lines.length > 0 ? 'finding' : 'none',
      complete: true,
      lines,
      provenance: officeQuestionProvenance(slot, questionId),
    }
  }

  if (questionId === 'plan-partial') {
    const plan = officePlanPayload(slot, true)
    if (plan === null) {
      return officeQuestionUnknown(slot, questionId, [
        'Plan completeness is unknown because the plan data is malformed.',
      ])
    }
    const lines = plan.warnings.map((warning) => `Plan partial: ${warning}`)
    return {
      slot: slot.name,
      status: lines.length > 0 ? 'finding' : 'none',
      complete: true,
      lines,
      provenance: officeQuestionProvenance(slot, questionId),
    }
  }

  return officeQuestionClaims(slot, questionId)
}

/**
 * Answer one closed Phase A question from one snapshot generation.
 *
 * The function is pure and deterministic: it reads only the passed snapshot, preserves the
 * fixed board order and source order, and never turns missing, failed or malformed source
 * data into an empty result. It never refreshes, runs a command or calls a model.
 */
export function answerOfficeQuestion(
  snapshot: OfficeSnapshot,
  questionId: OfficeQuestionId | string,
  scope: OfficeQuestionScope = 'all',
): OfficeQuestionAnswer {
  let selected: (typeof OFFICE_QUESTIONS)[number] | null = null
  for (const question of OFFICE_QUESTIONS) {
    if (question.id === questionId) selected = question
  }
  if (selected === null) {
    // An unrecognized id is an unsupported question, not a silent request for Q1. The
    // browser path reports this answer instead of throwing.
    const unsupported = String(questionId)
    return {
      questionId: unsupported,
      question: `Unsupported question id: ${unsupported}`,
      scope,
      snapshotAt: snapshot.snapshotAt,
      summaryStatus: 'unknown',
      summary: `The question id "${unsupported}" is not supported, so no answer is available.`,
      slots: [],
    }
  }
  const slots = officeOrderedSlots(snapshot).filter((slot) => scope === 'all' || slot.name === scope)
  const answers = slots.map((slot) => officeQuestionSlotAnswer(slot, selected.id))

  let anyFinding = false
  let anyUnknown = answers.length === 0
  for (const answer of answers) {
    if (answer.status === 'finding') anyFinding = true
    if (answer.status === 'unknown' || !answer.complete) anyUnknown = true
  }

  let summaryStatus: OfficeQuestionStatus = 'none'
  if (anyFinding) summaryStatus = 'finding'
  else if (anyUnknown) summaryStatus = 'unknown'

  let summary: string
  if (anyFinding) {
    summary = anyUnknown
      ? 'Findings are listed below, but some data is unknown, so this is not a complete result.'
      : 'Findings are listed below; every relevant source is complete.'
  } else if (anyUnknown) {
    summary = 'Some data is unknown, so no complete "none" answer is available.'
  } else {
    // The renderer prefixes the status word ("None: ..."), so the summary itself must not
    // repeat it.
    summary = 'every relevant source of every scoped slot is complete and no match was found.'
  }

  return {
    questionId: selected.id,
    question: officeQuestionText(selected.id),
    scope,
    snapshotAt: snapshot.snapshotAt,
    summaryStatus,
    summary,
    slots: answers,
  }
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
  // Slot-level facts render once per slot, and every slot card comes before any suggestion
  // card: with 13 suggestions for one repository, per-suggestion copies of the same twelve
  // lines buried the next slot seven screens down (ADR-0028 amendment, 2026-12-16).
  const slotItems: OfficeViewItem[] = []
  const suggestionItems: OfficeViewItem[] = []
  for (const slot of officeOrderedSlots(snapshot)) {
    const degradedLines = officeDegradedLines(slot)
    const degraded = degradedLines.length > 0
    if (slot.status !== 'validated' || slot.canonicalRoot === null) {
      slotItems.push(
        officeItem({
          kind: 'status',
          title: `${slot.name}: ${officeSlotStatusText(slot.status)}`,
          lines: [
            `Repository: ${slot.name}`,
            `Snapshot: ${slot.sources.plan.snapshotAt}`,
            `Status: ${officeSlotStatusText(slot.status)}`,
            `Reason: ${officeSlotReason(slot)}`,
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
      slotItems.push(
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
      slotItems.push(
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
      slotItems.push(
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

    // One card carries every fact that is the same for all of this slot's suggestions.
    slotItems.push(
      officeItem({
        kind: 'slot',
        title: `${slot.name}: ${partial ? 'partial plan' : 'plan'} — ${suggestions.length} recommendation${suggestions.length === 1 ? '' : 's'}`,
        lines: [
          `Repository: ${slot.name}`,
          `Snapshot: ${snapshotAt}`,
          `Plan: ${partial ? 'partial' : 'complete'}`,
          ...(partial ? [`Warnings: ${warnings.join('; ')}`] : []),
          `Read command: ${officeArgv(source.argv)}`,
          `Checkout root: ${officeHandoffDisplay(officeText(source.cwd))}`,
          'Context: the office clears Git repository-selection overrides and applies its read restrictions.',
          officeGradeLine(slot),
          ...degradedLines,
          ...handoff,
        ],
        status: partial ? 'partial' : 'recommendation',
        sprites: ['presidencyTaskBoard'],
        slot: slot.name,
        degraded,
        planState: partial ? 'partial' : 'recommendations',
      }),
    )
    for (const suggestion of suggestions) {
      const id = officeText(suggestion.id) || 'suggestion'
      const title = officeText(suggestion.title) || id
      const reason = officeText(suggestion.detail) || officeText(suggestion.why) || 'No reason was reported.'
      // Only what differs from the slot card: the unique reason and the id to rerun.
      suggestionItems.push(
        officeItem({
          kind: 'recommendation',
          title: `${slot.name}: ${title}`,
          lines: [`Reason: ${reason}`, `Suggestion: ${id}`],
          status: 'recommendation',
          sprites: ['presidencyTaskBoard'],
          slot: slot.name,
          degraded,
          planState: partial ? 'partial' : 'recommendations',
        }),
      )
    }
  }
  return slotItems.concat(suggestionItems)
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

export const OFFICE_CLIENT_FUNCTIONS = [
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
  officeZoneWidth,
  officeZoneReservedCells,
  officeZoneBaseCells,
  officeZoneAgentCells,
  officeZoneCapacity,
  officeZoneGrowsRear,
  officeExtraRow,
  officeExtraRowsNeeded,
  officeZonePlacements,
  officeFloorRowRange,
  officeFloorRowsNeeded,
  officeZonesOnRow,
  officeFloorSurface,
  officeFloorGeometry,
  officeFloorScrollOffset,
  officeDoctorReport,
  officeDoctorMalformed,
  officeGrade,
  officeDegraded,
  officeGradeLine,
  officeDegradedLines,
  officeSlotStatusText,
  officeSlotReason,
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
  officeHandoffRefField,
  officeHandoffField,
  officeHandoffIssueRef,
  officeHandoffOwnershipReason,
  officeHandoffClaims,
  officeHandoffDecision,
  officeHandoffPrompt,
  officeOpenCommands,
  officeHandoffPreview,
  officeItem,
  officeOrderedSlots,
  officeQuestionText,
  officeQuestionSource,
  officeQuestionSourceLabel,
  officeQuestionCommand,
  officeQuestionRoot,
  officeQuestionProvenance,
  officeQuestionUnknown,
  officeQuestionSourceReason,
  officeQuestionClaims,
  officeQuestionSlotAnswer,
  answerOfficeQuestion,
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
export const OFFICE_CLIENT_CONSTANTS = [
  `const OFFICE_SLOT_NAMES = ${JSON.stringify(OFFICE_SLOT_NAMES)};`,
  `const OFFICE_SLOT_IDENTITIES = ${JSON.stringify(OFFICE_SLOT_IDENTITIES)};`,
  `const OFFICE_HANDOFF_REF_MAX = ${JSON.stringify(OFFICE_HANDOFF_REF_MAX)};`,
  `const OFFICE_HANDOFF_PATH_MAX = ${JSON.stringify(OFFICE_HANDOFF_PATH_MAX)};`,
  `const OFFICE_QUESTIONS = ${JSON.stringify(OFFICE_QUESTIONS)};`,
  `const OFFICE_DOCTOR_GRADES = ${JSON.stringify(OFFICE_DOCTOR_GRADES)};`,
  `const OFFICE_ROOM_KEYS = ${JSON.stringify(OFFICE_ROOM_KEYS)};`,
  `const OFFICE_ROOM_LABELS = ${JSON.stringify(OFFICE_ROOM_LABELS)};`,
  `const OFFICE_ROOM_FLOOR_SLOTS = ${JSON.stringify(OFFICE_ROOM_FLOOR_SLOTS)};`,
  `const OFFICE_ZONE_BOUNDS = ${JSON.stringify(OFFICE_ZONE_BOUNDS)};`,
  `const OFFICE_ZONE_PROP_SLOTS = ${JSON.stringify(OFFICE_ZONE_PROP_SLOTS)};`,
  `const OFFICE_PROP_PLACEMENTS = ${JSON.stringify(OFFICE_PROP_PLACEMENTS)};`,
  `const OFFICE_ZONE_FOCUS_CELLS = ${JSON.stringify(OFFICE_ZONE_FOCUS_CELLS)};`,
  `const OFFICE_FLOOR_COLUMNS = ${JSON.stringify(OFFICE_FLOOR_COLUMNS)};`,
  `const OFFICE_FLOOR_ROWS = ${JSON.stringify(OFFICE_FLOOR_ROWS)};`,
  `const OFFICE_GEOMETRY = ${JSON.stringify(OFFICE_GEOMETRY)};`,
  `const OFFICE_HOSTED_CI_LABEL = ${JSON.stringify(OFFICE_HOSTED_CI_LABEL)};`,
  `const OFFICE_FALLBACK_NOTICE = ${JSON.stringify(OFFICE_FALLBACK_NOTICE)};`,
]
