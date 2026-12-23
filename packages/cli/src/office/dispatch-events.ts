/**
 * A bounded decoder for the structured events a dispatched agent emits (ADR-0030).
 *
 * The launch never reads a transcript. It needs exactly three facts from the child's
 * output: whether a permission request is still pending, whether one was denied, and
 * whether the stream was too damaged to tell. This decoder keeps only that classification
 * state -- pending request ids and bounded action labels, plus counts -- and never retains
 * the frames themselves.
 *
 * The event names it understands are the supported interface's own:
 * `permission.asked` (a request with an id) and `permission.replied` (a decision for that
 * id). Nothing here infers a wait from silence, elapsed time or stderr text containing
 * "permission": only a structured request that has not been answered counts. A known
 * denial is recorded separately from a pending request.
 *
 * Frames are bounded in UTF-8 bytes before they are parsed, and the buffer is bytes, not
 * JavaScript code units: the same stream split at any chunk boundary is classified the
 * same way, and a multibyte character counts as the bytes it really is.
 *
 * The pinned OpenCode 2.3.0 run stream has not been verified to carry these frames; the
 * smoke harness records that as an outstanding acceptance item. Unit fixtures for this
 * decoder are synthetic contract examples, never evidence from the real binary.
 */

/** Largest accepted frame, in UTF-8 bytes. Longer lines are discarded to their newline. */
export const DISPATCH_EVENT_MAX_FRAME_BYTES = 64 * 1024
/** Most unresolved requests tracked at once; beyond this the stream is treated as damaged. */
export const DISPATCH_EVENT_MAX_PENDING = 16
/**
 * The permission-event contract's verification state. The event names below are the
 * supported interface's, but the pinned 2.3.0 run stream has not been observed carrying
 * them in this repository, so the permission-wait acceptance stays explicitly blocked
 * rather than being claimed from synthetic fixtures.
 */
export const DISPATCH_PERMISSION_EVENT_CONTRACT = 'unverified-for-opencode-2.3.0' as const
/**
 * The reply values the supported interface defines. Any other value is not a resolution:
 * an unknown or absent reply keeps the request pending rather than manufacturing a grant.
 */
export const DISPATCH_PERMISSION_REPLIES = ['once', 'always', 'reject'] as const
export type DispatchPermissionReply = (typeof DISPATCH_PERMISSION_REPLIES)[number]

/** Longest action label kept; the rest of a label is dropped, never the fact of the request. */
const MAX_ACTION_CHARS = 160
const NEWLINE = 0x0a

export interface DispatchEventObservation {
  /** Unanswered permission request ids, in arrival order. */
  pending: readonly string[]
  /** Bounded action labels for those requests. */
  pendingActions: readonly string[]
  /** Permission requests answered with a rejection. */
  denied: number
  /** Permission requests answered with any recognized grant. */
  granted: number
  /** Well-formed JSON frames of any type. */
  frames: number
  /** Lines that were not a JSON object with a string type, or were over the cap. */
  malformed: number
  /** Whether the stream ended inside a frame, or an oversized one was dropped. */
  truncated: boolean
  /** Whether more pending requests arrived than the decoder tracks. */
  overflow: boolean
}

function isReply(value: unknown): value is DispatchPermissionReply {
  return typeof value === 'string' && (DISPATCH_PERMISSION_REPLIES as readonly string[]).includes(value)
}

/**
 * Incremental decoder. `push` accepts arbitrary chunk boundaries: a frame split across
 * chunks is reassembled byte for byte, and a frame that never ends is bounded by the cap.
 */
export class DispatchEventDecoder {
  private readonly maxFrameBytes: number
  private readonly maxPending: number
  /** Complete bytes of the frame being read; always at most `maxFrameBytes`. */
  private buffer = Buffer.alloc(0)
  private discarding = false
  private readonly pending = new Map<string, string>()
  private deniedCount = 0
  private grantedCount = 0
  private frameCount = 0
  private malformedCount = 0
  private truncatedFlag = false
  private overflowFlag = false

  constructor(options: { maxFrameBytes?: number; maxPending?: number } = {}) {
    this.maxFrameBytes = options.maxFrameBytes ?? DISPATCH_EVENT_MAX_FRAME_BYTES
    this.maxPending = options.maxPending ?? DISPATCH_EVENT_MAX_PENDING
  }

  push(chunk: string): void {
    if (chunk === '') return
    let rest = Buffer.from(chunk, 'utf8')
    while (rest.length > 0) {
      if (this.discarding) {
        const newline = rest.indexOf(NEWLINE)
        if (newline === -1) return
        rest = rest.subarray(newline + 1)
        this.discarding = false
        continue
      }
      const newline = rest.indexOf(NEWLINE)
      if (newline === -1) {
        this.buffer = this.buffer.length === 0 ? rest : Buffer.concat([this.buffer, rest])
        if (this.buffer.length > this.maxFrameBytes) {
          // Drop the oversized partial frame and everything up to its newline. It is
          // counted once and never retained, so a hostile child cannot grow memory by
          // never ending a line.
          this.buffer = Buffer.alloc(0)
          this.malformedCount += 1
          this.truncatedFlag = true
          this.discarding = true
        }
        return
      }
      const line = Buffer.concat([this.buffer, rest.subarray(0, newline)])
      this.buffer = Buffer.alloc(0)
      rest = rest.subarray(newline + 1)
      if (line.length > this.maxFrameBytes) {
        // The complete frame is oversized too: discard it through its newline, exactly as
        // a split one is discarded. Chunk boundaries never change the answer.
        this.malformedCount += 1
        this.truncatedFlag = true
        continue
      }
      this.consume(line.toString('utf8'))
    }
  }

  /** Finish the stream. An incomplete trailing frame is discarded, never guessed at. */
  end(): void {
    if (this.buffer.length > 0 || this.discarding) this.truncatedFlag = true
    this.buffer = Buffer.alloc(0)
    this.discarding = false
  }

  observation(): DispatchEventObservation {
    return {
      pending: [...this.pending.keys()],
      pendingActions: [...this.pending.values()],
      denied: this.deniedCount,
      granted: this.grantedCount,
      frames: this.frameCount,
      malformed: this.malformedCount,
      truncated: this.truncatedFlag,
      overflow: this.overflowFlag,
    }
  }

  /**
   * Is at least one structured permission request unanswered?
   *
   * Overflow counts as pending: requests beyond the bound were dropped, so the decoder
   * cannot prove they were ever answered. Erring toward a wait keeps supervision alive
   * instead of clearing its timer on a damaged observation.
   */
  hasPendingPermission(): boolean {
    return this.pending.size > 0 || this.overflowFlag
  }

  /** Was at least one permission request explicitly rejected? */
  hasPermissionDenial(): boolean {
    return this.deniedCount > 0
  }

  private consume(line: string): void {
    if (line.trim() === '') return
    let value: unknown
    try {
      value = JSON.parse(line) as unknown
    } catch {
      this.malformedCount += 1
      return
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      this.malformedCount += 1
      return
    }
    const frame = value as Record<string, unknown>
    if (typeof frame.type !== 'string') {
      this.malformedCount += 1
      return
    }
    this.frameCount += 1
    const data = frame.data
    const fields =
      data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null
    if (frame.type === 'permission.asked') {
      const id = fields?.id
      if (typeof id !== 'string' || id === '' || id.length > 200) {
        this.malformedCount += 1
        return
      }
      if (this.pending.has(id)) return
      if (this.pending.size >= this.maxPending) {
        this.overflowFlag = true
        return
      }
      const action =
        typeof fields?.action === 'string' && fields.action !== ''
          ? fields.action.slice(0, MAX_ACTION_CHARS)
          : 'permission'
      this.pending.set(id, action)
      return
    }
    if (frame.type === 'permission.replied') {
      const id = fields?.requestID
      if (typeof id !== 'string' || id === '') {
        this.malformedCount += 1
        return
      }
      // A reply for a request this decoder never saw changes nothing.
      if (!this.pending.has(id)) return
      const reply = fields?.reply
      if (!isReply(reply)) {
        // An absent or unrecognized reply is not a grant: the request stays pending, so
        // supervision still sees a wait instead of a successful resolution.
        this.malformedCount += 1
        return
      }
      this.pending.delete(id)
      if (reply === 'reject') this.deniedCount += 1
      else this.grantedCount += 1
    }
    // Every other frame type is unrelated to this classification and is not retained.
  }
}
