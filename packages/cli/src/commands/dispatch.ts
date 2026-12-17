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
  orderStoreDir,
  prepareDispatchStore,
  readOrder,
  recordDispatchResolution,
  releaseDispatchBlock,
} from '../office/dispatch-store.ts'
import type { Command } from './types.ts'

const DISPATCH_SUBCOMMANDS = ['resolve'] as const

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

export const dispatchCommand: Command = {
  name: 'dispatch',
  summary: 'Inspect and resolve uncertain Office dispatch orders.',
  usage: 'anvil dispatch resolve <order-id> [--note <text>] [--accept-uncertainty] [--json]',
  details: [
    'resolve  Record the operator resolution for a DISPATCHED-UNCERTAIN or UNKNOWN order',
    '         and release its claim block. The order keeps its state: a resolution is',
    '         never reported as success.',
    '         A child that is alive, or whose liveness is unknown, is refused unless',
    '         --accept-uncertainty records that the operator inspected the worktree anyway.',
    '',
    'Orders live in the user-level order store (ANVIL_ORDER_HOME or ~/.anvil/orders),',
    'written by `anvil dashboard --office --dispatch`.',
  ].join('\n'),
  flags: {
    json: { type: 'boolean', short: 'j' },
    help: { type: 'boolean', short: 'h' },
    note: { type: 'string' },
    'accept-uncertainty': { type: 'boolean' },
  },
  async run(ctx, rawArgs) {
    const args = parseCliArgs(rawArgs, dispatchCommand.flags)
    const sub = args.positionals[0]
    if (sub !== 'resolve') {
      throw usage(
        `Unknown dispatch subcommand: ${sub ?? '(none)'}`,
        `Expected one of: ${DISPATCH_SUBCOMMANDS.join(', ')}`,
      )
    }
    const orderId = args.positionals[1]
    if (orderId === undefined) {
      throw usage('dispatch resolve needs an order id', 'Pass the order id printed by the Office.')
    }

    const base = orderStoreDir()
    if (!existsSync(base)) {
      throw usage(`No dispatch order store at ${base}`, 'Orders are created by `anvil dashboard --office --dispatch`.')
    }
    const store = prepareDispatchStore(ctx.repoRoot ?? ctx.cwd)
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
    if (alive === null && args.values['accept-uncertainty'] !== true) {
      throw usage(
        pid === null
          ? 'No child PID was recorded, so liveness is unknown'
          : `The liveness of the recorded child (pid ${pid}) is unknown`,
        'Inspect the claim worktree; if you are sure, rerun with --accept-uncertainty to record that.',
      )
    }

    const note = typeof args.values.note === 'string' ? args.values.note : ''
    const resolution = recordDispatchResolution({ store, orderId, child: { pid, alive }, note })
    const block = releaseDispatchBlock({ store, claimIdentity: order.claimIdentity, orderId })
    const data = {
      orderId,
      orderState: order.state,
      child: { pid, alive },
      resolution,
      block,
    }
    ctx.out(data, () => {
      // A live child was refused above, so this is "not running" or "unknown".
      const liveness = alive === false ? 'not running' : 'unknown'
      return [
        `Resolved ${orderId} (order stays ${order.state})`,
        `  child      ${pid === null ? 'no PID was recorded' : `pid ${pid}`} · ${liveness}`,
        ...(note === '' ? [] : [`  note       ${note}`]),
        `  block      ${block === 'released' ? 'released' : block}`,
      ].join('\n')
    })
  },
}
