/**
 * The model-host proxy: exactly one allowed host and port, nothing else forwarded.
 *
 * The proxy listens on loopback TCP here (Windows has no unix sockets for Node), and the
 * upstream is an injected echo server: no test dials the real model host. The launch uses
 * the unix-socket form, which the forwarder test covers on platforms that have one.
 */

import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { after, describe, test } from 'node:test'
import { startDispatchProxy } from '../src/office/dispatch-proxy.ts'

const closers: Array<() => Promise<void>> = []
after(async () => {
  for (const close of closers) await close()
})

/** One request over the proxy; returns the status line and whatever body followed. */
function request(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text))
    let data = ''
    socket.on('data', (chunk) => {
      data += String(chunk)
    })
    socket.on('end', () => resolve(data))
    socket.on('error', reject)
    socket.on('close', () => resolve(data))
  })
}

describe('the dispatch proxy', () => {
  test('CONNECT to the allowed host is tunneled, and everything else is refused', async () => {
    // An echo upstream stands in for the model host: the proxy only dials the allowed name.
    const { createServer } = await import('node:net')
    // Echo once, then close: the tunnel has no other end condition, so the fixture ends it.
    const echo = createServer((socket) => socket.on('data', (data) => socket.end(data)))
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
    const echoPort = (echo.address() as { port: number }).port
    const dialed: string[] = []
    const proxy = await startDispatchProxy({
      port: 0,
      allowedHost: 'model.example',
      allowedPort: echoPort,
      connect: (host, port) => {
        dialed.push(`${host}:${port}`)
        return connect(echoPort, '127.0.0.1')
      },
    })
    closers.push(() => proxy.close())
    const proxyPort = Number(proxy.address)

    const tunneled = request(
      proxyPort,
      `CONNECT model.example:${echoPort} HTTP/1.1\r\nhost: model.example:${echoPort}\r\n\r\nping`,
    )
    // The tunnel is open: the echo response arrives after the 200 line.
    const tunnel = await tunneled
    assert.match(tunnel, /^HTTP\/1\.1 200 Connection Established/)
    assert.match(tunnel, /ping/)
    assert.deepEqual(dialed, [`model.example:${echoPort}`])

    const wrongHost = await request(
      proxyPort,
      `CONNECT evil.example:${echoPort} HTTP/1.1\r\nhost: evil.example:${echoPort}\r\n\r\n`,
    )
    assert.match(wrongHost, /^HTTP\/1\.1 403 Forbidden/)
    const wrongPort = await request(proxyPort, `CONNECT model.example:${echoPort + 1} HTTP/1.1\r\nhost: x\r\n\r\n`)
    assert.match(wrongPort, /^HTTP\/1\.1 403 Forbidden/)
    const userinfo = await request(
      proxyPort,
      `CONNECT model.example@evil.example:${echoPort} HTTP/1.1\r\nhost: x\r\n\r\n`,
    )
    assert.match(userinfo, /^HTTP\/1\.1 403 Forbidden/)
    const plain = await request(
      proxyPort,
      `GET http://model.example:${echoPort}/ HTTP/1.1\r\nhost: model.example\r\n\r\n`,
    )
    assert.match(plain, /^HTTP\/1\.1 403 Forbidden/)
    assert.deepEqual(dialed, [`model.example:${echoPort}`], 'a refused request never dials')
    assert.deepEqual(proxy.counts(), { accepted: 1, refused: 4 })
    echo.close()
  })

  test('a host suffix is not the allowed host', async () => {
    const proxy = await startDispatchProxy({
      port: 0,
      allowedHost: 'model.example',
      connect: () => assert.fail('must not dial'),
    })
    closers.push(() => proxy.close())
    const suffix = await request(Number(proxy.address), 'CONNECT model.example.evil:443 HTTP/1.1\r\nhost: x\r\n\r\n')
    assert.match(suffix, /^HTTP\/1\.1 403 Forbidden/)
  })
})
