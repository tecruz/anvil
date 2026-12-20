/**
 * The dispatch store's hold inventory.
 *
 * A release or a renamed-slot launch relies on finding every unresolved order. The
 * inventory must refuse when it cannot be read, and only a genuinely absent lock
 * directory may look empty.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  type DispatchClaimMatch,
  type DispatchStore,
  findUnresolvedDispatchForClaim,
  prepareDispatchStore,
} from '../src/office/dispatch-store.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function freshStore(): DispatchStore {
  // The order store must live outside the repository, as it does in production.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'anvil-dispatch-store-')))
  roots.push(dir)
  return prepareDispatchStore(process.cwd(), { ANVIL_ORDER_HOME: join(dir, 'orders') })
}

const target: DispatchClaimMatch = {
  repositoryRoot: process.cwd(),
  claimKey: 'local-1',
  branch: 'local-1-fix',
  ticket: null,
}

test('a missing lock directory is an empty inventory', () => {
  const store = freshStore()
  rmSync(store.locks, { recursive: true, force: true })
  assert.equal(findUnresolvedDispatchForClaim(store, target), null)
})

test('an unreadable lock directory is a refusal, not an empty inventory', () => {
  // A damaged store must not look like "no dispatch holds this claim": that answer
  // would let a release remove a worktree a running dispatch may still use.
  const store = freshStore()
  rmSync(store.locks, { recursive: true, force: true })
  writeFileSync(store.locks, 'not a directory')
  const hold = findUnresolvedDispatchForClaim(store, target)
  assert.equal(hold?.kind, 'unreadable')
  assert.match(hold?.kind === 'unreadable' ? hold.reason : '', /cannot be read/)
})
