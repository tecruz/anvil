# opencode-anvil

The [opencode](https://opencode.ai) plugin for [anvil](../../README.md). It registers
anvil's tools inside the agent, keeps the ticket context alive across a compaction, and
records which session is running in which worktree.

It is deliberately thin: every tool but `anvil_ticket` shells out to the `anvil` CLI with
`--json` and returns the envelope. The CLI is the product; this is the wiring. The same
behaviour is available in Claude Code, in Cursor and in a raw shell, and nothing here is
the only copy of a rule.

## Requirements

- The `anvil` CLI on your `PATH` — the plugin runs it, it does not embed it:
  `npm install -g github:tecruz/anvil`.
- **OpenCode 2.x, minimum 2.3.0, smoke-tested on 2.3.0**, with the plugin loaded. This
  plugin uses the V2 plugin API (`@opencode/plugin`), and v2.3.0 is the version it is
  built and smoke-tested against. It does not load on OpenCode v1: the V1
  `@opencode-ai/plugin` API is gone, and a V1 plugin cannot register tools on a v2 host.
- `anvil crew up --launch` itself needs no plugin. The launcher and the plugin are separate
  integrations, and a crew works without this package.

## Install

The plugin is not on npm. Build it from a clone and point OpenCode at the **built package
directory**:

```bash
git clone https://github.com/tecruz/anvil.git
cd anvil && npm ci && npm run build
```

The build produces `packages/plugin-opencode/dist/index.js` and its declarations, beside
the package's `package.json`. Register the directory in `opencode.json` (or
`~/.config/opencode/opencode.json`), under the `plugins` key:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "./anvil/packages/plugin-opencode" }]
}
```

Three details matter:

- The key is **`plugins`**, not the V1 `plugin`.
- The value is a **directory**, not a path to `dist/index.js`. OpenCode resolves a local
  plugin as a package: it reads the `package.json`, follows `exports`, and loads the
  compiled entry point. A direct JS file path is not the shape it expects.
- A relative path resolves from the **config file that names it**, not from the process
  working directory, so there is no need to make it absolute. A `./anvil/...` entry in
  `~/.config/opencode/opencode.json` means `~/.config/opencode/anvil/...`; put the
  checkout there, or use an absolute path if you would rather not rely on that.

There is no published npm release to install, and no assumed version to pin. When there
is one, this section will say so.

OpenCode v2.3.0's `opencode plugin list` only prints plugins that expose a TUI
part, so a server-only plugin such as this one does not appear there even when
it is loaded. After `opencode serve` in the same project, `/api/plugin` lists
it as id `anvil`, source `local`, and `state.status: active`. A checkout-local
check is `npm run smoke:plugin` (needs a built tree and an OpenCode 2.x binary,
minimum 2.3.0; it does not start a model session).

## The tools

| Tool           | Arguments       | What it does                                                                                                                                                                      |
| -------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anvil_doctor` | `layer`         | Audits the current repository for AI-readiness and returns the score, the per-layer breakdown, and every finding with file:line evidence and a fix. Read-only.                    |
| `anvil_plan`   | `tier`, `limit` | Ranked fixes for the current repository, in the derived / official / community tiers. Guidance the repository already satisfies is left out. Read-only.                           |
| `anvil_ticket` | —               | Reads `.anvil/ticket.md` in the current worktree and returns it, acceptance criteria and verify commands included. This is a local file read: it does not invoke the `anvil` CLI. |
| `anvil_status` | —               | Lists every active claim: branch, worktree, uncommitted changes, unpushed commits. Read-only.                                                                                     |

`layer` is one of `orientability`, `operability`, `context` or `governance`. `tier` is
one of `derived`, `official` or `community`. Every argument is optional, and no tool has a
required field. The CLI runs in the session's directory, which for a crew launch is the
claim's worktree.

`anvil_ticket` is the one exception to "shells out": it reads `.anvil/ticket.md` from the
worktree directly, in the plugin process. It needs no `anvil` on `PATH`, fails with the
same "no ticket context" message whether the CLI is installed or not, and never runs a
command, so it cannot bill or fetch anything.

`anvil_doctor`, `anvil_plan` and `anvil_status` honour the host's abort. Cancelling a
tool stops the CLI and its descendants, including after the leader process has already
exited. On the default path that guarantee is the same on every OS; on Windows the
fallback described below is the exception. `anvil_ticket` is not on this path: it
does not start a process.

On Windows the default is a small helper, compiled once per user account from source embedded
in anvil with the in-box .NET Framework `csc.exe`, cached under
`%LOCALAPPDATA%\anvil\helpers` (or `<ANVIL_CONFIG_HOME>\helpers` when
`ANVIL_CONFIG_HOME` is set), and verified against the source hash before every use. The first Windows tool
call after a fresh install, or after the cache is deleted, pays a one-time compile
that can take tens of seconds; later calls reuse the cache. The
helper runs the command in a Windows job object. A cancelled or completed run stays open
until that job is empty, so a descendant that outlives the leader is still part of the
result or of the abort.

If the helper cannot be used — a missing `csc.exe`, an unusable cache, the privacy gate
exceeding its overall budget (`privacy-gate-timeout`), a helper directory
inside a git checkout, or antivirus or SmartScreen blocking the freshly compiled unsigned
executable — that run falls back to the previous bounded `taskkill /T` and anvil emits a
one-time warning that names the reason. `taskkill /T` cannot reach descendants after the
leader has exited. Set `ANVIL_WINDOWS_TREE_KILL=taskkill` in the environment OpenCode itself
runs in to select that fallback deliberately; it does not warn, and the plugin does
not forward the variable into the agent's shell.

A helper compiled from an elevated process is owned by Administrators. A later
non-elevated run will refuse it, warn once, and use `taskkill /T` until you delete the
`helpers` directory and let anvil compile it again as the current user.

See [Tool cancellation](../../docs/USAGE.md#tool-cancellation) and
[ADR-0031](../../docs/adr/0031-windows-job-object-shepherd.md).

## The hooks

Three, and each one exists because of a failure mode it prevents:

- **Compaction** (`session` hook `compaction`) re-reads `.anvil/ticket.md` from disk and
  appends it to the system context, with a line saying it is authoritative over anything
  summarized above. Ticket context dying at a compaction is the single worst failure of a
  worktree crew: the agent quietly forgets the acceptance criteria and keeps going,
  confidently. The bundle is re-read on every compaction rather than cached, so a comment
  added mid-task survives too. A `.anvil/AGENTS.md` overlay, when present, is appended
  after the ticket.
- **Session recording** (`session` hook `prompt`) writes the opencode session id to
  `.anvil/session.json` in the worktree, once per session and never rewritten for the same
  id. A new id replaces the note. The session id is the only thing that ties a conversation
  to a claim, and opencode is what chooses it — anvil launches the agent and never sees it.
- **Environment** (`shell` hook `create.before`) forwards `ANVIL_TICKETS_DIR`,
  `ANVIL_PLAYBOOKS`, `ANVIL_CONFIG_HOME` and `NO_COLOR` into the shell the agent gets, but
  only when they are already set. It never invents a value and never stores a secret.

The session id is what makes `anvil crew status --cost` possible: the CLI asks the
host's usage ledger (ccusage) what a session cost, and the plugin is the only place both
the conversation and the directory are known. See
[ADR-0010](../../docs/adr/0010-cost-is-read-from-the-hosts-ledger.md).

## Troubleshooting

**`opencode plugin list` does not mention `anvil`.** That command only lists plugins with a
TUI part; this plugin is server-only, so a missing row is not evidence it failed to load.
Confirm the config key is `plugins`, the value is the _package directory_ (relative paths
resolve from the config file that names them), and the directory contains `package.json`
and `dist/index.js` — `npm run build` from the repository root produces both. On OpenCode
older than v2.3.0 the plugin cannot load at all. `npm run smoke:plugin` is the checkout
check that the host actually registered it.

**A tool says `anvil doctor failed: ...`.** The CLI is not on the `PATH` the agent
runs with, or the command exited non-zero. Run the same command in the same directory
to see the real error; the tool surfaces the CLI's message, not a summary of it.

**A one-time warning says Windows cancellation is using `taskkill /T`.** The job-object
helper could not be used in this process. The warning names the reason. Antivirus or
SmartScreen may have blocked the freshly compiled unsigned helper; a helper compiled
while elevated will also be refused until you delete the `helpers` directory
(`%LOCALAPPDATA%\anvil\helpers`, or `<ANVIL_CONFIG_HOME>\helpers`) and let a
non-elevated run compile it again. Cancellation still stops the direct child, but
descendants that outlive the leader may be left running. See
[Tool cancellation](../../docs/USAGE.md#tool-cancellation).

**A cancelled Windows tool seems to wait after the main process has exited.** When the
job-object helper is in use, the run stays open until every process in the job has
exited. That is the guarantee, not a hang.

**`anvil_ticket` says there is no ticket context.** The directory is not an anvil claim,
or `anvil issue pull` has not been run in it. A claim writes `.anvil/ticket.md` into its
worktree.

**The cost report is empty.** Either ccusage is not installed, or the session id was
never recorded — which happens when the plugin is not loaded in the session you are
asking about. See [the usage guide](../../docs/USAGE.md#troubleshooting).

## Licence

MIT, same as anvil. See [LICENSE](LICENSE).
