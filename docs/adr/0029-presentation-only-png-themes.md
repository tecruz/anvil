# ADR-0029: Office PNG themes change only visuals and labels

- Status: proposed
- Date: 2026-11-30
- Companion to [ADR-0028](0028-portfolio-presidency.md)
- Amends [ADR-0025](0025-local-dashboard.md) for one image asset and the `img-src` exception
- Milestone: Office MVP (#112)

## Context

The isometric office needs a small atlas for its rooms and desks. The repository is
public, so the art that ships cannot be someone else's club identity. An operator can
choose different art locally, but a skin must not change what the board knows or does.

ADR-0025 fixes the loopback routes, and the dashboard sends `img-src 'none'`. The atlas
needs one narrow exception, not a general-purpose asset server.

## Decision

**Ship one original, made-up football club as the default isometric 2D theme. Allow one
private local PNG theme selected at startup. Themes remap visuals and display labels only.**

- The default pixel-art atlas uses original or permissively licensed art: CC0, MIT,
  Apache or BSD. CC-BY requires shipped attribution; NC art is not allowed. Use no real
  club names, crests or trademarks, or look-alike colours or kits. Record the author,
  source, license and modifications beside the art, for example in
  `packages/dashboard/art/PROVENANCE.md`.
- Select an override with `--theme <id>` or the unmerged global config layer allowed
  by ADR-0028, with the flag taking precedence. Do not scan for themes; read only
  `${ANVIL_CONFIG_HOME:-~/.anvil}/themes/<id>/{theme.json,office.png}`. The id is a
  bounded plain token, not a path. Reject traversal, symlinks and junctions. Require
  regular files and keep the resolved directory and files under the resolved themes
  root. Check the resolved root, theme directory and both files for Git checkout or
  worktree ancestry; a root outside Git does not rule out a nested checkout. See also
  [ADR-0019](0019-approval-authority-is-a-user-owned-store.md) on config home.
- `theme.json` v1 has exactly three required keys: `version` (the number `1`), `name`
  (plain display text) and `labels` (an object). Its only allowed label keys are
  `presidency`, `dressingRoom`, `medical` and `youthAcademy`. Each is optional and takes
  plain text of at most 40 characters; omitted slots keep their default labels. Reject
  unknown keys, wrong types and markup. Render display text as text, never markup.
  Accept no SVG, HTML, JavaScript, CSS, fonts or URLs from a theme.
- Cap `theme.json` at 16 KiB and `office.png` at 2 MiB. Require a PNG signature and valid
  IHDR. Each dimension is at most 4096 pixels, with at most 8 megapixels total. Tests pin
  these limits. The implementation PR may tighten them; loosening them requires amending
  this ADR. The application owns the tile sizes and positions and documents them with
  the default atlas.
- A theme cannot change repositories, evidence, room assignments, status meanings,
  routes, action availability or targets, confirmation copy, or CLI argv. Labels travel
  as presentation metadata in the authenticated portfolio snapshot, not as repo facts
  or through a manifest route. The client applies an override only after the PNG decodes
  and its natural dimensions cover the documented tile layout. If the override is missing,
  rejected, fails to decode or is too small for the layout, show a visible notice and use
  the default art and labels together. The semantic list stays available.
- Only portfolio-listener responses use `img-src 'self'`. Standalone single-repo
  listeners and office-linked Work listeners keep `img-src 'none'`; all other CSP
  directives stay unchanged. Add one fixed `GET/HEAD /assets/office.png` route to the
  portfolio listener with the same session cookie or token and Host checks as its other
  read routes. Serve the validated startup bytes from memory through a binary send path
  with `image/png`, the correct byte length, and the existing `no-store`, `nosniff` and
  CSP headers. HEAD sends headers only. No request maps to a file or selects a theme.
- Bundle the default atlas into `cli.js` for both artifacts: the root `anvil` git-install
  package ships `packages/cli/dist/cli.js`, `README.md` and `LICENSE` per
  [ADR-0007](0007-distribution-git-install.md); the registry package `@anvil-workflows/cli`
  ships `dist/cli.js` with the staged `README.md` and `LICENSE` per
  [ADR-0012](0012-versioned-prebuilt-distribution.md) and
  [ADR-0023](0023-npm-package-name-is-anvil-workflows.md). Put required attribution and
  notices in files both artifacts ship. No package allowlist or workflow changes, new
  runtime dependencies or native addons.
- Private themes stay local. Never commit or publish them, include them in fixtures or
  screenshots, or pack their files or bytes into either artifact.

## Consequences

- The semantic list works without images and stays keyboard-reachable. With either
  theme, contrast and visible focus must hold, the layout must work at 200% zoom, and
  no fact may depend on colour, hover or animation alone.
- Tests use an injected `ANVIL_CONFIG_HOME` and synthetic skins. Rejection fixtures
  cover traversal, links, a theme directory inside a nested checkout, byte and image
  limits, non-PNG bytes, unknown keys and markup. Browser fixtures cover a broken payload
  with a valid PNG header and a valid but undersized PNG. Both show a notice, restore
  default art and labels, and leave the semantic list available.
- A valid synthetic skin changes only art and labels; evidence, actions, confirmation
  copy and argv remain identical. HTTP tests pin the exact CSP, including `img-src 'self'`
  on portfolio responses and `img-src 'none'` on standalone and office-linked Work
  responses. Both asset methods require authorization and reject a foreign Host.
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
