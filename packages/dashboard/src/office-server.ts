/**
 * The isolated, loopback-only Office HTTP listener.
 *
 * It is deliberately separate from the single-repo dashboard listener: the Office page has
 * its own routes, its own CSP (with `img-src 'self'` only for the fixed atlas), its own
 * session cookie and its own cached portfolio snapshot. There is no route that accepts a
 * command, path, theme id, file name or repository from a request, and no POST route at all.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:http'
import { OFFICE_CSS, OFFICE_HTML, OFFICE_JS } from './office-assets.ts'
import type { OfficeSnapshot } from './office-snapshot.ts'
import type { OfficeThemeLabelKey } from './theme.ts'

const COOKIE_PREFIX = 'anvil_office'
const HOST = '127.0.0.1'

/** ADR-0029's one exception to the dashboard's `img-src 'none'` policy. */
export const OFFICE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

const ROUTES = new Set(['/', '/app.js', '/app.css', '/api/snapshot', '/assets/office.png'])

export interface OfficeServerTheme {
  themeId: string | null
  name: string | null
  labels: Partial<Record<OfficeThemeLabelKey, string>>
  atlas: Uint8Array
  notices: readonly string[]
}

export interface OfficeServerOptions {
  loadSnapshot: () => Promise<OfficeSnapshot>
  theme: OfficeServerTheme
  /** 0 asks the OS for an ephemeral port. There is deliberately no host option. */
  port?: number
  /** Injected for deterministic tests and internal callers. */
  token?: string
}

export interface OfficeServerHandle {
  url: string
  token: string
  port: number
  cookieName: string
  close(): Promise<void>
}

function send(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): void {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': String(bytes.length),
    'cache-control': 'no-store',
    'content-security-policy': OFFICE_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(bytes)
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, value: unknown): void {
  send(req, res, status, JSON.stringify(value), 'application/json; charset=utf-8')
}

/** Read a header exactly once. A duplicate Host or Origin is ambiguous and therefore refused. */
function singleHeader(req: IncomingMessage, name: string): string | undefined {
  let value: string | undefined
  let count = 0
  const wanted = name.toLowerCase()
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if ((req.rawHeaders[index] ?? '').toLowerCase() !== wanted) continue
    count += 1
    value = req.rawHeaders[index + 1]
  }
  return count === 1 ? value : undefined
}

function headerCount(req: IncomingMessage, name: string): number {
  const wanted = name.toLowerCase()
  let count = 0
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if ((req.rawHeaders[index] ?? '').toLowerCase() === wanted) count += 1
  }
  return count
}

function hostAllowed(host: string | undefined, port: number): boolean {
  if (host === undefined) return false
  const allowed = new Set([`${HOST}:${String(port)}`, `localhost:${String(port)}`])
  return allowed.has(host.toLowerCase())
}

function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined || host === undefined) return false
  return origin.toLowerCase() === `http://${host.toLowerCase()}`
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (header === undefined) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=')
  }
  return null
}

function sameToken(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function createOfficeServer(options: OfficeServerOptions): Promise<OfficeServerHandle> {
  const port = options.port ?? 0
  const token = options.token ?? randomBytes(24).toString('base64url')
  const cookieName = `${COOKIE_PREFIX}_${randomBytes(6).toString('base64url')}`
  // Copy the startup-selected bytes once. No request can reach a file or choose a theme.
  const atlas = Buffer.from(options.theme.atlas)
  const themeId = options.theme.themeId
  const themeName = options.theme.name
  const themeLabels = { ...options.theme.labels }
  const themeNotices = [...options.theme.notices]
  let boundPort = port
  let cache: OfficeSnapshot | null = null
  let pending: Promise<OfficeSnapshot> | null = null

  const snapshot = (refresh: boolean): Promise<OfficeSnapshot> => {
    if (!refresh && cache !== null) return Promise.resolve(cache)
    if (pending === null) {
      pending = options
        .loadSnapshot()
        .then((value) => {
          cache = value
          return value
        })
        .finally(() => {
          pending = null
        })
    }
    return pending
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${HOST}`)
      const requestHost = singleHeader(req, 'host')
      if (!hostAllowed(requestHost, boundPort)) {
        send(req, res, 403, 'Forbidden host\n', 'text/plain; charset=utf-8')
        return
      }

      // Method errors come before any route or Origin handling: an unsupported method is
      // refused uniformly, including every POST.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD')
        send(req, res, 405, 'Method not allowed\n', 'text/plain; charset=utf-8')
        return
      }

      // An Origin is optional on GET/HEAD, but if one is supplied it must be this listener.
      if (headerCount(req, 'origin') > 1) {
        send(req, res, 403, 'Forbidden origin\n', 'text/plain; charset=utf-8')
        return
      }
      const origin = singleHeader(req, 'origin')
      if (origin !== undefined && !originAllowed(origin, requestHost)) {
        send(req, res, 403, 'Forbidden origin\n', 'text/plain; charset=utf-8')
        return
      }

      // Unknown paths are 404 before authentication: there is no route to probe.
      if (!ROUTES.has(url.pathname)) {
        send(req, res, 404, 'Not found\n', 'text/plain; charset=utf-8')
        return
      }

      const supplied = url.searchParams.get('token')
      const cookie = cookieValue(singleHeader(req, 'cookie'), cookieName)
      const authorized =
        (supplied !== null && sameToken(supplied, token)) || (cookie !== null && sameToken(cookie, token))

      if (url.pathname === '/') {
        if (supplied !== null && sameToken(supplied, token)) {
          send(req, res, 302, '', 'text/plain; charset=utf-8', {
            location: '/',
            'set-cookie': `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict`,
          })
          return
        }
        if (!authorized) {
          send(req, res, 401, 'This office needs the session URL printed at startup.\n', 'text/plain; charset=utf-8')
          return
        }
        send(req, res, 200, OFFICE_HTML, 'text/html; charset=utf-8')
        return
      }

      if (!authorized) {
        send(req, res, 401, 'Unauthorized\n', 'text/plain; charset=utf-8')
        return
      }

      if (url.pathname === '/app.js') {
        send(req, res, 200, OFFICE_JS, 'text/javascript; charset=utf-8')
        return
      }
      if (url.pathname === '/app.css') {
        send(req, res, 200, OFFICE_CSS, 'text/css; charset=utf-8')
        return
      }
      if (url.pathname === '/assets/office.png') {
        send(req, res, 200, atlas, 'image/png')
        return
      }
      if (url.pathname === '/api/snapshot') {
        try {
          const value = await snapshot(url.searchParams.get('refresh') === '1')
          sendJson(req, res, 200, {
            ...value,
            presentation: {
              themeId,
              name: themeName,
              labels: { ...themeLabels },
              notices: [...themeNotices],
            },
          })
        } catch {
          sendJson(req, res, 503, { error: 'The Office snapshot is unavailable.' })
        }
        return
      }

      send(req, res, 404, 'Not found\n', 'text/plain; charset=utf-8')
    })().catch(() => {
      if (!res.headersSent) {
        send(req, res, 500, 'The Office listener could not complete the request.\n', 'text/plain; charset=utf-8')
      } else {
        res.end()
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, HOST, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  boundPort = address !== null && typeof address === 'object' ? address.port : port
  return {
    url: `http://${HOST}:${String(boundPort)}/?token=${token}`,
    token,
    port: boundPort,
    cookieName,
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      })
    },
  }
}
