/**
 * The Office view model, text equivalent and fallback state machine. These are the same
 * function sources serialized into `/app.js`; no browser or DOM library is needed here.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  assignOfficeRooms,
  buildOfficeView,
  buildOfficeViewModel,
  initialOfficeImageState,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_CSS,
  OFFICE_FALLBACK_NOTICE,
  OFFICE_HOSTED_CI_LABEL,
  OFFICE_HTML,
  OFFICE_ROOM_KEYS,
  OFFICE_ROOM_LABELS,
  type OFFICE_SLOT_NAMES,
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

function itemsText(items: Array<{ title: string; lines: string[] }>): string {
  return items.map((item) => `${item.title}\n${item.lines.join('\n')}`).join('\n\n')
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
      assert.match(OFFICE_HTML, new RegExp(`href="#room-${key}"`))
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
