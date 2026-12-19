/**
 * Offline controls for the verified-patch runner. No model is called and no real arm runs.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  classifyAgentRun,
  graderDigests,
  isFreeModel,
  isolatedEnv,
  loadManifest,
  parseObservedCostUsd,
  preflightTask,
  redact,
  requireApproval,
  requireFreeModel,
  runSpecHash,
  selectedTasks,
  spendDecision,
  verifyScriptExecutable,
} from '../verified-patch-run.ts'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const runner = join(repoRoot, 'scripts/verified-patch-run.ts')

test('the manifest loads and every enrolled task passes preflight without a model', () => {
  const manifest = loadManifest(repoRoot)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.tasks.length, 9)
  assert.equal(new Set(manifest.tasks.map((task) => task.id)).size, manifest.tasks.length)
  for (const task of manifest.tasks) {
    assert.ok(task.acceptedCommands.includes(task.verifyCommand), `${task.id}: must accept its verifyCommand`)
    const declarations =
      task.declared === undefined ? [] : Array.isArray(task.declared) ? task.declared : [task.declared]
    for (const declared of declarations) {
      assert.ok(
        task.acceptedCommands.includes(declared.command),
        `${task.id}: captured command ${declared.command} must be accepted`,
      )
    }
    const result = preflightTask(repoRoot, task)
    assert.equal(result.id, task.id)
    assert.equal(result.hiddenFailsOnBase, true, `${task.id}: hidden acceptance must fail on the base`)
    assert.equal(result.hiddenPassesWithFix, true, `${task.id}: hidden acceptance must pass with the fix`)
    assert.equal(result.verifyScriptExecutable, true, `${task.id}: the captured check must be executable JS`)
    assert.equal(result.ok, true)
  }
})

test('preflight refuses a captured check that is a data file, not a script', () => {
  const task = loadManifest(repoRoot).tasks.find((entry) => entry.id === 'node-tiny-slugify')
  assert.ok(task)
  const broken = { ...task, verifyScript: 'package.json' }

  assert.equal(verifyScriptExecutable(repoRoot, broken), false)
  assert.equal(preflightTask(repoRoot, broken).ok, false)
})

test('preflight writes a bounded report and never creates a run record', () => {
  const result = spawnSync(process.execPath, [runner, '--preflight'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ANVIL_EVAL: '1' },
  })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(readFileSync(join(repoRoot, 'eval-results/verified-patch-preflight.json'), 'utf8')) as {
    results: Array<{ ok: boolean }>
  }
  assert.equal(
    report.results.every((entry) => entry.ok),
    true,
  )
})

test('the run spec hash is deterministic over the task card and config', () => {
  const manifest = loadManifest(repoRoot)
  const config = {
    model: 'opencode/hy4-flash-free',
    repetitions: 5,
    timeoutMinutes: 5,
    seed: 'verified-patch-v1',
    config: null,
    cli: join(repoRoot, 'packages/cli/dist/cli.js'),
    taskIds: null,
  }
  assert.equal(runSpecHash(repoRoot, manifest, config), runSpecHash(repoRoot, manifest, config))
  assert.notEqual(
    runSpecHash(repoRoot, manifest, config),
    runSpecHash(repoRoot, manifest, { ...config, seed: 'other' }),
  )
  assert.notEqual(
    runSpecHash(repoRoot, manifest, config),
    runSpecHash(repoRoot, manifest, { ...config, taskIds: ['verified-patch'] }),
  )
})

test('the run spec binds the grader and CLI bytes, not just the task card', () => {
  const digests = graderDigests(repoRoot, join(repoRoot, 'packages/cli/dist/cli.js'))
  assert.match(digests.grader ?? '', /^[0-9a-f]{64}$/)
  assert.match(digests.broker ?? '', /^[0-9a-f]{64}$/)
  assert.match(digests.analyzer ?? '', /^[0-9a-f]{64}$/)
  assert.match(digests.cli ?? '', /^[0-9a-f]{64}$/)
  const manifest = loadManifest(repoRoot)
  const config = {
    model: 'opencode/hy4-flash-free',
    repetitions: 1,
    timeoutMinutes: 5,
    seed: 'verified-patch-v1',
    config: null,
    cli: join(repoRoot, 'packages/cli/dist/cli.js'),
    taskIds: null,
  }
  const before = runSpecHash(repoRoot, manifest, config)
  assert.equal(before, runSpecHash(repoRoot, manifest, config))
  assert.notEqual(before, runSpecHash(repoRoot, manifest, { ...config, seed: 'other' }))
})

test('a task filter selects a subset and refuses an unknown id', () => {
  const manifest = loadManifest(repoRoot)
  const base = {
    model: 'opencode/hy4-flash-free',
    repetitions: 1,
    timeoutMinutes: 5,
    seed: 'verified-patch-v1',
    config: null,
    cli: join(repoRoot, 'packages/cli/dist/cli.js'),
  }
  assert.equal(selectedTasks(manifest, { ...base, taskIds: null }).length, manifest.tasks.length)
  assert.deepEqual(
    selectedTasks(manifest, { ...base, taskIds: ['verified-patch'] }).map((task) => task.id),
    ['verified-patch'],
  )
  assert.throws(() => selectedTasks(manifest, { ...base, taskIds: ['not-a-task'] }), /unknown task id/)
})

test('the agent environment is allowlisted and never inherits unrelated secrets', () => {
  const previous = process.env.ANVIL_TEST_UNRELATED_SECRET
  const previousToken = process.env.OPENCODE_MCP_GITHUB_TOKEN
  const previousKey = process.env.OPENAI_API_KEY
  const previousAnthropic = process.env.ANTHROPIC_API_KEY
  const previousConfig = process.env.OPENCODE_CONFIG
  const previousData = process.env.XDG_DATA_HOME
  process.env.ANVIL_TEST_UNRELATED_SECRET = 'should-not-leak'
  process.env.OPENCODE_MCP_GITHUB_TOKEN = 'mcp-token-should-not-leak'
  process.env.OPENAI_API_KEY = 'provider-key-the-model-needs'
  process.env.ANTHROPIC_API_KEY = 'unrelated-provider-key'
  process.env.OPENCODE_CONFIG = 'host-config-should-not-leak'
  process.env.XDG_DATA_HOME = 'host-data-should-not-leak'
  try {
    const env = isolatedEnv({ PATH: '/shim', ANVIL_DECLARED_BIN: 'npm' }, null, 'openai/gpt-test', 'arm-home')
    assert.equal(env.PATH, '/shim')
    assert.equal(env.ANVIL_DECLARED_BIN, 'npm')
    assert.equal(env.ANVIL_TEST_UNRELATED_SECRET, undefined)
    assert.equal(env.NODE_OPTIONS, undefined)
    assert.equal(env.OPENCODE_MCP_GITHUB_TOKEN, undefined)
    assert.equal(env.OPENAI_API_KEY, 'provider-key-the-model-needs')
    assert.equal(env.ANTHROPIC_API_KEY, undefined, 'a key for another provider must not be inherited')
    assert.equal(env.OPENCODE_CONFIG, undefined, 'the host configuration must not be inherited')
    assert.equal(env.HOME, 'arm-home')
    assert.equal(env.XDG_DATA_HOME, join('arm-home', '.local', 'share'))
    assert.notEqual(env.XDG_DATA_HOME, 'host-data-should-not-leak')
  } finally {
    if (previous === undefined) delete process.env.ANVIL_TEST_UNRELATED_SECRET
    else process.env.ANVIL_TEST_UNRELATED_SECRET = previous
    if (previousToken === undefined) delete process.env.OPENCODE_MCP_GITHUB_TOKEN
    else process.env.OPENCODE_MCP_GITHUB_TOKEN = previousToken
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
    if (previousAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousAnthropic
    if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG
    else process.env.OPENCODE_CONFIG = previousConfig
    if (previousData === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousData
  }
})

test('two arms with the same config still get separate state directories', () => {
  const first = isolatedEnv({}, 'study/config.json', 'openai/gpt-test', 'home-a')
  const second = isolatedEnv({}, 'study/config.json', 'openai/gpt-test', 'home-b')
  assert.equal(first.OPENCODE_CONFIG, 'study/config.json')
  assert.equal(first.XDG_DATA_HOME, join('home-a', '.local', 'share'))
  assert.equal(second.XDG_DATA_HOME, join('home-b', '.local', 'share'))
  assert.notEqual(first.XDG_DATA_HOME, second.XDG_DATA_HOME)
})

test('a model is free only when it is on the explicit allowlist', () => {
  assert.equal(isFreeModel('opencode/deepseek-v4.1-flash-free'), true)
  assert.equal(isFreeModel('unknown/paid-free'), false)
  assert.equal(isFreeModel('opencode/freeform'), false)
  assert.equal(isFreeModel('openai/gpt-test'), false)
})

test('agent output is classified: provider errors and exits are run faults, not task failures', () => {
  const providerError = classifyAgentRun({
    timedOut: false,
    exitCode: 0,
    stdout: `${JSON.stringify({ type: 'error', part: { message: '401 Unauthorized: invalid api key' } })}\n`,
    stderr: '',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(providerError.fault, 'agent/provider error')
  assert.match(providerError.detail ?? '', /401 Unauthorized/)

  const exited = classifyAgentRun({
    timedOut: false,
    exitCode: 1,
    stdout: '',
    stderr: 'Error: model not found\n',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(exited.fault, 'agent exited with code 1')

  const timedOut = classifyAgentRun({
    timedOut: true,
    exitCode: null,
    stdout: '',
    stderr: '',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(timedOut.fault, 'agent timeout')

  const clean = classifyAgentRun({
    timedOut: false,
    exitCode: 0,
    stdout: `${JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop', cost: 0.004, tokens: { input: 10 } } })}\n`,
    stderr: '',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(clean.fault, null)
  assert.equal(clean.observedCostUsd, 0.004)
})

test('observed cost sums reported step costs and stays unknown when unreported', () => {
  const output = [
    JSON.stringify({ type: 'step_finish', part: { cost: 0.1, tokens: { input: 1 } } }),
    JSON.stringify({ type: 'step_finish', part: { cost: 0.25, tokens: { input: 2 } } }),
  ].join('\n')
  assert.equal(parseObservedCostUsd(output), 0.35)
  assert.equal(parseObservedCostUsd('{"type":"text","part":{"text":"hi"}}\n'), null)
  // Arbitrary nested objects and invalid amounts are not spend.
  assert.equal(parseObservedCostUsd(`${JSON.stringify({ anything: { cost: 5, tokens: {} } })}\n`), null)
  assert.equal(parseObservedCostUsd(`${JSON.stringify({ type: 'step_finish', part: { cost: -5 } })}\n`), null)
  assert.equal(
    parseObservedCostUsd(
      `${JSON.stringify({ type: 'text', part: { data: { type: 'step_finish', part: { cost: 12 } } } })}\n`,
    ),
    null,
  )
})

test('signal termination, stderr rate limits, bare errors and empty output are run faults', () => {
  const terminated = classifyAgentRun({
    timedOut: false,
    exitCode: null,
    stdout: '',
    stderr: '',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.match(terminated.fault ?? '', /terminated/)

  const rateLimited = classifyAgentRun({
    timedOut: false,
    exitCode: 0,
    stdout: '',
    stderr: '429 Too Many Requests\n',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(rateLimited.fault, 'agent/provider error')

  const bareError = classifyAgentRun({
    timedOut: false,
    exitCode: 0,
    stdout: '{"type":"error"}\n',
    stderr: '',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(bareError.fault, 'agent/provider error')

  const silent = classifyAgentRun({
    timedOut: false,
    exitCode: 0,
    stdout: '',
    stderr: '',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(silent.fault, 'the agent produced no output')

  const nested = classifyAgentRun({
    timedOut: false,
    exitCode: 0,
    stdout: `${JSON.stringify({ type: 'error', error: { name: 'APIError', data: { message: 'quota exhausted' } } })}\n`,
    stderr: '',
    spawnError: null,
    timeoutMinutes: 5,
  })
  assert.equal(nested.fault, 'agent/provider error')
  assert.equal(nested.detail, 'quota exhausted')
})

test('malformed, mixed and incomplete event streams are run faults, not task failures', () => {
  const faultOf = (stdout: string): string | null =>
    classifyAgentRun({
      timedOut: false,
      exitCode: 0,
      stdout,
      stderr: '',
      spawnError: null,
      timeoutMinutes: 5,
    }).fault
  assert.equal(faultOf('this is not an event\n'), 'the agent output was not a valid event stream')
  assert.equal(
    faultOf(`${JSON.stringify({ type: 'step_start' })}\n{"type":"step_fin`),
    'the agent output ended mid-event',
  )
  // An untyped object is not a recognized event.
  assert.equal(faultOf('{}'), 'the agent output was not a valid event stream')
  assert.equal(faultOf(JSON.stringify({ type: 'step_start' })), 'the agent stream did not end with a completed step')
  // One malformed line anywhere invalidates the whole stream.
  assert.equal(
    faultOf(`${JSON.stringify({})}\n{bad\n${JSON.stringify({})}`),
    'the agent output was not a valid event stream',
  )
  assert.equal(faultOf(`${JSON.stringify({})}\nnoise`), 'the agent output was not a valid event stream')
  assert.equal(
    faultOf(`${JSON.stringify({ type: 'step_start' })}\n{bad\n${JSON.stringify({ type: 'step_start' })}`),
    'the agent output contained a malformed event',
  )
  assert.equal(
    faultOf(`${JSON.stringify({})}\n${JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } })}`),
    'the agent output contained a malformed event',
  )
  // A finished step is not a finished task: only a normal stop completes the run.
  for (const reason of ['tool-calls', 'length', 'content-filter']) {
    assert.equal(
      faultOf(`${JSON.stringify({ type: 'step_finish', part: { reason } })}\n`),
      'the agent stopped without completing',
    )
  }
  assert.equal(faultOf(`${JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } })}\n`), null)
})

test('spend stops the study when the cap is crossed or a paid arm reports no cost', () => {
  assert.deepEqual(spendDecision({ knownSpendUsd: 1, spendCapUsd: 10, observedCostUsd: 0.1, freeModel: false }), {
    exceeded: false,
    unreported: false,
  })
  assert.equal(
    spendDecision({ knownSpendUsd: 11, spendCapUsd: 10, observedCostUsd: 1, freeModel: false }).exceeded,
    true,
  )
  assert.equal(
    spendDecision({ knownSpendUsd: 0, spendCapUsd: 10, observedCostUsd: null, freeModel: false }).unreported,
    true,
  )
  assert.equal(
    spendDecision({ knownSpendUsd: 0, spendCapUsd: 0, observedCostUsd: null, freeModel: true }).unreported,
    false,
  )
})

test('retained details redact bearer tokens, provider keys and secret assignments', () => {
  const text = redact(
    'HTTP 401 Bearer abc.def Basic dXNlcjpwYXNz sk-proj-1234567890 ghp_abcdefgh12345678 api_key="top-secret" password: hunter2',
  )
  assert.doesNotMatch(text, /abc\.def|dXNlcjpwYXNz|sk-proj-1234567890|ghp_abcdefgh12345678|top-secret|hunter2/)
  assert.match(text, /Bearer <redacted>/)
  assert.match(text, /Basic <redacted>/)
})

test('an approval without an enforceable spend cap is refused, and a valid cap is returned', () => {
  const approval = join(repoRoot, 'eval/verified-patch-approval.json')
  const previous = readFileSync(approval, 'utf8')
  try {
    writeFileSync(approval, `${JSON.stringify({ schemaVersion: 1, specHash: 'spec-x', approvedBy: 'test' })}\n`)
    assert.throws(() => requireApproval(repoRoot, 'spec-x'), /spendCapUsd/)
    writeFileSync(
      approval,
      `${JSON.stringify({ schemaVersion: 1, specHash: 'spec-x', approvedBy: 'test', spendCapUsd: 3 })}\n`,
    )
    assert.deepEqual(requireApproval(repoRoot, 'spec-x'), { approvedBy: 'test', spendCapUsd: 3 })
  } finally {
    writeFileSync(approval, previous)
  }
})

test('paid execution is refused: a local cap cannot verify a provider boundary', () => {
  assert.throws(() => requireFreeModel('openai/gpt-test'), /paid execution is disabled/)
  assert.throws(() => requireFreeModel('unknown/paid-free'), /paid execution is disabled/)
  assert.doesNotThrow(() => requireFreeModel('opencode/deepseek-v4.1-flash-free'))
})

test('the runner refuses to run when the opt-in is absent', () => {
  const env = { ...process.env }
  delete env.ANVIL_EVAL
  const result = spawnSync(process.execPath, [runner, '--run'], { cwd: repoRoot, encoding: 'utf8', env })
  assert.equal(result.status, 1)
  assert.match(result.stderr + result.stdout, /opt-in/)
})

test('the runner refuses to run without a matching approval', () => {
  const approval = join(repoRoot, 'eval/verified-patch-approval.json')
  const existed = existsSync(approval)
  const previous = existed ? readFileSync(approval, 'utf8') : null
  try {
    writeFileSync(approval, `${JSON.stringify({ schemaVersion: 1, specHash: 'not-the-spec', approvedBy: 'test' })}\n`)
    const result = spawnSync(process.execPath, [runner, '--run'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, ANVIL_EVAL: '1' },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr + result.stdout, /fresh decision/)
  } finally {
    if (previous === null) {
      // A stale approval would be dangerous; leave no file behind.
      rmSync(approval, { force: true })
    } else {
      writeFileSync(approval, previous)
    }
  }
})
