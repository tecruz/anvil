/**
 * The isolated, loopback-only Office HTTP listener.
 *
 * It is deliberately separate from the single-repo dashboard listener: the Office page has
 * its own routes, its own CSP (with `img-src 'self'` only for the fixed atlas), its own
 * session cookie and its own cached portfolio snapshot. No route accepts a command, path,
 * theme id, file name or repository from a request. The only POST routes are the three
 * dispatch routes, present only when dispatch is deliberately wired in, and none of them
 * can launch anything: the listener never starts a process.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:http'
import { OFFICE_CSS, OFFICE_HTML, OFFICE_JS } from './office-assets.ts'
import { checkDispatchPost, type DispatchTokenAuthority } from './office-dispatch.ts'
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

/** The only POST routes, and only when dispatch is wired in. */
const DISPATCH_ROUTES = new Set(['/api/dispatch/preview', '/api/dispatch/accept', '/api/dispatch/order'])

/**
 * What an opaque selection id names.
 *
 * Resolved server-side from state the listener already holds, never from the request: the
 * page sends only the id, and every field here is revalidated by the caller before an
 * order is created.
 */
export interface OfficeDispatchSelection {
  id: string
  /** The snapshot generation the selection was made against. */
  snapshotGeneration: string
  slotId: string
  /** Canonical slot root. */
  repositoryRoot: string
  claimKey: string
  branch: string
  ticket: { provider: string; id: string; key: string } | null
}

/**
 * A page-safe refusal for an expected dispatch selection or target conflict.
 *
 * `message` is the only text the browser receives; internal diagnostics stay on the CLI
 * side in `diagnostic`, which is never serialized into an HTTP response.
 */
export class OfficeDispatchRefusal extends Error {
  readonly code: string
  readonly diagnostic: string | null

  constructor(code: string, message: string, options: { diagnostic?: string; cause?: unknown } = {}) {
    super(message)
    this.name = 'OfficeDispatchRefusal'
    this.code = code
    this.diagnostic = options.diagnostic ?? null
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/**
 * The dispatch wiring, supplied by the CLI only when dispatch was deliberately enabled.
 *
 * The listener owns the HTTP checks and the tokens; the CLI owns the store and the
 * selections, because the dashboard package has no dependency on either.
 */
export interface OfficeDispatchWiring {
  authority: DispatchTokenAuthority
  instructionChars: number
  instructionBytes: number
  bodyBytes: number
  /**
   * Whether this host can actually launch, with the specific reason when it cannot.
   * Display only: the browser can never authorize a launch from it.
   */
  availability?: { available: boolean; code: string; reason: string | null }
  resolveSelection(selectionId: string): OfficeDispatchSelection | null
  /**
   * The page-safe selections of the current snapshot and the claims refused with a reason.
   * Optional: a caller can wire dispatch without offering anything on the page.
   */
  listSelections?(): {
    selections: OfficeDispatchSelection[]
    refused: { slotId: string; claimKey: string | null; reason: string }[]
  }
  createPendingOrder(input: {
    selection: OfficeDispatchSelection
    instruction: string
    instructionDigest: string
    sessionId: string
  }): Promise<{ orderId: string }>
}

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
  /** Off by default: present only when dispatch was deliberately enabled. */
  dispatch?: OfficeDispatchWiring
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

/**
 * Read a request body up to `limit`.
 *
 * An oversize upload is drained and then refused, never stored and never left half-read
 * on the socket: the refusal is a response the client can read.
 */
async function readBoundedBody(
  req: IncomingMessage,
  limit: number,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number; message: string }> {
  const chunks: Buffer[] = []
  let total = 0
  let oversize = false
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += bytes.length
    if (total > limit) oversize = true
    else chunks.push(bytes)
  }
  if (oversize) {
    return { ok: false, status: 413, message: `Request body is limited to ${String(limit)} bytes.` }
  }
  return { ok: true, bytes: Buffer.concat(chunks) }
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

      // POST exists only for the dispatch routes, and only when dispatch was wired in.
      // Without it, every POST is refused uniformly, exactly as before.
      if (req.method === 'POST') {
        if (options.dispatch === undefined || !DISPATCH_ROUTES.has(url.pathname)) {
          res.setHeader('allow', 'GET, HEAD')
          send(req, res, 405, 'Method not allowed\n', 'text/plain; charset=utf-8')
          return
        }
        const body = await readBoundedBody(req, options.dispatch.bodyBytes)
        if (!body.ok) {
          sendJson(req, res, body.status, { error: body.message })
          return
        }
        // The strict check: exact loopback Host, Origin exactly http://<Host>, one value
        // per security header, the session cookie, exact JSON content type, bounded body.
        const check = checkDispatchPost({
          port: boundPort,
          rawHeaders: req.rawHeaders,
          body: body.bytes,
          cookieName,
          sessionToken: token,
          instructionChars: options.dispatch.instructionChars,
          instructionBytes: options.dispatch.instructionBytes,
          bodyBytes: options.dispatch.bodyBytes,
        })
        if (!check.ok) {
          sendJson(req, res, check.status, { error: check.message })
          return
        }
        const selection = options.dispatch.resolveSelection(check.selectionId)
        if (selection === null) {
          sendJson(req, res, 404, { error: 'Unknown selection.' })
          return
        }
        const binding = {
          selectionId: selection.id,
          snapshotGeneration: selection.snapshotGeneration,
          instructionDigest: check.instructionDigest,
          sessionId: check.sessionId,
        }
        if (url.pathname === '/api/dispatch/preview') {
          // Creates nothing: it renders the preview and issues the one-use token.
          const issued = options.dispatch.authority.issuePreview(binding)
          sendJson(req, res, 200, {
            previewToken: issued.token,
            expiresAt: new Date(issued.expiresAt).toISOString(),
            preview: {
              selection: {
                slotId: selection.slotId,
                repositoryRoot: selection.repositoryRoot,
                claimKey: selection.claimKey,
                branch: selection.branch,
                ticket: selection.ticket,
              },
              instruction: check.instruction,
              instructionDigest: check.instructionDigest,
              snapshotGeneration: selection.snapshotGeneration,
            },
          })
          return
        }
        if (url.pathname === '/api/dispatch/accept') {
          if (check.previewToken === null) {
            sendJson(req, res, 403, { error: 'A preview token is required.' })
            return
          }
          const accepted = options.dispatch.authority.acceptPreview(check.previewToken, binding)
          if (accepted === null) {
            sendJson(req, res, 403, {
              error: 'The preview token is missing, expired or no longer matches this selection.',
            })
            return
          }
          sendJson(req, res, 200, {
            writeToken: accepted.token,
            expiresAt: new Date(accepted.expiresAt).toISOString(),
          })
          return
        }
        // /api/dispatch/order: the write token authorizes exactly one PENDING order. It is
        // consumed before creation, so a target that changed since preview cannot be
        // retried with the same token; the refusal is a client error, not a server crash.
        if (check.writeToken === null || !options.dispatch.authority.consumeWrite(check.writeToken, binding)) {
          sendJson(req, res, 403, { error: 'The write token is missing, expired or already used.' })
          return
        }
        let created: { orderId: string }
        try {
          created = await options.dispatch.createPendingOrder({
            selection,
            instruction: check.instruction,
            instructionDigest: check.instructionDigest,
            sessionId: check.sessionId,
          })
        } catch (error) {
          if (error instanceof OfficeDispatchRefusal) {
            // An expected target/selection conflict: the message was written to be safe
            // for the page, and the diagnostic stays on the CLI side.
            sendJson(req, res, 409, { error: error.message, code: error.code })
            return
          }
          // Anything else is internal: filesystem, Git or store detail must not reach the
          // browser, and it is not a stale-target conflict.
          sendJson(req, res, 500, { error: 'The dispatch order could not be created.' })
          return
        }
        sendJson(req, res, 201, { orderId: created.orderId, state: 'PENDING' })
        return
      }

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
          // The page may name a selection, never a target or a command: each entry is the
          // server-resolved, page-safe view of one claim, and submit re-proves it.
          const dispatchList = options.dispatch?.listSelections?.()
          sendJson(req, res, 200, {
            ...value,
            // Whether the page may offer dispatch controls at all. Approval still happens
            // in the terminal that started the listener, never in the browser.
            dispatch:
              options.dispatch === undefined
                ? { enabled: false, approval: 'terminal' }
                : {
                    enabled: true,
                    approval: 'terminal',
                    instructionChars: options.dispatch.instructionChars,
                    availability: options.dispatch.availability ?? null,
                    // The page gets a label to show and the opaque id to submit: never a
                    // target, path or command it could send back.
                    selections: (dispatchList?.selections ?? []).map((selection) => ({
                      id: selection.id,
                      label: `${selection.slotId} · ${selection.claimKey} (${selection.branch})${selection.ticket === null ? '' : ` · ${selection.ticket.key}`}`,
                    })),
                    refused: dispatchList?.refused ?? [],
                  },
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
