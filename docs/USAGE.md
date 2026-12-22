# Using anvil

The [README](../README.md) is the argument for why anvil exists. This is the manual: what
to run, what it writes, what it refuses, and how to script it.

anvil does four things, in this order:

1. **Audit** a repository and say whether an agent could work in it (`anvil doctor`).
2. **Derive** the context an agent needs from what the repository actually contains
   (`anvil init`).
3. **Rank** the gaps between the two, and the guidance that would close them (`anvil plan`).
4. **Work** a ticket in its own git worktree, with the context already warm
   (`anvil claim`, `anvil crew`, `anvil ship`).

Everything below is a description of what the commands actually do. Where a command
refuses something, the refusal is in the docs, because a tool that refuses without
explaining is a tool people route around.

## Requirements

| Tool               | Needed for                                                                                     | If it is missing                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Node.js **22.18+** | the install-time build, and every command                                                      | the install fails; the bundle itself targets Node 22                                                 |
| `git`              | `claim`, `crew`, `ship`, `status`                                                              | `doctor`, `plan` and `profile` still work — they only read files                                     |
| `gh` (GitHub CLI)  | `anvil ship` (opening the pull request), `anvil auth github`, and the `github` ticket provider | tickets still work through the local markdown provider; `ship` cannot open a pull request without it |
| `opencode`         | `anvil crew up --launch` (the default agent runner)                                            | everything else; pass `--runner <name>` to launch a different agent                                  |
| `ccusage`          | `anvil crew status --cost`                                                                     | the cost report says so instead of failing                                                           |

`anvil crew up --launch` is verified against OpenCode **v2.3.0**. That names the tested
version, not a claim about every v2 release. The `opencode-anvil` plugin is a separate,
optional integration built on the V2 plugin API (`@opencode/plugin`): it supports OpenCode
**2.x, minimum 2.3.0, smoke-tested on 2.3.0**, and its tools (`anvil_doctor`,
`anvil_plan`, `anvil_ticket`, `anvil_status`) and hooks are unavailable on OpenCode v1.
Build it and register the built package directory under `plugins` — see
[the plugin README](../packages/plugin-opencode/README.md). The launcher works without the
plugin.

`anvil` never runs a build to find out what a repository is, so it is safe to point at a
repository you have never seen and cannot modify.

## Install

The version pins below apply after the 0.3.1 release. Until then, use `npm install -g @anvil-workflows/cli@latest`.

Two channels install the `anvil` CLI, with no runtime dependencies. They are not
necessarily the same bytes: the npm channel pins the published release, while the GitHub
channel tracks the default branch unless you pin a tag:

```bash
npm install -g @anvil-workflows/cli@0.3.1   # prebuilt from npm
npm install -g github:tecruz/anvil          # builds from source
```

or, for one run without installing:

```bash
npx @anvil-workflows/cli@0.3.1 doctor
npx github:tecruz/anvil doctor
```

Three things to know:

- **Do not `npm install -g anvil`.** That name belongs to an unrelated package on npm.
- **Pin a tag if you care what you get.** A git install with no ref tracks the default
  branch, so a breaking change reaches you on someone else's schedule:
  `npm install -g github:tecruz/anvil#v0.3.1`.
- **Both channels need Node 22.18 or newer.** The registry channel ships a prebuilt
  bundle and needs no build toolchain; the GitHub channel builds from source (`dist/` is
  not committed), which is why its first install takes a minute. Either way the result is
  a single file with no runtime dependencies, so it runs in a locked-down network with no
  further installs.

## The first three commands

Start with the audit, on a repository you know:

```bash
anvil doctor
```

Every finding carries file:line evidence and a concrete fix, and the rules that cannot
decide report `na` rather than failing. The audit covers the files an agent reads as well
as the repository itself: a command file naming a deleted npm script, a skill linking to a
moved document, or an `opencode.json` instructions glob that matches nothing is reported
with the line that went stale. If a finding is wrong, that is a bug worth
reporting — the tool was calibrated against real repositories, and its own false
positives are the interesting part.

Then derive the context an agent would need:

```bash
anvil init
```

This writes nothing into the repository. It builds a bundle in `.anvil/staging/` and
prints a diff. Let an agent improve the staged files, then:

```bash
anvil init --apply
```

The bundle records a hash of the inputs, so a repository that changed in the meantime is
detected and the apply is refused rather than silently overwriting work. `init` writes
three files:

- `AGENTS.md` — the commands, the module map, the risk paths, and nothing else it can
  infer (see [ADR-0009](adr/0009-guidance-has-to-earn-its-place.md) for why the byte
  budget exists).
- `.agents/skills/verify-change/SKILL.md` — a skill that runs the repository's own
  verification commands.
- `.opencode/commands/review-change.md` — a review command for the current diff.

For a repository whose team reads another tool's instructions, add the opt-in mirrors:

```bash
anvil init --with-mirrors
```

This stages three thin files in addition to the default three: `CLAUDE.md`,
`.cursor/rules/anvil.mdc`, and `.github/copilot-instructions.md`. They **point to**
`AGENTS.md` as the source of truth instead of repeating command strings: each mirror names
which verification kinds exist and sends the reader to `AGENTS.md` for the exact command,
its working directory and its evidence, so there is no second copy to drift. They go
through the same diff, validation and stale-bundle checks as `AGENTS.md`; nothing is
written until `anvil init --apply`. The default stays the three-file bundle, and the
option is never applied by `--only`.

Then rank what is missing:

```bash
anvil plan
```

Three tiers, ranked: **derived** (from this repository's own facts), **official** (the
technology's own documentation and skills), **community** (well-known third-party
resources, ranked lower because "widely accepted" is a weaker claim than "maintained by
the project"). Guidance the repository already satisfies is left out, and the count of
what was left out is printed, so the omission is visible rather than silent.

## Offline detection and online discovery

Detection is local; the network is used only to enrich guidance for the technologies
already matched. The [flow diagram](../README.md#local-detection-online-enrichment) shows
where the two meet.

**Detection is local.** Anvil reads manifests, source-file signatures, CI configuration
and documentation to identify languages, frameworks, modules, commands and risk paths.
It then matches that profile against built-in and locally installed playbooks. It does
not run the project's build or query GitHub to determine the stack.

**Enrichment is automatic, bounded by the cache.** For each matched playbook, `plan` and
`brief` scan installed agent skills, read the remote half of a fresh cache, and fetch from
GitHub search and the MCP registry when the cache is absent, stale or unreadable. A fetch
writes the cache, so the network cost is once per playbook per seven-day TTL rather than
once per run.

| Command or mode                                       | Local work                                                                                                              | Network discovery                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `anvil profile`                                       | Detect the repository's stack and commands                                                                              | None                                                                 |
| `anvil doctor`                                        | Profile, match playbooks, audit and score                                                                               | None                                                                 |
| `anvil plan`, `anvil brief`                           | Profile, audit, match playbooks, scan installed skills, read a fresh cache, and fetch only what the cache cannot answer | Fetch for a matched, seeded playbook whose cache is missing or stale |
| `anvil plan --offline`, `anvil brief --offline`       | Same local analysis and installed skills, but no discovery cache                                                        | None                                                                 |
| `anvil plan --refresh`, `anvil brief --refresh`       | Same local analysis, plus merge and cache discovered guidance                                                           | Fetch for matched playbooks with seeds, even a fresh cache           |
| `anvil playbook discover`                             | Target matched playbooks in a repository; reuse a fresh cache                                                           | Fetch when the cache is absent or stale                              |
| `anvil playbook discover --refresh`                   | Bypass cache reuse and scan installed skills                                                                            | Fetch again                                                          |
| `anvil playbook discover --local-only` or `--offline` | Scan installed skills only; may update the local cache                                                                  | None                                                                 |

Discovery can also target an explicit playbook id. `--all`, or running discovery outside
a repository, targets all playbooks with discovery seeds instead of only matched ones.
The cache lives under `~/.anvil/cache/discovery/` by default and expires after seven days.
A fetch that cannot reach a source keeps the entries that source last contributed, under a
warning, because a failed source is not evidence that the ecosystem published less.
`--offline` and `--refresh` cannot be combined on `plan` or `brief`. The optional
resources written into a claim's context bundle read a fresh cache only, never a fetch,
because starting work must not wait on the network.

For example, on an Android repository:

```bash
anvil doctor                       # identify and audit the local project
anvil plan                         # local facts, then a fresh cache or a fetch
anvil plan --offline               # never touch the network: local facts and installed skills
anvil plan --refresh               # fetch again even though the cache is fresh
```

Discovery searches with terms declared by the playbooks; it does not upload repository
source files or call a model. Results are labelled live, ranked below curated guidance
of the same tier, and deduplicated so a curated resource wins the same URL. Discovery
does not install a skill or connect an agent to an MCP server: it recommends resources.
`anvil playbook check` is a separate online URL-health check, not stack detection.

## Working a ticket

```bash
anvil issue create "Fix the login redirect"   # a local markdown ticket, no account needed
anvil claim local-1                             # branch + worktree + context bundle
anvil crew verify                               # run the verify commands in every worktree
anvil ship local-1                             # verify, push, open the PR, update the ticket
anvil release local-1                           # tear the worktree down
```

The same loop against GitHub Issues:

```bash
anvil issue create "Fix the login redirect" --provider github
anvil claim gh-42                               # or the full issue URL
anvil crew up --tickets gh-42,gh-43 --provider github
```

And against Jira Cloud:

```bash
anvil auth jira                                 # offline: site and both variables set?
anvil claim PROJ-123                            # with provider.default: "jira"
anvil claim https://acme.atlassian.net/browse/PROJ-123
```

### Which provider runs

Every command that reads or writes a ticket resolves one provider, in this order:

1. `--provider local|github|jira` on the command;
2. `provider.default` in `anvil.config.json`;
3. the reference itself — a ticket URL, or a `gh-42` key;
4. `local`.

`ship` and `issue sync` are the exception to that command-level ordering: they update a
claimed ticket through the provider recorded in the claim. `ship` has no `--provider` flag;
it uses the claim's recorded provider (and, for a hosted ticket, its recorded URL).

`local` stays the built-in default: it needs no account, no network and no `gh`. That is
what makes the tool evaluable in a company that blocks API egress
([ADR-0004](adr/0004-local-provider-as-egress-escape-hatch.md)). Detection, audit and
`doctor` never construct a provider and never gained a network call; the only commands that
contact a tracker are the ones whose whole job is a ticket.

| Provider | Transport                             | Account                         | Network        | `create` | `list` | `comment` | `transition`                  | `link`            | Notes                                                                                                       |
| -------- | ------------------------------------- | ------------------------------- | -------------- | -------- | ------ | --------- | ----------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `local`  | markdown files in `ANVIL_TICKETS_DIR` | none                            | none           | yes      | yes    | yes       | yes                           | yes               | the default and the offline escape hatch                                                                    |
| `github` | the `gh` CLI, argument arrays only    | `gh auth login`                 | yes (via `gh`) | yes      | yes    | yes       | yes, open/close plus labels   | yes               | `in_progress`/`in_review`/`wontfix` are labels, because GitHub issues have no state machine                 |
| `jira`   | Jira Cloud REST API v3, over `fetch`  | `JIRA_EMAIL` + `JIRA_API_TOKEN` | yes            | yes      | yes    | yes       | yes, the issue's own workflow | yes, as a comment | descriptions and comments are ADF, converted to and from markdown; Jira Server/Data Center is not supported |

An unknown provider is refused with the list of supported ones. A provider that cannot do
what a subcommand asks fails naming the missing capability (`create`, `list`, `comment`,
`transition`, `link`), rather than with a transport error from deep inside the call. The
list is part of the provider contract, so a future provider has to declare it.

A pasted issue URL keeps the repository it names: `anvil claim
https://github.com/acme/widgets/issues/42` reads, comments on and transitions issue 42 in
`acme/widgets`, not the same-numbered issue in whatever repository you are standing in. A
bare number (`gh-42`) is deliberately different — it means "issue 42 here". The pull request
anvil opens closes a ticket with that ticket's URL (`Closes
https://github.com/acme/widgets/issues/42`), so a ticket from another repository is closed
there rather than closing this repository's issue 42.

A URL names GitHub only in GitHub's own shape, `https://<host>/<owner>/<repo>/issues/<n>`
(or `/pull/<n>`), on `github.com`-style hosts or on a host anvil already knows is this
checkout's GitHub host (`origin`, or `GH_HOST`). A GitLab-style `/-/issues/` URL is never
read as a GitHub issue, even on that host, and with `--provider github` a URL in any other
shape is refused rather than turned into an issue number in a guessed repository.

A listing that failed is a failure, not an empty backlog. `anvil issue list --provider
github` and the automatic work selection in `anvil crew up` both report the `gh` error
(for example a 403) and exit non-zero, instead of printing "no tickets" when the tracker
could not be read. Automatic `crew up` selection claims only issues whose normalized state
is `todo`: an issue already labelled `in-progress` or `in-review` is not ready work. An
explicit `--tickets` list bypasses that state filter, because naming a ticket is a
decision. Because the filter runs after `gh` answers, a page made up entirely of
filtered-out issues is fetched again with a larger limit rather than reported as an empty
backlog. `gh issue list` refuses a limit above 1,000; if that maximum page is still full
and the wanted matches are short, the listing is reported as **incomplete** rather than
returning a filtered subset as though it were the whole backlog. `crew up --limit N` asks
for exactly N ready issues, so a small crew can start from a large backlog.

A GitHub transition sets the whole state, not just the label it adds. Moving an issue out
of `in_review` (by `issue set-state`, `issue sync` or `ship`) removes the `in-review`
label, and `set-state` refuses `unknown`. Label spellings are matched case-insensitively
and with either separator, so a repository's existing `In Review` label is recognised,
reused and removed rather than duplicated.

A Jira `browse` URL (`https://<host>/browse/PROJ-123`) names Jira without a flag when the
host is recognisably Jira: a `*.atlassian.net` cloud site, a host whose name begins with
`jira.`, or the site in `provider.jira.site`. An arbitrary intranet host is not guessed to
be Jira from its path alone; `--provider jira` accepts a `browse` URL on any host, which is
also how a Jira Server or Data Center deployment would be addressed if it were supported.
The issue key is uppercased, so `proj-123` and `PROJ-123` are the same claim. A bare
`PROJ-123` names no provider by itself — exactly like a project key anywhere else — so set
`provider.default: "jira"` or pass `--provider jira`.

Jira credentials are environment only. `JIRA_EMAIL` and `JIRA_API_TOKEN` are read when a
request is made, never copied into the configuration, a claim, an error message or a log
line; a report names a missing variable, not a value. Create the token at
<https://id.atlassian.com/manage-profile/security/api-tokens>, then run `anvil auth jira`:
the check is entirely offline, so it tells you whether the site and both variables are set
before the first ticket command tries the network. A missing `provider.jira.project` is a
note, not a failure, because `claim PROJ-123` needs no project; `list` and `create` do.

Jira Cloud stores descriptions and comments as Atlassian Document Format, not markdown.
Anvil converts ADF to markdown on read and markdown to ADF on write, and converts an ADF
task list to literal `- [ ]` / `- [x]` bullets so the same acceptance-criteria extractor
that serves local and GitHub tickets works unchanged. The conversion is a deliberate
subset; an unknown node keeps its text rather than disappearing.

Transitions follow the project's own workflow. Anvil asks the issue which transitions are
available _now_ and maps the target normalized state onto them; `in_review` is a status
named like review or verification within Jira's `indeterminate` category, and `wontfix`
requires a done status whose transition offers a won't-do, rejected or declined
resolution. A state the workflow cannot reach is refused with the available transition
names, rather than silently leaving the issue where it was. `list` narrows with JQL and
follows `nextPageToken`; a listing that cannot be completed within the page cap is an
explicit incomplete-listing error, never a truncated backlog reported as empty.

### What can and cannot be concluded locally

`anvil doctor` reads the clone and reports **tracker candidates**, because most tracker
usage is not locally provable. Each candidate has a kind (`github`, `gitlab`, `jira`,
`linear` or `unknown`), a confidence (`documented`, `detected` or `inferred`) and
`file:line` evidence with a short excerpt. The section is informational: it never changes
the score, the grade, a `--fail-on` threshold or the exit code.

What a local read **can** show:

- an issue template exists (`.github/ISSUE_TEMPLATE/*` for GitHub,
  `.gitlab/issue_templates/*` for GitLab) — `detected`. The template text is read too, so a
  `config.yml` whose contact links send issues to another tracker adds that tracker, and the
  result is `unconfirmed` rather than GitHub;
- a README, CONTRIBUTING, SECURITY or ARCHITECTURE document, or a template, links to a
  tracker's issue page (a GitHub or GitLab issues page, including one on the remote's own
  Enterprise host, a Jira `browse` URL, a Linear workspace URL) — `documented`;
- a document merely names a product ("we do not use Jira") — `inferred`, labelled as a
  mention rather than proof of use;
- an issue-key convention such as `PROJ-123` appears in a template or document — `inferred`,
  and explicitly labelled a guess;
- the clone's remote host, which is only corroboration. A GitHub remote alone is **not**
  evidence that GitHub Issues is used, so a repository with nothing else reports `na`
  rather than defaulting to GitHub.

The read is bounded: at most 20 template files per directory (in sorted order), files up to
128 KiB, and a few citations per candidate, keeping the strongest. A symlinked, hard-linked,
oversized, binary or unreadable file is not read, and the reason says the scan was partial
and names it. URL credentials (`user:token@`) are replaced with `***` before anything is
quoted.

What it **cannot** show:

- whether GitHub Issues is enabled on the server, whether a Jira project key is real, or
  whether anyone reads the tracker;
- which of two plausible trackers a repository actually uses. Two or more kinds produce an
  `unconfirmed` state with every candidate listed and no winner chosen.

Detection never writes configuration, never contacts a tracker, and grants no authority to
create, comment on or transition an issue; tests check that a detection run makes no write,
network or process call. Confirmation is a separate, deliberate act: set
`provider.default` in `anvil.config.json` (or pass `--provider`). Only a provider anvil has
(`local`, `github`, `jira`) can be confirmed; a GitLab or Linear candidate is information
about the project, not something anvil can act on yet. Provider resolution reads
only that value, the flag and the ticket reference; it never consults detection, so a
repository whose files mention GitLab or Linear still resolves `local` until you say
otherwise.

What each step does:

- **`issue create`** writes a ticket to `.anvil/tickets/` in the main worktree with the
  local provider, or opens an issue with `--provider github` or `--provider jira`. The
  local markdown provider is deliberate: it is the escape hatch for a company that blocks
  API egress, and it needs no account and no network. A ticket reference can be `3`, `#3`,
  `local-3`, `gh-42`, `PROJ-123`, or a full ticket URL for a hosted tracker.
- **`claim`** creates a branch (`feat/local-1-fix-the-login-redirect` by default) and a
  worktree _outside_ the repository, in a short sibling directory so Windows path lengths
  stay inside the budget. The worktree comes warm: the ticket, the acceptance criteria,
  the repository's real verify commands and the high-risk paths are written to
  `.anvil/ticket.md` for the agent to read first. The ticket text is fenced as untrusted
  data there: it describes the work, but it is not an instruction channel and cannot
  override the repository's `AGENTS.md`. Lines that look like instructions are quoted in
  the bundle and reported by `claim` and `issue pull` rather than silently removed. A
  claim that cannot succeed is refused before anything is created — a colliding branch,
  an occupied path, an unreadable main-worktree status, a dirty base or a path over the
  Windows budget all stop it. A GitHub
  claim runs `gh auth status` first, so an unauthenticated machine is refused before the
  branch exists.
- **The claim installs a `pre-push` hook** in its worktree that refuses every push unless
  `ANVIL_SHIP=1`, which only `anvil ship` sets. This is what makes "agents commit, humans
  ship" a control rather than a request: the hook is per worktree, so the main worktree is
  unaffected, and any hooks the repository already had are chained rather than replaced.
  `git push --no-verify` bypasses any hook, and the refusal says so instead of pretending
  otherwise.
- **`crew up --tickets 1,2,3 --launch`** claims several tickets and starts an agent in
  each. Claims are created one at a time (`git worktree add` mutates shared
  administrative state) and agents then start in parallel, because each one only touches
  its own worktree. Agents launched this way cannot push: each claim's `pre-push` hook
  permits only the push `anvil ship` performs, because shipping is a human decision. The
  launcher and the plugin are separate: `--launch` starts the agent whether or not
  `opencode-anvil` is installed, and the plugin is an optional OpenCode 2.x
  integration (minimum 2.3.0, smoke-tested on 2.3.0) registered under `plugins`.
- **`crew verify`** runs each worktree's verify commands. The concurrency is chosen from
  the toolchain — Gradle, Maven, npm, pnpm, Yarn and Bazel keep mutable state in a
  shared home-directory cache, so those serialize to one at a time, while Go and Cargo
  run concurrently. The decision is always printed. The command list is the shared
  verification plan: an owner-declared command from `anvil.config.json` wins over the detected
  one, runs in its declared directory, and any conflict with a detected command is printed
  rather than hidden. `--record` writes bounded evidence
  under `.anvil/` in the main worktree: each version 2 row names the claim, the commit, the
  repo-relative directory and exact commands, a digest of that check plan, and the observed
  exits. The commit is sampled before and after every command, so a check that spanned a tree
  change records no current commit. Older rows stay readable as history, but they describe a
  worktree rather than an immutable tree and are never presented as current.
  The exit codes are distinct: `0` when every selected worktree that ran passed (an empty
  crew or a fully skipped selection is neutral: it exits `0`, reports the skips and claims no
  verification), `6` when a selected worktree failed, and `2` when an explicit `--key`
  matched no active claim. `--key` is repeatable and filters the crew; a mixed request keeps
  the passing rows visible but still headlines a failure and exits `2` rather than claiming
  `all worktrees verified`. Each
  `--record` run merges under one lock into the existing file: the newest completion wins for
  the same repository and claim, so a delayed older writer cannot resurrect a pass after a
  newer failure, while other claims, legacy rows and the 20-record/64-KiB bounds survive.
  A run with nothing selected (an empty crew, or only unknown keys) leaves the previous file
  byte-for-byte; a selected worktree whose directory vanished is reported as `skipped`, not as
  an unmatched key. A failed attempt that cannot name a trustworthy commit (a dirty tree, a
  moved revision, or no verify command at all) still invalidates the earlier pass for that
  claim: it writes a failed row with no commit, or a bounded invalidation marker when no
  command record can be represented.
- **`ship`** runs the pipeline in a deliberate order: refuse, verify, diff, push, pull
  request, ticket. The stages that could lose work or leave debris on the remote run
  last, so a failed verification means nothing reached the remote at all. It refuses
  before pushing when the worktree has uncommitted changes, its status cannot be read, or
  the branch has no commits beyond its base. `ship` needs `gh` and a GitHub remote for the
  pull request; the ticket
  update goes back to the provider the claim came from, so a local ticket is advanced
  locally instead of being looked for on GitHub. Declared commands run in their declared
  directories, and a failure names both the command and the directory (for example
  `node check.cjs in api`), in the text error and in each JSON `verification` record.
  Whether the active checks run is one decision, highest precedence first:
  `--skip-verify` (never run), then `--probe`, then `features.probeCommands: true`, then
  off. When
  `features.requireCurrentVerification` is enabled, `ship` also refuses before the push
  unless a `crew verify --record` row is current for this claim, this commit and the current
  check plan. That policy is resolved independently of the probe decision:
  `--skip-verify` does not waive it, `--probe` does not satisfy it, and a stale, failed or
  legacy row does not satisfy it. The refusal happens before the transport is called, so
  nothing reaches the remote.
- **`release`** removes the worktree, and refuses to remove one holding uncommitted
  changes or unpushed commits unless `--force` is passed — and says which of the two it
  found. It also refuses a worktree whose status could not be read unless `--force` is
  passed, because an unreadable tree is not a clean one; `--force` discards it too.

`anvil status` shows every claim: branch, worktree, uncommitted changes and unpushed
commits, reported separately because they need different handling. `anvil status
--orphans` also lists worktrees git knows about that no claim references.

A failed worktree status probe is not an empty worktree: `anvil status --json` and
`anvil crew status --json` report `uncommitted: null` with `statusProbe: "unavailable"`,
and the text output says `unknown` instead of `0`. A successful empty probe stays a
numeric `0` with `statusProbe: "ok"`. In portfolio mode each row also carries an additive,
bounded `ticketRef: { provider, id, key }` copied from the claim registry, or `ticketRef:
null` with a `ticketRefReason`; a GitHub row also carries `repository` (`owner/repo`, or
`null` for a bare-number GitHub reference). The ticket URL is never copied. The field is
absent outside portfolio mode. A missing `.anvil/claims.json` is a successful empty
registry; a corrupt, unreadable or unsafe registry is a command failure, so a damaged
registry is never shown as "no claims". The supported `schemaVersion` (1) and every claim's
required fields are checked (a legacy `agent.sessionId` string is still accepted). `.anvil`
must be a real directory at `<repo>/.anvil`; `claims.json` is opened without following links
or blocking on a non-regular file, its descriptor must still name the regular file that was just
inspected, and both the directory and the registry path are checked again after the read. That refuses a link, a non-regular
file, a file swapped around its open, or a directory or file swapped before or after the read. Node offers
no handle-relative open, so a swap-and-restore entirely between checks is not detectable, and
whoever can do that can already write the registry directly.

## Reviewing setup plans: `anvil setup`

`anvil setup plan` emits a deterministic, content-addressed proposal from owner-declared
install commands (`project.commands` entries with `kind: "install"`, and
`project.tools[].install`). It never invents commands or decides that installation is
needed. Each action keeps the exact command, working directory, declaration source and
version requirement. Permissions, file effects and immutable resource pins stay explicitly
unknown, rather than being inferred from arbitrary command text.

The original owner-declared proposal is unchanged:

```bash
anvil setup plan
anvil setup plan --json
anvil setup validate --plan ../setup-plan.json --json
```

The same command can plan one bounded, create-only skill installation:

```bash
anvil setup plan --adapter local-skill --source docs/skills/release-notes.md --name release-notes
anvil setup plan --adapter local-skill --source docs/skills/release-notes.md --name release-notes --json
anvil setup validate --plan ../execution-plan.json --json
```

The source must be a repository-relative regular UTF-8 file of at most 128 KiB. Its
frontmatter name must equal `--name` (at most 255 characters), and the destination
`.agents/skills/<name>/SKILL.md` must not exist. The plan shows the exact source content,
destination, operations, effects and verification scope; the human preview escapes terminal
control characters so the file cannot drive your terminal. It refuses absolute paths,
traversal, `.git` paths, symbolic links, junctions, non-regular files and existing
destinations. It never downloads, runs a script or overwrites anything.

Save the JSON envelope's **data object**, outside the worktree or in an ignored file. The
validator compares its digest, physical repository root, clean HEAD and inputs with a freshly
generated plan. It refuses stale or tampered plans, changed source bytes, a destination that
appeared since planning, and dirty or unknown repository state. Validation is not approval:
the plan itself always reports `approval: "not-granted"`.

A saved owner-command plan goes stale when the repository moves, or when an input that
shapes one of its actions changes: an `install` command (its text, directory or position), a
tool that has an `install` (its id, install text, version range or `required`), or the
default working directory. A declaration that adds no action leaves an otherwise identical
plan current: a `test`, `lint` or other non-install command, a tool without an `install`, a
tool's `bin` or `reason`, and everything in `project.env`, `project.services`,
`project.references`, `project.credentials`, `project.access` and `project.hardware`. A
future anvil that adds a declaration array therefore does not invalidate saved plans. When a
check does report `stale`, the reason says so: re-run `anvil setup plan`, review the fresh
proposal and validate that one.

A `local-skill` execution plan does not read those declarations at all. It goes stale when
the repository moves, when its source file's bytes change or disappear, or when its
destination appears; re-run the same `anvil setup plan --adapter local-skill ...` command.

### Installing a skill pinned to a commit

A second adapter installs one `SKILL.md` from another GitHub repository. The remote bytes are
fetched by an explicit command, so planning, validation, approval and application stay
offline:

```bash
anvil setup fetch --adapter pinned-skill --repo owner/name --ref main --path skills/x/SKILL.md --name x
anvil setup fetch --adapter pinned-skill --repo owner/name --commit <40-hex> --path skills/x/SKILL.md --name x --json
anvil setup plan --adapter pinned-skill --repo owner/name --commit <40-hex> --path skills/x/SKILL.md --name x --json
```

`fetch` resolves `--ref` to a full commit, downloads that one file at that commit, and freezes
it in the protected cache. `--commit` skips resolution; passing both is allowed only when they
agree. Planning takes only a commit, never a ref, and reads the cache instead of the network.
`--host` defaults to `github.com` and is the only supported host in v1. `fetch` requires `gh`,
resolved to an absolute path outside this repository; a repository-local `gh` is refused.

The cache keeps content and origin apart: bytes are stored under their SHA-256, and an
immutable origin record names the host, repository, commit, path, hash, size, fetch time and
requested ref. Records are written without replacement. A commit cannot change its content, so
a refetch that produces different bytes is a conflict rather than an update, and refetching
identical bytes is a no-op. A corrupt cache record is refused instead of becoming a plan.

A pinned plan goes stale when the repository moves, when the destination appears, or when the
frozen bytes no longer match their origin record. It cannot exist without a fetch, and it never
downloads anything itself. A commit pins bytes; it does not establish authorship, review,
licensing, safety or intent, and the plan says so.

A staged `anvil init` bundle follows the same rule as an owner-command plan: only the
declarations that can change a generated file, currently `project.commands`, feed its input
hash. A config with no declared commands hashes exactly like no config, so adding the first
reference or removing the last credential keeps a staged bundle current.

**One-time staleness when upgrading to this version.** Plans and bundles saved by an earlier
anvil hashed the whole effective `project` config. That hash cannot match the narrower one,
so every owner-command plan saved before the upgrade validates as `stale` once, and so does
every `anvil init` bundle that was staged while anything was declared; a bundle staged with
no declarations keeps its hash. Nothing is applied in either case. Re-run `anvil setup plan`
or `anvil init`, review the result, and continue from the fresh plan or bundle. `local-skill`
execution plans are unaffected.

### Approving one plan

Approval is a separate, single-use grant, stored outside the repository:

```bash
anvil setup approve --plan ../execution-plan.json
anvil setup approval --grant <id>
anvil setup revoke --grant <id>
```

`approve` rebuilds the plan through its registered adapter, requires it to be current, shows
it, and then asks you to **type the plan digest on an interactive terminal**. A digest passed
as a flag is not consent, so there is no `--yes`, and piped input is refused because it is not
a review. The plan is revalidated after you confirm — a repository that moved while you were
reading is caught — and again before the grant is read back. A grant authorizes one application
attempt, for that plan, that repository, that source hash and that adapter behaviour, and
expires after ten minutes. Grants live under `~/.anvil/approvals/setup/v1/`;
`ANVIL_APPROVAL_HOME` overrides the location. The store must be a real, private directory
owned by you, not writable by group or other (on Windows, owned by you with no other principal
in its access control list), reached without passing through a link, and outside the
repository, or it is refused. `approval` prints `active`, `expired`, `revoked`, `consumed`,
`stale`, `invalid` or `unknown`, and exits non-zero for anything but `active`. `revoke` is
terminal, and a revoked grant stays inspectable even after its repository is gone.

`local-skill/v1` keeps the shipped v1 grant, byte-identical. `pinned-skill/v1` writes a v2
grant, which duplicates the adapter's `bindings` — the origin block, the frozen content hash
and size, and the destination — and binds them with a `bindingsDigest` instead of naming a
local source path. Both shapes name the plan digest, adapter fingerprint, repository, clean
HEAD, operations digest and expiry, and both are graded field by field against a rebuilt plan.

### Applying an approved plan

An active grant authorizes one application of the exact plan it names:

```bash
anvil setup apply --plan ../execution-plan.json --grant <id>
anvil setup apply --plan ../execution-plan.json --grant <id> --json
```

`apply` rebuilds the plan, requires it to be current, holds a repository-scoped lock while it
re-reads the repository state, and reserves the grant's single attempt before writing
anything. It creates `.agents/skills/<name>/` only when absent and publishes `SKILL.md`
through a temporary file without replacing an existing destination. It then reads the
installed bytes back and checks the path, the regular-file status, the exact hash and length,
and the skill metadata. Only a verified install is reported as `applied`.

A journal beside the grant records the outcome as `started`, `succeeded`, `failed` or
`partial`, along with the operations and the verification. It lives outside the repository,
so the repository cannot edit its own record. A v2 journal records the attempt's `subject`
(the installed skill name and destination) instead of the v1 `skill` block, and persists each
operation as `attempting` before its syscall: an exception after that point is `partial`, and
`failed` means no mutation happened. `local-skill/v1` keeps its v1 journal and shipped
classification. A `started` journal is re-read under the
repository lock: a live run is waited for, and only an attempt that is still `started` once
the lock is held is reported as `interrupted`. A consumed grant whose journal has not been
published yet gets the same wait and re-read, including a fresh read of the grant and store,
before it is called interrupted. A failed or partial application is not
retried and nothing is rolled back or deleted: inspect the destination and request a fresh
approval for another attempt. Repeating `apply` for a recorded success re-verifies the
installed bytes and reports `applied` with `executed: false`, writing nothing. The saved plan
must be the exact plan the grant names and the checkout must be the same physical repository;
a different plan or repository is refused rather than shown the earlier success.

`apply` succeeds only with `applied`; every other status exits non-zero with the record on
an `ok: false` envelope. Success means the reviewed bytes are present with valid metadata;
it does not mean an agent loaded or followed the skill, and it is not an operating-system
sandbox.

Owner-declared install commands remain proposal-only: there is no execute command, and none
of these commands run an install, version probe, repository script or service connection.
Git metadata is read with fsmonitor and optional index writes disabled. Existing
configuration and unrelated skill content are untouched, and environment values are never
expanded into command text. Literal secrets must not be embedded in declarations, since those
commands are displayed verbatim.

See [the setup plan contracts](SETUP_PLANS.md) for both payloads, the approval grant, the
application journal, statuses and exit codes.

## Checking readiness: `anvil ready`

`anvil ready` answers the question an engineer asks on their first day in a repository they
did not write: what does this project need from this machine, and is any of it missing? It
reports three states and never guesses between them.

- **Commands** — how to build, test and run, from the detected profile and from any
  commands the owner declared in `anvil.config.json`. Each command keeps its real source:
  `documented` and `detected` are `verified`, while `inferred` (a convention anvil guessed)
  and `declared` (the owner's word) are `unknown`, because declaring or inferring a command
  is not observing it. Declared commands also reach the files `anvil init` writes, so the
  same capability an `anvil ready` report describes is the one the agent is given.
- **Environment** — the tools the project's own effective commands need, plus any the owner
  declared. A missing required tool is `blocked`; a tool that is found but fails to run is
  `unavailable`, which is also a blocker and not a pass. When the owner declared a version
  range, the reported version is compared with it: outside the range is `incompatible` and
  blocks, while a version that cannot be read or parsed stays `unknown` rather than being
  called compatible or incompatible. A runner for an inferred command, an alternative
  command, a second declaration of the same kind, or a playbook suggestion is non-blocking
  information. Without `--check` no process is spawned and every tool is `unknown`.
- **Environment variables** — variables the owner declared in `project.env`, checked for
  presence by name only. A missing required variable, or one set to an empty value, is
  `blocked`; an optional one is reported without blocking. `anvil ready` never reads a value
  into its report and never proposes an `export` line, so a secret cannot leak into the
  output. Without `--check` no variable is consulted and every one is `unknown`.
- **Services** — local services the owner declared in `project.services`, checked with a
  bounded TCP connect. A required service that nothing is accepting connections on is
  `blocked`; an optional one is reported without blocking; a connect that times out or throws
  is `unknown`, never a blocker. `reachable` means a socket opened — not that the service is
  healthy, ready to serve requests, or authorized for the credentials at hand. Only loopback
  hosts are accepted, so a committed config cannot turn the report into a probe of an
  arbitrary host, and nothing is sent to the service. A hostname is resolved first and the
  connect is pinned to a loopback address — every loopback answer is tried, so a name that
  resolves to both `::1` and `127.0.0.1` reaches whichever family is listening — and a name
  that resolves only elsewhere is `unknown` rather than contacted. Only a refused connection
  is `unreachable`; a timeout or any other socket error stays `unknown`. Without `--check`
  nothing is contacted.
- **References** — documents the owner approved as project context in `project.references`,
  each with a path and a scope (`standards`, `architecture`, `requirements`, `security` or
  `other`). Anvil checks only that the path exists: a missing required document is `blocked`
  and proposes a `restore:` action, while an optional one is reported without blocking. The
  file is never opened, so approving a pointer cannot copy its contents into a report, and a
  path that could leave the repository — or a URL — is rejected at config load. A link whose
  target leaves the repository, a link whose target cannot be followed, or a path whose
  containment cannot be established is `unknown` rather than `missing` or a pass: containment
  is decided before existence, so an absent file behind an external link is not a false
  `restore`. The check is repository-local, so it runs whether or not `--check` is given.
- **Credentials** — credentials the owner declared in `project.credentials`, each naming the
  environment variables that carry it in `env` (any one present is enough). A required
  credential whose evidence is missing or empty is `blocked` and proposes a `request:`
  action; present evidence is `declared`, never `verified`, because presence is not
  authorization and anvil cannot tell a valid credential from an exported placeholder. A
  credential with no `env` is documentation only and can never block. `grantedBy` is text a
  person reads, never an account anvil contacts. A required credential or access need that
  is `declared` still proposes its `request:` action, so the route to a grant stays visible,
  and it keeps the report at best `unknown`: a report that depends on one is never
  `verified`. Without `--check` every credential is `unknown`. These sections are additive
  fields of the `--json` report, which stays at `schemaVersion: 1`.
- **Access** — restricted access the owner declared in `project.access`, with a `kind`
  (`vpn`, `sso`, `registry`, `network`, `other`) and an optional `target` label. It is
  checked exactly like a credential: by the presence of its `env` names, never by resolving
  or contacting `target`, so nothing touches the network. A required one with missing
  evidence is `blocked` and proposes a `request:` action; a present one is `declared`, never
  verified.
- **Hardware** — hardware the owner declared in `project.hardware`, compared against a
  snapshot of _this process_ rather than the physical host: `platform`, `arch`, `minCpus`,
  `minMemoryGiB` (total memory, capped by the container limit — not free memory), declared
  `/dev` device nodes (existence only, POSIX only; Windows is always `unknown`), and a GPU
  requirement that is always `unknown` because anvil never observes GPUs. A mismatch in
  platform, architecture, CPU count, memory or a device makes that entry `unsatisfied`; only
  a required entry (the default) then blocks the report, and an unmet `"required": false`
  entry is reported without blocking. A process architecture that differs from the OS
  machine type (for example 32-bit Node on a 64-bit OS) or a machine type anvil cannot map,
  an unreadable fact, or an absent `--check` is `unknown`. A device check is a best-effort
  existence check: the path is walked with `lstat`, one component at a time, and is never
  opened or read. A symbolic link anywhere on it is `unknown`, so paths that are usually
  links — `/dev/disk/by-id/*`, `/dev/serial/by-id/*`, `/dev/char/*`, `/dev/core`,
  `/dev/log`, and often `/dev/rtc` and `/dev/cdrom` — report `unknown` rather than
  `present`. Any non-link node at the end counts as present, including a directory or a
  regular file. Because each step re-resolves the path, a directory on it could be swapped
  for a link between two `lstat` calls by anyone who can write to it. So every directory on
  the walk, `/dev` included, must be owned by root (uid 0) and be neither group-writable,
  world-writable nor sticky; a directory that is not (such as `/dev/shm` or `/dev/mqueue`),
  or whose owner or mode cannot be read, makes the device `unknown`. Only root can then
  change the directories on the path while it is walked. Nothing is spawned and no network
  is touched. Without `--check` every hardware check is `unknown`.
- **Context** — what the agent reads first. A global instruction file is not repository
  context, so a global-only setup is `unknown`, not `verified`.
- **CI environment** — environment and secret names referenced by the repository's GitHub
  workflow files (`${{ secrets.X }}`, `${{ env.X }}`, and keys under an `env:` mapping),
  grouped by name with `file:line` evidence. A reference is a citation, not a requirement:
  anvil never reads the value, never decides whether a workflow needs the name at this
  moment, and these entries never change the report's status or summary. A name the owner
  also declared in `project.env` is marked `declared`, and that declared entry carries the
  observed status.

`--check` never runs repository-controlled code. A bare tool name that resolves outside the
repository is probed with a bounded, tool-specific command (`go version`, not `go --version`;
`xcodebuild -version`). The probe runs the exact path it checked, so a `PATH` change between
the check and the run cannot redirect it. A Windows `.cmd`/`.bat` shim runs through an
interpreter anvil resolves to an absolute path and pins itself -- never the bare `cmd.exe`
fallback; an interpreter that cannot be resolved, or that lives inside the repository, makes
the probe `unknown` instead of running. A path-shaped tool (`. ./gradlew`), a bare name that
resolves _inside_ the repository (a `node_modules/.bin` shim), or a repository-local symlink
whose target is elsewhere, is only checked for existence and runnability — it is never
executed, so a committed config cannot turn a read-only report into code execution. This
holds even when the repository is reached through a directory alias. A repository whose
commands and tools anvil cannot identify is `unknown`, never `verified`.

Nothing in the report has run. `anvil ready` never runs the project's build or tests, and
never runs a setup action. When something required is missing it proposes an action under
`actions`, each with `requiresApproval: true`; the only install command it prints is one the
owner wrote down in `anvil.config.json`. `--fail-on-blocked` exits 6 when the report is
blocked, for a CI gate.

```bash
anvil ready                 # read-only; every tool is unknown
anvil ready --check         # probe the environment (opt-in; the only mode that spawns)
anvil ready --fail-on-blocked
```

## Command reference

Every command takes `--json` and `--no-color`, and `--help` prints the flags it
accepts. This table is the summary; the help text is the contract.

| Command           | What it does                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anvil doctor`    | Audit AI-readiness and score the repository. `--layer`, `--fail-on <severity>`, `--strict`, `--max-files <n>`.                                                                                                                                                                                                                                                                                    |
| `anvil init`      | Derive AGENTS.md, a verify skill and a review command. `--with-mirrors` also stages thin Claude/Cursor/Copilot instruction mirrors. `--apply` writes them.                                                                                                                                                                                                                                        |
| `anvil plan`      | Rank fixes as derived / official / community. `--tier`, `--limit`, `--offline`, `--refresh`, `--include-satisfied`.                                                                                                                                                                                                                                                                               |
| `anvil profile`   | Detect the stack and emit a ProjectProfile. Reads files, never runs a build. `--max-files <n>`.                                                                                                                                                                                                                                                                                                   |
| `anvil ready`     | Report what an AI needs here and whether it is available: `verified`, `blocked` or `unknown`. `--check` probes the environment, `--fail-on-blocked` gates CI.                                                                                                                                                                                                                                     |
| `anvil setup`     | `plan`, `fetch`, `validate`, `approve`, `approval`, `revoke`, `apply` - inspect-only owner-command proposals, one create-only execution plan from the closed adapter registry (`local-skill`, and `pinned-skill` after an explicit `fetch`), its single-use approval grant, and one journaled application.                                                                                        |
| `anvil brief`     | Emit verified facts for an LLM step, with the `gaps`, evidence-use rules and open context questions kept explicit. `--for agents\|commands\|skills\|all`.                                                                                                                                                                                                                                         |
| `anvil issue`     | `show`, `list`, `create`, `comment`, `set-state`, `pull`, `refresh`, `sync`. `--provider local\|github\|jira`.                                                                                                                                                                                                                                                                                    |
| `anvil claim`     | Branch, worktree and context bundle for one ticket. `--provider local\|github\|jira`.                                                                                                                                                                                                                                                                                                             |
| `anvil crew`      | `up`, `status`, `verify` — several tickets at once. `up` takes `--provider local\|github\|jira`.                                                                                                                                                                                                                                                                                                  |
| `anvil status`    | Every claim, and what would be lost if it were released.                                                                                                                                                                                                                                                                                                                                          |
| `anvil ship`      | Verify, push, open the pull request, update the ticket.                                                                                                                                                                                                                                                                                                                                           |
| `anvil release`   | Tear down a claim's worktree, and optionally its branch.                                                                                                                                                                                                                                                                                                                                          |
| `anvil auth`      | Check ticket-provider access and print the command that fixes it.                                                                                                                                                                                                                                                                                                                                 |
| `anvil config`    | `show`, `path`, `init` — inspect or scaffold configuration.                                                                                                                                                                                                                                                                                                                                       |
| `anvil playbook`  | `list`, `show`, `check`, `add`, `discover` — the guidance registry.                                                                                                                                                                                                                                                                                                                               |
| `anvil mcp`       | Serve `doctor`, `plan` and `crew status` to MCP clients over stdio. Read-only.                                                                                                                                                                                                                                                                                                                    |
| `anvil dashboard` | Loopback-only overview of a task brief, readiness, context and work. `--repo <dir>`, `--single`, `--port <n>`. Add `--office` for the three-slot portfolio board with `--office-slot <slot>=<root>` and `--theme <id>`; a bare `anvil dashboard` opens the Office when `office.json` sets `"defaultView": "office"`. `--dispatch` (interactive terminal only) opts in to the dispatch order flow. |
| `anvil dispatch`  | `resolve <order-id>` - record the operator resolution for an uncertain Office dispatch order and release its claim block. `--note <text>`, `--accept-uncertainty`.                                                                                                                                                                                                                                |
| `anvil version`   | The anvil version and the JSON schema version.                                                                                                                                                                                                                                                                                                                                                    |

### The local dashboard

`anvil dashboard` starts a small read-only server for the current repository. Open the
one-time URL it prints; the session token is then held in an HttpOnly cookie. The server
binds to `127.0.0.1`, never to a network interface, and is stopped with Ctrl+C.

The page has four views. **Task brief** is the entry point: paste a ticket or task
description, or choose one of the repository suggestions from `anvil plan`. Either way it
shows the likely files to start from, the verification commands with the source and working
directory that established them, the required needs `anvil ready` reports as blocked, and
what the page cannot know.

**How to check** is deliberately local: the fast loop an agent can run now, from `anvil ready` or
owner-declared configuration (`testFast`, `test`, `lint`, `typecheck`, `build`). Each row names the
command, its source and `file:line` evidence, and the working directory that established it. None
has been run by the page, and none carries a pass claim.

**Workflow sources to review** lists `file:line` citations for `run:` and `script:` keys in the
repository's workflows. These are read-only pointers, not commands to copy: the profile does not
decide which step executes, in which directory, or whether it passed. Open the cited lines when
you need to inspect the merge gates, including release, deploy and emulator steps. The list is not
exhaustive, and its presence is never a pass.

Device and accessibility validation remains outside the page. TalkBack, focus order, insets and
200% font scaling need a device and manual checking; the brief says this explicitly.

To inspect the merge gates yourself, open the cited workflow files — a short list, a source label or
an evidence line is not a pass. The same brief includes a **task map**: a 2D subgraph of the
matched files, the modules containing them, their declared one-hop dependencies and the
verify commands. It opens filtered to the task, supports a text filter and a list view, and
shows the CLI value behind a node when it is selected. An unanalysed dependency is drawn as
a dashed _unknown_ node, not as "no dependency". No edge is inferred from import statements,
and the map adds no fact that the brief could not cite.

When `anvil ready` reports a blocked capability, the brief also offers a **copyable blocker
handoff**. It lists only measured blockers with their status and reason, carries a contact
only when `anvil ready` explicitly declared one, says the owner is unknown rather than guessing
one, and cites a CODEOWNERS path as review routing to open when the profile declares one. A
failed or unprobed readiness source produces an explicit "not available yet" handoff, not a
clean one. The commands are printed, never run.

**Repository** covers readiness findings, blockers and ranked next steps; **Context** covers
verified brief gaps and a read-only view of the staged diff; **Work** covers claims, worktrees,
uncommitted and unpushed changes, and agent liveness. Each value names the CLI command behind
it, and every refresh re-reads those commands in offline mode. A failed command appears as an
error beside the other views; it never renders as an empty result. A worktree status that
could not be read is shown as unknown, never as zero, and a corrupt claim registry is an error
rather than "no claims".

When the pasted text states an approval gate — "the audit and proposal are approved before
implementation" — the brief quotes that sentence and separates _start now_ from _wait for
approval_. It never infers a gate from repository files (an issue body or PR template can say
one). If the ticket states no gate, the brief says so instead of guessing, and a repository
suggestion says that it carries no gate or owner at all. An explicit waiver such as "no
approval required" is quoted as _approval is not required_, never applied as a gate; wording
that merely mentions approval is quoted as _mentioned but not stated as a requirement_.

The brief is honest about what it could not measure: a failed `anvil ready` is shown as
_blockers unknown_, not as a clean report, and an unprobed environment is shown as _not
checked_ rather than _nothing missing_. An exact path in the task outranks a file that only
shares its ending, and both are labelled for what they are. Paths follow the order the ticket
names them.

Pasted task text stays on the loopback page: it is limited to 4,000 characters, sent to the
local server only, and not stored. The suggestions are engineering improvements derived from
this repository's own findings, not a team's priorities. Building a brief does not create a
tracker ticket, claim a worktree, or modify a file, and it never starts a CLI process: it
reads the snapshot the page loads when it opens, so the first brief works without a reload. The
request carries the server-issued generation of that snapshot; if another tab refreshes the
shared cache first, the older tab is
told to refresh rather than shown a brief built from a snapshot it is not displaying.

Verification has no green-by-absence state. A page load or a brief never runs a verify command or
a write action; a refresh re-reads the CLI's existing read-only JSON contracts (`doctor`, `ready`, `plan`,
`profile`, `brief`, `crew status`) and re-samples `HEAD`. With `anvil crew verify --record`, the CLI
writes a bounded evidence file; the dashboard displays those records as historical facts, each
compared with the commit sampled for this snapshot. An explicit refresh samples `HEAD` again; if
`HEAD` cannot be established, the record remains visible but cannot be current. A `current`
verdict means the record names that commit, its tree was clean, every exit was observed and it
carries a well-formed check-plan digest: the dashboard validates that digest's shape but does not
compare it with the current plan, so this is not independent proof of the record's origin or that
the plan is unchanged, and the dashboard has not executed the checks. It never presents them as a substitute for running `anvil crew verify`. The page is read-only by
default: it does not stage, apply, set up or update a tracker. The Work view does offer three
**optional, confirm-gated** actions — Claim, Verify crew and Ship. Each posts only an action
name (and one bounded ticket reference for Claim); the server maps it to the exact CLI argv
and runs the same CLI command, so provider resolution, ship verification and approval checks
are unchanged. A refusal is shown as an error beside the snapshot, never as a green result.
See [ADR-0025](adr/0025-local-dashboard.md) for the read-only boundary and threat model, and
[ADR-0026](adr/0026-dashboard-gated-actions.md) for this exception and its limits.

### The Office portfolio

`anvil dashboard --office` starts a second, isolated loopback listener that opens on the
Presidency board: the next actions across up to three explicitly named checkouts, in the fixed
order `anvil`, `CountryTracker` and `cannon-clash`. It does not scan siblings, enumerate
GitHub, clone a repository or query the directory you launched it from. A missing checkout is
shown as unavailable and does not stop the board from starting.

The Office is opt-in, per-machine and maintainer-oriented: the three slot names and their
GitHub identities are currently fixed to the maintainer's repositories (only the roots are
configurable), and the roots come from your flags or your user-global `office.json`. It is a
local view over the checkouts you name, not a hosted or shared team dashboard.

Configure each slot with a repeatable flag:

```bash
anvil dashboard --office \
  --office-slot anvil=/repos/anvil \
  --office-slot CountryTracker="/repos/Country Tracker" \
  --office-slot cannon-clash=/repos/cannon-clash
```

Roots must be absolute; `~` and relative paths are refused as usage errors. The value is one
argv token, split at the first `=` so a root may contain `=`. You can also put the roots and
Youth academy marks in the user-global
`${ANVIL_CONFIG_HOME:-~/.anvil}/office.json`, outside every checkout:

```json
{
  "version": 1,
  "slots": {
    "anvil": "/repos/anvil",
    "CountryTracker": "/repos/CountryTracker"
  },
  "youthAcademy": ["CountryTracker"],
  "theme": "harbour",
  "defaultView": "office"
}
```

A per-slot flag overrides that slot's file entry; the other file slots and all Youth marks
survive. The file is read once at startup. A missing file is a normal flags-only launch; an
unsafe, unreadable or invalid document is rejected with a visible notice and empty settings,
not a fatal command error. `--office` cannot be combined with `--repo` or `--single`, and
`--office-slot`/`--theme` are accepted whenever Office mode is active, from `--office` or from
the `defaultView` preference.

#### Your default view

`"defaultView": "office"` makes a bare `anvil dashboard` open the Office instead of the
single-repo page. The value must be exactly `"office"` or `"single"`; leaving it out means
`"single"`. The view is resolved before launch-directory repository discovery, so a
preference-selected Office still does not query the directory you launched it from.

| `--office` | `--repo` | `--single` | `defaultView`                        | opens       |
| ---------- | -------- | ---------- | ------------------------------------ | ----------- |
| -          | -        | -          | absent, `"single"`, or file rejected | classic     |
| -          | -        | -          | `"office"`                           | Office      |
| yes        | -        | -          | any                                  | Office      |
| -          | yes      | -          | `"office"`                           | classic     |
| -          | -        | yes        | `"office"`                           | classic     |
| yes        | yes      | -          | any                                  | usage error |
| yes        | -        | yes        | any                                  | usage error |

`--repo` and `--single` always open the single-repo page, so the
`anvil dashboard --repo <root>` hand-off keeps working and produces no extra output. A
rejected `office.json` never selects the Office: a bare `anvil dashboard` opens the classic
page and prints a notice naming the rejection plus the two escapes, fixing the file or
passing `--office`. That notice is text-only; the single-repo `--json` envelope is unchanged.
An older anvil version that does not know `defaultView` rejects the whole document, slots
included, with a visible notice on `--office` launches.

The theme is selected by `--theme <id>`, otherwise by the file's `theme` value. It is one
local PNG skin under `${ANVIL_CONFIG_HOME:-~/.anvil}/themes/<id>/{theme.json,office.png}`.
Themes change art and room labels only. A missing, malformed or hostile theme falls back to
the bundled default with a visible notice, keeping every valid slot and Youth mark. There is
no theme directory scan, repo-local theme setting or request-driven file read.

The board draws one open-plan, twelve-column floor: the Dressing room is the west band,
Presidency is central/rear, Medical is the east band and the Youth academy is the front
strip. A colour-keyed legend sits directly above the floor and wraps from four to two to one
columns; theme labels appear there only after the atlas has decoded. Crowded Dressing-room
claims extend the floor with complete rows, and the non-Dressing cells of each added row are
a neutral CSS walkway, so the plane stays rectangular without pretending those cells belong
to another room. The floor scales at 1.5x (96px tiles and sprite frames) and scrolls inside
its own viewport when it is taller or wider than the window; the page itself does not scroll
sideways for up to eight claims at 1280px.

A skip link jumps straight to the floor (it is always visible below 64rem and appears only
when focused from 64rem), and the question and claim forms sit behind native `<details>`
toggles. The page closes both once at load at every width; they are open in the HTML, so
every control stays visible without JavaScript, and a form you open stays open. The page also follows the system's `prefers-color-scheme` (light
or dark) and Windows high-contrast mode, while the decorative floor keeps its bundled atlas.

The listener binds to `127.0.0.1` and prints one tokenized URL; the token then stays in an
HttpOnly cookie. `--port <n>` works as it does for the single-repo dashboard (`0`, the
default, asks the OS for a free port). A bind failure such as `EADDRINUSE` exits 1 with the
structured `DASHBOARD_BIND_FAILED` error and no listener; source, config and theme problems
remain visible notices instead. The board is a snapshot, not live state: use the
page's refresh to revalidate the pinned roots and re-read the three read-only sources
(`doctor`, `plan --offline` and `crew status`). A source failure stays beside the others.
Stop it with Ctrl+C. It never opens a browser for you.

#### Ask the office

The page also has a semantic **Ask the office** panel above the decorative scene. It answers a
closed list of four questions from the snapshot already on screen: which slots have an
incomplete doctor audit, which slot plans are partial, which registered claims are marked
orphaned, and which claims have unknown recorded-PID liveness. Choose one question and either
all slots or one fixed slot, then select **Ask**. **Clear** removes the answer.

Asking is local to the page. It does not refresh the snapshot, run a CLI command, start a
process or call a model. The snapshot time is named once per result; each slot's section names
the captured source command and the validated root, or says that no validated root is
available. It keeps the fixed slot and source order. Missing, failed or
malformed source data is shown as unknown, never as an empty list or a zero; a partial claim
list reports the readable findings and marks the unreadable remainder unknown. A complete
"none" answer is offered only when every relevant source of every scoped slot is complete.
Asking or clearing never changes the snapshot.

Answers are English only and are text, not colour. The panel also notes that Anvil's launcher
target is OpenCode v2.3.0. The Office page does not detect or launch OpenCode by itself:
only a dispatch enabled with `--dispatch` may launch one, and only after a typed approval in
the
terminal that started the listener.

#### Hand off to OpenCode

The next semantic panel is a manual, copy-only hand-off. Choose one of the three fixed slots
and one of its existing registered claims from the cached `crew status` rows, then select
**Preview**. The preview names the repository (slot and `owner/repo`), the validated repository
root, the issue reference, the claim key, the branch, the worktree, the snapshot time and the
recorded liveness, and shows the full prompt as readonly text. **Copy prompt** becomes enabled
only after that preview. **Cancel** clears the preview locally and does nothing else.

The hand-off is disabled, with a plain-text reason, when the slot is not validated, the cached
`crew status` source did not run, failed or is malformed, the slot has no registered claims,
the selected row is missing, not present or unreadable, worktree membership is unavailable,
or the claim has no readable issue reference that the slot can own. A GitHub reference is
accepted only when its numeric id and `gh-<id>` key agree and its repository matches the
slot's configured `owner/repo` (case-insensitive). The snapshot carries only that parsed
`owner/repo`, never the issue URL, its credentials, query or fragment. A GitHub claim with no
URL is a bare-number reference that the CLI resolved against the slot's own remote, so its
repository is `null` and the page trusts it as that slot's issue. A GitHub URL that does not
name a GitHub repository disables the hand-off instead. A local reference is accepted from
that slot's own registry. Any other provider, such as Jira, is unsupported. Ownership is
never inferred from the claim key. Liveness and the snapshot time are shown as facts and do
not by themselves disable the hand-off, but nothing is revalidated or refreshed.

Eligibility refusals are written to the panel reason and announced through the panel's polite
status region, and both **Preview** and **Copy prompt** are described by that reason. A
successful preview announces that the preview is ready and prompts you to choose **Copy
prompt**; it never claims anything was copied.

The prompt is plain text with ids and paths only. It tells OpenCode to read `.anvil/ticket.md`
for the task, acceptance criteria and verify commands, and to read the repository `AGENTS.md`
if there is one. It never includes the issue title or body, never writes
`.anvil/agent-prompt.md`, and never contains the CLI launcher string. A separate list shows the
manual "open OpenCode here" forms for a POSIX shell, PowerShell and cmd.exe, all built with the
same quoting rules as the validated-root command. The cmd.exe form is omitted with a
navigation notice when the path cannot be quoted safely. These lines are never copied with the
prompt, and the browser runs none of them. Dispatch is a separate, session-only opt-in:
`anvil dashboard --office --dispatch` in an interactive terminal lets the listener accept
dispatch requests, and an order needs a typed approval in that terminal. The browser and
terminal approval flow stays available even when a launch is not. After approval the
terminal launches the fixed OpenCode agent in the claim worktree only where OS containment
is available: on Linux with bubblewrap and the model-host proxy. macOS and Windows refuse
with the reason, and the order ends `REFUSED` with no launch receipt. The pinned OpenCode
2.3.0 permission-event contract has not been verified in this repository, so a production
launch on an otherwise eligible Linux host is also refused with
`permission-event-contract-unverified`; no flag, configuration file or browser value can
bypass that gate. The page can create an order but can never approve or launch one.

**Copy prompt** calls the browser clipboard from that click only. On success the page says
exactly "Copied to clipboard." If the clipboard API is missing or refuses, the page selects
and focuses the visible prompt and says it was not copied automatically, so you can copy it
manually. Anvil cannot tell whether the prompt was pasted or used, and your clipboard history
is outside Anvil. Preview, copy and cancel make no request, do not refresh the snapshot, write
no Anvil log or audit receipt and start no child process. A successful refresh clears any
preview because it belongs to one snapshot generation; a failed refresh keeps the last good
snapshot and its preview.

The manual visual check for this panel is a 320 CSS-pixel viewport and 200% zoom/text scaling:
the pickers, preview lines, prompt and manual shell lines must wrap without page-level
horizontal scrolling, with only the existing floor viewport scrolling locally, and the
selected-prompt fallback must stay visible and keyboard reachable.

#### Dispatch a claim

Only when the Office was started with `anvil dashboard --office --dispatch` (which needs an
interactive terminal), a **Dispatch a claim** panel appears after the hand-off. It offers the
claims the snapshot could validate, each as a slot, claim key, branch and ticket, and lists
the claims it could not offer with a reason. Choose one, write an instruction, then select
**Preview**: the page shows the exact repository root, issue, claim, branch and instruction
the server resolved, and nothing is created. **Confirm preview** issues a single-order token
(the page never displays it), and **Create order** stores one `PENDING` order. The order must
then be approved by typing its id in the terminal that started the Office, which owns the
launch; the page has no control that can approve or launch it. A refresh while the approval
is on screen cancels that order, because the review no longer describes the current
snapshot. Editing the selection or instruction, refreshing the snapshot, or cancelling
discards the preview and both tokens. The page sends only the opaque selection id and the
instruction; the repository, branch and issue are resolved and revalidated server-side.

A claim is offered only while its slot is validated, its registered claim is active, its
worktree membership is verified, and its ticket belongs to the slot's repository. An
unresolved dispatch order already holding the claim is checked when the order is submitted,
not when the page is built. The server revalidates that complete target under
the global and per-claim dispatch locks when it creates the order, and again at launch: a
changed registry entry, branch, ticket URL repository, origin or worktree instance refuses it
with the specific reason instead of retargeting. The final synchronous proof runs after the
last asynchronous check, so a claim changed during a Git or membership read cannot slip
through on an unchanged directory identity. The terminal review names the exact worktree
and what approval authorizes before you type.

Every review ends in a persisted state when the order store stays readable. A wrong or empty
answer, end of input, a refresh, or a shutdown cancels the order (`CANCELLED`); the persisted
pending deadline expires it (`EXPIRED`); and an approval that cannot be launched is refused
(`REFUSED`). A failed or partial write is not a completed transition: if the order afterwards
is unreadable, absent, or still pending, the failure is reported and the order is never
printed as cancelled, expired or refused. Cleanup is reported the same way: a cancellation or
expiry that cannot be persisted, or an approved order that cannot be settled, is named with
its order id instead of being silently dropped. Shutdown cancels queued reviews as well as
the one on screen. A host that cannot launch still shows a usable Office, but the order is refused with
the specific reason: `permission-event-contract-unverified` (OS containment may be fine; the
supervised permission-wait contract is not verified), `bubblewrap-unavailable`,
`user-namespaces-unavailable`, `model-proxy-unavailable`, `sandbox-exec-unavailable`,
`sandbox-profile-not-implemented` (a successful macOS probe is not an implemented profile),
`platform-windows-unsupported` or `platform-unsupported`. No prompt artifact, receipt or
child exists after such a refusal.

A supervised run that is waiting for a permission request is reported as `TIMED-OUT` with
detail `permission-wait`, distinct from an ordinary runtime expiration (`runtime-cap`); an
output-cap stop is `CANCELLED-RUNNING` with detail `output-cap`, and a shutdown after the
spawn is `CANCELLED-RUNNING` with `cancelled-after-teardown`. Permission state is classified
only from structured agent events, never from stderr text or silence; an absent or
unrecognized reply is not a grant, so the request stays pending. Frames are bounded in
UTF-8 bytes before parsing, so chunk boundaries cannot change the classification, and the
output observer is bounded by the same cap as retained output. A known permission denial is
reported beside the exit code in the terminal and the durable receipt, so a completed
process -- especially a non-zero one -- is never presented as the assigned work having
succeeded. An outcome that cannot be established stays `DISPATCHED-UNCERTAIN`: in particular,
when bounded process-tree termination cannot be proved, the reason for stopping is kept but
the order is not recorded as a resolved cancellation, timeout or permission outcome, and its
receipt header and claim block stay in place. Delivering a termination signal is not that
proof: a cancellation is recorded as resolved only after the direct child has actually
exited and, on POSIX, its process group is proven gone.

On restart the Office reconciles the order store under the same global lock a launch holds:
blocks behind provably finished orders are released, a clean approved order that crashed
before writing its block is refused, overdue pending orders expire, and old terminal records
are pruned. An expiry that cannot be persisted is reported as an error, not skipped.
Blocked and blockless approvals take the same guarded path: block ownership, claim
identity, child evidence, receipt target and instruction identity are checked before
anything is resolved, and a matching pre-spawn `REFUSED` receipt left by a crash is completed
idempotently rather than preserved forever. An approval contradicted by a child record, a
receipt that may describe a spawn, or block ownership is preserved with its hold and listed
for the operator; recovery never silently releases it. An order that may have spawned
(`DISPATCHED-UNCERTAIN` or `UNKNOWN`) is never resolved
automatically. `anvil dispatch reconcile` prints the same recovery (recovered orders are
listed separately from released blocks), and `anvil dispatch resolve <order-id>` is the
operator's explicit step for a possibly spawned order or a preserved approval.

#### Resolving an uncertain order: `anvil dispatch resolve`

An order whose child may have run and whose outcome could not be recorded stays
`DISPATCHED-UNCERTAIN` (or `UNKNOWN`) and keeps its claim blocked across restarts. After
inspecting the claim worktree, run:

```bash
anvil dispatch resolve <order-id> --note "what you saw"   # --accept-uncertainty if needed
```

The command reads the recorded child PID and refuses while that child is alive:
`--accept-uncertainty` cannot override a positive liveness check. When no PID was recorded, or
its liveness cannot be determined, it refuses unless `--accept-uncertainty` records that you
inspected the worktree anyway. An unreadable child record is different: it is refused
unconditionally, with or without `--accept-uncertainty`, because no PID can be established
from it; only damaged-order recovery accepts that condition.

The command validates block ownership first -- a block that contradicts the order preserves
it for inspection regardless of child or receipt evidence -- then appends one create-only
resolution record next to the order's receipt and releases the claim's block; the order keeps
its state and is never rewritten as success, and a second resolution is refused.

A `LAUNCH-APPROVED` order is provably pre-spawn only when no contradictory child record,
receipt or block ownership exists; `resolve` then refuses it (`REFUSED`) and releases its
block through the same recovery a restart uses. When those records contradict the approval,
recovery preserves the order and its hold instead of releasing anything. A preserved
approval with spawn evidence (a child record, or a receipt that may describe the child) can
still be settled explicitly with `dispatch resolve <order-id>` after the same ownership
validation and liveness checks as an uncertain order. An order that is still `PENDING` is not
resolved here: it is cancelled or expired by the Office session that owns its review.

Damaged records have two distinct recovery routes, and the one that applies depends on what
cannot be read:

- An unreadable **order** (`order.json` cannot be trusted) is recovered with
  `anvil dispatch resolve <order-id> --accept-uncertainty`. Its independent `child.json` is
  still read: a recorded child that is alive refuses the recovery unconditionally, while an
  unreadable child record is accepted here because the order itself is already unreadable.
- An unreadable **block** whose order is readable is recovered with
  `anvil dispatch reconcile --discard-block <recovery-token> --accept-uncertainty`, using the
  exact token printed for that block. `dispatch resolve` does not discard a block it cannot
  read, and a readable uncertain or approved order with an unreadable child record is refused
  by `dispatch resolve` even with `--accept-uncertainty`; only the damaged-order route above
  accepts that record.

Both routes record what was observed in the order store. Resolving a readable order
(uncertain or approved) and damaged-order recovery refuse to release a block whose child is
positively alive. Token-based discard is different: it performs no child-liveness probe,
whether the block itself is unreadable or the order it names is missing or unreadable.
Verify that the child is no longer running before discarding, and prefer damaged-order
resolution when the order is the damaged record.

Each validated card shows its canonical root separately, labelled **validated at snapshot
time**, and the official `anvil dashboard --repo <root>` command with the root kept as one
argument. Windows shows both a PowerShell and a cmd.exe form because the operator's shell is
not known; macOS and Linux show a POSIX shell form. A path that cannot be quoted safely for
cmd.exe is shown with a clear notice instead of a command that would run against the wrong
path. The command is text, not a cross-listener link: run it, open the URL that command
prints, and select Work. The Office listener never embeds or forwards the single-repo
listener's token or cookie. See
[ADR-0028](adr/0028-portfolio-presidency.md) and
[ADR-0029](adr/0029-presentation-only-png-themes.md).

`anvil profile` reports how complete the scan was in `diagnostics`: `truncated`, the
`fileLimit` that was in force, any `failedDetectors`, and `unanalysedDeps` — modules whose
internal dependency edges no detector could resolve from a manifest. `anvil doctor` repeats
these reasons under `degraded` and prints `unknown (not analysed)` in the Modules table where
it would otherwise print an empty dependency list. An empty `deps` array means "none found"
only for analysed ecosystems (currently Node workspaces, Go workspaces, Cargo path
dependencies, uv workspace sources, Gradle projects and Maven reactor modules); for every other
module it means "not analysed". `anvil doctor --strict` fails while any of these diagnostics
stand. Raise `--max-files` when a real repository exceeds the default 20,000-file cap.

A repository can have more than one real runner for the same kind — `npm test` and
`npx playwright test`, for example. `anvil profile` and `anvil doctor` label every runner
`primary` or `candidate`, and the doctor's JSON carries the full list under `runners`, so
the suite anvil did not choose is visible instead of silently dropped.

On a polyglot monorepo the flat `Stack` table is hard to read: a Next.js app in `apps/web`
and a FastAPI service in `services/api` become one list with no location. `anvil doctor`
therefore also prints a **Stack by location** section when stacks come from more than one
directory, grouping the same detected stacks by the directory of their evidence. It is a
presentation of `ProjectProfile.stacks` — the array, playbook matching and `--json` output
are unchanged. A stack with no evidence is shown as `unknown`, never dropped.

`anvil mcp` is the same control surface for an MCP client. It speaks newline-delimited
JSON-RPC 2.0 over stdio and exposes three read-only tools: `anvil_doctor`, `anvil_plan`
and `anvil_crew_status`. Each tool call runs the corresponding CLI command with `--json`
and returns the command's payload as the tool result, so a tool result and a terminal
result are built from the same report rather than two implementations of it. stdout
belongs to the protocol; anything diagnostic goes to stderr.

## Configuration

Two layers, repo-local wins:

| Layer  | Path                           | Scope                                  |
| ------ | ------------------------------ | -------------------------------------- |
| global | `~/.anvil/config.json`         | every repository on the machine        |
| repo   | `<repoRoot>/anvil.config.json` | one repository; commit it or ignore it |

```json
{
  "schemaVersion": 1,
  "git": { "defaultBaseBranch": null, "worktreeRoot": null },
  "provider": {
    "default": null,
    "jira": { "site": null, "project": null, "issueType": "Task" }
  },
  "output": { "color": "auto" },
  "features": { "probeCommands": false, "requireCurrentVerification": false },
  "project": { "commands": [], "tools": [], "env": [], "services": [], "references": [] }
}
```

- `git.defaultBaseBranch` — the branch a claim forks from when the ticket does not name
  one. `null` means the repository's default branch.
- `git.worktreeRoot` — where worktrees are created. `null` means
  `<repoParent>/<repoName>-worktrees`.
- `provider.default` — the ticket provider every ticket command uses when no `--provider`
  flag is given. `null` (the default) means "infer it": a `gh-42` reference or a ticket URL
  names its own provider, and `local` is the fallback. Set `"local"`, `"github"` or
  `"jira"` to make one tracker the repository's choice; that value then wins over the
  reference, which is what a repository that only uses one tracker wants. See
  [which provider runs](#which-provider-runs).
- `provider.jira.site` — the Jira Cloud site, for example `https://acme.atlassian.net`. A
  bare host and a pasted URL are both accepted and reduced to the origin; only `http` and
  `https` are. A `browse` URL on this host is recognised as Jira without `--provider jira`.
- `provider.jira.project` — the project key used by `issue list` and `issue create`, for
  example `PROJ`. `claim PROJ-123` does not need it, so it may stay unset for a
  read-and-transition workflow.
- `provider.jira.issueType` — the issue type `issue create` uses. Defaults to `Task`.
- Credentials are deliberately not configuration keys. They are read from `JIRA_EMAIL` and
  `JIRA_API_TOKEN`, so they never end up in a committed file, a claim, an error or a log.
- `output.color` — `auto`, `always` or `never`.
- `features.probeCommands` — run the project's verify commands during `ship`. Off by
  default. The complete precedence is `--skip-verify` (never run), then `--probe`, then
  this setting, then off.
- `features.requireCurrentVerification` — refuse to push unless a current verification
  record exists for the claim, the checked commit and the current check plan. Record one with
  `anvil crew verify --record` in a clean worktree. Stale, failed, legacy and unobserved
  evidence do not satisfy it. It is resolved independently of the probe decision: neither
  `--probe` nor `--skip-verify` satisfies or waives it. Off by default.
- `project.commands` — commands the owner declares for a project anvil cannot detect on
  its own. Each entry is `{ "kind": "build" | "test" | ..., "cmd": "...", "dir": "..." }`;
  `dir` is the repo-relative working directory and defaults to the repository root. A
  declaration is recorded as `unknown` by `anvil ready` — declaring a command is not
  observing it, and is not authorization to run it — and it is carried into the AGENTS.md and
  verify skill `anvil init` generates, so an undetected technology is still usable.
- `project.tools` — tools the project needs in the environment, checked by `anvil ready
  --check`. Each entry is `{ "id": "...", "bin": "...", "reason": "...", "version": "...",
  "required": true, "install": "..." }`. `required` defaults to true. `install`, when
  present, is a command `anvil ready` _proposes_ and never runs. `version` is a small,
  documented subset of semantic-version ranges: exact (`1.2.3`), comparators
  (`>=18 <21`), partial lines (`20`, `20.11`), wildcards (`20.x`), caret/tilde
  (`^20.11`, `~1.2.3`) and alternatives (`^18 || ^20`). A range anvil cannot evaluate is
  rejected when the config loads; a version it cannot read is `unknown`, never a pass. That
  includes a version with an unsupported suffix or more than three components: it is not
  truncated to a shorter version that might pass.
- `project.env` — environment variables the project needs, checked for presence by `anvil
  ready --check`. Each entry is `{ "name": "DATABASE_URL", "reason": "...", "required": true }`.
  `required` defaults to true. A declaration names a variable only; anvil never reads or
  writes its value, and a `value` key is a config error. The name must be one a shell can
  export (`[A-Za-z_][A-Za-z0-9_]*`). On Windows, names are matched case-insensitively, the
  way the OS and a spawned process treat them; elsewhere they match exactly.
- `project.services` — local services the project needs, checked by `anvil ready --check`
  with a bounded TCP connect. Each entry is `{ "id": "...", "host": "...", "port": 5432,
  "reason": "...", "required": true }`. `port` is mandatory, `required` defaults to true, and
  `host` defaults to `127.0.0.1` and must be a loopback name (`localhost`, `127.0.0.1`,
  `::1`, `[::1]`): a committed config must not be able to make a read-only report reach an
  arbitrary host. The name is resolved first and only a loopback answer is connected to. The
  connect sends no data and only observes whether a socket opens.
- `project.references` — documents the owner approves as context, checked for existence by
  `anvil ready`. Each entry is `{ "id": "...", "path": "docs/adr/0001.md", "scope":
  "architecture", "reason": "...", "required": true }`. `scope` defaults to `other` and is one
  of `standards`, `architecture`, `requirements`, `security`, `other`; `required` defaults to
  true. `path` must be repo-relative and may not contain `..` or name an absolute path, and a
  `url` key is rejected: anvil points at approved local documents and does not fetch remote
  material. Only existence is checked, never the contents. Approved references are also
  listed by path and scope in `anvil brief`, so an agent knows what to read. They are
  pointers: `anvil brief` never copies, excerpts or summarizes a referenced document. A
  reference to a file on the brief's manifest-excerpt allowlist (such as `README.md`) leaves
  that file out of the excerpts; one that reaches such a file through a symlink or hard link
  does too, with a warning. A reference does not hide a file from anvil's normal scan: if it
  is one of the files read for documented commands (such as `README.md`, `CONTRIBUTING.md`,
  `AGENTS.md`, `CLAUDE.md` or `Makefile`), commands found there are still
  reported with their `file:line` evidence, and `anvil init` still diffs a generated file such
  as `AGENTS.md` against the existing one, so you can see what `--apply` would replace.
- `project.credentials` — credentials the project needs, checked by `anvil ready --check`
  against environment variable names only. Each entry is `{ "id": "...", "env":
  ["NPM_TOKEN"], "grantedBy": "...", "reason": "...", "required": true }`. `env` is a
  non-empty list of names; any one present is enough. `required` defaults to true. A
  `value` or `token` key is a config error: anvil never stores, reads or prints a secret.
  `grantedBy` is shown in the proposed action and never acted on. A credential with no
  `env` is allowed and can never block.
- `project.access` — restricted access the project needs. Each entry is `{ "id": "...",
  "kind": "vpn" | "sso" | "registry" | "network" | "other", "target": "...", "env": [...],
  "grantedBy": "...", "reason": "...", "required": true }`. `kind` is mandatory and
  `required` defaults to true. `target` is a label: anvil never resolves, contacts or
  validates it, and `url`/`command` keys are rejected. Evidence is checked exactly like a
  credential.
- `project.hardware` — hardware constraints, compared against a snapshot of the process.
  Each entry is `{ "id": "...", "platform": ["linux"], "arch": ["x64"], "minCpus": 8,
  "minMemoryGiB": 16, "gpu": { "vendor": "nvidia" }, "devices": ["/dev/nvidia0"],
  "reason": "...", "required": true }`. At least one constraint is required. `platform`
  and `arch` are non-empty any-of lists; `minCpus` is an integer 1..4096; `minMemoryGiB`
  is greater than 0 and at most 65536. `gpu` accepts only `vendor` (`nvidia`, `amd`,
  `apple`, `intel`, `any`, default `any`) and is never observed. `devices` are POSIX
  `/dev` paths, existence only: paths outside `/dev`, paths with an empty, `.` or `..`
  segment (including `//` and a trailing `/`), `/dev/fd`, anything under `/dev/fd/`,
  `/dev/std*` (they alias a process's open files, not devices), and Windows/UNC paths are
  rejected. `required` defaults to true. Checks run only with
  `--check`.

The three requirement arrays share one id namespace. An id may appear at most once across
`project.credentials`, `project.access` and `project.hardware`, because each entry becomes a
named action (`request:<id>` or `provide-hardware:<id>`) and reports its id; a `vpn`
credential and a `vpn` access entry would name two different needs. The rule holds across
config layers too: a repository layer that declares `access: [{ "id": "vpn", ... }]` is
rejected while the global layer's `credentials` (which it does not replace) still declare
`vpn`. Ids are compared exactly, so `vpn` and `VPN` are different ids. Tools, services,
references and environment variables are separate namespaces, so `--fail-on-blocked` can
still list one name under two kinds; the readiness report says which.

Only these keys are accepted. An unknown key is an error, not a warning: a typo in
`provider.default` should fail on day one rather than silently do nothing for a year. The
value of `provider.default` is checked when a ticket command resolves a provider, so a
supported ticket command names the provider it does not know and lists the ones it does,
while `doctor` and `profile` still load a config that only the ticket workflow has an
opinion about. That also means an older anvil rejects a config that uses
`project.credentials`, `project.access` or `project.hardware`: the keys are not silently
ignored by a version that cannot understand them.

```bash
anvil config show    # the resolved configuration and where each layer came from
anvil config path    # each config path, and whether it exists
anvil config init    # write a starter repo-local config (refuses to overwrite)
```

## Tool cancellation

When the OpenCode plugin's `anvil_doctor`, `anvil_plan` or `anvil_status` tools are
cancelled, anvil stops the command and its descendants. On the default path that
guarantee is the same on every OS: aborting after the leader process has already
exited still terminates any surviving descendants. On Windows the fallback described
below is the exception. Ordinary CLI invocations are not started with a cancellation
signal, so this path does not apply to them. `anvil_ticket` only reads a file and does
not start a process.

On POSIX the signal is sent to the process group. On Windows the default is a small
helper, compiled once per user account from source embedded in anvil with the in-box .NET
Framework `csc.exe`. The compiled helper is cached under `%LOCALAPPDATA%\anvil\helpers`
(or `<ANVIL_CONFIG_HOME>\helpers` when `ANVIL_CONFIG_HOME` is set), owned by the current
user, and verified against the source hash before every use. The first Windows tool call
after a fresh install, or after the cache is deleted, pays a one-time compile that
can take tens of seconds; later calls reuse the cache. The privacy checks that gate
that location (`whoami`, `icacls` and `--check-dir`) are bounded as a group by an
overall budget (30 seconds as a starting value), in addition to each call's 10-second
cap; if it runs out, the run falls back to the bounded `taskkill /T` with the same
one-time warning, naming `privacy-gate-timeout`. The helper runs the command
in a Windows job object so that closing the helper kills the whole tree. A run stays
open until that job is empty: a descendant that outlives the leader is still part of the
result, or of the abort, rather than a leftover that the command has already forgotten.

If the helper cannot be used — for example `csc.exe` is missing, the cache is unusable,
the location is inside a git checkout, or antivirus or SmartScreen blocks the freshly
compiled unsigned executable — that run falls back to the previous bounded `taskkill /T`
and anvil emits a one-time warning that names the reason. `taskkill /T` cannot reach
descendants after the leader has exited. Set `ANVIL_WINDOWS_TREE_KILL=taskkill` in the environment OpenCode itself
runs in to select that fallback deliberately; it does not warn, and the plugin does
not forward the variable into the agent's shell. The path without a signal, and all
non-Windows behaviour, are unchanged.

A helper compiled from an elevated process is owned by Administrators. A later
non-elevated run will refuse it, warn once, and use `taskkill /T` until you delete the
`helpers` directory and let anvil compile it again as the current user.

See [ADR-0031](adr/0031-windows-job-object-shepherd.md).

## Environment variables

| Variable                  | Effect                                                                                                                                                                                                                                                                      |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANVIL_CONFIG_HOME`       | Where the global config and caches live. Defaults to `~/.anvil`. On Windows, a set value also moves the cancellation helper cache to `<ANVIL_CONFIG_HOME>\helpers`.                                                                                                         |
| `ANVIL_WINDOWS_TREE_KILL` | On Windows only. Set to `taskkill` to cancel signal-path runs with the bounded `taskkill /T` fallback instead of the job-object helper. That choice is silent. Any other non-empty value is ignored and warned about once. Unset means use the helper when it is available. |
| `ANVIL_PLAYBOOKS`         | A directory of playbook YAML files, merged over the built-in registry.                                                                                                                                                                                                      |
| `ANVIL_TICKETS_DIR`       | Where local tickets live. Defaults to `.anvil/tickets` in the main worktree; a relative value resolves against the main worktree, not the directory the command runs in. Read by `issue`, `claim`, `crew up` and `ship` alike.                                              |
| `JIRA_EMAIL`              | The Atlassian account email the Jira provider authenticates as. Read when a request is made; never written to disk or printed.                                                                                                                                              |
| `JIRA_API_TOKEN`          | The Jira API token paired with `JIRA_EMAIL` for Basic auth. Create one at <https://id.atlassian.com/manage-profile/security/api-tokens>. Read per request and never retained by the provider.                                                                               |
| `NO_COLOR`                | Disables ANSI colour. `--no-color` does the same for one command.                                                                                                                                                                                                           |

The opencode plugin forwards `ANVIL_CONFIG_HOME`, `ANVIL_PLAYBOOKS`, `ANVIL_TICKETS_DIR` and
`NO_COLOR` into the shell it hands to the agent, so a worktree agent sees the same
configuration the CLI does. Jira credentials are not forwarded: a worktree agent inherits
the environment it is launched with, and anvil itself never copies a token anywhere.

## Automation: `--json` and exit codes

Every command accepts `--json` and emits a versioned envelope:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "command": "doctor",
  "data": { "score": 96, "grade": "A", "findings": [] }
}
```

A failure carries `ok: false` and an `error` object with a stable `code` and a `hint`.
A command that fails but still produced a payload keeps that payload in `data` on the
`ok: false` envelope — never in a success envelope, because a consumer that branches on
`ok` would otherwise read a failure as a success.

Exit codes are part of the public contract and do not change:

| Code | Meaning                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------- |
| 0    | success                                                                                                 |
| 1    | unclassified failure; a local listener bind failure (`DASHBOARD_BIND_FAILED`, for example `EADDRINUSE`) |
| 2    | bad flags, unknown command, missing argument                                                            |
| 3    | configuration missing, unparseable or invalid                                                           |
| 4    | authentication missing or expired, or the transport cannot reach the host                               |
| 5    | not a git repository, or a repository preflight check failed                                            |
| 6    | a readiness threshold was not met (`--fail-on`), or `playbook check` found a problem                    |
| 7    | a required external tool is missing                                                                     |
| 8    | the staging bundle is stale relative to the current repository                                          |
| 70   | a bug in anvil — report it                                                                              |

`anvil doctor --fail-on high` and `anvil playbook check` are the two that are meant to
gate a CI job: both exit 6 rather than printing a report nobody reads.

## Playbooks

A playbook is hand-authored guidance for one technology: the official documentation, the
official skills, the community resources, and the verify commands and conventions that
technology implies. `anvil plan` matches a detected stack against the registry.

Three layers, later winning:

1. the built-in registry, compiled into the binary;
2. `~/.anvil/playbooks/`;
3. `$ANVIL_PLAYBOOKS`.

```bash
anvil playbook list            # every playbook, where it came from, what it matches
anvil playbook show node       # one playbook in full, with every resource and its URL
anvil playbook check           # structural checks, and every URL over the network
anvil playbook add ./my.yaml   # install a playbook into your own directory
anvil playbook discover        # what the ecosystem published that the registry does not know
```

`check` is the mitigation for rot: a URL in a hand-maintained file dies quietly, and a
dead URL is a suggestion that sends an agent to a page that says nothing. `discover`
answers what a curated registry cannot — what an ecosystem has published since a human
last edited the file — and writes a cache under `~/.anvil/cache/discovery`. It never
writes to the registry itself: `--propose` prints YAML for a human to merge by hand, and
a fetched suggestion is always ranked below one a person reviewed.

The cache expires after seven days. `plan` and `brief` read a fresh cache and fetch a
missing or expired one themselves, so an old search result is replaced rather than merged
as if it were current; `--offline` leaves the network untouched, and `--refresh` forces a
new answer before the TTL is up. A cache written when a discovered source did not answer,
answered only some of its queries, or returned an HTTP 200 whose body is not the source's own
response — a proxy page, an error record, records that are not servers, or those beside real
ones — is treated as partial and fetched again, so a rate-limited or proxied source is retried rather than
silently absent for a week. A local-only scan that merges into a complete remote cache keeps
that completeness and its age, including when the remote answer was empty, so the scan does
not turn an answered question into a refetch. A playbook seed the registry cannot search — a
term shorter than its three-character minimum — is rejected on load and skipped rather than
asked when it sits beside a searchable term. A list with no searchable term at all asks
nothing, so it is not reported as an answered empty registry and does not erase cached
servers. A repository is judged as agent tooling
from its name and a bounded head of its description, and its description is stored bounded,
so a catch-all blurb cannot admit an unrelated result or flood the output. The entries always
stay in the cache, so `anvil playbook discover` can show what was last found.

Your own playbooks live in your home directory, never in the repository you are standing
in: a company playbook is shared by being installed, not by being committed to someone
else's project.

## What anvil writes on disk

anvil writes inside `.anvil/`, inside the worktrees it creates, and inside your home
directory. It does not edit a file you wrote — the one exception is `anvil init --apply`,
which is the command whose whole job is to write three of them.

| Path                                                              | What it holds                                                                                       | Committed?   |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------ |
| `<repo>/.anvil/staging/`                                          | the `init` bundle and its manifest                                                                  | no           |
| `<repo>/.anvil/tickets/`                                          | local markdown tickets                                                                              | no           |
| `<repo>/.anvil/claims.json`                                       | the claim registry, in the main worktree; read as a regular file without following links            | no           |
| `<worktree>/.anvil/ticket.md`                                     | the ticket context bundle for the agent                                                             | no           |
| `<worktree>/.anvil/AGENTS.md`                                     | the worktree's rule overlay                                                                         | no           |
| `<worktree>/.anvil/hooks/`                                        | the worktree's `pre-push` guard, and wrappers for the repository's own hooks                        | no           |
| `<worktree>/.anvil/session.json`                                  | the agent session id, written by the opencode plugin                                                | no           |
| `~/.anvil/config.json`                                            | the global configuration                                                                            | your machine |
| `~/.anvil/playbooks/`                                             | your installed playbooks                                                                            | your machine |
| `~/.anvil/cache/discovery/`                                       | the discovery cache                                                                                 | your machine |
| `%LOCALAPPDATA%\anvil\helpers` (or `<ANVIL_CONFIG_HOME>\helpers`) | the compiled Windows cancellation helper and its sidecar; only created on a Windows signal-path run | your machine |
| `<repoParent>/<repoName>-worktrees/`                              | the worktrees, outside the repository                                                               | no           |

`.anvil/` is kept out of git through the repository's `info/exclude` rather than by
editing `.gitignore`: an ignore-file edit would dirty the working tree on every claim,
and `release` reports uncommitted changes, so the clean path would become unreachable.

## Troubleshooting

**`anvil` is not found after installing.** The install builds from source, so a failed
build leaves nothing on the PATH. Run the install again and read the error: the usual
cause is Node older than 22.18.

**A one-time warning says Windows cancellation is using `taskkill /T`.** The job-object
helper could not be used in this process. The warning names the reason: a missing or
blocked `csc.exe`, a cache that could not be verified, a helper directory inside a git
checkout, or antivirus or SmartScreen blocking the freshly compiled unsigned helper are
the usual cases. Cancellation still stops the direct child; descendants that outlive
the leader may be left running, which is the older Windows limitation. If you previously
ran anvil elevated, delete the `helpers` directory (`%LOCALAPPDATA%\anvil\helpers`,
or `<ANVIL_CONFIG_HOME>\helpers` when that variable is set) and let a non-elevated
run compile it again. Set `ANVIL_WINDOWS_TREE_KILL=taskkill` only if you want that
fallback on purpose; it does not warn. See [Tool cancellation](#tool-cancellation).

**A cancelled Windows tool seems to wait after the main process has exited.** When the
job-object helper is in use, the run stays open until every process in the job has
exited. That is the guarantee, not a hang.

**`No ticket directory yet`.** There is no `.anvil/tickets/` in the main worktree.
Create a ticket with `anvil issue create "<title>"`, or point `ANVIL_TICKETS_DIR` at a
directory that already has one.

**`Unsupported ticket provider: gitlab`.** The reference named a tracker anvil has no
transport for. The hint lists the ones it has (`local`, `github`, `jira`); pass `--provider
local` to read the reference as a local ticket instead.

**`jira provider: Jira credentials are not set: JIRA_API_TOKEN`.** `anvil auth jira` found
the site configured but one or both variables missing. Export them in the shell that runs
anvil; the error names the variable and never a value. Anvil does not read a token from
`anvil.config.json`.

**`Jira has no transition from PROJ-123 to "in_review"`.** The project's workflow has no
available transition landing in a review status from the issue's current status. The hint
lists the transitions available now; move the issue in Jira, or map the state in the
workflow. Anvil refuses rather than leaving the issue where it was.

**`The github provider cannot create a ticket: missing the "create" capability`.** The
provider cannot do what the subcommand asked. The error names the capability and the ones
the provider does support, and the same check runs for `list`, `comment`, `transition` and
`link` — no command fails with a transport error where a missing capability is the reason.

**`Cannot ship: gh is not authenticated`.** `ship` needs the GitHub CLI. `anvil auth
github` prints the exact login command for the host your remote actually points at,
which is the detail that matters on GitHub Enterprise.

**`anvil: refusing to push from the claimed worktree`.** That is the push guard doing its
job. Commit in the worktree and let a human run `anvil ship <key>`; do not use
`git push --no-verify` to get around it. If the claim also reported that the guard could
not be installed, the git in use does not support `extensions.worktreeConfig`.

**`The staging bundle is stale`.** The repository or a declared command changed between
`anvil init` and `anvil init --apply`, or the bundle was staged by an earlier anvil (see the
one-time staleness note under setup plans). Re-run `anvil init`, review the new diff, and
apply again.

**A `local-skill` plan validates as `stale`.** For an owner-command plan: the repository moved, an
install command, a tool install or the working directory changed, or the plan was saved by an
earlier anvil. Re-run `anvil setup plan`, review the fresh proposal and validate that one.
Requirement declarations such as `project.credentials`, test commands and tools without an
install do not invalidate it. For a `local-skill` plan: the repository moved, or the source
file or destination changed; re-run the same `--adapter local-skill` command. For a
`pinned-skill` plan: the repository or destination moved, or the frozen cache no longer matches
its origin record; if the cache itself is missing, run `anvil setup fetch` again and plan from
the commit it reports.

**A claim was refused.** Every refusal names the reason: a branch that already exists, an
occupied worktree path, a dirty base branch, or a path over the Windows length budget.
`anvil status --orphans` lists worktrees no claim references any more.

**A finding looks wrong.** It probably is, and it is worth reporting: the rules are
calibrated against real repositories, and a false positive costs the reader more than a
missing check does. [SECURITY.md](../SECURITY.md) is for vulnerabilities;
everything else is an issue.

## Where to go next

- [Architecture](ARCHITECTURE.md) — how the packages fit together, and where state lives.
- [The ADRs](adr/) — why it is built this way, decision by decision.
- [CONTRIBUTING.md](../CONTRIBUTING.md) — the conventions, and what CI runs.
- [IMPLEMENTATION_PLAN.md](../IMPLEMENTATION_PLAN.md) — the design, the milestones and
  the defects each one found. Long, and historical.
- [The opencode plugin](../packages/plugin-opencode/README.md) — the same tools, inside
  the agent.
