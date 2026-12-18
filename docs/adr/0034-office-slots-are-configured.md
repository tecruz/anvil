# ADR-0034: Office slots are configured, not hard-coded

- Status: accepted
- Date: 2026-12-18
- Amends: [ADR-0028](0028-portfolio-presidency.md)
- Extends: [ADR-0029](0029-presentation-only-png-themes.md) (themes stay presentation),
  [ADR-0030](0030-office-handoff-to-opencode.md) and
  [ADR-0033](0033-enabling-office-dispatch.md) (identity of a dispatch target)
- Milestone: Office follow-on

## Context

[ADR-0028](0028-portfolio-presidency.md) fixed three Office slots with three GitHub
identities: `anvil` = `tecruz/anvil`, `CountryTracker` = `tecruz/CountryTracker` and
`cannon-clash` = `tecruz/cannon-clash`. The board, floor and theme are built for exactly
three rooms, and the identity table is duplicated in the CLI
(`packages/cli/src/office/slots.ts`) and the dashboard
(`packages/dashboard/src/office-client-model.ts`), kept equal by a test.

That made the Office a view of one person's repositories. Any other checkout is reported
as an identity mismatch, and the slot names mean nothing outside those three repos. The
hand-off ownership check and dispatch's "the issue belongs to the slot's repository" check
both read the same fixed table.

Broadening the Office means letting an operator name their own checkouts and the GitHub
repositories they are expected to be, without weakening the rule that the named roots and
identities are the boundary.

## Decision

**Keep the three-slot board, and make each slot's id and expected GitHub identity
configuration.** The board has exactly three rooms, so the maximum stays three; what
changes is that the three can describe any repositories.

### `office.json` version 2

```json
{
  "version": 2,
  "slots": [
    { "id": "main", "root": "/home/me/src/widgets", "repo": "acme/widgets" },
    { "id": "api", "root": "/home/me/src/widgets-api", "repo": "acme/widgets-api" },
    { "id": "docs", "root": "/home/me/src/docs" }
  ],
  "theme": "default",
  "youthAcademy": ["docs"],
  "defaultView": "office"
}
```

- `slots` is an ordered array of 0 to 3 entries. Array order is board order. A repeated id
  rejects the document.
- `id` must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`. It is a label and a key, never a path,
  command or URL. It is untrusted text and must be escaped wherever it is rendered (HTML
  text, attribute values, embedded script strings).
- `root` is an absolute path, as in v1.
- `repo` is optional `owner/name` for `github.com`. When present, both the repo-local
  `remote.origin.url` and the effective origin URL must match it, with the unchanged
  grammar. When absent, the slot's identity is the GitHub origin Git reports, marked
  `detected`: a checkout with no GitHub origin still validates for the read-only board, but
  the hand-off ownership check and dispatch refuse with a reason. A configured identity is
  the trust anchor; a detected one is a description, and is labelled as such.
- `youthAcademy` names slot ids from the document.
- Version 1 is still read: its three fixed names map to their existing identities in board
  order, with a deprecation notice. Version 2 is the documented form. Anvil never writes
  `office.json`.

### Flags

`--office-slot <id>=<root>` sets the root of that id. An id defined in `office.json` is
overridden; an id not defined there is added, up to three, like a file entry without `repo`
(so its identity is detected). A repeated id or a non-absolute root stays an error, and the
"unknown slot" error disappears because there is no fixed list left.

### Identity and trust

Each slot validation carries its identity and its source (`configured` or `detected`).
The existing per-slot rules do not change: the root must be the canonical main worktree,
never a linked one; when an identity is configured, both origin URLs are compared against
it; the root is pinned after its first validation; links and paths inside checkouts are
refused; unvalidated slots run no source command and offer no hand-off.

The hand-off, the questions scope and dispatch read the identity from the snapshot instead
of a hard-coded table. The duplicated identity tables are removed. Dispatch still requires
the ticket's repository to equal the slot's identity; with a detected identity that value
comes from the origin, and an unknown origin is a refusal, never a wildcard.

### Board mapping

A slot's **position** maps to the existing room, zone and atlas geometry; its id is only a
label. Themes keep their four position-based room labels ([ADR-0029](0029-presentation-only-png-themes.md)).
The Presidency list, the semantic list, the questions scope, the hand-off selector and the
dispatch selection iterate the snapshot's slots in order, never a constant list.

### Limits

Three slots, 32-character ids, the existing 16 KiB file cap, and the existing read
protections (regular file, no link components, outside every checkout and worktree). No
sibling scanning, no cloning and no GitHub enumeration: ADR-0028's boundary stands.

## Consequences

- The Office works for any operator with up to three checkouts; the maintainer's
  repositories become one configuration rather than the product.
- Slot ids enter the page from configuration, so every rendering path needs escaping or
  `textContent`, with a hostile-id test.
- The snapshot gains additive identity fields. Existing readers keep working, so
  `schemaVersion` stays 1.
- Version 1 stays supported for a deprecation window; tests that relied on the fixed names
  move to an explicit fixture configuration.
- A flags-only launch no longer assumes the maintainer's identities: it detects them.
  An operator who wants an enforced identity writes it in `office.json`.

## Alternatives rejected

- **More than three slots.** The board, floor and theme are built for three rooms; a
  fourth is a new layout decision, not a config change.
- **Always derive the identity from origin.** A wrong checkout would then define its own
  expected identity, removing the mismatch check that protects the operator.
- **Keep the three names as positions.** That is still the maintainer's model: a user
  would be told their repository is "CountryTracker".
- **Scan siblings or enumerate GitHub.** Already rejected by ADR-0028; the named roots
  remain the boundary.
- **A repo-local `office.json`.** A repository would choose what the operator's board
  reads; the user-global file stays the only source.

## Testing requirements

- Version 1 maps to the legacy three slots with its notice; version 2 preserves array order.
- A repeated id, four slots, an invalid id, a relative root and an oversized file are refused
  with the whole document rejected.
- Hostile ids (`<`, `"`, `'`, `&`, backtick, `</script>`) render inert in the page, the
  option lists and the embedded script.
- A flag overrides a file root and can add a third slot; a repeated flag is an error.
- A configured identity mismatch is `identity-mismatch`; a detected identity is labelled
  detected; a checkout without a GitHub origin is readable but refuses hand-off and dispatch.
- Dispatch refuses a ticket whose repository differs from the slot identity, and refuses an
  unknown identity.
- Board order, question scope and the hand-off selector follow the snapshot, not a constant
  list; themes label rooms by position.
- `npm run check` stays green on Windows, Linux and macOS, including the docs check.
