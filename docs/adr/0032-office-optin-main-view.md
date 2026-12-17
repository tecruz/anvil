# ADR-0032: The Office is the maintainer's opt-in main view, and every card renders once

- Status: accepted
- Date: 2026-12-07
- Accepted: 2026-12-07 (Tiago confirmed defaults (a)–(c) on 2026-12-07)
- Amends [ADR-0028](0028-portfolio-presidency.md) for the default view and the single-card
  rendering rule
- Names [ADR-0025](0025-local-dashboard.md): the classic page stays byte-for-byte unchanged,
  including the `--repo` hand-off
- Names [ADR-0026](0026-dashboard-gated-actions.md): the three Work actions are untouched
- Names [ADR-0029](0029-presentation-only-png-themes.md): theme labels still never reach the
  semantic list
- Restates [ADR-0030](0030-office-handoff-to-opencode.md): Phase C (dispatch) stays OFF
- Amended: 2026-12-16 (both tool forms start collapsed at every width)

## Context

The maintainer asked for the Office to become his main view, on his terms:

> The office is just for me and my three repos: make it my opt-in main view, polish first

The polish shipped first (#144). This ADR is the second step.

The Office is already the right place to answer "what do I need to do next?" across those
repos, but it is reachable only through a flag, and every item is rendered twice. In
`packages/dashboard/src/office-client.ts`, the scene rail renders one card per item, and the
"Rooms and facts" list renders the same item again. On real data that is 18 rail cards plus
18 list entries and a page over 13,000px tall at 1440x900. The duplicate is not decorative: the rail carries the interactive floor focus,
and the list carries the canonical room names and the image-failure fallback.

## Decision

### Scope unchanged

The Office stays pinned to `tecruz/anvil`, `tecruz/CountryTracker` and
`tecruz/cannon-clash`, in that order ([ADR-0028](0028-portfolio-presidency.md)'s fixed slots).
There is no sibling scan, no GitHub enumeration and no cloning. This ADR changes how the
pinned portfolio is opened and rendered, not what it may read.

### Opt-in main view

`office.json` gains one optional key: `"defaultView": "office"`. A bare `anvil dashboard`
opens the Office only when that key is loaded from a valid document; for everyone else the
classic single-repo page is byte-for-byte unchanged. The accepted values are exactly
`"office"` and `"single"`; an absent key means `"single"`.

The view is resolved **before** launch-directory repository discovery. This amends the
mechanism in [ADR-0028](0028-portfolio-presidency.md)'s Decision, not its guarantee:
Office mode, whether selected by the flag or by the preference, still never queries the
launch directory for a repository. `main.ts` reads `office.json` once for `dashboard`,
resolves the view through the same function the command uses, and hands that one read to
the command so discovery-skip and behaviour cannot diverge.

### Flag surface

- `--office` still forces the Office.
- `--repo <root>` always opens the classic single-repo page, even when the preference is
  set, so the [ADR-0030](0030-office-handoff-to-opencode.md) hand-off
  (`anvil dashboard --repo <root>`) keeps working and stays quiet.
- `--single` forces the classic page.
- `--office` with `--single` is a usage error; `--office` with `--repo` remains a usage
  error.
- `--office-slot` and `--theme` are valid whenever Office mode is active, from the flag or
  from the preference, not only with the literal `--office` token.

### Failure model

A missing file is "no preference". A rejected file, whether unsafe, unreadable or invalid,
also means "no preference": the bare `anvil dashboard` opens the classic page with a visible
notice naming the rejection and the two escapes, fixing the file or passing `--office`.

The notice is text-mode only (`ctx.say`), which is a no-op in `--json`. The single-repo JSON
envelope is deliberately unchanged and gains no key. A broken file must never silently
redirect anyone, but a hard startup error is rejected because a config typo should not take
away the user's working dashboard.

### Two listeners stay separate

The Office listener and the single-repo listener never merge. Each binds its own loopback
port with its own token and cookie, and neither accepts the other's authority. The hand-off
remains text-only: `anvil dashboard --repo <root>`.

### Phase C stays OFF

This ADR restates [ADR-0030](0030-office-handoff-to-opencode.md): dispatch is
not enabled. Passing tests never enables it, and this PR adds no route and no write. The
Office remains GET/HEAD only, with its own cookie, Host checks and CSP.

### Dedupe: every card renders once

This amends the "both views" rule in [ADR-0028](0028-portfolio-presidency.md): wherever it
requires a fact "in both the office and the semantic list" or "on the board and in the list",
a per-item fact now appears once, on the single card, and the floor stays decorative. The
static "Hosted CI not checked" label is not a card and stays in both the scene and the list.
Each item renders **once**, in the "Rooms and facts" list.

- The list items become the focusable cards: `.office-card`, `tabindex="0"`, and
  `aria-label="<room>: <title>"`.
- Focusing a card scrolls and highlights **only the floor viewport**. It never calls
  `scrollIntoView` and never scrolls the page.
- The scene rail (`office-details-rail`, `office-zone-cards`, `scene-room-*`) is removed.

All semantic content is preserved on the single card: doctor grades, "audit incomplete",
plan "partial"/"unavailable", "Hosted CI not checked", evidence lines, suggestion id plus
read command/argv and root, the snapshot timestamp, and canonical room names regardless of
theme labels. When the atlas fails, the scene hides and the list is still complete and
focusable, with no floor scroll.

The list was chosen as the single rendering because it already carries the canonical room
names and survives image failure; the rail only existed when the PNG decoded. The room-nav
links already target `#list-room-*`, so removing the rail leaves every native anchor valid.

### Opening position

There is no auto-focus and no auto-scroll on load. Moving focus on load is focus theft for
screen-reader users, and it is impossible without JavaScript anyway. [ADR-0028](0028-portfolio-presidency.md)'s
title is read as **reachability**: Presidency is the first room-nav link
and the first list section, one native
anchor away, working without JavaScript. After dedupe, the Presidency cards are the first
cards in the list directly below the floor. The floor remains reachable through the skip
link, which is visible below 64rem and shown on focus from 64rem.

## Amendment 2026-12-16: the tool forms start collapsed at every width

Measured at 1440x900, the two tool forms occupied the whole first viewport (the scene began
at y = 480, the first Presidency card at y = 1,113), although the board is meant to answer
"what do I need to do next?" first. ADR-0028's opening position and this ADR's
`Opening position` section are unchanged: nothing is auto-focused or reordered.

- The HTML keeps both `<details>` elements **open**, so without JavaScript every control is
  still visible. The script closes both once at load, at every width, and then leaves them
  alone: a user toggle wins, a snapshot refresh never re-collapses, and there is no
  viewport-driven reopening. The earlier narrow-only collapse and its media listener are
  removed.
- DOM order stays `questions < hand-off < scene < list`. The compact jump to the board is
  the always-visible room navigation: Presidency is its first link and the first list
  section, one native anchor away, working without JavaScript.
- The OpenCode launcher-target note appears once, in the questions panel, instead of
  verbatim in both panels.

## Consequences

- A maintainer can make the Office his main view by setting one documented key; everyone
  else sees exactly the page they saw before.
- Every item has one rendering, one tab stop and one place for its facts. The list keeps the
  canonical names and the image-failure fallback; the floor keeps its focus-scroll
  behaviour.
- `--repo` and `--single` are the explicit escapes, and the ADR-0030 hand-off produces no new
  output.
- An older anvil that does not know `defaultView` rejects the whole document, slots too, with
  a visible notice on `--office` launches. That is visible and recoverable, and no compat shim
  weakens the closed-schema rule.

## Confirmed defaults

Tiago confirmed defaults (a)–(c) on 2026-12-07. They were proposed in the #145 PR and are
now the accepted decisions of this ADR.

**(a) `office.json` `"defaultView": "office"`, not an environment variable such as `ANVIL_DASHBOARD=office`.**
An environment variable is inherited by every child process, including the CLI subprocesses
both dashboards spawn and any shell that runs the rendered `anvil dashboard --repo <root>`
hand-off. An exported variable could therefore silently flip the hand-off to the Office,
which is exactly the behaviour this ADR forbids. It also needs shell-profile wiring to
persist and bypasses the strict 16 KiB no-follow validator. `office.json` is already the
user-global Office config, persists by existing, and rides the existing strict validation.
Single flip point: `dashboardViewPreference` in `packages/cli/src/office/config.ts`.

**(b) Keep `--office`/`--repo` and add `--single`.** `--single` is the narrow, boolean-only
override. `--view office|single` would add a value flag that re-spells existing booleans and
widens the flag surface [ADR-0028](0028-portfolio-presidency.md) pinned.
`--office-slot`/`--theme` become valid whenever Office mode is active, and the error message
names the preference alternative. Conflicts are exactly the truth table below. Single flip
point: `resolveDashboardView` in `packages/cli/src/office/view.ts`.

**(c) Open with no auto-focus; Presidency stays first.** Moving focus on load is focus theft
and impossible without JavaScript; reordering the DOM would break the pinned
questions < hand-off < scene < list order. Presidency is already the first room-nav link and
the first list section, reachable by one native anchor that works without JavaScript.
Single flip point: none, because this decision needs no code; it is the current
behaviour and stays that way.

## Truth table

| `--office`    | `--repo` | `--single` | office.json `defaultView`           | opens                                          | notes                                                       |
| ------------- | -------- | ---------- | ----------------------------------- | ---------------------------------------------- | ----------------------------------------------------------- |
| -             | -        | -          | absent / `"single"` / file rejected | **classic**                                    | byte-for-byte unchanged; a rejected file adds a text notice |
| -             | -        | -          | `"office"` (valid)                  | **office**                                     | no launch-directory discovery                               |
| yes           | -        | -          | any                                 | **office**                                     | flag wins; `--office-slot`/`--theme` allowed                |
| -             | yes      | -          | `"office"`                          | **classic**                                    | the ADR-0030 hand-off keeps working                         |
| -             | -        | yes        | `"office"`                          | **classic**                                    | an explicit no-op override                                  |
| yes           | yes      | -          | any                                 | usage error, exit 2                            | unchanged                                                   |
| yes           | -        | yes        | any                                 | usage error, exit 2                            | new                                                         |
| -             | -        | yes        | absent                              | **classic**                                    | harmless explicit no-op                                     |
| no `--office` | -        | -          | absent                              | `--office-slot`/`--theme` are a usage error    | the message names both escapes                              |
| no `--office` | -        | -          | `"office"`                          | **office**; `--office-slot`/`--theme` accepted | new rule                                                    |

## Testing

- The truth table above, including `--office` with `--single` exiting 2 with `USAGE`.
- A bare dashboard with `defaultView: "office"` opens the Office envelope and serves
  `/api/snapshot`; the same launch from an unlisted checkout produces no `def_repo` event for
  the launch directory.
- `--single` and `--repo` with the preference set produce single-repo envelopes with a
  `repository` field, and add no override notice in text mode.
- `--office` with a missing or `"single"` preference still opens the Office.
- `--office-slot`/`--theme` without `--office` but with the preference open the Office.
- A broken `office.json` opens the classic page with `office.json rejected: ...` on stdout;
  outside a repository the existing `NotAGitRepo` error follows the notice, never silence.
- `defaultView: "office"` with no slots starts with three `not-configured` cards.
- Exactly-once rendering: the total `office-card` count equals the item total, and no
  `office-list-item`, `office-details-rail`, `office-zone-cards-*` or `scene-room-*` exists.
- Focus from a list card scrolls only the floor viewport and blur clears the highlight.
- Image failure keeps every card complete and focusable, and focus scrolls nothing.
- Every other [ADR-0028](0028-portfolio-presidency.md) assertion is unchanged.

## Alternatives rejected

- **An `ANVIL_DASHBOARD=office` environment variable.** It is inherited by child processes,
  including the rendered `anvil dashboard --repo <root>` hand-off, it is not persistent
  without shell-profile wiring, and it bypasses the strict office.json validator.
- **A `--view office|single` value flag.** It re-spells two booleans that already exist and
  widens the parse surface for no new capability.
- **Auto-focusing the board on load.** It steals focus from screen-reader users, and it cannot
  be done without JavaScript. Reachability, not focus capture, is the guarantee.
- **Keeping the rail as the single rendering.** It loses the canonical room names, breaks the image-failure completeness contract, and orphans the
  `#list-room-*` room-nav targets.
- **A hard startup error on a broken `office.json`.** A config typo would take away the
  working dashboard. A visible notice plus the classic page fails open, not silent.
