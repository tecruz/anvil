/**
 * Test-only environment defaults, loaded with `--import` before the suite.
 *
 * Node's on-disk compile cache is keyed by each module's source, so the hundreds of short
 * CLI processes the tests spawn can reuse one compilation instead of re-parsing the same
 * files. Measured on `packages/cli/test/tracker-doctor.test.ts`: 29 s cold vs 20.3 s warm.
 *
 * Set only when absent: a developer or CI can point it elsewhere, and
 * `NODE_COMPILE_CACHE=0` still disables it.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (process.env.NODE_COMPILE_CACHE === undefined) {
  process.env.NODE_COMPILE_CACHE = join(tmpdir(), 'anvil-node-compile-cache')
}
