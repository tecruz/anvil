/**
 * The Office snapshot contract.
 *
 * The board shows up to three configured slots in board order (ADR-0034). Each slot keeps
 * its own validation state, and each source keeps its own result: a failing `plan` must
 * not erase a successful `doctor`, and one broken slot must not hide the others. Payloads
 * are stored exactly as the CLI returned them, so grades, degradation, warning order and
 * unknown liveness are never recalculated here.
 *
 * This module runs only the three fixed read-only commands. It has no CI field or query.
 */

import type { DashboardInvoke, DashboardInvokeResult } from './snapshot.ts'

/**
 * The legacy version 1 board order.
 *
 * Only an `office.json` version 1 document uses it; a configured Office names its own
 * slots. It stays exported because the v1 compatibility layer and the theme fixtures
 * speak in these names.
 */
export const OFFICE_SLOT_NAMES = ['anvil', 'CountryTracker', 'cannon-clash'] as const

/** A slot id is operator-chosen, so it is a validated string rather than a closed union. */
export type OfficeSlotName = string

/**
 * The GitHub identity of a slot.
 *
 * `configured` means the operator named it and both origin URLs were checked against it.
 * `detected` means it was read from the checkout's own origin: a description, useful for
 * display and dispatch, but not a trust anchor the operator declared.
 */
export interface OfficeSlotIdentity {
  owner: string
  repo: string
  source: 'configured' | 'detected'
}

export type OfficeSlotStatus = 'not-configured' | 'unavailable' | 'identity-mismatch' | 'validated'

export type OfficeSourceStatus = 'not-run' | 'ok' | 'failed'

export interface OfficeSourceResult<T = unknown> {
  status: OfficeSourceStatus
  data: T | null
  error: string | null
  argv: string[] | null
  cwd: string | null
  snapshotAt: string
}

export interface OfficeSlotValidation {
  name: OfficeSlotName
  status: OfficeSlotStatus
  configuredRoot: string | null
  canonicalRoot: string | null
  pinnedRoot: string | null
  reason: string | null
  youthAcademy: boolean
  /** The GitHub identity this slot is, or null when the checkout has none. Additive. */
  identity?: OfficeSlotIdentity | null
}

export interface OfficeSnapshotSlot {
  name: OfficeSlotName
  status: OfficeSlotStatus
  configuredRoot: string | null
  canonicalRoot: string | null
  reason: string | null
  youthAcademy: boolean
  identity?: OfficeSlotIdentity | null
  sources: {
    doctor: OfficeSourceResult
    plan: OfficeSourceResult
    crewStatus: OfficeSourceResult
  }
}

export interface OfficeSnapshot {
  schemaVersion: 1
  snapshotAt: string
  slots: OfficeSnapshotSlot[] // configured board order, at most three
  themeId: string | null
  notices: string[]
}

export interface LoadOfficeSnapshotOptions {
  slots: readonly OfficeSlotValidation[]
  invoke: DashboardInvoke
  now?: () => Date
  themeId?: string | null
  notices?: readonly string[]
}

const SOURCES = [
  { key: 'doctor', argv: ['doctor', '--json'] },
  { key: 'plan', argv: ['plan', '--offline', '--json'] },
  { key: 'crewStatus', argv: ['crew', 'status', '--json'] },
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function envelopeError(envelope: unknown, exitCode: number, stderr: string): string {
  const record = isRecord(envelope) ? envelope : null
  const error = isRecord(record?.error) ? record.error : null
  const parts: string[] = []
  if (error !== null) {
    if (typeof error.message === 'string' && error.message !== '') parts.push(error.message)
    if (typeof error.hint === 'string' && error.hint !== '') parts.push(error.hint)
  }
  if (parts.length === 0 && record?.ok === false) parts.push(`anvil exited with code ${String(exitCode)}`)
  if (parts.length === 0 && stderr.trim() !== '') parts.push(stderr.trim().slice(0, 400))
  return parts.join(' — ') || `anvil exited with code ${String(exitCode)} without a readable error`
}

function notRun(argv: null, snapshotAt: string): OfficeSourceResult
function notRun(argv: string[], snapshotAt: string): OfficeSourceResult
function notRun(argv: string[] | null, snapshotAt: string): OfficeSourceResult {
  return { status: 'not-run', data: null, error: null, argv, cwd: null, snapshotAt }
}

async function runSource(
  argv: string[],
  cwd: string,
  invoke: DashboardInvoke,
  snapshotAt: string,
): Promise<OfficeSourceResult> {
  let result: DashboardInvokeResult
  try {
    result = await invoke(argv, cwd)
  } catch (thrown) {
    return {
      status: 'failed',
      data: null,
      error: describeError(thrown),
      argv,
      cwd,
      snapshotAt,
    }
  }

  let envelope: unknown
  try {
    envelope = JSON.parse(result.stdout.trim())
  } catch {
    return {
      status: 'failed',
      data: null,
      error: `No JSON from anvil ${argv.join(' ')}: ${(result.stderr.trim() || result.stdout.trim()).slice(0, 400)}`,
      argv,
      cwd,
      snapshotAt,
    }
  }

  const record = isRecord(envelope) ? envelope : null
  if (result.exitCode !== 0 || record === null || record.ok !== true) {
    return {
      status: 'failed',
      data: null,
      error: envelopeError(envelope, result.exitCode, result.stderr),
      argv,
      cwd,
      snapshotAt,
    }
  }

  return { status: 'ok', data: record.data ?? null, error: null, argv, cwd, snapshotAt }
}

function emptySources(snapshotAt: string): OfficeSnapshotSlot['sources'] {
  return {
    doctor: notRun(null, snapshotAt),
    plan: notRun(null, snapshotAt),
    crewStatus: notRun(null, snapshotAt),
  }
}

/**
 * Load one snapshot, sampling the clock once and preserving the configured board order.
 *
 * Sources run only for a `validated` slot with a canonical root. Every invocation is caught
 * independently; an unvalidated slot gets three explicit `not-run` results rather than empty
 * payloads or inferred success. The validations are the board: this function never adds a
 * slot the operator did not configure.
 */
export async function loadOfficeSnapshot(options: LoadOfficeSnapshotOptions): Promise<OfficeSnapshot> {
  const now = options.now ?? (() => new Date())
  const snapshotAt = now().toISOString()

  const slots = await Promise.all(
    options.slots.map(async (validation): Promise<OfficeSnapshotSlot> => {
      const canonicalRoot = validation.canonicalRoot
      const runnable = validation.status === 'validated' && canonicalRoot !== null

      let sources = emptySources(snapshotAt)
      if (runnable) {
        const [doctor, plan, crewStatus] = await Promise.all([
          runSource([...SOURCES[0].argv], canonicalRoot, options.invoke, snapshotAt),
          runSource([...SOURCES[1].argv], canonicalRoot, options.invoke, snapshotAt),
          runSource([...SOURCES[2].argv], canonicalRoot, options.invoke, snapshotAt),
        ] as const)
        sources = { doctor, plan, crewStatus }
      }

      return {
        name: validation.name,
        status: validation.status,
        configuredRoot: validation.configuredRoot,
        canonicalRoot: canonicalRoot,
        reason: validation.reason,
        youthAcademy: validation.youthAcademy === true,
        identity: validation.identity ?? null,
        sources,
      }
    }),
  )

  return {
    schemaVersion: 1,
    snapshotAt,
    slots,
    themeId: options.themeId ?? null,
    notices: [...(options.notices ?? [])],
  }
}
