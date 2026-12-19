/**
 * End-to-end offline study control.
 *
 * A fake OpenCode executable and a fake Anvil CLI drive the real runner, check broker,
 * grader, spend accounting and evidence retention. No model is called and no network is
 * used. This exercises the interactions between the pieces that isolated unit tests miss.
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { configFromArgs, loadManifest, runSpecHash, runStudy } from '../verified-patch-run.ts'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const TASK = 'node-tiny-slugify'
const MODEL = 'opencode/deepseek-v4.1-flash-free'

const FAKE_AGENT = `const emit = (event) => process.stdout.write(\`\${JSON.stringify(event)}\\n\`)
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
  const fakeAgent = join(root, 'fake-opencode.mjs')
  writeFileSync(fakeAgent, FAKE_AGENT)
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" "${fakeAgent}" %*\r\n`)
  } else {
    writeFileSync(join(bin, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" "${fakeAgent}" "$@"\n`)
    chmodSync(join(bin, 'opencode'), 0o755)
  }
  const fakeCli = join(root, 'fake-cli.mjs')
  writeFileSync(fakeCli, FAKE_CLI)

  const approval = join(repoRoot, 'eval/verified-patch-approval.json')
  const previousApproval = readFileSync(approval, 'utf8')
  const previousPath = process.env.PATH
  const previousEval = process.env.ANVIL_EVAL
  const manifest = loadManifest(repoRoot)
  const config = configFromArgs(repoRoot, ['--tasks', TASK, '--repetitions', '1', '--model', MODEL])
  config.cli = fakeCli
  config.timeoutMinutes = 1
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`
  process.env.ANVIL_EVAL = '1'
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
    runId = await runStudy(repoRoot, manifest, config)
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
    writeFileSync(approval, previousApproval)
    if (runId !== null) rmSync(join(repoRoot, 'eval-results', 'pilots', runId), { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousEval === undefined) delete process.env.ANVIL_EVAL
    else process.env.ANVIL_EVAL = previousEval
  }
})
