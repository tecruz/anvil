/**
 * Late-bound adapter queries.
 *
 * The approval module has to recognise a grant's adapter, but the registry that knows every
 * adapter imports the pinned-skill adapter, which reads records through approval -- a
 * module cycle. This module is the leaf both sides can import: the registry registers its
 * lookups when it loads, and approval asks through the interface without importing the
 * registry.
 *
 * A lookup before registration is `null`, which every caller already treats as "not
 * registered": it refuses, it never guesses.
 */
import type { SetupAdapterDefinition } from './setup-adapters.ts'
import type { SetupExecutionPlan } from './setup-execution.ts'

type ById = (id: string) => SetupAdapterDefinition | null
type ForPlan = (saved: unknown) => SetupAdapterDefinition | null

let lookupById: ById | null = null
let lookupForPlan: ForPlan | null = null

/** Called once by the adapter registry when it loads. */
export function registerSetupAdapterQueries(queries: { byId: ById; forPlan: ForPlan }): void {
  lookupById = queries.byId
  lookupForPlan = queries.forPlan
}

/** The adapter registered for a stable id, or null when none is registered. */
export function findSetupAdapterById(id: string): SetupAdapterDefinition | null {
  return lookupById === null ? null : lookupById(id)
}

/** The adapter that owns a saved plan's `adapter` id, or null when it is not registered. */
export function findSetupAdapterForPlan(saved: unknown): SetupAdapterDefinition | null {
  return lookupForPlan === null ? null : lookupForPlan(saved)
}
