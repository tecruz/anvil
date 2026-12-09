/**
 * A workspace package's manifest must declare the `@anvil/*` packages its source or tests import.
 *
 * npm hoists every workspace package into the root `node_modules`, so an undeclared import
 * still resolves locally and the manifest can stay silently incomplete for years. Anything
 * that reads the manifests instead of the source then sees no edge where the code has one:
 * the changed-files selector's reverse graph did exactly that, so a change to `@anvil/core`
 * never selected the playbooks or CLI suites.
 *
 * Tests are scanned as well as source: the selector treats a test-only import as a
 * dependency edge too, because that suite exercises the imported package. A manifest that
 * omits it is as incomplete as one that omits a source import.
 *
 * `packages/cli` is exempt, and deliberately so: it is the published package, and the
 * `@anvil/*` packages are private, so declaring them would put unresolvable dependencies in
 * the published manifest. The selector reads imports from source precisely so that
 * exemption stays safe. This test guards every other package, where a declaration is free.
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)))

/** Directory names allowed to import private workspace packages without declaring them. */
const EXEMPT = new Set(['cli'])

interface Member {
  dirName: string
  name: string
  declared: Set<string>
}

function members(): Member[] {
  const dir = join(ROOT, 'packages')
  const out: Member[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(dir, entry.name, 'package.json')
    let manifest: {
      name: string
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      continue
    }
    out.push({
      dirName: entry.name,
      name: manifest.name,
      declared: new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]),
    })
  }
  return out
}

/** Every `@anvil/*` module specifier in a file, with its 1-based line. */
function workspaceImports(file: string): { specifier: string; line: number }[] {
  const source = readFileSync(file, 'utf8')
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const out: { specifier: string; line: number }[] = []
  const record = (node: ts.Node, text: string): void => {
    if (!text.startsWith('@anvil/')) return
    out.push({ specifier: text, line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1 })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier
      if (specifier !== undefined && ts.isStringLiteral(specifier)) record(specifier, specifier.text)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      // `import('...')` has no declarative form.
      for (const argument of node.arguments) {
        if (ts.isStringLiteralLike(argument)) record(argument, argument.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return out
}

test('every workspace package declares the @anvil/* packages its source and tests import', () => {
  const all = members()
  const names = all.map((member) => member.name)
  const violations: string[] = []
  for (const member of all) {
    if (EXEMPT.has(member.dirName)) continue
    for (const sub of ['src', 'test']) {
      const dir = join(ROOT, 'packages', member.dirName, sub)
      let entries: string[]
      try {
        entries = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.endsWith('.ts')) continue
        const file = join(dir, entry)
        for (const { specifier, line } of workspaceImports(file)) {
          // The longest match wins so a future `@anvil/core` and `@anvil/core-extra` cannot
          // be confused for one another.
          const target = names
            .filter((name) => specifier === name || specifier.startsWith(`${name}/`))
            .sort((a, b) => b.length - a.length)[0]
          if (target === undefined || target === member.name) continue
          if (!member.declared.has(target)) {
            violations.push(
              `${relative(ROOT, file).replace(/\\/g, '/')}:${line} imports ${specifier}, but packages/${member.dirName}/package.json does not declare ${target}`,
            )
          }
        }
      }
    }
  }
  assert.deepEqual(violations, [], `undeclared workspace imports:\n${violations.join('\n')}`)
})
