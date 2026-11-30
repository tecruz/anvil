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

ADR-0025 fixes the loopback routes, and the dashboard server currently sends
`img-src 'none'`. The atlas needs one narrow exception, not a general-purpose asset server.

## Decision

**Ship one original, made-up football club as the default isometric 2D theme. Allow one
private local PNG theme selected at startup. Themes remap visuals and display labels only.**

- The default pixel-art atlas uses original or permissively licensed art: CC0, MIT,
  Apache or BSD. CC-BY requires shipped attribution; NC art is not allowed. Use no real
  club names, crests or trademarks, and no look-alike identity based on a real club's
  colours or kit. Record the author, source, license and modifications beside the art,
  for example in `packages/dashboard/art/PROVENANCE.md`.
- Select a local override with `--theme <id>` or user-global config, with the flag taking
  precedence. Repo config and HTTP cannot select or supply a theme. Do not scan for
  themes; read only `${ANVIL_CONFIG_HOME:-~/.anvil}/themes/<id>/{theme.json,office.png}`.
  The id is a bounded plain token, not a path. Reject traversal, symlinks and junctions;
  require both files to be regular files, not devices or other special files, and keep
  the resolved theme directory and files under the resolved themes root. Check the
  resolved root, theme directory and both files for Git checkout or worktree ancestry.
  A root outside Git does not rule out a nested checkout, and
  [ADR-0019](0019-approval-authority-is-a-user-owned-store.md) notes that the config home
  itself can point inside a checkout.
- `theme.json` v1 has exactly three required keys: `version` (the number `1`), `name`
  (plain display text) and `labels` (an object). Its only allowed label keys are
  `presidency`, `dressingRoom`, `medical` and `youthAcademy`. Each is optional and takes
  plain text of at most 40 characters; omitted slots keep their default labels. Reject
  unknown keys, wrong types and markup. Render display text as text, never markup.
  Accept no SVG, HTML, JavaScript, CSS, fonts or URLs from a theme.
- Cap `theme.json` at 16 KiB and `office.png` at 2 MiB. Require a PNG signature and valid
  IHDR, not just a filename suffix. Each dimension is at most 4096 pixels, with at most
  8 megapixels total. These are fixed constants pinned by tests. The implementation PR
  may tighten them; loosening them requires amending this ADR. The application owns the
  tile size and positions and documents the layout with the default atlas.
- A theme cannot change repositories, evidence, room assignments, status meanings,
  routes, action availability or targets, confirmation copy, or CLI argv. Labels travel
  as presentation metadata in the authenticated portfolio snapshot, not as repository
  facts and not through a new manifest route. If the selected theme is missing or
  rejected, show a visible notice and use the whole default theme. If a PNG passes the
  signature and IHDR checks but fails to decode in the browser, the client shows a
  visible notice and falls back to the semantic list. No fact depends on the image.
- Change only `img-src 'none'` to `img-src 'self'`; every other CSP directive stays
  unchanged. Add one fixed `GET/HEAD /assets/office.png` route to the portfolio listener
  with the same session cookie or token and Host checks as its other read routes.
  Serve the validated startup bytes from memory through a binary send path with
  `image/png`, the correct byte length, and the existing `no-store`, `nosniff` and CSP
  headers. HEAD sends headers only. No request maps to a file or selects a theme.
- Bundle the default atlas into `cli.js` for both artifacts: the root `anvil` git-install
  package in [ADR-0007](0007-distribution-git-install.md) ships
  `packages/cli/dist/cli.js`, `README.md` and `LICENSE`; the registry package
  `@anvil-workflows/cli` is packed from `packages/cli` with `dist/cli.js` plus the staged
  `README.md` and `LICENSE`, per [ADR-0012](0012-versioned-prebuilt-distribution.md) and
  [ADR-0023](0023-npm-package-name-is-anvil-workflows.md). Put required attribution and
  notices in files both artifacts ship, such as the README, license or bundle. Neither
  package allowlist nor any workflow changes. No new runtime dependencies or native addons.
- Private themes stay local. Never commit or publish them, include them in fixtures or
  screenshots, or pack their files or bytes into either artifact.

## Consequences

- The semantic list works without images and stays keyboard-reachable. With either
  theme, contrast and visible focus must hold, the layout must work at 200% zoom, and
  no fact may depend on colour, hover or animation alone.
- Tests use an injected `ANVIL_CONFIG_HOME` and synthetic skins. Rejection fixtures
  cover traversal, links, a theme directory inside a nested checkout, byte and image
  limits, non-PNG bytes, unknown keys and markup. Rejection shows a notice and uses the
  default. A separate browser fixture with a valid signature and IHDR but a broken
  payload shows a decode notice and preserves the facts in the semantic list.
- A valid synthetic skin changes only art and labels; evidence, actions, confirmation
  copy and argv remain identical. HTTP tests pin the exact CSP, including `img-src`,
  and verify that both asset methods require authorization and reject a foreign Host.
- Pack tests inspect both actual tarballs for their existing allowlists, the bundled
  default atlas, any required notices, and the absence of private-theme files or bytes.

## Alternatives rejected

- **Serve a theme directory or use an image CDN.** A fixed in-memory asset is enough.
  Neither filesystem paths nor external origins belong in the browser contract.
- **Allow `data:` images, SVG skins or custom CSS.** They widen the policy or let a theme
  supply markup or styling rules. The office needs one PNG, not another way to build the page.
- **Let repo config select a skin.** Opening a checkout should not let it select local
  files or change how the operator reads the board.
- **Ship a real club identity or publish a private override.** The default must be
  redistributable with a distinct identity. A private override is not part of a release.
