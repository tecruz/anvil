# Security policy

## Reporting a vulnerability

Report it privately, through GitHub's private vulnerability reporting for this repository:

<https://github.com/tecruz/anvil/security/advisories/new>

That opens a private advisory: only you and the maintainer can read it, and nothing is
published until the maintainer opens a draft. Please do not describe a vulnerability in a
public issue.

If that page is unavailable, private reporting is switched off for this repository. Open
an issue titled `security report` containing nothing but that sentence: it leaks no
detail, and the maintainer answers with a private channel.

Include, as far as you can:

- what anvil does, and the version or commit you tested
- the repository and command that triggered it
- the actual impact: what is read or written, and where
- a reproduction, ideally the smallest one

## What to expect

- an acknowledgement within a few working days
- an assessment once the report has been reproduced, with an estimate if a fix is needed
- credit in the fix's commit message unless you would rather not be named

## Threat model

Worth knowing before reporting, because it is where judgement is needed:

**In scope.** anvil runs commands, reads ticket text and repository content, and writes
files. The interesting cases are the ones where untrusted input crosses a boundary:

- a malicious repository, playbook or ticket body influencing what anvil executes or writes
- path traversal from ticket ids, playbook paths or staging manifests
- the `gh` transport building a command line from ticket-controlled text
- the Windows `.cmd` shim path, which refuses rather than escapes unsafe arguments
- the local dashboard, which binds to loopback, requires a bearer token (delivered once in
  the startup URL, valid for the listener's lifetime) and an Origin-bound POST, but can
  trigger Claim, Verify and Ship actions from a browser page
- the Office portfolio listener, a separate token-gated loopback server that reads three
  configured checkouts and loads local PNG theme files; only with `--dispatch` it also serves
  three dispatch POSTs that can create a pending order, each behind an exact Host/Origin
  check and a one-use token sequence. The browser can never launch: only the typed approval
  in the terminal that started the listener can, and only where OS containment is available
- `anvil mcp`, which accepts a client-supplied working directory and runs the same CLI
  commands; `plan` can fetch from the network and write the discovery cache
- the opencode plugin, which reads `.anvil/ticket.md` and `.anvil/AGENTS.md`, writes
  `.anvil/session.json` with ordinary filesystem calls (no containment check), and forwards
  environment variables to the agent shell
- the Windows job-object shepherd, which compiles and executes a small .NET helper with
  `csc.exe` when a Windows child process is spawned (cached under the user profile,
  ACL-vetted, with a bounded `taskkill /T` fallback)

A dashboard URL contains its bearer token. Anyone who can read the printed URL or the
terminal scrollback can drive that listener until it exits; treat it like a password.

**Supported versions.** anvil is pre-1.0. Only the latest published version and `main` are
supported; fixes are not backported to older releases unless a security advisory says so.

**Out of scope.** Running anvil in a repository you do not trust _as yourself_ -- anvil
executes that repository's own verify commands, which is inherent to what it does, and is
why the plan treats "you do not own these repos" as the design constraint rather than an
edge case. Also out of scope: vulnerabilities in `gh`, `git`, or a package manager anvil
invokes.
