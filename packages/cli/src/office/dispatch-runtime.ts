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
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { pathWithin, resolveCommand, runProcess } from '@anvil/core'
import { verifyClaimWorktreeMembership } from '@anvil/worktrees'
import { DISPATCH_MODEL_CREDENTIAL, dispatchAgentCommand } from './dispatch-agent.ts'
import {
  DISPATCH_FORWARDER_FILE,
  DISPATCH_PROXY_SOCKET_FILE,
  type DispatchContainment,
  type DispatchLaunchAvailability,
  dispatchLaunchAvailability,
  linuxSandboxArgs,
  probeDispatchContainment,
} from './dispatch-containment.ts'
import { DISPATCH_FORWARDER_SOURCE } from './dispatch-forwarder.ts'
import {
  DISPATCH_PROMPT_FD,
  DISPATCH_WORKTREE_FD,
  type DispatchLaunchOutcome,
  type DispatchLaunchRun,
  launchDispatchOrder,
  launchDispatchOrderLocked,
} from './dispatch-launch.ts'
import { type DispatchProxy, startDispatchProxy } from './dispatch-proxy.ts'
import { type DispatchClaimCheck, type DispatchSelection, verifyRegisteredClaim } from './dispatch-selections.ts'
import type { DispatchOrder, DispatchStore } from './dispatch-store.ts'

/**
 * The loopback port inside the sandbox. The sandbox's network namespace is private, so
 * nothing else can hold it; it is not a port on the host.
 */
export const DISPATCH_PROXY_PORT = 39_481

/** The child's HOME inside the sandbox: a writable directory in the private tmpfs. */
export const DISPATCH_SANDBOX_HOME = '/tmp/anvil-home'

/**
 * Where the approved prompt is mounted inside the sandbox.
 *
 * It is deliberately outside the writable claim: the child reads an immutable file
 * descriptor bind, not a path in a directory another process can replace.
 */
export function dispatchPromptSandboxPath(orderId: string): string {
  return `/tmp/anvil-dispatch-${orderId}-prompt.md`
}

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
  /**
   * Test/acceptance seam: states that the pinned permission-event contract was verified.
   * An injected `run` is a controlled execution path and counts as verified; production
   * wiring (the real run) never sets this, so it stays gated.
   */
  permissionContractVerified?: boolean
  /** The claim revalidation before a launch. Defaults to the live registry check. */
  verifyClaim?: (selection: DispatchSelection) => DispatchClaimCheck
  verifyMembership?: (selection: DispatchSelection) => Promise<boolean>
  /** The complete asynchronous target revalidation, when the caller has a live portfolio. */
  verifyTarget?: (selection: DispatchSelection) => Promise<DispatchClaimCheck>
}

export interface DispatchRuntime {
  /** What a launch can rely on here; a refusal still lets the Office run. */
  containment: DispatchContainment
  /**
   * The effective availability: containment plus whether this platform's launch path is
   * implemented. A macOS sandbox probe alone is not a launch.
   */
  availability: DispatchLaunchAvailability
  /** Run after the typed approval. Refuses the order when it cannot launch. */
  launch(input: {
    orderId: string
    selection: DispatchSelection
    /** The instruction digest the operator approved; rechecked under the locks. */
    instructionDigest: string
    signal: AbortSignal
    isCurrent?: () => boolean
    /** True when the approval handoff already holds the dispatch locks. */
    locked?: boolean
  }): Promise<{
    outcome: DispatchLaunchOutcome
    detail: string
    /** The bounded permission classification, kept separate from the process outcome. */
    permission?: 'wait' | 'denied' | 'resolved' | null
  }>
  close(): Promise<void>
}

/** The order-specific artifact: the instruction and target, never the ticket body. */
export function dispatchPrompt(options: { order: DispatchOrder }): string {
  const order = options.order
  const ticket = order.ticket === null ? 'none' : `${order.ticket.key} (${order.ticket.provider} ${order.ticket.id})`
  return [
    `# Dispatch order ${order.orderId}`,
    '',
    'Operator instruction:',
    order.instruction,
    '',
    `Repository: ${order.slotId}`,
    `Claim: ${order.claimKey} on ${order.branch}`,
    `Issue: ${ticket}`,
    '',
    "Work only inside this claim worktree. Run the repository's verify commands.",
    'Do not push, open a pull request or release the worktree; a human runs anvil ship.',
    '',
  ].join('\n')
}

function optionalFlag(flag: number | undefined): number {
  return typeof flag === 'number' ? flag : 0
}

/** Where an open directory descriptor can be addressed as a path, or null. */
function descriptorRoot(): string | null {
  return process.platform === 'linux' ? '/proc/self/fd' : null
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
 * Pin the selected worktree with a directory descriptor.
 *
 * A pathname check proves what a directory was, not what a later write or spawn will
 * use: another process can rename it in between. The descriptor keeps naming the verified
 * instance, and the launch hands it to the sandbox so the bind comes from it. Null when
 * the instance cannot be pinned. Directory handles are supported on Windows too; it is
 * only the `/proc/self/fd` path used to inspect them that is Linux-specific.
 */
function pinWorktree(path: string, identity: DispatchSelection['rootIdentity']): number | null {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | optionalFlag(constants.O_DIRECTORY) | optionalFlag(constants.O_NOFOLLOW))
    const stat = fstatSync(fd, { bigint: true })
    if (
      !stat.isDirectory() ||
      stat.dev !== identity.dev ||
      stat.ino !== identity.ino ||
      stat.birthtimeNs !== identity.birthtimeNs
    ) {
      closeSync(fd)
      return null
    }
    return fd
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Already closed.
      }
    }
    return null
  }
}

/**
 * Open one real child directory of a pinned descriptor, creating it when absent.
 *
 * Every component is opened `O_DIRECTORY|O_NOFOLLOW` through `/proc/self/fd`, so a link is
 * refused instead of followed and a renamed path cannot redirect the open. `created`
 * tells the caller whether this call made the directory, so a containment failure can
 * remove exactly what it added.
 */
function ensureDirectoryAt(parentFd: number, name: string): { fd: number; created: boolean } | null {
  const root = descriptorRoot()
  if (root === null) return null
  const target = join(root, String(parentFd), name)
  const open = (): number =>
    openSync(target, constants.O_RDONLY | optionalFlag(constants.O_DIRECTORY) | optionalFlag(constants.O_NOFOLLOW))
  try {
    return { fd: open(), created: false }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  try {
    mkdirSync(target, { mode: 0o700 })
    return { fd: open(), created: true }
  } catch {
    return null
  }
}

export interface ContainedFileWriteOptions {
  /**
   * Test seam: called after one directory component is opened. It lets a regression move
   * that already-open directory and prove the write does not follow it outside the pinned
   * root.
   */
  onDirectoryOpened?: (parentFd: number, parts: readonly string[]) => void
  /**
   * Test seam: called after the file is created and contained but before its content is
   * written. A regression moves the parent here to prove the final containment check
   * removes the file rather than leaving approved content outside the root.
   */
  onFileCreated?: (fileFd: number, parentFd: number) => void
}

export type ContainedFileWrite = { status: 'written'; fd: number } | { status: 'exists' } | { status: 'failed' }

/** The path an open descriptor currently names, or null where it cannot be read. */
function descriptorPath(fd: number): string | null {
  const root = descriptorRoot()
  if (root === null) return null
  try {
    return realpathSync.native(join(root, String(fd)))
  } catch {
    return null
  }
}

/** Is the directory instance `parentFd` still beneath the pinned `rootFd`? */
function descriptorWithin(rootFd: number, parentFd: number): boolean {
  const root = descriptorPath(rootFd)
  const parent = descriptorPath(parentFd)
  if (root === null || parent === null) return false
  return parent === root || pathWithin(root, parent)
}

/**
 * Is the opened file still the one named beneath the pinned parent?
 *
 * Checking only the parent is not enough: the file itself can be renamed outside the root
 * while its parent stays in place, and the descriptor keeps naming the moved inode. The
 * file must be beneath the root, and its name must still identify the opened instance
 * (same device and inode, and not a symlink), so a replaced name is neither written
 * through nor unlinked by cleanup.
 */
function fileStillAt(rootFd: number, parentFd: number, name: string, fileFd: number): boolean {
  if (!descriptorWithin(rootFd, parentFd)) return false
  if (!descriptorWithin(rootFd, fileFd)) return false
  const root = descriptorRoot()
  if (root === null) return false
  try {
    const opened = fstatSync(fileFd, { bigint: true })
    const named = lstatSync(join(root, String(parentFd), name), { bigint: true })
    return !named.isSymbolicLink() && named.dev === opened.dev && named.ino === opened.ino
  } catch {
    return false
  }
}

/** Remove one directory through its descriptor, only when this call created it. */
function removeCreatedDirectory(fd: number, created: boolean): void {
  if (!created) return
  const path = descriptorPath(fd)
  if (path === null) return
  try {
    rmdirSync(path)
  } catch {
    // Not empty, or already moved again: leaving it is safer than removing more.
  }
}

/**
 * Write one file below a pinned directory, never through a link or a renamed parent.
 *
 * Node has no `openat`, but on Linux `/proc/self/fd/<fd>` names the open directory itself:
 * resolving a child through it cannot be redirected by renaming the path outside.
 * A descriptor pins a directory *instance*, not its location, so containment is checked
 * against the pinned root after every step that can create something, again immediately
 * before the content write, and again after it. Both checks cover the parent directory and
 * the opened file: the file can be renamed outside the root while its parent stays in
 * place, so its live descriptor path and its name's device/inode identity are verified
 * too. A directory this call created outside the root is removed; no content is written
 * through a parent already known to be outside, and a file that left the root during the
 * write is unlinked and the write fails. No successful write is reported unless both the
 * containing directory and the opened file were still beneath the root after the bytes
 * were written. Cleanup unlinks only the opened instance, never a name that now identifies
 * another file.
 *
 * On success the returned descriptor is the open file, positioned at the end of the
 * written content. The caller owns it and keeps it open through consumption.
 */
export function writeContainedFile(
  rootFd: number,
  parts: readonly string[],
  content: string,
  options: ContainedFileWriteOptions = {},
): ContainedFileWrite {
  const root = descriptorRoot()
  const name = parts[parts.length - 1]
  if (root === null || name === undefined) return { status: 'failed' }
  const opened: Array<{ fd: number; created: boolean }> = []
  let fileFd: number | undefined
  let parentFd: number | undefined
  const removeFile = (): void => {
    if (parentFd === undefined || fileFd === undefined) return
    const path = join(root, String(parentFd), name)
    try {
      // Unlink only the instance this call opened. The name may have been replaced with
      // an unrelated file after the parent moved, and cleanup must not delete that one.
      const opened = fstatSync(fileFd, { bigint: true })
      const named = lstatSync(path, { bigint: true })
      if (opened.dev !== named.dev || opened.ino !== named.ino) return
      unlinkSync(path)
    } catch {
      // The path already changed again; the descriptor is still not consumed.
    }
  }
  const discardFile = (): void => {
    removeFile()
    if (fileFd !== undefined) {
      closeSync(fileFd)
      fileFd = undefined
    }
  }
  try {
    let parent = rootFd
    for (const [index, part] of parts.slice(0, -1).entries()) {
      const child = ensureDirectoryAt(parent, part)
      if (child === null) return { status: 'failed' }
      opened.push(child)
      parent = child.fd
      options.onDirectoryOpened?.(child.fd, parts.slice(0, index + 1))
      // Check after each component: a parent moved out after it was opened must not be
      // used to create the next one outside the pinned root.
      if (!descriptorWithin(rootFd, child.fd)) {
        removeCreatedDirectory(child.fd, child.created)
        return { status: 'failed' }
      }
    }
    parentFd = parent
    fileFd = openSync(
      join(root, String(parentFd), name),
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
      0o600,
    )
    if (!descriptorWithin(rootFd, parentFd)) {
      discardFile()
      return { status: 'failed' }
    }
    options.onFileCreated?.(fileFd, parentFd)
    // Check again immediately before the content write, after any test seam or other
    // caller code: neither a parent that moved outside the root nor the file itself
    // renamed out from under it may receive the approved bytes. Unlinking afterwards
    // cannot retract a write that already happened.
    if (!fileStillAt(rootFd, parentFd, name, fileFd)) {
      discardFile()
      return { status: 'failed' }
    }
    writeSync(fileFd, content)
    if (!fileStillAt(rootFd, parentFd, name, fileFd)) {
      // The parent or the file moved during the write. Remove the file through the same
      // descriptor path (only while the name still identifies it) and report no write;
      // the launch never treats this as success.
      discardFile()
      return { status: 'failed' }
    }
    const written = fileFd
    fileFd = undefined
    return { status: 'written', fd: written }
  } catch (error) {
    if (fileFd !== undefined) {
      try {
        closeSync(fileFd)
      } catch {
        // Already closed.
      }
    }
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? { status: 'exists' } : { status: 'failed' }
  } finally {
    for (const entry of opened) closeSync(entry.fd)
  }
}

/** The immutable private prompt copy the sandbox consumes, and its host pathname. */
interface PrivatePrompt {
  fd: number
  path: string
}

/**
 * Remove a private prompt path, clearing its read-only mode first.
 *
 * The descriptor must already be closed. On Windows a read-only file cannot be unlinked,
 * and the mode was set to 0o400, so it is reset before the unlink there (on POSIX the
 * chmod is harmless). The bridge directory is removed when the runtime closes anyway.
 */
function removePrivatePrompt(path: string): void {
  try {
    chmodSync(path, 0o600)
  } catch {
    // Already absent.
  }
  try {
    unlinkSync(path)
  } catch {
    // Already absent.
  }
}

/**
 * Write the approved prompt to a private, read-only file outside the writable worktree.
 *
 * This is the artifact the sandbox binds: the worktree copy exists only for inspection,
 * so an in-place overwrite through the writable worktree alias cannot change what the
 * child reads. The descriptor is kept open (and the file mode is 0o400) through the run;
 * the caller removes the path afterwards.
 */
function writePrivatePrompt(bridgeDir: string, orderId: string, content: string): PrivatePrompt | null {
  const path = join(bridgeDir, `${orderId}-prompt-${randomBytes(8).toString('hex')}.md`)
  let fd: number | undefined
  try {
    fd = openSync(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | optionalFlag(constants.O_NOFOLLOW),
      0o600,
    )
    writeSync(fd, content)
    fsyncSync(fd)
    // Read-only for everyone, so the path cannot be reopened for writing even by the
    // same user; the already-open descriptor is the only writable reference.
    fchmodSync(fd, 0o400)
    const opened = fd
    fd = undefined
    return { fd: opened, path }
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Already closed.
      }
    }
    removePrivatePrompt(path)
    return null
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
  // A controlled injected run is the test/acceptance path. The production run stays gated
  // while the pinned permission-event contract is unverified -- no config or flag can
  // change that.
  const availability = dispatchLaunchAvailability(containment, platform, {
    permissionContractVerified: options.permissionContractVerified === true || options.run !== undefined,
  })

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
    availability,
    async launch(input) {
      const worktree = input.selection.rootIdentity.path
      // Decide known unavailability before touching the agent binary: a gated or
      // unsupported host must not even run `opencode --version`.
      const launchRefusal = containment.ok && !availability.available ? availability : null
      const agent = containment.ok && launchRefusal === null ? await resolveAgent() : null
      const credential = env[DISPATCH_MODEL_CREDENTIAL] ?? ''

      let promptPath: string | null = null
      let promptFd: number | undefined
      let privatePrompt: PrivatePrompt | undefined
      let preflight: { ok: true } | { ok: false; detail: string } = { ok: true }
      const verifyClaim = options.verifyClaim ?? verifyRegisteredClaim
      const claimCheck =
        containment.ok && launchRefusal === null && platform === 'linux' ? verifyClaim(input.selection) : null
      if (!containment.ok) {
        // Containment refuses first and carries its own reason.
        preflight = { ok: true }
      } else if (!availability.available) {
        // A successful sandbox probe is not an implemented launch path.
        preflight = { ok: false, detail: availability.code }
      } else if (claimCheck !== null && !claimCheck.ok) {
        // Checked again under the locks before the receipt; refusing here first keeps a
        // changed claim from leaving a prompt artifact behind for an order that never runs.
        preflight = { ok: false, detail: claimCheck.code }
      } else if (agent === null) {
        preflight = { ok: false, detail: 'agent-unavailable' }
      } else if (credential === '') {
        preflight = { ok: false, detail: 'model-credential-missing' }
      } else {
        // The sandbox path is known now so the command can name it; the file itself is
        // written by `prepare` below, under the dispatch locks and after the target is
        // revalidated, then bound there read-only from its descriptor.
        promptPath = dispatchPromptSandboxPath(input.orderId)
      }

      // Pin the worktree before anything writes into it. On a host with directory
      // descriptors a failed pin is a refusal, never a silent fall back to a pathname.
      let worktreeFd: number | undefined
      if (preflight.ok) {
        const pinned = pinWorktree(worktree, input.selection.rootIdentity)
        if (pinned === null) {
          if (descriptorRoot() !== null) preflight = { ok: false, detail: 'worktree-descriptor-unavailable' }
        } else {
          worktreeFd = pinned
        }
      }

      // Stable locals so the closure below names exactly the paths decided above: the
      // immutable path the child reads, and the host artifact that backs it.
      const sandboxPromptPath = promptPath
      const artifactPath =
        promptPath === null ? null : join(worktree, '.anvil', 'dispatch', `${input.orderId}-prompt.md`)
      const pinnedFd = worktreeFd
      const command =
        preflight.ok && agent !== null && sandboxPromptPath !== null
          ? (() => {
              const agentCommand = dispatchAgentCommand({
                opencodeBinary: agent.binary,
                proxyPort: DISPATCH_PROXY_PORT,
                worktree,
                promptPath: sandboxPromptPath,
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
                  ...(pinnedFd === undefined ? {} : { worktreeFd: DISPATCH_WORKTREE_FD }),
                  ...(pinnedFd === undefined
                    ? {}
                    : { promptFd: DISPATCH_PROMPT_FD, promptPath: sandboxPromptPath as string }),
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

      try {
        // The approval handoff already holds the global and claim locks; taking them again
        // would deadlock. Direct callers keep the public locked wrapper.
        const launch = input.locked === true ? launchDispatchOrderLocked : launchDispatchOrder
        const result = await launch({
          store: options.store,
          orderId: input.orderId,
          selection: input.selection,
          ...(command === undefined ? {} : { command }),
          containment,
          agentVersion: agent?.version ?? 'unknown',
          preflight,
          ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
          ...(worktreeFd === undefined ? {} : { worktreeFd }),
          instructionDigest: input.instructionDigest,
          ...(options.verifyTarget === undefined
            ? {}
            : {
                verifyTarget: () => (options.verifyTarget as NonNullable<typeof options.verifyTarget>)(input.selection),
              }),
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
          // no-clobber: an existing file is refused, never overwritten. With a pinned
          // descriptor every directory component is opened relative to it, so renaming a
          // parent during preparation cannot redirect where the prompt lands. The
          // worktree copy is provenance only: the child consumes the private immutable
          // copy in the CLI-owned bridge directory, which the writable worktree cannot
          // reach.
          ...(artifactPath === null
            ? {}
            : {
                prepare: (order) => {
                  const content = dispatchPrompt({ order })
                  const failed = (detail: 'prompt-artifact-exists' | 'prompt-artifact-failed') => ({
                    ok: false as const,
                    detail,
                  })
                  // The private copy is the prompt the sandbox consumes; the worktree
                  // artifact is inspection only. It is created whenever the launch has a
                  // pinned worktree descriptor to pass it after, on every host -- not only
                  // where /proc makes the worktree write containable. Otherwise the argv
                  // would advertise a prompt descriptor that was never passed.
                  if (pinnedFd !== undefined) {
                    const copy = writePrivatePrompt(bridgeDir, input.orderId, content)
                    if (copy === null) return failed('prompt-artifact-failed')
                    const failCopy = (detail: 'prompt-artifact-exists' | 'prompt-artifact-failed') => {
                      closeSync(copy.fd)
                      removePrivatePrompt(copy.path)
                      return { ok: false as const, detail }
                    }
                    if (descriptorRoot() !== null) {
                      const written = writeContainedFile(
                        pinnedFd,
                        ['.anvil', 'dispatch', `${input.orderId}-prompt.md`],
                        content,
                      )
                      if (written.status !== 'written') {
                        return failCopy(
                          written.status === 'exists' ? 'prompt-artifact-exists' : 'prompt-artifact-failed',
                        )
                      }
                      // The worktree artifact stays for inspection; its descriptor is not
                      // what the sandbox sees.
                      closeSync(written.fd)
                    } else {
                      // No descriptor path on this host: the inspection artifact is written
                      // by name. The private copy above is still the consumed prompt.
                      try {
                        if (!ensureRealDirectory(join(worktree, '.anvil'))) {
                          return failCopy('prompt-artifact-failed')
                        }
                        if (!ensureRealDirectory(dirname(artifactPath))) {
                          return failCopy('prompt-artifact-failed')
                        }
                        writeFileSync(artifactPath, content, { flag: 'wx', mode: 0o600 })
                      } catch (error) {
                        return failCopy(
                          (error as NodeJS.ErrnoException).code === 'EEXIST'
                            ? 'prompt-artifact-exists'
                            : 'prompt-artifact-failed',
                        )
                      }
                    }
                    privatePrompt = copy
                    promptFd = copy.fd
                    return { ok: true as const, passFds: [copy.fd] }
                  }
                  try {
                    // Each parent must be a real directory: a recursive mkdir would follow a
                    // symlink out of the worktree, and the exclusive file create alone does
                    // not contain where the file lands.
                    if (!ensureRealDirectory(join(worktree, '.anvil'))) {
                      return failed('prompt-artifact-failed')
                    }
                    if (!ensureRealDirectory(dirname(artifactPath))) {
                      return failed('prompt-artifact-failed')
                    }
                    writeFileSync(artifactPath, content, { flag: 'wx', mode: 0o600 })
                    return { ok: true as const }
                  } catch (error) {
                    return failed(
                      (error as NodeJS.ErrnoException).code === 'EEXIST'
                        ? 'prompt-artifact-exists'
                        : 'prompt-artifact-failed',
                    )
                  }
                },
              }),
          signal: input.signal,
          ...(options.run === undefined ? {} : { run: options.run }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.runtimeMs === undefined ? {} : { runtimeMs: options.runtimeMs }),
          ...(options.outputBytes === undefined ? {} : { outputBytes: options.outputBytes }),
        })
        return { outcome: result.outcome, detail: result.detail, permission: result.permission ?? null }
      } finally {
        if (promptFd !== undefined) closeSync(promptFd)
        if (privatePrompt !== undefined) removePrivatePrompt(privatePrompt.path)
        if (worktreeFd !== undefined) closeSync(worktreeFd)
      }
    },
    async close() {
      if (proxy !== null) await proxy.close()
      rmSync(bridgeDir, { recursive: true, force: true })
    },
  }
}
