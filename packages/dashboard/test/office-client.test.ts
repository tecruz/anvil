/**
 * The Office view model, text equivalent and fallback state machine. These are the same
 * function sources serialized into `/app.js`; no browser or DOM library is needed here.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import {
  assignOfficeRooms,
  buildOfficeView,
  buildOfficeViewModel,
  initialOfficeImageState,
  OFFICE_AGENT_POSITION_COUNT,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_CSS,
  OFFICE_FALLBACK_NOTICE,
  OFFICE_FLOOR_COLUMNS,
  OFFICE_FLOOR_ROWS,
  OFFICE_HOSTED_CI_LABEL,
  OFFICE_HTML,
  OFFICE_ROOM_FLOOR_SLOTS,
  OFFICE_ROOM_KEYS,
  OFFICE_ROOM_LABELS,
  OFFICE_ROOM_PROP_SLOTS,
  OFFICE_SLOT_NAMES,
  type OfficePresentation,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
  type OfficeSourceResult,
  type OfficeSourceStatus,
  officeCardsForRoom,
  officeCardsForSlot,
  officeFallbackState,
  officeImageStateAfter,
  officeLiveness,
  officeLivenessSprite,
  officeLivenessText,
  officePropClass,
  officeTileClass,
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

class OfficeDomElement {
  children: OfficeDomElement[] = []
  attributes = new Map<string, string>()
  listeners: Record<string, Array<() => void>> = {}
  textContent = ''
  className = ''
  hidden = false
  disabled = false
  readonly tag: string
  private identifier = ''
  private readonly register: (id: string, element: OfficeDomElement) => void

  constructor(tag: string, register: (id: string, element: OfficeDomElement) => void) {
    this.tag = tag
    this.register = register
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

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners[type] ?? []
    list.push(listener)
    this.listeners[type] = list
  }

  replaceChildren(...children: OfficeDomElement[]): void {
    this.children = children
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
}

function createOfficeDom(): OfficeDom {
  const registry = new Map<string, OfficeDomElement>()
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

  return { document, registry, links }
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

function roomSection(dom: OfficeDom, key: string): OfficeDomElement {
  const rooms = dom.registry.get('office-rooms')
  assert.ok(rooms, 'office-rooms must exist')
  const found = collect(rooms).find((element) => hasClass(element, `office-room-${key}`))
  assert.ok(found, `room ${key} must be rendered`)
  return found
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
  snapshot?: OfficeSnapshot & { presentation?: OfficePresentation }
}): Promise<OfficeDom> {
  const behavior = options.imageBehavior ?? 'load'
  const dom = createOfficeDom()
  const context = createContext({
    console,
    document: dom.document,
    Image: officeDomImageFor(behavior),
    fetch: async (input: string): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> => {
      if (input === '/assets/office.png') {
        return { ok: options.imageOk, status: options.imageOk ? 200 : 403, json: async () => null }
      }
      if (input.startsWith('/api/snapshot')) {
        return { ok: true, status: 200, json: async () => options.snapshot ?? fixture() }
      }
      return { ok: false, status: 404, json: async () => null }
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
      withClass(section, 'office-list-item-heading').map((element) => element.textContent),
      room.items.map((item) => item.title),
      `${key} must keep every item in the semantic list`,
    )
  }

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

  test('CSS positions every sprite from the atlas table and is built from the palette', () => {
    assert.match(OFFICE_CSS, /--office-cell: 64px/)
    assert.match(OFFICE_CSS, /\.sprite-floor-presidency \{ background-position: -0px -0px; \}/)
    assert.match(OFFICE_CSS, /\.sprite-agent-orphan-overlay \{ background-position: -192px -128px; \}/)
    assert.match(OFFICE_CSS, /url\("\/assets\/office\.png"\)/)
  })

  test('CSS generates the isometric floor, every room prop and the agent stagger fallback', () => {
    for (let row = 0; row < OFFICE_FLOOR_ROWS; row += 1) {
      for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
        assert.match(OFFICE_CSS, new RegExp(`\\.office-tile-r${row}-c${col} \\{ left: \\d+px; top: \\d+px; \\}`))
      }
    }
    for (const key of OFFICE_ROOM_KEYS) {
      const floorSlot = OFFICE_ROOM_FLOOR_SLOTS[key]
      assert.ok(floorSlot)
      assert.match(OFFICE_CSS, new RegExp(`\\.${officeTileClass(key)} \\{ background-position: -\\d+px -\\d+px; \\}`))
      for (const prop of OFFICE_ROOM_PROP_SLOTS[key]) {
        assert.match(OFFICE_CSS, new RegExp(`\\.${officePropClass(key, prop)} \\{ left: \\d+px; top: \\d+px; \\}`))
      }
    }
    for (let index = 0; index < OFFICE_AGENT_POSITION_COUNT; index += 1) {
      assert.match(
        OFFICE_CSS,
        new RegExp(`\\.office-agent-pos-${index} \\{ position: absolute; left: \\d+px; top: \\d+px; \\}`),
      )
    }
    assert.match(OFFICE_CSS, /\.office-agent-overflow\s*{[^}]*grid-template-columns:\s*repeat\(auto-fill/s)
    assert.match(OFFICE_CSS, /\.office-agent-flow:nth-child\(2n\)\s*{[^}]*transform:/s)
    assert.match(OFFICE_CSS, /\.office-agent-flow:nth-child\(3n\)\s*{[^}]*transform:/s)
    assert.match(OFFICE_CSS, /\.office-scene-plane\s*{[^}]*min-width:\s*28rem/s)
    assert.match(OFFICE_CSS, /\.office-floor-plane\s*{[^}]*height:\s*17rem/s)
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
  test('every room renders floor tiles, its fixed props and one sprite per claim', async () => {
    const view = buildOfficeViewModel(fixture())
    const dom = await renderOfficeClient({ imageOk: true })
    for (const room of view.rooms) {
      const section = roomSection(dom, room.key)
      const tiles = withClass(section, 'office-tile')
      assert.equal(tiles.length, OFFICE_FLOOR_COLUMNS * OFFICE_FLOOR_ROWS, room.key)
      assert.ok(hasClass(tiles[0]!, 'office-tile-r0-c0'), room.key)
      assert.ok(
        hasClass(tiles[tiles.length - 1]!, `office-tile-r${OFFICE_FLOOR_ROWS - 1}-c${OFFICE_FLOOR_COLUMNS - 1}`),
        room.key,
      )
      for (const tile of tiles) {
        assert.ok(hasClass(tile, officeTileClass(room.key)), room.key)
        assert.equal(tile.attributes.get('aria-hidden'), 'true', room.key)
      }

      const props = withClass(section, 'office-prop')
      assert.equal(props.length, OFFICE_ROOM_PROP_SLOTS[room.key].length, room.key)
      for (const prop of OFFICE_ROOM_PROP_SLOTS[room.key]) {
        assert.ok(
          props.some((element) => hasClass(element, officePropClass(room.key, prop))),
          `${room.key} must place ${prop}`,
        )
      }
      for (const prop of props) assert.equal(prop.attributes.get('aria-hidden'), 'true', room.key)

      const claims = room.items.filter((item) => item.liveness !== null)
      assert.equal(withClass(section, 'office-agent').length, claims.length, room.key)
      assert.equal(withClass(section, 'office-card').length, room.items.length, room.key)
    }

    const dressing = roomSection(dom, 'dressingRoom')
    const overlays = withClass(dressing, 'office-agent-overlay')
    assert.equal(overlays.length, 1)
    assert.ok(hasClass(overlays[0]!, 'sprite-agent-orphan-overlay'))

    const list = dom.registry.get('office-list-body')
    assert.ok(list)
    for (const room of view.rooms) {
      const listRoom: OfficeDomElement | undefined = collect(list).find(
        (element) => element.id === `list-room-${room.key}`,
      )
      assert.ok(listRoom, room.key)
      assert.equal(withClass(listRoom, 'office-list-item').length, room.items.length, room.key)
    }

    for (const root of [dom.registry.get('office-rooms'), dom.registry.get('office-list-body')]) {
      assert.ok(root)
      for (const element of collect(root)) {
        assert.equal(element.attributes.has('style'), false, `inline style on ${element.tag}`)
      }
    }
    assert.doesNotMatch(OFFICE_HTML, /\sstyle=/i)
    assert.doesNotMatch(JSON.stringify(view), /\+?\d+\s+more/i)
  })

  test('40 claims render 40 sprites, 40 cards and 40 list items with a scrollable stagger fallback', async () => {
    const crew = Array.from({ length: 40 }, (_, index) => ({
      key: `claim-${String(index).padStart(2, '0')}`,
      branch: `feat/${String(index)}`,
      worktree: `/w/${String(index)}`,
      state: 'active',
      agentAlive: index % 3 === 0 ? true : index % 3 === 1 ? false : null,
      orphaned: index === 39,
    }))
    const data = snapshot([
      slot('anvil', {
        crewStatus: result({ crew }),
      }),
    ])
    const dom = await renderOfficeClient({ imageOk: true, snapshot: data })
    const dressing = roomSection(dom, 'dressingRoom')
    const agents = withClass(dressing, 'office-agent')
    assert.equal(agents.length, 40)
    assert.equal(withClass(dressing, 'office-card').length, 40)
    assert.equal(withClass(dressing, 'office-agent-overlay').length, 1)

    const flowing = withClass(dressing, 'office-agent-flow')
    assert.equal(flowing.length, 40 - OFFICE_AGENT_POSITION_COUNT)
    assert.equal(withClass(dressing, 'office-agent-overflow').length, 1)
    for (let index = 0; index < OFFICE_AGENT_POSITION_COUNT; index += 1) {
      assert.equal(withClass(dressing, `office-agent-pos-${index}`).length, 1, `position ${index}`)
    }

    const list = dom.registry.get('office-list-body')
    assert.ok(list)
    const listRoom: OfficeDomElement | undefined = collect(list).find(
      (element) => element.id === 'list-room-dressingRoom',
    )
    assert.ok(listRoom)
    assert.equal(withClass(listRoom, 'office-list-item').length, 40)
    assert.doesNotMatch(JSON.stringify(collect(dressing).map((element) => element.textContent)), /\+?\d+\s+more/i)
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

  test('Presidency keeps the fixed board order even if the snapshot lists slots differently', () => {
    const reordered = fixture()
    reordered.slots = [reordered.slots[2]!, reordered.slots[0]!, reordered.slots[1]!]
    const view = buildOfficeViewModel(reordered)
    assert.deepEqual(
      officeCardsForRoom(view, 'presidency')
        .filter((item) => item.kind !== 'recommendation')
        .map((item) => item.slot),
      ['anvil', 'CountryTracker', 'cannon-clash'],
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
