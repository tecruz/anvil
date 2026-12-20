/**
 * `anvil dispatch` -- inspect and resolve Office dispatch orders.
 *
 * The Office creates and approves orders; this command is the operator's separate,
 * terminal-only step for an order whose child may have run and whose outcome could not be
 * established (ADR-0030, ADR-0033). It appends a resolution record and releases the
 * claim's durable block. It never rewrites the order into success.
 */

import { existsSync } from 'node:fs'
import { AnvilError, ErrorCode, parseCliArgs } from '@anvil/core'
import { readDispatchChild } from '../office/dispatch-launch.ts'
import {
  type DispatchStore,
  finalizeDispatchReceipt,
  orderStoreDir,
  prepareDispatchStore,
  readDispatchReceipt,
  readOrder,
  reconcileDispatchStore,
  recordDispatchResolution,
  releaseDispatchBlock,
  transitionOrder,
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

export const dispatchCommand: Command = {
  name: 'dispatch',
  summary: 'Inspect and resolve uncertain Office dispatch orders.',
  usage:
    'anvil dispatch resolve <order-id> [--note <text>] [--accept-uncertainty] [--json]\n  anvil dispatch reconcile [--discard-block <recovery-token> [--accept-uncertainty]] [--json]',
  details: [
    'resolve    Record the operator resolution for a DISPATCHED-UNCERTAIN or UNKNOWN',
    '           order and release its claim block. The order keeps its state: a',
    '           resolution is never reported as success. A LAUNCH-APPROVED order is',
    '           refused (it provably never spawned) and its block released.',
    '           A child that is alive, or whose liveness is unknown, is refused unless',
    '           --accept-uncertainty records that the operator inspected the worktree anyway.',
    'reconcile  Release blocks that provably hold nothing: a terminal outcome with no',
    '           possible child, or a launch approval that never spawned. Blocks behind an',
    '           uncertain order, or with no readable order, are preserved and listed with',
    '           a recovery token. A readable uncertain order is resolved only through',
    '           `dispatch resolve`, never discarded here.',
    '           --discard-block removes one preserved block by the exact recovery token',
    '           printed for it, after the operator has inspected why it is preserved.',
    '           A block or order whose contents cannot be read also needs',
    '           --accept-uncertainty; the discard is recorded in the order store.',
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
        return [
          `Reconciled dispatch blocks: ${report.released.length} released, ${report.discarded.length} discarded, ${kept} preserved`,
          ...report.released.map((entry) => line('released', entry)),
          ...report.discarded.map((entry) => line('discarded', entry)),
          ...report.preserved.map((entry) => line('preserved', entry)),
          ...(kept === 0
            ? []
            : [
                'A preserved block may guard a running child. Inspect it first; a readable uncertain order is resolved with `dispatch resolve`, and --discard-block takes only the token shown for a damaged or orphaned record.',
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
    if (read.state !== 'present') {
      throw usage(
        read.state === 'absent'
          ? `No dispatch order ${orderId}`
          : `The dispatch order ${orderId} cannot be trusted: ${read.reason}`,
        'Check the order id; a damaged order is not resolved by guessing.',
      )
    }
    const order = read.order
    if (order.state === 'LAUNCH-APPROVED') {
      // Provably pre-spawn: the launch writes DISPATCHED-UNCERTAIN before the child
      // starts, so an order still approved has no child to wait for. Under the global
      // lock, so a launch that is just now transitioning is not raced.
      const data = await withDispatchGlobalLock(store, async () => {
        const latest = readOrder(store, orderId)
        if (latest.state !== 'present' || latest.order.state !== 'LAUNCH-APPROVED') {
          throw usage(
            `Order ${orderId} changed before it was refused`,
            'Read the order again; it is no longer an approved order.',
          )
        }
        const receipt = readDispatchReceipt(store, orderId)
        if (receipt.state === 'unknown') {
          throw usage(
            `The receipt for ${orderId} cannot be trusted: ${receipt.reason}`,
            'Inspect the order directory before resolving.',
          )
        }
        if (receipt.state === 'present' && receipt.outcome === null) {
          finalizeDispatchReceipt({
            store,
            orderId,
            outcome: 'REFUSED',
            detail: 'operator-refused-before-spawn',
          })
        }
        transitionOrder({
          store,
          orderId,
          to: 'REFUSED',
          detail: 'operator-refused-before-spawn',
        })
        const block = releaseDispatchBlock({ store, claimIdentity: order.claimIdentity, orderId })
        return { orderId, orderState: 'REFUSED', block }
      })
      ctx.out(data, () =>
        [
          `Refused ${orderId} before any spawn`,
          `  block      ${data.block === 'released' ? 'released' : data.block}`,
        ].join('\n'),
      )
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
