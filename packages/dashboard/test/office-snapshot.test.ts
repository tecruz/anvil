import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  type DashboardInvoke,
  type DashboardInvokeResult,
  loadOfficeSnapshot,
  OFFICE_SLOT_NAMES,
  type OfficeSlotName,
  type OfficeSlotStatus,
  type OfficeSlotValidation,
} from '@anvil/dashboard'

function envelope(data: unknown): DashboardInvokeResult {
  return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: 1, ok: true, command: 'fake', data }), stderr: '' }
}

function validation(
  name: OfficeSlotName,
  status: OfficeSlotStatus = 'validated',
  overrides: Partial<OfficeSlotValidation> = {},
): OfficeSlotValidation {
  return {
    name,
    status,
    configuredRoot: `/configured/${name}`,
    canonicalRoot: status === 'validated' ? `/canonical/${name}` : null,
    pinnedRoot: status === 'validated' ? `/canonical/${name}` : null,
    reason: status === 'validated' || status === 'not-configured' ? null : `${status} reason`,
    youthAcademy: false,
    ...overrides,
  }
}

function allValidated(): OfficeSlotValidation[] {
  return OFFICE_SLOT_NAMES.map((name) => validation(name))
}

function valuesFor(key: string): unknown {
  if (key === 'doctor') return { score: 94, grade: 'A', findings: [], degraded: [] }
  if (key === 'plan') return { score: 94, suggestions: [], satisfied: 2, warnings: [] }
  if (key === 'crew') return { crew: [], active: 0 }
  return {}
}

describe('office snapshot', () => {
  test('office snapshot calls only the three required commands in each validated root', async () => {
    const calls: Array<{ args: string[]; cwd: string }> = []
    const invoke: DashboardInvoke = async (args, cwd) => {
      calls.push({ args: [...args], cwd })
      return envelope(valuesFor(args[0] ?? ''))
    }

    const snapshot = await loadOfficeSnapshot({
      slots: allValidated(),
      invoke,
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })

    const expectedCalls = OFFICE_SLOT_NAMES.flatMap((name) =>
      [
        ['doctor', '--json'],
        ['plan', '--offline', '--json'],
        ['crew', 'status', '--json'],
      ].map((args) => ({ args, cwd: `/canonical/${name}` })),
    )
    assert.deepEqual(calls, expectedCalls)
    for (const slot of snapshot.slots) {
      assert.deepEqual(slot.sources.doctor.argv, ['doctor', '--json'])
      assert.deepEqual(slot.sources.plan.argv, ['plan', '--offline', '--json'])
      assert.deepEqual(slot.sources.crewStatus.argv, ['crew', 'status', '--json'])
      assert.equal(slot.sources.doctor.cwd, `/canonical/${slot.name}`)
      assert.equal(slot.sources.plan.cwd, `/canonical/${slot.name}`)
      assert.equal(slot.sources.crewStatus.cwd, `/canonical/${slot.name}`)
    }
  })

  test('office snapshot skips every source for unconfigured and unvalidated slots', async () => {
    const calls: string[][] = []
    const invoke: DashboardInvoke = async (args, cwd) => {
      calls.push([...args, cwd])
      return envelope(valuesFor(args[0] ?? ''))
    }

    const slots = [
      validation('anvil', 'validated'),
      validation('CountryTracker', 'unavailable'),
      validation('cannon-clash', 'not-configured'),
    ]
    const snapshot = await loadOfficeSnapshot({
      slots,
      invoke,
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })

    assert.equal(calls.length, 3)
    assert.equal(
      calls.every((call) => call.at(-1) === '/canonical/anvil'),
      true,
    )

    for (const name of ['CountryTracker', 'cannon-clash'] as const) {
      const slot = snapshot.slots.find((candidate) => candidate.name === name)
      assert.ok(slot)
      for (const source of Object.values(slot.sources)) {
        assert.equal(source.status, 'not-run')
        assert.equal(source.data, null)
        assert.equal(source.error, null)
        assert.equal(source.argv, null)
        assert.equal(source.cwd, null)
        assert.equal(source.snapshotAt, snapshot.snapshotAt)
      }
    }
  })

  test('office snapshot keeps a failed source beside successful sources', async () => {
    const invoke: DashboardInvoke = async (args, cwd) => {
      if (cwd === '/canonical/anvil' && args[0] === 'doctor') throw new Error('doctor exploded')
      if (cwd === '/canonical/anvil' && args[0] === 'plan') {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ ok: false, error: { message: 'plan failed', hint: 'fix the plan' } }),
          stderr: '',
        }
      }
      if (cwd === '/canonical/anvil' && args[0] === 'crew') {
        return { exitCode: 0, stdout: 'not json', stderr: 'bad output' }
      }
      return envelope(valuesFor(args[0] ?? ''))
    }

    const snapshot = await loadOfficeSnapshot({
      slots: allValidated(),
      invoke,
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })

    const anvil = snapshot.slots[0]
    assert.ok(anvil)
    assert.equal(anvil.sources.doctor.status, 'failed')
    assert.match(anvil.sources.doctor.error ?? '', /doctor exploded/)
    assert.deepEqual(anvil.sources.doctor.argv, ['doctor', '--json'])
    assert.equal(anvil.sources.doctor.cwd, '/canonical/anvil')

    assert.equal(anvil.sources.plan.status, 'failed')
    assert.match(anvil.sources.plan.error ?? '', /plan failed/)
    assert.match(anvil.sources.plan.error ?? '', /fix the plan/)

    assert.equal(anvil.sources.crewStatus.status, 'failed')
    assert.match(anvil.sources.crewStatus.error ?? '', /No JSON/)

    // A failure in one source must not hide the other slots.
    for (const name of ['CountryTracker', 'cannon-clash'] as const) {
      const slot = snapshot.slots.find((candidate) => candidate.name === name)
      assert.ok(slot)
      assert.equal(slot.sources.doctor.status, 'ok')
      assert.equal(slot.sources.plan.status, 'ok')
      assert.equal(slot.sources.crewStatus.status, 'ok')
    }
  })

  test('office snapshot preserves F grade, degradation, plan warning order, and unknown liveness', async () => {
    const doctorData = {
      score: 12,
      grade: 'F',
      findings: [{ id: 'x', level: 'error' }],
      degraded: ['audit-a', 'audit-b'],
    }
    const planData = {
      score: 12,
      warnings: ['second warning', 'first warning'],
      suggestions: [{ id: 'suggestion-b' }, { id: 'suggestion-a' }],
    }
    const crewData = {
      crew: [
        { key: 'local-1', agentAlive: null },
        { key: 'local-2', agentAlive: false },
      ],
    }

    const invoke: DashboardInvoke = async (args) => {
      if (args[0] === 'doctor') return envelope(doctorData)
      if (args[0] === 'plan') return envelope(planData)
      return envelope(crewData)
    }

    const snapshot = await loadOfficeSnapshot({
      slots: allValidated(),
      invoke,
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })

    for (const slot of snapshot.slots) {
      assert.deepEqual(slot.sources.doctor.data, doctorData)
      assert.deepEqual(slot.sources.plan.data, planData)
      assert.deepEqual(slot.sources.crewStatus.data, crewData)
      assert.equal((slot.sources.crewStatus.data as typeof crewData).crew[0]?.agentAlive, null)
    }
  })

  test('office snapshot keeps the configured slot order and one injected timestamp', async () => {
    let clockCalls = 0
    const invoke: DashboardInvoke = async (args, cwd) => {
      const delay = cwd.includes('anvil') ? 30 : cwd.includes('CountryTracker') ? 10 : 0
      await new Promise((resolve) => setTimeout(resolve, delay))
      return envelope(valuesFor(args[0] ?? ''))
    }

    const snapshot = await loadOfficeSnapshot({
      slots: [validation('cannon-clash'), validation('CountryTracker'), validation('anvil')],
      invoke,
      now: () => {
        clockCalls += 1
        return new Date('2026-12-01T10:00:00.000Z')
      },
    })

    assert.equal(clockCalls, 1)
    // The configured order, not completion order (the delays differ) and not a constant.
    assert.deepEqual(
      snapshot.slots.map((slot) => slot.name),
      ['cannon-clash', 'CountryTracker', 'anvil'],
    )
    assert.equal(snapshot.snapshotAt, '2026-12-01T10:00:00.000Z')
    for (const slot of snapshot.slots) {
      for (const source of Object.values(slot.sources)) assert.equal(source.snapshotAt, snapshot.snapshotAt)
    }
  })

  test('office snapshot marks only explicitly configured Youth academy slots', async () => {
    const slots = [
      validation('anvil', 'validated', { youthAcademy: true }),
      validation('CountryTracker', 'unavailable', { youthAcademy: true }),
      validation('cannon-clash', 'not-configured'),
    ]
    const snapshot = await loadOfficeSnapshot({
      slots,
      invoke: async (args) => envelope(valuesFor(args[0] ?? '')),
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })

    assert.deepEqual(
      snapshot.slots.map((slot) => [slot.name, slot.youthAcademy]),
      [
        ['anvil', true],
        ['CountryTracker', true],
        ['cannon-clash', false],
      ],
    )
  })

  test('office snapshot makes no CI query and has no CI snapshot field', async () => {
    const calls: string[][] = []
    const snapshot = await loadOfficeSnapshot({
      slots: allValidated(),
      invoke: async (args) => {
        calls.push(args)
        return envelope(valuesFor(args[0] ?? ''))
      },
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })

    assert.equal(
      calls.some((args) => args.some((arg) => /(^|-)ci($|-)/.test(arg))),
      false,
    )
    assert.equal('ci' in snapshot, false)
    for (const slot of snapshot.slots) {
      assert.equal('ci' in slot, false)
      assert.deepEqual(Object.keys(slot.sources).sort(), ['crewStatus', 'doctor', 'plan'])
    }
  })

  test('office snapshot source failure in one slot does not hide another slot', async () => {
    const invoke: DashboardInvoke = async (args, cwd) => {
      if (cwd === '/canonical/CountryTracker') throw new Error('tracker unavailable')
      return envelope(valuesFor(args[0] ?? ''))
    }
    const snapshot = await loadOfficeSnapshot({
      slots: allValidated(),
      invoke,
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })

    const tracker = snapshot.slots.find((slot) => slot.name === 'CountryTracker')
    assert.ok(tracker)
    for (const source of Object.values(tracker.sources)) {
      assert.equal(source.status, 'failed')
      assert.match(source.error ?? '', /tracker unavailable/)
    }

    for (const name of ['anvil', 'cannon-clash'] as const) {
      const slot = snapshot.slots.find((candidate) => candidate.name === name)
      assert.ok(slot)
      for (const source of Object.values(slot.sources)) assert.equal(source.status, 'ok')
    }
  })

  test('office snapshot carries a theme id and notices unchanged', async () => {
    const snapshot = await loadOfficeSnapshot({
      slots: [validation('anvil', 'not-configured')],
      invoke: async () => envelope({}),
      now: () => new Date('2026-12-01T10:00:00.000Z'),
      themeId: 'club-2',
      notices: ['office.json theme ignored'],
    })

    assert.equal(snapshot.themeId, 'club-2')
    assert.deepEqual(snapshot.notices, ['office.json theme ignored'])
    // Exactly the configured slots: the loader no longer pads to a constant three.
    assert.equal(snapshot.slots.length, 1)
  })
})
