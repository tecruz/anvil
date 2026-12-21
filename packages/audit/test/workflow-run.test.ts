/**
 * The executable reading of workflow text.
 *
 * Only what a run step would execute may satisfy CI parity: display commands, inline
 * code, quoted arguments and shapes this parser cannot read must not look like commands.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { workflowRunCommandLines, workflowRunCommands } from '../src/rules.ts'

/**
 * Put a snippet under a real jobs.<job>.steps sequence. A `run` outside that structure
 * is not a workflow step, so the parser rightly ignores it; the tests below stay written
 * as step snippets and subtract the three wrapper lines from the reported line numbers.
 */
function steps(text: string): string {
  const body = text
    .split('\n')
    .map((line) => (line === '' ? line : `      ${line}`))
    .join('\n')
  return ['jobs:', '  check:', '    steps:', body].join('\n')
}

function lines(text: string, unsupported: string[] = []): string[] {
  return workflowRunCommandLines(steps(text), 'ci.yml', () => unsupported.push('unsupported')).map(
    (entry) => `${entry.file}:${entry.line - 3} ${entry.text}`,
  )
}

describe('workflow run text', () => {
  test('inline scalars are decoded and each command keeps its line', () => {
    const text = [
      'jobs:',
      '  check:',
      '    steps:',
      '      - run: "npm test"',
      "      - run: 'echo ''npm test'''",
      '',
    ].join('\n')
    assert.deepEqual(lines(text), ['ci.yml:4 npm test'])
  })

  test('display wrappers and inline code contribute no command', () => {
    const text = [
      '- run: echo npm test',
      '- run: env -i echo npm test',
      '- run: env -u FOO printf "npm test"',
      '- run: /bin/echo npm test',
      `- run: node -e "console.log('npm test')"`,
      `- run: python3 -c "print('npm test')"`,
      '- run: echo "a \\"quoted\\" npm test"',
    ].join('\n')
    assert.deepEqual(lines(text), [])
  })

  test('wrappers keep the real command', () => {
    const text = ['- run: npx jest', '- run: NODE_ENV=test command npm test', '- run: bash -lc "npm run verify"'].join(
      '\n',
    )
    assert.deepEqual(lines(text), ['ci.yml:1 jest', 'ci.yml:2 npm test', 'ci.yml:3 npm run verify'])
  })

  test('unreadable shapes are marked unsupported, not guessed', () => {
    const cases = [
      '- run: "unterminated',
      '- run: echo trailing \\',
      ['- run: >', '    echo npm test', '    echo done'].join('\n'),
      ['- run: |', '    cat <<EOF', '    npm test', '    EOF'].join('\n'),
    ]
    for (const text of cases) {
      const flagged: string[] = []
      assert.deepEqual(lines(text, flagged), [], text)
      assert.deepEqual(flagged, ['unsupported'], text)
    }
  })

  test('a job output named run is not a step command', () => {
    const text = [
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    outputs:',
      '      run: npm test',
      '    steps:',
      '      - run: npm ci',
    ].join('\n')
    assert.deepEqual(
      workflowRunCommandLines(text, 'ci.yml').map((entry) => entry.text),
      ['npm ci'],
    )
  })

  test('run keys that are action input or data are not commands', () => {
    const text = [
      '- uses: example/action@v1',
      '  with:',
      '    body: |',
      '      run: npm test',
      '    run: npm run lint',
      '  env:',
      '    run: npm publish',
      '- run: npm test',
    ].join('\n')
    assert.deepEqual(lines(text), ['ci.yml:8 npm test'])
  })

  test('workflowRunCommands joins the executable lines', () => {
    assert.equal(
      workflowRunCommands(steps(['- run: npm ci', '- run: echo done', '- run: npm test'].join('\n'))),
      'npm ci\nnpm test',
    )
  })
})
