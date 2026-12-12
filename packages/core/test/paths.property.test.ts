import assert from 'node:assert/strict'
import { join, sep } from 'node:path'
import { describe, test } from 'node:test'
import { pathWithin } from '../src/paths.ts'

/**
 * A seeded property pass over the containment boundary.
 *
 * The table tests pin the cases a person thought of. This one pins the invariants for
 * inputs nobody would write by hand: a fixed seed makes a failure reproducible, and the
 * generated strings include separators, dot segments and non-ASCII text.
 */
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALPHABET = ['a', 'b', 'src', '..', '.', '', 'é', 'package', 'x-y', 'UPPER', 'nested']
// No dot segments here: `foo/..` normalizes away, so a "sibling" of it is a different
// question than the one this test asks.
const PLAIN = ['a', 'b', 'src', 'é', 'package', 'x-y', 'UPPER', 'nested']

function randomFrom(random: () => number, segments: number, alphabet: string[]): string {
  const parts: string[] = []
  for (let i = 0; i < segments; i++) parts.push(alphabet[Math.floor(random() * alphabet.length)] as string)
  return parts.join(sep)
}

function randomPath(random: () => number, segments: number): string {
  return randomFrom(random, segments, ALPHABET)
}

describe('pathWithin properties (seeded)', () => {
  const random = mulberry32(0x5eed)

  test('a path is always within itself', () => {
    for (let i = 0; i < 200; i++) {
      const path = randomPath(random, 1 + Math.floor(random() * 5))
      assert.equal(pathWithin(path, path), true, `not reflexive: ${JSON.stringify(path)}`)
    }
  })

  test('an appended descendant is within, and a suffixed sibling is not', () => {
    for (let i = 0; i < 200; i++) {
      const root = randomFrom(random, 1 + Math.floor(random() * 4), PLAIN)
      const child = join(root, randomFrom(random, 1 + Math.floor(random() * 3), PLAIN))
      assert.equal(pathWithin(root, child), true, `descendant refused: ${root} -> ${child}`)
      assert.equal(pathWithin(root, `${root}-sibling`), false, `sibling admitted: ${root} -> ${root}-sibling`)
    }
  })

  test('arbitrary input never throws and always answers a boolean', () => {
    for (let i = 0; i < 500; i++) {
      const a = randomPath(random, Math.floor(random() * 6))
      const b = randomPath(random, Math.floor(random() * 6))
      assert.equal(typeof pathWithin(a, b), 'boolean', `not a boolean for ${JSON.stringify([a, b])}`)
    }
  })
})
