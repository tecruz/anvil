# ADR-0029: Office PNG themes change only visuals and labels

- Status: accepted
- Date: 2026-11-30
- Accepted: 2026-12-04
- Companion to [ADR-0028](0028-portfolio-presidency.md)
- Amends [ADR-0025](0025-local-dashboard.md) for one image route and an `img-src` exception,
  both limited to the portfolio listener
- Milestone: Office MVP (#112)

## Context

The isometric office needs a small atlas for its rooms and desks. The public repository
cannot ship someone else's club identity. Operators can choose local art, but a skin
must not change what the board knows or does.

ADR-0025 requires a strict CSP. The current policy in
[`packages/dashboard/src/server.ts`](../../packages/dashboard/src/server.ts) sets
`img-src 'none'`. The atlas needs one narrow exception, not a general-purpose asset server.

## Decision

**Ship one original, made-up football club as the default isometric 2D theme. Allow one
private local PNG theme selected at startup. Themes remap visuals and display labels only.**

- The default pixel-art atlas uses original or permissively licensed art: CC0, MIT,
  Apache or BSD. CC-BY requires shipped attribution; NC art is not allowed. Use no real
  club names, crests or trademarks, or look-alike colours or kits. Record the author,
  source, license and modifications beside the art, for example in
  `packages/dashboard/art/PROVENANCE.md`.
- Select the override from `--theme <id>` if the flag is given; otherwise use the `theme`
  value from the user-global `office.json` allowed by ADR-0028. A file `theme` value that
  is present gets a type and id-syntax check; if it fails, show a notice. Resolve and read
  theme files only for the selected id, so a syntactically valid, unselected file id whose
  files are missing produces no notice. Do not scan for themes. Read only
  `${ANVIL_CONFIG_HOME:-~/.anvil}/themes/<id>/{theme.json,office.png}`. The id is 1-32
  characters: lowercase ASCII letters, digits and hyphens, starting with a letter or digit.
  Reject traversal, symlinks and junctions. Require regular files and keep the resolved
  directory and files under the resolved themes root. Check the resolved root, theme
  directory and both files for Git checkout or worktree ancestry, including nested
  checkouts. [ADR-0019](0019-approval-authority-is-a-user-owned-store.md) records why
  `ANVIL_CONFIG_HOME` can point inside a checkout; this ADR defines the theme boundary, not
  ADR-0019's approval-store rules.
- `theme.json` has exactly three required keys: `version` (the number `1`), `name`
  (plain display text) and `labels` (an object). Allowed label keys are `presidency`,
  `dressingRoom`, `medical` and `youthAcademy`. Each is optional, and `labels` may be an
  empty object; omitted labels keep their defaults. `name` and each provided label value
  must be a string that is non-blank, contains no control characters and is at most 40
  characters. Reject unknown keys, wrong types and markup. Render display text
  as text, never markup. Accept no SVG, HTML, JavaScript, CSS, fonts or URLs from a theme.
- Cap `theme.json` at 16 KiB and `office.png` at 2 MiB. Require a PNG signature and
  valid IHDR, at most 4096 pixels per dimension and 8 megapixels total. At startup
  the server checks that the IHDR dimensions cover the tile layout and rejects an
  undersized atlas. The application owns the tile layout and documents it with the
  default atlas. Tests pin these limits; tightening is allowed, loosening requires
  an amendment.
- A theme cannot change repositories, evidence, room assignments, status meanings,
  routes, action availability or targets, confirmation copy, or CLI argv. Labels
  are presentation metadata in the authenticated portfolio snapshot, not repo facts
  or a separate manifest route. The semantic list keeps canonical room names.
- If the selected value is malformed or startup validation rejects the override, including
  missing files or an undersized atlas, show a visible notice and use the full default theme
  without discarding valid slot roots or Youth academy marks. Reject the whole file only
  for an unsafe `office.json` path or an unreadable or invalid document. The browser
  applies override labels only after successful PNG decode. A browser-side asset load
  or decode failure, including an HTTP error such as an authorization failure, uses one
  text-only fallback: canonical labels, no art, a visible notice and a complete semantic
  list. This is a narrow exception to #112's default-theme fallback because the fixed
  route serves only the startup-selected bytes.
- Only portfolio responses use `img-src 'self'`; single-repo listeners keep
  `img-src 'none'`. Other CSP directives stay unchanged. The sole image route is
  `GET/HEAD /assets/office.png`, with the same token or session cookie and Host checks
  as other portfolio reads. Serve the selected startup bytes from memory through a
  binary send path with `image/png`, the correct byte length, and the existing
  `no-store`, `nosniff` and CSP headers. HEAD sends headers only. No request maps to
  a file or selects a theme, and there is no fallback image route.
- Bundle the default atlas into `cli.js` for both artifacts: the root `anvil` git-install
  package ships `packages/cli/dist/cli.js`, `README.md` and `LICENSE` per
  [ADR-0007](0007-distribution-git-install.md); the registry package `@anvil-workflows/cli`
  ships `dist/cli.js` with the staged `README.md` and `LICENSE` per
  [ADR-0012](0012-versioned-prebuilt-distribution.md) and
  [ADR-0023](0023-npm-package-name-is-anvil-workflows.md). Cap the bundled default atlas
  at 48 KiB of PNG bytes, in line with a compact pixel spritesheet in the low tens of
  kilobytes. The build reports the atlas's own byte count beside the existing aggregate
  bundle size and fails when the atlas exceeds that budget, and a test checks the bundled
  PNG's byte count.
  Tightening is allowed; loosening requires an amendment. Put attribution and notices in
  files both artifacts ship. No package allowlist or workflow changes, new runtime
  dependencies or native addons.
- Private themes stay local. Never commit or publish them, include them in fixtures
  or screenshots, or pack their files or bytes into either artifact.

## Consequences

- The semantic list carries all facts without images and stays keyboard-reachable. With
  either theme, contrast and visible focus must hold, the layout must work at 200% zoom,
  and no fact may depend on colour, hover or animation alone. Test that valid overrides
  leave every control with a visible or accessible name and keep canonical room names
  in the list.
- Use an injected `ANVIL_CONFIG_HOME` and synthetic skins. Test that a valid flag-selected
  theme is used and a malformed file `theme` only adds a notice. Test that a malformed or
  rejected flag-selected theme uses the default with a notice even when the file theme is
  valid. Without the flag, test that a valid file theme is used and a malformed or rejected
  file theme gives a notice and the default. Valid slot roots and Youth academy marks
  survive each failure.
- Startup rejection tests cover traversal, links, nested checkouts, byte and image limits,
  undersized atlases, non-PNG bytes, invalid ids, unknown keys, and markup, blank text,
  control characters or text over 40 characters in `name` or labels; expect a notice and
  default art and labels.
  Browser tests cover an asset authorization error and a broken PNG payload that passes
  startup checks; in both cases expect a notice, canonical labels, no art and all facts
  in the list. Restart without the override to verify default art returns.
- A valid synthetic skin changes only art and labels; evidence, actions, confirmation
  copy and argv stay identical. HTTP tests pin the exact CSP, including `img-src 'self'`
  on portfolio responses and `img-src 'none'` on single-repo responses. Both asset
  methods require authorization and reject a foreign Host.
- Pack tests inspect both actual tarballs for their existing allowlists, the bundled
  default atlas, required notices, and the absence of private-theme files or bytes.

## Alternatives rejected

- **Serve a theme directory or use an image CDN.** A fixed in-memory asset is enough.
  Neither filesystem paths nor external origins belong in the browser contract.
- **Allow `data:` images, SVG skins or custom CSS.** They widen the policy or let a theme
  supply markup or styling rules. The office needs one PNG, not another way to build the page.
- **Let repo config select a skin.** Opening a checkout should not let it select local
  files or change how the operator reads the board.
- **Ship a real club identity or publish a private override.** The default must be
  redistributable with a distinct identity. A private override is not part of a release.
