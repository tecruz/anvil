/**
 * Office-only profile containment.
 *
 * A nested checkout, a directory link and a file probe that resolves outside the canonical
 * root must contribute no evidence. Failed in-scope reads stay visible through
 * `diagnostics.readFailures`, which doctor and plan already surface.
 */

import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'

import { buildProfile, createProfileReadBoundary, profileWarnings, walkFiles } from '@anvil/profile'

const temps: string[] = []
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function write(root: string, rel: string, content: string): void {
  const target = join(root, ...rel.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, 'utf8')
}

const VCS = { root: '', host: null, remote: null, defaultBranch: null }

function profileOf(root: string, portfolioRead: boolean) {
  return buildProfile(root, { ...VCS, root }, portfolioRead ? { portfolioRead: true } : {}).profile
}

function canEnforceDirectoryPermissions(): boolean {
  if (process.platform === 'win32' || process.getuid?.() === 0) return false
  const root = temp('anvil-profile-permission-check-')
  const blocked = join(root, 'blocked')
  mkdirSync(blocked)
  chmodSync(blocked, 0o000)
  try {
    readdirSync(blocked)
    return false
  } catch {
    return true
  } finally {
    chmodSync(blocked, 0o700)
  }
}

describe('portfolio profile boundary', () => {
  test('nested checkouts with a .git directory or file contribute no evidence', () => {
    const root = temp('anvil-profile-nested-')
    write(root, 'package.json', JSON.stringify({ name: 'host', devDependencies: { typescript: '^5' } }))
    write(root, 'nested-dir/main.tf', 'provider "aws" {}\n')
    mkdirSync(join(root, 'nested-dir', '.git'), { recursive: true })
    write(root, 'nested-file/main.tf', 'provider "google" {}\n')
    write(root, 'nested-file/.git', 'gitdir: /elsewhere\n')

    const bounded = profileOf(root, true)
    const normal = profileOf(root, false)
    assert.equal(
      bounded.stacks.some((stack) => stack.id === 'terraform'),
      false,
    )
    assert.equal(
      normal.stacks.some((stack) => stack.id === 'terraform'),
      true,
      'unmarked behavior is unchanged',
    )
    assert.equal(
      bounded.files.some((file) => file.startsWith('nested-')),
      false,
    )
  })

  test('a directory link into a sibling checkout is not traversed', (t) => {
    const root = temp('anvil-profile-link-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    const sibling = temp('anvil-profile-sibling-')
    write(sibling, 'main.tf', 'provider "aws" {}\n')
    try {
      symlinkSync(sibling, join(root, 'linked-sibling'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const bounded = profileOf(root, true)
    assert.equal(
      bounded.files.some((file) => file.startsWith('linked-sibling/')),
      false,
    )
    assert.equal(
      bounded.stacks.some((stack) => stack.id === 'terraform'),
      false,
    )
  })

  test('a probed file that resolves outside the root is not evidence', (t) => {
    const root = temp('anvil-profile-probe-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    const outside = temp('anvil-profile-outside-')
    write(outside, 'mcp.json', '{"servers":{}}\n')
    mkdirSync(join(root, '.vscode'))
    try {
      symlinkSync(join(outside, 'mcp.json'), join(root, '.vscode', 'mcp.json'))
    } catch {
      t.skip('file links are not available on this host')
      return
    }

    const boundary = createProfileReadBoundary(root)
    const { files, readFailures } = walkFiles(root, { boundary })
    assert.equal(files.includes('.vscode/mcp.json'), false)
    assert.deepEqual(readFailures, [])
  })

  test('the .vscode probe rejects a nested checkout', () => {
    const root = temp('anvil-profile-vscode-nested-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, '.vscode/mcp.json', '{"servers":{}}\n')
    write(root, '.vscode/.git', 'gitdir: /elsewhere\n')

    const { files } = walkFiles(root, { boundary: createProfileReadBoundary(root) })
    assert.equal(files.includes('.vscode/mcp.json'), false)
  })

  test('the .vscode probe rejects a directory link or junction', (t) => {
    const root = temp('anvil-profile-vscode-link-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    mkdirSync(join(root, 'member-vscode'), { recursive: true })
    write(root, 'member-vscode/mcp.json', '{"servers":{}}\n')
    try {
      symlinkSync(join(root, 'member-vscode'), join(root, '.vscode'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const { files } = walkFiles(root, { boundary: createProfileReadBoundary(root) })
    assert.equal(files.includes('.vscode/mcp.json'), false)
  })

  test('an unreadable directory is recorded as an in-scope read failure', (t) => {
    if (!canEnforceDirectoryPermissions()) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const root = temp('anvil-profile-unreadable-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'private/notes.txt', 'not evidence\n')
    chmodSync(join(root, 'private'), 0o000)
    try {
      const profile = profileOf(root, true)
      assert.deepEqual(profile.diagnostics.readFailures, [{ path: 'private/', code: 'EACCES' }])
      assert.ok(
        profileWarnings(profile).some((warning) =>
          /profile may be incomplete: could not read directory 'private\/' \(EACCES\)/.test(warning),
        ),
      )
    } finally {
      chmodSync(join(root, 'private'), 0o700)
    }
  })
})
