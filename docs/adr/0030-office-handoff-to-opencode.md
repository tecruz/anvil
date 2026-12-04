# ADR-0030: Post-MVP office hand-off to OpenCode

- Status: accepted
- Date: 2026-12-04
- Amends [ADR-0025](0025-local-dashboard.md) for one confirmation-gated order route on the
  Office listener, and only that route
- Amends [ADR-0028](0028-portfolio-presidency.md) for the post-MVP office hand-off, keeping
  its view-only MVP decision and its MCP statement
- Milestone: Office hand-off (#114)

## Context

The Office from [ADR-0028](0028-portfolio-presidency.md) is a view. It reads a cached
snapshot built from `anvil doctor --json`, `anvil plan --offline --json` and
`anvil crew status --json`, serves GET and HEAD only, and has no instruction or chat box.
Its hand-off renders the validated root and an `anvil dashboard --repo <root>` command; the
operator opens the single-repo Work view to act. [ADR-0026](0026-dashboard-gated-actions.md)
keeps that Work view to exactly three confirm-gated actions: Claim, Crew Verify and Ship.
The Office listener in
[`packages/dashboard/src/office-server.ts`](../../packages/dashboard/src/office-server.ts)
has no POST route and its own cookie, Host checks and CSP.

#114 asks for the post-MVP step: hand a selected repo, issue and existing claim to OpenCode,
with the operator seeing exactly what will happen before anything does. The issue keeps
ADR-0026 out of scope and ships this after the view-only MVP.

The CLI already owns the parts that matter. Claims are created and registered as worktrees;
`anvil crew status` reports claim, worktree, PID and liveness, orphan and PR state; and the
existing launcher writes `.anvil/agent-prompt.md`, starts `opencode run --print-logs` with the
claim worktree as the child's cwd, and records a PID. The current launch path uses no
`--dir`, `--worktree` or `--auto`, and tests pin that. It remains a launcher for new claims,
not an inbox for an existing one.

That existing work is why this ADR can be narrow, and why it must be. The ADR-0025 rule
against running commands from HTTP requests exists so a loopback page cannot become a
command endpoint. ADR-0026 permits only its three named actions on the single-repo listener.
A page that could start an agent is a larger approval boundary than either. The Office
listener must not become a second implementation of claim or worktree rules; those stay in
the CLI. [ADR-0001](0001-deterministic-cli-agent-reasons.md) keeps CLI facts deterministic
and model prose separate, [ADR-0007](0007-distribution-git-install.md) keeps the
distribution free of runtime dependencies, [ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md)
forbids reading OpenCode's private session storage, [ADR-0003](0003-diff-first-staging-lifecycle.md)
forbids overwriting tracked agent instructions such as `AGENTS.md`, and
[ADR-0019](0019-approval-authority-is-a-user-owned-store.md) keeps approval authority in a
protected user-owned store.

## Decision

**Hand work from the Office to OpenCode in three phases. Phase A and Phase B are the
approved path after this ADR. Phase C, dispatch, is designed here but is not enabled; it
stays off until every gate below passes and a later ADR or PR turns it on.**

### Phase A: deterministic questions over the snapshot

Phase A answers supported questions from the already-cached Office snapshot. A question is
a deterministic filter over facts already in that snapshot, for the named slots: for
example, which slot has an incomplete audit or which registered claim is orphaned. The same
question and the same snapshot generation return the same sourced answer, and every answer
names the CLI command and slot root behind it. Missing, failed or degraded data stays
unknown; it is not an empty list or a zero.

Asking starts no process, calls no model, writes no log, and does not warm, refresh or
re-read the snapshot. The answer is derived from the cache the page is already showing.
Phase A adds no POST and no write.

### Phase B: manual hand-off

Phase B is manual hand-off. For a validated slot and an existing registered claim, the
office shows the exact repo, issue, claim and prompt before the operator copies it. The
issue shown is one the slot's own repo owns. The prompt names the claim and its branch and
worktree, so the operator can see where it will be pasted.

The hand-off is copy only. Copying is a browser-local action: there is no POST, no
server-side launch, and no repository write. Cancel does nothing. The page reports the result
as "copied", never "submitted", "sent" or "launched", because the office cannot attest that
the text was pasted, submitted or left unchanged.

The desk shows only `crew status` facts. The Work view keeps exactly its three ADR-0026
actions, unchanged.

### Phase C: dispatch, disabled by this ADR

Phase C is dispatch. This ADR does not enable it. The constraints below are gates for a
later slice, not a description of current behaviour.

- **Targets.** Only fixed, named, validated Office slots and existing registered claim
  worktrees are eligible. The issue must belong to the slot's own repository. The browser
  sends an opaque, server-issued selection id plus bounded order text; it never sends a
  path, URL, command, runner, repository or session id. Unknown fields and raw target or
  command fields are refused, not ignored.
- **Revalidation.** The selection binds server-side to the snapshot generation, slot
  identity, canonical root, claim key, branch, registered worktree identity and issue.
  Everything is re-validated on submit and again immediately before spawn, under a
  per-claim lock. Refuse if the agent is alive or liveness is unknown, or if the root,
  branch, claim or worktree changed. Do not retarget silently; a change requires a fresh
  selection and a fresh confirmation.
- **Listener and pending order.** The POST lives on the isolated Office listener with
  Office-only auth. No token or cookie is forwarded between listeners. The POST creates only
  a `PENDING` order; it does not launch.
- **Terminal confirmation.** Launch requires typed confirmation in the terminal that started
  `anvil dashboard --office`, in the same process session. No interactive TTY means no
  dispatch. The confirmation is single-use, is bound to the selection and the exact
  instruction, and expires on timeout or on any target or snapshot change.
- **POST protections.** Keep the loopback bind and an exact Host allowlist:
  `127.0.0.1:<port>` and `localhost:<port>` for the listener's own port. Require
  `Origin` to equal the request `Host`; a missing Origin is refused, as is a foreign one.
  Require the HttpOnly `SameSite=Strict` session cookie, a strict JSON content type, and a
  bounded strict-UTF-8 body. Reject duplicate security headers rather than resolving them
  to one value. When `Sec-Fetch-Site` is present, require `same-origin`. There is no CORS or
  CSP widening.
- **Write token and confirmation.** A separate, short-lived, single-order write token is
  required in addition to the session; the read cookie alone is never the write authority.
  The token is consumed on use, on expiry, or on any target or snapshot change. A one-use
  confirmation is bound to the selection and the exact instruction.
- **Opt-in.** Dispatch is enabled only by a session-only startup flag. It is off by default.
  No `office.json` value and no repository value can enable it.
- **Agent, model and launch.** The agent and model are fixed in the CLI, never selected by
  the browser or the repository. The launch runs `opencode run` only, in the existing claim
  worktree as the child's cwd, and never with `--auto`, `--worktree` or `--dir`. Only
  OpenCode v2.3.0 is supported: the CLI detects the version and refuses any other. Dispatch
  is CLI-owned and fixed; the browser never contacts OpenCode, and there is no
  `opencode serve` or SDK path.
- **Content and containment.** Operator text is small and bounded. Issue and repository
  text is inert, untrusted data, quoted with provenance; it cannot choose the target, tools
  or permissions, and it is never treated as the operator's order. Prompt wording is not
  containment. Dispatch stays off on any platform where the filesystem, tool, credential and
  network limits cannot be enforced.
- **Audit receipt.** The receipt lives in a protected user-owned store following the
  ADR-0019 pattern: owner-only, with no symlinks or junctions, outside every checkout, and
  never in the repository or the release tarball. It records the order id, target, time, an
  instruction digest, the confirmation and the outcome. It records no credentials,
  transcripts or ticket bodies, and retention is bounded. The receipt is written before
  launch; if it cannot be written, nothing launches.
- **Limits and lifetime.** One dispatch may be in flight globally and one per claim. Apply a
  runtime cap, cancel the process tree, and never retry automatically. An ambiguous outcome
  is recorded as `unknown`. On dashboard shutdown or restart, reconcile any unfinished order
  as `unknown`; never claim success. Cancellation is reported as cancellation, not
  completion.
- **Results and non-goals.** The desk and results show `crew status` only. Do not read the
  OpenCode session database ([ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md)), show
  live transcript bubbles, or present agent-written summaries. LLM output is never presented
  as a CLI fact ([ADR-0001](0001-deterministic-cli-agent-reasons.md)). There is no MCP
  exposure: no new tool, and MCP keeps the smoke test only from
  [ADR-0028](0028-portfolio-presidency.md). There is no new runtime dependency and no SDK
  ([ADR-0007](0007-distribution-git-install.md)). Tracked `AGENTS.md` is never overwritten
  ([ADR-0003](0003-diff-first-staging-lifecycle.md)); any extra instruction stays in a
  claim-local `.anvil/agent-prompt.md`, as the existing launcher already does.

### Closed exception to ADR-0025

A confirmation-gated order POST on the Office listener, and only that listener, is a
deliberate, narrow exception to ADR-0025's rule against write actions and commands from
HTTP. It is effective only when a later slice enables Phase C. It is not a generic command
route, does not permit portfolio Claim, Verify or Ship, and does not relax the Host, Origin,
cookie, CSP or body rules. Phase A and Phase B add no POST and no write. ADR-0026 and its
three Work actions are untouched.

### Threat model

| Attacker or failure | Control |
|---|---|
| Other local web pages or forms | Require the Office session, exact Origin-to-Host equality, strict JSON, a bounded body and a one-use confirmation plus write token; a missing or foreign Origin is refused. SameSite=Strict is defence in depth, not the only check. |
| DNS rebinding | Bind only to loopback; allow only the listener's exact `127.0.0.1` or `localhost` Host and port; bind Origin to the actual request Host; no CORS. |
| Other local users or processes | Per-process random session token, a separate single-order write token, terminal confirmation and a protected private receipt store. Do not put tokens in page JavaScript or logs, and do not log credentials. |
| Malicious repository or issue text | Treat it as inert, untrusted context, never as authorization. It cannot choose a slot, claim, URL, command, runner, tool or permission; render and quote it as text, with the target held server-side. |
| Prompt injection | Do not use "ignore instructions" prompt text as a sandbox. Enforce filesystem, tool, credential and network limits, or leave Phase C off. Never use `--auto`. |
| Replay or duplicate POST | A short-lived, single-use confirmation and write token bound to the target and exact instruction, consumed before spawn; a durable receipt written before launch; no automatic retry after an ambiguous failure. |
| Swapped slot, claim or worktree | An opaque server-issued selection, plus revalidation of the pinned slot identity, canonical root, claim registry membership, branch, issue and worktree identity at submit and immediately before spawn; fail closed on any change. |
| Concurrent dispatch or an already-running agent | A per-claim dispatch lock, one order in flight globally and per claim, and a refusal when liveness is alive or unknown. |

The residual is explicit: browser authentication proves possession of a browser session, not
personal identity or human approval, and this design does not defend against another process
running with the same user's privileges. Those limits are why dispatch is opt-in, why the
terminal confirmation and receipt are required, and why Phase C remains off until its tests
pass.

## Consequences

- The shipped phases keep the Office read-only. A copy never starts an agent, and "copied"
  is never shown as submission or launch.
- If Phase C is later enabled, the Office gains a real action surface. That raises the cost
  of a mistake, so it carries stronger confirmation, target binding, audit and lifecycle
  obligations than a read-only view; failure of any gate keeps it off.
- Dispatch without an interactive terminal is impossible by design. A headless or remote
  Office can still prepare a copy, but it cannot launch.
- The receipt store adds another private local store to manage. It is an audit record, not a
  transcript, not verification, and not a second source of claim status.
- `crew status` remains the result surface. It can report an agent as alive, not running or
  unknown; the design does not upgrade any of those into proof of completion.
- ADR-0025's read-only policy and ADR-0026's three Work actions are unchanged. The exception
  is exactly one Office order route, and only after a later enabling decision.

## Testing

- Phase A determinism fixtures: the same supported question and snapshot generation return
  the same sourced answer; missing or degraded data stays unknown; asking starts no process,
  calls no model, writes no log and refreshes nothing.
- Phase B tests: the exact repo, issue, claim and prompt are shown before copy; cancel does
  nothing; the result says "copied" and never "submitted" or "launched"; no POST or launch
  occurs; the Work view still has exactly its three ADR-0026 actions, unchanged.
- Dispatch fixtures reject the following before any spawn: a fourth checkout, a cross-repo
  issue URL, a swapped worktree, a stale or replayed confirmation, raw target or command
  fields, a foreign Host, and a missing or foreign Origin.
- One confirmation produces exactly one order and exactly one receipt. If the receipt cannot
  be written, nothing launches. The spawn seam observes no call in either failure case.
- A fake `opencode` executable and an injected spawn seam cover argv and cwd: no `--dir`,
  `--worktree` or `--auto`, and the claim worktree is the child's cwd. Windows and POSIX
  quoting and spawn paths are both tested.
- Version detection refuses anything other than OpenCode v2.3.0 before spawn.
- Outcome tests distinguish refusal, permission wait, timeout, cancellation and completion.
  Shutdown and restart reconcile an unfinished order as `unknown`, never as success, and no
  automatic retry follows an ambiguous outcome.
- Hostile prompt-injection fixtures in issue and repository text cannot widen scope, choose a
  slot, claim, command, runner, tool or permission, or change the exact instruction the
  operator confirmed.
- An opt-in smoke test runs against real OpenCode v2.3.0 in a disposable claim. Routine tests
  need no live account or network.

This ADR is accepted with these tests as the bar for any implementation PR. A PR that cannot
demonstrate them does not enable Phase C.

## PR plan

1. This PR: the ADR only. `Refs #114`. No code, route, test or fixture changes.
2. Slice 1: Phase A, deterministic cache-only questions, with its fixtures.
3. Slice 2: Phase B, the manual preview and copy hand-off, with its preview, copy, cancel and
   unchanged Work-action tests.
4. Phase C: not scheduled by this ADR. It starts only after every gate and test above passes
   and a separate ADR or PR makes the enabling decision. That change must not enable dispatch
   by default.

## Alternatives rejected

- **`opencode serve` or the SDK from the browser.** It makes the browser an agent client,
  needs CORS and a credential in page scope, and bypasses the Office auth and fixed dispatch.
- **An SDK runtime dependency.** It violates ADR-0007's zero-dependency distribution and
  would put the agent runtime inside the dashboard process.
- **`crew up --launch` as an inbox.** It creates and launches only new claims in that
  invocation. It is not an existing-claim hand-off and would silently create work.
- **The stale `--dir` argv.** OpenCode v2.3.0 does not accept `--dir` on `run`; the claim
  worktree is already the child's cwd. Keeping it would fail or mislead.
- **Transcript tails from the OpenCode database or a time window.** Both read private
  storage or attribute a session by guess, and both turn a sample into a claimed transcript.
  `crew status` is the result.
- **Reusing ADR-0026's `/api/action` for the Office.** That route is single-repo and its
  closed set is the three Work actions. Adding an agent launch there widens a different
  listener and ignores ADR-0026's boundary.
- **Reusing the read cookie as the only write authority.** A browser session is not approval.
  A separate single-order write token plus terminal confirmation bounds the order.
- **In-page-only confirmation.** A page can confirm a click but cannot prove that a person at
  the machine approved a specific order. The CLI terminal is the approval point, and no TTY
  means no dispatch.
- **Dispatch by default.** It would make an accidental or forged POST enough on a machine
  whose containment may not be enforceable. Opt-in and fail-closed are the only acceptable
  default.
- **A repository- or browser-selected agent or model.** The repository and issue are
  untrusted. Selecting the runner or model from them lets content widen its own authority;
  both are fixed in the CLI.
