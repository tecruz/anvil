/**
 * Further ecosystem detectors: Ruby, PHP, Elixir, frontend frameworks, browser test
 * runners, Swift and Terraform.
 *
 * Chosen for the "any company, any project" premise rather than for any ranking of
 * importance. Each follows the same rules as the first six: never execute, label
 * commands honestly, and only report a command when something in the repo defines it.
 *
 * Detectors that would need to parse a real manifest to do their job are deliberately
 * shallow here. A half-parsed Gemfile that yields a wrong build command is worse than no
 * detection, so these report the stack and the tooling, and mark commands `inferred`
 * unless a task-runner definition proves otherwise.
 */

import { join } from 'node:path'
import {
  addCommand,
  addRisk,
  addStack,
  addTool,
  type Detector,
  type DetectorContext,
  filesUnder,
  hasFile,
  hookFramework,
} from '../detector.ts'
import { asString, evidence, findLine, looseVersion } from '../manifest.ts'
import { applicationDirs, applicationManifests, firstNamedFileInDirs, manifestDir } from '../packageManifests.ts'
import { readText } from '../walk.ts'
import { aiDetector } from './ai.ts'
import { cppDetector } from './cpp.ts'
import { mobileDetectors } from './mobile.ts'
import { shellDetectors } from './shell.ts'

function read(ctx: DetectorContext, rel: string): string | null {
  return (ctx.readText ?? readText)(join(ctx.root, ctx.resolve(rel))).text
}

/**
 * Find a Rake task definition.
 *
 * Handles the four idioms that actually appear:
 *
 *   - `task :test => ...`                     the plain declaration
 *   - `Rake::TestTask.new(:test)`             rake's own test task
 *   - `Minitest::TestTask.create`             minitest 6+; with no argument it creates
 *     the default `test` task, which is why a bare `.create` has to count
 *   - `RSpec::Core::RakeTask.new(:spec)`      how most Rails projects declare `spec`
 *
 * Only the first and last were handled before, which meant a minitest project with a
 * Rakefile reported no test command at all -- and the audit's `TEST` rule then failed as a
 * blocker on a repository whose tests run perfectly well with `rake test`.
 */
function rakeTask(text: string, task: string): number | null {
  const forms: RegExp[] = [
    new RegExp(`^\\s*task\\s+:${task}\\b`, 'm'),
    new RegExp(`RakeTask\\.new\\(:['"]?${task}\\b`),
    new RegExp(`Minitest::TestTask\\.create\\(\\s*:['"]${task}\\b`),
  ]
  // A bare `Minitest::TestTask.create` defines the default `test` task, so it counts for
  // `test` and for nothing else.
  if (task === 'test') forms.push(/Minitest::TestTask\.create\b/)
  for (const re of forms) {
    const line = findLine(text, re)
    if (line !== null) return line
  }
  return null
}

// ---------------------------------------------------------------------------
// Ruby
// ---------------------------------------------------------------------------

export const rubyDetector: Detector = {
  id: 'ruby',
  title: 'Ruby',
  priority: 50,
  matches: (ctx) => hasFile(ctx, 'Gemfile') || hasFile(ctx, '*.gemspec') || hasFile(ctx, 'Rakefile'),
  detect(ctx, draft) {
    const gemspecs = filesUnder(ctx, '').filter((f) => f.endsWith('.gemspec'))
    if (hasFile(ctx, 'Gemfile') || gemspecs.length > 0) {
      addStack(draft, {
        id: 'ruby',
        version: null,
        evidence: [hasFile(ctx, 'Gemfile') ? 'Gemfile' : (gemspecs[0] as string)],
      })
    }

    const rake = hasFile(ctx, 'Rakefile') ? read(ctx, 'Rakefile') : null
    if (rake !== null) {
      // A Rake task definition is real evidence; anything else is a guess.
      //
      // Which command to offer depends on which task exists. Offering `rspec` for a project
      // that declares a `test` task and uses minitest is the confident-and-wrong output
      // this tool exists to avoid: the command is real-looking, carries file:line evidence,
      // and fails when an agent runs it. `rake test` is what the Rakefile actually provides,
      // and it is correct whichever framework is underneath.
      const hasSpec = rakeTask(rake, 'spec') !== null
      const hasTest = rakeTask(rake, 'test') !== null
      if (hasTest && !hasSpec) {
        addCommand(draft, 'test', {
          cmd: 'bundle exec rake test',
          source: 'detected',
          evidence: 'Rakefile',
        })
      } else if (hasSpec || hasTest) {
        addCommand(draft, 'test', {
          cmd: 'bundle exec rspec',
          source: 'detected',
          evidence: 'Rakefile',
        })
      }
      if (rakeTask(rake, 'rubocop') !== null) {
        addTool(draft, 'lint', 'rubocop')
        addCommand(draft, 'lint', {
          cmd: 'bundle exec rubocop',
          source: 'detected',
          evidence: 'Rakefile',
        })
      }
      if (rakeTask(rake, 'standard') !== null) {
        addTool(draft, 'formatter', 'standardrb')
      }
    }
    if (hasFile(ctx, '.rubocop.yml')) addTool(draft, 'lint', 'rubocop')
    if (hasFile(ctx, '.rspec')) addTool(draft, 'test', 'rspec')
    // `RuboCop::RakeTask.new` is the canonical declaration and takes no argument, so it
    // does not show up as a named task.
    if (rake !== null && /RuboCop::RakeTask\.new/.test(rake)) {
      addTool(draft, 'lint', 'rubocop')
      addCommand(draft, 'lint', {
        cmd: 'bundle exec rubocop',
        source: 'detected',
        evidence: 'Rakefile',
      })
    }

    // Leading whitespace is allowed because a `gem` line is commonly indented inside a
    // `group` block, which is where the development tooling lives.
    const frameworks: Array<[string, RegExp]> = [
      ['rails', /^\s*gem ['"]rails['"]/m],
      ['sinatra', /^\s*gem ['"]sinatra['"]/m],
      // `rspec-rails` is the Rails integration, and is what most Rails projects declare.
      ['rspec', /^\s*gem ['"]rspec(-rails)?['"]/m],
      // Tooling is a stack too, matching how the Node detector reports eslint/jest, so
      // `anvil plan` can match a playbook on "this repo uses rubocop".
      ['rubocop', /^\s*gem ['"]rubocop(-rails)?['"]/m],
    ]
    const gemfile = hasFile(ctx, 'Gemfile') ? read(ctx, 'Gemfile') : null
    if (gemfile !== null) {
      for (const [id, re] of frameworks) {
        if (!re.test(gemfile)) continue
        const m = new RegExp(`gem ['"]${id}['"](?:,\\s*['"]([^'"]+)['"])?`).exec(gemfile)
        addStack(draft, {
          id,
          version: looseVersion(m?.[1] ?? null),
          evidence: [evidence('Gemfile', findLine(gemfile, re))],
        })
      }
    }
  },
}

// ---------------------------------------------------------------------------
// PHP / Laravel
// ---------------------------------------------------------------------------

export const phpDetector: Detector = {
  id: 'php',
  title: 'PHP',
  priority: 50,
  matches: (ctx) => hasFile(ctx, 'composer.json') || hasFile(ctx, 'artisan'),
  detect(ctx, draft) {
    addStack(draft, { id: 'php', version: null, evidence: ['composer.json'] })

    if (hasFile(ctx, 'artisan')) {
      addStack(draft, { id: 'laravel', version: null, evidence: ['artisan'] })
      // artisan defines these subcommands; their existence is checkable.
      addCommand(draft, 'test', {
        cmd: 'php artisan test',
        source: 'detected',
        evidence: 'artisan',
      })
      // `--filter=<Changed>` selects tests whose *name* matches `Changed`, which presumes
      // the project renames the ones it cares about. It is not a changed-files subset, and
      // inventing one here is how a Laravel repository was reported as having a documented
      // fast path it could not run. A real `--filter` in phpunit.xml or the test suite is
      // picked up from the instructions; nothing is guessed.
      if (phpunitChangedFilter(ctx)) {
        addCommand(draft, 'testFast', {
          cmd: 'php artisan test --filter=Changed',
          source: 'inferred',
        })
      }
      if (hasFile(ctx, 'phpunit.xml') || hasFile(ctx, 'phpunit.xml.dist')) {
        addTool(draft, 'test', 'phpunit')
        addCommand(draft, 'test', {
          cmd: 'vendor/bin/phpunit',
          source: 'detected',
          evidence: 'phpunit.xml',
        })
      }
    }

    const composer = read(ctx, 'composer.json')
    if (composer !== null && /"laravel\/framework"/.test(composer)) {
      addStack(draft, {
        id: 'laravel',
        version: null,
        evidence: [evidence('composer.json', findLine(composer, /"laravel\/framework"/))],
      })
    }
    if (hasFile(ctx, 'phpstan.neon') || hasFile(ctx, 'phpstan.neon.dist')) {
      addTool(draft, 'typecheck', 'phpstan')
      addCommand(draft, 'typecheck', {
        cmd: 'vendor/bin/phpstan analyse',
        source: 'detected',
        evidence: 'phpstan.neon',
      })
    }
    if (hasFile(ctx, 'pint.json') || hasFile(ctx, '.php-cs-fixer.php')) addTool(draft, 'formatter', 'pint/php-cs-fixer')

    // Laravel's database layer is where a wrong migration does real damage.
    addRisk(draft, {
      glob: '**/migrations/**',
      level: 'high',
      reason: 'database migration',
      origin: 'heuristic',
    })
  },
}

/**
 * Whether the project shows a changed-files test filter of its own.
 *
 * Looks for a `TestDox`/`phpunit` configuration that filters on a changed marker, or a
 * suite whose name carries it. The literal placeholder form is what makes this worth a
 * helper rather than a constant: a filter on a *name* is not a changed-files subset, and
 * emitting one regardless of what the repository contains is how an unrunnable command got
 * into a Laravel profile.
 */
function phpunitChangedFilter(ctx: DetectorContext): boolean {
  for (const rel of ['phpunit.xml', 'phpunit.xml.dist', 'composer.json', 'artisan']) {
    if (!hasFile(ctx, rel)) continue
    const text = read(ctx, rel)
    if (text === null) continue
    if (/--filter[= ]\S*Changed|ChangedSuite|changedOnly|--only-changed/i.test(text)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Elixir
// ---------------------------------------------------------------------------

export const elixirDetector: Detector = {
  id: 'elixir',
  title: 'Elixir / Phoenix',
  priority: 50,
  matches: (ctx) => hasFile(ctx, 'mix.exs'),
  detect(ctx, draft) {
    const mix = read(ctx, 'mix.exs')
    addStack(draft, {
      id: 'elixir',
      version: looseVersion(mix === null ? null : (/version:\s*"([^"]+)"/.exec(mix)?.[1] ?? null)),
      evidence: [evidence('mix.exs', mix === null ? null : findLine(mix, /app:/))],
    })
    if (mix !== null && /phoenix/.test(mix)) {
      addStack(draft, {
        id: 'phoenix',
        version: null,
        evidence: [evidence('mix.exs', findLine(mix, /phoenix/))],
      })
    }
    if (hasFile(ctx, 'config/config.exs')) {
      addStack(draft, {
        id: 'ecto',
        version: null,
        evidence: ['config/config.exs'],
      })
      addRisk(draft, {
        glob: 'priv/repo/migrations/**',
        level: 'high',
        reason: 'database migration',
        origin: 'heuristic',
      })
    }
    addCommand(draft, 'build', { cmd: 'mix compile', source: 'inferred' })
    addCommand(draft, 'test', { cmd: 'mix test', source: 'inferred' })
  },
}

// ---------------------------------------------------------------------------
// Frontend frameworks
// ---------------------------------------------------------------------------

/**
 * Frontend framework.
 *
 * Matched from the dependencies and the config files the frameworks write, not from "this is a
 * Node repository": a React web app depends on `react` *and* `react-dom`, while React Native
 * depends on `react` and `react-native` and is the `react-native` detector's business. Getting
 * this wrong is how a plan recommends Next.js documentation to an Express service.
 */
const FRONTEND_CONFIGS: ReadonlyArray<{ stack: string; files: readonly string[] }> = [
  { stack: 'nextjs', files: ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs'] },
  { stack: 'angular', files: ['angular.json'] },
  { stack: 'astro', files: ['astro.config.mjs', 'astro.config.js', 'astro.config.ts'] },
  { stack: 'sveltekit', files: ['svelte.config.js', 'svelte.config.ts'] },
  { stack: 'nestjs', files: ['nest-cli.json'] },
]

const FRONTEND_DEPENDENCIES: ReadonlyArray<{ stack: string; deps: readonly string[] }> = [
  { stack: 'nextjs', deps: ['next'] },
  { stack: 'angular', deps: ['@angular/core'] },
  { stack: 'vue', deps: ['vue'] },
  { stack: 'svelte', deps: ['svelte'] },
  { stack: 'astro', deps: ['astro'] },
  { stack: 'nestjs', deps: ['@nestjs/core'] },
]

/** `"dep":` on the line that declares it, for evidence a reader can open. */
function dependencyLine(text: string, dep: string): number | null {
  return findLine(text, new RegExp(`"${dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:`))
}

export const frontendDetector: Detector = {
  id: 'frontend',
  title: 'Frontend framework',
  priority: 45,
  matches(ctx) {
    if (filesUnder(ctx, '').some((f) => f === 'package.json' || f.endsWith('/package.json'))) return true
    const dirs = applicationDirs(ctx)
    if (FRONTEND_CONFIGS.some((c) => firstNamedFileInDirs(ctx, c.files, dirs) !== null)) return true
    return filesUnder(ctx, '').some((f) => f.endsWith('.vue') || f.endsWith('.svelte'))
  },
  detect(ctx, draft) {
    const manifests = applicationManifests(ctx)
    const dirs = [...new Set(manifests.map((manifest) => manifestDir(manifest)))]

    for (const { stack, files } of FRONTEND_CONFIGS) {
      const hit = firstNamedFileInDirs(ctx, files, dirs)
      if (hit !== null) addStack(draft, { id: stack, version: null, evidence: [hit] })
    }
    for (const manifest of manifests) {
      for (const { stack, deps: names } of FRONTEND_DEPENDENCIES) {
        const dep = names.find((n) => n in manifest.deps)
        if (dep === undefined) continue
        addStack(draft, {
          id: stack,
          version: looseVersion(asString(manifest.deps[dep])),
          evidence: [evidence(manifest.path, dependencyLine(manifest.text, dep))],
        })
      }

      // React on the web: `react` together with `react-dom`. React Native has `react` without
      // `react-dom`, so it must not be offered React's web documentation.
      if ('react' in manifest.deps && 'react-dom' in manifest.deps) {
        addStack(draft, {
          id: 'react',
          version: looseVersion(asString(manifest.deps.react)),
          evidence: [evidence(manifest.path, dependencyLine(manifest.text, 'react'))],
        })
      }
    }

    if (filesUnder(ctx, '').some((f) => f.endsWith('.vue'))) {
      addStack(draft, { id: 'vue', version: null, evidence: ['*.vue'] })
    }
    if (filesUnder(ctx, '').some((f) => f.endsWith('.svelte'))) {
      addStack(draft, { id: 'svelte', version: null, evidence: ['*.svelte'] })
    }
    const vite = firstNamedFileInDirs(ctx, ['vite.config.ts', 'vite.config.js', 'vite.config.mts'], dirs)
    if (vite !== null) addStack(draft, { id: 'vite', version: null, evidence: [vite] })
    const tailwind = firstNamedFileInDirs(ctx, ['tailwind.config.js', 'tailwind.config.ts'], dirs)
    if (tailwind !== null) addStack(draft, { id: 'tailwind', version: null, evidence: [tailwind] })

    // No build command can be claimed here: the bundler is often invoked through a
    // package script, and the node detector already read it properly.
    if (firstNamedFileInDirs(ctx, ['eslint.config.js', '.eslintrc.json'], dirs) !== null)
      addTool(draft, 'lint', 'eslint')
  },
}

// ---------------------------------------------------------------------------
// Browser test runners
// ---------------------------------------------------------------------------

const PLAYWRIGHT_CONFIGS = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
  'playwright.config.mts',
] as const

const CYPRESS_CONFIGS = [
  'cypress.config.ts',
  'cypress.config.js',
  'cypress.config.mjs',
  'cypress.config.cjs',
  'cypress.json',
] as const

/**
 * Playwright and Cypress are test commands in their own right, whether or not a package
 * script wraps them.
 *
 * The node detector already classifies a `test:e2e` script, but a .NET or Python repository
 * with a Playwright suite has no npm script to classify -- and the suite was then invisible.
 * On a polyglot repo the primary test command remains whatever the repository documents;
 * these are appended as lower-priority candidates, which is exactly what
 * `ProjectProfile.commands` keeps.
 *
 * Priority 55 puts this after the ecosystem detectors, so a real `npm test` script wins the
 * primary slot over a runner anvil found by itself.
 */
export const browserTestDetector: Detector = {
  id: 'browser-tests',
  title: 'Playwright / Cypress',
  priority: 55,
  matches(ctx) {
    return PLAYWRIGHT_CONFIGS.some((f) => hasFile(ctx, f)) || CYPRESS_CONFIGS.some((f) => hasFile(ctx, f))
  },
  detect(ctx, draft) {
    const playwright = PLAYWRIGHT_CONFIGS.find((f) => hasFile(ctx, f))
    if (playwright !== undefined) {
      addStack(draft, { id: 'playwright', version: null, evidence: [playwright] })
      addTool(draft, 'test', 'playwright')
      addCommand(draft, 'test', {
        cmd: 'npx playwright test',
        source: 'detected',
        evidence: playwright,
      })
    }
    const cypress = CYPRESS_CONFIGS.find((f) => hasFile(ctx, f))
    if (cypress !== undefined) {
      addStack(draft, { id: 'cypress', version: null, evidence: [cypress] })
      addTool(draft, 'test', 'cypress')
      addCommand(draft, 'test', {
        cmd: 'npx cypress run',
        source: 'detected',
        evidence: cypress,
      })
    }
  },
}

// ---------------------------------------------------------------------------
// Swift / iOS
// ---------------------------------------------------------------------------

/**
 * The file that makes a repository an Xcode project rather than a SwiftPM package.
 *
 * `matches` used to test `hasFile('*.xcodeproj')` -- a literal string, which matched nothing --
 * and `hasFile('project.pbxproj')`, which matched only a root-level file. Every Xcode project
 * that exists puts the project at `App.xcodeproj/project.pbxproj`, so none of them were seen,
 * and the repository was left with no stack while the plan still recommended `swift build`.
 * Matching is by suffix now, at any depth.
 */
function appleProjectEvidence(ctx: DetectorContext): string | null {
  return (
    filesUnder(ctx, '').find(
      (f) =>
        f.endsWith('.xcodeproj/project.pbxproj') ||
        f.endsWith('.xcworkspace/contents.xcworkspacedata') ||
        f === 'Podfile' ||
        f.endsWith('/Podfile'),
    ) ?? null
  )
}

export const swiftDetector: Detector = {
  id: 'swift',
  title: 'Swift / iOS',
  priority: 50,
  matches: (ctx) => hasFile(ctx, 'Package.swift') || appleProjectEvidence(ctx) !== null,
  detect(ctx, draft) {
    // SwiftPM and Xcode are two ecosystems with two different toolchains, and they are told
    // apart by which manifest is present. A `Package.swift` is a SwiftPM package; an Xcode
    // project is an `.xcodeproj`/`.xcworkspace` or a CocoaPods `Podfile`. They can coexist in
    // one repository, so both stacks may be emitted.
    if (hasFile(ctx, 'Package.swift')) {
      addStack(draft, {
        id: 'swift',
        version: null,
        evidence: ['Package.swift'],
      })
      // `swift build` / `swift test` are the toolchain's own subcommands, and the
      // manifest is what makes them applicable to this package.
      addCommand(draft, 'build', {
        cmd: 'swift build',
        source: 'detected',
        evidence: 'Package.swift',
      })
      addCommand(draft, 'test', {
        cmd: 'swift test',
        source: 'detected',
        evidence: 'Package.swift',
      })
    }

    const project = appleProjectEvidence(ctx)
    if (project !== null) {
      // No `swift build` here: an Xcode project builds through `xcodebuild` and a scheme, which
      // is not a single runnable command without knowing the scheme. The playbook carries no
      // verify command for that reason; inventing one is the confidently-wrong output this tool
      // exists to avoid.
      addStack(draft, { id: 'xcode', version: null, evidence: [project] })
    }

    if (hasFile(ctx, '.swiftlint.yml')) addTool(draft, 'lint', 'swiftlint')
    if (hasFile(ctx, '.swiftformat')) addTool(draft, 'formatter', 'swiftformat')
  },
}

// ---------------------------------------------------------------------------
// Terraform
// ---------------------------------------------------------------------------

export const terraformDetector: Detector = {
  id: 'terraform',
  title: 'Terraform',
  // High: an IaC repo is a Terraform repo first, and its playbooks must win over a
  // provider-specific one.
  priority: 85,
  matches: (ctx) => filesUnder(ctx, '').some((f) => f.endsWith('.tf')),
  detect(ctx, draft) {
    const tf = filesUnder(ctx, '').filter((f) => f.endsWith('.tf'))
    addStack(draft, {
      id: 'terraform',
      version: null,
      evidence: [tf[0] as string],
    })
    for (const f of tf) {
      const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.'
      addTool(draft, 'iac', dir)
    }

    const text = tf.map((f) => read(ctx, f) ?? '').join('\n')

    // Read provider identity from the `source = "org/type"` string, which is Terraform's
    // own convention. Scanning `name = {` entries instead means stopping at the first
    // closing brace, so only the first provider in the block is ever found.
    const KNOWN_PROVIDERS = [
      'aws',
      'azurerm',
      'google',
      'kubernetes',
      'github',
      'gitlab',
      'datadog',
      'vault',
      'cloudflare',
    ]
    for (const m of text.matchAll(/source\s*=\s*"([\w-]+)\/([\w-]+)"/g)) {
      const provider = m[2] as string
      if (!KNOWN_PROVIDERS.includes(provider)) continue
      addStack(draft, {
        id: `terraform-${provider}`,
        version: null,
        evidence: [tf[0] as string],
      })
    }

    const hook = hookFramework(ctx)
    if (hook !== null) addTool(draft, 'hooks', hook)

    // Terraform has no build and no test suite, and pretending otherwise would be the
    // confidently-wrong output this tool exists to avoid: a Terraform repo audited with no
    // commands at all reports no way to check a change, which is what an agent needs most
    // and what `terraform fmt -check` answers for free.
    //
    // `fmt -check` runs against the working tree with no `init`, no backend and no
    // credentials, so it is safe to hand to an agent in a repo it does not own.
    // `terraform validate` is deliberately *not* emitted: on a module that has not been
    // initialised it fails with "Module not installed", and the init step is a decision
    // (which providers, which backend) that belongs to whoever owns the account.
    addCommand(draft, 'format', {
      cmd: 'terraform fmt -check -recursive',
      source: 'inferred',
    })
    // tflint is the community linter, and it is only offered where the repo has configured
    // it: an unconfigured binary either is absent or runs with defaults nobody chose.
    if (hasFile(ctx, '.tflint.hcl')) {
      addTool(draft, 'lint', 'tflint')
      addCommand(draft, 'lint', { cmd: 'tflint', source: 'detected', evidence: '.tflint.hcl' })
    }

    // A plan/apply typo is the classic expensive IaC mistake.
    addRisk(draft, {
      glob: '**/*.tf',
      level: 'high',
      reason: 'infrastructure-as-code',
      origin: 'heuristic',
    })
    addRisk(draft, {
      glob: '**/*.tfvars',
      level: 'high',
      reason: 'infrastructure variables, may hold secrets',
      origin: 'heuristic',
    })
  },
}

/**
 * Bazel, including bzlmod-only trees.
 *
 * Found by auditing shaped repositories: a `MODULE.bazel` tree with no `WORKSPACE` scored
 * 22/100 and failed `TEST` as a blocker, because anvil did not know Bazel existed. It is
 * the second-largest build system by Java/TypeScript projects and it was simply absent --
 * a gap that only shows up on a shape the ten-repository audit did not include.
 *
 * `MODULE.bazel` is checked as well as `WORKSPACE` because WORKSPACE is on its way out:
 * since Bazel 7 a `MODULE.bazel` with no `WORKSPACE` is the normal shape, and a detector
 * that only knew `WORKSPACE` would miss the newer form entirely.
 *
 * No install command is emitted, because Bazel fetches its own dependencies at build time
 * and there is nothing for a newcomer to install. Saying so is better than inventing
 * `bazel fetch` and hoping.
 */
export const bazelDetector: Detector = {
  id: 'bazel',
  title: 'Bazel',
  priority: 60,
  matches: (ctx) =>
    hasFile(ctx, 'MODULE.bazel') ||
    hasFile(ctx, 'WORKSPACE') ||
    hasFile(ctx, 'WORKSPACE.bazel') ||
    filesUnder(ctx, '').some((f) => f === 'BUILD.bazel' || f.endsWith('/BUILD.bazel')),
  detect(ctx, draft) {
    const build = bazelEvidence(ctx)
    addStack(draft, { id: 'bazel', version: null, evidence: [build] })

    // `//...` is the recursive target pattern, so one command covers every package. The
    // evidence is the file that proves Bazel is in use, not a line in it: a BUILD file has
    // no version to quote.
    addCommand(draft, 'build', {
      cmd: 'bazel build //...',
      source: 'detected',
      evidence: build,
    })
    addCommand(draft, 'test', {
      cmd: 'bazel test //...',
      source: 'detected',
      evidence: build,
    })

    // No changed-files subset is emitted, and that is a deliberate absence rather than a
    // gap. Bazel's answer would be `bazel query "kind(test, //...)"`, which *lists* the test
    // targets and runs none of them -- and a verify command that cannot fail on broken code is
    // worse than none, because `crew verify` would report a green run it never performed.
    // Bazel makes the full suite cheap instead: its own action and test cache means
    // `bazel test //...` on a small change is already incremental, which is what
    // `TEST_FAST` is asking for. The rule warns, and the warning is the true statement.

    addRisk(draft, {
      glob: '**/BUILD.bazel',
      level: 'medium',
      reason: 'build graph definition; a change alters what compiles and what is tested',
      origin: 'heuristic',
    })
  },
}

/**
 * The file that proves Bazel is in use, preferring the root's own declaration.
 *
 * `MODULE.bazel` first: it is the current form, and a tree that has one may still carry a
 * legacy `WORKSPACE` alongside it. A `BUILD.bazel` in a subdirectory is the last resort --
 * it still proves Bazel, just less directly.
 */
function bazelEvidence(ctx: DetectorContext): string {
  for (const f of ['MODULE.bazel', 'WORKSPACE.bazel', 'WORKSPACE']) {
    if (hasFile(ctx, f)) return f
  }
  return filesUnder(ctx, '').find((f) => f === 'BUILD.bazel' || f.endsWith('/BUILD.bazel')) ?? 'BUILD.bazel'
}

export const additionalDetectors: readonly Detector[] = [
  terraformDetector,
  rubyDetector,
  phpDetector,
  elixirDetector,
  swiftDetector,
  frontendDetector,
  browserTestDetector,
  bazelDetector,
  cppDetector,
  aiDetector,
  ...mobileDetectors,
  ...shellDetectors,
]
