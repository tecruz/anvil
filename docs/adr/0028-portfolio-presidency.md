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

The dashboard is a view over CLI JSON, not a second source of truth. Each single-repo
listener also runs actions in one working directory. Comparing checkouts does not require
a GitHub inventory, a live agent monitor, or a way to retarget that listener.

## Decision

**Add an opt-in, view-only portfolio whose home is the Presidency board: what I need to
do next.** The single-repo dashboard remains the default.

- The MVP has three fixed GitHub repository identities: `tecruz/anvil`,
  `tecruz/CountryTracker` and `tecruz/cannon-clash`. The operator names one local checkout
  root per slot at startup by flag or user-global config, never by repo config or HTTP.
  Validate the root and its configured `origin` URL against the slot's GitHub host, owner
  and repo using only local Git metadata, without a fetch or other network request. A
  mismatch is shown as “identity mismatch” and treated as unavailable: no snapshot
  commands and no Work link. Missing checkouts also stay visible as unavailable without
  blocking startup or hiding the others. Do not scan siblings, enumerate GitHub or clone.
- The portfolio listener serves its page and snapshot at `/` and `/api/snapshot`, with
  `/app.js` and `/app.css`, using GET and HEAD only. It follows ADR-0025's loopback,
  token, session cookie, Host and CSP rules, with the image exception in
  [ADR-0029](0029-presentation-only-png-themes.md). It accepts no POST at all: neither
  `/api/brief` nor `/api/action` is exposed on that listener.
- The repository facts come only from `anvil doctor --json`, `anvil plan --offline --json`
  and `anvil crew status --json`, run in the validated checkout. Show source failures
  alongside the results that succeeded. Timestamp the snapshot and refresh it on demand;
  it is not live state.
- **Presidency** shows actions to consider. Every next-action card names the repo, the
  evidence-backed reason, the snapshot timestamp, the official read command that
  reproduces the evidence in that checkout, and the suggestion id where applicable.
  Plan suggestions are **recommendations**, not assignments or commitments. Show a
  separate **Action** command only when the CLI output itself supplies a runnable official
  command. Prose, URLs and install hints that are not runnable commands stay recommendations.
- **Dressing room** shows claims and worktree state. Agents at desks come only from
  `anvil crew status --json`: process alive, not running, or liveness unknown, with a
  distinct orphaned marker when reported. Liveness is not activity. Do not read OpenCode
  session storage or show “% used” or “sleeping”; see
  [ADR-0010](0010-cost-is-read-from-the-hosts-ledger.md).
- **Medical department** admits only repos with a reported doctor grade of D or F. Any
  non-empty degraded report adds an “audit incomplete” marker on that repo's row or card
  and in the semantic list, whether its grade is A–C or D/F. The marker changes neither
  the grade nor room membership. Hosted CI is not queried or included; it needs a later
  ADR with an official read command.
- **Youth academy** shows only selected repos explicitly marked new in user-global
  config. It never runs a new-project command or clones anything.
- The office is **isometric 2D only**, with no WebGL. It does not reopen
  [ADR-0027](0027-3d-comparison-postponed.md). A semantic list carries the same cards, room
  assignments, statuses and evidence without images. Rooms, cards and links are
  keyboard-reachable; nothing depends on colour, hover or animation alone.
- A card for an available checkout links to a single-repo Work view on a separate
  listener. That listener has its own token and session cookie and one working directory
  bound at startup. How those listeners start is left to implementation; no browser
  request can select or change a listener's checkout. Following a link runs no action.
  Claim, Verify and Ship remain confirm-gated under
  [ADR-0026](0026-dashboard-gated-actions.md). There is no instruction or chat box in the
  MVP; instructions are a separate decision in issue #114 and future ADR-0030.
- Ship from an office-linked Work view may update a ticket only if the claim's resolved
  ticket destination is one of the three named repositories. Ship preserves the claim's
  hosted ticket URL, so an approved checkout alone does not prove where the write goes.
  The listener must have this policy in force before it offers Ship, and the Ship path
  must enforce it against the destination it would actually write to. If the destination
  is outside the set or cannot be verified as inside it, skip all ticket writes and say
  why in the result. This does not block the view-only board or change standalone
  single-repo dashboards or direct CLI Ship.

## Consequences

- Loading or refreshing the board never claims, verifies, ships or starts an agent.
  Test with two Work views that neither can act on the other's checkout.
- Fixtures must produce a deterministic board, leave a fourth sibling unqueried, and
  show an unavailable checkout without hiding the others. Supply an unrelated checkout
  in an approved slot and assert “identity mismatch”, no snapshot commands and no link.
- Test that grades and recommendations match the CLI and that prose or URL advice is not
  shown as a command. A degraded A and a degraded F both show “audit incomplete” in the
  office and list, keep their grades, and only the F appears in Medical.
- Test Ship from an office-linked Work view for an approved checkout whose claim points
  to an outside ticket. No ticket comment or transition is attempted, and the result
  says the updates were skipped.
- Absence never implies a status: an unavailable checkout is not clean, unknown liveness
  is not “not running”, and unqueried CI is not passing. These distinctions survive in text.
- The single-file distribution in [ADR-0007](0007-distribution-git-install.md) still
  applies. No new runtime dependencies or native addons. MCP gets a smoke test only,
  not new tools.

## Alternatives rejected

- **Discover every GitHub repo or scan a parent directory.** Neither shows which
  checkouts the operator meant to include. The named identities and roots are the boundary.
- **Open on the room map.** It makes the operator explore before finding the next action.
  The rooms explain the board; they do not replace it.
- **Infer agent activity or CI health from missing evidence.** A sampled process check
  is not a work log, and an unqueried check has no verdict.
- **Put writes or an instruction box on the board.** A card is evidence to consider,
  not permission to act. Actions belong in the bound, confirm-gated Work view.
