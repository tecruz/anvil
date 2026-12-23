/**
 * OS containment for an Office dispatch launch (ADR-0030, ADR-0033 slice 3).
 *
 * A dispatched agent runs only inside an OS sandbox: bubblewrap with a private network
 * namespace on Linux, `sandbox-exec` with a deny-default profile on macOS. Windows is
 * refused outright -- it has no demonstrated containment -- rather than half-sandboxed.
 *
 * The sandbox has no route to the network. The child's only exit is a loopback TCP port
 * served by the CLI-owned forwarder ([`dispatch-forwarder.ts`](./dispatch-forwarder.ts)),
 * which bridges to the unix socket of the host-side proxy; that proxy is the one place
 * that allowlists the model host. Only the socket crosses the boundary.
 *
 * This module answers "may this platform contain a launch?", builds the argv it uses and
 * names every known refusal with a stable code. The supervised launch itself lives in
 * [`dispatch-launch.ts`](./dispatch-launch.ts) and is assembled by
 * [`dispatch-runtime.ts`](./dispatch-runtime.ts).
 */

import { isAbsolute } from 'node:path'
import { runProcess } from '@anvil/core'

/** The file the forwarder is written as, inside the CLI-owned bridge directory. */
export const DISPATCH_FORWARDER_FILE = 'forwarder.mjs'
/** The host proxy's socket, inside the same bridge directory. */
export const DISPATCH_PROXY_SOCKET_FILE = 'proxy.sock'

export type DispatchSandbox = 'bubblewrap' | 'sandbox-exec'

/**
 * Every known containment refusal, as a stable value an operator or a test can match.
 *
 * The human-readable `reason` beside it is bounded explanation, not the contract: the code
 * is what distinguishes "no bubblewrap" from "no user namespaces" from "no proxy".
 */
export type DispatchContainmentCode =
  | 'platform-windows-unsupported'
  | 'platform-unsupported'
  | 'bubblewrap-unavailable'
  | 'user-namespaces-unavailable'
  | 'model-proxy-unavailable'
  | 'sandbox-exec-unavailable'

export type DispatchContainment =
  | {
      ok: true
      platform: NodeJS.Platform
      sandbox: DispatchSandbox
      network: 'private-proxy'
      reason: null
      code: null
    }
  | {
      ok: false
      platform: NodeJS.Platform | string
      sandbox: null
      network: null
      reason: string
      code: DispatchContainmentCode
    }

/**
 * The effective answer a launch can rely on: containment plus whether this platform's
 * launch path is actually implemented.
 *
 * A successful `sandbox-exec` probe is not a launch. macOS has capability detection but no
 * deny-default profile wired to a command, so it stays unavailable with its own code
 * instead of inheriting the probe's success.
 */
export interface DispatchLaunchAvailability {
  available: boolean
  code: string
  reason: string | null
}

/**
 * The effective answer a launch can rely on: containment, an implemented launch path and
 * a verified permission-event contract.
 *
 * The default is fail-closed. A caller may say the contract is verified only when it has
 * evidence; the production wiring never does while the pinned contract is unverified.
 */
export function dispatchLaunchAvailability(
  containment: DispatchContainment,
  platform: NodeJS.Platform = process.platform,
  options: { permissionContractVerified?: boolean } = {},
): DispatchLaunchAvailability {
  if (!containment.ok) return { available: false, code: containment.code, reason: containment.reason }
  if (platform !== 'linux') {
    return {
      available: false,
      code: 'sandbox-profile-not-implemented',
      reason: `Containment was detected on ${platform}, but the ${containment.sandbox} launch profile is not implemented yet.`,
    }
  }
  if (options.permissionContractVerified !== true) {
    // Containment may be fully available; the supervised permission-wait behavior is not.
    return {
      available: false,
      code: 'permission-event-contract-unverified',
      reason:
        'OS containment is available, but the pinned OpenCode 2.3.0 permission-event contract is unverified, so a supervised launch stays gated.',
    }
  }
  return { available: true, code: 'available', reason: null }
}

/** What the capability check observed. Injected so the decision is testable everywhere. */
export interface DispatchContainmentProbes {
  platform: NodeJS.Platform | string
  /** Linux: `bwrap` runs and reports a version. */
  bubblewrap: boolean
  /** Linux: bubblewrap can create an unprivileged user namespace. */
  userNamespaces: boolean
  /** macOS: `sandbox-exec` exists and accepts a deny-default profile. */
  sandboxExec: boolean
  /** The CLI-owned model-host proxy can be started and reached from the sandbox. */
  modelProxy: boolean
}

function refuse(
  platform: NodeJS.Platform | string,
  code: DispatchContainmentCode,
  reason: string,
): DispatchContainment {
  return { ok: false, platform, sandbox: null, network: null, reason, code }
}

/**
 * Decide whether a launch may be contained on this platform.
 *
 * Every refusal names the missing restriction, never a vague "unsupported": the operator
 * has to be able to fix it or accept it. A missing proxy refuses a launch on a platform
 * whose sandbox is otherwise available, because the network restriction is part of
 * containment, not an optional extra.
 */
export function dispatchContainment(probes: DispatchContainmentProbes): DispatchContainment {
  if (probes.platform === 'win32') {
    return refuse(
      'win32',
      'platform-windows-unsupported',
      'Office dispatch cannot launch on Windows: no OS containment has been demonstrated (ADR-0033).',
    )
  }
  if (probes.platform === 'linux') {
    if (!probes.bubblewrap) {
      return refuse('linux', 'bubblewrap-unavailable', 'bubblewrap is not installed or cannot run.')
    }
    if (!probes.userNamespaces) {
      return refuse(
        'linux',
        'user-namespaces-unavailable',
        'unprivileged user namespaces are unavailable, so bubblewrap cannot isolate the launch.',
      )
    }
    if (!probes.modelProxy) {
      return refuse('linux', 'model-proxy-unavailable', 'the model-host proxy is not available.')
    }
    return {
      ok: true,
      platform: 'linux',
      sandbox: 'bubblewrap',
      network: 'private-proxy',
      reason: null,
      code: null,
    }
  }
  if (probes.platform === 'darwin') {
    if (!probes.sandboxExec) {
      return refuse('darwin', 'sandbox-exec-unavailable', 'sandbox-exec cannot apply the deny-default profile.')
    }
    if (!probes.modelProxy) {
      return refuse('darwin', 'model-proxy-unavailable', 'the model-host proxy is not available.')
    }
    return {
      ok: true,
      platform: 'darwin',
      sandbox: 'sandbox-exec',
      network: 'private-proxy',
      reason: null,
      code: null,
    }
  }
  return refuse(
    probes.platform,
    'platform-unsupported',
    'Office dispatch has no demonstrated containment on this platform.',
  )
}

/** Run one probe command. Injected, so no test has to depend on the host's tools. */
export type DispatchProbeRun = (file: string, args: readonly string[]) => Promise<{ exitCode: number | null }>

export interface ProbeDispatchContainmentOptions {
  platform?: NodeJS.Platform
  run?: DispatchProbeRun
  /** The caller's already-started, reachable proxy check. */
  modelProxy?: boolean
}

/**
 * Probe the host for the containment a launch needs.
 *
 * On Windows nothing is executed: the refusal is a policy answer, not a failed probe.
 * On Linux the version probe runs first, and the user-namespace probe is a real
 * sandboxed no-op -- the same thing a launch would rely on.
 */
export async function probeDispatchContainment(
  options: ProbeDispatchContainmentOptions = {},
): Promise<DispatchContainment> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    return dispatchContainment({
      platform,
      bubblewrap: false,
      userNamespaces: false,
      sandboxExec: false,
      modelProxy: false,
    })
  }
  const run: DispatchProbeRun =
    options.run ?? ((file, args) => runProcess(file, [...args]).then((result) => ({ exitCode: result.exitCode })))
  // A missing tool rejects rather than returning an exit code; absence is a refusal, not a
  // startup crash.
  const attempt = async (file: string, args: readonly string[]): Promise<boolean> => {
    try {
      return (await run(file, args)).exitCode === 0
    } catch {
      return false
    }
  }
  let bubblewrap = false
  let userNamespaces = false
  let sandboxExec = false
  if (platform === 'linux') {
    bubblewrap = await attempt('bwrap', ['--version'])
    if (bubblewrap) {
      // A real sandboxed no-op: creating the namespace is the capability, not the version.
      userNamespaces = await attempt('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', 'true'])
    }
  } else if (platform === 'darwin') {
    sandboxExec = await attempt('/usr/bin/sandbox-exec', ['-p', '(version 1)(deny default)', 'true'])
  }
  return dispatchContainment({
    platform,
    bubblewrap,
    userNamespaces,
    sandboxExec,
    modelProxy: options.modelProxy === true,
  })
}

export interface LinuxSandboxOptions {
  /** The claim worktree: the only writable path, and the working directory. */
  worktree: string
  /**
   * The child descriptor of a directory already pinned to {@link worktree}. When set,
   * the bind comes from that descriptor, so a renamed path cannot redirect it.
   */
  worktreeFd?: number
  /**
   * The child descriptor of the approved prompt file, bound read-only at
   * {@link promptPath}. The descriptor, not the host pathname, is what the child reads.
   */
  promptFd?: number
  /** Where the prompt is mounted inside the sandbox. Absolute, and outside the writable worktree. */
  promptPath?: string
  /** The CLI-owned directory holding the forwarder and the proxy socket; mounted read-only. */
  bridgeDir: string
  /** The loopback port the child's proxy setting points at. */
  proxyPort: number
  /** The Node binary that runs the forwarder, resolved to an absolute path. */
  nodeBinary: string
  /** The command run inside, argv[0] first. It is executed directly, never through a shell. */
  command: string
  args: readonly string[]
  /** The complete environment the child gets: nothing is inherited. */
  env: Readonly<Record<string, string>>
  /** Directories hidden behind an empty tmpfs (the order and approval stores, config). */
  maskPaths?: readonly string[]
  /**
   * Extra host directories mounted read-only at the same path. The OpenCode binary and
   * the Node binary may live under a masked directory (the home), so the launch binds
   * their directories explicitly.
   */
  extraReadOnlyBinds?: readonly string[]
  /** A writable directory created inside the sandbox, for the child's HOME. */
  sandboxHome?: string
}

function requireAbsolute(value: string, label: string): void {
  // Absolute for the host that assembles the command. On Linux that is a POSIX path; the
  // Windows tests assemble the same argv from real Windows paths, and nothing runs it
  // there because containment refuses first.
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path: ${String(value)}`)
  }
}

/**
 * The bubblewrap argv for one contained launch.
 *
 * The whole root is mounted read-only first, then the home and root directories are
 * replaced by empty tmpfs mountpoints (so `~/.anvil` and every other user file is absent),
 * `/tmp` is private, and only the claim worktree is writable. `--unshare-all` includes the
 * private network namespace; `--clearenv` plus explicit `--setenv` is the allowlist.
 */
export function linuxSandboxArgs(options: LinuxSandboxOptions): string[] {
  requireAbsolute(options.worktree, 'The claim worktree')
  requireAbsolute(options.bridgeDir, 'The bridge directory')
  requireAbsolute(options.nodeBinary, 'The Node binary')
  if (!Number.isInteger(options.proxyPort) || options.proxyPort < 1 || options.proxyPort > 65_535) {
    throw new Error(`The proxy port must be an integer from 1 to 65535: ${String(options.proxyPort)}`)
  }
  if (options.command === '') throw new Error('The command is empty')
  if ((options.promptFd === undefined) !== (options.promptPath === undefined)) {
    throw new Error('The prompt descriptor and its sandbox path must be provided together')
  }
  if (options.promptFd !== undefined) {
    if (!Number.isInteger(options.promptFd) || options.promptFd < 3) {
      throw new Error(`The prompt descriptor must be an integer file descriptor: ${String(options.promptFd)}`)
    }
    requireAbsolute(options.promptPath as string, 'The prompt path')
  }
  for (const path of options.maskPaths ?? []) requireAbsolute(path, 'A masked path')
  for (const path of options.extraReadOnlyBinds ?? []) requireAbsolute(path, 'A read-only bind')
  if (options.sandboxHome !== undefined) requireAbsolute(options.sandboxHome, 'The sandbox home')

  const forwarder = `${options.bridgeDir}/${DISPATCH_FORWARDER_FILE}`
  const upstream = `unix:${options.bridgeDir}/${DISPATCH_PROXY_SOCKET_FILE}`
  const args = [
    '--die-with-parent',
    '--new-session',
    // The private network, pid, ipc, uts, user and cgroup namespaces in one flag.
    '--unshare-all',
    // System paths stay readable (the Node binary and shared libraries live there), but
    // nothing on the host is writable, and the user's own directories are replaced below.
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home',
    '--tmpfs',
    '/root',
  ]
  for (const path of options.maskPaths ?? []) {
    // A fresh, empty tmpfs over the path hides whatever was there; it is never the store.
    args.push('--tmpfs', path)
  }
  if (options.sandboxHome !== undefined) {
    // The child's HOME: a writable directory inside the private /tmp tmpfs.
    args.push('--dir', options.sandboxHome)
  }
  // Read-only support directories (the agent and Node binaries). They are bound after the
  // masks so a binary under a masked home is still reachable, exactly like the worktree.
  for (const path of options.extraReadOnlyBinds ?? []) args.push('--ro-bind', path, path)
  args.push(
    ...(options.worktreeFd === undefined
      ? ['--bind', options.worktree, options.worktree]
      : // The descriptor names the verified directory; DEST is where the child sees it.
        ['--bind-fd', String(options.worktreeFd), options.worktree]),
    ...(options.promptFd === undefined
      ? []
      : // The approved artifact, not a pathname the writable worktree can replace.
        ['--ro-bind-fd', String(options.promptFd), options.promptPath as string]),
    '--ro-bind',
    options.bridgeDir,
    options.bridgeDir,
    '--chdir',
    options.worktree,
    '--clearenv',
  )
  for (const key of Object.keys(options.env).sort()) {
    args.push('--setenv', key, options.env[key] as string)
  }
  args.push(
    '--',
    options.nodeBinary,
    forwarder,
    '--port',
    String(options.proxyPort),
    '--upstream',
    upstream,
    '--',
    options.command,
    ...options.args,
  )
  return args
}
