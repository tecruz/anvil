import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import {
  dashboardViewPreference,
  OFFICE_CONFIG_MAX_BYTES,
  officeConfigHomeFromEnv,
  readOfficeConfig,
} from '../src/office/config.ts'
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

function makeRepo(git: OfficeGitFixture['git'], directory: string): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main')
  git(directory, 'config', 'user.email', 'test@example.com')
  git(directory, 'config', 'user.name', 'Test')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  return directory
}

function writeOffice(configHome: string, value: unknown): void {
  mkdirSync(configHome, { recursive: true })
  writeFileSync(join(configHome, 'office.json'), JSON.stringify(value), 'utf8')
}

function writeOfficeBytes(configHome: string, bytes: Buffer): void {
  mkdirSync(configHome, { recursive: true })
  writeFileSync(join(configHome, 'office.json'), bytes)
}

function paddedJson(bytes: number): Buffer {
  const base = Buffer.from(JSON.stringify({ version: 1, slots: {}, youthAcademy: [] }), 'utf8')
  assert.ok(base.length <= bytes)
  return Buffer.concat([base, Buffer.alloc(bytes - base.length, 0x20)])
}

function emptyConfig(): {
  version: 2
  slots: Array<{ id: string; root: string; repo: string | null }>
  youthAcademy: string[]
  themeId: null
  defaultView: 'single'
} {
  return { version: 2, slots: [], youthAcademy: [], themeId: null, defaultView: 'single' }
}

describe('office config', () => {
  test('office config treats a missing file as normal', () => {
    const result = readOfficeConfig({ configHome: temp('anvil-office-missing-') })
    assert.equal(result.fileState, 'missing')
    assert.deepEqual(result.config, emptyConfig())
    assert.deepEqual(result.notices, [])
  })

  test('office config accepts the closed v2 schema and absolute slot roots', () => {
    const home = temp('anvil-office-valid-')
    const slots = [
      { id: 'main', root: join(home, 'anvil'), repo: 'tecruz/anvil' },
      { id: 'tracker', root: join(home, 'CountryTracker'), repo: 'tecruz/CountryTracker' },
      { id: 'clash', root: join(home, 'cannon clash with spaces') },
    ]
    writeOffice(home, {
      version: 2,
      slots,
      theme: 'grass-2',
      youthAcademy: ['main', 'clash'],
    })

    const result = readOfficeConfig({ configHome: home })
    assert.equal(result.fileState, 'loaded')
    assert.deepEqual(result.notices, [])
    assert.deepEqual(result.config, {
      version: 2,
      slots: [
        { id: 'main', root: join(home, 'anvil'), repo: 'tecruz/anvil' },
        { id: 'tracker', root: join(home, 'CountryTracker'), repo: 'tecruz/CountryTracker' },
        { id: 'clash', root: join(home, 'cannon clash with spaces'), repo: null },
      ],
      youthAcademy: ['main', 'clash'],
      themeId: 'grass-2',
      defaultView: 'single',
    })
  })

  test('a version 1 document keeps working, maps to version 2 and says it is deprecated', () => {
    const home = temp('anvil-office-v1-')
    const anvil = join(home, 'anvil')
    writeOffice(home, { version: 1, slots: { anvil }, youthAcademy: ['anvil'], theme: 'grass-2' })

    const result = readOfficeConfig({ configHome: home })
    assert.equal(result.fileState, 'loaded')
    assert.deepEqual(result.config.slots, [{ id: 'anvil', root: anvil, repo: 'tecruz/anvil' }])
    assert.deepEqual(result.config.youthAcademy, ['anvil'])
    assert.equal(result.config.themeId, 'grass-2')
    assert.equal(result.config.version, 2)
    assert.match(result.notices.join(' '), /version 1 is deprecated/)
  })

  test('office config accepts defaultView "office" and "single" and defaults to single', () => {
    const home = temp('anvil-office-default-view-')
    for (const value of ['office', 'single'] as const) {
      writeOffice(home, { version: 1, slots: {}, defaultView: value })
      const result = readOfficeConfig({ configHome: home })
      assert.equal(result.fileState, 'loaded')
      assert.equal(result.config.defaultView, value)
      assert.equal(dashboardViewPreference(result), value)
    }
    writeOffice(home, { version: 1, slots: {} })
    const absent = readOfficeConfig({ configHome: home })
    assert.equal(absent.config.defaultView, 'single')
    assert.equal(dashboardViewPreference(absent), 'single')
  })

  test('office config rejects a wrong defaultView as a whole document', () => {
    const home = temp('anvil-office-default-view-invalid-')
    for (const value of ['classic', 1, null, true]) {
      writeOffice(home, { version: 1, slots: { anvil: join(home, 'checkout') }, defaultView: value })
      const result = readOfficeConfig({ configHome: home })
      assert.equal(result.fileState, 'rejected', JSON.stringify(value))
      assert.deepEqual(result.config, emptyConfig())
      assert.match(result.notices.join(' '), /defaultView must be "office" or "single"/)
    }
  })

  test('a rejected office.json never selects the Office', () => {
    const home = temp('anvil-office-default-view-rejected-')
    writeOffice(home, { version: 1, slots: {}, defaultView: 'classic' })
    const result = readOfficeConfig({ configHome: home })
    assert.equal(result.fileState, 'rejected')
    assert.equal(dashboardViewPreference(result), 'single')
  })

  test('office config rejects unknown top-level and nested keys as a whole', () => {
    const home = temp('anvil-office-unknown-')
    const absolute = join(home, 'checkout')
    const documents = [
      { version: 1, slots: {}, extra: true },
      { version: 1, slots: { anvil: absolute }, unknown: 'value' },
      { version: 1, slots: { fourth: absolute } },
      { version: 1, slots: {}, youthAcademy: ['fourth'] },
    ]
    for (const document of documents) {
      writeOffice(home, document)
      const result = readOfficeConfig({ configHome: home })
      assert.equal(result.fileState, 'rejected', JSON.stringify(document))
      assert.deepEqual(result.config, emptyConfig())
      assert.equal(result.notices.length, 1)
    }
  })

  test('office config rejects a missing version, missing slots, wrong types, and relative roots', () => {
    const home = temp('anvil-office-invalid-')
    const absolute = join(home, 'checkout')
    const documents: unknown[] = [
      { slots: {} },
      { version: 1 },
      { version: 2, slots: {} },
      { version: '1', slots: {} },
      { version: 1, slots: null },
      { version: 1, slots: [] },
      { version: 1, slots: { anvil: 'relative/path' } },
      { version: 1, slots: { anvil: 42 } },
      { version: 1, slots: {}, youthAcademy: 'anvil' },
      { version: 1, slots: {}, youthAcademy: ['anvil', 'anvil'] },
      { version: 1, slots: { CountryTracker: absolute }, youthAcademy: ['unknown'] },
      [],
      'not an object',
    ]
    for (const document of documents) {
      writeOffice(home, document)
      const result = readOfficeConfig({ configHome: home })
      assert.equal(result.fileState, 'rejected', JSON.stringify(document))
      assert.deepEqual(result.config, emptyConfig())
      assert.equal(result.notices.length, 1)
    }
  })

  test('office config rejects a lookup path inside a checkout', () => {
    const { git } = isolated()
    const root = temp('anvil-office-inside-checkout-')
    const main = makeRepo(git, join(root, 'main'))
    const linked = join(root, 'linked worktree')
    git(main, 'worktree', 'add', '-b', 'linked-worktree', linked)

    const absolute = join(root, 'checkout')
    for (const checkout of [main, linked]) {
      const configHome = join(checkout, '.config')
      writeOffice(configHome, {
        version: 1,
        slots: { anvil: absolute },
        youthAcademy: ['anvil'],
      })
      const result = readOfficeConfig({ configHome })
      assert.equal(result.fileState, 'rejected', checkout)
      assert.deepEqual(result.config, emptyConfig())
    }
  })

  test('office config rejects an outside alias into a checkout and an inside alias out', (t) => {
    const { git } = isolated()
    const root = temp('anvil-office-aliases-')
    const repo = makeRepo(git, join(root, 'repo'))
    const outside = join(root, 'outside')
    mkdirSync(outside)

    // Outside Git -> into a checkout.
    const insideTarget = join(repo, 'config-dir')
    mkdirSync(insideTarget)
    writeOffice(insideTarget, {
      version: 1,
      slots: { anvil: join(root, 'checkout') },
      youthAcademy: ['anvil'],
    })
    const outsideAlias = join(root, 'outside-alias')
    // Inside a checkout -> out to a normal directory.
    writeOffice(outside, {
      version: 1,
      slots: { anvil: join(root, 'checkout') },
      youthAcademy: ['anvil'],
    })
    const insideAlias = join(repo, 'inside-alias')

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    try {
      symlinkSync(insideTarget, outsideAlias, linkType)
      symlinkSync(outside, insideAlias, linkType)
    } catch {
      t.skip('directory links unavailable without elevation')
      return
    }

    for (const configHome of [outsideAlias, insideAlias]) {
      const result = readOfficeConfig({ configHome })
      assert.equal(result.fileState, 'rejected', configHome)
      assert.deepEqual(result.config, emptyConfig())
      assert.equal(result.notices.length, 1)
    }
  })

  test('office config rejects a symlinked path component', (t) => {
    const root = temp('anvil-office-symlink-component-')
    const real = join(root, 'real-home')
    writeOffice(real, {
      version: 1,
      slots: { anvil: join(root, 'checkout') },
      youthAcademy: ['anvil'],
    })
    const alias = join(root, 'alias-home')
    try {
      symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links unavailable without elevation')
      return
    }

    const result = readOfficeConfig({ configHome: alias })
    assert.equal(result.fileState, 'rejected')
    assert.deepEqual(result.config, emptyConfig())
  })

  test('office config rejects a symlinked office.json when the platform permits it', (t) => {
    const root = temp('anvil-office-symlink-file-')
    const home = join(root, 'home')
    mkdirSync(home)
    const target = join(root, 'target.json')
    writeFileSync(
      target,
      JSON.stringify({
        version: 1,
        slots: { anvil: join(root, 'checkout') },
        youthAcademy: ['anvil'],
      }),
      'utf8',
    )
    try {
      symlinkSync(target, join(home, 'office.json'), 'file')
    } catch {
      t.skip('file symlinks unavailable without elevation')
      return
    }

    const result = readOfficeConfig({ configHome: home })
    assert.equal(result.fileState, 'rejected')
    assert.deepEqual(result.config, emptyConfig())
  })

  test('office config accepts exactly 16 KiB and rejects one byte over', () => {
    const home = temp('anvil-office-size-')
    writeOfficeBytes(home, paddedJson(OFFICE_CONFIG_MAX_BYTES))
    const atLimit = readOfficeConfig({ configHome: home })
    assert.equal(atLimit.fileState, 'loaded')
    assert.deepEqual(atLimit.config, emptyConfig())

    writeOfficeBytes(home, paddedJson(OFFICE_CONFIG_MAX_BYTES + 1))
    const overLimit = readOfficeConfig({ configHome: home })
    assert.equal(overLimit.fileState, 'rejected')
    assert.deepEqual(overLimit.config, emptyConfig())
    assert.match(overLimit.notices[0] ?? '', /16384/)
  })

  test('malformed office theme adds a notice without discarding roots or Youth academy marks', () => {
    const home = temp('anvil-office-theme-bad-')
    const root = join(home, 'checkout')
    const marks = ['anvil', 'CountryTracker']
    const malformed: unknown[] = [42, null, '', 'Bad_Theme', 'a'.repeat(33), '-leading-hyphen', 'has space']

    for (const theme of malformed) {
      writeOffice(home, {
        version: 1,
        slots: { anvil: root },
        youthAcademy: marks,
        theme,
      })
      const result = readOfficeConfig({ configHome: home })
      assert.equal(result.fileState, 'loaded', JSON.stringify(theme))
      assert.equal(result.config.themeId, null)
      assert.deepEqual(result.config.slots, [{ id: 'anvil', root, repo: 'tecruz/anvil' }])
      assert.deepEqual(result.config.youthAcademy, marks)
      assert.ok(
        result.notices.some((notice) => /theme/.test(notice)),
        result.notices.join(' '),
      )
      assert.ok(
        result.notices.some((notice) => /version 1 is deprecated/.test(notice)),
        result.notices.join(' '),
      )
    }
  })

  test('valid office theme ID passes through without reading theme files', () => {
    const home = temp('anvil-office-theme-valid-')
    const root = join(home, 'checkout')
    writeOffice(home, {
      version: 1,
      slots: { anvil: root },
      youthAcademy: ['anvil'],
      theme: 'club-2',
    })
    // A theme directory with deliberately unreadable content proves nothing here reads it.
    mkdirSync(join(home, 'themes', 'club-2'), { recursive: true })
    writeFileSync(join(home, 'themes', 'club-2', 'theme.json'), 'not json', 'utf8')

    const result = readOfficeConfig({ configHome: home })
    assert.equal(result.fileState, 'loaded')
    assert.match(result.notices.join(' '), /version 1 is deprecated/)
    assert.equal(result.config.themeId, 'club-2')
    assert.deepEqual(result.config.slots, [{ id: 'anvil', root, repo: 'tecruz/anvil' }])
  })

  test('office config home follows ANVIL_CONFIG_HOME then the supplied home directory', () => {
    const home = temp('anvil-office-home-')
    const override = join(home, 'override')
    assert.equal(officeConfigHomeFromEnv({ ANVIL_CONFIG_HOME: override }, join(home, 'user-home')), resolve(override))
    assert.equal(officeConfigHomeFromEnv({}, join(home, 'user-home')), join(home, 'user-home', '.anvil'))
    assert.equal(
      officeConfigHomeFromEnv({ ANVIL_CONFIG_HOME: '' }, join(home, 'user-home')),
      join(home, 'user-home', '.anvil'),
    )
  })
})
