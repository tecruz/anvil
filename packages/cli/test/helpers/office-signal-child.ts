/**
 * Test child for the Office signal path.
 *
 * Starts the real in-process launch, prints its URL, then waits for an IPC message that
 * emits a process signal. Windows cannot deliver a real SIGINT/SIGTERM through
 * `child.kill`, so the parent asks this child to invoke the same registered handler.
 */

import { startOffice } from '../../src/office/launch.ts'

const [configHome, root] = process.argv.slice(2)
if (configHome === undefined || root === undefined) {
  throw new Error('usage: office-signal-child <config-home> <root>')
}

const fakeInvoke = async (): Promise<{ exitCode: number; stdout: string; stderr: string }> => ({
  exitCode: 0,
  stdout: JSON.stringify({
    ok: true,
    data: { grade: 'A', degraded: [], warnings: [], suggestions: [], crew: [] },
  }),
  stderr: '',
})

const launched = await startOffice({
  configHome,
  slots: [{ id: 'anvil', root }],
  env: process.env,
  invoke: fakeInvoke,
})

process.on('message', (message: unknown) => {
  if (message === 'SIGINT') process.emit('SIGINT')
  else if (message === 'SIGTERM') process.emit('SIGTERM')
})

process.stdout.write(`${JSON.stringify({ url: launched.server.url })}\n`)
const status = await launched.wait()
process.exit(status)
