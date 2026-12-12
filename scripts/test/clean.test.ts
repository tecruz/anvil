import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('clean removes both build outputs and leaves source alone', () => {
  // Run the real script from a throwaway root: it derives the repository root from its own
  // location, so copying it is enough to exercise it without deleting this checkout's dist.
  const root = mkdtempSync(join(tmpdir(), 'anvil-clean-'))
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    copyFileSync(fileURLToPath(new URL('../../scripts/clean.mjs', import.meta.url)), join(root, 'scripts', 'clean.mjs'))
    const cliDist = join(root, 'packages', 'cli', 'dist')
    const pluginDist = join(root, 'packages', 'plugin-opencode', 'dist')
    const source = join(root, 'packages', 'cli', 'src')
    for (const dir of [cliDist, pluginDist, source]) mkdirSync(dir, { recursive: true })

    const result = spawnSync(process.execPath, [join(root, 'scripts', 'clean.mjs')], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(cliDist), false, 'the CLI bundle should be removed')
    assert.equal(existsSync(pluginDist), false, 'the plugin bundle should be removed too')
    assert.equal(existsSync(source), true, 'clean must never touch source')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
