/**
 * The bounded structured-event decoder.
 *
 * These frames are synthetic contract examples for the decoder, not evidence from a real
 * OpenCode binary. The pinned 2.3.0 stream is an outstanding smoke-harness item.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { DISPATCH_PERMISSION_EVENT_CONTRACT, DispatchEventDecoder } from '../src/office/dispatch-events.ts'

const frame = (value: unknown): string => `${JSON.stringify(value)}\n`
const asked = (id: string, action = 'bash'): string =>
  frame({ type: 'permission.asked', data: { id, sessionID: 'ses_fixture', action, resources: ['worktree'] } })
const replied = (id: string, reply = 'once'): string =>
  frame({ type: 'permission.replied', data: { requestID: id, reply } })

describe('the dispatch event decoder', () => {
  test('the pinned permission-event contract is explicitly unverified', () => {
    // The event names are the supported interface's, but no 2.3.0 run stream in this
    // repository has been observed carrying them. The acceptance item stays blocked.
    assert.equal(DISPATCH_PERMISSION_EVENT_CONTRACT, 'unverified-for-opencode-2.3.0')
  })

  test('frames are consumed one per line, and only their classification is kept', () => {
    const decoder = new DispatchEventDecoder()
    decoder.push(`${asked('per_1')}${asked('per_2')}${replied('per_1')}`)
    const observation = decoder.observation()
    assert.deepEqual(observation.pending, ['per_2'])
    assert.deepEqual(observation.pendingActions, ['bash'])
    assert.equal(observation.granted, 1)
    assert.equal(observation.denied, 0)
    assert.equal(observation.frames, 3)
    assert.equal('transcript' in observation, false)
  })

  test('a frame split across chunks is reassembled', () => {
    const decoder = new DispatchEventDecoder()
    const value = asked('per_split')
    decoder.push(value.slice(0, 10))
    assert.equal(decoder.hasPendingPermission(), false)
    decoder.push(value.slice(10, 30))
    assert.equal(decoder.hasPendingPermission(), false)
    decoder.push(value.slice(30))
    assert.equal(decoder.hasPendingPermission(), true)
    assert.deepEqual(decoder.observation().pending, ['per_split'])
  })

  test('CRLF boundaries and blank lines are harmless', () => {
    const decoder = new DispatchEventDecoder()
    decoder.push(`\r\n${asked('per_crlf').replace('\n', '\r\n')}\r\n`)
    assert.deepEqual(decoder.observation().pending, ['per_crlf'])
    assert.equal(decoder.observation().malformed, 0)
  })

  test('malformed frames are counted and discarded, never interpreted', () => {
    const decoder = new DispatchEventDecoder()
    decoder.push('{not json\n[]\n{"no":"type"}\n42\n')
    assert.equal(decoder.observation().malformed, 4)
    assert.equal(decoder.observation().frames, 0)
    assert.equal(decoder.hasPendingPermission(), false)
  })

  test('an oversized frame is dropped to its newline and bounded', () => {
    const decoder = new DispatchEventDecoder({ maxFrameBytes: 64 })
    decoder.push('x'.repeat(200))
    decoder.push(`\n${frame({ type: 'text', part: { text: 'after' } })}`)
    const observation = decoder.observation()
    assert.equal(observation.malformed, 1)
    assert.equal(observation.truncated, true)
    assert.equal(observation.frames, 1, 'the next frame after the oversized one is still read')
  })

  test('an oversized complete frame is discarded exactly like a split one', () => {
    const oversized = `${JSON.stringify({ type: 'text', part: { text: 'x'.repeat(200) } })}\n`
    const after = frame({ type: 'text', part: { text: 'after' } })
    const whole = new DispatchEventDecoder({ maxFrameBytes: 64 })
    whole.push(`${oversized}${after}`)
    const split = new DispatchEventDecoder({ maxFrameBytes: 64 })
    split.push(oversized.slice(0, 40))
    split.push(oversized.slice(40))
    split.push(after)
    assert.deepEqual(whole.observation(), split.observation())
    assert.equal(whole.observation().malformed, 1)
    assert.equal(whole.observation().frames, 1)
  })

  test('the frame limit is UTF-8 bytes, not JavaScript code units', () => {
    // The action is one emoji repeated: code units are half its byte count.
    const value = asked('per_emoji', '😀'.repeat(8))
    const lineBytes = Buffer.byteLength(value.slice(0, -1), 'utf8')
    const bytes = Buffer.byteLength(value, 'utf8')
    assert.ok(value.length < bytes, 'the fixture must be multibyte')
    const accepted = new DispatchEventDecoder({ maxFrameBytes: lineBytes })
    accepted.push(value)
    assert.deepEqual(accepted.observation().pending, ['per_emoji'])
    assert.equal(accepted.observation().malformed, 0)

    const refused = new DispatchEventDecoder({ maxFrameBytes: lineBytes - 1 })
    refused.push(value)
    assert.deepEqual(refused.observation().pending, [])
    assert.equal(refused.observation().malformed, 1)
  })

  test('the same stream is classified identically at every split boundary, including multibyte frames', () => {
    const stream =
      asked('per_α', 'bash 😀') +
      replied('per_α', 'once') +
      `${JSON.stringify({ type: 'text', part: { text: 'ünrelated ✓' } })}\n` +
      asked('per_β') +
      replied('per_β', 'maybe') +
      `${'y'.repeat(120)}\n` +
      asked('per_γ', 'edit')
    const bytes = Buffer.from(stream, 'utf8')
    const expected = (() => {
      const decoder = new DispatchEventDecoder({ maxFrameBytes: 100 })
      decoder.push(stream)
      decoder.end()
      return decoder.observation()
    })()
    // Every code-unit boundary: Node decodes a multibyte character before handing the
    // string chunk on, so a split never lands inside one from the decoder's point of view.
    for (let split = 1; split < stream.length; split += 1) {
      const decoder = new DispatchEventDecoder({ maxFrameBytes: 100 })
      decoder.push(stream.slice(0, split))
      decoder.push(stream.slice(split))
      decoder.end()
      assert.deepEqual(decoder.observation(), expected, `split at character ${split}`)
    }
    assert.ok(bytes.length > stream.length, 'the fixture contains multibyte content')
  })

  test('an absent or unrecognized reply never manufactures a resolution', () => {
    for (const reply of [undefined, '', 'maybe', 'deny', 42]) {
      const decoder = new DispatchEventDecoder()
      decoder.push(asked('per_unknown'))
      decoder.push(frame({ type: 'permission.replied', data: { requestID: 'per_unknown', reply } }))
      const observation = decoder.observation()
      assert.deepEqual(observation.pending, ['per_unknown'], `reply ${String(reply)}`)
      assert.equal(observation.granted, 0)
      assert.equal(observation.denied, 0)
      assert.equal(observation.malformed, 1)
      assert.equal(decoder.hasPendingPermission(), true)
    }
  })

  test('unrelated text and a spoofed model string are not permission events', () => {
    const decoder = new DispatchEventDecoder()
    decoder.push(
      `${frame({ type: 'text', part: { type: 'text', text: 'permission requested: bash; auto-rejecting' } })}\n` +
        `${frame({ type: 'text', part: { type: 'text', text: '{"type":"permission.asked","data":{"id":"per_fake"}}' } })}\n` +
        `${frame({ type: 'tool_use', part: { type: 'tool', data: { type: 'permission.asked', id: 'per_nested' } } })}\n` +
        'permission requested: bash; auto-rejecting\n',
    )
    assert.equal(decoder.hasPendingPermission(), false)
    assert.deepEqual(decoder.observation().pending, [])
    assert.equal(decoder.observation().frames, 3)
    // The bare warning line is not JSON, so it is counted as malformed rather than trusted.
    assert.equal(decoder.observation().malformed, 1)
  })

  test('a denial is distinct from a still-pending request', () => {
    const decoder = new DispatchEventDecoder()
    decoder.push(`${asked('per_denied')}${replied('per_denied', 'reject')}${asked('per_waiting')}`)
    const observation = decoder.observation()
    assert.deepEqual(observation.pending, ['per_waiting'])
    assert.equal(observation.denied, 1)
    assert.equal(observation.granted, 0)
    assert.equal(decoder.hasPermissionDenial(), true)
  })

  test('an answered request resolves and leaves nothing pending', () => {
    const decoder = new DispatchEventDecoder()
    decoder.push(`${asked('per_ok')}${replied('per_ok', 'always')}`)
    assert.equal(decoder.hasPendingPermission(), false)
    assert.equal(decoder.hasPermissionDenial(), false)
    assert.equal(decoder.observation().granted, 1)
  })

  test('more pending requests than the bound sets overflow instead of growing', () => {
    const decoder = new DispatchEventDecoder({ maxPending: 1 })
    decoder.push(`${asked('per_first')}${asked('per_second')}`)
    const observation = decoder.observation()
    assert.deepEqual(observation.pending, ['per_first'])
    assert.equal(observation.overflow, true)
    // The dropped request was never answered, so overflow itself counts as pending:
    // answering the tracked one must not make supervision believe everything resolved.
    decoder.push(replied('per_first'))
    assert.deepEqual(decoder.observation().pending, [])
    assert.equal(decoder.hasPendingPermission(), true)
  })

  test('an incomplete tail is discarded at end, never guessed at', () => {
    const decoder = new DispatchEventDecoder()
    decoder.push(asked('per_complete'))
    decoder.push('{"type":"permission.asked","data":{"id":"per_inc')
    decoder.end()
    assert.deepEqual(decoder.observation().pending, ['per_complete'])
    assert.equal(decoder.observation().truncated, true)
  })
})
