import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { loadOfficeSnapshot, type OfficeSlotName, type OfficeSlotValidation } from '@anvil/dashboard'
import { type GitRunner, git as realGit } from '@anvil/git'
import {
  createOfficeSlotManager,
  matchesGithubIdentity,
  type OfficeSlotConfig,
  sameCanonicalPath,
} from '../src/office/slots.ts'
import { createOfficeGitFixture, type OfficeGitFixture } from './helpers/office-git.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function isolated(): OfficeGitFixture {
  return createOfficeGitFixture(temp('anvil-office-git-env-'))
}

function makeRepo(git: OfficeGitFixture['git'], directory: string, origin: string | null): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main')
  git(directory, 'config', 'user.email', 'test@example.com')
  git(directory, 'config', 'user.name', 'Test')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  if (origin !== null) git(directory, 'remote', 'add', 'origin', origin)
  return directory
}

function originFor(repo: string): string {
  return `https://github.com/tecruz/${repo}`
}

/**
 * Configured slots from a root map.
 *
 * `repos` names the expected identity per id; an id without one is detected from origin.
 * Most fixtures use the legacy identities so an origin mismatch is still a refusal.
 */
function slots(entries: Record<string, string>, repos: Record<string, string> = {}): OfficeSlotConfig[] {
  return Object.entries(entries).map(([id, root]) => ({ id, root, repo: repos[id] ?? null }))
}

const LEGACY = { anvil: 'tecruz/anvil', CountryTracker: 'tecruz/CountryTracker', 'cannon-clash': 'tecruz/cannon-clash' }

/**
 * A valid main worktree whose metadata lives outside the checkout, created with
 * `git init --separate-git-dir`. Its `.git` is a gitfile, its absolute git dir is the
 * metadata directory, and its common dir is that same metadata directory -- so a
 * main-worktree check must not assume the common dir is named `.git`.
 */
function makeSeparateGitDirRepo(
  git: OfficeGitFixture['git'],
  directory: string,
  metadata: string,
  origin: string | null,
): string {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '--initial-branch=main', '--separate-git-dir', metadata)
  git(directory, 'config', 'user.email', 'test@example.com')
  git(directory, 'config', 'user.name', 'Test')
  writeFileSync(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(directory, 'add', '.')
  git(directory, 'commit', '-m', 'init')
  if (origin !== null) git(directory, 'remote', 'add', 'origin', origin)
  return directory
}

function byName(results: readonly OfficeSlotValidation[], name: OfficeSlotName): OfficeSlotValidation {
  const found = results.find((result) => result.name === name)
  assert.ok(found, `missing validation for ${name}`)
  return found
}

async function sourceCallsFor(slots: readonly OfficeSlotValidation[]): Promise<string[][]> {
  const calls: string[][] = []
  await loadOfficeSnapshot({
    slots,
    invoke: async (args, cwd) => {
      calls.push([...args, cwd])
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  })
  return calls
}

describe('office slot identity grammar', () => {
  const accepted = [
    'https://github.com/tecruz/anvil',
    'https://GitHub.com/Tecruz/Anvil',
    'https://github.com/tecruz/anvil.git',
    'https://github.com/tecruz/anvil/',
    'https://github.com/tecruz/anvil.git/',
    'https://github.com:443/tecruz/anvil',
    'git@github.com:tecruz/anvil',
    'git@GitHub.com:Tecruz/Anvil',
    'git@github.com:tecruz/anvil.git',
    'git@github.com:tecruz/anvil/',
    'git@github.com:tecruz/anvil.git/',
    'ssh://git@github.com/tecruz/anvil',
    'ssh://git@GitHub.com/Tecruz/Anvil',
    'ssh://git@github.com/tecruz/anvil.git',
    'ssh://git@github.com/tecruz/anvil/',
    'ssh://git@github.com:22/tecruz/anvil',
    'ssh://git@github.com:22/tecruz/anvil.git/',
  ]

  const rejected = [
    'http://github.com/tecruz/anvil',
    'git://github.com/tecruz/anvil',
    'file:///repos/tecruz/anvil',
    '/repos/tecruz/anvil',
    'https://user:pass@github.com/tecruz/anvil',
    'https://token@github.com/tecruz/anvil',
    'https://github.com:8443/tecruz/anvil',
    'https://github.com:80/tecruz/anvil',
    'https://github.com:/tecruz/anvil',
    'ssh://root@github.com/tecruz/anvil',
    'ssh://git:pass@github.com/tecruz/anvil',
    'ssh://github.com/tecruz/anvil',
    'ssh://git@github.com:2222/tecruz/anvil',
    'root@github.com:tecruz/anvil',
    'git@github.com.evil.test:tecruz/anvil',
    'git@github.com:tecruz/anvil:extra',
    'https://github.com/tecruz/anvil?ref=main',
    'https://github.com/tecruz/anvil#readme',
    'https://github.com/tecruz/anvil/extra',
    'https://github.com/tecruz//anvil',
    'https://github.com//tecruz/anvil',
    'https://github.com/tecruz/anvil//',
    'https://github.com/tecruz/anvil%2Fextra',
    'https://github.com/tecruz%2Fanvil',
    'HTTPS://github.com/tecruz/anvil',
    'https://github.com/tecruz/anvil.GIT',
  ]

  test('accepted origin URL forms normalize to the expected identity', () => {
    for (const url of accepted) assert.equal(matchesGithubIdentity(url, 'tecruz', 'anvil'), true, url)
  })

  test('rejected origin URL forms never match the identity', () => {
    for (const url of rejected) assert.equal(matchesGithubIdentity(url, 'tecruz', 'anvil'), false, url)
  })

  test('canonical path comparison is case-insensitive only on Windows', () => {
    assert.equal(sameCanonicalPath('/Repos/Anvil', '/repos/anvil', 'win32'), true)
    assert.equal(sameCanonicalPath('/Repos/Anvil', '/repos/anvil', 'linux'), false)
    assert.equal(sameCanonicalPath('/repos/anvil', '/repos/anvil', 'darwin'), true)
    assert.equal(sameCanonicalPath('C:\\Repos\\Anvil', 'c:\\repos\\anvil', 'win32'), true)
  })
})

describe('office slots', () => {
  test('office slots validate only the configured roots', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-fixed-')
    const anvil = makeRepo(git, join(root, 'anvil'), originFor('anvil'))
    const tracker = makeRepo(git, join(root, 'CountryTracker'), originFor('CountryTracker'))
    const clash = makeRepo(git, join(root, 'cannon-clash'), originFor('cannon-clash'))
    const fourth = makeRepo(git, join(root, 'fourth-sibling'), 'https://github.com/tecruz/fourth-sibling')

    const calls: Array<{ args: string[]; cwd: string | undefined }> = []
    const runGit: GitRunner = async (args, options) => {
      calls.push({ args, cwd: options?.cwd })
      return realGit(args, options)
    }
    const manager = createOfficeSlotManager({ runGit, env })
    const results = await manager.validate({
      slots: slots({ anvil, CountryTracker: tracker, 'cannon-clash': clash }, LEGACY),
      youthAcademy: [],
    })

    assert.deepEqual(
      results.map((result) => result.name),
      ['anvil', 'CountryTracker', 'cannon-clash'],
    )
    for (const result of results) assert.equal(result.status, 'validated', result.reason ?? undefined)
    assert.equal(
      calls.some((call) => call.cwd === realpathSync.native(fourth)),
      false,
      'the fourth sibling must never be queried',
    )
  })

  test('missing slot is unavailable and runs no Git or source command', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-missing-slot-')
    const missing = join(root, 'not created')
    const tracker = makeRepo(git, join(root, 'CountryTracker'), originFor('CountryTracker'))

    const calls: Array<{ args: string[]; cwd: string | undefined }> = []
    const runGit: GitRunner = async (args, options) => {
      calls.push({ args, cwd: options?.cwd })
      return realGit(args, options)
    }
    const manager = createOfficeSlotManager({ runGit, env })
    const results = await manager.validate({
      slots: slots({ anvil: missing, CountryTracker: tracker }, LEGACY),
      youthAcademy: [],
    })

    const anvil = byName(results, 'anvil')
    assert.equal(anvil.status, 'unavailable')
    assert.match(anvil.reason ?? '', /not available/)
    assert.equal(anvil.canonicalRoot, null)
    assert.equal(byName(results, 'CountryTracker').status, 'validated')
    assert.equal(
      calls.some((call) => call.cwd !== undefined && call.cwd === missing),
      false,
    )

    const invocations = await sourceCallsFor(results)
    assert.equal(invocations.length, 3)
    assert.equal(
      invocations.every((call) => call.at(-1) === realpathSync.native(tracker)),
      true,
    )
  })

  test('linked worktree slot is unavailable and is not redirected to its main root', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-linked-')
    const main = makeRepo(git, join(root, 'main'), originFor('anvil'))
    const linked = join(root, 'linked worktree')
    git(main, 'worktree', 'add', '-b', 'linked-slot', linked)

    const manager = createOfficeSlotManager({ env })
    const results = await manager.validate({ slots: slots({ anvil: linked }, LEGACY), youthAcademy: [] })
    const anvil = byName(results, 'anvil')
    assert.equal(anvil.status, 'unavailable')
    assert.match(anvil.reason ?? '', /linked worktree/)
    assert.equal(anvil.canonicalRoot, null)
    assert.deepEqual(await sourceCallsFor(results), [])
  })

  test('separate-git-dir main worktree validates when its origin matches', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-separate-root-')
    const metadataParent = temp('anvil-office-separate-meta-')
    const metadata = join(metadataParent, 'repo.git')
    const checkout = makeSeparateGitDirRepo(git, join(root, 'anvil'), metadata, originFor('anvil'))

    const canonicalMetadata = realpathSync.native(metadata)
    assert.equal(realpathSync.native(git(checkout, 'rev-parse', '--absolute-git-dir').trim()), canonicalMetadata)
    assert.equal(
      realpathSync.native(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim()),
      canonicalMetadata,
    )

    const manager = createOfficeSlotManager({ env })
    const results = await manager.validate({ slots: slots({ anvil: checkout }, LEGACY), youthAcademy: [] })
    const anvil = byName(results, 'anvil')
    assert.equal(anvil.status, 'validated', anvil.reason ?? undefined)
    assert.equal(anvil.canonicalRoot, realpathSync.native(checkout))
    assert.equal(anvil.pinnedRoot, realpathSync.native(checkout))
  })

  test('linked worktree of a separate-git-dir main worktree stays unavailable', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-separate-linked-')
    const metadataParent = temp('anvil-office-separate-linked-meta-')
    const checkout = makeSeparateGitDirRepo(
      git,
      join(root, 'anvil'),
      join(metadataParent, 'repo.git'),
      originFor('anvil'),
    )
    const linked = join(root, 'linked worktree')
    git(checkout, 'worktree', 'add', '-b', 'linked-slot', linked)

    const manager = createOfficeSlotManager({ env })
    const results = await manager.validate({ slots: slots({ anvil: linked }, LEGACY), youthAcademy: [] })
    const anvil = byName(results, 'anvil')
    assert.equal(anvil.status, 'unavailable')
    assert.match(anvil.reason ?? '', /linked worktree/)
    assert.equal(anvil.canonicalRoot, null)
    assert.deepEqual(await sourceCallsFor(results), [])
  })

  test('bare repository stays unavailable because it has no work tree', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-bare-')
    const bare = join(root, 'anvil.git')
    git(root, 'init', '--bare', bare)

    const manager = createOfficeSlotManager({ env })
    const results = await manager.validate({ slots: slots({ anvil: bare }, LEGACY), youthAcademy: [] })
    const anvil = byName(results, 'anvil')
    assert.equal(anvil.status, 'unavailable')
    assert.match(anvil.reason ?? '', /not a Git checkout/)
    assert.equal(anvil.canonicalRoot, null)
    assert.deepEqual(await sourceCallsFor(results), [])
  })

  test('wrong top-level or origin is identity mismatch', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-mismatch-')
    const subdirectoryRepo = makeRepo(git, join(root, 'with-subdirectory'), originFor('anvil'))
    const subdirectory = join(subdirectoryRepo, 'sub')
    mkdirSync(subdirectory)

    const wrongOrigin = makeRepo(git, join(root, 'wrong-origin'), 'https://github.com/tecruz/not-anvil')

    for (const configured of [subdirectory, wrongOrigin]) {
      const manager = createOfficeSlotManager({ env })
      const results = await manager.validate({ slots: slots({ anvil: configured }, LEGACY), youthAcademy: [] })
      const anvil = byName(results, 'anvil')
      assert.equal(anvil.status, 'identity-mismatch', configured)
      assert.match(anvil.reason ?? '', /identity mismatch/)
      assert.equal(anvil.canonicalRoot, null)
      assert.deepEqual(await sourceCallsFor(results), [])
    }
  })

  test('effective origin rewrite to another repository is identity mismatch', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-rewrite-')
    const repo = makeRepo(git, join(root, 'anvil'), originFor('anvil'))
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/tecruz/anvil.git')
    git(
      repo,
      'config',
      '--local',
      'url.https://github.com/evil/anvil.git.insteadOf',
      'https://github.com/tecruz/anvil.git',
    )
    assert.equal(
      git(repo, 'config', '--local', '--get-all', 'remote.origin.url').trim(),
      'https://github.com/tecruz/anvil.git',
    )
    assert.equal(git(repo, 'ls-remote', '--get-url', 'origin').trim(), 'https://github.com/evil/anvil.git')

    const manager = createOfficeSlotManager({ env })
    const results = await manager.validate({ slots: slots({ anvil: repo }, LEGACY), youthAcademy: [] })
    const anvil = byName(results, 'anvil')
    assert.equal(anvil.status, 'identity-mismatch')
    assert.match(anvil.reason ?? '', /effective origin/)
    assert.deepEqual(await sourceCallsFor(results), [])
  })

  test('repo-selection environment overrides cannot redirect validation', async () => {
    const { env: isolatedEnv, git } = isolated()
    const root = temp('anvil-office-env-')
    const desired = makeRepo(git, join(root, 'anvil'), originFor('anvil'))
    const decoy = makeRepo(git, join(root, 'decoy'), 'https://github.com/tecruz/cannon-clash')

    const seenEnvs: NodeJS.ProcessEnv[] = []
    const runGit: GitRunner = async (args, options) => {
      if (options?.env !== undefined) seenEnvs.push(options.env)
      return realGit(args, options)
    }
    const env: NodeJS.ProcessEnv = {
      ...isolatedEnv,
      GIT_DIR: join(decoy, '.git'),
      GIT_WORK_TREE: decoy,
      GIT_COMMON_DIR: join(decoy, '.git'),
      git_dir: join(decoy, '.git'),
      Git_Work_Tree: decoy,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.worktree',
      GIT_CONFIG_VALUE_0: decoy,
      git_config_count: '1',
      git_config_key_7: 'core.worktree',
      git_config_value_7: decoy,
      GIT_CONFIG_PARAMETERS: `'core.worktree'='${decoy}'`,
      ANVIL_TEST_SENTINEL: 'kept',
    }

    const manager = createOfficeSlotManager({ runGit, env })
    const results = await manager.validate({ slots: slots({ anvil: desired }, LEGACY), youthAcademy: [] })
    const anvil = byName(results, 'anvil')
    assert.equal(anvil.status, 'validated', anvil.reason ?? undefined)
    assert.equal(anvil.canonicalRoot, realpathSync.native(desired))
    assert.ok(seenEnvs.length > 0)

    for (const seen of seenEnvs) {
      for (const key of [
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_COMMON_DIR',
        'GIT_CONFIG_COUNT',
        'GIT_CONFIG_KEY_0',
        'GIT_CONFIG_VALUE_0',
        'GIT_CONFIG_PARAMETERS',
      ]) {
        assert.equal(seen[key], undefined, key)
      }
      for (const key of Object.keys(seen)) {
        assert.doesNotMatch(key, /^(git_dir|git_work_tree|git_config_count|git_config_key_\d+|git_config_value_\d+)$/i)
      }
      assert.equal(seen.ANVIL_TEST_SENTINEL, 'kept')
    }
  })

  test('first successful refresh pins a previously missing slot', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-pin-appears-')
    const checkout = join(root, 'anvil')
    const manager = createOfficeSlotManager({ env })

    const first = await manager.validate({ slots: slots({ anvil: checkout }, LEGACY), youthAcademy: [] })
    assert.equal(byName(first, 'anvil').status, 'unavailable')
    assert.equal(byName(first, 'anvil').pinnedRoot, null)

    makeRepo(git, checkout, originFor('anvil'))
    const second = await manager.validate({ slots: slots({ anvil: checkout }, LEGACY), youthAcademy: [] })
    const anvil = byName(second, 'anvil')
    assert.equal(anvil.status, 'validated', anvil.reason ?? undefined)
    assert.equal(anvil.canonicalRoot, realpathSync.native(checkout))
    assert.equal(anvil.pinnedRoot, realpathSync.native(checkout))
  })

  test('slot pin remains fixed across refreshes', async () => {
    const { env, git } = isolated()
    const root = temp('anvil-office-pin-fixed-')
    const firstRepo = makeRepo(git, join(root, 'first'), originFor('anvil'))
    const secondRepo = makeRepo(git, join(root, 'second'), originFor('anvil'))
    const manager = createOfficeSlotManager({ env })

    const first = await manager.validate({ slots: slots({ anvil: firstRepo }, LEGACY), youthAcademy: [] })
    const firstCanonical = realpathSync.native(firstRepo)
    assert.equal(byName(first, 'anvil').canonicalRoot, firstCanonical)

    const second = await manager.validate({ slots: slots({ anvil: secondRepo }, LEGACY), youthAcademy: [] })
    const pinned = byName(second, 'anvil')
    assert.equal(pinned.status, 'validated', pinned.reason ?? undefined)
    assert.equal(pinned.configuredRoot, secondRepo)
    assert.equal(pinned.canonicalRoot, firstCanonical)
    assert.equal(pinned.pinnedRoot, firstCanonical)

    rmSync(firstRepo, { recursive: true, force: true })
    const third = await manager.validate({ slots: slots({ anvil: secondRepo }, LEGACY), youthAcademy: [] })
    const stillPinned = byName(third, 'anvil')
    assert.equal(stillPinned.status, 'unavailable')
    assert.equal(stillPinned.canonicalRoot, null)
    assert.equal(stillPinned.pinnedRoot, firstCanonical)
  })
})
