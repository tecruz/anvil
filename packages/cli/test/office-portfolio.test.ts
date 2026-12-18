import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import type { DashboardInvoke } from '@anvil/dashboard'
import { readOfficeConfig } from '../src/office/config.ts'
import { createOfficePortfolio, loadOfficePortfolio } from '../src/office/portfolio-snapshot.ts'
import { createOfficeGitFixture, type OfficeGitFixture } from './helpers/office-git.ts'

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
  return createOfficeGitFixture(temp('anvil-office-git-env-'))
}

function makeRepo(git: OfficeGitFixture['git'], directory: string, origin: string): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main')
  git(directory, 'config', 'user.email', 'test@example.com')
  git(directory, 'config', 'user.name', 'Test')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  git(directory, 'remote', 'add', 'origin', origin)
  return directory
}

function writeOffice(configHome: string, value: unknown): void {
  mkdirSync(configHome, { recursive: true })
  writeFileSync(join(configHome, 'office.json'), JSON.stringify(value), 'utf8')
}

function envelope(data: unknown): { exitCode: number; stdout: string; stderr: string } {
  return { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' }
}

describe('office portfolio join', () => {
  test('office portfolio joins config marks, slot validation and a snapshot', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-portfolio-')
    const checkout = makeRepo(git, join(root, 'anvil'), 'https://github.com/tecruz/anvil.git')
    const missing = join(root, 'missing tracker')
    const configHome = join(root, 'config')
    writeOffice(configHome, {
      version: 1,
      slots: { anvil: checkout, CountryTracker: missing },
      youthAcademy: ['anvil', 'CountryTracker'],
      theme: 'Bad_Theme',
    })

    const calls: Array<{ args: string[]; cwd: string }> = []
    const invoke: DashboardInvoke = async (args, cwd) => {
      calls.push({ args: [...args], cwd })
      if (args[0] === 'doctor') return envelope({ grade: 'F', degraded: ['audit'] })
      if (args[0] === 'plan') return envelope({ warnings: ['partial'], suggestions: [] })
      return envelope({ crew: [{ key: 'local-1', agentAlive: null }] })
    }

    const load = await loadOfficePortfolio({
      configHome,
      env,
      invoke,
      now: () => new Date('2026-12-02T08:00:00.000Z'),
    })

    assert.equal(load.fileState, 'loaded')
    assert.equal(load.config.themeId, null)
    assert.ok(
      load.notices.some((notice) => /theme/.test(notice)),
      load.notices.join(' '),
    )
    assert.ok(
      load.notices.some((notice) => /version 1 is deprecated/.test(notice)),
      load.notices.join(' '),
    )
    // Exactly the slots the document named: a v1 file no longer implies the other two.
    assert.deepEqual(
      load.snapshot.slots.map((slot) => [slot.name, slot.status, slot.youthAcademy]),
      [
        ['anvil', 'validated', true],
        ['CountryTracker', 'unavailable', true],
      ],
    )
    assert.equal(calls.length, 3)
    assert.equal(
      calls.every((call) => call.cwd === realpathSync.native(checkout)),
      true,
    )
    assert.deepEqual(load.snapshot.slots[0]?.sources.plan.argv, ['plan', '--offline', '--json'])
    assert.equal(load.snapshot.snapshotAt, '2026-12-02T08:00:00.000Z')
  })

  test('a reusable office portfolio keeps its startup config across loads', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-portfolio-pin-')
    const first = makeRepo(git, join(root, 'first'), 'https://github.com/tecruz/anvil')
    const second = makeRepo(git, join(root, 'second'), 'https://github.com/tecruz/anvil')
    const configHome = join(root, 'config')
    writeOffice(configHome, { version: 1, slots: { anvil: first } })

    const portfolio = createOfficePortfolio({
      configHome,
      env,
      invoke: async (args) => envelope(args[0] === 'crew' ? { crew: [] } : {}),
      now: () => new Date('2026-12-02T08:00:00.000Z'),
    })
    const firstLoad = await portfolio.load()
    assert.equal(firstLoad.snapshot.slots[0]?.canonicalRoot, realpathSync.native(first))

    writeOffice(configHome, { version: 1, slots: { anvil: second } })
    const secondLoad = await portfolio.load()
    assert.equal(secondLoad.snapshot.slots[0]?.canonicalRoot, realpathSync.native(first))
  })

  test('a reusable office portfolio reads office.json once and keeps roots, marks, theme and notices', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-portfolio-config-')
    const checkout = makeRepo(git, join(root, 'anvil'), 'https://github.com/tecruz/anvil.git')
    const replacement = join(root, 'replacement')
    const configHome = join(root, 'config')
    writeOffice(configHome, {
      version: 1,
      slots: { anvil: checkout },
      youthAcademy: ['anvil'],
      theme: 'Bad_Theme',
    })

    let reads = 0
    const portfolio = createOfficePortfolio({
      configHome,
      env,
      readConfig: (readOptions) => {
        reads += 1
        return readOfficeConfig(readOptions)
      },
      invoke: async (args) => envelope(args[0] === 'crew' ? { crew: [] } : {}),
      now: () => new Date('2026-12-02T08:00:00.000Z'),
    })

    const first = await portfolio.load()
    assert.equal(reads, 1)
    const startup = {
      roots: first.snapshot.slots.map((slot) => [slot.name, slot.configuredRoot]),
      marks: first.snapshot.slots.map((slot) => [slot.name, slot.youthAcademy]),
      themeId: first.snapshot.themeId,
      notices: first.snapshot.notices,
    }
    assert.deepEqual(startup.roots, [['anvil', checkout]])
    assert.deepEqual(startup.marks, [['anvil', true]])
    assert.equal(startup.themeId, null)
    assert.ok(
      startup.notices.some((notice) => /theme/.test(notice)),
      startup.notices.join(' '),
    )

    writeOffice(configHome, {
      version: 1,
      slots: { anvil: replacement },
      youthAcademy: ['CountryTracker'],
      theme: 'club-2',
    })
    const rewritten = await portfolio.load()
    rmSync(join(configHome, 'office.json'))
    const deleted = await portfolio.load()

    for (const load of [rewritten, deleted]) {
      assert.equal(reads, 1)
      assert.equal(load.fileState, 'loaded')
      assert.deepEqual(
        load.snapshot.slots.map((slot) => [slot.name, slot.configuredRoot]),
        startup.roots,
      )
      assert.deepEqual(
        load.snapshot.slots.map((slot) => [slot.name, slot.youthAcademy]),
        startup.marks,
      )
      assert.equal(load.snapshot.themeId, startup.themeId)
      assert.deepEqual(load.snapshot.notices, startup.notices)
      assert.deepEqual(load.notices, startup.notices)
    }
  })
})
