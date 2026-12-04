/**
 * The Office page, styles and browser script.
 *
 * The page has no inline script or style: the server's CSP allows only same-origin
 * `/app.js`, `/app.css` and `/assets/office.png`. Sprite positions are generated from the
 * fixed atlas table in `theme.ts` rather than written by hand, so the CSS cannot drift from
 * the coordinates the art uses. All dynamic text is inserted with `textContent`.
 */

import {
  OFFICE_AGENT_POSITION_COUNT,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_FLOOR_COLUMNS,
  OFFICE_FLOOR_ROWS,
  OFFICE_ROOM_FLOOR_SLOTS,
  OFFICE_ROOM_KEYS,
  OFFICE_ROOM_PROP_SLOTS,
  type OfficeRoomKey,
  officePropClass,
  officeSpriteClass,
  officeTileClass,
} from './office-client.ts'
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

function spriteRules(): string {
  return Object.entries(OFFICE_ATLAS_SLOTS)
    .map(([name, slot]) => {
      const x = slot.col * OFFICE_ATLAS_CELL_SIZE
      const y = slot.row * OFFICE_ATLAS_CELL_SIZE
      return `.${officeSpriteClass(name)} { background-position: -${String(x)}px -${String(y)}px; }`
    })
    .join('\n')
}

/** The room floor starts below the back row of props. All numbers are CSS-only geometry. */
const FLOOR_OFFSET_X = 24
const FLOOR_OFFSET_Y = 96
const AGENT_COLUMNS = 5
const AGENT_ROW_STEP = 32
const AGENT_SPRITE_LIFT = 4

/** Fixed isometric prop positions, shared by every room that contains the prop. */
const PROP_POSITIONS: Readonly<Record<string, { left: number; top: number }>> = {
  presidencyTaskBoard: { left: 24, top: 64 },
  dressingRoomLockers: { left: 24, top: 64 },
  medicalCot: { left: 24, top: 64 },
  youthAcademyCones: { left: 24, top: 64 },
  sharedDesk: { left: 176, top: 56 },
  sharedChair: { left: 256, top: 64 },
}

function floorTileRules(): string {
  const rules: string[] = []
  for (let row = 0; row < OFFICE_FLOOR_ROWS; row += 1) {
    for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
      const left = FLOOR_OFFSET_X + col * OFFICE_ATLAS_TILE_WIDTH + (row % 2) * (OFFICE_ATLAS_TILE_WIDTH / 2)
      const top = FLOOR_OFFSET_Y + Math.round((row * OFFICE_ATLAS_TILE_HEIGHT) / 2)
      rules.push(`.office-tile-r${row}-c${col} { left: ${String(left)}px; top: ${String(top)}px; }`)
    }
  }
  return rules.join('\n')
}

function floorTileSpriteRules(): string {
  return OFFICE_ROOM_KEYS.map((room: OfficeRoomKey) => {
    const slot = OFFICE_ATLAS_SLOTS[OFFICE_ROOM_FLOOR_SLOTS[room]]
    const x = slot.col * OFFICE_ATLAS_CELL_SIZE
    const y = slot.row * OFFICE_ATLAS_CELL_SIZE + Math.round((OFFICE_ATLAS_CELL_SIZE - OFFICE_ATLAS_TILE_HEIGHT) / 2)
    return `.${officeTileClass(room)} { background-position: -${String(x)}px -${String(y)}px; }`
  }).join('\n')
}

function propRules(): string {
  const rules: string[] = []
  for (const room of OFFICE_ROOM_KEYS) {
    for (const prop of OFFICE_ROOM_PROP_SLOTS[room]) {
      const position = PROP_POSITIONS[prop] ?? { left: 0, top: 0 }
      rules.push(
        `.${officePropClass(room, prop)} { left: ${String(position.left)}px; top: ${String(position.top)}px; }`,
      )
    }
  }
  return rules.join('\n')
}

function agentPositionRules(): string {
  const rules: string[] = []
  for (let index = 0; index < OFFICE_AGENT_POSITION_COUNT; index += 1) {
    const row = Math.floor(index / AGENT_COLUMNS)
    const col = index % AGENT_COLUMNS
    const left = FLOOR_OFFSET_X + col * OFFICE_ATLAS_TILE_WIDTH + (row % 2) * (OFFICE_ATLAS_TILE_WIDTH / 2)
    const top = FLOOR_OFFSET_Y + row * AGENT_ROW_STEP - AGENT_SPRITE_LIFT
    rules.push(`.office-agent-pos-${index} { position: absolute; left: ${String(left)}px; top: ${String(top)}px; }`)
  }
  return rules.join('\n')
}

const atlasWidth = OFFICE_ATLAS_COLUMNS * OFFICE_ATLAS_CELL_SIZE
const atlasHeight = OFFICE_ATLAS_ROWS * OFFICE_ATLAS_CELL_SIZE

export const OFFICE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>anvil office</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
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
  <section id="office-scene" class="office-scene" aria-labelledby="office-scene-heading" hidden>
    <h2 id="office-scene-heading">Office</h2>
    <p class="office-scene-note">Decorative sprites. Every fact is also in the text list below.</p>
    <p class="office-ci-label">Hosted CI not checked</p>
    <div id="office-rooms" class="office-rooms"></div>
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
  color-scheme: light;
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
  --office-tile-width: ${String(OFFICE_ATLAS_TILE_WIDTH)}px;
  --office-tile-height: ${String(OFFICE_ATLAS_TILE_HEIGHT)}px;
  --office-atlas-width: ${String(atlasWidth)}px;
  --office-atlas-height: ${String(atlasHeight)}px;
  font-family: system-ui, sans-serif;
}
* { box-sizing: border-box; }
html { background: var(--office-bg); }
body {
  margin: 0;
  padding: 0 1rem 3rem;
  background: var(--office-bg);
  color: var(--office-text);
  line-height: 1.45;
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
a:focus, a:focus-visible, button:focus, button:focus-visible {
  outline: 3px solid var(--office-focus);
  outline-offset: 2px;
}
.office-room-nav { display: flex; flex-wrap: wrap; gap: 0.75rem; padding: 0.75rem 0; }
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
main { max-width: 70rem; margin: 0 auto; }
.office-scene { margin: 1rem 0 2rem; min-width: 0; }
.office-scene-note, .office-canonical-note, .office-meta, .office-empty { color: var(--office-muted); font-size: 0.875rem; }
.office-rooms {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}
.office-room {
  position: relative;
  min-width: 0;
  overflow-wrap: anywhere;
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-radius: 0.5rem;
  padding: 0.75rem;
  scroll-margin-top: 1rem;
}
.office-room-heading { margin: 0 0 0.25rem; font-size: 1.05rem; }
.office-room-scroll {
  max-height: 22rem;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 0.25rem;
  border-top: 1px solid var(--office-border);
}
.office-card {
  background: var(--office-panel);
  border: 1px solid var(--office-border);
  border-left: 4px solid var(--office-accent);
  border-radius: 0.35rem;
  margin: 0.5rem 0;
  padding: 0.5rem 0.65rem;
  scroll-margin: 1rem;
  min-width: 0;
  overflow-wrap: anywhere;
}
.office-card:focus, .office-card:focus-visible { outline: 3px solid var(--office-focus); outline-offset: 2px; }
.office-card-heading { margin: 0 0 0.25rem; font-size: 0.95rem; }
.office-card-line, .office-list-line { margin: 0.2rem 0; }
.office-scene-plane {
  position: relative;
  min-width: 28rem;
  padding-bottom: 0.5rem;
}
.office-floor-plane {
  position: relative;
  width: 28rem;
  height: 17rem;
}
.office-tile,
.office-prop,
.office-agent,
.office-agent-overlay,
.office-sprite {
  display: block;
  background-image: url("/assets/office.png");
  background-repeat: no-repeat;
  background-size: var(--office-atlas-width) var(--office-atlas-height);
  image-rendering: pixelated;
}
.office-tile {
  position: absolute;
  width: var(--office-tile-width);
  height: var(--office-tile-height);
  z-index: 0;
  pointer-events: none;
}
.office-prop {
  position: absolute;
  width: var(--office-cell);
  height: var(--office-cell);
  z-index: 2;
  pointer-events: none;
}
.office-agent {
  position: relative;
  width: var(--office-cell);
  height: var(--office-cell);
  z-index: 3;
  pointer-events: none;
}
.office-agent-overlay {
  position: absolute;
  inset: 0;
  width: var(--office-cell);
  height: var(--office-cell);
}
.office-agent-overflow {
  display: grid;
  grid-template-columns: repeat(auto-fill, var(--office-cell));
  grid-auto-flow: row dense;
  gap: 0.5rem 0.75rem;
  justify-content: center;
  margin-top: 0.5rem;
}
.office-agent-flow:nth-child(2n) { transform: translateY(0.9rem); }
.office-agent-flow:nth-child(3n) { transform: translateX(0.75rem); }
.office-plaques {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.5rem;
  margin-top: 0.75rem;
}
.office-list { margin-top: 1rem; min-width: 0; }
.office-list-room { background: var(--office-panel); border: 1px solid var(--office-border); border-radius: 0.5rem; padding: 0.75rem; margin: 0.75rem 0; min-width: 0; overflow-wrap: anywhere; }
.office-list-room-heading { margin: 0 0 0.35rem; font-size: 1.05rem; }
.office-list-item { border-top: 1px solid var(--office-border); padding: 0.5rem 0; }
.office-list-item:first-of-type { border-top: 0; }
.office-list-item-heading { margin: 0 0 0.25rem; font-size: 0.95rem; }
.office-ci-label { background: var(--office-panel); border-left: 4px solid var(--office-unknown); padding: 0.5rem 0.75rem; }
${floorTileRules()}
${floorTileSpriteRules()}
${propRules()}
${agentPositionRules()}
${spriteRules()}
@media (max-width: 48rem) {
  .office-rooms { grid-template-columns: minmax(0, 1fr); }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
    scroll-behavior: auto !important;
  }
}
`

export const OFFICE_JS = OFFICE_CLIENT_SCRIPT

/** Alias kept next to the other Office asset names for internal callers. */
export const OFFICE_HTML_TEMPLATE = OFFICE_HTML
