/**
 * The CLI-owned OpenCode invocation for a dispatched agent.
 *
 * Pure argv/config tests: nothing is started, and the config shape is the one the real
 * OpenCode 2.3.0 binary accepted (`anvil-dispatch` agent, fixed model, deny-by-default
 * permissions).
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  DISPATCH_AGENT_ID,
  DISPATCH_MODEL,
  DISPATCH_MODEL_CREDENTIAL,
  dispatchAgentCommand,
  dispatchAgentConfig,
} from '../src/office/dispatch-agent.ts'

const worktree = join(process.cwd(), 'claim-worktree')

function options(
  overrides: Partial<Parameters<typeof dispatchAgentCommand>[0]> = {},
): Parameters<typeof dispatchAgentCommand>[0] {
  return {
    opencodeBinary: '/usr/local/bin/opencode',
    proxyPort: 41234,
    worktree,
    promptPath: join(worktree, '.anvil', 'dispatch', 'prompt.md'),
    homeDir: '/home/tiago',
    configDir: '/home/tiago/.config/opencode',
    modelCredential: 'sk-test',
    base: { PATH: '/usr/bin:/bin' },
    ...overrides,
  }
}

describe('the dispatch agent config', () => {
  test('it fixes one agent, one model, and denies by default', () => {
    const config = JSON.parse(dispatchAgentConfig()) as {
      model: string
      agent: Record<string, { model: string; permission: Record<string, string> }>
      plugin?: unknown
      mcp?: unknown
    }
    assert.equal(config.model, DISPATCH_MODEL)
    const agent = config.agent[DISPATCH_AGENT_ID]
    assert.ok(agent)
    assert.equal(agent.model, DISPATCH_MODEL)
    assert.equal(agent.permission['*'], 'deny')
    assert.equal(agent.permission.read, 'allow')
    assert.equal(agent.permission.edit, 'allow')
    assert.equal(agent.permission.bash, 'allow')
    assert.equal(agent.permission.webfetch, 'deny')
    assert.equal(agent.permission.browser, 'deny')
    assert.equal(config.plugin, undefined)
    assert.equal(config.mcp, undefined)
  })

  test('a smoke model is declared under its provider, and the default declares nothing extra', () => {
    const smoke = JSON.parse(dispatchAgentConfig('openrouter/z-ai/glm-5.3:free')) as {
      model: string
      agent: Record<string, { model: string }>
      provider: Record<string, { models: Record<string, unknown> }>
    }
    assert.equal(smoke.model, 'openrouter/z-ai/glm-5.3:free')
    assert.equal(smoke.agent[DISPATCH_AGENT_ID]?.model, 'openrouter/z-ai/glm-5.3:free')
    assert.ok(smoke.provider.openrouter?.models['z-ai/glm-5.3:free'])
    const baseline = JSON.parse(dispatchAgentConfig()) as { provider?: unknown }
    assert.equal(baseline.provider, undefined, 'the fixed model needs no declaration')
  })
})

describe('the dispatch agent command', () => {
  test('it is opencode run, without --auto, --dir or --worktree, and points at the artifact', () => {
    const command = dispatchAgentCommand(options())
    assert.equal(command.file, '/usr/local/bin/opencode')
    assert.equal(command.args[0], 'run')
    assert.ok(!command.args.includes('--auto'))
    assert.ok(!command.args.includes('--dir'))
    assert.ok(!command.args.includes('--worktree'))
    assert.deepEqual(command.args.slice(1, 7), [
      '--agent',
      DISPATCH_AGENT_ID,
      '--model',
      DISPATCH_MODEL,
      '--format',
      'json',
    ])
    assert.match(command.args[7] ?? '', /prompt\.md/)
    assert.doesNotMatch(command.args.join(' '), /sk-test/, 'the credential is never in argv')
  })

  test('the environment is the allowlist, not the inherited one', () => {
    const command = dispatchAgentCommand(options())
    const env = command.env
    assert.equal(env[`${DISPATCH_MODEL_CREDENTIAL}`], 'sk-test')
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:41234')
    assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
    assert.equal(env.OPENCODE_CONFIG_DIR, '/home/tiago/.config/opencode')
    assert.equal(JSON.parse(env.OPENCODE_CONFIG_CONTENT as string).agent[DISPATCH_AGENT_ID] !== undefined, true)
    assert.equal(env.PATH, '/usr/bin:/bin')
    for (const forbidden of ['NODE_OPTIONS', 'GIT_DIR', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_API_KEY']) {
      assert.equal(env[forbidden], undefined, forbidden)
    }
    // Nothing provider-shaped other than the one fixed credential name.
    const credentials = Object.keys(env).filter((name) => /_API_KEY$/.test(name))
    assert.deepEqual(credentials, [DISPATCH_MODEL_CREDENTIAL])
  })

  test('a relative binary, a relative prompt or a bad port is refused', () => {
    assert.throws(() => dispatchAgentCommand(options({ opencodeBinary: 'opencode' })), /absolute/)
    assert.throws(() => dispatchAgentCommand(options({ promptPath: 'prompt.md' })), /absolute/)
    assert.throws(() => dispatchAgentCommand(options({ promptPath: worktree })), /artifact/)
    assert.throws(() => dispatchAgentCommand(options({ proxyPort: 0 })), /port/)
    assert.throws(() => dispatchAgentCommand(options({ modelCredential: '' })), /credential/)
  })
})
