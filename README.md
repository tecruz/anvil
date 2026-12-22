# anvil

An AI-ready dev harness. It audits a repository for AI-readiness, derives the agent context
from what it actually detects, and works tickets in parallel git worktrees.

The premise is narrow and falsifiable: an agent that cannot verify its own work produces
diffs nobody can review. So everything here is built around _evidence_ — every command anvil
reports is backed by a file and a line number, and a rule that cannot prove its claim says so
rather than guessing.

## Install

Two channels are supported. Both install the same `anvil` binary, with no runtime dependencies.

`0.3.0` is the latest published CLI; the `0.3.1` pins below take effect when that version is released. Until then, use `npm install -g @anvil-workflows/cli@latest` for the published CLI.

### Prebuilt from npm

```bash
npm install -g @anvil-workflows/cli@0.3.1
```

or without installing, for one run:

```bash
npx @anvil-workflows/cli@0.3.1 doctor
```

The registry package is the prebuilt
[distribution plan](docs/adr/0012-versioned-prebuilt-distribution.md); its name is set by
[ADR-0023](docs/adr/0023-npm-package-name-is-anvil-workflows.md).

### From GitHub source

```bash
npm install -g github:tecruz/anvil
```

or for one run:

```bash
npx github:tecruz/anvil doctor
```

**Not `npm install -g anvil`.** That name belongs to an unrelated package on npm.

**Pin a tag if you care what you get.** A git install with no ref tracks the default branch,
so a breaking change reaches you on someone else's schedule — the same reason a lockfile
exists:

```bash
npm install -g github:tecruz/anvil#v0.3.1
```

Three things worth knowing:

- **The registry channel is prebuilt** and needs no build toolchain; the exact bytes are
  verified against a checksum and published with npm provenance.
- **The GitHub channel builds from source.** `dist/` is not committed, so npm runs the build
  during install. You need Node **22.18 or newer** — that is where running TypeScript directly
  (`node scripts/gen-playbooks.ts`, and the whole test suite) stopped needing a flag — and the
  first install takes a minute while it fetches the build toolchain.
- **The binary is one file with zero runtime dependencies**, so once installed it runs in a
  locked-down network with no further installs.

**The published 0.3.0 CLI includes the Office.** The Office board
(`anvil dashboard --office` and the flags around it) is part of this release, so a pinned
install opens it too. Run `anvil dashboard --help` to see what your install supports; the
manual is [docs/USAGE.md](docs/USAGE.md). The publication record for this version is
[docs/evidence/2026-12-18-release-publication.md](docs/evidence/2026-12-18-release-publication.md).

## What a finding looks like

Start with `anvil doctor` on a repository you know. Here is one real finding from this
repository, condensed from the full report:

| From the real report | What it means                                                            |
| -------------------- | ------------------------------------------------------------------------ |
| `TEST_FAST`          | The rule passed, with both claims found.                                 |
| `test:changed`       | The npm script behind the command, labelled `documented` and `detected`. |
| `README.md:207`      | The line in this document that names the command.                        |
| `package.json:52`    | The line that defines the script.                                        |

Anvil reports both because a documented command that no longer runs is a defect and an
executable command nobody documented is invisible to an agent. When a finding is `fail` or `na`,
that same line is where you start: fix the document or the script, then run `npm run check`, which
is the command this repository declares as its verification and CI runs on every pull request.

## Use

```bash
anvil doctor            # audit this repository, with a score and the reasoning
anvil init              # derive AGENTS.md, a verify skill and a review command
anvil ready             # describe project needs; --check opts into environment probes
anvil setup plan        # review owner-declared setup commands; never execute or approve
anvil playbook check    # check the playbook registry for dead links
anvil playbook discover # find agent tooling the curated registry does not know yet
anvil mcp               # serve doctor, plan and crew status to an MCP client over stdio
anvil dashboard         # single-repo overview; opens your Office when office.json selects it
```

Working a ticket is four commands: `anvil issue create`, `anvil claim` (branch, worktree and
the context an agent needs), `anvil crew verify`, `anvil ship`. Run `anvil --help` for the
rest, and add `--json` to anything for the versioned envelope the opencode plugin consumes.

`anvil dashboard --office` opens the opt-in Presidency board for up
to three explicitly named checkouts (`anvil`, `CountryTracker`, `cannon-clash`). `--dispatch`
is a further session-only opt-in: the page can create a pending order, and the terminal that
started it must type the order id before the fixed OpenCode agent may launch in that claim's
worktree. Launch is contained where the host supports it (Linux with bubblewrap,
unprivileged user namespaces and the model-host proxy); macOS and Windows refuse with a
specific reason, and the order ends `REFUSED` with no launch receipt. The pinned OpenCode
2.3.0 permission-event contract is unverified, so an otherwise eligible Linux host is also
refused with `permission-event-contract-unverified`; no flag or configuration bypasses that
gate, while the browser and terminal approval flow remains usable. A clean `LAUNCH-APPROVED`
order with no contradictory child record, receipt or block ownership is refused before a
spawn by restart recovery or `anvil dispatch resolve`. An approval contradicted by a child
record, receipt or block ownership is preserved instead: recovery never releases it, and it
needs explicit operator inspection -- `anvil dispatch resolve` when spawn evidence can be
settled after a liveness check, or repair/discard of the contradictory ownership. Block
ownership is validated before any explicit resolution too, and `--accept-uncertainty` never
overrides a recorded child that is positively alive. A damaged order is recovered with
`anvil dispatch resolve <order-id> --accept-uncertainty`; an unreadable block beside a
readable order needs `anvil dispatch reconcile --discard-block <token> --accept-uncertainty`.
A still-pending order is cancelled by a wrong answer, refresh or
shutdown, and expires at its deadline; those are pending-order transitions, not outcomes of
an order that was already approved.
`anvil dispatch reconcile` reports that recovery and `anvil dispatch resolve` settles an
order whose child may have run. It is maintainer-oriented for now: the
three slot identities are fixed to the maintainer's repositories, though the roots are
configurable. Configure them with repeatable
`--office-slot <slot>=<absolute-root>` flags or the user-global `office.json`, choose a local
PNG theme with `--theme`, and open the one-time loopback URL it prints. Set
`"defaultView": "office"` in `office.json` to make the Office your main view; `--repo` and
`--single` still open the single-repo page. Validated cards show the official
`anvil dashboard --repo <root>` Work hand-off. See
[the Office section](docs/USAGE.md#the-office-portfolio).

Start with `anvil doctor` on a repository you know. If its findings are wrong, that is a bug
worth reporting - the tool was built by auditing twenty-seven real repositories, and the bugs
it found in itself are in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) because they are
the interesting part.

**The [usage guide](docs/USAGE.md) is the manual**: what each command writes, how to
configure it, the environment variables, and the exit codes to script against.
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is for contributors: how the packages fit
together and where the state lives. The
[exact-candidate release evidence checklist](docs/RELEASE-EVIDENCE.md) defines what must exist
before a first publication can be reviewed; it is not approval to publish.

Inside opencode, the [plugin](packages/plugin-opencode/README.md) registers the same
tools for the agent, and keeps the ticket context alive when the conversation is
compacted.

`anvil crew up --launch` is verified against OpenCode **v2.3.0**. That names the tested
version, not a claim about every v2 release. The `opencode-anvil` plugin is a separate,
optional integration built on the V2 plugin API (`@opencode/plugin`): it supports OpenCode
**2.x, minimum 2.3.0, smoke-tested on 2.3.0**, and registers `anvil_doctor`, `anvil_plan`,
`anvil_ticket` and `anvil_status` plus the compaction and session-recording hooks there. It
is not on npm; build it and register the built package directory under `plugins` — see
[the plugin README](packages/plugin-opencode/README.md). Launching a crew does not need
it.

The default Office atlas is original pixel art by **tecruz**, generated by
[`scripts/generate-office-atlas.mjs`](scripts/generate-office-atlas.mjs) and licensed
under the MIT license with this repository. It uses no third-party art; see the
[provenance note](packages/dashboard/art/PROVENANCE.md).

## Local detection, online enrichment

Anvil detects the project from local files first, without running its build or calling a
model. Stack detection is entirely local; the network is used only to enrich the guidance
for the technologies already matched.

```mermaid
flowchart TD
    repo["Repository files"] --> profile["Local profile: stack, commands, tooling and risks"]
    profile --> match["Match playbooks and audit"]
    match --> doctor["doctor: findings and score"]
    match --> merge["Merge guidance for matched playbooks"]
    skills["Installed skills: local scan"] --> merge
    cache["Fresh discovery cache"] --> merge
    match -. "cache missing or stale: fetch, then cache" .-> online["GitHub search + MCP registry"]
    online --> merge
    merge --> output["plan: ranked fixes / brief: agent context"]
```

`plan` and `brief` read a fresh cache and fetch for only a technology whose cache is
missing or expired, so the first run after a clone searches and the following week is
answered from disk. `--offline` asks for no network at all, `--refresh` fetches even a
fresh cache, and `anvil playbook discover` is the same fetch driven directly. Discovery
never installs what it finds or edits the curated registry; it recommends resources,
ranked below the ones a human reviewed.

See the [offline and online command guide](docs/USAGE.md#offline-detection-and-online-discovery)
for the exact cache and flag behaviour.

## How it decides

- **Detection is evidence, not convention.** A command is reported because a file says so
  (`package-lock.json` means `npm ci`), and it is labelled `documented`, `detected` or
  `inferred` accordingly. A Go project gets no install command, because there is no install
  step.
- **"I don't know" is an answer.** A repository whose build system cannot be identified
  reports `na` and says why, rather than failing a blocker it has not earned.
- **Playbooks are executable configuration.** Their globs decide what counts as high risk and
  their verify commands are what a crew runs, so a playbook is validated before it is
  installed and never silently overwrites an existing one.
- **The curated registry stays curated.** `anvil playbook discover` fetches what a
  technology's own orgs have published since the last edit, caches it under `~/.anvil/`, and
  merges it into `plan` marked live and ranked below the entries a human reviewed. It never
  writes to `registry/playbooks/` — `--propose` prints the additions for a maintainer to
  merge.
- **Guidance has to earn its place.** The instruction file has a byte budget, and over it
  the commands have to be at the top: guidance an agent cannot infer from the repository is
  the part that pays for itself, and the rest is paid for on every request. A playbook
  resource can declare the files that mean the repository already follows it, and then the
  plan leaves it out and says how many it left out.
- **Cost is read, never recorded.** `anvil crew status --cost` prices the agent sessions
  with `ccusage`, which reads the usage logs already on the machine. anvil stores no usage
  data, uploads nothing, and a machine without ccusage still gets a complete report.

## Development

```bash
npm ci                  # install, and build the bundle (prepare runs on install)
npm run check           # lint, typecheck, the suite, the build, docs, and the eval gate
npm run test:changed    # only the packages your change affects, and their dependents
npm run check:coverage  # per-package line-coverage ratchet (win32 baseline committed; CI runs it on Windows)
npm run setup:hooks     # once per clone: enable the pre-commit hook
```

The CI `check` matrix runs exactly `npm run check`, on Windows, Linux and macOS (the other
jobs add the playbook rot check, the live `gh` contract and the Windows coverage ratchet),
and a `CI_PARITY` rule exists to catch the day those two stop agreeing. The docs check is part of it on purpose:
a document that names a command which does not exist, or a script the manifest does not
have, fails the build.

Architectural decisions are recorded in [docs/adr](docs/adr), the module map is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and [CONTRIBUTING.md](CONTRIBUTING.md) has
the conventions.

## What can be claimed

Anvil derives verified, evidence-linked agent context from a repository without calling a
model. Against four ground-truth cards fixed in advance, its offline output named the
correct verify command with a file-and-line citation exactly in two cases and partially in
one (it named a documented command, not the one CI runs); on the fourth it reported
`blocked` without naming the real blocker rather than inventing a command. A self-audit at
the launch commit scored 100 (A); that is historical evidence for that commit, not a claim
about the current tree, and `anvil doctor` on the current tree may score differently.
The installed binary is a single dependency-free file, and CI runs the same check on
Windows, macOS and Linux. The scope, method and limits are recorded in
[the launch claim](docs/evidence/2026-11-25-launch-claim.md).

What is **not** claimed: that an agent using anvil completes tasks faster or more reliably.
Two predeclared paired pilots did not meet their threshold, and their results were not pooled
into a verdict — see [the nested pilot](docs/evidence/2026-11-25-nested-verification-pilot.md)
and [the powered pilot](docs/evidence/2026-11-25-powered-pilot-results.md). Anvil does not
yet diagnose arbitrary real blockers; that needs a declared `anvil.config.json`.

## Status

Pre-1.0, and honest about it. The command surface may change; the install instructions above
are the supported path. Security reports go through GitHub's private vulnerability reporting
for this repository - the address and the fallback are in [SECURITY.md](SECURITY.md) - read
it before reporting, because it also says what is out of scope.

MIT licensed. See [LICENSE](LICENSE).
