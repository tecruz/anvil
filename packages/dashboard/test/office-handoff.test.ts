/**
 * Phase B: manual, copy-only hand-off from the Office to OpenCode.
 *
 * The pure selection, ownership, prompt and shell forms are tested directly. The same
 * serialized browser client is run in a tiny fake DOM to prove that preview, copy, fallback
 * and cancel make no request, that untrusted text stays inert, and that the clipboard is the
 * only side effect. No browser, HTTP server or DOM library is needed.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import {
  DASHBOARD_ACTIONS,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_CSP,
  OFFICE_CSS,
  OFFICE_HTML,
  type OFFICE_SLOT_NAMES,
  type OfficeHandoffTarget,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
  type OfficeSourceResult,
  type OfficeSourceStatus,
  officeHandoffClaims,
  officeHandoffDecision,
  officeHandoffPreview,
  officeHandoffPrompt,
  officeOpenCommands,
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

interface CrewRowOverrides {
  [key: string]: unknown
}

function crewRow(overrides: CrewRowOverrides = {}): Record<string, unknown> {
  return {
    key: 'local-1',
    branch: 'feat/local-1',
    worktree: '/repos/anvil/.anvil/worktrees/local-1',
    present: true,
    worktreeMembership: 'verified',
    worktreeMembershipReason: null,
    agentAlive: false,
    ticketRef: { provider: 'local', id: '1', key: 'local-1' },
    ...overrides,
  }
}

function slot(
  name: (typeof OFFICE_SLOT_NAMES)[number],
  options: {
    status?: OfficeSnapshotSlot['status']
    reason?: string | null
    canonicalRoot?: string | null
    configuredRoot?: string | null
    crew?: Array<Record<string, unknown>>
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
    identity: { owner: 'tecruz', repo: name, source: 'configured' },
    sources: {
      doctor: result({ grade: 'A', degraded: [] }, { argv: ['doctor', '--json'] }),
      plan: result({ warnings: [], suggestions: [] }, { argv: ['plan', '--offline', '--json'] }),
      crewStatus: options.crewStatus ?? result({ crew: options.crew ?? [] }, { argv: ['crew', 'status', '--json'] }),
    },
  }
}

function snapshot(slots: OfficeSnapshotSlot[]): OfficeSnapshot {
  return { schemaVersion: 1, snapshotAt: AT, slots, themeId: null, notices: [] }
}

function eligibleSnapshot(row: Record<string, unknown> = crewRow()): OfficeSnapshot {
  return snapshot([slot('anvil', { crew: [row] })])
}

const TARGET: OfficeHandoffTarget = {
  slot: 'anvil',
  owner: 'tecruz',
  repo: 'anvil',
  canonicalRoot: '/repos/anvil',
  ticket: { provider: 'local', id: '1', key: 'local-1' },
  claimKey: 'local-1',
  branch: 'feat/local-1',
  worktree: '/repos/anvil/.anvil/worktrees/local-1',
  liveness: 'not-running',
  snapshotAt: AT,
}

describe('Office hand-off: ownership and eligibility', () => {
  test('a GitHub or local ticket from the slot registry is eligible', () => {
    const github = officeHandoffDecision(
      eligibleSnapshot(
        crewRow({
          ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'tecruz/anvil' },
        }),
      ),
      'anvil',
      'local-1',
    )
    assert.equal(github.eligible, true)
    assert.equal(github.reason, null)
    assert.deepEqual(github.target?.ticket, {
      provider: 'github',
      id: '42',
      key: 'gh-42',
      repository: 'tecruz/anvil',
    })
    assert.deepEqual({ owner: github.target?.owner, repo: github.target?.repo }, { owner: 'tecruz', repo: 'anvil' })

    const local = officeHandoffDecision(eligibleSnapshot(), 'anvil', 'local-1')
    assert.equal(local.eligible, true)
    assert.deepEqual(local.target?.ticket, { provider: 'local', id: '1', key: 'local-1' })
  })

  test('a GitHub repository matching the slot identity is accepted case-insensitively', () => {
    for (const repository of ['tecruz/anvil', 'Tecruz/Anvil', 'TECRUZ/ANVIL']) {
      const decision = officeHandoffDecision(
        eligibleSnapshot(crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository } })),
        'anvil',
        'local-1',
      )
      assert.equal(decision.eligible, true, repository)
      assert.equal(decision.target?.ticket.repository, repository)
    }
  })

  test('a GitHub claim from a foreign repository is refused', () => {
    const decision = officeHandoffDecision(
      eligibleSnapshot(
        crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'other/repo' } }),
      ),
      'anvil',
      'local-1',
    )
    assert.equal(decision.eligible, false)
    assert.equal(decision.target, null)
    assert.equal(decision.reason, 'The issue belongs to another repository (other/repo), so the hand-off is disabled.')
  })

  test('a null GitHub repository is accepted as the slot own bare-number issue', () => {
    const decision = officeHandoffDecision(
      eligibleSnapshot(crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: null } })),
      'anvil',
      'local-1',
    )
    assert.equal(decision.eligible, true)
    assert.equal(decision.target?.ticket.repository, null)
  })

  test('malformed GitHub repository fields are refused', () => {
    for (const repository of [42, true, { owner: 'tecruz' }, ['tecruz', 'anvil'], '   ', 'x'.repeat(201)]) {
      const decision = officeHandoffDecision(
        eligibleSnapshot(crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository } })),
        'anvil',
        'local-1',
      )
      assert.equal(decision.eligible, false, String(repository))
      assert.equal(decision.target, null)
      assert.match(decision.reason ?? '', /no readable issue reference|malformed/)
    }
  })

  test('a GitHub reference without a repository field is refused as malformed', () => {
    const decision = officeHandoffDecision(
      eligibleSnapshot(crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-42' } })),
      'anvil',
      'local-1',
    )
    assert.equal(decision.eligible, false)
    assert.match(decision.reason ?? '', /malformed/)
  })

  test('the registered claim list comes from the slot crew rows and keeps their order', () => {
    const options = officeHandoffClaims(eligibleSnapshot(crewRow({ key: 'first', branch: 'feat/first' })), 'anvil')
    assert.deepEqual(options, [{ key: 'first', label: 'first (feat/first)' }])
    assert.deepEqual(officeHandoffClaims(eligibleSnapshot(), 'CountryTracker'), [])
  })

  const refusals: Array<{
    name: string
    snap: OfficeSnapshot
    key?: string
    reason: RegExp
  }> = [
    {
      name: 'slot not validated',
      snap: snapshot([slot('anvil', { status: 'not-configured', crew: [crewRow()] })]),
      reason: /not validated \(Not configured\)/,
    },
    {
      name: 'no validated root',
      snap: snapshot([slot('anvil', { canonicalRoot: null, crew: [crewRow()] })]),
      reason: /no validated repository root/,
    },
    {
      name: 'crew source failed',
      snap: snapshot([slot('anvil', { crewStatus: result(null, { status: 'failed', error: 'crew exploded' }) })]),
      reason: /crew exploded/,
    },
    {
      name: 'crew source did not run',
      snap: snapshot([
        slot('anvil', { crewStatus: result(null, { status: 'not-run', error: null, argv: null, cwd: null }) }),
      ]),
      reason: /crew status source did not run/,
    },
    {
      name: 'malformed crew payload',
      snap: snapshot([slot('anvil', { crewStatus: result({ claims: [] }) })]),
      reason: /no readable claim list/,
    },
    {
      name: 'claim missing from the registry',
      snap: eligibleSnapshot(),
      key: 'missing',
      reason: /not registered/,
    },
    {
      name: 'claim row missing branch',
      snap: eligibleSnapshot(crewRow({ branch: '' })),
      reason: /missing a readable key, branch or worktree/,
    },
    {
      name: 'claim not present',
      snap: eligibleSnapshot(crewRow({ present: false })),
      reason: /not present/,
    },
    {
      name: 'worktree membership unavailable',
      snap: eligibleSnapshot(
        crewRow({ worktreeMembership: 'unavailable', worktreeMembershipReason: 'claim branch is not checked out' }),
      ),
      reason: /membership is unavailable.*claim branch is not checked out/,
    },
    {
      name: 'issue reference missing',
      snap: eligibleSnapshot(crewRow({ ticketRef: null })),
      reason: /no readable issue reference/,
    },
    {
      name: 'issue reference over the bound',
      snap: eligibleSnapshot(crewRow({ ticketRef: { provider: 'local', id: '1', key: 'k'.repeat(201) } })),
      reason: /no readable issue reference/,
    },
    {
      name: 'unsupported provider',
      snap: eligibleSnapshot(crewRow({ ticketRef: { provider: 'jira', id: '1', key: 'PROJ-1' } })),
      reason: /provider "jira" is not supported/,
    },
    {
      name: 'GitHub id is not numeric',
      snap: eligibleSnapshot(crewRow({ ticketRef: { provider: 'github', id: 'abc', key: 'gh-abc' } })),
      reason: /GitHub issue id is not numeric/,
    },
    {
      name: 'GitHub key does not match its id',
      snap: eligibleSnapshot(crewRow({ ticketRef: { provider: 'github', id: '42', key: 'gh-43' } })),
      reason: /GitHub issue key does not match its id/,
    },
    {
      name: 'slot is not one of the three fixed slots',
      snap: snapshot([]),
      reason: /not in this Office snapshot/,
    },
    {
      name: 'the slot crew list is readable and empty',
      snap: snapshot([slot('anvil', { crew: [] })]),
      key: 'local-1',
      reason: /This slot has no registered claims\./,
    },
    {
      name: 'the selected claim branch injects a newline',
      snap: eligibleSnapshot(crewRow({ branch: 'feat/safe\nInjected: line' })),
      reason: /missing a readable key, branch or worktree/,
    },
    {
      name: 'the selected claim worktree injects a newline',
      snap: eligibleSnapshot(crewRow({ worktree: '/repos/anvil/worktree\nInjected: line' })),
      reason: /missing a readable key, branch or worktree/,
    },
    {
      name: 'the selected claim branch exceeds its bound',
      snap: eligibleSnapshot(crewRow({ branch: `feat/${'x'.repeat(201)}` })),
      reason: /missing a readable key, branch or worktree/,
    },
    {
      name: 'the selected claim worktree exceeds its path bound',
      snap: eligibleSnapshot(crewRow({ worktree: `/repos/${'x'.repeat(4096)}` })),
      reason: /missing a readable key, branch or worktree/,
    },
    {
      name: 'no claim selected',
      snap: eligibleSnapshot(),
      key: '   ',
      reason: /Choose a registered claim/,
    },
  ]

  for (const entry of refusals) {
    test(`refuses when ${entry.name}`, () => {
      const decision = officeHandoffDecision(entry.snap, 'anvil', entry.key ?? 'local-1')
      assert.equal(decision.eligible, false)
      assert.equal(decision.target, null)
      assert.match(decision.reason ?? '', entry.reason)
    })
  }

  test('liveness and snapshot time are shown but never refuse an otherwise valid hand-off', () => {
    for (const agentAlive of [true, false, null]) {
      const decision = officeHandoffDecision(eligibleSnapshot(crewRow({ agentAlive })), 'anvil', 'local-1')
      assert.equal(decision.eligible, true)
      const preview = officeHandoffPreview(decision.target as OfficeHandoffTarget)
      assert.match(preview.lines.join('\n'), /Agent liveness:/)
      assert.match(preview.lines.join('\n'), new RegExp(`Snapshot time: ${AT.replace('.', '\\.')}`))
    }
  })
})

describe('Office hand-off: prompt and manual commands', () => {
  test('the exact prompt uses ids and paths only', () => {
    const expected = [
      'Continue work in the existing Anvil claim.',
      '',
      'Repository: tecruz/anvil',
      'Repository root: /repos/anvil',
      'Issue: local:local-1 (id 1)',
      'Claim: local-1',
      'Branch: feat/local-1',
      'Worktree: /repos/anvil/.anvil/worktrees/local-1',
      '',
      'Start here:',
      '1. Read .anvil/ticket.md for the task, acceptance criteria, and repository verify commands.',
      '2. Read the repository AGENTS.md if there is one; it still applies.',
      '',
      'When finished:',
      '- Run the verify commands from .anvil/ticket.md.',
      '- Commit your work.',
      '- Do not push, open a pull request, or release the worktree; a human runs anvil ship.',
      '- If blocked, say so rather than guessing.',
    ].join('\n')
    const prompt = officeHandoffPrompt(TARGET)
    assert.equal(prompt, expected)
    assert.match(prompt, /\.anvil\/ticket\.md/)
    assert.doesNotMatch(prompt, /\.anvil\/agent-prompt\.md/)
    assert.doesNotMatch(prompt, /opencode run/)
    assert.doesNotMatch(prompt, /--dir|--worktree|--auto/)
    assert.doesNotMatch(prompt, /opencode|Set-Location|cd \/d/)
    assert.doesNotMatch(prompt, /https?:\/\//)
    assert.doesNotMatch(prompt, /issue title|issue body|secret title|secret body/)
  })

  test('the preview names the repository, root, issue, claim, branch, worktree, snapshot and liveness', () => {
    const preview = officeHandoffPreview(TARGET)
    const lines = preview.lines.join('\n')
    assert.match(lines, /Repository: anvil \(tecruz\/anvil\)/)
    assert.match(lines, /Repository root \(validated at snapshot time\): \/repos\/anvil/)
    assert.match(lines, /Issue: local:local-1 \(id 1\)/)
    assert.match(lines, /Claim: local-1/)
    assert.match(lines, /Branch: feat\/local-1/)
    assert.match(lines, /Worktree: \/repos\/anvil\/\.anvil\/worktrees\/local-1/)
    assert.match(lines, /Snapshot time: 2026-12-04T10:00:00\.000Z/)
    assert.match(lines, /Agent liveness: not running/)
    assert.equal(preview.prompt, officeHandoffPrompt(TARGET))
    assert.equal(preview.openCommands.length, 3)
  })

  test('the three shell forms reuse the tested quoting helpers and add no launch flags', () => {
    const entries = officeOpenCommands('/repo/worktree')
    const byShell = new Map(entries.map((entry) => [entry.shell, entry]))
    assert.equal(byShell.get('POSIX shell')?.command, "cd '/repo/worktree' && opencode")
    assert.equal(byShell.get('PowerShell')?.command, "Set-Location -LiteralPath '/repo/worktree'; opencode")
    assert.equal(byShell.get('cmd.exe')?.command, 'cd /d "/repo/worktree" && opencode')
    for (const entry of entries) {
      assert.doesNotMatch(entry.command ?? '', /--dir|--worktree|--auto/)
      assert.doesNotMatch(entry.command ?? '', /\{\{|\}\}/)
    }
  })

  test('POSIX and PowerShell quoting round-trip an embedded apostrophe', () => {
    const entries = officeOpenCommands("/tmp/o'brien")
    const byShell = new Map(entries.map((entry) => [entry.shell, entry]))
    assert.equal(byShell.get('POSIX shell')?.command, "cd '/tmp/o'\\''brien' && opencode")
    assert.equal(byShell.get('PowerShell')?.command, "Set-Location -LiteralPath '/tmp/o''brien'; opencode")
  })

  test('cmd.exe is refused for %, !, a double quote or a control character', () => {
    for (const value of ['/repo/100%', '/repo/bang!', '/repo/quote"', '/repo/control\u0001']) {
      const entries = officeOpenCommands(value)
      const cmd = entries.find((entry) => entry.shell === 'cmd.exe')
      assert.ok(cmd, value)
      assert.equal(cmd.command, null, value)
      assert.match(cmd.notice ?? '', /navigate to the worktree manually/, value)
    }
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
  focused = false
  selectionCount = 0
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

  focus(): void {
    this.focused = true
  }

  select(): void {
    this.selectionCount += 1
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
  clipboardCalls: string[]
  setSnapshot(next: OfficeSnapshot): void
  failRefresh(value: boolean): void
}

type ClipboardMode = 'success' | 'reject' | 'missing'

function createHarness(initial: OfficeSnapshot, clipboardMode: ClipboardMode = 'success'): Harness {
  const registry = new Map<string, OfficeDomElement>()
  const register = (id: string, element: OfficeDomElement): void => {
    registry.set(id, element)
  }
  const create = (tag: string): OfficeDomElement => new OfficeDomElement(tag, register)
  const document = {
    createElement: create,
    getElementById: (id: string): OfficeDomElement | null => registry.get(id) ?? null,
  }

  const buttons = new Set([
    'office-refresh',
    'office-question-ask',
    'office-question-clear',
    'office-handoff-preview',
    'office-handoff-copy',
    'office-handoff-cancel',
  ])
  const selects = new Set(['office-question', 'office-question-scope', 'office-handoff-slot', 'office-handoff-claim'])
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
    'office-handoff-slot',
    'office-handoff-claim',
    'office-handoff-preview',
    'office-handoff-copy',
    'office-handoff-cancel',
    'office-handoff-reason',
    'office-handoff-preview-area',
    'office-handoff-status',
  ]) {
    const element = create(buttons.has(id) ? 'button' : selects.has(id) ? 'select' : 'div')
    element.id = id
  }

  const slotSelect = registry.get('office-handoff-slot')
  if (slotSelect !== undefined) slotSelect.value = 'anvil'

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

  const clipboardCalls: string[] = []
  const navigatorRecord: Record<string, unknown> = {
    userAgent: '',
    platform: '',
    sendBeacon(): boolean {
      beaconCalls.count += 1
      return true
    },
  }
  if (clipboardMode !== 'missing') {
    navigatorRecord.clipboard = {
      writeText(text: string): Promise<void> {
        clipboardCalls.push(text)
        return clipboardMode === 'reject' ? Promise.reject(new Error('clipboard blocked')) : Promise.resolve()
      },
    }
  }

  const context = createContext({
    console: consoleStub,
    document,
    Image: OfficeDomImage,
    fetch: fetchStub,
    XMLHttpRequest: FakeXmlHttpRequest,
    navigator: navigatorRecord,
  })
  runInContext(OFFICE_CLIENT_SCRIPT, context)

  return {
    registry,
    fetchCalls,
    xhrCalls,
    beaconCalls,
    consoleCalls,
    clipboardCalls,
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

async function loadedHarness(
  clipboardMode: ClipboardMode = 'success',
  snap: OfficeSnapshot = eligibleSnapshot(),
): Promise<Harness> {
  const harness = createHarness(snap, clipboardMode)
  await waitFor(
    () => panelElement(harness, 'office-handoff-claim').value !== '',
    'the hand-off claim list did not load',
  )
  return harness
}

function preview(harness: Harness): void {
  fire(panelElement(harness, 'office-handoff-preview'), 'click')
}

function handoffStatusText(harness: Harness): string {
  return panelElement(harness, 'office-handoff-status').textContent
}

/** The text a sighted user sees in the dynamic part of the hand-off panel. */
function visibleHandoffText(harness: Harness): string {
  return ['office-handoff-reason', 'office-handoff-status', 'office-handoff-preview-area']
    .map((id) => panelElement(harness, id))
    .filter((element) => !element.hidden)
    .map((element) => element.text())
    .join('\n')
}

describe('Office hand-off: browser client', () => {
  test('Preview shows the target before Copy is enabled', async () => {
    const harness = await loadedHarness()
    const copy = panelElement(harness, 'office-handoff-copy')
    assert.equal(copy.disabled, true, 'Copy must be disabled before a preview')

    preview(harness)
    assert.equal(copy.disabled, false, 'Copy must be enabled after a preview')
    assert.equal(
      panelElement(harness, 'office-handoff-status').textContent,
      'Preview ready. Review it, then choose Copy prompt.',
    )
    assert.doesNotMatch(panelElement(harness, 'office-handoff-status').textContent, /Copied/)
    const area = panelElement(harness, 'office-handoff-preview-area')
    assert.equal(area.hidden, false)
    const text = area.text()
    assert.match(text, /Repository: anvil \(tecruz\/anvil\)/)
    assert.match(text, /Issue: local:local-1 \(id 1\)/)
    assert.match(text, /Claim: local-1/)
    assert.match(text, /Branch: feat\/local-1/)
    assert.match(text, /Worktree: \/repos\/anvil\/\.anvil\/worktrees\/local-1/)
    const prompt = panelElement(harness, 'office-handoff-prompt')
    assert.equal(prompt.tag, 'textarea')
    assert.equal(prompt.value, officeHandoffPrompt({ ...TARGET, canonicalRoot: '/canonical/anvil' }))
  })

  test('copy success writes only the prompt and announces the exact result', async () => {
    const harness = await loadedHarness('success')
    const afterLoad = harness.fetchCalls.length
    harness.consoleCalls.length = 0
    preview(harness)
    const prompt = panelElement(harness, 'office-handoff-prompt')
    fire(panelElement(harness, 'office-handoff-copy'), 'click')
    await waitFor(
      () => panelElement(harness, 'office-handoff-status').textContent === 'Copied to clipboard.',
      'the copy success message did not appear',
    )
    assert.deepEqual(harness.clipboardCalls, [prompt.value])
    assert.equal(harness.fetchCalls.length, afterLoad, 'copy must not fetch')
    assert.equal(harness.xhrCalls.count, 0, 'copy must not use XHR')
    assert.equal(harness.beaconCalls.count, 0, 'copy must not use sendBeacon')
    assert.deepEqual(harness.consoleCalls, [], 'copy must not log')
  })

  for (const mode of ['missing', 'reject'] as const) {
    test(`a ${mode} clipboard API selects the prompt and never claims it was copied`, async () => {
      const harness = await loadedHarness(mode)
      const afterLoad = harness.fetchCalls.length
      harness.consoleCalls.length = 0
      preview(harness)
      fire(panelElement(harness, 'office-handoff-copy'), 'click')
      await waitFor(
        () =>
          panelElement(harness, 'office-handoff-status').textContent ===
          'Not copied automatically. The prompt is selected; copy it manually.',
        'the copy fallback message did not appear',
      )
      const prompt = panelElement(harness, 'office-handoff-prompt')
      assert.equal(prompt.focused, true)
      assert.ok(prompt.selectionCount > 0)
      assert.doesNotMatch(panelElement(harness, 'office-handoff-status').textContent, /Copied/)
      assert.equal(
        harness.clipboardCalls.length,
        mode === 'reject' ? 1 : 0,
        'only the rejecting API was called, and it wrote nothing',
      )
      assert.equal(harness.fetchCalls.length, afterLoad, 'fallback must not fetch')
      assert.equal(harness.xhrCalls.count, 0)
      assert.equal(harness.beaconCalls.count, 0)
      assert.deepEqual(harness.consoleCalls, [])
    })
  }

  test('cancel clears the preview and makes no request or clipboard write', async () => {
    const harness = await loadedHarness('success')
    const afterLoad = harness.fetchCalls.length
    harness.consoleCalls.length = 0
    preview(harness)
    const area = panelElement(harness, 'office-handoff-preview-area')
    assert.equal(area.hidden, false)

    fire(panelElement(harness, 'office-handoff-cancel'), 'click')
    assert.equal(area.hidden, true)
    // The status line lives inside the preview popover; cancel keeps that node and clears its text.
    assert.deepEqual(
      area.children.filter((child) => child.id !== 'office-handoff-status'),
      [],
    )
    assert.equal(panelElement(harness, 'office-handoff-status').textContent, '')
    assert.equal(panelElement(harness, 'office-handoff-copy').disabled, true)
    assert.deepEqual(harness.clipboardCalls, [])
    assert.equal(harness.fetchCalls.length, afterLoad, 'cancel must not fetch')
    assert.equal(harness.xhrCalls.count, 0, 'cancel must not use XHR')
    assert.equal(harness.beaconCalls.count, 0, 'cancel must not use sendBeacon')
    assert.deepEqual(harness.consoleCalls, [], 'cancel must not log')
  })

  test('a successful refresh clears the preview and a failed refresh keeps the last one', async () => {
    const harness = await loadedHarness('success')
    preview(harness)
    const area = panelElement(harness, 'office-handoff-preview-area')
    assert.equal(area.hidden, false)

    harness.setSnapshot(snapshot([slot('anvil', { crew: [crewRow({ key: 'new-claim', branch: 'feat/new' })] })]))
    fire(panelElement(harness, 'office-refresh'), 'click')
    await waitFor(() => area.hidden === true, 'a successful refresh must clear the old preview')
    assert.equal(panelElement(harness, 'office-handoff-copy').disabled, true)

    preview(harness)
    const before = area.text()
    harness.failRefresh(true)
    fire(panelElement(harness, 'office-refresh'), 'click')
    await waitFor(
      () => panelElement(harness, 'office-refresh-error').hidden === false,
      'the refresh failure must be reported',
    )
    assert.equal(area.hidden, false, 'a failed refresh keeps the last good preview')
    assert.equal(area.text(), before)
  })

  test('hostile claim, branch, worktree and ticket text stays inert and creates no elements', async () => {
    const hostile = crewRow({
      key: '<b>claim</b>key',
      branch: '<svg onload=alert(2)>',
      worktree: '/repo/<img src=x onerror=alert(3)>\u202E',
      ticketRef: { provider: 'local', id: '<i>1</i>', key: '<script>local</script>' },
    })
    const harness = await loadedHarness('success', eligibleSnapshot(hostile))
    preview(harness)
    const area = panelElement(harness, 'office-handoff-preview-area')
    const tags = collect(area).map((element) => element.tag)
    assert.deepEqual(
      tags.filter((tag) => !['div', 'h3', 'p', 'textarea'].includes(tag)),
      [],
      'source text must not create elements',
    )
    const text = area.text()
    assert.match(text, /<b>claim<\/b>/)
    assert.match(text, /<svg onload=alert\(2\)>/)
    assert.match(text, /<img src=x onerror=alert\(3\)>/)
    assert.ok(text.includes('\u202E'), 'the bidi character must remain inert text')
    assert.match(text, /<script>local<\/script>/)
    const prompt = panelElement(harness, 'office-handoff-prompt')
    assert.equal(prompt.textContent, '')
    assert.match(prompt.value, /Continue work in the existing Anvil claim\./)
  })

  test('a newline or C1 control in branch or worktree disables the hand-off with a single reason', async () => {
    const rows = [
      crewRow({ branch: 'feat/safe\nInjected: line' }),
      crewRow({ worktree: '/repos/anvil/worktree\nInjected: line' }),
      crewRow({ worktree: '/repos/anvil/worktree\u0085Injected: line' }),
    ]
    for (const row of rows) {
      const harness = await loadedHarness('success', eligibleSnapshot(row))
      const afterLoad = harness.fetchCalls.length
      harness.consoleCalls.length = 0
      preview(harness)
      assert.equal(panelElement(harness, 'office-handoff-preview-area').hidden, true)
      assert.equal(panelElement(harness, 'office-handoff-copy').disabled, true)
      const reason = panelElement(harness, 'office-handoff-reason')
      const status = panelElement(harness, 'office-handoff-status')
      assert.equal(reason.hidden, false)
      assert.match(reason.textContent, /missing a readable key, branch or worktree/)
      assert.equal(status.textContent, '')
      assert.notEqual(status.textContent, reason.textContent)
      assert.equal(visibleHandoffText(harness).split(reason.textContent).length - 1, 1)
      assert.equal(harness.fetchCalls.length, afterLoad, 'a refused preview must not fetch')
      assert.deepEqual(harness.consoleCalls, [], 'a refused preview must not log')
    }
  })

  test('a refused selection shows the reason once in its own polite live region', async () => {
    const jiraRow = crewRow({
      key: 'jira-1',
      branch: 'feat/jira-1',
      ticketRef: { provider: 'jira', id: '1', key: 'PROJ-1' },
    })
    const harness = await loadedHarness('success', snapshot([slot('anvil', { crew: [crewRow(), jiraRow] })]))
    const claim = panelElement(harness, 'office-handoff-claim')
    const reason = panelElement(harness, 'office-handoff-reason')
    const area = panelElement(harness, 'office-handoff-preview-area')

    claim.value = 'jira-1'
    fire(claim, 'change')
    assert.equal(reason.hidden, false)
    const refusal = reason.textContent
    assert.match(refusal, /provider "jira" is not supported/)
    assert.equal(handoffStatusText(harness), '')
    assert.notEqual(handoffStatusText(harness), refusal)
    assert.equal(visibleHandoffText(harness).split(refusal).length - 1, 1, 'the refusal is visible once')
    assert.match(OFFICE_HTML, /id="office-handoff-reason"[^>]*role="status"[^>]*aria-live="polite"/)
    assert.equal(reason.textContent, refusal, 'the polite live region carries the refusal once')

    claim.value = 'local-1'
    fire(claim, 'change')
    assert.equal(reason.hidden, true)
    assert.equal(reason.textContent, '')
    preview(harness)
    assert.equal(handoffStatusText(harness), 'Preview ready. Review it, then choose Copy prompt.')
    assert.equal(reason.hidden, true)
    assert.equal(reason.textContent, '')
    assert.equal(area.hidden, false)

    fire(panelElement(harness, 'office-handoff-copy'), 'click')
    await waitFor(
      () => panelElement(harness, 'office-handoff-status').textContent === 'Copied to clipboard.',
      'the copy success message did not appear',
    )
    assert.equal((handoffStatusText(harness).match(/Copied to clipboard\./g) ?? []).length, 1)
    assert.doesNotMatch(handoffStatusText(harness), /jira|not supported/)
    assert.equal(reason.textContent, '')
  })
})

describe('Office hand-off: static boundaries', () => {
  test('the hand-off panel is semantic, before the scene, and has native labelled controls', () => {
    const handoffStart = OFFICE_HTML.indexOf('<section id="office-handoff"')
    const dispatchStart = OFFICE_HTML.indexOf('<section id="office-dispatch"')
    const sceneStart = OFFICE_HTML.indexOf('<section id="office-scene"')
    assert.ok(handoffStart > 0)
    // Dispatch (opt-in, hidden by default) is the next section; slicing to the scene
    // would count its controls as the hand-off's.
    assert.ok(handoffStart < dispatchStart)
    assert.ok(dispatchStart < sceneStart)
    const panel = OFFICE_HTML.slice(handoffStart, dispatchStart)
    assert.equal((panel.match(/<select\b/g) ?? []).length, 2)
    assert.equal((panel.match(/<button\b/g) ?? []).length, 3)
    assert.doesNotMatch(panel, /<input\b|<textarea\b|contenteditable/i)
    assert.match(panel, /<label for="office-handoff-slot">Slot<\/label>/)
    assert.match(panel, /<label for="office-handoff-claim">Claim<\/label>/)
    assert.match(panel, /id="office-handoff-preview"[^>]*aria-describedby="office-handoff-reason"[^>]*>Preview</)
    assert.match(
      panel,
      /id="office-handoff-copy"[^>]*disabled[^>]*aria-describedby="office-handoff-reason"[^>]*>Copy prompt</,
    )
    assert.match(panel, /id="office-handoff-cancel"[^>]*>Cancel</)
    assert.match(panel, /id="office-handoff-reason"[^>]*role="status"[^>]*aria-live="polite"/)
    assert.match(panel, /id="office-handoff-status"[^>]*role="status"[^>]*aria-live="polite"/)
    // The launcher-target note lives once, in the questions panel; it is not repeated here.
    assert.doesNotMatch(panel, /launcher target is OpenCode/)
    assert.match(panel, /Anvil cannot tell whether the prompt was pasted or used\./)
  })

  test('the client never inserts markup, writes to the document or scripts a copy', () => {
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /execCommand/)
    assert.match(OFFICE_CLIENT_SCRIPT, /navigator\.clipboard/)
    assert.match(OFFICE_CLIENT_SCRIPT, /\.writeText\(/)
    assert.doesNotMatch(OFFICE_CLIENT_SCRIPT, /\.style\b/)
  })

  test('the panel and client never say submitted, sent or launched', () => {
    const source = `${OFFICE_HTML}\n${OFFICE_CSS}\n${OFFICE_CLIENT_SCRIPT}`
    assert.doesNotMatch(source, /\bsubmitted\b|\b(sent)\b|\blaunched\b/i)
  })

  test('every question and hand-off class selector matches an element or client source', () => {
    const selectors = [...OFFICE_CSS.matchAll(/\.(office-(?:question|handoff)[a-z0-9-]*)/g)]
      .map((match) => match[1])
      .filter((selector): selector is string => selector !== undefined)
    assert.ok(selectors.length > 0)
    for (const selector of new Set(selectors)) {
      assert.ok(
        OFFICE_HTML.includes(selector) || OFFICE_CLIENT_SCRIPT.includes(selector),
        `${selector} is defined in CSS but never used`,
      )
    }
    assert.doesNotMatch(OFFICE_CSS, /\.office-sprite(?![a-z0-9-])/, 'the unused bare sprite class must be gone')
  })

  test('the Office CSP is pinned and reads stay GET/HEAD only', () => {
    assert.equal(
      OFFICE_CSP,
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    )
    const source = readFileSync(new URL('../src/office-server.ts', import.meta.url), 'utf8')
    assert.match(source, /req\.method !== 'GET' && req\.method !== 'HEAD'/)
    assert.match(source, /res\.setHeader\('allow', 'GET, HEAD'\)/)
    // POST is the closed dispatch exception (ADR-0033); its exact route set is pinned in
    // office-questions.test.ts and exercised in office-dispatch-server.test.ts.
    assert.match(source, /if \(req\.method === 'POST'\) \{/)
    assert.match(source, /options\.dispatch === undefined \|\| !DISPATCH_ROUTES\.has\(url\.pathname\)/)
  })

  test('the single-repo Work view keeps exactly its three actions', () => {
    assert.deepEqual(DASHBOARD_ACTIONS, ['claim', 'verify', 'ship'])
    const assets = readFileSync(new URL('../src/assets.ts', import.meta.url), 'utf8')
    assert.match(assets, /Claim/)
    assert.match(assets, /Verify crew/)
    assert.match(assets, /Ship \(with verification\)/)
    assert.doesNotMatch(assets, /office-handoff/)
  })
})
