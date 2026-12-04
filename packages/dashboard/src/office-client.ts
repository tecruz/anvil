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

export function officeSpriteClass(slotName: string): string {
  const kebab = slotName.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
  return `sprite-${kebab}`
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

    for (const value of crew) {
      const claim = officeRecord(value)
      if (claim === null) continue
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
  officeSpriteClass,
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
    for (const room of view.rooms) {
      const section = make('section', `office-room office-room-${room.key}`)
      section.id = `room-${room.key}`
      const headingId = `room-${room.key}-heading`
      section.setAttribute('aria-labelledby', headingId)
      const heading = make('h2', 'office-room-heading', room.visualLabel)
      heading.id = headingId
      section.appendChild(heading)

      const floor = make(
        'span',
        `office-floor ${officeSpriteClass(`floor${room.key.charAt(0).toUpperCase()}${room.key.slice(1)}`)}`,
      )
      floor.setAttribute('aria-hidden', 'true')
      section.appendChild(floor)

      const scroll = make('div', 'office-room-scroll')
      scroll.setAttribute('tabindex', '-1')
      if (room.items.length === 0) {
        scroll.appendChild(make('p', 'office-empty', room.emptyText ?? 'No item is available.'))
      }
      for (const item of room.items) {
        const card = make('article', 'office-card')
        card.setAttribute('tabindex', '0')
        card.setAttribute('aria-label', `${room.label}: ${item.title}`)
        const cardHeading = make('h3', 'office-card-heading', item.title)
        card.appendChild(cardHeading)
        for (const line of item.lines) card.appendChild(make('p', 'office-card-line', line))
        if (item.sprites.length > 0) {
          const sprites = make('div', 'office-sprites')
          sprites.setAttribute('aria-hidden', 'true')
          for (const sprite of item.sprites) {
            const spriteNode = make('span', `office-sprite ${officeSpriteClass(sprite)}`)
            spriteNode.setAttribute('aria-hidden', 'true')
            sprites.appendChild(spriteNode)
          }
          card.appendChild(sprites)
        }
        scroll.appendChild(card)
      }
      section.appendChild(scroll)
      target.appendChild(section)
    }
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
