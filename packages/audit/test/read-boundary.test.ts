/**
 * Office-only audit read failures.
 *
 * A file the engine cannot read is not evidence of absence. In portfolio mode the failure
 * becomes a degraded reason, which the existing plan warning path turns into
 * `Audit incomplete: ...`.
 */

import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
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

function finding(report: ReturnType<typeof audit>, id: string) {
  return report.findings.find((entry) => entry.id === id)
}

function canLinkFiles(): boolean {
  const root = temp('anvil-audit-link-check-')
  const target = join(root, 'target')
  const link = join(root, 'link')
  writeFileSync(target, 'x', 'utf8')
  try {
    symlinkSync(target, link, 'file')
    return true
  } catch {
    return false
  }
}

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

  test('outside file links supply no agent-config evidence in portfolio mode only', (t) => {
    if (!canLinkFiles()) {
      t.skip('file links are not available on this host')
      return
    }
    const root = temp('anvil-audit-link-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    const outside = temp('anvil-audit-link-outside-')
    write(outside, 'cursor.txt', 'npm run ghost-cursor\n')
    write(outside, 'copilot.txt', 'npm run ghost-copilot\n')
    mkdirSync(join(root, '.github'), { recursive: true })
    symlinkSync(join(outside, 'cursor.txt'), join(root, '.cursorrules'), 'file')
    symlinkSync(join(outside, 'copilot.txt'), join(root, '.github', 'copilot-instructions.md'), 'file')

    const profile = buildProfile(root, { ...VCS, root }).profile
    const normal = JSON.stringify(finding(audit(profile), 'AGENT_CONFIG'))
    assert.match(normal, /ghost-cursor/)
    assert.match(normal, /ghost-copilot/)

    const bounded = JSON.stringify(finding(audit(profile, { portfolioRead: true }), 'AGENT_CONFIG'))
    assert.doesNotMatch(bounded, /ghost-cursor/)
    assert.doesNotMatch(bounded, /ghost-copilot/)
  })

  test('a nested checkout supplies no agent-config evidence in portfolio mode only', () => {
    const root = temp('anvil-audit-nested-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, '.opencode/.git', 'gitdir: /elsewhere\n')
    write(root, '.opencode/commands/stale.md', 'npm run ghost-nested\n')

    const profile = buildProfile(root, { ...VCS, root }).profile
    const normal = JSON.stringify(finding(audit(profile), 'AGENT_CONFIG'))
    assert.match(normal, /ghost-nested/)

    const marked = audit(profile, { portfolioRead: true })
    const bounded = JSON.stringify(finding(marked, 'AGENT_CONFIG'))
    assert.doesNotMatch(bounded, /ghost-nested/)
    assert.equal(
      marked.degraded.some((entry) => entry.reason.includes('.opencode')),
      false,
      'a nested checkout is skipped silently, not reported as a failed read',
    )
  })

  test('a link into a nested checkout is unknown, not a stale reference, in portfolio mode', () => {
    const root = temp('anvil-audit-nested-ref-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'CLAUDE.md', '[nested](nested/doc.md)\n[missing](missing/doc.md)\n')
    write(root, 'nested/.git', 'gitdir: /elsewhere\n')
    write(root, 'nested/doc.md', '# nested\n')

    const profile = buildProfile(root, { ...VCS, root }).profile
    const normal = JSON.stringify(finding(audit(profile), 'AGENT_CONFIG'))
    assert.doesNotMatch(normal, /nested\/doc\.md/)
    assert.match(normal, /missing\/doc\.md/, 'unmarked behavior still reports genuinely missing paths')

    const marked = audit(profile, { portfolioRead: true })
    const bounded = JSON.stringify(finding(marked, 'AGENT_CONFIG'))
    assert.doesNotMatch(bounded, /nested\/doc\.md/, 'an excluded path is not negative evidence')
    assert.match(bounded, /missing\/doc\.md/, 'a missing in-scope path is still a stale reference')
    assert.equal(
      marked.degraded.some((entry) => entry.reason.includes('nested')),
      false,
      'a nested checkout is skipped silently, not reported as a failed read',
    )
  })

  test('a link through an outside directory link is unknown, not a stale reference, in portfolio mode', (t) => {
    const root = temp('anvil-audit-outside-ref-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'CLAUDE.md', '[outside](linked/doc.md)\n[missing](missing/doc.md)\n')
    const outside = temp('anvil-audit-outside-ref-target-')
    write(outside, 'doc.md', '# outside\n')
    try {
      symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const profile = buildProfile(root, { ...VCS, root }).profile
    const normal = JSON.stringify(finding(audit(profile), 'AGENT_CONFIG'))
    assert.doesNotMatch(normal, /linked\/doc\.md/)
    assert.match(normal, /missing\/doc\.md/)

    const marked = audit(profile, { portfolioRead: true })
    const bounded = JSON.stringify(finding(marked, 'AGENT_CONFIG'))
    assert.doesNotMatch(bounded, /linked\/doc\.md/, 'a link out of the root is not negative evidence')
    assert.match(bounded, /missing\/doc\.md/, 'a missing in-scope path is still a stale reference')
    assert.equal(
      marked.degraded.some((entry) => entry.reason.includes('linked')),
      false,
      'an outside link is skipped silently, not reported as a failed read',
    )
  })

  test('a glob that matched only excluded files is not a no-match finding in portfolio mode', () => {
    const root = temp('anvil-audit-nested-glob-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'opencode.json', JSON.stringify({ instructions: ['nested/**/*.md', 'missing/**/*.md'] }))
    write(root, 'CLAUDE.md', '[missing](missing/doc.md)\n')
    write(root, 'nested/.git', 'gitdir: /elsewhere\n')
    write(root, 'nested/doc.md', '# nested\n')

    const profile = buildProfile(root, { ...VCS, root }).profile
    const normal = JSON.stringify(finding(audit(profile), 'AGENT_CONFIG'))
    assert.doesNotMatch(normal, /nested\/\*\*\/\*\.md\\" matches no tracked file/)
    assert.match(normal, /missing\/\*\*\/\*\.md\\" matches no tracked file/)

    const marked = audit(profile, { portfolioRead: true })
    const bounded = JSON.stringify(finding(marked, 'AGENT_CONFIG'))
    assert.doesNotMatch(bounded, /matches no tracked file/, 'an excluded match is unknown, not absent')
    assert.match(bounded, /missing\/doc\.md/, 'the rule still reports a genuinely missing reference')
  })
})
