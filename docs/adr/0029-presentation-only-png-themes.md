# ADR-0029: Office PNG themes change only visuals and labels

- Status: proposed
- Date: 2026-11-30
- Companion to [ADR-0028](0028-portfolio-presidency.md)
- Milestone: Office MVP (#112)

## Context

The isometric office needs a small atlas for its rooms and desks. The repository is
public, so the art that ships cannot be someone else's club identity. An operator can
choose different art locally, but choosing a skin must not change what the board knows
or what the dashboard can do.

[ADR-0025](0025-local-dashboard.md) serves a fixed set of loopback assets and currently
forbids images in its content security policy. A PNG atlas needs one narrow exception,
not a general-purpose asset server.

## Decision

**Ship one original, made-up football club as the default isometric 2D theme. Allow one
private local PNG theme selected at startup. Themes remap visuals and display labels
only.**

- The default pixel-art atlas uses original or permissively licensed art: CC0, MIT,
  Apache or BSD. CC-BY is allowed only with the required attribution shipped; NC art is
  not allowed. The shipped theme uses no real club names, crests or trademarks, and no
  look-alike identity built from a real club's colours or kit. Record the author, source,
  license and modifications beside the art, for example in
  `packages/dashboard/art/PROVENANCE.md`. Put required attribution and notices in the
  shipped files. Bundle the default atlas into `packages/cli/dist/cli.js`.
- Select the local override with `--theme <id>` or user-global config, with the flag
  taking precedence. Repo config and HTTP requests cannot select or supply a theme.
  Read only the two fixed files at
  `${ANVIL_CONFIG_HOME:-~/.anvil}/themes/<id>/{theme.json,office.png}`. Do not scan for
  themes. A private theme lives outside any checkout. As
  [ADR-0019](0019-approval-authority-is-a-user-owned-store.md) notes for the approval
  store, `ANVIL_CONFIG_HOME` can point inside a checkout. Refuse a themes root that
  resolves inside one; the config-home setting alone does not establish containment.
- The id is a bounded plain token, not a path. Reject traversal and symlinks, including
  junctions, and require the resolved files to stay under the themes root. Require a
  closed `theme.json` schema: reject unknown keys, wrong types and labels containing
  markup. Render accepted labels as text, never markup. Enforce byte limits on both
  files and dimension and pixel-count caps on the atlas. Require a PNG signature and
  valid IHDR, not just a `.png` suffix. Accept no SVG, HTML, JavaScript, CSS, fonts or
  URLs from a theme.
- A theme cannot change repositories, snapshot data, evidence, status meanings, routes,
  action availability or targets, confirmation copy, or CLI argv. The application owns
  the atlas layout and label slots. If the selected theme is missing or rejected, use
  the whole default theme and show a visible notice rather than applying part of it.
- Change only `img-src 'none'` to `img-src 'self'`; every other CSP directive remains
  unchanged. Add one fixed `GET/HEAD /assets/office.png` route with the same session
  cookie or token and Host check as the existing read routes. Serve the validated
  startup bytes from memory through a binary send path, with `image/png`, the correct
  byte length, and the existing `no-store`, `nosniff` and CSP headers. HEAD sends headers
  only. No request maps to a file or selects a theme. Labels travel with the existing
  authenticated snapshot, not a new manifest route.
- Keep private themes out of git, fixtures, screenshots and the npm tarball. Under
  [ADR-0007](0007-distribution-git-install.md), the explicit tarball allowlist stays
  `packages/cli/dist/cli.js`, `README.md` and `LICENSE`. There are no new runtime
  dependencies or native addons.

## Consequences

- An invalid theme changes neither the facts nor access to them. The semantic list works
  without images and remains keyboard-reachable. With either skin, contrast and visible
  focus must hold, the layout must work at 200% zoom, and no fact may depend on colour,
  hover or animation alone.
- Tests use an injected `ANVIL_CONFIG_HOME` and synthetic skins, never a private theme.
  They cover traversal, symlinks, oversize files, non-PNG bytes, unknown keys and markup
  in labels, and check that rejection shows a notice and uses the default. A valid
  synthetic skin differs only in art and labels; evidence, actions, confirmation copy
  and argv remain identical.
- HTTP tests pin the exact CSP, including `img-src`, and check that both asset methods
  require authorization and reject a foreign Host. A pack test inspects the actual
  tarball for the allowlist, the atlas bundled in `cli.js`, and the absence of
  private-theme files or bytes.

## Alternatives rejected

- **Serve a directory of theme files or use an image CDN.** A fixed in-memory asset is
  enough. Neither filesystem paths nor external origins belong in the browser contract.
- **Allow `data:` images, SVG skins or custom CSS.** They broaden the policy or let a
  theme supply markup or styling rules. The office needs one PNG, not another way to
  build the page.
- **Let repo config select a skin.** Opening a checkout should not let it select local
  files or change how the operator reads the board.
- **Ship a real club identity or publish a private override.** The default must be
  redistributable with a distinct identity. A private override is a local choice, not
  part of the release.
