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
do next.** Opt in with a dashboard startup flag; the single-repo dashboard remains the
default. Portfolio mode skips the CLI's launch-directory repo discovery and the
single-repo dashboard's repository guard; it does not query the launch directory for a repo.

- The MVP has three fixed GitHub slots, in board order: `tecruz/anvil`,
  `tecruz/CountryTracker` and `tecruz/cannon-clash`. Each configured root must be the
  canonical main worktree, not a linked worktree. Pin each available root at startup.
  At startup and before every snapshot load, use local Git metadata to verify that the
  Git top-level and main worktree root both match the pinned root and that the configured
  `origin` URL matches the slot's GitHub host, owner and repo. Show a top-level or origin
  mismatch as “identity mismatch”. Missing checkouts and linked worktrees show as
  unavailable with a reason; do not redirect a linked worktree to its main root. An
  unvalidated slot runs no snapshot commands and offers no handoff. Do not scan siblings,
  enumerate GitHub or clone.
- Only the office reads the separate, closed-schema
  `${ANVIL_CONFIG_HOME:-~/.anvil}/office.json` at startup. It holds slot roots, a theme id
  and Youth academy marks. The existing config parser and its consumers stay unchanged;
  no repo-local or merged config or HTTP input supplies office settings. A per-slot
  startup flag overrides that slot's file entry; a slot with no root from either source
  shows a “not configured” status card. Youth academy marks come only from this file.
  Both the lookup and resolved paths to `office.json` must have no symlink components
  and lie outside every Git checkout and worktree. Reject the whole file with a visible
  notice only for an unsafe file path or an unreadable or invalid document. An invalid
  or rejected theme id selected from the file is a field-level failure: show a notice
  and use the default theme without discarding valid slot roots or Youth academy marks.
- The portfolio listener serves `/`, `/api/snapshot`, `/app.js` and `/app.css` with GET
  and HEAD only, plus the fixed image route in [ADR-0029](0029-presentation-only-png-themes.md).
  It follows ADR-0025's loopback, token, session cookie, Host and CSP rules, apart from
  ADR-0029's image exception. It accepts no POST and exposes neither `/api/brief` nor
  `/api/action`. No instruction or chat box in the MVP; see #114 and future ADR-0030.
- Repository facts come only from `anvil doctor --json`, `anvil plan --offline --json`
  and `anvil crew status --json`. Crew status resolves the claim registry from the main
  worktree, so all three sources run in the same validated root. Show source failures
  beside successful results. Timestamp the snapshot and refresh it on demand; it is not
  live state.
- **Presidency** and the semantic list always show all three slots. For a validated
  checkout, show read-only plan recommendations in CLI order, or one status card:
  “no recommendations” if the plan succeeded with none, “plan unavailable” if it failed.
  A slot without a validated checkout shows one status card with its reason. Each card
  names the repo, reason and snapshot timestamp; recommendation cards also show the
  suggestion id and the read command that reproduces it in that checkout. Suggestion
  text, URLs and install hints are recommendations, not commands to run.
- **Dressing room** shows claims and worktree state from crew status. The CLI must
  verify that each claim worktree belongs to the slot's Git repository before probing
  its state or reading session metadata. Missing or unverified paths show as unavailable.
  Never show a zero uncommitted count as verified “clean”; a clean verdict waits until
  the CLI distinguishes a failed status probe from a real zero.
  Agents at desks show process alive, not running, or liveness unknown,
  with a separate orphaned marker when reported. Liveness is not activity. Do not
  read OpenCode session storage or show “% used” or “sleeping”; see
  [ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md).
- **Medical department** admits only repos with a reported doctor grade of D or F.
  Any non-empty degraded report adds an “audit incomplete” marker in the office and
  semantic list without changing the grade or room membership. Always show a static
  “Hosted CI not checked” label in both the office and the semantic list, with no CI
  query or snapshot field. Hosted CI evidence needs a later ADR with an official read command.
- **Youth academy** shows only repos explicitly marked new. It never runs a
  new-project command or clones anything.
- The office is **isometric 2D only**, with no WebGL, per
  [ADR-0027](0027-3d-comparison-postponed.md). A semantic list carries the same cards,
  rooms, statuses and evidence without images. Rooms and cards are keyboard-reachable;
  nothing depends on colour, hover or animation alone.
- The MVP meets #112's Work hand-off by showing `anvil dashboard --repo <root>` for each
  validated root; the operator runs it, opens the printed startup URL and selects Work.
  A clickable cross-listener link is deferred until a later change provides a trusted
  listener-to-root binding; portfolio pages must never embed or forward another
  listener's token or cookie. Accepting this proposed ADR is the maintainer's approval
  of that narrowing.
- **No portfolio actions in the MVP.** Claim, Verify and Ship stay in single-repo Work
  under [ADR-0026](0026-dashboard-gated-actions.md). A later ADR for office-initiated or
  office-targeted actions must keep destination resolution and enforcement in the CLI.
  Portfolio Ship may update tickets only in the three named repos, including comments,
  transitions and PR auto-close directives. The CLI must pin effective push and PR
  destinations to the slot's repo and refuse on mismatch or uncertainty. The ticket
  rule blocks portfolio shipping, not the view-only MVP.

## Consequences

- Loading or refreshing the board never claims, verifies, ships or starts an agent.
  Test that portfolio credentials alone cannot authorize requests on any other dashboard
  listener.
- Fixtures produce a deterministic board and leave a fourth sibling unqueried. Test
  that missing, unconfigured and linked-worktree slots stay visible with their reasons.
  An unrelated checkout or an origin changed to another repo after startup shows
  “identity mismatch”. No unvalidated slot runs snapshot commands or offers a handoff.
  Test startup from an unlisted checkout and from outside Git, in both cases with all
  three slots unavailable and no launch-directory repo query.
- Test per-slot flag precedence and both `office.json` aliases: a lookup outside Git
  that links into a checkout or worktree, and a lookup inside one that links out.
  Neither alias supplies settings; both show a notice. Test that an invalid or rejected
  theme id shows a notice and the default theme without losing valid slot roots or
  Youth academy marks.
- Test that grades and suggestions match the CLI and that suggestion text, URLs and
  install hints are not shown as commands. An empty plan and a failed plan show distinct
  statuses on the board and in the list. A degraded A and a degraded F keep their grades
  and show “audit incomplete” in both views; only the F appears in Medical.
  Test that both views show “Hosted CI not checked” with no CI query or snapshot field.
- Test that missing worktrees show as unavailable and a failed status probe's zero
  does not show as clean. Unknown liveness is not “not running”, and unqueried CI is
  not passing. These distinctions survive in text. Test that a claim path reused by an
  unrelated checkout shows as unavailable without a state probe or a session metadata read.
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
