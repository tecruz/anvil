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
Phase A adds no POST and performs no writes at all.

### Phase B: manual hand-off

Phase B is manual hand-off. For a validated slot and an existing registered claim, the
office shows the exact repo, issue, claim and prompt before the operator copies it. The
issue shown is one the slot's own repo owns. The prompt names the claim and its branch and
worktree, so the operator can see where it will be pasted. The browser preview renders all
untrusted issue and repository text strictly as text (`textContent`, never markup).

The hand-off is copy only. The preview and copy start no child process and call no model.
Copying is a browser-local action: it creates no Anvil-side server, repository, filesystem or
audit writes, and no server-side launch. Clipboard mutation is the intended side effect. The
"no log" claim applies to Anvil only: copying creates no persistent Anvil log or audit
receipt and stores nothing server-side; it makes no promise about OS or browser clipboard
history. Cancel does nothing. The page reports the result as
"copied", never "submitted", "sent" or "launched", because the office cannot attest that the
text was pasted, submitted or left unchanged.

The desk shows only `crew status` facts. The Work view keeps exactly its three ADR-0026
actions, unchanged.

### Phase C: dispatch, disabled by this ADR

Phase C is dispatch. This ADR does not enable it. The constraints below are gates for a
later slice, not current behaviour. Whether dispatch is a queue worker consumed by a CLI
process or a direct CLI-owned supervised spawn is chosen by the later enabling decision; this
ADR selects neither. The pending-order, typed terminal approval and receipt flow is required
for either choice. The browser calling the OpenCode API is never permitted.

- **Targets.** Only fixed, named, validated Office slots and existing registered claim
  worktrees are eligible. The issue must belong to the slot's own repository. The browser
  sends an opaque, server-issued selection id plus bounded order text; it never sends a
  path, URL, command, runner, repository or session id. Unknown fields and raw target or
  command fields are refused, not ignored.
- **Revalidation.** The selection binds server-side to the snapshot generation, slot
  identity, canonical root, claim key, branch, issue and a captured per-instance worktree
  identity. The claim's `createdAt` identifies the claim, not the worktree instance, and the
  registry's `worktreeId` is the recorded `HEAD` value, not a stable instance id. The enabling
  decision must name an identity that demonstrably changes when a worktree is deleted and
  recreated at the same path and branch and prove it on each supported platform; dispatch fails
  closed wherever it cannot be verified, because path-and-branch equality is not enough.
  Everything is re-validated on submit and immediately before spawn, under the cross-process
  per-claim lock in _Limits, lock and crash recovery_, against that captured identity. Refuse if
  the agent is alive or liveness is unknown, or if the root, branch, claim or worktree changed.
  Never retarget silently; a change requires a fresh selection and a fresh typed terminal
  approval.
- **Listener and durable order state.** The POSTs live on the isolated Office listener with
  Office-only auth; no token or cookie crosses listeners. The order-creation POST creates only
  a durable `PENDING` order and cannot launch; storing it in the protected store lets it expire
  at the finite pending-order expiry set by the enabling decision, or be cancelled across a
  restart without ever becoming `UNKNOWN`. Order states and transitions are defined here,
  once, separately from the receipt:
  - `PENDING → EXPIRED | CANCELLED | LAUNCH-APPROVED`. `EXPIRED` (including on restart) and
    pre-launch `CANCELLED` are terminal outcomes with no launch receipt.
  - `LAUNCH-APPROVED → REFUSED` is a direct pre-spawn terminal transition for any refusal
    before a spawn, including `receipt-write-failed`. It has no launch receipt when the
    refusal precedes receipt creation; a refusal after the receipt was durably created (for
    example a known spawn failure that launched no child) keeps that receipt and finalizes
    it as `REFUSED`.
  - `LAUNCH-APPROVED → DISPATCHED-UNCERTAIN → one terminal outcome: COMPLETED | REFUSED |
    TIMED-OUT | CANCELLED-RUNNING | UNKNOWN`. Only typed terminal approval and revalidation
    reach `LAUNCH-APPROVED`; `DISPATCHED-UNCERTAIN` covers only outcomes where a spawn may
    have occurred, including a confirmed spawn whose outcome is not yet recorded, as well as
    an unestablished spawn outcome.
- **Typed terminal approval and rendering.** Launch requires typed confirmation in the terminal
  that started `anvil dashboard --office`, in the same process session; no interactive TTY
  means no dispatch. Before prompting, the terminal prints the exact repository, issue,
  claim/worktree and instruction that will be used, rendering every untrusted field and the
  instruction terminal-safely: control and bidirectional/invisible characters are escaped
  unambiguously so the operator reviews exactly what is approved. The CLI revalidates after
  approval and again immediately before spawn; the approval is single-use, bound to the
  selection and exact instruction, and expires on timeout or any change to the selection,
  instruction, target or snapshot.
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
  body of at most 8 KiB (a starting value; see _Values the enabling decision sets_). Reject
  duplicate security headers rather than resolving them to one value. When `Sec-Fetch-Site`
  is present, require `same-origin`. There is no CORS or CSP widening.
- **Session cookie, one-use preview confirmation token, single-order write token and typed
  terminal approval.** Phase C uses this request sequence, all on the Office listener; none of
  it launches:
  1. The order-preview GET response carries the one-use preview confirmation token.
  2. The acceptance POST consumes that token and returns the single-order write token. It
     creates nothing and cannot launch.
  3. The order-creation POST presents the write token and creates exactly one `PENDING`
     order. It consumes the write token and cannot launch.
  4. Typed terminal approval alone moves that `PENDING` order to launch.

  In acceptance criterion 3, "one confirmation" means this typed terminal approval: one
  approval whose receipt is durably created yields exactly one launch and one receipt. A
  pre-spawn receipt-write failure is refused before launch and yields neither. The
  order-creation POST only creates a `PENDING` order.

  The four things below are distinct, and none is interchangeable with another:
  - **Session cookie.** The existing HttpOnly `SameSite=Strict` Office session cookie
    authenticates reads and is re-checked on both POSTs. The server generates the token at
    startup and sets the cookie during the startup-URL exchange; the cookie is a bearer
    credential proving possession of the session secret, which another client could present,
    not proof of a browser. It is bound to the listener's process session. Stopping the
    listener makes the token and cookie unusable; it does not delete the browser's cookie. It
    is never sufficient for a POST on its own.
  - **One-use preview confirmation token.** The server issues this token in the response that
    renders the order preview. The page keeps it only in memory for that preview and sends it
    in a dedicated request header (not in the URL, not in a cookie, not logged). It is bound
    to the selection id, the snapshot generation, the exact instruction digest and the cookie
    session. It is single-use: it is consumed by the acceptance POST, and it expires after the
    finite preview-token lifetime set by the enabling decision, or on any change to the
    selection, snapshot, instruction or cookie session. It authorizes exactly that acceptance
    POST and nothing else: it creates no order, cannot launch, and cannot be reused, replayed
    or moved to another selection, snapshot, instruction or session. It is not the typed
    terminal approval.
  - **Single-order write token.** The acceptance POST returns this separate, short-lived
    token, and the page sends it in its own request header. It is bound to the accepted
    selection (including its target), the accepted instruction digest and the cookie session,
    and to the one pending order it may create. It expires after the configured final
    write-token lifetime (see _Values the enabling decision sets_; the 60-second starting
    value is not final). It is consumed when the order-creation POST creates that `PENDING`
    order, or on expiry, or on any change to the selection, target, snapshot, instruction or
    cookie session. It authorizes creating that one `PENDING` order, never a launch or a
    second order, and it is not the typed terminal approval.
  - **Typed terminal approval.** The operator types this in the terminal that started
    `anvil dashboard --office`, in the same process session. It is a separate human step,
    bound to the selection and the exact instruction, and it alone moves a `PENDING` order to
    launch. It is not a token the browser can supply, and no browser value can stand in for
    it.

  Neither browser token is the typed terminal approval: the acceptance POST creates nothing,
  and the order-creation POST can at most create a `PENDING` order. The read cookie alone is
  never the write authority.
- **Opt-in.** Dispatch is enabled only by a session-only startup flag. It is off by default.
  No `office.json` value and no repository value can enable it.
- **Agent, model and launch.** The agent and model are fixed in the CLI, never selected by
  the browser or the repository. The launch runs `opencode run` only, in the existing claim
  worktree as the child's cwd, and never with `--auto`, `--worktree` or `--dir`. Only
  OpenCode v2.3.0 is supported: the CLI detects the version and refuses any other. Dispatch
  is CLI-owned and fixed; the browser never contacts OpenCode, and there is no
  `opencode serve` or SDK path.
- **Content and containment.** Operator text is bounded: at most 2,000 Unicode characters and
  4 KiB in UTF-8 (starting values; see _Values the enabling decision sets_). Issue and
  repository text is inert, untrusted data, quoted with provenance. Text cannot set authority
  fields: the target, tools, permissions, credentials and network policy are fixed server-side
  and in the CLI, and the text is never the operator's order. Text may still influence a model,
  so prompt wording is not containment. Phase C must isolate OpenCode project/user
  configuration, plugins, MCP and the inherited environment: the CLI launches with a controlled
  environment and configuration it owns, and hostile project configuration must not change
  tools, permissions, credentials, network or agent. Independently enforced filesystem, tool,
  credential and network restrictions must be demonstrated per platform, or Phase C stays off.
- **Audit receipt.** The receipt lives in a separate order and receipt store that follows
  ADR-0019's protections (owner-only, no links, outside every checkout); its path is chosen by
  the enabling decision, and it is not the setup-approval store. It is never in the repository
  or release tarball. It records the order id, target, time, an instruction digest, the typed
  terminal approval and the outcome; no credentials, transcripts or ticket bodies, and bounded
  retention. Exactly one receipt per order whose receipt was durably created applies from
  `LAUNCH-APPROVED` onward: an `EXPIRED`, pre-launch `CANCELLED` or `REFUSED` order refused
  before receipt creation has no launch receipt; a `REFUSED` order refused after receipt
  creation retains and finalizes its receipt. The receipt is created durably and create-only before spawn; the
  final outcome is appended or updated atomically. A failed update or ambiguous outcome leaves
  the order `DISPATCHED-UNCERTAIN` / `UNKNOWN`, never success. A failed pre-spawn write launches
  nothing: the order ends directly `REFUSED` (`receipt-write-failed`) and never enters
  `DISPATCHED-UNCERTAIN`, so the exactly-one-receipt guarantee applies only to orders whose
  receipt was durably created.
- **Limits, lock and crash recovery.** One dispatch may be in flight globally and one per
  claim, coordinated across processes through the protected store with a shared lock protocol
  defined by the enabling decision: an OS-level exclusive lock or exclusive-create lock file,
  keyed by canonical claim identity, held from revalidation until the outcome is recorded, or,
  for an order left `DISPATCHED-UNCERTAIN` / `UNKNOWN`, until a separate resolution record
  exists; the global limit uses the same store. Every Anvil operation that can launch against,
  release, remove or otherwise invalidate a selected claim or worktree must honour that
  coordination; dispatch stays off until those operations are covered and
  tested racing a dispatch. This binds cooperating Anvil processes only; same-user
  non-cooperating processes remain the residual. Never auto-release a stale lock while the
  recorded child may still run. Apply the runtime and output caps chosen by the enabling
  decision and never retry automatically. Capture output up to the cap; on reaching it, cancel
  the process tree, mark the output truncated, and record `CANCELLED-RUNNING` (`output-cap`),
  not success. The child is supervised, not detached. Graceful shutdown cancels the process
  tree and records `CANCELLED-RUNNING` when confirmed, otherwise `DISPATCHED-UNCERTAIN` /
  `UNKNOWN`, never success or completion.

  The CLI never grants an agent permission. A permission wait is bounded by the runtime cap:
  when the cap is reached, or the run is non-interactive and blocked, the supervisor cancels
  the process tree and records `TIMED-OUT` (`permission-wait`), never waiting indefinitely.
  That classification is allowed only when the structured permission-event contract is
  established and the bounded teardown is positively confirmed. Until the pinned agent's
  contract is verified, production spawning stays gated with a specific unavailable reason,
  even where containment exists; the browser and terminal approval flow remains usable. An
  unconfirmed teardown keeps the order `DISPATCHED-UNCERTAIN` / `UNKNOWN` with its receipt
  header and block, however the stop was triggered.

  Recovery of an approved order that never spawned uses one guarded implementation for
  blocked and blockless orders alike. It validates block ownership, claim identity, child
  evidence, receipt target and instruction identity before resolving anything, never
  releases another order's block, and is idempotent across a crash between finalizing a
  matching pre-spawn `REFUSED` receipt and transitioning the order.

  A crash after spawn but before the PID or outcome is durably recorded leaves the order
  `DISPATCHED-UNCERTAIN`, blocks retry for that claim, and is never treated as not launched.
  Nothing resolves such an order automatically, and no fresh token or typed terminal approval
  can retry it: the claim stays blocked until the operator inspects the claim worktree and
  resolves it with an explicit CLI command run in the terminal. That command appends a separate
  resolution record to the receipt store; it does not rewrite the order, whose terminal outcome
  is and remains `UNKNOWN`, never `COMPLETED` or success. Only that resolution record releases
  the claim's dispatch block and lock, and the block survives restarts until it exists. The
  enabling decision defines that command and its checks, including process checks, and tests
  that the claim stays blocked until then. On restart, durable `PENDING` orders expire at the finite pending-order
  lifetime; every `DISPATCHED-UNCERTAIN` order, including a confirmed spawn whose outcome is
  not yet recorded, is reconciled against recorded liveness, an unresolved child preventing
  automatic retry. These permission-wait and uncertain-recovery defaults are binding floors;
  the enabling decision may refine but not weaken them.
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
decisions. That decision sets the final write-token lifetime, the finite preview-token lifetime,
the finite pending-order expiry, the body cap, instruction cap, runtime cap and output cap.
No expiry may be unbounded. The gates above and below do not depend on those specific
numbers.

### Closed exception to ADR-0025

A confirmation-gated order POST on the Office listener, and only that listener, is a
deliberate, narrow exception to ADR-0025's rule against write actions and commands from
HTTP. It is effective only when a later slice enables Phase C. It is not a generic command
route, does not permit portfolio Claim, Verify or Ship, and does not relax the Host, Origin,
cookie, CSP or body rules. Phase A performs no writes at all; Phase B adds no POST, starts no
child process, calls no model and only mutates the clipboard, with no Anvil-side server,
repository, filesystem or audit writes. ADR-0026 and its three Work actions are untouched.

### Threat model

| Attacker or failure                             | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Other local web pages or forms                  | Require the Office session cookie, the case-sensitive exact serialized `Origin` `http://<request Host>` from an allowed loopback Host and port, strict JSON, a bounded body, a one-use preview confirmation token and a separate single-order write token; a missing, malformed, `null` or foreign Origin is refused. SameSite=Strict is defence in depth, not the only check.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| DNS rebinding                                   | Bind only to loopback; allow only the listener's exact `127.0.0.1` or `localhost` Host and port; require the Host to be one of those exact allowed authorities, then compare Origin case-sensitively to the literal serialized `http://<request Host>`; no CORS.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Other local users or processes                  | Per-process random session secret (a bearer cookie), a one-use preview confirmation token, a separate single-order write token, typed terminal approval and a protected private receipt store. Only the two Phase C browser tokens, the preview confirmation token and the single-order write token, travel in request headers; they are never stored in page JavaScript beyond the in-memory preview, never placed in URLs and never logged. The existing session secret's startup-URL exchange is unchanged and is neither of those two browser tokens; do not log credentials.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Malicious repository or issue text              | Treat it as inert, untrusted context, never as authorization. It cannot choose a slot, claim, URL, command, runner, tool or permission; render it in the browser preview strictly as text and in the terminal with terminal-safe escaping, quoted with provenance, with the target held server-side.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Prompt injection                                | Do not use "ignore instructions" prompt text as a sandbox; text may influence the model even when it cannot set authority fields. Enforce filesystem, tool, credential and network limits independently on each supported platform, and isolate project/user configuration, plugins, MCP and environment, or leave Phase C off. Never use `--auto`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Replay or duplicate POST                        | A one-use preview confirmation token and a separate single-order write token, each with its own binding and consumption: the preview confirmation token is bound to the selection, snapshot generation, instruction digest and cookie session and is consumed by the acceptance POST, which creates nothing and returns the write token; the write token is bound to the accepted selection (including its target), the accepted instruction digest and the cookie session, and is consumed when the order-creation POST creates exactly one `PENDING` order, on expiry, or on any change to the selection, target, snapshot, instruction or cookie session. The typed terminal approval is a separate single-use human step that no browser value can satisfy. A durable receipt is created before launch, and a failed or ambiguous outcome update leaves the order uncertain; a failed pre-spawn receipt write launches nothing and ends the order directly `REFUSED` (`receipt-write-failed`). No automatic retry after an ambiguous failure. |
| Swapped slot, claim or worktree                 | An opaque server-issued selection, plus revalidation of the pinned slot identity, canonical root, claim registry membership, branch, issue and captured per-instance worktree identity at submit and immediately before spawn; the identity must demonstrably change on same-path recreation, and any change or inability to verify it fails closed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Concurrent dispatch or an already-running agent | A cross-process per-claim dispatch lock in the protected store, one order in flight globally and per claim, a shared lock protocol honoured by every Anvil operation that can invalidate or launch against the claim, and a refusal when liveness is alive or unknown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The residual is explicit: the session cookie is a bearer credential proving possession of the
session secret, not a browser, personal identity or human approval, and this design does not
defend against another process running with the same user's privileges. Those limits are why
dispatch is opt-in, why the typed terminal approval and receipt are required, and why Phase C
remains off until its tests pass.

## Consequences

- The shipped phases keep the Office read-only. A copy never starts an agent or child process
  and never calls a model, and "copied" is never shown as submission or launch.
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

> **Implementation status (historical):** Phase C was later enabled by
> [ADR-0033](0033-enabling-office-dispatch.md), which fills in the finite values, the order
> store, the lock protocol and the per-platform containment. That decision does not relax any
> gate recorded here; where the two describe a mechanism differently, this ADR's lifecycle,
> approval and acceptance requirements remain normative.

## Testing

- Phase A determinism fixtures: the same supported question and snapshot generation return
  the same sourced answer; missing or degraded data stays unknown; asking starts no process,
  calls no model, writes no log and refreshes nothing.
- Phase B tests: the exact repo, issue, claim and prompt are shown before copy; cancel does
  nothing; the result says "copied" and never "submitted" or "launched"; no POST, launch,
  child process or model call occurs; copying makes no Anvil-side write, log or audit receipt
  (only the clipboard changes) and promises nothing about OS or browser clipboard history; the
  Work view still has exactly its three ADR-0026 actions.
- Dispatch fixtures reject before any spawn: a fourth checkout, a cross-repo issue URL, a
  swapped worktree, raw target or command fields, a foreign Host, duplicate security headers,
  and a cross-site `Sec-Fetch-Site`; a same-origin `Sec-Fetch-Site` is accepted. A body over
  the configured body cap (starting value 8 KiB), an instruction over 2,000 Unicode
  characters or 4 KiB in UTF-8, and invalid UTF-8 are all refused before parse or spawn.
- POST token tests follow the two-POST sequence. The preview confirmation token is accepted
  only by the acceptance POST: a missing, expired or replayed token, or one whose selection
  id, snapshot generation, instruction digest or cookie session differs, is refused; a valid
  token is consumed on first use. The acceptance POST creates no order and cannot return a
  write token for another selection; both tokens travel in headers, never in URLs or logs.
- For the single-order write token, only the order-creation POST accepts it: a missing,
  expired (including older than the configured final write-token lifetime) or replayed token,
  or one bound to a different selection, pending order, instruction digest or cookie session,
  is refused independently; a changed instruction cannot create an order with the old write
  token. A valid token is consumed when exactly one `PENDING` order is created, or on expiry,
  or on any change to the selection, target, snapshot, instruction or cookie session. Neither
  token is accepted on the other POST.
- Expiry-boundary tests pin each finite lifetime the enabling decision sets: the preview
  confirmation token is accepted immediately before its configured expiry and refused at and
  after it; the write token is accepted immediately before the configured final write-token
  lifetime and refused at and after it; and a `PENDING` order moves to `EXPIRED` at its
  configured pending-order expiry and not before, including across a restart. A write token's
  lifetime never extends an order already created, and an expired write token does not expire
  that order.
- End-to-end exactly-once: replaying or racing the acceptance POST, the order-creation POST or
  the typed terminal approval produces no extra orders, receipts or spawns; one typed terminal
  approval whose receipt is durably created yields exactly one launch and one receipt.
- Receipt-write failure: a failed pre-spawn receipt write launches nothing, spawns no child and
  ends the order directly `REFUSED` (`receipt-write-failed`) with no receipt and no
  `DISPATCHED-UNCERTAIN`.
- No browser-supplied value can stand in for typed terminal approval: the session cookie, a
  valid preview confirmation token and a valid write token still create only a `PENDING` order.
  The
  cookie is tested as a bearer session secret another client could present, not as proof of a
  browser, and stopping the listener makes it unusable.
- Origin tests cover the POST's exact serialized `http://<request Host>` for each allowed
  loopback Host and port, compared case-sensitively after the Host is required to be one of
  those authorities. They reject a missing, malformed or `null` Origin, a path, query or
  fragment, a different scheme, a mismatched port, a foreign host, a duplicate Origin header,
  and a mixed-case Origin or Host accepted by the lowercasing GET/HEAD check; they do not claim
  the read side already enforces the POST check.
- A same-path, same-branch worktree deleted and recreated after selection is refused at submit
  and immediately before spawn by the per-instance identity; dispatch fails closed on any
  platform or filesystem where that identity cannot be captured or compared, and path-and-
  branch equality alone never authorizes a spawn.
- The order state machine is durable and separate from the receipt, with exactly the
  transitions defined above: `PENDING` survives a restart and moves only to `EXPIRED`,
  `CANCELLED` or `LAUNCH-APPROVED`; `EXPIRED` and pre-launch `CANCELLED` have no launch
  receipt; `LAUNCH-APPROVED` either moves directly to `REFUSED` for a refusal before any
  spawn, such as `receipt-write-failed`, with no launch receipt, or leads to
  `DISPATCHED-UNCERTAIN`, which covers only outcomes where a spawn may have occurred,
  including a confirmed spawn whose outcome is not yet recorded, and then exactly one of
  `COMPLETED`, `REFUSED`, `TIMED-OUT`, `CANCELLED-RUNNING` or `UNKNOWN`. The exactly-one-receipt
  guarantee applies only to orders whose receipt was durably created. The receipt is
  create-only before spawn; a failed pre-spawn write launches nothing and ends the order
  `REFUSED` (`receipt-write-failed`) with no receipt; a failed or ambiguous final update leaves
  the order `DISPATCHED-UNCERTAIN` / `UNKNOWN`, never success, with no second receipt.
- The terminal prints the exact repository, issue, claim/worktree and instruction before
  prompting, and renders all untrusted fields and the instruction with unambiguous escaping of
  control and bidirectional/invisible characters; hostile values cannot disguise what is
  approved. The browser preview renders hostile issue and repository markup strictly as text
  (`textContent`, never markup) and cannot inject DOM or script.
- The prompt artifact is order-specific and no-clobber: an existing destination is refused,
  a colliding order cannot overwrite `.anvil/agent-prompt.md` or a tracked `AGENTS.md`, and a
  prior prompt is byte-for-byte preserved.
- A fake `opencode` executable and injected spawn seam cover argv and cwd: no `--dir`,
  `--worktree` or `--auto`, and the claim worktree is the child's cwd, on Windows and POSIX.
  A supervised test proves the child is not detached and graceful shutdown cancels its process
  tree. Output-cap tests prove output is bounded, truncation is visible, and the cap cancels the
  tree and records `CANCELLED-RUNNING` (`output-cap`), not success.
- Two competing Office processes cannot both hold the canonical claim's cross-process lock or
  dispatch against the same claim; the second is refused or waits, and the global limit is
  shared. Every Anvil operation that can launch against, release, remove or otherwise
  invalidate the selected claim or worktree is run racing a dispatch while it holds the lock;
  each honours the shared protocol and is refused, and the lock is held until the outcome,
  including `DISPATCHED-UNCERTAIN` / `UNKNOWN`, or until a separate resolution record exists.
  A stale lock is not auto-released while its child may still run.
- Version detection refuses anything other than OpenCode v2.3.0 before spawn. The
  implementation gate records the v2.3.0 and per-platform capability check, and Phase C stays
  off on any platform where filesystem, tool, credential and network restrictions cannot be
  demonstrated.
- Outcome tests distinguish refusal, permission wait, timeout, cancellation and completion; a
  permission wait records `TIMED-OUT` (`permission-wait`) after the runtime cap, or immediately
  when a non-interactive run is blocked. An `EXPIRED`, pre-launch `CANCELLED` or pre-spawn
  `REFUSED` order is known not to have launched and is never `UNKNOWN`; every order past
  accepted launch whose child may be in flight, including a confirmed spawn whose outcome is
  not yet recorded, is `DISPATCHED-UNCERTAIN`, and an outcome that cannot be established is
  terminal `UNKNOWN`. A crash after spawn but before the PID or outcome is durably recorded
  leaves the order `DISPATCHED-UNCERTAIN`, blocks the claim, and is never treated as not
  launched. Restart reconciles every `DISPATCHED-UNCERTAIN` order against recorded liveness but
  never resolves it automatically or as success. With no persisted PID or outcome, no fresh
  token or typed terminal approval can retry it; until the operator inspects the worktree and
  runs the explicit terminal resolution command, the claim remains blocked across restarts.
  That command appends a separate resolution record to the receipt store and never rewrites
  the order: its
  terminal outcome is and remains `UNKNOWN`, never `COMPLETED` or success, and only the
  resolution record releases the claim's dispatch block and lock. Blocked-claim,
  resolution-record and post-restart release behaviour are tested.
- Hostile fixtures in issue and repository text cannot choose a slot, claim, command, runner,
  tool, permission, credential or network policy, or change the confirmed instruction. Hostile
  project/user config, plugins, MCP and inherited environment cannot change tools, permissions,
  credentials, network or agent: the CLI controls the environment and configuration.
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
- **Reusing the read cookie as the only write authority.** Possession of the session secret is
  not approval. A separate one-use preview confirmation token, single-order write token and
  typed terminal approval bound the order.
- **In-page-only confirmation.** A page can confirm a click but cannot prove that a person at
  the machine approved a specific order. The CLI terminal is the approval point, and no TTY
  means no dispatch.
- **Dispatch by default.** It would make an accidental or forged POST enough on a machine
  whose containment may not be enforceable. Opt-in and fail-closed are the only acceptable
  default.
- **A repository- or browser-selected agent or model.** The repository and issue are
  untrusted. Selecting the runner or model from them lets content widen its own authority;
  both are fixed in the CLI.
