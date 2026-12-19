/**
 * End-to-end offline study control.
 *
 * A fake OpenCode executable and a fake Anvil CLI drive the real runner, check broker,
 * grader, spend accounting and evidence retention. No model is called and no network is
 * used. The approval lives in a disposable directory, provider authentication is pointed at
 * an empty home, and the fake executable leaves a marker so the run cannot silently use
 * something else.
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { configFromArgs, loadManifest, runSpecHash, runStudy } from '../verified-patch-run.ts'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const TASK = 'node-tiny-slugify'
const MODEL = 'opencode/deepseek-v4.1-flash-free'

const fakeAgent = (marker: string): string => `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(marker)}, 'used')
const emit = (event) => process.stdout.write(\`\${JSON.stringify(event)}\\n\`)
emit({ type: 'step_start', part: { type: 'step-start' } })
emit({
  type: 'step_finish',
  part: { type: 'step-finish', reason: 'stop', cost: 0, tokens: { input: 1, output: 1 } },
})
`

const FAKE_CLI = `const args = process.argv.slice(2)
if (args[0] === 'init') {
  process.stdout.write(\`\${JSON.stringify({ data: { written: [] } })}\\n\`)
  process.exit(0)
}
process.exit(1)
`

test('an offline study run completes, grades both arms and retains its evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'anvil-study-e2e-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const marker = join(root, 'fake-agent-used')
  const fakeCli = join(root, 'fake-cli.mjs')
  writeFileSync(fakeCli, FAKE_CLI)
  const agent = join(root, 'fake-opencode.mjs')
  writeFileSync(agent, fakeAgent(marker))
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" "${agent}" %*\r\n`)
  } else {
    writeFileSync(join(bin, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${agent}" "$@"\n`)
    chmodSync(join(bin, 'opencode'), 0o755)
  }

  const approval = join(root, 'approval.json')
  const saved = {
    PATH: process.env.PATH,
    ANVIL_EVAL: process.env.ANVIL_EVAL,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  }
  const restore = (name: keyof typeof saved): void => {
    const value = saved[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  const manifest = loadManifest(repoRoot)
  const config = configFromArgs(repoRoot, ['--tasks', TASK, '--repetitions', '1', '--model', MODEL])
  config.cli = fakeCli
  config.timeoutMinutes = 1
  process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`
  process.env.ANVIL_EVAL = '1'
  // No host auth is reachable: scopeProviderAuth looks under these and finds nothing.
  process.env.HOME = root
  process.env.USERPROFILE = root
  process.env.XDG_DATA_HOME = root
  writeFileSync(
    approval,
    `${JSON.stringify({
      schemaVersion: 1,
      specHash: runSpecHash(repoRoot, manifest, config),
      approvedBy: 'offline-test',
      spendCapUsd: 1,
    })}\n`,
  )
  let runId: string | null = null
  try {
    runId = await runStudy(repoRoot, manifest, config, { approvalPath: approval })
    assert.ok(existsSync(marker), 'the run must use the fake executable, not a host one')
    const record = JSON.parse(readFileSync(join(repoRoot, 'eval-results', 'pilots', runId, 'run.json'), 'utf8')) as {
      model: string
      knownSpendUsd: number
      results: Array<{ arm: string; grade: string; task: string }>
    }
    assert.equal(record.model, MODEL)
    assert.equal(record.results.length, 2, 'one task, one repetition: two arms')
    assert.deepEqual(record.results.map((result) => result.arm).sort(), ['anvil', 'plain'])
    for (const result of record.results) {
      assert.equal(result.task, TASK)
      // The fake agent changes nothing: no patch, no check, failing hidden acceptance.
      assert.equal(result.grade, 'task-failure')
    }
    assert.equal(record.knownSpendUsd, 0)
  } finally {
    if (runId !== null) rmSync(join(repoRoot, 'eval-results', 'pilots', runId), { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    for (const name of Object.keys(saved)) restore(name as keyof typeof saved)
  }
})
