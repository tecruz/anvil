/**
 * The Office listener's dispatch POSTs, wired in.
 *
 * A real loopback server runs with a fake snapshot loader and an injected order creator:
 * no process is spawned, no OpenCode runs, and nothing is written outside the server's
 * memory. The tokens are the real authority, only with an injected clock-free lifetime.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  createOfficeServer,
  DispatchTokenAuthority,
  OFFICE_SLOT_NAMES,
  OfficeDispatchRefusal,
  type OfficeDispatchSelection,
  type OfficeDispatchWiring,
  type OfficeServerHandle,
  type OfficeSnapshot,
} from '@anvil/dashboard'

const TOKEN = 'office-dispatch-server-token'
const ATLAS = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
const THEME = { themeId: null, name: null, labels: {}, atlas: ATLAS, notices: [] }

function snapshot(): OfficeSnapshot {
  const at = '2026-12-16T10:00:00.000Z'
  return {
    schemaVersion: 1,
    snapshotAt: at,
    slots: OFFICE_SLOT_NAMES.map((name) => ({
      name,
      status: 'not-configured',
      configuredRoot: null,
      canonicalRoot: null,
      reason: 'not configured',
      youthAcademy: false,
      sources: {
        doctor: { status: 'ok', data: null, error: null, argv: [], cwd: '/repo', snapshotAt: at },
        plan: { status: 'ok', data: null, error: null, argv: [], cwd: '/repo', snapshotAt: at },
        crewStatus: { status: 'ok', data: null, error: null, argv: [], cwd: '/repo', snapshotAt: at },
      },
    })),
    themeId: null,
    notices: [],
  }
}

const SELECTION: OfficeDispatchSelection = {
  id: 'sel-1',
  snapshotGeneration: 'gen-1',
  slotId: 'anvil',
  repositoryRoot: process.cwd(),
  claimKey: 'gh-42',
  branch: 'gh-42-fix',
  ticket: { provider: 'github', id: '42', key: 'gh-42' },
}

interface Harness {
  server: OfficeServerHandle
  created: { instruction: string; sessionId: string }[]
  authority: DispatchTokenAuthority
}

async function withServer<T>(
  fn: (harness: Harness) => Promise<T>,
  withDispatch = true,
  createPendingOrder?: OfficeDispatchWiring['createPendingOrder'],
): Promise<T> {
  const authority = new DispatchTokenAuthority({ previewTokenMs: 300_000, writeTokenMs: 60_000, approvalMs: 600_000 })
  const created: Harness['created'] = []
  const dispatch: OfficeDispatchWiring = {
    authority,
    instructionChars: 2_000,
    instructionBytes: 4_096,
    bodyBytes: 8 * 1024,
    resolveSelection: (id) => (id === SELECTION.id ? SELECTION : null),
    listSelections: () => ({
      selections: [SELECTION],
      refused: [{ slotId: 'CountryTracker', claimKey: 'gh-7', reason: 'the worktree is absent' }],
    }),
    createPendingOrder:
      createPendingOrder ??
      (async (input) => {
        created.push({ instruction: input.instruction, sessionId: input.sessionId })
        return { orderId: 'a'.repeat(32) }
      }),
  }
  const server = await createOfficeServer({
    loadSnapshot: async () => snapshot(),
    theme: THEME,
    token: TOKEN,
    ...(withDispatch ? { dispatch } : {}),
  })
  try {
    return await fn({ server, created, authority })
  } finally {
    await server.close()
  }
}

function post(
  server: OfficeServerHandle,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(new URL(path, server.url), {
    method: 'POST',
    headers: {
      cookie: `${server.cookieName}=${server.token}`,
      origin: `http://127.0.0.1:${server.port}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const BODY = { selectionId: 'sel-1', instruction: 'Fix the failing test in packages/core.' }

describe('dispatch on the Office listener', () => {
  test('without dispatch wiring, every POST is still refused', async () => {
    await withServer(async ({ server }) => {
      const response = await post(server, '/api/dispatch/preview', BODY)
      assert.equal(response.status, 405)
      assert.equal(response.headers.get('allow'), 'GET, HEAD')
    }, false)
  })

  test('a POST to a non-dispatch path is refused even when dispatch is wired', async () => {
    await withServer(async ({ server }) => {
      assert.equal((await post(server, '/api/snapshot', BODY)).status, 405)
    })
  })

  test('the snapshot reports whether dispatch is offered', async () => {
    await withServer(async ({ server }) => {
      const response = await fetch(new URL('/api/snapshot', server.url), {
        headers: { cookie: `${server.cookieName}=${server.token}` },
      })
      const value = (await response.json()) as {
        dispatch: {
          enabled: boolean
          approval: string
          instructionChars: number
          selections: Array<{ id: string; label: string }>
          refused: Array<{ slotId: string; claimKey: string | null; reason: string }>
        }
      }
      assert.equal(value.dispatch.enabled, true)
      assert.equal(value.dispatch.approval, 'terminal')
      assert.equal(value.dispatch.instructionChars, 2_000)
      // The page gets a label and the opaque id, never the target it could send back.
      assert.deepEqual(value.dispatch.selections, [{ id: 'sel-1', label: 'anvil · gh-42 (gh-42-fix) · gh-42' }])
      assert.deepEqual(value.dispatch.refused, [
        { slotId: 'CountryTracker', claimKey: 'gh-7', reason: 'the worktree is absent' },
      ])
    })
    await withServer(async ({ server }) => {
      const response = await fetch(new URL('/api/snapshot', server.url), {
        headers: { cookie: `${server.cookieName}=${server.token}` },
      })
      const value = (await response.json()) as { dispatch: unknown }
      assert.deepEqual(value.dispatch, { enabled: false, approval: 'terminal' })
    }, false)
  })

  test('preview, accept and order are one sequence, and each token works once', async () => {
    await withServer(async ({ server, created }) => {
      const preview = await post(server, '/api/dispatch/preview', BODY)
      assert.equal(preview.status, 200)
      const previewValue = (await preview.json()) as {
        previewToken: string
        preview: { selection: { slotId: string } }
      }
      assert.equal(previewValue.preview.selection.slotId, 'anvil')

      const accept = await post(server, '/api/dispatch/accept', BODY, {
        'x-anvil-preview-token': previewValue.previewToken,
      })
      assert.equal(accept.status, 200)
      const acceptValue = (await accept.json()) as { writeToken: string }

      // The preview token was consumed by the acceptance.
      assert.equal(
        (await post(server, '/api/dispatch/accept', BODY, { 'x-anvil-preview-token': previewValue.previewToken }))
          .status,
        403,
      )

      const order = await post(server, '/api/dispatch/order', BODY, { 'x-anvil-write-token': acceptValue.writeToken })
      assert.equal(order.status, 201)
      assert.deepEqual(await order.json(), { orderId: 'a'.repeat(32), state: 'PENDING' })
      assert.deepEqual(created, [{ instruction: BODY.instruction, sessionId: server.token }])

      // The write token is consumed: no second order.
      assert.equal(
        (await post(server, '/api/dispatch/order', BODY, { 'x-anvil-write-token': acceptValue.writeToken })).status,
        403,
      )
      assert.equal(created.length, 1)
    })
  })

  test('a target invalidated before order creation is a bounded 409, and the write token stays consumed', async () => {
    await withServer(
      async ({ server, created }) => {
        const preview = await post(server, '/api/dispatch/preview', BODY)
        const { previewToken } = (await preview.json()) as { previewToken: string }
        const accept = await post(server, '/api/dispatch/accept', BODY, {
          'x-anvil-preview-token': previewToken,
        })
        const { writeToken } = (await accept.json()) as { writeToken: string }

        const order = await post(server, '/api/dispatch/order', BODY, { 'x-anvil-write-token': writeToken })
        assert.equal(order.status, 409)
        const refusal = (await order.json()) as { error: string }
        assert.match(refusal.error, /target changed/)
        assert.ok(refusal.error.length <= 300)

        // The write token authorized exactly one attempt. A refused target is not retried.
        assert.equal(
          (await post(server, '/api/dispatch/order', BODY, { 'x-anvil-write-token': writeToken })).status,
          403,
        )
        assert.equal(created.length, 0)
      },
      true,
      async () => {
        throw new OfficeDispatchRefusal('target-changed', 'The dispatch target changed since it was selected.', {
          diagnostic: 'claim branch moved at /home/private/secret',
        })
      },
    )
  })

  test('an unexpected order-creation failure is a generic 500, never internal detail', async () => {
    const sentinel = 'SENTINEL-MUST-NOT-LEAK'
    await withServer(
      async ({ server }) => {
        const preview = await post(server, '/api/dispatch/preview', BODY)
        const { previewToken } = (await preview.json()) as { previewToken: string }
        const accept = await post(server, '/api/dispatch/accept', BODY, { 'x-anvil-preview-token': previewToken })
        const { writeToken } = (await accept.json()) as { writeToken: string }
        const order = await post(server, '/api/dispatch/order', BODY, { 'x-anvil-write-token': writeToken })
        assert.equal(order.status, 500)
        const text = await order.text()
        assert.deepEqual(JSON.parse(text) as { error: string }, {
          error: 'The dispatch order could not be created.',
        })
        for (const secret of [sentinel, '/home/private/secret', '\u001b[31m']) {
          assert.equal(text.includes(secret), false, `${JSON.stringify(secret)} must not reach the page`)
        }
      },
      true,
      async () => {
        throw new Error(`EACCES: ${sentinel} at /home/private/secret \u001b[31mred`)
      },
    )
  })

  test('an order without a write token creates nothing', async () => {
    await withServer(async ({ server, created }) => {
      assert.equal((await post(server, '/api/dispatch/order', BODY)).status, 403)
      assert.equal(created.length, 0)
    })
  })

  test('a changed instruction between preview and accept is refused', async () => {
    await withServer(async ({ server }) => {
      const preview = await post(server, '/api/dispatch/preview', BODY)
      const { previewToken } = (await preview.json()) as { previewToken: string }
      const changed = { ...BODY, instruction: 'Something else entirely.' }
      assert.equal(
        (await post(server, '/api/dispatch/accept', changed, { 'x-anvil-preview-token': previewToken })).status,
        403,
      )
      // And the token was consumed by the refusal, so the original cannot be replayed.
      assert.equal(
        (await post(server, '/api/dispatch/accept', BODY, { 'x-anvil-preview-token': previewToken })).status,
        403,
      )
    })
  })

  test('the strict request checks run on the real listener', async () => {
    await withServer(async ({ server }) => {
      const missingOrigin = await post(server, '/api/dispatch/preview', BODY, { origin: '' })
      assert.equal(missingOrigin.status, 403)

      const missingCookie = await post(server, '/api/dispatch/preview', BODY, { cookie: '' })
      assert.equal(missingCookie.status, 403)

      const wrongType = await post(server, '/api/dispatch/preview', BODY, { 'content-type': 'text/plain' })
      assert.equal(wrongType.status, 415)

      const oversize = await post(server, '/api/dispatch/preview', 'x'.repeat(9 * 1024))
      assert.equal(oversize.status, 413)

      const unknownField = await post(server, '/api/dispatch/preview', { ...BODY, target: '/etc' })
      assert.equal(unknownField.status, 400)

      assert.equal((await post(server, '/api/dispatch/preview', { ...BODY, selectionId: 'sel-9' })).status, 404)
    })
  })
})
