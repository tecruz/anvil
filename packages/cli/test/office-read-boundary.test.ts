/**
 * The Office read boundary, exercised through the real CLI.
 *
 * These tests run the source commands exactly as the Office invoker does (`doctor --json`,
 * `plan --offline --json`, `crew status --json`) with only the private marker added. The
 * unmarked CLI keeps its existing behavior and is covered by the rest of the suite.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createCliInvoker } from '../src/mcp.ts'
import { isPortfolioReadMode, PORTFOLIO_READ_MARKER } from '../src/office/environment.ts'
import { createOfficeDashboardInvoker } from '../src/office/portfolio-snapshot.ts'
import { createPortfolioGuidancePolicy } from '../src/office/read-boundary.ts'
import { createOfficeGitFixture, type OfficeGitFixture } from './helpers/office-git.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const CLI_MAIN = resolve(TEST_DIR, '..', 'src', 'main.ts')
const roots: string[] = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function isolated(): OfficeGitFixture {
  return createOfficeGitFixture(temp('anvil-office-read-git-'))
}

function withoutGuidanceOverrides(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env }
  delete copy.ANVIL_PLAYBOOKS
  delete copy.ANVIL_CONFIG_HOME
  return copy
}

function portfolioEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, [PORTFOLIO_READ_MARKER]: '1' }
}

function makeRepo(git: OfficeGitFixture['git'], directory: string): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  return directory
}

function run(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_MAIN, ...args], { cwd, env, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function jsonOf(result: { status: number | null; stdout: string; stderr: string }): {
  ok: boolean
  data?: Record<string, unknown>
  error?: { message?: string }
} {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return JSON.parse(result.stdout.trim()) as {
    ok: boolean
    data?: Record<string, unknown>
    error?: { message?: string }
  }
}

function writeClaim(repo: string, worktree: string, branch = 'main'): void {
  mkdirSync(join(repo, '.anvil'), { recursive: true })
  writeFileSync(
    join(repo, '.anvil', 'claims.json'),
    JSON.stringify({
      schemaVersion: 1,
      claims: [
        {
          key: 'local-1',
          ticket: { provider: 'local', id: '1', key: 'local-1' },
          branch,
          baseBranch: 'main',
          baseRef: 'main',
          worktreePath: worktree,
          worktreeId: null,
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }),
    'utf8',
  )
}

function unreadableDirectory(): string | null {
  if (process.platform === 'win32' || process.getuid?.() === 0) return null
  const root = temp('anvil-office-unreadable-check-')
  const blocked = join(root, 'blocked')
  mkdirSync(blocked)
  writeFileSync(join(blocked, 'file.txt'), 'secret\n', 'utf8')
  chmodSync(blocked, 0o000)
  try {
    readdirSync(blocked)
    return null
  } catch {
    return blocked
  } finally {
    chmodSync(blocked, 0o700)
  }
}

function filePermissionsEnforced(): boolean {
  if (process.platform === 'win32' || process.getuid?.() === 0) return false
  const root = temp('anvil-office-file-permission-check-')
  const file = join(root, 'file.txt')
  writeFileSync(file, 'x', 'utf8')
  chmodSync(file, 0o000)
  try {
    readFileSync(file, 'utf8')
    return false
  } catch {
    return true
  } finally {
    chmodSync(file, 0o600)
  }
}

function playbookYaml(id: string): string {
  return [
    `id: ${id}`,
    `title: ${id}`,
    'priority: 10',
    'match:',
    '  files:',
    `    - ${id}.txt`,
    'official:',
    '  docs:',
    `    - label: ${id} docs`,
    "      url: 'https://example.invalid/docs'",
    "      why: 'Boundary fixture.'",
    '',
  ].join('\n')
}

function writeSkill(root: string, name: string, technology: string): void {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    ['---', `name: ${name}`, `description: Guidance for ${technology}.`, '---', '', 'Fixture skill.', ''].join('\n'),
    'utf8',
  )
}

describe('office portfolio Git reads', () => {
  test('office reads never execute configured clean filters', () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-filter-'), 'repo'))
    writeFileSync(join(repo, 'tracked.txt'), 'unchanged\n', 'utf8')
    writeFileSync(join(repo, '.gitattributes'), 'tracked.txt filter=office-boundary\n', 'utf8')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'filter fixture')

    const script = join(repo, 'filter.cjs')
    writeFileSync(
      script,
      "const fs=require('node:fs');fs.writeFileSync('FILTER-RAN','bad');process.stdout.write(fs.readFileSync(0));",
      'utf8',
    )
    git(repo, 'config', 'filter.office-boundary.clean', `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`)
    git(repo, 'config', 'filter.office-boundary.required', 'true')
    utimesSync(join(repo, 'tracked.txt'), new Date('2020-01-01'), new Date('2020-01-01'))
    writeClaim(repo, repo)

    const marked = portfolioEnv(withoutGuidanceOverrides(env))
    const sentinel = join(repo, 'FILTER-RAN')
    for (const args of [
      ['crew', 'status', '--json'],
      ['doctor', '--json'],
      ['plan', '--offline', '--json'],
    ]) {
      const result = run(repo, args, marked)
      jsonOf(result)
      assert.equal(existsSync(sentinel), false, `${args.join(' ')} ran the configured clean filter`)
    }
  })

  test('a filter driver name containing = makes office status unknown without running it', () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-filter-equals-'), 'repo'))
    writeFileSync(join(repo, 'tracked.txt'), 'unchanged\n', 'utf8')
    writeFileSync(join(repo, '.gitattributes'), 'tracked.txt filter=foo=bar\n', 'utf8')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'filter fixture')

    const script = join(repo, 'filter.cjs')
    writeFileSync(
      script,
      "const fs=require('node:fs');fs.writeFileSync('FILTER-RAN','bad');process.stdout.write(fs.readFileSync(0));",
      'utf8',
    )
    // A valid Git subsection containing `=` cannot be written as one `-c key=value`
    // argument, so the status probe must refuse rather than leave the real driver active.
    git(repo, 'config', 'filter.foo=bar.clean', `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`)
    git(repo, 'config', 'filter.foo=bar.required', 'true')
    utimesSync(join(repo, 'tracked.txt'), new Date('2020-01-01'), new Date('2020-01-01'))
    writeClaim(repo, repo)

    const json = jsonOf(run(repo, ['crew', 'status', '--json'], portfolioEnv(withoutGuidanceOverrides(env))))
    const member = ((json.data?.crew ?? []) as Array<Record<string, unknown>>)[0]
    assert.equal(member?.statusReadOk, false)
    assert.equal(typeof member?.statusReason, 'string')
    assert.notEqual(member?.statusReason, '')
    assert.equal(existsSync(join(repo, 'FILTER-RAN')), false)
  })

  test('office reads do not execute a configured fsmonitor hook', () => {
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-fsmonitor-'), 'repo'))
    const hook = join(repo, 'monitor.cjs')
    writeFileSync(hook, "require('node:fs').writeFileSync('MONITOR-RAN','bad')", 'utf8')
    git(repo, 'config', 'core.fsmonitor', `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}`)
    writeClaim(repo, repo)

    const marked = portfolioEnv(withoutGuidanceOverrides(env))
    jsonOf(run(repo, ['crew', 'status', '--json'], marked))
    assert.equal(existsSync(join(repo, 'MONITOR-RAN')), false)
  })

  test('a failed status probe is unknown with a reason, never zero or clean', () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-status-failure-')
    const repo = makeRepo(git, join(root, 'repo'))
    const missingCheckout = join(root, 'not-a-repository')
    mkdirSync(missingCheckout)
    writeClaim(repo, missingCheckout)

    const json = jsonOf(run(repo, ['crew', 'status', '--json'], portfolioEnv(withoutGuidanceOverrides(env))))
    const member = ((json.data?.crew ?? []) as Array<Record<string, unknown>>)[0]
    assert.equal(member?.uncommitted, null)
    assert.equal(member?.statusProbe, 'unavailable')
    assert.equal(member?.statusReadOk, false)
    assert.equal(typeof member?.statusReason, 'string')
    assert.notEqual(member?.statusReason, '')
  })
})

describe('office profile and audit boundary', () => {
  test('an unreadable directory degrades doctor and makes the plan partial', (t) => {
    if (unreadableDirectory() === null) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-unreadable-'), 'repo'))
    const privateDir = join(repo, 'private')
    mkdirSync(privateDir)
    writeFileSync(join(privateDir, 'notes.txt'), 'not evidence\n', 'utf8')
    chmodSync(privateDir, 0o000)
    try {
      const marked = portfolioEnv(withoutGuidanceOverrides(env))
      const doctor = jsonOf(run(repo, ['doctor', '--json'], marked))
      const degraded = (doctor.data?.degraded ?? []) as Array<{ reason?: string }>
      assert.ok(
        degraded.some((entry) => /could not read directory 'private\/'/.test(entry.reason ?? '')),
        JSON.stringify(degraded),
      )

      const plan = jsonOf(run(repo, ['plan', '--offline', '--json'], marked))
      const warnings = (plan.data?.warnings ?? []) as string[]
      assert.ok(
        warnings.some((warning) => /could not read directory 'private\/'/.test(warning)),
        JSON.stringify(warnings),
      )
      assert.ok(warnings.length > 0, 'an unreadable directory must not produce a complete empty plan')
    } finally {
      chmodSync(privateDir, 0o700)
    }
  })

  test('an unreadable .vscode directory makes the mcp.json probe a reported read failure', (t) => {
    if (unreadableDirectory() === null) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-unreadable-vscode-'), 'repo'))
    const vscode = join(repo, '.vscode')
    mkdirSync(vscode)
    writeFileSync(join(vscode, 'mcp.json'), '{"servers":{}}\n', 'utf8')
    chmodSync(vscode, 0o000)
    try {
      const marked = portfolioEnv(withoutGuidanceOverrides(env))
      const doctor = jsonOf(run(repo, ['doctor', '--json'], marked))
      const degraded = (doctor.data?.degraded ?? []) as Array<{ reason?: string }>
      assert.ok(
        degraded.some((entry) => /could not read file '\.vscode\/mcp\.json' \(EACCES\)/.test(entry.reason ?? '')),
        JSON.stringify(degraded),
      )

      const plan = jsonOf(run(repo, ['plan', '--offline', '--json'], marked))
      const warnings = (plan.data?.warnings ?? []) as string[]
      assert.ok(
        warnings.some((warning) => /could not read file '\.vscode\/mcp\.json' \(EACCES\)/.test(warning)),
        JSON.stringify(warnings),
      )
    } finally {
      chmodSync(vscode, 0o700)
    }
  })

  test('an unreadable .gitlab/issue_templates directory is reported in doctor.degraded', (t) => {
    if (unreadableDirectory() === null) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-tracker-directory-'), 'repo'))
    const trackerDir = join(repo, '.gitlab', 'issue_templates')
    mkdirSync(trackerDir, { recursive: true })
    writeFileSync(join(trackerDir, 'bug.md'), '## Summary\n', 'utf8')
    // Removing search permission on `.gitlab` makes the template path itself unreadable,
    // which is the path safePath has to record rather than silently call "not there".
    chmodSync(join(repo, '.gitlab'), 0o000)
    try {
      const marked = portfolioEnv(withoutGuidanceOverrides(env))
      const doctor = jsonOf(run(repo, ['doctor', '--json'], marked))
      const degraded = (doctor.data?.degraded ?? []) as Array<{ reason?: string }>
      assert.ok(
        degraded.some((entry) => /could not read '\.gitlab\/' \(EACCES\)/.test(entry.reason ?? '')),
        JSON.stringify(degraded),
      )
    } finally {
      chmodSync(join(repo, '.gitlab'), 0o700)
    }
  })

  test('an unreadable tracker template is reported in doctor.degraded', (t) => {
    if (!filePermissionsEnforced()) {
      t.skip('file permissions are not enforceable on this host')
      return
    }
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-tracker-read-'), 'repo'))
    const template = join(repo, '.github', 'ISSUE_TEMPLATE', 'bug.md')
    mkdirSync(dirname(template), { recursive: true })
    writeFileSync(template, 'name: Bug\n', 'utf8')
    chmodSync(template, 0o000)
    try {
      const marked = portfolioEnv(withoutGuidanceOverrides(env))
      const doctor = jsonOf(run(repo, ['doctor', '--json'], marked))
      const degraded = (doctor.data?.degraded ?? []) as Array<{ reason?: string }>
      assert.ok(
        degraded.some((entry) =>
          /could not read '\.github\/ISSUE_TEMPLATE\/bug\.md' \(EACCES\)/.test(entry.reason ?? ''),
        ),
        JSON.stringify(degraded),
      )
    } finally {
      chmodSync(template, 0o600)
    }
  })

  test('an audit read failure becomes an Audit incomplete plan warning', (t) => {
    if (unreadableDirectory() === null) {
      t.skip('file permissions are not enforceable on this host')
      return
    }
    const { env, git } = isolated()
    const repo = makeRepo(git, join(temp('anvil-office-audit-read-'), 'repo'))
    const codeowners = join(repo, 'CODEOWNERS')
    writeFileSync(codeowners, '* @owner\n', 'utf8')
    chmodSync(codeowners, 0o000)
    try {
      const marked = portfolioEnv(withoutGuidanceOverrides(env))
      const doctor = jsonOf(run(repo, ['doctor', '--json'], marked))
      const degraded = (doctor.data?.degraded ?? []) as Array<{ reason?: string }>
      assert.ok(
        degraded.some((entry) => /could not read 'CODEOWNERS' \(EACCES\)/.test(entry.reason ?? '')),
        JSON.stringify(degraded),
      )

      const plan = jsonOf(run(repo, ['plan', '--offline', '--json'], marked))
      const warnings = (plan.data?.warnings ?? []) as string[]
      assert.ok(
        warnings.some((warning) => /^Audit incomplete: could not read 'CODEOWNERS' \(EACCES\)$/.test(warning)),
        JSON.stringify(warnings),
      )
    } finally {
      chmodSync(codeowners, 0o600)
    }
  })
})

describe('office global guidance boundary', () => {
  test('ANVIL_PLAYBOOKS inside a checkout is ignored with a notice; outside it still works', () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-playbooks-')
    const repo = makeRepo(git, join(root, 'repo'))
    writeFileSync(join(repo, 'boundary-probe.txt'), 'fixture\n', 'utf8')
    const sibling = makeRepo(git, join(root, 'sibling'))
    const unsafeDir = join(sibling, 'playbooks')
    mkdirSync(unsafeDir)
    writeFileSync(join(unsafeDir, 'boundary-probe.yaml'), playbookYaml('boundary-probe'), 'utf8')

    const base = portfolioEnv(withoutGuidanceOverrides(env))
    const unsafe = jsonOf(run(repo, ['plan', '--offline', '--json'], { ...base, ANVIL_PLAYBOOKS: unsafeDir }))
    const unsafePlaybooks = (unsafe.data?.playbooks ?? []) as Array<{ id?: string }>
    const unsafeWarnings = (unsafe.data?.warnings ?? []) as string[]
    assert.equal(
      unsafePlaybooks.some((playbook) => playbook.id === 'boundary-probe'),
      false,
    )
    assert.ok(
      unsafeWarnings.some((warning) =>
        /Global guidance ignored: ANVIL_PLAYBOOKS .*Git checkout or worktree/.test(warning),
      ),
      JSON.stringify(unsafeWarnings),
    )

    const safeDir = join(root, 'safe-playbooks')
    mkdirSync(safeDir)
    writeFileSync(join(safeDir, 'boundary-probe.yaml'), playbookYaml('boundary-probe'), 'utf8')
    const safe = jsonOf(run(repo, ['plan', '--offline', '--json'], { ...base, ANVIL_PLAYBOOKS: safeDir }))
    const safePlaybooks = (safe.data?.playbooks ?? []) as Array<{ id?: string }>
    const safeWarnings = (safe.data?.warnings ?? []) as string[]
    assert.equal(
      safePlaybooks.some((playbook) => playbook.id === 'boundary-probe'),
      true,
    )
    assert.equal(
      safeWarnings.some((warning) => warning.includes('Global guidance ignored')),
      false,
    )
  })

  test('ANVIL_CONFIG_HOME inside a checkout supplies no playbook or skill guidance', () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-config-home-')
    const repo = makeRepo(git, join(root, 'repo'))
    writeFileSync(join(repo, 'boundary-probe.txt'), 'fixture\n', 'utf8')
    const sibling = makeRepo(git, join(root, 'sibling'))

    const installGuidance = (configHome: string): void => {
      const playbooks = join(configHome, '.anvil', 'playbooks')
      mkdirSync(playbooks, { recursive: true })
      writeFileSync(join(playbooks, 'boundary-probe.yaml'), playbookYaml('boundary-probe'), 'utf8')
      writeSkill(join(configHome, '.agents', 'skills'), 'boundary-skill', 'boundary probe guidance')
    }

    installGuidance(sibling)
    const base = portfolioEnv(withoutGuidanceOverrides(env))
    const unsafe = jsonOf(run(repo, ['plan', '--offline', '--json'], { ...base, ANVIL_CONFIG_HOME: sibling }))
    const unsafePlaybooks = (unsafe.data?.playbooks ?? []) as Array<{ id?: string }>
    const unsafeWarnings = (unsafe.data?.warnings ?? []) as string[]
    const unsafeText = JSON.stringify(unsafe.data)
    assert.equal(
      unsafePlaybooks.some((playbook) => playbook.id === 'boundary-probe'),
      false,
    )
    assert.equal(unsafeText.includes('boundary-skill'), false)
    assert.ok(
      unsafeWarnings.some((warning) =>
        /Global guidance ignored: ANVIL_CONFIG_HOME .*Git checkout or worktree/.test(warning),
      ),
      JSON.stringify(unsafeWarnings),
    )

    const safeHome = join(root, 'safe-config-home')
    installGuidance(safeHome)
    const safe = jsonOf(run(repo, ['plan', '--offline', '--json'], { ...base, ANVIL_CONFIG_HOME: safeHome }))
    const safePlaybooks = (safe.data?.playbooks ?? []) as Array<{ id?: string }>
    const safeWarnings = (safe.data?.warnings ?? []) as string[]
    assert.equal(
      safePlaybooks.some((playbook) => playbook.id === 'boundary-probe'),
      true,
    )
    assert.equal(JSON.stringify(safe.data).includes('boundary-skill'), true)
    assert.equal(
      safeWarnings.some((warning) => warning.includes('Global guidance ignored')),
      false,
    )
  })

  test('a skill file link into a checkout is ignored with a notice', (t) => {
    const { env, git } = isolated()
    const root = temp('anvil-office-skill-link-')
    const repo = makeRepo(git, join(root, 'repo'))
    writeFileSync(join(repo, 'boundary-probe.txt'), 'fixture\n', 'utf8')

    const safeDir = join(root, 'safe-playbooks')
    mkdirSync(safeDir)
    writeFileSync(join(safeDir, 'boundary-probe.yaml'), playbookYaml('boundary-probe'), 'utf8')

    // The target lives in the checkout, but the skill root and the SKILL.md link do not.
    const target = join(repo, 'GUIDANCE.md')
    writeFileSync(
      target,
      [
        '---',
        'name: boundary-linked',
        'description: Guidance for a boundary probe.',
        '---',
        '',
        'Fixture skill.',
        '',
      ].join('\n'),
      'utf8',
    )
    const skillDir = join(env.HOME as string, '.agents', 'skills', 'boundary-linked')
    mkdirSync(skillDir, { recursive: true })
    try {
      symlinkSync(target, join(skillDir, 'SKILL.md'), 'file')
    } catch {
      t.skip('file links are not available on this host')
      return
    }

    const marked = { ...portfolioEnv(withoutGuidanceOverrides(env)), ANVIL_PLAYBOOKS: safeDir }
    const plan = jsonOf(run(repo, ['plan', '--offline', '--json'], marked))
    const warnings = (plan.data?.warnings ?? []) as string[]
    assert.ok(
      warnings.some((warning) =>
        /Global guidance ignored: skill file 'boundary-linked' .*Git checkout or worktree/.test(warning),
      ),
      JSON.stringify(warnings),
    )

    const suggestions = (plan.data?.suggestions ?? []) as Array<Record<string, unknown>>
    assert.equal(
      suggestions.some((suggestion) => JSON.stringify(suggestion).includes('boundary-linked')),
      false,
      'the linked skill must not contribute guidance',
    )
  })

  test('a skill directory link into a checkout is reported and not read', (t) => {
    const { env, git } = isolated()
    const root = temp('anvil-office-skill-dir-link-')
    const repo = makeRepo(git, join(root, 'repo'))
    writeFileSync(join(repo, 'boundary-probe.txt'), 'fixture\n', 'utf8')

    const safeDir = join(root, 'safe-playbooks')
    mkdirSync(safeDir)
    writeFileSync(join(safeDir, 'boundary-probe.yaml'), playbookYaml('boundary-probe'), 'utf8')

    // The skill directory lives in the checkout; only a link to it sits in the skill root.
    writeSkill(join(repo, 'linked-skills'), 'boundary-dir-linked', 'boundary probe')
    const skillRoot = join(env.HOME as string, '.agents', 'skills')
    mkdirSync(skillRoot, { recursive: true })
    try {
      symlinkSync(
        join(repo, 'linked-skills', 'boundary-dir-linked'),
        join(skillRoot, 'boundary-dir-linked'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const marked = { ...portfolioEnv(withoutGuidanceOverrides(env)), ANVIL_PLAYBOOKS: safeDir }
    const plan = jsonOf(run(repo, ['plan', '--offline', '--json'], marked))
    const warnings = (plan.data?.warnings ?? []) as string[]
    assert.ok(
      warnings.some((warning) =>
        /Global guidance ignored: skill file 'boundary-dir-linked' .*Git checkout or worktree/.test(warning),
      ),
      JSON.stringify(warnings),
    )
    const suggestions = (plan.data?.suggestions ?? []) as Array<Record<string, unknown>>
    assert.equal(
      suggestions.some((suggestion) => JSON.stringify(suggestion).includes('boundary-dir-linked')),
      false,
      'the linked skill must not contribute guidance',
    )
  })

  test('a playbook YAML link into a checkout is reported and not read', (t) => {
    const { env, git } = isolated()
    const root = temp('anvil-office-playbook-link-')
    const repo = makeRepo(git, join(root, 'repo'))
    writeFileSync(join(repo, 'boundary-probe.txt'), 'fixture\n', 'utf8')

    const target = join(repo, 'boundary-probe.yaml')
    writeFileSync(target, playbookYaml('boundary-probe'), 'utf8')
    const safeDir = join(root, 'safe-playbooks')
    mkdirSync(safeDir)
    try {
      symlinkSync(target, join(safeDir, 'boundary-probe.yaml'), 'file')
    } catch {
      t.skip('file links are not available on this host')
      return
    }

    const marked = { ...portfolioEnv(withoutGuidanceOverrides(env)), ANVIL_PLAYBOOKS: safeDir }
    const plan = jsonOf(run(repo, ['plan', '--offline', '--json'], marked))
    const warnings = (plan.data?.warnings ?? []) as string[]
    assert.ok(
      warnings.some((warning) =>
        /Global guidance ignored: playbook file 'boundary-probe\.yaml' .*Git checkout or worktree/.test(warning),
      ),
      JSON.stringify(warnings),
    )
    const playbooks = (plan.data?.playbooks ?? []) as Array<{ id?: string }>
    assert.equal(
      playbooks.some((playbook) => playbook.id === 'boundary-probe'),
      false,
      'the linked playbook must not be loaded',
    )
  })
})

describe('office guidance physical resolution', () => {
  test('an absolute link-then-.. alias is judged by the path the platform will read', (t) => {
    const { env, git } = isolated()
    const root = temp('anvil-office-alias-')
    const repo = makeRepo(git, join(root, 'repo'))
    writeFileSync(join(repo, 'boundary-probe.txt'), 'fixture\n', 'utf8')
    mkdirSync(join(repo, 'nested'))
    mkdirSync(join(repo, 'playbooks'))
    writeFileSync(join(repo, 'playbooks', 'boundary-probe.yaml'), playbookYaml('boundary-probe'), 'utf8')
    const link = join(root, 'link')
    try {
      symlinkSync(join(repo, 'nested'), link, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const alias = `${link}/../playbooks`
    const base = portfolioEnv(withoutGuidanceOverrides(env))

    if (process.platform === 'win32') {
      // Win32 collapses `link/..` lexically before the link is resolved, so this alias is
      // <root>/playbooks, not <repo>/playbooks. The lexical target is outside every
      // checkout, so the policy allows it, and the loader reads that same lexical path.
      mkdirSync(join(root, 'playbooks'))
      writeFileSync(join(root, 'playbooks', 'lexical-probe.yaml'), playbookYaml('lexical-probe'), 'utf8')
      writeFileSync(join(repo, 'lexical-probe.txt'), 'fixture\n', 'utf8')
      const json = jsonOf(run(repo, ['plan', '--offline', '--json'], { ...base, ANVIL_PLAYBOOKS: alias }))
      const playbooks = (json.data?.playbooks ?? []) as Array<{ id?: string }>
      const warnings = (json.data?.warnings ?? []) as string[]
      assert.equal(
        playbooks.some((playbook) => playbook.id === 'lexical-probe'),
        true,
        'the alias must be read as its lexical path',
      )
      assert.equal(
        playbooks.some((playbook) => playbook.id === 'boundary-probe'),
        false,
        'the checkout copy behind the link must not be read',
      )
      assert.equal(
        warnings.some((warning) => warning.includes('Global guidance ignored')),
        false,
        JSON.stringify(warnings),
      )
      return
    }

    // POSIX resolves the link first: lexically this is <root>/playbooks (outside the
    // checkout), but physically it is <repo>/playbooks.
    const json = jsonOf(run(repo, ['plan', '--offline', '--json'], { ...base, ANVIL_PLAYBOOKS: alias }))
    const playbooks = (json.data?.playbooks ?? []) as Array<{ id?: string }>
    const warnings = (json.data?.warnings ?? []) as string[]
    assert.equal(
      playbooks.some((playbook) => playbook.id === 'boundary-probe'),
      false,
    )
    assert.ok(
      warnings.some((warning) => /Global guidance ignored: ANVIL_PLAYBOOKS .*Git checkout or worktree/.test(warning)),
      JSON.stringify(warnings),
    )
  })

  test('a cwd-relative link-then-.. alias is rejected before it is read when the read path is inside', (t) => {
    const { git } = isolated()
    const root = temp('anvil-office-alias-relative-')
    const repo = makeRepo(git, join(root, 'repo'))
    mkdirSync(join(repo, 'nested'))
    mkdirSync(join(repo, 'playbooks'))
    try {
      symlinkSync(join(repo, 'nested'), join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const policy = createPortfolioGuidancePolicy({
      cwd: root,
      env: {
        ANVIL_CONFIG_HOME: join(root, 'config-home'),
        ANVIL_PLAYBOOKS: 'link/../playbooks',
      },
    })

    if (process.platform === 'win32') {
      // Win32 collapses `link/..` lexically, so the read path is <root>/playbooks, which is
      // outside every checkout and therefore allowed. A lexical path inside the checkout is
      // still rejected.
      assert.equal(policy.isAllowedPath('link/../playbooks', root), true)
      assert.equal(
        policy.notices.some((notice) => notice.includes('ANVIL_PLAYBOOKS')),
        false,
        JSON.stringify(policy.notices),
      )
      assert.equal(policy.isAllowedPath(join('repo', 'nested', '..', 'playbooks'), root), false)
      return
    }

    assert.equal(policy.isAllowedPath('link/../playbooks', root), false)
    assert.ok(
      policy.notices.some((notice) => notice.includes('ANVIL_PLAYBOOKS')),
      JSON.stringify(policy.notices),
    )
  })

  test('an unreadable ancestry probe rejects guidance instead of allowing it', (t) => {
    if (unreadableDirectory() === null) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const { git } = isolated()
    const root = temp('anvil-office-guidance-unreadable-')
    const repo = makeRepo(git, join(root, 'repo'))
    const blocked = join(repo, 'blocked')
    mkdirSync(blocked)
    chmodSync(blocked, 0o000)
    try {
      const policy = createPortfolioGuidancePolicy({
        cwd: root,
        env: {
          ANVIL_CONFIG_HOME: join(root, 'config-home'),
          ANVIL_PLAYBOOKS: join(blocked, 'playbooks'),
        },
      })
      assert.equal(policy.isAllowedPath(join(blocked, 'playbooks'), root), false)
      assert.ok(
        policy.notices.some((notice) => notice.includes('ANVIL_PLAYBOOKS')),
        JSON.stringify(policy.notices),
      )
    } finally {
      chmodSync(blocked, 0o700)
    }
  })

  test('a lexical .. path inside a checkout is rejected with a notice', () => {
    const { git } = isolated()
    const root = temp('anvil-office-alias-lexical-')
    const repo = makeRepo(git, join(root, 'repo'))
    mkdirSync(join(repo, 'nested'))
    mkdirSync(join(repo, 'playbooks'))
    const alias = join('repo', 'nested', '..', 'playbooks')

    const policy = createPortfolioGuidancePolicy({
      cwd: root,
      env: {
        ANVIL_CONFIG_HOME: join(root, 'config-home'),
        ANVIL_PLAYBOOKS: alias,
      },
    })
    assert.equal(policy.isAllowedPath(alias, root), false)
    assert.ok(
      policy.notices.some((notice) => notice.includes('ANVIL_PLAYBOOKS')),
      JSON.stringify(policy.notices),
    )
  })
})

describe('office plan replay', () => {
  test('the same argv, cwd and environment with unchanged inputs returns the same suggestion ids', () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-replay-')
    const repo = makeRepo(git, join(root, 'repo'))
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'replay', scripts: { test: 'node --test' } }),
      'utf8',
    )
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'index.ts'), 'export const value = 1\n', 'utf8')
    const marked = portfolioEnv(withoutGuidanceOverrides(env))

    const ids = (): string[] => {
      const plan = jsonOf(run(repo, ['plan', '--offline', '--json'], marked))
      return ((plan.data?.suggestions ?? []) as Array<{ id?: string }>).map((suggestion) => suggestion.id ?? '')
    }

    const first = ids()
    assert.ok(first.length > 0, 'the replay fixture must produce at least one suggestion')
    assert.deepEqual(first, ids())
  })
})

describe('office read marker', () => {
  test('the office invoker sets the marker and the normal invoker does not', async () => {
    const dir = temp('anvil-office-invoker-')
    const stub = join(dir, 'stub.mjs')
    writeFileSync(
      stub,
      'process.stdout.write(JSON.stringify({ok:true,data:{marker:process.env.ANVIL_INTERNAL_PORTFOLIO_READ??null}}))',
      'utf8',
    )
    const saved = process.argv[1]
    try {
      process.argv[1] = stub
      const officeResult = await createOfficeDashboardInvoker({ PATH: process.env.PATH })(['ignored'], dir)
      const normalResult = await createCliInvoker({ env: { PATH: process.env.PATH } })(['ignored'], dir)
      assert.equal((JSON.parse(officeResult.stdout) as { data: { marker: string | null } }).data.marker, '1')
      assert.equal((JSON.parse(normalResult.stdout) as { data: { marker: string | null } }).data.marker, null)
    } finally {
      if (saved === undefined) process.argv.splice(1, 1)
      else process.argv[1] = saved
    }
  })

  test('only the private marker value enables portfolio mode', () => {
    assert.equal(isPortfolioReadMode({ [PORTFOLIO_READ_MARKER]: '1' }), true)
    assert.equal(isPortfolioReadMode({ [PORTFOLIO_READ_MARKER]: '0' }), false)
    assert.equal(isPortfolioReadMode({}), false)
  })
})
