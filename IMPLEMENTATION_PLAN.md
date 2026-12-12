# `anvil` — AI-Ready Dev Harness

> Implementation plan. Working name (`anvil`) is one field in `package.json` — rename freely.
> Status: **M0–M6 complete**, plus two review passes and three audits of real code —
> ten repositories, five awkward shapes, and [twelve more](#the-third-audit-twelve-more-repositories-2026-10-01)
> covering the ecosystems no real repository had exercised. M1's exit criterion -- ten real
> repositories, no false blockers -- is met, extended to five deliberately awkward shapes,
> a subdirectory project, and every ecosystem detector. Twenty-seven repositories, no false
> blocker among them.
> Post-M6 additions: git-install distribution
> ([ADR-0007](docs/adr/0007-distribution-git-install.md)) and live discovery
> ([ADR-0008](docs/adr/0008-live-discovery-keeps-registry-curated.md)).
> Deviation from plan: [ADR-0006](docs/adr/0006-single-file-bundle-location.md).

> **Historical record.** This document keeps the M0–M6 design and the audit history that
> shaped it. It is not the current description of the system: see
> [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for what exists today, and `anvil --help`
> for the command surface. Facts here about install paths or providers may predate later
> decisions.

The reliability/evidence/distribution cycle that followed is in
[docs/IMPROVEMENT_PLAN.md](docs/IMPROVEMENT_PLAN.md); it is complete, and its acceptance
evidence is recorded there.

## The problem

Working at any company, on any project, with any technology, using AI agents. Three
concrete failures get in the way:

1. **A cold repo is unusable by an agent.** No instructions, no documented verify
   commands, no conventions, no risk map. The agent guesses and you review 400 lines
   of plausible garbage.
2. **Ticket → PR and PR → ticket are manual and platform-locked.** Every company uses a
   different tracker with a different API, a different auth model, and a different idea
   of what a status means.
3. **You can only work one ticket at a time.** Parallel work means parallel branches and
   manual context switching, which is exactly the thing agents are supposed to remove.

## The pipeline

These are not three features. They are one loop, and the loop is only as strong as its
weakest link:

```
issue pull ──▶ claim ──▶ worktree + ticket context ──▶ agent works
   ▲              ▲                                      │
   │              │                                      ▼
   │         doctor/plan/init              crew verify ──▶ ship ──▶ PR
   │         (once per repo, committed)                            │
   └──────────────────────── issue sync ◀─────────────────────────┘
```

`doctor` / `plan` / `init` run **once per repo** and produce committed artifacts.
`claim` / `ship` / `sync` run **once per ticket**. Optimizing only the per-ticket half
gives you a fast machine pointed at a cold repo.

## Non-goals (v1)

- Being the agent. opencode is the agent.
- Jira / GitLab / Azure DevOps / Linear. The provider interface is designed for them;
  they land after the loop is proven end to end.
- Auto-merge, auto-review, autonomous writes.
- A hosted registry service or a shared public index repo.
- Telemetry. None, ever.

---

## Decisions locked

| Choice           | Answer                                                                   | Why                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Delivery         | Standalone bundled TS CLI + thin opencode plugin                         | Logic lives in the CLI so it also works in Claude Code, Cursor, and a raw shell. The plugin is a thin registration layer, not the product. |
| Runtime          | TypeScript / Node, npm workspaces, esbuild → single JS file, `npx anvil` | Native opencode plugin ecosystem, same language as the agent tooling, no runtime install step.                                             |
| First tracker    | GitHub Issues via the `gh` CLI transport                                 | `gh` is already installed, handles auth and GHE hosts for free. Proves the bridge design with zero auth plumbing.                          |
| Fallback tracker | `local` (markdown files)                                                 | Not a test stub — **the escape hatch** for companies that block API egress. Also gives zero-auth crews and makes provider tests trivial.   |
| Writes           | Diff-first, always                                                       | You do not own these repos. Nothing enters a checked-out repo without an explicit `--apply`.                                               |
| Audience         | Personal, portable across companies                                      | Core works fully offline. Portable config in `~/`. No company-specific assumptions baked in.                                               |
| LLM access       | The CLI never calls an LLM                                               | No extra API key to manage on a locked-down corporate network, and no code leaving the machine.                                            |

---

## The load-bearing architectural decision

**The CLI is deterministic and offline. The agent does the reasoning.**

- **CLI**: gather facts, evaluate rules, validate artifacts, render diffs, run git, call
  provider transports.
- **Agent**: write `AGENTS.md` prose, decide which subagents are worth creating, judge
  whether the result is any good.

So `anvil init` never calls an LLM API. Instead:

1. `anvil brief --for agents|commands|skills` emits a JSON bundle of **verified facts**
   (module graph, real build/test/lint commands with evidence, naming conventions, test
   layout, domain vocabulary) plus the matching playbook entries.
2. A command/skill hands that brief to the model. The model writes files into
   `.anvil/staging/`.
3. `anvil init --render` **validates** the output against the real opencode schemas
   (frontmatter fields, required properties, skill name regex, length limits) and renders
   a unified diff.

The CLI is therefore a quality gate on the LLM, not a wrapper around it. Corollary: the
validator is not busywork — it is the product feature that stops a malformed
`SKILL.md` from silently never loading.

### Artifact formats this must emit (verified against opencode docs)

- **Agents** → `.opencode/agents/<name>.md`. Frontmatter: `description` (**required**),
  `mode` (`primary`|`subagent`|`all`), `model`, `temperature`, `steps`, `hidden`,
  `permission` (supports glob maps, e.g. `bash: { "*": ask, "git status *": allow }`).
- **Commands** → `.opencode/commands/<name>.md`. Frontmatter: `description`, `agent`,
  `model`, `subtask`. Body supports `$ARGUMENTS`, positional `$1`, `` !`cmd` `` shell
  injection, and `@file` references.
- **Skills** → `.agents/skills/<name>/SKILL.md` (the cross-tool path — opencode _and_
  Claude Code both load it). Frontmatter: `name` (**required**, must equal the directory
  name and match `^[a-z0-9]+(-[a-z0-9]+)*$`), `description` (**required**, 1–1024
  chars), `license`, `compatibility`, `metadata` (string→string only). Unknown fields
  are ignored, so extra keys are harmless but not useful.
- **Rules** → root `AGENTS.md`. Precedence: nearest `AGENTS.md` beats `CLAUDE.md` beats
  `~/.claude/CLAUDE.md`. `opencode.json` `instructions[]` can pull in extra files and
  accepts globs (`packages/*/AGENTS.md`) — preferred for monorepos over manual
  `@file` references.

### Staging & apply lifecycle

`init` never writes into the checked-out repo directly. It writes into a staging area and
renders a diff; `--apply` is the only operation that mutates the repo.

- **Staging lives at `.anvil/staging/`** (gitignored by default). It is **content-
  addressed**: the directory is keyed by a hash of the inputs (facts + matched playbooks +
  template versions), so `init` on an unchanged repo regenerates an identical staging
  bundle and is trivially idempotent.
- **`--apply` re-diffs against live repo state, not against the state captured at `init`
  time.** If the repo changed since the staging bundle was produced (the input hash no
  longer matches the current facts), `--apply` **refuses** and tells you to re-run
  `init`. Silently applying stale content into a repo you don't own is a write-
  correctness bug; this check is what makes `--apply` safe to leave to the user.
- **Lifecycle**: `init` (re)builds staging → renders diff → stops. `--apply` validates the
  staging bundle against current inputs → writes → clears staging. Editing files between
  `init` and `--apply` therefore invalidates the apply rather than producing a surprise.

This is also what makes the self-referential idempotence test well-defined: same inputs
→ same staging bundle → second `--apply` is a no-op diff.

---

## Monorepo layout

```
anvil/
  package.json                 npm workspaces, devDeps only (typescript, esbuild, @types/node)
  tsconfig.base.json           strict, NodeNext, noEmit
  tsconfig.json                single typecheck entrypoint
  packages/
    core/            types, config resolution, fs + process helpers, json output
    profile/         stack detection -> ProjectProfile
    audit/           rules engine, scoring, evidence, blast-radius
    playbooks/       registry loader, matcher, ranking
    derive/          brief builder, artifact validator, diff renderer
    tickets/         canonical model, context bundle renderer
    providers/       provider interface + github (gh transport) + local
    git/             branch/worktree/remote wrapper (execFile, never shell strings)
    worktrees/       claim/release/state, crew orchestration
    pr/              PR body templates, linking, ship pipeline
    cli/             command wiring -> dist/cli.js (bin: "anvil")
    plugin-opencode/ tools + compaction hook + shell.env + toasts
  registry/playbooks/*.yaml
  fixtures/                       mini repos, one per ecosystem (16)
  docs/adr/                       architecture decision records
```

Generation templates live in `packages/derive/src/generate.ts` rather than a
`templates/` directory: they are TypeScript that reads a `ProjectProfile`, so keeping them
as functions means they are typechecked and unit-tested instead of being string templates
that can drift from the data they read.

`packages/cli` owns the `bin` entry (`"anvil": "./dist/cli.js"`) rather than the workspace
root. The bundle is written to `packages/cli/dist/cli.js`, not a root `dist/` — a publishable
package cannot have a `bin` pointing outside its own root, and the plan's original root-level
`dist/cli.js` was cosmetic. Recorded as ADR-0006.

`packages/core` holds the JSON output contract. Every public command supports
`--json`, and that schema is **versioned from M1** (`schemaVersion: 1`) because the
opencode plugin consumes it and retrofitting stability onto a shipped schema breaks
clients.

---

## Core contracts

```ts
interface ProjectProfile {
  schemaVersion: 1
  vcs: { host: 'github' | 'gitlab' | 'azure' | null; remote: string | null; defaultBranch: string | null }
  monorepo: null | { tool: 'npm' | 'pnpm' | 'bun' | 'nx' | 'gradle' | 'maven' | 'go-work' | 'uv' }
  modules: { id: string; path: string; kind: string; deps: string[] }[] // module graph
  stacks: { id: string; version?: string; evidence: string[] }[] // matched playbooks
  commands: Partial<
    Record<
      'build' | 'test' | 'testFast' | 'lint' | 'format' | 'typecheck' | 'install' | 'run',
      { cmd: string; source: 'documented' | 'detected' | 'inferred' }[]
    >
  >
  tooling: { ci?: string[]; lint?: string[]; formatter?: string[]; container?: boolean; iac?: string[] }
  risk: { glob: string; level: 'high' | 'medium'; reason: string }[]
}

interface Finding {
  id: string // 'AGENTS_COMMANDS'
  layer: 'orientability' | 'operability' | 'context' | 'governance'
  status: 'pass' | 'warn' | 'fail' | 'na'
  severity: 'blocker' | 'high' | 'medium' | 'low' | 'info'
  evidence: string[] // ['AGENTS.md:12']
  fix: null | {
    kind: 'create-file' | 'add-command' | 'install' | 'link-doc' | 'manual'
    origin: 'derived' | 'official' | 'community'
    target?: string
    summary: string
    apply?: { path: string; content: string }
    source?: { label: string; url?: string }
    confidence: number
  }
}

interface Ticket {
  // canonical; `raw` is never lost
  ref: { provider: string; id: string; key: string; url?: string }
  title: string
  body?: string
  acceptance?: string[]
  state?: string // provider-native
  normalizedState: 'todo' | 'in_progress' | 'in_review' | 'done' | 'wontfix' | 'unknown'
  baseBranch?: string
  labels?: string[]
  milestone?: string
  links: { kind: 'pr' | 'doc' | 'commit' | 'issue'; url: string; title?: string }[]
  comments: { author: string; body: string; at: string }[]
  raw: unknown
}

interface TicketProvider {
  id: string
  capabilities: { create; comment; transition; link; list; rawBodies }
  fetch(ref): Promise<Ticket>
  list?(q): Promise<TicketRef[]>
  create(draft): Promise<TicketRef>
  comment(ref, body): Promise<void>
  transitions(ref): Promise<{ to: string; name: string }[]> // name->id resolved internally
  transition(ref, to): Promise<void>
  link(ref, url, title?): Promise<void>
}

interface Claim {
  key: string
  ticket: TicketRef
  branch: string
  baseBranch: string
  worktreePath: string
  worktreeId: string // git worktree id, for reliable removal
  state: 'active' | 'shipped' | 'released' | 'stale'
  agent?: { runner: 'opencode' | 'manual' | 'none'; sessionId?: string; launchedAt?: string }
  pr?: { number: number; url: string; state: string }
  lastVerifiedAt?: string
  createdAt: string
}
```

---

## Readiness rule set

Rules are **data**, not code. Each carries `id`, `layer`, `severity`, an `evaluate`
predicate over the `ProjectProfile`, and an optional `fix`.

### Orientability — can the agent understand the repo?

| id                | checks                                                                                                                                          | severity    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `AGENTS_FILE`     | `AGENTS.md` exists with non-trivial content; downgrade to `warn` if only `CLAUDE.md` / `.cursorrules` / `.github/copilot-instructions.md` exist | high        |
| `AGENTS_COMMANDS` | `AGENTS.md` actually contains runnable build/test/lint commands                                                                                 | **blocker** |
| `ARCH_DOC`        | architecture doc exists, or `instructions[]` points at one                                                                                      | medium      |
| `CONVENTIONS`     | code style documented, not just configured                                                                                                      | medium      |
| `MODULE_MAP`      | a path/module index exists (essential for monorepos)                                                                                            | medium      |

`AGENTS_COMMANDS` is a blocker because without it the agent cannot verify anything, and
an unverifiable agent produces unreviewable diffs.

### Operability — can the agent verify its work and not break things?

`BUILD`, `TEST`, **`TEST_FAST`**, `LINT`, `FORMAT`, `TYPECHECK`, `CI`, **`CI_PARITY`**,
`PRECOMMIT`, `LOCKFILE`, `INSTALL_DOC`.

Two of these carry disproportionate weight:

- **`TEST_FAST`** — a documented "changed files only" subset. Full-suite feedback on
  every iteration makes agents unusable, and this is the rule that makes them usable.
  Detection is non-trivial (see below), so its spec is explicit.
- **`CI_PARITY`** — CI must run _the same commands_ `AGENTS.md` claims (compared as
  normalized strings). Divergence here means every "verified" claim the agent makes is
  a lie waiting to happen.

#### `TEST_FAST` detection spec

The rule checks for a **documented** fast-test invocation — not merely a _capable_
toolchain. `pytest -k` is a capability; detecting pytest tells you nothing about whether
anyone ever runs a subset. Detection looks for one of:

1. `AGENTS.md` contains a test command with a changed-files filter (`--changed`,
   `--changedSince`, `-k`, `--onlyChanged`, Gradle `--tests`, Bazel target args).
2. A `package.json` script matching `/test.*(fast|changed|watch|staged)/`.
3. A Make/Just/Taskfile target named `test-fast`, `test-changed`, or `test-staged`.
4. A CI job whose step filters by changed files (`paths-changed`, `dorny/paths-filter`,
   `git diff --name-only` feeding a test runner).

**Out of scope:** "the toolchain _could_ run a subset but nothing documents it." That is
reported as `info`, not a pass/fail — it is a prompt for the agent to _add_ a fast path,
not evidence one exists. This keeps the M1 "no false blockers" criterion testable: a repo
with pytest but no documented subset must **not** fail `TEST_FAST`.

### Context — does the agent know the technology?

`PLAYBOOK` (official AI resources for the matched stack), `MCP`, `STYLE_GUIDE`, `ADR`.

### Governance — should the agent be allowed to act?

`CODEOWNERS`, `PR_TEMPLATE`, `ISSUE_TEMPLATE`, `CONTRIBUTING`, `SECURITY_MD`, `LICENSE`,
`GITIGNORE_ENV`, `ENV_EXAMPLE`, `SECRET_SCAN`, `RISK_MAP`.

### Two invariants

1. **Every finding carries file:line evidence and a concrete fix artifact.** Never vague
   advice. A finding without a fix artifact is a to-do, not a feature.
2. **Commands are labeled.** `documented` (found written down) / `detected` (found in a
   build file) / `inferred` (guessed from convention). `inferred` commands are never
   executed by `ship` without `--probe`. Quiet wrong commands are the single worst
   failure mode of this class of tool.

### Blast-radius map

`ProjectProfile.risk` identifies high-risk paths (migrations, infra, auth, payments,
manifests, lockfiles) from playbook `riskGlobs` plus local heuristics. It feeds two
places:

1. The `RISK_MAP` finding (are these documented, or does the agent not know?) — **v1**.
2. **PR generation** — a PR touching high-risk paths gets an auto-added risk checklist —
   **shipped in M4**, see [ADR-0005](docs/adr/0005-governance-ships-in-m4.md).

That second use is what turns a linter into a permission system, and it is read-only signal:
the risk map is computed and reported, and the checklist is a comment in a PR body, not a
block on shipping. Open question 1 originally resolved this as M6 scope, which
[ADR-0005](docs/adr/0005-governance-ships-in-m4.md) reverses — the PR body is assembled once,
so governance arriving later means rewriting the one step that everything else depends on.

---

## Playbook registry

`registry/playbooks/<id>.yaml`:

```yaml
id: android-jetpack
title: Android (Jetpack Compose)
match:
  files: ["**/build.gradle.kts", "**/build.gradle", "settings.gradle*"]
  deps: ["androidx.compose.*", "com.android.application"]
  importPrefixes: ["androidx.compose"]
priority: 60
official:
  docs: [{ label, url }]
  skills: [{ label, source, install, why }]
  agents: []
  mcp: []
  styleGuides: []
  migrationGuides: []
community:
  - { repo: "org/name", why: "accepted conventions for X", install: "..." }
verify:
  build: ["./gradlew :app:assembleDebug"]
  test: ["./gradlew test"]
  testFast: ['./gradlew test --tests "*Changed*"']
  lint: ["./gradlew lint"]
conventions:
  moduleLayout: "app/ + feature/*/ + core/*/"
  testNaming: "*Test.kt"
  reviewFocus: [...]
riskGlobs: ["**/AndroidManifest.xml", "**/migrations/**"]
```

`priority` resolves multi-playbook matches (an Android repo matches both `android-jetpack`
and `kotlin`). `anvil playbook add <path|url>` covers company-specific playbooks, so the
registry is extensible without forking.

**Rot is a real failure mode.** `anvil playbook check` validates every URL and version
range and runs in CI.

---

## CLI surface

What ships today. The planned-but-unbuilt remainder is listed under
[Not built](#not-built) rather than mixed in here, because a surface that lists
unimplemented commands as if they exist is how a plan stops being usable as a spec.

```
anvil profile [--json] [--profile <dir>]
anvil doctor  [--json] [--layer <l>] [--fail-on <severity>] [--profile <dir>]
anvil plan    [--json] [--tier derived|official|community] [--only <ids>] [--limit <n>] [--offline] [--refresh]
anvil brief   --for agents|commands|skills|all [--offline] [--refresh]  # verified facts for the LLM step
anvil init    [--apply] [--only <artifact>] [--allow-warnings]
anvil playbook list | show <id> | check [--offline] [--probe] [--concurrency n] [--timeout ms] [--warnings]
anvil playbook add <path|url> [--force]
anvil playbook discover [<id>] [--all] [--local-only] [--refresh] [--offline] [--propose] [--limit <n>]
anvil auth github | local

anvil issue show|list|create|comment|set-state <ref>
anvil issue pull|refresh <ref>              # -> .anvil/ticket.md context bundle
anvil issue sync <ref>                      # PR -> ticket

anvil claim <ref> [--prefix p] [--base <branch>] [--runner <name>] [--worktree-root <dir>]
anvil release <key> [--delete-branch] [--force]
anvil status [--orphans]
anvil crew up [--tickets a,b,c] [--limit N] [--launch] [--runner <r>] [--jobs N] [--force-parallel]
anvil crew status | verify [<key>]...
anvil ship <key> [--draft] [--reviewers ...] [--no-ticket-update] [--probe] [--skip-verify]
anvil config show | path | init
anvil version
```

### Not built

- `anvil playbook match` as a standalone view. `plan` already reports what matched, so a
  separate command would answer the same question in a second format.
- `anvil auth --check` as a distinct mode. `auth github` is already an offline probe, so
  `--check` is accepted and ignored rather than being a different code path.
- `crew up --from <query>`. Tickets are selected with `--tickets`, or by taking everything
  in state `todo`.

#### `auth github --check` unhappy path

Because the target user walks into arbitrary companies, the common case is a **GitHub
Enterprise host `gh` is not authenticated to** — or a GHE setup where `gh` is not the
right entry point at all. `--check` must never emit a generic failure. It:

1. Reads the repo's remote host (from `ProjectProfile.vcs.host`/`remote`).
2. Probes `gh auth status --hostname <host>`.
3. On success: reports the authenticated user and scopes. On failure: emits the **exact
   remediation** for that host — e.g. `gh auth login --hostname ghe.acme-corp.com` —
   and exits non-zero so the failure surfaces before `claim`/`ship`, not during them.

If `gh` itself is missing, the error names the install path and points at the `api`
transport as the fallback, rather than reporting "gh: command not found".

### Ticket ↔ PR bridge

- **Ticket → PR**: branch `proj-123-short-slug`, conventional commits `PROJ-123:`, PR
  body carrying description + acceptance criteria + `Closes PROJ-123`, then link back and
  transition the ticket to In Review.
- **PR → ticket**: parse keys from body, labels and commits; post the PR link; transition
  on review and on merge.
- **Human → agent**: someone comments on the ticket mid-task → `anvil issue pull
  --refresh` → the comment is in the worktree's context bundle. Without this, agents work
  from a stale snapshot of the requirement.

Two mapping details that look trivial and are not:

- **Slug collision**: the branch slug is derived from the ticket title, truncated to keep
  the branch name short. If `proj-123-short-slug` already exists locally _or_ on the
  remote, `claim` **refuses** rather than appending a suffix — a colliding branch is
  almost always a sign of a duplicate or stale claim, and silently renaming hides it.
  Recovery is explicit: `release` the old claim or pass `--base` to re-root.
- **`normalizedState` is a per-provider mapping, not a given.** GitHub Issues has exactly
  two native states (open/closed); `in_review` is inferred from a linked open PR, not
  read from the issue. Each provider ships a `state` → `normalizedState` table; the
  canonical model does not pretend providers share a state machine. The table for a new
  provider is part of that provider's contract tests.

---

## Crew / worktrees

- `claim` creates a branch from the ticket's `baseBranch` (from the ticket's parent /
  fix-version / target field, else the repo default branch), `git worktree add`, then
  writes a per-worktree ticket context file and `AGENTS.md` overlay so the agent in that
  worktree starts warm instead of cold.
- `crew up` claims N tickets, creates N worktrees, and optionally launches N agent
  sessions via `opencode run` in each.
- `crew status` shows per-key: worktree path, branch, dirty?, last commit age, PR link,
  last verified. "Dirty" means **uncommitted changes OR unpushed commits** — the two
  states that lose work if the worktree is released — and the two are reported
  separately, not collapsed into one flag.
- `crew verify` runs the project's verify commands in each worktree and aggregates.
- The main worktree stays on the base branch while a crew is active.

`crew verify` across N worktrees has a resource and interference contract, not just an
aggregate:

- **Concurrency** is bounded by `--jobs` (default: half the logical cores). N parallel
  Gradle / cargo / `node_modules`-installing processes will thrash a laptop long before
  they hit a git limit.
- **Shared caches are the real cross-contamination vector**, not git refs. Gradle, Maven,
  npm and Bazel all share state across worktrees of the same repo (a shared
  `~/.gradle`, `~/.m2`, npm cache, Bazel output base, Docker daemon, `.git/objects`).
  Two worktrees building the same repo simultaneously can corrupt or thrash that cache.
  Where the ecosystem has no per-worktree isolation story, `crew verify` **serializes**
  those commands even when `--jobs > 1`; where it does (per-worktree build dirs), it
  parallelises freely.
- **Partial failure**: per-worktree pass/fail is reported per key, and `crew verify`
  exits non-zero if **any** worktree fails — a green aggregate must never hide a red
  member.

**Preflight (Windows is the hostile case):** short default worktree path, `ENAMETOOLONG`
check on _removal_ (not just creation), submodules, Git LFS, nested repos, dirty base
repo. All `git` invocations use `execFile` with argument arrays — never shell strings.

---

## Milestones

Each milestone is independently useful. Ship order is risk order: the two things most
likely to invalidate the whole idea (does the audit work on real repos? does the derived
context work?) come first, before any git or provider complexity.

| M         | Deliverable                                                                                                                                     | Done when                                                                                                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **M0**    | npm workspaces, tsconfig, `packages/core`, CLI skeleton, versioned `--json` output, config resolution (`~/` + repo), esbuild single-file bundle | `anvil --help` runs from the bundled file                                                                                                                          |
| **M1**    | `profile` + `doctor`. 6 detectors, module graph, command extraction, blast-radius. 10 fixtures + golden snapshots                               | on 10 real repos: no false blockers, verify commands correctly found                                                                                               |
| **M2a**   | Playbook registry + matcher + 3 seed playbooks, `plan` with tiered ranking. Pure data, no LLM                                                   | `anvil plan` ranks sensibly on 5 real repos, checked by hand                                                                                                       |
| **M2b**   | `brief`, `init` staging + validator + diff renderer, templates for AGENTS.md / agents / commands / skills. Detector count 6 → 12                | `init` on a real repo produces artifacts that opencode actually loads, and `doctor` scores higher after `--apply`                                                  |
| **M3**    | `git` wrapper, `claim` / `release` / `status`, worktree preflight, **`local` provider**, and **compaction-context injection** (see note)        | crew of 3 real worktrees with no git-ref **or** build-cache cross-contamination; `crew verify` aggregates per-worktree pass/fail and exits non-zero on any failure |
| **M4**    | `gh` provider, `ship` (verify → push → PR → ticket), `issue sync`, PR body templates                                                            | ticket → branch → PR → ticket round-trip on a real repo                                                                                                            |
| **M5** ✅ | `crew up` + parallel agent launch, `crew verify`, ref locking, `--jobs`                                                                         | 3 tickets shipped in parallel by 3 agents                                                                                                                          |
| **M6** ✅ | `opencode-anvil` plugin (tools, toasts, `shell.env`), 15 playbooks, npm publish                                                                 | plugin installs from npm; full documented flow works end to end                                                                                                    |

### M2 is deliberately split

The original plan put registry + 6 playbooks + ranking + brief + scaffolder + validator +
diff renderer in one milestone. That is roughly twice the size of M1 and would have
stalled on playbooks. Splitting at the data/logic boundary gets a shippable milestone
earlier and isolates playbook content work (which is mostly human research) from
scaffolder engineering.

### Compaction-context injection lands in M3, not M6

The original plan deferred this to the plugin in M6. Wrong. Ticket context dying at
context compaction is the single worst failure mode of a worktree crew — the agent
quietly forgets the acceptance criteria and keeps going. It is roughly ten lines against
`experimental.session.compacting`, and it should exist as soon as the first worktree
exists.

### Detector count is staged

6 solid detectors in M1, 12 by M2b. Android/Gradle and mixed-language monorepos (Go
workspace, Bazel, Bazel-without-`WORKSPACE`) are where signature detection quietly
breaks, and a half-working detector is worse than a missing one because it produces
confident wrong output. Six that are right beats twelve that are mostly right.

---

## Testing strategy

- **Golden**: 10 fixture mini-repos → snapshot `ProjectProfile` + report. Every new
  detector ships with a new fixture.
- **Contract**: the `gh` transport is mocked at the `execFile` boundary (record/replay
  `argv → stdout`). Live suite behind `ANVIL_LIVE=1`, never in default CI —
  `packages/providers/test/gh-live.test.ts`, run with `npm run test:live`.
- **Integration**: real `git` in temp dirs, full worktree lifecycle including removal.
- **Self-referential** (the one that actually proves the tool works): `doctor` →
  `init --apply` → `doctor` again must score strictly higher, and `init` must be
  idempotent. The tool has to improve what it measures.
- **CI matrix**: Windows / Linux / macOS. Windows first-class, because path length,
  CRLF and `ENAMETOOLONG` on worktree removal will surface there before anywhere else.

---

## Risks

| #   | Risk                                                 | Mitigation                                                                                                                                       |
| --- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `gh` as a hard dependency                            | `Transport` interface with an `api` fallback; hard, actionable error — never a confusing crash                                                   |
| 2   | Command extraction lies (esp. monorepo task runners) | `documented`/`detected`/`inferred` labels; `ship` refuses unverified `inferred` commands without `--probe`                                       |
| 3   | Concurrent git ops                                   | Per-worktree indexes are isolated but **refs are shared** → serialize `fetch` behind a per-repo lock; refuse `claim` when the base repo is dirty |
| 4   | Windows path length                                  | Short default worktree path, preflight check on create _and_ remove, configurable                                                                |
| 5   | Playbook rot                                         | `anvil playbook check` in CI validates URLs and version ranges                                                                                   |
| 6   | LLM writes a bad `AGENTS.md`                         | Evidence-linked claims only, diff-first, frontmatter validation gate                                                                             |
| 7   | Secrets                                              | Reports mask high-entropy matches; no telemetry; never write outside the repo; `local` provider works with no egress                             |
| 8   | M4 seam complexity                                   | `ship` is where git, provider, templates, CODEOWNERS and verify all meet at once. Assume 1.5–2x estimate. Build it last-but-early enough to fail |

---

## Open questions

1. ~~Does v1 `ship` need CODEOWNERS-aware reviewer resolution and auto risk
   checklists?~~ **Resolved: yes, and it shipped in M4.** This was first answered "no, M6
   scope" and that answer was wrong — the PR body is assembled once, so arriving later means
   rewriting the step everything depends on. See
   [ADR-0005](docs/adr/0005-governance-ships-in-m4.md). Recorded here because the reversal is
   the useful part.
2. ~~**Worktree location**~~ **Resolved: `../<repo>-worktrees/<key>`.** Sibling directory, so
   a worktree is never inside the repository it was created from. That nesting matters
   because `git worktree add` on a path inside the repo is legal and produces a directory
   that tools then walk, and `.anvil/` state resolution has to special-case it.
3. **Detected command confirmation**: should `ship` require an explicit human confirm when
   a verify command is `inferred`? _Partly resolved: `ship` refuses an `inferred` verify
   command without `--probe`, and logs it loudly otherwise._ Full resolution in M6.
4. ~~**Should anvil carry a code graph, an agent memory, a web dashboard or a
   self-improvement loop?**~~ **Resolved: no, to all four, and the reasons are recorded
   under "Deliberately not built, and why" (2026-10-20).** The question was re-opened
   against the 2026 literature — harness engineering, agent memory, evals, cost
   observability — and the answer was the same in every case: each would make the plan
   depend on something a reader cannot check. The measurement that would settle the
   self-improvement question now exists as the eval harness, so the question can be
   re-opened with evidence rather than with taste.

### Decisions get an ADR

`docs/adr/` is in the layout, so ADRs are scheduled, not aspirational. One ADR per
milestone, written when the milestone closes, covering the decisions taken in it. Unwritten
entries are listed as plain text, not links, so this document has no dead references.

| ADR                                                                | Decision                                                                                   | Status                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------- |
| [ADR-0001](docs/adr/0001-deterministic-cli-agent-reasons.md)       | The CLI/agent split (CLI deterministic, agent reasons)                                     | **written (M6)**      |
| [ADR-0002](docs/adr/0002-gh-cli-as-first-transport.md)             | `gh` CLI as the first provider transport                                                   | **written (M6)**      |
| [ADR-0003](docs/adr/0003-diff-first-staging-lifecycle.md)          | Diff-first writes + staging/apply lifecycle                                                | **written (M6)**      |
| [ADR-0004](docs/adr/0004-local-provider-as-egress-escape-hatch.md) | `local` provider as the API-egress escape hatch                                            | **written (M6)**      |
| [ADR-0005](docs/adr/0005-governance-ships-in-m4.md)                | Governance ships in M4, not M6                                                             | **written (M6)**      |
| [ADR-0006](docs/adr/0006-single-file-bundle-location.md)           | Single-file bundle lives in `packages/cli/dist`                                            | **written (M0)**      |
| [ADR-0007](docs/adr/0007-distribution-git-install.md)              | Distribution is a git install; the workspace root is the package                           | **written (post-M6)** |
| [ADR-0008](docs/adr/0008-live-discovery-keeps-registry-curated.md) | Live discovery enriches the plan; the registry stays curated                               | **written (post-M6)** |
| [ADR-0009](docs/adr/0009-guidance-has-to-earn-its-place.md)        | Guidance has to earn its place: an instruction budget, and resources that can be satisfied | **written (post-M6)** |
| [ADR-0010](docs/adr/0010-cost-is-read-from-the-hosts-ledger.md)    | Cost is read from the host's ledger (ccusage); anvil records nothing                       | **written (post-M6)** |

Each is written by the milestone that puts it under load, not before - an ADR for a decision
no code has exercised yet is a guess with a date on it.

**The five ADRs were written in M6, not in the milestones that decided them**, which
contradicts the rule above. The reason is that the rule protects against a _guess_, and by
M6 none of these were guesses: every one had code exercising it, a bug found, or a
disagreement resolved. Two of them record a decision that reversed an earlier plan
(ADR-0005), which is the clearest sign that the decision was still live when the plan was
written. Writing them earlier would have recorded intent; writing them now records what
happened.

---

## Progress

### M0 — complete (2026-09-28)

Delivered: npm workspaces, `tsconfig` (strict/NodeNext/noEmit), `packages/core`
(versioned output envelope, error→exit-code table, strict two-layer config resolution,
`parseArgs` wrapper, git discovery), `packages/cli` (command registry, `config show|path|init`,
`version`, root help with the planned surface), esbuild single-file bundle, and 80 tests.

Exit criterion met: `anvil --help` runs from the bundled file (26.1 kB, zero runtime deps).

Three real bugs were caught by the tests before they could bite later:

1. **Config validation required sibling keys** — `{"git":{"defaultBaseBranch":"main"}}` was
   rejected because `worktreeRoot` was validated as absent. Any partial config file would
   have failed. Now only keys the layer actually sets are validated; regression test added.
2. **`FORCE_COLOR=0` did not disable color** on a TTY, because the check fell through to
   the TTY test instead of honoring the explicit opt-out.
3. **git returns forward slashes and may lower-case paths on Windows** — left unnormalized,
   `discoverRepo().root` would never compare equal to Node-native paths, surfacing in M3 as
   unexplained worktree/path matching failures. Normalized with `realpath.native` at the
   boundary.

One output inconsistency fixed: `config path` excluded the synthetic default layer in text
mode but not in JSON.

Deviation from plan recorded in [ADR-0006](docs/adr/0006-single-file-bundle-location.md).

### M1 — complete (2026-09-28)

Delivered: `packages/profile` (signature-based, non-executing detection) and
`packages/audit` (rules engine). Six detectors — Node, Python, Go, Rust, JVM, .NET —
plus a language-agnostic pass for docs, instruction files, CI and the blast-radius map.
29 rules across the four layers. `anvil profile` and `anvil doctor` are live, with
`--fail-on <severity>` exiting 6 while still emitting the full report.

130 tests: 10 fixture repos (node-npm, node-workspace, python-django, go-module,
rust-crate, jvm-gradle, dotnet-sln, cold-empty, documented-commands, multi-lockfile)
asserting detection behaviour per ecosystem, plus report-shape and scoring invariants.

Bugs the tests caught:

1. **`--profile <dir>` hoisted to the enclosing git repo root.** Pointing it at a nested
   fixture silently audited the parent project — reporting the wrong repository with total
   confidence, which is the exact failure mode this tool exists to eliminate. An explicit
   `--profile` is now analysed as given; the enclosing repo is consulted only for
   provenance.
2. **`addCommand` appended a higher-priority command last.** A `documented` command
   discovered after a `detected` one ended up _second_ in the list, so
   `commands.test[0]` was the less trustworthy entry. Commands are now sorted
   highest-priority-first; lower-priority candidates are kept so a source disagreement
   stays visible to a rule.
3. **The `testFast` prose pattern was unreachable.** `\btest\b` consumed the `test` token
   in `npm run test:changed`, leaving nothing for the marker to match, so a documented fast
   subset was classified as a full suite.
4. **`test:watch` was classified as `testFast`.** A watch process never exits, so it cannot
   be what `crew verify` runs. Excluded from the fast-subset patterns.
5. **A JSDoc comment containing `**/` terminated the block comment early**, twice,
   producing syntax errors. Reworded.

Two rules were initially shipped as dishonest placeholders and now do real work:

- **`CI_PARITY` compared nothing** while reporting `pass` and admitting in its own detail
  text that comparison was unimplemented. It now reads the workflow bodies and checks each
  documented command against the runner tokens that would satisfy it. It found a genuine
  gap in two of the fixtures.
- **`TEST_FAST` conflates "capable" with "documented"**. Per the detection spec, a
  toolchain with a changed-files capability but no documented subset reports `warn`, not
  `fail` — which is what keeps the "no false blockers" criterion testable.

### M2a — complete (2026-09-28)

Delivered: `packages/playbooks` and `anvil plan`. Three seed playbooks (node, jvm,
python), a strict YAML-subset parser, a generated registry, matching, and tiered ranking.
`anvil plan` is read-only and involves no LLM.

Hand-check across the fixture repos plus anvil itself:

| repo           | score | grade | playbook | derived/official/community |
| -------------- | ----- | ----- | -------- | -------------------------- |
| node-npm       | 67    | C     | node     | 7/8/4                      |
| node-workspace | 42    | D     | node     | 10/10/3                    |
| python-django  | 55    | C     | python   | 11/12/4                    |
| go-module      | 54    | D     | —        | 9/0/2                      |
| jvm-gradle     | 46    | D     | jvm      | 13/12/4                    |
| dotnet-sln     | 39    | D     | —        | 14/0/2                     |
| cold-empty     | 30    | F     | —        | 7/0/1                      |
| anvil itself   | 53    | D     | node     | 13/38/8                    |

Playbook matching is exact where expected, and `go` and `dotnet` correctly yield **zero**
official suggestions because those playbooks do not exist yet — an honest gap rather than
a generic fallback. Scores track fixture warmth in the right order.

**Authoring format decision.** `registry/playbooks/*.yaml` stays the authoring format, but
loading is a strict, bounded YAML-subset parser that **throws** on anything outside the
subset (anchors, aliases, tags, tab indentation, unterminated quotes). A misparse would
point an agent at the wrong technology guidance with full confidence, which is the one
outcome this tool exists to prevent. 28 tests cover the accepted subset and assert that
everything else is rejected. The YAML is compiled into `generated.ts` at build time
(`npm run gen:playbooks`) so the single-file bundle carries its playbooks; a test asserts
the generated file still matches the YAML, so a playbook edited without regenerating fails
CI instead of silently not existing.

Bugs the tests caught:

1. **Optional sections were treated as required.** A playbook omitting `official:`,
   `verify:` or `conventions:` was rejected outright, which invalidated every minimal
   playbook — including user-supplied overrides, so the whole merge path was dead.
2. **`deps: [java, kotlin]` could never match.** Playbook authors name ecosystems and
   languages, but those are emitted as _languages_ by the detectors, not stacks. Matching
   now considers both, and the reason records which kind of evidence matched so confidence
   can weight a file match above a stack id above an inferred language.
3. **The CI fix was tiered `official`.** "Add a CI workflow that runs the documented verify
   commands" is an action derived from this repo's own gap; the GitHub docs link is
   supporting material. Calling it official put a repo-specific task in the
   external-guidance tier and inflated counts on repos with no matched playbook.
   **Known refinement for M2b:** official guidance is currently unbounded, so a
   well-matched repo shows more external suggestions than derived ones (anvil itself: 38
   official vs 13 derived). Reading order is correct — derived first — but the plan should
   stop offering guidance the repo already satisfies, so the list stays actionable rather
   than browsable.

### M2b — complete (2026-09-28)

Delivered: `packages/derive` and `anvil brief` / `anvil init`. Detector count 6 → **12**.

The end-to-end loop, verified on every fixture:

| fixture         | stacks detected                            | before | after init |
| --------------- | ------------------------------------------ | ------ | ---------- |
| node-npm        | node, typescript, eslint, prettier, vitest | 67     | 92         |
| python-django   | python, pep621, django                     | 55     | 81         |
| terraform-infra | terraform, terraform-aws, terraform-github | 45     | 69         |
| ruby-rails      | ruby, rails, rspec, rubocop                | 45     | 67         |
| php-laravel     | php, laravel                               | 42     | 53         |
| elixir-phoenix  | elixir, phoenix, ecto                      | 38     | 49         |
| swift-package   | swift                                      | 38     | 47         |
| frontend-vue    | vue, vite, node                            | 38     | 63         |

**The self-referential test now asserts more than a rising score.** A rising score is not
sufficient evidence: the audit can improve by clearing a cosmetic rule while the blocker
that matters most stays failing. So the test additionally requires that `AGENTS_COMMANDS`
— the reason AGENTS.md exists — actually goes to `pass`. That immediately caught two bugs
the weaker assertion had let through, both of which meant anvil failed to recognize its
own output.

**Design decision worth recording.** `anvil init` generates a _working baseline_ from
verified facts alone, with no model in the loop. The agent then improves the staged files
before `--apply`. This is better than "emit a brief and hope the model writes something
valid": `init` is useful standalone, the validator always has a real artifact to gate, and
the agent's edits are what land (their version wins, the baseline survives underneath).
Editing a staged file is reported as `tampered` but is _not_ an error — that is the
intended workflow, not a violation.

The staleness contract was verified live: with a bundle staged, hand-editing `AGENTS.md`
and running `--apply` exits **8** and leaves the human's file untouched; the same happens
with no bundle at all. Both with a hint naming the next command.

Six more detectors: Ruby, PHP/Laravel, Elixir/Phoenix, frontend (Vue/Svelte/Vite/Next),
Swift, Terraform. Terraform is given priority **85** above the others, because an IaC repo
is a Terraform repo first and its playbook must win over a provider-specific one.

Bugs the tests caught in the new detectors:

1. **The audit could not see its own generated `AGENTS.md`.** `mentionsCommand` required a
   command to be preceded by whitespace, but in markdown it is wrapped in backticks, so
   `AGENTS_COMMANDS` stayed `fail` after an `init` that fixed it. The blocker cleared only
   once the leading-character class included markdown delimiters.
2. **`AGENTS_COMMANDS` over-fired on code-less repositories.** A repo with no source files
   has no verify commands to document, so failing it was a false positive — and a false
   positive teaches the reader to ignore the report. Now `na`, consistent with
   `BUILD`/`TEST`/`LINT`.
3. **The Terraform provider regex stopped at the first closing brace**, so only the first
   provider in a `required_providers` block was ever seen. Now reads provider identity
   from the `source = "org/type"` string, which is Terraform's own convention.
4. **Gemfile patterns anchored at column 0**, missing every `gem` line indented inside a
   `group` block — which is exactly where development tooling like rubocop is declared.
5. **The Rakefile idiom `RuboCop::RakeTask.new` takes no argument**, so it does not
   appear as a named task and was missed by task-name matching.

257 tests. Bundle 193.1 kB, still zero runtime dependencies.

**Remaining M2b refinement, deferred:** the unbounded-official-guidance issue noted above
is not fixed. `anvil plan` should stop offering guidance a repo already satisfies.

### M3 — complete (2026-09-29)

Delivered: `packages/git`, `packages/tickets`, `packages/providers`, `packages/worktrees`,
the `claim` / `release` / `status` / `issue` / `auth` commands, and the opencode plugin
with compaction-context injection.

**`packages/git` was extracted out of `core`.** Core had grown a `git.ts` in M0 for repo
discovery; worktree management does not belong there, and a dependency from core onto git
would have been circular. Core no longer knows about git at all.

**Shared state always resolves against the main worktree.** This was a real bug found by
running the flow for real, not by reading the code. `anvil issue refresh` run _inside_ a
worktree looked for tickets in that worktree's own `.anvil/tickets/` — which does not
exist — so the mid-task refresh workflow the plan describes simply did not work. The
claims registry had the same flaw: a disposable worktree must not own the file that tracks
the other worktrees. `mainWorktreeRoot()` derives the main repo from the common git dir
and both now resolve through it.

**`.anvil/` is excluded through `info/exclude`, not `.gitignore`.** Writing a `.gitignore`
entry from `claim` dirtied every new worktree, and since `release` reports uncommitted
changes, **the clean release path was unreachable** — every claim had to be forced. The
exclusion is local-only, which is also exactly right for regenerated, company-internal
state. A test asserts a fresh claim leaves `git status --porcelain` empty.

Windows-first, as planned. The worktree root is a short **sibling** directory rather than
anything inside the repo, and preflight checks the path budget (180 chars, leaving room for
git's `.git/worktrees/<name>` companion path) — the failure that budget prevents surfaces on
_removal_, long after a successful create. Preflight also reports submodules, Git LFS and
sparse checkout, because each changes what a new worktree needs and none of them fail
loudly. A dirty base worktree **warns but does not block**: `claim` never switches your main
worktree's branch, so a dirty tree is not a reason to refuse.

Refusal, not guesswork, is the theme. A colliding branch is refused rather than suffixed —
a collision is nearly always a duplicate or stale claim, and appending a counter hides
exactly that. A blocked claim registers nothing and creates no branch, so there is no debris
to clean up. `release` refuses to discard uncommitted changes or unpushed commits unless
forced, and reports which of the two it found.

Verified end to end on a real repo: two tickets created, two claims, distinct worktrees and
branches, a comment added to ticket 1 mid-task, and `anvil issue refresh 1` run **from
inside the worktree** correctly delivering that comment to the agent's context. Status from
inside a worktree still sees every claim.

314 tests (up from 257), against real git repositories in temp directories rather than
mocks. Bundle 253.0 kB, still zero runtime dependencies — the plugin's SDK is a dev-time
type dependency, not a runtime one. (The package was `@opencode-ai/plugin` at the time;
the #116 port moved it to `@opencode/plugin`, still dev-time plus a peer.)

Two product bugs caught by running the real flow rather than the tests:

1. **`isValidBranchName` accepted spaces.** Git rejects them, and a space in a branch name
   becomes a space in a worktree path, which then breaks on Windows. Now rejected, along
   with control characters.
2. **A fresh claim always looked dirty**, for the `info/exclude` reason above.

## First move

**M4.** The `gh` transport, `ship` (verify → push → PR → ticket) and `issue sync`. The
risk the plan flagged for this milestone is real: `ship` is the seam where git, provider,
PR templates, CODEOWNERS and verify all meet for the first time. Budget 1.5–2x, and build
it early enough to fail.

### M4 — complete (2026-09-29)

Delivered: `packages/pr`, the `github` provider, the ship pipeline, and
`anvil ship` / `anvil issue sync` / `anvil auth github`.

**The transport is injected, not imported.** That single decision is what kept the seam
tractable: the entire ship sequence — refuse, verify, push, PR, ticket — is tested with no
network, no `gh`, and no real repository. 49 tests in `packages/pr`.

**Order is the design.** Refuse → verify → push → PR → ticket. The stages that can lose
work or leave debris on the remote run last, so **a failed verification means nothing
reached the remote at all**. `ship` refuses before pushing when the worktree has
uncommitted changes (ship ships commits, not a working tree) or when the branch has no
commits beyond its base. Verification is off by default — builds are slow and expensive, so
`--probe` opts in and `--skip-verify` acknowledges.

Risk is computed **from the diff, not from the ticket**. A PR touching a migration or a CI
workflow gets a checklist naming the files that triggered it, in the PR body _and_ in the
ticket comment. A checklist that always says the same thing gets ignored, so it is
narrowed to what actually changed.

Reviewers come from CODEOWNERS. A ticket-update failure is reported but does **not**
discard the PR: the PR exists, and silently diverging the two systems is worse than a
partial result. The stage is marked failed and `anvil issue sync` closes the gap.

`gh` rather than the REST API, because it already handles auth refresh, Enterprise hosts
and enterprise proxying — none of which is where anvil's value is. The auth contract
probes the **detected host** and returns the login command naming it, so joining a company
with a GHE instance does not mean authenticating to the wrong one. Every call is
`execFile` with an argument array; there is a test asserting a ticket body containing
`; rm -rf / #$(whoami)` arrives as a single argv element, because ticket text is user input.

363 tests (up from 314). Bundle 291.2 kB, still zero runtime dependencies.

Three real bugs:

1. **`resolveReviewers` stopped at the first matching CODEOWNERS rule.** Git's rule is
   **last match wins**, so every review was going to the `*` catch-all — the exact opposite
   of what CODEOWNERS is for. Now every rule is checked and each match replaces the
   previous one, with a test for the override direction.
2. **`authStatus` called `gh` directly instead of through the injected runner**, making it
   the one untestable method in the transport. A test written to check it then read the
   _developer's real_ `gh` identity and asserted against it. Now routed through the runner,
   so no test can touch real credentials.
3. **`GhForgeTransport.pushBranch` was wrong** — a stray `gh api` call, discarded results,
   and it reported success unconditionally. It now runs `git push -u` and returns the real
   outcome, which is what makes "a push failure stops the ship" true.

Verified: exit codes are correct on the shipped bundle (`ship` with no claim → 2, unknown
auth provider → 2, `version` → 0), and `anvil auth github` reports the real authenticated
identity when a GitHub remote is present.

### M5 — complete (2026-09-29)

Delivered: `packages/worktrees/src/crew.ts` and `anvil crew up|status|verify`.

**Claims are serialized, agents are not.** `git worktree add` mutates the repository's
shared administrative area, so claims run one at a time. Agents only touch their own
worktree, so they start concurrently. A refused claim does not stop the others: a crew of
three where one ticket is already claimed should still get two worktrees, not zero.

**Build caches are the real cross-contamination risk**, and it is invisible until a build
corrupts something. Gradle keeps mutable state in `~/.gradle`, Maven in `~/.m2`, npm and
pnpm and Yarn in their home caches, Bazel in a shared output base. So verification runs
under an explicit concurrency policy derived from the detected stacks, and **the decision is
always printed** — a tool that quietly serializes your builds and never says why is worse
than one that runs them all at once. Go and Cargo run concurrently (content-addressed cache,
or the tool takes its own file locks). `--force-parallel` overrides.

`crew verify` exits non-zero if **any** worktree fails, stops at the first failing command
within a worktree, and skips a vanished worktree rather than counting it as a failure.

Agents launch detached by running `opencode run` with the **claim worktree as the child's
cwd** — the argv has no `--dir`, because `opencode run` does not offer one — so they
survive anvil exiting. The agent prompt points at the context bundle rather than restating
the ticket, and **forbids pushing** — shipping is a human decision, and an agent that pushes
is an agent nobody reviewed.

### The Windows process bug

This milestone surfaced a defect that had been present since M3 and would have made the
tool **completely non-functional on Windows**: `execFile('npm', ...)` fails with ENOENT,
because `npm`, `npx`, `pnpm`, `yarn`, `bun` and `gradlew.bat` are `.cmd` shims and Node's
`uv_spawn` does not resolve PATHEXT. Every verify command, every `gh` call and every agent
launch would have failed. Found by running `crew verify` for real and reading the error,
which is exactly what a crew is supposed to do.

`packages/core/src/exec.ts` now resolves the binary on PATH itself, executes `.exe`
directly with an argument array, and only falls back to `cmd.exe` for actual shims — where
**arguments containing a character cmd would interpret are refused rather than escaped**.
The tool would rather decline to run a command than run the wrong one. Three Windows
quirks had to be satisfied together, each found by probing rather than reasoning:

1. `/s` must **not** be passed: it strips the first and last quote of the command line,
   which removes the inner quotes around a spaced path instead of the outer pair.
2. The binary path must be quoted. A default install is `C:\Program Files\nodejs\npm.CMD`,
   and unquoted, cmd treats `C:\Program` as the program.
3. `windowsVerbatimArguments: true` is required, because Node otherwise escapes embedded
   quotes to `\"` and cmd reports the quote characters as part of the filename.

A probe confirmed the refusal policy is not theoretical: `npm run test;whoami` **would**
execute through cmd if unquoted, which is why the argument check exists.

409 tests (up from 363). Bundle 315.0 kB, still zero runtime dependencies.

Verified end to end: four tickets claimed into four worktrees, `crew status` clean, real
commits in each, `crew verify` running real commands — 2 pass / 1 fail against a worktree
whose test script was deliberately broken, reporting the serialization reason and exiting 6.

### The agent launcher had never actually launched an agent

M5's closing note flagged that the launcher was only ever exercised through an injected
fake. Checking that gap on the real machine found a second instance of the same Windows
shim defect, in the one place it mattered most: `spawn('opencode', ...)` fails with ENOENT
because the npm-installed `opencode` is a `.CMD` shim. The crew would have reported
`started opencode (pid ...)` for every agent while nothing at all was running — the
worst kind of failure, because the output says everything worked.

`spawnArgv` in `core` now gives the detached launch the same shim handling as
`runProcess`, and three smaller things the fake had hidden:

1. **A spawn error is caught.** ENOENT arrives as an asynchronous `error` event, so
   unhandled it takes the whole process down — which would kill the agents already running
   in the other worktrees. It is now reported as a failed launch.
2. **The log file is actually written to.** `stdio: 'ignore'` meant the CLI's "logs at
   `<path>`" pointed at a file containing only anvil's own header. A detached agent has no
   terminal to report to, and when the run fails on a quota or an auth error, that log is
   the only evidence. stdout and stderr now go to the file, opened append-only so our
   header and the agent's writes do not race for the offset.
3. **The resolved path is recorded, not the bare name**, because a `.CMD` in
   `AppData\Roaming\npm` is the thing worth seeing in a log.

Verified by launching a real `opencode` against a real worktree: the shim is resolved,
the process starts, and the log fills with the agent's own output. The run itself failed
on a Gemini free-tier quota, which is an account fact rather than an anvil bug — but it
is exactly the failure that would have been invisible with the old logger.

416 tests (up from 409). Bundle 316.6 kB.

### M6 — complete (2026-09-29)

Two pieces done, two remaining. Done first because the deferred M2a/M2b defect was a known
wrong output in a shipped command, and it made the expanded registry unusable.

**The unbounded-official-guidance defect is fixed.** It was noted twice in this plan and
left alone, and running `plan` on anvil itself put a number on it: **14 derived, 38
official**. Reading the list showed why. Fifteen of the official entries were risk globs,
and a risk glob was suggested whether or not the repo had such a file — a Node repo with no
`pnpm-lock.yaml` and no Dockerfile was being told to treat both as high-risk. Advice about
files that do not exist is not advice.

Risk globs are now conditional on the repo having a matching file, and each one cites that
file as evidence, so the suggestion is checkable rather than asserted. The count went
**38 → 25 official** against the same 14 derived, and every remaining risk entry names a
file in the repository.

A second kind of duplication showed up once the registry grew: an Android repo matches both
`jvm` and `android`, and both declared `**/build.gradle.kts`, so the same advice appeared
twice. A contested risk glob is now claimed once, by the higher-priority playbook, which is
the one carrying the specific Android rules.

**The registry is at 15.** Added `android`, `go`, `rust`, `dotnet`, `ruby`, `php`, `elixir`,
`swift`, `terraform`, `kubernetes`, `docker` and `ci`. The last three match on files rather
than on a language, so a containerised Go service and a GitHub Actions workflow get
guidance the language playbooks cannot give. `android` outranks `jvm` for the same reason.

Two real bugs the expansion exposed, both from writing playbooks rather than from a test:

1. **The Ruby playbook listed `laravel` in `match.deps`.** A typo, and it made every PHP
   project match it, so `anvil plan` confidently recommended the Rails security guide to a
   Laravel codebase. Confident-and-wrong is worse than no match, because the reader has no
   reason to check. Fixed, and there is now a test asserting no playbook claims another
   ecosystem's framework.
2. **Three tests asserted the registry had exactly 3 playbooks.** They broke the moment a
   4th was added, and the tempting fix — editing `3` to `15` — would have re-broken them on
   the next addition. They now read the built-in count. A test that hardcodes a number the
   project intends to grow is a test that eventually gets deleted or weakened instead of
   fixed.

The `jvm` playbook also loses its Android resource: with a dedicated `android` playbook,
keeping Compose guidance in both printed the same URL twice.

Checked across all 16 fixtures: every one produces a plan, `cold-empty` correctly gets zero
playbook guidance, and the official tier now sits at or below the derived tier on 13 of 16
(the exceptions being `jvm-gradle` and `php-laravel`, which match two playbooks each and
therefore draw on two ecosystems' worth of documentation).

425 tests (up from 416). Bundle 316.9 kB.

### The ADR backlog is written

ADR-0001 through ADR-0005, all deferred since M2b. They were late by this milestone's own
rule, and the plan says why that is acceptable: the rule exists to stop an ADR recording a
guess, and by M6 none of these were guesses. Each had code exercising it, a bug found, or a
disagreement resolved.

**ADR-0005 reverses a decision this document still had wrong.** Open question 1 resolved
governance as "M6 scope", and §Blast-radius agreed. Both are corrected. The reasoning that
moved it: the PR body is assembled **once**, at the seam where git, the provider, templates,
CODEOWNERS and verification all meet. Governance is not a filter applied to a finished PR,
it is content in a body that is written exactly once — so arriving in M6 means rewriting the
step everything else depends on, with the riskiest interaction being the part most likely
to be wrong. It shipped in M4.

### Open question 3 was open because the loud logging was missing

The plan settled this as "do not block an inferred command, but log it loudly." The not-blocking
half shipped. The loud half never did: `ship --probe` ran inferred commands and reported the
result identically to a documented one, so a PR could list a guess beside a written-down
command as though they carried the same weight. A green result from `inferred` is a
considerably weaker claim, and the report should say so.

`verifyCommandEntries` now carries provenance through to the verify stage, and a passing
stage names what it was unsure about: `1 command(s) passed (inferred, not documented: make
check)`. A fully documented project makes no such claim. The rule "do not block" is
preserved — an inferred command is never a reason to refuse.

### Both packages are publishable, and the install is tested

The last mocked boundary in the project, closed by testing it rather than assuming it.

**The published binary reported the wrong version.** `scripts/build.mjs` injected
`npm_package_version`, which npm only sets for the package it is running a script _in_ — and
the build runs from the workspace root, which is private and versionless. So every published
binary would have said `0.1.0-dev` forever. The kind of thing nobody notices until a bug
report arrives naming the wrong release. The version is now read from
`packages/cli/package.json`, which is the package the bundle ships as, and a test asserts
the two agree.

**`packages/cli` is published as `anvil`.** Unscoped, so the package name matches the binary
a user types; a scoped `@anvil/cli` would install as `anvil` but appear in `npm ls` as a
scope nobody chose. `files` is an allowlist containing only `dist/cli.js` — source and tests
are not shipped, and the bundle is the whole product. Zero runtime dependencies, which is the
entire reason for bundling: a dependency reintroduces the `npm install` that the single file
exists to avoid.

**`opencode-anvil` now ships compiled JS.** It exported `src/index.ts`, which opencode's
resolver has no transpiler for. That works from a checkout and fails the moment it is
installed — and only for users, never for us, which is the worst place for a bug to live. The
build emits `dist/index.js` plus a `.d.ts`, so the plugin's tools are typed in the host
editor rather than being `any` until they fail at runtime. The SDK is a **peer** dependency
and stays external: a second inlined copy would give the plugin a different `Plugin` type
than the host and the tools would not register.

**A packaging test that actually installs the tarball.** `npm pack` → `npm install` into a
throwaway consumer repo → run the installed `anvil.cmd` through `version --json`, `doctor
--json`, `issue create`, `claim` and `crew verify`. That last step matters: it is the only
check that exercises a real `npm run` through a shim from an installed bundle, which is
exactly the Windows defect that made the tool non-functional and that the unit suite could
not see, because the unit suite runs from the repo. A test also greps the bundle for
unresolvable bare imports, which is the strongest available proof it is self-contained.

One self-inflicted bug worth recording: a `"":` typo made the plugin's `package.json` invalid
JSON, and TypeScript's response was a baffling `TS1295 ... cannot be written in a CommonJS
file` on the plugin source. The message was about module syntax; the cause was an unparseable
manifest. A confusing error far from its cause is worth remembering, because the instinct is
to start changing tsconfig flags.

442 tests (up from 429). Bundle 351.9 kB — up from 317.0 kB, because 12 new playbooks
embedded ~35 kB of YAML-derived strings. The previous commit's figure was simply wrong.
(The review pass below found and fixed seven defects this milestone did not catch; the
442 were green while all seven were live.)

### The last two items: `playbook add`, and the governance files

**`anvil playbook add <path|url>`** completes the extensibility claim -- a company playbook
without a fork. The order is the design: obtain, **validate, then write**. A playbook is
executable configuration (its globs decide which files count as high risk, its verify
commands are what a crew runs), so installing an unvalidated one is installing untested
behaviour, and a failure names the path in the file. It refuses to replace an existing id
without `--force`, refuses `http` for a fetch, caps the download at 256 kB in a 15s timeout,
and writes to `~/.anvil/playbooks` -- never into the repository you are standing in.

Which exposed a prerequisite: `loadPlaybooks` only read `ANVIL_PLAYBOOKS`, so a playbook
installed the obvious way was invisible. It now layers built-ins, then `~/.anvil/playbooks`,
then `ANVIL_PLAYBOOKS` -- and the first version of that change dropped the built-ins
entirely, taking a fifteen-playbook registry down to one. A test now pins "a user playbook
adds to the built-ins rather than replacing them", because a user would have discovered it
as _anvil suddenly has no Terraform guidance_.

**Governance.** `LICENSE` is MIT. `PULL_REQUEST_TEMPLATE.md`, `CONTRIBUTING.md`,
`CODEOWNERS` and `SECURITY.md` all exist. The last two are **templates with marked
placeholders**, because both need values I do not have: real team handles and a monitored
security address. A CODEOWNERS rule naming a team that does not exist does not fail loudly
-- GitHub silently falls back to whoever can review -- and a security address nobody watches
is worse than none, because a researcher who reports a real vulnerability and gets silence
concludes the project is not worth reporting to. Both say so at the top, and the
contributing guide repeats that `playbook check` runs in CI.

## First move

**M6, the review pass, the repository audits, `playbook add`, the governance files and the
pre-commit hook are all done.** What is left, in the order it should be done:

1. **A monitored address in `SECURITY.md`.** `CODEOWNERS` is done -- and getting the handle
   right nearly went wrong in an instructive way. The obvious guess was the account name in
   the directory path, `@tiago`; asking GitHub instead (`gh api user --jq .login`) returned
   `tecruz`. A CODEOWNERS rule pointing at a real person who is not the owner routes review
   to a stranger, which is worse than a placeholder, because a placeholder at least announces
   itself. Verify an identity; do not infer one.

   The security address is still `TODO`, deliberately, and `anvil doctor` says so on every
   run.
2. **More real repositories.** Twenty-seven have now been audited — ten mid-to-large
   single-ecosystem projects, plus five deliberately awkward shapes, plus
   [twelve](#the-third-audit-twelve-more-repositories-2026-10-01) covering every ecosystem
   detector that no real repository had exercised. One shape is still unresolved by design:
   a repository with _two_ projects in two subdirectories is reported as unknown rather than
   guessed at.
3. **A generated `AGENTS.md` cannot cite itself accurately.** Regenerating the file shifted
   the line numbers in its own evidence: `npm run build` is documented at `AGENTS.md:7`,
   which after applying is the install line. The cause is structural -- a document that
   rewrites itself cannot also keep stable line references into itself -- and it is recorded
   here rather than hand-corrected, because hand-correcting would make the committed file
   disagree with the generator, and the next regeneration would put it back.
4. **The distribution is a git install, not a registry.** `npm install -g
   github:tecruz/anvil` is the supported path, and it works: the repository is at
   github.com/tecruz/anvil, tagged `v0.1.0`, private, with all five CI jobs green on ubuntu,
   macos and windows. Verified by installing from the real URL into a throwaway project and
   running the installed binary, not by inspection.

   The repository being private is a deliberate choice, not an oversight: the SECURITY.md
   contact is still `TODO`, and a public project with no monitored reporting address is worse
   than a private one. Making it public is one command once that address exists.

   That choice decided the manifest layout rather than the other way round — npm packs the
   repository root for a git dependency, and there is no subdirectory install, so the root had
   to become the package. ADR-0007 records it and supersedes the publish target in ADR-0006.
   Publishing to a registry is deferred, not cancelled: it needs a name decision and
   credentials, and the git channel needs neither.

   What the git channel costs, stated plainly: a ref-less install tracks the default branch, so
   a breaking change can reach a user with no version bump. The README tells users to pin a
   tag, and that is the same reasoning that puts lockfiles in the detection rules above.

---

## Review pass — M6 hardening and dogfooding (2026-09-30)

A line-by-line review of every package, with the shipped bundle and the real `gh` CLI
probed directly rather than trusted. The suite was green at 442/442 throughout; **every
defect below was invisible to it**, and the reason is the same in all seven cases: the
defect lived _inside a mocked boundary_.

### The gh transport failed against real gh for every GitHub repository

`hostArgs()` returned `['--hostname', host]`, and it was appended to every call:
`issue view/list/create/comment/edit/close/reopen`, `pr view/create/edit`, `repo view`.
**Those commands do not have a `--hostname` flag.** Verified against gh 2.97:

```
$ gh issue view 1 --hostname github.com
unknown flag: --hostname
```

Only the `auth` family accepts it, which is exactly why `anvil auth github` reported
success while every other GitHub operation would have failed. gh resolves the host from
the repository's own remote for repo-scoped commands, so the flag was never needed. The
failure was also late rather than early: `ship` authenticates, **pushes the branch**, and
then dies creating the PR — the precise debris the refuse→verify→push→PR→ticket ordering
exists to prevent. `issue sync` reported "no open pull request" for PRs that existed.

The injected-runner tests could not catch this, because a fake runner accepts any argv.
The plan's own answer to that risk — a live suite behind `ANVIL_LIVE=1` — was written into
the testing strategy and never implemented.

### `crew up --launch` could never start an agent on Windows

`agentPrompt()` returns a multi-line document, and the Windows shim path **refuses** any
argument containing a newline (through `cmd.exe` a newline is a command separator, and the
module's stated policy is to refuse rather than escape). `opencode` is a `.CMD` shim. So
every launch threw:

```
Refusing to run `opencode`: an argument contains a character Windows cmd would interpret
```

The launcher tests all used single-line prompts (`'hello'`, `'hi'`, `'do the thing'`), so
the real prompt was never exercised. The M5 note's claim that a real launch was verified
cannot be true of the code as written. Fixed by writing the prompt to
`.anvil/agent-prompt.md` in the worktree and passing a single-line read instruction in argv:
the safety invariant is untouched, and hostile prompt text can no longer reach a command
line at all.

### `anvil config init` produced a config anvil rejected

The starter file contained `$schema`, which `mergeConfig` rejected as an unknown key — so
`config init` made every subsequent command in that repository exit 3, and the error's own
hint ("run `anvil config show`") was itself broken. The `$schema` also pointed at
`https://opencode.ai/config.json`, another tool's schema. There is no published anvil
schema, so the honest fix is to write no `$schema` at all and accept one if a user adds it.

### `init --apply` could never update a pre-existing `AGENTS.md`

`checkApplyPreconditions` compared the repository against the **staged** hash, which cannot
distinguish "the repo changed since staging" from "the repo always differed from what anvil
generates". On any repository that already had an `AGENTS.md` — the common case for a tool
whose job is improving an existing repo — apply was refused **forever**, with a message
claiming the file "has changed in the repository since the bundle was staged" when it never
had. The hint ("re-run `anvil init`") could not help, because re-running regenerated the
same differing content. The fix is to record the **repo-side** hash at staging time, which
is what makes the two cases distinguishable. The second apply remains a no-op, because
content identical to what would be written is always safe.

### Three smaller ship-path defects

- **`Closes gh-42`.** GitHub and GitLab only auto-close on a reference they can resolve
  (`#42`, `owner/repo#42`, or a URL). The human key is prose, so the ticket stayed open
  after merge, silently. The test asserted the wrong string.
- **`--reviewer '@@backend'`.** CODEOWNERS owners keep their `@`, and the transport
  prepended another. gh takes a bare handle or `org/team-name`; the unresolvable reviewer
  failed the PR create — after the push.
- **`claim --worktree-root` did nothing.** A duplicated object key meant the config value
  (often `null`) overwrote the flag on every call.

### The failure envelope said success

`init --apply`, `ship`, `crew verify`, `release` and `auth` all emitted a **success**
envelope (`ok: true`) with the error nested inside `data`, while returning a non-zero exit
code. Any consumer branching on `ok` — which is the documented contract, and what the
opencode plugin consumes — read a failed apply as a successful one. `FailureEnvelope` now
carries an optional `data`, and a new `ctx.outFailure` is the only way to report a failure
with a payload. Verified: `anvil init --apply --json` on a stale bundle now emits
`"ok": false`.

### Also fixed

- Verify commands were split on naive whitespace, so `--tests "*Changed*"` reached the
  process with literal quotes — a filtered run that matched nothing and still reported
  green. There is now a quote-aware `tokenizeCommand` (no shell, no expansion).
- **CODEOWNERS patterns containing a slash** are now anchored to the repo root, per
  GitHub's rule. `docs/*` previously also claimed `packages/docs/x`, over-assigning
  reviews to a team that never asked.
- **A staging manifest inside the repository was trusted.** `.anvil/staging/` is data in a
  repo anvil was told to run in, and a manifest with `../` paths would make `--apply`
  write attacker-chosen bytes outside the repository. Every target is now validated as a
  plain relative path. (The local ticket provider already guarded this class.)
- **`hasUpstream` was always true** for anvil's own `feat/...` branches — it echoed the
  branch name back and looked for a `/` in it — so `needsUpstream` was always false.
- **The fetch lock had no stale-lock recovery.** A killed process left the lock file
  behind and every later fetch in that repository timed out until someone deleted it by
  hand. The lock records its holder's pid; a dead holder is now broken.
- **`issue sync` did not check the ticket's provider**, so a local ticket on a
  GitHub-remote repo commented on the same-numbered GitHub issue. A closed-unmerged PR
  also mapped to `in_review` rather than back to work-in-progress.
- `build.mjs` preferred `npm_package_version` while its own comment explained why that
  variable is wrong.
- The packaging test used `spawnSync(..., { shell: true })` — reintroducing, in the test
  for the Windows-shim fix, the shell it exists to avoid. It now uses `runProcess`.

### The live suite found an eighth defect on its first run

`packages/providers/test/gh-live.test.ts`, run with `ANVIL_LIVE=1 npm run test:live`. It
records the argv the provider actually builds, then asks the installed `gh` which flags it
accepts — no credentials and no network required, which is what makes it affordable to run
often. The first run failed on:

```
gh issue create does not accept --json
```

`gh issue create` has no `--json` output, so `GitHubProvider.create` — and therefore
`anvil issue create` on GitHub — failed with "unknown flag" against real gh. It answers by
printing the new issue's URL, which is now parsed. Eight defects in one family, and the
mocked suite could not see a single one.

The suite was verified by reintroducing the `--hostname` bug and confirming it fails.

### Pointing anvil at itself found two more

The cheapest version of the ten-real-repositories exit criterion, and it paid for itself
immediately.

**The fixtures were the project.** anvil reported `vue`, `dotnet` and `terraform` for
itself, and offered `dotnet test` as a verify command, because `fixtures/` is a tree of
miniature repositories that exist to be detected. This is the exact failure mode the plan
names as unforgivable — confident and wrong — produced by the tool's own test data. The
walk now skips conventional test-data directories (`fixtures`, `testdata`, `__fixtures__`,
and a few more) for the same reason it skips `node_modules`: their contents are not the
code an agent will be asked to change. The error direction is the safe one, and
`followDirs` remains the escape hatch (now reachable through `buildProfile`).

**A false validator warning blocked the tool's own output.** The `@file`-reference check
fired on `@anvil/core` — a scoped package name in the module map the tool itself generates
— and `init --apply` refuses to apply while any warning stands. So the tool could not
apply its own AGENTS.md without `--allow-warnings`. The check now requires an extension,
which is what separates `@src/config.ts` from `@scope/package`.

### Dogfooding, measured

`anvil doctor` on this repository, before and after `anvil init --apply`:

|                                             | before | after          |
| ------------------------------------------- | ------ | -------------- |
| score                                       | 53 (D) | **75 (B)**     |
| Orientability                               | 17     | **89**         |
| `AGENTS_COMMANDS` (blocker)                 | FAIL   | **ok**         |
| `MODULE_MAP`                                | warn   | **ok** (12/12) |
| false stacks (`vue`, `dotnet`, `terraform`) | 3      | 0              |

The staged `AGENTS.md` was then edited before applying — the designed workflow — to add
`npm run check`, the live suite, the "never invoke a shell" invariant, the envelope
contract, and the fact that `fixtures/` is excluded. anvil reported the edit as kept.

What it still fails is honest: no linter, no formatter, no CI, and no documented
changed-files test subset. Those are real gaps, not tool defects -- and the next section
closes them.

### Closing the gaps the tool found in itself

**Biome** (`biome.jsonc`), one devDependency, chosen because it lints _and_ formats with a
single native binary and matches this codebase's existing style, so adopting it produced a
mechanical diff rather than a re-litigation of style. Three rules are off with the reason
recorded next to them: `noControlCharactersInRegex` (this code matches BOMs and NULs on
purpose), `noNonNullAssertion` (assertions appear only after a check that proves the value
is there), and `noConfusingVoidType` (the `Command` interface is genuinely
`Promise<number | void>`).

Adopting a linter is a lesson in its own right. The first `--write` silently reformatted the
whole repository with Biome's _defaults_ — tabs, double quotes — because the comments in
`biome.jsonc` were not the problem; the problem was that a file named `biome.json` must be
strict JSON, and the config was being ignored. The tell was looking at a source file
afterwards and finding tabs. Nothing failed, no test broke, and the diff would have been
reviewed as "formatting".

**A changed-files test subset** (`scripts/test-changed.ts`, `npm run test:changed`), which
is what `TEST_FAST` asks for and the rule the plan calls "the one that makes agents usable".
It selects whole workspace packages rather than files, widens to every package that depends
on a changed one, treats a root-config change as "run everything", and does nothing when
nothing relevant changed. Three bugs in it, all found by running it rather than reading it:
the dependency closure was keyed by manifest name while the change set speaks in directory
names, so the blast radius silently collapsed; `git status --porcelain` output was passed
through a `.trim()` that ate the leading status column, shifting every path by one
character; and a package with no test directory (`plugin-opencode`) crashed the full-suite
path. It reads git through `-z`, which also removes git's path quoting.

**CI** (`.github/workflows/ci.yml`): the plan's Windows/Linux/macOS matrix, Windows first,
every job running `npm run check` -- the same command `AGENTS.md` documents, because
`CI_PARITY` exists to catch exactly the case where those two diverge. The live `gh` contract
suite runs in its own job where `gh` is installed, so it cannot skip silently.

**And one more false positive, from adding CI.** `CI_PARITY` reported that this repository's
CI "does not appear to run: build, lint, typecheck" -- on a workflow that runs
`npm run check`, which runs all three. The rule token-matched the workflow body and could
not see through a composite script, so it named three specific gaps that did not exist. That
is the worst failure mode this tool has: a confident, checkable, wrong claim. The rule now
expands the npm scripts a workflow invokes, to a bounded depth, and `CI_PARITY` is `ok`.

### The score, after all of it

`anvil doctor` on this repository, over the whole session:

|                               | start       | after the review | after dogfooding |
| ----------------------------- | ----------- | ---------------- | ---------------- |
| score                         | 53 (D)      | 75 (B)           | **92 (A)**       |
| Orientability                 | 17          | 89               | 94               |
| Operability                   | 63          | 63               | **89**           |
| `AGENTS_COMMANDS` (blocker)   | FAIL        | ok               | ok               |
| `TEST_FAST`                   | FAIL        | FAIL             | **ok**           |
| `LINT` / `FORMAT`             | FAIL / warn | FAIL / warn      | **ok / ok**      |
| `CI` / `CI_PARITY`            | FAIL / na   | FAIL / na        | **ok / ok**      |
| false stacks from `fixtures/` | 3           | 0                | 0                |

470 tests (up from 442; 28 added, and every test that had encoded a bug now asserts the
corrected behaviour). Bundle 366.2 kB.

### `anvil playbook check` -- the rot mitigation, built

`anvil playbook list | show | check` shipped, and `check` is the mitigation risk 5 named and
M2a never delivered. Two layers, deliberately separated:

- **Structural checks** are pure and offline: a URL that is not absolute https, a resource
  with no `why`, a duplicate playbook id (the merge key, so one of them is silently unused),
  a risk glob claimed by several playbooks, and the same URL cited twice. Deterministic, so
  they live in the normal suite. The shipped registry is asserted to have **zero** structural
  errors -- a rot check that fails on the registry it ships with is a check nobody runs.
- **Reachability** probes every distinct URL with an injected `fetch`, bounded concurrency
  (six), a per-request timeout, `HEAD` falling back to `GET` on 405, and `--offline` to skip
  it entirely. The classification is the delicate part and is biased hard against crying
  wolf: **only 404 and 410 are rot.** A 403 from a bot wall, a 429, a timeout and a 5xx are
  all "unconfirmed" and never fail the build, because a check that goes red on a flaky
  network gets disabled, and a disabled rot check reads as coverage in every dashboard that
  counts green runs.

**It found six dead links on its first run**, which is the entire argument for it:

| dead                                              | verdict                                                                          |
| ------------------------------------------------- | -------------------------------------------------------------------------------- |
| `github/actions`                                  | the monorepo no longer exists; first-party actions are per-repo under `actions/` |
| `gruntwork-io/terraform-aws-project-layout`       | gone, and both official "state per environment" pages had moved too              |
| `sebastianbergmann/phpstan`                       | the project moved to `phpstan/phpstan`                                           |
| `hexdocs.pm/elixir/design_patterns.html`          | page restructured; now points at the `GenServer` docs its own `why` describes    |
| `docs.gradle.org/.../upgrading_version.html`      | moved to the compatibility page                                                  |
| `developer.android.com/.../jetpack-release-notes` | moved to `/androidx/releases`                                                    |

Each replacement was probed before it was written down, and the one entry with no honest
replacement was **deleted rather than repointed at something plausible** -- with a comment
saying to re-add it when a URL resolves. Guessing a replacement is how a registry starts
lying about things nobody has verified.

`SCHEMA_URL` in `schema.ts` was itself rot: it pointed at `docs/playbook-schema.md`, which
does not exist. Now the section of this document that actually specifies the format.

**One promise narrowed rather than faked.** The plan said check would "validate every URL and
version range". There is no version-range field anywhere in the schema, so there was nothing
to validate; a fake version check would have been theatre. The structural half that the data
_can_ support is what shipped.

### M1's exit criterion, met: ten real repositories

M1 wrote the criterion and it went unmet through six milestones: _"on 10 real repos: no
false blockers, verify commands correctly found"_. Ten repositories were cloned and audited
-- express, zod, vite, axios (Node); requests, flask (Python); gin (Go); ripgrep (Rust);
sinatra (Ruby); laravel (PHP) -- and **the criterion failed on the first run, three times
over.** All three were found by running the tool on code nobody here wrote, which is
precisely the argument for the criterion.

**1. `SECRET_SCAN` failed on six of ten.** Every single hit was a test fixture:
`tests/certs/expired/server.key` in requests, `tests/test_apps/.env` in flask, one `.env`
per playground in vite's fixture tree, `tests/unit/adapters/key.pem` in axios -- and a
committed `.npmrc` in four of them containing a registry URL and a scope. A rule that fires
on six of ten mature repositories is a rule whose reader learns to ignore it, which costs
more than the one real leak it might catch. Two changes, both narrowing the _false_ side
only: a secret-shaped file under a test/fixture path is a fixture, and is reported in the
detail but not failed; and `.npmrc` is decided by _content_ (does it hold an auth token?)
rather than by filename. `docs` is deliberately not treated as a fixture path, so a
credential committed there still fails.

**2. `TEST_FAST` failed on ripgrep.** A Rust project documenting `cargo test` was reported
as having _no test runner_, because "is there a runner" was answered from the tooling list
alone, which is silent about plenty of runners -- and the rule then failed a high-severity
check on a repository whose tests run perfectly well. The plan's own spec forbids exactly
this: *"a repo with pytest but no documented subset must not fail TEST_FAST"*. A documented
or detected test command is now itself proof a runner exists, and the residual case (only
an inferred command, no recognised runner) is a warning that says plainly that nothing is
proven missing.

The plan specifies `info` for that case, but `Finding.status` is a published contract of
`pass | warn | fail | na` that the JSON schema and the opencode plugin both depend on.
Adding a fifth status to say "soft warning" would ripple through scoring, the report shape
and the plugin, so the distinction is carried in the detail text and the requirement that
actually matters -- never failing -- is met.

**3. sinatra reported no commands at all**, failing `TEST` as a **blocker** on a repository
whose tests run fine with `rake test`. Two bugs in one place: `Minitest::TestTask.create`
(minitest 6's API) was not a recognised Rake task idiom, and the command was hardcoded to
`bundle exec rspec` regardless -- so a minitest project would have been handed an rspec
command with file:line evidence that fails when an agent runs it. Confident and wrong, the
output this tool exists to prevent. The detector now knows the four task idioms that occur
in practice and offers `bundle exec rake test` -- which is what the Rakefile provides, and
is correct whichever framework sits underneath.

**4. `INSTALL_DOC` warned on ten of ten.** Nothing ever emitted an `install` command: the
kind was in the type, the generated `AGENTS.md` had a row for it, and no detector filled it
in. It is now derived from the lockfile, which is evidence rather than a guess --
`package-lock.json` means `npm ci`, `pnpm-lock.yaml` means `pnpm install --frozen-lockfile`.
The detail that matters: `npm ci` _requires_ a lockfile, so a Node project that has
committed none gets `npm install`, labelled `inferred`, because recommending the
reproducible form to a repository that cannot run it would make the first command a new
contributor types a failure. Go is given no install command, because there is no install
step.

**The result, after the fixes:**

| repository | before | after      | remaining findings                               |
| ---------- | ------ | ---------- | ------------------------------------------------ |
| axios      | 85 (A) | **93 (A)** | none failing                                     |
| express    | 53 (D) | **62 (C)** | `AGENTS_COMMANDS` (no AGENTS.md)                 |
| flask      | 54 (D) | **62 (C)** | `AGENTS_COMMANDS` (no AGENTS.md)                 |
| gin        | 67 (C) | 67 (C)     | `AGENTS_COMMANDS` (no AGENTS.md)                 |
| laravel    | 57 (C) | **65 (C)** | `AGENTS_COMMANDS` (instructions name no command) |
| requests   | 58 (C) | **67 (C)** | `AGENTS_COMMANDS` (no AGENTS.md)                 |
| ripgrep    | 57 (C) | **61 (C)** | `AGENTS_COMMANDS` (no AGENTS.md)                 |
| sinatra    | 41 (D) | **61 (C)** | `AGENTS_COMMANDS` (no AGENTS.md)                 |
| vite       | 77 (B) | **85 (A)** | none failing                                     |
| zod        | 80 (B) | **87 (A)** | none failing                                     |

**Every remaining blocker and high finding is a true positive**: eight of these repositories
genuinely have no agent instructions, and laravel's instructions name no runnable command.
That is the finding the tool exists to report, not a defect in it. Detection held up well
where it was not broken -- `go test -short ./...` found unprompted for gin, `php artisan
test` for laravel, `ruff check` and `mypy` for flask, `pnpm test` for vite.

The criterion is met. It is also met narrowly: ten repositories is ten, they are all
mid-to-large projects in five ecosystems, and none of them is the awkward case (a monorepo
whose tooling lives in a subdirectory, a Bazel-without-WORKSPACE tree, a polyglot repo).
The honest next step is more of the same, not a different kind of test.

### The awkward shapes, and what they cost

Ten repositories is ten, but they were all mid-to-large single-ecosystem projects with a
manifest at the root. Five shapes that none of them covers were built and audited: a
project whose code lives in a subdirectory, a monorepo with no root lockfile, a monorepo
with a root lockfile _and_ a nested one, a `MODULE.bazel` tree with no `WORKSPACE`, and a
polyglot tree. **All five produced a false finding or a silent gap.** A criterion that only
samples the shape you already handle is a criterion that has not been tested.

**1. A false blocker, caused by anvil's own blindness.** A Rust crate under `engine/` --
`engine/Cargo.toml`, `engine/src/lib.rs`, `engine/tests/it.rs`, nothing at the root but a
README -- failed `TEST` as a **blocker**: "test files exist but no runnable test command was
found." The repository runs `cargo test`. The sentence was about the repository; the truth
was about anvil, which looks for manifests at the root and so had not worked out what the
repository was. It had not earned that sentence, and a blocker an agent must act on cannot
afford to be wrong about its cause. `TEST`, `BUILD` and `LINT` now return `na` when _no_
stack was identified, naming the real reason. The guard is deliberately narrow, and a test
pins that: for any repository where a stack _was_ found, a missing test command is still a
blocker, because otherwise this becomes a tidy way to lose a real finding.

**The underlying gap was then closed properly, which is the interesting part.** The first
response was to leave the detection broken on purpose, on the grounds that every detector's
evidence is a root-relative path -- so detecting the crate while citing `Cargo.toml` would
produce evidence pointing at a file that does not exist, and wrong-file evidence is worse
than an admitted unknown. The reasoning was sound and the conclusion was wrong: it treated
evidence accuracy and detection as a trade-off when the fix is to make them _agree_.

So the project directory is now resolved once per profile, before any detector runs, and
handed to every detector as `ctx.resolve`. Every probe seam -- `hasFile`, the two JSON
readers, the three local `read` helpers -- routes through it, and one pass at the end
rewrites the evidence strings, so detection and citation cannot drift apart. The result is
that `engine/Cargo.toml:1` is claimed and _`engine/Cargo.toml:1` is what gets printed_.

Two conditions guard the resolution, both required, because guessing is the worse failure:

1. **The root holds no manifest.** If it does, the root is the project and every existing
   behaviour is preserved exactly -- which is why the ten audited repositories are unchanged
   score for score, and why the identity case is itself tested.
2. **Exactly one directory at the shallowest manifest depth holds one.** A tree with
   `svc/go.mod` and `web/package.json` has two projects; reporting either would be
   confidently wrong about the other, so nothing resolves and the repository is honestly
   unknown.

A lockfile is deliberately _not_ a project descriptor, so a vendored `Cargo.lock` in a
fixture cannot decide where the project is -- which is the same reasoning that keeps
`fixtures/` out of the walk in the first place.

One consequence had to be handled rather than ignored. `cargo test` and `npm run test` are
written the way their ecosystems write them: relative to the project, not to wherever the
reader is standing. So a profile now carries `projectDir`, and the generated `AGENTS.md`
states the directory _above_ the command list. Printing `cargo test` without it produces a
command that fails while looking entirely correct, which is the most expensive kind of wrong.

A bug worth recording, because it was mine and it was nearly invisible. The first version
of the evidence pass carried a guard comparing the evidence suffix before and after
rewriting, to avoid touching entries with no `:line`. It compared the _suffixes_ rather than
the paths, so for a bare path with no line number both suffixes were the empty string, they
matched, and the rewrite was skipped -- silently, for exactly the case that had no line
number. The stack evidence (`engine/Cargo.toml:1`, which has a line) worked, and the install
evidence (`engine/Cargo.lock`, which does not) did not. Two entries in one profile, one
right and one wrong, is the worst shape a bug can have: it survives a spot check.

**2. A workspace's tests, invisible.** `services/api/package.json` declaring
`"test": "vitest run"`, with the root `workspaces` field pointing at it, produced no test
command and the same false blocker. The root manifest _names_ its members, so a member's
script is evidence rather than a guess, and it is now used -- as `npm run test --workspace
@platform/api`, in the manager's own syntax, chosen from the lockfile. The member's raw
script body is never emitted: `vitest run` typed at the repository root does not resolve,
because the runner is hoisted into the root's `node_modules` and is only on `PATH` inside a
package-manager script. The same rule that fixed sinatra applies here, in the other
direction -- a command that is _nearly_ right is still wrong.

**3. Bazel did not exist.** A `MODULE.bazel` tree scored 22/100, the worst of the fifteen
repositories audited, and failed `TEST` as a blocker: the second-largest build system by
Java and TypeScript projects was simply not a stack anvil knew about. It is now the
thirteenth detector, matching `MODULE.bazel` as well as `WORKSPACE` -- the latter is on its
way out, and since Bazel 7 the `MODULE.bazel`-only tree is the normal shape, so a detector
that knew only `WORKSPACE` would miss the current form entirely. It emits no install
command, because Bazel fetches its own dependencies and there is nothing to install.

**The scores, and what they mean:**

| shape                             | before | after      | what changed                                  |
| --------------------------------- | ------ | ---------- | --------------------------------------------- |
| `MODULE.bazel` tree               | 22 (F) | **54 (D)** | Bazel detected; three commands; blockers gone |
| workspace, no root lockfile       | 28 (F) | **52 (D)** | member scripts used; TEST/BUILD blockers gone |
| workspace, root + nested lockfile | 50 (D) | 50 (D)     | already correct: the root lockfile wins       |
| polyglot Go/Python/TS             | 48 (D) | 48 (D)     | one test command of three; see below          |
| project in a subdirectory         | 22 (F) | **52 (D)** | resolved, with evidence naming the real files |

One of the five is still not fully solved, and it is recorded rather than papered over.
The polyglot tree reports `pytest` and not the Go and TypeScript suites beside it: the
profile model holds one command per kind, and choosing between three real runners is a
different problem from detecting one. A tree with _two_ projects in two subdirectories
resolves to neither, by design -- see the two conditions above.

A note on method, because it nearly produced a false conclusion. The first pass at these
five repositories appeared to show that _none_ of them had any commands at all -- which
would have been a catastrophic detection failure. It was not: the audit script read
`data.profile.commands` off `doctor --json`, and `doctor --json` returns a check report with
no `profile` key. Every "no commands" line was an artifact of a field that does not exist,
and the same script had been printing empty command lines for the ten real repositories for
the whole session, hidden behind an output filter. The lesson is the one this project keeps
teaching: a measurement that says "everything is broken" is more often a broken measurement
than ten broken repositories.

### The pre-commit hook, and the one thing it took to see it

`PRECOMMIT` warned here for as long as the rule existed, and the warning was correct the
whole time: the project had no hook. It has one now -- `.githooks/pre-commit`, enabled with
`npm run setup:hooks`, which is a separate step because `core.hooksPath` is _local_ git
configuration and cannot be committed. No clone can inherit it, and a hook that only some
clones have is a hook nobody can rely on, so the contributing guide says so where a new
contributor will read it.

The scope is formatting and lint on the staged files, and nothing else. That is the scope of
the finding the rule raises -- "formatting and lint fixes land as review noise" -- and it is
deliberately not more: `npm run test` takes seconds, and a hook that takes seconds is a hook
people reach for `--no-verify`, which is strictly worse than no hook. Tests and typechecking
stay with CI. The hook also refuses to run when `node_modules` is missing, and says
`npm ci`, rather than failing obscurely or -- far worse -- passing without checking anything.

It is tested through git rather than asserted on as a file: a real repository, the real hook,
a `node_modules/.bin/biome` shim pointing at the real biome, and a real `git commit`. The
assertion that matters is that a badly formatted staged file _blocks_ the commit and leaves
the history untouched. Only the location of the binary is stubbed, because that is the part
that legitimately differs per machine.

**And then the tool could not see its own hook.** The walk skips hidden directories, and
`.githooks` was not on the allow-list, so `PRECOMMIT` still warned about a repository that
had one. The rule was right about the walk and wrong about the repository. `.githooks` is now
allowed, for the same reason `.github` always was. The first test run also failed for a
reason worth keeping: the temp repositories had no `biome.json`, so biome's _defaults_ applied
-- which want semicolons -- and a file that is perfectly formatted in this repository was
reported as unformatted. A test that measures the tool's defaults instead of the hook is
worse than no test, so the fixtures carry the real config now.

One more fix came out of it: the list of files meaning "this repository runs a commit hook"
was four copies of the same three paths in four detectors, which is how a convention added to
one of them ends up invisible to the other three. It is one list now, and it names the
_framework_ -- `githooks`, `husky`, `pre-commit` -- instead of calling all three
"pre-commit", which told a reader nothing they did not already know from the finding's title.

`OPERABILITY` is 100/100. `AGENTS.md` was regenerated to match, which incidentally fixed a
real error in it: the typecheck command was documented as `npm run check`, which runs lint,
the whole suite and the build, and is not a typecheck.

### Two governance rules that only checked that a file existed

`CODEOWNERS` and `SECURITY_MD` were both one line long: is the file present? Pass. Which
means this repository was scoring **96/100** while shipping a `CODEOWNERS` whose only
active rule pointed at `@TODO-OWNER-default` and a `SECURITY.md` addressed to
`security@TODO-DOMAIN`. Both are placeholders I put there because the real values are not
mine to invent -- and the tool, examining them, said everything was fine.

That is the most reassuring kind of wrong, and it is worse than an outright failure, because
a failure prompts a question and a pass does not. The deeper problem is GitHub's own
behaviour: a CODEOWNERS rule naming a team that does not exist is not an error. GitHub falls
back to whoever is eligible to review, so a file full of placeholders behaves _exactly_ like
no file at all while reading as though review routing is configured. A rule that only counts
files cannot see that.

Both rules now read the file. `CODEOWNERS` extracts the owner handles and reports:

- every handle a placeholder -- a warning that names them, and says why GitHub will not
  complain;
- some handles placeholders -- a warning naming only those, and never the real owners;
- no handles at all -- "routes nothing", which is what a file of comments actually does;
- real handles -- a pass that says who they are.

And `SECURITY_MD` checks the contact address, because a security contact nobody monitors is
worse than none: a researcher who reports a real vulnerability into a void concludes the
project is not worth reporting to, and that conclusion is hard to undo.

**The score went down, 96 to 94, and that is the point.** It was paying out full marks for
two files that route and receive nothing. The number is lower because the tool stopped
flattering itself.

Two things the tests caught in my own first attempt, both in the direction of over-reaching:

- Matching `owner-` and `-owner` as placeholder words flagged `@the-owner`, which is a
  perfectly good handle. Catching `TODO-OWNER-default` only needs `todo`. The expensive error
  here is flagging a real owner, because it teaches people to ignore the rule -- so a test
  now asserts that `@acme/platform-team`, `@myorg/core`, `@the-owner` and `@nodejs` all pass.
- `security@example.invalid` was passing, because `.invalid` contains none of the placeholder
  words. RFC 2606 reserves `.invalid`, `.test`, `.example` and `.localhost` as permanently
  unresolvable, which is far better evidence than string-matching: such an address is a
  placeholder whether or not it admits it.

### What is still open

- **A monitored address in `SECURITY.md`.** The one governance value that cannot be
  invented. `CODEOWNERS` was resolved by asking GitHub rather than guessing the account from
  a directory path; a security address needs a mailbox somebody actually reads, and until
  one exists the project stays private, because a public project with no reporting address
  is worse than a private one.
- **More real repositories.** Twenty-seven have been audited — ten mid-to-large projects in
  five ecosystems, five deliberately awkward shapes, and [twelve more](#the-third-audit-twelve-more-repositories-2026-10-01)
  chosen to cover the detector ecosystems that fixtures alone had exercised. That batch found
  seven defects, four of them false blockers or fabricated passes. The honest next step is
  still more of the same, and the gaps it did not close are named in
  [its own section](#what-this-batch-did-not-fix) rather than left implied. The shape still
  unresolved by design: a tree with _two_ projects in two subdirectories is reported as
  unknown rather than guessed at.
- **A generated `AGENTS.md` cannot cite itself accurately.** Regenerating the file shifts the
  line numbers in its own evidence (`npm run build` is documented at `AGENTS.md:7`, which after
  applying is the install line). Structural, and recorded rather than hand-corrected: a
  hand-corrected file would disagree with the generator and the next regeneration would put it
  back.

### What the review says about the testing strategy

The suite is strong at sequencing and behaviour, and the pack→install→run test is the best
test in the repository. But it mocks two boundaries — the `gh` argv shape and the agent
launch prompt — and **all four critical defects lived inside those two mocks**. A mock proves
the pipeline calls what you told it to call; it cannot prove the thing you called is a real
command with real flags. Both are now closed: the live suite exists and runs in CI, and the
real `agentPrompt` goes through the real shim path in the launcher tests.

The second review pass added a third category, and it is the one worth generalising: **a
check that cannot fail is a check that reads as coverage.** The live `gh` suite was wired into
CI and ran _zero tests_ because nothing set `ANVIL_LIVE`, and the job was green. The fix was
not "remember to set the variable" — it was a guard that fails a run where nothing passed.
The same shape appeared in `package.test.ts`, where six assertions returned silently when
`dist/` was absent, and in a duplicate-id check that could never fire because the merge had
already collapsed the duplicates it was looking for. A test that reports success without
having run is the most expensive kind of quiet, and each of those now either runs or says
out loud that it did not.

## The second review (2026-09-30)

A line-by-line review of the thirteen commits since the first pass, run against the built
bundle rather than by reading alone. The suite was green at 566/566 throughout; every defect
below was invisible to it, and the reasons are the same three as last time — a mocked
boundary, a check that could not fail, or a rule whose narrowing went one step too far.

### The rules, again

Four of the five blockers were rules making claims they had not earned.

- **`SECRET_SCAN` said "no committed secrets" about a file it never opened.** The fix for six
  false positives on real repositories put the test-path exemption _before_ the content
  check, so a live `_authToken` in `examples/app/.npmrc` was dismissed as a fixture and the
  rule then reported a clean bill of health for a file nobody read. A high-severity security
  rule asserting an absence after not looking is the worst output this tool can produce, and
  it was worse than the false positive it replaced. The content check runs first now, and the
  pass detail distinguishes files that were read from files that were only path-matched.
  `always-auth=true` also stopped counting as a credential, because it is a boolean.
- **`unidentified()` silenced three rules on every ecosystem anvil has no detector for.** A
  `Makefile` tree reported `TEST`/`BUILD`/`LINT` as `na` — true sentences about anvil's own
  blindness presented as facts about the repository. The case the guard was written for (a
  crate under `engine/`) is now fixed at the source by project-directory resolution, so what
  remained was the over-reach. It now requires both halves: nothing detected _and_ nothing
  recognisable on disk.
- **`TEST_FAST` put tool names and empty strings in `Finding.evidence`.** The contract is
  `file:line` or a path; a name is not evidence and `""` is not evidence. It also guessed a
  runner from the first token of a command, so `npm run test` was reported as "a test runner
  is configured (npm)". The detail now quotes the command.
- **`CODEOWNERS` called a file of bare owners "every line is a comment or blank."** Bare
  `org/team` and email owners are not comments; GitHub resolves the email form and rejects
  the bare one, and the rule now says which is which. Placeholder detection moved from a
  substring test to a per-segment one, because the substring test flagged `@todoist-team` and
  `@XXXcorp` — real owners, which is the expensive error.
- **`SECURITY_MD` claimed "there is nowhere to report a vulnerability"** about a policy that
  routes reports through GitHub's private advisories. A reporting channel is a channel, and
  the rule no longer asserts a negative about the world.

### The checks that could not fail

Three, and they are the finding this section is really about.

- **The `gh` live suite ran zero tests in CI.** The suite skips itself without `ANVIL_LIVE=1`;
  the workflow ran `npm run test:live` without it. Eight defects had been found with this
  suite, and the job built to keep finding them was a no-op that read as coverage. Fixed by
  setting the variable _and_ by grepping the output for a passing test, so an empty or
  renamed file fails the job instead of reporting a reassuring zero.
- **The duplicate-playbook-id check could never fire.** The merge is keyed by id, so the list
  the check received had already been deduplicated. The check now lives in the loader, where
  two files claiming one id are still visible, and a broken playbook file fails the rot gate —
  an unparseable file is a fact on the developer's machine, not a network wobble.
- **`playbook add` installed what `playbook check` immediately rejected**, and probing is on
  by default, so an installed playbook became a source of outbound requests from CI to
  whatever host it named. `add` now runs the same structural checks `check` does, enforces the
  cap while streaming rather than after buffering, refuses a redirect off https, and refuses
  an id owned by a higher layer — where the file it wrote would never be read.

### One defect from the first pass, half-fixed

The M6 pass fixed the failure envelope saying success, in five commands. `doctor --fail-on`
was missed: exit 6 with `ok: true` and the report as the payload, which is the exact shape
the plugin branches on. It now uses `ctx.outFailure`, and the exit code, the envelope and the
payload are all asserted — nothing tested `--fail-on` at all, which is how it survived.

### What the second pass cost in score

Nothing, deliberately. Every fix moved a status from _wrong_ to _right_ — `na` to `fail` for a
C repo, `pass` to `fail` for a committed token — and the score on this repository is
unchanged, because none of the fixtures exercise those paths. Two fixes are not attached to a
rule at all: `isExecutableFile` (a directory named `npm.exe` on PATH resolved as a binary, so
a spawn failed with `EISDIR` reported as exit 70, "Bug in anvil") and the engines floor
(22.18, where running TypeScript directly stopped needing a flag).

---

## The third audit: twelve more repositories (2026-10-01)

Twenty-seven repositories have now been audited: the first ten, five deliberately awkward
shapes, and twelve more chosen to cover the detector ecosystems that had never been run
against real code. The plan called the next step "more of the same, not a different kind of
test", and that is what this was — with one change of emphasis. The first ten were all
mid-to-large single-ecosystem projects with a manifest at the root, so every ecosystem
detector after the sixth was exercised only by a fixture: a hand-built tree shaped to be
recognisable. Fixtures are written by the same person who writes the detector, which is
exactly the condition the first ten were cloned to avoid.

The batch, one per uncovered surface: `spring-projects/spring-petclinic` (Gradle _and_ Maven
in one repo), `square/okhttp`, `android/nowinandroid`, `dotnet/eShop`, `plausible/analytics`
(Elixir, with Terraform alongside), `vapor/vapor`, `vuejs/core` and `sveltejs/kit` (real pnpm
workspaces), `terraform-aws-modules/terraform-aws-vpc`, `traefik/traefik-helm-chart` (a Helm
chart, which is not an ecosystem anvil had a name for), `cli/cli` and `tokio-rs/tokio`.

**It found seven defects, and four of the seven were false blockers or fabricated passes on
the rule the plan calls load-bearing.** The suite was green at 614/614 throughout.

### `TEST_FAST` passed on a Gradle task that does not exist

okhttp, spring-petclinic and nowinandroid were all reported as having a documented
changed-files test subset, and the finding named the command:

```
./gradlew test --tests '*Changed' [inferred]
```

**None of the three defines a `*Changed` task.** The command selects zero tests and Gradle
fails it. The detector emitted it whenever a `gradlew` wrapper was committed — a fact about
reproducibility that says nothing about which tasks exist — and the rule then passed on it,
because the rule asked whether _a_ fast-subset command existed rather than whether the
command was evidence. The detector's own comment said the right thing two lines above the
code: _"a changed-files test subset needs a task the project actually defines"_.

Two halves, because either alone leaves the defect reachable. The detector now reads the
build files for a task the project defines (`testChanged`, `changedTests`, a `Test` task
filtered on `*Changed*`) and names that task with its file and line; the rule passes only on
a `documented` or `detected` entry, and an `inferred` one can no longer be a pass. The same
fabrication existed in the Maven and PHP detectors (`-Dit.test=*Changed*` is failsafe's
property on surefire's command line, and `--filter=<Changed>` filters on a _test name_), and
`swift test --filter Changed`, `dotnet test --filter Changed`, `pytest -k changed` and
`go test -run Changed` were the same mistake in the registry.

That last part is why this was fixed in the playbooks too: six of them carried a `testFast`
entry whose only mechanism is a name filter or a task the reader must define first, so after
the detector was fixed the advice simply arrived through the `plan` surface instead. They
are removed, the ones that run as given are kept (`go test -short ./...`, `mix test --stale`,
`npx vitest related --run`), and a new registry test fails on any `testFast` command that
filters on a literal `Changed` name, references a `--target` stage, or names a script the
package has to define.

**The score went down on all three, and that is the point**: okhttp 62→59, petclinic 60→57,
nowinandroid 73→70. Each had been getting credit for a fast path it did not have.

### A Makefile was not a build system

traefik/traefik-helm-chart failed `TEST` as a **blocker** — "test files exist but no runnable
test command was found" — and failed `BUILD`, on a repository whose AGENTS.md documents
`make test` and `make lint` in a fenced block and whose Makefile defines both. It has
`traefik/tests/*_test.yaml` and `hub-manager/tests/*_test.yaml`. Whatever the chart is built
with, it is not a mystery, and the sentence was about anvil rather than about the chart.

Make is one of the most common build systems in the world and anvil had no support for it:
the only mention was a blanket `make build` inside the Go detector, emitted for _any_
repository with a Makefile, labelled `detected`, with evidence `Makefile` and no claim that a
`build` target existed. `cli/cli` is the proof that it was a guess — its Makefile defines
`bin/gh`, `lint`, `test`, `install`, `site`, `licenses` and no `build` at all, so the command
anvil published for it could never have run.

There is a Makefile parser now. It returns real targets with the line each is declared on,
and skips the three things that look like targets and are not: `.PHONY` (which declares that
a target exists rather than defining it), variable assignments, and target-specific
variables. A target defined in a Makefile is a file on disk saying so, which is precisely
what `detected` means in the documented/detected/inferred contract. traefikchart 64→79, and
the guess that cli/cli was given is gone.

### Commands written inside a fenced block were never read

The reason traefikchart's `make test` was not picked up as _documented_ is worth separating
out, because it is not Makefile-specific. `looksLikeCommandLine` required the line to carry
its own backtick or to be a fence marker, so a command inside a ```bash block — which is
how people write commands — was invisible to the documented-command extractor. nowinandroid
documents `./gradlew testDemoDebug` that way and was invisible too. Fences are now tracked,
and documented commands are found inside them.

### `./gradlew` did not count as a command

nowinandroid failed `AGENTS_COMMANDS` as a **blocker** with "Instructions exist but name no
runnable command", on an AGENTS.md that documents the build, the formatter and the test tasks
in detail. The leading-character class in `mentionsCommand` included markdown delimiters but
not `/`, and a Gradle wrapper is invoked `./gradlew`. The rule was raised against the best
agent instructions in the batch over a punctuation detail. Every alternative now requires a
following space, which is also what keeps `/opt/gradlew/bin` — a path that merely contains
the name — from reading as a command; both directions are pinned by tests.

nowinandroid 73→83. Its `./gradlew test` is still what the detector reports, and its README
says not to run it: the repo's tests are variant-specific (`testDemoDebug`). Naming a variant
anvil cannot know would be a fabrication, so this stays a recorded limitation rather than a
fix — an agent reading that repository's AGENTS.md is better off than an agent reading a
wrong command.

### A webhook public key was reported as a committed secret

plausible/analytics failed `SECRET_SCAN` for `priv/paddle.pem` and `priv/paddle_sandbox.pem`.
Both hold one `PUBLIC KEY` block and nothing else. They are Paddle's webhook signing keys: a
receiver _verifies_ a signature with the sender's public key, so committing it is the entire
point. The extension cannot tell a public key from a leaked private key, and anvil asserted
a credential was committed without opening either file — which is the failure the second pass
recorded for this rule in the opposite direction, where the first pass had it dismissing files
by path.

PEM-family files are classified by content now: any private-key block fails, a bundle holding
a certificate _and_ a key fails, a body that is only public-key or certificate blocks is
cleared and _named in the detail_ rather than silently skipped, and anything opaque or
unreadable stays flagged, because nothing proved it publishable. The rule narrows only what
can be proven. plausible 51→57.

### A Terraform module reported no commands at all

terraform-aws-vpc is `.tf` files and a README. Terraform has no build and no test suite,
which is true, and it is also true that `terraform fmt -check -recursive` answers the
question an agent actually has and runs against the working tree with no `init`, no backend
and no credentials. `terraform validate` is deliberately _not_ emitted: on a module that has
not been initialised it fails with "Module not installed", and choosing providers and a
backend belongs to whoever owns the account. `tflint` is offered only where `.tflint.hcl`
exists.

### And one that pointing anvil at itself found

Its own profile listed `node packages/cli/dist/cli.js <command>` as a documented **build**
command. The classifier read the kind off the _line_ while the extractor took the first code
span on it, so a line naming `npm run build` and a second command produced the second command
under the first one's kind. Both are now the same string — the pattern is tested against the
extracted command — and a compound line is cut at its shell operator, because
`npm run build && node dist/cli.js` handed to an agent runs whatever followed the `&&`.

This is the cheapest version of the ten-repository criterion and it has now paid for itself
in three separate passes.

### The results

| repository                                             | before | after      | what changed                                                           |
| ------------------------------------------------------ | ------ | ---------- | ---------------------------------------------------------------------- |
| traefikchart                                           | 64 (C) | **79 (B)** | Makefile read; false `TEST` blocker and `BUILD` fail gone              |
| nowinandroid                                           | 83 (B) | **83 (B)** | false `AGENTS_COMMANDS` blocker gone; fabricated `TEST_FAST` pass gone |
| plausible                                              | 51 (D) | **57 (C)** | public keys no longer "secrets"; terraform fmt offered                 |
| ghcli                                                  | 91 (A) | **88 (A)** | lost the invented `make build`; its Makefile has no such target        |
| okhttp                                                 | 62 (C) | **59 (C)** | fabricated `TEST_FAST` pass → honest warning                           |
| petclinic                                              | 60 (C) | **57 (C)** | fabricated `TEST_FAST` pass → honest warning                           |
| vuecore · sveltekit · vapor · tokio · eshop · tfawsvpc | —      | unchanged  | no defects                                                             |

**Every remaining blocker and high finding across the twelve is a true positive**, and each
was confirmed by opening the repository rather than by reading the report. Six have no agent
instructions at all. `vapor` is the interesting one: its AGENTS.md is a well-written AI
_policy_ document — 42 lines about good-first-issues and who may author a pull request —
which names no command anywhere. An agent there cannot verify anything, and the blocker is
the finding the tool exists to report. That is also the evidence that the rule still has
teeth after the `mentionsCommand` change.

### What this batch did not fix

- **A polyglot repository reports one test command.** eShop is xUnit behind an API and
  Playwright in the browser; the documented `dotnet test --solution eShop.Web.slnf` now wins
  over the `npm run test:e2e` that was detected, and neither is the whole story. The profile
  holds one command per kind, and choosing between three real runners is a different problem
  from detecting one — the same limitation recorded after the awkward shapes.
- **Runners outside the documented-command patterns.** `swift`, `mix`, `bundle`, `rake`,
  `terraform`, `helm` and `bazel` are recognised by their detectors but appeared in neither
  `DOC_PATTERNS` nor `mentionsCommand`, so an AGENTS.md documenting only `mix test` would
  have drawn the same blocker nowinandroid did. Nothing in this batch exhibited it — vapor's
  commands are `detected` from `Package.swift` and its AGENTS.md genuinely names none — which
  is why it stayed a note. **Fixed the next day** (2026-10-02), with exactly the shape this
  bullet called for: one shared `COMMAND_RUNNERS` list in the profile package, with a
  constrained tier for the ordinary-English names (`mix test` matches, "idiomatic Swift"
  does not) so a false blocker cannot be traded for a false pass.

  The first version of the fix had a bug the batch proves nothing without a test: the
  constrained alternation was written `swift(?:\s+build|test|...)`, and alternation binds
  tighter than the space, so only the first-listed subcommand ever matched — `mix test`
  passed by accident of ordering while `swift test` failed. A two-line probe of
  `mentionsRunner` on the exact strings would have caught it; instead it surfaced when the
  new regression tests failed, which is what they are for. vapor still reports a blocker
  after the change, because its AGENTS.md is an AI policy document that names no command —
  the fix widened the list without clearing the one repo in the batch that deserves a
  blocker.
- **The score of this repository is 96 (A)**, up from 94, and the movement is in the rules
  the two reviews tightened rather than in anything new: every blocker and high finding here
  passes. `ARCH_DOC` warns at 12 modules with no architecture document, and `SECURITY_MD`
  warns for the reason it is designed to — the contact address is still `TODO`.

### The method, once more

Four of the seven defects were in the _false_ direction — a fabricated pass, a false blocker,
a public key called a secret, a command that cannot run — and none of them was visible to a
suite that was green at 614/614. Every one was found by running the tool against a repository
nobody here wrote, which is the entire argument for the exit criterion M1 wrote and this
project kept failing to meet.

The harness stayed out of the repository, in the temp directory, exactly as the first two
batches did: `clone-repos-2.ps1`, `audit-repos-2.ps1`. Two details from the first run are
worth keeping. Redirect each command to a file — `2>&1 | Out-String` on a large native
payload deadlocks the PowerShell pipeline, and that cost fifteen minutes before it was
diagnosed. And take commands from `profile --json`, never from `doctor --json`: the report
has no `profile` key, and a script that reads one prints empty command lines for every
repository while looking like a total detection failure.

---

## Live discovery — the registry learns to say "go and look" (2026-10-19)

The registry is curated, and that is the feature. It is also a blind spot, and one file made
it concrete: `android.yaml` listed no `official.agents` and no `official.mcp` entries at all,
while Google ships an official `android` CLI and an `android/skills` repository. The entries
had not been considered and rejected — there was nowhere in the format to record _"these orgs
speak for this technology; go and find what they published."_
[ADR-0008](docs/adr/0008-live-discovery-keeps-registry-curated.md) records the decision; this
section records what building it cost.

**What shipped.** A new package, `packages/discovery` (`@anvil/discovery`); a new command,
`anvil playbook discover [<id>|--all] [--local-only] [--refresh] [--offline] [--propose]
[--limit <n>]`; a `discover:` seed section in the playbook schema with `officialOrgs`,
`keywords` and `mcp`, declared by all fifteen registry playbooks; `plan` and `brief` merging
the cache and gaining `--offline`; `Suggestion.provenance` and `fetchedAt`; and the
opencode plugin's `anvil_plan` description updated — its data already flowed through
`anvil plan --json`, so no plugin code changed.

**The rules, all of them visible in the output.** Seeds are curated, answers are fetched into
`~/.anvil/cache/discovery/<id>.json` with a seven-day TTL; nothing ever writes to
`registry/playbooks/`. `--propose` prints YAML with the source and fetch time as comments so
a maintainer merges by hand; entries with no URL are dropped from proposals, because a
playbook resource without a URL fails `check`, and local skills (no URL) therefore appear in
the plan but are never proposed. Curated wins a contested URL. Live confidence is capped
below curated — 0.65 for live official against 0.70–0.75 for curated, community at the star
ladder minus 0.05 with a 0.3 floor — because a fetched entry nobody reviewed must not read
as settled advice. A run that found nothing never overwrites a good cache, so a rate limit
cannot become a week of "anvil found nothing." Transport is `gh`, then the REST API with a
token, then anonymous with a warning printed; a source that cannot be reached contributes
nothing and says so.

**The cache is read, not rewritten.** Three defects here were found by review after the first
green run. A fresh cache is reused without fetching, because rerunning the searches to
rediscover an answer from an hour ago spends a rate limit to reproduce the same plan —
`--refresh` is how a caller asks for a new answer. `--local-only` merges its partial view into
the cache instead of replacing it, and keeps the original fetch time, so skipping the network
does not delete what it found under `github-search`, nor launder the network half's age into
"fresh". And `ANVIL_CONFIG_HOME` is honoured the whole way down: the CLI passed it to the
cache path but not into the package, so a scan could read a different home from the cache it
was merging with — pinned by a CLI test that plants a skill under the configured home and
nothing in the real one.

**`plan` and `brief` can fetch too.** Both read the cache by default, which is what keeps
them cheap enough to run on every question; `--refresh` on either one fetches now for the
playbooks that matched and writes the cache again, so the two-step "`discover`, then `plan`"
becomes one command. A refresh that finds nothing keeps the entries the cache already had,
because a plan that lost its live guidance to a rate limit would report, truthfully and
uselessly, that the ecosystem has published nothing. `--offline` and `--refresh` contradict
each other and the command says so rather than guessing which one was meant.

**Two more gaps closed after the first review.** The seeds were not validated: an
`officialOrgs` entry that is not a GitHub login, or a blank keyword, was accepted by the
schema and then searched for, matching nothing, so the plan reported that the ecosystem had
published nothing — which is indistinguishable from the truth, and so is the worst kind of
wrong. The schema now rejects both, with a dotted path, and `playbook check` reports them.
And an MCP server published by a technology's own org was filed as community, because the
registry record carries a URL and a name and no owner; when that URL is a GitHub repository
the same org check the search results get applies to it. A server published as a running
endpoint has no owner to check and stays community — there is no evidence either way.

**A second review pass found three more, and they were all the same mistake.** The package
claims a source that cannot be reached contributes nothing and says so, and in three places
it did the opposite. The MCP registry, when it was unreachable, reported "registry answered,
no servers matched" — it had not been reached at all, and a report that says "answered" when
nothing was asked lies in the reassuring direction. The source notes had no machine-readable
answer flag, so a caller could not tell "answered, and found nothing" from "could not ask"
except by reading a detail string. And the cache write took whatever the run found, so a run
whose GitHub search was rate-limited but whose MCP registry answered wrote a cache holding
only the MCP entries: the GitHub half was erased by a source that simply did not run, and
the next plan showed less live guidance than the one before it, with nothing to say why.

The merge is per source now, and it is one sentence: **a source that answered replaces its
own entries; a source that could not be reached keeps them.** Not knowing is not the same as
knowing there is nothing, and the difference is exactly what the cache is for. The cache's
timestamp is the age of its oldest entry rather than the time the file was written, because
a merged cache that claimed to be fresh would launder a month-old half into a day-old one.
A source that answered with nothing still replaces its entries — that is a real answer, and
a source that stopped publishing must not keep its entries forever.

### The real machine found two defects the fixtures could not

The same theme as the three audits, and the same cause: the defect lived inside a fixture's
assumption.

1. **The frontmatter parser truncated plain multi-line scalars.** Every SKILL.md fixture used
   a single-line `description:`, so the plain-scalar path had never met a wrapped value.
   Scanning 38 real installed skills found it immediately: a `description:` continued on the
   next line was silently cut, and the truncated text was what the plan would have shown.
   Fixed with continuation handling, and the parser now also reads the block scalars and
   `- item` sequences real SKILL.md files use.
2. **Local dedupe keyed on the install path.** `navigation-3` installed under `~/.agents`,
   `~/.claude` and `~/.config/opencode` was reported three times — the same skill presented
   as three findings. Dedupe is keyed on the skill name now, reported once, with "Also
   installed in N other location(s)" kept because three copies that can drift is itself worth
   knowing.
3. **`--local-only` returned before dedupe.** The flag changed the result set, not just the
   sources, so the same machine gave two different answers depending on it. One line, and it
   is pinned by a test whose name says so.

### Verified against the authoring machine, not a fixture

```
$ anvil playbook discover android --local-only
Discovery  18 entries from 1 playbook(s)

playbook  source         n   detail
────────  ─────────────  ──  ─────────────────────────────────────────────────────
android   local-scan     18  scanned 38 installed skill(s), 18 for this technology
android   github-search  0   skipped (--local-only or offline)
```

Thirty-eight skills are installed on this machine; eighteen match Android's seeds, including
`navigation-3` via `keywords:`, and the deliberately-adjacent skill that does not match is
absent. That last part is the check that matters: a scan that returns everything returns
nothing useful.

**The suite was green at 760/760**, including the new tests that matter most — the proposal
renderer round-trips its own YAML through this project's parser and validator, because a
proposal is a file a maintainer will paste into the registry and "it looks about right" is
not the standard the registry holds itself to. The live suites — `packages/providers/test/gh-live.test.ts`
and `packages/discovery/test/live.test.ts`, both run by `npm run test:live` — stay behind
`ANVIL_LIVE=1`, as the transport ADR requires, and CI runs their argv tier on every push:
the flag shape is the part a mocked runner cannot see, and it is the part that has broken
before. The search tier runs wherever `gh` is authenticated and skips itself otherwise, so
an anonymous rate limit cannot fail a build for a reason that is not the code's.

**Deliberately not built in v1:** per-repository contributor lookups (a request per repo to
identify people rather than tooling, on top of search — a rate-limit cost with no matching
question); automatic writes to the registry (a bad fetch would become permanent,
reviewed-looking content); and MCP search beyond the official registry, which is the one
index with a published schema to validate against.

---

## Guidance, cost, QA and the eval harness (2026-10-20)

A quarter after M6, the same three questions kept coming back: _does the guidance anvil
hands an agent actually help_, _what does the work cost_, and _is there anything in the
plan that is not earning its place_. The answers were taken from the published evidence
rather than from taste, and the work is in four milestones. All four are complete as of
2026-10-20, including the corpus calibration M7 deferred.

### M7 — Guidance has to earn its place

**The instruction budget.** A study of AGENTS.md files in real repositories
([arXiv:2602.11988](https://arxiv.org/abs/2602.11988)) found that adding one did not
generally raise task success and raised inference cost by more than 20%; the guidance that
paid for itself was the part a model cannot infer — the project's own commands and its
non-standard tooling. Thoughtworks' [agent instruction bloat](https://www.thoughtworks.com/en-br/radar/techniques/agent-instruction-bloat)
describes the same failure from the other side. anvil had a size check, and it was the
wrong one: `derive` warned at 40 kB on the file _it_ wrote, and the audit only noticed a
file that was nearly empty. Nothing measured the file the _repository_ ships.

So the audit gained `INSTRUCTION_BUDGET`: it measures the largest instruction file the
repository ships, warns past 16 kB, fails past 40 kB, and says what to do — keep the commands, the
module map and the risk paths, move the rest into a skill. Over the threshold it also
checks that a runnable command appears in the first eighty lines, because a command buried
under prose is the part of the file that does not pay for itself. The thresholds are bytes
and not tokens, because bytes are measured the same way on every machine; the token count
in the message is an estimate for the reader and never the verdict. `derive` now uses the
same threshold, so a file `anvil doctor` rejects cannot be written by `anvil init --apply`
without the writer being told why.

**Calibration.** The thresholds were run against the corpus the earlier audits used. The
twenty-two real repositories were reconstructed from their names at their current default
branches; the five synthetic shapes from the second audit were not rebuilt, because they
ship no instructions, so the rule is `na` for them and their scores cannot move. Nine of
the twenty-two ship instruction files. The run changed one thing before it confirmed the
numbers: summing every instruction file warned on axios, whose 14.7 kB `AGENTS.md` and
6.0 kB `.github/copilot-instructions.md` are read by different tools and never together.
The budget now measures the largest instruction source, which is what one agent actually
pays for. That leaves one warning in twenty-two: zod's `AGENTS.md` at 21.5 kB. The next
largest is axios's at 14.7 kB, so the line separates one real outlier rather than a
cluster, and 40 kB is 1.9x the largest real file. No repository fails. Score movement is
the rule's weight and rounding: +1 where it passes in five repositories (laravel,
nowinandroid, sveltekit, traefikchart and vapor), -1 for the one warning, and 0 elsewhere
(thirteen `na`; axios, ghcli and vite passed without moving the rounded integer), and no
other finding changed status.
The earlier, authoring-machine-only sample said the warning did not fire on real-world
files; that was false of the corpus, which is why the corpus was the remaining step.

| repository   | largest instruction source                        | budget | score   |
| ------------ | ------------------------------------------------- | ------ | ------- |
| axios        | `AGENTS.md`, 14.7 kB (plus a 6.0 kB Copilot file) | pass   | 94 → 94 |
| ghcli        | `AGENTS.md`, 5.6 kB                               | pass   | 88 → 88 |
| laravel      | `AGENTS.md`, 1.4 kB (duplicated as `CLAUDE.md`)   | pass   | 75 → 76 |
| nowinandroid | `AGENTS.md`, 3.0 kB                               | pass   | 83 → 84 |
| sveltekit    | `AGENTS.md`, 4.1 kB                               | pass   | 84 → 85 |
| traefikchart | `AGENTS.md`, 3.9 kB                               | pass   | 79 → 80 |
| vapor        | `AGENTS.md`, 3.1 kB                               | pass   | 69 → 70 |
| vite         | `.github/copilot-instructions.md`, 1.6 kB         | pass   | 85 → 85 |
| zod          | `AGENTS.md`, 21.5 kB                              | warn   | 88 → 87 |

The other thirteen — eshop, express, flask, gin, okhttp, petclinic, plausible, requests,
ripgrep, sinatra, tfawsvpc, tokio and vuecore — ship no instructions, so the rule is `na`
and their scores did not move.

**Satisfaction.** The plan offered a repository the official style guide and the community
tools whether or not the repository already had them configured. The guidance was not
wrong; it was redundant, and redundancy is what teaches a reader to skip a list. A playbook
resource may now declare `satisfiedBy` — repo-relative globs whose presence means the
repository already follows it — and a satisfied resource is left out of the plan. The count
of what was left out is printed, because the omission is a decision and a decision the
reader cannot see is one they cannot check; `anvil plan --include-satisfied` keeps them,
and then the evidence names the file that satisfied them. Eleven annotations went into
seven playbooks, and only where a config file honestly implies the guidance:
`ruff.toml` means the repository uses Ruff, `.editorconfig` means it declares its own
style. Most resources have no such signal and are still offered, which is the right answer:
a repository that uses Ruff still needs to know what Ruff's rules mean.

`Plan.schemaVersion` is 2. `playbook check` reports a `satisfiedBy` that can never fire —
every glob a resource lists is also a file its own playbook matches on, so the suggestion is
dropped every time and never shown. One annotation was written that way and the check said
so before it shipped.

### M8 — Cost, read from the host's ledger

`anvil crew status --cost` reports what each agent session cost. The cost comes from
[ccusage](https://ccusage.com/guide/opencode), which already reads the local usage logs of
the coding agents on the machine and prices them; anvil records nothing, uploads nothing
and depends on nothing. A machine without ccusage gets a complete status report and one
line saying why the cost column is empty.

The hard part was attribution: a claim knows its worktree, and a session id belongs to a
conversation, and opencode chooses the id. Time windows would have been a guess wearing a
decimal point, and reading opencode's own session storage would have coupled anvil to
another project's private schema. The opencode plugin already runs inside the agent, and
its message hook receives the session id while the directory it runs in is the
worktree: the plugin writes `.anvil/session.json` there, and the CLI reads it from the
claim's worktree path. The mapping is exact rather than inferred. (On the V1 SDK that hook
was `chat.message`; after the #116 port to `@opencode/plugin` it is the `prompt` session
hook. The file and its meaning are unchanged.)

The claim registry also stopped calling a process id `sessionId` — it always was the pid,
and the launcher had nowhere to put a session id, so the name was never checked. The field
is `pid` now, and a registry written before the rename is still read.

### M9 — QA, one playbook per tool

The first cut was one `qa` playbook, and the machine said it was wrong within minutes: a
Playwright repository was being offered the Cypress documentation, because a single
playbook has to describe every tool it might match. One playbook per tool is the same rule
this project applies everywhere — say what applies to this repository, and nothing else —
so the QA story is now `qa` (what every browser-test repository needs), `playwright`,
`cypress`, `webdriverio` and `maestro`, each matched on its own config file. The
cross-cutting playbook answers with risk globs and the shared conventions; the per-tool
ones answer with the command and the documentation.

Playwright's own README recommends the CLI and skills over the MCP server for ordinary
coding work, because an MCP server's tool schema costs context on every call and a command
does not. The playbook says so in the `why` rather than quietly linking both.

**The Maestro match was wrong, and only a reader of Maestro's documentation could have
found it.** The playbook matched `maestro.yaml`, which Maestro does not use: its workspace
config is always named `config.yaml`, and the flows live in a `.maestro/` directory. Worse,
the walk skipped every hidden directory, so even the right glob could not have matched.
`playbook check` cannot see this — the URLs are fine and the glob is valid YAML — and it
is the same class of defect as the fabricated commands in the audits: a rule that can never
fire, reported as a feature. The fix is the documented directory (`.maestro/**`) added to
the walk's hidden-directory allow-list, with a test that a Maestro repository matches both
the `maestro` and `qa` playbooks.

A full QA product — planning, generating, running and healing tests as its own product, with
a browser and a service to test against — is deliberately **not** built here. The evidence
that it is worth building is that repositories match the QA playbooks and ask the same
questions; until then, the documentation that exists and the paths where a browser test does
more damage than a unit test are worth more than a product.

### M10 — The eval harness

Everything else in this project is a proxy for one question: does the derived context
actually help an agent? The doctor score says a repository is oriented; the plan says what
to fix next. Neither says whether the agent got the work done.

`ANVIL_EVAL=1 npm run eval` runs the same task twice in the same repository — once with
the artifacts `anvil init --apply` writes, once without — and grades both the same way.
The repository's own verify command decides whether the work was done; a hidden test,
copied in only after the agent has finished, decides whether the work was _the work_; and
the host's ledger decides what it cost. The grading is deterministic even though the agent
is not, which is the only reason the comparison is worth running twice.

The harness found two things before it found anything about agents. The task is prose, and
prose contains backticks and ampersands, so anvil's Windows safety check refused to pass it
as an argument — the right behaviour, and the answer is the one the crew already uses: the
task goes in a file and the agent is told to read it. And a scenario that verified "no" is
not a broken scenario: the first real run hit a provider quota limit, the agent did
nothing, the visible verifier passed anyway, and the hidden verifier caught it. That is the
whole reason the hidden test exists.

That quasi-run also exposed two harness defects, fixed before the first measurement. The
machine's default model was an image model with an exhausted free tier, so the harness now
takes `ANVIL_EVAL_MODEL` (`provider/model`) and prints the model it used: a result that
cannot name its model cannot be compared with another. And `npm test` passed when the agent
had done nothing, because the repository had no test for the function under test; the
scenario now also runs `node --test test/slug.test.js`, so a no-op fails the visible
verifier as well as the hidden one.

The first measurement used `opencode/deepseek-v4.1-flash-free`: both variants passed both
verifiers (bare 43s, anvil 67s). That is a floor, not evidence that the artifacts help —
the task is small enough that a competent model needs no guidance. The cost column was
empty because neither half of the measurement was present on this machine: the opencode
plugin that records the session id is not installed, and `ccusage` is not installed. Both
are notes by design, and the report shows unknown rather than zero. The next useful data
point is a harder scenario, not another run of this one.

The harness is not part of `npm test` and needs an agent and a model to run at all, so it is
behind `ANVIL_EVAL=1`. `npm run eval -- --dry-run` prints what it would do and costs
nothing.

### Deliberately not built, and why

The same review produced four answers of "no", and they are recorded here so they are not
re-litigated:

- **No code graph.** The space is crowded, and a graph is a retrieval tool: it makes the
  plan depend on an index whose staleness is invisible. The derived module map is the cheap
  version of the same idea, and it cannot go stale in a way a reader cannot see. If an
  index is wanted, the right shape is a playbook entry pointing at an existing one.
- **No memory store.** Curated, versioned files that a reviewer can read beat an embedding
  database that cannot cite a line. A memory nobody can check is a memory nobody can
  correct.
- **No web dashboard.** A server, an account system and a retention policy, in exchange for
  a picture of numbers the machine already has — and it would break the no-telemetry promise
  that the rest of this project is built on. The JSON envelope and the PR description are
  the right surface for the same information.
- **No autonomous self-improvement.** The research on self-evolving agent harnesses is
  explicit that the proposer and the crediter have to be separate, with deterministic
  measurement and a human gate. anvil's shape already is that: the agent proposes, the CLI
  verifies, a human applies. What is missing is the measurement — which is what the eval
  harness is for.
