# ADR-0028: The opt-in portfolio opens on the Presidency board

- Status: proposed
- Date: 2026-11-30
- Companion to [ADR-0025](0025-local-dashboard.md)
- Milestone: Office MVP (#112)

## Context

The local dashboard answers questions about one checkout. When Tiago has work in three
checkouts, he has to open each one before he can answer a simpler question: what do I need
to do next? The office should answer that question before it asks him to explore rooms.

[ADR-0025](0025-local-dashboard.md) makes the dashboard a view over CLI JSON, not a second
source of truth. Bringing several checkouts into one view does not require a GitHub
inventory, a live agent monitor, or another place to run commands.

## Decision

**Add an opt-in, view-only portfolio to the on-demand, loopback-only dashboard. Its home
is the Presidency board: the operator's next actions to consider.** The existing
single-repo dashboard remains the default.

- The MVP is limited to Tiago's three local checkouts: `anvil`, `CountryTracker` and
  `cannon-clash`. The operator explicitly names their paths at startup by flag or
  user-global config, never by repo config or over HTTP. The dashboard never enumerates
  GitHub repositories, scans neighbouring directories, or clones a checkout. A fourth
  sibling checkout is never queried. A missing or unavailable checkout stays visible as
  unavailable; it neither prevents startup nor hides the others.
- The portfolio reads only the existing JSON from `anvil doctor --json`,
  `anvil plan --offline --json` and `anvil crew status --json`, run in the named checkout.
  A failed source is shown beside the sources that succeeded. The snapshot is timestamped
  and refreshed on demand, not presented as live state.
- **Presidency** shows actions to consider. Each next-action card names the repo, the
  reason supported by the snapshot, the official CLI command to run in that checkout,
  and the snapshot timestamp. Plan suggestions are labelled **recommendations**, not
  assignments or commitments.
- **Dressing room** shows claims and worktree state. Agents at desks come only from
  `anvil crew status --json`: process alive, not running, or liveness unknown, with a
  distinct orphaned marker when reported. Process liveness is not activity. The office
  does not read OpenCode session storage or display “% used” or “sleeping”, in keeping
  with [ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md).
- **Medical department** shows repos whose reported doctor grade is D or F. A degraded
  report gets a distinct “audit incomplete” state, independently of its grade. Keep the
  grade the CLI actually reported; an incomplete audit is neither a new grade nor a clean
  bill of health. Hosted CI is not queried or included in the MVP snapshot. Adding it
  requires a later ADR with an official read command.
- **Youth academy** shows only selected repos explicitly marked new in user-global
  config. It neither runs a new-project command nor clones anything.
- The office is **isometric 2D only**. There is no WebGL, and nothing here reopens the 3D
  decision in [ADR-0027](0027-3d-comparison-postponed.md). A semantic list carries the same
  cards, room assignments, statuses and evidence with images disabled. Rooms, cards and
  links are keyboard-reachable, and nothing relies on colour, hover or animation alone.
  [ADR-0029](0029-presentation-only-png-themes.md) governs the art and labels.
- Claim, Verify and Ship remain confirm-gated in the existing single-repo Work view under
  [ADR-0026](0026-dashboard-gated-actions.md). Portfolio cards deep-link to that view for
  the named checkout. The destination is bound by startup selection, not by a repo, path
  or command supplied over HTTP. Following a link runs no action. The portfolio adds no
  POST route and no instruction or chat box. Instructions are a separate future decision
  in issue #114, to be recorded as ADR-0030.
- Ticket updates on any later portfolio ship are allowed only for the three named repos.
  That limits a future ship decision; it does not block the view-only MVP or change the
  existing Work flow. MCP gets a smoke test only, not new tools.

## Consequences

- The operator can compare three checkouts without giving the browser authority to choose
  another one. Loading or refreshing the board never claims, verifies, ships or starts
  an agent.
- A fixture test can prove the board is deterministic, a fourth sibling is never queried,
  and one unavailable checkout does not hide the others. The displayed grades and
  recommendations must match the CLI, including F and degraded reports.
- Absence never implies a status. An unavailable checkout is not a clean checkout,
  unknown liveness is not “not running”, and unqueried CI is not passing. Those
  distinctions survive in text as well as in the office.
- The single-file distribution in [ADR-0007](0007-distribution-git-install.md) still
  applies. The office adds no runtime dependencies or native addons.

## Alternatives rejected

- **Discover every GitHub repo or scan a parent directory.** Neither tells the operator
  which checkouts they meant to include. A named checkout is the boundary, not a hint.
- **Open on the room map.** It makes the operator explore the office before finding the
  next action. The rooms explain the board; they do not replace it.
- **Infer agent activity or CI health from missing evidence.** A sampled process check is
  not a work log, and an unqueried check has no verdict.
- **Put writes or an instruction box on the portfolio.** A card is evidence to consider,
  not permission to act. The existing Work view already has the repo binding and
  confirmation that its three actions require.
