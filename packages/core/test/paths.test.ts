import assert from 'node:assert/strict'
import { join, sep } from 'node:path'
import { describe, test } from 'node:test'
import { pathWithin } from '../src/paths.ts'

describe('pathWithin', () => {
  const root = join(sep, 'work', 'repo')

  test('the root itself is within, with or without a trailing separator', () => {
    assert.equal(pathWithin(root, root), true)
    assert.equal(pathWithin(root, root + sep), true)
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

  test('case folding follows the platform, not the caller', () => {
    // Windows compares case-insensitively; POSIX does not. This is the property the
    // security call sites rely on, so it is asserted rather than assumed.
    assert.equal(pathWithin(root, root.toUpperCase()), process.platform === 'win32')
  })

  test('a path on another Windows drive is not within', (t) => {
    if (process.platform !== 'win32') return t.skip('drive letters are a Windows concept')
    assert.equal(pathWithin('C:\\work\\repo', 'D:\\work\\repo\\file.ts'), false)
  })
})
