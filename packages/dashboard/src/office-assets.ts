/**
 * The Office page, styles and browser script.
 *
 * The page has no inline script or style: the server's CSP allows only same-origin
 * `/app.js`, `/app.css` and `/assets/office.png`. Sprite positions are generated from the
 * fixed atlas table in `theme.ts` rather than written by hand, so the CSS cannot drift from
 * the coordinates the art uses. All dynamic text is inserted with `textContent`.
 */

import { OFFICE_CLIENT_SCRIPT } from './office-client.ts'
import {
  OFFICE_FLOOR_COLUMNS,
  OFFICE_FLOOR_ROWS,
  OFFICE_GEOMETRY,
  OFFICE_QUESTIONS,
  OFFICE_ROOM_FLOOR_SLOTS,
  OFFICE_ROOM_KEYS,
  type OfficeRoomKey,
  officeFloorGeometry,
  officePropClass,
  officeSpriteClass,
  officeTileClass,
  officeZoneOfTile,
} from './office-client-model.ts'
import { OFFICE_SLOT_NAMES } from './office-snapshot.ts'
import {
  OFFICE_ATLAS_CELL_SIZE,
  OFFICE_ATLAS_COLUMNS,
  OFFICE_ATLAS_ROWS,
  OFFICE_ATLAS_SLOTS,
  OFFICE_ATLAS_TILE_HEIGHT,
  OFFICE_ATLAS_TILE_WIDTH,
} from './theme.ts'

/**
 * The opaque UI palette. Text and focus colours are tested against these pairs with the
 * WCAG relative-luminance formula; the CSS below is built from the same constants.
 */
export const OFFICE_PALETTE = Object.freeze({
  background: '#f3f4f6',
  panel: '#ffffff',
  text: '#1c1c1c',
  muted: '#4b4b4b',
  accent: '#0b4fc4',
  focus: '#0b4fc4',
  danger: '#a6001a',
  warning: '#6b4200',
  success: '#146b32',
  unknown: '#4b4b4b',
  border: '#767676',
})

/**
 * The dark counterpart of the opaque UI palette, selected by `prefers-color-scheme: dark`.
 * The same contrast test runs over these pairs, so a theme edit that dims a status colour
 * below AA fails before it ships. `background`, `panel` and `border` are included for the
 * viewport chrome; the decorative atlas stays unchanged.
 */
export const OFFICE_PALETTE_DARK = Object.freeze({
  background: '#14161b',
  panel: '#1e2127',
  text: '#f0f3f8',
  muted: '#aeb8c4',
  accent: '#8fb8ff',
  focus: '#8fb8ff',
  danger: '#ff96a0',
  warning: '#e0b155',
  success: '#74d68a',
  unknown: '#aeb8c4',
  border: '#8b95a3',
})

/**
 * The floor highlight's two bands. The dashed ring covers mid-tone surfaces, the solid
 * halo covers dark ones; the pair is contrast-tested against every atlas floor pixel.
 */
export const OFFICE_FLOOR_HIGHLIGHT = Object.freeze({
  light: Object.freeze({ outline: '#08306b', halo: OFFICE_PALETTE.panel }),
  dark: Object.freeze({ outline: OFFICE_PALETTE_DARK.focus, halo: '#000000' }),
})

/** The same pure geometry the scene renders from. Combining it here keeps the generated
 * stylesheet and the DOM in lockstep; no hand-written coordinate can drift from the tests. */
const CSS_GEOMETRY = officeFloorGeometry()

/** Legend swatches are small square crops of the same atlas floor diamonds as the scene. */
const LEGEND_SWATCH_SIZE = 12

function spriteRules(): string {
  return Object.entries(OFFICE_ATLAS_SLOTS)
    .map(([name, slot]) => {
      const x = slot.col * OFFICE_ATLAS_CELL_SIZE * OFFICE_GEOMETRY.scale
      const y = slot.row * OFFICE_ATLAS_CELL_SIZE * OFFICE_GEOMETRY.scale
      return `.${officeSpriteClass(name)} { background-position: -${String(x)}px -${String(y)}px; }`
    })
    .join('\n')
}

function rowLocalTop(row: number, y: number): number {
  return y - row * OFFICE_GEOMETRY.rowStep
}

function floorTileSpriteRules(): string {
  const tileOffset = Math.round((OFFICE_ATLAS_CELL_SIZE - OFFICE_ATLAS_TILE_HEIGHT) / 2)
  return OFFICE_ROOM_KEYS.map((room: OfficeRoomKey) => {
    const slot = OFFICE_ATLAS_SLOTS[OFFICE_ROOM_FLOOR_SLOTS[room]]
    const x = slot.col * OFFICE_ATLAS_CELL_SIZE * OFFICE_GEOMETRY.scale
    const y = (slot.row * OFFICE_ATLAS_CELL_SIZE + tileOffset) * OFFICE_GEOMETRY.scale
    return `.${officeTileClass(room)} { background-position: -${String(x)}px -${String(y)}px; }`
  }).join('\n')
}

/**
 * Each legend swatch is the centre of that zone's floor diamond, cropped from the same
 * atlas slot. The extra class makes the swatch rule more specific than the full-tile crop,
 * so private themes and the default atlas stay in step without a second image or colour.
 */
function legendSwatchRules(): string {
  const tileOffset = Math.round((OFFICE_ATLAS_CELL_SIZE - OFFICE_ATLAS_TILE_HEIGHT) / 2)
  const tileWidth = OFFICE_ATLAS_TILE_WIDTH * OFFICE_GEOMETRY.scale
  const tileHeight = OFFICE_ATLAS_TILE_HEIGHT * OFFICE_GEOMETRY.scale
  const insetX = Math.round((tileWidth - LEGEND_SWATCH_SIZE) / 2)
  const insetY = Math.round((tileHeight - LEGEND_SWATCH_SIZE) / 2)
  return OFFICE_ROOM_KEYS.map((room: OfficeRoomKey) => {
    const slot = OFFICE_ATLAS_SLOTS[OFFICE_ROOM_FLOOR_SLOTS[room]]
    const x = slot.col * OFFICE_ATLAS_CELL_SIZE * OFFICE_GEOMETRY.scale + insetX
    const y = (slot.row * OFFICE_ATLAS_CELL_SIZE + tileOffset) * OFFICE_GEOMETRY.scale + insetY
    return `.office-legend-swatch.${officeTileClass(room)} { background-position: -${String(x)}px -${String(y)}px; }`
  }).join('\n')
}

/** Horizontal positions for the full column range; extra rows reuse these classes. */
function columnRules(): string {
  const rules: string[] = []
  for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
    rules.push(`.office-col-${col} { left: ${String(col * OFFICE_GEOMETRY.tileWidth)}px; }`)
  }
  return rules.join('\n')
}

/**
 * Odd rows are staggered in the model. The offset lives on the cells instead of a row
 * transform, so rows never create a stacking context that could hide a zone label.
 */
function oddColumnRules(): string {
  const rules: string[] = []
  for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
    rules.push(
      `.office-floor-row-odd .office-col-${col} { left: ${String(col * OFFICE_GEOMETRY.tileWidth + OFFICE_GEOMETRY.stagger)}px; }`,
    )
  }
  return rules.join('\n')
}

/** Explicit cells for the base footprint; rows after it reuse the parity column rules. */
function cellRules(): string {
  const rules: string[] = []
  for (let row = 0; row < OFFICE_FLOOR_ROWS; row += 1) {
    for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
      if (officeZoneOfTile(row, col) === null) continue
      const left = col * OFFICE_GEOMETRY.tileWidth + (Math.abs(row % 2) === 1 ? OFFICE_GEOMETRY.stagger : 0)
      rules.push(`.office-cell-r${row}-c${col} { left: ${String(left)}px; }`)
    }
  }
  return rules.join('\n')
}

function propRules(): string {
  return CSS_GEOMETRY.props
    .map((prop) => {
      const top = rowLocalTop(prop.anchor.row, prop.y)
      return `.${officePropClass(prop.room, prop.slot)} { left: ${String(prop.x)}px; top: ${String(top)}px; }`
    })
    .join('\n')
}

const atlasWidth = OFFICE_ATLAS_COLUMNS * OFFICE_ATLAS_CELL_SIZE * OFFICE_GEOMETRY.scale
const atlasHeight = OFFICE_ATLAS_ROWS * OFFICE_ATLAS_CELL_SIZE * OFFICE_GEOMETRY.scale
const floorPadTop = OFFICE_GEOMETRY.topPad
const floorPadBottom = OFFICE_GEOMETRY.bottomPad

export const OFFICE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>anvil office</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<a id="office-skip" class="office-skip" href="#office-scene" hidden>Skip to the office floor</a>
<header class="office-header">
  <h1>anvil office</h1>
  <span id="office-stamp" class="office-meta"></span>
  <span id="office-theme" class="office-meta"></span>
  <button id="office-refresh" type="button">Refresh</button>
</header>
<p id="office-refresh-error" class="office-error" role="alert" hidden></p>
<p id="office-fallback" class="office-fallback" role="status" hidden></p>
<div id="office-notices" class="office-notices" hidden></div>
<nav class="office-room-nav" aria-label="Rooms">
  <a href="#list-room-presidency">Presidency</a>
  <a href="#list-room-dressingRoom">Dressing room</a>
  <a href="#list-room-medical">Medical department</a>
  <a href="#list-room-youthAcademy">Youth academy</a>
</nav>
<main>
  <section id="office-questions" class="office-questions" aria-labelledby="office-questions-heading">
    <h2 id="office-questions-heading">Ask the office</h2>
    <p class="office-questions-note">Answers come from the snapshot already shown. Asking does not refresh, run a command or call a model.</p>
    <p class="office-questions-version">Anvil's launcher target is OpenCode v2.3.0. This Office does not detect or launch OpenCode.</p>
    <details class="office-collapse" id="office-questions-collapse" open>
      <summary class="office-collapse-summary">Question form</summary>
      <fieldset class="office-questions-form">
        <legend>Choose a question</legend>
        <p class="office-question-field">
          <label for="office-question">Question</label>
          <select id="office-question">
${OFFICE_QUESTIONS.map((question) => `            <option value="${question.id}">${question.text}</option>`).join('\n')}
          </select>
        </p>
        <p class="office-question-field">
          <label for="office-question-scope">Scope</label>
          <select id="office-question-scope">
            <option value="all">All slots</option>
${OFFICE_SLOT_NAMES.map((name) => `            <option value="${name}">${name}</option>`).join('\n')}
          </select>
        </p>
        <div class="office-question-actions">
          <button id="office-question-ask" type="button">Ask</button>
          <button id="office-question-clear" type="button">Clear</button>
        </div>
      </fieldset>
    </details>
    <div id="office-question-result" class="office-question-result" role="status" aria-live="polite"></div>
  </section>
  <section id="office-handoff" class="office-handoff" aria-labelledby="office-handoff-heading">
    <h2 id="office-handoff-heading">Hand off to OpenCode</h2>
    <p class="office-handoff-note">Preview an existing claim, then copy its prompt into OpenCode. This hand-off starts nothing; previewing, copying and cancelling make no request and do not refresh the snapshot.</p>
    <details class="office-collapse" id="office-handoff-collapse" open>
      <summary class="office-collapse-summary">Claim form</summary>
      <fieldset class="office-handoff-form">
        <legend>Choose a validated slot and one of its registered claims</legend>
        <p class="office-handoff-field">
          <label for="office-handoff-slot">Slot</label>
          <select id="office-handoff-slot">
${OFFICE_SLOT_NAMES.map((name) => `            <option value="${name}">${name}</option>`).join('\n')}
          </select>
        </p>
        <p class="office-handoff-field">
          <label for="office-handoff-claim">Claim</label>
          <select id="office-handoff-claim"></select>
        </p>
        <div class="office-handoff-actions">
          <button id="office-handoff-preview" type="button" aria-describedby="office-handoff-reason">Preview</button>
          <button id="office-handoff-copy" type="button" disabled aria-describedby="office-handoff-reason">Copy prompt</button>
          <button id="office-handoff-cancel" type="button">Cancel</button>
        </div>
      </fieldset>
    </details>
    <p id="office-handoff-reason" class="office-handoff-reason" role="status" aria-live="polite" hidden></p>
    <div id="office-handoff-preview-area" class="office-handoff-preview" hidden>
      <p id="office-handoff-status" class="office-handoff-status" role="status" aria-live="polite"></p>
    </div>
    <p class="office-handoff-clipboard-note">Anvil cannot tell whether the prompt was pasted or used. Your clipboard history is outside Anvil.</p>
  </section>
  <section id="office-dispatch" class="office-dispatch" aria-labelledby="office-dispatch-heading" hidden>
    <h2 id="office-dispatch-heading">Dispatch a claim</h2>
    <p class="office-dispatch-note">Creates one pending order for an existing claim. The order must then be approved by typing its id in the terminal that started this Office, which may launch the fixed OpenCode agent in that claim's worktree where OS containment is available (Linux today). This panel exists only when the Office was started with --dispatch.</p>
    <p class="office-dispatch-field">
      <label for="office-dispatch-selection">Claim to dispatch</label>
      <select id="office-dispatch-selection"></select>
    </p>
    <p id="office-dispatch-refused" class="office-dispatch-refused" hidden></p>
    <p class="office-dispatch-field">
      <label for="office-dispatch-instruction">Instruction</label>
      <textarea id="office-dispatch-instruction" rows="4"></textarea>
    </p>
    <div class="office-dispatch-actions">
      <button id="office-dispatch-preview" type="button">Preview</button>
      <button id="office-dispatch-accept" type="button" disabled>Confirm preview</button>
      <button id="office-dispatch-order" type="button" disabled>Create order</button>
      <button id="office-dispatch-cancel" type="button" disabled>Cancel</button>
    </div>
    <div id="office-dispatch-preview-area" class="office-dispatch-preview" hidden></div>
    <p id="office-dispatch-status" class="office-dispatch-status" role="status" aria-live="polite"></p>
  </section>
  <section id="office-scene" class="office-scene" aria-labelledby="office-scene-heading" tabindex="-1" hidden>
    <h2 id="office-scene-heading">Office</h2>
    <p class="office-scene-note">Decorative sprites. Every fact is also in the text list below.</p>
    <p class="office-ci-label">Hosted CI not checked</p>
    <div id="office-rooms" class="office-map"></div>
  </section>
  <section id="office-list" class="office-list semantic-list" aria-labelledby="office-list-heading">
    <h2 id="office-list-heading">Rooms and facts</h2>
    <p class="office-canonical-note">Canonical room names. Theme labels never change this list.</p>
    <div id="office-list-body" class="office-list-body"></div>
    <p id="office-ci-label" class="office-ci-label">Hosted CI not checked</p>
  </section>
</main>
<script src="/app.js" defer></script>
</body>
</html>
`

export const OFFICE_CSS = `:root {
  color-scheme: light dark;
  --office-bg: ${OFFICE_PALETTE.background};
  --office-panel: ${OFFICE_PALETTE.panel};
  --office-text: ${OFFICE_PALETTE.text};
  --office-muted: ${OFFICE_PALETTE.muted};
  --office-accent: ${OFFICE_PALETTE.accent};
  --office-focus: ${OFFICE_PALETTE.focus};
  --office-danger: ${OFFICE_PALETTE.danger};
  --office-warning: ${OFFICE_PALETTE.warning};
  --office-success: ${OFFICE_PALETTE.success};
  --office-unknown: ${OFFICE_PALETTE.unknown};
  --office-border: ${OFFICE_PALETTE.border};
  --office-cell: ${String(OFFICE_ATLAS_CELL_SIZE)}px;
  --office-scale: ${String(OFFICE_GEOMETRY.scale)};
  --office-tile-width: ${String(OFFICE_GEOMETRY.tileWidth)}px;
  --office-tile-height: ${String(OFFICE_GEOMETRY.tileHeight)}px;
  --office-sprite-size: ${String(OFFICE_GEOMETRY.spriteSize)}px;
  --office-row-step: ${String(OFFICE_GEOMETRY.rowStep)}px;
  --office-stagger: ${String(OFFICE_GEOMETRY.stagger)}px;
  --office-gutter: ${String(OFFICE_GEOMETRY.gutter)}px;
  --office-page-gutter: ${String(OFFICE_GEOMETRY.pageGutter)}px;
  --office-floor-pad-top: ${String(floorPadTop)}px;
  --office-floor-pad-bottom: ${String(floorPadBottom)}px;
  --office-atlas-width: ${String(atlasWidth)}px;
  --office-atlas-height: ${String(atlasHeight)}px;
  --office-floor-width: ${String(CSS_GEOMETRY.width)}px;
  font-family: system-ui, sans-serif;
}
* { box-sizing: border-box; }
html { background: var(--office-bg); }
body {
  margin: 0;
  padding: 0 var(--office-page-gutter) 3rem;
  background: var(--office-bg);
  color: var(--office-text);
  line-height: 1.45;
  min-width: 0;
  overflow-wrap: anywhere;
}
.office-header {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  align-items: baseline;
  padding: 1rem 0;
  border-bottom: 1px solid var(--office-border);
}
h1 { margin: 0; font-size: 1.35rem; }
.office-meta { color: var(--office-muted); font-size: 0.875rem; }
#office-refresh { margin-left: auto; }
button, a { color: var(--office-accent); }
button {
  cursor: pointer;
  border: 1px solid var(--office-border);
  border-radius: 0.3rem;
  background: var(--office-panel);
  color: var(--office-text);
  padding: 0.3rem 0.7rem;
  font: inherit;
}
a:focus, a:focus-visible, button:focus, button:focus-visible, select:focus, select:focus-visible,
textarea:focus, textarea:focus-visible, summary:focus, summary:focus-visible {
  outline: 3px solid var(--office-focus);
  outline-offset: 2px;
}
.office-room-nav { display: flex; flex-wrap: wrap; gap: 0.75rem; padding: 0.75rem 0; }
.office-room-nav a { display: inline-flex; align-items: center; min-height: 1.5rem; }
.office-skip {
  display: inline-flex;
  align-items: center;
  min-height: 1.5rem;
  margin: 0.25rem 0;
  padding: 0.15rem 0.5rem;
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.3rem;
}
/* The class sets display, which would otherwise override the hidden attribute. */
.office-skip[hidden] { display: none; }
.office-collapse-summary { font-weight: 700; cursor: pointer; padding: 0.25rem 0; min-height: 1.5rem; }
.office-error {
  border-left: 4px solid var(--office-danger);
  color: var(--office-danger);
  background: var(--office-panel);
  padding: 0.5rem 0.75rem;
  margin: 0.5rem 0;
}
.office-fallback {
  border-left: 4px solid var(--office-warning);
  color: var(--office-warning);
  background: var(--office-panel);
  padding: 0.75rem;
  margin: 0.75rem 0;
  font-weight: 600;
}
.office-notices { background: var(--office-panel); border: 1px solid var(--office-border); border-radius: 0.5rem; padding: 0.5rem 0.75rem; margin: 0.75rem 0; }
.office-notices-heading { margin: 0 0 0.25rem; font-size: 1rem; }
.office-notice-list { margin: 0; padding-left: 1.25rem; color: var(--office-muted); }
.office-questions {
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  padding: 0.75rem;
  margin: 1rem 0 1.5rem;
  min-width: 0;
  overflow-wrap: anywhere;
}
#office-questions-heading { margin: 0 0 0.35rem; font-size: 1.2rem; }
.office-questions-note, .office-questions-version { color: var(--office-muted); font-size: 0.875rem; margin: 0.35rem 0; }
.office-questions-form {
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  margin: 0.75rem 0 0;
  padding: 0.5rem 0.75rem 0.75rem;
  min-width: 0;
}
.office-questions-form legend { font-weight: 700; padding: 0 0.25rem; }
.office-question-field {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
  margin: 0.5rem 0;
  min-width: 0;
}
.office-question-field label { font-weight: 600; }
.office-question-field select {
  font: inherit;
  color: var(--office-text);
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.3rem;
  padding: 0.3rem 0.4rem;
  width: auto;
  max-width: 100%;
  min-width: 0;
}
.office-question-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; }
.office-question-result { margin-top: 0.75rem; min-width: 0; overflow-wrap: anywhere; }
.office-question-result:empty { display: none; }
.office-question-answer-heading { margin: 0 0 0.25rem; font-size: 1rem; }
.office-question-meta, .office-question-provenance, .office-question-none { color: var(--office-muted); font-size: 0.875rem; }
.office-question-summary { font-weight: 600; }
.office-question-slot { border-top: 1px solid var(--office-border); margin-top: 0.5rem; padding-top: 0.5rem; min-width: 0; }
.office-question-slot-heading { margin: 0 0 0.25rem; font-size: 0.95rem; }
.office-question-findings { margin: 0.25rem 0; padding-left: 1.25rem; }
.office-handoff {
  position: relative;
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  padding: 0.75rem;
  margin: 0 0 1.5rem;
  min-width: 0;
  overflow-wrap: anywhere;
}
#office-handoff-heading { margin: 0 0 0.35rem; font-size: 1.2rem; }
.office-handoff-note, .office-handoff-clipboard-note { color: var(--office-muted); font-size: 0.875rem; margin: 0.35rem 0; }
.office-handoff-form {
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  margin: 0.75rem 0 0;
  padding: 0.5rem 0.75rem 0.75rem;
  min-width: 0;
}
.office-handoff-form legend { font-weight: 700; padding: 0 0.25rem; }
.office-handoff-field {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
  margin: 0.5rem 0;
  min-width: 0;
}
.office-handoff-field label { font-weight: 600; }
.office-handoff-field select {
  font: inherit;
  color: var(--office-text);
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.3rem;
  padding: 0.3rem 0.4rem;
  width: auto;
  max-width: 100%;
  min-width: 0;
}
.office-handoff-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; }
.office-handoff-reason {
  border-left: 4px solid var(--office-warning);
  color: var(--office-warning);
  background: var(--office-panel);
  padding: 0.35rem 0.5rem;
  margin: 0.5rem 0 0;
  font-weight: 600;
}
/* The preview is out of flow so opening or cancelling it never moves the floor. It hangs
   from the panel's bottom edge over the decorative scene; the form's buttons and selects
   stay above it, and the panel has no overflow so no ancestor can clip it. The status line
   is the popover's first child, so a "Preview ready" or "Copied" line is shown inside the
   popover and never grows the panel; the clipboard note stays in flow in the panel. */
.office-handoff-preview {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  z-index: 4;
  margin: 0.25rem 0 0;
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  background: var(--office-panel);
  padding: 0.5rem 0.75rem;
  max-height: 32rem;
  overflow: auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.office-handoff-preview-heading { margin: 0.5rem 0 0.25rem; font-size: 1rem; }
.office-handoff-preview-line, .office-handoff-open-line, .office-handoff-open-note { margin: 0.2rem 0; }
.office-handoff-open-note { color: var(--office-muted); font-size: 0.875rem; }
.office-handoff-prompt {
  display: block;
  width: 100%;
  max-width: 100%;
  min-height: 14rem;
  font-family: ui-monospace, monospace;
  font-size: 0.875rem;
  color: var(--office-text);
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.3rem;
  padding: 0.5rem;
  resize: vertical;
}
.office-handoff-status { margin: 0.5rem 0 0; font-weight: 600; min-width: 0; }
.office-handoff-status:empty { display: none; }
.office-dispatch {
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  padding: 0.75rem;
  margin: 0 0 1.5rem;
  min-width: 0;
  overflow-wrap: anywhere;
}
#office-dispatch-heading { margin: 0 0 0.35rem; font-size: 1.2rem; }
.office-dispatch-note, .office-dispatch-refused { color: var(--office-muted); font-size: 0.875rem; margin: 0.35rem 0; }
.office-dispatch-refused {
  border-left: 4px solid var(--office-warning);
  color: var(--office-warning);
  padding: 0.35rem 0.5rem;
  font-weight: 600;
}
.office-dispatch-field {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
  margin: 0.5rem 0;
  min-width: 0;
}
.office-dispatch-field label { font-weight: 600; }
.office-dispatch-field select, .office-dispatch-field textarea {
  font: inherit;
  color: var(--office-text);
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.3rem;
  padding: 0.3rem 0.4rem;
  max-width: 100%;
  min-width: 0;
}
.office-dispatch-field select { width: auto; }
.office-dispatch-field textarea { flex: 1 1 100%; resize: vertical; }
.office-dispatch-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; }
.office-dispatch-preview {
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  background: var(--office-panel);
  padding: 0.5rem 0.75rem;
  margin: 0.75rem 0 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.office-dispatch-preview-line { margin: 0.2rem 0; }
.office-dispatch-status { margin: 0.5rem 0 0; font-weight: 600; min-width: 0; }
.office-dispatch-status:empty { display: none; }
main { max-width: none; width: 100%; margin: 0 auto; min-width: 0; }
.office-scene { margin: 1rem 0 1.5rem; min-width: 0; }
/* The skip link moves focus to the section itself. Plain :focus covers browsers whose
   fragment-navigation heuristic does not match :focus-visible; the inset ring cannot
   overflow the page or be clipped. Both selectors ride --office-focus, so forced colours
   inherit Highlight. */
#office-scene:focus, #office-scene:focus-visible {
  outline: 3px solid var(--office-focus);
  outline-offset: -3px;
}
.office-scene-note, .office-canonical-note, .office-meta, .office-empty { color: var(--office-muted); font-size: 0.875rem; }
.office-map { min-width: 0; }
.office-legend {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.5rem;
  margin: 0 0 0.5rem;
  padding: 0.5rem 0.75rem;
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
}
.office-legend-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  padding: 0.15rem 0;
  color: var(--office-text);
  font-size: 0.95rem;
  font-weight: 700;
  line-height: 1.3;
}
.office-legend-swatch {
  flex: none;
  width: ${String(LEGEND_SWATCH_SIZE)}px;
  height: ${String(LEGEND_SWATCH_SIZE)}px;
  border-radius: 2px;
  border: 1px solid var(--office-border);
  background-color: var(--office-panel);
  background-image: url("/assets/office.png");
  background-repeat: no-repeat;
  background-size: var(--office-atlas-width) var(--office-atlas-height);
  image-rendering: pixelated;
}
.office-legend-label {
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.office-floor-viewport {
  max-width: 100%;
  max-height: 32rem;
  overflow: auto;
  overscroll-behavior: contain;
  background: linear-gradient(180deg, #fbfcfe 0%, #eef1f6 100%);
  border: 2px solid var(--office-border);
  border-radius: 0.65rem;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85);
  padding: 0;
}
.office-floor-plane {
  position: relative;
  box-sizing: border-box;
  width: var(--office-floor-width);
  margin: 0 auto;
  padding: var(--office-floor-pad-top) var(--office-gutter) var(--office-floor-pad-bottom);
  border-radius: 0.55rem;
  box-shadow: 0 10px 24px rgba(28, 28, 28, 0.18), 0 2px 5px rgba(28, 28, 28, 0.1);
}
/* Static rows flow back-to-front without a transform, so they never create a stacking
   context that could paint a later row over a prop or agent. */
.office-floor-row {
  position: relative;
  height: var(--office-row-step);
}
.office-tile,
.office-prop,
.office-agent,
.office-agent-overlay {
  display: block;
  background-image: url("/assets/office.png");
  background-repeat: no-repeat;
  background-size: var(--office-atlas-width) var(--office-atlas-height);
  image-rendering: pixelated;
}
.office-tile {
  position: absolute;
  top: 0px;
  left: 0px;
  width: var(--office-tile-width);
  height: var(--office-tile-height);
  z-index: 0;
  pointer-events: none;
}
/* The neutral circulation surface is CSS only: a warm stone diamond with the same thin
   grout edge as the atlas tiles, visibly paved but calmer and clearly not a zone. */
.office-walkway {
  background-image: none;
  background-color: #b7afa1;
  clip-path: polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%);
}
.office-walkway::before {
  content: "";
  position: absolute;
  inset: 1px;
  background: linear-gradient(135deg, #d9d4ca 0%, #d1cbc0 100%);
  clip-path: polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%);
}
.office-prop {
  position: absolute;
  width: var(--office-sprite-size);
  height: var(--office-sprite-size);
  z-index: 2;
  pointer-events: none;
}
.office-agent {
  position: absolute;
  top: ${String(OFFICE_GEOMETRY.spriteSize / -2)}px;
  width: var(--office-sprite-size);
  height: var(--office-sprite-size);
  z-index: 3;
  pointer-events: none;
}
.office-agent-overlay {
  position: absolute;
  inset: 0;
  width: var(--office-sprite-size);
  height: var(--office-sprite-size);
}
.office-floor-highlight {
  outline: 3px dashed ${OFFICE_FLOOR_HIGHLIGHT.light.outline};
  outline-offset: 3px;
  box-shadow: 0 0 0 2px ${OFFICE_FLOOR_HIGHLIGHT.light.halo};
}
.office-card {
  border-top: 1px solid var(--office-border);
  margin: 0;
  padding: 0.5rem 0;
  scroll-margin: 1rem;
  min-width: 0;
  overflow-wrap: anywhere;
}
.office-card:first-of-type { border-top: 0; }
.office-card:focus, .office-card:focus-visible { outline: 3px solid var(--office-focus); outline-offset: 2px; }
.office-card-heading { margin: 0 0 0.25rem; font-size: 0.95rem; }
.office-card-line { margin: 0.2rem 0; }
.office-list { margin-top: 1rem; min-width: 0; }
.office-list-room { background: var(--office-panel); border: 1px solid var(--office-border); border-radius: 0.5rem; padding: 0.75rem; margin: 0.75rem 0; min-width: 0; overflow-wrap: anywhere; scroll-margin-top: 1rem; }
.office-list-room-heading { margin: 0 0 0.35rem; font-size: 1.05rem; }
.office-ci-label { background: var(--office-panel); border-left: 4px solid var(--office-unknown); padding: 0.5rem 0.75rem; }
${columnRules()}
${cellRules()}
${oddColumnRules()}
${floorTileSpriteRules()}
${legendSwatchRules()}
${propRules()}
${spriteRules()}
@media (max-width: 63.99rem) {
  .office-legend { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 40rem) {
  .office-legend { grid-template-columns: minmax(0, 1fr); }
}
/* Two forms side by side from 64rem, then a tighter vertical rhythm so the
   floor starts on or just below the fold at 1440x900. The DOM order is
   unchanged (questions, hand-off, floor, list), so keyboard and screen-reader
   order are too; below 64rem nothing changes and the sections stack in that
   same order. Body text stays 1rem and secondary notes stay 0.875rem. */
@media (min-width: 64rem) {
  main { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 1rem; align-items: start; }
  .office-header { padding: 0.35rem 0; }
  .office-room-nav { padding: 0.25rem 0; gap: 0.4rem; }
  .office-questions, .office-handoff { padding: 0.4rem; margin: 0.35rem 0 0.25rem; }
  /* The two forms share the first row; the dispatch panel (only with --dispatch) spans. */
  .office-dispatch { grid-column: 1 / -1; }
  .office-questions-form, .office-handoff-form { margin: 0.4rem 0 0; padding: 0.35rem 0.5rem 0.5rem; }
  .office-question-field, .office-handoff-field { margin: 0.3rem 0; }
  .office-questions-note, .office-questions-version,
  .office-handoff-note, .office-handoff-clipboard-note { margin: 0.15rem 0; }
  #office-questions-heading, #office-handoff-heading { margin: 0 0 0.2rem; font-size: 1.05rem; }
  .office-scene { margin: 0.35rem 0 1rem; }
  #office-scene-heading { font-size: 1.1rem; margin: 0.15rem 0 0.15rem; }
  .office-scene-note, #office-scene > .office-ci-label { margin: 0.15rem 0; }
  #office-scene > .office-ci-label { padding: 0.25rem 0.5rem; }
  .office-legend { padding: 0.25rem 0.5rem; margin: 0 0 0.15rem; }
  .office-scene, .office-list { grid-column: 1 / -1; }
  .office-collapse-summary { padding: 0; }
  .office-skip:not(:focus):not(:focus-visible) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
    scroll-behavior: auto !important;
  }
}

@media (prefers-color-scheme: dark) {
  :root {
    --office-bg: ${OFFICE_PALETTE_DARK.background};
    --office-panel: ${OFFICE_PALETTE_DARK.panel};
    --office-text: ${OFFICE_PALETTE_DARK.text};
    --office-muted: ${OFFICE_PALETTE_DARK.muted};
    --office-accent: ${OFFICE_PALETTE_DARK.accent};
    --office-focus: ${OFFICE_PALETTE_DARK.focus};
    --office-danger: ${OFFICE_PALETTE_DARK.danger};
    --office-warning: ${OFFICE_PALETTE_DARK.warning};
    --office-success: ${OFFICE_PALETTE_DARK.success};
    --office-unknown: ${OFFICE_PALETTE_DARK.unknown};
    --office-border: ${OFFICE_PALETTE_DARK.border};
  }
  .office-floor-viewport { background: var(--office-bg); box-shadow: none; }
  .office-floor-highlight {
    outline-color: ${OFFICE_FLOOR_HIGHLIGHT.dark.outline};
    box-shadow: 0 0 0 2px ${OFFICE_FLOOR_HIGHLIGHT.dark.halo};
  }
}

/* Windows high contrast: the meaningful cues move to system colours, while the
   aria-hidden decorative plane keeps its own presentation rather than being repainted
   into an unreadable wall of solid system-colour boxes. */
@media (forced-colors: active) {
  :root {
    --office-text: CanvasText;
    --office-bg: Canvas;
    --office-panel: Canvas;
    --office-muted: GrayText;
    --office-accent: LinkText;
    --office-focus: Highlight;
    --office-danger: CanvasText;
    --office-warning: CanvasText;
    --office-success: CanvasText;
    --office-unknown: GrayText;
    --office-border: GrayText;
  }
  .office-legend-swatch { background-image: none; background-color: Canvas; border-color: GrayText; }
  /* The UA drops the halo in forced colours; the system Highlight dashes remain the
     single, fully contrasting ring, matching the --office-focus token mapping. */
  .office-floor-highlight { outline-color: Highlight; }
  .office-floor-viewport, .office-floor-plane, .office-tile, .office-prop,
  .office-agent, .office-agent-overlay, .office-walkway { forced-color-adjust: none; }
}
`

export const OFFICE_JS = OFFICE_CLIENT_SCRIPT

/** Alias kept next to the other Office asset names for internal callers. */
export const OFFICE_HTML_TEMPLATE = OFFICE_HTML
