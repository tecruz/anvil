import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { after, describe, test } from 'node:test'
import { crc32 } from 'node:zlib'
import { OFFICE_THEME_MAX_JSON_BYTES, OFFICE_THEME_MAX_PNG_BYTES, OFFICE_THEME_MAX_SIDE } from '@anvil/dashboard'
import { loadOfficeTheme, type OfficeThemeSelection, officeThemeDirectory } from '../src/office/theme.ts'
import { createOfficeGitFixture, type OfficeGitFixture } from './helpers/office-git.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(directory)
  return directory
}

/** AutoRun and command echo can prepend lines, so the path is the last non-empty line. */
function lastNonEmptyLine(output: string): string {
  return (
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .at(-1) ?? ''
  )
}

/**
 * Compare two existing paths as the same file, even when Windows reports one as an 8.3 short
 * name (`RUNNER~1`) and the other as the long name (`runneradmin`).
 */
function sameResolvedPath(left: string, right: string): boolean {
  const a = realpathSync.native(left)
  const b = realpathSync.native(right)
  if (a === b) return true
  if (process.platform === 'win32' && a.toLowerCase() === b.toLowerCase()) return true
  const sa = statSync(a)
  const sb = statSync(b)
  return sa.dev === sb.dev && sa.ino === sb.ino
}

function isolated(): OfficeGitFixture {
  return createOfficeGitFixture(temp('anvil-office-theme-git-'))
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

function png(
  width: number,
  height: number,
  overrides: { crc?: boolean; bitDepth?: number; colorType?: number } = {},
): Buffer {
  const bytes = Buffer.alloc(45)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes[24] = overrides.bitDepth ?? 8
  bytes[25] = overrides.colorType ?? 6
  bytes[26] = 0
  bytes[27] = 0
  bytes[28] = 0
  bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)) >>> 0, 29)
  bytes.writeUInt32BE(0, 33)
  bytes.write('IEND', 37, 'ascii')
  bytes.writeUInt32BE(crc32(bytes.subarray(37, 41)) >>> 0, 41)
  if (overrides.crc === false) bytes[29] = (bytes[29] ?? 0) ^ 0xff
  return bytes
}

function themeJson(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8')
}

function writeTheme(
  configHome: string,
  id: string,
  options: { document?: Buffer | string | null; image?: Buffer | null } = {},
): string {
  const directory = join(configHome, 'themes', id)
  mkdirSync(directory, { recursive: true })
  if (options.document !== null) {
    const document =
      options.document ?? themeJson({ version: 1, name: 'Harbour Lantern FC', labels: { presidency: 'Board' } })
    writeFileSync(join(directory, 'theme.json'), document)
  }
  if (options.image !== null) writeFileSync(join(directory, 'office.png'), options.image ?? png(512, 512))
  return directory
}

function load(configHome: string, themeId: string | null): OfficeThemeSelection {
  return loadOfficeTheme({ configHome, themeId, defaultAtlas: Buffer.from('DEFAULT-ATLAS') })
}

/** Create a directory link, using a junction on Windows and a symlink elsewhere. */
function linkDirectory(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

function rejection(id: string, category: string): string {
  return `Theme '${id}' rejected: ${category}; using the default theme.`
}

function assertDefault(result: OfficeThemeSelection, notice?: string): void {
  assert.equal(result.themeId, null)
  assert.equal(result.source, 'default')
  assert.equal(result.name, null)
  assert.deepEqual(result.labels, {})
  assert.equal(result.atlas.toString('utf8'), 'DEFAULT-ATLAS')
  assert.deepEqual(result.notices, notice === undefined ? [] : [notice])
}

describe('Office private theme selection', () => {
  test('null selects the default without reading a theme or emitting a notice', () => {
    // A file at configHome means any read would fail; null must not touch it.
    const configHome = join(temp('anvil-office-theme-none-'), 'config-home-is-a-file')
    writeFileSync(configHome, 'not a directory', 'utf8')
    assertDefault(load(configHome, null))
  })

  test('a valid private theme returns its name, labels and atlas bytes', () => {
    const configHome = temp('anvil-office-theme-valid-')
    const image = png(1024, 768)
    writeTheme(configHome, 'harbour-2', {
      document: themeJson({
        version: 1,
        name: 'Harbour Lantern FC',
        labels: {
          presidency: 'The board',
          dressingRoom: 'Changing room',
          medical: 'Treatment room',
          youthAcademy: 'The academy',
        },
      }),
      image,
    })

    const result = load(configHome, 'harbour-2')
    assert.equal(result.themeId, 'harbour-2')
    assert.equal(result.source, 'private')
    assert.equal(result.name, 'Harbour Lantern FC')
    assert.deepEqual(result.labels, {
      presidency: 'The board',
      dressingRoom: 'Changing room',
      medical: 'Treatment room',
      youthAcademy: 'The academy',
    })
    assert.ok(result.atlas.equals(image))
    assert.deepEqual(result.notices, [])
  })

  test('an empty labels object is valid and keeps canonical labels for later rendering', () => {
    const configHome = temp('anvil-office-theme-empty-labels-')
    writeTheme(configHome, 'plain', { document: themeJson({ version: 1, name: 'Plain', labels: {} }) })
    const result = load(configHome, 'plain')
    assert.equal(result.source, 'private')
    assert.deepEqual(result.labels, {})
  })

  test('invalid ids use the full default and never echo the id', () => {
    const configHome = temp('anvil-office-theme-invalid-id-')
    const ids = ['', 'UPPER', 'with space', '-leading', 'a'.repeat(33), '../escape', 'a/b', 'a\\b', '.', 'a.b']
    for (const id of ids) {
      const result = load(configHome, id)
      assertDefault(result, 'Theme rejected: invalid theme id; using the default theme.')
    }
  })

  test('the exported theme directory helper rejects traversal ids before joining', () => {
    const configHome = temp('anvil-office-theme-directory-')
    for (const id of ['../outside', '..', 'a/b', 'a\\b', '']) {
      assert.throws(() => officeThemeDirectory(configHome, id), /invalid theme id/, id)
    }
    assert.equal(officeThemeDirectory(configHome, 'valid-id'), join(configHome, 'themes', 'valid-id'))
  })

  test('traversal ids are rejected by the loader with a sanitized notice and no reads', () => {
    // A file where the config home should be means any attempted read fails with a
    // different category. Only the id check can produce this notice.
    const configHome = join(temp('anvil-office-theme-traversal-'), 'config-home-is-a-file')
    writeFileSync(configHome, 'not a directory', 'utf8')
    for (const id of ['../outside', '..', 'a/b', 'a\\b', '']) {
      const result = load(configHome, id)
      assertDefault(result, 'Theme rejected: invalid theme id; using the default theme.')
    }
  })

  test('a missing theme.json or office.png rejects the whole override', () => {
    const configHome = temp('anvil-office-theme-missing-')
    writeTheme(configHome, 'no-json', { document: null })
    assertDefault(load(configHome, 'no-json'), rejection('no-json', 'theme file missing'))

    writeTheme(configHome, 'no-png', { image: null })
    assertDefault(load(configHome, 'no-png'), rejection('no-png', 'theme file missing'))
  })

  test('theme.json over 16 KiB is rejected before parsing', () => {
    const configHome = temp('anvil-office-theme-json-large-')
    writeTheme(configHome, 'large-json', {
      document: Buffer.alloc(OFFICE_THEME_MAX_JSON_BYTES + 1, 0x20),
    })
    assertDefault(load(configHome, 'large-json'), rejection('large-json', 'theme.json too large'))
  })

  test('invalid JSON, schema and text reject the whole override with closed notices', () => {
    const configHome = temp('anvil-office-theme-invalid-json-')
    const documents: Array<[string, Buffer]> = [
      ['bad-json', Buffer.from('{', 'utf8')],
      ['unknown-key', themeJson({ version: 1, name: 'Club', labels: {}, colours: {} })],
      ['unknown-label', themeJson({ version: 1, name: 'Club', labels: { office: 'x' } })],
      ['wrong-version', themeJson({ version: '1', name: 'Club', labels: {} })],
      ['markup', themeJson({ version: 1, name: '<b>Club</b>', labels: {} })],
      ['control', themeJson({ version: 1, name: 'Club', labels: { presidency: 'Board\u0007' } })],
      ['bidi', themeJson({ version: 1, name: 'Club\u202e', labels: {} })],
      ['zero-width', themeJson({ version: 1, name: 'Club\u200b', labels: {} })],
      ['bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), themeJson({ version: 1, name: 'Club', labels: {} })])],
      ['blank', themeJson({ version: 1, name: '   ', labels: {} })],
      ['padded', themeJson({ version: 1, name: ' Club', labels: {} })],
      ['too-long', themeJson({ version: 1, name: '⚽'.repeat(41), labels: {} })],
    ]
    for (const [id, document] of documents) {
      writeTheme(configHome, id, { document })
      const result = load(configHome, id)
      assert.equal(result.source, 'default', id)
      assert.equal(result.notices.length, 1, id)
      assert.match(result.notices[0] ?? '', new RegExp(`^Theme '${id}' rejected: `))
    }
  })

  test('an invalid label text category is distinct from an invalid document', () => {
    const configHome = temp('anvil-office-theme-text-category-')
    writeTheme(configHome, 'label', {
      document: themeJson({ version: 1, name: 'Club', labels: { medical: 'Cot\n' } }),
    })
    assertDefault(load(configHome, 'label'), rejection('label', 'invalid label text'))
  })

  test('PNG caps, signature, header, CRC and dimensions are enforced', () => {
    const configHome = temp('anvil-office-theme-png-')
    const cases: Array<[string, Buffer, string]> = [
      ['too-large-file', Buffer.alloc(OFFICE_THEME_MAX_PNG_BYTES + 1), 'image too large'],
      ['not-png', Buffer.from('not a png at all', 'utf8'), 'image not a PNG'],
      ['bad-crc', png(512, 512, { crc: false }), 'image not a PNG'],
      ['bad-depth', png(512, 512, { bitDepth: 4, colorType: 6 }), 'image not a PNG'],
      ['too-small', png(511, 512), 'image dimensions too small'],
      ['too-short', png(512, 511), 'image dimensions too small'],
      ['too-wide', png(OFFICE_THEME_MAX_SIDE + 1, 512), 'image dimensions too large'],
      ['too-many-pixels', png(4096, 4096), 'image dimensions too large'],
    ]
    for (const [id, image, category] of cases) {
      writeTheme(configHome, id, { image })
      assertDefault(load(configHome, id), rejection(id, category))
    }

    writeTheme(configHome, 'larger', { image: png(1200, 900) })
    const accepted = load(configHome, 'larger')
    assert.equal(accepted.source, 'private')
    assert.deepEqual(accepted.notices, [])
  })

  test('the loader reads only the selected id', () => {
    const configHome = temp('anvil-office-theme-selected-only-')
    writeTheme(configHome, 'good', { image: png(512, 512) })
    writeTheme(configHome, 'bad', { document: Buffer.from('not json', 'utf8'), image: Buffer.from('not png') })

    assert.deepEqual(load(configHome, 'good').notices, [])
    assert.match(load(configHome, 'bad').notices[0] ?? '', /theme\.json invalid/)
    assertDefault(load(configHome, null))
  })

  test('a non-regular theme file is an unsafe path, not a document error', () => {
    const configHome = temp('anvil-office-theme-nonregular-')
    const directory = writeTheme(configHome, 'directory-json', { document: null, image: png(512, 512) })
    mkdirSync(join(directory, 'theme.json'))
    assertDefault(load(configHome, 'directory-json'), rejection('directory-json', 'unsafe theme path'))
  })

  test('a linked theme directory or file is rejected', (t) => {
    const configHome = temp('anvil-office-theme-links-')
    const real = writeTheme(configHome, 'real-theme', { image: png(512, 512) })
    const alias = join(configHome, 'themes', 'alias-theme')
    try {
      symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links unavailable without elevation')
      return
    }
    assertDefault(load(configHome, 'alias-theme'), rejection('alias-theme', 'unsafe theme path'))

    const fileHome = temp('anvil-office-theme-file-link-')
    const target = join(fileHome, 'target.png')
    writeFileSync(target, png(512, 512))
    const fileDirectory = writeTheme(fileHome, 'file-link', { image: null })
    try {
      symlinkSync(target, join(fileDirectory, 'office.png'), 'file')
    } catch {
      t.skip('file symlinks unavailable without elevation')
      return
    }
    assertDefault(load(fileHome, 'file-link'), rejection('file-link', 'unsafe theme path'))
  })

  test('a pre-existing link at the themes root is rejected', (t) => {
    const configHome = temp('anvil-office-theme-root-link-')
    const outsideHome = temp('anvil-office-theme-root-link-outside-')
    writeTheme(outsideHome, 'root-link', {
      document: themeJson({ version: 1, name: 'Outside United', labels: { presidency: 'Outside Board' } }),
      image: png(700, 700),
    })
    if (!linkDirectory(join(outsideHome, 'themes'), join(configHome, 'themes'))) {
      t.skip('directory links unavailable without elevation')
      return
    }
    assertDefault(load(configHome, 'root-link'), rejection('root-link', 'unsafe theme path'))
  })

  test('swapping the themes root for a link after the boundary check is rejected', (t) => {
    const configHome = temp('anvil-office-theme-swap-root-')
    writeTheme(configHome, 'swap-root', {
      document: themeJson({ version: 1, name: 'Inside United', labels: {} }),
      image: png(512, 512),
    })
    const outsideHome = temp('anvil-office-theme-swap-root-outside-')
    const outsideImage = png(700, 700)
    writeTheme(outsideHome, 'swap-root', {
      document: themeJson({ version: 1, name: 'Outside United', labels: { presidency: 'Outside Board' } }),
      image: outsideImage,
    })

    let swapped = false
    const result = loadOfficeTheme({
      configHome,
      themeId: 'swap-root',
      defaultAtlas: Buffer.from('DEFAULT-ATLAS'),
      afterThemeBoundaryCheck: () => {
        const themesRoot = join(configHome, 'themes')
        renameSync(themesRoot, join(configHome, 'themes-parked'))
        swapped = linkDirectory(join(outsideHome, 'themes'), themesRoot)
      },
    })
    if (!swapped) {
      t.skip('directory links unavailable without elevation')
      return
    }
    assertDefault(result, rejection('swap-root', 'unsafe theme path'))
    assert.notEqual(result.atlas.toString('utf8'), outsideImage.toString('utf8'))
  })

  test('swapping the selected theme directory for a link after the boundary check is rejected', (t) => {
    const configHome = temp('anvil-office-theme-swap-selected-')
    writeTheme(configHome, 'swap-selected', {
      document: themeJson({ version: 1, name: 'Inside United', labels: {} }),
      image: png(512, 512),
    })
    const outsideHome = temp('anvil-office-theme-swap-selected-outside-')
    const outsideImage = png(700, 700)
    writeTheme(outsideHome, 'swap-selected', {
      document: themeJson({ version: 1, name: 'Outside United', labels: { presidency: 'Outside Board' } }),
      image: outsideImage,
    })

    let swapped = false
    const result = loadOfficeTheme({
      configHome,
      themeId: 'swap-selected',
      defaultAtlas: Buffer.from('DEFAULT-ATLAS'),
      afterThemeBoundaryCheck: () => {
        const themeDirectory = join(configHome, 'themes', 'swap-selected')
        renameSync(themeDirectory, join(configHome, 'themes', 'swap-selected-parked'))
        swapped = linkDirectory(join(outsideHome, 'themes', 'swap-selected'), themeDirectory)
      },
    })
    if (!swapped) {
      t.skip('directory links unavailable without elevation')
      return
    }
    assertDefault(result, rejection('swap-selected', 'unsafe theme path'))
    assert.notEqual(result.atlas.toString('utf8'), outsideImage.toString('utf8'))
  })

  test('themes inside a checkout or worktree are rejected', () => {
    const { git } = isolated()
    const root = temp('anvil-office-theme-checkout-')
    const repo = makeRepo(git, join(root, 'repo'))
    const configHome = join(repo, '.config')
    writeTheme(configHome, 'inside', { image: png(512, 512) })
    assertDefault(load(configHome, 'inside'), rejection('inside', 'unsafe theme path'))

    const linked = join(root, 'linked worktree')
    git(repo, 'worktree', 'add', '-b', 'theme-worktree', linked)
    const linkedHome = join(linked, '.config')
    writeTheme(linkedHome, 'linked', { image: png(512, 512) })
    assertDefault(load(linkedHome, 'linked'), rejection('linked', 'unsafe theme path'))

    // A nested checkout under an otherwise safe config home is still refused.
    const safeHome = temp('anvil-office-theme-nested-')
    const nested = join(safeHome, 'nested')
    makeRepo(git, nested)
    writeTheme(join(nested, '.config'), 'nested-theme', { image: png(512, 512) })
    assertDefault(load(join(nested, '.config'), 'nested-theme'), rejection('nested-theme', 'unsafe theme path'))
  })

  test('a Windows 8.3 short-path alias still resolves to the same safe theme', (t) => {
    if (process.platform !== 'win32') {
      t.skip('8.3 short names are a Windows filesystem feature')
      return
    }
    const base = temp('anvil-office-theme-short-')
    const configHome = join(base, 'a-very-long-config-home-name-for-short-names')
    writeTheme(configHome, 'short-path', { image: png(512, 512) })
    const probe = spawnSync(process.env.ComSpec ?? 'cmd', ['/d', '/c', `for %I in ("${configHome}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
    })
    if (probe.status !== 0) {
      t.skip('short-name generation is unavailable')
      return
    }
    const short = lastNonEmptyLine(probe.stdout ?? '')
    if (short === '') {
      t.skip('short-name generation is unavailable')
      return
    }
    if (win32.normalize(short).toLowerCase() === win32.normalize(configHome).toLowerCase()) {
      t.skip('8.3 short names are disabled on this host')
      return
    }
    let sameDirectory: boolean
    try {
      sameDirectory = sameResolvedPath(short, configHome)
    } catch (error) {
      t.skip(`the 8.3 probe did not resolve to a real path: ${String(error)}`)
      return
    }
    assert.equal(
      sameDirectory,
      true,
      `the 8.3 probe ${JSON.stringify(short)} is not the config home ${JSON.stringify(configHome)}`,
    )
    const result = load(short, 'short-path')
    assert.equal(
      result.source,
      'private',
      `themeId=${JSON.stringify(result.themeId)} notices=${JSON.stringify(result.notices)}`,
    )
    assert.deepEqual(result.notices, [])
  })
})
