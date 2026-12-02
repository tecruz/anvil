/**
 * Office-only profile containment.
 *
 * A nested checkout, a directory link and a file probe that resolves outside the canonical
 * root must contribute no evidence. Failed in-scope reads stay visible through
 * `diagnostics.readFailures`, which doctor and plan already surface.
 */

import assert from 'node:assert/strict'
import {
  chmodSync,
  type Dirent,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { after, describe, test } from 'node:test'

import { buildProfile, createProfileReadBoundary, profileWarnings, walkFiles } from '@anvil/profile'

const temps: string[] = []
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function write(root: string, rel: string, content: string): void {
  const target = join(root, ...rel.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, 'utf8')
}

/** A .NET project whose MSBuild import is redirected to a repository-controlled path. */
function csprojWithPropsPath(propsPath: string): string {
  return [
    '<Project Sdk="Microsoft.NET.Sdk">',
    '  <PropertyGroup>',
    `    <DirectoryBuildPropsPath>${propsPath}</DirectoryBuildPropsPath>`,
    '  </PropertyGroup>',
    '</Project>',
    '',
  ].join('\n')
}

const VCS = { root: '', host: null, remote: null, defaultBranch: null }

function profileOf(root: string, portfolioRead: boolean) {
  return buildProfile(root, { ...VCS, root }, portfolioRead ? { portfolioRead: true } : {}).profile
}

function canEnforceDirectoryPermissions(): boolean {
  if (process.platform === 'win32' || process.getuid?.() === 0) return false
  const root = temp('anvil-profile-permission-check-')
  const blocked = join(root, 'blocked')
  mkdirSync(blocked)
  chmodSync(blocked, 0o000)
  try {
    readdirSync(blocked)
    return false
  } catch {
    return true
  } finally {
    chmodSync(blocked, 0o700)
  }
}

describe('portfolio profile boundary', () => {
  test('nested checkouts with a .git directory or file contribute no evidence', () => {
    const root = temp('anvil-profile-nested-')
    write(root, 'package.json', JSON.stringify({ name: 'host', devDependencies: { typescript: '^5' } }))
    write(root, 'nested-dir/main.tf', 'provider "aws" {}\n')
    mkdirSync(join(root, 'nested-dir', '.git'), { recursive: true })
    write(root, 'nested-file/main.tf', 'provider "google" {}\n')
    write(root, 'nested-file/.git', 'gitdir: /elsewhere\n')

    const bounded = profileOf(root, true)
    const normal = profileOf(root, false)
    assert.equal(
      bounded.stacks.some((stack) => stack.id === 'terraform'),
      false,
    )
    assert.equal(
      normal.stacks.some((stack) => stack.id === 'terraform'),
      true,
      'unmarked behavior is unchanged',
    )
    assert.equal(
      bounded.files.some((file) => file.startsWith('nested-')),
      false,
    )
  })

  test('a directory link into a sibling checkout is not traversed', (t) => {
    const root = temp('anvil-profile-link-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    const sibling = temp('anvil-profile-sibling-')
    write(sibling, 'main.tf', 'provider "aws" {}\n')
    try {
      symlinkSync(sibling, join(root, 'linked-sibling'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const bounded = profileOf(root, true)
    assert.equal(
      bounded.files.some((file) => file.startsWith('linked-sibling/')),
      false,
    )
    assert.equal(
      bounded.stacks.some((stack) => stack.id === 'terraform'),
      false,
    )
  })

  test('unmarked traversal keeps its previous handling of a directory link or junction', (t) => {
    const root = temp('anvil-profile-link-unmarked-')
    const target = temp('anvil-profile-link-unmarked-target-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(target, 'main.tf', 'provider "aws" {}\n')
    try {
      symlinkSync(target, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    // A Windows junction can be reported as a directory rather than as a link. Simulate that
    // Dirent so the regression is exercised on every platform, not only where one exists.
    const require = createRequire(import.meta.url)
    const fsModule = require('node:fs') as Record<string, unknown>
    const original = fsModule.readdirSync as (path: string, options: { withFileTypes: true }) => Dirent[]
    fsModule.readdirSync = (path: string, options: { withFileTypes: true }): Dirent[] => {
      const entries = original(path, options)
      if (path !== root) return entries
      return entries.map((entry) =>
        entry.name === 'linked'
          ? ({
              name: entry.name,
              isSymbolicLink: () => true,
              isDirectory: () => true,
              isFile: () => false,
            } as unknown as Dirent)
          : entry,
      )
    }
    syncBuiltinESMExports()
    try {
      assert.ok(
        walkFiles(root).files.includes('linked/main.tf'),
        'unmarked traversal still walks a directory link reported as a directory',
      )
      assert.equal(
        walkFiles(root, { boundary: createProfileReadBoundary(root) }).files.includes('linked/main.tf'),
        false,
        'portfolio traversal skips the directory link',
      )
    } finally {
      fsModule.readdirSync = original
      syncBuiltinESMExports()
    }
  })

  test('a probed file that resolves outside the root is not evidence', (t) => {
    const root = temp('anvil-profile-probe-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    const outside = temp('anvil-profile-outside-')
    write(outside, 'mcp.json', '{"servers":{}}\n')
    mkdirSync(join(root, '.vscode'))
    try {
      symlinkSync(join(outside, 'mcp.json'), join(root, '.vscode', 'mcp.json'))
    } catch {
      t.skip('file links are not available on this host')
      return
    }

    const boundary = createProfileReadBoundary(root)
    const { files, readFailures } = walkFiles(root, { boundary })
    assert.equal(files.includes('.vscode/mcp.json'), false)
    assert.deepEqual(readFailures, [])
  })

  test('a final file link to an in-root regular file is read in portfolio mode', (t) => {
    const root = temp('anvil-profile-inroot-link-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'shared/mcp.json', '{"servers":{"inroot":{}}}\n')
    mkdirSync(join(root, '.vscode'))
    try {
      symlinkSync(join(root, 'shared', 'mcp.json'), join(root, '.vscode', 'mcp.json'), 'file')
    } catch {
      t.skip('file links are not available on this host')
      return
    }

    const boundary = createProfileReadBoundary(root)
    const { files, readFailures } = walkFiles(root, { boundary })
    assert.ok(files.includes('.vscode/mcp.json'), 'the in-root file link is evidence')
    assert.equal(
      boundary.readText(join(root, '.vscode', 'mcp.json')).text,
      '{"servers":{"inroot":{}}}\n',
      'the in-root file link is readable',
    )
    assert.deepEqual(readFailures, [])
  })

  test('a final file link into a nested checkout gives no evidence', (t) => {
    const root = temp('anvil-profile-nested-link-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'nested/mcp.json', '{"servers":{"nested":{}}}\n')
    write(root, 'nested/.git', 'gitdir: /elsewhere\n')
    mkdirSync(join(root, '.vscode'))
    try {
      symlinkSync(join(root, 'nested', 'mcp.json'), join(root, '.vscode', 'mcp.json'), 'file')
    } catch {
      t.skip('file links are not available on this host')
      return
    }

    const boundary = createProfileReadBoundary(root)
    const { files, readFailures } = walkFiles(root, { boundary })
    assert.equal(files.includes('.vscode/mcp.json'), false)
    assert.equal(boundary.readText(join(root, '.vscode', 'mcp.json')).text, null)
    assert.deepEqual(readFailures, [])
  })

  test('a file link whose target routes through a directory link and .. gives no evidence', (t) => {
    const root = temp('anvil-profile-link-dotdot-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'secret.txt', '{"servers":{"secret":{}}}\n')
    mkdirSync(join(root, 'member'), { recursive: true })
    mkdirSync(join(root, '.vscode'))
    try {
      symlinkSync(
        join(root, 'member'),
        join(root, '.vscode', 'dirlink'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      symlinkSync('dirlink/../secret.txt', join(root, '.vscode', 'mcp.json'), 'file')
    } catch {
      t.skip('links are not available on this host')
      return
    }

    const boundary = createProfileReadBoundary(root)
    const { files, readFailures } = walkFiles(root, { boundary })
    assert.equal(files.includes('.vscode/mcp.json'), false)
    assert.equal(boundary.readText(join(root, '.vscode', 'mcp.json')).text, null)
    assert.deepEqual(readFailures, [])
  })

  test('the .vscode probe rejects a nested checkout', () => {
    const root = temp('anvil-profile-vscode-nested-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, '.vscode/mcp.json', '{"servers":{}}\n')
    write(root, '.vscode/.git', 'gitdir: /elsewhere\n')

    const { files } = walkFiles(root, { boundary: createProfileReadBoundary(root) })
    assert.equal(files.includes('.vscode/mcp.json'), false)
  })

  test('the .vscode probe rejects a directory link or junction', (t) => {
    const root = temp('anvil-profile-vscode-link-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    mkdirSync(join(root, 'member-vscode'), { recursive: true })
    write(root, 'member-vscode/mcp.json', '{"servers":{}}\n')
    try {
      symlinkSync(join(root, 'member-vscode'), join(root, '.vscode'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const { files } = walkFiles(root, { boundary: createProfileReadBoundary(root) })
    assert.equal(files.includes('.vscode/mcp.json'), false)
  })

  test('an unreadable directory is recorded as an in-scope read failure', (t) => {
    if (!canEnforceDirectoryPermissions()) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const root = temp('anvil-profile-unreadable-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'private/notes.txt', 'not evidence\n')
    chmodSync(join(root, 'private'), 0o000)
    try {
      const profile = profileOf(root, true)
      assert.deepEqual(profile.diagnostics.readFailures, [{ path: 'private/', code: 'EACCES' }])
      assert.ok(
        profileWarnings(profile).some((warning) =>
          /profile may be incomplete: could not read directory 'private\/' \(EACCES\)/.test(warning),
        ),
      )
    } finally {
      chmodSync(join(root, 'private'), 0o700)
    }
  })

  test('an unreadable .git ancestry probe blocks traversal instead of failing open', (t) => {
    if (!canEnforceDirectoryPermissions()) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const root = temp('anvil-profile-git-probe-')
    write(root, 'package.json', JSON.stringify({ name: 'host' }))
    write(root, 'private/main.tf', 'provider "aws" {}\n')
    chmodSync(join(root, 'private'), 0o000)
    try {
      const { files, readFailures } = walkFiles(root, { boundary: createProfileReadBoundary(root) })
      assert.equal(
        files.some((file) => file.startsWith('private/')),
        false,
        'an unreadable directory must not be traversed',
      )
      assert.deepEqual(readFailures, [{ path: 'private/', code: 'EACCES' }])
    } finally {
      chmodSync(join(root, 'private'), 0o700)
    }
  })

  test('a DirectoryBuildPropsPath that escapes the root supplies no evidence', () => {
    const root = temp('anvil-profile-dotnet-outside-')
    const outside = temp('anvil-profile-dotnet-outside-target-')
    const relToApp = relative(join(root, 'App'), outside).split(sep).join('/')
    write(root, 'App/App.csproj', csprojWithPropsPath(`${relToApp}/Directory.Build.props`))
    write(root, 'App/Program.cs', 'class Program {}\n')
    write(
      outside,
      'Directory.Build.props',
      '<Project><ItemGroup><ProjectReference Include="Outside.csproj" /></ItemGroup></Project>\n',
    )

    const bounded = profileOf(root, true)
    assert.deepEqual(bounded.diagnostics.readFailures, [])
    assert.equal(
      bounded.files.some((file) => file.includes('outside')),
      false,
    )
    assert.equal(JSON.stringify(bounded).includes(outside), false)
    // An import that cannot be read leaves coverage unknown, never a complete empty graph.
    assert.deepEqual(bounded.modules.find((m) => m.id === 'App:App')?.deps, [])
    assert.ok((bounded.diagnostics.unanalysedDeps ?? []).some((d) => d.path === 'App'))
  })

  test('a DirectoryBuildPropsPath through a directory link supplies no evidence', (t) => {
    const root = temp('anvil-profile-dotnet-link-')
    const outside = temp('anvil-profile-dotnet-link-target-')
    write(root, 'App/App.csproj', csprojWithPropsPath('../linked/Directory.Build.props'))
    write(root, 'App/Program.cs', 'class Program {}\n')
    write(
      outside,
      'Directory.Build.props',
      '<Project><ItemGroup><ProjectReference Include="Outside.csproj" /></ItemGroup></Project>\n',
    )
    try {
      symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('directory links are not available on this host')
      return
    }

    const bounded = profileOf(root, true)
    assert.deepEqual(bounded.diagnostics.readFailures, [])
    assert.equal(
      bounded.files.some((file) => file.startsWith('linked/')),
      false,
    )
    assert.equal(JSON.stringify(bounded).includes(outside), false)
    assert.deepEqual(bounded.modules.find((m) => m.id === 'App:App')?.deps, [])
    assert.ok((bounded.diagnostics.unanalysedDeps ?? []).some((d) => d.path === 'App'))
  })

  test('an unreadable in-scope DirectoryBuildPropsPath target is a recorded failure', (t) => {
    if (!canEnforceDirectoryPermissions()) {
      t.skip('directory permissions are not enforceable on this host')
      return
    }
    const root = temp('anvil-profile-dotnet-unreadable-')
    write(root, 'App/App.csproj', csprojWithPropsPath('../.props-private/Directory.Build.props'))
    write(root, 'App/Program.cs', 'class Program {}\n')
    write(root, '.props-private/Directory.Build.props', '<Project />\n')
    chmodSync(join(root, '.props-private'), 0o000)
    try {
      const bounded = profileOf(root, true)
      assert.deepEqual(bounded.diagnostics.readFailures, [
        { path: '.props-private/Directory.Build.props', code: 'EACCES' },
      ])
      assert.deepEqual(bounded.modules.find((m) => m.id === 'App:App')?.deps, [])
      assert.ok((bounded.diagnostics.unanalysedDeps ?? []).some((d) => d.path === 'App'))
    } finally {
      chmodSync(join(root, '.props-private'), 0o700)
    }
  })
})
