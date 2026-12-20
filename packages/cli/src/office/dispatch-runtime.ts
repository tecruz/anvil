/**
 * The Office dispatch runtime: everything one launch needs, assembled per listener.
 *
 * The listener owns this object for its lifetime. It prepares the private bridge
 * (forwarder plus the proxy socket), probes OS containment once, and exposes the launch
 * step the dispatch session runs after a typed approval: write the order-specific prompt
 * artifact, build the CLI-owned agent command, assemble the sandbox argv and hand it to
 * {@link launchDispatchOrder}. A platform that cannot contain a launch still gets a
 * working Office; the launch refuses the order with a reason instead.
 *
 * Nothing here starts an agent by itself, and the bridge is deleted when the listener
 * closes.
 */

import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveCommand, runProcess } from '@anvil/core'
import { verifyClaimWorktreeMembership } from '@anvil/worktrees'
import { DISPATCH_MODEL_CREDENTIAL, dispatchAgentCommand } from './dispatch-agent.ts'
import {
  DISPATCH_FORWARDER_FILE,
  DISPATCH_PROXY_SOCKET_FILE,
  type DispatchContainment,
  linuxSandboxArgs,
  probeDispatchContainment,
} from './dispatch-containment.ts'
import { DISPATCH_FORWARDER_SOURCE } from './dispatch-forwarder.ts'
import { type DispatchLaunchOutcome, type DispatchLaunchRun, launchDispatchOrder } from './dispatch-launch.ts'
import { type DispatchProxy, startDispatchProxy } from './dispatch-proxy.ts'
import { type DispatchClaimCheck, type DispatchSelection, verifyRegisteredClaim } from './dispatch-selections.ts'
import { type DispatchStore, readOrder } from './dispatch-store.ts'

/**
 * The loopback port inside the sandbox. The sandbox's network namespace is private, so
 * nothing else can hold it; it is not a port on the host.
 */
export const DISPATCH_PROXY_PORT = 39_481

/** The child's HOME inside the sandbox: a writable directory in the private tmpfs. */
export const DISPATCH_SANDBOX_HOME = '/tmp/anvil-home'

export interface DispatchRuntimeOptions {
  store: DispatchStore
  /** The one host the proxy may reach. */
  modelHost: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Defaults to a per-listener directory inside the order store. */
  bridgeDir?: string
  now?: () => Date
  /** Per-run caps; the store's table values when omitted. */
  runtimeMs?: number
  outputBytes?: number
  /** Test seam only: the opt-in smoke test names a free model. Defaults to the fixed one. */
  model?: string
  /** Test seams. None of them starts a process when provided. */
  containment?: DispatchContainment
  startProxy?: (options: { socketPath: string; allowedHost: string }) => Promise<DispatchProxy>
  resolveAgent?: () => Promise<{ binary: string; version: string } | null>
  run?: DispatchLaunchRun
  /** The claim revalidation before a launch. Defaults to the live registry check. */
  verifyClaim?: (selection: DispatchSelection) => DispatchClaimCheck
  verifyMembership?: (selection: DispatchSelection) => Promise<boolean>
}

export interface DispatchRuntime {
  /** What a launch can rely on here; a refusal still lets the Office run. */
  containment: DispatchContainment
  /** Run after the typed approval. Refuses the order when it cannot launch. */
  launch(input: {
    orderId: string
    selection: DispatchSelection
    signal: AbortSignal
    isCurrent?: () => boolean
  }): Promise<{
    outcome: DispatchLaunchOutcome
    detail: string
  }>
  close(): Promise<void>
}

/** The order-specific artifact: the instruction and target, never the ticket body. */
export function dispatchPrompt(options: {
  orderId: string
  instruction: string
  selection: DispatchSelection
}): string {
  const ticket =
    options.selection.ticket === null
      ? 'none'
      : `${options.selection.ticket.key} (${options.selection.ticket.provider} ${options.selection.ticket.id})`
  return [
    `# Dispatch order ${options.orderId}`,
    '',
    'Operator instruction:',
    options.instruction,
    '',
    `Repository: ${options.selection.slotId}`,
    `Claim: ${options.selection.claimKey} on ${options.selection.branch}`,
    `Issue: ${ticket}`,
    '',
    "Work only inside this claim worktree. Run the repository's verify commands.",
    'Do not push, open a pull request or release the worktree; a human runs anvil ship.',
    '',
  ].join('\n')
}

/**
 * Make sure `path` is a real directory, creating only the last component.
 *
 * Returns false for a symlink (even to a directory), a non-directory, or any unreadable
 * state. `mkdirSync` without `recursive` never creates through a missing parent, so each
 * caller must have checked its own parent first.
 */
function ensureRealDirectory(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    try {
      mkdirSync(path, { mode: 0o700 })
      return true
    } catch {
      return false
    }
  }
}

/**
 * Create the runtime for one listener.
 *
 * The proxy starts only where a sandbox exists at all (never on Windows), because its
 * socket is the one route into the sandbox. Containment is decided once: it cannot change
 * during the listener's lifetime, and re-probing it per order would only add latency.
 */
export async function createDispatchRuntime(options: DispatchRuntimeOptions): Promise<DispatchRuntime> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const bridgeDir = options.bridgeDir ?? join(options.store.root, `bridge-${randomBytes(8).toString('hex')}`)
  mkdirSync(bridgeDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(bridgeDir, DISPATCH_FORWARDER_FILE), DISPATCH_FORWARDER_SOURCE, { flag: 'wx', mode: 0o600 })
  const socketPath = join(bridgeDir, DISPATCH_PROXY_SOCKET_FILE)

  let proxy: DispatchProxy | null = null
  if (platform !== 'win32') {
    try {
      proxy = await (options.startProxy ?? startDispatchProxy)({ socketPath, allowedHost: options.modelHost })
    } catch {
      // The containment decision below reports the missing proxy as its reason; a launch
      // refuses rather than running without a network boundary.
      proxy = null
    }
  }
  const containment = options.containment ?? (await probeDispatchContainment({ platform, modelProxy: proxy !== null }))

  async function resolveAgent(): Promise<{ binary: string; version: string } | null> {
    if (options.resolveAgent !== undefined) return await options.resolveAgent()
    const resolved = resolveCommand('opencode', { env })
    if (resolved === null) return null
    // The sandbox binds the real file's directory; a symlink under a masked home would not
    // exist inside it.
    let binary: string
    try {
      binary = realpathSync.native(resolved.path)
    } catch {
      return null
    }
    const version = await runProcess(binary, ['--version'], { timeoutMs: 20_000 }).then(
      (result) => result.stdout.trim(),
      () => '',
    )
    // "opencode v2.3.0" or a bare version: only the semantic version is compared.
    const match = /(\d+\.\d+\.\d+)/.exec(version)
    return { binary, version: match === null ? 'unknown' : (match[1] as string) }
  }

  return {
    containment,
    async launch(input) {
      const worktree = input.selection.rootIdentity.path
      const read = readOrder(options.store, input.orderId)
      const instruction = read.state === 'present' ? read.order.instruction : ''
      const agent = containment.ok ? await resolveAgent() : null
      const credential = env[DISPATCH_MODEL_CREDENTIAL] ?? ''

      let promptPath: string | null = null
      let preflight: { ok: true } | { ok: false; detail: string } = { ok: true }
      const verifyClaim = options.verifyClaim ?? verifyRegisteredClaim
      const claimCheck = containment.ok && platform === 'linux' ? verifyClaim(input.selection) : null
      if (!containment.ok) {
        // Containment refuses first and carries its own reason.
        preflight = { ok: true }
      } else if (platform !== 'linux') {
        // ADR-0033: Linux is the first target; a macOS profile is a later slice.
        preflight = { ok: false, detail: 'sandbox-profile-not-implemented' }
      } else if (claimCheck !== null && !claimCheck.ok) {
        // Checked again under the locks before the receipt; refusing here first keeps a
        // changed claim from leaving a prompt artifact behind for an order that never runs.
        preflight = { ok: false, detail: claimCheck.code }
      } else if (agent === null) {
        preflight = { ok: false, detail: 'agent-unavailable' }
      } else if (credential === '') {
        preflight = { ok: false, detail: 'model-credential-missing' }
      } else {
        // The path is known now so the command can name it; the file itself is written by
        // `prepare` below, under the dispatch locks and after the target is revalidated.
        promptPath = join(worktree, '.anvil', 'dispatch', `${input.orderId}-prompt.md`)
      }

      // A stable local so the closure below names exactly the path decided above.
      const artifactPath = promptPath
      const command =
        preflight.ok && agent !== null && artifactPath !== null
          ? (() => {
              const agentCommand = dispatchAgentCommand({
                opencodeBinary: agent.binary,
                proxyPort: DISPATCH_PROXY_PORT,
                worktree,
                promptPath: artifactPath,
                homeDir: DISPATCH_SANDBOX_HOME,
                configDir: DISPATCH_SANDBOX_HOME,
                modelCredential: credential,
                ...(options.model === undefined ? {} : { model: options.model }),
                base: {
                  PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
                  TEMP: '/tmp',
                  TMPDIR: '/tmp',
                },
              })
              const configHome = env.ANVIL_CONFIG_HOME
              return {
                file: 'bwrap',
                args: linuxSandboxArgs({
                  worktree,
                  bridgeDir,
                  proxyPort: DISPATCH_PROXY_PORT,
                  nodeBinary: process.execPath,
                  command: agentCommand.file,
                  args: agentCommand.args,
                  env: agentCommand.env,
                  maskPaths: [
                    options.store.root,
                    ...(configHome === undefined || configHome === '' ? [] : [configHome]),
                  ],
                  extraReadOnlyBinds: [dirname(process.execPath), dirname(agent.binary)],
                  sandboxHome: DISPATCH_SANDBOX_HOME,
                }),
                cwd: worktree,
                // bwrap's own environment; the child gets only the --setenv allowlist.
                env: { PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
              }
            })()
          : undefined

      const result = await launchDispatchOrder({
        store: options.store,
        orderId: input.orderId,
        selection: input.selection,
        ...(command === undefined ? {} : { command }),
        containment,
        agentVersion: agent?.version ?? 'unknown',
        preflight,
        ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
        verifyMembership: async () => {
          if (options.verifyMembership) return options.verifyMembership(input.selection)
          const membership = await verifyClaimWorktreeMembership(input.selection.repositoryRoot, {
            branch: input.selection.branch,
            worktreePath: worktree,
          })
          return membership.status === 'verified'
        },
        // Runs inside the dispatch locks, after the instance re-proof: the registry,
        // branch, ticket and recorded agent liveness are checked against the live claim.
        verifyClaim: () => {
          const check = verifyClaim(input.selection)
          return check.ok ? { ok: true } : { ok: false, detail: check.code }
        },
        // The order artifact is created under the same locks, after the revalidation, and
        // no-clobber: an existing file is refused, never overwritten.
        ...(artifactPath === null
          ? {}
          : {
              prepare: () => {
                try {
                  // Each parent must be a real directory: a recursive mkdir would follow a
                  // symlink out of the worktree, and the exclusive file create alone does
                  // not contain where the file lands.
                  if (!ensureRealDirectory(join(worktree, '.anvil'))) {
                    return { ok: false as const, detail: 'prompt-artifact-failed' }
                  }
                  if (!ensureRealDirectory(dirname(artifactPath))) {
                    return { ok: false as const, detail: 'prompt-artifact-failed' }
                  }
                  writeFileSync(
                    artifactPath,
                    dispatchPrompt({ orderId: input.orderId, instruction, selection: input.selection }),
                    { flag: 'wx', mode: 0o600 },
                  )
                  return { ok: true as const }
                } catch (error) {
                  return {
                    ok: false as const,
                    detail:
                      (error as NodeJS.ErrnoException).code === 'EEXIST'
                        ? 'prompt-artifact-exists'
                        : 'prompt-artifact-failed',
                  }
                }
              },
            }),
        signal: input.signal,
        ...(options.run === undefined ? {} : { run: options.run }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.runtimeMs === undefined ? {} : { runtimeMs: options.runtimeMs }),
        ...(options.outputBytes === undefined ? {} : { outputBytes: options.outputBytes }),
      })
      return { outcome: result.outcome, detail: result.detail }
    },
    async close() {
      if (proxy !== null) await proxy.close()
      rmSync(bridgeDir, { recursive: true, force: true })
    },
  }
}
