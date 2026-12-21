# 2026-12-19 - Office dispatch smoke on Linux

Status: **passed**. One real, contained launch of OpenCode 2.3.0 in a linked claim
worktree, on a free OpenRouter model. This records the launch path, not a claim of agent
effectiveness.

## Environment

| Field      | Value                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| Host       | WSL Ubuntu on Windows (Linux kernel)                                                                   |
| Git        | 2.43.0                                                                                                 |
| Node       | 24.13.0                                                                                                |
| OpenCode   | `@opencode/cli@2.3.0` installed for Linux                                                              |
| Model      | `openrouter/recursive/flint-v1.1:free` (the smoke test's model seam; production keeps the fixed model) |
| Credential | `OPENROUTER_API_KEY` from the operator's environment; never printed                                    |

## Command

```bash
ANVIL_DISPATCH_SMOKE=1 OPENROUTER_API_KEY=... \
ANVIL_DISPATCH_SMOKE_MODEL=openrouter/recursive/flint-v1.1:free \
node --import ./scripts/test-env.mjs --test --test-reporter=spec \
  packages/cli/test/dispatch-smoke.test.ts
```

## Result

```
▶ the real dispatch launch
  ✔ an approved order runs OpenCode v2.3.0 in a linked claim sandbox to a recorded outcome (16225ms)
  ✔ a hostile project opencode.json changes nothing (29892ms)
  ✔ a recorded live agent refuses before any spawn (660ms)
  ✔ a short runtime cap records TIMED-OUT (523ms)
  ✔ an abort records CANCELLED-RUNNING after the teardown (698ms)
ℹ tests 5  ℹ pass 5  ℹ fail 0
```

Each scenario creates a real main repository and a real linked claim worktree, writes the
claim registry, and derives the crew row from `claimStatuses` portfolio membership. Then:

- **Completion**: a contained launch with the containment probe, bubblewrap argv, private
  network namespace, CLI-owned model-host proxy, prompt artifact under the dispatch lock,
  supervised child, create-only receipt and `COMPLETED` / `exit-code:0`.
- **Hostile project configuration**: the claim contains an `opencode.json` naming a
  nonexistent model, a project plugin that would write a marker, and loosened permissions.
  The launch still completes with `exit-code:0` and the marker never appears.
- **Refusal**: a claim whose registry records a live agent PID is `REFUSED`
  (`claim-agent-alive`) before any spawn, with no receipt.
- **Timeout**: a 100 ms runtime cap records `TIMED-OUT` (`runtime-cap`).
- **Cancellation**: an abort after 500 ms records `CANCELLED-RUNNING`
  (`cancelled-after-teardown`).

## Not covered by this run

- Permission wait: the CLI-owned agent config denies unlisted tools instead of asking, so
  there is no real permission prompt to observe.
- macOS containment (a later deliverable) and Windows launch (unavailable, ADR-0033).
