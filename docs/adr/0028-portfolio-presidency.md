# ADR-0028: The opt-in portfolio opens on the Presidency board

- Status: proposed
- Date: 2026-11-30
- Companion to [ADR-0025](0025-local-dashboard.md)
- Amends [ADR-0025](0025-local-dashboard.md) for the portfolio listener's routes and its
  three-source snapshot, separate from the single-repo refresh and staging view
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

- The MVP has three fixed GitHub slots, in board order: `tecruz/anvil`,
  `tecruz/CountryTracker` and `tecruz/cannon-clash`. The operator names one checkout
  root per slot at startup. Pin each available checkout's canonical root at startup.
  At startup and before every snapshot load, use local Git metadata to verify that
  the Git top-level matches the pinned root and the configured `origin` URL matches
  the slot's GitHub host, owner and repo. On mismatch, show “identity mismatch”, run
  no snapshot commands and offer no handoff command for that slot. Missing checkouts
  show as unavailable without blocking startup or hiding the others. Do not scan
  siblings, enumerate GitHub or clone.
- Slot roots and theme id come from startup flags or unmerged user-global config.
  Youth academy marks come only from user-global config read at startup. No office
  settings come from repo config, merged config or HTTP. Use the global config file
  for office settings only if both its lookup and resolved paths have no symlink
  components and lie outside every Git checkout and worktree. Otherwise ignore it
  for office settings and show a visible notice.
- The portfolio listener serves `/`, `/api/snapshot`, `/app.js` and `/app.css` with GET
  and HEAD only, plus the fixed image route in [ADR-0029](0029-presentation-only-png-themes.md).
  It follows ADR-0025's loopback, token, session cookie, Host and CSP rules, apart from
  ADR-0029's image exception. It accepts no POST and exposes neither `/api/brief` nor
  `/api/action`. No instruction or chat box in the MVP; see #114 and future ADR-0030.
- Repository facts come only from `anvil doctor --json`, `anvil plan --offline --json`
  and `anvil crew status --json`, run in the validated checkout. Show source failures
  beside successful results. Timestamp the snapshot and refresh it on demand; it is not
  live state.
- **Presidency** shows each available slot's plan suggestions as read-only
  recommendations, in CLI order within the repo. An unavailable or mismatched slot
  shows one status card instead. Each card names the repo, reason and snapshot
  timestamp; recommendation cards also show the suggestion id and the read command
  that reproduces the suggestion in that checkout. Suggestion text, URLs and install
  hints are recommendations, not commands to run.
- **Dressing room** shows claims and worktree state from crew status. A missing
  worktree is unavailable. Never show a zero uncommitted count as verified “clean”;
  a clean verdict waits until the CLI distinguishes a failed status probe from a
  real zero. Agents at desks show process alive, not running, or liveness unknown,
  with a separate orphaned marker when reported. Liveness is not activity. Do not
  read OpenCode session storage or show “% used” or “sleeping”; see
  [ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md).
- **Medical department** admits only repos with a reported doctor grade of D or F.
  Any non-empty degraded report adds an “audit incomplete” marker in the office and
  semantic list without changing the grade or room membership. Hosted CI is not
  queried or included; it needs a later ADR with an official read command.
- **Youth academy** shows only repos explicitly marked new. It never runs a
  new-project command or clones anything.
- The office is **isometric 2D only**, with no WebGL, per
  [ADR-0027](0027-3d-comparison-postponed.md). A semantic list carries the same cards,
  rooms, statuses and evidence without images. Rooms and cards are keyboard-reachable;
  nothing depends on colour, hover or animation alone.
- Available checkout cards show `anvil dashboard --repo <root>` for the validated root.
  The operator runs it, opens the ordinary single-repo dashboard's token-bearing startup
  URL, and selects Work. Portfolio pages never embed or forward another listener's
  token or cookie. A clickable cross-listener deep link needs a trusted listener-to-root
  binding and is deferred, deliberately narrowing #112's “deep-link” wording pending
  maintainer approval. Claim, Verify and Ship in Work remain unchanged under
  [ADR-0026](0026-dashboard-gated-actions.md).
- **No portfolio actions in the MVP.** A later ADR for office-initiated or office-targeted
  Claim, Verify or Ship must keep destination resolution and enforcement in the CLI.
  Portfolio Ship may update tickets only in the three named repos, including comments,
  transitions and PR auto-close directives. The CLI must pin effective push and PR
  destinations to the slot's repo and refuse on mismatch or uncertainty. The ticket
  rule blocks portfolio shipping, not the view-only MVP.

## Consequences

- Loading or refreshing the board never claims, verifies, ships or starts an agent.
  Test that portfolio credentials alone cannot authorize requests on any other dashboard
  listener.
- Fixtures produce a deterministic board, leave a fourth sibling unqueried, and keep
  missing slots visible. Test an unrelated checkout and a checkout whose origin changes
  to another repo after startup: each shows “identity mismatch” with no snapshot commands
  or handoff for that slot.
- Test both config aliases: a lookup outside Git that links into a checkout or worktree,
  and a lookup inside one that links out. Neither supplies office settings; both show a notice.
- Test that grades and suggestions match the CLI and that suggestion text, URLs and install
  hints are not shown as commands. A degraded A and a degraded F both keep their grades and
  show “audit incomplete” in the office and list; only the F appears in Medical.
- Test that missing worktrees show as unavailable and a failed status probe's zero
  does not show as clean. Unknown liveness is not “not running”, and unqueried CI is
  not passing. These distinctions survive in text.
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
