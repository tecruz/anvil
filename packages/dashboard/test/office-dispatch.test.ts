/**
 * The Office dispatch request authority: tokens and the strict POST check.
 *
 * Pure unit tests with an injected clock and token source, so expiry and single-use are
 * observed exactly rather than raced against real time. No HTTP server, no process.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  checkDispatchPost,
  type DispatchBinding,
  type DispatchPostRequest,
  DispatchTokenAuthority,
  PREVIEW_TOKEN_HEADER,
  WRITE_TOKEN_HEADER,
} from '../src/office-dispatch.ts'

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let value = start
  return { now: () => value, advance: (ms: number) => (value += ms) }
}

function counter(): () => string {
  let n = 0
  return () => {
    n += 1
    return n.toString(16).padStart(8, '0')
  }
}

function binding(overrides: Partial<DispatchBinding> = {}): DispatchBinding {
  return {
    selectionId: 'sel-1',
    snapshotGeneration: 'gen-1',
    instructionDigest: 'a'.repeat(64),
    sessionId: 'session-secret',
    ...overrides,
  }
}

function authority(overrides: Partial<ConstructorParameters<typeof DispatchTokenAuthority>[0]> = {}) {
  const time = clock()
  const tokens = new DispatchTokenAuthority({
    previewTokenMs: 5 * 60_000,
    writeTokenMs: 60_000,
    approvalMs: 10 * 60_000,
    now: time.now,
    randomToken: counter(),
    ...overrides,
  })
  return { tokens, time }
}

describe('dispatch tokens', () => {
  test('a preview token is single-use and yields one write token', () => {
    const { tokens } = authority()
    const issued = tokens.issuePreview(binding())
    const accepted = tokens.acceptPreview(issued.token, binding())
    assert.ok(accepted !== null)
    assert.equal(tokens.acceptPreview(issued.token, binding()), null, 'a replay is refused')
    assert.equal(tokens.consumeWrite(accepted.token, binding()), true)
    assert.equal(tokens.consumeWrite(accepted.token, binding()), false, 'the write token is single-use too')
  })

  test('a token is refused when any bound field changes', () => {
    const { tokens } = authority()
    const issued = tokens.issuePreview(binding())
    assert.equal(tokens.acceptPreview(issued.token, binding({ instructionDigest: 'b'.repeat(64) })), null)
    assert.deepEqual(tokens.counts(), { previews: 0, writes: 0, approvals: 0 }, 'a mismatch consumes the token')
  })

  test('a changed selection after the write token was issued is refused', () => {
    const { tokens } = authority()
    const accepted = tokens.acceptPreview(tokens.issuePreview(binding()).token, binding())
    assert.ok(accepted !== null)
    assert.equal(tokens.consumeWrite(accepted.token, binding({ snapshotGeneration: 'gen-2' })), false)
  })

  test('a preview token expires after five minutes', () => {
    const { tokens, time } = authority()
    const issued = tokens.issuePreview(binding())
    time.advance(5 * 60_000)
    assert.equal(tokens.acceptPreview(issued.token, binding()), null)
  })

  test('a write token expires after sixty seconds', () => {
    const { tokens, time } = authority()
    const accepted = tokens.acceptPreview(tokens.issuePreview(binding()).token, binding())
    assert.ok(accepted !== null)
    time.advance(60_000)
    assert.equal(tokens.consumeWrite(accepted.token, binding()), false)
  })

  test('the typed approval is single-use, bound, and never satisfies a wrong phrase', () => {
    const { tokens } = authority()
    const approval = tokens.issueApproval(binding(), 'order-123')
    assert.equal(tokens.typeApproval(approval.id, 'order-124'), 'wrong')
    assert.equal(tokens.consumeApproval(approval.id, binding()), false, 'an unapproved record is not consumable')
    assert.equal(tokens.typeApproval(approval.id, 'order-123'), 'approved')
    assert.equal(
      tokens.consumeApproval(approval.id, binding({ selectionId: 'sel-2' })),
      false,
      'a changed binding is refused',
    )
    assert.equal(tokens.typeApproval(approval.id, 'order-123'), 'missing', 'consumption is final')
  })

  test('an approval typed for one binding is consumed by that binding only', () => {
    const { tokens } = authority()
    const approval = tokens.issueApproval(binding(), 'order-123')
    assert.equal(tokens.typeApproval(approval.id, 'order-123'), 'approved')
    assert.equal(tokens.consumeApproval(approval.id, binding()), true)
    assert.equal(tokens.consumeApproval(approval.id, binding()), false)
  })

  test('the approval expires on its own timeout', () => {
    const { tokens, time } = authority()
    const approval = tokens.issueApproval(binding(), 'order-123')
    assert.equal(tokens.typeApproval(approval.id, 'order-123'), 'approved')
    time.advance(10 * 60_000)
    assert.equal(tokens.consumeApproval(approval.id, binding()), false)
  })
})

function request(overrides: Partial<DispatchPostRequest> = {}): DispatchPostRequest {
  const body = Buffer.from(JSON.stringify({ selectionId: 'sel-1', instruction: 'Fix the test.' }))
  return {
    port: 4321,
    rawHeaders: [
      'Host',
      '127.0.0.1:4321',
      'Origin',
      'http://127.0.0.1:4321',
      'Cookie',
      'anvil_office=session-secret',
      'Content-Type',
      'application/json',
      'Sec-Fetch-Site',
      'same-origin',
    ],
    body,
    cookieName: 'anvil_office',
    sessionToken: 'session-secret',
    instructionChars: 2_000,
    instructionBytes: 4_096,
    bodyBytes: 8 * 1024,
    ...overrides,
  }
}

describe('the strict dispatch POST check', () => {
  test('a well-formed same-origin request is accepted', () => {
    const result = checkDispatchPost(request())
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.selectionId, 'sel-1')
      assert.equal(result.instruction, 'Fix the test.')
      assert.match(result.instructionDigest, /^[0-9a-f]{64}$/)
      assert.equal(result.previewToken, null)
      assert.equal(result.writeToken, null)
    }
  })

  test('both loopback authorities are accepted, and nothing else', () => {
    for (const host of ['127.0.0.1:4321', 'localhost:4321']) {
      const result = checkDispatchPost(
        request({
          rawHeaders: [
            'Host',
            host,
            'Origin',
            `http://${host}`,
            'Cookie',
            'anvil_office=session-secret',
            'Content-Type',
            'application/json',
          ],
        }),
      )
      assert.equal(result.ok, true, host)
    }
    for (const host of ['127.0.0.1:4322', 'evil.example:4321', '127.0.0.1', 'LOCALHOST:4321']) {
      const result = checkDispatchPost(request({ rawHeaders: ['Host', host, 'Origin', `http://${host}`] }))
      assert.equal(result.ok, false, host)
      if (!result.ok) assert.equal(result.status, 403)
    }
  })

  test('the origin must be exactly http://<request host>, case included', () => {
    for (const origin of [
      undefined,
      'null',
      'http://127.0.0.1:4321/',
      'https://127.0.0.1:4321',
      'http://LOCALHOST:4321',
      'http://127.0.0.1:4322',
    ]) {
      const headers = [
        'Host',
        '127.0.0.1:4321',
        'Cookie',
        'anvil_office=session-secret',
        'Content-Type',
        'application/json',
      ]
      const rawHeaders = origin === undefined ? headers : [...headers, 'Origin', origin]
      const result = checkDispatchPost(request({ rawHeaders }))
      assert.equal(result.ok, false, String(origin))
      if (!result.ok) assert.equal(result.status, 403)
    }
  })

  test('a duplicate security header is refused rather than resolved', () => {
    const result = checkDispatchPost(
      request({
        rawHeaders: [
          'Host',
          '127.0.0.1:4321',
          'Origin',
          'http://127.0.0.1:4321',
          'Origin',
          'http://127.0.0.1:4321',
          'Cookie',
          'anvil_office=session-secret',
          'Content-Type',
          'application/json',
        ],
      }),
    )
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 403)
  })

  test('the session cookie is required and must be the session token', () => {
    for (const cookie of [undefined, 'anvil_office=wrong', 'other=session-secret']) {
      const headers = ['Host', '127.0.0.1:4321', 'Origin', 'http://127.0.0.1:4321', 'Content-Type', 'application/json']
      const rawHeaders = cookie === undefined ? headers : [...headers, 'Cookie', cookie]
      const result = checkDispatchPost(request({ rawHeaders }))
      assert.equal(result.ok, false, String(cookie))
      if (!result.ok) assert.equal(result.status, 403)
    }
  })

  test('a cross-site fetch metadata is refused when present', () => {
    const rawHeaders = [
      'Host',
      '127.0.0.1:4321',
      'Origin',
      'http://127.0.0.1:4321',
      'Cookie',
      'anvil_office=session-secret',
      'Content-Type',
      'application/json',
      'Sec-Fetch-Site',
      'cross-site',
    ]
    assert.equal(checkDispatchPost(request({ rawHeaders })).ok, false)
  })

  test('the content type is exact', () => {
    for (const contentType of [
      'application/json; charset=utf-8',
      'text/plain',
      'application/x-www-form-urlencoded',
      undefined,
    ]) {
      const headers = [
        'Host',
        '127.0.0.1:4321',
        'Origin',
        'http://127.0.0.1:4321',
        'Cookie',
        'anvil_office=session-secret',
      ]
      const rawHeaders = contentType === undefined ? headers : [...headers, 'Content-Type', contentType]
      const result = checkDispatchPost(request({ rawHeaders }))
      assert.equal(result.ok, false, String(contentType))
      if (!result.ok) assert.equal(result.status, 415)
    }
  })

  test('the body is bounded, strict UTF-8 and strict JSON', () => {
    const tooBig = checkDispatchPost(request({ body: Buffer.alloc(9 * 1024), bodyBytes: 8 * 1024 }))
    assert.equal(tooBig.ok, false)
    if (!tooBig.ok) assert.equal(tooBig.status, 413)

    const invalidUtf8 = checkDispatchPost(request({ body: Buffer.from([0x7b, 0xff, 0x7d]) }))
    assert.equal(invalidUtf8.ok, false)
    if (!invalidUtf8.ok) assert.equal(invalidUtf8.status, 400)

    for (const body of [
      '[1]',
      '"x"',
      'null',
      '{',
      '{"selectionId":"sel-1"}',
      '{"selectionId":"sel-1","instruction":"x","extra":1}',
    ]) {
      const result = checkDispatchPost(request({ body: Buffer.from(body) }))
      assert.equal(result.ok, false, body)
      if (!result.ok) assert.equal(result.status, 400, body)
    }
  })

  test('the instruction is bounded in code points and bytes', () => {
    const long = JSON.stringify({ selectionId: 'sel-1', instruction: 'a'.repeat(2_001) })
    const result = checkDispatchPost(request({ body: Buffer.from(long) }))
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 413)

    const emoji = JSON.stringify({ selectionId: 'sel-1', instruction: '😀'.repeat(1_025) })
    const bytes = checkDispatchPost(request({ body: Buffer.from(emoji) }))
    assert.equal(bytes.ok, false)
    if (!bytes.ok) assert.equal(bytes.status, 413)
  })

  test('the selection id is an opaque bounded id, never a path', () => {
    for (const selectionId of ['', '../etc', 'a b', 'x'.repeat(129), 7]) {
      const result = checkDispatchPost(
        request({ body: Buffer.from(JSON.stringify({ selectionId, instruction: 'x' })) }),
      )
      assert.equal(result.ok, false, String(selectionId))
    }
  })

  test('the token headers are read exactly once', () => {
    const rawHeaders = [...request().rawHeaders, PREVIEW_TOKEN_HEADER, 'preview-1', WRITE_TOKEN_HEADER, 'write-1']
    const result = checkDispatchPost(request({ rawHeaders }))
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.previewToken, 'preview-1')
      assert.equal(result.writeToken, 'write-1')
    }
    const duplicated = checkDispatchPost(request({ rawHeaders: [...rawHeaders, PREVIEW_TOKEN_HEADER, 'preview-2'] }))
    assert.equal(duplicated.ok, false)
  })
})
