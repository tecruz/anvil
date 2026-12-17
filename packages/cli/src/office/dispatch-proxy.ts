/**
 * The model-host proxy for Office dispatch (ADR-0030, ADR-0033 slice 3).
 *
 * The sandbox has a private network namespace; the only channel out is this proxy's
 * socket, bridged into the sandbox by the forwarder. The proxy is the one component that
 * decides what the agent may reach: exactly one host and port, by name, for `CONNECT`
 * (HTTPS) and for absolute-URI requests. Everything else is refused, and a refusal is
 * counted so the launch can record that the allowlist was exercised.
 *
 * It holds no credential and sees no plaintext: `CONNECT` tunnels TLS end to end, so the
 * proxy knows the allowlisted host name, never the model traffic.
 */

import { createServer, type Server } from 'node:http'
import { connect as netConnect, type Socket } from 'node:net'

export interface DispatchProxyOptions {
  /** Production: the socket inside the CLI-owned bridge directory. */
  socketPath?: string
  /** Test harness only: a platform without unix sockets listens on loopback TCP. */
  port?: number
  /** The one reachable host, matched exactly. */
  allowedHost: string
  /** The one reachable port. Defaults to 443. */
  allowedPort?: number
  /** Injected by tests, so no test dials a real host. */
  connect?: (host: string, port: number) => Socket
}

export interface DispatchProxy {
  /** The socket path, or the bound port for the test form. */
  address: string
  /** Counts, for the launch record and for tests. */
  counts(): { accepted: number; refused: number }
  close(): Promise<void>
}

function forbidden(socket: Socket, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
}

/**
 * Start the proxy. It never resolves a host it was not configured with, and a malformed
 * authority is refused rather than parsed leniently.
 */
export async function startDispatchProxy(options: DispatchProxyOptions): Promise<DispatchProxy> {
  if (options.allowedHost === '') throw new Error('The proxy needs an allowed host')
  const allowedPort = options.allowedPort ?? 443
  if (!Number.isInteger(allowedPort) || allowedPort < 1 || allowedPort > 65_535) {
    throw new Error(`The proxy port must be an integer from 1 to 65535: ${String(allowedPort)}`)
  }
  const connect = options.connect ?? ((host: string, port: number) => netConnect(port, host))
  let accepted = 0
  let refused = 0

  const allowed = (authority: string | undefined): { host: string; port: number } | null => {
    // Exactly `host:port`, no userinfo, no path, no default-port shorthand.
    const match = /^([^:/@]+):(\d{1,5})$/.exec(authority ?? '')
    if (match === null) return null
    const host = match[1] as string
    const port = Number(match[2])
    if (host !== options.allowedHost || port !== allowedPort) return null
    return { host, port }
  }

  const server: Server = createServer((request, response) => {
    // Plain HTTP is not how a model host is reached; refuse it rather than forward it.
    const target = allowed(request.url?.replace(/^http:\/\//, '') ?? undefined)
    if (request.method !== 'CONNECT' || target === null) {
      refused += 1
      response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' })
      response.end('Forbidden\n')
      return
    }
    refused += 1
    response.writeHead(405, { 'content-type': 'text/plain', connection: 'close' })
    response.end('Use CONNECT\n')
  })

  server.on('connect', (request, clientSocket: Socket, head: Buffer) => {
    const target = allowed(request.url)
    if (target === null) {
      refused += 1
      forbidden(clientSocket, '403 Forbidden')
      return
    }
    accepted += 1
    const upstream = connect(target.host, target.port)
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => forbidden(clientSocket, '502 Bad Gateway'))
    clientSocket.on('error', () => upstream.destroy())
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    if (options.socketPath !== undefined) {
      server.listen(options.socketPath, () => resolve())
    } else {
      server.listen(options.port ?? 0, '127.0.0.1', () => resolve())
    }
  })
  const address = options.socketPath ?? String((server.address() as { port: number }).port)
  return {
    address,
    counts: () => ({ accepted, refused }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
