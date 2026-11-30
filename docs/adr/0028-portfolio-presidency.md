# ADR-0028: The opt-in portfolio opens on the Presidency board

- Status: proposed
- Date: 2026-11-30
- Companion to [ADR-0025](0025-local-dashboard.md)
- Amends [ADR-0025](0025-local-dashboard.md) for the portfolio listener's fixed route set
- Milestone: Office MVP (#112)

## Context

The local dashboard answers questions about one checkout. When Tiago has work in three,
he has to open each one to answer a simpler question: what do I need to do next? The
office should answer that before it asks him to explore rooms.

The dashboard is a view over CLI JSON, not a second source of truth. Comparing checkouts
does not require a GitHub inventory, a live agent monitor, or a way to retarget a listener.

## Decision

**Add an opt-in, view-only portfolio whose home is the Presidency board: what I need to
do next.** The single-repo dashboard remains the default.

- The MVP has three fixed GitHub repository identities: `tecruz/anvil`,
  `tecruz/CountryTracker` and `tecruz/cannon-clash`. The operator names one local checkout
  root per slot at startup. Validate the root and its configured `origin` URL against
  the slot's GitHub host, owner and repo using only local Git metadata. Show a mismatch
  as “identity mismatch”; run no snapshot commands and offer no Work handoff for that
  slot. Missing checkouts stay visible as unavailable without blocking startup or hiding
  the others. Do not scan siblings, enumerate GitHub or clone.
- Office settings (slots and roots, Youth academy marks, theme id and Work ports) come
  only from startup flags or the unmerged global config layer, never from repo config,
  merged config or HTTP. Use the global layer only after verifying that the resolved
  config file is outside every Git checkout and worktree. Otherwise ignore that layer
  for office settings and show a visible notice.
- The portfolio listener serves `/`, `/api/snapshot`, `/app.js` and `/app.css` with GET
  and HEAD only, plus the fixed image route in [ADR-0029](0029-presentation-only-png-themes.md).
  It follows ADR-0025's loopback, token, session cookie, Host and CSP rules, except for
  ADR-0029's image exception. It accepts no POST and exposes neither `/api/brief` nor
  `/api/action`. There is no instruction or chat box in the MVP; see #114 and future ADR-0030.
- Repository facts come only from `anvil doctor --json`, `anvil plan --offline --json`
  and `anvil crew status --json`, run in the validated checkout. Show source failures
  beside successful results. Timestamp the snapshot and refresh it on demand; it is not
  live state.
- **Presidency** shows actions to consider. Each next-action card names the repo, the
  evidence-backed reason, the snapshot timestamp, the official read command that
  reproduces the evidence in that checkout, and the suggestion id where applicable.
  Keep the CLI's suggestion order within each repo. Suggestion text, URLs and install
  hints are recommendations, never commands. A separate action field requires an explicit
  CLI field.
- **Dressing room** shows claims and worktree state. Agents at desks come only from
  `anvil crew status --json`: process alive, not running, or liveness unknown, with a
  distinct orphaned marker when reported. Liveness is not activity. Do not read OpenCode
  session storage or show “% used” or “sleeping”; see
  [ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md).
- **Medical department** admits only repos with a reported doctor grade of D or F. Any
  non-empty degraded report adds an “audit incomplete” marker on that repo's row or card
  and in the semantic list, without changing its grade or room membership. Hosted CI is
  not queried or included; it needs a later ADR with an official read command.
- **Youth academy** shows only selected repos explicitly marked new at startup. It never
  runs a new-project command or clones anything.
- The office is **isometric 2D only**, with no WebGL, per
  [ADR-0027](0027-3d-comparison-postponed.md). The semantic list carries the same cards,
  room assignments, statuses and evidence without images. Rooms, cards and links are
  keyboard-reachable; nothing depends on colour, hover or animation alone.
- Each card for an available checkout shows `anvil dashboard --repo <root>`, which
  starts that checkout's ordinary single-repo dashboard and prints its own one-time URL.
  Only if the operator named that listener's loopback port for the slot at startup does
  the card also offer a credential-free link to it. The single-repo UI honours the fixed
  `#work` fragment after independent authentication on that listener; without it, Task
  Brief remains the default. Portfolio pages never embed or forward another listener's
  token or cookie. Following the link runs no action and cannot change the bound checkout.
  Claim, Verify and Ship behave as they do today under
  [ADR-0026](0026-dashboard-gated-actions.md), which is unchanged. Ship there is not
  portfolio shipping.
- **No portfolio shipping in the MVP.** Claim, Verify or Ship initiated from or targeted
  by the office for any slot needs a later ADR. It must keep destination resolution and
  enforcement in the CLI, allow Ship's ticket side effects only in the three named repos
  (including direct comments and transitions and PR auto-close directives), and pin the
  effective push and PR destinations to the slot's repo, refusing on mismatch or
  uncertainty. The ticket rule blocks portfolio shipping, not the view-only MVP.

## Consequences

- Loading or refreshing the board never claims, verifies, ships or starts an agent.
  Test that the deep link appears only for a configured Work port and lands on Work
  after authentication, that portfolio credentials cannot authorize any request on a
  Work listener, and that neither of two Work listeners can act on the other's checkout.
- Fixtures must produce a deterministic board, leave a fourth sibling unqueried, and
  show an unavailable checkout without hiding the others. An unrelated checkout in an
  approved slot shows “identity mismatch” with no snapshot commands or Work handoff.
- Point `ANVIL_CONFIG_HOME` at a checkout and verify that its config cannot supply slots,
  Youth academy marks or a theme id through that alias, and that the notice is visible.
- Test that grades and suggestion order match the CLI and that suggestion text, URLs
  and install hints are not shown as commands. A degraded A and a degraded F both show
  “audit incomplete” in the office and list, keep their grades, and only the F appears
  in Medical.
- Absence never implies a status: unavailable is not clean, unknown liveness is not
  “not running”, and unqueried CI is not passing. These distinctions survive in text.
- [ADR-0007](0007-distribution-git-install.md)'s single-file distribution still applies.
  No new runtime dependencies or native addons. MCP gets a smoke test only, not new tools.

## Alternatives rejected

- **Discover every GitHub repo or scan a parent directory.** Neither shows which
  checkouts the operator meant to include. The named identities and roots are the boundary.
- **Open on the room map.** It makes the operator explore before finding the next action.
  The rooms explain the board; they do not replace it.
- **Infer agent activity or CI health from missing evidence.** A sampled process check
  is not a work log, and an unqueried check has no verdict.
- **Put writes or an instruction box on the board.** A card is evidence to consider,
  not permission to act.
