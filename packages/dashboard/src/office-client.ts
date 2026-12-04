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
  sharedDesk: { room: 'presidency', row: 3, col: 6 },
  sharedChair: { room: 'presidency', row: 4, col: 7 },
  dressingRoomLockers: { room: 'dressingRoom', row: 4, col: 1 },
  medicalCot: { room: 'medical', row: 4, col: 11 },
  youthAcademyCones: { room: 'youthAcademy', row: 8, col: 6 },
})

/** The cell where a zone's always-visible floor label sits. */
export const OFFICE_ZONE_LABEL_CELLS = Object.freeze({
  presidency: { row: 0, col: 5 },
  dressingRoom: { row: 3, col: 1 },
  medical: { row: 3, col: 11 },
  youthAcademy: { row: 7, col: 6 },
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

function officeGrade(slot: OfficeSnapshotSlot): string | null {
  const source = slot.sources.doctor
  if (source.status !== 'ok') return null
  const data = officeRecord(source.data)
  return data !== null && typeof data.grade === 'string' ? data.grade : null
}

function officeDegraded(slot: OfficeSnapshotSlot): string[] {
  const source = slot.sources.doctor
  if (source.status !== 'ok') return []
  const data = officeRecord(source.data)
  return data === null
    ? []
    : officeArray(data.degraded)
        .map(officeReason)
        .filter((line) => line !== '')
}

function officeGradeLine(slot: OfficeSnapshotSlot): string {
  const grade = officeGrade(slot)
  if (grade === null) {
    const error = slot.sources.doctor.error
    return error === null ? 'Doctor grade: unavailable' : `Doctor grade: unavailable (${error})`
  }
  return `Doctor grade: ${grade}`
}

function officeDegradedLines(slot: OfficeSnapshotSlot): string[] {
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

function officePresidencyItems(snapshot: OfficeSnapshot): OfficeViewItem[] {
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
            `Checkout root: ${officeText(source.cwd)}`,
            'Context: the office clears Git repository-selection overrides and applies its read restrictions.',
            officeGradeLine(slot),
            ...degradedLines,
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
): OfficeViewModel {
  const itemsByRoom: Record<OfficeRoomKey, OfficeViewItem[]> = {
    presidency: officePresidencyItems(snapshot),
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
  officeGrade,
  officeDegraded,
  officeGradeLine,
  officeDegradedLines,
  officeSlotStatusText,
  officePlanPayload,
  officeArgv,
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

  function renderScene(view: OfficeViewModel): void {
    const target = document.getElementById('office-rooms')
    if (target === null) return
    target.replaceChildren()

    // One plane for the whole office. Rows flow vertically; each row is staggered by a
    // CSS class, so extra rows need no new per-element geometry.
    const counts: Partial<Record<OfficeRoomKey, number>> = {}
    const extraRows: Record<OfficeRoomKey, number> = {
      presidency: 0,
      dressingRoom: 0,
      medical: 0,
      youthAcademy: 0,
    }
    const placements: Record<OfficeRoomKey, OfficeCell[]> = {
      presidency: [],
      dressingRoom: [],
      medical: [],
      youthAcademy: [],
    }
    for (const room of view.rooms) {
      counts[room.key] = room.items.length
      extraRows[room.key] = officeExtraRowsNeeded(room.key, room.items.length)
      placements[room.key] = officeZonePlacements(room.key, room.items.length)
    }

    const viewport = make('div', 'office-floor-viewport')
    const plane = make('div', 'office-floor-plane')
    const rows: Record<number, OfficeClientElement> = {}
    const range = officeFloorRowRange(counts)
    for (let row = range.firstRow; row <= range.lastRow; row += 1) {
      const rowNode = make(
        'div',
        `office-floor-row office-floor-row-${row} office-floor-row-${Math.abs(row % 2) === 1 ? 'odd' : 'even'}`,
      )
      for (const zone of officeZonesOnRow(row, extraRows)) {
        const bounds = OFFICE_ZONE_BOUNDS[zone]
        for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) {
          const tile = make(
            'span',
            `office-tile office-cell-r${row}-c${col} office-col-${col} ${officeTileClass(zone)}`,
          )
          tile.setAttribute('aria-hidden', 'true')
          rowNode.appendChild(tile)
        }
      }
      plane.appendChild(rowNode)
      rows[row] = rowNode
    }

    for (const room of view.rooms) {
      for (const prop of OFFICE_ZONE_PROP_SLOTS[room.key]) {
        const propNode = make('span', `office-prop ${officePropClass(room.key, prop)} ${officeSpriteClass(prop)}`)
        propNode.setAttribute('aria-hidden', 'true')
        plane.appendChild(propNode)
      }
    }

    for (const room of view.rooms) {
      const cells = placements[room.key]
      for (let index = 0; index < room.items.length; index += 1) {
        const item = room.items[index]
        if (item === undefined || item.liveness === null) continue
        const cell = cells[index]
        if (cell === undefined) continue
        const sprite = officeLivenessSprite(item.liveness)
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
        rows[cell.row]?.appendChild(agent)
      }
    }

    for (const room of view.rooms) {
      const label = make('span', `office-zone-label office-zone-label-${officeKebab(room.key)}`, room.visualLabel)
      plane.appendChild(label)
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
      for (const item of room.items) {
        const card = make('article', 'office-card')
        card.setAttribute('tabindex', '0')
        card.setAttribute('aria-label', `${room.label}: ${item.title}`)
        const cardHeading = make('h3', 'office-card-heading', item.title)
        card.appendChild(cardHeading)
        for (const line of item.lines) card.appendChild(make('p', 'office-card-line', line))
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
  `const OFFICE_ROOM_KEYS = ${JSON.stringify(OFFICE_ROOM_KEYS)};`,
  `const OFFICE_ROOM_LABELS = ${JSON.stringify(OFFICE_ROOM_LABELS)};`,
  `const OFFICE_ROOM_FLOOR_SLOTS = ${JSON.stringify(OFFICE_ROOM_FLOOR_SLOTS)};`,
  `const OFFICE_ZONE_BOUNDS = ${JSON.stringify(OFFICE_ZONE_BOUNDS)};`,
  `const OFFICE_ZONE_PROP_SLOTS = ${JSON.stringify(OFFICE_ZONE_PROP_SLOTS)};`,
  `const OFFICE_PROP_PLACEMENTS = ${JSON.stringify(OFFICE_PROP_PLACEMENTS)};`,
  `const OFFICE_ZONE_LABEL_CELLS = ${JSON.stringify(OFFICE_ZONE_LABEL_CELLS)};`,
  `const OFFICE_FLOOR_COLUMNS = ${JSON.stringify(OFFICE_FLOOR_COLUMNS)};`,
  `const OFFICE_FLOOR_ROWS = ${JSON.stringify(OFFICE_FLOOR_ROWS)};`,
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
