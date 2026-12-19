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
  ✔ an approved order runs OpenCode v2.3.0 in a linked claim sandbox to a recorded outcome (15759ms)
ℹ tests 1  ℹ pass 1  ℹ fail 0
```

The test creates a real main repository and a real linked claim worktree, writes the
claim registry, derives the crew row from `claimStatuses` portfolio membership, and then
requires a contained launch: the containment probe, bubblewrap argv, private network
namespace, CLI-owned model-host proxy, prompt artifact written under the dispatch lock,
supervised child, create-only receipt and a final `COMPLETED` outcome with `exit-code:0`.

## Not covered by this run

- Permission wait, refusal, cancellation and timeout against a real model. Those outcomes
  have injected-runner tests; this smoke observed completion only.
- macOS containment (a later deliverable) and Windows launch (unavailable, ADR-0033).
