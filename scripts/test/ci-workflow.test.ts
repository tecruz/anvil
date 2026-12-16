/**
 * Guard the CI workflow's load-bearing structure.
 *
 * `.github/workflows/**` is high-risk: a change there can silently disable a check that
 * everything else relies on. `release-workflow.test.ts` guards the release path, but the
 * required PR checks in `ci.yml` had no test of their own -- and branch protection only
 * notices a job that is renamed or removed, not one that keeps its name and stops doing
 * its job (`if:`, `continue-on-error`, a deleted step, a dropped env var).
 *
 * These assertions read the source text, because the repository declares no YAML
 * dependency, and they check guards inside the job they belong to rather than anywhere in
 * the file.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')

/** One top-level job, so a guard in one job cannot satisfy an assertion about another. */
function job(name: string): string {
  const jobs = [...workflow.matchAll(/^ {2}([a-z][a-z-]*):$/gm)]
  const index = jobs.findIndex((match) => match[1] === name)
  assert.notEqual(index, -1, `ci.yml has no job named ${name}`)
  const found = jobs[index]
  assert.ok(found !== undefined)
  const end = jobs[index + 1]?.index ?? workflow.length
  return workflow.slice(found.index, end)
}

describe('ci.yml keeps the required checks honest', () => {
  test('it runs on main and on every pull request', () => {
    assert.match(workflow, /^on:\s*$/m)
    assert.match(workflow, /push:\s*\n\s*branches: \[main\]/)
    assert.match(workflow, /pull_request:/)
  })

  test('the token is read-only and no job can write', () => {
    // The default GITHUB_TOKEN can comment, push and open releases; CI needs none of that.
    assert.match(workflow, /^permissions:\n {2}contents: read$/m)
    assert.doesNotMatch(workflow, /^ {4}\w[\w-]*: write$/m, 'a job requests write permission')
  })

  test('every action is pinned to a commit SHA with its tag recorded', () => {
    const uses = [...workflow.matchAll(/^\s*- uses: (\S+)/gm)].map((match) => match[1] ?? '')
    assert.ok(uses.length >= 6, `expected the matrix and live jobs to use actions, found ${uses.length}`)
    for (const action of uses) {
      assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${action} is not pinned to a full commit SHA`)
    }
  })

  test('nothing is allowed to fail without failing the run', () => {
    assert.doesNotMatch(workflow, /continue-on-error/)
  })

  test('the matrix covers the engines floor and the current LTS on all three OSes', () => {
    const check = job('check')
    assert.match(check, /fail-fast: false/)
    assert.match(check, /os: \[windows-latest, ubuntu-latest, macos-latest\]/)
    assert.match(check, /version: '22\.18\.0'\s*\n\s*lane: floor/)
    assert.match(check, /version: 'lts\/\*'\s*\n\s*lane: lts/)
    // The floor lane is only the floor if it is compared with the manifest, not if the
    // runner happens to have a recent Node cached.
    assert.match(check, /verify engines floor/)
    assert.match(check, /lanes? == 'floor'|lane == 'floor'/)
    assert.match(check, /engines\.node/)
  })

  test('the required check names are the ones branch protection expects', () => {
    // Renaming these is what the protection rule catches; this pins the mapping from the
    // matrix to the names so a lane change cannot silently rename them.
    assert.match(
      workflow,
      /name: \$\{\{ matrix\.node\.lane == 'floor' && matrix\.os \|\| format\('\{0\} \(Node LTS\)', matrix\.os\) \}\}/,
    )
    assert.match(workflow, /name: playbook registry \(rot check\)/)
    assert.match(workflow, /name: gh contract \(live\)/)
    // Required by classic branch protection too; a rename would silently un-require it.
    assert.match(workflow, /name: coverage ratchet \(Windows\)/)
  })

  test('the matrix runs exactly the check a contributor runs', () => {
    // CI_PARITY: if these diverge, "verified" locally means nothing about CI.
    const check = job('check')
    assert.match(check, /- name: check \(lint, typecheck, test, build\)\n\s*run: npm run check\s*$/m)
  })

  test('the live gh contract cannot pass by running zero tests', () => {
    const live = job('gh-contract')
    assert.match(live, /ANVIL_LIVE: '1'/)
    // Each file separately: one suite passing must not cover for another having emptied.
    assert.match(live, /packages\/providers\/test\/gh-live\.test\.ts/)
    assert.match(live, /packages\/discovery\/test\/live\.test\.ts/)
    assert.match(live, /grep -Eq 'pass \[1-9\]\[0-9\]\*'/)
  })

  test('the registry rot check runs the built CLI over the real registry', () => {
    const playbooks = job('playbooks')
    assert.match(playbooks, /run: npm run build/)
    assert.match(playbooks, /run: node packages\/cli\/dist\/cli\.js playbook check/)
  })

  test('the coverage ratchet runs the gate on the platform whose baseline is committed', () => {
    // Required by branch protection, and pinned in the required-names test above; this one
    // checks that the job still runs the gate. The Node major is pinned to the one the
    // baseline was measured on.
    const coverage = job('coverage')
    assert.match(coverage, /runs-on: windows-latest/)
    assert.match(coverage, /node-version: '24\.x'/)
    assert.match(coverage, /run: npm run check:coverage/)
    assert.doesNotMatch(coverage, /continue-on-error/)
    assert.doesNotMatch(coverage, /^\s*if:/m, 'the coverage job must not be conditional')
  })
})
