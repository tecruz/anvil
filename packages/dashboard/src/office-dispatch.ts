/**
 * The Office dispatch request authority (Phase C, slice 2, part 1).
 *
 * [ADR-0030](../../../docs/adr/0030-office-handoff-to-opencode.md) and
 * [ADR-0033](../../../docs/adr/0033-enabling-office-dispatch.md) define the security
 * sequence this module implements: a strict Host/Origin check for the two dispatch POSTs,
 * a bounded strict-UTF-8 body, a one-use preview confirmation token, a single-order write
 * token, and a typed terminal approval that no browser value can stand in for.
 *
 * Everything is in-memory and process-scoped. No token is ever written to disk, to a URL
 * or to a log, and stopping the listener makes all of them unusable. This module serves no
 * route and starts no process: the Office listener wires it in a later part of the slice,
 * and dispatch stays off.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** The header carrying the one-use preview confirmation token. */
export const PREVIEW_TOKEN_HEADER = 'x-anvil-preview-token'
/** The header carrying the single-order write token. */
export const WRITE_TOKEN_HEADER = 'x-anvil-write-token'

/** What a token is bound to. Any change to any field invalidates every token issued for it. */
export interface DispatchBinding {
  /** The opaque, server-issued selection id. */
  selectionId: string
  /** The snapshot generation the selection was made against. */
  snapshotGeneration: string
  /** The exact instruction digest. */
  instructionDigest: string
  /** The cookie session the token was issued to. */
  sessionId: string
}

function sameString(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function sameBinding(left: DispatchBinding, right: DispatchBinding): boolean {
  return (
    left.selectionId === right.selectionId &&
    left.snapshotGeneration === right.snapshotGeneration &&
    left.instructionDigest === right.instructionDigest &&
    sameString(left.sessionId, right.sessionId)
  )
}

export interface TokenAuthorityOptions {
  /** How long a preview confirmation token lives. */
  previewTokenMs: number
  /** How long a single-order write token lives. */
  writeTokenMs: number
  /** How long a typed terminal approval lives. */
  approvalMs: number
  /** Injected by tests. */
  now?: () => number
  /** Injected by tests. Real tokens are 192 random bits, base64url. */
  randomToken?: () => string
}

interface HeldToken {
  token: string
  binding: DispatchBinding
  expiresAt: number
}

interface HeldApproval {
  id: string
  binding: DispatchBinding
  /** The exact text the operator must type. */
  phrase: string
  expiresAt: number
  approved: boolean
}

/**
 * The in-memory authority for one Office listener process.
 *
 * Each token is single-use: consuming it removes it, so a replay is refused even before
 * expiry. A token whose binding no longer matches is refused and dropped: an expired or
 * stale token is never silently re-bound to a new selection.
 */
export class DispatchTokenAuthority {
  private readonly previews = new Map<string, HeldToken>()
  private readonly writes = new Map<string, HeldToken>()
  private readonly approvals = new Map<string, HeldApproval>()
  private readonly now: () => number
  private readonly randomToken: () => string
  private readonly options: TokenAuthorityOptions

  constructor(options: TokenAuthorityOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.randomToken = options.randomToken ?? (() => randomBytes(24).toString('base64url'))
  }

  /** Drop every token past its expiry. Called before every check, so a stale token is gone. */
  private sweep(): void {
    const now = this.now()
    for (const map of [this.previews, this.writes]) {
      for (const [key, held] of map) {
        if (held.expiresAt <= now) map.delete(key)
      }
    }
    for (const [key, held] of this.approvals) {
      if (held.expiresAt <= now) this.approvals.delete(key)
    }
  }

  /** Issue the one-use preview confirmation token for a rendered preview. */
  issuePreview(binding: DispatchBinding): { token: string; expiresAt: number } {
    this.sweep()
    const token = this.randomToken()
    const expiresAt = this.now() + this.options.previewTokenMs
    this.previews.set(token, { token, binding, expiresAt })
    return { token, expiresAt }
  }

  /**
   * Consume a preview token and, only on an exact binding match, return the write token.
   *
   * The acceptance step creates nothing: the write token authorizes at most one `PENDING`
   * order, never a launch.
   */
  acceptPreview(token: string, binding: DispatchBinding): { token: string; expiresAt: number } | null {
    this.sweep()
    const held = this.previews.get(token)
    if (held === undefined) return null
    // Single use, whatever the outcome: consuming on a mismatch too stops a token from
    // being replayed against a sequence of guesses.
    this.previews.delete(token)
    if (!sameBinding(held.binding, binding)) return null
    const write = this.randomToken()
    const expiresAt = this.now() + this.options.writeTokenMs
    this.writes.set(write, { token: write, binding, expiresAt })
    return { token: write, expiresAt }
  }

  /** Consume the write token, which must still be bound to the same selection. */
  consumeWrite(token: string, binding: DispatchBinding): boolean {
    this.sweep()
    const held = this.writes.get(token)
    if (held === undefined) return false
    this.writes.delete(token)
    return sameBinding(held.binding, binding)
  }

  /**
   * Register the typed terminal approval for one pending order.
   *
   * The phrase is chosen by the CLI (the order id), printed with the exact target and
   * instruction first, and must be typed in the terminal that started the listener. The
   * browser can never supply it.
   */
  issueApproval(binding: DispatchBinding, phrase: string): { id: string; expiresAt: number } {
    this.sweep()
    const id = this.randomToken()
    const expiresAt = this.now() + this.options.approvalMs
    this.approvals.set(id, { id, binding, phrase, expiresAt, approved: false })
    return { id, expiresAt }
  }

  /**
   * Record the operator's typed answer. A wrong phrase does not consume the approval, so a
   * typo can be retried; it expires on its own timeout.
   */
  typeApproval(approvalId: string, typed: string): 'approved' | 'wrong' | 'missing' {
    this.sweep()
    const held = this.approvals.get(approvalId)
    if (held === undefined) return 'missing'
    if (!sameString(typed, held.phrase)) return 'wrong'
    held.approved = true
    return 'approved'
  }

  /**
   * Consume an approved approval for the exact binding it was issued for.
   *
   * Single use, and refused if the binding changed after the approval was typed: a
   * selection, snapshot or instruction change needs a fresh typed approval.
   */
  consumeApproval(approvalId: string, binding: DispatchBinding): boolean {
    this.sweep()
    const held = this.approvals.get(approvalId)
    if (held === undefined || !held.approved) return false
    this.approvals.delete(approvalId)
    return sameBinding(held.binding, binding)
  }

  /** How many live records each kind holds. Tests use it to prove consumption. */
  counts(): { previews: number; writes: number; approvals: number } {
    this.sweep()
    return { previews: this.previews.size, writes: this.writes.size, approvals: this.approvals.size }
  }
}

/** A header the dispatch POSTs require exactly once. */
const SINGLE_HEADERS = ['host', 'origin', 'cookie', 'content-type', PREVIEW_TOKEN_HEADER, WRITE_TOKEN_HEADER]

/** One dispatch POST, as the listener sees it, without the listener. */
export interface DispatchPostRequest {
  /** The bound port, so the allowed Host values are exact serialized authorities. */
  port: number
  /** Every raw header name/value pair, in order, so duplicates are visible. */
  rawHeaders: readonly string[]
  body: Buffer
  /** The Office session cookie name and the process session token. */
  cookieName: string
  sessionToken: string
  /** Instruction bounds, from the CLI's one values table. */
  instructionChars: number
  instructionBytes: number
  /** The body cap, from the CLI's one values table. */
  bodyBytes: number
}

export type DispatchPostCheck =
  | {
      ok: true
      /** The selection and instruction the request names, already bounded. */
      selectionId: string
      instruction: string
      instructionDigest: string
      sessionId: string
      /** The token from the header the caller names, when present exactly once. */
      previewToken: string | null
      writeToken: string | null
    }
  | { ok: false; status: number; message: string }

/** One header's value when it appears exactly once; `undefined` otherwise. */
function exactlyOnce(rawHeaders: readonly string[], name: string): string | undefined {
  let value: string | undefined
  let count = 0
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if ((rawHeaders[index] ?? '').toLowerCase() !== name) continue
    count += 1
    value = rawHeaders[index + 1]
  }
  return count === 1 ? value : undefined
}

function appearsMoreThanOnce(rawHeaders: readonly string[], name: string): boolean {
  let count = 0
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if ((rawHeaders[index] ?? '').toLowerCase() === name) count += 1
  }
  return count > 1
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (header === undefined) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=')
  }
  return null
}

/**
 * Check one dispatch POST, strictly, and return what it names or why it is refused.
 *
 * Stricter than the listener's GET/HEAD check on purpose (ADR-0030): the Host must be one
 * of the exact serialized loopback authorities, and the Origin must be exactly
 * `http://<request Host>`, compared case-sensitively and never re-parsed. A missing,
 * `null`, malformed or differently-cased Origin is refused, as is a duplicate security
 * header. The cookie authenticates but never authorizes on its own.
 */
export function checkDispatchPost(request: DispatchPostRequest): DispatchPostCheck {
  for (const name of SINGLE_HEADERS) {
    if (appearsMoreThanOnce(request.rawHeaders, name)) {
      return { ok: false, status: 403, message: 'A security header appears more than once.' }
    }
  }

  const host = exactlyOnce(request.rawHeaders, 'host')
  const allowedHosts = [`127.0.0.1:${String(request.port)}`, `localhost:${String(request.port)}`]
  if (host === undefined || !allowedHosts.includes(host)) {
    return { ok: false, status: 403, message: 'Forbidden host.' }
  }

  const origin = exactlyOnce(request.rawHeaders, 'origin')
  if (origin === undefined || origin !== `http://${host}`) {
    return { ok: false, status: 403, message: 'Forbidden origin.' }
  }

  const fetchSite = exactlyOnce(request.rawHeaders, 'sec-fetch-site')
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    return { ok: false, status: 403, message: 'Forbidden fetch site.' }
  }

  const cookie = cookieValue(exactlyOnce(request.rawHeaders, 'cookie'), request.cookieName)
  if (cookie === null || !sameString(cookie, request.sessionToken)) {
    return { ok: false, status: 403, message: 'Forbidden.' }
  }

  if (exactlyOnce(request.rawHeaders, 'content-type') !== 'application/json') {
    return { ok: false, status: 415, message: 'Use Content-Type: application/json.' }
  }

  if (request.body.length > request.bodyBytes) {
    return { ok: false, status: 413, message: `Request body is limited to ${String(request.bodyBytes)} bytes.` }
  }

  let parsed: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(request.body)
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, message: 'Request body must be strict UTF-8 JSON.' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, status: 400, message: 'Request body must be a JSON object.' }
  }
  const body = parsed as Record<string, unknown>
  for (const key of Object.keys(body)) {
    if (key !== 'selectionId' && key !== 'instruction') {
      return { ok: false, status: 400, message: `Unknown request field: ${key}` }
    }
  }
  const selectionId = body.selectionId
  if (typeof selectionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(selectionId)) {
    return { ok: false, status: 400, message: 'selectionId must be an opaque server-issued id.' }
  }
  const instruction = body.instruction
  if (typeof instruction !== 'string' || instruction.trim() === '') {
    return { ok: false, status: 400, message: 'instruction must be a non-empty string.' }
  }
  const characters = [...instruction].length
  const bytes = Buffer.byteLength(instruction, 'utf8')
  if (characters > request.instructionChars || bytes > request.instructionBytes) {
    return {
      ok: false,
      status: 413,
      message: `instruction is ${String(characters)} characters and ${String(bytes)} bytes; the cap is ${String(request.instructionChars)} characters and ${String(request.instructionBytes)} bytes.`,
    }
  }

  return {
    ok: true,
    selectionId,
    instruction,
    instructionDigest: createHash('sha256').update(instruction, 'utf8').digest('hex'),
    sessionId: cookie,
    previewToken: exactlyOnce(request.rawHeaders, PREVIEW_TOKEN_HEADER) ?? null,
    writeToken: exactlyOnce(request.rawHeaders, WRITE_TOKEN_HEADER) ?? null,
  }
}
