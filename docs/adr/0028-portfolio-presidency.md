# ADR-0028: The opt-in portfolio opens on the Presidency board

- Status: accepted
- Date: 2026-11-30
- Accepted: 2026-12-04
- Amended: 2026-12-04 (office hand-off, [ADR-0030](0030-office-handoff-to-opencode.md))
- Amended: 2026-12-07 (opt-in default view and single card rendering, [ADR-0032](0032-office-optin-main-view.md))
- Amended: 2026-12-16 (Presidency card grouping)
- Companion to [ADR-0025](0025-local-dashboard.md)
- Amends [ADR-0025](0025-local-dashboard.md) for the portfolio listener's routes and its
  three-source snapshot, separate from the single-repo refresh and staging view
- Amends [ADR-0027](0027-3d-comparison-postponed.md) only to add the opt-in office as another
  2D view; its 3D deferral and evidence gate are unchanged
- Milestone: Office MVP (#112)

## Context

The local dashboard answers questions about one checkout. When Tiago has work in three, he
has to open each one to answer a simpler question: what do I need to do next? The office
should answer that before it asks him to explore rooms.

The dashboard is a view over CLI JSON, not a second source of truth. Comparing checkouts does
not require a GitHub inventory, a live agent monitor, or a way to retarget a listener.

## Decision

**Add an opt-in, view-only portfolio whose home is the Presidency board: what I need to do
next.** Opt in with a new dashboard startup flag, `--office`; the single-repo dashboard
remains the default. Per-slot roots use `--office-slot <slot>=<root>`, where `<slot>` is
`anvil`, `CountryTracker` or `cannon-clash`; it may be given once per slot, and a repeated
slot or an unknown slot name is a startup error. `--office` cannot be combined with `--repo`;
`--office-slot` and `--theme` are valid only with `--office`. These flag names are part of
this decision.
Portfolio mode skips the CLI's launch-directory repo discovery and the single-repo
dashboard's repository guard; it does not query the launch directory for a repo.

- The MVP has three fixed GitHub slots, in board order: `tecruz/anvil`,
  `tecruz/CountryTracker` and `tecruz/cannon-clash`. Each configured root must be the
  canonical main worktree, not a linked worktree. At startup and before every snapshot load,
  use local Git metadata to verify that the Git top-level and main worktree root both match
  the pinned root, or the canonical configured root if not yet pinned. Both the repo-local
  `remote.origin.url` and the effective origin URL Git reports after rewrites must match the
  slot's `github.com/<owner>/<repo>` identity (HTTPS or SSH, optional `.git`). Show a
  top-level or origin mismatch as “identity mismatch”. Missing checkouts and linked worktrees
  show as unavailable with a reason; do not redirect a linked worktree to its main root. A
  configured checkout missing at startup stays visible as unavailable until it validates on
  refresh. Pin each root on its first successful validation, at startup or on refresh, and
  keep that pin fixed until restart. An unvalidated slot runs no snapshot commands and offers
  no handoff. Do not scan siblings, enumerate GitHub or clone.
- Only the office reads the separate `${ANVIL_CONFIG_HOME:-~/.anvil}/office.json` at startup.
  A missing file is normal (flags-only launch). Read only a regular file, with a 16 KiB read
  limit. The closed v1 schema requires `version` (the number `1`) and `slots` (an object with
  only the optional keys `anvil`, `CountryTracker` and `cannon-clash`, each an absolute path
  string). The only optional top-level keys are `theme` (see
  [ADR-0029](0029-presentation-only-png-themes.md) for selection and validation) and
  `youthAcademy` (an array of those slot keys). The existing config parser and its consumers
  stay unchanged; no repo-local or merged config or HTTP input supplies office settings. A
  per-slot startup flag overrides that slot's file entry; a slot with no root from either
  source shows a “not configured” status card. Youth academy marks come only from this file.
  Both the lookup and resolved paths to `office.json` must have no symlink components and lie
  outside every Git checkout and worktree. Reject the whole file with a visible notice only
  for an unsafe file path or an unreadable or invalid document. A malformed or wrong-type
  `theme` value does not make the document invalid; ADR-0029 handles it.
- The portfolio listener serves `/`, `/api/snapshot`, `/app.js` and `/app.css` with GET and
  HEAD only, plus the fixed image route in [ADR-0029](0029-presentation-only-png-themes.md).
  It follows ADR-0025's loopback, token, session cookie, Host and CSP rules, apart from
  ADR-0029's image exception. It accepts no POST and exposes neither `/api/brief` nor
  `/api/action` in the MVP. No instruction or chat box in the MVP; the post-MVP hand-off is
  recorded in [ADR-0030](0030-office-handoff-to-opencode.md), and its dispatch gate stays
  closed until _all_ of ADR-0030's gates pass **and** a later ADR or PR explicitly enables
  Phase C. Passing tests never turns dispatch on by itself.
- Repository facts come only from `anvil doctor --json`, `anvil plan --offline --json` and
  `anvil crew status --json`. Crew status resolves the claim registry from the main worktree,
  so all three sources run in the same validated root. Validation and all three source
  commands use the same Git context, with repository-selection environment overrides such as
  `GIT_DIR` and `GIT_WORK_TREE` cleared. Show source failures beside successful results.
  Timestamp the snapshot and refresh it on demand; it is not live state.
- Validation reads only the Git metadata needed to check an explicitly configured slot root
  or an already-matched registered claim worktree, and refuses metadata resolution that would
  enter an unrelated checkout. Profile, status and session reads happen only after validation
  succeeds. User-global guidance inputs (playbook overrides such as `ANVIL_PLAYBOOKS`,
  installed skills, and anything under `ANVIL_CONFIG_HOME`) are used only if they resolve
  outside every Git checkout and worktree; otherwise they are ignored for that refresh with a
  visible notice.
- Every repository read in portfolio mode, including validation, is helper-free (no
  configured filters, fsmonitor, hooks or other repo-configured helpers), no-fetch and
  no-write, and stays within the validated checkout or a separately verified claim worktree:
  it does not descend into nested checkouts or follow links outside them. A failed in-scope
  read, such as an unreadable directory the profile walker skips today, must surface as a
  plan warning and a doctor degradation rather than be silently omitted. Any value that
  cannot be sampled or verified that way shows as unknown or unavailable, never as zero, an
  empty list or “no claims”. A failed status probe gives an unknown uncommitted count; an
  unreadable or corrupt claim registry is unavailable. The current CLI turns these failures
  into empty results in [the status probe](../../packages/git/src/index.ts) and [the claim
reader](../../packages/worktrees/src/index.ts); it must distinguish failures from verified
  empty results before the board shows those values. In portfolio mode, read
  `.anvil/claims.json` only as a regular file contained in the validated root and
  `.anvil/session.json` only as a regular file contained in the verified claim worktree. Do
  not follow symlinks in either path. An unsafe path is unavailable, not empty.
- **Presidency** and the semantic list always show all three slots. For a validated checkout,
  show read-only plan recommendations in CLI order, or one status card: “no recommendations”
  only if a complete plan succeeded with none, “plan unavailable” if it failed. Because `plan
  --json` reports profile, playbook and discovery warnings in one untyped `warnings` array,
  any non-empty `warnings` array marks the plan “partial” in both views. The plan CLI must
  also report its own lost audit coverage (rules caught as degraded) as a warning. The plan's
  “partial” marker stays separate from the doctor's “audit incomplete” marker; its
  recommendations are kept, and an empty partial plan is never shown as an unqualified “no
  recommendations”. A slot without a validated checkout shows one status card with its
  reason. Each card names the repo, reason and snapshot timestamp; recommendation cards also
  show the suggestion id and the read command behind it, shown as the exact argv and checkout
  root the office ran, noting that the office clears Git repository-selection overrides and
  applies the read restrictions above. Rerun with that context, it returns the displayed
  suggestion id only while the checkout and the user-global guidance inputs are unchanged;
  the card's snapshot timestamp marks when that held. Suggestion text, URLs and install hints are recommendations, not commands to
  run.
- **Dressing room** shows claims and worktree state from crew status. Before probing a claim
  worktree's state or reading its session metadata, the CLI must verify current membership:
  its canonical path exactly matches a registered worktree root of the slot's Git repository,
  not a subdirectory; a check run from that directory finds that its actual Git top-level is
  that path and its common Git directory is the slot's; and that worktree has the claim's
  branch checked out. The registry has no persisted stable worktree instance id, so a
  worktree recreated at the same path on the same branch of the same repository passes this
  view-only membership check by design. Phase C dispatch, only if a later decision enables
  it, additionally captures a per-instance identity at selection and re-compares it at submit
  and immediately before spawn, failing closed when it cannot; a same-path, same-branch
  replacement after selection is then refused. That requirement narrows only the dispatch
  route and does not change the MVP membership rule above. Missing or unverified paths show
  as unavailable. Agents at desks show process alive, not
  running, or liveness unknown, with a separate orphaned marker when reported. Liveness comes
  from the PID in the claim registry: the portfolio CLI validates the whole value, including
  the legacy decimal string ADR-0010 preserves, as a decimal PID within the supported range,
  treats any malformed value as “liveness unknown”, and reports confirmed presence, confirmed
  absence or unknown, so a probe error is unknown rather than “not running”. Presence is
  evidence about the recorded PID, not proof that the original agent still owns it. A
  rejected session file makes only the session metadata unavailable. Liveness is not
  activity. Do not read OpenCode session storage or show “% used” or “sleeping”; see
  [ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md).
- Every slot shows its reported doctor grade, or an explicit unavailable state, in both the
  office and the semantic list. **Medical department** admits only repos with a reported
  doctor grade of D or F. Any non-empty degraded report adds an “audit incomplete” marker in
  the office and semantic list without changing the grade or room membership. Always show a
  static “Hosted CI not checked” label in both the office and the semantic list, with no CI
  query or snapshot field. Hosted CI evidence needs a later ADR with an official read
  command.
- **Youth academy** shows only repos explicitly marked new. It never runs a new-project
  command or clones anything.
- This ADR chooses **isometric 2D only** for the office, with no WebGL. The office is another
  2D rendering of the same semantic cards, added to the list and task-centred 2D map that
  [ADR-0027](0027-3d-comparison-postponed.md) names as the supported views; ADR-0027's 3D
  deferral and evidence gate stay in force. A semantic list
  carries the same cards, rooms, statuses and evidence without images. Rooms and cards are
  keyboard-reachable; nothing depends on colour, hover or animation alone.
- The MVP meets #112's Work hand-off by showing each validated root, labeled “validated at
  snapshot time”, separately from its `anvil dashboard --repo <root>` command. Render the
  command with shell-appropriate quoting so the root stays one argument. The operator runs
  it, opens the printed startup URL and selects Work. The single-repo dashboard must clear
  the same Git repository-selection environment overrides for its CLI subprocesses, including
  the Work action runner, and for its startup revision probe. This hardens the existing
  command without changing ADR-0026's actions. A clickable cross-listener link is deferred
  until a later change provides a trusted listener-to-root binding; portfolio pages must
  never embed or forward another listener's token or cookie. The maintainer accepted this
  ADR on 2026-12-04, approving that narrowing.
- **No portfolio actions in the MVP.** Claim, Verify and Ship stay in single-repo Work under
  [ADR-0026](0026-dashboard-gated-actions.md). A later ADR for office-initiated or
  office-targeted actions must keep destination resolution and enforcement in the CLI.
  [ADR-0030](0030-office-handoff-to-opencode.md) records the post-MVP hand-off; it adds no
  portfolio Claim, Verify or Ship and leaves ADR-0026's three Work actions unchanged, and its
  dispatch gate stays closed until _all_ of ADR-0030's gates pass **and** a later ADR or PR
  explicitly enables Phase C. Passing tests never turns dispatch on by itself.
  Portfolio Ship may update tickets only in the three named repos, including comments,
  transitions and PR auto-close directives. The CLI must pin effective push and PR
  destinations to the slot's repo and refuse on mismatch or uncertainty. The ticket rule
  blocks portfolio shipping, not the view-only MVP.

## Amendment 2026-12-16: Presidency cards group slot-level facts

Measured on the maintainer's `anvil` slot (13 plan suggestions), each Presidency
recommendation card repeated the same eleven or twelve slot-level lines, the room list was
6,367 px tall, and the other two slots' status cards started about seven screens down.

- Each slot renders **one slot card** carrying the facts that are the same for all of its
  suggestions: repository, snapshot timestamp, plan complete/partial and warnings, the exact
  read command argv, checkout root, the Git-context note, doctor grade, audit-incomplete
  lines, and the validated-root hand-off commands (with the "Open the printed startup URL"
  instruction).
- A recommendation card carries only what is unique to it: its title (prefixed with the
  slot), the reason, and the suggestion id to rerun. The suggestion id is still the handle
  that the slot card's read command returns.
- All slot cards render before any recommendation card, in fixed slot order, so one
  repository's suggestions cannot bury another slot's status. Recommendation cards stay in
  CLI order within their slot.
- Nothing is dropped: every fact above remains in the semantic list (ADR-0032's exactly-once
  rule still holds), still without images, and still reachable by keyboard.

## Consequences

- Loading or refreshing the board never claims, verifies, ships or starts an agent. Test that
  portfolio credentials alone cannot authorize requests on any other dashboard listener.
- Fixtures produce a deterministic board and leave a fourth sibling unqueried. Test that
  missing, unconfigured and linked-worktree slots stay visible with their reasons. Test that
  a configured checkout that becomes available after launch is pinned on its first successful
  validation on refresh and that the pin stays fixed until restart. An unrelated checkout or
  an origin changed to another repo after startup, directly or by a URL rewrite, shows
  “identity mismatch”. Test that repository-selection overrides cannot redirect validation or
  the source commands. No unvalidated slot runs snapshot commands or offers a handoff. Test
  that the hand-off shows a root containing spaces separately, labels it “validated at
  snapshot time” and passes it as one argument in the rendered command. Test the hand-off
  with `--repo` pointing to one checkout and inherited `GIT_DIR` and `GIT_WORK_TREE` pointing
  to another; the startup revision probe, snapshot and action subprocesses must all use the
  `--repo` checkout. Test startup from an unlisted checkout and from outside Git, in both
  cases with all three slots unavailable and no launch-directory repo query.
- Test per-slot flag precedence and both `office.json` aliases: a lookup outside Git that
  links into a checkout or worktree, and a lookup inside one that links out. Neither alias
  supplies settings; both show a notice.
- Test that grades and suggestions match the CLI and that suggestion text, URLs and install
  hints are not shown as commands. An empty complete plan, a failed plan and a partial plan
  (any non-empty `warnings`) with no suggestions show distinct statuses on the board and in
  the list. A degraded A and a degraded F keep their grades and show “audit incomplete” in
  both views; only the F appears in Medical. Test that both views show “Hosted CI not
  checked” with no CI query or snapshot field.
- Test that `ANVIL_PLAYBOOKS` or `ANVIL_CONFIG_HOME` pointing into the fourth sibling
  supplies no guidance and shows a notice, that a rule the plan's audit caught as degraded
  makes the plan partial, and that running a card's shown argv in its shown context, with
  unchanged inputs, returns the displayed suggestion id. Test that `--office` with `--repo`,
  a repeated or unknown `--office-slot`, and `--office-slot` or `--theme` without `--office`
  are startup errors.
- Test that a nested checkout inside a slot and a link from a slot into the fourth sibling
  supply no evidence, and that an unreadable directory makes the plan partial and the audit
  incomplete instead of yielding “no recommendations” or a complete audit. Test that A, B and
  C grades appear for their slots in both views.
- Reuse [the setup regression](../../packages/cli/test/setup.test.ts) to test that portfolio
  reads do not run a configured clean filter. In both views, test that a failed status probe
  shows an unknown uncommitted count and a corrupt claim registry shows as unavailable. Test
  that neither state reader follows symlinks in the file or parent path or accepts
  non-regular files: the registry shows as unavailable and session metadata as unavailable,
  while a verified PID result survives a rejected session file and a missing or unverifiable
  PID stays “liveness unknown”.
- Test that missing worktrees show as unavailable. Unknown liveness is not “not running”, and
  unqueried CI is not passing. These distinctions survive in text. Test that a claim path
  reused by an unrelated checkout, by another branch of the same repository, or pointing at a
  subdirectory of the correct worktree, or replaced by a checkout of a different repository
  on the same branch name, shows as unavailable without a state probe or a session metadata
  read. Test that an invalid or numeric-prefix PID, or a probe error, shows “liveness
  unknown”, not “not running”.
- [ADR-0007](0007-distribution-git-install.md)'s single-file distribution still applies. No
  new runtime dependencies or native addons. MCP gets a smoke test only, not new tools.

## Alternatives rejected

- **Discover every GitHub repo or scan a parent directory.** Neither shows which checkouts
  the operator meant to include. The named identities and roots are the boundary.
- **Open on the room map.** It makes the operator explore before finding the next action. The
  rooms explain the board; they do not replace it.
- **Infer agent activity or CI health from missing evidence.** A sampled process check is not
  a work log, and an unqueried check has no verdict.
- **Put writes or an instruction box on the board.** A card is evidence to consider, not
  permission to act.
