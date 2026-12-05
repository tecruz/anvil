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
  test('text and icons meet WCAG AA against the opaque UI panels', () => {
    const normalTextPairs: Array<[string, string]> = [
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
    for (const [foreground, background] of normalTextPairs) {
      const ratio = contrast(
        OFFICE_PALETTE[foreground as keyof typeof OFFICE_PALETTE],
        OFFICE_PALETTE[background as keyof typeof OFFICE_PALETTE],
      )
      assert.ok(ratio >= 4.5, `${foreground} on ${background} is ${ratio.toFixed(2)}:1, expected at least 4.5:1`)
    }
  })

  test('focus indicators and UI borders meet the 3:1 non-text threshold', () => {
    for (const key of ['focus', 'border'] as const) {
      const ratio = contrast(OFFICE_PALETTE[key], OFFICE_PALETTE.panel)
      assert.ok(ratio >= 3, `${key} on panel is ${ratio.toFixed(2)}:1, expected at least 3:1`)
    }
  })

  test('the CSS is built from the tested palette constants', () => {
    for (const value of Object.values(OFFICE_PALETTE)) {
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
