/**
 * Office-only audit read failures.
 *
 * A file the engine cannot read is not evidence of absence. In portfolio mode the failure
 * becomes a degraded reason, which the existing plan warning path turns into
 * `Audit incomplete: ...`.
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'

import { audit } from '@anvil/audit'
import { buildProfile } from '@anvil/profile'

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

function canEnforceFilePermissions(): boolean {
  if (process.platform === 'win32' || process.getuid?.() === 0) return false
  const root = temp('anvil-audit-permission-check-')
  const file = join(root, 'file.txt')
  writeFileSync(file, 'x', 'utf8')
  chmodSync(file, 0o000)
  try {
    // Node's read is enough to prove the host enforces the mode bit.
    readFileSync(file, 'utf8')
    return false
  } catch {
    return true
  } finally {
    chmodSync(file, 0o600)
  }
}

describe('portfolio audit boundary', () => {
  test('a failed in-scope read is degraded only in portfolio mode', (t) => {
    if (!canEnforceFilePermissions()) {
      t.skip('file permissions are not enforceable on this host')
      return
    }
    const root = temp('anvil-audit-read-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'CODEOWNERS', '* @owner\n')
    const profile = buildProfile(root, { ...VCS, root }).profile
    chmodSync(join(root, 'CODEOWNERS'), 0o000)
    try {
      const bounded = audit(profile, { portfolioRead: true })
      assert.ok(
        bounded.degraded.some((entry) => entry.reason === "could not read 'CODEOWNERS' (EACCES)"),
        JSON.stringify(bounded.degraded),
      )
      const normal = audit(profile)
      assert.equal(
        normal.degraded.some((entry) => entry.reason.includes('CODEOWNERS')),
        false,
        'unmarked audits keep their existing behavior',
      )
    } finally {
      chmodSync(join(root, 'CODEOWNERS'), 0o600)
    }
  })
})
