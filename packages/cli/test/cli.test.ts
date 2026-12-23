import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { readManifest } from '@anvil/derive'
import { type DiscoveryEntry, loadCache, saveCache } from '@anvil/discovery'
import { playbookCommand } from '../src/commands/playbook.ts'
import { shouldProbe } from '../src/commands/ship.ts'
import { PLANNED_COMMANDS } from '../src/commands/types.ts'

/**
 * End-to-end tests that spawn the real CLI.
 *
 * These run the source entrypoint via node's native TS execution, so they exercise
 * argument handling, the exit-code funnel, and the JSON envelope exactly as a user or
 * the opencode plugin would see them -- without needing a build first.
 */

const CLI = join(import.meta.dirname, '..', 'src', 'main.ts')

/**
 * Scratch directories that outlive a single test.
 *
 * Registered rather than cleaned inline, because a test that fails between the `mkdtemp` and
 * its `rmSync` otherwise leaks, and a suite that leaves directories behind in the system temp
 * grows quietly until it is someone's problem. There were already 76 of them.
 */
const temps: string[] = []
after(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  /**
   * Make the default cwd a real git repository (default). Set false for the one test
   * that needs to exercise behavior outside a repo.
   */
  inRepo?: boolean
}

/**
 * An initialized `.git` directory, copied into each scratch repository.
 *
 * `git init` costs about 143 ms per call on this machine (measured), and this helper runs
 * once for every CLI invocation, so the suite paid it hundreds of times. Copying an
 * already-initialized directory produces the same repository without the process spawn.
 */
let templateGit: string | null = null
function templateGitDir(): string {
  if (templateGit !== null) return templateGit
  const root = mkdtempSync(join(tmpdir(), 'anvil-cli-git-'))
  temps.push(root)
  execFileSync('git', ['init', '--initial-branch=main'], { cwd: root, stdio: 'pipe' })
  templateGit = join(root, '.git')
  return templateGit
}

function runAnvil(args: string[], opts: RunOptions = {}): RunResult {
  const scratch = mkdtempSync(join(tmpdir(), 'anvil-cli-'))
  const cwd = opts.cwd ?? scratch
  const configHome = opts.env?.ANVIL_CONFIG_HOME ?? join(scratch, 'config-home')
  try {
    if (opts.cwd === undefined && opts.inRepo !== false) {
      cpSync(templateGitDir(), join(cwd, '.git'), { recursive: true })
    }
    const res = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...process.env,
        NO_COLOR: '1',
        // Point config at a scratch dir so a developer's real ~/.anvil cannot
        // influence the result.
        ANVIL_CONFIG_HOME: configHome,
        // Everything else the caller asked for. Previously only ANVIL_CONFIG_HOME was
        // honoured, so a test that passed, say, ANVIL_PLAYBOOKS was silently running with the
        // developer's own value instead.
        ...opts.env,
      },
    })
    return { code: 0, stdout: res, stderr: '' }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return {
      code: e.status ?? -1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function jsonOf(result: RunResult): Record<string, unknown> {
  return JSON.parse(result.stdout) as Record<string, unknown>
}

describe('anvil init staging containment', () => {
  for (const attack of ['parent', 'staging root', 'state root']) {
    for (const stale of [false, true]) {
      test(`refuses a linked ${attack} without leaking content (${stale ? 'stale' : 'current'} bundle)`, (t) => {
        const dir = tempDir('anvil-cli-staging-')
        execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' })
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'staging-fixture', scripts: { test: 'true' } }))
        const staged = runAnvil(['init', '--only', 'agents-file', '--json'], { cwd: dir })
        assert.equal(staged.code, 0, staged.stderr)
        const manifest = readManifest(dir)
        assert.ok(manifest !== null)
        const entry = manifest.files[0]
        assert.ok(entry !== undefined)
        const outside = tempDir('anvil-cli-private-')
        const marker = 'SYNTHETIC_PRIVATE_STAGING_MARKER'
        const content = `# Agent notes\n\n${marker}\n`
        if (stale) manifest.inputHash = 'stale-input'
        const stagingRoot = join(dir, '.anvil', 'staging')
        if (attack === 'parent') {
          writeFileSync(join(outside, 'secret.md'), content)
          entry.stagedPath = 'files/linked-parent/secret.md'
        } else {
          writeFileSync(join(stagingRoot, entry.stagedPath), content)
        }
        writeFileSync(join(stagingRoot, 'manifest.json'), JSON.stringify(manifest))

        const link =
          attack === 'parent'
            ? join(stagingRoot, 'files', 'linked-parent')
            : attack === 'staging root'
              ? stagingRoot
              : join(dir, '.anvil')
        const target = attack === 'parent' ? outside : join(outside, 'relocated')
        if (attack !== 'parent') renameSync(link, target)
        try {
          symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
        } catch (error) {
          t.skip(`symlinks are unavailable here: ${String(error)}`)
          return
        }
        assert.equal(readFileSync(join(stagingRoot, entry.stagedPath), 'utf8'), content, 'the attack path must exist')

        const result = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
        assert.notEqual(result.code, 0, 'unsafe staged content must not be applied')
        assert.equal(jsonOf(result).ok, false)
        assert.ok(
          !`${result.stdout}\n${result.stderr}`.includes(marker),
          'even a refusal diff must not leak private content',
        )
        assert.equal(existsSync(join(dir, 'AGENTS.md')), false)
        assert.equal(
          readFileSync(join(stagingRoot, entry.stagedPath), 'utf8'),
          content,
          'the outside file stays unchanged',
        )
      })
    }
  }
})

describe('anvil init staging hash covers only what the generators read', () => {
  /**
   * Stage with one effective config, switch to another, then apply.
   *
   * The config lives in the global layer (`ANVIL_CONFIG_HOME`), outside the repository, so
   * writing it cannot change the profile or the audit and the only difference between the
   * two runs is the declaration under test.
   */
  function stageThenApply(before: object | null, after: object | null): RunResult {
    const dir = tempDir('anvil-cli-init-hash-')
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'hash-fixture', scripts: { test: 'true' } }))
    const home = tempDir('anvil-cli-init-home-')
    const env = { ANVIL_CONFIG_HOME: home }
    const write = (project: object | null) => {
      const path = join(home, 'anvil.config.json')
      if (project === null) rmSync(path, { force: true })
      else writeFileSync(path, JSON.stringify({ project }))
    }
    write(before)
    const staged = runAnvil(['init', '--only', 'agents-file', '--json'], { cwd: dir, env })
    assert.equal(staged.code, 0, staged.stdout + staged.stderr)
    write(after)
    return runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir, env })
  }
  const commands = [{ kind: 'test', cmd: 'npm run test:unit' }]
  const requirements = {
    tools: [{ id: 'node', version: '^22', install: 'install node' }],
    references: [{ id: 'adr', path: 'docs/adr/0001.md' }],
    env: [{ name: 'DATABASE_URL' }],
    credentials: [{ id: 'npm', env: ['NPM_TOKEN'] }],
    access: [{ id: 'vpn', kind: 'vpn' }],
  }

  test('adding the first declaration that no generator reads keeps a staged bundle current', () => {
    const result = stageThenApply(null, { references: requirements.references })
    assert.equal(result.code, 0, result.stdout + result.stderr)
  })

  test('removing the last such declaration keeps a staged bundle current', () => {
    const result = stageThenApply({ credentials: requirements.credentials }, null)
    assert.equal(result.code, 0, result.stdout + result.stderr)
  })

  test('editing requirements beside declared commands keeps a staged bundle current', () => {
    // init hashes `generationInputs(declared)`, not the whole config: the generated files
    // carry the declared test command and nothing from the other arrays.
    const result = stageThenApply({ commands }, { commands, ...requirements })
    assert.equal(result.code, 0, result.stdout + result.stderr)
  })

  test('a changed declared command makes a staged bundle stale', () => {
    // The projection still covers what the generators do read.
    const result = stageThenApply({ commands }, { commands: [{ kind: 'test', cmd: 'npm run test:all' }] })
    assert.notEqual(result.code, 0, 'a bundle built from another command must not apply')
    assert.match(result.stdout + result.stderr, /stale/)
  })
})

describe('anvil init staging creation containment', () => {
  for (const linkedDirectory of ['.anvil', '.anvil/staging']) {
    for (const populated of [false, true]) {
      test(`plain init refuses a linked ${linkedDirectory} (${populated ? 'populated' : 'empty'} target)`, (t) => {
        const dir = tempDir('anvil-cli-create-staging-')
        const outside = tempDir('anvil-cli-create-outside-')
        execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' })
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'staging-fixture' }))
        const externalStaging = linkedDirectory === '.anvil' ? join(outside, 'staging') : outside
        const marker = 'synthetic external data\n'
        writeFileSync(join(outside, 'neighbor.txt'), marker)
        if (populated) {
          mkdirSync(externalStaging, { recursive: true })
          writeFileSync(join(externalStaging, 'sentinel.txt'), marker)
        }
        const link = join(dir, ...linkedDirectory.split('/'))
        mkdirSync(join(link, '..'), { recursive: true })
        try {
          symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
        } catch (error) {
          t.skip(`symlinks are unavailable here: ${String(error)}`)
          return
        }
        assert.equal(lstatSync(link).isSymbolicLink(), true)
        if (populated) assert.equal(readFileSync(join(dir, '.anvil', 'staging', 'sentinel.txt'), 'utf8'), marker)

        // No --apply: staging creation itself must be refused before deleting/replacing
        // any existing bundle or creating artifacts through the link.
        const result = runAnvil(['init', '--only', 'agents-file', '--json'], { cwd: dir })
        assert.equal(result.code, 5, result.stderr)
        const body = jsonOf(result)
        assert.equal(body.ok, false)
        assert.equal((body.error as { code: string }).code, 'PREFLIGHT_FAILED')
        assert.equal(lstatSync(link).isSymbolicLink(), true)
        assert.equal(readFileSync(join(outside, 'neighbor.txt'), 'utf8'), marker)
        if (populated) assert.equal(readFileSync(join(externalStaging, 'sentinel.txt'), 'utf8'), marker)
        assert.equal(existsSync(join(externalStaging, 'files')), false, 'no outside artifacts may be created')
        assert.equal(existsSync(join(externalStaging, 'manifest.json')), false)
        assert.equal(existsSync(join(dir, 'AGENTS.md')), false)
      })
    }
  }
})

describe('anvil (no args)', () => {
  test('prints help and exits 0', () => {
    const res = runAnvil([])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /USAGE/)
    assert.match(res.stdout, /COMMANDS/)
  })

  test('the planned surface is only what is genuinely unimplemented', () => {
    const res = runAnvil([])
    // An empty roadmap renders no heading at all: "PLANNED (none)" is UI that lies about
    // there being a roadmap.
    if (PLANNED_COMMANDS.length === 0) assert.doesNotMatch(res.stdout, /PLANNED/)
    else assert.match(res.stdout, /PLANNED/)
    assert.match(res.stdout, /anvil doctor\s+Audit AI-readiness/) // implemented, not planned
    assert.doesNotMatch(res.stdout, /anvil doctor.*M1/) // M1 is done

    // `anvil playbook` is listed under COMMANDS now that `check` exists, so it must not
    // also appear in PLANNED. An entry that graduated out of the roadmap list but stayed
    // in it would be help output that lies about what runs.
    assert.match(res.stdout, /anvil playbook\s+Inspect the playbook registry/)
  })

  test('no planned command is a shipped command', () => {
    // Asserted by comparing the constant against the COMMANDS section of the help, rather
    // than by slicing the text after the PLANNED heading. That slice is now a fixed "(none)",
    // so the old assertion passed for *any* value of PLANNED_COMMANDS -- it could not catch
    // the drift it was written for, and would keep passing if a shipped command were
    // re-added to the roadmap list.
    const res = runAnvil([])
    const plannedAt = res.stdout.indexOf('PLANNED')
    const commands = res.stdout.slice(res.stdout.indexOf('COMMANDS'), plannedAt === -1 ? undefined : plannedAt)
    const shipped = new Set(
      commands
        .split('\n')
        .map((line) => {
          const tokens = line.trim().split(/\s+/)
          // Table rows are `anvil <name>  <summary>`, so the name is the second token.
          return tokens[0] === 'anvil' ? (tokens[1] ?? '') : ''
        })
        .filter((name) => name !== ''),
    )
    assert.ok(shipped.size > 0, 'the COMMANDS section should not be empty')
    for (const planned of PLANNED_COMMANDS) {
      const name = planned.usage.split(/\s+/)[1] ?? ''
      assert.ok(!shipped.has(name), `${planned.usage} is listed as planned but ships today`)
    }
  })

  test('--json with no command emits an envelope, not a help page', () => {
    const res = runAnvil(['--json'])
    assert.equal(res.code, 0)
    const body = jsonOf(res)
    assert.equal(body.ok, true)
    assert.equal(body.schemaVersion, 1)
    assert.ok(Array.isArray((body.data as { commands: unknown[] }).commands))
  })
})

describe('repo discovery is best-effort', () => {
  // The bug: `discoverRepo` threw above the try/funnel in `run`, so with git missing *every*
  // command escaped as an unhandled rejection -- a raw stack trace and exit 1, where the
  // contract says an envelope and the documented exit code. The fix is that main's discovery
  // is always best-effort: commands that need a repo re-discover inside their own `run`.
  test('no git binary, no envelope, but no stack trace either', () => {
    // PATH with node but no git. The command still answers `version`; the ones that need a
    // repository report their own precise error instead of a crash here.
    const nodeDir = execFileSync(process.execPath, ['-e', 'require("node:path").dirname(process.execPath)'], {
      encoding: 'utf8',
    }).trim()
    const res = runAnvil(['version', '--json'], { env: { PATH: nodeDir } })
    assert.equal(res.code, 0)
    const body = jsonOf(res)
    assert.equal(body.ok, true)
    assert.equal(typeof (body.data as { version: string }).version, 'string')
    assert.ok(!/node:internal|spawn git ENOENT/.test(res.stderr), res.stderr)
  })

  test('a repo-needing command outside a repo reports NotAGitRepo, not a crash', () => {
    const dir = tempDir('anvil-notrepo-')
    const res = runAnvil(['ship', 'local-1'], { cwd: dir, inRepo: false })
    assert.equal(res.code, 5, `documented exit code: ${res.stderr}`)
    assert.match(res.stderr, /NOT_A_GIT_REPO/)
    assert.ok(!/node:internal/.test(res.stderr), res.stderr)
  })
})

describe('unknown command', () => {
  test('exits 2 in text mode', () => {
    const res = runAnvil(['bogus'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /Unknown command: bogus/)
    assert.match(res.stderr, /code {2}UNKNOWN_COMMAND/)
  })

  test('exits 2 and emits a failure envelope in json mode', () => {
    const res = runAnvil(['bogus', '--json'])
    assert.equal(res.code, 2)
    const body = jsonOf(res)
    assert.equal(body.ok, false)
    const error = body.error as {
      code: string
      message: string
      hint?: string
    }
    assert.equal(error.code, 'UNKNOWN_COMMAND')
    assert.match(error.message, /Unknown command/)
    assert.match(error.hint ?? '', /anvil --help/)
  })
})

describe('anvil version', () => {
  test('prints a human line', () => {
    const res = runAnvil(['version'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^anvil \S+ \(schema v1, node /)
  })

  test('json mode reports the schema version the plugin depends on', () => {
    const res = runAnvil(['version', '--json'])
    assert.equal(res.code, 0)
    const data = jsonOf(res).data as Record<string, unknown>
    assert.equal(data.schemaVersion, 1)
    assert.equal(typeof data.version, 'string')
    assert.equal(typeof data.node, 'string')
  })
})

describe('anvil playbook', () => {
  test('list names the registry and every playbook in it', () => {
    const res = runAnvil(['playbook', 'list'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /Playbooks \d+/)
    // Every id the built-in registry carries. A count alone would pass if the table were
    // empty, which is the failure mode a smoke assertion always has.
    for (const id of ['android', 'node', 'terraform', 'ci']) {
      assert.match(res.stdout, new RegExp(`\\b${id}\\b`), `${id} missing from playbook list`)
    }
  })

  test('show takes the id positionally', () => {
    // The bug this pins: `show` accepted only `--id`, so the documented `show <id>` failed
    // with a usage error while the flag was never mentioned in the usage line.
    const res = runAnvil(['playbook', 'show', 'terraform'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /terraform, priority/)
    assert.match(res.stdout, /High-risk paths/)
  })

  test('show prints the discovery seeds, so what discover searches is inspectable', () => {
    // `show` claims to render one playbook "in full" but left out the half of the file that
    // governs `discover` -- and JSON printed it, so the text and JSON views disagreed about
    // the same playbook.
    const res = runAnvil(['playbook', 'show', 'terraform'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /Discovery seeds/)
    assert.match(res.stdout, /orgs {6}hashicorp/)
    assert.match(res.stdout, /keywords {2}terraform mcp server/)
    assert.match(res.stdout, /mcp {7}terraform, opentofu/)
  })

  test('show also accepts --id, and says so when the id is unknown', () => {
    assert.equal(runAnvil(['playbook', 'show', '--id', 'node']).code, 0)
    const missing = runAnvil(['playbook', 'show', 'nope'])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /No playbook "nope"/)
  })

  test('check --offline needs no network and passes on the shipped registry', () => {
    // A rot check that fails on the registry it ships with is a check nobody runs, so this
    // is asserted against the real built-ins rather than a fixture.
    const res = runAnvil(['playbook', 'check', '--offline'])
    assert.equal(res.code, 0, res.stdout + res.stderr)
    assert.match(res.stdout, /playbook check clean/)
    assert.match(res.stdout, /not probed \(offline\)/)
  })

  test('the shipped registry has no errors, and --warnings reports the contested globs', () => {
    // The accurate invariant, and the one the plan states: **zero structural errors** on the
    // registry this project ships. Warnings are the check telling a human to confirm that the
    // higher-priority claimant of a contested risk glob really is the more specific playbook
    // -- android (85) over jvm (60) is a deliberate overlap, so `--warnings` is *meant* to
    // exit 6 here. Asserting it exits 0 would be asserting the check is disabled.
    const clean = runAnvil(['playbook', 'check', '--offline'])
    assert.equal(clean.code, 0, clean.stdout + clean.stderr)

    const strict = runAnvil(['playbook', 'check', '--offline', '--warnings'])
    assert.equal(strict.code, 6, strict.stdout + strict.stderr)
    // A failure prints its report on the failure stream, which is stderr.
    assert.match(strict.stdout + strict.stderr, /android wins/, 'a priority-resolved overlap should name the winner')
  })

  test('a contested glob with no priority winner is a note, not an arbitrary verdict', () => {
    // `**/Dockerfile*` is claimed by seven playbooks that mostly tie, so naming one
    // alphabetically is advice nobody can act on. It is reported as a tie instead.
    const res = runAnvil(['playbook', 'check', '--offline'])
    const text = res.stdout + res.stderr
    const at = text.indexOf('**/Dockerfile*')
    assert.ok(at > 0, 'the Dockerfile glob should be reported')
    // The fix text for that one problem is the three lines after the message.
    const fix = text.slice(at, at + 400)
    assert.match(fix, /tie at priority/)
    assert.ok(!/docker wins/.test(fix), fix)
  })

  test('check declares the --probe flag the help documents', () => {
    // The option was described in the command's own details and in the plan, and was not
    // declared in the flag table -- so the documented invocation was a usage error.
    //
    // Asserted on the command's flags directly rather than by spawning a probed run, because
    // a real `check --probe` queries every URL in the registry, and a test that needs the
    // network is a test that fails in a locked-down CI job. The probe behaviour itself is
    // covered by `check.test.ts`, which injects the fetch.
    assert.equal(playbookCommand.flags.probe?.type, 'boolean')
    assert.match(playbookCommand.details ?? '', /--probe/)
    assert.equal(playbookCommand.usage.includes('add'), true, 'the usage line should name the add subcommand')
  })

  test('a structural error fails the check, on the failure envelope, with exit 6', () => {
    // The exit code is the whole point of a gate: "a rot check that always exits 0 is a
    // report, not a check". Nothing asserted that wiring, so changing it to `return undefined`
    // would have left every test green and CI permanently green.
    const dir = tempDir('anvil-pb-bad-')
    writeFileSync(
      join(dir, 'acme.yaml'),
      [
        'id: acme',
        'title: ACME',
        'match:',
        "  files: ['a.txt']",
        'official:',
        '  docs:',
        "    - { label: 'x', url: 'http://169.254.169.254/latest', why: 'y' }",
        '',
      ].join('\n'),
    )
    const res = runAnvil(['playbook', 'check', '--offline', '--json'], { env: { ANVIL_PLAYBOOKS: dir } })
    assert.equal(res.code, 6, res.stdout + res.stderr)
    const body = jsonOf(res)
    assert.equal(body.ok, false)
    const error = body.error as { code: string }
    assert.equal(error.code, 'THRESHOLD_NOT_MET')
    const data = body.data as { problems: Array<{ message: string }> }
    assert.ok(
      data.problems.some((p) => /absolute https/.test(p.message)),
      JSON.stringify(data.problems),
    )
  })

  test('two files claiming one id fail the check, because the merge drops one', () => {
    const dir = tempDir('anvil-pb-dupe-')
    writeFileSync(join(dir, 'one.yaml'), 'id: acme\ntitle: One\nmatch:\n  files: ["a.txt"]\n')
    writeFileSync(join(dir, 'two.yaml'), 'id: acme\ntitle: Two\nmatch:\n  files: ["a.txt"]\n')
    const res = runAnvil(['playbook', 'check', '--offline'], { env: { ANVIL_PLAYBOOKS: dir } })
    assert.equal(res.code, 6, res.stdout + res.stderr)
    assert.match(res.stdout + res.stderr, /duplicate playbook id "acme"/)
  })

  test('check --offline --json reports ok on a failure envelope shape', () => {
    const res = runAnvil(['playbook', 'check', '--offline', '--json'])
    const body = jsonOf(res)
    assert.equal(body.ok, true)
    assert.equal(body.schemaVersion, 1)
    const data = body.data as { probed: boolean; playbooks: number; counts: { error: number } }
    assert.equal(data.probed, false)
    assert.ok(data.playbooks >= 15)
    assert.equal(data.counts.error, 0)
  })

  test('add installs a playbook into the home directory and it is active immediately', () => {
    const home = tempDir('anvil-pb-home-')
    const source = join(home, 'acme.yaml')
    writeFileSync(
      source,
      [
        'id: acme',
        'title: ACME internal platform',
        'priority: 65',
        'match:',
        "  files: ['**/acme.config.yaml']",
        'verify:',
        "  test: ['make verify']",
        '',
      ].join('\n'),
    )
    const installed = runAnvil(['playbook', 'add', source], { env: { ANVIL_CONFIG_HOME: home } })
    assert.equal(installed.code, 0, installed.stderr)
    assert.match(installed.stdout, /installed acme/)
    assert.ok(existsSync(join(home, '.anvil', 'playbooks', 'acme.yaml')), 'the file should exist')

    // And it is loaded with no environment variable pointing at it -- the whole point of
    // putting it in the home directory rather than the current repository.
    const listed = runAnvil(['playbook', 'list'], { env: { ANVIL_CONFIG_HOME: home } })
    assert.match(listed.stdout, /\bacme\b/)
    // ...without dropping the built-ins on the floor.
    assert.match(listed.stdout, /\bterraform\b/)
  })

  test('add refuses to replace an existing playbook unless forced', () => {
    const home = tempDir('anvil-pb-home-')
    const source = join(home, 'acme.yaml')
    writeFileSync(source, 'id: acme\ntitle: ACME\nmatch:\n  files: ["a.yaml"]\n')
    assert.equal(runAnvil(['playbook', 'add', source], { env: { ANVIL_CONFIG_HOME: home } }).code, 0)

    writeFileSync(source, 'id: acme\ntitle: ACME v2\nmatch:\n  files: ["a.yaml"]\n')
    const clash = runAnvil(['playbook', 'add', source], { env: { ANVIL_CONFIG_HOME: home } })
    assert.equal(clash.code, 2)
    assert.match(clash.stderr, /already installed/)

    const forced = runAnvil(['playbook', 'add', source, '--force'], { env: { ANVIL_CONFIG_HOME: home } })
    assert.equal(forced.code, 0)
    assert.match(forced.stdout, /replaced acme/)
  })

  test('add validates before it writes, so a broken playbook installs nothing', () => {
    // A playbook is executable configuration: its globs decide which files count as high
    // risk. Writing an unvalidated one is installing untested behaviour.
    const home = tempDir('anvil-pb-home-')
    const source = join(home, 'broken.yaml')
    writeFileSync(source, 'id: Broken\ntitle: no\nmatch:\n  files: []\n') // uppercase id, no match
    const res = runAnvil(['playbook', 'add', source], { env: { ANVIL_CONFIG_HOME: home } })
    assert.notEqual(res.code, 0)
    assert.ok(!existsSync(join(home, '.anvil', 'playbooks', 'broken.yaml')), 'nothing should be written')
  })

  test('add refuses an http url', () => {
    const res = runAnvil(['playbook', 'add', 'http://example.com/acme.yaml'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /Refusing to fetch a playbook over http/)
  })

  test('add refuses a playbook the structural check rejects, so install and check agree', () => {
    // `add` used to install playbooks that `check` immediately called errors -- a resource
    // URL over http, or a `file://` path. Worse than a mismatch: probing is on by default, so
    // the next `check` fires an outbound request at whatever host the playbook named. Here
    // that is a link-local metadata endpoint.
    const home = tempDir('anvil-pb-home-')
    const source = join(home, 'http-url.yaml')
    writeFileSync(
      source,
      [
        'id: acme',
        'title: ACME',
        'match:',
        "  files: ['a.txt']",
        'official:',
        '  docs:',
        "    - { label: 'meta', url: 'http://169.254.169.254/latest/meta-data', why: 'y' }",
        '',
      ].join('\n'),
    )
    const res = runAnvil(['playbook', 'add', source], { env: { ANVIL_CONFIG_HOME: home } })
    assert.equal(res.code, 2, res.stdout + res.stderr)
    assert.match(res.stderr, /absolute https/)
    assert.ok(!existsSync(join(home, '.anvil', 'playbooks', 'acme.yaml')), 'nothing should be written')
  })

  test('add refuses a directory with a usage error, not a crash', () => {
    // `existsSync` passes for a directory, and the raw EISDIR escaped as INTERNAL exit 70 --
    // "Bug in anvil. Report it" -- for what is a user typo.
    const dir = tempDir('anvil-pb-dir-')
    const home = tempDir('anvil-pb-home-')
    const res = runAnvil(['playbook', 'add', dir], { env: { ANVIL_CONFIG_HOME: home } })
    assert.equal(res.code, 2, res.stdout + res.stderr)
    assert.match(res.stderr, /Cannot read/)
    assert.ok(!/code {2}INTERNAL/.test(res.stderr), res.stderr)
  })

  test('add refuses an id owned by a higher layer, because the file would never be read', () => {
    // Precedence is built-ins -> user directory -> $ANVIL_PLAYBOOKS. Installing into the user
    // directory while ANVIL_PLAYBOOKS owns the id writes a file the loader skips, and the old
    // message claimed it was "active immediately" while suggesting --force, which could not
    // help.
    const company = tempDir('anvil-pb-company-')
    const home = tempDir('anvil-pb-home-')
    const source = join(home, 'acme.yaml')
    writeFileSync(source, 'id: acme\ntitle: Mine\nmatch:\n  files: ["a.txt"]\n')
    writeFileSync(join(company, 'acme.yaml'), 'id: acme\ntitle: Company\nmatch:\n  files: ["a.txt"]\n')
    mkdirSync(join(home, '.anvil', 'playbooks'), { recursive: true })

    const res = runAnvil(['playbook', 'add', source], {
      env: { ANVIL_CONFIG_HOME: home, ANVIL_PLAYBOOKS: company },
    })
    assert.equal(res.code, 2, res.stdout + res.stderr)
    assert.match(res.stderr, /takes precedence/)
    assert.ok(!existsSync(join(home, '.anvil', 'playbooks', 'acme.yaml')), 'nothing should be written')

    // Even forced: there is no configuration of --force that makes the loader read it.
    const forced = runAnvil(['playbook', 'add', source, '--force'], {
      env: { ANVIL_CONFIG_HOME: home, ANVIL_PLAYBOOKS: company },
    })
    assert.equal(forced.code, 2, forced.stdout + forced.stderr)
  })

  test('an unknown subcommand is a usage error naming the real ones', () => {
    const res = runAnvil(['playbook', 'frobnicate'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /list, show, check, add/)
  })
  test('--offline and --refresh contradict each other, and say so', () => {
    // Both flags ask for the opposite of the other: one says "no network at all", the other
    // says "fetch now". Guessing which one the user meant would be worse than refusing.
    const res = runAnvil(['plan', '--offline', '--refresh'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /contradict/)
  })
})

describe('playbook discover cache', () => {
  interface DiscoverData {
    playbooks: Array<{
      id: string
      entries: number
      kept: number
      sources: Array<{ source: string; detail: string; entries: number }>
      sample: Array<{ label: string; tier: string; section: string; source: string }>
    }>
    cacheWritten: number
    cacheSkipped: string[]
    warnings: string[]
  }

  function cachedEntry(label: string, fetchedAt = new Date(Date.now() - 60_000).toISOString()): DiscoveryEntry {
    return {
      label,
      url: `https://github.com/${label}`,
      why: 'Fetched by an earlier run.',
      tier: 'community',
      section: 'community',
      source: 'github-search',
      fetchedAt,
      stars: 1000,
      install: null,
      repo: label,
      owner: label.slice(0, label.indexOf('/')),
    }
  }

  test('a fresh cache answers without fetching, and says so', () => {
    // Every rerun used to spend a rate limit to rediscover what was fetched an hour ago.
    // `--refresh` is the request for a new answer; the absence of it is the request for the
    // cached one.
    const home = tempDir('anvil-discover-home-')
    saveCache(
      {
        schemaVersion: 1,
        playbookId: 'android',
        fetchedAt: new Date(Date.now() - 60_000).toISOString(),
        entries: [cachedEntry('android/androidify')],
      },
      { ANVIL_CONFIG_HOME: home },
    )

    const res = runAnvil(['playbook', 'discover', 'android', '--json'], { env: { ANVIL_CONFIG_HOME: home } })
    assert.equal(res.code, 0, res.stdout + res.stderr)
    const data = jsonOf(res).data as DiscoverData
    const row = data.playbooks[0]
    assert.ok(row !== undefined)
    assert.equal(row.entries, 1)
    assert.equal(row.kept, 1)
    assert.equal(row.sources[0]?.source, 'cache')
    assert.match(row.sources[0]?.detail ?? '', /--refresh/)
    assert.equal(data.cacheWritten, 0, 'reusing a cache must not rewrite it')
    assert.deepEqual(data.warnings, [])
  })

  test('--local-only scans the configured home and merges rather than replaces the cache', () => {
    // Two defects pinned here. The scan used to read the developer's real home because the
    // CLI never passed `ANVIL_CONFIG_HOME` through to the package, so a test could pass while
    // a user's cache came from somewhere else. And the local-only run used to overwrite the
    // cache with local entries only, silently dropping everything the network had found.
    const home = tempDir('anvil-discover-home-')
    const fetchedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
    saveCache(
      {
        schemaVersion: 1,
        playbookId: 'android',
        fetchedAt,
        entries: [
          cachedEntry('android/androidify', fetchedAt),
          { ...cachedEntry('android/mcp-server', fetchedAt), source: 'mcp-registry', url: 'https://example.test/mcp' },
        ],
        // The remote half was complete before the scan. A local-only run leaves it untouched,
        // so it must not turn the cache into a partial one and force the next plan to refetch.
        remoteAnswered: true,
      },
      { ANVIL_CONFIG_HOME: home },
    )
    const skillDir = join(home, '.agents', 'skills', 'zz-anvil-test-android')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: zz-anvil-test-android\ndescription: A fixture skill for Android discovery tests.\n---\n\nBody.\n',
    )

    const res = runAnvil(['playbook', 'discover', 'android', '--local-only', '--json'], {
      env: { ANVIL_CONFIG_HOME: home },
    })
    assert.equal(res.code, 0, res.stdout + res.stderr)
    const data = jsonOf(res).data as DiscoverData
    const row = data.playbooks[0]
    assert.ok(row !== undefined)
    assert.equal(row.entries, 1, 'this run found only the local skill')
    assert.equal(row.kept, 2, 'both fetched entries should be preserved from the cache')
    assert.equal(row.sample[0]?.label, 'zz-anvil-test-android')
    assert.equal(row.sources.find((s) => s.source === 'local-scan')?.entries, 1)

    const after = loadCache('android', { ANVIL_CONFIG_HOME: home })
    assert.equal(after.status, 'fresh')
    assert.equal(after.cache?.entries.length, 3, 'the local skill and both fetched entries')
    assert.equal(after.cache?.fetchedAt, fetchedAt, 'the network half should keep its original age')
    assert.equal(
      after.cache?.remoteAnswered,
      true,
      'a local scan must preserve the completeness of the remote half it did not touch',
    )
  })

  test('--local-only without a remote cache writes a partial cache', () => {
    // The other half of the same rule. There is no remote half to preserve, so the cache must
    // stay partial and the next default `plan` must perform the enrichment this scan skipped.
    const home = tempDir('anvil-discover-home-')
    const skillDir = join(home, '.agents', 'skills', 'zz-anvil-test-android')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: zz-anvil-test-android\ndescription: A fixture skill for Android discovery tests.\n---\n\nBody.\n',
    )

    const res = runAnvil(['playbook', 'discover', 'android', '--local-only', '--json'], {
      env: { ANVIL_CONFIG_HOME: home },
    })
    assert.equal(res.code, 0, res.stdout + res.stderr)
    const after = loadCache('android', { ANVIL_CONFIG_HOME: home })
    assert.equal(after.status, 'fresh')
    assert.equal(after.cache?.remoteAnswered, false, 'a cache with no remote half is not complete')
    assert.equal(after.cache?.entries.length, 1)
  })
  test('--local-only keeps a complete empty network answer complete, and keeps its age', () => {
    // A remote source answered "nothing matched", which is a real answer: the cache is fresh,
    // holds no remote entries, and is marked `remoteAnswered: true`. A local-only scan then
    // adds a skill. Deciding completeness from the merged entries saw no remote entry and
    // marked the cache partial, so the next `plan`/`brief` spent requests on a question that
    // had already been answered. Recomputing `fetchedAt` would also date that answer from the
    // skill scanned today, extending its TTL by a week.
    const home = tempDir('anvil-discover-home-')
    const fetchedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
    saveCache(
      { schemaVersion: 1, playbookId: 'android', fetchedAt, entries: [], remoteAnswered: true },
      { ANVIL_CONFIG_HOME: home },
    )
    const skillDir = join(home, '.agents', 'skills', 'zz-anvil-test-android')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: zz-anvil-test-android\ndescription: A fixture skill for Android discovery tests.\n---\n\nBody.\n',
    )

    const res = runAnvil(['playbook', 'discover', 'android', '--local-only', '--json'], {
      env: { ANVIL_CONFIG_HOME: home },
    })
    assert.equal(res.code, 0, res.stdout + res.stderr)

    const after = loadCache('android', { ANVIL_CONFIG_HOME: home })
    assert.equal(after.cache?.entries.length, 1)
    assert.equal(after.cache?.remoteAnswered, true, 'an empty remote answer is still a complete answer')
    assert.equal(after.cache?.fetchedAt, fetchedAt, 'a local skill must not date the remote answer from today')
  })
})

describe('anvil ship', () => {
  test('probes when the owner configured it, unless --skip-verify says otherwise', () => {
    // A documented setting that never reaches the pipeline is worse than no setting: the
    // owner believes checks ran. The precedence is the whole contract:
    // --skip-verify > --probe > features.probeCommands > off.
    const probe = (probeFlag: boolean, skipVerify: boolean, configured: boolean): boolean =>
      shouldProbe({ probeFlag, skipVerify, configured })
    for (const skipVerify of [false, true]) {
      for (const probeFlag of [false, true]) {
        for (const configured of [false, true]) {
          const expected = !skipVerify && (probeFlag || configured)
          assert.equal(
            probe(probeFlag, skipVerify, configured),
            expected,
            `probe=${String(probeFlag)} skip=${String(skipVerify)} configured=${String(configured)}`,
          )
        }
      }
    }
    assert.equal(probe(false, false, true), true, 'features.probeCommands runs the checks')
    assert.equal(probe(false, false, false), false, 'off by default')
    assert.equal(probe(true, false, false), true, '--probe still works')
    assert.equal(probe(false, true, true), false, '--skip-verify is the explicit acknowledgement')
    assert.equal(probe(true, true, true), false, '--skip-verify wins over --probe too')
  })
})

describe('anvil config', () => {
  test('show defaults when nothing is configured', () => {
    const res = runAnvil(['config', 'show'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /provider\.default\s+\(auto\)/)
    assert.match(res.stdout, /absent/)
  })

  test('show --json returns config plus sources', () => {
    const res = runAnvil(['config', 'show', '--json'])
    assert.equal(res.code, 0)
    const data = jsonOf(res).data as {
      config: Record<string, unknown>
      sources: Array<{ kind: string; present: boolean }>
    }
    assert.equal(data.config.schemaVersion, 1)
    assert.deepEqual(
      data.sources.map((s) => s.kind),
      ['global', 'repo', 'default'],
    )
  })

  test('path lists only real files, in both output modes', () => {
    const res = runAnvil(['config', 'path', '--json'])
    assert.equal(res.code, 0)
    const data = jsonOf(res).data as {
      paths: Array<{ kind: string; present: boolean }>
    }
    assert.deepEqual(
      data.paths.map((p) => p.kind),
      ['global', 'repo'],
      'the synthetic default layer is excluded',
    )

    const text = runAnvil(['config', 'path'])
    assert.equal(text.code, 0)
    assert.doesNotMatch(text.stdout, /built-in defaults/)
  })

  test('init outside a repo fails with a usage error and a hint', () => {
    const res = runAnvil(['config', 'init'], { inRepo: false })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /needs a repository/)
  })

  test('show says why the repo layer was skipped outside a repo', () => {
    // Silently omitting the repo layer is confusing after a misplaced `config init`.
    const res = runAnvil(['config', 'show'], { inRepo: false })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /not inside a git repository/)
  })

  test('rejects an unknown subcommand', () => {
    const res = runAnvil(['config', 'nope', '--json'])
    assert.equal(res.code, 2)
    const error = jsonOf(res).error as { code: string }
    assert.equal(error.code, 'USAGE')
  })

  test('rejects unknown flags', () => {
    const res = runAnvil(['config', 'show', '--colour'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /USAGE|colour/)
  })
})

describe('anvil config init inside a repo', () => {
  test('writes a starter file, then refuses to overwrite it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-cli-repo-'))
    const home = mkdtempSync(join(tmpdir(), 'anvil-cli-home2-'))
    try {
      execFileSync('git', ['init', '--initial-branch=main'], {
        cwd: dir,
        stdio: 'pipe',
      })
      const env = { ANVIL_CONFIG_HOME: join(home, 'cfg') }

      const first = runAnvil(['config', 'init'], { cwd: dir, env })
      assert.equal(first.code, 0)
      assert.ok(existsSync(join(dir, 'anvil.config.json')), 'starter config should exist')

      const second = runAnvil(['config', 'init', '--json'], { cwd: dir, env })
      assert.equal(second.code, 3, 'refusing to overwrite is a config error')
      const error = jsonOf(second).error as { code: string; hint?: string }
      assert.equal(error.code, 'CONFIG_INVALID')
      assert.match(error.hint ?? '', /already exists|Edit it directly/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('a repo-local config overrides the global layer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anvil-cli-repo2-'))
    const home = mkdtempSync(join(tmpdir(), 'anvil-cli-home3-'))
    try {
      execFileSync('git', ['init', '--initial-branch=main'], {
        cwd: dir,
        stdio: 'pipe',
      })
      const configHome = join(home, 'cfg')
      runAnvil(['config', 'init'], {
        cwd: dir,
        env: { ANVIL_CONFIG_HOME: configHome },
      })
      writeFileSync(join(dir, 'anvil.config.json'), JSON.stringify({ provider: { default: 'github' } }))

      const res = runAnvil(['config', 'show', '--json'], {
        cwd: dir,
        env: { ANVIL_CONFIG_HOME: configHome },
      })
      const data = jsonOf(res).data as {
        config: { provider: { default: string | null } }
        sources: Array<{ kind: string; present: boolean }>
      }
      assert.equal(data.config.provider.default, 'github')
      assert.equal(data.sources.find((s) => s.kind === 'repo')?.present, true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('profile completeness and playbook matching', () => {
  function tempRepo(files: Record<string, string>): string {
    const dir = tempDir('anvil-profile-')
    for (const [rel, content] of Object.entries(files)) {
      const target = join(dir, ...rel.split('/'))
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content, 'utf8')
    }
    return dir
  }

  test('doctor matches the repository to the registry instead of warning forever', () => {
    const fixture = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'node-npm')
    const res = runAnvil(['doctor', '--profile', fixture, '--json'])
    assert.equal(res.code, 0, res.stdout + res.stderr)
    const report = jsonOf(res).data as {
      findings: Array<{ id: string; status: string; detail: string }>
    }
    const playbook = report.findings.find((f) => f.id === 'PLAYBOOK')
    assert.equal(playbook?.status, 'pass')
    assert.match(playbook?.detail ?? '', /Matched: /)
    assert.ok(!res.stdout.includes('M2a'), 'the stale milestone text must be gone')
  })

  test('profile --max-files reports diagnostics, and strict treats an incomplete scan as failure', () => {
    const dir = tempRepo({
      'package.json': '{"name":"tiny"}',
      'src/a.ts': 'export const a = 1\n',
      'src/b.ts': 'export const b = 1\n',
    })

    const profile = jsonOf(runAnvil(['profile', '--profile', dir, '--max-files', '1', '--json', '--no-files']))
      .data as { diagnostics: { truncated: boolean; fileLimit: number } }
    assert.equal(profile.diagnostics.truncated, true)
    assert.equal(profile.diagnostics.fileLimit, 1)

    const res = runAnvil(['doctor', '--profile', dir, '--max-files', '1', '--layer', 'context', '--strict', '--json'])
    assert.equal(res.code, 6, res.stdout + res.stderr)
    const body = jsonOf(res)
    assert.equal(body.ok, false)
    assert.match((body.error as { message: string }).message, /profile is incomplete/)
  })

  test('--max-files rejects a non-positive value', () => {
    const res = runAnvil(['profile', '--max-files', '0', '--profile', 'fixtures/node-npm', '--json'])
    assert.equal(res.code, 2, res.stdout + res.stderr)
    const body = jsonOf(res)
    assert.equal(body.ok, false)
    assert.match((body.error as { message: string }).message, /Invalid --max-files/)
  })
})

describe('anvil profile / doctor with --profile', () => {
  // Regression: `--profile <dir>` used to hoist to the enclosing git repo root, so
  // pointing it at a nested fixture silently audited the parent project instead.
  test('analyses the given directory, not the enclosing repo', () => {
    const fixtures = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'node-workspace')
    const res = runAnvil(['profile', '--profile', fixtures, '--json', '--no-files'])
    assert.equal(res.code, 0)
    const data = jsonOf(res).data as {
      root: string
      modules: Array<{ id: string }>
      stacks: Array<{ id: string }>
    }
    assert.ok(data.root.toLowerCase().includes('node-workspace'), `expected the fixture root, got ${data.root}`)
    assert.equal(data.modules.length, 3, 'the workspace fixture has three members')
    assert.ok(!data.stacks.some((s) => s.id === 'dotnet'), 'must not pick up sibling fixtures')
  })

  test('doctor --profile reports the fixture, not the parent', () => {
    const fixtures = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'node-workspace')
    const fixtureScore = jsonOf(runAnvil(['doctor', '--profile', fixtures, '--json'])).data as { score: number }
    const repoScore = jsonOf(runAnvil(['doctor', '--json'])).data as {
      score: number
    }
    assert.notEqual(
      fixtureScore.score,
      repoScore.score,
      'scoring the fixture must differ from scoring the enclosing repository',
    )
  })

  test('profile and doctor name every runner, not only the primary', () => {
    const dir = tempDir('anvil-runners-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'polyglot', scripts: { test: 'node --test' } }))
    writeFileSync(join(dir, 'playwright.config.ts'), 'export default {}\n')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const app = 1\n')

    const profile = runAnvil(['profile', '--profile', dir])
    assert.equal(profile.code, 0, profile.stderr)
    assert.match(profile.stdout, /npm run test\s+primary/)
    assert.match(profile.stdout, /npx playwright test\s+candidate/)

    const doctor = runAnvil(['doctor', '--profile', dir, '--json'])
    assert.equal(doctor.code, 0, doctor.stderr)
    const data = jsonOf(doctor).data as {
      runners: Array<{ kind: string; primary: { cmd: string }; candidates: Array<{ cmd: string; evidence?: string }> }>
    }
    const testRunner = data.runners.find((r) => r.kind === 'test')
    assert.ok(testRunner !== undefined, 'the test kind has more than one runner')
    assert.equal(testRunner.primary.cmd, 'npm run test')
    assert.ok(
      testRunner.candidates.some((c) => c.cmd === 'npx playwright test' && c.evidence === 'playwright.config.ts'),
    )
  })
})

describe('a threshold failure is reported as a failure', () => {
  // `doctor --fail-on` emitted `ok: true` with the report as the payload, then returned exit
  // 6. A consumer branching on `ok` -- which is the documented contract, and what the
  // opencode plugin does -- read a failed audit as a successful one. The M6 review fixed this
  // in five other commands and missed this one, and nothing tested `--fail-on` at all.
  test('doctor --strict --json emits ok:false and exit 6', () => {
    const fixtures = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'cold-empty')
    const res = runAnvil(['doctor', '--strict', '--json', '--profile', fixtures])
    assert.equal(res.code, 6, res.stdout + res.stderr)
    const body = jsonOf(res)
    assert.equal(body.ok, false)
    const error = body.error as { code: string; message: string }
    assert.equal(error.code, 'THRESHOLD_NOT_MET')
    // The report still travels, as the failure's payload, so nothing is lost.
    const data = body.data as { score: number; findings: unknown[] }
    assert.equal(typeof data.score, 'number')
    assert.ok(Array.isArray(data.findings) && data.findings.length > 0)
  })

  test('doctor --fail-on high in json mode is also a failure envelope', () => {
    const fixtures = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'cold-empty')
    const res = runAnvil(['doctor', '--fail-on', 'high', '--json', '--profile', fixtures])
    assert.equal(res.code, 6, res.stdout + res.stderr)
    assert.equal(jsonOf(res).ok, false)
  })

  test('without the flag the same report is a success', () => {
    const fixtures = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'cold-empty')
    const res = runAnvil(['doctor', '--json', '--profile', fixtures])
    assert.equal(res.code, 0, res.stdout + res.stderr)
    assert.equal(jsonOf(res).ok, true)
  })
})

describe('global flags work on every command', () => {
  // `--no-color` is documented as a global flag and consumed by `run` for every stream, but
  // each command declared its own `noColor` flag, which parseArgs exposes as `--noColor` --
  // so the documented spelling was rejected as an unknown option by every command. Help
  // advertised two spellings and neither was the usable one.
  test('--no-color is accepted and strips colour', () => {
    const res = runAnvil(['version', '--no-color'])
    assert.equal(res.code, 0, res.stdout + res.stderr)
    // eslint-disable-next-line no-control-regex
    assert.ok(!/\[/.test(res.stdout), `expected no ANSI escapes: ${JSON.stringify(res.stdout)}`)
  })

  test('--no-color is accepted by a command that takes its own flags', () => {
    const res = runAnvil([
      'doctor',
      '--no-color',
      '--profile',
      join(import.meta.dirname, '..', '..', '..', 'fixtures', 'cold-empty'),
    ])
    assert.equal(res.code, 0, res.stdout + res.stderr)
    assert.ok(!/Unknown option/.test(res.stderr), res.stderr)
  })

  test('help advertises --no-color once, as a global, and not as a per-command flag', () => {
    // It used to appear in two places: the root help's GLOBAL FLAGS (where it works) and every
    // command's flag table as `--noColor` (where it did not).
    const root = runAnvil([])
    assert.match(root.stdout, /--no-color/)
    assert.ok(!/--noColor\b/.test(root.stdout), 'the dead per-command spelling should be gone')

    const command = runAnvil(['doctor', '--help'])
    assert.ok(!/--noColor\b/.test(command.stdout), 'a command must not advertise a flag it ignores')
  })
})

describe('declared capabilities reach the brief', () => {
  test('a references-only config is carried into anvil brief', () => {
    // Regression: `loadAll` used to pass declarations only when commands or tools existed, so
    // a config that declared only references produced an empty `references` list.
    const dir = tempDir('anvil-brief-refs-')
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' })
    writeFileSync(
      join(dir, 'anvil.config.json'),
      JSON.stringify({
        project: { references: [{ id: 'adr', path: 'docs/adr/0001.md', scope: 'architecture' }] },
      }),
    )
    const res = runAnvil(['brief', '--json', '--offline'], { cwd: dir })
    assert.equal(res.code, 0, res.stderr)
    const envelope = JSON.parse(res.stdout) as { ok: boolean; data: { references: Array<{ path: string }> } }
    assert.equal(envelope.ok, true)
    assert.deepEqual(
      envelope.data.references.map((r) => r.path),
      ['docs/adr/0001.md'],
    )
  })

  test('the brief keeps business intent as a question and treats references as pointers', () => {
    const dir = tempDir('anvil-brief-question-')
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' })
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'prd.md'), 'PRD-CONTENT-MUST-NOT-APPEAR')
    writeFileSync(
      join(dir, 'anvil.config.json'),
      JSON.stringify({
        project: { references: [{ id: 'prd', path: 'docs/prd.md', scope: 'requirements' }] },
      }),
    )

    const res = runAnvil(['brief', '--json', '--offline'], { cwd: dir })
    assert.equal(res.code, 0, res.stderr)
    const data = JSON.parse(res.stdout) as {
      ok: boolean
      data: {
        schemaVersion: number
        contextPolicy: Record<string, string>
        questions: Array<{ prompt: string; referenceIds: string[] }>
        references: Array<{ path: string }>
      }
    }
    assert.equal(data.ok, true)
    assert.equal(data.data.schemaVersion, 2)
    assert.equal(data.data.contextPolicy.sourceCode, 'implementation-evidence-not-product-spec')
    assert.equal(data.data.contextPolicy.references, 'pointers-only')
    assert.equal(data.data.contextPolicy.businessExpectations, 'not-assessed')
    assert.equal(data.data.questions.length, 1)
    assert.match(data.data.questions[0]?.prompt ?? '', /intended product behavior/)
    assert.deepEqual(data.data.questions[0]?.referenceIds, ['prd'])
    assert.deepEqual(
      data.data.references.map((r) => r.path),
      ['docs/prd.md'],
    )
    assert.ok(!res.stdout.includes('PRD-CONTENT-MUST-NOT-APPEAR'), 'a pointer is not its contents')

    const text = runAnvil(['brief', '--offline'], { cwd: dir })
    assert.match(text.stdout, /Evidence use/)
    assert.ok(
      text.stdout.includes('source code   implementation evidence, not the product spec'),
      'the text output says source code is evidence, not the spec',
    )
    assert.ok(text.stdout.includes('references    pointers; their contents are not copied or summarized here'))
    assert.match(text.stdout, /Questions to resolve/)
    assert.ok(
      text.stdout.includes('  - What intended product behavior and acceptance criteria should guide changes?'),
      'the text output asks the question',
    )
    assert.ok(
      text.stdout.includes('Business expectations were not assessed from this repository.'),
      'the text output says why the question is open',
    )
    assert.match(text.stdout, /approved references: prd \(pointers; contents not copied\)/)
  })

  test('a reference that is a symlink to README.md keeps README.md out of the brief', (t) => {
    const dir = tempDir('anvil-brief-alias-')
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' })
    writeFileSync(join(dir, 'README.md'), '# Demo\n\nREADME-CONTENT-MUST-NOT-APPEAR\n')
    mkdirSync(join(dir, 'docs'), { recursive: true })
    try {
      symlinkSync(join('..', 'README.md'), join(dir, 'docs', 'prd.md'), 'file')
    } catch (error) {
      t.skip(`symlinks are unavailable here: ${String(error)}`)
      return
    }
    writeFileSync(
      join(dir, 'anvil.config.json'),
      JSON.stringify({
        project: { references: [{ id: 'prd', path: 'docs/prd.md', scope: 'requirements' }] },
      }),
    )

    const res = runAnvil(['brief', '--json', '--offline'], { cwd: dir })
    assert.equal(res.code, 0, res.stderr)
    assert.ok(!res.stdout.includes('README-CONTENT-MUST-NOT-APPEAR'), 'an aliased reference is still a pointer')
    const data = JSON.parse(res.stdout) as { data: { excerpts: Array<{ path: string }>; warnings: string[] } }
    assert.equal(
      data.data.excerpts.some((e) => e.path === 'README.md'),
      false,
    )
    assert.ok(
      data.data.warnings.includes(
        'approved context reference docs/prd.md resolves to README.md; its contents were not copied into this brief.',
      ),
      data.data.warnings.join('; '),
    )
  })
})

describe('per-command help', () => {
  test('--help shows usage and flags for a command', () => {
    const res = runAnvil(['config', '--help'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /USAGE/)
    assert.match(res.stdout, /anvil config \[show\|path\|init\]/)
    assert.match(res.stdout, /--json/)
  })
})

describe('anvil init --with-mirrors', () => {
  const MIRROR_PATHS = ['CLAUDE.md', '.cursor/rules/anvil.mdc', '.github/copilot-instructions.md']

  function dataOf(result: ReturnType<typeof runAnvil>): Record<string, unknown> {
    const envelope = jsonOf(result)
    return (envelope.data ?? {}) as Record<string, unknown>
  }

  function pathsOf(result: ReturnType<typeof runAnvil>): string[] {
    return (dataOf(result).artifacts as Array<{ path: string }>).map((a) => a.path)
  }

  function initRepo(): string {
    const dir = tempDir('anvil-cli-mirrors-')
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'mirror-fixture', scripts: { test: 'node --test', lint: 'echo lint' } }),
    )
    return dir
  }

  test('off by default: only the three baseline artifacts are staged', () => {
    const dir = initRepo()
    const res = runAnvil(['init', '--json'], { cwd: dir })
    assert.equal(res.code, 0, res.stderr)
    const paths = pathsOf(res)
    assert.deepEqual(paths, [
      'AGENTS.md',
      '.agents/skills/verify-change/SKILL.md',
      '.opencode/commands/review-change.md',
    ])
    for (const p of MIRROR_PATHS) assert.equal(existsSync(join(dir, p)), false)
  })

  test('on: mirrors are staged, appear in the diff, and are written only by --apply', () => {
    const dir = initRepo()
    const res = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(res.code, 0, res.stderr)
    const data = dataOf(res)
    const paths = pathsOf(res)
    const diffText = (data.diff as { text: string }).text
    for (const p of MIRROR_PATHS) {
      assert.ok(paths.includes(p), `${p} missing from staged artifacts`)
      assert.equal(existsSync(join(dir, p)), false, `${p} must not be written before --apply`)
      assert.match(diffText, new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
    const applied = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.equal(applied.code, 0, applied.stderr)
    for (const p of MIRROR_PATHS) {
      assert.equal(existsSync(join(dir, p)), true, `${p} missing after --apply`)
      assert.match(readFileSync(join(dir, p), 'utf8'), /AGENTS\.md/)
    }
  })

  test('an existing mirror is diffed and refused when the bundle goes stale', () => {
    const dir = initRepo()
    const claude = join(dir, 'CLAUDE.md')
    writeFileSync(claude, 'Old hand-written instructions.\n')
    const staged = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(staged.code, 0, staged.stderr)
    assert.match((dataOf(staged).diff as { text: string }).text, /Old hand-written instructions/)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mirror-fixture', scripts: { test: 'other' } }))
    const applied = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.notEqual(applied.code, 0)
    assert.equal(readFileSync(claude, 'utf8'), 'Old hand-written instructions.\n')
  })

  test('a mirror changed in the repository after staging is refused, not overwritten', () => {
    const dir = initRepo()
    const staged = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(staged.code, 0, staged.stderr)
    const claude = join(dir, 'CLAUDE.md')
    writeFileSync(claude, 'Hand-edited after staging.\n')
    const applied = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.notEqual(applied.code, 0)
    assert.equal(readFileSync(claude, 'utf8'), 'Hand-edited after staging.\n')
  })

  test('a mirror that stops pointing at AGENTS.md warns, and apply needs --allow-warnings', () => {
    const dir = initRepo()
    const staged = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(staged.code, 0, staged.stderr)
    const manifest = readManifest(dir)
    assert.ok(manifest !== null)
    const entry = manifest.files.find((f) => f.path === 'CLAUDE.md')
    assert.ok(entry !== undefined)
    // Editing the reviewed staged file is the documented workflow; validation must still
    // catch a mirror that dropped its source-of-truth pointer.
    writeFileSync(join(dir, '.anvil', 'staging', ...entry.stagedPath.split('/')), 'No pointer here.\n')
    const refused = runAnvil(['init', '--apply', '--json'], { cwd: dir })
    assert.notEqual(refused.code, 0)
    assert.equal((jsonOf(refused).data as { applied?: boolean }).applied, false)
    assert.equal(existsSync(join(dir, 'CLAUDE.md')), false)
    const allowed = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.equal(allowed.code, 0, allowed.stderr)
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), 'No pointer here.\n')
  })

  test('--only still stages exactly one artifact even with --with-mirrors', () => {
    const dir = initRepo()
    const res = runAnvil(['init', '--only', 'agents-file', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(res.code, 0, res.stderr)
    const paths = pathsOf(res)
    assert.deepEqual(paths, ['AGENTS.md'])
  })

  test('a mirror linked to AGENTS.md is refused before the canonical file is overwritten', () => {
    const dir = initRepo()
    const before = '# Canonical\n\nRun `npm test` to verify.\n'
    writeFileSync(join(dir, 'AGENTS.md'), before)
    try {
      symlinkSync('AGENTS.md', join(dir, 'CLAUDE.md'))
    } catch {
      // A hard link aliases the same inode on systems where file symlinks need elevation.
      linkSync(join(dir, 'AGENTS.md'), join(dir, 'CLAUDE.md'))
    }
    const staged = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(staged.code, 0, staged.stderr)
    const applied = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.notEqual(applied.code, 0)
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), before, 'the canonical file must survive')
  })

  test('a command documented only in CLAUDE.md is not cited after the mirror replaces it', () => {
    const dir = initRepo()
    // Line 3 is where the replacement mirror puts its generated-file notice.
    writeFileSync(join(dir, 'CLAUDE.md'), '# Notes\n\nRun `npm run test:unit` here.\n')
    const staged = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(staged.code, 0, staged.stderr)
    const applied = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.equal(applied.code, 0, applied.stderr)
    const agents = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.match(agents, /npm run test:unit/, 'the command must survive')
    assert.doesNotMatch(agents, /CLAUDE\.md:\d+/, 'a generated mirror must never be named as evidence')
  })

  test('a mirror reduced to frontmatter alone fails the apply gate', () => {
    const dir = initRepo()
    const staged = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(staged.code, 0, staged.stderr)
    const manifest = readManifest(dir)
    assert.ok(manifest !== null)
    const entry = manifest.files.find((f) => f.path === '.cursor/rules/anvil.mdc')
    assert.ok(entry !== undefined)
    writeFileSync(
      join(dir, '.anvil', 'staging', ...entry.stagedPath.split('/')),
      '---\ndescription: AGENTS.md is the source of truth.\nglobs: ["**/*"]\nalwaysApply: true\n---\n',
    )
    // --allow-warnings must not bypass an error.
    const refused = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.notEqual(refused.code, 0)
    assert.equal(existsSync(join(dir, '.cursor', 'rules', 'anvil.mdc')), false)
  })

  test('a changed-files-only project is not told the mirrors have no verify commands', () => {
    const dir = initRepo()
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'mirror-fixture', scripts: { 'test:changed': 'node --test changed' } }),
    )
    const staged = runAnvil(['init', '--with-mirrors', '--json'], { cwd: dir })
    assert.equal(staged.code, 0, staged.stderr)
    const applied = runAnvil(['init', '--apply', '--allow-warnings', '--json'], { cwd: dir })
    assert.equal(applied.code, 0, applied.stderr)
    const claude = readFileSync(join(dir, 'CLAUDE.md'), 'utf8')
    assert.doesNotMatch(claude, /No verify commands were detected/)
  })
})
