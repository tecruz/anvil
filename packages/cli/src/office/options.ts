/**
 * Office-only flag parsing for `anvil dashboard --office`.
 *
 * The dashboard command owns the public surface; this module keeps the Office-specific
 * validation in one place so the command adapter and its tests agree on what a valid slot
 * assignment is. Slot ids are operator-chosen labels (ADR-0034), so any id matching the
 * shared grammar is accepted here; whether it is added or overridden is decided when the
 * flags are merged with `office.json`. Slot roots are absolute paths on the host. A leading
 * `~` is deliberately not expanded: the value reaches the CLI as one argv token, so treating
 * it as a home directory would make the command depend on the invoking shell.
 */

import { isAbsolute } from 'node:path'
import { AnvilError, ErrorCode, type ParsedArgs } from '@anvil/core'
import { OFFICE_SLOT_ID } from './config.ts'

/** One `--office-slot <id>=<root>` assignment. */
export interface OfficeSlotFlag {
  id: string
  root: string
}

export interface OfficeOptions {
  /** Roots supplied by repeatable `--office-slot <slot>=<root>` flags, in argv order. */
  slots: OfficeSlotFlag[]
  /** The flag value when `--theme` was given; null means "use office.json". */
  themeId: string | null
  /** The session-only dispatch opt-in. Off unless `--dispatch` was passed. */
  dispatch: boolean
}

function usage(message: string, hint: string): AnvilError {
  return new AnvilError(ErrorCode.Usage, message, { hint })
}

/** The raw repeatable values, narrowed without splitting them on commas. */
function slotAssignments(value: ParsedArgs['values'][string]): string[] {
  if (value === undefined) return []
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string')
  return typeof value === 'string' ? [value] : []
}

/**
 * Parse and validate Office flags.
 *
 * Splitting happens at the first `=`, so a root may itself contain `=`. Every slot is one
 * argv token; the root is never shell-expanded or resolved against the invocation cwd.
 */
export function parseOfficeOptions(args: ParsedArgs): OfficeOptions {
  if (args.positionals.length > 0) {
    throw usage(
      `Unexpected argument: ${args.positionals[0] as string}`,
      '`anvil dashboard --office` takes flags only; configure a root with --office-slot <slot>=<root>.',
    )
  }

  const slots: OfficeSlotFlag[] = []
  const seen = new Set<string>()
  for (const assignment of slotAssignments(args.values['office-slot'])) {
    const separator = assignment.indexOf('=')
    if (separator <= 0) {
      throw usage(
        `Invalid --office-slot: ${assignment}`,
        'Expected --office-slot <slot>=<absolute-root>, splitting at the first "=".',
      )
    }
    const slot = assignment.slice(0, separator)
    const root = assignment.slice(separator + 1)
    if (!OFFICE_SLOT_ID.test(slot)) {
      throw usage(
        `Invalid Office slot id: ${slot}`,
        'A slot id is 1-32 letters, digits, "_" or "-", starting with a letter or digit.',
      )
    }
    if (root === '') {
      throw usage(`Invalid --office-slot for ${slot}: the root is empty`, 'Pass an absolute path.')
    }
    if (seen.has(slot)) {
      throw usage(`Office slot repeated: ${slot}`, `Give --office-slot ${slot}=<root> at most once.`)
    }
    if (!isAbsolute(root)) {
      throw usage(
        `Invalid --office-slot for ${slot}: the root must be an absolute path: ${root}`,
        'Pass an absolute path. --office-slot does not expand ~ or resolve a relative path.',
      )
    }
    seen.add(slot)
    slots.push({ id: slot, root })
  }

  const theme = args.values.theme
  return { slots, themeId: typeof theme === 'string' ? theme : null, dispatch: args.values.dispatch === true }
}
