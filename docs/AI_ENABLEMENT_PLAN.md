# Plan: broader AI enablement

Status: **In progress. Readiness declarations and diagnostics, approved reference pointers,
inspect-only setup proposals, a `local-skill` execution-plan contract, single-use approval
grants for it, and one journaled create-only application are implemented. Richer context
remains proposed.**
Prepared: 2026-11-04.

## Implemented so far: `anvil ready`

The first vertical slice of the goal below ships as `anvil ready` (see
[USAGE.md](USAGE.md#checking-readiness-anvil-ready)). It reports, for one repository, each
need as `verified`, `blocked` or `unknown`, and never guesses between them:

- **Declared capabilities** (workstream 1) — `anvil.config.json` gained a `project` section
  with `commands` (kind, command, working directory) and `tools` (id, binary, reason,
  required, install). Declarations are combined with the detected profile; a declaration
  that overlaps a detected command is kept alongside it and warned about, and a declared
  command is `unknown`, because declaring is not observing. Declarations are also threaded
  into `anvil init` and `anvil brief`, so the AGENTS.md and verify skill an agent reads carry
  the same commands, with the declared working directory preserved.
- **Environment readiness** (workstream 2) — `anvil ready --check` opts in to probing the
  environment. A bare tool name that resolves outside the repository is tested with a
  bounded, tool-specific command (`go version`, `xcodebuild -version`, else `--version`) run
  against the exact path that was checked, so a `PATH` change cannot redirect it. A declared
  tool version range is compared with the reported version: outside the range is
  `incompatible` and blocks, and a version that cannot be read stays `unknown`. A Windows
  shim runs through an interpreter anvil resolves to an absolute path and pins, and refuses
  one it cannot resolve or that lives inside the repository. A path-shaped tool (`. ./gradlew`),
  a bare name that resolves _inside_ the repository (a `node_modules/.bin` shim), or a
  repository-local symlink whose target is elsewhere, is only checked for existence and
  runnability and is **never executed** — even when the repository is reached through a
  directory alias — so a committed config cannot turn the report into code execution. The
  tools checked are the ones the project's effective commands need — a declared command
  overrides a detected one, which overrides an inference, so an overridden or inferred runner
  is non-blocking, and only the first declared command of a kind is required — plus playbook
  suggestions, which are optional. Working directories are honoured: a relative executable is
  resolved from the directory its command runs in, and an absolute one is used as given.
  Without `--check` nothing is spawned.
- **Declared environment variables** (workstream 2, first slice) — `project.env` names the
  variables a project needs; `anvil ready --check` reports each as `present`, `empty`,
  `missing` or `unknown`. A missing required variable, or one set to an empty value, blocks a
  required report, and the proposed action carries no command because anvil cannot set a
  variable it has never seen a value for. Only presence is observed: no value is read into
  the report, a `value` key in the config is rejected, and a present variable is never
  presented as a working credential.
- **Declared services** (workstream 2, second slice) — `project.services` names local
  services the project needs on loopback hosts and ports, checked by `anvil ready --check`
  with a bounded TCP connect that sends nothing. A refused connection blocks a required
  report and proposes a `start:` action carrying no command; a timeout, a resolver failure or
  any other socket error is `unknown`, never a blocker; an optional service is reported
  without blocking. Only loopback hosts are accepted, and a hostname is resolved first with
  every loopback answer tried, so a committed config cannot turn a read-only report into a
  probe of an arbitrary host and a listener on one address family is not reported as down
  because another answered first. `reachable` is reachability, not health or authorization.
- **Approved context references** (workstream 4, first slice) — `project.references` names
  documents the owner approves as context, each with a repo-relative path and a scope
  (`standards`, `architecture`, `requirements`, `security`, `other`). `anvil ready` checks
  only that the document exists: a missing required one blocks and proposes a `restore:`
  action carrying no command, an optional one is reported without blocking. The file is never
  opened or copied, so approving a pointer cannot upload or summarize a sensitive document;
  `anvil brief` lists the approved paths and scopes so an agent knows what to read. An
  absolute path, a `..` segment or a URL is rejected at config load, and containment is
  decided before existence: a link whose target leaves the repository or cannot be followed,
  or a root that cannot be resolved, is `unknown`, so a reference cannot point outside the
  repository, pull remote material, or be reported as a missing document to restore when it
  is not the approved one. The check is repository-local and runs whether or not `--check`
  is given.
- **Approved setup actions** (workstream 3, first slice) — a blocked report carries
  `actions`, each with `requiresApproval: true`. The only install command printed is one the
  owner declared; otherwise the action has no command, because anvil will not guess a
  package manager. Nothing in the report is run, and a path tool is never executed.
- **Reviewable setup proposals** (workstream 3, inspect-only slice) — `anvil setup plan`
  emits a deterministic proposal for owner-declared install commands with exact text,
  working directories and declaration-field provenance. A digest binds it to effective
  declarations and repository state; `anvil setup validate --plan <file>` refuses changed,
  dirty, unknown or tampered proposals. Permissions, file effects and immutable resource
  pins are explicitly unknown. Validation never grants approval or executes anything;
  see [the plan contracts](SETUP_PLANS.md).
- **Inspect-only local-skill execution plan** (workstream 3, first adapter) —
  `anvil setup plan --adapter local-skill --source <repo-relative-file> --name <name>`
  describes one create-only copy to `.agents/skills/<name>/SKILL.md`, with exact source
  content/hash/size, ordered directory and file operations, filesystem-only effects, an
  adapter fingerprint and a narrow verification scope. It refuses downloads, scripts,
  global installs, overwrites, existing destinations, traversal, links and non-regular or
  invalid UTF-8 sources. Validation rebuilds from the saved adapter inputs and refuses stale,
  tampered or unknown state. Planning and validation never approve or apply anything; see
  [the plan contracts](SETUP_PLANS.md) and
  [ADR-0018](adr/0018-approved-local-skill-installation.md).
- **Single-use approval grants** (workstream 3, first authority slice) — `anvil setup approve
  --plan <file>` records a separate, single-use grant outside the repository, bound to the plan
  digest, adapter fingerprint, repository root and clean HEAD, source hash, destination and
  ordered operations. It shows the plan and asks the reviewer to type the full plan digest at
  an interactive terminal; a digest passed as a flag is not consent, piped input is refused,
  and the plan is revalidated after confirmation and before the record is read back.
  `anvil setup approval --grant <id>` reports `active`, `expired`, `revoked`, `consumed`,
  `stale`, `invalid` or `unknown`, and `anvil setup revoke --grant <id>` withdraws it. The
  store must be a real, private, user-owned directory outside the repository (on Windows,
  owned by you with no other principal in its ACL). Grants expire after ten
  minutes and carry one application attempt; see [the plan contracts](SETUP_PLANS.md) and
  [ADR-0019](adr/0019-approval-authority-is-a-user-owned-store.md).
- **Journaled create-only application** (workstream 3, first application slice) — `anvil setup
  apply --plan <file> --grant <id>` applies the exact plan a grant authorizes, exactly once.
  It holds a repository-scoped lock, revalidates the plan and repository inside the lock,
  consumes the grant's single attempt before the first mutation, creates only absent
  directories and publishes `SKILL.md` through a temporary file with no-replace semantics.
  It writes a journal beside the grant before writing and records `succeeded`, `failed` or
  `partial`; a journal left `started` is `interrupted`, never success. A separate verifier
  reads the installed bytes back and checks the path, regular-file status, exact hash and
  length, and skill metadata. Only a verified install is reported as `applied`; nothing is
  rolled back, retried or deleted. See [the plan contracts](SETUP_PLANS.md) and
  [ADR-0020](adr/0020-application-is-a-journaled-transition.md).

Still proposed: automatic tool installation, discovery-resource approval, richer
company-context sources (staleness and contradiction checks beyond path existence), broader
installation adapters, and broader real-agent effectiveness evidence. The first bounded
[installed-skill pilot](evidence/2026-11-14-skill-guidance.md) completed three paired
comparisons, but does not establish benefit, attributable skill use, or cross-technology
coverage.

## Goal

Preserve Anvil's original purpose: make existing software projects ready for
AI-assisted engineering, across technologies and company environments.

The practical milestone is:

> Given an unfamiliar repository, Anvil explains what an AI needs, checks what is
> available, proposes approved setup actions, and reports what is verified, blocked
> or unknown.

This means improving project onboarding, not promising that an agent can complete
every task without requirements, access, suitable hardware or working tools.
Readiness must be scoped to a declared workflow and environment, rather than treated
as proof that the entire project is correct.

## Existing foundation

Anvil already profiles repositories, audits readiness, derives project-specific
agent context, recommends resources, and supports verified ticket workflows. Custom
playbooks and staged, reviewable context generation provide starting points for this
plan; they are not a complete environment setup or resource integration system.

Keep the separation described in [ARCHITECTURE.md](ARCHITECTURE.md): Anvil gathers
facts deterministically; the AI agent reasons and performs the work. Reuse the
evaluation infrastructure covered by [IMPROVEMENT_PLAN.md](IMPROVEMENT_PLAN.md),
rather than rebuilding it. This proposal complements that plan and does not replace
its remaining work.

## 1. Broader technology support

**Outcome:** unsupported automatic detection does not prevent a project owner from
describing how to work in the repository.

### Proposed work

- Extend the validated project configuration with explicit capability declarations:
  build, run and verification commands; working directories; module boundaries;
  required tools and versions; documentation references; and risk areas.
- Combine those declarations with detected facts and custom playbooks, with explicit
  precedence and visible conflicts.
- Preserve provenance: distinguish detected facts, owner-declared requirements,
  inferred suggestions and observed execution results.
- Keep configuration strict. Version changed contracts where necessary and reject
  unknown keys rather than silently ignoring mistakes.

### Acceptance

- [x] A fixture using an unrecognized technology can supply usable project context
      through explicit declarations without adding a built-in detector.
- [x] Commands retain their working directory and source of authority.
- [x] Declaring a command does not imply it has run successfully or authorize its
      execution.
- [x] Incomplete detection and conflicting declarations remain visible.

## 2. Environment readiness and setup

**Outcome:** distinguish repository readiness from whether this machine can actually
build, run and verify the project.

### Proposed work

- Add a separate, opt-in environment check for required runtimes, SDKs, versions,
  databases, containers and services.
- Check required configuration variable presence without exposing secret values.
- Support approved probes of documented startup and verification commands, with
  bounded execution and recorded outcomes.
- Reuse existing setup mechanisms such as package managers, Docker Compose and dev
  containers instead of creating a new environment manager.
- Propose setup actions for review before execution. Keep ordinary repository
  profiling non-executing.

### Acceptance

- [x] Missing tools, incompatible versions and unavailable services are reported
      separately from source-code or test failures. Missing, unrunnable and version-incompatible
      tools, missing or empty required environment variables, and refused loopback services are
      all reported as their own kind of blocker; a service's reachability is not presented as
      health or authorization.
- [x] Environment checks and setup never run implicitly during repository profiling.
- [x] Secret values are not copied into generated context or diagnostic output.
- [x] Restricted credentials, missing corporate access and unavailable hardware
      produce explicit blockers, not an invented successful setup. Declared credential and
      access requirements are never `verified`: they block only when declared local evidence
      (an environment variable name) is absent under `--check`, and are otherwise
      `declared`/`unknown`. Hardware platform, architecture, CPU count and memory are
      compared against a snapshot of the process environment; each declared `/dev` device is
      checked separately by a best-effort `lstat` walk of its path, and is `unknown` when a link
      is on the way or a directory on it is not root-owned or is group-writable,
      world-writable or sticky. GPU capability and remote access are never
      observed.

## 3. Turn recommendations into approved integrations

**Outcome:** help complete supported integrations instead of only linking to them.

### Proposed work

Use a reviewable lifecycle:

```text
Discover -> inspect -> approve -> install/configure -> verify
```

- Start with a bounded set of supported resource types and integration mechanisms.
- Show provenance, pinned versions or immutable references, requested permissions,
  proposed commands and file changes before approval.
- Preserve existing user configuration and refuse silent overwrites.
- Verify the installed integration and report partial or failed outcomes honestly.
- Treat installation and startup as execution of potentially untrusted code; use
  isolation where available and state the actual safety boundary.

### Acceptance

- [x] Discovering a resource never authorizes installing or executing it, for the commands that
      exist today. `packages/cli/test/discovery-authority.test.ts` seeds a discovered entry
      whose install command would write a marker if anything ran it, isolates Git and the home
      directory, and snapshots the repository (`git status`, every working-tree file's contents,
      and `.git/config` and hooks), the home, `ANVIL_CONFIG_HOME` and the approval-store parent
      around each step; the only file allowed to change is the discovery cache. It drives the
      real CLI for `playbook discover --local-only`, `plan`, `brief`, `setup plan`, `setup
  validate` and a refused `setup apply`, and runs `refreshLive` and the `plan`/`brief`
      enrichment (`liveEntriesForPlan`, default and `--refresh`) in-process behind a fake
      transport. The marker is never written, no approval store is created, `plan` and `brief`
      show the entry only as `live` guidance (never as a brief command or verification step),
      and `setup plan` proposes only owner declarations, nothing at all when there are none.
      _Scope: `playbook discover` over the network is covered through the shared
  `refreshLive`/`runDiscovery` path, not end to end, because the CLI has no transport seam;
  a future installer or adapter needs its own proof._
- [x] Approval applies to the reviewed resource and actions, not arbitrary future
      discovery results. A grant binds the full plan digest, repository identity, source hash,
      destination and adapter fingerprint, and is single-use. _Partial: implemented for the
  `local-skill` adapter; discovery-resource approval is not._
- [x] Existing configuration is preserved or changed through a reviewable diff. _Partial:
  `local-skill` refuses an existing destination and never overwrites; no other adapter exists._
- [x] A failed installation or verification is not reported as a completed integration.
      _Partial: implemented for the `local-skill` adapter, with a journaled `failed` or `partial`
  outcome and an independent verifier._

## 4. Company and business context

**Outcome:** give agents relevant organizational knowledge without pretending it can
be inferred entirely from source code.

### Proposed work

- Accept explicitly approved references to engineering standards, architecture
  decisions, requirements, acceptance criteria and security policies.
- Include approved-tool, environment and data-handling restrictions where relevant.
- Detect missing or stale references and surface contradictory requirements.
- Provide bounded, task-relevant context rather than loading every document into
  every agent session.
- Keep policy authority explicit; retrieved or external material must not silently
  override project restrictions.

### Acceptance

- [x] Context retains its source and scope, and missing references are reported. Approved
      references carry their scope and path, and a missing required document is a blocker.
- [x] Undocumented business expectations remain questions, not generated facts. The brief
      (schema v2) records `contextPolicy.businessExpectations: not-assessed` and one open
      `intended-product-behavior` question; approved `requirements` references are attached to it
      by id as places a reader may find the answer, never as an answer anvil read. Generated
      `AGENTS.md` and the generated review command ask the same question instead of stating
      expectations. Anvil generates no business expectation from code or from a reference.
      Covered by `packages/derive/test/derive.test.ts` and `packages/cli/test/cli.test.ts`.
- [x] Sensitive context is not uploaded merely because a reference exists. `anvil ready`
      checks the path exists without opening it, and `anvil brief` never copies, excerpts or
      summarizes a referenced document, including one reached through a symlink or hard link.
      A reference does not hide a file from anvil's normal scan: a referenced `README.md`,
      `CONTRIBUTING.md`, `AGENTS.md` or `CLAUDE.md` is still read for documented commands, which
      are reported with their `file:line` evidence, as they are for any repository.
- [x] Source code is treated as evidence of implementation, not automatically as the
      definition of correct product behavior. The brief records
      `contextPolicy.sourceCode: implementation-evidence-not-product-spec` and says so in its text
      output; generated `AGENTS.md` and review guidance say that source code and tests are not by
      themselves the definition of correct product behavior. Covered by the same tests.

## 5. Evidence that Anvil helps

**Outcome:** demonstrate practical benefit with real agents and independent checks.

### Proposed work

- Reuse the existing benchmark harness for paired comparisons with and without
  Anvil, using real agents on controlled, representative projects.
- Expand coverage across technologies, monorepos, misleading documentation,
  incomplete environments and unfamiliar build systems.
- Measure environment setup success, verification-command selection, task outcomes,
  constraint compliance and, where available, time and cost.
- Use repeated runs and independent acceptance checks. Retain implementation,
  environment and scenario provenance so results have a clear scope.
- Keep real-model runs explicitly authorized and budgeted; do not introduce normal
  CLI telemetry or upload company repositories for benchmarking.

### Acceptance

- [x] Real-agent results are clearly separated from synthetic harness checks. The console
      report prints an `Evidence source` line (`synthetic harness check (fake-agent)`,
      `real-agent results`, `unknown` when no model was recorded, or `mixed`) and a per-group
      evidence label. `latest.json` and its run record are fake-agent only, and this is enforced:
      the harness does not promote a completed run with any other model into `latest.json`, and
      `npm run eval:check` fails when the summary, the run record or its declared models name
      anything but `fake-agent`. Real-agent records live under `eval-results/pilots/`; see
      [eval-results/README.md](../eval-results/README.md). `scripts/test/eval-paired-report.test.ts`
      covers the labels, `packages/cli/test/eval-gate.test.ts` the guard, and
      `scripts/test/eval-resume.test.ts` the gate refusing a relabelled run end to end. The
      promotion refusal itself has no real-agent test, because that would need a model run.
- [x] Reports distinguish measured improvement, regression and insufficient evidence.
      `classifyPairedResult` gives each scenario/model group `measured improvement`,
      `measured regression` or `insufficient evidence`, with the reason. A direction needs five
      usable pairs (complete, with no run error on either side), at least three pairs where only
      the winning variant succeeded, and a margin of two such pairs; 3-0 and 3-1 are called,
      1-0, 2-0, 3-2 and ties are not. Pairs with a run error are excluded and counted. The report
      never pools groups into an overall verdict; its totals are descriptive. These are
      thresholds for a small sample, not a significance test.
- [x] Unknown measurements remain unknown, and failures are not rerun selectively until a
      favorable comparison appears. Cost and tokens stay `null` unless the host ledger reports
      them, a missing duration stays `null`, and an incomplete pair is not a zero. A failed
      attempt is terminal: `--resume` skips that key, keeps its result in the scored report with
      the error, and leaves the run partial so it cannot be promoted. The scored error is
      reported even when it is recorded only on the attempt, not the top-level result. Resume
      also refuses rather than reruns when a declared key's checkpoint is unreadable, when a
      checkpoint would replace a recorded terminal failure or otherwise conflict with
      `run.json` (for example two overlapping resumes; there is no lock, so only conflicts
      visible when the later resume starts are caught), or when the record holds a result it
      never declared. A fresh run archives an unfinished record (including an unfinished subset,
      but not a completed subset) before starting a new run id, so a failed key's scored work is
      not lost. Two end-to-end tests in
      `scripts/test/eval-resume.test.ts` cover this: one where the failure is already in
      `run.json`, and one where the failure exists only in a checkpoint while other declared
      keys are still missing.
- [x] Claims of effectiveness identify the tested technologies and conditions rather than
      implying universal coverage. Each group prints its scenario as the scope, the source line
      names the evidence kind, verdicts are never pooled across scenarios or models, and the only
      retained real-agent record remains one tiny JavaScript scenario and one free model. No
      broader claim is made.

As of this plan's preparation, the latest committed summary in
[eval-results/latest.json](../eval-results/latest.json) uses `fake-agent`. It checks
evaluation machinery; it is not evidence of real-AI effectiveness across technologies.
The separate [2026-11-14 pilot](evidence/2026-11-14-skill-guidance.md) retains real-agent
outcomes without replacing that hermetic summary: task success tied in all three pairs,
and cost and skill access remained unknown. Its 3 tied pairs are `insufficient evidence`
under the report's direction rule, not an improvement or regression.

The [nested verification pilot](VERIFICATION_PILOT.md) compares generated Anvil context with
a bare fixture and requires evidence that the agent actually ran the supported command in the
correct directory. Its scenario and offline controls are implemented; no real-model run has
been authorized.

## Delivery order

1. Explicit project capabilities and unsupported-technology fallbacks.
2. Environment diagnostics and approved company-context sources.
3. Controlled setup and resource integration actions.
4. Broader measured coverage, with real-agent evaluations throughout the preceding
   work rather than only after implementation.

Deliver small, independently verifiable changes. Concrete configuration schemas,
CLI surfaces and integration adapters still require design and review; this document
does not describe those proposed features as available commands.

## QA follow-on

Strengthen the shared AI-onboarding foundation before expanding QA. The intended QA
scope includes access to source code and should reuse the same project facts,
environment checks, policies and evidence structures.

A later QA workflow should support requirements analysis, risk-based test planning,
defect reproduction, regression tests and evidence-backed findings. It must also
work without an existing E2E framework and allow report-only outcomes with no code
change. A passing test suite is evidence about tested behavior, not proof of overall
product correctness.

## Boundaries

- Keep the product CLI model-free and repository detection local and non-executing.
- Do not silently install discovered tools, grant access, obtain credentials or
  perform production changes.
- Do not treat approvals as an operating-system sandbox or promise that every
  environment can be provisioned automatically.
- Keep blocked, unknown, declared and verified states distinct.
- Saving this proposal does not authorize setup actions, paid evaluations,
  publishing or changes to company systems.
