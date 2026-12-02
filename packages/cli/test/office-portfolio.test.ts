import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import type { DashboardInvoke } from '@anvil/dashboard'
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
    assert.equal(load.notices.length, 1)
    assert.match(load.notices[0] ?? '', /theme/)
    assert.deepEqual(
      load.snapshot.slots.map((slot) => [slot.name, slot.status, slot.youthAcademy]),
      [
        ['anvil', 'validated', true],
        ['CountryTracker', 'unavailable', true],
        ['cannon-clash', 'not-configured', false],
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

  test('a reusable office portfolio keeps its pin across loads', async () => {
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
})
