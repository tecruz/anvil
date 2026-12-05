/**
 * The dashboard repeats the fixed slot identity table so its browser bundle does not depend
 * on the CLI. This CLI-side pinning test proves the two copies stay deeply equal.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { OFFICE_SLOT_IDENTITIES } from '@anvil/dashboard'
import { SLOT_IDENTITIES } from '../src/office/slots.ts'

describe('office slot identities', () => {
  test('the dashboard identity table matches the CLI slot identities', () => {
    assert.deepEqual(OFFICE_SLOT_IDENTITIES, SLOT_IDENTITIES)
  })
})
