/**
 * Dependency-free accessibility checks for the Office page: WCAG contrast, focus styling,
 * scrolling and reflow rules, and the keyboard semantics the DOM glue creates.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  buildOfficeViewModel,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_CSS,
  OFFICE_HTML,
  OFFICE_PALETTE,
  OFFICE_PALETTE_DARK,
  OFFICE_ROOM_LABELS,
  OFFICE_SLOT_NAMES,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
} from '@anvil/dashboard'

function channel(value: number): number {
  const normalized = value / 255
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  assert.ok(match, `expected a six-digit hex colour, got ${hex}`)
  return (
    0.2126 * channel(Number.parseInt(match[1] ?? '00', 16)) +
    0.7152 * channel(Number.parseInt(match[2] ?? '00', 16)) +
    0.0722 * channel(Number.parseInt(match[3] ?? '00', 16))
  )
}

function contrast(left: string, right: string): number {
  const a = luminance(left)
  const b = luminance(right)
  const brighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (brighter + 0.05) / (darker + 0.05)
}

const AT = '2026-12-03T10:00:00.000Z'

function slot(name: (typeof OFFICE_SLOT_NAMES)[number]): OfficeSnapshotSlot {
  return {
    name,
    status: 'validated',
    configuredRoot: `/repo/${name}`,
    canonicalRoot: `/repo/${name}`,
    reason: null,
    youthAcademy: name === 'anvil',
    sources: {
      doctor: {
        status: 'ok',
        data: { grade: 'F', degraded: [] },
        error: null,
        argv: ['doctor'],
        cwd: '/repo',
        snapshotAt: AT,
      },
      plan: {
        status: 'ok',
        data: { warnings: [], suggestions: [] },
        error: null,
        argv: ['plan'],
        cwd: '/repo',
        snapshotAt: AT,
      },
      crewStatus: {
        status: 'ok',
        data: { crew: [{ key: 'agent', branch: 'feat/a', worktree: '/w', state: 'active', agentAlive: true }] },
        error: null,
        argv: ['crew'],
        cwd: '/repo',
        snapshotAt: AT,
      },
    },
  }
}

const snapshot: OfficeSnapshot = {
  schemaVersion: 1,
  snapshotAt: AT,
  slots: OFFICE_SLOT_NAMES.map(slot),
  themeId: null,
  notices: [],
}

describe('Office contrast', () => {
  const normalTextPairs: Array<[keyof typeof OFFICE_PALETTE, keyof typeof OFFICE_PALETTE]> = [
    ['text', 'panel'],
    ['muted', 'panel'],
    ['accent', 'panel'],
    ['danger', 'panel'],
    ['warning', 'panel'],
    ['success', 'panel'],
    ['unknown', 'panel'],
    ['text', 'background'],
    ['muted', 'background'],
    ['danger', 'background'],
    ['warning', 'background'],
    ['success', 'background'],
  ]

  function assertTextContrast(palette: Record<keyof typeof OFFICE_PALETTE, string>, name: string): void {
    for (const [foreground, background] of normalTextPairs) {
      const ratio = contrast(palette[foreground], palette[background])
      assert.ok(
        ratio >= 4.5,
        `${name} ${foreground} on ${background} is ${ratio.toFixed(2)}:1, expected at least 4.5:1`,
      )
    }
  }

  function assertNonTextContrast(palette: Record<keyof typeof OFFICE_PALETTE, string>, name: string): void {
    for (const key of ['focus', 'border'] as const) {
      const ratio = contrast(palette[key], palette.panel)
      assert.ok(ratio >= 3, `${name} ${key} on panel is ${ratio.toFixed(2)}:1, expected at least 3:1`)
    }
  }

  for (const [name, palette] of [
    ['light', OFFICE_PALETTE],
    ['dark', OFFICE_PALETTE_DARK],
  ] as const) {
    test(`${name} text and icons meet WCAG AA against the opaque UI panels`, () => {
      assertTextContrast(palette, name)
    })

    test(`${name} focus indicators and UI borders meet the 3:1 non-text threshold`, () => {
      assertNonTextContrast(palette, name)
    })
  }

  test('the CSS is built from the tested palette constants', () => {
    for (const value of Object.values(OFFICE_PALETTE)) {
      assert.match(OFFICE_CSS, new RegExp(value, 'i'))
    }
  })

  test('the CSS is built from the tested dark palette constants', () => {
    for (const value of Object.values(OFFICE_PALETTE_DARK)) {
      assert.match(OFFICE_CSS, new RegExp(value, 'i'))
    }
  })

  test('the legend text is the non-colour cue and meets the text threshold', () => {
    const textRatio = contrast(OFFICE_PALETTE.text, OFFICE_PALETTE.panel)
    assert.ok(textRatio >= 4.5, `legend text on panel is ${textRatio.toFixed(2)}:1, expected at least 4.5:1`)
    // The swatch is decorative and aria-hidden, so its floor crop needs no contrast ratio;
    // the outlined swatch still uses the tested 3:1 border colour.
    assert.match(OFFICE_CSS, /\.office-legend-swatch\s*{[^}]*border:\s*1px solid var\(--office-border\)/s)
  })
})

describe('Office scrolling and reflow', () => {
  test('one floor viewport scrolls locally with a bounded height and never hides overflow', () => {
    assert.match(OFFICE_CSS, /\.office-floor-viewport\s*{[^}]*max-height:\s*[^;]+;/s)
    assert.match(OFFICE_CSS, /\.office-floor-viewport\s*{[^}]*overflow:\s*auto;/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-floor-viewport\s*{[^}]*overflow:\s*hidden;/s)
    assert.doesNotMatch(
      OFFICE_CSS,
      /\.office-(?:floor-viewport|floor-plane|details|list-room)[^{]*\{[^}]*overflow:\s*hidden/s,
    )
    assert.match(OFFICE_CSS, /\.office-card\s*{[^}]*scroll-margin:\s*[^;]+;/s)
    assert.match(OFFICE_CSS, /\.office-details\s*{[^}]*scroll-margin-top:\s*[^;]+;/s)
    assert.doesNotMatch(OFFICE_CSS, /(?:html|body)\s*{[^}]*width:\s*\d+px/s)
  })

  test('the legend sits above the floor, wraps 4 to 2 to 1 columns and never clips labels', () => {
    assert.match(OFFICE_CSS, /\.office-legend\s*{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/s)
    assert.match(OFFICE_CSS, /\.office-legend\s*{[^}]*background:\s*var\(--office-panel\)/s)
    assert.match(OFFICE_CSS, /@media\s*\(max-width:\s*63\.99rem\)\s*{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s)
    assert.match(OFFICE_CSS, /@media\s*\(max-width:\s*40rem\)\s*{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s)
    assert.match(OFFICE_CSS, /\.office-legend-label\s*{[^}]*white-space:\s*normal;/s)
    assert.match(OFFICE_CSS, /\.office-legend-label\s*{[^}]*overflow-wrap:\s*anywhere;/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-legend-(?:item|label)\s*{[^}]*overflow:\s*hidden;/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-legend-(?:item|label)\s*{[^}]*height:\s*\d+px;/s)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-legend/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /office-zone-label/)
  })

  test('the floor stays one plane at narrow widths while the card rail and list reflow', () => {
    assert.match(
      OFFICE_CSS,
      /@media\s*\(max-width:\s*48rem\)\s*{[^}]*\.office-details-rail\s*{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s,
    )
    assert.match(OFFICE_CSS, /\.office-floor-plane\s*{[^}]*width:\s*var\(--office-floor-width\)/s)
    assert.match(OFFICE_CSS, /\.office-floor-row-odd \.office-col-0\s*{[^}]*left:/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-floor-row-odd\s*{[^}]*transform:/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-rooms\s*{/)
    assert.doesNotMatch(OFFICE_CSS, /\.office-room\s*{/)
    assert.doesNotMatch(OFFICE_CSS, /\.office-room-scroll\s*{/)
    assert.doesNotMatch(OFFICE_CSS, /(?:html|body)\s*{[^}]*width:\s*\d+px/s)
  })

  test('focus is visible, motion is optional, and no fact depends on hover', () => {
    assert.match(OFFICE_CSS, /\.office-card:focus[^}]*{[^}]*outline:\s*3px solid var\(--office-focus\)/s)
    assert.match(OFFICE_CSS, /a:focus[^}]*{[^}]*outline:\s*3px solid var\(--office-focus\)/s)
    assert.match(OFFICE_CSS, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
    assert.match(OFFICE_CSS, /animation-duration:\s*0\.001ms\s*!important/)
    assert.doesNotMatch(OFFICE_CSS, /:hover/)
  })
})

describe('Office keyboard semantics', () => {
  test('room navigation uses native links and every room has a target', () => {
    const links = [...OFFICE_HTML.matchAll(/<a href="#list-room-([A-Za-z]+)">([^<]+)<\/a>/g)]
    assert.deepEqual(
      links.map((match) => [match[1], match[2]]),
      [
        ['presidency', 'Presidency'],
        ['dressingRoom', 'Dressing room'],
        ['medical', 'Medical department'],
        ['youthAcademy', 'Youth academy'],
      ],
    )
    assert.ok(OFFICE_HTML.indexOf('office-room-nav') < OFFICE_HTML.indexOf('id="office-scene"'))
  })

  test('the questions panel has labelled native controls, a polite status region and wrapping selects', () => {
    assert.match(OFFICE_HTML, /id="office-questions"/)
    assert.match(OFFICE_HTML, /<label for="office-question">Question<\/label>/)
    assert.match(OFFICE_HTML, /<label for="office-question-scope">Scope<\/label>/)
    assert.match(OFFICE_HTML, /<select id="office-question">/)
    assert.match(OFFICE_HTML, /<select id="office-question-scope">/)
    assert.match(OFFICE_HTML, /id="office-question-result"[^>]*role="status"/)
    assert.match(OFFICE_HTML, /id="office-question-result"[^>]*aria-live="polite"/)
    assert.doesNotMatch(OFFICE_HTML, /id="office-questions"[\s\S]*?<input\b/)
    assert.doesNotMatch(OFFICE_HTML, /<textarea\b/)
    assert.match(OFFICE_CSS, /select:focus[^}]*{[^}]*outline:\s*3px solid var\(--office-focus\)/s)
    assert.match(OFFICE_CSS, /\.office-question-field\s*{[^}]*flex-wrap:\s*wrap;/s)
    assert.match(OFFICE_CSS, /\.office-question-field select\s*{[^}]*max-width:\s*100%;/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-question-field select\s*{[^}]*width:\s*\d+px;/s)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-question-result/)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-question-ask/)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-question-clear/)
  })

  test('the hand-off panel has labelled selects, a live region, described buttons and reflow-safe CSS', () => {
    const handoffStart = OFFICE_HTML.indexOf('<section id="office-handoff"')
    const sceneStart = OFFICE_HTML.indexOf('<section id="office-scene"')
    assert.ok(handoffStart > 0)
    assert.ok(handoffStart < sceneStart)
    const panel = OFFICE_HTML.slice(handoffStart, sceneStart)
    assert.match(panel, /<label for="office-handoff-slot">Slot<\/label>/)
    assert.match(panel, /<label for="office-handoff-claim">Claim<\/label>/)
    assert.match(panel, /<select id="office-handoff-slot">/)
    assert.match(panel, /<select id="office-handoff-claim">/)
    assert.match(panel, /id="office-handoff-reason"[^>]*role="status"[^>]*aria-live="polite"/)
    assert.match(panel, /id="office-handoff-preview"[^>]*aria-describedby="office-handoff-reason"/)
    assert.match(panel, /id="office-handoff-copy"[^>]*aria-describedby="office-handoff-reason"/)
    assert.match(panel, /id="office-handoff-status"[^>]*role="status"/)
    assert.match(panel, /id="office-handoff-status"[^>]*aria-live="polite"/)
    assert.match(OFFICE_CSS, /textarea:focus[^}]*{[^}]*outline:\s*3px solid var\(--office-focus\)/s)
    assert.match(OFFICE_CSS, /\.office-handoff-field\s*{[^}]*flex-wrap:\s*wrap;/s)
    assert.match(OFFICE_CSS, /\.office-handoff-field select\s*{[^}]*max-width:\s*100%;/s)
    assert.doesNotMatch(OFFICE_CSS, /\.office-handoff-field select\s*{[^}]*width:\s*\d+px;/s)
    assert.match(OFFICE_CSS, /\.office-handoff\s*{[^}]*overflow-wrap:\s*anywhere;/s)
    assert.match(OFFICE_CSS, /\.office-handoff-preview\s*{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/s)
    assert.match(OFFICE_CSS, /\.office-handoff-prompt\s*{[^}]*max-width:\s*100%;/s)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-handoff-reason/)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-handoff-status/)
    assert.match(OFFICE_CLIENT_SCRIPT, /Preview ready\. Review it, then choose Copy prompt\./)
  })

  test('every card is a named tab stop and every sprite is hidden from assistive technology', () => {
    for (const item of buildOfficeViewModel(snapshot).rooms.flatMap((room) => room.items)) {
      assert.ok(item.title.trim() !== '')
      assert.ok(item.lines.length > 0)
    }
    assert.match(OFFICE_CSS, /\.office-card:focus-visible/)
    assert.match(OFFICE_CLIENT_SCRIPT, /setAttribute\('tabindex', '0'\)/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /setAttribute\('tabindex', '[1-9]/)
    assert.match(OFFICE_CLIENT_SCRIPT, /setAttribute\('aria-hidden', 'true'\)/)
    assert.match(OFFICE_HTML, /id="office-list"/)
    const view = buildOfficeViewModel(snapshot)
    for (const room of view.rooms) {
      assert.equal(room.label, OFFICE_ROOM_LABELS[room.key])
    }
  })
})

describe('Office layout', () => {
  test('the two forms sit side by side from 64rem while the DOM order is unchanged', () => {
    const grid = /@media\s*\(min-width:\s*64rem\)\s*{([^@]*?)\n}/.exec(OFFICE_CSS)
    assert.ok(grid, 'the wide layout must be a min-width: 64rem media block')
    const block = grid[1] ?? ''
    assert.match(block, /main\s*{[^}]*display:\s*grid/)
    assert.match(block, /main\s*{[^}]*align-items:\s*start/)
    assert.match(block, /main\s*{[^}]*column-gap:\s*1rem/)
    assert.match(block, /main\s*{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
    assert.match(block, /\.office-scene,\s*\.office-list\s*{[^}]*grid-column:\s*1\s*\/\s*-1/)
    assert.doesNotMatch(block, /\border\s*:|grid-template-areas|grid-row/)
    const order = ['office-questions', 'office-handoff', 'office-scene', 'office-list'].map((id) =>
      OFFICE_HTML.indexOf(`<section id="${id}"`),
    )
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    )
    assert.ok(Math.min(...order) > 0)
  })

  test('a compact density at 64rem tightens rhythm without shrinking body or note text or control padding', () => {
    const grid = /@media\s*\(min-width:\s*64rem\)\s*{([^@]*?)\n}/.exec(OFFICE_CSS)
    assert.ok(grid, 'the compact rules must live in the min-width: 64rem media block')
    const block = grid[1] ?? ''
    assert.match(block, /\.office-header\s*{[^}]*padding:\s*0\.35rem 0/)
    assert.match(block, /\.office-room-nav\s*{[^}]*padding:\s*0\.25rem 0/)
    assert.match(
      block,
      /\.office-questions,\s*\.office-handoff\s*{[^}]*padding:\s*0\.4rem;\s*margin:\s*0\.35rem 0 0\.25rem/,
    )
    assert.match(block, /\.office-scene\s*{[^}]*margin:\s*0\.35rem 0 1rem/)
    assert.match(block, /\.office-legend\s*{[^}]*padding:\s*0\.25rem 0\.5rem;\s*margin:\s*0 0 0\.15rem/)
    assert.match(block, /#office-questions-heading,\s*#office-handoff-heading\s*{[^}]*font-size:\s*1\.05rem/)
    assert.match(block, /#office-scene-heading\s*{[^}]*font-size:\s*1\.1rem/)
    // Body stays 1rem; secondary notes stay 0.875rem. The only font-size
    // declarations in the wide block are the slightly tighter headings above 1rem.
    const fontSizes = [...block.matchAll(/font-size:\s*([^;}]+)/g)].map((m) => (m[1] ?? '').trim())
    assert.deepEqual(fontSizes, ['1.05rem', '1.1rem'])
    assert.doesNotMatch(
      block,
      /(?:button|select|input|textarea|\ba\b)[^{]*{[^}]*(?:padding|min-height|min-width|font-size|line-height)/,
    )
    assert.doesNotMatch(block, /\border\s*:|grid-template-areas|grid-row/)
  })

  test('below 64rem the sections still stack: the grid and the compact rhythm are only declared inside the wide block', () => {
    const outside = OFFICE_CSS.replace(/@media\s*\(min-width:\s*64rem\)\s*{[^@]*?\n}/, '')
    assert.doesNotMatch(outside, /^main\s*{[^}]*display:\s*grid/m)
    assert.doesNotMatch(outside, /\.office-header\s*{[^}]*padding:\s*0\.35rem 0/)
    assert.doesNotMatch(outside, /\.office-room-nav\s*{[^}]*padding:\s*0\.25rem 0/)
    assert.doesNotMatch(outside, /\.office-room-nav\s*{[^}]*gap:\s*0\.4rem/)
    assert.doesNotMatch(outside, /#office-questions-heading,\s*#office-handoff-heading\s*{[^}]*font-size:\s*1\.05rem/)
    assert.doesNotMatch(outside, /\.office-questions,\s*\.office-handoff\s*{[^}]*margin:\s*0\.35rem 0 0\.25rem/)
    assert.doesNotMatch(outside, /\.office-questions-form,\s*\.office-handoff-form\s*{[^}]*padding:\s*0\.35rem 0\.5rem/)
    assert.doesNotMatch(outside, /\.office-question-field,\s*\.office-handoff-field\s*{[^}]*margin:\s*0\.3rem/)
    assert.doesNotMatch(
      outside,
      /\.office-questions-note,\s*\.office-questions-version,\s*\.office-handoff-note,\s*\.office-handoff-version,\s*\.office-handoff-clipboard-note\s*{[^}]*margin:\s*0\.15rem 0/,
    )
    assert.doesNotMatch(outside, /\.office-scene\s*{[^}]*margin:\s*0\.35rem 0 1rem/)
    assert.doesNotMatch(outside, /#office-scene-heading\s*{[^}]*font-size:\s*1\.1rem/)
    assert.doesNotMatch(
      outside,
      /\.office-scene-note,\s*#office-scene > \.office-ci-label\s*{[^}]*margin:\s*0\.15rem 0/,
    )
    assert.doesNotMatch(outside, /#office-scene > \.office-ci-label\s*{[^}]*padding:\s*0\.25rem 0\.5rem/)
    assert.doesNotMatch(outside, /\.office-legend\s*{[^}]*padding:\s*0\.25rem 0\.5rem;\s*margin:\s*0 0 0\.15rem/)
  })
})

describe('Office small-screen and system-theme support', () => {
  const WIDE = /@media\s*\(min-width:\s*64rem\)\s*{([^@]*?)\n}/
  const wideBlock = (): string => WIDE.exec(OFFICE_CSS)?.[1] ?? ''
  const outsideWide = (): string => OFFICE_CSS.replace(WIDE, '')

  const TOKEN_OF: Record<keyof typeof OFFICE_PALETTE, string> = {
    background: 'bg',
    panel: 'panel',
    text: 'text',
    muted: 'muted',
    accent: 'accent',
    focus: 'focus',
    danger: 'danger',
    warning: 'warning',
    success: 'success',
    unknown: 'unknown',
    border: 'border',
  }

  test('the page declares both schemes and the dark block overrides exactly the tested colour tokens', () => {
    assert.match(OFFICE_CSS, /^:root\s*{[^}]*color-scheme:\s*light dark;/m)
    const dark = /@media\s*\(prefers-color-scheme:\s*dark\)\s*{\s*:root\s*{([^}]*)}/.exec(OFFICE_CSS)
    assert.ok(dark, 'the office CSS must define a dark token set')
    const declarations = new Map<string, string>()
    for (const match of (dark[1] ?? '').matchAll(/--office-([a-z-]+):\s*([^;]+);/g)) {
      declarations.set(match[1] ?? '', (match[2] ?? '').trim())
    }
    assert.equal(declarations.size, 11, 'the dark block overrides only the eleven colour tokens')
    for (const key of Object.keys(TOKEN_OF) as Array<keyof typeof OFFICE_PALETTE>) {
      assert.equal(declarations.get(TOKEN_OF[key]), OFFICE_PALETTE_DARK[key], `dark --office-${TOKEN_OF[key]}`)
    }

    const darkStart = OFFICE_CSS.indexOf('@media (prefers-color-scheme: dark)')
    const forcedStart = OFFICE_CSS.indexOf('@media (forced-colors: active)')
    assert.ok(darkStart > 0 && forcedStart > darkStart, 'dark and forced-colour blocks must both exist, in that order')
    const darkRules = OFFICE_CSS.slice(darkStart, forcedStart)
    assert.match(darkRules, /\.office-floor-viewport\s*{[^}]*background:\s*var\(--office-bg\);/)
    assert.match(darkRules, /\.office-floor-viewport\s*{[^}]*box-shadow:\s*none;/)
  })

  test('forced colours switch the meaningful cues to system colours', () => {
    const forcedStart = OFFICE_CSS.indexOf('@media (forced-colors: active)')
    assert.ok(forcedStart > 0, 'the office CSS must define forced-colour rules')
    const forced = OFFICE_CSS.slice(forcedStart)
    for (const [token, system] of [
      ['text', 'CanvasText'],
      ['bg', 'Canvas'],
      ['panel', 'Canvas'],
      ['muted', 'GrayText'],
      ['accent', 'LinkText'],
      ['focus', 'Highlight'],
      ['danger', 'CanvasText'],
      ['warning', 'CanvasText'],
      ['success', 'CanvasText'],
      ['unknown', 'GrayText'],
      ['border', 'GrayText'],
    ] as const) {
      assert.match(forced, new RegExp(`--office-${token}:\\s*${system};`))
    }
    assert.match(forced, /\.office-legend-swatch\s*{[^}]*background-image:\s*none;/s)
    assert.match(forced, /\.office-legend-swatch\s*{[^}]*border-color:\s*GrayText;/s)
    const adjusted = /([^{}]*){[^}]*forced-color-adjust:\s*none;[^}]*}/.exec(forced)
    assert.ok(adjusted, 'the forced-colours block must keep the decorative plane as authored')
    const selectors = (adjusted[1] ?? '').split(',').map((selector) => selector.trim())
    for (const selector of [
      '.office-floor-viewport',
      '.office-floor-plane',
      '.office-tile',
      '.office-prop',
      '.office-agent',
      '.office-agent-overlay',
      '.office-walkway',
    ]) {
      assert.ok(selectors.includes(selector), `${selector} must keep forced-color-adjust: none`)
    }
  })

  test('every dark-mode and forced-colour rule lives outside the 64rem block', () => {
    const outside = outsideWide()
    const wide = wideBlock()
    assert.match(outside, /@media\s*\(prefers-color-scheme:\s*dark\)/)
    assert.match(outside, /@media\s*\(forced-colors:\s*active\)/)
    assert.doesNotMatch(wide, /prefers-color-scheme|forced-colors|forced-color-adjust/)
  })

  test('the skip link is the first body element and targets the focusable floor section', () => {
    assert.match(
      OFFICE_HTML,
      /<a id="office-skip" class="office-skip" href="#office-scene" hidden>Skip to the office floor<\/a>/,
    )
    assert.ok(OFFICE_HTML.indexOf('id="office-skip"') < OFFICE_HTML.indexOf('<header'))
    assert.ok(OFFICE_HTML.indexOf('id="office-skip"') < OFFICE_HTML.indexOf('class="office-room-nav"'))
    assert.match(OFFICE_HTML, /<section id="office-scene"[^>]*tabindex="-1"/)
  })

  test('the two forms collapse behind native details that are open by default', () => {
    assert.match(OFFICE_HTML, /<details class="office-collapse" id="office-questions-collapse" open>/)
    assert.match(OFFICE_HTML, /<details class="office-collapse" id="office-handoff-collapse" open>/)

    const questionsStart = OFFICE_HTML.indexOf('<section id="office-questions"')
    const handoffStart = OFFICE_HTML.indexOf('<section id="office-handoff"')
    const sceneStart = OFFICE_HTML.indexOf('<section id="office-scene"')
    assert.ok(questionsStart > 0 && handoffStart > questionsStart && sceneStart > handoffStart)
    const questions = OFFICE_HTML.slice(questionsStart, handoffStart)
    const handoff = OFFICE_HTML.slice(handoffStart, sceneStart)

    assert.ok(questions.indexOf('id="office-questions-collapse"') > questions.indexOf('id="office-questions-heading"'))
    assert.ok(
      questions.indexOf('<fieldset class="office-questions-form">') >
        questions.indexOf('id="office-questions-collapse"'),
    )
    assert.ok(questions.indexOf('</details>') > questions.indexOf('</fieldset>'))
    assert.ok(questions.indexOf('</details>') < questions.indexOf('id="office-question-result"'))
    assert.match(questions, /id="office-question-result"[^>]*role="status"[^>]*aria-live="polite"/)

    assert.ok(
      handoff.indexOf('<fieldset class="office-handoff-form">') > handoff.indexOf('id="office-handoff-collapse"'),
    )
    assert.ok(handoff.indexOf('</details>') > handoff.indexOf('</fieldset>'))
    assert.ok(handoff.indexOf('</details>') < handoff.indexOf('id="office-handoff-reason"'))
    assert.ok(handoff.indexOf('id="office-handoff-reason"') < handoff.indexOf('id="office-handoff-preview-area"'))
    assert.ok(handoff.indexOf('id="office-handoff-preview-area"') < handoff.indexOf('id="office-handoff-status"'))
    assert.match(handoff, /id="office-handoff-reason"[^>]*role="status"[^>]*aria-live="polite"/)
    assert.match(handoff, /id="office-handoff-status"[^>]*role="status"[^>]*aria-live="polite"/)

    assert.match(OFFICE_CLIENT_SCRIPT, /office-questions-collapse/)
    assert.match(OFFICE_CLIENT_SCRIPT, /office-handoff-collapse/)
    assert.match(OFFICE_CLIENT_SCRIPT, /matchMedia/)
  })

  test('room links, the skip link and the summary meet the 24px target outside the compact block', () => {
    const outside = outsideWide()
    const wide = wideBlock()
    assert.match(outside, /\.office-room-nav a\s*{[^}]*min-height:\s*1\.5rem;/)
    assert.match(outside, /\.office-skip\s*{[^}]*min-height:\s*1\.5rem;/)
    assert.match(outside, /\.office-collapse-summary\s*{[^}]*min-height:\s*1\.5rem;/)
    assert.match(OFFICE_CSS, /summary:focus[^}]*{[^}]*outline:\s*3px solid var\(--office-focus\)/s)
    assert.match(wide, /\.office-skip:not\(:focus\):not\(:focus-visible\)/)
    assert.doesNotMatch(wide, /summary:focus/)
    // The wide block drops only the summary's padding, so its row stays at the 24px
    // minimum and the two toggles cost the 1440x900 floor as little height as possible.
    assert.match(wide, /\.office-collapse-summary\s*{\s*padding:\s*0;\s*}/)
    assert.doesNotMatch(wide, /\.office-collapse-summary\s*{[^}]*min-height/)
  })

  test('the skip link honours its hidden attribute even though its class sets display', () => {
    // `.office-skip` sets `display: inline-flex`, which beats the UA `[hidden]` rule, so the
    // client's `skip.hidden = true` would leave a dead link pointing at the hidden scene.
    assert.match(outsideWide(), /\.office-skip\[hidden\]\s*{\s*display:\s*none;\s*}/)
  })
})
