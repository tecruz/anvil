import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { findSetupAdapterById, findSetupAdapterForPlan } from '../src/setup-adapter-queries.ts'

/**
 * The approval module asks through this leaf instead of importing the adapter registry,
 * which would close a module cycle. Both sides of the contract matter: before the registry
 * loads a lookup is null, so approval refuses rather than guessing; once it loads, the
 * lookups answer. Nothing else pins that ordering.
 */
describe('late-bound setup adapter queries', () => {
  test('before the registry loads, every lookup is null so callers refuse', () => {
    assert.equal(findSetupAdapterById('local-skill/v1'), null)
    assert.equal(findSetupAdapterForPlan({ adapter: 'local-skill/v1' }), null)
  })

  test('the registry registers its lookups when it loads', async () => {
    // Dynamic on purpose: this test is what proves registration happens at load time,
    // and a static import would register before the first test ran.
    const { resolveSetupAdapter } = await import('../src/setup-adapters.ts')
    const id = resolveSetupAdapter('local-skill').id
    assert.notEqual(findSetupAdapterById(id), null)
    assert.notEqual(findSetupAdapterForPlan({ adapter: id }), null)
  })
})
