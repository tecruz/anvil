/**
 * The containment check and sandbox argv for an Office dispatch launch.
 *
 * Policy, probes and argv are pure or injected, so they run everywhere. The forwarder is
 * a real child process bridged to a real echo server; the unix-socket half of it runs only
 * where the platform has unix sockets (CI's Linux and macOS legs).
 */

import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { promisify } from 'node:util'
import {
  DISPATCH_FORWARDER_FILE,
  DISPATCH_PROXY_SOCKET_FILE,
  dispatchContainment,
  dispatchLaunchAvailability,
  linuxSandboxArgs,
  probeDispatchContainment,
} from '../src/office/dispatch-containment.ts'
import { DISPATCH_FORWARDER_SOURCE } from '../src/office/dispatch-forwarder.ts'

const run = promisify(execFile)

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const PROBES = { platform: 'linux', bubblewrap: true, userNamespaces: true, sandboxExec: false, modelProxy: true }

describe('the containment policy', () => {
  test('Windows is refused with a reason, never half-sandboxed', () => {
    const verdict = dispatchContainment({ ...PROBES, platform: 'win32' })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.sandbox, null)
    assert.equal(verdict.ok ? null : verdict.code, 'platform-windows-unsupported')
    assert.match(verdict.reason ?? '', /Windows/)
    assert.match(verdict.reason ?? '', /ADR-0033/)
  })

  test('Linux needs bubblewrap, user namespaces and the proxy', () => {
    assert.deepEqual(dispatchContainment(PROBES), {
      ok: true,
      platform: 'linux',
      sandbox: 'bubblewrap',
      network: 'private-proxy',
      reason: null,
      code: null,
    })
    const noBubblewrap = dispatchContainment({ ...PROBES, bubblewrap: false })
    assert.equal(noBubblewrap.ok ? null : noBubblewrap.code, 'bubblewrap-unavailable')
    assert.match(noBubblewrap.reason ?? '', /bubblewrap/)
    const noNamespaces = dispatchContainment({ ...PROBES, userNamespaces: false })
    assert.equal(noNamespaces.ok ? null : noNamespaces.code, 'user-namespaces-unavailable')
    assert.match(noNamespaces.reason ?? '', /user namespaces/)
    const noProxy = dispatchContainment({ ...PROBES, modelProxy: false })
    assert.equal(noProxy.ok ? null : noProxy.code, 'model-proxy-unavailable')
    assert.match(noProxy.reason ?? '', /proxy/)
  })

  test('macOS needs sandbox-exec and the proxy', () => {
    const mac = dispatchContainment({ ...PROBES, platform: 'darwin', sandboxExec: true })
    assert.equal(mac.ok, true)
    assert.equal(mac.sandbox, 'sandbox-exec')
    const noSandbox = dispatchContainment({ ...PROBES, platform: 'darwin', sandboxExec: false })
    assert.equal(noSandbox.ok ? null : noSandbox.code, 'sandbox-exec-unavailable')
    assert.match(noSandbox.reason ?? '', /sandbox-exec/)
    const noProxy = dispatchContainment({ ...PROBES, platform: 'darwin', sandboxExec: true, modelProxy: false })
    assert.equal(noProxy.ok ? null : noProxy.code, 'model-proxy-unavailable')
  })

  test('a platform with no demonstrated sandbox is refused', () => {
    const verdict = dispatchContainment({ ...PROBES, platform: 'freebsd' })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.ok ? null : verdict.code, 'platform-unsupported')
    assert.match(verdict.reason ?? '', /no demonstrated containment/)
  })

  test('a successful macOS probe is still not an implemented launch', () => {
    const mac = dispatchContainment({ ...PROBES, platform: 'darwin', sandboxExec: true })
    assert.equal(mac.ok, true)
    const availability = dispatchLaunchAvailability(mac, 'darwin')
    assert.equal(availability.available, false)
    assert.equal(availability.code, 'sandbox-profile-not-implemented')
    assert.match(availability.reason ?? '', /not implemented/)
    assert.deepEqual(
      dispatchLaunchAvailability(dispatchContainment(PROBES), 'linux', { permissionContractVerified: true }),
      {
        available: true,
        code: 'available',
        reason: null,
      },
    )
    // Fail-closed by default: containment alone is not a launch while the permission
    // contract is unverified.
    assert.deepEqual(dispatchLaunchAvailability(dispatchContainment(PROBES), 'linux'), {
      available: false,
      code: 'permission-event-contract-unverified',
      reason:
        'OS containment is available, but the pinned OpenCode 2.3.0 permission-event contract is unverified, so a supervised launch stays gated.',
    })
  })
})

describe('probing the host', () => {
  test('Windows runs nothing: the refusal is a policy answer', async () => {
    const verdict = await probeDispatchContainment({
      platform: 'win32',
      run: async () => assert.fail('no probe may run on Windows'),
    })
    assert.equal(verdict.ok, false)
  })

  test('Linux probes the version, then a real sandboxed no-op', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const verdict = await probeDispatchContainment({
      platform: 'linux',
      modelProxy: true,
      run: async (file, args) => {
        calls.push({ file, args })
        return { exitCode: 0 }
      },
    })
    assert.equal(verdict.ok, true)
    assert.deepEqual(
      calls.map((call) => [call.file, [...call.args]]),
      [
        ['bwrap', ['--version']],
        ['bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', 'true']],
      ],
    )
  })

  test('a missing bubblewrap is the reason, and the namespace probe is not attempted', async () => {
    const calls: string[] = []
    const verdict = await probeDispatchContainment({
      platform: 'linux',
      modelProxy: true,
      run: async (file) => {
        calls.push(file)
        return { exitCode: file === 'bwrap' ? 1 : 0 }
      },
    })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason ?? '', /bubblewrap/)
    assert.equal(calls.length, 1)
  })

  test('a refused user namespace is reported as such', async () => {
    let call = 0
    const verdict = await probeDispatchContainment({
      platform: 'linux',
      modelProxy: true,
      run: async () => {
        call += 1
        return { exitCode: call === 1 ? 0 : 1 }
      },
    })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason ?? '', /user namespaces/)
  })

  test('macOS probes sandbox-exec with a deny-default profile', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const verdict = await probeDispatchContainment({
      platform: 'darwin',
      modelProxy: true,
      run: async (file, args) => {
        calls.push({ file, args })
        return { exitCode: 0 }
      },
    })
    assert.equal(verdict.ok, true)
    assert.equal(calls[0]?.file, '/usr/bin/sandbox-exec')
    assert.deepEqual([...(calls[0]?.args ?? [])], ['-p', '(version 1)(deny default)', 'true'])
  })
})

describe('the bubblewrap argv', () => {
  const options = {
    worktree: '/work/r claim',
    bridgeDir: '/tmp/bridge',
    proxyPort: 41234,
    nodeBinary: '/usr/bin/node',
    command: '/usr/bin/opencode',
    args: ['run', '--standalone'],
    env: { PATH: '/usr/bin:/bin', OPENROUTER_API_KEY: 'secret', HOME: '/home/tiago' },
    maskPaths: ['/home/tiago/.anvil'],
  }

  const pairValue = (args: string[], flag: string): string | undefined => {
    const index = args.indexOf(flag)
    return index < 0 ? undefined : args[index + 1]
  }

  test('a pinned worktree descriptor is bound by descriptor, not by path', () => {
    const args = linuxSandboxArgs({ ...options, worktreeFd: 3 })
    assert.equal(args.includes('--bind'), false)
    const bindFd = args.indexOf('--bind-fd')
    assert.deepEqual(args.slice(bindFd, bindFd + 3), ['--bind-fd', '3', options.worktree])
    assert.equal(pairValue(args, '--chdir'), options.worktree)
  })

  test('an approved prompt descriptor is bound read-only at its sandbox path', () => {
    const args = linuxSandboxArgs({
      ...options,
      worktreeFd: 3,
      promptFd: 4,
      promptPath: '/tmp/anvil-prompt.md',
    })
    const bind = args.indexOf('--ro-bind-fd')
    assert.deepEqual(args.slice(bind, bind + 3), ['--ro-bind-fd', '4', '/tmp/anvil-prompt.md'])
    // It comes after the writable worktree bind, so the read-only file mount wins.
    assert.ok(bind > args.indexOf('--bind-fd'))
  })

  test('a prompt descriptor and path are required together and must be valid', () => {
    assert.throws(() => linuxSandboxArgs({ ...options, promptFd: 4 }), /together/)
    assert.throws(() => linuxSandboxArgs({ ...options, promptPath: '/tmp/prompt.md' }), /together/)
    assert.throws(() => linuxSandboxArgs({ ...options, promptFd: 2, promptPath: '/tmp/prompt.md' }), /descriptor/)
    assert.throws(() => linuxSandboxArgs({ ...options, promptFd: 4, promptPath: 'relative' }), /absolute/)
  })

  test('it isolates namespaces, masks the user directories and clears the environment', () => {
    const args = linuxSandboxArgs(options)
    assert.deepEqual(args.slice(0, 3), ['--die-with-parent', '--new-session', '--unshare-all'])
    assert.ok(args.includes('--clearenv'))
    assert.equal(pairValue(args, '--chdir'), options.worktree)
    // System paths are read-only, then /home, /root and each mask are replaced by tmpfs.
    assert.deepEqual(args.slice(args.indexOf('--ro-bind'), args.indexOf('--ro-bind') + 3), ['--ro-bind', '/', '/'])
    const tmpfs = args.flatMap((value, index) => (value === '--tmpfs' ? [args[index + 1]] : []))
    assert.deepEqual(tmpfs, ['/tmp', '/home', '/root', '/home/tiago/.anvil'])
    // The worktree is bound writable after the masks, so it wins even under /home.
    const bind = args.indexOf('--bind')
    assert.deepEqual(args.slice(bind, bind + 3), ['--bind', options.worktree, options.worktree])
    assert.ok(bind > args.indexOf('--tmpfs'))
  })

  test('the environment is exactly the allowlist, sorted', () => {
    const args = linuxSandboxArgs(options)
    const setenv: string[][] = []
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] !== '--setenv') continue
      setenv.push([args[index + 1] as string, args[index + 2] as string])
    }
    assert.deepEqual(setenv, [
      ['HOME', '/home/tiago'],
      ['OPENROUTER_API_KEY', 'secret'],
      ['PATH', '/usr/bin:/bin'],
    ])
  })

  test('the tail is the forwarder and the command as separate argv entries, never a shell', () => {
    const args = linuxSandboxArgs(options)
    assert.deepEqual(args.slice(args.indexOf('--')), [
      '--',
      '/usr/bin/node',
      `/tmp/bridge/${DISPATCH_FORWARDER_FILE}`,
      '--port',
      '41234',
      '--upstream',
      `unix:/tmp/bridge/${DISPATCH_PROXY_SOCKET_FILE}`,
      '--',
      '/usr/bin/opencode',
      'run',
      '--standalone',
    ])
    assert.ok(!args.includes('sh') && !args.includes('-c'))
  })

  test('a host value that cannot be absolute, or a port that is not one, is refused', () => {
    assert.throws(() => linuxSandboxArgs({ ...options, worktree: 'relative/path' }), /absolute/)
    assert.throws(() => linuxSandboxArgs({ ...options, bridgeDir: 'bridge' }), /absolute/)
    assert.throws(() => linuxSandboxArgs({ ...options, nodeBinary: 'node' }), /absolute/)
    assert.throws(() => linuxSandboxArgs({ ...options, proxyPort: 0 }), /port/)
    assert.throws(() => linuxSandboxArgs({ ...options, command: '' }), /empty/)
    assert.throws(() => linuxSandboxArgs({ ...options, maskPaths: ['relative'] }), /absolute/)
  })
})

describe('real bubblewrap confinement', { skip: process.platform !== 'linux' }, () => {
  test('the generated argv hides the store and the network and keeps the worktree writable', async (context) => {
    let bubblewrap = false
    try {
      await run('bwrap', ['--version'])
      bubblewrap = true
    } catch {
      bubblewrap = false
    }
    if (!bubblewrap) {
      context.skip('bubblewrap is not installed on this host')
      return
    }
    const root = temp('anvil-bwrap-real-')
    const worktree = join(root, 'worktree')
    mkdirSync(worktree)
    const bridge = join(root, 'bridge')
    mkdirSync(bridge)
    writeFileSync(join(bridge, DISPATCH_FORWARDER_FILE), DISPATCH_FORWARDER_SOURCE)
    const store = join(root, 'store')
    mkdirSync(store)
    writeFileSync(join(store, 'sentinel'), 'x')
    const script = [
      `test -e '${store}/sentinel' && echo store-visible || echo store-hidden`,
      `touch '${worktree}/write-ok' && echo worktree-writable || echo worktree-readonly`,
      'touch /etc/forbidden 2>/dev/null && echo root-writable || echo root-readonly',
      'getent hosts example.com >/dev/null 2>&1 && echo dns-open || echo dns-blocked',
      'test -d /tmp/anvil-home && echo home-exists || echo home-missing',
    ].join('; ')
    const { stdout } = await run(
      'bwrap',
      linuxSandboxArgs({
        worktree,
        bridgeDir: bridge,
        proxyPort: 39_481,
        nodeBinary: process.execPath,
        command: '/bin/bash',
        args: ['-c', script],
        env: { PATH: '/usr/bin:/bin' },
        maskPaths: [store],
        // The Node binary is under the masked home here, exactly as in production: the
        // launch binds its directory back read-only.
        extraReadOnlyBinds: [dirname(process.execPath)],
        sandboxHome: '/tmp/anvil-home',
      }),
      { timeout: 60_000 },
    )
    assert.match(stdout, /store-hidden/)
    assert.match(stdout, /worktree-writable/)
    assert.match(stdout, /root-readonly/)
    assert.match(stdout, /dns-blocked/)
    assert.match(stdout, /home-exists/)
  })

  test('the prompt mount is the descriptor file, and the sandbox cannot rewrite it', async (context) => {
    let bubblewrap = false
    try {
      await run('bwrap', ['--version'])
      bubblewrap = true
    } catch {
      bubblewrap = false
    }
    if (!bubblewrap) {
      context.skip('bubblewrap is not installed on this host')
      return
    }
    const root = temp('anvil-bwrap-prompt-')
    const worktree = join(root, 'worktree')
    const bridge = join(root, 'bridge')
    mkdirSync(worktree)
    mkdirSync(bridge)
    writeFileSync(join(bridge, DISPATCH_FORWARDER_FILE), DISPATCH_FORWARDER_SOURCE)
    const artifact = join(root, 'approved.md')
    const fd = openSync(artifact, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      writeFileSync(fd, 'the approved prompt\n')
      const script = [
        'cat /tmp/approved.md',
        'printf tamper > /tmp/approved.md 2>/dev/null && echo prompt-writable || echo prompt-readonly',
      ].join('; ')
      const result = spawnSync(
        'bwrap',
        linuxSandboxArgs({
          worktree,
          bridgeDir: bridge,
          proxyPort: 39_481,
          nodeBinary: process.execPath,
          command: '/bin/bash',
          args: ['-c', script],
          env: { PATH: '/usr/bin:/bin' },
          promptFd: 3,
          promptPath: '/tmp/approved.md',
        }),
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe', fd] },
      )
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /the approved prompt/)
      assert.match(result.stdout, /prompt-readonly/)
    } finally {
      closeSync(fd)
    }
    assert.equal(readFileSync(artifact, 'utf8'), 'the approved prompt\n')
  })

  test('the prompt mount survives an in-place overwrite through the writable worktree alias', async (context) => {
    let bubblewrap = false
    try {
      await run('bwrap', ['--version'])
      bubblewrap = true
    } catch {
      bubblewrap = false
    }
    if (!bubblewrap) {
      context.skip('bubblewrap is not installed on this host')
      return
    }
    const root = temp('anvil-bwrap-prompt-alias-')
    const worktree = join(root, 'worktree')
    const bridge = join(root, 'bridge')
    mkdirSync(worktree)
    mkdirSync(bridge)
    writeFileSync(join(bridge, DISPATCH_FORWARDER_FILE), DISPATCH_FORWARDER_SOURCE)
    // The worktree artifact is the writable alias; the private copy is the consumed one.
    const worktreeArtifact = join(worktree, 'approved.md')
    writeFileSync(worktreeArtifact, 'the approved prompt\n', { mode: 0o600 })
    const privateArtifact = join(bridge, 'approved-private.md')
    const fd = openSync(privateArtifact, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      writeFileSync(fd, 'the approved prompt\n')
      const script = [
        'cat /tmp/approved.md',
        `printf tamper > '${worktreeArtifact}'`,
        'cat /tmp/approved.md',
        'printf tamper > /tmp/approved.md 2>/dev/null && echo prompt-writable || echo prompt-readonly',
      ].join('; ')
      const result = spawnSync(
        'bwrap',
        linuxSandboxArgs({
          worktree,
          bridgeDir: bridge,
          proxyPort: 39_481,
          nodeBinary: process.execPath,
          command: '/bin/bash',
          args: ['-c', script],
          env: { PATH: '/usr/bin:/bin' },
          promptFd: 3,
          promptPath: '/tmp/approved.md',
        }),
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe', fd] },
      )
      assert.equal(result.status, 0, result.stderr)
      // The writable alias changed, but both reads of the mount are the approved bytes.
      assert.equal(readFileSync(worktreeArtifact, 'utf8'), 'tamper')
      assert.match(result.stdout, /^the approved prompt\nthe approved prompt\n/)
      assert.match(result.stdout, /prompt-readonly/)
    } finally {
      closeSync(fd)
    }
    assert.equal(readFileSync(privateArtifact, 'utf8'), 'the approved prompt\n')
  })
})

describe('the forwarder', () => {
  /** A TCP echo server on an OS-chosen port. */
  async function echoServer(reply: string): Promise<{ server: Server; port: number }> {
    const server = createServer((socket) => {
      socket.on('data', () => socket.write(reply))
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    return { server, port: typeof address === 'object' && address !== null ? address.port : 0 }
  }

  /** The child: speak to the proxy port, check the answer, then exit with `code`. */
  function childFixture(code: number): string {
    const dir = temp('anvil-forwarder-child-')
    const path = join(dir, 'child.cjs')
    writeFileSync(
      path,
      [
        "const net = require('node:net')",
        'const socket = net.connect(Number(process.argv[2]), "127.0.0.1", () => socket.write("ping"))',
        'socket.on("data", (data) => {',
        '  if (String(data) !== "pong") process.exit(9)',
        '  socket.end()',
        `  process.exit(${code})`,
        '})',
        'socket.on("error", () => process.exit(8))',
      ].join('\n'),
    )
    return path
  }

  function forwarderScript(): string {
    const dir = temp('anvil-forwarder-script-')
    const path = join(dir, 'forwarder.mjs')
    writeFileSync(path, DISPATCH_FORWARDER_SOURCE)
    return path
  }

  test('it bridges the proxy port and exits with exactly the child status', async () => {
    const { server, port } = await echoServer('pong')
    try {
      const proxyPort = await (async () => {
        const probe = createServer()
        await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
        const address = probe.address()
        const chosen = typeof address === 'object' && address !== null ? address.port : 0
        await new Promise<void>((resolve) => probe.close(() => resolve()))
        return chosen
      })()
      const child = childFixture(7)
      await assert.rejects(
        run(process.execPath, [
          forwarderScript(),
          '--port',
          String(proxyPort),
          '--upstream',
          `tcp:127.0.0.1:${port}`,
          '--',
          process.execPath,
          child,
          String(proxyPort),
        ]),
        (error: unknown) => {
          const failure = error as { code?: number; stderr?: string }
          assert.equal(failure.code, 7, 'the forwarder exits with exactly the child status')
          assert.equal(failure.stderr, '')
          return true
        },
      )
    } finally {
      server.close()
    }
  })

  test('a unix-socket upstream is bridged on platforms that have one', {
    skip: process.platform === 'win32',
  }, async () => {
    const dir = temp('anvil-forwarder-unix-')
    const socketPath = join(dir, 'proxy.sock')
    const server = createServer((socket) => {
      socket.on('data', () => socket.write('pong'))
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      const proxyPort = await (async () => {
        const probe = createServer()
        await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
        const address = probe.address()
        const chosen = typeof address === 'object' && address !== null ? address.port : 0
        await new Promise<void>((resolve) => probe.close(() => resolve()))
        return chosen
      })()
      const result = await run(process.execPath, [
        forwarderScript(),
        '--port',
        String(proxyPort),
        '--upstream',
        `unix:${socketPath}`,
        '--',
        process.execPath,
        childFixture(0),
        String(proxyPort),
      ])
      assert.equal(result.stderr, '')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('a bad upstream is a usage error, before anything listens', async () => {
    await assert.rejects(
      run(process.execPath, [
        forwarderScript(),
        '--port',
        '41234',
        '--upstream',
        'http:x',
        '--',
        process.execPath,
        '-e',
        '0',
      ]),
      (error: unknown) => {
        assert.equal((error as { code?: number }).code, 2)
        return true
      },
    )
  })
})
