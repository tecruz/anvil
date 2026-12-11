import assert from 'node:assert/strict'
import { join, sep } from 'node:path'
import { describe, test } from 'node:test'
import { pathWithin } from '../src/paths.ts'

describe('pathWithin', () => {
  const root = join(sep, 'work', 'repo')

  test('the root itself is within', () => {
    assert.equal(pathWithin(root, root), true)
  })

  test('a descendant is within, at any depth', () => {
    assert.equal(pathWithin(root, join(root, 'src')), true)
    assert.equal(pathWithin(root, join(root, 'packages', 'core', 'src', 'index.ts')), true)
  })

  test('a sibling that merely shares the prefix is not within', () => {
    // The bug a naive startsWith has: repo-evil is not inside repo.
    assert.equal(pathWithin(root, join(sep, 'work', 'repo-evil')), false)
    assert.equal(pathWithin(root, `${root}-evil`), false)
  })

  test('a parent or an unrelated path is not within', () => {
    assert.equal(pathWithin(root, join(sep, 'work')), false)
    assert.equal(pathWithin(root, join(sep, 'elsewhere')), false)
    assert.equal(pathWithin(root, join(root, '..', '..', 'elsewhere')), false)
  })

  test('case folding is applied when asked', () => {
    // Windows compares paths case-insensitively; POSIX does not. The option makes that
    // choice explicit, so a caller that already canonicalized can say so.
    assert.equal(pathWithin(root, root.toUpperCase(), { caseInsensitive: true }), true)
  })
})
