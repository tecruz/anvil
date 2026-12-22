/**
 * The Office browser client.
 *
 * The DOM glue, the serialized constants and the `/app.js` assembly. The view model it
 * renders lives in `office-client-model.ts`; the same function sources are serialized here
 * so the tested view model is the one the page runs.
 */

import {
  answerOfficeQuestion,
  buildOfficeViewModel,
  initialOfficeImageState,
  OFFICE_CLIENT_CONSTANTS,
  OFFICE_CLIENT_FUNCTIONS,
  OFFICE_QUESTIONS,
  OFFICE_ZONE_PROP_SLOTS,
  type OfficeFloorGeometry,
  type OfficeGeometryBox,
  type OfficeHandoffPreview,
  type OfficeImageState,
  type OfficePresentation,
  type OfficeQuestionAnswer,
  type OfficeQuestionScope,
  type OfficeQuestionStatus,
  type OfficeRoomKey,
  type OfficeViewItem,
  type OfficeViewModel,
  officeFloorGeometry,
  officeFloorScrollOffset,
  officeHandoffClaims,
  officeHandoffDecision,
  officeHandoffPreview,
  officeImageStateAfter,
  officeKebab,
  officeLivenessSprite,
  officePropClass,
  officeSpriteClass,
  officeTileClass,
} from './office-client-model.ts'
import type { OfficeSlotName, OfficeSnapshot } from './office-snapshot.ts'

interface OfficeClientElement {
  className: string
  id: string
  hidden: boolean
  open: boolean
  textContent: string | null
  disabled: boolean
  value: string
  scrollTop: number
  scrollLeft: number
  clientWidth: number
  clientHeight: number
  appendChild(child: OfficeClientElement): OfficeClientElement
  setAttribute(name: string, value: string): void
  addEventListener(type: string, listener: () => void): void
  replaceChildren(...children: OfficeClientElement[]): void
  focus?(): void
  select?(): void
}

interface OfficeClientDocument {
  createElement(tag: string): OfficeClientElement
  getElementById(id: string): OfficeClientElement | null
}

/**
 * The floor lookups a rendered scene hands to the list cards. It exists only while the
 * atlas is decoded: without a floor there is nothing to highlight or scroll, so the cards
 * stay plain and focusable (ADR-0032).
 */
interface OfficeFloorFocus {
  viewport: OfficeClientElement
  geometry: OfficeFloorGeometry
  agentElements: Record<OfficeRoomKey, OfficeClientElement[]>
  agentBoxes: Record<OfficeRoomKey, OfficeGeometryBox[]>
  propElements: Record<string, OfficeClientElement>
  propBoxes: Record<string, OfficeGeometryBox>
  zoneTileElements: Record<OfficeRoomKey, OfficeClientElement | null>
  zoneTileBoxes: Record<OfficeRoomKey, OfficeGeometryBox | null>
}

interface OfficeClientImage {
  onerror: (() => void) | null
  onload: (() => void) | null
  decode?: () => Promise<void>
  src: string
}

declare const document: OfficeClientDocument
declare const Image: new () => OfficeClientImage
declare const navigator: {
  userAgent?: string
  platform?: string
  clipboard?: { writeText(text: string): Promise<void> }
}
declare const fetch: (
  input: string,
  init?: {
    credentials?: string
    method?: string
    headers?: Record<string, string>
    body?: string
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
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
    handoffPreview: OfficeHandoffPreview | null
  } = {
    snapshot: null,
    presentation: null,
    image: initialOfficeImageState(),
    loading: false,
    refreshError: null,
    handoffPreview: null,
  }

  // Set by renderScene while the atlas is decoded and consumed by renderList; null means
  // there is no floor to highlight, so cards render plain (ADR-0032).
  let floorFocus: OfficeFloorFocus | null = null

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
    // are calculated; the DOM only adds generated classes. Room names live in the legend
    // above the viewport, so the plane contains only floor, props and agents.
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

    const zoneTileElements: Record<OfficeRoomKey, OfficeClientElement | null> = {
      presidency: null,
      dressingRoom: null,
      medical: null,
      youthAcademy: null,
    }
    const zoneTileBoxes: Record<OfficeRoomKey, OfficeGeometryBox | null> = {
      presidency: null,
      dressingRoom: null,
      medical: null,
      youthAcademy: null,
    }
    for (const tile of geometry.tiles) {
      const roomClass = tile.room === null ? 'office-walkway' : officeTileClass(tile.room)
      const node = make('span', `office-tile office-cell-r${tile.row}-c${tile.col} office-col-${tile.col} ${roomClass}`)
      node.setAttribute('aria-hidden', 'true')
      if (tile.room !== null && zoneTileElements[tile.room] === null) {
        zoneTileElements[tile.room] = node
        zoneTileBoxes[tile.room] = tile
      }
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

    const legend = make('div', 'office-legend')
    legend.setAttribute('aria-label', 'Room legend')
    for (const room of view.rooms) {
      const item = make('div', `office-legend-item office-legend-item-${officeKebab(room.key)}`)
      const swatch = make(
        'span',
        `office-legend-swatch office-legend-swatch-${officeKebab(room.key)} ${officeTileClass(room.key)}`,
      )
      swatch.setAttribute('aria-hidden', 'true')
      const label = make('span', 'office-legend-label', room.visualLabel)
      item.appendChild(swatch)
      item.appendChild(label)
      legend.appendChild(item)
    }

    viewport.appendChild(plane)
    target.appendChild(legend)
    target.appendChild(viewport)

    // The list cards consume these lookups; the scene renders no cards of its own
    // (ADR-0032). Focus still scrolls only this viewport, never the page.
    floorFocus = {
      viewport,
      geometry,
      agentElements,
      agentBoxes,
      propElements,
      propBoxes,
      zoneTileElements,
      zoneTileBoxes,
    }
  }

  /**
   * Give one list card the floor behaviour the rail used to own. The card is the only
   * rendering of the item (ADR-0032); focusing it scrolls and highlights only the floor
   * viewport. When the atlas failed there is no floor, so no listener is attached.
   */
  function attachFloorFocus(
    card: OfficeClientElement,
    room: OfficeRoomKey,
    item: OfficeViewItem,
    agentIndex: number,
  ): void {
    const focus = floorFocus
    if (focus === null) return
    let focusTarget = focus.zoneTileElements[room]
    let focusBox = focus.zoneTileBoxes[room]
    for (const slot of OFFICE_ZONE_PROP_SLOTS[room]) {
      const prop = focus.propElements[slot]
      const box = focus.propBoxes[slot]
      if (prop !== undefined && box !== undefined) {
        focusTarget = prop
        focusBox = box
        break
      }
    }
    if (item.liveness !== null) {
      const agent = focus.agentElements[room][agentIndex]
      const box = focus.agentBoxes[room][agentIndex]
      if (agent !== undefined && box !== undefined) {
        focusTarget = agent
        focusBox = box
      }
    } else {
      for (const sprite of item.sprites) {
        const prop = focus.propElements[sprite]
        const box = focus.propBoxes[sprite]
        if (prop !== undefined && box !== undefined) {
          focusTarget = prop
          focusBox = box
          break
        }
      }
    }
    if (focusTarget === null || focusBox === null) return
    const targetElement = focusTarget
    const targetBox = focusBox
    card.addEventListener('focus', () => {
      setFloorHighlight(targetElement, true)
      const next = officeFloorScrollOffset(targetBox, focus.geometry.firstRow, focus.viewport)
      focus.viewport.scrollLeft = next.left
      focus.viewport.scrollTop = next.top
    })
    card.addEventListener('blur', () => {
      setFloorHighlight(targetElement, false)
    })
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
      let agentIndex = 0
      for (const item of room.items) {
        // The list card is the item's single rendering and its only tab stop.
        const card = make('article', 'office-card')
        card.setAttribute('tabindex', '0')
        card.setAttribute('aria-label', `${room.label}: ${item.title}`)
        card.appendChild(make('h4', 'office-card-heading', item.title))
        for (const line of item.lines) card.appendChild(make('p', 'office-card-line', line))
        attachFloorFocus(card, room.key, item, agentIndex)
        if (item.liveness !== null) agentIndex += 1
        section.appendChild(card)
      }
      target.appendChild(section)
    }
  }

  function questionAnswerStatusText(status: OfficeQuestionStatus): string {
    if (status === 'finding') return 'Finding'
    if (status === 'none') return 'None'
    return 'Unknown'
  }

  function clearQuestionAnswer(): void {
    const target = document.getElementById('office-question-result')
    if (target !== null) target.replaceChildren()
  }

  function renderQuestionAnswer(answer: OfficeQuestionAnswer | null): void {
    const target = document.getElementById('office-question-result')
    if (target === null) return
    target.replaceChildren()
    if (answer === null) return
    target.appendChild(make('h3', 'office-question-answer-heading', answer.question))
    target.appendChild(
      make(
        'p',
        'office-question-meta',
        `Scope: ${answer.scope === 'all' ? 'All slots' : answer.scope} · Snapshot: ${answer.snapshotAt}`,
      ),
    )
    target.appendChild(
      make('p', 'office-question-summary', `${questionAnswerStatusText(answer.summaryStatus)}: ${answer.summary}`),
    )
    for (const slot of answer.slots) {
      const section = make('section', 'office-question-slot')
      section.appendChild(
        make('h4', 'office-question-slot-heading', `${slot.slot}: ${questionAnswerStatusText(slot.status)}`),
      )
      if (slot.lines.length > 0) {
        const list = make('ul', 'office-question-findings')
        for (const line of slot.lines) list.appendChild(make('li', null, line))
        section.appendChild(list)
      } else if (slot.status === 'none') {
        section.appendChild(make('p', 'office-question-none', 'No finding; every relevant source is complete.'))
      }
      section.appendChild(
        make(
          'p',
          'office-question-provenance',
          `Source: ${slot.provenance.command} · Slot root: ${slot.provenance.root}`,
        ),
      )
      target.appendChild(section)
    }
  }

  function answerSelectedQuestion(): void {
    if (state.snapshot === null) {
      const target = document.getElementById('office-question-result')
      if (target !== null) {
        target.replaceChildren(make('p', 'office-question-meta', 'No snapshot is loaded yet.'))
      }
      return
    }
    const questionSelect = document.getElementById('office-question')
    const scopeSelect = document.getElementById('office-question-scope')
    // Pass the raw value through. A value the page does not recognize is answered as an
    // unsupported question, never silently coerced to the first question in the list.
    const questionId = questionSelect === null ? OFFICE_QUESTIONS[0].id : questionSelect.value
    let scope: OfficeQuestionScope = 'all'
    if (scopeSelect !== null) {
      // Only a scope this snapshot actually has can narrow the answer; an unknown value
      // falls back to all rather than producing an empty, misleading answer.
      if (state.snapshot.slots.some((slot) => slot.name === scopeSelect.value)) scope = scopeSelect.value
    }
    renderQuestionAnswer(answerOfficeQuestion(state.snapshot, questionId, scope))
  }

  function handoffStatus(message: string): void {
    const status = document.getElementById('office-handoff-status')
    if (status !== null) status.textContent = message
  }

  function selectedHandoffSlot(): OfficeSlotName | null {
    const select = document.getElementById('office-handoff-slot')
    if (select === null || state.snapshot === null) return null
    const selected = select.value
    return state.snapshot.slots.some((slot) => slot.name === selected) ? selected : null
  }

  /**
   * Fill the slot pickers from the snapshot.
   *
   * The page is served before any snapshot exists, so the options cannot be static HTML
   * any more: the configured ids are only known at runtime (ADR-0034). Values are set on
   * option nodes, never interpolated into markup, so a hostile id stays inert text.
   */
  function populateSlotSelects(): void {
    const slots = state.snapshot?.slots ?? []
    const handoff = document.getElementById('office-handoff-slot')
    if (handoff !== null) {
      const previous = handoff.value
      const nodes: OfficeClientElement[] = slots.map((slot) => {
        const node = make('option', null, slot.name)
        node.value = slot.name
        return node
      })
      if (nodes.length === 0) {
        const placeholder = make('option', null, 'No Office slot is configured.')
        placeholder.value = ''
        nodes.push(placeholder)
      }
      handoff.replaceChildren(...nodes)
      handoff.value = slots.some((slot) => slot.name === previous) ? previous : (slots[0]?.name ?? '')
    }
    const scope = document.getElementById('office-question-scope')
    if (scope !== null) {
      const previous = scope.value
      const all = make('option', null, 'All slots')
      all.value = 'all'
      const nodes: OfficeClientElement[] = [all]
      for (const slot of slots) {
        const node = make('option', null, slot.name)
        node.value = slot.name
        nodes.push(node)
      }
      scope.replaceChildren(...nodes)
      scope.value = previous === 'all' || slots.some((slot) => slot.name === previous) ? previous : 'all'
    }
  }

  // The status line lives inside the preview popover, so opening the preview (which also
  // writes "Preview ready") never grows the hand-off panel. Rebuilding the preview keeps
  // that status node: only the other children are dropped.
  function resetHandoffPreviewArea(area: OfficeClientElement): void {
    const status = document.getElementById('office-handoff-status')
    if (status === null) {
      area.replaceChildren()
      return
    }
    area.replaceChildren(status)
  }

  function clearHandoffPreview(): void {
    state.handoffPreview = null
    const area = document.getElementById('office-handoff-preview-area')
    if (area !== null) {
      resetHandoffPreviewArea(area)
      area.hidden = true
    }
    const copy = document.getElementById('office-handoff-copy')
    if (copy !== null) copy.disabled = true
    handoffStatus('')
  }

  function populateHandoffClaims(): void {
    const select = document.getElementById('office-handoff-claim')
    if (select === null) return
    const slot = selectedHandoffSlot()
    const options = state.snapshot !== null && slot !== null ? officeHandoffClaims(state.snapshot, slot) : []
    const nodes: OfficeClientElement[] = []
    if (options.length === 0) {
      const placeholder = make('option', null, 'No registered claim is available.')
      placeholder.value = ''
      nodes.push(placeholder)
    } else {
      for (const option of options) {
        const node = make('option', null, option.label)
        node.value = option.key
        nodes.push(node)
      }
    }
    select.replaceChildren(...nodes)
    select.value = options[0]?.key ?? ''
  }

  function updateHandoffEligibility(): void {
    const reason = document.getElementById('office-handoff-reason')
    const preview = document.getElementById('office-handoff-preview')
    const claimSelect = document.getElementById('office-handoff-claim')
    let message: string | null = null
    if (state.snapshot === null) {
      message = 'No snapshot is loaded yet.'
    } else {
      const slot = selectedHandoffSlot()
      if (slot === null) {
        message = 'Choose an Office slot from this snapshot.'
      } else {
        const decision = officeHandoffDecision(state.snapshot, slot, claimSelect?.value ?? '')
        if (!decision.eligible) message = decision.reason ?? 'The hand-off is disabled.'
      }
    }
    if (reason !== null) {
      reason.textContent = message ?? ''
      reason.hidden = message === null
    }
    if (preview !== null) preview.disabled = message !== null
    // The reason is the only visible refusal and its own polite live region, so a changed
    // selection is announced once. Clear the outcome status so it never repeats the reason.
    handoffStatus('')
  }

  function renderHandoffPreview(preview: OfficeHandoffPreview): void {
    const area = document.getElementById('office-handoff-preview-area')
    if (area === null) return
    resetHandoffPreviewArea(area)
    area.hidden = false
    area.appendChild(make('h3', 'office-handoff-preview-heading', 'Preview'))
    for (const line of preview.lines) area.appendChild(make('p', 'office-handoff-preview-line', line))
    area.appendChild(make('h3', 'office-handoff-preview-heading', 'Prompt'))
    const prompt = make('textarea', 'office-handoff-prompt')
    prompt.id = 'office-handoff-prompt'
    prompt.setAttribute('readonly', '')
    prompt.setAttribute('aria-label', 'Hand-off prompt')
    prompt.value = preview.prompt
    area.appendChild(prompt)
    area.appendChild(make('h3', 'office-handoff-preview-heading', 'Open OpenCode here (manual)'))
    area.appendChild(
      make(
        'p',
        'office-handoff-open-note',
        'Shown separately; these commands are not copied with the prompt and the browser does not run them.',
      ),
    )
    for (const entry of preview.openCommands) {
      const line =
        entry.command !== null
          ? `${entry.shell}: ${entry.command}`
          : `${entry.shell}: ${entry.notice ?? 'This path cannot be shown as a safe command; navigate manually.'}`
      area.appendChild(make('p', 'office-handoff-open-line', line))
    }
  }

  function previewHandoff(): void {
    if (state.snapshot === null) return
    const slot = selectedHandoffSlot()
    const claimSelect = document.getElementById('office-handoff-claim')
    if (slot === null) {
      updateHandoffEligibility()
      return
    }
    const decision = officeHandoffDecision(state.snapshot, slot, claimSelect?.value ?? '')
    if (!decision.eligible || decision.target === null) {
      clearHandoffPreview()
      updateHandoffEligibility()
      return
    }
    const preview = officeHandoffPreview(decision.target)
    state.handoffPreview = preview
    renderHandoffPreview(preview)
    const copy = document.getElementById('office-handoff-copy')
    if (copy !== null) copy.disabled = false
    handoffStatus('Preview ready. Review it, then choose Copy prompt.')
  }

  function selectPromptForManualCopy(): void {
    const prompt = document.getElementById('office-handoff-prompt')
    if (prompt === null) return
    if (typeof prompt.select === 'function') prompt.select()
    if (typeof prompt.focus === 'function') prompt.focus()
  }

  function copyHandoffPrompt(): void {
    const preview = state.handoffPreview
    if (preview === null) return
    const fallback = (): void => {
      selectPromptForManualCopy()
      handoffStatus('Not copied automatically. The prompt is selected; copy it manually.')
    }
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
      fallback()
      return
    }
    let write: Promise<void>
    try {
      // Called only from this explicit click, never on preview or load.
      write = clipboard.writeText(preview.prompt)
    } catch {
      fallback()
      return
    }
    write.then(
      () => handoffStatus('Copied to clipboard.'),
      () => fallback(),
    )
  }

  // ---- dispatch -------------------------------------------------------------------
  // Two one-use tokens live only in these closure variables: never in the DOM, a URL, a log
  // or storage. Any edit, refresh or cancellation drops them, and the server refuses a
  // token whose selection or instruction changed anyway.
  let dispatchPreviewToken: string | null = null
  let dispatchWriteToken: string | null = null
  let dispatchGeneration: string | null = null

  function dispatchStatus(message: string): void {
    const status = document.getElementById('office-dispatch-status')
    if (status !== null) status.textContent = message
  }

  function dispatchReason(payload: unknown, fallback: string): string {
    if (payload !== null && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string') {
      return (payload as { error: string }).error
    }
    return fallback
  }

  /** The page's dispatch payload, or null when dispatch is not enabled for this session. */
  function dispatchPayload(): {
    instructionChars: number
    selections: Array<{ id: string; label: string }>
    refused: Array<{ slotId: string; claimKey: string | null; reason: string }>
    availability: { available: boolean; code: string; reason: string | null } | null
  } | null {
    if (state.snapshot === null) return null
    const value = (state.snapshot as unknown as { dispatch?: unknown }).dispatch
    if (value === null || typeof value !== 'object') return null
    const raw = value as {
      enabled?: unknown
      instructionChars?: unknown
      selections?: unknown
      refused?: unknown
      availability?: unknown
    }
    if (raw.enabled !== true) return null
    const selections: Array<{ id: string; label: string }> = []
    if (Array.isArray(raw.selections)) {
      for (const entry of raw.selections) {
        if (entry === null || typeof entry !== 'object') continue
        const item = entry as { id?: unknown; label?: unknown }
        if (typeof item.id === 'string' && typeof item.label === 'string')
          selections.push({ id: item.id, label: item.label })
      }
    }
    const refused: Array<{ slotId: string; claimKey: string | null; reason: string }> = []
    if (Array.isArray(raw.refused)) {
      for (const entry of raw.refused) {
        if (entry === null || typeof entry !== 'object') continue
        const item = entry as { slotId?: unknown; claimKey?: unknown; reason?: unknown }
        if (typeof item.slotId !== 'string' || typeof item.reason !== 'string') continue
        refused.push({
          slotId: item.slotId,
          claimKey: typeof item.claimKey === 'string' ? item.claimKey : null,
          reason: item.reason,
        })
      }
    }
    const instructionChars =
      typeof raw.instructionChars === 'number' && raw.instructionChars > 0 ? raw.instructionChars : 2000
    let availability: { available: boolean; code: string; reason: string | null } | null = null
    if (raw.availability !== null && typeof raw.availability === 'object') {
      const item = raw.availability as { available?: unknown; code?: unknown; reason?: unknown }
      if (typeof item.available === 'boolean' && typeof item.code === 'string') {
        availability = {
          available: item.available,
          code: item.code,
          reason: typeof item.reason === 'string' ? item.reason : null,
        }
      }
    }
    return { instructionChars, selections, refused, availability }
  }

  function resetDispatchFlow(message = ''): void {
    dispatchPreviewToken = null
    dispatchWriteToken = null
    const area = document.getElementById('office-dispatch-preview-area')
    if (area !== null) {
      area.replaceChildren()
      area.hidden = true
    }
    const accept = document.getElementById('office-dispatch-accept')
    if (accept !== null) accept.disabled = true
    const order = document.getElementById('office-dispatch-order')
    if (order !== null) order.disabled = true
    const cancel = document.getElementById('office-dispatch-cancel')
    if (cancel !== null) cancel.disabled = true
    dispatchStatus(message)
  }

  function renderDispatch(): void {
    const panel = document.getElementById('office-dispatch')
    if (panel === null) return
    const payload = dispatchPayload()
    if (payload === null) {
      panel.hidden = true
      dispatchGeneration = null
      resetDispatchFlow()
      return
    }
    panel.hidden = false
    const note = document.getElementById('office-dispatch-note')
    if (note !== null) {
      const availability = payload.availability
      const disposition = `${availability?.code ?? 'unavailable'}${availability?.reason == null ? '' : ` (${availability.reason})`}`
      note.textContent =
        availability === null || availability.available
          ? "Creates one pending order for an existing claim. The order must then be approved by typing its id in the terminal that started this Office, which may launch the fixed OpenCode agent in that claim's worktree. This panel exists only when the Office was started with --dispatch."
          : `This host cannot launch a dispatched agent: ${disposition}. You can still create and review a pending order, but approval will refuse the launch. This panel exists only when the Office was started with --dispatch.`
    }
    const generation = state.snapshot === null ? null : state.snapshot.snapshotAt
    if (generation !== dispatchGeneration) {
      // A new snapshot is a new selection generation: old tokens and previews are void.
      dispatchGeneration = generation
      resetDispatchFlow()
    }
    const select = document.getElementById('office-dispatch-selection')
    if (select !== null) {
      const previous = select.value
      const nodes: OfficeClientElement[] = []
      for (const option of payload.selections) {
        const node = make('option', null, option.label)
        node.value = option.id
        nodes.push(node)
      }
      if (nodes.length === 0) {
        const placeholder = make('option', null, 'No dispatchable claim in this snapshot.')
        placeholder.value = ''
        nodes.push(placeholder)
      }
      select.replaceChildren(...nodes)
      select.value = payload.selections.some((option) => option.id === previous)
        ? previous
        : (payload.selections[0]?.id ?? '')
    }
    const field = document.getElementById('office-dispatch-instruction')
    if (field !== null) field.setAttribute('maxlength', String(payload.instructionChars))
    const refused = document.getElementById('office-dispatch-refused')
    if (refused !== null) {
      refused.textContent =
        payload.refused.length === 0
          ? ''
          : 'Not offered: ' +
            payload.refused
              .map((entry) => `${entry.slotId}${entry.claimKey === null ? '' : ` ${entry.claimKey}`}: ${entry.reason}`)
              .join('; ')
      refused.hidden = payload.refused.length === 0
    }
  }

  async function dispatchRequest(
    path: string,
    tokenHeader: string | null,
    token: string | null,
  ): Promise<{ ok: boolean; status: number; payload: unknown }> {
    const select = document.getElementById('office-dispatch-selection')
    const field = document.getElementById('office-dispatch-instruction')
    const selectionId = select === null ? '' : select.value
    const instruction = field === null ? '' : field.value
    if (selectionId === '') return { ok: false, status: 0, payload: { error: 'Choose a claim first.' } }
    if (instruction.trim() === '') return { ok: false, status: 0, payload: { error: 'Write an instruction first.' } }
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (tokenHeader !== null && token !== null) headers[tokenHeader] = token
    // Only the opaque selection id and the instruction: the server owns the target.
    const response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify({ selectionId, instruction }),
    })
    let payload: unknown = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    return { ok: response.ok, status: response.status, payload }
  }

  async function previewDispatch(): Promise<void> {
    resetDispatchFlow()
    const result = await dispatchRequest('/api/dispatch/preview', null, null)
    if (!result.ok) {
      dispatchStatus(`Preview refused: ${dispatchReason(result.payload, `request failed (${result.status})`)}`)
      return
    }
    const payload = result.payload as {
      previewToken?: unknown
      expiresAt?: unknown
      preview?: { selection?: Record<string, unknown>; instruction?: unknown }
    } | null
    const token = payload !== null && typeof payload.previewToken === 'string' ? payload.previewToken : null
    if (payload === null || token === null) {
      dispatchStatus('Preview refused: the response carried no token.')
      return
    }
    dispatchPreviewToken = token
    const area = document.getElementById('office-dispatch-preview-area')
    if (area !== null) {
      area.replaceChildren()
      area.hidden = false
      const preview = payload.preview ?? {}
      const selection =
        preview.selection !== null && typeof preview.selection === 'object'
          ? preview.selection
          : ({} as Record<string, unknown>)
      const ticket =
        selection.ticket !== null && typeof selection.ticket === 'object'
          ? (selection.ticket as { key?: unknown })
          : null
      area.appendChild(make('h3', null, 'Preview'))
      area.appendChild(
        make(
          'p',
          'office-dispatch-preview-line',
          `Repository: ${String(selection.slotId ?? 'unknown')} (${String(selection.repositoryRoot ?? 'unknown root')})`,
        ),
      )
      area.appendChild(
        make(
          'p',
          'office-dispatch-preview-line',
          `Claim: ${String(selection.claimKey ?? 'unknown')} on ${String(selection.branch ?? 'unknown')}`,
        ),
      )
      area.appendChild(
        make(
          'p',
          'office-dispatch-preview-line',
          `Issue: ${ticket === null ? 'none' : String(ticket.key ?? 'unknown')}`,
        ),
      )
      area.appendChild(make('p', 'office-dispatch-preview-line', `Instruction: ${String(preview.instruction ?? '')}`))
    }
    const accept = document.getElementById('office-dispatch-accept')
    if (accept !== null) accept.disabled = false
    const cancel = document.getElementById('office-dispatch-cancel')
    if (cancel !== null) cancel.disabled = false
    dispatchStatus(`Preview ready until ${String(payload.expiresAt ?? 'expiry')}. Review it, then confirm.`)
  }

  async function acceptDispatch(): Promise<void> {
    if (dispatchPreviewToken === null) {
      dispatchStatus('Preview the order first.')
      return
    }
    const token = dispatchPreviewToken
    // Single use whatever the outcome: the server consumes it, and so does the page.
    dispatchPreviewToken = null
    const accept = document.getElementById('office-dispatch-accept')
    if (accept !== null) accept.disabled = true
    const result = await dispatchRequest('/api/dispatch/accept', 'x-anvil-preview-token', token)
    if (!result.ok) {
      resetDispatchFlow(`Confirmation refused: ${dispatchReason(result.payload, `request failed (${result.status})`)}`)
      return
    }
    const payload = result.payload as { writeToken?: unknown; expiresAt?: unknown } | null
    const write = payload !== null && typeof payload.writeToken === 'string' ? payload.writeToken : null
    if (write === null) {
      resetDispatchFlow('Confirmation refused: the response carried no token.')
      return
    }
    dispatchWriteToken = write
    const order = document.getElementById('office-dispatch-order')
    if (order !== null) order.disabled = false
    const cancel = document.getElementById('office-dispatch-cancel')
    if (cancel !== null) cancel.disabled = false
    dispatchStatus(`Preview confirmed until ${String(payload?.expiresAt ?? 'expiry')}. Create the order when ready.`)
  }

  async function createDispatchOrder(): Promise<void> {
    if (dispatchWriteToken === null) {
      dispatchStatus('Confirm the preview first.')
      return
    }
    const token = dispatchWriteToken
    dispatchWriteToken = null
    const order = document.getElementById('office-dispatch-order')
    if (order !== null) order.disabled = true
    const result = await dispatchRequest('/api/dispatch/order', 'x-anvil-write-token', token)
    if (!result.ok) {
      resetDispatchFlow(`Order refused: ${dispatchReason(result.payload, `request failed (${result.status})`)}`)
      return
    }
    const payload = result.payload as { orderId?: unknown } | null
    const orderId = payload !== null && typeof payload.orderId === 'string' ? payload.orderId : 'unknown'
    resetDispatchFlow(
      `Order ${orderId} is pending. Approve it by typing its id in the terminal that started this Office; that terminal decides whether the launch can run here.`,
    )
  }

  function cancelDispatch(): void {
    resetDispatchFlow('Dispatch cancelled; nothing was created.')
  }

  function paint(): void {
    const scene = document.getElementById('office-scene')
    const skip = document.getElementById('office-skip')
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
    if (skip !== null) skip.hidden = state.image.status !== 'loaded'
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
    floorFocus = null
    if (scene !== null && state.image.status === 'loaded') renderScene(view)
    renderList(view)
    renderDispatch()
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
      clearQuestionAnswer()
      // A preview belongs to one snapshot generation. A successful load clears it; a failed
      // refresh keeps the last good snapshot above and therefore keeps its preview.
      clearHandoffPreview()
      populateSlotSelects()
      populateHandoffClaims()
      updateHandoffEligibility()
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
  const ask = document.getElementById('office-question-ask')
  if (ask !== null) ask.addEventListener('click', answerSelectedQuestion)
  const clear = document.getElementById('office-question-clear')
  if (clear !== null) clear.addEventListener('click', clearQuestionAnswer)

  const handoffSlot = document.getElementById('office-handoff-slot')
  if (handoffSlot !== null)
    handoffSlot.addEventListener('change', () => {
      clearHandoffPreview()
      populateHandoffClaims()
      updateHandoffEligibility()
    })
  const handoffClaim = document.getElementById('office-handoff-claim')
  if (handoffClaim !== null)
    handoffClaim.addEventListener('change', () => {
      clearHandoffPreview()
      updateHandoffEligibility()
    })
  const handoffPreview = document.getElementById('office-handoff-preview')
  if (handoffPreview !== null) handoffPreview.addEventListener('click', previewHandoff)
  const handoffCopy = document.getElementById('office-handoff-copy')
  if (handoffCopy !== null) {
    handoffCopy.disabled = true
    handoffCopy.addEventListener('click', copyHandoffPrompt)
  }
  const handoffCancel = document.getElementById('office-handoff-cancel')
  if (handoffCancel !== null) handoffCancel.addEventListener('click', clearHandoffPreview)

  const dispatchSelect = document.getElementById('office-dispatch-selection')
  if (dispatchSelect !== null) dispatchSelect.addEventListener('change', () => resetDispatchFlow())
  const dispatchInstruction = document.getElementById('office-dispatch-instruction')
  if (dispatchInstruction !== null) dispatchInstruction.addEventListener('input', () => resetDispatchFlow())
  const dispatchPreview = document.getElementById('office-dispatch-preview')
  if (dispatchPreview !== null)
    dispatchPreview.addEventListener('click', () => {
      void previewDispatch()
    })
  const dispatchAccept = document.getElementById('office-dispatch-accept')
  if (dispatchAccept !== null)
    dispatchAccept.addEventListener('click', () => {
      void acceptDispatch()
    })
  const dispatchOrderButton = document.getElementById('office-dispatch-order')
  if (dispatchOrderButton !== null)
    dispatchOrderButton.addEventListener('click', () => {
      void createDispatchOrder()
    })
  const dispatchCancel = document.getElementById('office-dispatch-cancel')
  if (dispatchCancel !== null) dispatchCancel.addEventListener('click', cancelDispatch)

  clearHandoffPreview()
  populateHandoffClaims()
  updateHandoffEligibility()
  // The HTML default is open, so no-JS keeps every control visible. The script collapses both
  // forms once on load at every width (ADR-0032 amendment, 2026-12-16): Presidency is the home
  // and the forms are on demand. It never reopens or recloses them afterwards -- the user's
  // toggle wins -- and it does not react to viewport changes.
  for (const id of ['office-questions-collapse', 'office-handoff-collapse']) {
    const node = document.getElementById(id)
    if (node !== null) node.open = false
  }
  probeImage()
  void load(false)
}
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
