/**
 * Phase A: deterministic questions over the already-loaded Office snapshot.
 *
 * The pure answers are tested directly, and the same serialized client is run in a tiny fake
 * DOM to prove that asking and clearing make no request and that hostile source text stays
 * inert text. No browser, HTTP server or DOM library is needed.
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import {
  answerOfficeQuestion,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_CSP,
  OFFICE_HTML,
  OFFICE_QUESTIONS,
  OFFICE_SLOT_NAMES,
  type OfficeQuestionId,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
  type OfficeSourceResult,
  type OfficeSourceStatus,
} from '@anvil/dashboard'

const AT = '2026-12-04T10:00:00.000Z'

function result<T>(
  data: T | null,
  options: {
    status?: OfficeSourceStatus
    error?: string | null
    argv?: string[] | null
    cwd?: string | null
  } = {},
): OfficeSourceResult<T> {
  const status = options.status ?? (data === null ? 'failed' : 'ok')
  return {
    status,
    data,
    error: options.error ?? (status === 'failed' ? 'source failed' : null),
    argv: options.argv === undefined ? ['command'] : options.argv,
    cwd: options.cwd === undefined ? '/repo' : options.cwd,
    snapshotAt: AT,
  }
}

function slot(
  name: (typeof OFFICE_SLOT_NAMES)[number],
  options: {
    status?: OfficeSnapshotSlot['status']
    reason?: string | null
    canonicalRoot?: string | null
    configuredRoot?: string | null
    doctor?: OfficeSourceResult
    plan?: OfficeSourceResult
    crewStatus?: OfficeSourceResult
  } = {},
): OfficeSnapshotSlot {
  const status = options.status ?? 'validated'
  return {
    name,
    status,
    configuredRoot:
      options.configuredRoot === undefined
        ? status === 'not-configured'
          ? null
          : `/configured/${name}`
        : options.configuredRoot,
    canonicalRoot:
      options.canonicalRoot === undefined
        ? status === 'validated'
          ? `/canonical/${name}`
          : null
        : options.canonicalRoot,
    reason: options.reason ?? (status === 'validated' ? null : `${status} reason`),
    youthAcademy: false,
    sources: {
      doctor: options.doctor ?? result({ grade: 'A', degraded: [] }, { argv: ['doctor', '--json'] }),
      plan: options.plan ?? result({ warnings: [], suggestions: [] }, { argv: ['plan', '--offline', '--json'] }),
      crewStatus: options.crewStatus ?? result({ crew: [] }, { argv: ['crew', 'status', '--json'] }),
    },
  }
}

function snapshot(slots: OfficeSnapshotSlot[]): OfficeSnapshot {
  return { schemaVersion: 1, snapshotAt: AT, slots, themeId: null, notices: [] }
}

function answer(
  snap: OfficeSnapshot,
  questionId: OfficeQuestionId,
  scope: 'all' | (typeof OFFICE_SLOT_NAMES)[number] = 'all',
) {
  return answerOfficeQuestion(snap, questionId, scope)
}

function slotAnswer(snap: OfficeSnapshot, questionId: OfficeQuestionId, name: (typeof OFFICE_SLOT_NAMES)[number]) {
  const found = answer(snap, questionId).slots.find((candidate) => candidate.slot === name)
  assert.ok(found, `${name} must have a question answer`)
  return found
}

describe('Office questions: audit incompleteness', () => {
  test('a non-empty degraded list is a finding, an empty list is none, and both cite argv and root', () => {
    const snap = snapshot([
      slot('anvil', {
        doctor: result(
          { grade: 'B', degraded: [{ reason: 'could not read AGENTS.md' }, 'private directory was skipped'] },
          { argv: ['doctor', '--json'] },
        ),
      }),
      slot('CountryTracker'),
      slot('cannon-clash'),
    ])
    const found = answer(snap, 'audit-incomplete')
    assert.equal(found.questionId, 'audit-incomplete')
    assert.equal(found.question, OFFICE_QUESTIONS[0].text)
    assert.equal(found.snapshotAt, AT)
    assert.deepEqual(
      found.slots.map((entry) => entry.status),
      ['finding', 'none', 'none'],
    )
    assert.deepEqual(slotAnswer(snap, 'audit-incomplete', 'anvil').lines, [
      'Audit incomplete: could not read AGENTS.md',
      'Audit incomplete: private directory was skipped',
    ])
    assert.deepEqual(slotAnswer(snap, 'audit-incomplete', 'anvil').provenance, {
      command: 'doctor --json',
      root: '/canonical/anvil',
    })
    assert.equal(slotAnswer(snap, 'audit-incomplete', 'CountryTracker').complete, true)
    assert.equal(found.summaryStatus, 'finding')
  })

  test('malformed doctor data is unknown, not an empty complete audit', () => {
    const snap = snapshot([slot('anvil', { doctor: result({ grade: 'A' }) })])
    const found = answer(snap, 'audit-incomplete')
    assert.equal(found.slots[0]?.status, 'unknown')
    assert.equal(found.slots[0]?.complete, false)
    assert.match(found.slots[0]?.lines.join(' ') ?? '', /malformed/)
    assert.equal(found.summaryStatus, 'unknown')
  })

  test('a blank degraded entry is malformed data, never a complete none', () => {
    const snap = snapshot([slot('anvil', { doctor: result({ grade: 'A', degraded: [''] }) })])
    const found = answer(snap, 'audit-incomplete')
    assert.equal(found.slots[0]?.status, 'unknown')
    assert.equal(found.slots[0]?.complete, false)
    assert.match(found.slots[0]?.lines.join(' ') ?? '', /malformed/)
    assert.equal(found.summaryStatus, 'unknown')
    assert.doesNotMatch(found.summary, /^None:/)
  })

  test('failed and not-run doctor sources stay unknown and not run names itself', () => {
    const failed = snapshot([
      slot('anvil', {
        doctor: result(null, {
          status: 'failed',
          error: 'doctor exploded',
          argv: ['doctor', '--json'],
        }),
      }),
    ])
    const failedAnswer = answer(failed, 'audit-incomplete')
    assert.equal(failedAnswer.slots[0]?.status, 'unknown')
    assert.match(failedAnswer.slots[0]?.lines.join(' ') ?? '', /doctor exploded/)
    assert.equal(failedAnswer.slots[0]?.provenance.command, 'doctor --json')

    const notRun = snapshot([
      slot('anvil', {
        doctor: result(null, { status: 'not-run', error: null, argv: null, cwd: null }),
      }),
    ])
    const notRunAnswer = answer(notRun, 'audit-incomplete')
    assert.equal(notRunAnswer.slots[0]?.status, 'unknown')
    assert.match(notRunAnswer.slots[0]?.lines.join(' ') ?? '', /did not run/)
    assert.equal(notRunAnswer.slots[0]?.provenance.command, 'source did not run')
  })
})

describe('Office questions: partial plans', () => {
  test('warnings are findings in source order, and an empty warning list is none', () => {
    const snap = snapshot([
      slot('anvil', {
        plan: result(
          { warnings: ['global guidance ignored', 'audit coverage incomplete'], suggestions: [] },
          { argv: ['plan', '--offline', '--json'] },
        ),
      }),
      slot('CountryTracker'),
    ])
    const found = answer(snap, 'plan-partial')
    assert.deepEqual(
      found.slots.map((entry) => entry.status),
      ['finding', 'none'],
    )
    assert.deepEqual(slotAnswer(snap, 'plan-partial', 'anvil').lines, [
      'Plan partial: global guidance ignored',
      'Plan partial: audit coverage incomplete',
    ])
    assert.deepEqual(slotAnswer(snap, 'plan-partial', 'anvil').provenance, {
      command: 'plan --offline --json',
      root: '/canonical/anvil',
    })
    assert.equal(found.summaryStatus, 'finding')
  })

  test('a blank warning entry is malformed data, never a complete none', () => {
    const snap = snapshot([slot('anvil', { plan: result({ warnings: [''], suggestions: [] }) })])
    const found = answer(snap, 'plan-partial')
    assert.equal(found.slots[0]?.status, 'unknown')
    assert.equal(found.slots[0]?.complete, false)
    assert.match(found.slots[0]?.lines.join(' ') ?? '', /malformed/)
    assert.equal(found.summaryStatus, 'unknown')
    assert.doesNotMatch(found.summary, /^None:/)
  })

  test('malformed, failed and not-run plan data is unknown and never "no recommendations"', () => {
    const malformed = snapshot([slot('anvil', { plan: result({ warnings: [] }) })])
    const malformedAnswer = answer(malformed, 'plan-partial')
    assert.equal(malformedAnswer.slots[0]?.status, 'unknown')
    assert.match(malformedAnswer.slots[0]?.lines.join(' ') ?? '', /malformed/)
    assert.doesNotMatch(malformedAnswer.summary, /no recommendations/i)

    const failed = snapshot([
      slot('anvil', {
        plan: result(null, {
          status: 'failed',
          error: 'plan exploded',
          argv: ['plan', '--offline', '--json'],
        }),
      }),
    ])
    const failedAnswer = answer(failed, 'plan-partial')
    assert.equal(failedAnswer.slots[0]?.status, 'unknown')
    assert.match(failedAnswer.slots[0]?.lines.join(' ') ?? '', /plan exploded/)
    assert.equal(failedAnswer.slots[0]?.provenance.command, 'plan --offline --json')

    const notRun = snapshot([
      slot('anvil', { plan: result(null, { status: 'not-run', error: null, argv: null, cwd: null }) }),
    ])
    const notRunAnswer = answer(notRun, 'plan-partial')
    assert.equal(notRunAnswer.slots[0]?.status, 'unknown')
    assert.equal(notRunAnswer.slots[0]?.provenance.command, 'source did not run')
  })
})

describe('Office questions: claims', () => {
  const crew = {
    crew: [
      { key: 'orphan-first', branch: 'feat/a', agentAlive: true, orphaned: true },
      { key: 'clean-second', branch: 'feat/b', agentAlive: false, orphaned: false },
      '<script>not a claim</script>',
      { key: 'unknown-third', branch: 'feat/c', agentAlive: null, orphaned: true },
    ],
  }

  test('orphaned claims are findings in source order, with an unknown remainder', () => {
    const snap = snapshot([slot('anvil', { crewStatus: result(crew, { argv: ['crew', 'status', '--json'] }) })])
    const found = slotAnswer(snap, 'claim-orphaned', 'anvil')
    assert.equal(found.status, 'finding')
    assert.equal(found.complete, false)
    assert.deepEqual(found.lines.slice(0, 2), ['Claim orphan-first (feat/a)', 'Claim unknown-third (feat/c)'])
    assert.match(found.lines[2] ?? '', /Unknown remainder: 1 of 4/)
    assert.deepEqual(found.provenance, { command: 'crew status --json', root: '/canonical/anvil' })
  })

  test('unknown recorded-PID liveness is a finding and is not reinterpreted', () => {
    const snap = snapshot([slot('anvil', { crewStatus: result(crew, { argv: ['crew', 'status', '--json'] }) })])
    const found = slotAnswer(snap, 'claim-liveness-unknown', 'anvil')
    assert.equal(found.status, 'finding')
    assert.equal(found.complete, false)
    assert.deepEqual(found.lines.slice(0, 1), ['Claim unknown-third (feat/c): recorded-PID liveness is unknown.'])
    assert.doesNotMatch(found.lines.join(' '), /completed|finished|active/i)
    assert.match(found.lines[1] ?? '', /Unknown remainder: 1 of 4/)
  })

  test('a clean readable crew list is a complete none', () => {
    const snap = snapshot([
      slot('anvil', {
        crewStatus: result({
          crew: [
            { key: 'a', branch: 'feat/a', agentAlive: true, orphaned: false },
            { key: 'b', branch: 'feat/b', agentAlive: false, orphaned: false },
          ],
        }),
      }),
    ])
    for (const questionId of ['claim-orphaned', 'claim-liveness-unknown'] as const) {
      const found = answer(snap, questionId)
      assert.equal(found.slots[0]?.status, 'none')
      assert.equal(found.slots[0]?.complete, true)
      assert.equal(found.summaryStatus, 'none')
    }
  })

  test('a row that cannot answer the asked question is counted in the unknown remainder', () => {
    const cases: Array<{ label: string; questionId: OfficeQuestionId; row: Record<string, unknown> }> = [
      {
        label: 'missing orphaned',
        questionId: 'claim-orphaned',
        row: { key: 'missing-orphaned', branch: 'feat/a', agentAlive: true },
      },
      {
        label: 'non-boolean orphaned',
        questionId: 'claim-orphaned',
        row: { key: 'string-orphaned', branch: 'feat/b', agentAlive: true, orphaned: 'yes' },
      },
      {
        label: 'missing agentAlive',
        questionId: 'claim-liveness-unknown',
        row: { key: 'missing-alive', branch: 'feat/c', orphaned: false },
      },
      {
        label: 'invalid agentAlive',
        questionId: 'claim-liveness-unknown',
        row: { key: 'string-alive', branch: 'feat/d', agentAlive: 'alive', orphaned: false },
      },
      {
        label: 'empty key',
        questionId: 'claim-orphaned',
        row: { key: '', branch: 'feat/e', agentAlive: true, orphaned: true },
      },
    ]
    for (const { label, questionId, row } of cases) {
      const snap = snapshot([slot('anvil', { crewStatus: result({ crew: [row] }) })])
      const found = slotAnswer(snap, questionId, 'anvil')
      assert.equal(found.status, 'unknown', label)
      assert.equal(found.complete, false, label)
      assert.match(found.lines.join(' '), /Unknown remainder: 1 of 1/, label)
      assert.equal(answer(snap, questionId).summaryStatus, 'unknown', label)
    }
  })

  test('a row only needs the field the asked question reads', () => {
    const snap = snapshot([
      slot('anvil', {
        crewStatus: result({ crew: [{ key: 'orphan-check', branch: 'feat/a', orphaned: false }] }),
      }),
    ])
    const orphaned = slotAnswer(snap, 'claim-orphaned', 'anvil')
    assert.equal(orphaned.status, 'none')
    assert.equal(orphaned.complete, true)
    const liveness = slotAnswer(snap, 'claim-liveness-unknown', 'anvil')
    assert.equal(liveness.status, 'unknown')
    assert.equal(liveness.complete, false)
  })

  test('failed, not-run and malformed crew sources are unknown, never a complete negative', () => {
    const cases: Array<[OfficeSourceResult, RegExp, string]> = [
      [
        result(null, { status: 'failed', error: 'crew exploded', argv: ['crew', 'status', '--json'] }),
        /crew exploded/,
        'crew status --json',
      ],
      [result(null, { status: 'not-run', error: null, argv: null, cwd: null }), /did not run/, 'source did not run'],
      [result({ claims: [] }, { argv: ['crew', 'status', '--json'] }), /no readable claim list/, 'crew status --json'],
    ]
    for (const questionId of ['claim-orphaned', 'claim-liveness-unknown'] as const) {
      for (const [crewStatus, reason, command] of cases) {
        const found = slotAnswer(snapshot([slot('anvil', { crewStatus })]), questionId, 'anvil')
        assert.equal(found.status, 'unknown')
        assert.equal(found.complete, false)
        assert.match(found.lines.join(' '), reason)
        assert.equal(found.provenance.command, command)
      }
    }
  })
})

describe('Office questions: unknown slots and aggregates', () => {
  test('not-configured, unavailable and identity-mismatch slots are unknown for every question', () => {
    const statuses = ['not-configured', 'unavailable', 'identity-mismatch'] as const
    for (const status of statuses) {
      const bad = slot('anvil', {
        status,
        reason: `${status} because the pinned root changed`,
        doctor: result(null, { status: 'not-run', error: null, argv: null, cwd: null }),
        plan: result(null, { status: 'not-run', error: null, argv: null, cwd: null }),
        crewStatus: result(null, { status: 'not-run', error: null, argv: null, cwd: null }),
      })
      const snap = snapshot([bad])
      for (const question of OFFICE_QUESTIONS) {
        const found = slotAnswer(snap, question.id, 'anvil')
        assert.equal(found.status, 'unknown', `${status} ${question.id}`)
        assert.match(found.lines.join(' '), /pinned root changed/)
        assert.deepEqual(found.provenance, { command: 'source did not run', root: 'no validated root' })
      }
    }
  })

  test('an unsupported question id returns an unknown answer naming it instead of falling through to Q1', () => {
    const snap = snapshot([slot('anvil')])
    const found = answerOfficeQuestion(snap, 'not-a-question')
    assert.equal(found.questionId, 'not-a-question')
    assert.equal(found.summaryStatus, 'unknown')
    assert.equal(found.slots.length, 0)
    assert.match(found.question, /not-a-question/)
    assert.match(found.summary, /not-a-question/)
  })

  test('an unexpected slot status is labelled unknown, and a blank reason is not dropped', () => {
    const unexpected = slot('anvil', {
      status: 'mystery' as OfficeSnapshotSlot['status'],
      reason: '   ',
    })
    const found = slotAnswer(snapshot([unexpected]), 'audit-incomplete', 'anvil')
    assert.equal(found.status, 'unknown')
    assert.match(found.lines.join(' '), /^Slot status unknown: No reason was reported\.$/)

    const blank = slot('anvil', {
      status: 'identity-mismatch',
      reason: '',
    })
    const blankFound = slotAnswer(snapshot([blank]), 'audit-incomplete', 'anvil')
    assert.match(blankFound.lines.join(' '), /^Identity mismatch: No reason was reported\.$/)

    const notConfigured = slot('anvil', { status: 'not-configured', reason: ' ' })
    const notConfiguredFound = slotAnswer(snapshot([notConfigured]), 'audit-incomplete', 'anvil')
    assert.match(notConfiguredFound.lines.join(' '), /^Not configured: No reason was reported\.$/)
  })

  test('the overall none summary says every scoped source is complete', () => {
    const snap = snapshot([slot('anvil'), slot('CountryTracker'), slot('cannon-clash')])
    for (const question of OFFICE_QUESTIONS) {
      const found = answer(snap, question.id)
      assert.equal(found.summaryStatus, 'none', question.id)
      assert.match(found.summary, /every relevant source of every scoped slot is complete/)
    }
  })

  test('one incomplete source makes the summary unknown even when another slot has no finding', () => {
    const snap = snapshot([
      slot('anvil'),
      slot('CountryTracker', {
        crewStatus: result(null, { status: 'not-run', error: null, argv: null, cwd: null }),
      }),
    ])
    const found = answer(snap, 'claim-orphaned')
    assert.equal(found.summaryStatus, 'unknown')
    assert.match(found.summary, /Some data is unknown/)
    assert.doesNotMatch(found.summary, /^None:/)
  })

  test('scope filters to one configured slot and keeps snapshot order', () => {
    const snap = snapshot([slot('CountryTracker'), slot('anvil'), slot('cannon-clash')])
    const all = answer(snap, 'audit-incomplete', 'all')
    assert.deepEqual(
      all.slots.map((entry) => entry.slot),
      ['CountryTracker', 'anvil', 'cannon-clash'],
    )
    const scoped = answer(snap, 'audit-incomplete', 'CountryTracker')
    assert.equal(scoped.scope, 'CountryTracker')
    assert.deepEqual(
      scoped.slots.map((entry) => entry.slot),
      ['CountryTracker'],
    )
  })

  test('every per-slot answer names a command and a root, including a failed source', () => {
    const snap = snapshot([
      slot('anvil', {
        doctor: result(null, { status: 'failed', error: 'doctor exploded', argv: ['doctor', '--json'] }),
      }),
    ])
    const found = answer(snap, 'audit-incomplete')
    for (const entry of found.slots) {
      assert.ok(entry.provenance.command.trim() !== '')
      assert.ok(entry.provenance.root.trim() !== '')
    }
    assert.deepEqual(found.slots[0]?.provenance, { command: 'doctor --json', root: '/canonical/anvil' })
  })

  test('the same question and snapshot always return the same answer and never mutate the snapshot', () => {
    const snap = snapshot([
      slot('anvil', {
        doctor: result({ grade: 'C', degraded: ['one'] }),
        plan: result({ warnings: ['two'], suggestions: [] }),
        crewStatus: result({ crew: [{ key: 'three', agentAlive: null, orphaned: true }] }),
      }),
    ])
    const before = structuredClone(snap)
    for (const question of OFFICE_QUESTIONS) {
      const first = answer(snap, question.id)
      const second = answer(snap, question.id)
      assert.deepEqual(first, second, question.id)
    }
    assert.deepEqual(snap, before)
  })
})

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

  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())].filter(Boolean).join('\n')
  }
}

class OfficeDomImage {
  onerror: (() => void) | null = null
  onload: (() => void) | null = null
  source = ''

  get src(): string {
    return this.source
  }

  set src(value: string) {
    this.source = value
    this.onload?.()
  }

  decode(): Promise<void> {
    return Promise.resolve()
  }
}

function collect(element: OfficeDomElement): OfficeDomElement[] {
  return [element, ...element.children.flatMap(collect)]
}

function fire(element: OfficeDomElement, type: string): void {
  for (const listener of element.listeners[type] ?? []) listener()
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  assert.fail(message)
}

interface Harness {
  registry: Map<string, OfficeDomElement>
  fetchCalls: Array<{ input: string; init?: { method?: string } | undefined }>
  xhrCalls: { count: number }
  beaconCalls: { count: number }
  consoleCalls: string[]
  setSnapshot(next: OfficeSnapshot): void
  failRefresh(value: boolean): void
}

function createHarness(initial: OfficeSnapshot): Harness {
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
    'office-question',
    'office-question-scope',
    'office-question-ask',
    'office-question-clear',
    'office-question-result',
  ]) {
    const element = create(
      id === 'office-refresh' || id === 'office-question-ask' || id === 'office-question-clear'
        ? 'button'
        : id === 'office-question' || id === 'office-question-scope'
          ? 'select'
          : 'div',
    )
    element.id = id
  }

  let current = initial
  let refreshFails = false
  const fetchCalls: Array<{ input: string; init?: { method?: string } | undefined }> = []
  const xhrCalls = { count: 0 }
  const beaconCalls = { count: 0 }
  const consoleCalls: string[] = []
  const consoleStub = {
    log: (...args: unknown[]): void => {
      consoleCalls.push(`log: ${args.map(String).join(' ')}`)
    },
    info: (...args: unknown[]): void => {
      consoleCalls.push(`info: ${args.map(String).join(' ')}`)
    },
    warn: (...args: unknown[]): void => {
      consoleCalls.push(`warn: ${args.map(String).join(' ')}`)
    },
    error: (...args: unknown[]): void => {
      consoleCalls.push(`error: ${args.map(String).join(' ')}`)
    },
    debug: (...args: unknown[]): void => {
      consoleCalls.push(`debug: ${args.map(String).join(' ')}`)
    },
  }
  class FakeXmlHttpRequest {
    open(): void {
      xhrCalls.count += 1
    }

    send(): void {
      xhrCalls.count += 1
    }
  }
  const fetchStub = async (
    input: string,
    init?: { method?: string },
  ): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> => {
    fetchCalls.push({ input, init })
    if (input === '/assets/office.png') return { ok: true, status: 200, json: async () => null }
    if (input.startsWith('/api/snapshot')) {
      if (refreshFails && input.includes('refresh=1')) return { ok: false, status: 500, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => current }
    }
    return { ok: false, status: 404, json: async () => null }
  }

  const context = createContext({
    console: consoleStub,
    document,
    Image: OfficeDomImage,
    fetch: fetchStub,
    XMLHttpRequest: FakeXmlHttpRequest,
    navigator: {
      userAgent: '',
      platform: '',
      sendBeacon(): boolean {
        beaconCalls.count += 1
        return true
      },
    },
  })
  runInContext(OFFICE_CLIENT_SCRIPT, context)

  return {
    registry,
    fetchCalls,
    xhrCalls,
    beaconCalls,
    consoleCalls,
    setSnapshot(next: OfficeSnapshot): void {
      current = next
    },
    failRefresh(value: boolean): void {
      refreshFails = value
    },
  }
}

function panelElement(harness: Harness, id: string): OfficeDomElement {
  const found = harness.registry.get(id)
  assert.ok(found, `${id} must exist`)
  return found
}

function ask(harness: Harness, questionId: OfficeQuestionId, scope = 'all'): void {
  panelElement(harness, 'office-question').value = questionId
  panelElement(harness, 'office-question-scope').value = scope
  fire(panelElement(harness, 'office-question-ask'), 'click')
}

const HOSTILE = {
  doctorReason: '<img src=x onerror=alert(1)> could not read AGENTS.md',
  planWarning: '<script>alert("plan")</script> and \u202Ereversed',
  claimKey: '<b>claim</b>\u0007key',
  branch: '<svg onload=alert(2)>',
  root: '/canonical/<style>evil</style>\u202Eroot',
}

function hostileSnapshot(): OfficeSnapshot {
  return {
    schemaVersion: 1,
    snapshotAt: AT,
    slots: [
      slot('anvil', {
        canonicalRoot: HOSTILE.root,
        doctor: result({ grade: 'B', degraded: [HOSTILE.doctorReason] }),
        plan: result({ warnings: [HOSTILE.planWarning], suggestions: [] }),
        crewStatus: result({
          crew: [
            { key: HOSTILE.claimKey, branch: HOSTILE.branch, agentAlive: null, orphaned: true },
            { key: 'clean', branch: 'feat/clean', agentAlive: false, orphaned: false },
          ],
        }),
      }),
      slot('CountryTracker'),
      slot('cannon-clash'),
    ],
    themeId: null,
    notices: [],
  }
}

describe('Office questions: browser client', () => {
  test('asking and clearing make no request and leave the snapshot object unchanged', async () => {
    const snap = snapshot([
      slot('anvil', {
        crewStatus: result({ crew: [{ key: 'orphan', branch: 'feat/a', agentAlive: null, orphaned: true }] }),
      }),
    ])
    const harness = createHarness(snap)
    await waitFor(
      () => panelElement(harness, 'office-list-body').children.length > 0,
      'the initial snapshot did not render',
    )
    const afterLoad = harness.fetchCalls.length
    assert.ok(afterLoad > 0, 'the initial load must issue its normal requests')
    assert.equal(harness.xhrCalls.count, 0, 'the initial load must not use XHR')
    assert.equal(harness.beaconCalls.count, 0, 'the initial load must not use sendBeacon')
    harness.consoleCalls.length = 0
    const before = JSON.stringify(snap)

    ask(harness, 'claim-orphaned')
    const output = panelElement(harness, 'office-question-result')
    assert.match(output.text(), /Claim orphan/)
    assert.equal(harness.fetchCalls.length, afterLoad, 'asking must not fetch')
    assert.equal(harness.xhrCalls.count, 0, 'asking must not use XHR')
    assert.equal(harness.beaconCalls.count, 0, 'asking must not use sendBeacon')
    assert.deepEqual(harness.consoleCalls, [], 'asking must not log')

    fire(panelElement(harness, 'office-question-clear'), 'click')
    assert.equal(output.children.length, 0, 'clear must remove the displayed answer')
    assert.equal(harness.fetchCalls.length, afterLoad, 'clearing must not fetch')
    assert.equal(harness.xhrCalls.count, 0, 'clearing must not use XHR')
    assert.equal(harness.beaconCalls.count, 0, 'clearing must not use sendBeacon')
    assert.deepEqual(harness.consoleCalls, [], 'clearing must not log')
    assert.equal(JSON.stringify(snap), before, 'asking and clearing must not mutate the snapshot')
  })

  test('an unknown select value is answered as unsupported instead of being coerced to Q1', async () => {
    const harness = createHarness(snapshot([slot('anvil')]))
    await waitFor(
      () => panelElement(harness, 'office-list-body').children.length > 0,
      'the initial snapshot did not render',
    )
    const afterLoad = harness.fetchCalls.length
    harness.consoleCalls.length = 0
    panelElement(harness, 'office-question').value = 'not-a-question'
    fire(panelElement(harness, 'office-question-ask'), 'click')
    const output = panelElement(harness, 'office-question-result')
    const text = output.text()
    assert.match(text, /Unsupported question id: not-a-question/)
    assert.match(text, /is not supported/)
    assert.doesNotMatch(text, /Which slots have an incomplete doctor audit\?/)
    assert.equal(harness.fetchCalls.length, afterLoad, 'an unsupported question must not fetch')
    assert.deepEqual(harness.consoleCalls, [], 'an unsupported question must not log')
  })

  test('a complete empty audit renders the status word once for one slot and for all slots', async () => {
    const snap = snapshot([slot('anvil'), slot('CountryTracker'), slot('cannon-clash')])
    const harness = createHarness(snap)
    await waitFor(
      () => panelElement(harness, 'office-list-body').children.length > 0,
      'the initial snapshot did not render',
    )

    for (const scope of ['CountryTracker', 'all']) {
      ask(harness, 'audit-incomplete', scope)
      const text = panelElement(harness, 'office-question-result').text()
      assert.match(text, /None: every relevant source of every scoped slot is complete and no match was found\./)
      assert.doesNotMatch(text, /None: None/)
    }
  })

  test('a successful refresh clears the old answer, while a failed refresh keeps it', async () => {
    const snap = snapshot([slot('anvil', { doctor: result({ grade: 'B', degraded: ['first snapshot'] }) })])
    const harness = createHarness(snap)
    await waitFor(
      () => panelElement(harness, 'office-list-body').children.length > 0,
      'the initial snapshot did not render',
    )
    ask(harness, 'audit-incomplete')
    const output = panelElement(harness, 'office-question-result')
    assert.match(output.text(), /first snapshot/)

    harness.setSnapshot(snapshot([slot('anvil', { doctor: result({ grade: 'A', degraded: ['second snapshot'] }) })]))
    fire(panelElement(harness, 'office-refresh'), 'click')
    await waitFor(() => output.children.length === 0, 'a successful refresh must clear the old answer')

    ask(harness, 'audit-incomplete')
    assert.match(output.text(), /second snapshot/)

    harness.failRefresh(true)
    fire(panelElement(harness, 'office-refresh'), 'click')
    await waitFor(
      () => panelElement(harness, 'office-refresh-error').hidden === false,
      'the refresh failure must be reported',
    )
    assert.match(output.text(), /second snapshot/, 'a failed refresh keeps the last good answer')
  })

  test('hostile reasons, warnings, claim keys, branches and roots stay inert text', async () => {
    const snap = hostileSnapshot()
    const harness = createHarness(snap)
    await waitFor(
      () => panelElement(harness, 'office-list-body').children.length > 0,
      'the initial snapshot did not render',
    )
    const result = panelElement(harness, 'office-question-result')
    const allowedTags = new Set(['h3', 'h4', 'p', 'section', 'ul', 'li'])

    const questionPayloads: Record<OfficeQuestionId, RegExp[]> = {
      'audit-incomplete': [/<img src=x onerror=alert\(1\)>/],
      'plan-partial': [/<script>alert\("plan"\)<\/script>/],
      'claim-orphaned': [/<b>claim<\/b>/, /<svg onload=alert\(2\)>/],
      'claim-liveness-unknown': [/<b>claim<\/b>/, /<svg onload=alert\(2\)>/],
    }

    for (const question of OFFICE_QUESTIONS) {
      ask(harness, question.id)
      const text = result.text()
      const tags = collect(result)
        .filter((element) => element !== result)
        .map((element) => element.tag)
      assert.deepEqual(
        tags.filter((tag) => !allowedTags.has(tag)),
        [],
        `${question.id} must not create elements from source text`,
      )
      for (const payload of questionPayloads[question.id]) assert.match(text, payload)
      assert.match(text, /<style>evil<\/style>/)
      assert.ok(text.includes('\u202E'), 'the bidi character must remain inert text')
    }
  })
})

describe('Office questions: static boundaries', () => {
  test('the panel is semantic, before the scene and list, and has no free text or copy wording', () => {
    const panelStart = OFFICE_HTML.indexOf('<section id="office-questions"')
    const handoffStart = OFFICE_HTML.indexOf('<section id="office-handoff"')
    const sceneStart = OFFICE_HTML.indexOf('<section id="office-scene"')
    const listStart = OFFICE_HTML.indexOf('<section id="office-list"')
    const mainStart = OFFICE_HTML.indexOf('<main>')
    assert.ok(panelStart > mainStart, 'the panel must be inside main')
    assert.ok(panelStart < handoffStart, 'the questions panel must come before the hand-off')
    assert.ok(handoffStart < sceneStart, 'both panels must come before the scene')
    assert.ok(panelStart < listStart, 'the panel must come before the rooms list')

    const panel = OFFICE_HTML.slice(panelStart, handoffStart)
    assert.equal((panel.match(/<select\b/g) ?? []).length, 2)
    assert.equal((panel.match(/<button\b/g) ?? []).length, 2)
    assert.doesNotMatch(panel, /<input\b|<textarea\b|contenteditable/i)
    assert.match(panel, /id="office-question"/)
    assert.match(panel, /id="office-question-scope"/)
    assert.match(panel, /id="office-question-ask"[^>]*>Ask</)
    assert.match(panel, /id="office-question-clear"[^>]*>Clear</)
    assert.match(panel, /role="status"/)
    assert.match(panel, /aria-live="polite"/)
    assert.match(panel, /<label for="office-question">Question<\/label>/)
    assert.match(panel, /<label for="office-question-scope">Scope<\/label>/)
    assert.match(panel, /<option value="all">All slots<\/option>/)
    for (const question of OFFICE_QUESTIONS) {
      assert.ok(panel.includes(`<option value="${question.id}">${question.text}</option>`), question.id)
    }
    // The slot options are filled from the snapshot at runtime (ADR-0034), so the served
    // HTML must not contain a fixed slot list at all.
    for (const name of OFFICE_SLOT_NAMES) {
      assert.ok(!panel.includes(`<option value="${name}">`), `${name} must not be baked into the page`)
    }
    assert.match(
      panel,
      /Answers come from the snapshot already shown\. Asking does not refresh, run a command or call a model\./,
    )
    assert.match(
      panel,
      /Anvil's launcher target is OpenCode v2\.3\.0\. This page never launches OpenCode: when dispatch is enabled, only a typed approval in the terminal that started the Office can\./,
    )
    assert.doesNotMatch(panel, /clipboard|\bcopy\b|\bprompt\b/i)
    assert.doesNotMatch(panel, /submitted|\bsent\b|\blaunched\b/i)
  })

  test('the served client never inserts markup, writes to the document or scripts a copy', () => {
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /execCommand/)
    assert.match(OFFICE_CLIENT_SCRIPT, /navigator\.clipboard/)
    assert.match(OFFICE_CLIENT_SCRIPT, /answerOfficeQuestion/)
  })

  test('the dashboard source has no child_process or spawn import', () => {
    const directory = new URL('../src/', import.meta.url)
    for (const entry of readdirSync(directory, { recursive: true })) {
      const name = String(entry)
      if (!name.endsWith('.ts')) continue
      const source = readFileSync(new URL(name, directory), 'utf8')
      assert.doesNotMatch(source, /child_process/, name)
      assert.doesNotMatch(source, /\bimport\b[^\n]*\bspawn\b/, name)
    }
  })

  test('the Office CSP is pinned and POST is a closed dispatch exception', () => {
    assert.equal(
      OFFICE_CSP,
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    )
    const source = readFileSync(new URL('../src/office-server.ts', import.meta.url), 'utf8')
    // Reads stay GET/HEAD only.
    assert.match(source, /req\.method !== 'GET' && req\.method !== 'HEAD'/)
    assert.match(source, /res\.setHeader\('allow', 'GET, HEAD'\)/)
    // The one exception ADR-0033 records: POST exists only on the three dispatch routes,
    // only when dispatch is wired in, and the route set is the whole list.
    const routes = /const DISPATCH_ROUTES = new Set\(\[([^\]]*)\]\)/.exec(source)
    assert.ok(routes !== null, 'the dispatch routes must be one named set')
    assert.deepEqual(
      [...(routes[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]),
      ['/api/dispatch/preview', '/api/dispatch/accept', '/api/dispatch/order'],
    )
    assert.match(source, /if \(req\.method === 'POST'\) \{/)
    assert.match(source, /options\.dispatch === undefined \|\| !DISPATCH_ROUTES\.has\(url\.pathname\)/)
    // No other method is accepted anywhere.
    assert.doesNotMatch(source, /method\s*===\s*'(PUT|PATCH|DELETE)'/)
  })
})
