/**
 * Dependency-free accessibility checks for the single-repo dashboard: WCAG contrast for
 * every text, status and control colour (light and dark), the 36px control floor, line
 * height and the heading scale, plus the static WAI-ARIA tabs markup and its stylesheet
 * hooks. The pairs and selectors are read from the shipped CSS and HTML themselves, so an
 * edit there without re-checking the contract fails here.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { CSS, HTML } from '@anvil/dashboard'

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
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

type Tokens = Record<string, string>

function declarations(block: string): Tokens {
  const tokens: Tokens = {}
  for (const match of block.matchAll(/--([a-z-]+):\s*([^;]+);/g)) tokens[match[1] ?? ''] = (match[2] ?? '').trim()
  return tokens
}

const rootBlock = /^:root\s*{([^}]*)}/m.exec(CSS)
const darkBlock = /@media\s*\(prefers-color-scheme:\s*dark\)\s*{\s*:root\s*{([^}]*)}/.exec(CSS)
assert.ok(rootBlock, 'the dashboard CSS must define its tokens on :root')
assert.ok(darkBlock, 'the dashboard CSS must define a dark token set')
const LIGHT: Tokens = declarations(rootBlock[1] ?? '')
const DARK: Tokens = { ...LIGHT, ...declarations(darkBlock[1] ?? '') }

const schemes = [
  ['light', LIGHT],
  ['dark', DARK],
] as const

describe('Dashboard contrast', () => {
  for (const [name, tokens] of schemes) {
    test(`${name}: text, secondary text and status colours meet AA on the page background`, () => {
      const bg = tokens.bg ?? ''
      for (const key of ['text', 'muted', 'ok', 'warn', 'danger']) {
        const ratio = contrast(tokens[key] ?? '', bg)
        assert.ok(ratio >= 4.5, `${name} --${key} on --bg is ${ratio.toFixed(2)}:1`)
      }
    })

    test(`${name}: text on the error block and on the accent button meets AA`, () => {
      const onError = contrast(tokens.text ?? '', tokens['danger-bg'] ?? '')
      assert.ok(onError >= 4.5, `${name} text on --danger-bg is ${onError.toFixed(2)}:1`)
      const onAccent = contrast(tokens['on-accent'] ?? '', tokens.accent ?? '')
      assert.ok(onAccent >= 4.5, `${name} --on-accent on --accent is ${onAccent.toFixed(2)}:1`)
    })

    test(`${name}: control borders and the focus ring meet 3:1 non-text contrast`, () => {
      const border = contrast(tokens['control-border'] ?? '', tokens.bg ?? '')
      assert.ok(border >= 3, `${name} --control-border on --bg is ${border.toFixed(2)}:1`)
      const ring = contrast(tokens.accent ?? '', tokens.bg ?? '')
      assert.ok(ring >= 3, `${name} focus ring (--accent) on --bg is ${ring.toFixed(2)}:1`)
    })
  }

  test('no failing literal colour survives and every status badge uses a tested token', () => {
    assert.doesNotMatch(CSS, /#888(?![0-9a-f])/i)
    assert.doesNotMatch(CSS, /#c33110/i)
    assert.doesNotMatch(CSS, /#(?:c33|a60|282)(?![0-9a-f])/i)
    assert.doesNotMatch(CSS, /(?:^|[;{]\s*)color:\s*#[0-9a-f]/im)
    assert.match(CSS, /\.badge\.unknown, \.badge\.na, \.badge\.muted\s*{\s*color:\s*var\(--muted\)/)
    assert.match(CSS, /#refresh:not\(:disabled\)[^{]*{[^}]*background:\s*var\(--accent\)/)
    assert.match(CSS, /\.mapnode\.selected\s*{[^}]*border-color:\s*var\(--ok\)/)
    assert.match(CSS, /\.badge\.fail[^{]*{\s*color:\s*var\(--danger\)/)
    assert.match(CSS, /\.badge\.warn[^{]*{\s*color:\s*var\(--warn\)/)
    assert.match(CSS, /\.badge\.unknown[^{]*{\s*color:\s*var\(--muted\)/)
    assert.match(CSS, /\.badge\.ok[^{]*{\s*color:\s*var\(--ok\)/)
    assert.match(CSS, /\.muted\s*{[^}]*color:\s*var\(--muted\)/)
    for (const selector of ['#scope', '#stamp', '\\.notes']) {
      assert.match(CSS, new RegExp(`^${selector}\\s*{[^}]*color:\\s*var\\(--muted\\)`, 'm'), selector)
    }
    assert.doesNotMatch(CSS, /(?:^|[;{]\s*)color:\s*#[0-9a-f]{4}(?![0-9a-f])/im)
    assert.match(CSS, /\.mapnode\.selected:focus-visible\s*{[^}]*outline:\s*3px solid var\(--accent\)/)
    assert.match(CSS, /\.error\s*{[^}]*background:\s*var\(--danger-bg\)/)
  })
})

describe('Dashboard controls and type', () => {
  test('the control floor is at least 36px and every control uses it', () => {
    const height = /^([0-9.]+)rem$/.exec(LIGHT['control-h'] ?? '')
    assert.ok(height, '--control-h must be in rem')
    assert.ok(Number(height[1]) * 16 >= 36, `--control-h is ${Number(height[1]) * 16}px`)
    for (const selector of ['button', 'select, input', '\\.mapnode']) {
      assert.match(CSS, new RegExp(`^${selector}\\s*{[^}]*min-height:\\s*var\\(--control-h\\)`, 'm'), selector)
    }
  })

  test('line height and the heading scale give a real hierarchy', () => {
    const line = /^body\s*{[^}]*line-height:\s*([0-9.]+)/m.exec(CSS)
    assert.ok(line && Number(line[1]) >= 1.4)
    const size = (tag: string): number => {
      const match = new RegExp(`^${tag}\\s*{[^}]*font-size:\\s*([0-9.]+)rem`, 'm').exec(CSS)
      assert.ok(match, `${tag} needs a rem font size`)
      return Number(match[1])
    }
    assert.ok(size('h1') > size('h2') && size('h2') > size('h3') && size('h3') > 1)
  })

  test('the stylesheet stays within the CSP: no import, url, font face or inline-only construct', () => {
    assert.doesNotMatch(CSS, /@import|url\(|@font-face|:hover/)
  })
})

describe('Dashboard tabs', () => {
  test('the nav is a labelled tablist and every tab is wired to its panel', () => {
    assert.match(HTML, /<nav role="tablist" aria-label="Views">/)
    assert.match(
      HTML,
      /<button class="tab" id="tab-task" role="tab" aria-controls="task" aria-selected="true" tabindex="0" data-view="task" type="button">Task brief<\/button>/,
    )
    // No-JS state: the other three tabs are unselected and out of the tab order.
    for (const view of ['repository', 'context', 'work']) {
      assert.match(
        HTML,
        new RegExp(
          `<button class="tab" id="tab-${view}" role="tab" aria-controls="${view}" aria-selected="false" tabindex="-1" data-view="${view}" type="button">`,
        ),
      )
    }
    assert.doesNotMatch(HTML, /class="tab active"/)
    // The Task panel always holds its form, so it needs no extra stop; the other panels vary by
    // snapshot and may hold nothing focusable, so each is a tab stop (APG).
    assert.match(HTML, /<section id="task" role="tabpanel" aria-labelledby="tab-task">/)
    for (const view of ['repository', 'context', 'work']) {
      assert.match(
        HTML,
        new RegExp(`<section id="${view}" role="tabpanel" aria-labelledby="tab-${view}" tabindex="0" hidden>`),
      )
    }
  })

  test('the selected style keys off aria-selected, not a class, and the focus ring survives', () => {
    assert.match(CSS, /\.tab\[aria-selected="true"\]\s*{\s*font-weight:\s*bold;\s*text-decoration:\s*underline;\s*}/)
    assert.doesNotMatch(CSS, /\.tab\.active/)
    assert.match(CSS, /^a:focus-visible, button:focus-visible[^{]*{[^}]*outline:\s*3px solid var\(--accent\)/m)
  })
})

describe('Dashboard narrow-viewport overflow', () => {
  test('the claims table scrolls in its own region instead of widening the page', () => {
    assert.match(CSS, /^\.table-scroll\s*{[^}]*overflow-x:\s*auto;[^}]*max-width:\s*100%;\s*}/m)
    // The table itself must stay display: table: display:block regressed the 1440 column widths.
    assert.match(CSS, /^table\s*{[^}]*border-collapse:\s*collapse;[^}]*width:\s*100%;?\s*}/m)
    assert.doesNotMatch(CSS, /^table\s*{[^}]*display:\s*block/m)
  })

  test('a long repository path wraps by measurement, through a script-only class', () => {
    assert.match(CSS, /^header\.header-wrap\s*{\s*flex-wrap:\s*wrap;\s*}/m)
    // No always-on or sliver-inducing text property on the path itself: the base header
    // staying nowrap and the #scope/#stamp overflow-wrap ban are pinned above.
    assert.doesNotMatch(CSS, /word-break:\s*break-all/)
    assert.doesNotMatch(CSS, /^#scope\s*{[^}]*white-space:\s*nowrap/m)
    assert.doesNotMatch(CSS, /^#scope\s*{[^}]*text-overflow/m)
  })

  test('below 23rem the header wraps instead of widening the page, and wider headers are untouched', () => {
    assert.match(CSS, /@media \(max-width:\s*22\.99rem\)\s*{\s*header\s*{\s*flex-wrap:\s*wrap;\s*}\s*}/)
    // The base header stays nowrap, so 390 and 1440 keep their single-line layout.
    assert.match(CSS, /^header\s*{[^}]*display:\s*flex;[^}]*}/m)
    assert.doesNotMatch(CSS, /^header\s*{[^}]*flex-wrap:\s*wrap/m)
    // overflow-wrap: anywhere on a header item lowers its flex min-content size: on #scope it split
    // "/repo" into one character per line, and on #stamp it squeezed the timestamp into a sliver
    // when the repository path was long (measured in Chrome).
    assert.doesNotMatch(CSS, /^#(scope|stamp)\s*{[^}]*overflow-wrap/m)
  })

  test('the fix never masks page-level overflow', () => {
    assert.doesNotMatch(CSS, /overflow-x:\s*hidden/)
  })

  test('the scroll region is keyboard-reachable with the page focus ring', () => {
    assert.match(
      CSS,
      /^\.table-scroll:focus-visible\s*{[^}]*outline:\s*3px solid var\(--accent\);[^}]*outline-offset:\s*2px;?\s*}/m,
    )
  })
})
