/**
 * The in-sandbox bridge for Office dispatch (ADR-0030, ADR-0033 slice 3).
 *
 * The sandbox has a private network namespace and no route out. The one channel that
 * crosses the boundary is the host proxy's unix socket, bind-mounted read-only into the
 * sandbox. This forwarder is the CLI-owned process that turns that socket into a loopback
 * TCP endpoint the child can use as its HTTPS proxy, runs the child, forwards termination
 * signals, and exits with exactly the child's status.
 *
 * It ships as source text inside the single-file CLI bundle: the launch slice writes it
 * into a CLI-owned bridge directory, which is the only place the sandbox reads it from.
 * `createDispatchRuntime` writes it once per listener and `linuxSandboxArgs` runs it as the
 * sandbox's only process tree; its inherited stdio is what the supervisor observes.
 */

/** The forwarder's file name inside the bridge directory. */
export const DISPATCH_FORWARDER_SOURCE = String.raw`#!/usr/bin/env node
// CLI-owned dispatch bridge. It is written into a read-only directory inside the
// sandbox, listens on loopback only, and has no other job than this one.
import { spawn } from 'node:child_process'
import net from 'node:net'

const USAGE = 'usage: forwarder.mjs --port <n> --upstream <unix:/path|tcp:host:port> -- <command> [args...]'
const argv = process.argv.slice(2)
let port = 0
let upstream = ''
let index = 0
while (index < argv.length && argv[index] !== '--') {
  const flag = argv[index]
  const value = argv[index + 1]
  if (flag === '--port' && value !== undefined) {
    port = Number(value)
    index += 2
    continue
  }
  if (flag === '--upstream' && value !== undefined) {
    upstream = value
    index += 2
    continue
  }
  process.stderr.write(USAGE + '\n')
  process.exit(2)
}
const command = argv.slice(index + 1)
if (
  argv[index] !== '--' ||
  command.length === 0 ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535 ||
  !(upstream.startsWith('unix:') || upstream.startsWith('tcp:'))
) {
  process.stderr.write(USAGE + '\n')
  process.exit(2)
}

function connectUpstream() {
  if (upstream.startsWith('unix:')) return net.connect(upstream.slice(5))
  if (upstream.startsWith('tcp:')) {
    const rest = upstream.slice(4)
    const separator = rest.lastIndexOf(':')
    return net.connect(Number(rest.slice(separator + 1)), rest.slice(0, separator))
  }
  throw new Error('unsupported upstream: ' + upstream)
}

// One upstream connection per accepted client, piped both ways. An error on either side
// tears down only that pair; the listener keeps serving.
const server = net.createServer((client) => {
  let target
  try {
    target = connectUpstream()
  } catch {
    client.destroy()
    return
  }
  client.on('error', () => target.destroy())
  target.on('error', () => client.destroy())
  client.pipe(target).pipe(client)
})
server.on('error', (error) => {
  process.stderr.write('dispatch forwarder: cannot listen: ' + error.message + '\n')
  process.exit(1)
})
server.listen(port, '127.0.0.1', () => {
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit' })
  // As the sandbox's only process tree, forward the signals the supervisor sends. Exit
  // statuses follow the shell convention for a signal-terminated child.
  const signalCodes = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }
  for (const signal of Object.keys(signalCodes)) {
    process.on(signal, () => {
      child.kill(signal)
    })
  }
  child.on('error', (error) => {
    process.stderr.write('dispatch forwarder: cannot start the child: ' + error.message + '\n')
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    server.close()
    if (code !== null) process.exit(code)
    process.exit(signal === null ? 1 : 128 + (signalCodes[signal] || 1))
  })
})
`

/** The argv that runs the forwarder under `nodeBinary`, with no shell in between. */
export function forwarderArgs(options: {
  port: number
  upstream: string
  command: string
  args: readonly string[]
}): string[] {
  return ['--port', String(options.port), '--upstream', options.upstream, '--', options.command, ...options.args]
}
