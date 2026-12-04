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
server-side launch, and no repository write. Clipboard mutation is the only intended local
side effect of Phase B: copying creates no persistent log or audit receipt and stores nothing
server-side. Cancel does nothing. The page reports the result as "copied", never "submitted",
"sent" or "launched", because the office cannot attest that the text was pasted, submitted or
left unchanged.

The desk shows only `crew status` facts. The Work view keeps exactly its three ADR-0026
actions, unchanged.

### Phase C: dispatch, disabled by this ADR

Phase C is dispatch. This ADR does not enable it. The constraints below are gates for a
later slice, not a description of current behaviour. Whether dispatch is a queue worker
consumed by a CLI process or a direct CLI-owned supervised spawn is chosen by the later
enabling ADR or PR; this ADR selects neither. The pending-order, terminal-confirmation and
receipt flow below is the required shape for either choice. The browser calling the OpenCode
API is never permitted.

- **Targets.** Only fixed, named, validated Office slots and existing registered claim
  worktrees are eligible. The issue must belong to the slot's own repository. The browser
  sends an opaque, server-issued selection id plus bounded order text; it never sends a
  path, URL, command, runner, repository or session id. Unknown fields and raw target or
  command fields are refused, not ignored.
- **Revalidation.** The selection binds server-side to the snapshot generation, slot
  identity, canonical root, claim key, branch, a captured per-instance worktree identity and
  issue. Because the claim registry persists no stable worktree instance id, Phase C must
  capture one at selection: the worktree's Git administrative directory (the per-worktree Git
  directory Git reports), its filesystem device and inode where the host exposes them, and
  the claim's recorded creation marker. Everything is re-validated on submit and again
  immediately before spawn, under the cross-process per-claim lock defined under *Limits and
  lifetime*, by comparing that captured identity.
  Refuse if the agent is alive or liveness is unknown, or if the root, branch, claim or
  worktree identity changed. Fail closed when the identity cannot be captured or compared;
  path-and-branch equality alone is not enough for dispatch. Do not retarget silently; a
  change requires a fresh selection and a fresh terminal confirmation.
- **Listener and pending order.** The POSTs live on the isolated Office listener with
  Office-only auth. No token or cookie is forwarded between listeners. The order-creation POST
  creates only a `PENDING` order; it does not launch. A `PENDING` order is known not to have
  launched: it expires or is cancelled and is never recorded as `unknown`. Only after terminal
  confirmation and revalidation is the order marked `DISPATCHED`; if a spawn has begun and
  its outcome cannot be established, it is marked `DISPATCHED-UNCERTAIN` and recorded as
  `unknown`.
- **Terminal confirmation.** Launch requires typed confirmation in the terminal that started
  `anvil dashboard --office`, in the same process session. No interactive TTY means no
  dispatch. Before prompting, the terminal must print the exact repository, issue,
  claim/worktree and instruction that will be used, so the operator sees what they are
  approving. After the typed confirmation, and again immediately before spawn, the CLI
  revalidates the selection and target. The confirmation is single-use, is bound to the
  selection and the exact instruction, and expires on timeout or on any target or snapshot
  change.
- **POST protections.** Keep the loopback bind and an exact Host allowlist:
  `127.0.0.1:<port>` and `localhost:<port>` for the listener's own port. The request `Host`
  must be one of those exact serialized loopback authorities with the listener's port.
  Phase C's POST check is deliberately stricter than the current GET/HEAD check in
  [`packages/dashboard/src/office-server.ts`](../../packages/dashboard/src/office-server.ts)
  (lines 115-118), which lowercases both Origin and Host before comparing. The POST compares
  the exact serialized string `http://<request Host>` case-sensitively, after requiring the
  Host itself to be one of those exact allowed loopback authorities; it does not independently
  parse or normalize the Origin. Reject a missing, malformed or `null` Origin, an Origin with
  a path, query or fragment, a different scheme or port, any case difference, or a foreign
  host. Require the HttpOnly
  `SameSite=Strict` session cookie, a strict JSON content type, and a bounded strict-UTF-8
  body of at most 8 KiB (a starting value; see *Values the enabling decision sets*). Reject
  duplicate security headers rather than resolving them to one value. When `Sec-Fetch-Site`
  is present, require `same-origin`. There is no CORS or CSP widening.
- **Session, confirmation token, write token and terminal approval.** Phase C uses this
  request sequence, all on the Office listener; none of it launches:
  1. The order-preview GET response carries the one-use preview confirmation token.
  2. The acceptance POST consumes that token and returns the single-order write token. It
     creates nothing and cannot launch.
  3. The order-creation POST presents the write token and creates exactly one `PENDING`
     order. It consumes the write token and cannot launch.
  4. Typed terminal approval alone moves that `PENDING` order to launch.

  The four things below are distinct, and none is interchangeable with another:
  - **Session cookie.** The existing HttpOnly `SameSite=Strict` Office session cookie
    authenticates reads and is re-checked on both POSTs. The server issues it at startup, the
    browser transports it automatically as a cookie, it is bound to the listener's process
    session, and it is revoked when that session ends. It is never sufficient for a POST on
    its own; it proves only that the request comes from a browser holding the read session.
  - **One-use POST confirmation token.** The server issues this token in the response that
    renders the order preview. The page keeps it only in memory for that preview and sends it
    in a dedicated request header (not in the URL, not in a cookie, not logged). It is bound
    to the selection id, the snapshot generation, the exact instruction digest and the cookie
    session. It is single-use: it is consumed by the acceptance POST, and it expires on
    timeout or on any change to the selection, snapshot, instruction or cookie session. It
    authorizes exactly that acceptance POST and nothing else: it creates no order, cannot
    launch, and cannot be reused, replayed or moved to another selection, snapshot,
    instruction or session. It is not the terminal approval.
  - **Single-order write token.** The acceptance POST returns this separate, short-lived
    token, and the page sends it in its own request header. It is bound to the accepted
    selection and the one pending order it may create. It expires after a starting lifetime
    of 60 seconds (see *Values the enabling decision sets*). It is consumed when the
    order-creation POST creates that `PENDING` order, or on expiry, or on any target or
    snapshot change. It authorizes creating that one `PENDING` order, never a launch or a
    second order, and it is not the terminal approval.
  - **Typed terminal approval.** The operator types this in the terminal that started
    `anvil dashboard --office`, in the same process session. It is a separate human step,
    bound to the selection and the exact instruction, and it alone moves a `PENDING` order to
    launch. It is not a token the browser can supply, and no browser value can stand in for
    it.

  Neither browser token is the terminal approval: the acceptance POST creates nothing, and
  the order-creation POST can at most create a `PENDING` order. The read cookie alone is
  never the write authority.
- **Opt-in.** Dispatch is enabled only by a session-only startup flag. It is off by default.
  No `office.json` value and no repository value can enable it.
- **Agent, model and launch.** The agent and model are fixed in the CLI, never selected by
  the browser or the repository. The launch runs `opencode run` only, in the existing claim
  worktree as the child's cwd, and never with `--auto`, `--worktree` or `--dir`. Only
  OpenCode v2.3.0 is supported: the CLI detects the version and refuses any other. Dispatch
  is CLI-owned and fixed; the browser never contacts OpenCode, and there is no
  `opencode serve` or SDK path.
- **Content and containment.** Operator text is small and bounded: the instruction is at
  most 2,000 Unicode characters and 4 KiB in UTF-8 (starting values; see *Values the
  enabling decision sets*). Issue and repository text is inert, untrusted data, quoted with
  provenance. Text cannot set authority fields: the target, tools, permissions, credentials
  and network policy are fixed server-side and in the CLI, and the text is never treated as
  the operator's order. Text may still influence a model, so prompt wording is not
  containment. Require independently enforced filesystem, tool, credential and network
  restrictions, demonstrated per supported platform, or leave Phase C off. The OpenCode
  v2.3.0 and platform capability check is an implementation gate, not a prompt.
- **Audit receipt.** The receipt lives in a protected user-owned store following the
  ADR-0019 pattern: owner-only, with no symlinks or junctions, outside every checkout, and
  never in the repository or the release tarball. It records the order id, target, time, an
  instruction digest, the confirmation and the outcome. It records no credentials,
  transcripts or ticket bodies, and retention is bounded. Exactly one receipt exists per
  order. It is created durably and create-only before spawn as a `PENDING-APPROVED` /
  `LAUNCHING` record; the final outcome is then appended or updated atomically. If that final
  update fails or the outcome is ambiguous, the order stays `DISPATCHED-UNCERTAIN` / `unknown`
  and is never reported as success. If the pre-spawn receipt cannot be written, nothing
  launches.
- **Limits and lifetime.** One dispatch may be in flight globally and one per claim. Both
  limits are coordinated across processes through the protected store: an OS-level exclusive
  lock or an exclusive-create lock file, keyed by canonical claim identity, held from the
  revalidation step until the order outcome is recorded, including `DISPATCHED-UNCERTAIN`.
  The global limit uses the same store. Never auto-release a stale lock while the recorded
  child may still be running. Apply the runtime and output caps chosen by the enabling
  decision (see *Values the enabling decision sets*) and never retry automatically. Capture
  the child's output up to the output cap; on reaching it, cancel the process tree, mark the
  output truncated with a visible marker, and record the outcome as `cancelled` (`output-cap`),
  not success. Phase C's child is supervised by the CLI that took the confirmation, not
  detached like the existing new-claim launcher. On graceful shutdown the CLI cancels the
  process tree and records the order as `cancelled` when cancellation is confirmed, otherwise
  as `DISPATCHED-UNCERTAIN` with outcome `unknown`. On restart, a `PENDING` order stays
  known-not-launched and expires; a `DISPATCHED` or `DISPATCHED-UNCERTAIN` order is reconciled
  against recorded process liveness, and an unresolved child prevents any automatic retry.
  Clearing an unresolved order requires a fresh selection, POST confirmation token, write
  token and terminal confirmation. Never claim success. Cancellation is reported as
  cancellation, not completion.
- **Results and non-goals.** The desk and results show `crew status` only. Do not read the
  OpenCode session database ([ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md)), show
  live transcript bubbles, or present agent-written summaries. LLM output is never presented
  as a CLI fact ([ADR-0001](0001-deterministic-cli-agent-reasons.md)). There is no MCP
  exposure: no new tool, and MCP keeps the smoke test only from
  [ADR-0028](0028-portfolio-presidency.md). There is no new runtime dependency and no SDK
  ([ADR-0007](0007-distribution-git-install.md)). Tracked `AGENTS.md` is never overwritten
  ([ADR-0003](0003-diff-first-staging-lifecycle.md)). Any extra instruction uses an
  order-specific, no-clobber prompt artifact inside the claim, created exclusively and
  refused if the destination already exists; it never overwrites the fixed
  `.anvil/agent-prompt.md` or a tracked `AGENTS.md`, and a prior prompt is preserved.

### Values the enabling decision sets

The 60-second write-token lifetime, the 8 KiB request-body cap, and the 2,000-character / 4 KiB
instruction cap are starting values proposed for the enabling ADR or PR, not maintainer
decisions. That decision sets the final token lifetime, body cap, instruction cap, runtime cap
and output cap. The gates above and below do not depend on those specific numbers.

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
| Other local web pages or forms | Require the Office session cookie, the case-sensitive exact serialized `Origin` `http://<request Host>` from an allowed loopback Host and port, strict JSON, a bounded body, a one-use POST confirmation token and a separate single-order write token; a missing, malformed, `null` or foreign Origin is refused. SameSite=Strict is defence in depth, not the only check. |
| DNS rebinding | Bind only to loopback; allow only the listener's exact `127.0.0.1` or `localhost` Host and port; require the Host to be one of those exact allowed authorities, then compare Origin case-sensitively to the literal serialized `http://<request Host>`; no CORS. |
| Other local users or processes | Per-process random session cookie, a one-use POST confirmation token, a separate single-order write token, typed terminal confirmation and a protected private receipt store. The confirmation and write tokens travel only in request headers and are never stored in page JavaScript beyond the in-memory preview, never placed in URLs and never logged; do not log credentials. |
| Malicious repository or issue text | Treat it as inert, untrusted context, never as authorization. It cannot choose a slot, claim, URL, command, runner, tool or permission; render and quote it as text, with the target held server-side. |
| Prompt injection | Do not use "ignore instructions" prompt text as a sandbox; text may influence the model even when it cannot set authority fields. Enforce filesystem, tool, credential and network limits independently on each supported platform, or leave Phase C off. Never use `--auto`. |
| Replay or duplicate POST | A one-use POST confirmation token and a separate single-order write token, each with its own binding and consumption: the confirmation token is bound to the selection, snapshot generation, instruction digest and cookie session and is consumed by the acceptance POST, which creates nothing and returns the write token; the write token is bound to the accepted selection and is consumed when the order-creation POST creates exactly one `PENDING` order, on expiry, or on any target or snapshot change. The typed terminal approval is a separate single-use human step that no browser value can satisfy. A durable pre-spawn receipt is created before launch, and a failed or ambiguous outcome update leaves the order uncertain. No automatic retry after an ambiguous failure. |
| Swapped slot, claim or worktree | An opaque server-issued selection, plus revalidation of the pinned slot identity, canonical root, claim registry membership, branch, issue and captured per-instance worktree identity at submit and immediately before spawn; fail closed on any change, including when the identity cannot be captured. |
| Concurrent dispatch or an already-running agent | A cross-process per-claim dispatch lock in the protected store, one order in flight globally and per claim, and a refusal when liveness is alive or unknown. |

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
  occurs; copying writes no persistent log or audit receipt, so clipboard mutation is the
  only local side effect; the Work view still has exactly its three ADR-0026 actions,
  unchanged.
- Dispatch fixtures reject the following before any spawn: a fourth checkout, a cross-repo
  issue URL, a swapped worktree, raw target or command fields, a foreign Host, duplicate
  security headers, and a cross-site `Sec-Fetch-Site`; a same-origin `Sec-Fetch-Site` is
  accepted. A body over the configured body cap (starting value 8 KiB), an instruction over
  2,000 Unicode characters or 4 KiB in UTF-8, and invalid UTF-8 are all refused before parse
  or spawn.
- POST token tests follow the two-POST sequence. The preview confirmation token is issued by
  the preview response and accepted only by the acceptance POST: a missing, expired or
  replayed token, or one whose selection id, snapshot generation, instruction digest or cookie
  session does not match, is refused independently; a valid token is consumed on first use.
  The acceptance POST creates no order and cannot launch or return a write token for any other
  selection. Both tokens travel in request headers, never in the URL, and are never logged.
- For the single-order write token, only the order-creation POST accepts it: a missing,
  expired (including one older than the 60-second starting lifetime) or replayed token, or one
  bound to a different selection or pending order, is refused independently; a valid token is
  consumed when exactly one `PENDING` order is created, or on expiry, or on any target or
  snapshot change. The preview token is not accepted on the order-creation POST, and the write
  token is not accepted on the acceptance POST.
- No browser-supplied value can stand in for the typed terminal approval: a request carrying
  the session cookie, a valid confirmation token and a valid write token still creates only a
  `PENDING` order through the two POSTs, and launch still requires the typed terminal
  confirmation.
- Origin tests cover the POST's exact serialized string `http://<request Host>` for each
  allowed loopback Host with the listener's port, compared case-sensitively after the Host
  itself is required to be one of those exact allowed authorities. They reject a missing,
  malformed or `null` Origin, an Origin with a path, query or fragment, a different scheme, a
  mismatched port, a foreign host, a duplicate Origin header, and a mixed-case Origin or Host
  that the current lowercasing GET/HEAD check would accept. They do not claim the current
  read-side code already enforces the POST check.
- A same-path, same-branch worktree replacement after selection is refused at submit and
  immediately before spawn by the captured worktree Git administrative-directory identity
  and creation marker; dispatch fails closed when that identity cannot be captured or
  compared, and path-and-branch equality alone never authorizes a spawn.
- One confirmation produces exactly one order and exactly one receipt. The receipt is a
  durable create-only pre-spawn record in `PENDING-APPROVED` / `LAUNCHING`; the final outcome
  is appended or updated atomically after spawn. If the pre-spawn write fails, nothing
  launches and the spawn seam observes no call. If the final write fails or the outcome is
  ambiguous, the order remains `DISPATCHED-UNCERTAIN` / `unknown`, never success, and no second
  receipt is created. The terminal prints the exact repository, issue, claim/worktree and
  instruction before prompting.
- The prompt artifact is order-specific and no-clobber: an existing destination is refused,
  a colliding order cannot overwrite `.anvil/agent-prompt.md` or a tracked `AGENTS.md`, and a
  prior prompt is byte-for-byte preserved.
- A fake `opencode` executable and an injected spawn seam cover argv and cwd: no `--dir`,
  `--worktree` or `--auto`, and the claim worktree is the child's cwd. Windows and POSIX
  quoting and spawn paths are both tested. A supervised dispatch test proves the Phase C
  child is not detached and that graceful shutdown cancels its process tree. Output-cap tests
  prove captured output is bounded, the truncation marker is visible, and reaching the cap
  cancels the process tree and records `cancelled` (`output-cap`) rather than success.
- Two competing Office processes cannot both hold the canonical claim's cross-process lock or
  dispatch against the same claim; the second is refused or waits, and the global limit is
  shared through the store. A claim or worktree mutation during the hold is refused before
  spawn, and the lock is held until the outcome, including `DISPATCHED-UNCERTAIN`, is
  recorded. A stale lock is not auto-released while the recorded child may still run.
- Version detection refuses anything other than OpenCode v2.3.0 before spawn. The
  implementation gate records the v2.3.0 and per-platform capability check, and Phase C stays
  off on any platform where independently enforced filesystem, tool, credential and network
  restrictions cannot be demonstrated.
- Outcome tests distinguish refusal, permission wait, timeout, cancellation and completion.
  A `PENDING` order that expires or is cancelled is known not to have launched and is never
  recorded as `unknown`; only a `DISPATCHED` order with an ambiguous spawned outcome becomes
  `DISPATCHED-UNCERTAIN` / `unknown`. Shutdown and restart reconcile a dispatched-but-
  uncertain order as `unknown`, never as success; an unresolved child prevents automatic
  retry and requires a fresh selection, POST confirmation token, write token and terminal
  confirmation.
- Hostile prompt-injection fixtures in issue and repository text cannot set authority
  fields: they cannot choose a slot, claim, command, runner, tool, permission, credential or
  network policy, or change the exact instruction the operator confirmed. The same fixtures
  are run with a model that is assumed to be influenced by the text, to prove the limits hold
  independently of prompt wording.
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
  A separate one-use POST confirmation token, single-order write token and typed terminal
  confirmation bound the order.
- **In-page-only confirmation.** A page can confirm a click but cannot prove that a person at
  the machine approved a specific order. The CLI terminal is the approval point, and no TTY
  means no dispatch.
- **Dispatch by default.** It would make an accidental or forged POST enough on a machine
  whose containment may not be enforceable. Opt-in and fail-closed are the only acceptable
  default.
- **A repository- or browser-selected agent or model.** The repository and issue are
  untrusted. Selecting the runner or model from them lets content widen its own authority;
  both are fixed in the CLI.
