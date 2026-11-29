/**
 * The OpenCode v2 plugin, exercised against a fake host and a fake `anvil`.
 *
 * The plugin is deliberately thin, so these tests are about the wiring rather than about
 * anvil's behaviour: which tools are registered, what argv reaches the CLI and from which
 * directory, that results are structured rather than bare strings, that a cancelled call
 * stops the child, that the session note is written once per id, that compaction re-reads
 * the ticket, and that the shell environment is an allowlist rather than a copy.
 *
 * A real `anvil` on `PATH` is replaced with a recording stub, so nothing here needs a
 * repository, a network or a model call.
 */

import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, beforeEach, describe, test } from 'node:test'
import type { Plugin } from '@opencode/plugin'
import plugin from '../src/index.ts'

const temps: string[] = []
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

type Context = Parameters<Plugin.Plugin['setup']>[0]

interface ToolInfo {
  name: string
  description: string
  input: {
    type?: string
    properties?: Record<string, { type?: string; enum?: string[]; description?: string }>
    required?: string[]
    additionalProperties?: boolean
  }
  execute: (input: unknown, context: { signal: AbortSignal }) => Promise<{ content?: string }>
}

interface Harness {
  root: string
  tools: Map<string, ToolInfo>
  prompt: (event: { sessionID: string }) => void
  compaction: (event: { system: Array<{ type: 'text'; text: string }> }) => void
  shellEnv: (event: { env: Record<string, string | undefined> }) => void
}

/**
 * Load the plugin against a fake host rooted at `root`.
 *
 * The project and canonical directories are deliberately different from the location: the
 * plugin must use `ctx.location.directory` (the worktree OpenCode runs in), and a host whose
 * three roots all pointed at the same path would let a wrong choice pass.
 */
async function load(root: string): Promise<Harness> {
  const tools = new Map<string, ToolInfo>()
  let prompt: Harness['prompt'] = () => {}
  let compaction: Harness['compaction'] = () => {}
  let shellEnv: Harness['shellEnv'] = () => {}

  const editor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: () => {},
    add: (tool: ToolInfo) => {
      tools.set(tool.name, tool)
    },
    update: () => {},
    remove: (id: string) => {
      tools.delete(id)
    },
  }

  const context = {
    location: {
      directory: root,
      project: { directory: `${root}-project`, canonical: `${root}-canonical` },
    },
    tool: {
      transform: async (callback: (value: typeof editor) => void) => {
        callback(editor)
        return { dispose: async () => {} }
      },
    },
    session: {
      hook: async (name: string, callback: (event: never) => void) => {
        if (name === 'prompt') prompt = callback as unknown as Harness['prompt']
        if (name === 'compaction') compaction = callback as unknown as Harness['compaction']
        return { dispose: async () => {} }
      },
    },
    shell: {
      hook: async (name: string, callback: (event: never) => void) => {
        if (name === 'create.before') shellEnv = callback as unknown as Harness['shellEnv']
        return { dispose: async () => {} }
      },
    },
  } as unknown as Context

  await plugin.setup(context)
  return { root, tools, prompt, compaction, shellEnv }
}

function toolContext(signal: AbortSignal = new AbortController().signal): { signal: AbortSignal } {
  return { signal }
}

/**
 * A recording `anvil` on `PATH`.
 *
 * It writes its argv and cwd to files the test names in the environment, then either
 * succeeds with a fixed payload, fails with a fixed error, or hangs so cancellation can be
 * observed. Wrapped in a shim on Windows so the plugin's own PATHEXT handling is the path
 * under test there, not a POSIX shell.
 */
function stubAnvil(): { dir: string } {
  const dir = temp('anvil-plugin-bin-')
  writeFileSync(
    join(dir, 'anvil.cjs'),
    [
      "const fs = require('node:fs')",
      'fs.writeFileSync(process.env.ANVIL_STUB_ARGV, JSON.stringify(process.argv.slice(2)))',
      'fs.writeFileSync(process.env.ANVIL_STUB_CWD, process.cwd())',
      "const mode = process.env.ANVIL_STUB_MODE ?? 'ok'",
      "if (mode === 'hang') {",
      "  fs.writeFileSync(process.env.ANVIL_STUB_STARTED, 'started')",
      '  setTimeout(() => {',
      "    if (process.env.ANVIL_STUB_FINISHED) fs.writeFileSync(process.env.ANVIL_STUB_FINISHED, 'finished')",
      '    process.exit(0)',
      "  }, Number(process.env.ANVIL_STUB_HANG_MS ?? '3000'))",
      '} else if (mode === "fail") {',
      "  process.stderr.write(process.env.ANVIL_STUB_STDERR ?? 'boom')",
      '  process.exit(Number(process.env.ANVIL_STUB_EXIT ?? "1"))',
      '} else {',
      '  process.stdout.write(process.env.ANVIL_STUB_STDOUT ?? \'{"ok":true}\')',
      '  process.exit(0)',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'anvil.cmd'), '@echo off\r\nnode "%~dp0anvil.cjs" %*\r\n', 'utf8')
  } else {
    const stub = join(dir, 'anvil')
    writeFileSync(stub, '#!/bin/sh\nexec node "$(dirname "$0")/anvil.cjs" "$@"\n', 'utf8')
    chmodSync(stub, 0o755)
  }
  return { dir }
}

/** Point `PATH` at the stub for the duration of one test, and restore it after. */
const originalPath = process.env.PATH
const stub = stubAnvil()
beforeEach(() => {
  process.env.PATH = `${stub.dir}${delimiter}${originalPath ?? ''}`
})
after(() => {
  process.env.PATH = originalPath
  for (const name of [
    'ANVIL_STUB_ARGV',
    'ANVIL_STUB_CWD',
    'ANVIL_STUB_MODE',
    'ANVIL_STUB_STDOUT',
    'ANVIL_STUB_STDERR',
    'ANVIL_STUB_EXIT',
    'ANVIL_STUB_STARTED',
    'ANVIL_STUB_FINISHED',
    'ANVIL_STUB_HANG_MS',
  ]) {
    delete process.env[name]
  }
})

function recordTo(dir: string): void {
  process.env.ANVIL_STUB_ARGV = join(dir, 'argv.json')
  process.env.ANVIL_STUB_CWD = join(dir, 'cwd.txt')
  process.env.ANVIL_STUB_MODE = 'ok'
}

function recorded(dir: string): { argv: string[]; cwd: string } {
  return {
    argv: JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8')) as string[],
    cwd: readFileSync(join(dir, 'cwd.txt'), 'utf8'),
  }
}

describe('the plugin entry point', () => {
  test('declares the stable id the host lists it by', () => {
    assert.equal(plugin.id, 'anvil')
  })
})

describe('tool registration', () => {
  test('registers exactly the four documented tools', async () => {
    const harness = await load(temp('anvil-plugin-root-'))
    assert.deepEqual([...harness.tools.keys()].sort(), ['anvil_doctor', 'anvil_plan', 'anvil_status', 'anvil_ticket'])
    for (const tool of harness.tools.values()) {
      assert.ok(tool.description.length > 20, `${tool.name} needs a description the model can choose on`)
      assert.equal(tool.input.type, 'object', `${tool.name} takes an object`)
      assert.equal(tool.input.additionalProperties, false, `${tool.name} must reject unknown fields`)
      assert.deepEqual(tool.input.required, [], `${tool.name} must have no required fields`)
    }
  })

  test('the optional arguments are the ones the CLI documents', async () => {
    const harness = await load(temp('anvil-plugin-root-'))
    const doctor = harness.tools.get('anvil_doctor')
    const plan = harness.tools.get('anvil_plan')
    assert.deepEqual(doctor?.input.properties?.layer?.enum, ['orientability', 'operability', 'context', 'governance'])
    assert.deepEqual(plan?.input.properties?.tier?.enum, ['derived', 'official', 'community'])
    assert.equal(plan?.input.properties?.limit?.type, 'number')
    assert.deepEqual(harness.tools.get('anvil_ticket')?.input.properties, {})
  })
})

describe('anvil CLI tools', () => {
  test('pass argv and --json, run in the location directory, and return the CLI output', async () => {
    const root = temp('anvil-plugin-root-')
    const recordDir = temp('anvil-plugin-record-')
    recordTo(recordDir)
    process.env.ANVIL_STUB_STDOUT = '{"ok":true,"tool":"doctor"}'
    const harness = await load(root)

    const result = await harness.tools.get('anvil_doctor')?.execute({ layer: 'operability' }, toolContext())
    assert.deepEqual(result, { content: '{"ok":true,"tool":"doctor"}' })

    const observed = recorded(recordDir)
    assert.deepEqual(observed.argv, ['doctor', '--layer', 'operability', '--json'])
    // `realpath`, because macOS maps `/var` to `/private/var`: the child reports the path
    // the OS resolved, and a literal comparison would flake there for a correct plugin.
    assert.equal(
      realpathSync(observed.cwd),
      realpathSync(root),
      'the CLI must run in the directory OpenCode is running in, not the project or canonical checkout',
    )
  })

  test('omits flags that were not supplied, rather than sending empty ones', async () => {
    const root = temp('anvil-plugin-root-')
    const recordDir = temp('anvil-plugin-record-')
    recordTo(recordDir)
    const harness = await load(root)

    await harness.tools.get('anvil_doctor')?.execute({}, toolContext())
    assert.deepEqual(recorded(recordDir).argv, ['doctor', '--json'])

    await harness.tools.get('anvil_plan')?.execute({}, toolContext())
    assert.deepEqual(recorded(recordDir).argv, ['plan', '--json'])

    await harness.tools.get('anvil_status')?.execute({}, toolContext())
    assert.deepEqual(recorded(recordDir).argv, ['status', '--json'])
  })

  test('maps plan tier and limit to the CLI flags in order', async () => {
    const root = temp('anvil-plugin-root-')
    const recordDir = temp('anvil-plugin-record-')
    recordTo(recordDir)
    const harness = await load(root)

    await harness.tools.get('anvil_plan')?.execute({ tier: 'official', limit: 5 }, toolContext())
    assert.deepEqual(recorded(recordDir).argv, ['plan', '--tier', 'official', '--limit', '5', '--json'])
  })

  test('a failing CLI is reported with its own message, not as a thrown error', async () => {
    const root = temp('anvil-plugin-root-')
    const recordDir = temp('anvil-plugin-record-')
    recordTo(recordDir)
    process.env.ANVIL_STUB_MODE = 'fail'
    process.env.ANVIL_STUB_STDERR = 'not a git repository'
    const harness = await load(root)

    const result = await harness.tools.get('anvil_status')?.execute({}, toolContext())
    assert.deepEqual(result, { content: 'anvil status failed: not a git repository' })
  })

  test('a missing `anvil` is a readable result rather than a crash', async () => {
    const root = temp('anvil-plugin-root-')
    const saved = process.env.PATH
    process.env.PATH = temp('anvil-plugin-empty-')
    try {
      const harness = await load(root)
      const result = await harness.tools.get('anvil_doctor')?.execute({}, toolContext())
      assert.match(result?.content ?? '', /anvil doctor failed: .*Command not found/)
    } finally {
      process.env.PATH = saved
    }
  })

  test('arguments reach the child literally, because there is no shell', async () => {
    // `runProcess` is execFile with an argv array; on POSIX nothing re-parses an argument.
    // Windows is covered by the shim-refusal path in @anvil/core, which is the same helper.
    if (process.platform === 'win32') return
    const root = temp('anvil-plugin-root-')
    const recordDir = temp('anvil-plugin-record-')
    recordTo(recordDir)
    const harness = await load(root)

    await harness.tools.get('anvil_doctor')?.execute({ layer: 'context;echo pwned' }, toolContext())
    assert.deepEqual(recorded(recordDir).argv, ['doctor', '--layer', 'context;echo pwned', '--json'])
  })
})

describe('anvil_ticket', () => {
  test('reads the ticket from the location directory', async () => {
    const root = temp('anvil-plugin-root-')
    mkdirSync(join(root, '.anvil'), { recursive: true })
    writeFileSync(join(root, '.anvil', 'ticket.md'), '# Ticket 7\n\nAcceptance: it works.\n', 'utf8')
    const harness = await load(root)

    const result = await harness.tools.get('anvil_ticket')?.execute({}, toolContext())
    assert.match(result?.content ?? '', /Acceptance: it works\./)
  })

  test('says so when the directory is not a claim', async () => {
    const harness = await load(temp('anvil-plugin-root-'))
    const result = await harness.tools.get('anvil_ticket')?.execute({}, toolContext())
    assert.match(result?.content ?? '', /No ticket context in this worktree/)
  })
})

describe('cancellation', () => {
  /** How long the stub hangs before writing its "finished" marker, when a test opts in. */
  const HANG_MS = 1_500

  test('an already-aborted call returns a cancellation and starts nothing', async () => {
    const root = temp('anvil-plugin-root-')
    const recordDir = temp('anvil-plugin-record-')
    recordTo(recordDir)
    process.env.ANVIL_STUB_MODE = 'hang'
    process.env.ANVIL_STUB_STARTED = join(recordDir, 'started')
    process.env.ANVIL_STUB_FINISHED = join(recordDir, 'finished')
    process.env.ANVIL_STUB_HANG_MS = String(HANG_MS)
    const harness = await load(root)
    const controller = new AbortController()
    controller.abort()

    const result = await harness.tools.get('anvil_doctor')?.execute({}, toolContext(controller.signal))
    assert.deepEqual(result, { content: 'anvil doctor was cancelled.' })
    // The stub records argv as its first act, so its absence proves no child was spawned;
    // `runProcess` has to honour the pre-spawn abort rather than letting `execFile` create
    // and then kill a process.
    assert.equal(existsSync(join(recordDir, 'argv.json')), false, 'no child should have been started')
    assert.equal(existsSync(join(recordDir, 'cwd.txt')), false, 'no child should have been started')
    assert.equal(existsSync(join(recordDir, 'started')), false, 'no child should have been started')
  })

  test('aborting a running call stops the child', async () => {
    const root = temp('anvil-plugin-root-')
    const recordDir = temp('anvil-plugin-record-')
    recordTo(recordDir)
    process.env.ANVIL_STUB_MODE = 'hang'
    process.env.ANVIL_STUB_STARTED = join(recordDir, 'started')
    process.env.ANVIL_STUB_FINISHED = join(recordDir, 'finished')
    process.env.ANVIL_STUB_HANG_MS = String(HANG_MS)
    const harness = await load(root)
    const controller = new AbortController()

    const pending = harness.tools.get('anvil_plan')?.execute({}, toolContext(controller.signal))
    // Wait for the stub to be running, then interrupt it.
    const pollStarted = Date.now()
    while (!existsSync(join(recordDir, 'started')) && Date.now() - pollStarted < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(existsSync(join(recordDir, 'started')), 'the stub never started')
    // The stub writes `started` first and only then arms its timer, so the countdown starts
    // when the marker is observed, not when the poll began. Measuring from the earlier
    // moment would shorten the wait by however long startup took and let an orphan pass.
    const observedStart = Date.now()
    controller.abort()

    const result = await pending
    assert.deepEqual(result, { content: 'anvil plan was cancelled.' })
    // Wait until the stub's own timer would have fired (plus scheduling slack). A shorter
    // wait would pass even if the child were orphaned and still running, which is exactly
    // the failure this test exists to catch.
    const waitMs = Math.max(0, HANG_MS + 750 - (Date.now() - observedStart))
    await new Promise((resolve) => setTimeout(resolve, waitMs))
    assert.equal(existsSync(join(recordDir, 'finished')), false, 'the child outlived the cancelled call')
  })
})

describe('the session note', () => {
  test('is written for the first prompt, skipped for the same id, replaced for a new one', async () => {
    const root = temp('anvil-plugin-root-')
    const harness = await load(root)
    const path = join(root, '.anvil', 'session.json')

    harness.prompt({ sessionID: 'ses_one' })
    const first = JSON.parse(readFileSync(path, 'utf8')) as { sessionId: string; recordedAt: string }
    assert.equal(first.sessionId, 'ses_one')
    assert.match(first.recordedAt, /^\d{4}-\d{2}-\d{2}T/)

    // A sentinel timestamp is the only deterministic way to prove the second prompt did
    // not rewrite the file: two writes in the same millisecond would look identical.
    writeFileSync(path, `${JSON.stringify({ sessionId: 'ses_one', recordedAt: 'sentinel' })}\n`, 'utf8')
    harness.prompt({ sessionID: 'ses_one' })
    assert.match(readFileSync(path, 'utf8'), /sentinel/, 'the same session must not be rewritten')

    harness.prompt({ sessionID: 'ses_two' })
    const replaced = JSON.parse(readFileSync(path, 'utf8')) as { sessionId: string; recordedAt: string }
    assert.equal(replaced.sessionId, 'ses_two', 'a new session replaces the note')
    assert.doesNotMatch(replaced.recordedAt, /sentinel/)
  })

  test('an empty session id writes nothing, and a broken note does not stop the plugin', async () => {
    const root = temp('anvil-plugin-root-')
    const harness = await load(root)
    const path = join(root, '.anvil', 'session.json')

    harness.prompt({ sessionID: '   ' })
    assert.equal(existsSync(path), false)

    mkdirSync(join(root, '.anvil'), { recursive: true })
    writeFileSync(path, 'not json', 'utf8')
    harness.prompt({ sessionID: 'ses_recovered' })
    assert.equal((JSON.parse(readFileSync(path, 'utf8')) as { sessionId: string }).sessionId, 'ses_recovered')
  })
})

describe('the compaction hook', () => {
  test('re-reads the ticket every time, so a mid-task comment survives', async () => {
    const root = temp('anvil-plugin-root-')
    mkdirSync(join(root, '.anvil'), { recursive: true })
    const ticket = join(root, '.anvil', 'ticket.md')
    writeFileSync(ticket, '# Ticket\n\nfirst version\n', 'utf8')
    const harness = await load(root)

    const first: Array<{ type: 'text'; text: string }> = []
    harness.compaction({ system: first })
    assert.equal(first.length, 1)
    assert.match(first[0]?.text ?? '', /first version/)
    assert.match(first[0]?.text ?? '', /authoritative over anything summarized above/)

    writeFileSync(ticket, '# Ticket\n\nsecond version\n', 'utf8')
    const second: Array<{ type: 'text'; text: string }> = []
    harness.compaction({ system: second })
    assert.match(second[0]?.text ?? '', /second version/)
    assert.doesNotMatch(second[0]?.text ?? '', /first version/)
  })

  test('adds the worktree rules overlay when it exists', async () => {
    const root = temp('anvil-plugin-root-')
    mkdirSync(join(root, '.anvil'), { recursive: true })
    writeFileSync(join(root, '.anvil', 'ticket.md'), '# Ticket\n', 'utf8')
    writeFileSync(join(root, '.anvil', 'AGENTS.md'), '# Rules\n\nnever push\n', 'utf8')
    const harness = await load(root)

    const system: Array<{ type: 'text'; text: string }> = []
    harness.compaction({ system })
    assert.equal(system.length, 2)
    assert.equal(
      system.every((part) => part.type === 'text'),
      true,
    )
    assert.match(system[1]?.text ?? '', /never push/)
  })

  test('adds nothing when the directory is not a claim', async () => {
    const harness = await load(temp('anvil-plugin-root-'))
    const system: Array<{ type: 'text'; text: string }> = []
    harness.compaction({ system })
    assert.deepEqual(system, [])
  })
})

describe('the shell environment hook', () => {
  const names = ['ANVIL_TICKETS_DIR', 'ANVIL_PLAYBOOKS', 'ANVIL_CONFIG_HOME', 'NO_COLOR']

  test('forwards only the four allowlisted variables, and only when set', async () => {
    const saved = new Map(names.map((name) => [name, process.env[name]]))
    for (const name of names) delete process.env[name]
    process.env.ANVIL_TICKETS_DIR = '/tmp/tickets'
    process.env.NO_COLOR = '1'
    process.env.ANVIL_SECRET_TOKEN = 'do-not-forward'
    try {
      const harness = await load(temp('anvil-plugin-root-'))
      const event = { env: { EXISTING: 'kept' } as Record<string, string | undefined> }
      harness.shellEnv(event)

      assert.deepEqual(event.env, {
        EXISTING: 'kept',
        ANVIL_TICKETS_DIR: '/tmp/tickets',
        NO_COLOR: '1',
      })
    } finally {
      delete process.env.ANVIL_SECRET_TOKEN
      for (const name of names) {
        const value = saved.get(name)
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})
