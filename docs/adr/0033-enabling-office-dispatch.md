# ADR-0033: Enabling Office dispatch

- Status: accepted
- Date: 2026-12-14
- Extends: [ADR-0030](0030-office-handoff-to-opencode.md), [ADR-0025](0025-local-dashboard.md),
  [ADR-0026](0026-dashboard-gated-actions.md)

## Context

ADR-0030 designed Phase C, the dispatch of work from the Office to OpenCode, and
deliberately kept it off. It fixed the gates and the order/receipt protocol but delegated
the finite numbers and several mechanisms to "the enabling decision": the token, order and
receipt lifetimes, the body, instruction, runtime and output caps, the worktree instance
identity, the cross-process lock protocol, the order store path, the agent and model, and
the per-platform containment demonstration. This ADR is that decision, proposed for
review. It fills those blanks and schedules the implementation; it does not relax a single
ADR-0030 gate.

The prerequisite this ADR cannot satisfy by itself is platform containment. ADR-0030 says
Phase C stays off unless filesystem, tool, credential and network restrictions are
independently enforced and demonstrated per platform. Anvil has no OS sandbox layer today,
so this ADR enables dispatch only where one is demonstrated and refuses everywhere else.

## Decision

### The finite values

| Value                      | Decision                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------- |
| Preview confirmation token | 5 minutes                                                                              |
| Write token                | 60 seconds                                                                             |
| Pending order expiry       | 15 minutes                                                                             |
| Request body cap           | 8 KiB                                                                                  |
| Instruction cap            | 2,000 Unicode characters and 4 KiB of UTF-8                                            |
| Dispatch runtime cap       | 45 minutes                                                                             |
| Output cap                 | 1 MiB                                                                                  |
| Receipt retention          | 90 days for terminal orders, pruned at listener start; uncertain orders until resolved |
| Concurrency                | One dispatch globally, one per claim                                                   |

No value is unbounded. They live in one exported constant table in the CLI, so a test
pins the numbers instead of a prose document.

### The order and receipt store

- `${ANVIL_ORDER_HOME:-~/.anvil/orders}/v1`. The override is process-level environment
  only; no config file can set it. It is not the setup-approval store, and it follows
  ADR-0019's protections: owner-only, no links, outside every checkout, refused rather than
  repaired when an existing store is not private.
- `orders/<orderId>/order.json` is create-only, and every transition is appended to
  `journal.jsonl` before the state file is replaced atomically.
- `receipts/<orderId>.jsonl` holds one create-only header line written durably before
  spawn, then one atomically written final line.
- `locks/global.lock` and `locks/<claimIdentity>.lock` are the coordination files below.
- An order id is 128 random bits in hex, generated server-side, never accepted from the
  page.

### Worktree identity

The claim identity is a digest of the slot id, canonical slot root, claim key, branch and
ticket reference. The worktree instance identity is `dev:ino` read from `lstat` (bigint)
of the canonical worktree root, with the birth time recorded as corroboration. A root
reached through a link, or a filesystem that reports a zero device or inode, is refused.
A test deletes and recreates a worktree at the same path and branch and asserts that the
identity differs; on a platform or filesystem where it does not, dispatch refuses. The
claim's `createdAt` and the registry's `worktreeId` are not identities, for the reasons
ADR-0030 records.

### Lock protocol

Coordination has two layers, and they answer different questions.

- **Scoped directory locks** at `locks/global.lock` and `locks/<claimIdentity>.lock` use the
  repository's existing bakery directory lock: an atomic directory create, bounded polling
  and release. Every dispatch writer takes the global lock first and the claim lock second,
  always in that order. The typed approval handoff, the launch, a release, `dispatch resolve`
  and restart recovery all share them, so a second launch, a release or a recovery waits (or
  is refused) instead of crossing the first.
- **The durable block** at `locks/<claimIdentity>.block` is a create-only record naming the
  one order that holds the claim. It is not the scoped lock: it outlives the process. While
  a child may still be running it is removed only by a terminal outcome the launch recorded
  or by the operator's separate resolution record, and it is never removed automatically
  while the recorded child may still run. A block whose order is missing, or whose block or
  order cannot be read, is a damaged record recovered only by the explicit token-bound
  command below.

The typed approval is committed while both scoped locks are held, and the same ownership
continues through the pre-spawn decision and the durable block creation without a nested
reacquisition of the global lock. Restart recovery takes the global lock before it examines
approved orders, so it cannot mistake a live approval for a crash leftover. Blocked and
blockless approved orders take the same guarded recovery path: block ownership, claim
identity, child evidence, receipt target and instruction identity are checked before anything
is resolved, a matching pre-spawn `REFUSED` receipt left by a crash is completed
idempotently, and an order with no block that is provably pre-spawn is refused; anything that
may have spawned is preserved for resolution.

Target revalidation is layered: the directory instance is checked synchronously, the
repository identity and linked-worktree membership asynchronously, and the registered claim,
branch, ticket, recorded agent and instance again synchronously after the last asynchronous
check -- at order creation and at the final launch boundary alike. An unchanged directory
identity never substitutes for an unchanged claim.

Every Anvil operation that can launch against, release, remove or invalidate a claim or
worktree takes the same coordination before it acts.

### Supervision outcomes

The launch classifies the run from the observed process outcome and, where the pinned
agent's structured event stream exposes them, permission events. A confirmed permission wait
at the deadline, or a confirmed noninteractive permission block after a bounded grace, is
`TIMED-OUT` with detail `permission-wait`; an ordinary runtime expiration is `TIMED-OUT`
with `runtime-cap`; an output-cap stop is `CANCELLED-RUNNING` with `output-cap`; a shutdown
after the spawn is `CANCELLED-RUNNING` with `cancelled-after-teardown`. A normal process
termination is `COMPLETED` with `exit-code:<n>`. A known permission denial is recorded
beside that exit code in the terminal report and the durable receipt, so process completion
-- especially a non-zero exit -- is never presented as proof that the assigned work
succeeded. An outcome that cannot be established stays `DISPATCHED-UNCERTAIN` with its
block. That includes a cancellation, timeout, output-cap stop or permission block whose
bounded process-tree termination was not positively established: the termination reason is
kept as the cause, but the order is not recorded as a resolved outcome and its receipt header
and block remain.

Permission state is classified only from structured events, never from stderr text
containing "permission", silence or elapsed time. Frames are bounded in UTF-8 bytes before
parsing and discarded through their newline when oversized, so chunk boundaries cannot change
the classification; only contract-established reply values resolve a request, and an absent
or unrecognized reply leaves it pending. The observer receives no more than the same output
cap as the retained result. The repository has not yet established the
pinned OpenCode 2.3.0 permission-event contract, so that acceptance item remains
outstanding; synthetic decoder fixtures are not real-binary evidence. Until it is
established, production spawning stays gated with `permission-event-contract-unverified`,
even on a host whose containment is available. The browser and terminal approval flow
remains operational, and only controlled injected runs or the opt-in acceptance harness may
execute.

### Agent, model and launch

- The launch is `opencode run` with the claim worktree as the child's working directory,
  and never with `--dir`, `--worktree` or `--auto`.
- A launch is unavailable, with a stable reason, unless containment exists, an implemented
  profile exists for the platform, and the pinned permission-event contract is verified.
  Availability is decided before the agent binary is even resolved, and it is shown in the
  terminal review and the durable refusal. No browser flag, repository setting or
  environment override bypasses it.
- Only OpenCode 2.3.0 is supported. The CLI detects the version and refuses any other,
  naming the one it found.
- The CLI owns the child's configuration and environment. `OPENCODE_CONFIG` and the XDG
  directories point at a CLI-owned config; the environment is an allowlist (PATH,
  SystemRoot, TEMP/TMPDIR, HOME/USERPROFILE and the model credential) and everything else
  is dropped, including inherited `NODE_OPTIONS`, `GIT_*` and `OPENCODE_*`. A hostile
  fixture project that ships its own `opencode.json`, plugin and MCP config must change
  nothing, and that is tested rather than reasoned.
- The agent is fixed in the CLI-owned config with a deny-by-default permission set: read,
  edit and write inside the worktree, and bash because the agent has to verify its work.
  The permissions are a second layer, never the containment.
- The model is one constant, starting with `openrouter/anthropic/claude-sonnet-5.5` (the
  eval matrix's frontier model). Changing it is a reviewed change to this decision.
- Any extra instruction is an order-specific, no-clobber prompt artifact inside the claim,
  never the fixed `.anvil/agent-prompt.md` and never a tracked `AGENTS.md`.

### Containment, per platform

Dispatch refuses unless every restriction below is enforced on the current platform, and
each is tested in CI on the platform that claims it. Linux is the first target.

- **Linux**: bubblewrap with a private network namespace; the only route out is a
  CLI-owned loopback proxy that allowlists the model host. The claim worktree is the only
  writable mount, system paths are read-only, `/tmp` is private, and the home directory
  and the order store are not mounted. Dispatch refuses when bubblewrap or unprivileged
  user namespaces are unavailable.
- **macOS**: `sandbox-exec` with a generated deny-default profile and the same proxy.
  Dispatch refuses when the profile cannot be applied.
- **Windows**: unavailable. The Office shows dispatch as unavailable with the reason. An
  AppContainer or restricted-token design has to be demonstrated before a later ADR can
  claim it.
- **Credentials**: only the model credential is passed. Git credentials, `gh` auth, the
  SSH agent and the Anvil stores are not.
- **Tools**: the CLI-owned permissions restrict OpenCode's tools, and the OS sandbox
  restricts what any tool can reach.

### Resolving an uncertain order

An order in `DISPATCHED-UNCERTAIN` or `UNKNOWN` is resolved only by a dedicated CLI command
added in the same slice as the spawn, typed at the terminal. It checks the recorded child's
liveness; a live or unknowable child refuses unless the operator records the uncertainty
explicitly. It appends a separate resolution record and never rewrites the order, whose
terminal outcome stays `UNKNOWN`. Only that record releases the claim's dispatch block and
lock.

A block whose order is missing, or whose block or order cannot be read, is a damaged record
rather than an uncertain one. Recovery names the exact block incarnation by the token shown
for it; a block or order that cannot be read also requires explicit uncertainty acceptance.
The discard is recorded in the order store before the block is removed. A readable uncertain
order is never discarded this way: discarding it would skip the child-liveness check and the
resolution record above.

### Implementation slices

1. The store, order state machine, locks and retention. No HTTP, no spawn. Tests race two
   processes against the same claim.
2. The two POSTs, both tokens, the exact Host and Origin checks and the typed terminal
   approval. An order can reach `LAUNCH-APPROVED`, but nothing spawns, and dispatch stays
   off.
3. The supervised spawn and the resolution command, behind the session flag and the
   containment capability check. Linux first.
4. macOS containment.

Each slice is its own pull request and keeps dispatch off by default. ADR-0030's Testing
section is the bar for every slice and is not repeated here; each slice adds the hostile
project fixture, the dispatch-versus-release race, the delete-and-recreate identity test,
the token replay and expiry boundaries, and a refused-platform test.

## Consequences

- The Office gains a real action surface only at slice 3. Until then it stays read-only and
  the Work view keeps its three ADR-0026 actions.
- Dispatch is unavailable on Windows until containment there is demonstrated, which is an
  honest limit rather than a silent half-sandbox.
- The order store is new user-level state with the same protections as approval authority.
- Containment reduces the scope an agent can reach; it does not make its judgment safe.
  The receipt is the record of what was approved and what happened, not a claim of success.

## Alternatives rejected

- **Enable dispatch on every platform now**: no demonstrated containment exists on Windows
  or macOS, so ADR-0030's gate would be bypassed rather than met.
- **Treat OpenCode's permission config as the containment**: configuration and text can be
  influenced by the project, and ADR-0030 requires independent enforcement.
- **Reuse the setup-approval store**: different authority, lifetime and payload; one store
  per purpose.
- **Derive worktree identity from path, branch and claim `createdAt`**: all three survive a
  delete and recreate, which is exactly the swap the identity exists to catch.
- **`opencode serve` or the SDK from the browser**: ADR-0030 already rejects it; the
  browser never contacts OpenCode.
- **Auto-resolve uncertain orders**: it would turn an unobserved spawn into a claim of
  success or failure.
