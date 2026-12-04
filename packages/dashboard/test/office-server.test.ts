/**
 * The isolated Office listener's contract. A real loopback server runs with a fake snapshot
 * loader: no process is spawned and no repository is touched.
 */

import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { describe, test } from 'node:test'
import {
  createDashboardServer,
  createOfficeServer,
  type DashboardInvokeResult,
  type DashboardServerHandle,
  OFFICE_CSP,
  OFFICE_SLOT_NAMES,
  type OfficeServerHandle,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
} from '@anvil/dashboard'

const TOKEN = 'office-unit-token'
const ATLAS = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5])
const THEME = {
  themeId: 'harbour-2',
  name: 'Harbour Lantern FC',
  labels: { presidency: 'The board' },
  atlas: ATLAS,
  notices: ['Theme rejected: unsafe theme path; using the default theme.'],
}
const EXPECTED_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'"

function source<T>(data: T | null, snapshotAt: string): OfficeSnapshotSlot['sources']['doctor'] {
  return {
    status: data === null ? 'failed' : 'ok',
    data,
    error: data === null ? 'source failed' : null,
    argv: ['x'],
    cwd: '/repo',
    snapshotAt,
  }
}

function snapshot(): OfficeSnapshot {
  const at = '2026-12-03T10:00:00.000Z'
  const slots: OfficeSnapshotSlot[] = OFFICE_SLOT_NAMES.map((name) => ({
    name,
    status: name === 'anvil' ? 'validated' : 'not-configured',
    configuredRoot: name === 'anvil' ? '/repo' : null,
    canonicalRoot: name === 'anvil' ? '/repo' : null,
    reason: name === 'anvil' ? null : 'not configured',
    youthAcademy: name === 'anvil',
    sources: {
      doctor: source(name === 'anvil' ? { grade: 'F', degraded: [] } : null, at),
      plan: source(name === 'anvil' ? { warnings: [], suggestions: [] } : null, at),
      crewStatus: source(name === 'anvil' ? { crew: [] } : null, at),
    },
  }))
  return { schemaVersion: 1, snapshotAt: at, slots, themeId: null, notices: ['snapshot notice'] }
}

async function withServer<T>(
  fn: (server: OfficeServerHandle) => Promise<T>,
  options: { loadSnapshot?: () => Promise<OfficeSnapshot>; token?: string } = {},
): Promise<T> {
  const server = await createOfficeServer({
    loadSnapshot: options.loadSnapshot ?? (async () => snapshot()),
    theme: THEME,
    token: options.token ?? TOKEN,
  })
  try {
    return await fn(server)
  } finally {
    await server.close()
  }
}

function authed(server: OfficeServerHandle, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(new URL(path, server.url), {
    ...init,
    headers: { ...(init.headers ?? {}), cookie: `${server.cookieName}=${TOKEN}` },
  })
}

function rawRequest(
  server: OfficeServerHandle,
  options: { method?: string; path: string; headers: string[] },
): Promise<{ status: number | undefined; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: server.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function assertOfficeHeaders(response: Response): void {
  assert.equal(response.headers.get('content-security-policy'), EXPECTED_CSP)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
}

describe('the Office server', () => {
  test('binds loopback on an ephemeral port and bootstraps a strict session cookie', async () => {
    await withServer(async (server) => {
      assert.equal(new URL(server.url).hostname, '127.0.0.1')
      assert.ok(server.port > 0)

      const boot = await fetch(server.url, { redirect: 'manual' })
      assert.equal(boot.status, 302)
      assert.equal(boot.headers.get('location'), '/')
      assert.match(boot.headers.get('set-cookie') ?? '', /HttpOnly/)
      assert.match(boot.headers.get('set-cookie') ?? '', /SameSite=Strict/)
      assertOfficeHeaders(boot)
    })
  })

  test('requires the session token and accepts a safe GET without Origin', async () => {
    await withServer(async (server) => {
      assert.equal((await fetch(new URL('/api/snapshot', server.url))).status, 401)
      const wrong = await fetch(new URL('/api/snapshot', server.url), {
        headers: { cookie: `${server.cookieName}=wrong` },
      })
      assert.equal(wrong.status, 401)

      const safe = await authed(server, '/api/snapshot')
      assert.equal(safe.status, 200)
      assertOfficeHeaders(safe)

      const tokenInUrl = await fetch(new URL(`/api/snapshot?token=${TOKEN}`, server.url))
      assert.equal(tokenInUrl.status, 200)
    })
  })

  test('rejects a foreign or duplicate Host and a supplied mismatched Origin', async () => {
    await withServer(async (server) => {
      const foreign = await rawRequest(server, {
        path: '/api/snapshot',
        headers: ['Host', 'office.example.com', 'Cookie', `${server.cookieName}=${TOKEN}`],
      })
      assert.equal(foreign.status, 403)

      const duplicateHost = await rawRequest(server, {
        path: '/api/snapshot',
        headers: [
          'Host',
          `127.0.0.1:${String(server.port)}`,
          'Host',
          `localhost:${String(server.port)}`,
          'Cookie',
          `${server.cookieName}=${TOKEN}`,
        ],
      })
      assert.equal(duplicateHost.status, 403)

      const foreignOrigin = await fetch(new URL('/api/snapshot', server.url), {
        headers: {
          cookie: `${server.cookieName}=${TOKEN}`,
          origin: 'http://office.example.com',
        },
      })
      assert.equal(foreignOrigin.status, 403)

      const localOrigin = await fetch(new URL('/api/snapshot', server.url), {
        headers: {
          cookie: `${server.cookieName}=${TOKEN}`,
          origin: new URL(server.url).origin,
        },
      })
      assert.equal(localOrigin.status, 200)
    })
  })

  test('accepts only GET and HEAD and exposes no action or brief route', async () => {
    await withServer(async (server) => {
      for (const method of ['POST', 'PUT', 'OPTIONS', 'DELETE']) {
        const response = await authed(server, '/api/snapshot', { method })
        assert.equal(response.status, 405, method)
        assert.equal(response.headers.get('allow'), 'GET, HEAD')
        assertOfficeHeaders(response)
      }
      const postWithForeignOrigin = await authed(server, '/', {
        method: 'POST',
        headers: { origin: 'http://foreign.example' },
      })
      assert.equal(postWithForeignOrigin.status, 405)
      assert.equal(postWithForeignOrigin.headers.get('allow'), 'GET, HEAD')
      assert.equal((await authed(server, '/api/brief')).status, 404)
      assert.equal((await authed(server, '/api/action')).status, 404)
      assert.equal((await authed(server, '/assets/other.png')).status, 404)
    })
  })

  test('serves exactly the fixed routes with the Office CSP and security headers', async () => {
    await withServer(async (server) => {
      const expected: Array<[string, string]> = [
        ['/', 'text/html'],
        ['/app.js', 'text/javascript'],
        ['/app.css', 'text/css'],
        ['/api/snapshot', 'application/json'],
        ['/assets/office.png', 'image/png'],
      ]
      for (const [path, type] of expected) {
        const response = await authed(server, path)
        assert.equal(response.status, 200, path)
        assert.match(response.headers.get('content-type') ?? '', new RegExp(type.replace('/', '\\/')), path)
        assertOfficeHeaders(response)
      }
      assert.equal((await authed(server, '/unknown')).status, 404)
      assert.equal(OFFICE_CSP, EXPECTED_CSP)
    })
  })

  test('HEAD returns the GET status, headers and Content-Length without a body', async () => {
    await withServer(async (server) => {
      for (const path of ['/', '/app.js', '/app.css', '/api/snapshot', '/assets/office.png']) {
        const get = await authed(server, path)
        const getBody = Buffer.from(await get.arrayBuffer())
        const head = await authed(server, path, { method: 'HEAD' })
        assert.equal(head.status, get.status, path)
        assert.equal(head.headers.get('content-length'), get.headers.get('content-length'), path)
        assert.equal(head.headers.get('content-length'), String(getBody.length), path)
        assert.equal(await head.text(), '', path)
        assertOfficeHeaders(head)
      }
    })
  })

  test('serves only the startup-selected atlas and never selects from a path or query', async () => {
    await withServer(async (server) => {
      const image = await authed(server, '/assets/office.png')
      assert.equal(image.status, 200)
      assert.equal(image.headers.get('content-type'), 'image/png')
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), ATLAS)

      const query = await authed(server, '/assets/office.png?theme=other&file=../../etc/passwd')
      assert.deepEqual(Buffer.from(await query.arrayBuffer()), ATLAS)
      assert.equal((await authed(server, '/assets/harbour-2.png')).status, 404)
    })
  })

  test('caches the first snapshot and reloads only for an explicit refresh', async () => {
    let loads = 0
    await withServer(
      async (server) => {
        await authed(server, '/api/snapshot')
        await authed(server, '/api/snapshot')
        assert.equal(loads, 1)
        await authed(server, '/api/snapshot?refresh=1')
        assert.equal(loads, 2)
      },
      {
        loadSnapshot: async () => {
          loads += 1
          return snapshot()
        },
      },
    )
  })

  test('returns a sanitized 503 on first-load failure and keeps the last good snapshot', async () => {
    let loads = 0
    let fail = false
    await withServer(
      async (server) => {
        fail = true
        const cold = await authed(server, '/api/snapshot')
        assert.equal(cold.status, 503)
        const coldBody = await cold.text()
        assert.match(coldBody, /unavailable/i)
        assert.doesNotMatch(coldBody, /secret raw failure/)

        fail = false
        const good = await authed(server, '/api/snapshot')
        assert.equal(good.status, 200)
        const before = await good.json()

        fail = true
        const refresh = await authed(server, '/api/snapshot?refresh=1')
        assert.equal(refresh.status, 503)
        assert.doesNotMatch(await refresh.text(), /secret raw failure/)

        const kept = await authed(server, '/api/snapshot')
        assert.equal(kept.status, 200)
        assert.deepEqual(await kept.json(), before)
      },
      {
        loadSnapshot: async () => {
          loads += 1
          if (fail) throw new Error('secret raw failure')
          return snapshot()
        },
      },
    )
    assert.ok(loads >= 3)
  })

  test('the snapshot carries presentation labels and sanitized theme notices unchanged', async () => {
    await withServer(async (server) => {
      const response = await authed(server, '/api/snapshot')
      const body = (await response.json()) as {
        themeId: string | null
        notices: string[]
        presentation: { themeId: string; name: string; labels: Record<string, string>; notices: string[] }
      }
      assert.equal(body.presentation.themeId, 'harbour-2')
      assert.equal(body.presentation.name, 'Harbour Lantern FC')
      assert.equal(body.presentation.labels.presidency, 'The board')
      assert.deepEqual(body.presentation.notices, THEME.notices)
      assert.deepEqual(body.notices, ['snapshot notice'])
    })
  })
})

const staged = {
  exists: false,
  createdAt: null,
  inputHash: null,
  files: [],
  summary: { files: 0, added: 0, removed: 0 },
}

function envelope(data: unknown): DashboardInvokeResult {
  return { exitCode: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' }
}

describe('Office compatibility with the existing dashboard', () => {
  test('the single-repo dashboard keeps img-src none, its routes, and no office image route', async () => {
    const invoke = async (args: string[]): Promise<DashboardInvokeResult> =>
      envelope(args[0] === 'crew' ? { crew: [] } : {})
    const dashboard: DashboardServerHandle = await createDashboardServer({
      cwd: '/repo',
      invoke,
      readStaged: () => staged,
      token: TOKEN,
    })
    try {
      const cookie = `${dashboard.cookieName}=${TOKEN}`
      const page = await fetch(new URL('/', dashboard.url), { headers: { cookie } })
      assert.equal(page.status, 200)
      const csp = page.headers.get('content-security-policy') ?? ''
      assert.equal(
        csp,
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      )
      assert.match(csp, /img-src 'none'/)
      assert.doesNotMatch(csp, /img-src 'self'/)

      assert.equal((await fetch(new URL('/app.js', dashboard.url), { headers: { cookie } })).status, 200)
      assert.equal((await fetch(new URL('/app.css', dashboard.url), { headers: { cookie } })).status, 200)
      assert.equal((await fetch(new URL('/api/snapshot', dashboard.url), { headers: { cookie } })).status, 200)
      assert.equal((await fetch(new URL('/assets/office.png', dashboard.url), { headers: { cookie } })).status, 404)
      assert.equal((await fetch(new URL('/api/action', dashboard.url), { headers: { cookie } })).status, 404)
    } finally {
      await dashboard.close()
    }
  })
})
