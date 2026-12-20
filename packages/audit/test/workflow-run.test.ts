/**
 * The executable reading of workflow text.
 *
 * Only what a run step would execute may satisfy CI parity: display commands, inline
 * code, quoted arguments and shapes this parser cannot read must not look like commands.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { workflowRunCommandLines, workflowRunCommands } from '../src/rules.ts'

function lines(text: string, unsupported: string[] = []): string[] {
  return workflowRunCommandLines(text, 'ci.yml', () => unsupported.push('unsupported')).map(
    (entry) => `${entry.file}:${entry.line} ${entry.text}`,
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

  test('workflowRunCommands joins the executable lines', () => {
    assert.equal(
      workflowRunCommands(['- run: npm ci', '- run: echo done', '- run: npm test'].join('\n')),
      'npm ci\nnpm test',
    )
  })
})
