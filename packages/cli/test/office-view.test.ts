import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AnvilError } from '@anvil/core'
import { type DashboardViewChoice, resolveDashboardView } from '../src/office/view.ts'

function resolve(overrides: Partial<DashboardViewChoice> = {}): 'office' | 'single' {
  return resolveDashboardView({
    office: false,
    single: false,
    repo: false,
    preference: 'single',
    ...overrides,
  })
}

describe('the dashboard view resolver', () => {
  test('the flags win over the preference, and --repo keeps the hand-off classic', () => {
    assert.equal(resolve(), 'single')
    assert.equal(resolve({ preference: 'office' }), 'office')
    assert.equal(resolve({ office: true }), 'office')
    assert.equal(resolve({ office: true, preference: 'single' }), 'office')
    assert.equal(resolve({ single: true, preference: 'office' }), 'single')
    assert.equal(resolve({ repo: true, preference: 'office' }), 'single')
    assert.equal(resolve({ single: true, repo: true, preference: 'office' }), 'single')
  })

  test('--office with --single is a usage error', () => {
    assert.throws(
      () => resolve({ office: true, single: true }),
      (error: unknown) =>
        error instanceof AnvilError &&
        error.code === 'USAGE' &&
        /--office cannot be combined with --single/.test(error.message),
    )
  })
})
