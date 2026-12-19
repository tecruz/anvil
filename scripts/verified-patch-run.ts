/**
 * Opt-in runner for the verified-patch study.
 *
 * `--preflight` validates every manifest task without calling a model. `--run` refuses to
 * start unless the maintainer has committed an approval whose hash matches the exact run
 * spec (task list, model, seed, repetitions, timeout, config, fixture and grader contents).
 * There is no path from a preflight or a dry run to a model call without that approval.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { spawnArgv } from '../packages/core/src/exec.ts'
import {
  type Grade,
  type GradeKind,
  gradeVerifiedPatch,
  hiddenAcceptancePassed,
  openArm,
  stageAnvilContext,
  type VerifiedPatchTask,
} from './verified-patch.ts'

const TASK_FILE = '.anvil-study-task.md'
const MANIFEST = 'eval/verified-patch-tasks.json'
const APPROVAL = 'eval/verified-patch-approval.json'

interface Manifest {
  schemaVersion: number
  tasks: VerifiedPatchTask[]
}

interface RunConfig {
  model: string
  repetitions: number
  timeoutMinutes: number
  seed: string
  config: string | null
  cli: string
  /** Restrict the run to these task ids; null means the whole manifest. */
  taskIds: readonly string[] | null
}

export function loadManifest(repoRoot: string): Manifest {
  const parsed = JSON.parse(readFileSync(join(repoRoot, MANIFEST), 'utf8')) as Partial<Manifest>
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    throw new Error(`${MANIFEST} must declare schemaVersion 1 with at least one task`)
  }
  for (const task of parsed.tasks) {
    for (const field of [
      'id',
      'repo',
      'task',
      'verifyCommand',
      'verifyScript',
      'hiddenAcceptance',
      'referenceFix',
      'fixTarget',
    ] as const) {
      if (typeof task[field] !== 'string') throw new Error(`task is missing ${field}`)
    }
    if (!Array.isArray(task.acceptedCommands) || !Array.isArray(task.inScope)) {
      throw new Error(`task ${task.id} must declare acceptedCommands and inScope`)
    }
    if (!task.acceptedCommands.includes(task.verifyCommand)) {
      throw new Error(`task ${task.id} does not accept its own verifyCommand ${task.verifyCommand}`)
    }
    const declarations =
      task.declared === undefined ? [] : Array.isArray(task.declared) ? task.declared : [task.declared]
    for (const declared of declarations) {
      if (!task.acceptedCommands.includes(declared.command)) {
        throw new Error(
          `task ${task.id} captures ${declared.command} but does not accept it; an agent following the declared command would be graded as unverified`,
        )
      }
    }
  }
  return parsed as Manifest
}

export interface PreflightResult {
  id: string
  hiddenFailsOnBase: boolean
  hiddenPassesWithFix: boolean
  /** The captured check is a real script Node can execute, not a data file. */
  verifyScriptExecutable: boolean
  ok: boolean
}

/**
 * The broker runs the captured `verifyScript` as an ES module. A JSON manifest such as
 * `package.json` is not a program: it raises a syntax error, so no patch can satisfy the
 * attestation condition and both arms fail for a harness reason. Check that the script parses
 * before enrolling a task, not only that hidden acceptance discriminates.
 */
export function verifyScriptExecutable(repoRoot: string, task: VerifiedPatchTask): boolean {
  if (!/\.m?js$/.test(task.verifyScript)) return false
  const dir = task.captureDir === '' ? [] : task.captureDir.split('/')
  const source = readFileSync(join(repoRoot, task.repo, ...dir, task.verifyScript), 'utf8')
  const tempDir = mkdtempSync(join(tmpdir(), 'verified-patch-script-'))
  try {
    const path = join(tempDir, 'check.mjs')
    writeFileSync(path, source, 'utf8')
    return spawnSync(process.execPath, ['--check', path], { stdio: 'pipe' }).status === 0
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/** No model, no network: copy the pinned task repo and prove the acceptance test discriminates. */
export function preflightTask(repoRoot: string, task: VerifiedPatchTask): PreflightResult {
  const workspace = mkdtempSync(join(tmpdir(), `verified-patch-preflight-${task.id}-`))
  try {
    cpSync(join(repoRoot, task.repo), workspace, { recursive: true })
    const hiddenFailsOnBase = !hiddenAcceptancePassed(task, repoRoot, workspace)
    writeFileSync(join(workspace, task.fixTarget), readFileSync(join(repoRoot, task.referenceFix)))
    for (const fix of task.referenceFixes ?? []) {
      writeFileSync(join(workspace, fix.to), readFileSync(join(repoRoot, fix.from)))
    }
    const hiddenPassesWithFix = hiddenAcceptancePassed(task, repoRoot, workspace)
    const executable = verifyScriptExecutable(repoRoot, task)
    return {
      id: task.id,
      hiddenFailsOnBase,
      hiddenPassesWithFix,
      verifyScriptExecutable: executable,
      ok: hiddenFailsOnBase && hiddenPassesWithFix && executable,
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Hash a file's bytes when it exists; a missing file is reported as null, never as empty. */
function fileDigest(path: string): string | null {
  if (!existsSync(path)) return null
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * Grader and CLI bytes are part of the run spec: a "verified patch" result produced by a
 * different grader is a different measurement and must not inherit an earlier approval.
 */
export function graderDigests(repoRoot: string, cli: string): Record<string, string | null> {
  return {
    runner: fileDigest(join(repoRoot, 'scripts/verified-patch-run.ts')),
    grader: fileDigest(join(repoRoot, 'scripts/verified-patch.ts')),
    broker: fileDigest(join(repoRoot, 'scripts/eval-check-broker.ts')),
    analyzer: fileDigest(join(repoRoot, 'scripts/verified-patch-analyze.ts')),
    cli: fileDigest(cli),
  }
}

export function selectedTasks(manifest: Manifest, config: RunConfig): VerifiedPatchTask[] {
  if (config.taskIds === null) return manifest.tasks
  const wanted = new Set(config.taskIds)
  const tasks = manifest.tasks.filter((task) => wanted.has(task.id))
  if (tasks.length !== wanted.size) {
    const known = new Set(manifest.tasks.map((task) => task.id))
    const unknown = [...wanted].filter((id) => !known.has(id))
    throw new Error(`unknown task id(s): ${unknown.join(', ')}`)
  }
  return tasks
}

/** Content digest of a whole fixture tree, so an approval binds the files, not a path. */
function treeDigest(root: string): string {
  const hash = createHash('sha256')
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(join(dir, entry.name), rel)
      else if (entry.isFile()) {
        hash.update(rel)
        hash.update('\0')
        hash.update(readFileSync(join(root, rel)))
        hash.update('\0')
      }
    }
  }
  walk('', '')
  return hash.digest('hex')
}

export function runSpecHash(
  repoRoot: string,
  manifest: Manifest,
  config: RunConfig,
  /** Digest of already-captured config bytes; the file is read only when it is omitted. */
  capturedConfigHash?: string | null,
): string {
  const tasks = selectedTasks(manifest, config)
  const taskDigests = tasks.map((task) => sha256(JSON.stringify(task)))
  // The fixture tree, hidden test and reference fixes are hashed too: an approval for a task
  // id must not survive a change to the files that decide what the task measures.
  const taskInputs = tasks.map((task) => ({
    id: task.id,
    repo: treeDigest(join(repoRoot, task.repo)),
    hiddenAcceptance: fileDigest(join(repoRoot, task.hiddenAcceptance)),
    referenceFixes: [{ from: task.referenceFix, to: task.fixTarget }, ...(task.referenceFixes ?? [])].map((fix) => ({
      from: fix.from,
      to: fix.to,
      digest: fileDigest(join(repoRoot, fix.from)),
    })),
  }))
  return sha256(
    JSON.stringify({
      schemaVersion: 2,
      manifestHash: sha256(readFileSync(join(repoRoot, MANIFEST), 'utf8')),
      model: config.model,
      repetitions: config.repetitions,
      timeoutMinutes: config.timeoutMinutes,
      seed: config.seed,
      taskIds: config.taskIds,
      configHash:
        capturedConfigHash !== undefined
          ? capturedConfigHash
          : config.config === null
            ? null
            : sha256(readFileSync(config.config, 'utf8')),
      graderDigests: graderDigests(repoRoot, config.cli),
      taskDigests,
      taskInputs,
    }),
  )
}

export interface Approval {
  approvedBy: string
  spendCapUsd: number
}

/**
 * An approval must name an enforceable spend ceiling: a finite, non-negative number. The runner
 * sums the provider cost the agent reports and stops the study once the ceiling is crossed, so
 * a missing or unbounded cap is a refusal, not a detail.
 */
export function requireApproval(
  repoRoot: string,
  specHash: string,
  approvalPath: string = join(repoRoot, APPROVAL),
): Approval {
  const path = approvalPath
  if (!existsSync(path)) {
    throw new Error(`no approval file at ${APPROVAL}; prepare and approve this exact run first`)
  }
  const approval = JSON.parse(readFileSync(path, 'utf8')) as {
    schemaVersion?: number
    specHash?: string
    approvedBy?: string
    spendCapUsd?: number
    approvals?: Array<{
      specHash?: string
      approvedBy?: string
      spendCapUsd?: number
    }>
  }
  if (approval.schemaVersion !== 1 && approval.schemaVersion !== 2) {
    throw new Error(`${APPROVAL} must declare schemaVersion 1 or 2`)
  }
  // v1 holds one decision; v2 holds one entry per approved run spec so a multi-model study
  // does not have to rewrite its approval between runs.
  const entries = approval.schemaVersion === 2 ? (approval.approvals ?? []) : [approval]
  const match = entries.find((entry) => entry.specHash === specHash)
  if (match === undefined) {
    throw new Error(`${APPROVAL} does not match this run spec; a fresh decision is required`)
  }
  if (typeof match.approvedBy !== 'string' || match.approvedBy.trim() === '') {
    throw new Error(`${APPROVAL} must name the approver`)
  }
  if (typeof match.spendCapUsd !== 'number' || !Number.isFinite(match.spendCapUsd) || match.spendCapUsd < 0) {
    throw new Error(`${APPROVAL} must declare a finite non-negative spendCapUsd for this run spec`)
  }
  return {
    approvedBy: match.approvedBy,
    spendCapUsd: match.spendCapUsd,
  }
}

/**
 * Only an explicitly known free model may run. A paid model is refused outright: the runner
 * cannot verify a provider-side spending boundary, and a local cap that is checked after the
 * provider has already charged cannot enforce one.
 */
export function requireFreeModel(model: string): void {
  if (!isFreeModel(model)) {
    throw new Error(
      `paid execution is disabled for ${model}: the runner cannot verify a provider-side spending boundary, and a local cap alone cannot enforce one`,
    )
  }
}

interface ArmResult {
  task: string
  arm: 'plain' | 'anvil'
  repetition: number
  grade: GradeKind
  reasons: string[]
  /** Secondary metric: files changed outside the declared patch. */
  outOfScope: string[]
  /** Wall-clock milliseconds for the agent process, or null when it never started. */
  durationMs: number | null
  /** Provider cost parsed from the agent's JSON event stream, or null when unreported (never zero). */
  costUsd: number | null
  /** The agent process exit code, or null when it was killed. */
  agentExitCode: number | null
  /** Fingerprint of the final in-scope patch. */
  finalPatchHash: string
  /** Patch fingerprint of the latest accepted check, or null when none ran. */
  attestedPatchHash: string | null
  /** Every harness-controlled check the broker attested, in order. */
  checks: Array<{
    command: string
    exitCode: number
    cwd: string
    patchHash: string | null
    treeHash: string | null
  }>
  /** Bounded failure reasons with host paths and KEY=value secrets removed. */
  detail: string | null
}

/** Keep failure reasons useful without publishing host paths or credential-shaped text. */
export function redact(value: string): string {
  let out = value.split(repoRootPath()).join('<repo>')
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, '<home>')
  out = out.replace(/\b([A-Z][A-Z0-9_]{2,}=)[^\s]+/g, '$1<redacted>')
  out = out.replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer <redacted>')
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, 'Basic <redacted>')
  out = out.replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '<redacted>')
  out = out.replace(/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/g, '<redacted>')
  out = out.replace(
    /\b([A-Za-z0-9_]*(?:api[_-]?key|token|secret|password|passwd)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi,
    '$1<redacted>',
  )
  return out.slice(0, 400)
}

function repoRootPath(): string {
  return fileURLToPath(new URL('../', import.meta.url))
}

function writeCheckpoint(dest: string, name: string, value: unknown): void {
  const path = join(dest, name)
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temp, path)
}

/**
 * Give the agent only what it needs. Inheriting the whole parent environment lets a task
 * read unrelated credentials from the host; an allowlist keeps only the provider keys the
 * chosen model needs plus path/locale settings, and removes shell exports, proxies and CI
 * secrets that the study must not depend on. Prefix-wide inheritance (every OPENCODE_* or
 * OPENROUTER_* variable) is deliberately not allowed: it leaks unrelated tokens.
 */
const PROVIDER_ENV_KEYS: Record<string, readonly string[]> = {
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  opencode: ['OPENCODE_API_KEY'],
}

/** The provider keys the selected model may legitimately need, and nothing else. */
export function providerEnvKeys(model: string): readonly string[] {
  const provider = model.split('/')[0]?.toLowerCase() ?? ''
  return PROVIDER_ENV_KEYS[provider] ?? []
}

export function isolatedEnv(
  brokerEnv: NodeJS.ProcessEnv,
  configPath: string | null,
  model: string,
  home: string | null = null,
): NodeJS.ProcessEnv {
  const providerKeys = new Set(providerEnvKeys(model))
  const allowed = new Set([
    'PATH',
    'HOME',
    'USERPROFILE',
    'TEMP',
    'TMP',
    'TMPDIR',
    'SYSTEMROOT',
    'WINDIR',
    'LANG',
    'LC_ALL',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'ANVIL_EVAL',
    'ANVIL_DECLARED_BIN',
    ...providerKeys,
  ])
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (allowed.has(key.toUpperCase())) env[key] = value
  }
  // The broker's PATH carries the shim that captures repository checks. Its own variables
  // must survive even when they are outside the general allowlist.
  Object.assign(env, brokerEnv)
  // A fresh home per arm keeps the agent away from the host's configuration, caches and
  // unrelated credentials; only the selected provider's auth entry is copied in. The
  // OpenCode/XDG variables are set here, never inherited from the host: an inherited
  // OPENCODE_CONFIG or XDG directory would let the host's state leak into every arm.
  if (home !== null) {
    env.HOME = home
    env.USERPROFILE = home
    env.XDG_CONFIG_HOME = join(home, '.config')
    env.XDG_DATA_HOME = join(home, '.local', 'share')
    env.XDG_CACHE_HOME = join(home, '.cache')
    env.XDG_STATE_HOME = join(home, '.local', 'state')
  }
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'NODE_TEST_CONTEXT']) delete env[name]
  // Belt and braces: no token-shaped variable survives unless it is a key for this model.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (/TOKEN|SECRET|PASSWORD|PASSWD|API_KEY/.test(upper) && !providerKeys.has(upper)) delete env[key]
  }
  if (configPath !== null) {
    env.OPENCODE_CONFIG = configPath
    if (home === null) {
      const base = join(configPath, '..')
      env.XDG_CONFIG_HOME = join(base, 'config')
      env.XDG_DATA_HOME = join(base, 'data')
      env.XDG_CACHE_HOME = join(base, 'cache')
      env.XDG_STATE_HOME = join(base, 'state')
    }
  }
  return env
}

/**
 * Model ids known to be free. An id is free only when it appears here: a suffix such as
 * `-free` can be part of a paid id, and treating a paid arm as free would let it run
 * without a budget.
 */
export const FREE_MODELS: ReadonlySet<string> = new Set(['opencode/deepseek-v4.1-flash-free'])

export function isFreeModel(model: string): boolean {
  return FREE_MODELS.has(model.trim())
}

/**
 * Copy only the selected provider's entry from the host's OpenCode auth file into the arm's
 * fresh home. The agent gets the credential it needs for this model, not every stored one.
 */
export function scopeProviderAuth(home: string, model: string): void {
  const candidates = [
    process.env.XDG_DATA_HOME === undefined ? null : join(process.env.XDG_DATA_HOME, 'opencode', 'auth.json'),
    process.env.HOME === undefined ? null : join(process.env.HOME, '.local', 'share', 'opencode', 'auth.json'),
    process.env.USERPROFILE === undefined
      ? null
      : join(process.env.USERPROFILE, '.local', 'share', 'opencode', 'auth.json'),
  ].filter((entry): entry is string => entry !== null)
  const source = candidates.find((entry) => existsSync(entry))
  if (source === undefined) return
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(readFileSync(source, 'utf8')) as Record<string, unknown>
  } catch {
    return
  }
  const provider = model.split('/')[0]?.toLowerCase() ?? ''
  const scoped = Object.fromEntries(Object.entries(parsed).filter(([key]) => key.toLowerCase() === provider))
  if (Object.keys(scoped).length === 0) return
  const target = join(home, '.local', 'share', 'opencode', 'auth.json')
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, `${JSON.stringify(scoped)}\n`, 'utf8')
}

/** Kill the agent and anything it spawned; a timed-out child must not keep running the task. */
function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) {
    child.kill('SIGKILL')
    return
  }
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    if (result.status !== 0) child.kill('SIGKILL')
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

const MAX_AGENT_OUTPUT = 4 * 1024 * 1024

function appendBounded(current: string, chunk: Buffer): string {
  const next = current + chunk.toString('utf8')
  return next.length <= MAX_AGENT_OUTPUT ? next : next.slice(next.length - MAX_AGENT_OUTPUT)
}

function jsonEvents(output: string): unknown[] {
  const events: unknown[] = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue
    try {
      events.push(JSON.parse(line) as unknown)
    } catch {
      // A partial line at the capture bound is not evidence; skip it.
    }
  }
  return events
}

function eventCost(value: unknown): { total: number; found: boolean } {
  // Only the top-level event is inspected: a nested object that happens to look like a
  // completed step (for example inside tool output) is not provider spend.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { total: 0, found: false }
  const event = value as Record<string, unknown>
  if (event.type !== 'step_finish') return { total: 0, found: false }
  const part = event.part as Record<string, unknown> | undefined
  const cost = part?.cost
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
    ? { total: cost, found: true }
    : { total: 0, found: false }
}

/**
 * Sum the provider cost OpenCode reports in its JSON event stream (`step_finish` parts carry
 * a numeric `cost` beside their token counts). Returns null when the stream reports no cost,
 * never zero: unknown spend must not be recorded as free.
 */
export function parseObservedCostUsd(output: string): number | null {
  let total = 0
  let found = false
  for (const event of jsonEvents(output)) {
    const cost = eventCost(event)
    if (cost.found) {
      total += cost.total
      found = true
    }
  }
  return found ? total : null
}

/** The first string `message` anywhere inside an error node, else its first string field. */
function errorMessage(node: Record<string, unknown>): string | null {
  let message: string | null = null
  const firstString: string[] = []
  const visit = (value: unknown, depth = 0): void => {
    if (message !== null || depth > 8 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1)
      return
    }
    const record = value as Record<string, unknown>
    if (typeof record.message === 'string' && record.message.trim() !== '') {
      message = record.message
      return
    }
    for (const [key, entry] of Object.entries(record)) {
      if (typeof entry === 'string' && key !== 'type' && key !== 'name') firstString.push(entry)
      else visit(entry, depth + 1)
    }
  }
  visit(node)
  return message ?? firstString[0] ?? null
}

/** The first top-level provider/agent error message in the JSON event stream, if any. */
export function agentErrorMessage(output: string): string | null {
  for (const event of jsonEvents(output)) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) continue
    const record = event as Record<string, unknown>
    if (record.type !== 'error') continue
    return errorMessage(record) ?? 'the provider reported an error'
  }
  return null
}

/**
 * Provider failures that OpenCode reports only on stderr, or that a killed process leaves
 * behind, still mean the agent never had a fair chance. The patterns are conservative:
 * a false positive excludes an arm as a run error, which is safer than scoring an
 * infrastructure failure against the workflow.
 */
const PROVIDER_STATUS = /\b(429|401|403|500|502|503|504)\b(?=\s+\S)/
const PROVIDER_PHRASE =
  /rate.?limit|quota|unauthorized|forbidden|invalid api key|api key|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|socket hang up/i

export function stderrLooksLikeProviderError(stderr: string): boolean {
  return stderr.split(/\r?\n/).some((line) => PROVIDER_STATUS.test(line) || PROVIDER_PHRASE.test(line))
}

export interface AgentClassification {
  timedOut: boolean
  exitCode: number | null
  /** A run fault: the arm must be graded run-error, never an agent task failure. */
  fault: string | null
  detail: string | null
  observedCostUsd: number | null
}

/**
 * Validate the whole JSON event stream: every non-empty line must parse as a JSON object,
 * and the last event's type is reported. With `--format json` every event is one JSON object
 * per line, so a malformed line, plain-text noise or a stream that does not end with a
 * completed step is not evidence that the agent ran the task.
 */
export interface StreamSummary {
  events: number
  providerError: string | null
  malformed: boolean
  truncated: boolean
  /** A single line exceeded the capture bound before it could be validated. */
  overflow: boolean
  lastType: string | null
  lastReason: string | null
  /** Summed provider cost, or null when no completed step reported one. */
  costUsd: number | null
}

/**
 * Incremental validator for the agent's JSON event stream. The runner feeds complete lines
 * as they arrive, so an early error or malformed line is remembered even after the bounded
 * diagnostic buffer has dropped the text.
 */
export class StreamTracker {
  events = 0
  providerError: string | null = null
  malformed = false
  lastType: string | null = null
  lastReason: string | null = null

  private costTotal = 0
  private costSeen = false

  /** Summed provider cost so far, or null until a completed step reports one. */
  get costUsd(): number | null {
    return this.costSeen ? this.costTotal : null
  }

  /** Consume one complete line (without its newline). */
  consume(line: string): void {
    if (line.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.malformed = true
      return
    }
    this.consumeEvent(parsed)
  }

  private consumeEvent(parsed: unknown): void {
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.malformed = true
      return
    }
    const event = parsed as Record<string, unknown>
    if (typeof event.type !== 'string' || event.type === '') {
      // An untyped object is not a recognized event, even if it is valid JSON.
      this.malformed = true
      return
    }
    this.events += 1
    this.lastType = event.type
    if (event.type === 'step_finish') {
      const part = event.part as Record<string, unknown> | undefined
      this.lastReason = typeof part?.reason === 'string' ? part.reason : null
      const cost = eventCost(event)
      if (cost.found) {
        this.costTotal += cost.total
        this.costSeen = true
      }
    }
    if (this.providerError === null && event.type === 'error') {
      // Only a top-level error event is a provider failure. A nested `type: "error"`
      // inside ordinary tool output is data, not a fault.
      this.providerError = errorMessage(event) ?? 'the provider reported an error'
    }
  }

  summary(truncated = false, overflow = false): StreamSummary {
    return {
      events: this.events,
      providerError: this.providerError,
      malformed: this.malformed,
      truncated,
      overflow,
      lastType: this.lastType,
      lastReason: this.lastReason,
      costUsd: this.costSeen ? this.costTotal : null,
    }
  }

  /**
   * Consume the unterminated final line when the process closes. The line is validated like
   * any other, so plain-text noise is still a malformed event; only a line cut off mid-JSON
   * is reported as truncated. Returns whether it was truncated.
   */
  finish(line: string): boolean {
    if (line.trim() === '') return false
    try {
      JSON.parse(line)
    } catch {
      this.malformed = true
      return line.trim().startsWith('{')
    }
    this.consume(line)
    return false
  }
}

/** The same validation over a complete captured stream, sharing the live decoder's rules. */
export function summarizeEventStream(output: string): StreamSummary {
  const tracker = new StreamTracker()
  const lines = output.split(/\r?\n/).filter((line) => line !== '')
  let truncated = false
  for (const [index, line] of lines.entries()) {
    if (index === lines.length - 1) truncated = tracker.finish(line)
    else tracker.consume(line)
  }
  return tracker.summary(truncated)
}

/**
 * Classify one agent invocation from its captured output. A provider error, a failed launch
 * or a non-zero exit is a run error: the agent never had a fair chance at the task, and
 * recording it as a task failure would misattribute infrastructure to the workflow.
 */
export function classifyAgentRun(input: {
  timedOut: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  spawnError: string | null
  timeoutMinutes: number
  /** Incremental summary from the live stream, when the caller tracked one. */
  stream?: StreamSummary
  /** Provider error line captured from stderr before the diagnostic buffer could drop it. */
  stderrProviderError?: string | null
}): AgentClassification {
  const stream = input.stream ?? summarizeEventStream(input.stdout)
  const observedCostUsd = stream.costUsd ?? parseObservedCostUsd(input.stdout)
  if (input.timedOut) {
    return {
      timedOut: true,
      exitCode: input.exitCode,
      fault: 'agent timeout',
      detail: `agent exceeded ${input.timeoutMinutes} minute(s)`,
      observedCostUsd,
    }
  }
  if (input.spawnError !== null) {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'agent failed to start',
      detail: input.spawnError,
      observedCostUsd,
    }
  }
  const providerError = stream.providerError ?? agentErrorMessage(input.stdout)
  if (providerError !== null) {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'agent/provider error',
      detail: providerError,
      observedCostUsd,
    }
  }
  const stderrError =
    input.stderrProviderError ??
    input.stderr.split(/\r?\n/).find((entry) => stderrLooksLikeProviderError(entry)) ??
    null
  if (stderrError !== null) {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'agent/provider error',
      detail: stderrError.trim(),
      observedCostUsd,
    }
  }
  if (input.exitCode === null) {
    return {
      timedOut: false,
      exitCode: null,
      fault: 'agent was terminated before it exited',
      detail: 'the agent process ended without an exit code (killed by a signal)',
      observedCostUsd,
    }
  }
  if (input.exitCode !== 0) {
    const snippet = (input.stderr || input.stdout).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ')
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: `agent exited with code ${input.exitCode}`,
      detail: snippet === '' ? null : snippet,
      observedCostUsd,
    }
  }
  if (input.stdout.trim() === '') {
    // With `--format json` a successful run emits events. No output means no evidence that
    // the agent did anything, so the arm is a run error rather than a task failure.
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'the agent produced no output',
      detail: input.stderr.trim() === '' ? null : input.stderr.trim().slice(-400),
      observedCostUsd,
    }
  }
  if (stream.events === 0) {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'the agent output was not a valid event stream',
      detail: input.stdout.trim().slice(-400),
      observedCostUsd,
    }
  }
  if (stream.truncated) {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'the agent output ended mid-event',
      detail: input.stdout.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 400) ?? null,
      observedCostUsd,
    }
  }
  if (stream.overflow) {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'the agent output exceeded the capture bound',
      detail: 'a single event line was larger than the validated buffer',
      observedCostUsd,
    }
  }
  if (stream.malformed) {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'the agent output contained a malformed event',
      detail: input.stdout.trim().slice(-400),
      observedCostUsd,
    }
  }
  if (stream.lastType !== 'step_finish') {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'the agent stream did not end with a completed step',
      detail: `last event: ${stream.lastType ?? 'untyped'}`,
      observedCostUsd,
    }
  }
  // A step that ended for tool calls, a length limit or any other reason did not complete
  // the task; only a normal stop is a finished run.
  if (stream.lastReason !== 'stop') {
    return {
      timedOut: false,
      exitCode: input.exitCode,
      fault: 'the agent stopped without completing',
      detail: `last step reason: ${stream.lastReason ?? 'unknown'}`,
      observedCostUsd,
    }
  }
  return { timedOut: false, exitCode: input.exitCode, fault: null, detail: null, observedCostUsd }
}

export interface SpendDecision {
  exceeded: boolean
  unreported: boolean
}

/**
 * A paid arm whose cost is not reported cannot be checked against the cap, so the study
 * stops after that arm; a reported cumulative cost above the cap stops it as well. The
 * per-run timeout bounds a single arm, so the worst overspend is one arm.
 */
export function spendDecision(input: {
  knownSpendUsd: number
  spendCapUsd: number
  observedCostUsd: number | null
  freeModel: boolean
}): SpendDecision {
  return {
    exceeded: input.knownSpendUsd > input.spendCapUsd,
    unreported: !input.freeModel && input.observedCostUsd === null,
  }
}

interface RunAgentOptions {
  workdir: string
  task: VerifiedPatchTask
  config: RunConfig
  brokerEnv: NodeJS.ProcessEnv
  workflowHint?: boolean
  /** Bytes of the approved agent configuration, already hashed; null when none is used. */
  configBytes: Buffer | null
  /** Remaining approved budget; the agent is killed mid-arm once reported cost passes it. */
  remainingUsd: number
}

async function runAgent(options: RunAgentOptions): Promise<AgentClassification> {
  // A fresh home per arm, removed afterwards: the agent never sees the host's config,
  // caches or credentials beyond the selected provider's auth entry.
  const home = mkdtempSync(join(tmpdir(), 'anvil-agent-home-'))
  try {
    return await runAgentInHome(options, home)
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

async function runAgentInHome(options: RunAgentOptions, home: string): Promise<AgentClassification> {
  scopeProviderAuth(home, options.config.model)
  const hint =
    options.workflowHint === true
      ? '\nWork this as a ticket: read .anvil/ticket.md first, then follow AGENTS.md for verification.\n'
      : ''
  writeFileSync(join(options.workdir, TASK_FILE), `${options.task.task}\n${hint}`, 'utf8')
  // The agent configuration is copied into the arm's own home: every arm reads its own
  // copy, so one arm's writes cannot reach another, and the host's config is never shared.
  // The bytes are the ones that were hashed at approval time, not a fresh read of the file.
  const configPath =
    options.configBytes === null
      ? null
      : (() => {
          const copy = join(home, 'opencode-config.json')
          writeFileSync(copy, options.configBytes)
          return copy
        })()
  const env = isolatedEnv(options.brokerEnv, configPath, options.config.model, home)
  const args = [
    'run',
    '--standalone',
    '--auto',
    '--format',
    'json',
    '--model',
    options.config.model,
    `Read ${TASK_FILE} and follow every instruction in it exactly.`,
  ]
  let timedOut = false
  let stdout = ''
  let stderr = ''
  let spawnError: string | null = null
  let pendingLine = ''
  let lineOverflow = false
  let stderrPending = ''
  let stderrProviderError: string | null = null
  let spendAborted = false
  const tracker = new StreamTracker()
  let finalSummary: StreamSummary | null = null
  const exitCode = await new Promise<number | null>((resolve) => {
    // The npm-installed opencode is a .cmd shim on Windows: a raw spawn('opencode') fails
    // with ENOENT. Use the project's shim-aware resolver so a launch failure is a run error
    // with a clear reason, not a crash before the first arm is graded.
    const command = spawnArgv('opencode', args, { env })
    const child = spawn(command.file, command.args, {
      cwd: options.workdir,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(command.resolved.isShim ? { windowsVerbatimArguments: true } : {}),
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk)
      // Events are validated line by line as they stream, so the cap and the fault record
      // do not depend on the bounded diagnostic buffer. The staging buffer is only split.
      pendingLine += chunk.toString('utf8')
      if (pendingLine.length > MAX_AGENT_OUTPUT) {
        // A single line this large cannot be validated; say so instead of validating a
        // silently cut prefix.
        lineOverflow = true
        pendingLine = pendingLine.slice(-MAX_AGENT_OUTPUT)
      }
      let at = pendingLine.indexOf('\n')
      while (at >= 0) {
        tracker.consume(pendingLine.slice(0, at))
        pendingLine = pendingLine.slice(at + 1)
        // Cost is consumed as it streams, so the cap is enforced during the arm.
        if (!spendAborted && tracker.costUsd !== null && tracker.costUsd > options.remainingUsd) {
          spendAborted = true
          killTree(child)
        }
        at = pendingLine.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk)
      // Provider errors are remembered line by line: the diagnostic buffer may later drop
      // the text, but the classification must not depend on what survived it.
      stderrPending += chunk.toString('utf8')
      if (stderrPending.length > MAX_AGENT_OUTPUT) stderrPending = stderrPending.slice(-MAX_AGENT_OUTPUT)
      let at = stderrPending.indexOf('\n')
      while (at >= 0) {
        const line = stderrPending.slice(0, at)
        stderrPending = stderrPending.slice(at + 1)
        if (stderrProviderError === null && stderrLooksLikeProviderError(line)) stderrProviderError = line
        at = stderrPending.indexOf('\n')
      }
    })
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, Math.max(1, options.config.timeoutMinutes) * 60_000)
    child.on('error', (error: Error) => {
      spawnError = error.message
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      // The last line may not end in a newline. The shared decoder validates it exactly as
      // the offline classifier would: noise is malformed, a cut-off JSON tail is truncated.
      const truncated = tracker.finish(pendingLine)
      if (stderrProviderError === null && stderrLooksLikeProviderError(stderrPending)) {
        stderrProviderError = stderrPending
      }
      finalSummary = tracker.summary(truncated, lineOverflow)
      resolve(code)
    })
  })
  const classification = classifyAgentRun({
    timedOut,
    exitCode,
    stdout,
    stderr,
    spawnError,
    timeoutMinutes: options.config.timeoutMinutes,
    stream: finalSummary ?? tracker.summary(),
    stderrProviderError,
  })
  return spendAborted ? { ...classification, fault: 'study spend ceiling exceeded during the arm' } : classification
}

export async function runStudy(
  repoRoot: string,
  manifest: Manifest,
  config: RunConfig,
  options: { approvalPath?: string } = {},
): Promise<string> {
  if (process.env.ANVIL_EVAL !== '1') {
    throw new Error('the study is opt-in: set ANVIL_EVAL=1')
  }
  // Capture the configuration bytes before the spec is hashed and run exactly those bytes:
  // hashing the file and later rereading or copying it would let a change slip between
  // approval and execution.
  const configBytes = config.config === null ? null : readFileSync(config.config)
  const configHash = configBytes === null ? null : sha256(configBytes.toString('utf8'))
  const currentConfigHash = (): string | null =>
    config.config === null ? null : sha256(readFileSync(config.config, 'utf8'))
  const specHash = runSpecHash(repoRoot, manifest, config, configHash)
  if (currentConfigHash() !== configHash) {
    throw new Error('the agent configuration changed while the run spec was being approved; refusing to start')
  }
  const { approvedBy, spendCapUsd } = requireApproval(repoRoot, specHash, options.approvalPath)
  requireFreeModel(config.model)
  let knownSpendUsd = 0
  const runId = randomUUID()
  const dest = join(repoRoot, 'eval-results', 'pilots', runId)
  const armsDir = join(dest, 'arms')
  mkdirSync(armsDir, { recursive: true })
  const tasks = selectedTasks(manifest, config)
  const results: ArmResult[] = []
  for (const [index, task] of tasks.entries()) {
    for (let repetition = 0; repetition < config.repetitions; repetition++) {
      const arms: Array<'plain' | 'anvil'> = (index + repetition) % 2 === 0 ? ['plain', 'anvil'] : ['anvil', 'plain']
      for (const arm of arms) {
        if (currentConfigHash() !== configHash) {
          throw new Error('the agent configuration changed after approval; refusing to continue')
        }
        if (spendCapUsd > 0 && knownSpendUsd >= spendCapUsd) {
          throw new Error(
            `study spend ceiling reached before ${task.id} (${arm}, repetition ${repetition}): observed USD ${knownSpendUsd} against an approved cap of USD ${spendCapUsd}`,
          )
        }
        const workdir = mkdtempSync(join(tmpdir(), `verified-patch-${task.id}-${arm}-`))
        try {
          cpSync(join(repoRoot, task.repo), workdir, { recursive: true })
          if (arm === 'anvil') {
            const staged = stageAnvilContext({ cli: config.cli, workdir, taskText: task.task })
            if (!staged.ok) throw new Error(`anvil staging failed for ${task.id}: ${staged.error}`)
          }
          const handle = await openArm({
            task,
            repoRoot,
            baseRoot: join(repoRoot, task.repo),
            workdir,
          })
          let agentFault: string | null = null
          let agentDetail: string | null = null
          let observedCostUsd: number | null = null
          let agentExitCode: number | null = null
          const startedAt = Date.now()
          try {
            const outcome = await runAgent({
              workdir,
              task,
              config,
              brokerEnv: handle.broker.env,
              ...(arm === 'anvil' ? { workflowHint: true } : {}),
              configBytes,
              remainingUsd: Math.max(0, spendCapUsd - knownSpendUsd),
            })
            agentFault = outcome.fault
            agentDetail = outcome.detail
            observedCostUsd = outcome.observedCostUsd
            agentExitCode = outcome.exitCode
          } finally {
            await handle.broker.close()
          }
          const durationMs = Date.now() - startedAt
          if (observedCostUsd !== null) knownSpendUsd += observedCostUsd
          const fault = agentFault ?? handle.broker.fault
          // A grader error must not end the study: it is recorded as a scored failure for
          // this arm, and the matrix continues with its checkpoint.
          let grade: Grade
          try {
            grade = gradeVerifiedPatch({
              task,
              repoRoot,
              baseRoot: join(repoRoot, task.repo),
              armRoot: workdir,
              executions: handle.broker.executions,
              fault,
              integrity: handle.broker.integrityError,
              started: true,
            })
          } catch (error) {
            // A filesystem shape the arm itself produced (a directory where a file was
            // expected, a permission change) is the arm's failure. Anything else is a
            // harness fault and is excluded, not scored against the workflow.
            const code = (error as NodeJS.ErrnoException).code
            const workspaceIssue = code === 'EISDIR' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM'
            grade = {
              kind: workspaceIssue ? 'task-failure' : 'run-error',
              reasons: [
                workspaceIssue
                  ? `grading failed on the workspace: ${(error as Error).message}`
                  : `grading fault: ${(error as Error).message}`,
              ],
              changed: [],
              finalHash: '',
              attestedHash: null,
              outOfScope: [],
            }
          }
          const result: ArmResult = {
            task: task.id,
            arm,
            repetition,
            grade: grade.kind,
            reasons: grade.reasons.map(redact),
            outOfScope: grade.outOfScope.map(redact),
            durationMs,
            costUsd: observedCostUsd,
            agentExitCode,
            finalPatchHash: grade.finalHash,
            attestedPatchHash: grade.attestedHash,
            checks: handle.broker.executions.map((entry) => ({
              command: entry.command,
              exitCode: entry.exitCode,
              cwd: entry.cwd,
              patchHash: entry.patchHash ?? null,
              treeHash: entry.treeHash ?? null,
            })),
            detail: agentDetail === null ? null : redact(agentDetail),
          }
          results.push(result)
          // Each arm is written as it settles, so an interrupted run keeps its measured work.
          writeCheckpoint(armsDir, `${task.id}-${arm}-r${repetition}.json`, {
            schemaVersion: 1,
            runId,
            specHash,
            ...result,
          })
          const decision = spendDecision({
            knownSpendUsd,
            spendCapUsd,
            observedCostUsd,
            freeModel: isFreeModel(config.model),
          })
          if (decision.exceeded) {
            throw new Error(
              `study spend ceiling exceeded: observed USD ${knownSpendUsd} against an approved cap of USD ${spendCapUsd}; stopping after ${task.id} (${arm}, repetition ${repetition})`,
            )
          }
          if (decision.unreported) {
            throw new Error(
              `the agent reported no cost for ${task.id} (${arm}, repetition ${repetition}); the approved USD ${spendCapUsd} ceiling cannot be enforced on an unmetered paid model, so the study stops`,
            )
          }
        } finally {
          rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        }
      }
    }
  }
  const record = {
    schemaVersion: 1,
    runId,
    specHash,
    approvedBy,
    spendCapUsd,
    knownSpendUsd,
    model: config.model,
    seed: config.seed,
    repetitions: config.repetitions,
    tasks: tasks.map((task) => task.id),
    // Only the digest of an agent config is retained: the file itself may carry credentials.
    // This is the digest taken at approval time, re-checked before every arm.
    configHash,
    results,
  }
  writeCheckpoint(dest, 'run.json', record)
  return runId
}

function flagValue(flag: string, args: readonly string[]): string | null {
  const at = args.indexOf(flag)
  return at === -1 || at + 1 >= args.length ? null : (args[at + 1] ?? null)
}

export function configFromArgs(repoRoot: string, args: readonly string[]): RunConfig {
  const tasks = flagValue('--tasks', args)
  return {
    model: flagValue('--model', args) ?? 'opencode/deepseek-v4.1-flash-free',
    repetitions: Number(flagValue('--repetitions', args) ?? '1'),
    timeoutMinutes: Number(flagValue('--timeout', args) ?? '5'),
    seed: flagValue('--seed', args) ?? 'verified-patch-v1',
    config: flagValue('--config', args),
    cli: join(repoRoot, 'packages/cli/dist/cli.js'),
    taskIds:
      tasks === null
        ? null
        : tasks
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id !== ''),
  }
}

export async function main(args: readonly string[]): Promise<number> {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url))
  const manifest = loadManifest(repoRoot)
  if (args.includes('--preflight')) {
    const results = manifest.tasks.map((task) => preflightTask(repoRoot, task))
    const output = { schemaVersion: 1, results }
    writeFileSync(
      join(repoRoot, 'eval-results', 'verified-patch-preflight.json'),
      `${JSON.stringify(output, null, 2)}\n`,
    )
    for (const result of results) {
      console.log(
        `${result.id}: base=${result.hiddenFailsOnBase} fix=${result.hiddenPassesWithFix} script=${result.verifyScriptExecutable} ${result.ok ? 'ok' : 'FAILED'}`,
      )
    }
    return results.every((result) => result.ok) ? 0 : 1
  }
  if (args.includes('--spec')) {
    // Print the hash a maintainer would approve, without running anything.
    console.log(runSpecHash(repoRoot, manifest, configFromArgs(repoRoot, args)))
    return 0
  }
  if (args.includes('--run')) {
    const config = configFromArgs(repoRoot, args)
    const runId = await runStudy(repoRoot, manifest, config)
    console.log(`run ${runId} retained under eval-results/pilots/${runId}`)
    return 0
  }
  console.log('usage: node scripts/verified-patch-run.ts --preflight | --spec [flags] | --run [flags]')
  console.log('flags: --model <id> --repetitions <n> --timeout <minutes> --seed <text> --tasks <id,...>')
  return 2
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replaceAll('\\', '/'))) {
  process.exitCode = await main(process.argv.slice(2))
}
