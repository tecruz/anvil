/**
 * The Go detector.
 *
 * Split out of `ecosystems.ts` along its section seam. Go workspace `require` edges and the
 * module's conventional commands are the whole of it.
 */

import { join, posix } from 'node:path'
import {
  addCommand,
  addModule,
  addStack,
  addTool,
  type Detector,
  type DetectorContext,
  filesUnder,
  hasFile,
  markDepsAnalysed,
  setMonorepo,
} from '../detector.ts'
import { evidence, findLine } from '../manifest.ts'
import { readText } from '../walk.ts'

// Local copy of the tiny contextual reader while the other detectors still define their own.
function read(ctx: DetectorContext, rel: string): string | null {
  return (ctx.readText ?? readText)(join(ctx.root, ctx.resolve(rel))).text
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

/**
 * Workspace-internal `require` edges from one `go.mod`.
 *
 * Only module paths already present in this workspace count, and the current module is never
 * its own dependency. A `require` inside a commented line is ignored, so a commented-out
 * edge cannot silently appear in the module graph.
 */
function goWorkspaceRequires(mod: string, members: ReadonlySet<string>, self: string): string[] {
  const out = new Set<string>()
  let block = false
  for (const raw of mod.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim()
    if (line === '') continue
    if (/^require\s*\(/.test(line)) {
      block = true
      continue
    }
    if (block && line === ')') {
      block = false
      continue
    }
    const name = /^require\s+(\S+)/.exec(line)?.[1] ?? (block ? /^(\S+)\s+v\S+/.exec(line)?.[1] : undefined)
    if (name === undefined || name === self || !members.has(name)) continue
    out.add(name)
  }
  return [...out].sort()
}

/**
 * Directories named by `use` in a `go.work`.
 *
 * Only these are workspace members. Scanning every `go.mod` in the tree would add an
 * unrelated checkout or an example module to the graph, and would let a `require` create a
 * dependency edge to one. Both spellings are read: `use ./one` and a parenthesised block.
 */
function goWorkMembers(text: string): string[] {
  const out: string[] = []
  let block = false
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim()
    if (line === '') continue
    if (/^use\s*\(/.test(line)) {
      block = true
      continue
    }
    if (block && line === ')') {
      block = false
      continue
    }
    const value = /^use\s+(\S+)/.exec(line)?.[1] ?? (block ? line.split(/\s+/)[0] : undefined)
    if (value === undefined) continue
    const path = posix.normalize(value.replace(/\\/g, '/')).replace(/\/+$/, '')
    out.push(path === '.' || path === '' ? '.' : path)
  }
  return [...new Set(out)]
}

export const goDetector: Detector = {
  id: 'go',
  title: 'Go',
  priority: 50,
  matches: (ctx) => hasFile(ctx, 'go.mod') || hasFile(ctx, 'go.work'),
  detect(ctx, draft) {
    const mod = read(ctx, 'go.mod')
    if (mod !== null) {
      addStack(draft, {
        id: 'go',
        // The `go` directive is a language version, not a toolchain version; take the
        // minor as the closest verifiable thing.
        version: /^\s*go\s+1\.(\d+)/m.exec(mod)?.[1] !== undefined ? `1.${/^\s*go\s+1\.(\d+)/m.exec(mod)?.[1]}` : null,
        evidence: [evidence('go.mod', findLine(mod, /^module\s+/))],
      })
    }
    if (hasFile(ctx, 'go.work')) {
      setMonorepo(draft, { tool: 'go-work', evidence: 'go.work', members: [] })
      const work = read(ctx, 'go.work')
      const modules: Array<{ id: string; path: string; mod: string | null }> = []
      for (const path of work === null ? [] : goWorkMembers(work)) {
        const manifest = path === '.' ? 'go.mod' : `${path}/go.mod`
        // A declared member with no manifest is not a module. A manifest that exists but cannot
        // be read is different: keep it as a module with unknown deps, never mark it analysed.
        if (!ctx.files.has(ctx.resolve(manifest))) continue
        const inner = read(ctx, manifest)
        const name = inner === null ? path : (/^module\s+(\S+)/m.exec(inner)?.[1] ?? path)
        addModule(draft, { id: name, path, kind: 'package', deps: [] })
        modules.push({ id: name, path, mod: inner })
      }
      // A `require` of another declared member is an internal edge. External requirements are
      // deliberately not inferred as graph nodes: they are not modules here.
      const ids = new Set(modules.map((m) => m.id))
      for (const module of modules) {
        if (module.mod === null) continue
        const deps = goWorkspaceRequires(module.mod, ids, module.id)
        const existing = draft.modules.find((m) => m.id === module.id)
        if (existing !== undefined) existing.deps = deps
        markDepsAnalysed(draft, module.id)
      }
      if (draft.monorepo !== null) draft.monorepo.members = [...ids]
    }

    // A fast subset exists only if the project says so: `go test -short`, or a
    // `TestShort` guard. Both are searched for rather than assumed.
    const hasShort = filesUnder(ctx, '').some((f) => {
      if (!f.endsWith('_test.go')) return false
      const t = read(ctx, f)
      return t !== null && /testing\.Short\(\)/.test(t)
    })
    addCommand(draft, 'test', {
      cmd: 'go test ./...',
      source: 'detected',
      evidence: 'go.mod',
    })
    if (hasShort) {
      addCommand(draft, 'testFast', {
        cmd: 'go test -short ./...',
        source: 'detected',
        evidence: 'testing.Short() guard found',
      })
    }
    if (hasFile(ctx, '.golangci.yml') || hasFile(ctx, '.golangci.yaml')) {
      addTool(draft, 'lint', 'golangci-lint')
      addCommand(draft, 'lint', {
        cmd: 'golangci-lint run',
        source: 'detected',
        evidence: '.golangci.yml',
      })
    }
    if (hasFile(ctx, 'Makefile')) {
      // No `make build` here any more. It was emitted for any repository with a Makefile,
      // so a project whose Makefile defines only `deploy` was told to build with a target
      // that does not exist -- labelled `detected`, with evidence `Makefile` and no claim
      // that `build` was in it. The language-agnostic pass reads the real targets instead
      // (`detectMakefileCommands`), so this is emitted when a `build` target is actually
      // defined, with the line it is defined on.
    }
  },
}
