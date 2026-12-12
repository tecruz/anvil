import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { configCommand } from '../src/commands/config.ts'
import { CREW_SUBCOMMANDS, crewCommand } from '../src/commands/crew.ts'
import { PLAYBOOK_SUBCOMMANDS, playbookCommand } from '../src/commands/playbook.ts'
import { CONFIG_SUBCOMMANDS, PLANNED_COMMANDS } from '../src/commands/types.ts'
import { ISSUE_SUBCOMMANDS, issueCommand } from '../src/commands/work.ts'
import { COMMANDS } from '../src/main.ts'

/**
 * The help text is generated from the same registry the parser uses, but that only keeps
 * the flag *table* honest. The prose around it drifts: `issue sync` shipped while the usage
 * line still listed seven subcommands, and `init --allow-warnings` was accepted and
 * explained nowhere. Both were found by reading the output, which is not a gate.
 *
 * These tests compare the declared surface with the prose that describes it, so the next
 * flag or subcommand added without a sentence fails here instead of in a user's terminal.
 */

describe('command help documents the shipped surface', () => {
  test('every declared flag is named in its usage or details', () => {
    for (const command of COMMANDS) {
      const text = `${command.usage}\n${command.details ?? ''}`
      for (const flag of Object.keys(command.flags)) {
        // --json and --help are global and documented once in the root help.
        if (flag === 'json' || flag === 'help') continue
        // A word-boundary check, not a substring one: --foo must not be "documented"
        // merely because --foobar appears somewhere.
        const named = new RegExp(`(^|[\\s\`(\\[])--${flag}(?![\\w-])`).test(text)
        assert.ok(named, `anvil ${command.name} accepts --${flag} but neither its usage nor its details name it`)
      }
    }
  })

  test('every subcommand is named in its group help', () => {
    const groups: Array<[string, { usage: string; details?: string }, readonly string[]]> = [
      ['issue', issueCommand, ISSUE_SUBCOMMANDS],
      ['crew', crewCommand, CREW_SUBCOMMANDS],
      ['config', configCommand, CONFIG_SUBCOMMANDS],
      ['playbook', playbookCommand, PLAYBOOK_SUBCOMMANDS],
    ]
    for (const [name, command, subcommands] of groups) {
      const text = `${command.usage}\n${command.details ?? ''}`
      for (const sub of subcommands) {
        assert.match(text, new RegExp(`\\b${sub}\\b`), `anvil ${name} ${sub} is dispatched but not documented`)
      }
    }
  })

  test('command names are unique and each usage line starts with its own name', () => {
    const names = new Set<string>()
    for (const command of COMMANDS) {
      assert.ok(!names.has(command.name), `duplicate command name: ${command.name}`)
      names.add(command.name)
      assert.ok(
        command.usage.startsWith(`anvil ${command.name}`),
        `anvil ${command.name} usage does not start with its own name: ${command.usage}`,
      )
    }
  })

  test('no planned command is a shipped command', () => {
    const shipped = new Set(COMMANDS.map((command) => command.name))
    for (const planned of PLANNED_COMMANDS) {
      const name = planned.usage.split(/\s+/)[1] ?? ''
      assert.ok(!shipped.has(name), `${planned.usage} is listed as planned but ships today`)
    }
  })
})
