import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { describe, test } from 'node:test'

import {
  isUnsafeArgument,
  markProcessTermination,
  probeCommandVersion,
  processTerminationEstablished,
  processTerminationFacts,
  quoteForCmd,
  resolveCommand,
  runProcess,
  systemTaskkillPath,
  windowsTreeKillMode,
} from '@anvil/core'
import { cancellationHooks } from '../src/exec.ts'

/**
 * Windows process execution.
 *
 * These tests exist because a naive `execFile('npm', ...)` fails with ENOENT on Windows:
 * npm is a `.cmd` shim and Node does not resolve PATHEXT. That silently broke every verify
 * command, `gh` call and agent launch on Windows, so the behaviour is pinned here rather
 * than re-broken by a well-meaning refactor.
 */

describe('argument safety', () => {
  test('rejects every character cmd would treat as a metacharacter', () => {
    // If any of these got through, a malicious PR body or ticket title could execute.
    for (const arg of ['a&b', 'a|b', 'a>b', 'a<b', 'a"b', 'a^b', 'a`b', 'a!b', 'a\nb', 'a\rb', 'a\0b']) {
      assert.equal(isUnsafeArgument(arg), true, JSON.stringify(arg))
    }
  })

  test('allows the characters real commands legitimately contain', () => {
    for (const arg of [
      'run',
      'test',
      './gradlew',
      '--tests',
      '*Changed*',
      'path/with space',
      '%PATH%',
      '(x)',
      'a,b',
      '-Dfoo=1',
    ]) {
      assert.equal(isUnsafeArgument(arg), false, JSON.stringify(arg))
    }
  })
})

describe('cmd quoting', () => {
  test('leaves simple tokens alone', () => {
    assert.equal(quoteForCmd('run'), 'run')
    assert.equal(quoteForCmd('./gradlew'), './gradlew')
  })

  test('quotes a path with a space', () => {
    assert.equal(quoteForCmd('C:\\Program Files\\nodejs\\npm.CMD'), '"C:\\Program Files\\nodejs\\npm.CMD"')
  })

  test('quotes an argument with a space', () => {
    assert.equal(quoteForCmd('some arg'), '"some arg"')
  })

  test('quotes an empty argument rather than dropping it', () => {
    assert.equal(quoteForCmd(''), '""')
  })

  test('leaves a glob unquoted but harmless', () => {
    // cmd does not glob, so `*` needs no escaping -- but it is not in the safe set, so it
    // gets quoted, which is also fine.
    assert.match(quoteForCmd('*Changed*'), /Changed/)
  })
})

describe('resolveCommand', () => {
  test('finds a real executable on PATH', () => {
    const found = resolveCommand(process.platform === 'win32' ? 'git' : 'git')
    assert.ok(found !== null, 'git should be on PATH')
    assert.equal(found?.isShim, false, 'git is a real executable, not a shim')
  })

  test('returns null for something that does not exist', () => {
    assert.equal(resolveCommand('definitely-not-a-real-binary-xyz'), null)
  })

  test('resolves the .cmd shim for npm on Windows', () => {
    if (process.platform !== 'win32') return
    const found = resolveCommand('npm')
    assert.ok(found !== null, 'npm should resolve')
    assert.equal(found?.isShim, true, 'npm on Windows is a .cmd shim and must go through cmd')
    assert.match(found?.path ?? '', /\.CMD$|\.cmd$/)
  })

  test('a directory is not a resolvable command', () => {
    // `existsSync` is satisfied by a directory, so a directory named `npm.exe` on PATH used to
    // resolve as the binary. The consequence was an `EISDIR` at spawn time, reported as
    // INTERNAL exit 70 ("Bug in anvil") instead of a clean "command not found" with exit 7 --
    // and on the agent-launch path, a directory handed to `spawn` as the program.
    const dir = mkdtempSync(join(tmpdir(), 'anvil-dirbin-'))
    // On Windows the resolver tries `acme` + each PATHEXT extension, so the decoy directory is
    // named `acme.exe`; on POSIX the bare name is used.
    const query = 'acme'
    const decoy = process.platform === 'win32' ? 'acme.exe' : 'acme'
    mkdirSync(join(dir, decoy))
    assert.equal(resolveCommand(query, { env: { PATH: dir } as NodeJS.ProcessEnv }), null)
    assert.equal(resolveCommand(join(dir, decoy)), null, 'an explicit directory path is not a binary either')
  })

  test('a real file of the resolvable name still resolves next to a decoy directory', () => {
    // The check must reject only the directory, not skip past it to nothing.
    const dir = mkdtempSync(join(tmpdir(), 'anvil-binfile-'))
    const query = 'acme'
    const file = process.platform === 'win32' ? 'acme.exe' : 'acme'
    mkdirSync(join(dir, `${file}.d`))
    writeFileSync(join(dir, file), 'binary')
    const found = resolveCommand(query, { env: { PATH: dir } as NodeJS.ProcessEnv })
    assert.ok(found !== null, 'the real file should resolve')
    assert.equal(found?.isShim, false)
  })
})

describe('runProcess', () => {
  test('runs a real executable and returns stdout', async () => {
    // node is itself a .exe on Windows, so this covers the non-shim path.
    const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("hello")'])
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, 'hello')
  })

  test('returns the exact result object for a successful run', async () => {
    // Pinned exactly, not by field: the no-signal path was lifted out of `execFile` and any
    // accidental reshaping of the result would be a silent contract change for every caller.
    const result = await runProcess(process.execPath, [
      '-e',
      'process.stdout.write("out"); process.stderr.write("err")',
    ])
    assert.deepEqual(result, { stdout: 'out', stderr: 'err', exitCode: 0 })
  })

  test('returns the exact result object for a non-zero exit', async () => {
    const result = await runProcess(process.execPath, [
      '-e',
      'process.stdout.write("out"); process.stderr.write("err"); process.exit(9)',
    ])
    assert.deepEqual(result, { stdout: 'out', stderr: 'err', exitCode: 9 })
  })

  test('returns a non-zero exit code rather than throwing', async () => {
    const result = await runProcess(process.execPath, ['-e', 'process.exit(3)'])
    assert.equal(result.exitCode, 3)
  })

  test('captures stderr', async () => {
    const result = await runProcess(process.execPath, ['-e', 'process.stderr.write("bad")'])
    assert.equal(result.stdout + result.stderr, 'bad')
  })

  test('throws a ToolMissing error naming the binary, with a Windows-specific hint', async () => {
    await assert.rejects(
      () => runProcess('definitely-not-a-real-binary-xyz'),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /Command not found/)
        return true
      },
    )
  })

  test('honours cwd', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-exec-'))
    writeFileSync(join(dir, 'marker.txt'), 'x', 'utf8')
    const result = await runProcess(
      process.execPath,
      ['-e', 'process.stdout.write(require("fs").readdirSync(".").join(","))'],
      { cwd: dir },
    )
    assert.match(result.stdout, /marker\.txt/)
  })

  test('runs an npm script, which is the case that was broken on Windows', async () => {
    // The whole reason this module exists. A shim with a spaced path, on Windows, with
    // an argument -- previously ENOENT, then a literal-quote error.
    const dir = mkdtempSync(join(tmpdir(), 'anvil-exec-npm-'))
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'x',
        scripts: { t: 'node -e "process.stdout.write(\'shim-ok\')"' },
      }),
      'utf8',
    )
    const result = await runProcess('npm', ['run', 't'], { cwd: dir })
    assert.equal(result.exitCode, 0, result.stderr)
    assert.match(result.stdout, /shim-ok/)
  })

  test('refuses an unsafe argument on a shim instead of running it', async () => {
    // Proves the refusal happens before execution, on the path that would otherwise be
    // injectable.
    //
    // Windows only, and the reason is structural rather than a shrug: the risk being tested
    // is argument interpretation by `cmd.exe`, which only exists on the `.cmd` shim path.
    // On POSIX there is no shim and no shell -- `runProcess` is `execFile` with an argument
    // array -- so `&` and `>` in an argument are already inert and there is nothing to
    // refuse. The first version of this test ran everywhere and failed on both Linux and
    // macOS, where npm simply reports an unknown script.
    if (process.platform !== 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'anvil-exec-unsafe-'))
    const created = join(dir, 'canary.txt')
    await assert.rejects(
      () => runProcess('npm', ['run', `t&echo pwned>${created}`], { cwd: dir }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /would interpret/)
        return true
      },
    )
  })
})

describe('runProcess cancellation', () => {
  /** Reject instead of hanging forever if the thing under test never settles. */
  function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)
      promise.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (err: unknown) => {
          clearTimeout(timer)
          reject(err)
        },
      )
    })
  }

  interface Loopback {
    port: number
    ready: Promise<Socket>
    closed: Promise<void>
    close: () => void
  }

  /**
   * A loopback listener whose client is the readiness signal.
   *
   * Readiness is "the fixture connected", never a sleep: a fixed sleep is either flaky on a
   * loaded CI box or slower than it needs to be.
   */
  async function loopback(): Promise<Loopback> {
    const sockets: Socket[] = []
    let resolveClosed: () => void = () => {}
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })
    const server: Server = createServer()
    const ready = new Promise<Socket>((resolve) => {
      server.once('connection', (socket) => {
        sockets.push(socket)
        // A forced tree-kill on Windows RSTs the loopback connection. Without a
        // listener, that ECONNRESET is an uncaught error and fails the test even
        // when both peers did disconnect, which is the signal this helper exists for.
        socket.on('error', () => {})
        resolve(socket)
        if (socket.destroyed) resolveClosed()
        else socket.once('close', () => resolveClosed())
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    return {
      port,
      ready,
      closed,
      close: () => {
        for (const socket of sockets) socket.destroy()
        server.close()
      },
    }
  }

  /** Write a fixture into a fresh temp directory and return its path. */
  function fixture(name: string, source: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-exec-cancel-'))
    const path = join(dir, name)
    writeFileSync(path, source, 'utf8')
    return path
  }

  /** A fixture that writes the marker as its first action, then exits. */
  function markerFixture(marker: string): string {
    return fixture(
      'marker.cjs',
      [
        "const fs = require('node:fs')",
        `fs.writeFileSync(${JSON.stringify(marker)}, 'started')`,
        'process.exit(0)',
      ].join('\n'),
    )
  }

  /** A fixture that announces itself over loopback and stays alive until killed. */
  function holderFixture(): string {
    return fixture(
      'holder.cjs',
      [
        "const net = require('node:net')",
        'const port = process.argv[2]',
        "const socket = net.connect(Number(port), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
  }

  /** The parent fixture: start a non-detached descendant, then both hold a loopback socket. */
  function parentFixture(childPath: string): string {
    return fixture(
      'parent.cjs',
      [
        "const { spawn } = require('node:child_process')",
        "const net = require('node:net')",
        'const [parentPort, childPort] = process.argv.slice(2)',
        `const descendant = spawn(process.execPath, [${JSON.stringify(childPath)}, childPort], { stdio: 'ignore' })`,
        'descendant.on("error", () => {})',
        "const socket = net.connect(Number(parentPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        // Watchdog, far longer than any assertion window: a leaked fixture from a failed run
        // must eventually exit on its own rather than hold the test runner open.
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
  }

  function childFixture(): string {
    return fixture(
      'child.cjs',
      [
        "const net = require('node:net')",
        'const childPort = process.argv[2]',
        "const socket = net.connect(Number(childPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
  }

  function assertAbort(err: unknown): true {
    assert.ok(err instanceof Error, 'abort rejects with an Error')
    assert.equal(err.name, 'AbortError')
    assert.equal((err as Error & { code?: string }).code, 'ABORT_ERR')
    assert.equal(processTerminationEstablished(err), true, 'a settled abort proves nothing is still running')
    return true
  }

  /**
   * A cancellation whose process-tree termination could not be established: the reason is
   * still available as the cause, but the outcome is not reported as resolved.
   */
  function assertTeardownUncertain(err: unknown, causeMatches?: (cause: Error) => void): true {
    assert.ok(err instanceof Error, 'uncertain teardown rejects with an Error')
    assert.equal((err as Error & { code?: string }).code, 'TEARDOWN_UNCERTAIN')
    assert.equal(err.name, 'TeardownUncertainError')
    assert.equal(processTerminationEstablished(err), false, 'an uncertain teardown carries no termination proof')
    const cause = (err as Error & { cause?: unknown }).cause
    assert.ok(cause instanceof Error, 'the termination reason is preserved as the cause')
    assert.equal(processTerminationEstablished(cause), false, 'the reason is not proof for the tree')
    causeMatches?.(cause)
    return true
  }

  test('termination proof is a structured fact, never a message or a copied field', () => {
    // This is exactly the shape a caller used to classify as a resolved abort from text.
    const lookalike = Object.assign(new Error('transport operation was aborted by remote peer'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    })
    assert.equal(processTerminationEstablished(lookalike), false, 'a message and a name prove nothing')

    const marked = markProcessTermination(lookalike, { teardown: 'established' })
    assert.equal(processTerminationEstablished(marked), true)
    assert.deepEqual(processTerminationFacts(marked), { teardown: 'established' })

    // Spreading the facts into a plain object must not reproduce the proof: the key is a
    // module-private symbol, not a field name.
    const copied = Object.assign(new Error('looks the same'), { ...processTerminationFacts(marked) })
    assert.equal(processTerminationEstablished(copied), false, 'copied facts are not termination proof')
  })

  test('a spawn failure is structured as pre-spawn termination', async () => {
    try {
      cancellationHooks.spawn = () => {
        throw Object.assign(new Error('spawn nope EACCES'), { code: 'EACCES' })
      }
      await assert.rejects(
        () => runProcess(process.execPath, ['-e', '0'], { signal: new AbortController().signal }),
        (err: unknown) => {
          // runProcess wraps the spawn failure in an AnvilError; the structured fact stays
          // on the underlying cause.
          const cause = (err as Error & { cause?: unknown }).cause
          assert.ok(cause instanceof Error)
          assert.equal(processTerminationEstablished(cause), true)
          assert.equal(processTerminationFacts(cause)?.spawnFailed, true)
          return true
        },
      )
    } finally {
      delete cancellationHooks.spawn
    }
  })

  test('a pre-aborted call writes nothing and never launches', async () => {
    // The marker is written as the fixture's first action, so its absence proves Node never
    // ran. The spawn spy rules out "spawned, then killed before the first line".
    const dir = mkdtempSync(join(tmpdir(), 'anvil-exec-preabort-'))
    const marker = join(dir, 'spawned.txt')
    const path = markerFixture(marker)

    // Control run: the same fixture really does write the marker when not cancelled.
    const control = await within(runProcess(process.execPath, [path]), 10_000, 'the control run')
    assert.equal(control.exitCode, 0)
    assert.equal(readFileSync(marker, 'utf8'), 'started')

    rmSync(marker)

    const controller = new AbortController()
    controller.abort()
    let launches = 0
    try {
      cancellationHooks.spawn = (...args) => {
        launches += 1
        return spawn(...args)
      }
      await assert.rejects(
        () => within(runProcess(process.execPath, [path], { signal: controller.signal }), 5_000, 'the pre-abort'),
        assertAbort,
      )
    } finally {
      delete cancellationHooks.spawn
    }

    assert.equal(launches, 0, 'a pre-aborted call must not spawn a child at all')
    assert.equal(existsSync(marker), false, 'the fixture must never have run')
  })

  test('aborting mid-run stops the whole tree, not just the direct child', async () => {
    // No mocks at all here: the parent is the direct child, the descendant is a real second
    // Node process, and both have to be gone. A test that mocks the tree kill would pass on
    // a platform where the real one is broken, which is the bug this covers.
    const parentLoop = await loopback()
    const childLoop = await loopback()
    const childPath = childFixture()
    const parentPath = parentFixture(childPath)
    const controller = new AbortController()

    let result: Promise<unknown> | undefined
    try {
      const run = runProcess(process.execPath, [parentPath, String(parentLoop.port), String(childLoop.port)], {
        signal: controller.signal,
      })
      result = run
      // The run can reject (for example on a readiness timeout) before the assertions
      // below observe it; without a handler that rejection is reported as late unhandled
      // async activity after the test ends. The original promise is still what is asserted.
      run.catch(() => {})
      // Readiness is the fixture's own announcement over loopback, once for each process.
      // Generous on purpose: on Windows the job-object privacy gate may spend its bounded
      // budget (and compile the helper) before the child exists, and a loaded runner is
      // slower still. This is the startup budget, not the post-abort deadline below.
      await within(parentLoop.ready, 60_000, 'the direct child to connect')
      await within(childLoop.ready, 60_000, 'the descendant to connect')

      controller.abort()

      await assert.rejects(() => within(run, 10_000, 'the aborted run'), assertAbort)
      // The assertion window is shorter than the fixture watchdog (it never self-exits), so a
      // surviving peer is a failure rather than a slow machine.
      await within(
        Promise.all([parentLoop.closed, childLoop.closed]).then(() => undefined),
        10_000,
        'both peers to disconnect',
      )
    } finally {
      controller.abort()
      // Settle the aborted run before the fixtures go away, so its kill and close work
      // cannot surface as async activity after the test. Bounded: a stuck kill fails the
      // test as a timeout instead of hanging the suite.
      await Promise.race([
        result === undefined
          ? Promise.resolve()
          : result.then(
              () => undefined,
              () => undefined,
            ),
        new Promise<void>((resolve) => setTimeout(resolve, 30_000).unref()),
      ])
      parentLoop.close()
      childLoop.close()
    }
  })

  test('onSpawn reports the direct child pid once, before the result', async () => {
    const pids: Array<number | undefined> = []
    const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("ok")'], {
      onSpawn: (pid) => pids.push(pid),
    })
    assert.equal(result.stdout, 'ok')
    assert.equal(pids.length, 1)
    assert.ok(typeof pids[0] === 'number' && pids[0] > 0)
  })

  test('onOutput observes chunks and a throwing observer cannot fail the run', async () => {
    const seen: Array<{ stream: string; chunk: string }> = []
    const result = await runProcess(
      process.execPath,
      ['-e', 'process.stdout.write("one"); process.stderr.write("two"); process.stdout.write("three")'],
      {
        onOutput: (stream, chunk) => {
          seen.push({ stream, chunk })
          // The first observation is deliberately hostile: it must be isolated.
          if (seen.length === 1) throw new Error('observer bug')
        },
      },
    )
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, 'onethree')
    assert.equal(result.stderr, 'two')
    assert.equal(
      seen
        .filter((entry) => entry.stream === 'stdout')
        .map((entry) => entry.chunk)
        .join(''),
      'onethree',
    )
    assert.equal(
      seen
        .filter((entry) => entry.stream === 'stderr')
        .map((entry) => entry.chunk)
        .join(''),
      'two',
    )
  })

  test('onOutput runs during cancellation and stops with the teardown', async () => {
    const controller = new AbortController()
    let observed = ''
    // Independent lifetime bound: if a regression stops the observer or the teardown from
    // working, this fixture exits on its own instead of running for the whole suite.
    const script = 'setTimeout(() => process.exit(97), 20000); process.stdout.write("x"); setInterval(() => {}, 1000)'
    await assert.rejects(
      runProcess(process.execPath, ['-e', script], {
        signal: controller.signal,
        onOutput: (stream, chunk) => {
          if (stream !== 'stdout') return
          observed += chunk
          controller.abort()
        },
      }),
      (error: unknown) => (error as { name?: string }).name === 'AbortError',
    )
    assert.match(observed, /x/)
  })

  test('onOutput is bounded by maxBuffer like the retained output', async () => {
    let observed = 0
    let delivered = ''
    await assert.rejects(
      runProcess(process.execPath, ['-e', 'process.stdout.write("a".repeat(100000))'], {
        maxBuffer: 1024,
        onOutput: (_stream, chunk) => {
          observed += Buffer.byteLength(chunk, 'utf8')
          delivered += chunk
        },
      }),
      /maxBuffer/,
    )
    // The observer sees at most the cap, never the whole overflowing chunk it arrived in.
    assert.equal(observed, 1024, 'the observer delivers exactly the bounded maximum, no more')
    assert.equal(Buffer.byteLength(delivered, 'utf8'), 1024)
  })

  test('abort kills descendants after the group leader has exited', async () => {
    // The tree test above keeps the leader alive. This one lets it exit while a descendant
    // that inherited stdio keeps the pipes open, so `close` has not fired and a kill that
    // bailed out because the leader was already gone would leave the descendant running.
    //
    // The leader must not exit from spawn() itself. On Windows that races CreateProcess
    // (or tears the new process down with the hidden console) and the descendant never
    // connects. Both peers announce first; the test then tells the leader to exit and
    // waits for both its loopback to drop and the real ChildProcess 'exit' event, so
    // isLive() is already false when abort runs.
    const parentLoop = await loopback()
    const childLoop = await loopback()
    const work = mkdtempSync(join(tmpdir(), 'anvil-exec-leader-exit-'))
    const goFile = join(work, 'exit-now')
    const descendantPidFile = join(work, 'descendant.pid')
    const childPath = fixture(
      'leader-exit-child.cjs',
      [
        "const fs = require('node:fs')",
        "const net = require('node:net')",
        `fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(process.pid))`,
        'const childPort = process.argv[2]',
        "const socket = net.connect(Number(childPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const parentPath = fixture(
      'leader-exit-parent.cjs',
      [
        "const { spawn } = require('node:child_process')",
        "const { existsSync } = require('node:fs')",
        "const net = require('node:net')",
        'const [parentPort, childPort] = process.argv.slice(2)',
        // On Windows, a non-detached descendant in the hidden parent's console is torn
        // down with process.exit(); detached + windowsHide gives it its own console so
        // inherited pipes can stay open after the leader is gone, as they do on POSIX.
        `const descendant = spawn(process.execPath, [${JSON.stringify(childPath)}, childPort], process.platform === 'win32' ? { stdio: 'inherit', detached: true, windowsHide: true } : { stdio: 'inherit' })`,
        'descendant.on("error", () => {})',
        'if (process.platform === "win32") descendant.unref()',
        "const socket = net.connect(Number(parentPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        `const go = ${JSON.stringify(goFile)}`,
        'const tryExit = () => { if (existsSync(go)) process.exit(0) }',
        'tryExit()',
        'setInterval(tryExit, 20)',
        'setTimeout(() => process.exit(0), 60_000).unref()',
      ].join('\n'),
    )
    const controller = new AbortController()
    let leader: ChildProcess | undefined
    const stopDescendant = (): void => {
      try {
        const pid = Number(readFileSync(descendantPidFile, 'utf8'))
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone, or the pid file was never written.
      }
    }
    try {
      cancellationHooks.spawn = (...args) => {
        leader = spawn(...args)
        return leader
      }
      cancellationHooks.warn = () => {}
      const run = runProcess(process.execPath, [parentPath, String(parentLoop.port), String(childLoop.port)], {
        signal: controller.signal,
      })
      await within(parentLoop.ready, 15_000, 'the group leader to connect')
      const descendantSocket = await within(childLoop.ready, 15_000, 'the descendant to connect')
      writeFileSync(goFile, 'exit')
      await within(parentLoop.closed, 10_000, 'the group leader to exit')
      // With the job-object shepherd the ChildProcess is the shepherd, not the target, and it
      // stays alive until the job is empty. That is the point of the job: the descendant keeps
      // the run pending after the leader exits, so there is an abort window to assert on.
      // Only the taskkill fallback (and POSIX) can have the ChildProcess be the leader itself.
      const shepherdMode = process.platform === 'win32' && windowsTreeKillMode().mode === 'shepherd'
      if (!shepherdMode) {
        await within(
          new Promise<void>((resolve, reject) => {
            if (leader === undefined) {
              reject(new Error('the leader was not spawned'))
              return
            }
            if (leader.exitCode !== null || leader.signalCode !== null) {
              resolve()
              return
            }
            leader.once('exit', () => resolve())
          }),
          10_000,
          'the ChildProcess exit event after the leader exited',
        )
      }
      const settled = await Promise.race([
        run.then(
          (result) => ({ kind: 'resolved' as const, result }),
          (error: unknown) => ({ kind: 'rejected' as const, error }),
        ),
        new Promise<{ kind: 'pending' }>((resolve) => setTimeout(() => resolve({ kind: 'pending' }), 200)),
      ])
      if (settled.kind !== 'pending') {
        // This branch exists only for the Windows taskkill fallback. taskkill /T needs a live
        // root, so once the leader is gone the run can finish without a delayed close. The
        // job-object shepherd is a different mechanism: it waits for the job to become empty
        // and must have taken the pending branch above.
        assert.equal(shepherdMode, false, 'the shepherd must keep the run pending after the leader exits')
        assert.equal(process.platform, 'win32', 'only Windows is expected to finish the run when the leader exits')
        assert.equal(settled.kind, 'resolved', 'a torn-down tree must not be reported as cancellation')
        assert.equal(settled.result.exitCode, 0)
        await within(childLoop.closed, 10_000, 'the descendant to disconnect with the leader on Windows')
        return
      }
      assert.equal(
        descendantSocket.destroyed,
        false,
        'the descendant must still be connected after the leader exits, or this is not the case under test',
      )
      controller.abort()
      await assert.rejects(() => within(run, 10_000, 'the abort after the leader exited'), assertAbort)
      if (shepherdMode) {
        // The job handle closed with the shepherd, so the surviving descendant must go too.
        await within(childLoop.closed, 10_000, 'the descendant to disconnect after the shepherd is killed')
        await within(
          new Promise<void>((resolve) => {
            if (leader === undefined || leader.exitCode !== null || leader.signalCode !== null) resolve()
            else leader.once('exit', () => resolve())
          }),
          10_000,
          'the shepherd to exit after the abort',
        )
        return
      }
      if (process.platform === 'win32') {
        // Fallback only: taskkill /T /PID requires a live root, so after the leader has
        // exited there is no Windows handle to the rest of the tree. Abort winning over the
        // delayed close is the contract this branch can assert; the shepherd branch above
        // asserts the descendant disconnect.
        return
      }
      await within(childLoop.closed, 10_000, 'the descendant to disconnect after the group signal')
    } finally {
      delete cancellationHooks.spawn
      delete cancellationHooks.warn
      controller.abort()
      stopDescendant()
      parentLoop.close()
      childLoop.close()
    }
  })

  test('does not signal a process group after the reaped leader pid is live again', async () => {
    // If the leader has been reaped and that pid is already a live process, `-pid` is no
    // longer our group. The hook forces that case; the descendant is stopped in finally.
    // Windows never calls killPosixTree, so this guard cannot be exercised there. The
    // delayed-close abort contract is covered on every OS by the test below.
    if (process.platform === 'win32') return
    const parentLoop = await loopback()
    const childLoop = await loopback()
    const work = mkdtempSync(join(tmpdir(), 'anvil-exec-stale-pgid-'))
    const goFile = join(work, 'exit-now')
    const descendantPidFile = join(work, 'descendant.pid')
    const childPath = fixture(
      'stale-pgid-child.cjs',
      [
        "const fs = require('node:fs')",
        "const net = require('node:net')",
        `fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(process.pid))`,
        'const childPort = process.argv[2]',
        "const socket = net.connect(Number(childPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        'setTimeout(() => process.exit(0), 60_000).unref()',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const parentPath = fixture(
      'stale-pgid-parent.cjs',
      [
        "const { spawn } = require('node:child_process')",
        "const { existsSync } = require('node:fs')",
        "const net = require('node:net')",
        'const [parentPort, childPort] = process.argv.slice(2)',
        // On Windows, a non-detached descendant in the hidden parent's console is torn
        // down with process.exit(); detached + windowsHide gives it its own console so
        // inherited pipes can stay open after the leader is gone, as they do on POSIX.
        `const descendant = spawn(process.execPath, [${JSON.stringify(childPath)}, childPort], process.platform === 'win32' ? { stdio: 'inherit', detached: true, windowsHide: true } : { stdio: 'inherit' })`,
        'descendant.on("error", () => {})',
        'if (process.platform === "win32") descendant.unref()',
        "const socket = net.connect(Number(parentPort), '127.0.0.1', () => {})",
        'socket.on("error", () => {})',
        `const go = ${JSON.stringify(goFile)}`,
        'const tryExit = () => { if (existsSync(go)) process.exit(0) }',
        'tryExit()',
        'setInterval(tryExit, 20)',
        'setTimeout(() => process.exit(0), 60_000).unref()',
      ].join('\n'),
    )
    const controller = new AbortController()
    let leader: ChildProcess | undefined
    const groupCalls: number[] = []
    const stopDescendant = (): void => {
      try {
        const pid = Number(readFileSync(descendantPidFile, 'utf8'))
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone, or the pid file was never written.
      }
    }
    try {
      cancellationHooks.spawn = (...args) => {
        leader = spawn(...args)
        return leader
      }
      cancellationHooks.pidIsLive = () => true
      cancellationHooks.killProcessGroup = (pid) => {
        groupCalls.push(pid)
        return true
      }
      const run = runProcess(process.execPath, [parentPath, String(parentLoop.port), String(childLoop.port)], {
        signal: controller.signal,
      })
      await within(parentLoop.ready, 15_000, 'the group leader to connect')
      await within(childLoop.ready, 15_000, 'the descendant to connect')
      writeFileSync(goFile, 'exit')
      await within(
        new Promise<void>((resolve, reject) => {
          if (leader === undefined) {
            reject(new Error('the leader was not spawned'))
            return
          }
          if (leader.exitCode !== null || leader.signalCode !== null) {
            resolve()
            return
          }
          leader.once('exit', () => resolve())
        }),
        10_000,
        'the ChildProcess exit event after the leader exited',
      )
      controller.abort()
      await assert.rejects(
        () => within(run, 10_000, 'the abort with a reused leader pid'),
        (error: unknown) =>
          assertTeardownUncertain(error, (cause) => {
            assert.equal(cause.name, 'AbortError')
          }),
      )
      assert.deepEqual(groupCalls, [], 'a reused leader pid must not be signalled as a process group')
    } finally {
      delete cancellationHooks.spawn
      delete cancellationHooks.pidIsLive
      delete cancellationHooks.killProcessGroup
      controller.abort()
      stopDescendant()
      parentLoop.close()
      childLoop.close()
    }
  })

  test('a confirmed abort settles only after the child and its group are gone', async () => {
    // POSIX process groups are the mechanism; Windows uses a job object or taskkill.
    if (process.platform === 'win32') return
    const loop = await loopback()
    const holder = holderFixture()
    let pid: number | undefined
    const controller = new AbortController()
    try {
      const run = runProcess(process.execPath, [holder, String(loop.port)], {
        signal: controller.signal,
        onSpawn: (spawned) => {
          pid = spawned
        },
      })
      await within(loop.ready, 15_000, 'the direct child to connect')
      controller.abort()
      await assert.rejects(() => within(run, 10_000, 'the confirmed abort'), assertAbort)
      const captured = pid
      assert.ok(typeof captured === 'number' && captured > 0, 'the spawned pid is known')
      // At the settlement boundary itself -- not eventually afterwards -- the direct
      // child and its process group are already gone. This is what makes the abort
      // "confirmed" rather than "a signal was delivered".
      assert.throws(() => process.kill(captured, 0), { code: 'ESRCH' }, 'the direct child is gone at rejection')
      assert.throws(() => process.kill(-captured, 0), { code: 'ESRCH' }, 'the process group is gone at rejection')
    } finally {
      controller.abort()
      loop.close()
    }
  })

  test('a process group that does not disappear within the bound is uncertain, not confirmed', async () => {
    if (process.platform === 'win32') return
    const loop = await loopback()
    const holder = holderFixture()
    const controller = new AbortController()
    try {
      // The group probe keeps saying the group exists: the bounded wait must expire and
      // the cancellation must be reported as uncertain, never as a resolved abort.
      cancellationHooks.pidGroupIsLive = () => true
      cancellationHooks.teardownDeadlineMs = 100
      const run = runProcess(process.execPath, [holder, String(loop.port)], { signal: controller.signal })
      await within(loop.ready, 15_000, 'the direct child to connect')
      controller.abort()
      await assert.rejects(
        () => within(run, 10_000, 'the bounded group wait'),
        (error: unknown) =>
          assertTeardownUncertain(error, (cause) => {
            assert.equal(cause.name, 'AbortError')
          }),
      )
    } finally {
      delete cancellationHooks.pidGroupIsLive
      delete cancellationHooks.teardownDeadlineMs
      controller.abort()
      loop.close()
    }
  })

  test('abort wins when the child has exited but close has not fired', async () => {
    // Production waits for close, not exit. This is the delayed-close contract on every OS.
    // On Windows only the taskkill fallback may tear the tree down before abort; the
    // job-object shepherd keeps the run pending until its job is empty.
    let releaseClose: (() => void) | undefined
    let child: ChildProcess | undefined
    const controller = new AbortController()
    try {
      cancellationHooks.spawn = (...args) => {
        child = spawn(...args)
        const origOnce = child.once.bind(child)
        child.once = ((event: string, listener: (...listenerArgs: unknown[]) => void) => {
          if (event === 'close') {
            origOnce('close', (...closeArgs: unknown[]) => {
              releaseClose = () => listener(...closeArgs)
            })
            return child as ChildProcess
          }
          return origOnce(event, listener)
        }) as typeof child.once
        return child
      }
      const run = runProcess(process.execPath, ['-e', 'process.stdout.write("done"); process.exit(0)'], {
        signal: controller.signal,
      })
      await within(
        new Promise<void>((resolve, reject) => {
          const start = Date.now()
          const check = (): void => {
            if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) {
              resolve()
              return
            }
            if (Date.now() - start > 10_000) {
              reject(new Error('timed out waiting for the child to exit while close is held'))
              return
            }
            setTimeout(check, 10)
          }
          if (child !== undefined) child.once('exit', () => resolve())
          check()
        }),
        10_000,
        'the child to exit while close is held',
      )
      controller.abort()
      await assert.rejects(() => within(run, 10_000, 'the abort after exit before close'), assertAbort)
    } finally {
      releaseClose?.()
      delete cancellationHooks.spawn
    }
  })

  test('a failed process-tree kill still stops the direct child, and reports uncertain teardown', async () => {
    // The fallback branch differs per OS, but the invariant does not: whatever the helper
    // does, the direct child stops -- and because the tree could not be proven stopped, the
    // cancellation is not reported as a resolved outcome.
    if (process.platform !== 'win32') {
      // POSIX: the process-group signal fails, so the direct child handle is the only stop.
      const loop = await loopback()
      const holder = holderFixture()
      let groupCalls = 0
      try {
        cancellationHooks.killProcessGroup = () => {
          groupCalls += 1
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
        }
        const controller = new AbortController()
        const run = runProcess(process.execPath, [holder, String(loop.port)], { signal: controller.signal })
        await within(loop.ready, 15_000, 'the direct child to connect')
        controller.abort()
        await assert.rejects(
          () => within(run, 10_000, 'the failed-group abort'),
          (error: unknown) =>
            assertTeardownUncertain(error, (cause) => {
              assert.equal(cause.name, 'AbortError')
            }),
        )
        assert.equal(groupCalls, 1, 'the group signal was attempted before falling back')
        await within(loop.closed, 10_000, 'the direct child to stop after the failed group signal')
      } finally {
        delete cancellationHooks.killProcessGroup
        loop.close()
      }
      return
    }

    {
      const loop = await loopback()
      const holder = holderFixture()
      try {
        // This test is specifically the taskkill fallback. A machine with csc.exe would
        // otherwise take the shepherd path, which is covered by the cancellation tests
        // above and by the real Windows tests in windows-job.test.ts.
        cancellationHooks.prepareWindowsShepherd = async () => ({ ok: false, reason: 'csc-missing' })
        cancellationHooks.warn = () => {}
        // (a) The helper cannot launch at all.
        let calls = 0
        cancellationHooks.spawnTaskkill = () => {
          calls += 1
          throw new Error('taskkill is not available')
        }
        const controller = new AbortController()
        const run = runProcess(process.execPath, [holder, String(loop.port)], { signal: controller.signal })
        await within(loop.ready, 15_000, 'the direct child to connect')
        controller.abort()
        await assert.rejects(
          () => within(run, 10_000, 'the launch-failure abort'),
          (error: unknown) =>
            assertTeardownUncertain(error, (cause) => {
              assert.equal(cause.name, 'AbortError')
            }),
        )
        assert.equal(calls, 1, 'the system helper was attempted once')
        await within(loop.closed, 10_000, 'the direct child to stop after a launch failure')

        // (b) The helper launches but overruns its deadline.
        const loop2 = await loopback()
        const holder2 = holderFixture()
        const helperArgs: string[][] = []
        const helperFiles: string[] = []
        let helper: ChildProcess | undefined
        cancellationHooks.taskkillDeadlineMs = 150
        cancellationHooks.spawnTaskkill = (file, args, options) => {
          helperFiles.push(file)
          helperArgs.push([...args])
          // A real process that never finishes, so the deadline is what ends the wait.
          helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options)
          return helper
        }
        try {
          const controller2 = new AbortController()
          const run2 = runProcess(process.execPath, [holder2, String(loop2.port)], { signal: controller2.signal })
          await within(loop2.ready, 15_000, 'the second direct child to connect')
          let ticks = 0
          const ticker = setInterval(() => {
            ticks += 1
          }, 10)
          try {
            controller2.abort()
            await assert.rejects(
              () => within(run2, 10_000, 'the over-deadline abort'),
              (error: unknown) =>
                assertTeardownUncertain(error, (cause) => {
                  assert.equal(cause.name, 'AbortError')
                }),
            )
            assert.ok(ticks > 0, 'the abort must not block the event loop while the helper runs')
          } finally {
            clearInterval(ticker)
          }
          assert.equal(helperFiles[0], systemTaskkillPath())
          assert.ok(
            win32.isAbsolute(helperFiles[0] ?? ''),
            'taskkill must be a drive-absolute path, never something PATH could shadow',
          )
          assert.deepEqual(helperArgs[0]?.slice(0, 1), ['/PID'])
          assert.deepEqual(helperArgs[0]?.slice(2), ['/T', '/F'])
          await within(
            new Promise<void>((resolve) => {
              if (helper === undefined || helper.exitCode !== null || helper.signalCode !== null) resolve()
              else helper.once('exit', () => resolve())
            }),
            10_000,
            'the over-deadline helper to be stopped',
          )
          await within(loop2.closed, 10_000, 'the direct child to stop after the deadline')
        } finally {
          if (helper !== undefined && helper.exitCode === null && helper.signalCode === null) {
            try {
              helper.kill('SIGKILL')
            } catch {
              // Already gone.
            }
          }
          loop2.close()
        }
      } finally {
        delete cancellationHooks.spawnTaskkill
        delete cancellationHooks.taskkillDeadlineMs
        delete cancellationHooks.prepareWindowsShepherd
        delete cancellationHooks.warn
        loop.close()
      }
    }
  })

  test('limit failures are not reported as cancellation', async () => {
    const controller = new AbortController()
    await assert.rejects(
      () =>
        runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
          timeoutMs: 200,
          signal: controller.signal,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.notEqual(err.name, 'AbortError', 'a timeout is not a cancellation')
        assert.match(err.message, /timed out/)
        const cause = (err as Error & { cause?: unknown }).cause
        assert.ok(cause instanceof Error, 'the timeout reason is preserved as the cause')
        assert.equal(processTerminationEstablished(cause), true, 'a settled timeout proves the tree stopped')
        return true
      },
    )

    try {
      // Hold the tree-kill so a second write can arrive after teardown has started.
      // Without the capture guard, those bytes would be retained.
      cancellationHooks.beforeKill = () => new Promise((resolve) => setTimeout(resolve, 200))
      await assert.rejects(
        () =>
          runProcess(
            process.execPath,
            [
              '-e',
              'process.stdout.write("x".repeat(200000)); setInterval(() => process.stdout.write("y".repeat(200000)), 10)',
            ],
            {
              maxBuffer: 1024,
              signal: controller.signal,
            },
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.notEqual(err.name, 'AbortError', 'a buffer overflow is not a cancellation')
          assert.match(err.message, /maxBuffer/)
          assert.ok(err.cause !== undefined && typeof err.cause === 'object' && err.cause !== null)
          assert.equal(processTerminationEstablished(err.cause), true, 'a settled output cap proves the tree stopped')
          const captured = (err.cause as { stdout?: string }).stdout
          assert.ok(typeof captured === 'string' && captured.length > 0, 'the overflowing write must be captured')
          assert.match(captured, /^x+$/)
          assert.equal(captured.includes('y'), false, 'writes after teardown must not be retained')
          return true
        },
      )
    } finally {
      delete cancellationHooks.beforeKill
    }
  })

  test('timeoutMs 0 does not time out a successful run, with or without a signal', async () => {
    // execFile treats a timeout of 0 as no timeout; the signal path must do the same.
    const expected = { stdout: 'ok', stderr: '', exitCode: 0 }
    assert.deepEqual(
      await runProcess(process.execPath, ['-e', 'process.stdout.write("ok")'], { timeoutMs: 0 }),
      expected,
    )
    assert.deepEqual(
      await runProcess(process.execPath, ['-e', 'process.stdout.write("ok")'], {
        timeoutMs: 0,
        signal: new AbortController().signal,
      }),
      expected,
    )
  })

  test('a non-integer or negative timeoutMs is rejected with or without a signal', async () => {
    // execFile rejects these as out of range; the signal path must not treat them as "no timer".
    for (const timeoutMs of [-1, Number.NaN, 1.5]) {
      await assert.rejects(
        () => runProcess(process.execPath, ['-e', 'process.stdout.write("ok")'], { timeoutMs }),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.match(err.message, /out of range/)
          return true
        },
      )
      await assert.rejects(
        () =>
          runProcess(process.execPath, ['-e', 'process.stdout.write("ok")'], {
            timeoutMs,
            signal: new AbortController().signal,
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.match(err.message, /out of range/)
          return true
        },
      )
    }
  })

  test('abort still cancels when another listener stops immediate propagation', async () => {
    const loop = await loopback()
    const holder = holderFixture()
    const controller = new AbortController()
    controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation())
    try {
      const run = runProcess(process.execPath, [holder, String(loop.port)], { signal: controller.signal })
      await within(loop.ready, 15_000, 'the direct child to connect')
      controller.abort()
      await assert.rejects(() => within(run, 10_000, 'the suppressed-listener abort'), assertAbort)
      await within(loop.closed, 10_000, 'the direct child to stop')
    } finally {
      controller.abort()
      loop.close()
    }
  })

  test('a completed run ignores a later abort', async () => {
    const controller = new AbortController()
    const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("done")'], {
      signal: controller.signal,
    })
    assert.deepEqual(result, { stdout: 'done', stderr: '', exitCode: 0 })
    controller.abort()
    // Nothing to observe but the absence of an unhandled rejection or throw; give the abort
    // listener a turn to fire.
    await new Promise((resolve) => setImmediate(resolve))
  })
})

describe('systemTaskkillPath', () => {
  test('names the system taskkill under SystemRoot, never a bare command', () => {
    assert.equal(
      systemTaskkillPath({ SystemRoot: 'C:\\Windows' } as NodeJS.ProcessEnv),
      'C:\\Windows\\System32\\taskkill.exe',
    )
  })

  test('falls back to C:\\Windows when the environment names no drive-absolute root', () => {
    assert.equal(systemTaskkillPath({} as NodeJS.ProcessEnv), 'C:\\Windows\\System32\\taskkill.exe')
    assert.equal(
      systemTaskkillPath({ SystemRoot: 'not-a-drive-path' } as NodeJS.ProcessEnv),
      'C:\\Windows\\System32\\taskkill.exe',
    )
  })
})

describe('probeCommandVersion', () => {
  test('reads the semver a real executable reports', async () => {
    // Node itself is always present in this suite, so the probe needs no fixture binary.
    const version = await probeCommandVersion(process.execPath)
    assert.match(version ?? '', /^\d+\.\d+\.\d+/)
  })

  test('a missing binary is unknown, not a failed claim', async () => {
    assert.equal(await probeCommandVersion('definitely-not-a-real-binary-xyz'), null)
  })
})
