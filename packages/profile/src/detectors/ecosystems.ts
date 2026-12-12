import { posix } from 'node:path'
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
  read,
  setMonorepo,
} from '../detector.ts'
import { evidence, findLine } from '../manifest.ts'
import type { CommandEntry } from '../types.ts'
import { dotnetDetector } from './dotnet.ts'
import { jvmDetector } from './jvm.ts'
import { linesWithin, stripHashComment } from './manifest-text.ts'
import { nodeDetector } from './node.ts'
import { pythonDetector } from './python.ts'

/** Only use ./gradlew when the wrapper is actually committed. */
function _gradlew(ctx: DetectorContext): { cmd: string; wrapper: boolean } {
  const wrapper = hasFile(ctx, 'gradlew') || hasFile(ctx, 'gradlew.bat')
  return { cmd: wrapper ? './gradlew' : 'gradle', wrapper }
}

/**
 * A Gradle task the project defines that runs a changed-files subset of the tests.
 *
 * The two ways a build spells this are a task whose name says so (`testChanged`,
 * `changedTests`, `testAffected`) and a `Test` task filtered on `*Changed*`. Both are read
 * out of the build files, so the command names a task that exists rather than one invented
 * from a convention -- which is the whole point: a command naming a task the build does not
 * define selects nothing and fails.
 */
function _gradleChangedTestTask(
  ctx: DetectorContext,
  gradleFiles: readonly string[],
): { name: string; file: string; line: number | null } | null {
  // `(register|create|task)("name"...)` and `task name(...)`, plus `name = tasks.register`.
  const declared = /(?:tasks\s*\.\s*(?:register|create)|(?:register|create|task)\s*\(\s*|task\s+)["']?([A-Za-z][\w]*)/g
  // A filter on `*Changed*`/`*Affected*` only means "changed files" in a `Test` task.
  const filtersChanged =
    /includeTestsMatching\s*\(\s*["'][^"']*(?:Changed|Affected)[^"']*["']|includeTestsMatching\s*\(\s*.*changedTests|--tests\s+["'][^"']*Changed/i

  for (const file of gradleFiles) {
    const text = read(ctx, file)
    if (text === null) continue
    for (const m of text.matchAll(declared)) {
      const name = m[1] as string
      if (!/(changed|affected)/i.test(name)) continue
      return { name, file, line: findLine(text, new RegExp(`\\b${name}\\b`)) }
    }
    if (filtersChanged.test(text)) {
      const line = findLine(text, /includeTestsMatching|--tests/)
      return { name: 'test', file, line }
    }
  }
  return null
}

/**
 * The first Gradle build file that applies a plugin.
 *
 * Tooling is configured in the module that uses it (`app/build.gradle.kts`) and usually has
 * no config file of its own, so probing only root-level `spotless.gradle` / `config/checkstyle`
 * reported "no linter configured" for a repository whose module applies detekt and whose
 * AGENTS.md documents `./gradlew detekt`. The plugin id (or version-catalog alias) is matched
 * rather than any mention, and `apply false` declarations are skipped: `ktlint(...)` inside a
 * Spotless block configures formatting, it does not create the ktlint plugin's `ktlintCheck`
 * task.
 */
function _gradlePluginFile(ctx: DetectorContext, buildFiles: readonly string[], plugin: RegExp): string | null {
  for (const file of buildFiles) {
    const text = read(ctx, file)
    if (text === null) continue
    for (const line of text.split('\n')) {
      if (/apply\s+false/.test(line)) continue
      if (plugin.test(line)) return file
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Android and Kotlin Multiplatform
// ---------------------------------------------------------------------------

/** Every Gradle build file: the modules and the settings that enumerate them. */
function gradleBuildFiles(ctx: DetectorContext): string[] {
  return filesUnder(ctx, '').filter((f) => /(^|\/)(?:build|settings)\.gradle(?:\.kts)?$/.test(f))
}

/**
 * The plugin that makes a Gradle build an *Android* build.
 *
 * This exists because `android.yaml` used to match on the `gradle` dependency and a bare
 * `**\/build.gradle.kts`, which is every Gradle project ever written. Spring Petclinic -- a
 * Gradle Java build -- was matched as Android and offered Compose performance guidance, and a
 * Kotlin Multiplatform module with no Android target was matched the same way. The evidence
 * for Android is the Android Gradle Plugin id, not the build system.
 */
const ANDROID_PLUGIN =
  /com\.android\.(?:application|library|test|dynamic-feature|asset-pack)|com\.android\.tools\.build:gradle/

/** One manifest or plugin line is Android evidence; the first found is the citation. */
function androidEvidence(ctx: DetectorContext): string | null {
  const manifest = filesUnder(ctx, '').find((f) => f === 'AndroidManifest.xml' || f.endsWith('/AndroidManifest.xml'))
  if (manifest !== undefined) return manifest

  for (const file of gradleBuildFiles(ctx)) {
    const text = read(ctx, file)
    if (text === null) continue
    const plugin = findLine(text, ANDROID_PLUGIN)
    if (plugin !== null) return evidence(file, plugin)
    // An `android { }` block with no plugin line in this file: the plugin is applied by a
    // convention plugin or a parent, and the block is still a statement about Android.
    const block = findLine(text, /\bandroid\s*\{/)
    if (block !== null) return evidence(file, block)
  }

  const props = read(ctx, 'gradle.properties')
  if (props !== null) {
    const line = findLine(props, /^\s*android\./)
    if (line !== null) return evidence('gradle.properties', line)
  }
  return null
}

export const androidDetector: Detector = {
  id: 'android',
  title: 'Android',
  // After `jvm`, so a shared Gradle build claims names first; the stack is additive either way.
  priority: 65,
  matches: (ctx) => androidEvidence(ctx) !== null,
  detect(ctx, draft) {
    const evidencePath = androidEvidence(ctx)
    if (evidencePath === null) return
    addStack(draft, { id: 'android', version: null, evidence: [evidencePath] })
  },
}

/**
 * Kotlin Multiplatform, detected separately so it is not mistaken for Android.
 *
 * A KMP module shares the Gradle build system and the `kotlin` language with an Android one,
 * but it targets iOS, JVM and native too. The two are frequently *and* legitimately both
 * (a KMP module with an `androidTarget`), which is why this is its own stack rather than a
 * correction to `android`: a repository can be both, and the plan should say so.
 */
const KMP_PLUGIN =
  /kotlin\s*\(\s*["']multiplatform["']\s*\)|kotlin-multiplatform|kotlin\.multiplatform|ios(?:Arm64|X64|SimulatorArm64)\s*\(/

export const kotlinMultiplatformDetector: Detector = {
  id: 'kotlin-multiplatform',
  title: 'Kotlin Multiplatform',
  priority: 66,
  matches: (ctx) => gradleBuildFiles(ctx).length > 0,
  detect(ctx, draft) {
    for (const file of gradleBuildFiles(ctx)) {
      const text = read(ctx, file)
      if (text === null) continue
      const line = findLine(text, KMP_PLUGIN)
      if (line !== null) {
        addStack(draft, { id: 'kotlin-multiplatform', version: null, evidence: [evidence(file, line)] })
        return
      }
    }
  },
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

const _GRADLE_SAFE = [
  /^plugins\s*\{[^}]*\}$/,
  /^rootProject\.name\s*=\s*["'][^"'$]+["']$/,
  /^include\(["'][\w:.-]+["'](?:,\s*["'][\w:.-]+["'])*\)$/,
  /^project\(["'][\w:.-]+["']\)\.projectDir\s*=\s*file\(["'][^"'\\$]+["']\)$/,
  /^dependencies\s*\{\s*(?:implementation|api|testImplementation|runtimeOnly)\s*\(\s*project\(["'][\w:.-]+["']\)\s*\)\s*\}$/,
  /^dependencies\s*\{$/,
  /^\}$/,
  /^\s+implementation\(project\(["'][\w:.-]+["']\)\)$/,
  /^\s+\}$/,
  /^(?:implementation|api|testImplementation|runtimeOnly)\s*\(\s*project\(["'][\w:.-]+["']\)\s*\)$/,
  /^(?:implementation|api|testImplementation|runtimeOnly)\s+project\(["'][\w:.-]+["']\)$/,
]

const CARGO_SAFE = [
  /^\[(?:workspace|package|dependencies|dev-dependencies|build-dependencies|workspace\.dependencies|features)\]$/,
  /^(?:name|version|edition|resolver)\s*=\s*["'][^"']+["']$/,
  /^(?:members|version)\s*=\s*\[\s*(?:["'][^"']+["']\s*,?\s*)*\]$/,
  /^(?!workspace\s*=)[\w-]+\s*=\s*["'][^"']+["']$/,
  /^[\w-]+\s*=\s*\{\s*path\s*=\s*["'][^"'\\$]+["']\s*\}$/,
  /^[\w-]+\s*=\s*\{\s*workspace\s*=\s*true\s*\}$/,
  /^[\w-]+\s*=\s*\[\]$/,
]

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

/**
 * Internal edges declared as Cargo path dependencies.
 *
 * Only a literal `path = "..."` inside a dependency table counts: it names a directory in
 * this workspace, so the edge is declared rather than inferred. Registry dependencies are
 * not workspace nodes and are deliberately ignored. The name of the crate is not trusted as
 * an edge; the resolved directory is.
 */
type CargoDependencyEntry = { name: string; path: string | null; workspace: boolean; unsupported: boolean }

// A source that needs registry/git resolution cannot be decided from the manifest alone. When one
// appears in a dependency section the whole module's graph is unknown, never "analysed, no edges".
const CARGO_UNRESOLVED_KEY =
  /(?:\b|\.)(?:git|registry|registry-name|branch|tag|rev|features|default-features|optional)\b["']?\s*=/i

/** Read dependency entries from a Cargo manifest, including `[dependencies.name]` tables. */
function cargoDependencyEntries(manifest: string, workspaceSection: boolean): CargoDependencyEntry[] {
  const out: CargoDependencyEntry[] = []
  let inSection = false
  let sectionCrate: string | null = null
  let entry = ''
  const flush = (): void => {
    if (!inSection) return
    const key = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=/.exec(entry)
    const name = sectionCrate ?? key?.[1] ?? key?.[2] ?? key?.[3] ?? null
    if (name === null) return
    const path = /path\s*=\s*["']([^"']+)["']/.exec(entry)?.[1] ?? null
    const workspace = /\bworkspace\s*=\s*true\b/.test(entry)
    const unsupported = CARGO_UNRESOLVED_KEY.test(entry)
    // More than one literal assignment in a single entry hides edges: fail closed rather than
    // reading only the first path and claiming the rest do not exist.
    const declarations = [...entry.matchAll(/^\s*[A-Za-z0-9_-]+\s*=/gm)].length
    const ambiguous = declarations > 1 && sectionCrate === null
    if (path !== null || workspace || unsupported || ambiguous)
      out.push({ name, path, workspace, unsupported: unsupported || ambiguous })
  }
  for (const raw of manifest.split('\n')) {
    const line = stripHashComment(raw).trim()
    if (line.startsWith('[')) {
      flush()
      entry = ''
      const table = /^\[(.+)\]$/.exec(line)?.[1] ?? ''
      const prefixes = workspaceSection
        ? ['workspace.dependencies']
        : ['dependencies', 'dev-dependencies', 'build-dependencies']
      let rest: string | null = null
      for (const prefix of prefixes) {
        if (table === prefix) rest = ''
        else if (table.startsWith(`${prefix}.`)) rest = table.slice(prefix.length + 1)
        // Target-scoped tables such as [target.'cfg(unix)'.dependencies] also declare deps.
        else if (table.endsWith(`.${prefix}`)) rest = ''
        else {
          const scoped = table.indexOf(`.${prefix}.`)
          if (scoped >= 0) rest = table.slice(scoped + prefix.length + 2)
        }
        if (rest !== null) break
      }
      inSection = rest !== null
      sectionCrate = rest === '' || rest === null ? null : (rest.split('.')[0] ?? null)
      continue
    }
    if (!inSection || line === '') continue
    if (/^\s*(?:"[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=/.test(line)) {
      flush()
      entry = line
    } else entry += `${entry === '' ? '' : '\n'}${line}`
  }
  flush()
  return out
}

function cargoPathDependencies(
  manifest: string,
  cratePath: string,
  paths: ReadonlySet<string>,
  workspacePaths: ReadonlyMap<string, CargoDependencyEntry> = new Map(),
  workspaceRoot = '.',
): { paths: string[]; unsupported: boolean } {
  const out = new Set<string>()
  let unsupported = false
  const add = (path: string, base: string): void => {
    const normalized = posix.normalize(posix.join(base, path)).replace(/\/+$/, '')
    // A path that does not resolve to a crate we can see cannot be proved safe: leave coverage
    // unknown rather than silently dropping the edge (e.g. a member skipped by the walk).
    if (normalized !== '' && paths.has(normalized)) out.add(normalized)
    else unsupported = true
  }
  for (const entry of cargoDependencyEntries(manifest, false)) {
    if (entry.unsupported) {
      unsupported = true
      continue
    }
    if (entry.path !== null) add(entry.path, cratePath)
    else if (entry.workspace) {
      const shared = workspacePaths.get(entry.name)
      // A [workspace.dependencies] path is relative to the workspace root, not the member, and
      // an unsupported inherited key makes this member unknown rather than analysed.
      if (shared !== undefined && !shared.unsupported && shared.path !== null) add(shared.path, workspaceRoot)
      else unsupported = true
    }
  }
  for (const entry of cargoDependencyEntries(manifest, true)) if (entry.unsupported) unsupported = true
  return { paths: [...out].sort(), unsupported }
}

export const rustDetector: Detector = {
  id: 'rust',
  title: 'Rust',
  priority: 50,
  matches: (ctx) => hasFile(ctx, 'Cargo.toml'),
  detect(ctx, draft) {
    const cargo = read(ctx, 'Cargo.toml')
    addStack(draft, {
      id: 'rust',
      version: null,
      evidence: [evidence('Cargo.toml', cargo === null ? null : findLine(cargo, /^\[package\]/))],
    })

    // The workspace manifest may live in a subdirectory. Find the one that declares [workspace]
    // so inherited paths resolve against it rather than against the repository root.
    const workspaceManifest = [...ctx.files].find((file) => {
      if (file !== 'Cargo.toml' && !file.endsWith('/Cargo.toml')) return false
      const text = read(ctx, file)
      return text !== null && /^\s*(?:\[\s*["']?workspace["']?\s*\]|["']?workspace["']?\s*[.=])/m.test(text)
    })
    const oddWorkspaceHeader = [...ctx.files].some((file) => {
      if (file !== 'Cargo.toml' && !file.endsWith('/Cargo.toml')) return false
      const text = read(ctx, file)
      return text !== null && /\[\s*["']workspace["']\s*\]/.test(text)
    })
    if (oddWorkspaceHeader) {
      for (const file of ctx.files) {
        if (file !== 'Cargo.toml' && !file.endsWith('/Cargo.toml')) continue
        const text = read(ctx, file)
        if (text === null || !/\[\s*["']workspace["']\s*\]/.test(text)) continue
        const path = file === 'Cargo.toml' ? '.' : file.slice(0, -'/Cargo.toml'.length)
        draft.depsUnknownReasons.set(path, 'unsupported Cargo manifest syntax; dependencies left unknown')
      }
    }
    if (workspaceManifest !== undefined) {
      const workspaceRoot = workspaceManifest === 'Cargo.toml' ? '.' : workspaceManifest.slice(0, -'/Cargo.toml'.length)
      const workspaceText = read(ctx, workspaceManifest)
      setMonorepo(draft, {
        tool: 'cargo-workspace',
        evidence: evidence(
          workspaceManifest,
          workspaceText === null ? null : findLine(workspaceText, /^\[workspace\]/),
        ),
        members: [],
      })
      const crates: Array<{ id: string; path: string; manifest: string | null }> = []
      for (const f of ctx.files) {
        // A root manifest with [package] is itself a crate and can be a path dependency target.
        if (f !== 'Cargo.toml' && !f.endsWith('/Cargo.toml')) continue
        const path = f === 'Cargo.toml' ? '.' : f.slice(0, -'/Cargo.toml'.length)
        const inner = read(ctx, f)
        if (f === 'Cargo.toml' && inner !== null && !/^\s*\[\s*["']?package["']?\s*\]/m.test(inner)) continue
        const name = inner === null ? path : (/^\s*name\s*=\s*["']([^"']+)["']/m.exec(inner)?.[1] ?? path)
        addModule(draft, { id: name, path, kind: 'crate', deps: [] })
        crates.push({ id: name, path, manifest: inner })
      }
      // A path dependency on another crate in this workspace is a declared internal edge.
      // A manifest that cannot be read stays unknown rather than becoming an empty list.
      const paths = new Set(crates.map((crate) => crate.path))
      const idByPath = new Map(crates.map((crate) => [crate.path, crate.id]))
      // A member inherits from the nearest enclosing [workspace.dependencies], not from an
      // unrelated workspace elsewhere in the repository. Preserve each entry's unsupported flag
      // so an inherited `features`/`git` source makes the member unknown too.
      const workspaces = [...ctx.files]
        .filter((file) => file === 'Cargo.toml' || file.endsWith('/Cargo.toml'))
        .map((file) => ({
          file,
          root: file === 'Cargo.toml' ? '.' : file.slice(0, -'/Cargo.toml'.length),
          text: read(ctx, file),
        }))
        .filter(
          (workspace) =>
            workspace.text !== null &&
            /^\s*(?:\[\s*["']?workspace["']?\s*\]|["']?workspace["']?\s*\.)/m.test(workspace.text),
        )
        .map((workspace) => {
          const shared = new Map<string, CargoDependencyEntry>()
          for (const entry of cargoDependencyEntries(workspace.text as string, true)) shared.set(entry.name, entry)
          return { ...workspace, shared }
        })
      // A literal member the walk never saw may still hold an unsupported table. Fail closed
      // instead of treating its absence as an analysed, dependency-free crate.
      const declaredMembers =
        /^\s*(?:workspace\s*\.\s*)?members\s*=\s*\[([\s\S]*?)\]/m
          .exec(workspaceText ?? '')
          ?.slice(1)
          .flatMap((body) => [...body.matchAll(/["']([^"']+)["']/g)].map((m) => m[1] ?? '')) ?? []
      const hiddenMember = declaredMembers.some((declared) => {
        const memberDir = declared.replace(/^\.\//, '').replace(/\/+$/, '')
        const dir = workspaceRoot === '.' ? memberDir : `${workspaceRoot}/${memberDir}`
        // A glob that matches no file visible to the walk may be hiding a skipped manifest.
        const pattern = /[*?]/.test(memberDir) ? dir : null
        if (pattern !== null) {
          const base = pattern.slice(0, Math.max(0, pattern.search(/[*?]/))).replace(/\/+$/, '')
          return ![...ctx.files].some((file) => file === base || file.startsWith(`${base}/`))
        }
        return ![...ctx.files].some((file) => file === `${dir}/Cargo.toml` || file.startsWith(`${dir}/`))
      })
      const cargoSafe =
        !oddWorkspaceHeader &&
        !hiddenMember &&
        [...ctx.files]
          .filter((file) => file === 'Cargo.toml' || file.endsWith('/Cargo.toml'))
          .every((file) => {
            const text = read(ctx, file)
            return text !== null && linesWithin(text, CARGO_SAFE)
          })
      if (!cargoSafe) {
        for (const crate of crates) {
          draft.depsUnknownReasons.set(crate.id, 'unsupported Cargo manifest syntax; dependencies left unknown')
          const module = draft.modules.find((candidate) => candidate.id === crate.id)
          if (module !== undefined) module.deps = []
        }
      }
      for (const crate of cargoSafe ? crates : []) {
        if (crate.manifest === null) continue
        const enclosing = workspaces
          .filter((w) => w.root === '.' || crate.path === w.root || crate.path.startsWith(`${w.root}/`))
          .sort((a, b) => b.root.length - a.root.length)[0]
        const inheritedUnsupported = enclosing === undefined
        const resolved = cargoPathDependencies(
          crate.manifest,
          crate.path,
          paths,
          enclosing?.shared ?? new Map(),
          enclosing?.root ?? workspaceRoot,
        )
        if (resolved.unsupported || inheritedUnsupported) {
          draft.depsUnknownReasons.set(crate.id, 'unsupported Cargo dependency syntax; dependencies left unknown')
          continue
        }
        const deps = [...new Set(resolved.paths.map((path) => idByPath.get(path) ?? path))].filter(
          (id) => id !== crate.id,
        )
        const existing = draft.modules.find((module) => module.id === crate.id)
        if (existing !== undefined) existing.deps = deps.sort()
        markDepsAnalysed(draft, crate.id)
      }
      if (draft.monorepo !== null) draft.monorepo.members = crates.map((crate) => crate.id)
    }

    const commands: Array<['build' | 'test' | 'testFast' | 'lint' | 'format', CommandEntry]> = [
      ['build', { cmd: 'cargo build', source: 'inferred' }],
      ['test', { cmd: 'cargo test', source: 'inferred' }],
      ['format', { cmd: 'cargo fmt --check', source: 'inferred' }],
    ]
    for (const [kind, entry] of commands) addCommand(draft, kind, entry)

    if (hasFile(ctx, 'clippy.toml') || (cargo !== null && /clippy/.test(cargo))) {
      addCommand(draft, 'lint', {
        cmd: 'cargo clippy --all-targets -- -D warnings',
        source: 'inferred',
      })
    }
    // `cargo nextest run` is the fast path; its presence is a real, checkable signal.
    if (cargo !== null && /nextest/.test(cargo)) {
      addCommand(draft, 'testFast', {
        cmd: 'cargo nextest run',
        source: 'detected',
        evidence: 'Cargo.toml',
      })
    } else if (hasFile(ctx, '.config/nextest.toml')) {
      addCommand(draft, 'testFast', {
        cmd: 'cargo nextest run',
        source: 'detected',
        evidence: '.config/nextest.toml',
      })
    }
    if (hasFile(ctx, 'rust-toolchain.toml') || hasFile(ctx, 'rust-toolchain')) {
      addStack(draft, {
        id: 'rust-toolchain',
        version: null,
        evidence: ['rust-toolchain.toml'],
      })
    }
  },
}

export const ecosystemDetectors: readonly Detector[] = [
  jvmDetector,
  androidDetector,
  kotlinMultiplatformDetector,
  nodeDetector,
  pythonDetector,
  goDetector,
  rustDetector,
  dotnetDetector,
]
