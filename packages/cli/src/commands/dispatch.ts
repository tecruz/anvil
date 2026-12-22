/**
 * `anvil dispatch` -- inspect and resolve Office dispatch orders.
 *
 * The Office creates and approves orders; this command is the operator's separate,
 * terminal-only step for an order whose child may have run and whose outcome could not be
 * established (ADR-0030, ADR-0033). It appends a resolution record and releases the
 * claim's durable block. It never rewrites the order into success.
 */

import { existsSync, readdirSync } from 'node:fs'
import { AnvilError, ErrorCode, parseCliArgs } from '@anvil/core'
import { readDispatchChild } from '../office/dispatch-launch.ts'
import {
  type DispatchStore,
  dispatchOwnershipConflict,
  orderStoreDir,
  prepareDispatchStore,
  readDispatchBlock,
  readDispatchReceipt,
  readDispatchResolution,
  readOrder,
  reconcileDispatchStore,
  recordDispatchResolution,
  refuseApprovedOrder,
  releaseDispatchBlock,
  withDispatchGlobalLock,
} from '../office/dispatch-store.ts'
import type { Command } from './types.ts'

const DISPATCH_SUBCOMMANDS = ['resolve', 'reconcile'] as const

/**
 * Whether a recorded child PID may still be running.
 *
 * `true` alive, `false` confirmed gone (`ESRCH`), `null` unknown (no PID, a malformed one,
 * or any other probe error). `EPERM` is alive: the process exists, we just may not signal it.
 */
export function probeChildLiveness(pid: number | null): boolean | null {
  if (pid === null) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return null
  }
}

function usage(message: string, hint: string): AnvilError {
  return new AnvilError(ErrorCode.Usage, message, { hint })
}

export interface ResolveUncertainDispatchOptions {
  store: DispatchStore
  orderId: string
  note?: string
  acceptUncertainty?: boolean
  now?: Date
  /**
   * Test seam: runs while the global dispatch lock is still held, after the block was
   * validated as this order's and before it is unlinked. A regression pauses here and
   * proves a replacement block cannot be created in the window.
   */
  onBlockValidated?: () => void
}

/**
 * Record one operator resolution and release its block under the global dispatch lock.
 *
 * The order and the child record are re-read under the lock, so the resolution describes
 * the incarnation that is settled, and reconciliation or a replacement launch cannot run
 * between the block check and its removal.
 */
export async function resolveUncertainDispatch(options: ResolveUncertainDispatchOptions) {
  const { store, orderId } = options
  return withDispatchGlobalLock(store, async () => {
    const read = readOrder(store, orderId)
    if (read.state !== 'present') {
      throw usage(
        read.state === 'absent'
          ? `No dispatch order ${orderId}`
          : `The dispatch order ${orderId} cannot be trusted: ${read.reason}`,
        'Check the order id; a damaged order is not resolved by guessing.',
      )
    }
    const order = read.order
    if (order.state !== 'DISPATCHED-UNCERTAIN' && order.state !== 'UNKNOWN') {
      throw usage(
        `Order ${orderId} is ${order.state}, not an uncertain order`,
        'Only a DISPATCHED-UNCERTAIN or UNKNOWN order needs a resolution.',
      )
    }
    // Ownership is a prerequisite for every resolution, not just the automatic refusal:
    // releasing this order's block while another block contradicts it would discard
    // protection on evidence that does not belong to this order.
    const ownership = dispatchOwnershipConflict({ store, orderId, claimIdentity: order.claimIdentity })
    if (ownership !== null) {
      throw usage(
        `The dispatch records for ${orderId} contradict each other: ${ownership.reason}`,
        'Inspect the order store; a resolution is not recorded while block ownership is ambiguous.',
      )
    }
    const child = readDispatchChild(store, orderId)
    if (child.state === 'unknown') {
      throw usage(
        `The child record for ${orderId} cannot be trusted: ${child.reason}`,
        'Inspect the order directory before resolving.',
      )
    }
    const pid = child.state === 'present' ? child.child.pid : null
    const alive = probeChildLiveness(pid)
    if (alive === true) {
      throw usage(
        `The recorded child (pid ${pid}) is still running`,
        'Stop it first, or wait for it to exit; a resolution is for an order that may no longer be running.',
      )
    }
    if (alive === null && options.acceptUncertainty !== true) {
      throw usage(
        pid === null
          ? 'No child PID was recorded, so liveness is unknown'
          : `The liveness of the recorded child (pid ${pid}) is unknown`,
        'Inspect the claim worktree; if you are sure, rerun with --accept-uncertainty to record that.',
      )
    }
    const resolution = recordDispatchResolution({
      store,
      orderId,
      child: { pid, alive },
      ...(options.note === undefined ? {} : { note: options.note }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    const block = releaseDispatchBlock({
      store,
      claimIdentity: order.claimIdentity,
      orderId,
      ...(options.onBlockValidated === undefined ? {} : { onValidated: options.onBlockValidated }),
    })
    return { orderId, orderState: order.state, child: { pid, alive }, resolution, block }
  })
}

export interface ResolveApprovedDispatchOptions {
  store: DispatchStore
  orderId: string
  note?: string
  acceptUncertainty?: boolean
  now?: Date
  onBlockValidated?: () => void
}

export type ResolveApprovedDispatchResult =
  | { kind: 'refused'; orderId: string; orderState: 'REFUSED'; receipt: string; block: string }
  | {
      kind: 'resolved'
      orderId: string
      orderState: 'LAUNCH-APPROVED'
      child: { pid: number | null; alive: boolean | null }
      resolution: ReturnType<typeof recordDispatchResolution>
      block: ReturnType<typeof releaseDispatchBlock>
    }

/**
 * Settle one `LAUNCH-APPROVED` order under the global lock.
 *
 * A clean approval is refused before a spawn, exactly as restart recovery does. One that
 * recovery preserves -- because a child or receipt beside it says it may have spawned --
 * has no other operator path, so it can be explicitly resolved after the same liveness
 * checks `dispatch resolve` applies to an uncertain order. Contradictory ownership or a
 * damaged record without spawn evidence is still refused: that is a record to repair,
 * not a child to accept away.
 */
export async function resolveApprovedDispatch(
  options: ResolveApprovedDispatchOptions,
): Promise<ResolveApprovedDispatchResult> {
  const { store, orderId } = options
  return withDispatchGlobalLock(store, async () => {
    const read = readOrder(store, orderId)
    if (read.state !== 'present') {
      throw usage(
        read.state === 'absent'
          ? `No dispatch order ${orderId}`
          : `The dispatch order ${orderId} cannot be trusted: ${read.reason}`,
        'Check the order id; a damaged order needs `dispatch resolve --accept-uncertainty`.',
      )
    }
    if (read.order.state !== 'LAUNCH-APPROVED') {
      throw usage(`Order ${orderId} is ${read.order.state}, not an approved order`, 'Read the order again.')
    }

    const refusal = refuseApprovedOrder({
      store,
      orderId,
      detail: 'operator-refused-before-spawn',
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    if (refusal.outcome === 'refused') {
      return { kind: 'refused', orderId, orderState: 'REFUSED', receipt: refusal.receipt, block: refusal.block }
    }
    if (refusal.outcome === 'already-resolved') {
      throw usage(
        `Order ${orderId} changed before it was refused: ${refusal.reason}`,
        'Read the order again; it is no longer an approved order.',
      )
    }

    // Preserved. Only an approval with spawn evidence has an explicit resolution path:
    // an ownership contradiction or a damaged receipt with no child is not evidence of a
    // child, and accepting it away would release a block on the wrong order's behalf.
    //
    // Ownership is validated here again, independently of why the refusal preserved the
    // order: a child or receipt beside it short-circuits `refuseApprovedOrder` before it
    // checks the block inventory, and that evidence does not establish ownership.
    const ownership = dispatchOwnershipConflict({ store, orderId, claimIdentity: read.order.claimIdentity })
    if (ownership !== null) {
      throw usage(
        `The dispatch records for ${orderId} contradict each other: ${ownership.reason}`,
        'Inspect the order store; a resolution is not recorded while block ownership is ambiguous.',
      )
    }
    const child = readDispatchChild(store, orderId)
    if (child.state === 'unknown') {
      throw usage(
        `The child record for ${orderId} cannot be trusted: ${child.reason}`,
        'Inspect the order directory before resolving.',
      )
    }
    const receipt = readDispatchReceipt(store, orderId)
    if (child.state === 'absent' && receipt.state === 'absent') {
      throw usage(
        `The approved order ${orderId} could not be refused: ${refusal.reason}`,
        'Contradictory ownership or a damaged record must be repaired or discarded first; only an approval that may have spawned can be resolved explicitly.',
      )
    }

    const pid = child.state === 'present' ? child.child.pid : null
    const alive = probeChildLiveness(pid)
    if (alive === true) {
      throw usage(
        `The recorded child (pid ${pid}) is still running`,
        'Stop it first, or wait for it to exit; a resolution is for an order that may no longer be running.',
      )
    }
    if (alive === null && options.acceptUncertainty !== true) {
      throw usage(
        pid === null
          ? 'No child PID was recorded, so liveness is unknown'
          : `The liveness of the recorded child (pid ${pid}) is unknown`,
        'Inspect the claim worktree; if you are sure, rerun with --accept-uncertainty to record that.',
      )
    }
    const resolution = recordDispatchResolution({
      store,
      orderId,
      child: { pid, alive },
      ...(options.note === undefined ? {} : { note: options.note }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    const block = releaseDispatchBlock({
      store,
      claimIdentity: read.order.claimIdentity,
      orderId,
      ...(options.onBlockValidated === undefined ? {} : { onValidated: options.onBlockValidated }),
    })
    return { kind: 'resolved', orderId, orderState: 'LAUNCH-APPROVED', child: { pid, alive }, resolution, block }
  })
}

export interface RecoverDamagedDispatchOptions {
  store: DispatchStore
  orderId: string
  note?: string
  now?: Date
}

/**
 * Record an explicit operator resolution for an order whose record cannot be read.
 *
 * Without this, one damaged order is a permanent global hold: nothing can prove which
 * claim it names, so every repository is refused. The resolution is the auditable
 * statement that it was inspected; it is never silently ignored, and it also releases
 * every readable block that names the order.
 */
export async function recoverDamagedDispatch(options: RecoverDamagedDispatchOptions): Promise<{
  orderId: string
  child: { pid: number | null; alive: boolean | null }
  resolution: ReturnType<typeof recordDispatchResolution>
  released: string[]
}> {
  const { store, orderId } = options
  return withDispatchGlobalLock(store, async () => {
    const read = readOrder(store, orderId)
    if (read.state === 'absent') {
      throw usage(`No dispatch order ${orderId}`, 'Check the order id.')
    }
    if (read.state === 'present') {
      throw usage(
        `Order ${orderId} is readable (${read.order.state}), not a damaged record`,
        'Read the order again; use `dispatch resolve` for a readable order.',
      )
    }
    // child.json is an independent record: an unreadable order says nothing about its
    // child. A recorded live child is refused unconditionally -- accepting uncertainty
    // is an operator's statement about an unprovable liveness, not about a positive one.
    const childRead = readDispatchChild(store, orderId)
    const pid = childRead.state === 'present' ? childRead.child.pid : null
    const alive = probeChildLiveness(pid)
    if (alive === true) {
      throw usage(
        `The recorded child (pid ${pid}) is still running`,
        'Stop it first, or wait for it to exit; a damaged order is not resolved while its child is alive.',
      )
    }
    const child = { pid, alive }
    const existing = readDispatchResolution(store, orderId)
    if (existing.state === 'unknown') {
      throw usage(
        `The resolution for ${orderId} cannot be trusted: ${existing.reason}`,
        'Inspect the order store before recovering it.',
      )
    }
    const resolution =
      existing.state === 'present'
        ? existing.resolution
        : recordDispatchResolution({
            store,
            orderId,
            child,
            ...(options.note === undefined ? {} : { note: options.note }),
            ...(options.now === undefined ? {} : { now: options.now }),
          })
    const released: string[] = []
    let entries: string[]
    try {
      entries = readdirSync(store.locks)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      entries = []
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith('.block')) continue
      const claimIdentity = entry.slice(0, -'.block'.length)
      // The same claim-identity shape the store's own block path enforces; a stray file
      // name is not a block this order can own.
      if (!/^[0-9a-f]{64}$/.test(claimIdentity)) continue
      const block = readDispatchBlock(store, claimIdentity)
      if (block.state !== 'present' || block.block.orderId !== orderId) continue
      if (releaseDispatchBlock({ store, claimIdentity, orderId }) === 'released') released.push(claimIdentity)
    }
    return { orderId, child, resolution, released }
  })
}

export const dispatchCommand: Command = {
  name: 'dispatch',
  summary: 'Inspect and resolve uncertain Office dispatch orders.',
  usage:
    'anvil dispatch resolve <order-id> [--note <text>] [--accept-uncertainty] [--json]\n  anvil dispatch reconcile [--discard-block <recovery-token> [--accept-uncertainty]] [--json]',
  details: [
    'resolve    Record the operator resolution for a DISPATCHED-UNCERTAIN or UNKNOWN',
    '           order and release its claim block. The order keeps its state: a',
    '           resolution is never reported as success. Block ownership is validated',
    '           before anything is recorded or released: a block that contradicts the',
    '           order preserves it for inspection. A clean LAUNCH-APPROVED order',
    '           (no contradictory child record, receipt or block ownership) is refused',
    '           as provably pre-spawn and its block released. An approval preserved with',
    '           spawn evidence is resolved explicitly after the same liveness checks;',
    '           a damaged order needs --accept-uncertainty after inspection.',
    '           A child that is alive is always refused: --accept-uncertainty cannot',
    '           override a positive liveness check. For a readable child record it',
    '           only records that the operator inspected an unknown liveness (no PID',
    '           or a malformed probe). An unreadable child record is refused',
    '           unconditionally; only damaged-order recovery (an unreadable order)',
    '           accepts it.',
    'reconcile  Release blocks that provably hold nothing and refuse clean approved',
    '           orders that crashed before their block: a terminal outcome with no',
    '           possible child, or a launch approval with no contradictory evidence.',
    '           Blocks behind an uncertain order, or with no readable order, are',
    '           preserved and listed with a recovery token; an approval contradicted by',
    '           a child record, receipt or block ownership is preserved as an order.',
    '           A readable uncertain order is resolved only through',
    '           `dispatch resolve`, never discarded here.',
    '           --discard-block removes one preserved block by the exact recovery token',
    '           printed for it, after the operator has inspected why it is preserved.',
    '           It never probes child liveness, whether the block itself is unreadable',
    '           or the order it names is missing or unreadable: verify the child is no',
    '           longer running before discarding.',
    '           An unreadable block whose order is readable is recovered here with',
    '           --discard-block <token> --accept-uncertainty; an unreadable order is',
    '           recovered with `dispatch resolve <order-id> --accept-uncertainty`.',
    '           The discard is recorded in the order store.',
    '',
    'Orders live in the user-level order store (ANVIL_ORDER_HOME or ~/.anvil/orders),',
    'written by `anvil dashboard --office --dispatch`.',
  ].join('\n'),
  flags: {
    json: { type: 'boolean', short: 'j' },
    help: { type: 'boolean', short: 'h' },
    note: { type: 'string' },
    'accept-uncertainty': { type: 'boolean' },
    'discard-block': { type: 'string' },
  },
  async run(ctx, rawArgs) {
    const args = parseCliArgs(rawArgs, dispatchCommand.flags)
    const sub = args.positionals[0]
    if (sub !== 'resolve' && sub !== 'reconcile') {
      throw usage(
        `Unknown dispatch subcommand: ${sub ?? '(none)'}`,
        `Expected one of: ${DISPATCH_SUBCOMMANDS.join(', ')}`,
      )
    }

    const base = orderStoreDir()
    if (!existsSync(base)) {
      throw usage(`No dispatch order store at ${base}`, 'Orders are created by `anvil dashboard --office --dispatch`.')
    }
    const store = prepareDispatchStore(ctx.repoRoot ?? ctx.cwd)

    if (sub === 'reconcile') {
      const discard = typeof args.values['discard-block'] === 'string' ? args.values['discard-block'] : undefined
      const report = await reconcileDispatchStore({
        store,
        ...(discard === undefined ? {} : { discard: [discard] }),
        ...(args.values['accept-uncertainty'] === true ? { acceptUncertainty: true } : {}),
      })
      ctx.out(report, () => {
        const line = (
          label: string,
          entry: { claimIdentity: string; orderId: string | null; reason: string; recoveryToken?: string },
        ): string =>
          `  ${label.padEnd(9)} ${entry.claimIdentity}${entry.orderId === null ? '' : ` (order ${entry.orderId})`}: ${entry.reason}${entry.recoveryToken === undefined ? '' : ` [token ${entry.recoveryToken}]`}`
        const kept = report.preserved.length
        const keptOrders = report.preservedOrders.length
        return [
          `Reconciled dispatch: ${report.released.length} blocks released, ${report.discarded.length} discarded, ${report.recovered.length} approved orders recovered, ${kept} blocks preserved, ${keptOrders} orders preserved`,
          ...report.recovered.map((entry) => line('recovered', entry)),
          ...report.released.map((entry) => line('released', entry)),
          ...report.discarded.map((entry) => line('discarded', entry)),
          ...report.preserved.map((entry) => line('preserved', entry)),
          ...report.preservedOrders.map((entry) => line('order', entry)),
          ...(kept === 0 && keptOrders === 0
            ? []
            : [
                'A preserved block may guard a running child. Inspect the block, its order and any child first: a readable uncertain order is resolved with `dispatch resolve`, an unreadable order with `dispatch resolve <order-id> --accept-uncertainty`, and --discard-block takes only the token shown. Token-based discard performs NO child-liveness probe, whether the block is unreadable, its order is unreadable, or the order is missing.',
              ]),
        ].join('\n')
      })
      return
    }

    const orderId = args.positionals[1]
    if (orderId === undefined) {
      throw usage('dispatch resolve needs an order id', 'Pass the order id printed by the Office.')
    }

    const read = readOrder(store, orderId)
    if (read.state === 'absent') {
      throw usage(`No dispatch order ${orderId}`, 'Check the order id; a damaged order is not resolved by guessing.')
    }
    if (read.state === 'unknown') {
      if (args.values['accept-uncertainty'] !== true) {
        throw usage(
          `The dispatch order ${orderId} cannot be trusted: ${read.reason}`,
          'Inspect the order store; if you are sure the record is unrecoverable, rerun with --accept-uncertainty to record an explicit resolution.',
        )
      }
      const note = typeof args.values.note === 'string' ? args.values.note : ''
      const data = await recoverDamagedDispatch({ store, orderId, ...(note === '' ? {} : { note }) })
      ctx.out(data, () =>
        [
          `Recovered damaged order ${orderId}`,
          `  child      ${data.child.pid === null ? 'no PID was recorded' : `pid ${data.child.pid}`} · ${data.child.alive === false ? 'not running' : 'unknown'}`,
          ...(note === '' ? [] : [`  note       ${note}`]),
          `  blocks     ${data.released.length === 0 ? 'none matched' : data.released.join(', ')}`,
        ].join('\n'),
      )
      return
    }
    const order = read.order
    if (order.state === 'LAUNCH-APPROVED') {
      // A clean approval is provably pre-spawn and is refused. One that recovery
      // preserves (child or receipt evidence) can be resolved explicitly after the same
      // liveness checks as an uncertain order. Everything runs under the global lock, so
      // a launch that is just now transitioning is not raced.
      const note = typeof args.values.note === 'string' ? args.values.note : ''
      const data = await resolveApprovedDispatch({
        store,
        orderId,
        ...(note === '' ? {} : { note }),
        ...(args.values['accept-uncertainty'] === true ? { acceptUncertainty: true } : {}),
      })
      if (data.kind === 'refused') {
        ctx.out(data, () =>
          [
            `Refused ${orderId} before any spawn`,
            `  receipt    ${data.receipt}`,
            `  block      ${data.block === 'released' ? 'released' : data.block}`,
          ].join('\n'),
        )
        return
      }
      ctx.out(data, () => {
        const { child, block } = data
        const liveness = child.alive === false ? 'not running' : 'unknown'
        return [
          `Resolved ${orderId} (order stays ${data.orderState})`,
          `  child      ${child.pid === null ? 'no PID was recorded' : `pid ${child.pid}`} · ${liveness}`,
          ...(note === '' ? [] : [`  note       ${note}`]),
          `  block      ${block === 'released' ? 'released' : block}`,
        ].join('\n')
      })
      return
    }
    if (order.state !== 'DISPATCHED-UNCERTAIN' && order.state !== 'UNKNOWN') {
      throw usage(
        `Order ${orderId} is ${order.state}, not an uncertain order`,
        'Only a DISPATCHED-UNCERTAIN or UNKNOWN order needs a resolution.',
      )
    }

    // Everything that can settle the order -- the re-read, the child check and the
    // block removal -- happens under the global lock, so reconciliation or a replacement
    // launch cannot slip between validating the block and unlinking it.
    const note = typeof args.values.note === 'string' ? args.values.note : ''
    const data = await resolveUncertainDispatch({
      store,
      orderId,
      ...(note === '' ? {} : { note }),
      ...(args.values['accept-uncertainty'] === true ? { acceptUncertainty: true } : {}),
    })
    const { child, block } = data
    ctx.out(data, () => {
      // A live child was refused above, so this is "not running" or "unknown".
      const liveness = child.alive === false ? 'not running' : 'unknown'
      return [
        `Resolved ${orderId} (order stays ${data.orderState})`,
        `  child      ${child.pid === null ? 'no PID was recorded' : `pid ${child.pid}`} · ${liveness}`,
        ...(note === '' ? [] : [`  note       ${note}`]),
        `  block      ${block === 'released' ? 'released' : block}`,
      ].join('\n')
    })
  },
}
