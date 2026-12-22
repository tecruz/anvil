/**
 * The Office view model, text equivalent and fallback state machine. These are the same
 * function sources serialized into `/app.js`; no browser or DOM library is needed here.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import {
  assignOfficeRooms,
  buildOfficeView,
  buildOfficeViewModel,
  initialOfficeImageState,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_CSS,
  OFFICE_FALLBACK_NOTICE,
  OFFICE_FLOOR_COLUMNS,
  OFFICE_FLOOR_ROWS,
  OFFICE_GEOMETRY,
  OFFICE_HOSTED_CI_LABEL,
  OFFICE_HTML,
  OFFICE_MIN_FLOOR_WIDTH,
  OFFICE_PROP_PLACEMENTS,
  OFFICE_ROOM_FLOOR_SLOTS,
  OFFICE_ROOM_KEYS,
  OFFICE_ROOM_LABELS,
  OFFICE_SLOT_NAMES,
  OFFICE_ZONE_BOUNDS,
  OFFICE_ZONE_PROP_SLOTS,
  type OfficePresentation,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
  type OfficeSourceResult,
  type OfficeSourceStatus,
  officeCardsForRoom,
  officeCardsForSlot,
  officeExtraRowsNeeded,
  officeFallbackState,
  officeFloorGeometry,
  officeFloorRowRange,
  officeFloorRowsNeeded,
  officeFloorScrollOffset,
  officeHandoffCommands,
  officeHandoffLines,
  officeImageStateAfter,
  officeKebab,
  officeLiveness,
  officeLivenessSprite,
  officeLivenessText,
  officePropClass,
  officeTileClass,
  officeZoneCapacity,
  officeZoneOfTile,
  officeZonePlacements,
  officeZonesOnRow,
} from '@anvil/dashboard'

const AT = '2026-12-03T10:00:00.000Z'

function result<T>(
  data: T | null,
  options: { status?: OfficeSourceStatus; error?: string | null } = {},
): OfficeSourceResult<T> {
  return {
    status: options.status ?? (data === null ? 'failed' : 'ok'),
    data,
    error: options.error ?? (data === null ? 'source failed' : null),
    argv: ['command'],
    cwd: '/repo',
    snapshotAt: AT,
  }
}

function slot(
  name: (typeof OFFICE_SLOT_NAMES)[number],
  options: {
    status?: OfficeSnapshotSlot['status']
    youthAcademy?: boolean
    doctor?: OfficeSourceResult
    plan?: OfficeSourceResult
    crewStatus?: OfficeSourceResult
    reason?: string | null
  } = {},
): OfficeSnapshotSlot {
  const status = options.status ?? 'validated'
  return {
    name,
    status,
    configuredRoot: status === 'not-configured' ? null : `/configured/${name}`,
    canonicalRoot: status === 'validated' ? `/canonical/${name}` : null,
    reason: options.reason ?? (status === 'validated' ? null : `${status} reason`),
    youthAcademy: options.youthAcademy ?? false,
    sources: {
      doctor: options.doctor ?? result({ grade: 'A', degraded: [] }),
      plan: options.plan ?? result({ warnings: [], suggestions: [] }),
      crewStatus: options.crewStatus ?? result({ crew: [] }),
    },
  }
}

function snapshot(slots: OfficeSnapshotSlot[], notices: string[] = []): OfficeSnapshot {
  return { schemaVersion: 1, snapshotAt: AT, slots, themeId: null, notices }
}

function fixture(): OfficeSnapshot {
  return snapshot(
    [
      slot('anvil', {
        doctor: result({ grade: 'A', degraded: [{ reason: 'could not read AGENTS.md' }] }),
        plan: result({ warnings: [], suggestions: [] }),
        crewStatus: result({ crew: [] }),
        youthAcademy: true,
      }),
      slot('CountryTracker', {
        doctor: result({ grade: 'D', degraded: [{ reason: 'could not read private/' }] }),
        plan: result({ warnings: ['global guidance ignored'], suggestions: [] }),
        crewStatus: result(null, { status: 'failed', error: 'crew status exploded' }),
      }),
      slot('cannon-clash', {
        doctor: result({ grade: 'F', degraded: [] }),
        plan: result(null, { status: 'failed', error: 'plan exploded' }),
        crewStatus: result({
          crew: [
            {
              key: 'alive-claim',
              branch: 'feat/a',
              worktree: '/w/a',
              state: 'active',
              agentAlive: true,
              orphaned: false,
            },
            {
              key: 'gone-claim',
              branch: 'feat/b',
              worktree: '/w/b',
              state: 'active',
              agentAlive: false,
              orphaned: false,
            },
            {
              key: 'unknown-claim',
              branch: 'feat/c',
              worktree: '/w/c',
              state: 'active',
              agentAlive: null,
              orphaned: true,
            },
          ],
        }),
      }),
    ],
    ['snapshot notice'],
  )
}

function themedSnapshot(): OfficeSnapshot & { presentation: OfficePresentation } {
  return {
    ...fixture(),
    presentation: {
      themeId: 'harbour',
      name: 'Harbour Lantern FC',
      labels: {
        presidency: 'The board',
        dressingRoom: 'The changing room',
        medical: 'Treatment room',
        youthAcademy: 'The academy',
      },
      notices: ['theme notice'],
    },
  }
}

function itemsText(items: Array<{ title: string; lines: string[] }>): string {
  return items.map((item) => `${item.title}\n${item.lines.join('\n')}`).join('\n\n')
}

/** The tiny inverse of the POSIX renderer, used to prove a root survives as one argument. */
function parsePosixRepo(command: string): string {
  const prefix = 'anvil dashboard --repo '
  assert.ok(command.startsWith(prefix), command)
  const quoted = command.slice(prefix.length)
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"), command)
  return quoted.slice(1, -1).replace(/'\\''/g, "'")
}

/** The tiny inverse of the PowerShell renderer. */
function parsePowershellRepo(command: string): string {
  const prefix = 'anvil dashboard --repo '
  assert.ok(command.startsWith(prefix), command)
  const quoted = command.slice(prefix.length)
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"), command)
  return quoted.slice(1, -1).replace(/''/g, "'")
}

/** The tiny inverse of the cmd.exe renderer, including its trailing-backslash doubling. */
function parseCmdRepo(command: string): string {
  const prefix = 'anvil dashboard --repo '
  assert.ok(command.startsWith(prefix), command)
  const quoted = command.slice(prefix.length)
  assert.ok(quoted.startsWith('"') && quoted.endsWith('"'), command)
  const inner = quoted.slice(1, -1)
  const trailing = /(\\+)$/.exec(inner)
  if (trailing === null) return inner
  const run = trailing[1] ?? ''
  return inner.slice(0, inner.length - run.length) + '\\'.repeat(run.length / 2)
}

class OfficeDomElement {
  children: OfficeDomElement[] = []
  attributes = new Map<string, string>()
  listeners: Record<string, Array<() => void>> = {}
  textContent = ''
  className = ''
  hidden = false
  disabled = false
  value = ''
  scrollTop = 0
  scrollLeft = 0
  clientWidth = 0
  clientHeight = 0
  scrollCalls: Array<{ block?: string; inline?: string; behavior?: string }> = []
  readonly tag: string
  private identifier = ''
  private openState = true
  private readonly register: (id: string, element: OfficeDomElement) => void

  constructor(tag: string, register: (id: string, element: OfficeDomElement) => void) {
    this.tag = tag
    this.register = register
  }

  get open(): boolean {
    return this.openState
  }

  set open(value: boolean) {
    if (value === this.openState) return
    this.openState = value
    for (const listener of this.listeners.toggle ?? []) listener()
  }

  get id(): string {
    return this.identifier
  }

  set id(value: string) {
    this.identifier = value
    if (value !== '') this.register(value, this)
  }

  appendChild(child: OfficeDomElement): OfficeDomElement {
    this.children.push(child)
    return child
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners[type] ?? []
    list.push(listener)
    this.listeners[type] = list
  }

  replaceChildren(...children: OfficeDomElement[]): void {
    this.children = children
  }

  scrollIntoView(options?: { block?: string; inline?: string; behavior?: string }): void {
    this.scrollCalls.push(options ?? {})
  }

  contains(candidate: OfficeDomElement): boolean {
    return this === candidate || this.children.some((child) => child.contains(candidate))
  }

  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())].filter(Boolean).join('\n')
  }
}

type OfficeImageBehavior = 'load' | 'error' | 'decode-reject'

class OfficeDomImage {
  onerror: (() => void) | null = null
  onload: (() => void) | null = null
  source = ''
  behavior: OfficeImageBehavior

  constructor(behavior: OfficeImageBehavior = 'load') {
    this.behavior = behavior
  }

  get src(): string {
    return this.source
  }

  set src(value: string) {
    this.source = value
    if (this.behavior === 'error') this.onerror?.()
    else this.onload?.()
  }

  decode(): Promise<void> {
    return this.behavior === 'decode-reject' ? Promise.reject(new Error('image decode failed')) : Promise.resolve()
  }
}

/** `new Image()` needs a zero-argument constructor; the behavior is fixed per test. */
function officeDomImageFor(behavior: OfficeImageBehavior): new () => OfficeDomImage {
  return class extends OfficeDomImage {
    constructor() {
      super(behavior)
    }
  }
}

interface OfficeDom {
  document: { createElement(tag: string): OfficeDomElement; getElementById(id: string): OfficeDomElement | null }
  registry: Map<string, OfficeDomElement>
  links: Array<{ href: string; text: string }>
  /** Every non-asset, non-snapshot fetch the client made, with its init. */
  requests: Array<{ path: string; init?: { headers?: Record<string, string>; body?: string } }>
}

function createOfficeDom(): OfficeDom {
  const registry = new Map<string, OfficeDomElement>()
  const requests: OfficeDom['requests'] = []
  const register = (id: string, element: OfficeDomElement): void => {
    registry.set(id, element)
  }
  const create = (tag: string): OfficeDomElement => new OfficeDomElement(tag, register)
  const document = {
    createElement: create,
    getElementById: (id: string): OfficeDomElement | null => registry.get(id) ?? null,
  }

  for (const id of [
    'office-stamp',
    'office-theme',
    'office-refresh',
    'office-refresh-error',
    'office-fallback',
    'office-notices',
    'office-scene',
    'office-rooms',
    'office-list',
    'office-list-body',
    'office-skip',
    'office-questions-collapse',
    'office-handoff-collapse',
    'office-dispatch',
    'office-dispatch-note',
    'office-dispatch-selection',
    'office-dispatch-instruction',
    'office-dispatch-refused',
    'office-dispatch-preview',
    'office-dispatch-accept',
    'office-dispatch-order',
    'office-dispatch-cancel',
    'office-dispatch-preview-area',
    'office-dispatch-status',
  ]) {
    const element = create(id === 'office-refresh' ? 'button' : 'div')
    element.id = id
  }
  const scene = registry.get('office-scene')
  const rooms = registry.get('office-rooms')
  if (scene !== undefined && rooms !== undefined) scene.appendChild(rooms)
  if (scene !== undefined) scene.hidden = true

  const nav = /<nav class="office-room-nav"[\s\S]*?<\/nav>/.exec(OFFICE_HTML)?.[0] ?? ''
  const links = [...nav.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((match) => {
    const href = match[1] ?? ''
    const text = match[2] ?? ''
    const anchor = create('a')
    anchor.setAttribute('href', href)
    anchor.textContent = text
    return { href, text }
  })

  return { document, registry, links, requests }
}

function collect(element: OfficeDomElement): OfficeDomElement[] {
  const found: OfficeDomElement[] = [element]
  for (const child of element.children) found.push(...collect(child))
  return found
}

function hasClass(element: OfficeDomElement, className: string): boolean {
  return element.className.split(/\s+/).includes(className)
}

function withClass(root: OfficeDomElement, className: string): OfficeDomElement[] {
  return collect(root).filter((element) => hasClass(element, className))
}

function fire(element: OfficeDomElement, type: 'focus' | 'blur'): void {
  for (const listener of element.listeners[type] ?? []) listener()
}

function floorPlane(dom: OfficeDom): OfficeDomElement {
  const map = dom.registry.get('office-rooms')
  assert.ok(map, 'office-rooms must exist')
  const found = withClass(map, 'office-floor-plane')
  assert.equal(found.length, 1, 'the office must have exactly one floor plane')
  return found[0]!
}

function floorViewport(dom: OfficeDom): OfficeDomElement {
  const map = dom.registry.get('office-rooms')
  assert.ok(map, 'office-rooms must exist')
  const found = withClass(map, 'office-floor-viewport')
  assert.equal(found.length, 1, 'the office must have exactly one floor viewport')
  return found[0]!
}

function listRoomSection(dom: OfficeDom, key: string): OfficeDomElement {
  const list = dom.registry.get('office-list-body')
  assert.ok(list, 'office-list-body must exist')
  const found = collect(list).find((element) => element.id === `list-room-${key}`)
  assert.ok(found, `list room ${key} must be rendered`)
  return found
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  assert.fail(message)
}

async function renderOfficeClient(options: {
  imageOk: boolean
  imageBehavior?: OfficeImageBehavior
  snapshot?: OfficeSnapshot & { presentation?: OfficePresentation; dispatch?: unknown }
  /** One queued reply per dispatch POST path; an unqueued path answers 404. */
  dispatchReplies?: Record<string, Array<{ ok: boolean; status: number; payload: unknown }>>
}): Promise<OfficeDom> {
  const behavior = options.imageBehavior ?? 'load'
  const dom = createOfficeDom()
  const context = createContext({
    console,
    document: dom.document,
    Image: officeDomImageFor(behavior),
    fetch: async (
      input: string,
      init?: { headers?: Record<string, string>; body?: string },
    ): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> => {
      if (input === '/assets/office.png') {
        return { ok: options.imageOk, status: options.imageOk ? 200 : 403, json: async () => null }
      }
      if (input.startsWith('/api/snapshot')) {
        return { ok: true, status: 200, json: async () => options.snapshot ?? fixture() }
      }
      dom.requests.push({ path: input, ...(init === undefined ? {} : { init }) })
      const reply = options.dispatchReplies?.[input]?.shift()
      if (reply === undefined) return { ok: false, status: 404, json: async () => ({ error: 'no reply queued' }) }
      return { ok: reply.ok, status: reply.status, json: async () => reply.payload }
    },
  })
  runInContext(OFFICE_CLIENT_SCRIPT, context)

  const sceneVisible = options.imageOk && behavior === 'load'
  const scene = dom.registry.get('office-scene')
  const fallback = dom.registry.get('office-fallback')
  const list = dom.registry.get('office-list-body')
  await waitFor(
    () => {
      if (scene === undefined || fallback === undefined || list === undefined) return false
      if (list.children.length === 0) return false
      return sceneVisible ? scene.hidden === false : scene.hidden === true && fallback.hidden === false
    },
    `the office client did not finish rendering in ${sceneVisible ? 'normal' : 'fallback'} mode`,
  )
  return dom
}

/**
 * The image-failure contract: art hidden, fallback notice visible, and the canonical text
 * list still complete. Theme labels stay out of both the list and the room headings.
 */
function assertCanonicalFallback(
  dom: OfficeDom,
  snapshot: OfficeSnapshot & { presentation: OfficePresentation },
): void {
  const scene = dom.registry.get('office-scene')
  const fallback = dom.registry.get('office-fallback')
  const list = dom.registry.get('office-list-body')
  assert.ok(scene, 'office-scene must exist')
  assert.ok(fallback, 'office-fallback must exist')
  assert.ok(list, 'office-list-body must exist')

  assert.equal(scene.hidden, true, 'the scene must stay hidden')
  assert.equal(fallback.hidden, false, 'the fallback notice must be visible')
  assert.equal(fallback.textContent, OFFICE_FALLBACK_NOTICE)
  assert.equal(scene.contains(list), false)

  const expected = buildOfficeViewModel(snapshot, snapshot.presentation, false)
  for (const key of OFFICE_ROOM_KEYS) {
    const room = expected.rooms.find((candidate) => candidate.key === key)
    assert.ok(room, `expected a ${key} room`)
    assert.equal(room.visualLabel, OFFICE_ROOM_LABELS[key])
    const section = listRoomSection(dom, key)
    const heading = collect(section).find((element) => element.id === `list-room-${key}-heading`)
    assert.ok(heading, `${key} list heading must exist`)
    assert.equal(heading.textContent, OFFICE_ROOM_LABELS[key], `${key} must keep its canonical name`)
    assert.deepEqual(
      withClass(section, 'office-card-heading').map((element) => element.textContent),
      room.items.map((item) => item.title),
      `${key} must keep every item in the semantic list`,
    )
    for (const card of withClass(section, 'office-card')) {
      assert.equal(card.attributes.get('tabindex'), '0', `${key} cards must stay focusable`)
    }
  }

  // Image failure means no floor: focusing a card must neither throw nor scroll anything.
  const focusable = withClass(list, 'office-card')[0]
  assert.ok(focusable, 'the fallback list must render at least one card')
  assert.doesNotThrow(() => fire(focusable!, 'focus'))
  for (const element of collect(list)) assert.equal(element.scrollCalls.length, 0)

  const listText = list.text()
  for (const name of OFFICE_SLOT_NAMES) {
    assert.ok(listText.includes(name), `the semantic list must keep the ${name} slot`)
  }
  for (const claim of ['alive-claim', 'gone-claim', 'unknown-claim']) {
    assert.ok(listText.includes(claim), `the semantic list must keep the ${claim} claim`)
  }
  for (const label of Object.values(snapshot.presentation.labels ?? {})) {
    assert.equal(listText.includes(label), false, `theme label ${label} must not reach the list`)
  }
}

describe('Office assets', () => {
  test('HTML uses external script and style, and carries scene, fallback, notice and list markers', () => {
    assert.match(OFFICE_HTML, /<script src="\/app\.js" defer><\/script>/)
    assert.match(OFFICE_HTML, /<link rel="stylesheet" href="\/app\.css">/)
    assert.doesNotMatch(OFFICE_HTML, /<script(?![^>]*\bsrc=)/i)
    assert.doesNotMatch(OFFICE_HTML, /<style\b/i)
    assert.doesNotMatch(OFFICE_HTML, /\sstyle=/i)
    assert.match(OFFICE_HTML, /id="office-scene"/)
    assert.match(OFFICE_HTML, /id="office-fallback"[^>]*hidden/)
    assert.match(OFFICE_HTML, /id="office-notices"/)
    assert.match(OFFICE_HTML, /id="office-list"/)
    assert.match(OFFICE_HTML, /id="office-list-body"/)
    assert.match(OFFICE_HTML, /Hosted CI not checked/)
    assert.doesNotMatch(OFFICE_HTML, /id="office-list"[^>]*\bhidden\b/)
    for (const key of OFFICE_ROOM_KEYS) {
      assert.match(OFFICE_HTML, new RegExp(`href="#list-room-${key}"`))
    }
    assert.match(OFFICE_CLIENT_SCRIPT, /textContent/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /innerHTML/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /\beval\s*\(/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /new\s+Function\s*\(/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /data:/)
    assert.match(OFFICE_CLIENT_SCRIPT, /setAttribute\('tabindex', '0'\)/)
    assert.match(OFFICE_CLIENT_SCRIPT, /setAttribute\('aria-hidden', 'true'\)/)
    assert.match(OFFICE_CLIENT_SCRIPT, /\.onerror\s*=/)
    assert.match(OFFICE_CLIENT_SCRIPT, /\.decode\(\)/)
    assert.match(OFFICE_CLIENT_SCRIPT, /response\.ok/)
  })

  test('every item renders exactly once, in the list cards, with no rail or scene duplicate', async () => {
    const view = buildOfficeViewModel(fixture())
    const dom = await renderOfficeClient({ imageOk: true })
    const scene = dom.registry.get('office-rooms')
    const list = dom.registry.get('office-list-body')
    assert.ok(scene)
    assert.ok(list)
    const expected = view.rooms.reduce((total, room) => total + room.items.length, 0)
    assert.equal(withClass(list, 'office-card').length, expected, 'the list carries every item once')
    assert.equal(withClass(scene, 'office-card').length, 0, 'the scene renders no cards')
    for (const className of ['office-list-item', 'office-details-rail']) {
      assert.equal(withClass(scene, className).length + withClass(list, className).length, 0, className)
    }
    for (const element of [...collect(scene), ...collect(list)]) {
      assert.equal(
        element.className.split(/\s+/).some((name) => name.startsWith('office-zone-cards')),
        false,
        element.className,
      )
      assert.equal(element.id.startsWith('scene-room-'), false, element.id)
    }
    assert.doesNotMatch(OFFICE_HTML + OFFICE_CLIENT_SCRIPT, /office-details-rail|scene-room-|office-zone-cards/)
  })

  test('CSS positions every sprite from the atlas table and is built from the palette', () => {
    assert.match(OFFICE_CSS, /--office-cell: 64px/)
    assert.match(OFFICE_CSS, /--office-scale: 1\.5/)
    assert.match(OFFICE_CSS, /--office-tile-width: 96px/)
    assert.match(OFFICE_CSS, /--office-tile-height: 48px/)
    assert.match(OFFICE_CSS, /--office-sprite-size: 96px/)
    assert.match(OFFICE_CSS, /--office-atlas-width: 768px/)
    assert.match(OFFICE_CSS, /--office-atlas-height: 768px/)
    assert.match(OFFICE_CSS, /\.sprite-floor-presidency \{ background-position: -0px -0px; \}/)
    assert.match(OFFICE_CSS, /\.sprite-agent-orphan-overlay \{ background-position: -288px -192px; \}/)
    assert.match(OFFICE_CSS, /url\("\/assets\/office\.png"\)/)
  })

  test('CSS generates the shared isometric floor, legend and every prop placement', () => {
    for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
      assert.match(OFFICE_CSS, new RegExp(`\\.office-col-${col} \\{ left: \\d+px; \\}`))
    }
    for (let row = 0; row < OFFICE_FLOOR_ROWS; row += 1) {
      for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
        if (officeZoneOfTile(row, col) === null) {
          assert.doesNotMatch(OFFICE_CSS, new RegExp(`\\.office-cell-r${row}-c${col} \\{`))
        } else {
          assert.match(OFFICE_CSS, new RegExp(`\\.office-cell-r${row}-c${col} \\{ left: \\d+px; \\}`))
        }
      }
    }
    for (const key of OFFICE_ROOM_KEYS) {
      const floorSlot = OFFICE_ROOM_FLOOR_SLOTS[key]
      assert.ok(floorSlot)
      assert.match(OFFICE_CSS, new RegExp(`\\.${officeTileClass(key)} \\{ background-position: -\\d+px -\\d+px; \\}`))
      for (const prop of OFFICE_ZONE_PROP_SLOTS[key]) {
        assert.match(OFFICE_CSS, new RegExp(`\\.${officePropClass(key, prop)} \\{ left: -?\\d+px; top: -?\\d+px; \\}`))
      }
      assert.match(OFFICE_CSS, new RegExp(`\\.office-legend-swatch\\.${officeTileClass(key)} \\{`))
    }
    assert.match(OFFICE_CSS, /\.office-walkway\s*{[^}]*background-image:\s*none;/s)
    assert.match(OFFICE_CSS, /\.office-legend\s*{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/s)
    assert.match(OFFICE_CSS, /@media\s*\(max-width:\s*63\.99rem\)\s*{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s)
    assert.match(OFFICE_CSS, /@media\s*\(max-width:\s*40rem\)\s*{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s)
    const floorWidth = Number(/--office-floor-width: (\d+)px/.exec(OFFICE_CSS)?.[1])
    assert.ok(floorWidth >= OFFICE_MIN_FLOOR_WIDTH, `floor width ${floorWidth} must be at least 1150`)
    assert.ok(floorWidth <= 1260, `floor width ${floorWidth} must fit the 1260px viewport`)
    assert.equal(OFFICE_GEOMETRY.tileWidth, 96)
    assert.equal(OFFICE_GEOMETRY.tileHeight, 48)
    // Odd rows are staggered on the cells, not with a row transform that could create a
    // stacking context over props or agents.
    assert.doesNotMatch(OFFICE_CSS, /\.office-floor-row\s*\{[^}]*transform:/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-floor-row-odd\s*\{[^}]*transform:/s)
    assert.match(OFFICE_CSS, /\.office-floor-row-odd \.office-col-0 \{ left: 48px; \}/)
    assert.doesNotMatch(OFFICE_CSS, /office-agent-pos-|office-agent-flow|office-agent-overflow/)
  })

  test('the stylesheet uses only the single fixed Office image', () => {
    const urls = [...OFFICE_CSS.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1]?.trim())
    assert.ok(urls.length > 0)
    for (const url of urls) assert.equal(url, '"/assets/office.png"')
    assert.doesNotMatch(OFFICE_CSS, /data:/i)
  })
})

describe('Office room navigation', () => {
  for (const mode of [
    { name: 'normal', imageOk: true },
    { name: 'fallback', imageOk: false },
  ]) {
    test(`every room link resolves to a visible list target in ${mode.name} mode`, async () => {
      const dom = await renderOfficeClient({ imageOk: mode.imageOk })
      const scene = dom.registry.get('office-scene')
      assert.ok(scene)
      assert.equal(scene.hidden, !mode.imageOk)
      assert.equal(dom.links.length, OFFICE_ROOM_KEYS.length)
      for (const link of dom.links) {
        assert.match(link.href, /^#list-room-/)
        const target = dom.registry.get(link.href.slice(1))
        assert.ok(target, `${link.href} must resolve to an element`)
        assert.equal(target.attributes.get('tabindex'), '-1', `${link.href} must be focusable`)
        assert.equal(scene.contains(target), false, `${link.href} must not be inside the scene`)
      }
    })
  }
})

describe('Office isometric scene', () => {
  test('renders exactly one shared floor plane, one outside legend and no floor labels', async () => {
    const view = buildOfficeViewModel(fixture())
    const dom = await renderOfficeClient({ imageOk: true })
    const map = dom.registry.get('office-rooms')
    assert.ok(map)
    assert.equal(withClass(map, 'office-floor-plane').length, 1)
    assert.equal(withClass(map, 'office-floor-viewport').length, 1)
    assert.equal(withClass(map, 'office-room').length, 0)
    assert.equal(withClass(map, 'office-room-scroll').length, 0)
    assert.equal(withClass(map, 'office-scene-plane').length, 0)

    const plane = floorPlane(dom)
    assert.equal(withClass(plane, 'office-floor-row').length, OFFICE_FLOOR_ROWS)
    assert.equal(withClass(plane, 'office-zone-label').length, 0, 'labels must not sit on the floor')
    assert.deepEqual(
      withClass(map, 'office-legend-label').map((label) => label.textContent),
      view.rooms.map((room) => room.visualLabel),
    )
    assert.deepEqual(
      withClass(map, 'office-legend-label').map((label) => label.textContent),
      OFFICE_ROOM_KEYS.map((key) => OFFICE_ROOM_LABELS[key]),
    )
    const legend = withClass(map, 'office-legend')
    assert.equal(legend.length, 1)
    assert.equal(withClass(legend[0]!, 'office-legend-item').length, OFFICE_ROOM_KEYS.length)
    assert.ok(map.children.indexOf(legend[0]!) < map.children.indexOf(floorViewport(dom)))
    for (const element of withClass(legend[0]!, 'office-legend-item')) {
      assert.equal(element.attributes.has('tabindex'), false, 'the legend is not a tab stop')
    }
    for (const key of OFFICE_ROOM_KEYS) {
      const item = withClass(legend[0]!, `office-legend-item-${officeKebab(key)}`)[0]
      assert.ok(item, `${key} legend item must render`)
      const swatch = withClass(item, 'office-legend-swatch')[0]
      assert.ok(swatch, `${key} legend swatch must render`)
      assert.ok(hasClass(swatch, officeTileClass(key)), `${key} swatch must use its zone floor crop class`)
      assert.equal(swatch.attributes.get('aria-hidden'), 'true', `${key} swatch is decorative`)
    }
  })

  test('each zone owns a non-overlapping tile range and uses only its own floor slot', async () => {
    const dom = await renderOfficeClient({ imageOk: true })
    const plane = floorPlane(dom)
    const tiles = withClass(plane, 'office-tile')
    let expectedTotal = 0
    for (const key of OFFICE_ROOM_KEYS) {
      const bounds = OFFICE_ZONE_BOUNDS[key]
      const width = bounds.colEnd - bounds.colStart + 1
      const height = bounds.rowEnd - bounds.rowStart + 1
      expectedTotal += width * height
      const zoneTiles = tiles.filter((tile) => hasClass(tile, officeTileClass(key)))
      assert.equal(zoneTiles.length, width * height, key)
      for (const tile of zoneTiles) {
        assert.ok(hasClass(tile, officeTileClass(key)), key)
        assert.equal(tile.attributes.get('aria-hidden'), 'true', key)
      }
      for (let row = bounds.rowStart; row <= bounds.rowEnd; row += 1) {
        for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) {
          assert.equal(officeZoneOfTile(row, col), key, `${row}:${col}`)
          assert.equal(tiles.filter((tile) => hasClass(tile, `office-cell-r${row}-c${col}`)).length, 1, `${row}:${col}`)
        }
      }
    }
    assert.equal(tiles.length, expectedTotal)
  })

  test('geometry fills the full base rectangle, stays connected, and appends full rows', () => {
    const occupied = new Set<string>()
    for (let row = 0; row < OFFICE_FLOOR_ROWS; row += 1) {
      for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
        const zone = officeZoneOfTile(row, col)
        assert.notEqual(zone, null, `${row}:${col} must be tiled`)
        const cell = `${row}:${col}`
        assert.equal(occupied.has(cell), false, `two zones claim ${cell}`)
        occupied.add(cell)
      }
    }
    assert.equal(occupied.size, OFFICE_FLOOR_COLUMNS * OFFICE_FLOOR_ROWS)

    // Flood-fill across shared edges: one connected floor, not four detached rooms.
    const start = `${OFFICE_ZONE_BOUNDS.presidency.rowStart}:${OFFICE_ZONE_BOUNDS.presidency.colStart}`
    const seen = new Set([start])
    const queue = [start]
    while (queue.length > 0) {
      const current = queue.pop()
      assert.ok(current)
      const [rowText, colText] = current.split(':')
      const row = Number(rowText)
      const col = Number(colText)
      for (const [nextRow, nextCol] of [
        [row - 1, col],
        [row + 1, col],
        [row, col - 1],
        [row, col + 1],
      ]) {
        const cell = `${String(nextRow)}:${String(nextCol)}`
        if (!occupied.has(cell) || seen.has(cell)) continue
        seen.add(cell)
        queue.push(cell)
      }
    }
    assert.equal(seen.size, occupied.size)

    const dressing = OFFICE_ZONE_BOUNDS.dressingRoom
    const base = officeZoneCapacity('dressingRoom')
    assert.equal(officeExtraRowsNeeded('dressingRoom', base), 0)
    const extra40 = officeExtraRowsNeeded('dressingRoom', 40)
    const extra100 = officeExtraRowsNeeded('dressingRoom', 100)
    assert.ok(extra40 > 0)
    assert.ok(extra100 > extra40)
    for (const count of [0, 1, base, 40, 100]) {
      const cells = officeZonePlacements('dressingRoom', count)
      assert.equal(cells.length, count)
      const unique = new Set(cells.map((cell) => `${cell.row}:${cell.col}`))
      assert.equal(unique.size, count)
      for (const cell of cells) {
        assert.ok(cell.col >= dressing.colStart && cell.col <= dressing.colEnd)
        assert.ok(cell.row >= 1)
      }
    }
    assert.equal(officeFloorRowsNeeded({ dressingRoom: 100 }), officeFloorGeometry({ dressingRoom: 100 }).rows)
    assert.deepEqual(
      officeZonesOnRow(OFFICE_FLOOR_ROWS, {
        presidency: 0,
        dressingRoom: extra40,
        medical: 0,
        youthAcademy: 0,
      }),
      ['dressingRoom'],
    )
    assert.deepEqual(officeZonesOnRow(OFFICE_FLOOR_ROWS + extra40, { dressingRoom: extra40 }), [])

    const range = officeFloorRowRange({ presidency: 100, youthAcademy: 100 })
    assert.equal(range.firstRow, 0)
    assert.ok(range.lastRow > OFFICE_FLOOR_ROWS - 1)
    assert.deepEqual(officeZonesOnRow(OFFICE_FLOOR_ROWS, { presidency: 0, youthAcademy: 1 }), ['youthAcademy'])
  })

  test('one shared desk and chair stand in Presidency, with one distinctive prop per zone', async () => {
    const dom = await renderOfficeClient({ imageOk: true })
    const plane = floorPlane(dom)
    const props = withClass(plane, 'office-prop')
    const expectedPropCount = OFFICE_ROOM_KEYS.reduce((total, key) => total + OFFICE_ZONE_PROP_SLOTS[key].length, 0)
    assert.equal(props.length, expectedPropCount)
    assert.equal(props.filter((prop) => hasClass(prop, 'sprite-shared-desk')).length, 1)
    assert.equal(props.filter((prop) => hasClass(prop, 'sprite-shared-chair')).length, 1)
    for (const key of OFFICE_ROOM_KEYS) {
      for (const prop of OFFICE_ZONE_PROP_SLOTS[key]) {
        assert.equal(
          props.filter((element) => hasClass(element, officePropClass(key, prop))).length,
          1,
          `${key} must place ${prop} once`,
        )
      }
    }
    for (const [slot, placement] of Object.entries(OFFICE_PROP_PLACEMENTS)) {
      assert.equal(officeZoneOfTile(placement.row, placement.col), placement.room, slot)
    }
    assert.equal(OFFICE_PROP_PLACEMENTS.sharedDesk?.room, 'presidency')
    assert.equal(OFFICE_PROP_PLACEMENTS.sharedChair?.room, 'presidency')
    for (const prop of props) assert.equal(prop.attributes.get('aria-hidden'), 'true')
  })

  test('every claim has a sprite and every item renders one card in the list without a cap', async () => {
    const view = buildOfficeViewModel(fixture())
    const dom = await renderOfficeClient({ imageOk: true })
    const plane = floorPlane(dom)
    const claimCount = view.rooms.reduce(
      (total, room) => total + room.items.filter((item) => item.liveness !== null).length,
      0,
    )
    assert.equal(withClass(plane, 'office-agent').length, claimCount)
    for (const agent of withClass(plane, 'office-agent')) {
      assert.equal(agent.attributes.get('aria-hidden'), 'true')
    }
    const overlays = withClass(plane, 'office-agent-overlay')
    assert.equal(overlays.length, 1)
    assert.ok(hasClass(overlays[0]!, 'sprite-agent-orphan-overlay'))

    for (const room of view.rooms) {
      assert.equal(withClass(listRoomSection(dom, room.key), 'office-card').length, room.items.length, room.key)
    }
    const scene = dom.registry.get('office-rooms')
    assert.ok(scene)
    assert.equal(withClass(scene, 'office-card').length, 0, 'the scene renders no cards')
    assert.equal(withClass(scene, 'office-details-rail').length, 0, 'the rail is gone')

    const list = dom.registry.get('office-list-body')
    for (const root of [dom.registry.get('office-rooms'), list]) {
      assert.ok(root)
      for (const element of collect(root)) {
        assert.equal(element.attributes.has('style'), false, `inline style on ${element.tag}`)
      }
    }
    assert.doesNotMatch(OFFICE_HTML, /\sstyle=/i)
    assert.doesNotMatch(JSON.stringify(view), /\+?\d+\s+more/i)
  })

  test('legend labels show theme names only after the image has decoded', async () => {
    const data = themedSnapshot()
    const dom = await renderOfficeClient({ imageOk: true, snapshot: data })
    const map = dom.registry.get('office-rooms')
    assert.ok(map)
    assert.deepEqual(
      withClass(map, 'office-legend-label').map((label) => label.textContent),
      OFFICE_ROOM_KEYS.map((key) => data.presentation.labels?.[key] ?? OFFICE_ROOM_LABELS[key]),
    )
  })

  test('a maximum-length wide-character legend label keeps its whole text and wraps', async () => {
    const wide = '拝啓'.repeat(20)
    assert.equal(Array.from(wide).length, 40, 'fixture must be exactly the 40-code-point maximum')
    const data = themedSnapshot()
    data.presentation.labels = {
      presidency: wide,
      dressingRoom: wide,
      medical: wide,
      youthAcademy: wide,
    }
    const dom = await renderOfficeClient({ imageOk: true, snapshot: data })
    const map = dom.registry.get('office-rooms')
    assert.ok(map)
    for (const room of OFFICE_ROOM_KEYS) {
      const item: OfficeDomElement | undefined = withClass(map, `office-legend-item-${officeKebab(room)}`)[0]
      assert.ok(item, `${room} legend item must render`)
      const label: OfficeDomElement | undefined = withClass(item, 'office-legend-label')[0]
      assert.ok(label, `${room} legend label must render`)
      assert.equal(label.textContent, wide, `${room} must keep the whole label text`)
    }
    assert.match(OFFICE_CSS, /\.office-legend-label\s*{[^}]*white-space:\s*normal;/s)
    assert.match(OFFICE_CSS, /\.office-legend-label\s*{[^}]*overflow-wrap:\s*anywhere;/s)
    assert.match(OFFICE_CSS, /\.office-legend-label\s*{[^}]*word-break:\s*break-word;/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-legend-(?:item|label)\s*{[^}]*overflow:\s*hidden;/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-legend-(?:item|label)\s*{[^}]*height:\s*\d+px;/s)
  })

  test('40 and 100 Dressing-room claims grow complete rows and keep every sprite, card and list item', async () => {
    for (const count of [40, 100]) {
      const crew = Array.from({ length: count }, (_, index) => ({
        key: `claim-${String(index).padStart(3, '0')}`,
        branch: `feat/${String(index)}`,
        worktree: `/w/${String(index)}`,
        state: 'active',
        agentAlive: index % 3 === 0 ? true : index % 3 === 1 ? false : null,
        orphaned: index === count - 1,
      }))
      const data = snapshot([
        slot('anvil', {
          crewStatus: result({ crew }),
        }),
      ])
      const dom = await renderOfficeClient({ imageOk: true, snapshot: data })
      const plane = floorPlane(dom)
      const geometry = officeFloorGeometry({ dressingRoom: count })
      const extra = geometry.extraRows.dressingRoom
      assert.ok(extra > 0, `${count} claims must add complete rows`)
      assert.equal(geometry.agents.length, count, `${count} placed agents`)
      assert.equal(withClass(plane, 'office-floor-row').length, geometry.rows, `${count} rows`)
      assert.equal(withClass(plane, 'office-agent').length, count, `${count} sprites`)
      assert.equal(withClass(plane, 'office-agent-overlay').length, 1, `${count} orphan overlay`)
      assert.equal(
        withClass(listRoomSection(dom, 'dressingRoom'), 'office-card').length,
        count,
        `${count} cards rendered once`,
      )

      const tiles = withClass(plane, 'office-tile')
      const dressing = OFFICE_ZONE_BOUNDS.dressingRoom
      const dressingWidth = dressing.colEnd - dressing.colStart + 1
      const dressingHeight = dressing.rowEnd - dressing.rowStart + 1
      assert.equal(
        tiles.filter((tile) => hasClass(tile, officeTileClass('dressingRoom'))).length,
        dressingWidth * (dressingHeight + extra),
        `${count} dressing tiles`,
      )
      assert.equal(
        tiles.filter((tile) => hasClass(tile, 'office-walkway')).length,
        (OFFICE_FLOOR_COLUMNS - dressingWidth) * extra,
        `${count} walkway tiles`,
      )
      for (const key of OFFICE_ROOM_KEYS.filter((candidate) => candidate !== 'dressingRoom')) {
        const bounds = OFFICE_ZONE_BOUNDS[key]
        const width = bounds.colEnd - bounds.colStart + 1
        const height = bounds.rowEnd - bounds.rowStart + 1
        assert.equal(
          tiles.filter((tile) => hasClass(tile, officeTileClass(key))).length,
          width * height,
          `${key} base tiles must not move for ${count} claims`,
        )
      }
      assert.equal(withClass(plane, 'office-agent-flow').length, 0)
      assert.doesNotMatch(
        JSON.stringify(collect(listRoomSection(dom, 'dressingRoom')).map((element) => element.textContent)),
        /\+?\d+\s+more/i,
      )
    }
  })

  test('keyboard order is zone links first, then cards in canonical room order, with no positive tabindex', async () => {
    const view = buildOfficeViewModel(fixture())
    const dom = await renderOfficeClient({ imageOk: true })
    const nav = /<nav class="office-room-nav"[\s\S]*?<\/nav>/.exec(OFFICE_HTML)?.[0] ?? ''
    const links = [...nav.matchAll(/<a href="#list-room-([A-Za-z]+)">([^<]+)<\/a>/g)]
    assert.deepEqual(
      links.map((match) => [match[1], match[2]]),
      OFFICE_ROOM_KEYS.map((key) => [key, OFFICE_ROOM_LABELS[key]]),
    )
    assert.ok(OFFICE_HTML.indexOf('office-room-nav') < OFFICE_HTML.indexOf('id="office-scene"'))
    assert.ok(OFFICE_HTML.indexOf('office-skip') < OFFICE_HTML.indexOf('office-room-nav'))

    const map = dom.registry.get('office-rooms')
    const list = dom.registry.get('office-list-body')
    assert.ok(map)
    assert.ok(list)
    const cards = withClass(list, 'office-card')
    const expected = view.rooms.flatMap((room) => room.items.map((item) => `${room.label}: ${item.title}`))
    assert.deepEqual(
      cards.map((card) => card.attributes.get('aria-label')),
      expected,
    )
    for (const card of cards) assert.equal(card.attributes.get('tabindex'), '0')
    for (const root of [map, list]) {
      for (const element of collect(root)) {
        const value = element.attributes.get('tabindex')
        if (value !== undefined) assert.ok(Number(value) <= 0, `positive tabindex on ${element.className}`)
      }
    }
    for (const className of ['office-tile', 'office-prop', 'office-agent']) {
      for (const element of withClass(map, className)) assert.equal(element.attributes.get('aria-hidden'), 'true')
    }
  })

  test('row groups render back-to-front and tiles stay behind the props, sprites and labels in each row', async () => {
    const dom = await renderOfficeClient({ imageOk: true })
    const plane = floorPlane(dom)
    const rows = withClass(plane, 'office-floor-row')
    const rowNumbers = rows.map((row) => Number(/office-floor-row-(-?\d+)/.exec(row.className)?.[1]))
    assert.deepEqual(
      rowNumbers,
      [...rowNumbers].sort((left, right) => left - right),
    )
    for (const row of rows) {
      let sawNonTile = false
      for (const child of row.children) {
        if (hasClass(child, 'office-tile')) {
          assert.equal(sawNonTile, false, 'a tile must not paint over a prop, sprite or label in the same row')
        } else {
          sawNonTile = true
        }
      }
    }
  })

  test('card focus scrolls only its matching sprite, prop or zone label inside the floor viewport and blur clears the highlight', async () => {
    const dom = await renderOfficeClient({ imageOk: true })
    const plane = floorPlane(dom)
    const viewport = floorViewport(dom)
    viewport.clientWidth = 1000
    viewport.clientHeight = 300
    const highlight = 'office-floor-highlight'

    const check = (card: OfficeDomElement, className: string): OfficeDomElement => {
      assert.equal(withClass(plane, highlight).length, 0, 'blur must clear the previous highlight')
      viewport.scrollTop = 0
      viewport.scrollLeft = 0
      fire(card, 'focus')
      const marked = withClass(plane, highlight)
      assert.equal(marked.length, 1, `${className} must be highlighted exactly once`)
      const target = marked[0]!
      assert.ok(hasClass(target, className), `expected ${className}, got ${target.className}`)
      assert.equal(target.scrollCalls.length, 0, 'focus must not use scrollIntoView, which scrolls ancestors')
      assert.ok(viewport.scrollTop >= 0)
      assert.ok(viewport.scrollLeft >= 0)
      fire(card, 'blur')
      assert.equal(withClass(plane, highlight).length, 0, 'blur must remove the highlight')
      return target
    }

    const presidencyCards = withClass(listRoomSection(dom, 'presidency'), 'office-card')
    const presidencyTarget = check(presidencyCards[0]!, 'office-prop')
    assert.ok(hasClass(presidencyTarget, 'sprite-presidency-task-board'))

    const dressingCards = withClass(listRoomSection(dom, 'dressingRoom'), 'office-card')
    const claimCard = dressingCards.find((card) => (card.attributes.get('aria-label') ?? '').includes('alive-claim'))
    assert.ok(claimCard)
    const claimTarget = check(claimCard, 'office-agent')
    assert.ok(hasClass(claimTarget, 'sprite-agent-alive'))

    const unavailableCard = dressingCards.find((card) =>
      (card.attributes.get('aria-label') ?? '').includes('crew status unavailable'),
    )
    assert.ok(unavailableCard)
    const fallbackTarget = check(unavailableCard, 'office-prop')
    assert.ok(hasClass(fallbackTarget, 'sprite-dressing-room-lockers'))

    const medicalCards = withClass(listRoomSection(dom, 'medical'), 'office-card')
    const medicalTarget = check(medicalCards[0]!, 'office-prop')
    assert.ok(hasClass(medicalTarget, 'sprite-medical-cot'))

    for (const root of [dom.registry.get('office-rooms'), dom.registry.get('office-list-body')]) {
      assert.ok(root)
      for (const element of collect(root)) assert.equal(element.scrollCalls.length, 0)
    }
  })

  test('focusing a far-down card scrolls only the floor viewport, keeping the card itself in place', async () => {
    const count = 100
    const crew = Array.from({ length: count }, (_, index) => ({
      key: `claim-${String(index).padStart(3, '0')}`,
      branch: `feat/${String(index)}`,
      worktree: `/w/${String(index)}`,
      state: 'active',
      agentAlive: index % 3 === 0 ? true : index % 3 === 1 ? false : null,
      orphaned: false,
    }))
    const data = snapshot([slot('anvil', { crewStatus: result({ crew }) })])
    const dom = await renderOfficeClient({ imageOk: true, snapshot: data })
    const plane = floorPlane(dom)
    const viewport = floorViewport(dom)
    viewport.clientWidth = 1000
    viewport.clientHeight = 300
    const cards = withClass(listRoomSection(dom, 'dressingRoom'), 'office-card')
    const lastCard = cards[cards.length - 1]!
    const before = { top: viewport.scrollTop, left: viewport.scrollLeft }
    fire(lastCard, 'focus')
    assert.ok(viewport.scrollTop > before.top, 'the floor viewport must scroll down to the far sprite')
    assert.equal(viewport.scrollLeft, before.left, 'a centred far-down sprite needs no horizontal scroll')

    const target = withClass(plane, 'office-floor-highlight')[0]
    assert.ok(target, 'the far sprite must be highlighted')
    for (const element of collect(dom.registry.get('office-rooms')!)) {
      assert.equal(element.scrollCalls.length, 0, 'focus must never call scrollIntoView on any ancestor or target')
    }

    const geometry = officeFloorGeometry({ dressingRoom: count })
    const agent = geometry.agents.find((candidate) => candidate.index === count - 1)
    assert.ok(agent, 'the last claim must have a placed sprite')
    const next = officeFloorScrollOffset(agent, geometry.firstRow, {
      scrollTop: viewport.scrollTop,
      scrollLeft: viewport.scrollLeft,
      clientWidth: viewport.clientWidth,
      clientHeight: viewport.clientHeight,
    })
    assert.equal(next.top, viewport.scrollTop, 'the far sprite is already fully inside the viewport')
    assert.equal(next.left, viewport.scrollLeft, 'the far sprite is already fully inside the viewport')
  })
})

describe('Office view model', () => {
  test('Presidency keeps all three slots and distinguishes complete, partial and unavailable plans', () => {
    const view = buildOfficeViewModel(fixture())
    const presidency = officeCardsForRoom(view, 'presidency')
    assert.deepEqual(
      presidency.map((item) => [item.slot, item.planState]),
      [
        ['anvil', 'complete-empty'],
        ['CountryTracker', 'partial-empty'],
        ['cannon-clash', 'unavailable'],
      ],
    )
    assert.equal(presidency[0]?.status, 'complete')
    assert.equal(presidency[1]?.status, 'partial')
    assert.equal(presidency[2]?.status, 'unavailable')
    assert.match(itemsText(presidency), /no recommendations/)
    assert.match(itemsText(presidency), /plan partial — no recommendations/)
    assert.match(itemsText(presidency), /plan unavailable/)
    assert.match(itemsText(presidency), /plan exploded/)
  })

  test('an ok plan with null or malformed data is unavailable, never a complete empty plan', () => {
    const cases: Array<{ label: string; plan: OfficeSourceResult }> = [
      { label: 'null data', plan: result(null, { status: 'ok', error: null }) },
      { label: 'missing suggestions', plan: result({ warnings: [] }, { status: 'ok', error: null }) },
      {
        label: 'non-array warnings',
        plan: result({ warnings: 'partial', suggestions: [] }, { status: 'ok', error: null }),
      },
      {
        label: 'malformed suggestion entry',
        plan: result({ warnings: [], suggestions: [{ id: 'fix:A', title: 'Fix A' }] }, { status: 'ok', error: null }),
      },
    ]
    for (const { label, plan } of cases) {
      const view = buildOfficeViewModel(snapshot([slot('anvil', { plan })]))
      const item = officeCardsForRoom(view, 'presidency')[0]
      assert.ok(item, label)
      assert.equal(item.planState, 'unavailable', label)
      assert.equal(item.status, 'unavailable', label)
      assert.match(item.title, /plan data invalid/, label)
      assert.match(itemsText([item]), new RegExp(`Snapshot: ${AT}`), label)
      const listEntry = view.list.find((entry) => entry.room === 'presidency' && entry.title === item.title)
      assert.ok(listEntry, label)
      assert.match(listEntry.text, /plan data invalid/, label)
    }
  })

  test('a valid empty complete plan still shows no recommendations', () => {
    const view = buildOfficeViewModel(snapshot([slot('anvil', { plan: result({ warnings: [], suggestions: [] }) })]))
    const item = officeCardsForRoom(view, 'presidency')[0]
    assert.ok(item)
    assert.equal(item.planState, 'complete-empty')
    assert.match(item.title, /no recommendations/)
    assert.doesNotMatch(item.title, /partial|unavailable|invalid/)
  })

  test('unconfigured and unavailable Presidency status cards include the snapshot timestamp', () => {
    const view = buildOfficeViewModel(
      snapshot([slot('anvil', { status: 'not-configured' }), slot('CountryTracker', { status: 'unavailable' })]),
    )
    const presidency = officeCardsForRoom(view, 'presidency')
    assert.deepEqual(
      presidency.map((item) => item.slot),
      ['anvil', 'CountryTracker'],
    )
    assert.match(itemsText(presidency), /anvil: Not configured/)
    assert.match(itemsText(presidency), /CountryTracker: Unavailable/)
    for (const item of presidency) assert.match(item.lines.join('\n'), new RegExp(`Snapshot: ${AT}`))

    const list = view.list.filter((entry) => entry.room === 'presidency')
    assert.deepEqual(
      list.map((entry) => entry.title),
      presidency.map((item) => item.title),
    )
    for (const entry of list) assert.match(entry.text, new RegExp(`Snapshot: ${AT}`))
  })

  test('Medical admits only successful D or F grades while audit-incomplete stays separate', () => {
    const view = buildOfficeViewModel(fixture())
    const assignment = assignOfficeRooms(fixture())
    assert.deepEqual(
      assignment.medical.map((candidate) => candidate.name),
      ['CountryTracker', 'cannon-clash'],
    )
    const medical = officeCardsForRoom(view, 'medical')
    assert.deepEqual(
      medical.map((item) => item.slot),
      ['CountryTracker', 'cannon-clash'],
    )
    assert.match(itemsText(medical), /Doctor grade: D/)
    assert.match(itemsText(medical), /Doctor grade: F/)
    assert.match(itemsText(medical), /Audit incomplete: could not read private\//)

    const presidency = itemsText(officeCardsForRoom(view, 'presidency'))
    assert.match(presidency, /Doctor grade: A/)
    assert.match(presidency, /Audit incomplete: could not read AGENTS\.md/)
  })

  test('a doctor grade outside A/B/C/D/F is unavailable and incomplete, never a grade', () => {
    for (const grade of ['A+', 'a', 'E', '', 'A ', 42, null, ['A']]) {
      const view = buildOfficeViewModel(snapshot([slot('anvil', { doctor: result({ grade, degraded: [] }) })]))
      const presidency = officeCardsForRoom(view, 'presidency')
      const item = presidency[0]
      assert.ok(item, String(grade))
      const text = itemsText([item])
      assert.match(text, /Doctor grade: unavailable/, String(grade))
      assert.match(text, /Audit incomplete: audit completeness is unknown/, String(grade))
      assert.doesNotMatch(text, /Doctor grade: [A-F]\b/, String(grade))
      assert.equal(item.degraded, true, String(grade))
      assert.equal(officeCardsForRoom(view, 'medical').length, 0, `${String(grade)} must not be admitted to Medical`)

      const listEntry = view.list.find((entry) => entry.room === 'presidency' && entry.title === item.title)
      assert.ok(listEntry, String(grade))
      assert.match(listEntry.text, /Doctor grade: unavailable/, String(grade))
      assert.match(listEntry.text, /audit completeness is unknown/, String(grade))
      assert.doesNotMatch(listEntry.text, /Doctor grade: [A-F]\b/, String(grade))
    }
  })

  test('missing or malformed degraded data makes a successful doctor report incomplete', () => {
    const cases: Array<{ label: string; doctor: OfficeSourceResult }> = [
      { label: 'missing degraded', doctor: result({ grade: 'A' }, { status: 'ok', error: null }) },
      { label: 'string degraded', doctor: result({ grade: 'A', degraded: 'audit' }, { status: 'ok', error: null }) },
      { label: 'null degraded', doctor: result({ grade: 'A', degraded: null }, { status: 'ok', error: null }) },
      {
        label: 'non-reason entry',
        doctor: result({ grade: 'A', degraded: [42] }, { status: 'ok', error: null }),
      },
      {
        label: 'reasonless object entry',
        doctor: result({ grade: 'A', degraded: [{ detail: 'audit' }] }, { status: 'ok', error: null }),
      },
    ]
    for (const { label, doctor } of cases) {
      const view = buildOfficeViewModel(snapshot([slot('anvil', { doctor })]))
      const presidency = officeCardsForRoom(view, 'presidency')
      const item = presidency[0]
      assert.ok(item, label)
      const text = itemsText([item])
      assert.match(text, /Doctor grade: unavailable/, label)
      assert.match(text, /audit completeness is unknown/, label)
      assert.doesNotMatch(text, /Doctor grade: A\b/, label)
      assert.equal(item.degraded, true, label)
      assert.equal(officeCardsForRoom(view, 'medical').length, 0, label)

      const listEntry = view.list.find((entry) => entry.room === 'presidency' && entry.title === item.title)
      assert.ok(listEntry, label)
      assert.match(listEntry.text, /Doctor grade: unavailable/, label)
      assert.match(listEntry.text, /audit completeness is unknown/, label)
      assert.doesNotMatch(listEntry.text, /Doctor grade: A\b/, label)
    }

    const valid = buildOfficeViewModel(
      snapshot([
        slot('anvil', {
          doctor: result({ grade: 'D', degraded: [{ reason: 'could not read README.md' }] }),
        }),
      ]),
    )
    const medical = officeCardsForRoom(valid, 'medical')[0]
    assert.ok(medical)
    assert.match(itemsText([medical]), /Doctor grade: D/)
    assert.match(itemsText([medical]), /Audit incomplete: could not read README\.md/)
    assert.equal(medical.degraded, true)

    const clean = buildOfficeViewModel(snapshot([slot('anvil', { doctor: result({ grade: 'A', degraded: [] }) })]))
    const cleanItem = officeCardsForRoom(clean, 'presidency')[0]
    assert.ok(cleanItem)
    assert.match(itemsText([cleanItem]), /Doctor grade: A/)
    assert.doesNotMatch(itemsText([cleanItem]), /Audit incomplete/)
    assert.equal(cleanItem.degraded, false)
  })

  test('blank degraded and warning entries keep the existing room/list behaviour', () => {
    const view = buildOfficeViewModel(
      snapshot([
        slot('anvil', {
          doctor: result({ grade: 'A', degraded: [''] }),
          plan: result({ warnings: [''], suggestions: [] }),
        }),
      ]),
    )
    const item = officeCardsForRoom(view, 'presidency')[0]
    assert.ok(item)
    assert.match(itemsText([item]), /Doctor grade: A/)
    assert.doesNotMatch(itemsText([item]), /Audit incomplete/)
    assert.equal(item.planState, 'complete-empty')
  })

  test('Youth academy contains only explicitly marked slots', () => {
    const view = buildOfficeViewModel(fixture())
    assert.deepEqual(
      officeCardsForRoom(view, 'youthAcademy').map((item) => item.slot),
      ['anvil'],
    )
    assert.match(itemsText(officeCardsForRoom(view, 'youthAcademy')), /explicit mark/)
  })

  test('Dressing room distinguishes verified empty, failed source, liveness and orphan overlay', () => {
    const view = buildOfficeViewModel(fixture())
    const dressing = officeCardsForRoom(view, 'dressingRoom')
    assert.ok(dressing.some((item) => item.slot === 'anvil' && item.status === 'verified-empty'))
    assert.ok(
      dressing.some(
        (item) =>
          item.slot === 'CountryTracker' &&
          item.status === 'unavailable' &&
          /crew status exploded/.test(item.lines.join(' ')),
      ),
    )
    const claims = dressing.filter((item) => item.kind === 'claim')
    assert.deepEqual(
      claims.map((item) => [item.title, item.liveness, item.orphaned]),
      [
        ['alive-claim', 'alive', false],
        ['gone-claim', 'not-running', false],
        ['unknown-claim', 'unknown', true],
      ],
    )
    assert.deepEqual(claims[0]?.sprites, ['agentAlive'])
    assert.deepEqual(claims[1]?.sprites, ['agentNotRunning'])
    assert.deepEqual(claims[2]?.sprites, ['agentUnknown', 'agentOrphanOverlay'])
    const text = itemsText(claims)
    assert.match(text, /Agent: alive/)
    assert.match(text, /Agent: not running/)
    assert.match(text, /Agent: liveness unknown/)
    assert.match(text, /Orphaned: yes/)
  })

  test('malformed crew entries are counted as unavailable, not silently dropped or called empty', () => {
    const invalidEntries = [null, 42, 'not-a-claim', ['nested']]
    const allInvalid = buildOfficeViewModel(
      snapshot([
        slot('anvil', {
          crewStatus: result({ crew: invalidEntries }),
        }),
      ]),
    )
    const invalidDressing = officeCardsForRoom(allInvalid, 'dressingRoom')
    assert.equal(invalidDressing.filter((item) => item.kind === 'claim').length, 0)
    const invalidCard = invalidDressing.find((item) => /claim data invalid/.test(item.title))
    assert.ok(invalidCard)
    assert.equal(invalidCard.status, 'unavailable')
    assert.match(itemsText([invalidCard]), /Invalid claim entries: 4 of 4/)
    assert.doesNotMatch(itemsText(invalidDressing), /No claims are registered|No claim is registered/)
    assert.equal(
      allInvalid.list.filter((entry) => entry.room === 'dressingRoom' && /claim data invalid/.test(entry.title)).length,
      1,
    )

    const mixed = buildOfficeViewModel(
      snapshot([
        slot('anvil', {
          crewStatus: result({
            crew: [
              { key: 'valid-a', branch: 'feat/a', worktree: '/w/a', state: 'active', agentAlive: true },
              null,
              { key: 'valid-b', branch: 'feat/b', worktree: '/w/b', state: 'active', agentAlive: false },
              'invalid',
            ],
          }),
        }),
      ]),
    )
    const mixedDressing = officeCardsForRoom(mixed, 'dressingRoom')
    const mixedClaims = mixedDressing.filter((item) => item.kind === 'claim')
    assert.deepEqual(
      mixedClaims.map((item) => item.title),
      ['valid-a', 'valid-b'],
    )
    const mixedInvalid = mixedDressing.find((item) => /claim data invalid/.test(item.title))
    assert.ok(mixedInvalid)
    assert.match(itemsText([mixedInvalid]), /Invalid claim entries: 2 of 4/)
    assert.doesNotMatch(itemsText(mixedDressing), /No claims are registered|No claim is registered/)

    const validEmpty = buildOfficeViewModel(
      snapshot([
        slot('anvil', {
          crewStatus: result({ crew: [] }),
        }),
      ]),
    )
    const emptyItems = officeCardsForRoom(validEmpty, 'dressingRoom')
    assert.equal(emptyItems.length, 1)
    assert.equal(emptyItems[0]?.status, 'verified-empty')
    assert.doesNotMatch(itemsText(emptyItems), /claim data invalid/)
    assert.match(itemsText(emptyItems), /No claims are registered\./)
  })

  test('Presidency keeps the configured snapshot order instead of re-sorting by a constant list', () => {
    const reordered = fixture()
    reordered.slots = [reordered.slots[2]!, reordered.slots[0]!, reordered.slots[1]!]
    const view = buildOfficeViewModel(reordered)
    assert.deepEqual(
      officeCardsForRoom(view, 'presidency')
        .filter((item) => item.kind !== 'recommendation')
        .map((item) => item.slot),
      ['cannon-clash', 'anvil', 'CountryTracker'],
    )
  })

  test('the semantic list carries the same facts with canonical room names', () => {
    const view = buildOfficeViewModel(
      fixture(),
      {
        themeId: 'harbour',
        name: 'Harbour',
        labels: { presidency: 'The board', medical: 'Treatment room' },
        notices: ['theme notice'],
      },
      true,
    )
    assert.equal(view.rooms.find((room) => room.key === 'presidency')?.visualLabel, 'The board')
    assert.equal(view.rooms.find((room) => room.key === 'medical')?.visualLabel, 'Treatment room')
    assert.match(view.list.map((entry) => entry.text).join('\n'), /Presidency: anvil/)
    assert.match(view.list.map((entry) => entry.text).join('\n'), /Medical department: CountryTracker: grade D/)
    assert.doesNotMatch(view.list.map((entry) => entry.roomLabel).join(','), /The board|Treatment room/)
    assert.equal(view.hostedCi, OFFICE_HOSTED_CI_LABEL)
    assert.deepEqual(view.notices, ['snapshot notice', 'theme notice'])
    assert.equal(view.snapshotAt, AT)
  })

  test('B and C grades appear for their slots in the cards and the semantic list text', () => {
    const view = buildOfficeViewModel(
      snapshot([
        slot('anvil', { doctor: result({ grade: 'B', degraded: [] }) }),
        slot('CountryTracker', { doctor: result({ grade: 'C', degraded: [] }) }),
      ]),
      null,
      false,
      'posix',
    )
    const presidency = itemsText(officeCardsForRoom(view, 'presidency'))
    assert.match(presidency, /Doctor grade: B/)
    assert.match(presidency, /Doctor grade: C/)
    const list = view.list
      .filter((entry) => entry.room === 'presidency')
      .map((entry) => entry.text)
      .join('\n')
    assert.match(list, /Doctor grade: B/)
    assert.match(list, /Doctor grade: C/)
    assert.equal(officeCardsForRoom(view, 'medical').length, 0, 'B and C stay out of Medical')
  })

  test('default and synthetic themes keep evidence, argv and the hand-off identical', () => {
    const root = '/tmp/theme parity repo'
    const data = snapshot([
      slot('anvil', {
        plan: result(
          {
            warnings: [],
            suggestions: [{ id: 'fix:theme-parity', title: 'Keep evidence', detail: 'The facts do not move.' }],
          },
          { status: 'ok', error: null },
        ),
      }),
    ])
    data.slots[0]!.canonicalRoot = root
    data.slots[0]!.sources.plan.argv = ['plan', '--offline', '--json']
    data.slots[0]!.sources.plan.cwd = root

    const plain = buildOfficeViewModel(data, null, false, 'posix')
    const themed = buildOfficeViewModel(
      data,
      {
        themeId: 'synthetic',
        name: 'Synthetic club',
        labels: { presidency: 'The board', medical: 'Treatment room' },
        notices: ['theme notice'],
      },
      true,
      'posix',
    )
    const plainItems = officeCardsForRoom(plain, 'presidency')
    const themedItems = officeCardsForRoom(themed, 'presidency')
    assert.deepEqual(
      themedItems.map((item) => item.lines),
      plainItems.map((item) => item.lines),
      'theme labels must not change evidence or argv',
    )
    assert.deepEqual(
      themedItems.map((item) => item.title),
      plainItems.map((item) => item.title),
    )
    assert.equal(themed.rooms[0]?.visualLabel, 'The board')
    assert.equal(plain.rooms[0]?.visualLabel, OFFICE_ROOM_LABELS.presidency)
    assert.deepEqual(themedItems, plainItems)
  })

  test('validated cards show the canonical root and the official Work hand-off', () => {
    const root = "/tmp/Office check 'quoted' $HOME `tick`"
    const data = snapshot([
      slot('anvil', {
        plan: result(
          {
            warnings: [],
            suggestions: [{ id: 'fix:handoff', title: 'Hand off to Work', detail: 'Open the single-repo view.' }],
          },
          { status: 'ok', error: null },
        ),
      }),
    ])
    data.slots[0]!.canonicalRoot = root
    data.slots[0]!.sources.plan.cwd = root

    const view = buildOfficeViewModel(data, null, false, 'posix')
    // The slot-level facts (root, read command, hand-off) live on the one slot card.
    const card = officeCardsForRoom(view, 'presidency').find((item) => item.kind === 'slot')
    assert.ok(card)
    const text = card.lines.join('\n')
    assert.match(text, /Canonical root \(validated at snapshot time\):/)
    assert.ok(
      card.lines.includes(`Canonical root (validated at snapshot time): ${root}`),
      'the canonical root stays on its own line, unquoted',
    )
    const posixCommand = `anvil dashboard --repo '${root.replace(/'/g, "'\\''")}'`
    assert.ok(card.lines.includes(`POSIX shell: ${posixCommand}`), text)
    assert.match(text, /Open the printed startup URL, then select Work/)
    const list = view.list.find((entry) => entry.title === card.title)
    assert.ok(list)
    assert.match(list.text, /validated at snapshot time/)
    assert.match(list.text, /anvil dashboard --repo/)
  })

  test('a canonical root with a newline cannot add an apparent card line', () => {
    const root = '/tmp/office\nInjected line\rwith return'
    const data = snapshot([
      slot('anvil', {
        plan: result(
          {
            warnings: [],
            suggestions: [{ id: 'fix:handoff', title: 'Hand off to Work', detail: 'Open the single-repo view.' }],
          },
          { status: 'ok', error: null },
        ),
      }),
    ])
    data.slots[0]!.canonicalRoot = root
    data.slots[0]!.sources.plan.cwd = root

    const lines = officeHandoffLines(root, 'posix')
    assert.ok(
      lines.includes('Canonical root (validated at snapshot time): /tmp/office\\nInjected line\\rwith return'),
      lines.join('\n'),
    )
    assert.equal(lines.filter((line) => line.startsWith('Canonical root (validated at snapshot time):')).length, 1)
    assert.equal(
      lines.some((line) => /[\u0000-\u001f\u007f]/.test(line)),
      false,
      'displayed lines never contain raw control characters',
    )

    const view = buildOfficeViewModel(data, null, false, 'posix')
    const card = officeCardsForRoom(view, 'presidency').find((item) => item.kind === 'slot')
    assert.ok(card)
    assert.equal(card.lines.filter((line) => line.startsWith('Canonical root (validated at snapshot time):')).length, 1)
    assert.equal(
      card.lines.some((line) => /[\u0000-\u001f\u007f]/.test(line)),
      false,
    )
  })

  test('Windows hand-off renders PowerShell and cmd.exe with the root as one argument', () => {
    const root = String.raw`C:\Work\A & B ^ C\O'Brien`
    const commands = officeHandoffCommands(root, 'windows')
    assert.deepEqual(
      commands.map((entry) => entry.shell),
      ['PowerShell', 'cmd.exe'],
    )
    assert.equal(commands[0]?.command, String.raw`anvil dashboard --repo 'C:\Work\A & B ^ C\O''Brien'`)
    assert.equal(commands[1]?.command, String.raw`anvil dashboard --repo "C:\Work\A & B ^ C\O'Brien"`)
    assert.equal(parsePowershellRepo(commands[0]?.command ?? ''), root)
    assert.equal(parseCmdRepo(commands[1]?.command ?? ''), root)
    for (const entry of commands) assert.equal(entry.notice, null)

    const lines = officeHandoffLines(root, 'windows')
    assert.ok(lines.includes(`PowerShell: ${commands[0]?.command}`))
    assert.ok(lines.includes(`cmd.exe: ${commands[1]?.command}`))

    const trailingRoot = 'C:\\trailing\\'
    const trailing = officeHandoffCommands(trailingRoot, 'windows')
    assert.equal(trailing[1]?.command, 'anvil dashboard --repo "C:\\trailing\\\\"')
    assert.equal(parseCmdRepo(trailing[1]?.command ?? ''), trailingRoot)
  })

  test('cmd.exe shows a clear notice instead of a wrong command for unsafe paths', () => {
    for (const root of [String.raw`C:\100%\repo`, String.raw`C:\bang!\repo`, String.raw`C:\quote"repo`]) {
      const commands = officeHandoffCommands(root, 'windows')
      assert.equal(commands[0]?.command, `anvil dashboard --repo '${root}'`, root)
      assert.equal(commands[1]?.command, null, root)
      assert.match(commands[1]?.notice ?? '', /cannot be safely quoted for cmd\.exe/, root)
    }
  })

  test('POSIX and PowerShell hand-off commands round-trip every quoted character', () => {
    const roots = [
      '/tmp/with spaces/repo',
      '/tmp/with \'single\' and "double"/repo',
      '/tmp/with $HOME and `backticks`/repo',
    ]
    for (const root of roots) {
      const posix = officeHandoffCommands(root, 'posix')[0]
      assert.equal(parsePosixRepo(posix?.command ?? ''), root)
      const powershell = officeHandoffCommands(root, 'windows')[0]
      assert.equal(parsePowershellRepo(powershell?.command ?? ''), root)
    }

    const newline = officeHandoffCommands('/tmp/line\nbreak', 'posix')[0]
    assert.equal(newline?.command, null)
    assert.match(newline?.notice ?? '', /control characters/)
    assert.match(officeHandoffLines('/tmp/line\rbreak', 'posix').join('\n'), /control characters/)
  })

  test('all 40 agents in one room are rendered in both the scene and the list', () => {
    const crew = Array.from({ length: 40 }, (_, index) => ({
      key: `claim-${String(index).padStart(2, '0')}`,
      branch: `feat/${String(index)}`,
      worktree: `/w/${String(index)}`,
      state: 'active',
      agentAlive: index % 3 === 0 ? true : index % 3 === 1 ? false : null,
      orphaned: index === 39,
    }))
    const view = buildOfficeViewModel(
      snapshot([
        slot('anvil', {
          crewStatus: result({ crew }),
        }),
      ]),
    )
    const dressing = officeCardsForRoom(view, 'dressingRoom')
    const claims = dressing.filter((item) => item.kind === 'claim')
    assert.equal(claims.length, 40)
    assert.deepEqual(
      claims.map((item) => item.title),
      crew.map((claim) => claim.key),
    )
    const listClaims = view.list.filter((entry) => entry.room === 'dressingRoom' && entry.kind === 'claim')
    assert.equal(listClaims.length, 40)
    assert.doesNotMatch(JSON.stringify(view), /\+?\d+\s+more/i)
    assert.equal(officeCardsForSlot(view, 'anvil').length >= 40, true)
  })

  test('liveness mapping never turns an unknown probe into not running', () => {
    assert.equal(officeLiveness(true), 'alive')
    assert.equal(officeLiveness(false), 'not-running')
    assert.equal(officeLiveness(null), 'unknown')
    assert.equal(officeLiveness(undefined), 'unknown')
    assert.equal(officeLiveness('unknown'), 'unknown')
    assert.equal(officeLivenessText('unknown'), 'liveness unknown')
    assert.equal(officeLivenessSprite('not-running'), 'agentNotRunning')
  })
})

describe('Office fallback state machine', () => {
  test('starts without art, enables the scene and labels only after decode, and falls back on failure', () => {
    const pending = initialOfficeImageState()
    assert.equal(pending.status, 'pending')
    assert.equal(pending.sceneVisible, false)
    assert.equal(pending.labelsApplied, false)
    assert.equal(pending.fallbackNotice, null)

    const loaded = officeImageStateAfter(pending, 'loaded')
    assert.deepEqual(loaded, { status: 'loaded', sceneVisible: true, labelsApplied: true, fallbackNotice: null })

    const failed = officeImageStateAfter(loaded, 'failed')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.sceneVisible, false)
    assert.equal(failed.labelsApplied, false)
    assert.equal(failed.fallbackNotice, OFFICE_FALLBACK_NOTICE)
    assert.equal(officeFallbackState('failed').fallbackNotice, OFFICE_FALLBACK_NOTICE)
  })

  test('canonical labels are used until the image has decoded, even when theme labels exist', () => {
    const presentation = {
      themeId: 'harbour',
      name: 'Harbour Lantern FC',
      labels: { presidency: 'The board' },
      notices: [],
    }
    const before = buildOfficeViewModel(fixture(), presentation, false)
    const after = buildOfficeViewModel(fixture(), presentation, true)
    assert.equal(before.rooms[0]?.visualLabel, OFFICE_ROOM_LABELS.presidency)
    assert.equal(after.rooms[0]?.visualLabel, 'The board')
    assert.equal(before.list[0]?.roomLabel, OFFICE_ROOM_LABELS.presidency)
    assert.equal(after.list[0]?.roomLabel, OFFICE_ROOM_LABELS.presidency)
  })

  test('buildOfficeView is the same view as buildOfficeViewModel', () => {
    const view = buildOfficeViewModel(fixture())
    assert.deepEqual(buildOfficeView(fixture()), view)
  })
})

describe('Office form collapse and skip link', () => {
  test('both forms start collapsed at every width, with no viewport listener', async () => {
    assert.match(OFFICE_CLIENT_SCRIPT, /office-questions-collapse/)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-handoff-collapse/)
    // One deliberate collapse on load (ADR-0032 amendment); no width-driven reopening.
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /matchMedia/)

    for (const imageOk of [true, false]) {
      const dom = await renderOfficeClient({ imageOk })
      for (const id of ['office-questions-collapse', 'office-handoff-collapse']) {
        const element = dom.registry.get(id)
        assert.ok(element, `${id} must exist`)
        assert.equal(element.open, false, `${id} must start collapsed`)
      }
    }
  })

  test('a form the user re-opens stays open across a snapshot refresh', async () => {
    const dom = await renderOfficeClient({ imageOk: true })
    for (const id of ['office-questions-collapse', 'office-handoff-collapse']) {
      const element = dom.registry.get(id)
      assert.ok(element)
      element.open = true
    }
    const refresh = dom.registry.get('office-refresh')
    assert.ok(refresh, 'office-refresh must exist')
    const clicks = refresh.listeners.click ?? []
    assert.ok(clicks.length > 0, 'the refresh button must have a click handler')
    for (const listener of clicks) listener()
    await new Promise((resolve) => setTimeout(resolve, 50))
    for (const id of ['office-questions-collapse', 'office-handoff-collapse']) {
      assert.equal(dom.registry.get(id)?.open, true, `${id} must not re-collapse on refresh`)
    }
  })

  test('the skip link is shown only while the floor exists', async () => {
    const loaded = await renderOfficeClient({ imageOk: true })
    const shownSkip = loaded.registry.get('office-skip')
    assert.ok(shownSkip, 'office-skip must exist')
    assert.equal(shownSkip.hidden, false)

    const failed = await renderOfficeClient({ imageOk: false })
    const hiddenSkip = failed.registry.get('office-skip')
    assert.ok(hiddenSkip, 'office-skip must exist')
    assert.equal(hiddenSkip.hidden, true)
  })
})

describe('Office dispatch page', () => {
  const withDispatch = (overrides: Record<string, unknown> = {}): OfficeSnapshot & { dispatch: unknown } => ({
    ...fixture(),
    dispatch: {
      enabled: true,
      approval: 'terminal',
      instructionChars: 1500,
      selections: [{ id: 'sel-1', label: 'anvil · gh-42 (fix) · gh-42' }],
      refused: [{ slotId: 'CountryTracker', claimKey: 'gh-7', reason: 'the worktree is absent' }],
      ...overrides,
    },
  })

  test('the panel is hidden unless the session offers dispatch, then lists what the server sent', async () => {
    const plain = await renderOfficeClient({ imageOk: true })
    assert.equal(plain.registry.get('office-dispatch')?.hidden, true, 'no dispatch without the session opt-in')

    const dom = await renderOfficeClient({ imageOk: true, snapshot: withDispatch() })
    assert.equal(dom.registry.get('office-dispatch')?.hidden, false)
    const select = dom.registry.get('office-dispatch-selection')
    assert.ok(select)
    assert.equal(select.children.length, 1)
    assert.equal(select.children[0]?.value, 'sel-1')
    assert.equal(select.children[0]?.textContent, 'anvil · gh-42 (fix) · gh-42')
    assert.equal(dom.registry.get('office-dispatch-instruction')?.getAttribute('maxlength'), '1500')
    const refused = dom.registry.get('office-dispatch-refused')
    assert.ok(refused)
    assert.equal(refused.hidden, false)
    assert.match(refused.textContent, /CountryTracker gh-7: the worktree is absent/)
  })

  test('the panel states an unavailable host with its specific reason as plain text', async () => {
    const unavailable = await renderOfficeClient({
      imageOk: true,
      snapshot: withDispatch({
        availability: {
          available: false,
          code: 'bubblewrap-unavailable',
          reason: '<bubblewrap> is not installed',
        },
      }),
    })
    const note = unavailable.registry.get('office-dispatch-note')?.textContent ?? ''
    assert.match(note, /This host cannot launch/)
    assert.match(note, /bubblewrap-unavailable/)
    // textContent, not markup: the angle brackets stay literal text.
    assert.match(note, /<bubblewrap> is not installed/)

    const capable = await renderOfficeClient({
      imageOk: true,
      snapshot: withDispatch({ availability: { available: true, code: 'available', reason: null } }),
    })
    assert.doesNotMatch(capable.registry.get('office-dispatch-note')?.textContent ?? '', /cannot launch/)
  })

  test('preview, confirm and order send only the selection and instruction, and keep tokens out of the page', async () => {
    const previewToken = 'preview-secret-token'
    const writeToken = 'write-secret-token'
    const dom = await renderOfficeClient({
      imageOk: true,
      snapshot: withDispatch(),
      dispatchReplies: {
        '/api/dispatch/preview': [
          {
            ok: true,
            status: 200,
            payload: {
              previewToken,
              expiresAt: '2026-12-16T11:00:00.000Z',
              preview: {
                selection: {
                  slotId: 'anvil',
                  repositoryRoot: '/repo',
                  claimKey: 'gh-42',
                  branch: 'fix',
                  ticket: { key: 'gh-42' },
                },
                instruction: 'Fix it.',
              },
            },
          },
        ],
        '/api/dispatch/accept': [
          { ok: true, status: 200, payload: { writeToken, expiresAt: '2026-12-16T11:01:00.000Z' } },
        ],
        '/api/dispatch/order': [{ ok: true, status: 201, payload: { orderId: 'a'.repeat(32), state: 'PENDING' } }],
      },
    })
    const instruction = dom.registry.get('office-dispatch-instruction')
    assert.ok(instruction)
    instruction.value = 'Fix it.'

    dom.registry.get('office-dispatch-preview')?.listeners.click?.[0]?.()
    await waitFor(
      () => (dom.registry.get('office-dispatch-status')?.textContent ?? '').includes('Preview ready'),
      'the preview status',
    )
    const previewRequest = dom.requests[0]
    assert.equal(previewRequest?.path, '/api/dispatch/preview')
    assert.deepEqual(JSON.parse(previewRequest?.init?.body ?? ''), { selectionId: 'sel-1', instruction: 'Fix it.' })
    assert.equal(previewRequest?.init?.headers?.['x-anvil-preview-token'], undefined)
    assert.match(dom.registry.get('office-dispatch-preview-area')?.text() ?? '', /\/repo/)
    assert.match(dom.registry.get('office-dispatch-preview-area')?.text() ?? '', /Instruction: Fix it\./)

    dom.registry.get('office-dispatch-accept')?.listeners.click?.[0]?.()
    await waitFor(
      () => (dom.registry.get('office-dispatch-status')?.textContent ?? '').includes('Preview confirmed'),
      'the confirmation status',
    )
    assert.equal(dom.requests[1]?.init?.headers?.['x-anvil-preview-token'], previewToken)

    dom.registry.get('office-dispatch-order')?.listeners.click?.[0]?.()
    await waitFor(
      () => (dom.registry.get('office-dispatch-status')?.textContent ?? '').includes('is pending'),
      'the order status',
    )
    assert.equal(dom.requests[2]?.init?.headers?.['x-anvil-write-token'], writeToken)
    assert.match(
      dom.registry.get('office-dispatch-status')?.textContent ?? '',
      /Approve it by typing its id in the terminal/,
    )
    assert.match(
      dom.registry.get('office-dispatch-status')?.textContent ?? '',
      /decides whether the launch can run here/,
    )

    const panel = dom.registry.get('office-dispatch')
    assert.ok(panel)
    assert.doesNotMatch(panel.text(), new RegExp(`${previewToken}|${writeToken}`), 'tokens never reach the page')
    assert.equal(dom.registry.get('office-dispatch-accept')?.disabled, true, 'the preview token is spent')
    assert.equal(dom.registry.get('office-dispatch-order')?.disabled, true, 'the write token is spent')
  })

  test('editing the instruction drops the preview and both tokens', async () => {
    const dom = await renderOfficeClient({
      imageOk: true,
      snapshot: withDispatch(),
      dispatchReplies: {
        '/api/dispatch/preview': [
          {
            ok: true,
            status: 200,
            payload: {
              previewToken: 'preview-token',
              expiresAt: '2026-12-16T11:00:00.000Z',
              preview: { selection: { slotId: 'anvil' }, instruction: 'Fix it.' },
            },
          },
        ],
        '/api/dispatch/accept': [{ ok: true, status: 200, payload: { writeToken: 'write-token', expiresAt: 'x' } }],
      },
    })
    const instruction = dom.registry.get('office-dispatch-instruction')
    assert.ok(instruction)
    instruction.value = 'Fix it.'
    dom.registry.get('office-dispatch-preview')?.listeners.click?.[0]?.()
    await waitFor(
      () => (dom.registry.get('office-dispatch-status')?.textContent ?? '').includes('Preview ready'),
      'the preview status',
    )
    dom.registry.get('office-dispatch-accept')?.listeners.click?.[0]?.()
    await waitFor(
      () => (dom.registry.get('office-dispatch-status')?.textContent ?? '').includes('Preview confirmed'),
      'the confirmation status',
    )
    assert.equal(dom.registry.get('office-dispatch-order')?.disabled, false)

    instruction.value = 'Changed after confirming.'
    instruction.listeners.input?.[0]?.()
    assert.equal(dom.registry.get('office-dispatch-accept')?.disabled, true)
    assert.equal(dom.registry.get('office-dispatch-order')?.disabled, true)
    assert.equal(dom.registry.get('office-dispatch-preview-area')?.hidden, true)
  })
})

describe('Office image failure fallback', () => {
  for (const mode of [
    { name: 'the image element fires onerror', imageBehavior: 'error' as const },
    { name: 'img.decode() rejects after onload', imageBehavior: 'decode-reject' as const },
  ]) {
    test(`hides the scene and keeps the canonical list when ${mode.name}`, async () => {
      const data = themedSnapshot()
      const dom = await renderOfficeClient({ imageOk: true, imageBehavior: mode.imageBehavior, snapshot: data })
      assertCanonicalFallback(dom, data)
    })
  }
})

describe('the generated browser script is pinned', () => {
  test('a dropped function or a new captured binding cannot change it silently', () => {
    // The script is assembled from function sources with fn.toString(). A function left out
    // of OFFICE_CLIENT_FUNCTIONS, or one that starts capturing a module binding, can still
    // pass every Node-side test because Node resolves those bindings. The pin makes any
    // change to the page's source a deliberate, reviewed update.
    assert.equal(
      createHash('sha256').update(OFFICE_CLIENT_SCRIPT).digest('hex'),
      '38c2e070f6e39104fbbe0616e85a231cb9a88317ca3e8e341b6380b5aa8ac413',
    )
  })
})
