/**
 * Crews: several tickets in flight at once.
 *
 * The hard part of parallel work is not git -- M3 solved the ref contention -- it is
 * **build caches**. Worktrees have isolated indexes but share the caches an ecosystem puts
 * in the user's home directory. Two Gradle builds at once contend on `~/.gradle`; two npm
 * installs contend on the shared store; Bazel contends on its output base. That is the
 * "cross-contamination" that actually bites, and it is invisible until a build corrupts
 * something or thrashes a laptop.
 *
 * So verification runs under an explicit concurrency policy, derived from the detected
 * stacks, and the decision is *printed* rather than applied silently. A tool that quietly
 * serializes your builds and never says why is worse than one that runs them all at once
 * and lets the machine cope.
 *
 * Second decision: **claims are serialized, agents are not.** Creating a worktree mutates
 * git's shared administrative area, so claims run one at a time. An agent only touches its
 * own worktree, so agents run fully in parallel.
 */

import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs'
import { availableParallelism, cpus } from 'node:os'
import { join } from 'node:path'
import { spawnArgv } from '@anvil/core'
import { mainWorktreeRoot } from '@anvil/git'
import { buildProfile, type ProjectProfile } from '@anvil/profile'
import type { Ticket } from '@anvil/tickets'
import type { RecommendedResource } from '@anvil/tickets/context'
import { type Claim, claimTicket, MAX_AGENT_PID, readClaims, sameClaimIncarnation, updateClaims } from './index.ts'

// ---------------------------------------------------------------------------
// Concurrency policy
// ---------------------------------------------------------------------------

/** How safely an ecosystem tolerates parallel builds across worktrees. */
export type Isolation = 'safe' | 'serialized'

interface IsolationRule {
  /** A stack or language id that implies this behaviour. */
  match: string
  isolation: Isolation
  reason: string
}

/**
 * Per-ecosystem build isolation.
 *
 * `serialized` means anvil will not run two of these at once, because the toolchain keeps
 * mutable state in a shared home-directory cache. `safe` means either the cache is
 * content-addressed (Go) or the tool takes its own file locks (Cargo).
 */
const ISOLATION_RULES: readonly IsolationRule[] = [
  {
    match: 'gradle',
    isolation: 'serialized',
    reason: 'Gradle shares a mutable cache in the user home directory (~/.gradle)',
  },
  {
    match: 'jvm',
    isolation: 'serialized',
    reason: 'Gradle shares a mutable cache in the user home directory (~/.gradle)',
  },
  {
    match: 'maven',
    isolation: 'serialized',
    reason: 'Maven shares a local repository at ~/.m2/repository',
  },
  // A Node project emits the stack id `node`, not `npm`, so that is what has to be
  // matched. The registry installer and the build both write to ~/.npm.
  {
    match: 'node',
    isolation: 'serialized',
    reason: 'npm shares a content cache and install tree in ~/.npm',
  },
  {
    match: 'bun',
    isolation: 'serialized',
    reason: 'Bun shares an install cache in the user home directory',
  },
  {
    match: 'pnpm',
    isolation: 'serialized',
    reason: 'pnpm shares a content-addressable store, but installs still serialize',
  },
  {
    match: 'yarn',
    isolation: 'serialized',
    reason: 'Yarn shares a cache in the user home directory',
  },
  {
    match: 'bazel',
    isolation: 'serialized',
    reason: 'Bazel shares an output base unless the worktree sets its own',
  },
  {
    match: 'go',
    isolation: 'safe',
    reason: 'the Go build cache is content-addressed and concurrency-safe',
  },
  {
    match: 'rust',
    isolation: 'safe',
    reason: 'Cargo takes its own file locks on the shared home, and each worktree has its own target/',
  },
  {
    match: 'python',
    isolation: 'safe',
    reason: 'Python has no shared build cache',
  },
  {
    match: 'ruby',
    isolation: 'safe',
    reason: 'Ruby has no shared build cache',
  },
]

export interface ConcurrencyDecision {
  /** The effective number of concurrent verify runs. */
  jobs: number
  /** Why it is that number. Printed, so a slow crew is explainable. */
  reason: string
  /** True when the toolchain forced serialization regardless of --jobs. */
  forcedByCaches: boolean
  rules: Array<{ match: string; reason: string }>
}

/** Default concurrency: half the machine, because builds are memory-hungry. */
export function defaultJobs(): number {
  let cores: number
  try {
    cores = availableParallelism()
  } catch {
    cores = cpus().length
  }
  return Math.max(1, Math.floor(cores / 2))
}

/** Work out how parallel verification may safely be for a repository. */
export function concurrencyFor(
  profile: Pick<ProjectProfile, 'stacks' | 'languages'>,
  requested: number | null,
): ConcurrencyDecision {
  const ids = new Set([...profile.stacks.map((s) => s.id), ...profile.languages.map((l) => l.id)])
  const triggered: IsolationRule[] = []
  for (const rule of ISOLATION_RULES) {
    if (!ids.has(rule.match)) continue
    // A `safe` rule is recorded but does not constrain: one safe toolchain does not
    // make a Gradle build safe.
    if (rule.isolation === 'serialized' || triggered.length === 0) triggered.push(rule)
  }
  const serializing = triggered.filter((r) => r.isolation === 'serialized')

  if (serializing.length > 0) {
    return {
      jobs: 1,
      reason: `serialized: ${serializing.map((r) => r.reason).join('; ')}`,
      forcedByCaches: true,
      rules: serializing.map((r) => ({ match: r.match, reason: r.reason })),
    }
  }

  const jobs = requested ?? defaultJobs()
  return {
    jobs,
    reason:
      requested === null
        ? `${jobs} concurrent runs (half of ${availableParallelism()} reported cores)`
        : `${jobs} concurrent runs (--jobs)`,
    forcedByCaches: false,
    rules: [],
  }
}

// ---------------------------------------------------------------------------
// Bounded concurrency
// ---------------------------------------------------------------------------

/**
 * Run `worker` over `items` with at most `limit` in flight.
 *
 * Results come back in input order, because a crew report read out of order is a crew
 * report nobody trusts. The first rejection propagates, so a caller can fail fast.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const bounded = Math.max(1, Math.min(limit, items.length))
  const results = new Array<R>(items.length)
  let next = 0

  const run = async (): Promise<void> => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await worker(items[index] as T, index)
    }
  }

  await Promise.all(Array.from({ length: bounded }, run))
  return results
}

// ---------------------------------------------------------------------------
// crew up
// ---------------------------------------------------------------------------

export interface CrewUpOptions {
  repoRoot: string
  tickets: Ticket[]
  prefix?: string
  base?: string
  worktreeRoot?: string | null
  /** Launch an agent in each worktree. */
  launch: boolean
  runner: string
  /** Injected so tests never spawn a process. */
  launcher?: AgentLauncher
  fetchFirst?: boolean
  /**
   * Optional aids per ticket, for its context bundle.
   *
   * A function rather than a list because relevance is per ticket and depends on the tree that
   * ticket is worked in; the path is the created worktree, passed through from `claimTicket`
   * after the base ref is checked out. This package does not load playbooks to work it out.
   */
  recommend?: (ticket: Ticket, worktreePath: string) => readonly RecommendedResource[]
}

export interface AgentLaunch {
  key: string
  worktree: string
  pid: number | null
  logPath: string
  launched: boolean
  detail: string
  /** True when the launch was reserved but no PID could be durably recorded. */
  pending?: boolean
}

export type AgentLauncher = (options: {
  worktree: string
  key: string
  prompt: string
  logPath: string
  runner: string
}) => Promise<{
  pid: number | null
  detail: string
  /** False only when the launcher proved that no process started. */
  spawned?: boolean
}>

export interface CrewUpResult {
  claims: Claim[]
  launches: AgentLaunch[]
  /** Claims that were refused, with the reason. The rest still stand. */
  failures: Array<{ key: string; reason: string }>
}

/**
 * Claim N tickets and optionally start an agent in each.
 *
 * Claims run one at a time because `git worktree add` mutates the repository's shared
 * administrative area; a partially-created worktree is messy to clean up by hand. Agents
 * then start in parallel, because they only touch their own worktree.
 *
 * A refused claim does not stop the others. A crew of three where one ticket is already
 * claimed should still get two worktrees, not zero.
 */
export async function crewUp(options: CrewUpOptions): Promise<CrewUpResult> {
  const repoRoot = options.repoRoot
  const claims: Claim[] = []
  const failures: Array<{ key: string; reason: string }> = []
  const launches: AgentLaunch[] = []

  for (const ticket of options.tickets) {
    try {
      const recommend = options.recommend
      const result = await claimTicket({
        repoRoot,
        ticket,
        ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
        ...(options.base === undefined ? {} : { base: options.base }),
        worktreeRoot: options.worktreeRoot ?? null,
        runner: options.launch ? options.runner : 'none',
        ...(recommend === undefined ? {} : { recommend: (worktreePath: string) => recommend(ticket, worktreePath) }),
      })
      claims.push(result.claim)
    } catch (err) {
      failures.push({
        key: ticket.ref.key,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (!options.launch) {
    return { claims, launches, failures }
  }

  const launcher = options.launcher ?? launchOpencodeAgent
  const logDir = join(repoRoot, '.anvil', 'logs')
  mkdirSync(logDir, { recursive: true })

  // Agents are independent, so start them concurrently and collect whatever happened.
  const started = await mapWithConcurrency(claims, 4, async (claim) => {
    const logPath = join(logDir, `${claim.key}.log`)
    let reserved: Claim | null = null
    try {
      // The reservation is durable before the launcher can start anything. A competing
      // Office dispatch sees it and refuses, even while the PID is still unknown.
      reserved = await reserveLaunch(repoRoot, claim)
      const result = await launcher({
        worktree: reserved.worktreePath,
        key: reserved.key,
        prompt: agentPrompt(reserved, options.repoRoot),
        logPath,
        runner: options.runner,
      })
      const registration = await recordLaunch({
        repoRoot,
        claim: reserved,
        pid: result.pid,
        ...(result.spawned === false ? { noSpawn: true } : {}),
      })
      if (registration.status === 'refused') throw new Error(registration.reason)
      const launch: AgentLaunch = {
        key: claim.key,
        worktree: claim.worktreePath,
        pid: registration.claim.agent?.pid ?? null,
        logPath,
        launched: registration.status === 'recorded' && result.pid !== null,
        detail:
          registration.status === 'pending'
            ? `${result.detail} (${registration.reason})`
            : registration.claim.agent?.pid === undefined
              ? result.detail
              : `${result.detail} (pid ${String(registration.claim.agent.pid)})`,
        ...(registration.status === 'pending' ? { pending: true } : {}),
      }
      return launch
    } catch (err) {
      // A failure that provably happened before any spawn may clear the reservation. Any
      // other failure stays pending: the process may be running with no recorded PID.
      if (reserved !== null && (err as { noSpawn?: boolean }).noSpawn === true) {
        await recordLaunch({ repoRoot, claim: reserved, pid: null, noSpawn: true }).catch(() => {
          // If even that write fails, the durable reservation stays, which is the safe side.
        })
      }
      return {
        key: claim.key,
        worktree: claim.worktreePath,
        pid: null,
        logPath,
        launched: false,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  })

  launches.push(...started)
  return { claims, launches, failures }
}

/**
 * Reserve a launch on one active claim incarnation, before any process starts.
 *
 * The registry write is the reservation: a dispatch that reads the registry after this
 * sees a pending launch, not an agent-free claim. Throws when the claim changed or is no
 * longer active, because launching under another incarnation would record a PID against
 * the wrong claim.
 */
async function reserveLaunch(repoRoot: string, claim: Claim): Promise<Claim> {
  let reserved: Claim | null = null
  await updateClaims(repoRoot, (registry) => {
    const current = registry.claims.find((c) => c.key === claim.key)
    if (current === undefined || current.state !== 'active' || !sameClaimIncarnation(current, claim)) {
      throw new Error(`the claim ${claim.key} changed before its launch could be reserved`)
    }
    current.agent = {
      ...(current.agent ?? { runner: 'opencode' }),
      launchPending: true,
      launchPendingAt: new Date().toISOString(),
    }
    reserved = structuredClone(current)
  })
  if (reserved === null) throw new Error(`the claim ${claim.key} could not be reserved for a launch`)
  return reserved
}

export type LaunchRegistration =
  | { status: 'recorded'; claim: Claim }
  | { status: 'pending'; claim: Claim; reason: string }
  | { status: 'refused'; reason: string }

/**
 * Record the PID of a reserved launch, or keep it pending.
 *
 * Only the same active claim incarnation that holds the reservation may be updated. A null
 * PID is cleared only when the launcher proved that no process started; otherwise the
 * pending marker stays, so an interrupted launch remains ineligible for Office dispatch
 * until an operator resolves it.
 */
export async function recordLaunch(options: {
  repoRoot: string
  claim: Claim
  pid: number | null
  noSpawn?: boolean
}): Promise<LaunchRegistration> {
  let outcome: LaunchRegistration | null = null
  await updateClaims(options.repoRoot, (registry) => {
    const current = registry.claims.find((c) => c.key === options.claim.key)
    if (current === undefined || !sameClaimIncarnation(current, options.claim)) {
      outcome = { status: 'refused', reason: 'the claim changed while its agent was starting' }
      return
    }
    if (current.state !== 'active') {
      outcome = { status: 'refused', reason: `the claim is ${current.state}` }
      return
    }
    if (current.agent?.launchPending !== true) {
      outcome = { status: 'refused', reason: 'the launch reservation is no longer held by this claim' }
      return
    }
    if (options.pid !== null && (!Number.isInteger(options.pid) || options.pid <= 0 || options.pid > MAX_AGENT_PID)) {
      outcome = { status: 'pending', claim: structuredClone(current), reason: 'the launcher reported a malformed PID' }
      return
    }
    if (options.pid === null && options.noSpawn !== true) {
      outcome = {
        status: 'pending',
        claim: structuredClone(current),
        reason: 'the launcher could not prove that no agent started',
      }
      return
    }
    const agent = { ...(current.agent ?? { runner: 'opencode' }) }
    delete agent.launchPending
    delete agent.launchPendingAt
    if (options.pid === null) {
      current.agent = agent
    } else {
      current.agent = { ...agent, pid: options.pid, launchedAt: new Date().toISOString() }
    }
    outcome = { status: 'recorded', claim: structuredClone(current) }
  })
  return outcome ?? { status: 'refused', reason: 'the claim registry did not answer' }
}

/** Where the launch prompt is written inside the worktree, so argv stays single-line. */
export const PROMPT_FILE = '.anvil/agent-prompt.md'

/**
 * The prompt an agent starts with.
 *
 * It points at the context bundle rather than restating the ticket, so the context file
 * stays the single source of truth. It explicitly forbids pushing: shipping is a human
 * decision, and an agent that pushes is an agent nobody reviewed.
 */
export function agentPrompt(claim: Claim, repoRoot: string): string {
  return [
    `You are working in a dedicated git worktree for ticket ${claim.key}, on branch ${claim.branch}.`,
    '',
    'Start here:',
    "1. Read .anvil/ticket.md. It has the task, the acceptance criteria and this repository's verify commands.",
    '2. Read the repository AGENTS.md if there is one; it still applies.',
    `3. If anything is unclear, the original tickets are in ${join(repoRoot, '.anvil', 'tickets')}.`,
    '',
    'When you finish:',
    '- Run the verify commands from .anvil/ticket.md until they pass. An unverified change is not a proposal.',
    '- Commit your work with a clear message.',
    '- Do NOT push, do NOT open a pull request, and do NOT release the worktree. A pre-push hook in this',
    '  worktree refuses pushes; `anvil ship` is the only path to the remote, and a human runs it.',
    '- If you are blocked, say so in your final message rather than guessing.',
  ].join('\n')
}

/**
 * Start an opencode agent in a worktree, detached.
 *
 * The worktree is the child's cwd rather than an argv entry: OpenCode v2 accepts a cwd-only
 * launch, and keeping the directory out of argv avoids a flag that differs between
 * versions. The process is detached and its stdio redirected to the log so it survives
 * anvil exiting -- a crew is meant to keep working after you close the terminal.
 */
export async function launchOpencodeAgent(options: {
  worktree: string
  key: string
  prompt: string
  logPath: string
  runner: string
  /** Injected so tests never start a process. */
  spawnFn?: typeof spawn
  /** Injected so tests never read the real PATH. */
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}): Promise<{ pid: number | null; detail: string; spawned?: boolean }> {
  const binary = options.runner === 'opencode' ? 'opencode' : options.runner
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  /** Mark a failure that provably happened before any child existed. */
  const noSpawn = (cause: unknown): Error => {
    const failure = new Error(cause instanceof Error ? cause.message : String(cause)) as Error & {
      noSpawn?: boolean
      cause?: unknown
    }
    failure.noSpawn = true
    failure.cause = cause
    return failure
  }

  // The prompt is a multi-line document (see `agentPrompt`), and a newline is one of the
  // characters the Windows shim path refuses in an argv entry: through `cmd.exe` a
  // newline is a command separator, and "refuse, do not escape" is this module's whole
  // policy. So the full prompt is written to a file inside the worktree and argv carries a
  // single-line instruction to read it. That keeps the shim-safety invariant intact while
  // still handing the agent the complete brief.
  const promptFile = PROMPT_FILE
  const promptPath = join(options.worktree, promptFile)
  try {
    mkdirSync(join(options.worktree, '.anvil'), { recursive: true })
    writeFileSync(promptPath, options.prompt, 'utf8')
  } catch (error) {
    // Nothing was spawned: the reservation may be cleared.
    throw noSpawn(error)
  }
  const launchArg = `Read ${promptFile} and follow every instruction in it exactly.`

  const args = ['run', '--print-logs', launchArg]

  // `spawnArgv` rather than `spawn(binary, ...)`: the npm-installed `opencode` is a `.CMD`
  // shim on Windows, and Node's spawn does not resolve PATHEXT, so the bare form fails
  // with ENOENT and the crew reports agents started when nothing is running.
  let resolvedLaunch: ReturnType<typeof spawnArgv>
  try {
    resolvedLaunch = spawnArgv(binary, args, { env, platform })
  } catch (error) {
    // Resolution failed before anything could start. Mark it so the crew can clear its
    // launch reservation instead of leaving an indeterminate pending launch forever.
    throw noSpawn(error)
  }
  const { file, args: argv, resolved } = resolvedLaunch
  const spawnFn = options.spawnFn ?? spawn

  // The agent's output goes to the log file, not to `ignore`. The CLI tells the user
  // "logs at <path>", and a detached agent that outlives the terminal has nowhere else to
  // report a quota error, an auth failure, or a tool call it could not complete.
  //
  // Opened append-only, so our header and the agent's own writes cannot overwrite each
  // other: the child inherits this handle, and two writers on one offset would interleave.
  let log: number | undefined
  try {
    log = openSync(options.logPath, 'a')
    writeSync(log, `launched ${resolved.path} in ${options.worktree}\n`)
  } catch (error) {
    if (log !== undefined) {
      try {
        closeSync(log)
      } catch {
        // Already closed.
      }
    }
    // The descriptor is closed above, and no child exists yet.
    throw noSpawn(error)
  }

  try {
    let child: ReturnType<typeof spawnFn>
    try {
      child = spawnFn(file, argv, {
        cwd: options.worktree,
        // Detached on every platform: the agent must outlive this CLI process. On Windows
        // a non-detached shim (cmd.exe) can exit with the launcher while its node child
        // keeps running, leaving the recorded PID dead beside a live agent.
        detached: true,
        stdio: ['ignore', log, log],
        windowsHide: true,
        ...(resolved.isShim ? { windowsVerbatimArguments: true } : {}),
        env,
      })
    } catch (error) {
      throw noSpawn(error)
    }

    // Wait for the actual spawn/error boundary instead of one turn of the event loop: a
    // successful 'spawn' means the child exists; 'error' means it never started.
    const started = await new Promise<{ ok: true } | { ok: false; error: Error }>((resolve) => {
      child.once('spawn', () => resolve({ ok: true }))
      child.once('error', (error: Error) => resolve({ ok: false, error }))
    })
    if (!started.ok) {
      try {
        writeSync(log, `failed to start ${binary}: ${started.error.message}\n`)
      } catch {
        // The failure detail below is still reported.
      }
      return { pid: null, detail: `failed to start ${binary}: ${started.error.message}`, spawned: false }
    }

    child.unref()
    const pid = child.pid ?? null
    try {
      writeSync(log, `pid ${String(pid ?? 'unknown')}\n\n`)
    } catch {
      // The child is running and its pid is known; a log write failure is not a launch
      // uncertainty.
    }
    return {
      pid,
      detail: `started ${binary} (pid ${String(pid ?? 'unknown')}), logs at ${options.logPath}`,
      ...(pid === null ? {} : { spawned: true }),
    }
  } finally {
    // The child inherited the handle; the parent's copy is always closed, including when
    // anything above throws after the open.
    if (log !== undefined) closeSync(log)
  }
}

/** Is a launched agent still running? Preserved for callers that need the boolean contract. */
export function isProcessAlive(pid: number): boolean {
  return probeProcessLiveness(pid) === 'alive'
}

export type ProcessLiveness = 'alive' | 'not-running' | 'unknown'

/**
 * Tri-state process liveness.
 *
 * A successful probe and `EPERM` prove the process exists. `ESRCH` proves it does not.
 * Anything else -- an invalid PID, a platform error, a permission failure without a code --
 * is unknown, never "not running": reporting absence we did not observe would let a crew
 * hide a live agent.
 */
export function probeProcessLiveness(
  pid: number,
  probe: (pid: number, signal: 0) => void = (target, signal) => process.kill(target, signal),
): ProcessLiveness {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_AGENT_PID) return 'unknown'
  try {
    // Signal 0 tests for existence without signalling.
    probe(pid, 0)
    return 'alive'
  } catch (err) {
    const code = (err as { code?: unknown }).code
    // EPERM means it exists but is owned by someone else.
    if (code === 'EPERM') return 'alive'
    if (code === 'ESRCH') return 'not-running'
    return 'unknown'
  }
}

// ---------------------------------------------------------------------------
// crew verify
// ---------------------------------------------------------------------------

export interface VerifyResult {
  key: string
  worktree: string
  ok: boolean
  /**
   * When this claim's verification completed, including an early failure with no command.
   * Evidence ordering uses it instead of the time the whole crew result was written, so a
   * slow sibling cannot make an earlier failure look newer than a later pass.
   */
  completedAt: string
  /** Per-command outcomes. */
  commands: Array<{
    command: string
    /** The directory the command actually ran in, not just the claim worktree. */
    cwd: string
    ok: boolean
    code: number
    /** False when no process exit was observed, such as a spawn failure or timeout. */
    exitObserved: boolean
    /** Revision sampled immediately before this command, when supplied by the runner. */
    revision: string | null
    /** Revision sampled immediately after the command; a difference means it did not check one tree. */
    revisionAfter: string | null
    /**
     * Repo-relative directory this command was logically run for. Set when the physical cwd
     * is an isolated snapshot outside the worktree, so evidence can still name the plan dir.
     */
    logicalCwd?: string
    /** When the runner observed the command start, for evidence bounds. */
    startedAt: string | null
    /** When the runner observed the command finish, for completion-order evidence retention. */
    completedAt: string | null
    detail: string
  }>
  error?: string
}

export interface CrewVerifyOptions {
  repoRoot: string
  /** Only verify these claims; all active claims when omitted. */
  keys?: readonly string[]
  /** Concurrency override. */
  jobs?: number | null
  /** Skip the cache policy and use --jobs literally. */
  forceParallel?: boolean
  /** Injected so tests never execute a build. */
  run: (
    command: string,
    cwd: string,
  ) => Promise<{
    ok: boolean
    code: number
    stdout: string
    stderr: string
    /** False when no process exit was observed, such as a spawn failure or timeout. */
    exitObserved?: boolean
    /** Revision sampled immediately before this command, when available. */
    revision?: string | null
    /** Revision sampled immediately after the command, when available. */
    revisionAfter?: string | null
    /** Repo-relative plan directory, when the runner relocated the command to a snapshot. */
    logicalCwd?: string
    /** When the runner observed the command start, for evidence bounds. */
    startedAt?: string | null
    /** When the runner observed the command finish, for completion-order evidence retention. */
    completedAt?: string | null
  }>
  read?: (rel: string) => string | null
  /**
   * Optional shared verification plan from the CLI, which also owns the owner declarations.
   * Each entry names the command and its repo-relative directory. Without it, detected
   * commands from the profile are used at the profile's project directory.
   */
  verification?: (profile: ProjectProfile) => Array<{ cmd: string; dir: string }>
}

export interface CrewVerifyResult {
  results: VerifyResult[]
  ok: boolean
  concurrency: ConcurrencyDecision
  /** Claims that had nothing to verify, e.g. a worktree that vanished. */
  skipped: Array<{ key: string; reason: string }>
  /**
   * Explicit `--key` entries that matched no active claim, in the order given.
   *
   * Kept separate from `skipped`: a vanished worktree was selected and could not run,
   * while an unmatched key selected nothing at all. The caller decides the exit code;
   * `ok` stays about the worktrees that did run.
   */
  unmatchedKeys: string[]
}

/**
 * Run each worktree's verify commands.
 *
 * `ok` is false if **any** worktree failed. A green aggregate must never hide a red
 * member, because the whole value of a crew is trusting the aggregate.
 */
export async function crewVerify(options: CrewVerifyOptions): Promise<CrewVerifyResult> {
  const mainRoot = (await mainWorktreeRoot(options.repoRoot)) ?? options.repoRoot
  const registry = readClaims(mainRoot)
  const active = registry.claims.filter((c) => c.state === 'active')
  // An explicit key that names no active claim is reported, never silently dropped: the
  // empty run that follows would otherwise look like a green verification of that key.
  const unmatchedKeys = (options.keys ?? []).filter((key) => !active.some((claim) => claim.key === key))
  const targets = active.filter((c) => options.keys === undefined || options.keys.includes(c.key))

  const skipped: Array<{ key: string; reason: string }> = []
  const runnable: Claim[] = []
  for (const claim of targets) {
    if (!existsSync(claim.worktreePath)) {
      skipped.push({
        key: claim.key,
        reason: `worktree is gone: ${claim.worktreePath}`,
      })
      continue
    }
    runnable.push(claim)
  }

  // The cache policy comes from *every* worktree's profile: they are the same project and
  // the caches are shared across all of them. A crew is only as parallel as its most
  // restricted stack -- one Gradle worktree serializes the whole crew, even when another
  // worktree is a content-addressed Go module.
  const profiled = runnable.map((claim) => ({ claim, profile: buildProfileFor(claim.worktreePath) }))
  const combined = {
    stacks: profiled.flatMap(({ profile }) => profile.stacks),
    languages: profiled.flatMap(({ profile }) => profile.languages),
  }
  const decision =
    options.forceParallel === true && options.jobs != null
      ? {
          jobs: Math.max(1, options.jobs),
          reason: `${options.jobs} concurrent runs (--jobs, cache policy overridden)`,
          forcedByCaches: false,
          rules: [],
        }
      : concurrencyFor(combined, options.jobs ?? null)

  const results = await mapWithConcurrency(profiled, decision.jobs, async ({ claim, profile }) => {
    const plan =
      options.verification?.(profile) ?? verifyCommandsFor(profile).map((cmd) => ({ cmd, dir: profile.projectDir }))
    if (plan.length === 0) {
      return {
        key: claim.key,
        worktree: claim.worktreePath,
        ok: false,
        completedAt: new Date().toISOString(),
        commands: [],
        error: 'no verify command detected',
      }
    }
    const perCommand: VerifyResult['commands'] = []
    for (const entry of plan) {
      const verifyCwd = entry.dir === '' ? claim.worktreePath : join(claim.worktreePath, entry.dir)
      const outcome = await options.run(entry.cmd, verifyCwd)
      perCommand.push({
        command: entry.cmd,
        cwd: verifyCwd,
        ok: outcome.ok,
        code: outcome.code,
        exitObserved: outcome.exitObserved ?? true,
        revision: outcome.revision ?? null,
        revisionAfter: outcome.revisionAfter ?? null,
        ...(outcome.logicalCwd === undefined ? {} : { logicalCwd: outcome.logicalCwd }),
        startedAt: outcome.startedAt ?? null,
        completedAt: outcome.completedAt ?? null,
        detail: outcome.ok ? '' : (outcome.stderr || outcome.stdout).slice(0, 300),
      })
      // Stop at the first failure: running lint after tests failed is wasted time, and the
      // failure is already recorded.
      if (!outcome.ok) break
    }
    return {
      key: claim.key,
      worktree: claim.worktreePath,
      ok: perCommand.every((c) => c.ok),
      // The claim's own completion, not the aggregate write time of the whole crew.
      completedAt: perCommand.at(-1)?.completedAt ?? new Date().toISOString(),
      commands: perCommand,
    }
  })

  return {
    results,
    ok: results.every((r) => r.ok),
    concurrency: decision,
    skipped,
    unmatchedKeys,
  }
}

function verifyCommandsFor(profile: ProjectProfile): string[] {
  const order: Array<keyof ProjectProfile['commands']> = ['testFast', 'test', 'typecheck', 'lint', 'build']
  const out: string[] = []
  for (const kind of order) {
    const entry = profile.commands[kind]?.[0]
    if (entry === undefined) continue
    if (out.includes(entry.cmd)) continue
    out.push(entry.cmd)
  }
  return out
}

function buildProfileFor(dir: string): ProjectProfile {
  return buildProfile(dir, {
    root: dir,
    host: null,
    remote: null,
    defaultBranch: null,
  }).profile
}
