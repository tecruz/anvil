/**
 * opencode plugin (OpenCode 2.x, minimum 2.3.0, smoke-tested on 2.3.0; `@opencode/plugin`).
 *
 * Thin by design: all the logic lives in the CLI, so the same behaviour is available in
 * Claude Code, Cursor or a raw shell. This only registers tools and keeps ticket context
 * alive.
 *
 * The one thing it does that is not thin is the compaction hook. Ticket context dying at
 * compaction is the single worst failure mode of a worktree crew: the agent quietly
 * forgets the acceptance criteria and keeps going, confidently. Ten lines here prevent
 * that, which is why it landed in M3 rather than M6.
 *
 * The root is `ctx.location.directory`: the directory OpenCode is running in, which for a
 * crew launch is the claim's worktree. Never the canonical checkout -- the ticket, the
 * rules overlay and the recorded session all belong to the worktree.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runProcess } from '@anvil/core'
import { Plugin } from '@opencode/plugin'

/** Where a claim writes the ticket context inside its worktree. */
const CONTEXT_FILE = join('.anvil', 'ticket.md')
const OVERLAY_FILE = join('.anvil', 'AGENTS.md')
/**
 * Where the plugin records which session is running in this worktree.
 *
 * `anvil crew status --cost` reads it to ask the host's usage ledger what that session
 * cost. The plugin writes it because the session id belongs to a conversation and the
 * conversation belongs to a directory: this is the only place both are known.
 */
const SESSION_FILE = join('.anvil', 'session.json')

/** The environment anvil itself reads, forwarded to the agent's shell only when set. */
const FORWARDED_ENV = ['ANVIL_TICKETS_DIR', 'ANVIL_PLAYBOOKS', 'ANVIL_CONFIG_HOME', 'NO_COLOR'] as const

const LAYERS = ['orientability', 'operability', 'context', 'governance'] as const
const TIERS = ['derived', 'official', 'community'] as const

function readIfPresent(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8')
    return text.trim() === '' ? null : text
  } catch {
    return null
  }
}

function stringField(input: unknown, name: string): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = (input as Record<string, unknown>)[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function numberField(input: unknown, name: string): number | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = (input as Record<string, unknown>)[name]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export default Plugin.define({
  id: 'anvil',
  async setup(ctx) {
    const root = ctx.location.directory

    /**
     * Run the CLI and return its stdout, or the reason it failed.
     *
     * argv plus `--json`, never a shell string: `runProcess` resolves Windows `.cmd` shims
     * itself and refuses an argument cmd would interpret. The tool call's signal is passed
     * through, so a cancelled call stops the child instead of orphaning it.
     */
    const runAnvil = async (
      command: string,
      args: string[],
      signal: AbortSignal,
    ): Promise<{ ok: true; output: string } | { ok: false; output: string } | { cancelled: true }> => {
      try {
        const result = await runProcess('anvil', [command, ...args, '--json'], { cwd: root, signal })
        if (result.exitCode === 0) return { ok: true, output: result.stdout }
        const detail = result.stderr.trim() === '' ? result.stdout : result.stderr
        return { ok: false, output: detail.trim() === '' ? `exit code ${result.exitCode}` : detail }
      } catch (err) {
        // Only an abort is a cancellation. A missing binary or a crash keeps its message.
        if (err instanceof Error && err.name === 'AbortError') return { cancelled: true }
        return { ok: false, output: err instanceof Error ? err.message : String(err) }
      }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'anvil_doctor',
        description:
          'Audit the current repository for AI-readiness: whether an agent can understand it, verify its work, ' +
          'know the technology, and is allowed to act. Returns a score, per-layer breakdown, and every finding ' +
          'with file:line evidence and a concrete fix. Read-only.',
        input: {
          type: 'object',
          properties: {
            layer: {
              type: 'string',
              enum: [...LAYERS],
              description: 'Restrict to one layer: orientability, operability, context or governance',
            },
          },
          required: [],
          additionalProperties: false,
        },
        async execute(input, context) {
          const layer = stringField(input, 'layer')
          const result = await runAnvil('doctor', layer === undefined ? [] : ['--layer', layer], context.signal)
          if ('cancelled' in result) return { content: 'anvil doctor was cancelled.' }
          return { content: result.ok ? result.output : `anvil doctor failed: ${result.output}` }
        },
      })

      editor.add({
        name: 'anvil_plan',
        description:
          "Ranked fixes for the current repository, in three tiers: derived (from this repo's own facts), " +
          "official (the technology's own documentation and skills) and community. Entries that " +
          '`anvil playbook discover` fetched are merged in as live, ranked below the curated ones and ' +
          'marked with their provenance. Guidance this repository already follows is left out. Read-only.',
        input: {
          type: 'object',
          properties: {
            tier: {
              type: 'string',
              enum: [...TIERS],
              description: 'Only this tier: derived, official or community',
            },
            limit: { type: 'number', description: 'Maximum suggestions to return' },
          },
          required: [],
          additionalProperties: false,
        },
        async execute(input, context) {
          const tier = stringField(input, 'tier')
          const limit = numberField(input, 'limit')
          const args: string[] = []
          if (tier !== undefined) args.push('--tier', tier)
          if (limit !== undefined) args.push('--limit', String(limit))
          const result = await runAnvil('plan', args, context.signal)
          if ('cancelled' in result) return { content: 'anvil plan was cancelled.' }
          return { content: result.ok ? result.output : `anvil plan failed: ${result.output}` }
        },
      })

      editor.add({
        name: 'anvil_ticket',
        description:
          "Read the ticket this worktree was claimed for, including acceptance criteria and the repository's " +
          'verify commands. Use this when you need to re-check what you were asked to do, especially after a ' +
          'context compaction.',
        input: { type: 'object', properties: {}, required: [], additionalProperties: false },
        async execute() {
          const context = readIfPresent(join(root, CONTEXT_FILE))
          if (context === null) {
            return {
              content:
                'No ticket context in this worktree. This directory is not an anvil claim, or `anvil issue pull` has not been run.',
            }
          }
          return { content: context }
        },
      })

      editor.add({
        name: 'anvil_status',
        description:
          'List every active anvil claim: branch, worktree, uncommitted changes and unpushed commits. Read-only.',
        input: { type: 'object', properties: {}, required: [], additionalProperties: false },
        async execute(_input, context) {
          const result = await runAnvil('status', [], context.signal)
          if ('cancelled' in result) return { content: 'anvil status was cancelled.' }
          return { content: result.ok ? result.output : `anvil status failed: ${result.output}` }
        },
      })
    })

    /**
     * Record which session is running in this worktree.
     *
     * The session id is the only thing that ties a conversation to a claim, and it is
     * opencode that chooses it: anvil launches the agent and never sees the id. The
     * plugin runs inside the session, so it is the one place both are known.
     *
     * Written once per session, and never overwritten for the same id: a second message in
     * the same session has the same id, and a different id in the same worktree is a
     * different session, which is exactly what the cost report should be about.
     */
    await ctx.session.hook('prompt', (event) => {
      const sessionID = typeof event.sessionID === 'string' ? event.sessionID : ''
      if (sessionID.trim() === '') return
      const path = join(root, SESSION_FILE)
      const existing = readIfPresent(path)
      if (existing !== null) {
        try {
          const parsed: unknown = JSON.parse(existing)
          if (typeof parsed === 'object' && parsed !== null) {
            const sessionId = (parsed as { sessionId?: unknown }).sessionId
            if (sessionId === sessionID) return
          }
        } catch {
          // Unreadable: overwritten below.
        }
      }
      try {
        mkdirSync(join(root, '.anvil'), { recursive: true })
        writeFileSync(
          path,
          `${JSON.stringify({ sessionId: sessionID, recordedAt: new Date().toISOString() }, null, 2)}\n`,
          'utf8',
        )
      } catch {
        // A plugin that cannot write a note is still a working plugin.
      }
    })

    /**
     * Keep ticket context alive across compaction.
     *
     * opencode compacts the conversation when it grows, summarizing what came before. A
     * worktree agent's ticket, acceptance criteria and verify commands live in that
     * conversation, so after a compaction they can be summarized away -- and the agent
     * then finishes work that no longer matches what was asked.
     *
     * The bundle is re-read from disk on every compaction rather than cached, so a
     * comment added mid-task survives too.
     */
    await ctx.session.hook('compaction', (event) => {
      const context = readIfPresent(join(root, CONTEXT_FILE))
      if (context === null) return
      const overlay = readIfPresent(join(root, OVERLAY_FILE))

      event.system.push({
        type: 'text',
        text: [
          '## Task context (do not lose this during compaction)',
          '',
          'This session is working in an anvil worktree with a specific ticket. The following is read',
          'from disk on every compaction and is authoritative over anything summarized above.',
          '',
          context,
        ].join('\n'),
      })

      if (overlay !== null) {
        event.system.push({ type: 'text', text: ['## Worktree rules', '', overlay].join('\n') })
      }
    })

    /**
     * Make anvil's own configuration visible to the CLI.
     *
     * Only forwarded when already present in the process environment, so this never
     * invents or stores a secret. The shell event carries the environment the agent gets;
     * the values come from `process.env` directly.
     */
    await ctx.shell.hook('create.before', (event) => {
      for (const name of FORWARDED_ENV) {
        const value = process.env[name]
        if (value !== undefined) event.env[name] = value
      }
    })
  },
})
