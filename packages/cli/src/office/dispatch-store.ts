/**
 * The durable order, receipt and lock store for Office dispatch (Phase C, slice 1).
 *
 * [ADR-0030](../../../docs/adr/0030-office-handoff-to-opencode.md) defines the order
 * lifecycle and [ADR-0033](../../../docs/adr/0033-enabling-office-dispatch.md) the finite
 * values and the store. This module is the offline half of that design: it creates and
 * transitions orders, journals every transition before it changes the state file,
 * serializes dispatch across processes, and prunes terminal records. It serves no HTTP
 * route and starts no process: the Office listener, the approval, and the supervised
 * launch are its callers.
 *
 * Everything here is untrusted-input shaped. A record is read only through the protected
 * store helpers (a link, a multiply-linked file or a file another user could rewrite is
 * `unknown`, never trusted bytes), and a record that parses but does not agree with its own
 * journal is `unknown` too. Absence and uncertainty are different answers, and neither is
 * ever reported as a healthy order.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { AnvilError, ErrorCode } from '@anvil/core'
import {
  ensurePrivateStoreDirectory,
  type ProtectedStoreIdentity,
  prepareProtectedStore,
  readPrivateStoreRecord,
  writePrivateStoreFileOnce,
} from '@anvil/derive'
import { withDirectoryLock } from '@anvil/git'

/**
 * The finite values the enabling decision set (ADR-0033).
 *
 * No value is unbounded, and a test pins every one of them: a cap that drifts silently is
 * a cap nobody reviewed. The instruction and body caps are starting values that a later
 * decision may change, but only by changing this table and the ADR.
 */
export const DISPATCH_LIMITS = {
  /** One-use preview confirmation token. */
  previewTokenMs: 5 * 60_000,
  /** Single-order write token. */
  writeTokenMs: 60_000,
  /** A `PENDING` order expires this long after creation, including across a restart. */
  pendingOrderMs: 15 * 60_000,
  /** Largest accepted POST body. */
  requestBodyBytes: 8 * 1024,
  /** Instruction bound, in Unicode code points. */
  instructionChars: 2_000,
  /** Instruction bound, in UTF-8 bytes. */
  instructionBytes: 4 * 1024,
  /** One dispatched run. */
  runtimeMs: 45 * 60_000,
  /** Captured output before the run is cancelled and marked truncated. */
  outputBytes: 1024 * 1024,
  /** Terminal records are pruned after this. Uncertain orders never are. */
  receiptRetentionMs: 90 * 24 * 60 * 60_000,
} as const

/** The order store's identity in messages and its process-level override. */
export const ORDER_STORE_IDENTITY: ProtectedStoreIdentity = {
  label: 'order store',
  envVar: 'ANVIL_ORDER_HOME',
}

/**
 * The order states ADR-0030 defines, once.
 *
 * `DISPATCHED-UNCERTAIN` covers every outcome where a spawn may have occurred, and a
 * terminal outcome after it is recorded, never inferred.
 */
export const DISPATCH_ORDER_STATES = [
  'PENDING',
  'EXPIRED',
  'CANCELLED',
  'LAUNCH-APPROVED',
  'REFUSED',
  'DISPATCHED-UNCERTAIN',
  'COMPLETED',
  'TIMED-OUT',
  'CANCELLED-RUNNING',
  'UNKNOWN',
] as const

export type DispatchOrderState = (typeof DISPATCH_ORDER_STATES)[number]

/**
 * The only legal state transitions, taken from ADR-0030.
 *
 * `LAUNCH-APPROVED -> REFUSED` is the pre-spawn refusal (including a failed receipt write);
 * a refusal after a durable receipt keeps the receipt and finalizes it. Nothing leaves a
 * terminal state, and nothing returns from `DISPATCHED-UNCERTAIN` without a terminal
 * outcome.
 */
export const DISPATCH_TRANSITIONS: Readonly<Record<DispatchOrderState, readonly DispatchOrderState[]>> = {
  PENDING: ['EXPIRED', 'CANCELLED', 'LAUNCH-APPROVED'],
  'LAUNCH-APPROVED': ['REFUSED', 'DISPATCHED-UNCERTAIN'],
  'DISPATCHED-UNCERTAIN': ['COMPLETED', 'REFUSED', 'TIMED-OUT', 'CANCELLED-RUNNING', 'UNKNOWN'],
  EXPIRED: [],
  CANCELLED: [],
  REFUSED: [],
  COMPLETED: [],
  'TIMED-OUT': [],
  'CANCELLED-RUNNING': [],
  UNKNOWN: [],
}

/** Is `to` reachable from `from` in one step? */
export function canTransition(from: DispatchOrderState, to: DispatchOrderState): boolean {
  return DISPATCH_TRANSITIONS[from].includes(to)
}

/** Is the state final, so no further transition (and no automatic resolution) applies? */
export function isTerminalState(state: DispatchOrderState): boolean {
  return DISPATCH_TRANSITIONS[state].length === 0
}

/** One ticket reference, bounded to ids. The order never carries a ticket body. */
export interface DispatchTicketRef {
  provider: string
  id: string
  key: string
}

/** The selection an order is bound to. Everything here is server-side validated. */
export interface DispatchOrderTarget {
  slotId: string
  /** Canonical slot root, never a browser value. */
  repositoryRoot: string
  claimKey: string
  branch: string
  ticket: DispatchTicketRef | null
}

/** One durable order. The state file, not the journal, is the authority on the state. */
export interface DispatchOrder extends DispatchOrderTarget {
  schemaVersion: 1
  orderId: string
  /** Digest of the target; the key the per-claim lock is named by. */
  claimIdentity: string
  /** Bounded operator text. Never a ticket body, and never in the receipt. */
  instruction: string
  instructionDigest: string
  state: DispatchOrderState
  createdAt: string
  updatedAt: string
  /** When a still-`PENDING` order expires. Meaningful only while it is pending. */
  pendingExpiresAt: string
}

/** One journal line. Appended before the state file changes, never rewritten. */
export interface DispatchJournalEntry {
  at: string
  from: DispatchOrderState | null
  to: DispatchOrderState
  detail?: string
}

/** The resolved store layout. */
export interface DispatchStore {
  root: string
  orders: string
  receipts: string
  locks: string
}

const ORDER_ID = /^[0-9a-f]{32}$/
const CLAIM_IDENTITY = /^[0-9a-f]{64}$/
const MAX_ORDER_BYTES = 16 * 1024
const MAX_JOURNAL_BYTES = 64 * 1024
const MAX_RECEIPT_BYTES = 16 * 1024

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOrderState(value: unknown): value is DispatchOrderState {
  return typeof value === 'string' && (DISPATCH_ORDER_STATES as readonly string[]).includes(value)
}

function isBoundedText(value: unknown, max = 1024): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
}

function isTicketRef(value: unknown): value is DispatchTicketRef | null {
  if (value === null) return true
  if (!isRecord(value)) return false
  return isBoundedText(value.provider) && isBoundedText(value.id) && isBoundedText(value.key)
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The digest of a bounded instruction; what the tokens and the receipt bind to. */
export function dispatchInstructionDigest(instruction: string): string {
  return sha256(instruction)
}

/** The number of Unicode code points, so an emoji is one character, not two. */
function codePoints(text: string): number {
  return [...text].length
}

/**
 * Refuse an instruction outside ADR-0033's bounds.
 *
 * Bounded in code points *and* bytes on purpose: the character cap keeps the terminal
 * preview readable, and the byte cap keeps the request and the order file small whatever
 * the encoding of the text.
 */
export function assertInstructionWithinLimits(instruction: string): void {
  if (typeof instruction !== 'string' || instruction.trim() === '') {
    throw new AnvilError(ErrorCode.Usage, 'The dispatch instruction is empty')
  }
  const characters = codePoints(instruction)
  const bytes = Buffer.byteLength(instruction, 'utf8')
  if (characters > DISPATCH_LIMITS.instructionChars || bytes > DISPATCH_LIMITS.instructionBytes) {
    throw new AnvilError(
      ErrorCode.Usage,
      `The dispatch instruction is ${characters} characters and ${bytes} bytes; the cap is ${DISPATCH_LIMITS.instructionChars} characters and ${DISPATCH_LIMITS.instructionBytes} bytes`,
    )
  }
}

/**
 * The claim identity a dispatch lock and order are keyed by.
 *
 * A digest over exactly the fields that make a selection unique. It deliberately excludes
 * the worktree instance (device/inode), which is captured and re-proven separately: the
 * identity names the claim, the instance proves it is still the same worktree.
 */
export function dispatchClaimIdentity(target: DispatchOrderTarget): string {
  const ticket = target.ticket
  return sha256(
    JSON.stringify([
      target.slotId,
      target.repositoryRoot,
      target.claimKey,
      target.branch,
      ticket?.provider ?? null,
      ticket?.id ?? null,
      ticket?.key ?? null,
    ]),
  )
}

/**
 * The order store location: `${ANVIL_ORDER_HOME:-~/.anvil/orders}/v1`.
 *
 * `ANVIL_ORDER_HOME` is a process-level override only; no config file can set it, for the
 * same reason as the approval store.
 */
export function orderStoreDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ANVIL_ORDER_HOME
  const base = override !== undefined && override !== '' ? resolve(override) : join(homedir(), '.anvil', 'orders')
  return join(base, 'v1')
}

/**
 * The coordination point a release shares with a launch, created on first use.
 *
 * A release takes the same global lock as a dispatch even when no order store exists yet:
 * "absent" is a moment, not a guarantee, and a dispatch can create the store while a
 * release is between its check and its removal. Only the lock directory is needed here;
 * the order and receipt directories are a launch's business.
 */
export function prepareDispatchLocks(
  repositoryRoot: string | readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { root: string; locks: string } {
  const dir = orderStoreDir(env)
  const roots = typeof repositoryRoot === 'string' ? [repositoryRoot] : repositoryRoot
  let root = dir
  // The store must live outside every checkout it serves, so each root is checked.
  for (const repository of roots.length === 0 ? [process.cwd()] : roots) {
    root = prepareProtectedStore(dir, repository, ORDER_STORE_IDENTITY)
  }
  return { root, locks: ensurePrivateStoreDirectory(root, ['locks']) }
}

/**
 * Prepare the order store for a repository and return its layout.
 *
 * The root gets the setup-approval store's protections (owner-only, no links, outside every
 * checkout, refused rather than repaired when unsafe); each subdirectory is a fixed ASCII
 * name checked the same way.
 */
export function prepareDispatchStore(
  repositoryRoot: string | readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DispatchStore {
  // The preparation is idempotent: the first call creates and hardens, the rest only verify.
  const { root, locks } = prepareDispatchLocks(repositoryRoot, env)
  return {
    root,
    orders: ensurePrivateStoreDirectory(root, ['orders']),
    receipts: ensurePrivateStoreDirectory(root, ['receipts']),
    locks,
  }
}

function validateTarget(target: DispatchOrderTarget): void {
  if (!isBoundedText(target.slotId)) throw new AnvilError(ErrorCode.Usage, 'The dispatch target has no slot id')
  if (typeof target.repositoryRoot !== 'string' || !isAbsolute(target.repositoryRoot)) {
    throw new AnvilError(ErrorCode.Usage, 'The dispatch target root must be an absolute path')
  }
  if (!isBoundedText(target.claimKey)) throw new AnvilError(ErrorCode.Usage, 'The dispatch target has no claim key')
  if (!isBoundedText(target.branch)) throw new AnvilError(ErrorCode.Usage, 'The dispatch target has no branch')
  if (!isTicketRef(target.ticket))
    throw new AnvilError(ErrorCode.Usage, 'The dispatch target ticket reference is malformed')
}

function copyTarget(target: DispatchOrderTarget): DispatchOrderTarget {
  return {
    slotId: target.slotId,
    repositoryRoot: target.repositoryRoot,
    claimKey: target.claimKey,
    branch: target.branch,
    ticket:
      target.ticket === null
        ? null
        : { provider: target.ticket.provider, id: target.ticket.id, key: target.ticket.key },
  }
}

function journalLine(entry: DispatchJournalEntry): string {
  return `${JSON.stringify(entry)}\n`
}

/** Append one journal line durably. O_APPEND, so two writers never share an offset. */
function appendJournal(path: string, entry: DispatchJournalEntry): void {
  const fd = openSync(path, 'a', 0o600)
  try {
    writeSync(fd, journalLine(entry))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Replace the state file atomically: a full sibling file, then one rename. */
function replaceOrderFile(path: string, order: DispatchOrder): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeSync(fd, `${JSON.stringify(order, null, 2)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temporary, path)
  } catch (cause) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temporary file may already be gone.
    }
    throw cause
  }
}

function assertOrderId(orderId: string): void {
  if (!ORDER_ID.test(orderId)) {
    throw new AnvilError(ErrorCode.Usage, `Invalid dispatch order id: ${orderId}`, {
      hint: 'Order ids are 128 random bits in lowercase hex, generated by anvil.',
    })
  }
}

/** Every key an order may carry, so an unknown one is refused rather than ignored. */
const ORDER_KEYS = [
  'schemaVersion',
  'orderId',
  'claimIdentity',
  'slotId',
  'repositoryRoot',
  'claimKey',
  'branch',
  'ticket',
  'instruction',
  'instructionDigest',
  'state',
  'createdAt',
  'updatedAt',
  'pendingExpiresAt',
] as const

function parseOrder(value: unknown): DispatchOrder {
  if (!isRecord(value)) throw new Error('the order is not an object')
  for (const key of Object.keys(value)) {
    if (!(ORDER_KEYS as readonly string[]).includes(key)) throw new Error(`unknown order field: ${key}`)
  }
  if (value.schemaVersion !== 1) throw new Error('the order schema version is not 1')
  if (typeof value.orderId !== 'string' || !ORDER_ID.test(value.orderId)) throw new Error('the order id is malformed')
  if (typeof value.claimIdentity !== 'string' || !CLAIM_IDENTITY.test(value.claimIdentity))
    throw new Error('the claim identity is malformed')
  const target = {
    slotId: value.slotId,
    repositoryRoot: value.repositoryRoot,
    claimKey: value.claimKey,
    branch: value.branch,
    ticket: value.ticket,
  }
  if (!isBoundedText(target.slotId)) throw new Error('the slot id is malformed')
  if (typeof target.repositoryRoot !== 'string' || !isAbsolute(target.repositoryRoot))
    throw new Error('the root is malformed')
  if (!isBoundedText(target.claimKey)) throw new Error('the claim key is malformed')
  if (!isBoundedText(target.branch)) throw new Error('the branch is malformed')
  if (!isTicketRef(target.ticket)) throw new Error('the ticket reference is malformed')
  if (typeof value.instruction !== 'string') throw new Error('the instruction is malformed')
  if (value.instructionDigest !== dispatchInstructionDigest(value.instruction))
    throw new Error('the instruction digest does not match the instruction')
  if (!isOrderState(value.state)) throw new Error('the state is not a dispatch order state')
  if (!isIsoTimestamp(value.createdAt) || !isIsoTimestamp(value.updatedAt) || !isIsoTimestamp(value.pendingExpiresAt))
    throw new Error('a timestamp is malformed')
  if (dispatchClaimIdentity(target as DispatchOrderTarget) !== value.claimIdentity)
    throw new Error('the claim identity does not match the target')
  return {
    schemaVersion: 1,
    orderId: value.orderId,
    claimIdentity: value.claimIdentity,
    ...copyTarget(target as DispatchOrderTarget),
    instruction: value.instruction,
    instructionDigest: value.instructionDigest,
    state: value.state,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    pendingExpiresAt: value.pendingExpiresAt,
  }
}

function parseJournalEntry(value: unknown): DispatchJournalEntry {
  if (!isRecord(value)) throw new Error('a journal entry is not an object')
  if (!isIsoTimestamp(value.at)) throw new Error('a journal timestamp is malformed')
  if (value.from !== null && !isOrderState(value.from)) throw new Error('a journal source state is malformed')
  if (!isOrderState(value.to)) throw new Error('a journal target state is malformed')
  if (value.detail !== undefined && typeof value.detail !== 'string') throw new Error('a journal detail is malformed')
  return {
    at: value.at,
    from: value.from,
    to: value.to,
    ...(value.detail === undefined ? {} : { detail: value.detail }),
  }
}

/** The journal entries of one order, or why they cannot be trusted. */
function readJournal(store: DispatchStore, orderId: string): { entries: DispatchJournalEntry[] } | { reason: string } {
  const path = join(store.orders, orderId, 'journal.jsonl')
  const record = readPrivateStoreRecord(store.root, path, MAX_JOURNAL_BYTES)
  if (record.state === 'absent') return { reason: 'the order has no journal' }
  if (record.state === 'unknown') return { reason: record.reason }
  const entries: DispatchJournalEntry[] = []
  for (const line of record.bytes.toString('utf8').split('\n')) {
    if (line.trim() === '') continue
    try {
      entries.push(parseJournalEntry(JSON.parse(line) as unknown))
    } catch {
      return { reason: 'a journal entry is malformed' }
    }
  }
  if (entries.length === 0) return { reason: 'the order journal is empty' }
  // The chain must be continuous: each entry starts where the previous one ended. A journal
  // that jumps would otherwise let a tampered middle state pass the last-entry check.
  const first = entries[0] as DispatchJournalEntry
  if (first.from !== null || first.to !== 'PENDING') {
    return { reason: 'the journal does not start with the order creation' }
  }
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1] as DispatchJournalEntry
    const entry = entries[index] as DispatchJournalEntry
    if (entry.from !== previous.to) {
      return { reason: `the journal jumps from ${previous.to} to ${entry.from}` }
    }
  }
  return { entries }
}

export type DispatchOrderRead =
  | { state: 'absent' }
  | { state: 'present'; order: DispatchOrder }
  | { state: 'unknown'; reason: string }

/**
 * Read one order, or say why it cannot be trusted.
 *
 * The state file is read through the protected store, parsed strictly, and then checked
 * against its journal: the last journal entry must be the current state. A crash between
 * the journal append and the state rename therefore reads as `unknown`, never as the old
 * state pretending nothing happened.
 */
export function readOrder(store: DispatchStore, orderId: string): DispatchOrderRead {
  assertOrderId(orderId)
  const path = join(store.orders, orderId, 'order.json')
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return { state: 'unknown', reason: 'the order state file is a link' }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { state: 'unknown', reason: 'the order state file cannot be inspected' }
    }
    // A directory with no state file is a half-created order (a crash after the journal),
    // never an absent one: calling it absent would let the next create reuse the id.
    try {
      lstatSync(join(store.orders, orderId))
      return { state: 'unknown', reason: 'the order has a directory but no state file' }
    } catch {
      return { state: 'absent' }
    }
  }
  const record = readPrivateStoreRecord(store.root, path, MAX_ORDER_BYTES)
  if (record.state === 'absent') return { state: 'absent' }
  if (record.state === 'unknown') return { state: 'unknown', reason: record.reason }
  let order: DispatchOrder
  try {
    order = parseOrder(JSON.parse(record.bytes.toString('utf8')) as unknown)
  } catch (cause) {
    return { state: 'unknown', reason: `the order is malformed: ${(cause as Error).message}` }
  }
  const journal = readJournal(store, orderId)
  if ('reason' in journal) return { state: 'unknown', reason: journal.reason }
  const last = journal.entries[journal.entries.length - 1] as DispatchJournalEntry
  if (last.to !== order.state) {
    return { state: 'unknown', reason: `the journal ends in ${last.to} but the order says ${order.state}` }
  }
  return { state: 'present', order }
}

export interface CreateOrderOptions {
  store: DispatchStore
  target: DispatchOrderTarget
  instruction: string
  now?: Date
  /** Injected by tests. Real orders use 128 random bits. */
  orderId?: string
}

/**
 * Create one `PENDING` order.
 *
 * Create-only at both files: the journal is written before the state file, so a crash in
 * between leaves an order that reads `unknown` instead of a half-created one that reads
 * healthy.
 */
export function createOrder(options: CreateOrderOptions): DispatchOrder {
  validateTarget(options.target)
  assertInstructionWithinLimits(options.instruction)
  const orderId = options.orderId ?? randomBytes(16).toString('hex')
  assertOrderId(orderId)
  const now = (options.now ?? new Date()).toISOString()
  const directory = join(options.store.orders, orderId)
  try {
    // A fresh directory per order: an existing one means the id was already used, and an
    // order id is never reused.
    mkdirSync(directory, { mode: 0o700 })
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new AnvilError(ErrorCode.Internal, `The dispatch order ${orderId} already exists`)
    }
    throw cause
  }
  const order: DispatchOrder = {
    schemaVersion: 1,
    orderId,
    claimIdentity: dispatchClaimIdentity(options.target),
    ...copyTarget(options.target),
    instruction: options.instruction,
    instructionDigest: dispatchInstructionDigest(options.instruction),
    state: 'PENDING',
    createdAt: now,
    updatedAt: now,
    pendingExpiresAt: new Date(Date.parse(now) + DISPATCH_LIMITS.pendingOrderMs).toISOString(),
  }
  appendJournal(join(directory, 'journal.jsonl'), { at: now, from: null, to: 'PENDING' })
  const written = writePrivateStoreFileOnce(join(directory, 'order.json'), `${JSON.stringify(order, null, 2)}\n`)
  if (written !== 'written') {
    throw new AnvilError(ErrorCode.Internal, `The dispatch order ${orderId} already exists`)
  }
  return order
}

export interface TransitionOrderOptions {
  store: DispatchStore
  orderId: string
  to: DispatchOrderState
  now?: Date
  detail?: string
}

/**
 * Move one order along a legal transition.
 *
 * The journal line is durable before the state file is replaced, so the journal can be
 * ahead of the state after a crash but never behind it.
 */
export function transitionOrder(options: TransitionOrderOptions): DispatchOrder {
  const current = readOrder(options.store, options.orderId)
  if (current.state !== 'present') {
    throw new AnvilError(
      ErrorCode.Usage,
      current.state === 'absent'
        ? `No dispatch order ${options.orderId}`
        : `The dispatch order ${options.orderId} cannot be trusted: ${current.reason}`,
    )
  }
  const from = current.order.state
  if (!canTransition(from, options.to)) {
    throw new AnvilError(ErrorCode.Usage, `A dispatch order cannot move from ${from} to ${options.to}`, {
      hint: `From ${from} the legal states are: ${DISPATCH_TRANSITIONS[from].join(', ') || 'none (terminal)'}.`,
    })
  }
  const now = (options.now ?? new Date()).toISOString()
  appendJournal(join(options.store.orders, options.orderId, 'journal.jsonl'), {
    at: now,
    from,
    to: options.to,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  })
  const updated: DispatchOrder = { ...current.order, state: options.to, updatedAt: now }
  replaceOrderFile(join(options.store.orders, options.orderId, 'order.json'), updated)
  return updated
}

/** The order ids in the store, ignoring anything that is not an order directory name. */
export function listOrderIds(store: DispatchStore): string[] {
  let entries: string[]
  try {
    entries = readdirSync(store.orders)
  } catch (error) {
    // A store that was prepared for locks but never held an order has no orders directory.
    // That is an empty inventory, not a damaged store.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return entries.filter((name) => ORDER_ID.test(name)).sort()
}

/**
 * Expire every `PENDING` order past its expiry, as a restart or a listener start does.
 *
 * Only `PENDING` is touched. A `DISPATCHED-UNCERTAIN` order is never resolved
 * automatically, whatever its age, because a live child may still exist.
 */
export function expirePendingOrders(options: {
  store: DispatchStore
  now?: Date
  /** Test seam: the write, so a partial persistence failure can be exercised. */
  transition?: typeof transitionOrder
}): string[] {
  const now = options.now ?? new Date()
  const expired: string[] = []
  for (const orderId of listOrderIds(options.store)) {
    const read = readOrder(options.store, orderId)
    if (read.state !== 'present' || read.order.state !== 'PENDING') continue
    if (Date.parse(read.order.pendingExpiresAt) > now.getTime()) continue
    try {
      ;(options.transition ?? transitionOrder)({
        store: options.store,
        orderId,
        to: 'EXPIRED',
        now,
        detail: 'pending-order-expired',
      })
    } catch (cause) {
      // Two sessions may reconcile the same store. Only a positively observed competing
      // state -- the order is present and no longer pending -- means the other writer won.
      // An absent or unreadable reread proves nothing: the failed write may have appended
      // its journal entry before the state replacement failed, so suppressing the error
      // would report an expiry that did not happen.
      const again = readOrder(options.store, orderId)
      if (again.state === 'present' && again.order.state !== 'PENDING') continue
      throw cause
    }
    expired.push(orderId)
  }
  return expired
}

/**
 * Remove terminal orders (and their receipts) past the retention period.
 *
 * An uncertain order is kept regardless of age, and an order that cannot be read is kept
 * too: deleting something whose state is unknown is exactly how a record of a possible
 * launch would disappear. `UNKNOWN` is terminal for transitions but not resolved: ADR-0030
 * requires a separate resolution record before its claim is released, so pruning it would
 * throw away the only evidence of what may have run.
 *
 * An order a durable block still names is kept as well. Pruning it would leave a block
 * with no order behind, and that block refuses every later launch and release until an
 * operator removes it by hand.
 */
export function pruneTerminalOrders(options: { store: DispatchStore; now?: Date; retentionMs?: number }): string[] {
  const now = (options.now ?? new Date()).getTime()
  const retention = options.retentionMs ?? DISPATCH_LIMITS.receiptRetentionMs
  const blocks = blockOrderIds(options.store)
  // A block that cannot be read may name any order, so nothing is pruned while one exists.
  if (blocks === null) return []
  const pruned: string[] = []
  for (const orderId of listOrderIds(options.store)) {
    const read = readOrder(options.store, orderId)
    if (read.state !== 'present' || !isTerminalState(read.order.state)) continue
    if (read.order.state === 'UNKNOWN') continue
    if (blocks.has(orderId)) continue
    if (Date.parse(read.order.updatedAt) + retention > now) continue
    rmSync(join(options.store.orders, orderId), { recursive: true, force: true })
    rmSync(join(options.store.receipts, `${orderId}.jsonl`), { force: true })
    pruned.push(orderId)
  }
  return pruned
}

/**
 * The order ids named by durable blocks, or null when one cannot be read.
 *
 * A missing lock directory is a verified empty inventory; any other failure, and every
 * unreadable block, cannot prove which order it names.
 */
function blockOrderIds(store: DispatchStore): Set<string> | null {
  let entries: string[]
  try {
    entries = readdirSync(store.locks)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
    return null
  }
  const ids = new Set<string>()
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.block')) continue
    const claimIdentity = entry.slice(0, -'.block'.length)
    if (!CLAIM_IDENTITY.test(claimIdentity)) continue
    const block = readDispatchBlock(store, claimIdentity)
    if (block.state === 'unknown') return null
    if (block.state === 'present') ids.add(block.block.orderId)
  }
  return ids
}

/** One block's reconciliation outcome. */
export interface DispatchReconcileEntry {
  claimIdentity: string
  orderId: string | null
  reason: string
  /**
   * The exact block incarnation an operator inspected. `--discard-block` takes this token,
   * not a claim identity, so a later block for the same claim cannot be removed by mistake.
   */
  recoveryToken?: string
}

/** What reconciling durable blocks did, so a caller can report it without guessing. */
export interface DispatchReconcileReport {
  /** Blocks removed because nothing can still be running under them. */
  released: DispatchReconcileEntry[]
  /** Blocks kept because a child may still be running, or the record is damaged. */
  preserved: DispatchReconcileEntry[]
  /** Blocks an operator explicitly discarded without a provable order. */
  discarded: DispatchReconcileEntry[]
  /**
   * Blockless `LAUNCH-APPROVED` orders refused during restart recovery. They are separate
   * from `released` because no block existed to release.
   */
  recovered: DispatchReconcileEntry[]
  /** Approved orders recovery could not settle, kept for explicit handling. */
  preservedOrders: DispatchReconcileEntry[]
}

/**
 * Reconcile durable blocks with their orders, under the global dispatch lock.
 *
 * The launch lifecycle has durable writes on both sides of a spawn, so a crash can leave
 * a block behind an order that is provably past it: a terminal outcome with no
 * resolution record, or `LAUNCH-APPROVED` -- the spawn transition happens *before* the
 * child starts, so an order that never left that state never spawned. Those blocks are
 * released, and a clean pre-spawn order is recorded `REFUSED` rather than left approved.
 * An approval contradicted by a child, receipt or ownership record is preserved instead.
 *
 * Anything less certain is preserved: an order in `DISPATCHED-UNCERTAIN` or `UNKNOWN` may
 * have a live child, an unreadable order or block cannot be judged, and a block whose
 * order is missing is kept until an operator explicitly discards it (see `discard`).
 * Retention never prunes a named order, so that last case only comes from an older or
 * damaged store.
 */
export function reconcileDispatchBlocks(options: {
  store: DispatchStore
  now?: Date
  /**
   * Explicit operator recovery, by the recovery token printed for one preserved block.
   * A readable uncertain order is never discarded this way; use `dispatch resolve`.
   */
  discard?: readonly string[]
  /** Required to discard a block or order whose contents cannot be read. */
  acceptUncertainty?: boolean
}): DispatchReconcileReport {
  const report: DispatchReconcileReport = {
    released: [],
    preserved: [],
    discarded: [],
    recovered: [],
    preservedOrders: [],
  }
  let entries: string[]
  try {
    entries = readdirSync(options.store.locks)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return report
    throw error
  }
  const discard = new Set(options.discard ?? [])
  const matched = new Set<string>()
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.block')) continue
    const claimIdentity = entry.slice(0, -'.block'.length)
    if (!CLAIM_IDENTITY.test(claimIdentity)) continue
    const block = readDispatchBlock(options.store, claimIdentity)
    if (block.state === 'absent') continue
    const recoveryToken = blockRecoveryToken(options.store, claimIdentity, block)
    const requested = discard.has(recoveryToken)
    if (requested) matched.add(recoveryToken)

    if (block.state === 'unknown') {
      if (requested) {
        requireUncertaintyAcceptance(options.acceptUncertainty, claimIdentity, 'the block cannot be read')
        discardRecoveryBlock({ ...options, claimIdentity, recoveryToken, reason: block.reason })
        report.discarded.push({
          claimIdentity,
          orderId: null,
          reason: `discarded by the operator: ${block.reason}`,
          recoveryToken,
        })
      } else {
        report.preserved.push({ claimIdentity, orderId: null, reason: block.reason, recoveryToken })
      }
      continue
    }

    const orderId = block.block.orderId
    const order = readOrder(options.store, orderId)
    if (order.state === 'absent') {
      if (requested) {
        discardRecoveryBlock({
          ...options,
          claimIdentity,
          recoveryToken,
          reason: 'the order named by the block is missing',
        })
        report.discarded.push({
          claimIdentity,
          orderId,
          reason: 'discarded by the operator: the order named by the block is missing',
          recoveryToken,
        })
      } else {
        report.preserved.push({
          claimIdentity,
          orderId,
          reason: 'the order named by the block is missing',
          recoveryToken,
        })
      }
      continue
    }
    if (order.state === 'unknown') {
      if (requested) {
        requireUncertaintyAcceptance(options.acceptUncertainty, claimIdentity, 'the order cannot be read')
        discardRecoveryBlock({ ...options, claimIdentity, recoveryToken, reason: order.reason })
        report.discarded.push({
          claimIdentity,
          orderId,
          reason: `discarded by the operator: ${order.reason}`,
          recoveryToken,
        })
      } else {
        report.preserved.push({ claimIdentity, orderId, reason: order.reason, recoveryToken })
      }
      continue
    }

    // Ownership comes before every release path, including a recorded resolution or a
    // terminal order: a block at B that names an order describing claim A is a
    // contradictory record, and releasing B would discard protection for A (and vice
    // versa) based on evidence that does not belong to it.
    if (order.order.claimIdentity !== claimIdentity) {
      report.preserved.push({
        claimIdentity,
        orderId,
        reason: 'the durable block names another claim identity',
        recoveryToken,
      })
      continue
    }
    if (readDispatchResolution(options.store, orderId).state === 'present') {
      releaseDispatchBlock({ store: options.store, claimIdentity, orderId })
      report.released.push({ claimIdentity, orderId, reason: 'a resolution is recorded' })
      continue
    }
    if (RESOLVED_WITHOUT_RESOLUTION.includes(order.order.state)) {
      releaseDispatchBlock({ store: options.store, claimIdentity, orderId })
      report.released.push({ claimIdentity, orderId, reason: `the order is ${order.order.state}` })
      continue
    }
    if (order.order.state === 'LAUNCH-APPROVED') {
      // One guarded recovery for blocked and blockless approvals alike: block ownership,
      // claim identity, child evidence, receipt target/instruction and receipt outcome are
      // validated before anything is resolved or released. The block scan must not take a
      // weaker path just because a durable block exists.
      //
      // The complete inventory is checked here, not only the block at this identity: a
      // second block at another identity that names the same order is contradictory, and
      // resolving the order through the matching block would release it on evidence that
      // does not belong to it.
      const ownership = ownershipConflict(readDispatchBlockInventory(options.store), orderId, claimIdentity)
      if (ownership !== null) {
        report.preserved.push({
          claimIdentity,
          orderId,
          reason: ownership.reason,
          recoveryToken,
        })
        continue
      }
      const refusal = refuseApprovedOrder({
        store: options.store,
        orderId,
        detail: 'reconciled-before-spawn',
        ...(options.now === undefined ? {} : { now: options.now }),
      })
      if (refusal.outcome === 'refused') {
        report.released.push({ claimIdentity, orderId, reason: 'the order was refused before a spawn' })
      } else if (refusal.outcome === 'preserved') {
        report.preserved.push({ claimIdentity, orderId, reason: refusal.reason, recoveryToken })
      }
      continue
    }
    if (requested) {
      // A readable order is not a damaged record. Discarding its block would bypass the
      // child-liveness and uncertainty checks that `dispatch resolve` performs.
      throw new AnvilError(
        ErrorCode.PreflightFailed,
        `Refusing to discard the block for ${claimIdentity}: order ${orderId} is readable and ${order.order.state}`,
        {
          hint:
            order.order.state === 'DISPATCHED-UNCERTAIN' || order.order.state === 'UNKNOWN'
              ? `Inspect the worktree, then use \`anvil dispatch resolve ${orderId}\`.`
              : `Inspect order ${orderId}; --discard-block is only for damaged or orphaned records.`,
        },
      )
    }
    report.preserved.push({
      claimIdentity,
      orderId,
      reason: `the order is ${order.order.state}`,
      recoveryToken,
    })
  }
  for (const token of discard) {
    if (matched.has(token)) continue
    throw new AnvilError(ErrorCode.Usage, `No dispatch block matches recovery token ${token}`, {
      hint: 'Run `anvil dispatch reconcile` and use the token printed for the block you inspected.',
    })
  }
  return report
}

/** One approved order's recovery outcome. */
export interface ApprovedOrderRefusal {
  orderId: string
  claimIdentity: string
  /** `refused` settled it, `preserved` needs an operator, `already-resolved` changed nothing. */
  outcome: 'refused' | 'already-resolved' | 'preserved'
  reason: string
  receipt: 'not-applicable' | 'absent' | 'finalized' | 'already-finalized' | 'unknown'
  block: 'not-applicable' | 'released' | 'absent' | 'held-by-another' | 'still-held' | 'unknown'
}

function sameTarget(left: DispatchOrderTarget, right: DispatchOrderTarget): boolean {
  return (
    left.slotId === right.slotId &&
    left.repositoryRoot === right.repositoryRoot &&
    left.claimKey === right.claimKey &&
    left.branch === right.branch &&
    (left.ticket === null
      ? right.ticket === null
      : right.ticket !== null &&
        left.ticket.provider === right.ticket.provider &&
        left.ticket.id === right.ticket.id &&
        left.ticket.key === right.ticket.key)
  )
}

/**
 * Settle one `LAUNCH-APPROVED` order that provably never spawned.
 *
 * The spawn transition to `DISPATCHED-UNCERTAIN` is durable and happens before the child
 * starts, so an order still approved has no child. That is only concluded after checking
 * the record around it: a child record, an unreadable receipt, a receipt that already has
 * an outcome, or a receipt describing another target is contradictory and preserved for
 * an operator instead of guessed away.
 *
 * The caller must hold the global dispatch lock. A matching block is released only after
 * the order is terminal; another order's block is never touched.
 */
export function refuseApprovedOrder(options: {
  store: DispatchStore
  orderId: string
  detail: string
  now?: Date
}): ApprovedOrderRefusal {
  const { store, orderId } = options
  const read = readOrder(store, orderId)
  if (read.state === 'absent') {
    return {
      orderId,
      claimIdentity: '',
      outcome: 'already-resolved',
      reason: 'the order is missing',
      receipt: 'not-applicable',
      block: 'not-applicable',
    }
  }
  if (read.state === 'unknown') {
    return {
      orderId,
      claimIdentity: '',
      outcome: 'preserved',
      reason: read.reason,
      receipt: 'unknown',
      block: 'unknown',
    }
  }
  const order = read.order
  const base = {
    orderId,
    claimIdentity: order.claimIdentity,
    receipt: 'not-applicable' as const,
    block: 'not-applicable' as const,
  }
  if (order.state !== 'LAUNCH-APPROVED') {
    return { ...base, outcome: 'already-resolved', reason: `the order is ${order.state}` }
  }

  // A recorded child beside an approved order contradicts the state machine: it may mean
  // a spawn happened and the uncertain transition was lost. Preserve, never resolve.
  const child = readPrivateStoreRecord(store.root, join(store.orders, orderId, 'child.json'), MAX_RECEIPT_BYTES)
  if (child.state === 'unknown') {
    return { ...base, outcome: 'preserved', reason: child.reason, receipt: 'unknown', block: 'unknown' }
  }
  if (child.state === 'present') {
    return {
      ...base,
      outcome: 'preserved',
      reason: 'a child record exists beside an approved order',
      receipt: 'unknown',
      block: 'unknown',
    }
  }

  // Complete ownership comes before every mutation: a block at this identity that names
  // another order, a block at another identity that names this one, or a block that cannot
  // be read all make the record ambiguous. Refusing the order or releasing the matching
  // block on that evidence would resolve an approval whose ownership is not established.
  // The inventory is read here too (not only at the call sites) so every caller -- the
  // restart scan, `dispatch resolve` and session cleanup -- gets the same validation.
  const ownership = ownershipConflict(readDispatchBlockInventory(store), orderId, order.claimIdentity)
  if (ownership !== null) {
    return {
      ...base,
      outcome: 'preserved',
      reason: ownership.reason,
      receipt: ownership.block === 'unknown' ? 'unknown' : 'not-applicable',
      block: ownership.block,
    }
  }

  let receipt: ApprovedOrderRefusal['receipt'] = 'absent'
  const receiptRead = readDispatchReceipt(store, orderId)
  if (receiptRead.state === 'unknown') {
    return { ...base, outcome: 'preserved', reason: receiptRead.reason, receipt: 'unknown', block: 'unknown' }
  }
  if (receiptRead.state === 'present') {
    if (
      receiptRead.header.instructionDigest !== order.instructionDigest ||
      !sameTarget(receiptRead.header.target, order)
    ) {
      return {
        ...base,
        outcome: 'preserved',
        reason: 'the receipt describes another target',
        receipt: 'unknown',
        block: 'unknown',
      }
    }
    if (receiptRead.outcome !== null) {
      // A matching pre-spawn REFUSED receipt is the crash-between-writes case: the receipt
      // was finalized but the order transition (or block release) did not happen. Continue
      // idempotently instead of preserving an approved order forever. Any other outcome
      // may describe a spawn and is never resolved by recovery.
      if (receiptRead.outcome.outcome !== 'REFUSED') {
        return {
          ...base,
          outcome: 'preserved',
          reason: `the receipt already records ${receiptRead.outcome.outcome}`,
          receipt: 'already-finalized',
          block: 'unknown',
        }
      }
      receipt = 'already-finalized'
    } else {
      try {
        finalizeDispatchReceipt({
          store,
          orderId,
          outcome: 'REFUSED',
          ...(options.now === undefined ? {} : { at: options.now.toISOString() }),
          detail: options.detail,
        })
        receipt = 'finalized'
      } catch (error) {
        return {
          ...base,
          outcome: 'preserved',
          reason: `the receipt could not be finalized: ${error instanceof Error ? error.message : String(error)}`,
          receipt: 'unknown',
          block: 'unknown',
        }
      }
    }
  }

  try {
    transitionOrder({
      store,
      orderId,
      to: 'REFUSED',
      ...(options.now === undefined ? {} : { now: options.now }),
      detail: options.detail,
    })
  } catch (error) {
    return {
      ...base,
      outcome: 'preserved',
      reason: `the order could not be refused: ${error instanceof Error ? error.message : String(error)}`,
      receipt,
      block: 'unknown',
    }
  }
  const block = releaseDispatchBlock({ store, claimIdentity: order.claimIdentity, orderId })
  return { ...base, outcome: 'refused', reason: options.detail, receipt, block }
}

/** One readable durable block, with the claim identity whose lock name holds it. */
interface DispatchBlockInventoryEntry {
  claimIdentity: string
  orderId: string
}

/**
 * The durable blocks one recovery pass must reason about, indexed both ways.
 *
 * A block and an order are two records of the same hold, and either can be damaged or
 * point at the wrong partner. Recovery therefore reads the whole inventory once, under
 * the global lock, instead of looking up only the order's own claim identity: a
 * contradictory block at another identity would otherwise be invisible to the
 * approved-order pass.
 */
interface DispatchBlockInventory {
  byOrderId: Map<string, DispatchBlockInventoryEntry[]>
  byClaimIdentity: Map<string, DispatchBlockInventoryEntry>
  /** Blocks that cannot be read; they may name any order. */
  unreadable: Array<{ claimIdentity: string; reason: string }>
}

function readDispatchBlockInventory(store: DispatchStore): DispatchBlockInventory {
  const inventory: DispatchBlockInventory = {
    byOrderId: new Map(),
    byClaimIdentity: new Map(),
    unreadable: [],
  }
  let entries: string[]
  try {
    entries = readdirSync(store.locks)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return inventory
    inventory.unreadable.push({
      claimIdentity: '',
      reason: `the dispatch lock directory cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    })
    return inventory
  }
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.block')) continue
    const claimIdentity = entry.slice(0, -'.block'.length)
    if (!CLAIM_IDENTITY.test(claimIdentity)) continue
    const block = readDispatchBlock(store, claimIdentity)
    if (block.state === 'unknown') {
      inventory.unreadable.push({ claimIdentity, reason: block.reason })
      continue
    }
    if (block.state === 'absent') continue
    const readable = { claimIdentity, orderId: block.block.orderId }
    inventory.byClaimIdentity.set(claimIdentity, readable)
    const named = inventory.byOrderId.get(readable.orderId) ?? []
    named.push(readable)
    inventory.byOrderId.set(readable.orderId, named)
  }
  return inventory
}

/**
 * Whether the block inventory leaves one approved order's ownership ambiguous.
 *
 * An unreadable block may name any order; a block at another identity naming this order,
 * or a block at this identity naming another order, contradicts the order record. None of
 * those may be resolved away, and the matching block must not be released either.
 */
function ownershipConflict(
  inventory: DispatchBlockInventory,
  orderId: string,
  claimIdentity: string,
): { reason: string; block: ApprovedOrderRefusal['block'] } | null {
  if (inventory.unreadable.length > 0) {
    const damaged = inventory.unreadable[0] as DispatchBlockInventory['unreadable'][number]
    return { reason: damaged.reason, block: 'unknown' }
  }
  const naming = inventory.byOrderId.get(orderId) ?? []
  if (naming.some((entry) => entry.claimIdentity !== claimIdentity)) {
    return { reason: 'a durable block for another claim identity names this order', block: 'unknown' }
  }
  const atIdentity = inventory.byClaimIdentity.get(claimIdentity)
  if (atIdentity !== undefined && atIdentity.orderId !== orderId) {
    return { reason: 'the durable block at this claim identity names another order', block: 'held-by-another' }
  }
  return null
}

/**
 * Whether the complete block inventory leaves one order's ownership ambiguous.
 *
 * Every path that records a resolution or releases a block must validate this itself,
 * before it mutates: an automatic refusal may have been preserved for a child or receipt
 * reason before ownership was ever checked, and that evidence is not proof that the blocks
 * around the order agree with it.
 */
export function dispatchOwnershipConflict(options: {
  store: DispatchStore
  orderId: string
  claimIdentity: string
}): { reason: string; block: ApprovedOrderRefusal['block'] } | null {
  return ownershipConflict(readDispatchBlockInventory(options.store), options.orderId, options.claimIdentity)
}

/**
 * Recover approved orders that crashed before writing their durable block.
 *
 * `reconcileDispatchBlocks` scans blocks, so it can never see this order. Scanning every
 * approved order at startup would be a race if an approval could be committed without
 * coordination, so the approval-to-launch handoff holds the global lock across both
 * writes. Startup maintenance holds that same lock: by the time this runs, an approved
 * order with no matching block has no live listener preparing one.
 *
 * An order is only treated as blockless when the complete inventory proves it: a block
 * that names it under another claim identity, a block at its identity that names another
 * order, or an unreadable block all preserve it instead. A preserved order still holds
 * its claim through {@link findUnresolvedDispatchForClaim}, so preserving it is not the
 * same as leaving it unprotected.
 *
 * The caller must hold the global dispatch lock.
 */
export function reconcileApprovedOrders(options: { store: DispatchStore; now?: Date }): {
  recovered: DispatchReconcileEntry[]
  preserved: DispatchReconcileEntry[]
} {
  const recovered: DispatchReconcileEntry[] = []
  const preserved: DispatchReconcileEntry[] = []
  const inventory = readDispatchBlockInventory(options.store)
  for (const orderId of listOrderIds(options.store)) {
    const read = readOrder(options.store, orderId)
    if (read.state !== 'present' || read.order.state !== 'LAUNCH-APPROVED') continue
    // An explicit resolution already settled this order: the order intentionally stays
    // LAUNCH-APPROVED, so scanning it again would report a resolved approval as preserved.
    // An unreadable resolution proves nothing and is preserved instead.
    const resolution = readDispatchResolution(options.store, orderId)
    if (resolution.state === 'unknown') {
      preserved.push({ claimIdentity: read.order.claimIdentity, orderId, reason: resolution.reason })
      continue
    }
    if (resolution.state === 'present') continue
    // An unreadable block may name any order, so nothing is refused behind a damaged
    // record.
    if (inventory.unreadable.length > 0) {
      const damaged = inventory.unreadable[0] as DispatchBlockInventory['unreadable'][number]
      preserved.push({ claimIdentity: read.order.claimIdentity, orderId, reason: damaged.reason })
      continue
    }
    // A block naming this order is the block scan's business only when it sits at the
    // order's own identity. A block for another identity that names it is contradictory:
    // the block scan preserves it, and this pass must not recover the order behind it.
    const naming = inventory.byOrderId.get(orderId) ?? []
    const contradictory = naming.find((entry) => entry.claimIdentity !== read.order.claimIdentity)
    if (contradictory !== undefined) {
      preserved.push({
        claimIdentity: read.order.claimIdentity,
        orderId,
        reason: 'a durable block for another claim identity names this order',
      })
      continue
    }
    if (naming.some((entry) => entry.claimIdentity === read.order.claimIdentity)) continue
    // A block at this order's identity that names a different order is also not proof that
    // this order is blockless.
    const atIdentity = inventory.byClaimIdentity.get(read.order.claimIdentity)
    if (atIdentity !== undefined && atIdentity.orderId !== orderId) {
      preserved.push({
        claimIdentity: read.order.claimIdentity,
        orderId,
        reason: 'the durable block at this claim identity names another order',
      })
      continue
    }
    const result = refuseApprovedOrder({
      store: options.store,
      orderId,
      detail: 'reconciled-approved-before-spawn',
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    if (result.outcome === 'refused') {
      recovered.push({
        claimIdentity: result.claimIdentity,
        orderId,
        reason: 'the approved order was refused before a spawn',
      })
    } else if (result.outcome === 'preserved') {
      preserved.push({ claimIdentity: result.claimIdentity, orderId, reason: result.reason })
    }
  }
  return { recovered, preserved }
}

/** A digest of the block's parsed meaning and the exact file instance holding it. */
function blockRecoveryToken(
  store: DispatchStore,
  claimIdentity: string,
  block: Exclude<DispatchBlockRead, { state: 'absent' }>,
): string {
  let instance = 'missing'
  try {
    const info = lstatSync(blockPath(store, claimIdentity), { bigint: true })
    instance = [info.dev, info.ino, info.size, info.mtimeNs].join(':')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') instance = `unreadable:${code ?? 'unknown'}`
  }
  const meaning =
    block.state === 'present' ? `present:${block.block.orderId}:${block.block.createdAt}` : `unknown:${block.reason}`
  return sha256(`${claimIdentity}\0${meaning}\0${instance}`).slice(0, 32)
}

function requireUncertaintyAcceptance(accepted: boolean | undefined, claimIdentity: string, what: string): void {
  if (accepted === true) return
  throw new AnvilError(
    ErrorCode.PreflightFailed,
    `Refusing to discard the block for ${claimIdentity}: ${what}. Rerun with --accept-uncertainty only after inspecting it.`,
    {
      hint: 'Token-based discard performs NO child-liveness probe, whether the block is unreadable, its order is unreadable, or the order is missing. Inspect the block, its order and any child first; for an unreadable order prefer `dispatch resolve <order-id> --accept-uncertainty`. --accept-uncertainty records that you inspected them.',
    },
  )
}

/** The create-only record that an operator discarded one exact block incarnation. */
interface DispatchBlockDiscard {
  schemaVersion: 1
  claimIdentity: string
  recoveryToken: string
  orderId: string | null
  blockState: 'present' | 'unknown'
  reason: string
  at: string
}

/**
 * The evidence file for one discarded block incarnation.
 *
 * The recovery token is part of the name, not just the record: two legitimate recoveries
 * for the same claim (a damaged block, then a later damaged block) must each keep their
 * own create-only evidence instead of the second being refused by the first.
 */
function blockDiscardPath(store: DispatchStore, claimIdentity: string, recoveryToken: string): string {
  return join(store.receipts, `${claimIdentity}.${recoveryToken}.block-discard.json`)
}

function recordBlockDiscard(options: {
  store: DispatchStore
  claimIdentity: string
  recoveryToken: string
  orderId: string | null
  blockState: 'present' | 'unknown'
  reason: string
  now?: Date
}): void {
  const path = blockDiscardPath(options.store, options.claimIdentity, options.recoveryToken)
  const existing = readPrivateStoreRecord(options.store.root, path, MAX_RECEIPT_BYTES)
  if (existing.state === 'present') {
    try {
      const value = JSON.parse(existing.bytes.toString('utf8')) as Partial<DispatchBlockDiscard>
      if (value.recoveryToken === options.recoveryToken) return
    } catch {
      // Fall through to the refusal: a malformed recovery record proves nothing.
    }
    throw new AnvilError(
      ErrorCode.PreflightFailed,
      `A different discard is already recorded for ${options.claimIdentity}`,
      { hint: 'Inspect the order store before removing anything else by hand.' },
    )
  }
  if (existing.state === 'unknown') {
    throw new AnvilError(
      ErrorCode.PreflightFailed,
      `The discard record for ${options.claimIdentity} cannot be read: ${existing.reason}`,
      { hint: 'Inspect the order store before removing anything else by hand.' },
    )
  }
  const record: DispatchBlockDiscard = {
    schemaVersion: 1,
    claimIdentity: options.claimIdentity,
    recoveryToken: options.recoveryToken,
    orderId: options.orderId,
    blockState: options.blockState,
    reason: options.reason,
    at: (options.now ?? new Date()).toISOString(),
  }
  const written = writePrivateStoreFileOnce(path, `${JSON.stringify(record)}\n`)
  if (written !== 'written') {
    throw new AnvilError(ErrorCode.PreflightFailed, `Could not record the discard for ${options.claimIdentity}`)
  }
}

/**
 * Remove exactly the block incarnation the operator inspected.
 *
 * The token is recomputed immediately before the unlink. The global lock serializes anvil
 * writers, and this check still refuses a block an outside process replaced in between.
 */
function discardRecoveryBlock(options: {
  store: DispatchStore
  claimIdentity: string
  recoveryToken: string
  reason: string
  now?: Date
}): void {
  const current = readDispatchBlock(options.store, options.claimIdentity)
  if (current.state === 'absent') {
    throw new AnvilError(
      ErrorCode.PreflightFailed,
      `The block for ${options.claimIdentity} disappeared after inspection`,
    )
  }
  if (blockRecoveryToken(options.store, options.claimIdentity, current) !== options.recoveryToken) {
    throw new AnvilError(
      ErrorCode.PreflightFailed,
      `The block for ${options.claimIdentity} changed after it was inspected`,
      { hint: 'Run `anvil dispatch reconcile` again and inspect the current block.' },
    )
  }
  recordBlockDiscard({
    store: options.store,
    claimIdentity: options.claimIdentity,
    recoveryToken: options.recoveryToken,
    orderId: current.state === 'present' ? current.block.orderId : null,
    blockState: current.state,
    reason: options.reason,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  unlinkSync(blockPath(options.store, options.claimIdentity))
}

/**
 * Startup maintenance: reconcile blocks and approved-before-block orders, expire pending
 * orders and prune old terminals, all under the one global lock every dispatch writer
 * shares.
 */
export async function maintainDispatchStore(options: {
  store: DispatchStore
  now?: Date
  /** Test seam: forwarded to pending-order expiry so a persistence failure is observable. */
  transitionOrder?: typeof transitionOrder
}): Promise<{ reconciled: DispatchReconcileReport; expired: string[]; pruned: string[] }> {
  const maintenance = options.now === undefined ? {} : { now: options.now }
  return withDispatchGlobalLock(options.store, async () => {
    const blocks = reconcileDispatchBlocks({ store: options.store, ...maintenance })
    const approved = reconcileApprovedOrders({ store: options.store, ...maintenance })
    const reconciled: DispatchReconcileReport = {
      ...blocks,
      recovered: approved.recovered,
      preservedOrders: approved.preserved,
    }
    const expired = expirePendingOrders({
      store: options.store,
      ...maintenance,
      ...(options.transitionOrder === undefined ? {} : { transition: options.transitionOrder }),
    })
    const pruned = pruneTerminalOrders({ store: options.store, ...maintenance })
    return { reconciled, expired, pruned }
  })
}

/**
 * Run one operator recovery under the global dispatch lock alone.
 *
 * A launch holds that lock across its order writes, so a resolution of an approved order
 * must take it too rather than racing the launch it is trying to settle.
 */
export async function withDispatchGlobalLock<T>(store: DispatchStore, fn: () => Promise<T>): Promise<T> {
  return withDirectoryLock(
    join(store.locks, 'global.lock'),
    { root: store.root, timeoutMs: 20_000, pollMs: 50, name: 'dispatch' },
    fn,
  )
}

/** Reconcile durable blocks and blockless approvals under the global lock, as `anvil dispatch reconcile` does. */
export async function reconcileDispatchStore(options: {
  store: DispatchStore
  now?: Date
  discard?: readonly string[]
  acceptUncertainty?: boolean
}): Promise<DispatchReconcileReport> {
  return withDispatchGlobalLock(options.store, async () => {
    const blocks = reconcileDispatchBlocks(options)
    const approved = reconcileApprovedOrders({
      store: options.store,
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    return { ...blocks, recovered: approved.recovered, preservedOrders: approved.preserved }
  })
}

export interface DispatchOperationGuardOptions {
  repositoryRoot: string | readonly string[]
  env?: NodeJS.ProcessEnv
  /** How long to wait for another dispatch operation before giving up. */
  timeoutMs?: number
  pollMs?: number
  now?: Date
}

/**
 * Run one operation that must not overlap a dispatch, a release or a crew launch.
 *
 * This is the shared coordination point: the protected global lock is taken first, crash
 * leftovers behind provably finished orders are reconciled, and only then does `fn` see
 * the store. Callers that need a per-claim lock take it inside `fn`, keeping the order
 * global lock -> claim lock -> claims registry lock. The lock is always released, including
 * when `fn` throws, so a refused operation cannot leave an orphaned hold behind.
 */
export async function withDispatchOperationGuard<T>(
  options: DispatchOperationGuardOptions,
  fn: (store: DispatchStore) => Promise<T>,
): Promise<T> {
  const { root, locks } = prepareDispatchLocks(options.repositoryRoot, options.env)
  const store: DispatchStore = {
    root,
    orders: join(root, 'orders'),
    receipts: join(root, 'receipts'),
    locks,
  }
  return withDirectoryLock(
    join(locks, 'global.lock'),
    { root, timeoutMs: options.timeoutMs ?? 20_000, pollMs: options.pollMs ?? 50, name: 'dispatch' },
    async () => {
      reconcileDispatchBlocks({ store, ...(options.now === undefined ? {} : { now: options.now }) })
      reconcileApprovedOrders({ store, ...(options.now === undefined ? {} : { now: options.now }) })
      return fn(store)
    },
  )
}

export interface WithDispatchLockOptions {
  store: DispatchStore
  /** The claim identity from {@link dispatchClaimIdentity}. */
  claimIdentity: string
  timeoutMs?: number
  pollMs?: number
}

/**
 * Run `fn` holding the global dispatch lock and the claim's lock.
 *
 * The global lock is taken first and always in the same order, so two dispatches for
 * different claims cannot deadlock by acquiring them in opposite orders. The lock
 * primitive is the repository's existing bakery directory lock, reused rather than
 * reimplemented.
 */
export async function withDispatchLock<T>(options: WithDispatchLockOptions, fn: () => Promise<T>): Promise<T> {
  if (!CLAIM_IDENTITY.test(options.claimIdentity)) {
    throw new AnvilError(ErrorCode.Usage, 'The claim identity must be a lowercase hex digest')
  }
  const settings = {
    root: options.store.root,
    timeoutMs: options.timeoutMs ?? 20_000,
    pollMs: options.pollMs ?? 50,
    name: 'dispatch',
  }
  return withDirectoryLock(join(options.store.locks, 'global.lock'), settings, () =>
    withDirectoryLock(join(options.store.locks, `${options.claimIdentity}.lock`), settings, fn),
  )
}

/** The create-only first line of a receipt. It exists before a spawn or not at all. */
export interface DispatchReceiptHeader {
  schemaVersion: 1
  orderId: string
  createdAt: string
  target: DispatchOrderTarget
  instructionDigest: string
  /** What the operator typed, and when. It is not a browser value. */
  approval: { typed: string; at: string }
  outcome: null
}

/** The bounded permission classification carried beside a receipt outcome. */
export type DispatchPermissionClassification = 'wait' | 'denied' | 'resolved'

function isPermissionClassification(value: unknown): value is DispatchPermissionClassification {
  return value === 'wait' || value === 'denied' || value === 'resolved'
}

/** The final line of a receipt. A terminal outcome only. */
export interface DispatchReceiptOutcome {
  outcome: DispatchOrderState
  at: string
  detail?: string
  /**
   * What the structured stream established about permissions, when it said anything.
   * A denial is not success: the process may have completed without doing the work.
   */
  permission?: DispatchPermissionClassification
}

export type DispatchReceiptRead =
  | { state: 'absent' }
  | { state: 'present'; header: DispatchReceiptHeader; outcome: DispatchReceiptOutcome | null }
  | { state: 'unknown'; reason: string }

function receiptPath(store: DispatchStore, orderId: string): string {
  return join(store.receipts, `${orderId}.jsonl`)
}

/**
 * Write the receipt header, create-only, before any spawn.
 *
 * `exists` means a receipt is already there: there is exactly one per order, so the caller
 * must stop rather than overwrite it.
 */
export function createDispatchReceipt(options: {
  store: DispatchStore
  order: DispatchOrder
  approval: { typed: string; at: string }
}): 'written' | 'exists' {
  const header: DispatchReceiptHeader = {
    schemaVersion: 1,
    orderId: options.order.orderId,
    createdAt: options.approval.at,
    target: copyTarget(options.order),
    instructionDigest: options.order.instructionDigest,
    approval: { typed: options.approval.typed, at: options.approval.at },
    outcome: null,
  }
  if (!isIsoTimestamp(header.createdAt)) {
    throw new AnvilError(ErrorCode.Usage, 'The receipt approval time must be an ISO timestamp')
  }
  return writePrivateStoreFileOnce(receiptPath(options.store, options.order.orderId), `${JSON.stringify(header)}\n`)
}

/**
 * Append the one final outcome line, atomically, to an existing receipt.
 *
 * The whole file is rewritten through a sibling temp file and a rename, so a reader never
 * sees a receipt with half an outcome. A second outcome is refused: an order has exactly
 * one terminal outcome.
 */
export function finalizeDispatchReceipt(options: {
  store: DispatchStore
  orderId: string
  outcome: DispatchOrderState
  at?: string
  detail?: string
  permission?: DispatchPermissionClassification
}): DispatchReceiptOutcome {
  if (!isTerminalState(options.outcome)) {
    throw new AnvilError(ErrorCode.Usage, `A dispatch receipt records a terminal outcome, not ${options.outcome}`)
  }
  if (options.permission !== undefined && !isPermissionClassification(options.permission)) {
    throw new AnvilError(ErrorCode.Usage, `The dispatch permission classification is invalid: ${options.permission}`)
  }
  const read = readDispatchReceipt(options.store, options.orderId)
  if (read.state === 'absent') {
    throw new AnvilError(ErrorCode.Usage, `No dispatch receipt for order ${options.orderId}`)
  }
  if (read.state === 'unknown') {
    throw new AnvilError(
      ErrorCode.Usage,
      `The dispatch receipt for order ${options.orderId} cannot be trusted: ${read.reason}`,
    )
  }
  if (read.outcome !== null) {
    throw new AnvilError(ErrorCode.Usage, `The dispatch receipt for order ${options.orderId} already has an outcome`)
  }
  const outcome: DispatchReceiptOutcome = {
    outcome: options.outcome,
    at: options.at ?? new Date().toISOString(),
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    ...(options.permission === undefined ? {} : { permission: options.permission }),
  }
  if (!isIsoTimestamp(outcome.at)) {
    throw new AnvilError(ErrorCode.Usage, 'The receipt outcome time must be an ISO timestamp')
  }
  const path = receiptPath(options.store, options.orderId)
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeSync(fd, `${JSON.stringify(read.header)}\n${JSON.stringify(outcome)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temporary, path)
  } catch (cause) {
    try {
      unlinkSync(temporary)
    } catch {
      // Already gone.
    }
    throw cause
  }
  return outcome
}

/** Read one receipt: a header, at most one outcome, and nothing trusted beyond that. */
export function readDispatchReceipt(store: DispatchStore, orderId: string): DispatchReceiptRead {
  assertOrderId(orderId)
  const path = receiptPath(store, orderId)
  const record = readPrivateStoreRecord(store.root, path, MAX_RECEIPT_BYTES)
  if (record.state === 'absent') return { state: 'absent' }
  if (record.state === 'unknown') return { state: 'unknown', reason: record.reason }
  const lines = record.bytes
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
  if (lines.length === 0 || lines.length > 2) {
    return { state: 'unknown', reason: 'the receipt does not have one header and at most one outcome' }
  }
  let header: DispatchReceiptHeader
  try {
    const value = JSON.parse(lines[0] as string) as unknown
    if (!isRecord(value)) throw new Error('the receipt header is not an object')
    if (value.schemaVersion !== 1) throw new Error('the receipt schema version is not 1')
    if (typeof value.orderId !== 'string' || value.orderId !== orderId)
      throw new Error('the receipt names another order')
    if (!isIsoTimestamp(value.createdAt)) throw new Error('the receipt timestamp is malformed')
    if (!isRecord(value.target)) throw new Error('the receipt target is malformed')
    if (!isBoundedText(value.target.slotId)) throw new Error('the receipt slot is malformed')
    if (typeof value.target.repositoryRoot !== 'string' || value.target.repositoryRoot === '')
      throw new Error('the receipt root is malformed')
    if (!isBoundedText(value.target.claimKey)) throw new Error('the receipt claim is malformed')
    if (!isBoundedText(value.target.branch)) throw new Error('the receipt branch is malformed')
    if (!isTicketRef(value.target.ticket)) throw new Error('the receipt ticket is malformed')
    if (typeof value.instructionDigest !== 'string' || !CLAIM_IDENTITY.test(value.instructionDigest))
      throw new Error('the instruction digest is malformed')
    if (!isRecord(value.approval) || typeof value.approval.typed !== 'string' || !isIsoTimestamp(value.approval.at))
      throw new Error('the receipt approval is malformed')
    if (value.outcome !== null) throw new Error('the receipt header already carries an outcome')
    header = {
      schemaVersion: 1,
      orderId,
      createdAt: value.createdAt,
      target: {
        slotId: value.target.slotId,
        repositoryRoot: value.target.repositoryRoot,
        claimKey: value.target.claimKey,
        branch: value.target.branch,
        ticket: value.target.ticket,
      },
      instructionDigest: value.instructionDigest,
      approval: { typed: value.approval.typed, at: value.approval.at },
      outcome: null,
    }
  } catch (cause) {
    return { state: 'unknown', reason: `the receipt header is malformed: ${(cause as Error).message}` }
  }
  if (lines.length === 1) return { state: 'present', header, outcome: null }
  try {
    const value = JSON.parse(lines[1] as string) as unknown
    if (!isRecord(value)) throw new Error('the receipt outcome is not an object')
    if (!isOrderState(value.outcome) || !isTerminalState(value.outcome))
      throw new Error('the receipt outcome is not a terminal state')
    if (!isIsoTimestamp(value.at)) throw new Error('the receipt outcome timestamp is malformed')
    if (value.detail !== undefined && typeof value.detail !== 'string')
      throw new Error('the receipt outcome detail is malformed')
    if (value.permission !== undefined && !isPermissionClassification(value.permission))
      throw new Error('the receipt outcome permission is malformed')
    return {
      state: 'present',
      header,
      outcome: {
        outcome: value.outcome,
        at: value.at,
        ...(value.detail === undefined ? {} : { detail: value.detail }),
        ...(value.permission === undefined ? {} : { permission: value.permission }),
      },
    }
  } catch (cause) {
    return { state: 'unknown', reason: `the receipt outcome is malformed: ${(cause as Error).message}` }
  }
}

/** A durable block: one order holds its claim until a resolution record exists. */
export interface DispatchBlock {
  schemaVersion: 1
  orderId: string
  claimIdentity: string
  createdAt: string
}

export type DispatchBlockRead =
  | { state: 'absent' }
  | { state: 'present'; block: DispatchBlock }
  | { state: 'unknown'; reason: string }

const MAX_BLOCK_BYTES = 8 * 1024

function blockPath(store: DispatchStore, claimIdentity: string): string {
  if (!CLAIM_IDENTITY.test(claimIdentity)) {
    throw new AnvilError(ErrorCode.Usage, 'The claim identity must be a lowercase hex digest')
  }
  return join(store.locks, `${claimIdentity}.block`)
}

/**
 * Take the claim's durable block, create-only.
 *
 * Unlike the scoped directory locks, this file outlives the process: an order whose child
 * may still be running keeps its claim blocked across restarts until a resolution record
 * exists (ADR-0030, ADR-0033). `exists` means another order already holds the claim.
 */
export function createDispatchBlock(options: {
  store: DispatchStore
  claimIdentity: string
  orderId: string
  now?: Date
}): 'created' | 'exists' {
  assertOrderId(options.orderId)
  const block: DispatchBlock = {
    schemaVersion: 1,
    orderId: options.orderId,
    claimIdentity: options.claimIdentity,
    createdAt: (options.now ?? new Date()).toISOString(),
  }
  const written = writePrivateStoreFileOnce(
    blockPath(options.store, options.claimIdentity),
    `${JSON.stringify(block)}\n`,
  )
  return written === 'written' ? 'created' : 'exists'
}

/** Read one block through the protected store rules; a disagreement is unknown. */
export function readDispatchBlock(store: DispatchStore, claimIdentity: string): DispatchBlockRead {
  const record = readPrivateStoreRecord(store.root, blockPath(store, claimIdentity), MAX_BLOCK_BYTES)
  if (record.state === 'absent') return { state: 'absent' }
  if (record.state === 'unknown') return { state: 'unknown', reason: record.reason }
  try {
    const value = JSON.parse(record.bytes.toString('utf8')) as unknown
    if (!isRecord(value)) throw new Error('the block is not an object')
    if (value.schemaVersion !== 1) throw new Error('the block schema version is not 1')
    if (typeof value.orderId !== 'string' || !ORDER_ID.test(value.orderId)) throw new Error('the block names no order')
    if (value.claimIdentity !== claimIdentity) throw new Error('the block names another claim')
    if (!isIsoTimestamp(value.createdAt)) throw new Error('the block timestamp is malformed')
    return {
      state: 'present',
      block: { schemaVersion: 1, orderId: value.orderId, claimIdentity, createdAt: value.createdAt },
    }
  } catch (cause) {
    return { state: 'unknown', reason: `the dispatch block is malformed: ${(cause as Error).message}` }
  }
}

/**
 * Orders whose record can describe a child that is still running, or that recovery
 * preserved because it could not prove otherwise. They hold a claim even without a block.
 */
const ORDER_HOLDS_CLAIM: readonly DispatchOrderState[] = ['LAUNCH-APPROVED', 'DISPATCHED-UNCERTAIN', 'UNKNOWN']

/** Outcomes that end a hold without a resolution record: no child may still be running. */
const RESOLVED_WITHOUT_RESOLUTION: readonly DispatchOrderState[] = [
  'REFUSED',
  'COMPLETED',
  'TIMED-OUT',
  'CANCELLED-RUNNING',
  // Both are only reachable from PENDING, before a launch could create a block; a block
  // beside one is a crash leftover, not a child.
  'CANCELLED',
  'EXPIRED',
]

/**
 * Remove a block, but only its own order's, and only when nothing may still be running.
 *
 * Two things end a hold: a recorded terminal outcome for the order, or the operator's
 * separate resolution record. `UNKNOWN` and `DISPATCHED-UNCERTAIN` are neither -- the
 * first is terminal but unresolved, the second is not terminal -- so they keep the block.
 * A block held by another order is never stolen.
 */
export function releaseDispatchBlock(options: {
  store: DispatchStore
  claimIdentity: string
  orderId: string
  /**
   * Test seam: runs after the block was validated as this order's and before the unlink.
   * A regression pauses here to prove the caller still holds the global lock, so a
   * replacement block cannot appear between the check and the removal.
   */
  onValidated?: () => void
}): 'released' | 'absent' | 'held-by-another' | 'still-held' | 'unknown' {
  assertOrderId(options.orderId)
  const read = readDispatchBlock(options.store, options.claimIdentity)
  if (read.state === 'absent') return 'absent'
  if (read.state === 'unknown') return 'unknown'
  if (read.block.orderId !== options.orderId) return 'held-by-another'
  const order = readOrder(options.store, options.orderId)
  // The block and the order must describe the same claim. A terminal order at another
  // identity cannot prove this block is finished, so it is never released from here.
  if (order.state === 'present' && order.order.claimIdentity !== options.claimIdentity) return 'still-held'
  if (readDispatchResolution(options.store, options.orderId).state !== 'present') {
    if (order.state !== 'present' || !RESOLVED_WITHOUT_RESOLUTION.includes(order.order.state)) return 'still-held'
  }
  options.onValidated?.()
  try {
    unlinkSync(blockPath(options.store, options.claimIdentity))
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
  }
  return 'released'
}

/** The claim facts a dispatch order and a competing operation name. */
export interface DispatchClaimMatch {
  repositoryRoot: string
  /** Omit to match any claim key for this ticket. */
  claimKey?: string
  /** Omit to match any branch for this ticket. */
  branch?: string
  ticket: { provider: string; id: string; key: string } | null
  /**
   * The order that is doing the asking itself. A launch must not treat its own approved
   * order as a competing hold; every other caller leaves this unset.
   */
  exceptOrderId?: string
}

/**
 * A dispatch record that forbids releasing a claim.
 *
 * `unreadable` is a refusal too: a block that cannot be parsed may name any claim, and
 * removing a worktree under it could pull the tree from a running child.
 */
export type DispatchHold =
  | { kind: 'held'; orderId: string; state: DispatchOrderState }
  | { kind: 'unreadable'; claimIdentity: string; reason: string }

function canonicalRoot(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Whether an approved order still needs to hold its claim.
 *
 * A clean `LAUNCH-APPROVED` order with no child record and no receipt is provably
 * pre-spawn: the launch that owns it is the operation asking. Recovery preserves one only
 * when something contradicts that, and a preserved order must keep holding.
 */
function approvedOrderHoldsClaim(store: DispatchStore, order: DispatchOrder): boolean {
  const child = readPrivateStoreRecord(store.root, join(store.orders, order.orderId, 'child.json'), MAX_RECEIPT_BYTES)
  if (child.state !== 'absent') return true
  return readDispatchReceipt(store, order.orderId).state !== 'absent'
}

/**
 * The unresolved dispatch order holding this claim, if one exists.
 *
 * The order store is global across repositories, so a claim key alone is not enough:
 * `local-1` exists in every repository. The match is the canonical repository root, the
 * claim key and the branch, plus the ticket when the claim has one. A block with a
 * resolution record no longer holds anything (ADR-0030).
 */
export function findUnresolvedDispatchForClaim(store: DispatchStore, target: DispatchClaimMatch): DispatchHold | null {
  const root = canonicalRoot(target.repositoryRoot)
  const matches = (order: DispatchOrder): boolean => {
    if (target.claimKey !== undefined && order.claimKey !== target.claimKey) return false
    if (target.branch !== undefined && order.branch !== target.branch) return false
    if (canonicalRoot(order.repositoryRoot) !== root) return false
    if (target.ticket !== null) {
      if (
        order.ticket === null ||
        order.ticket.provider !== target.ticket.provider ||
        order.ticket.id !== target.ticket.id ||
        order.ticket.key !== target.ticket.key
      ) {
        return false
      }
    }
    return true
  }
  let entries: string[]
  try {
    entries = readdirSync(store.locks)
  } catch (error) {
    // A missing lock directory means no block was ever written here. Any other failure
    // (permissions, a damaged store) cannot prove that, and treating it as an empty
    // inventory would let a release or a renamed-slot launch pass a held claim.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        kind: 'unreadable',
        claimIdentity: '',
        reason: `the dispatch lock directory cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    entries = []
  }
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.block')) continue
    const claimIdentity = entry.slice(0, -'.block'.length)
    if (!CLAIM_IDENTITY.test(claimIdentity)) continue
    const block = readDispatchBlock(store, claimIdentity)
    if (block.state === 'unknown') return { kind: 'unreadable', claimIdentity, reason: block.reason }
    if (block.state === 'absent') continue
    const read = readOrder(store, block.block.orderId)
    // A block without its order can name a running child whose record was lost; nothing
    // proves the hold ended, so it refuses like a damaged record instead of being skipped
    // as if it held nothing. The one exception is an operator's explicit resolution for
    // that order: it is the auditable statement that the record was inspected and is no
    // longer an active hold, so a damaged order does not disable every unrelated claim.
    const resolved = readDispatchResolution(store, block.block.orderId).state === 'present'
    if (read.state === 'absent') {
      if (resolved) continue
      return { kind: 'unreadable', claimIdentity, reason: 'the order named by the block is missing' }
    }
    if (read.state === 'unknown') {
      if (resolved) continue
      return { kind: 'unreadable', claimIdentity, reason: read.reason }
    }
    const order = read.order
    // The block and its order describe different claims: neither record proves what holds
    // this identity, so it refuses like a damaged record instead of being skipped as a
    // terminal order's leftover.
    if (order.claimIdentity !== claimIdentity) {
      return { kind: 'unreadable', claimIdentity, reason: 'the durable block names another claim identity' }
    }
    if (!matches(order)) continue
    if (readDispatchResolution(store, order.orderId).state === 'present') continue
    // A terminal outcome that proves no child can run no longer holds the claim, even
    // when a crash left the block behind. Reconciliation removes the block itself.
    if (RESOLVED_WITHOUT_RESOLUTION.includes(order.state)) continue
    return { kind: 'held', orderId: order.orderId, state: order.state }
  }

  // A durable block is not the only hold. Recovery can preserve an approved order with no
  // block (or with a contradictory block at another identity), and that order may have
  // spawned before its record became contradictory. Until an operator resolves it, it must
  // keep refusing competing releases and launches exactly like a block.
  let orderIds: string[]
  try {
    orderIds = listOrderIds(store)
  } catch (error) {
    return {
      kind: 'unreadable',
      claimIdentity: '',
      reason: `the dispatch orders cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  for (const orderId of orderIds) {
    if (orderId === target.exceptOrderId) continue
    const read = readOrder(store, orderId)
    if (read.state === 'absent') continue
    if (read.state === 'unknown') {
      // Only an explicit resolution ends a damaged order's global hold; until then it is
      // treated as possibly naming this claim, because it cannot be read to prove it does not.
      if (readDispatchResolution(store, orderId).state === 'present') continue
      return { kind: 'unreadable', claimIdentity: '', reason: read.reason }
    }
    const order = read.order
    if (!ORDER_HOLDS_CLAIM.includes(order.state)) continue
    if (order.state === 'LAUNCH-APPROVED' && !approvedOrderHoldsClaim(store, order)) continue
    if (!matches(order)) continue
    // Only a recorded resolution ends a preserved hold; an unreadable one proves nothing.
    if (readDispatchResolution(store, order.orderId).state === 'present') continue
    return { kind: 'held', orderId: order.orderId, state: order.state }
  }
  return null
}

/**
 * The unresolved dispatch order holding any claim for this ticket, if one exists.
 *
 * A crew resolves the ticket before it knows the branch or worktree, and it must not start
 * a second agent for a ticket whose earlier dispatch may still be running. Matching the
 * ticket alone (within this canonical repository) is deliberately broader than the
 * per-claim check: a renamed branch must not hide an active hold.
 */
export function findUnresolvedDispatchForTicket(
  store: DispatchStore,
  target: { repositoryRoot: string; ticket: { provider: string; id: string; key: string } },
): DispatchHold | null {
  return findUnresolvedDispatchForClaim(store, target)
}

/**
 * The operator's separate resolution record for an uncertain order.
 *
 * It never rewrites the order: the order keeps its state and its receipt, and this record
 * is what releases the claim's block. `child` records what was actually observed about the
 * recorded PID, so "no PID was recorded" and "the child is gone" stay distinct.
 */
export interface DispatchResolution {
  schemaVersion: 1
  orderId: string
  at: string
  child: { pid: number | null; alive: boolean | null }
  note: string
}

export type DispatchResolutionRead =
  | { state: 'absent' }
  | { state: 'present'; resolution: DispatchResolution }
  | { state: 'unknown'; reason: string }

function resolutionPath(store: DispatchStore, orderId: string): string {
  return join(store.receipts, `${orderId}.resolution.json`)
}

/** Write the one resolution record for an order, create-only. */
export function recordDispatchResolution(options: {
  store: DispatchStore
  orderId: string
  child: { pid: number | null; alive: boolean | null }
  note?: string
  now?: Date
}): DispatchResolution {
  assertOrderId(options.orderId)
  const note = options.note ?? ''
  if (note.length > 512 || /[\u0000-\u001f\u007f]/.test(note)) {
    throw new AnvilError(
      ErrorCode.Usage,
      'The resolution note must be at most 512 characters without control characters',
    )
  }
  const resolution: DispatchResolution = {
    schemaVersion: 1,
    orderId: options.orderId,
    at: (options.now ?? new Date()).toISOString(),
    child: { pid: options.child.pid, alive: options.child.alive },
    note,
  }
  const written = writePrivateStoreFileOnce(
    resolutionPath(options.store, options.orderId),
    `${JSON.stringify(resolution)}\n`,
  )
  if (written !== 'written') {
    throw new AnvilError(ErrorCode.Usage, `A resolution record for order ${options.orderId} already exists`)
  }
  return resolution
}

/** Read one resolution record; a second record or a malformed one is unknown. */
export function readDispatchResolution(store: DispatchStore, orderId: string): DispatchResolutionRead {
  assertOrderId(orderId)
  const record = readPrivateStoreRecord(store.root, resolutionPath(store, orderId), MAX_RECEIPT_BYTES)
  if (record.state === 'absent') return { state: 'absent' }
  if (record.state === 'unknown') return { state: 'unknown', reason: record.reason }
  const lines = record.bytes
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
  if (lines.length !== 1) return { state: 'unknown', reason: 'the resolution record is not exactly one line' }
  try {
    const value = JSON.parse(lines[0] as string) as unknown
    if (!isRecord(value)) throw new Error('the resolution is not an object')
    if (value.schemaVersion !== 1) throw new Error('the resolution schema version is not 1')
    if (value.orderId !== orderId) throw new Error('the resolution names another order')
    if (!isIsoTimestamp(value.at)) throw new Error('the resolution timestamp is malformed')
    if (!isRecord(value.child)) throw new Error('the resolution child is malformed')
    const pid = value.child.pid
    const alive = value.child.alive
    if (pid !== null && (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0))
      throw new Error('the resolution pid is malformed')
    if (alive !== null && typeof alive !== 'boolean') throw new Error('the resolution liveness is malformed')
    if (typeof value.note !== 'string' || value.note.length > 512) throw new Error('the resolution note is malformed')
    return {
      state: 'present',
      resolution: { schemaVersion: 1, orderId, at: value.at, child: { pid, alive }, note: value.note },
    }
  } catch (cause) {
    return { state: 'unknown', reason: `the resolution record is malformed: ${(cause as Error).message}` }
  }
}
