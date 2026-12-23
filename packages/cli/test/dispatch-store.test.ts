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
  createDispatchBlock,
  createOrder,
  type DispatchClaimMatch,
  type DispatchStore,
  dispatchClaimIdentity,
  findUnresolvedDispatchForClaim,
  findUnresolvedDispatchForTicket,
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

test('a block without its order is a refusal, never an empty inventory', () => {
  // The order record may have been lost or pruned while a child still runs: the block
  // alone cannot prove the hold ended.
  const store = freshStore()
  assert.equal(createDispatchBlock({ store, claimIdentity: 'a'.repeat(64), orderId: '1'.repeat(32) }), 'created')
  const hold = findUnresolvedDispatchForClaim(store, target)
  assert.equal(hold?.kind, 'unreadable')
  assert.match(hold?.kind === 'unreadable' ? hold.reason : '', /order named by the block is missing/)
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

test('a ticket-only lookup finds a hold even when the branch was renamed', () => {
  const store = freshStore()
  const orderTarget = {
    slotId: 'anvil',
    repositoryRoot: process.cwd(),
    claimKey: 'local-1',
    branch: 'local-1-fix',
    ticket: { provider: 'github', id: '1', key: 'local-1' },
  }
  const order = createOrder({ store, target: orderTarget, instruction: 'Fix it.' })
  assert.equal(
    createDispatchBlock({ store, claimIdentity: dispatchClaimIdentity(orderTarget), orderId: order.orderId }),
    'created',
  )
  const hold = findUnresolvedDispatchForTicket(store, {
    repositoryRoot: process.cwd(),
    ticket: { provider: 'github', id: '1', key: 'local-1' },
  })
  assert.equal(hold?.kind, 'held')
  assert.equal(hold?.kind === 'held' ? hold.orderId : null, order.orderId)
  // Another ticket in the same repository is not held by this order.
  assert.equal(
    findUnresolvedDispatchForTicket(store, {
      repositoryRoot: process.cwd(),
      ticket: { provider: 'github', id: '2', key: 'local-2' },
    }),
    null,
  )
})
