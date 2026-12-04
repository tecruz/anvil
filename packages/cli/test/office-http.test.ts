/**
 * Integration between the private theme loader and the isolated Office listener.
 *
 * The fixture lives in the OS temp directory and is deleted afterwards; no private theme
 * bytes are committed or packaged.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { crc32 } from 'node:zlib'
import {
  createOfficeServer,
  OFFICE_SLOT_NAMES,
  type OfficeServerHandle,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
} from '@anvil/dashboard'
import { loadOfficeTheme } from '../src/office/theme.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(directory)
  return directory
}

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(45)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes[24] = 8
  bytes[25] = 6
  bytes[26] = 0
  bytes[27] = 0
  bytes[28] = 0
  bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)) >>> 0, 29)
  bytes.writeUInt32BE(0, 33)
  bytes.write('IEND', 37, 'ascii')
  bytes.writeUInt32BE(crc32(bytes.subarray(37, 41)) >>> 0, 41)
  return bytes
}

function writeTheme(configHome: string, id: string, image: Buffer): void {
  const directory = join(configHome, 'themes', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'theme.json'),
    JSON.stringify({
      version: 1,
      name: 'Harbour Lantern FC',
      labels: { presidency: 'The board', medical: 'Treatment room' },
    }),
    'utf8',
  )
  writeFileSync(join(directory, 'office.png'), image)
}

function snapshot(themeId: string | null = null): OfficeSnapshot {
  const at = '2026-12-03T10:00:00.000Z'
  const slots: OfficeSnapshotSlot[] = OFFICE_SLOT_NAMES.map((name) => ({
    name,
    status: name === 'anvil' ? 'validated' : 'not-configured',
    configuredRoot: name === 'anvil' ? '/repo' : null,
    canonicalRoot: name === 'anvil' ? '/repo' : null,
    reason: name === 'anvil' ? null : 'not configured',
    youthAcademy: false,
    sources: {
      doctor: { status: 'not-run', data: null, error: null, argv: null, cwd: null, snapshotAt: at },
      plan: { status: 'not-run', data: null, error: null, argv: null, cwd: null, snapshotAt: at },
      crewStatus: { status: 'not-run', data: null, error: null, argv: null, cwd: null, snapshotAt: at },
    },
  }))
  return { schemaVersion: 1, snapshotAt: at, slots, themeId, notices: [] }
}

async function withServer<T>(
  theme: Parameters<typeof createOfficeServer>[0]['theme'],
  fn: (server: OfficeServerHandle) => Promise<T>,
): Promise<T> {
  const server = await createOfficeServer({
    loadSnapshot: async () => snapshot(theme.themeId),
    theme,
    token: 'office-theme-token',
  })
  try {
    return await fn(server)
  } finally {
    await server.close()
  }
}

function authed(server: OfficeServerHandle, path: string): Promise<Response> {
  return fetch(new URL(path, server.url), { headers: { cookie: `${server.cookieName}=office-theme-token` } })
}

describe('Office theme HTTP integration', () => {
  test('a valid private selection serves its exact bytes and presentation labels', async () => {
    const configHome = temp('anvil-office-http-theme-')
    const image = png(512, 512)
    writeTheme(configHome, 'harbour-2', image)

    const selection = loadOfficeTheme({
      configHome,
      themeId: 'harbour-2',
      defaultAtlas: Buffer.from('DEFAULT-ATLAS'),
    })
    assert.equal(selection.source, 'private')
    assert.deepEqual(selection.notices, [])

    await withServer(
      {
        themeId: selection.themeId,
        name: selection.name,
        labels: selection.labels,
        atlas: selection.atlas,
        notices: selection.notices,
      },
      async (server) => {
        const served = await authed(server, '/assets/office.png')
        assert.equal(served.status, 200)
        assert.deepEqual(Buffer.from(await served.arrayBuffer()), image)

        const body = (await (await authed(server, '/api/snapshot')).json()) as {
          themeId: string | null
          presentation: {
            themeId: string | null
            name: string | null
            labels: Record<string, string>
            notices: string[]
          }
        }
        assert.equal(body.themeId, selection.themeId)
        assert.equal(body.presentation.themeId, selection.themeId)
        assert.equal(body.presentation.name, 'Harbour Lantern FC')
        assert.equal(body.presentation.labels.presidency, 'The board')
        assert.equal(body.presentation.labels.medical, 'Treatment room')
        assert.deepEqual(body.presentation.notices, [])
      },
    )
  })

  test('a rejected selection serves the default bytes and a sanitized notice', async () => {
    const configHome = temp('anvil-office-http-rejected-')
    const defaultAtlas = png(512, 512)
    // The theme directory is missing, so the loader rejects the selection without exposing
    // the path or the operating-system error.
    const selection = loadOfficeTheme({
      configHome,
      themeId: 'missing-theme',
      defaultAtlas,
    })
    assert.equal(selection.source, 'default')
    assert.equal(selection.themeId, null)
    assert.equal(selection.notices.length, 1)
    assert.match(
      selection.notices[0] ?? '',
      /^Theme 'missing-theme' rejected: theme file missing; using the default theme\.$/,
    )
    assert.doesNotMatch(selection.notices[0] ?? '', new RegExp(configHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    await withServer(
      {
        themeId: selection.themeId,
        name: selection.name,
        labels: selection.labels,
        atlas: selection.atlas,
        notices: selection.notices,
      },
      async (server) => {
        const served = await authed(server, '/assets/office.png')
        assert.deepEqual(Buffer.from(await served.arrayBuffer()), defaultAtlas)

        const body = (await (await authed(server, '/api/snapshot')).json()) as {
          themeId: string | null
          presentation: { themeId: string | null; labels: Record<string, string>; notices: string[] }
        }
        assert.equal(body.themeId, selection.themeId)
        assert.equal(body.presentation.themeId, selection.themeId)
        assert.deepEqual(body.presentation.labels, {})
        assert.match(body.presentation.notices.join(' '), /using the default theme/)
      },
    )
  })
})
