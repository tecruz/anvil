/**
 * The executable reading of workflow text.
 *
 * Only what a run step would execute may satisfy CI parity: display commands, inline
 * code, quoted arguments and shapes this parser cannot read must not look like commands.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { workflowInspection, workflowRunCommandLines, workflowRunCommands } from '../src/rules.ts'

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
    assert.deepEqual(
      workflowRunCommandLines(text, 'ci.yml').map((entry) => `${entry.file}:${entry.line} ${entry.text}`),
      ['ci.yml:4 npm test'],
    )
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

describe('workflow inspection uncertainty', () => {
  const inspect = (text: string, file = 'ci.yml') => workflowInspection(text, file)
  const workflow = (...lines: string[]): string => lines.join('\n')

  test('flow-style steps are unsupported, with the file and line', () => {
    const result = inspect(workflow('jobs:', '  check:', '    steps: [{ run: npm test }]'))
    assert.deepEqual(result.commands, [])
    assert.equal(result.hasRunSteps, false)
    assert.deepEqual(
      result.unsupported.map((note) => [note.file, note.line]),
      [['ci.yml', 3]],
    )
    assert.match(result.unsupported[0]?.reason ?? '', /flow-style steps/)
  })

  test('a flow step mapping is unsupported', () => {
    const result = inspect(workflow('jobs:', '  check:', '    steps:', '      - { run: npm test }'))
    assert.deepEqual(result.commands, [])
    assert.match(result.unsupported[0]?.reason ?? '', /flow-style step mapping/)
  })

  test('flow run mappings and sequences are unsupported', () => {
    for (const value of ['{ command: npm test }', '[npm, test]']) {
      const result = inspect(workflow('jobs:', '  check:', '    steps:', `      - run: ${value}`))
      assert.equal(result.hasRunSteps, true, value)
      assert.deepEqual(result.commands, [], value)
      assert.match(result.unsupported[0]?.reason ?? '', /flow-style run/, value)
    }
  })

  test('quoted and aliased run keys are not trusted', () => {
    const quoted = inspect(workflow('jobs:', '  check:', '    steps:', '      - "run": npm test'))
    assert.match(quoted.unsupported[0]?.reason ?? '', /quoted mapping key "run"/)
    assert.deepEqual(quoted.commands, [])

    const aliased = inspect(workflow('jobs:', '  check:', '    steps:', '      - run: &cmd npm test'))
    assert.match(aliased.unsupported[0]?.reason ?? '', /anchor/)
    assert.deepEqual(aliased.commands, [])
  })

  test('malformed indentation and unknown structural lines are unsupported', () => {
    const indented = inspect(
      workflow('jobs:', '  check:', '    steps:', '      - run: npm test', '       name: misindented'),
    )
    assert.ok(
      indented.unsupported.some((note) => /malformed step mapping indentation/.test(note.reason)),
      JSON.stringify(indented.unsupported),
    )

    const unknown = inspect(workflow('jobs:', '  check:', '    steps:', '      - run: npm test', '      nonsense line'))
    assert.ok(
      unknown.unsupported.some((note) => /unrecognized structural line/.test(note.reason)),
      JSON.stringify(unknown.unsupported),
    )
  })

  test('a dynamic executable is unsupported, not read as a command', () => {
    const dynamic = `\${{ matrix.command }}`
    const result = inspect(workflow('jobs:', '  check:', '    steps:', `      - run: ${dynamic}`))
    assert.deepEqual(result.commands, [])
    assert.match(result.unsupported[0]?.reason ?? '', /dynamic executable expression/)
  })

  test('dynamic executables are found after decoding and in every executable segment', () => {
    const cases = [
      // Quoted inline scalar: the raw value starts with a quote, the decoded one with ${{.
      workflow('jobs:', '  check:', '    steps:', '      - run: "${{ matrix.cmd }}"'),
      // A literal block whose body is dynamic.
      workflow('jobs:', '  check:', '    steps:', '      - run: |', '          ${{ matrix.cmd }}'),
      // A dynamic expression in a later shell segment of an otherwise readable line.
      workflow('jobs:', '  check:', '    steps:', '      - run: echo ok && ${{ matrix.cmd }}'),
    ]
    for (const text of cases) {
      const result = inspect(text)
      assert.deepEqual(result.commands, [], text)
      assert.ok(
        result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
        JSON.stringify({ text, unsupported: result.unsupported }),
      )
    }
  })

  test('a dynamic scalar discards only its own commands, never another step', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    steps:',
        '      - run: npm test',
        '      - run: echo ok && npm run build && ${{ matrix.cmd }}',
        '      - run: npm run lint',
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test', 'npm run lint'],
    )
    assert.match(result.unsupported[0]?.reason ?? '', /dynamic executable expression/)
  })

  test('execution-relevant flow mappings, aliases and direct step structures are uncertain', () => {
    const cases: Array<[string, string]> = [
      ['flow job mapping', workflow('jobs:', '  other: {steps: [{run: make}]}')],
      ['flow job sequence', workflow('jobs:', '  other: [{run: make}]')],
      ['job alias', workflow('jobs:', '  other: *steps')],
      ['steps scalar', workflow('jobs:', '  check:', '    steps: npm test')],
      ['run outside a step', workflow('jobs:', '  check:', '    run: make')],
    ]
    for (const [label, text] of cases) {
      const result = inspect(text)
      assert.ok(result.unsupported.length > 0, `${label}: ${JSON.stringify(result.unsupported)}`)
    }
  })

  test('a quoted run key under with stays action metadata', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    steps:',
        '      - uses: example/action@v1',
        '        with:',
        '          "run": npm test',
      ),
    )
    assert.deepEqual(result.unsupported, [])
    assert.deepEqual(result.commands, [])
  })

  test('unsupported-key diagnostics are bounded and free of control characters', () => {
    const hostile = `bad\u001b[31m${'x'.repeat(500)}`
    const result = inspect(workflow('jobs:', '  check:', '    steps:', `      - "${hostile}": value`))
    assert.ok(result.unsupported.length > 0)
    for (const note of result.unsupported) {
      assert.ok(note.reason.length <= 200, `reason length ${note.reason.length}`)
      assert.doesNotMatch(note.reason, /[\u0000-\u001f\u007f]/)
    }
  })

  test('a job id that looks like metadata is still a job', () => {
    // `env`, `with` and `steps` are legal job ids. Treating the id as a metadata
    // container would silently drop a dynamic executable in that job.
    for (const jobId of ['env', 'with', 'steps']) {
      const result = inspect(
        workflow(
          'jobs:',
          '  build:',
          '    steps:',
          '      - run: make',
          `  ${jobId}:`,
          '    steps:',
          '      - run: $' + '{{ matrix.cmd }}',
        ),
      )
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['make'],
        jobId,
      )
      assert.ok(
        result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
        `${jobId}: ${JSON.stringify(result.unsupported)}`,
      )
    }
  })

  test('unknown direct step keys are unsupported, and a run nested under one is not a command', () => {
    const cases = [
      workflow('jobs:', '  check:', '    steps:', '      - run: make', '      - mystery: execute'),
      workflow('jobs:', '  check:', '    steps:', '      - run: make', '      - mystery:', '          run: npm test'),
    ]
    for (const text of cases) {
      const result = inspect(text)
      assert.ok(
        result.unsupported.some((note) => /unsupported step key "mystery"/.test(note.reason)),
        JSON.stringify(result.unsupported),
      )
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['make'],
      )
    }
  })

  test('a standalone step dash takes its mapping indentation from the first key', () => {
    // The mapping after `-` may be indented further than the usual two columns. It is still
    // the step mapping, so a dynamic run or an unknown direct key must be seen, not dropped.
    const expression = '$' + '{{ matrix.cmd }}'
    const dynamic = inspect(
      workflow('jobs:', '  env:', '    steps:', '      - run: make', '      -', `          run: ${expression}`),
    )
    assert.deepEqual(
      dynamic.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.match(dynamic.unsupported[0]?.reason ?? '', /dynamic executable expression/)

    const unknown = inspect(
      workflow('jobs:', '  env:', '    steps:', '      - run: make', '      -', '          mystery: execute'),
    )
    assert.deepEqual(
      unknown.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.match(unknown.unsupported[0]?.reason ?? '', /unsupported step key "mystery"/)
  })

  test('content after a standalone step dash that is not a mapping is unsupported', () => {
    const cases = [
      workflow('jobs:', '  check:', '    steps:', '      -', '        - run: make'),
      workflow('jobs:', '  check:', '    steps:', '      -', '        just a scalar'),
      workflow('jobs:', '  check:', '    steps:', '      -'),
    ]
    for (const text of cases) {
      const result = inspect(text)
      assert.ok(result.unsupported.length > 0, JSON.stringify({ text, unsupported: result.unsupported }))
      assert.deepEqual(result.commands, [], text)
    }
  })

  test('aliases in action input metadata are unsupported, while the sibling run is preserved', () => {
    const metadata = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    steps:',
        '      - uses: example/action@v1',
        '        with:',
        '          steps: *shared',
        '          jobs: *shared',
        '        env:',
        '          uses: *shared',
        '      - run: npm test',
      ),
    )
    assert.deepEqual(
      metadata.unsupported.map((note) => `${note.line}:${note.reason}`),
      [
        '6:anchor, alias or tag in metadata',
        '7:anchor, alias or tag in metadata',
        '9:anchor, alias or tag in metadata',
      ],
    )
    assert.deepEqual(
      metadata.commands.map((entry) => entry.text),
      ['npm test'],
      'the sibling run is still read',
    )

    for (const text of [
      workflow('jobs:', '  check:', '    steps: *shared'),
      workflow('jobs:', '  check:', '    steps:', '      - uses: *shared'),
      // A reusable-workflow job is executable structure too: its alias hides what runs.
      workflow('jobs:', '  reuse:', '    uses: *shared'),
    ]) {
      const structural = inspect(text)
      assert.ok(
        structural.unsupported.some((note) => /anchor, alias or merge/.test(note.reason)),
        JSON.stringify(structural.unsupported),
      )
    }
  })

  test('a bracket in a trailing comment does not open a fictitious flow collection', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: make',
        '      -',
        '          env: {FOO: bar} # [',
        `          run: ${expression}`,
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      'the executable line after the commented flow value is still inspected',
    )
  })

  test('an apostrophe in a plain flow scalar does not hide later executable lines', () => {
    // A `'` in `don't` is not an opening quote: if it were, the closing `}` would be
    // ignored and the dynamic run below would be silently skipped.
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: make',
        "      - env: {FOO: don't}",
        `        run: ${expression}`,
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('a quoted flow scalar spanning lines is unsupported before later executable lines are read', () => {
    // A quoted scalar that continues onto the next line is outside the single-line subset:
    // it is diagnosed on its own line, and the dynamic run below is still inspected.
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: "first',
        '          second"}',
        `        run: ${expression}`,
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('valid flow scalars with apostrophes and multiline quotes do not hide the next step', () => {
    const apostrophe = inspect(
      workflow('jobs:', '  check:', '    steps:', "      - env: {FOO: don't}", '      - run: npm test'),
    )
    assert.deepEqual(
      apostrophe.commands.map((entry) => entry.text),
      ['npm test'],
    )
    assert.deepEqual(apostrophe.unsupported, [])

    const multiline = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    steps:',
        '      - env: {FOO: "first',
        '          second"}',
        '      - run: npm test',
      ),
    )
    assert.deepEqual(
      multiline.commands.map((entry) => entry.text),
      ['npm test'],
      'the step after a multiline flow is still recovered',
    )
    assert.ok(
      multiline.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(multiline.unsupported),
    )
  })

  test('an apostrophe after whitespace in a plain flow scalar does not hide later steps', () => {
    // `rock 'n roll` is one plain scalar: the apostrophe after the space must not open a
    // fictitious quote. If it did, the later `echo '}'` step would close it, clear the
    // collection depth and silently swallow the dynamic run in between.
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: make',
        "      - env: {FOO: rock 'n roll}",
        `        run: ${expression}`,
        "      - run: echo '}'",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.deepEqual(
      result.unsupported.map((note) => `${note.line}:${note.reason}`),
      ['7:dynamic executable expression'],
      'the dynamic executable is diagnosed, and the echo step opens no fictitious quote',
    )
    assert.equal(result.hasRunSteps, true)
  })

  test('a multiline plain scalar keeps its continuation apostrophe as text', () => {
    // YAML folds the line break: `rock` continues as `rock 'n roll`, so the apostrophe on
    // the continuation line opens no quoted scalar. Nothing needs to close it later.
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: rock',
        "          'n roll}",
        `        run: ${expression}`,
        "      - run: echo 'done' }",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      'the dynamic executable is diagnosed instead of being swallowed by a fictitious quote',
    )
    assert.equal(result.hasRunSteps, true)
  })

  test('compact JSON-style flow mappings keep their quoted values intact', () => {
    // YAML 1.2: a `:` directly after a JSON-like key -- quoted scalar or closed flow
    // collection -- separates the value even with no whitespace after it. The value's
    // opening quote must be recognized, so an embedded `#` or `[` stays scalar text.
    const expression = '$' + '{{ matrix.cmd }}'
    const entries = ['{"FOO":"a # b"}', '{"FOO":"a [ b"}', '{\'FOO\':"a # b"}', '{"FOO":bar}', '{[1]:"a # b"}']
    for (const entry of entries) {
      const result = inspect(
        workflow(
          'jobs:',
          '  build:',
          '    steps:',
          '      - run: make',
          `      - env: ${entry}`,
          `        run: ${expression}`,
          "      - run: echo 'done' }",
        ),
      )
      assert.deepEqual(
        result.commands.map((command) => command.text),
        ['make'],
        entry,
      )
      assert.deepEqual(
        result.unsupported.map((note) => `${note.line}:${note.reason}`),
        ['6:dynamic executable expression'],
        entry,
      )
    }
  })

  test('a nonbreaking space does not start a comment in a flow scalar', () => {
    // U+00A0 is not YAML separation whitespace: `rock\u00a0#roll` is one plain scalar, so
    // the mapping still closes and the dynamic run below is inspected.
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: rock\u00a0#roll}',
        `        run: ${expression}`,
        "      - run: echo 'done' }",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.deepEqual(
      result.unsupported.map((note) => `${note.line}:${note.reason}`),
      ['6:dynamic executable expression'],
    )
  })

  test('a flow collection closed too often is unsupported, and later lines stay inspected', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    for (const lines of [['      - env: {FOO: bar}}'], ['      - env: {FOO: bar', '          }}']]) {
      const result = inspect(workflow('jobs:', '  build:', '    steps:', ...lines, `        run: ${expression}`))
      assert.ok(
        result.unsupported.some((note) => /unbalanced flow collection/.test(note.reason)),
        JSON.stringify(result.unsupported),
      )
      assert.ok(
        result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
        'the executable line after the malformed collection is still inspected',
      )
    }
  })

  test('flow scalar boundaries follow YAML plain and quoted rules', () => {
    const cases: Array<[string, string[]]> = [
      ['apostrophe after whitespace', ["      - env: {FOO: rock 'n roll}"]],
      ['apostrophe inside a word', ["      - env: {FOO: don't}"]],
      ['double quote after whitespace', ['      - env: {FOO: a "quoted" word}']],
      ['unbalanced double quote in a plain scalar', ['      - env: {FOO: say "hi}']],
      ['single-quoted scalar with a brace', ["      - env: {FOO: 'quoted } value'}"]],
      ['double-quoted scalar with a brace', ['      - env: {FOO: "quoted } value"}']],
      ['nested flow sequence', ['      - env: {FOO: [a, b]}']],
      ['hash inside a quoted scalar', ["      - env: {FOO: 'a # b'}"]],
      ['escaped single quote', ["      - env: {FOO: 'it''s } fine'}"]],
      ['escaped double quote', ['      - env: {FOO: "a \\" } b"}']],
      ['colon without whitespace in a plain scalar', ['      - env: {FOO: https://example.com}']],
      ['multiline single-quoted scalar', ["      - env: {FOO: 'first", "          second'}"]],
      ['multiline double-quoted scalar', ['      - env: {FOO: "first', '          second"}']],
      ['multiline single-quoted scalar with an escaped quote', ["      - env: {FOO: 'first''", "          second'}"]],
      ['multiline double-quoted scalar with an escaped quote', ['      - env: {FOO: "first\\"', '          second"}']],
      ['comment inside a flow collection', ['      - env: {FOO: bar, # }', '          BAZ: qux}']],
    ]
    for (const [name, lines] of cases) {
      const text = workflow('jobs:', '  check:', '    steps:', ...lines, '      - run: npm test')
      const result = inspect(text)
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['npm test'],
        name,
      )
      if (lines.length === 1) {
        assert.deepEqual(result.unsupported, [], name)
      } else {
        assert.ok(
          result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
          `${name}: ${JSON.stringify(result.unsupported)}`,
        )
      }
    }
  })

  test('an unterminated quoted flow scalar is unsupported, and the next step is recovered', () => {
    for (const value of ["{FOO: 'bar", '{FOO: "bar']) {
      const result = inspect(workflow('jobs:', '  build:', '    steps:', `      - env: ${value}`, '      - run: make'))
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['make'],
        `${value}: the step after the ambiguous boundary is not swallowed`,
      )
      assert.ok(
        result.unsupported.some((note) => /unterminated flow collection/.test(note.reason)),
        `${value}: ${JSON.stringify(result.unsupported)}`,
      )
      assert.equal(result.unsupported[0]?.line, 4, value)
    }
  })

  test('an unterminated flow collection is unsupported, and the next step is recovered', () => {
    const result = inspect(workflow('jobs:', '  build:', '    steps:', '      - env: {FOO: bar', '      - run: make'))
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
      'the step after the ambiguous boundary is not swallowed',
    )
    assert.ok(
      result.unsupported.some((note) => /unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.equal(result.unsupported[0]?.line, 4, 'the diagnostic points at the opening line')
  })

  test('anchors, aliases and tags in a flow scalar are unsupported, and the next run is still read', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    for (const property of ['&x', '*x', '!!str', '!<tag:yaml.org,2002:str>']) {
      const result = inspect(
        workflow(
          'jobs:',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - run: make',
          `      - env: {FOO: ${property} "a # b"}`,
          `        run: ${expression}`,
          "      - run: echo 'done' }",
        ),
      )
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['make'],
        property,
      )
      assert.ok(
        result.unsupported.some((note) => /anchor, alias or tag/.test(note.reason)),
        `${property}: ${JSON.stringify(result.unsupported)}`,
      )
      assert.ok(
        result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
        `${property}: ${JSON.stringify(result.unsupported)}`,
      )
    }
  })

  test('a flow collection crossing a sibling key is diagnosed, and later runs are read', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: bar',
        `        run: ${expression}`,
        "      - run: echo 'done' }",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      'the dynamic run after the ambiguous boundary is still inspected',
    )
  })

  test('mismatched flow delimiters are diagnosed even when a later brace balances them', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    for (const value of ['{FOO: [bar}', '{FOO: bar]']) {
      const result = inspect(
        workflow(
          'jobs:',
          '  build:',
          '    steps:',
          '      - run: make',
          `      - env: ${value}`,
          `        run: ${expression}`,
          "      - run: echo 'done' }",
        ),
      )
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['make'],
        value,
      )
      assert.ok(
        result.unsupported.some((note) => /unbalanced flow collection/.test(note.reason)),
        `${value}: the structural diagnostic stays sticky: ${JSON.stringify(result.unsupported)}`,
      )
      assert.ok(
        result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
        `${value}: the run between the malformed collection and the balancing brace is recovered`,
      )
    }
  })

  test('flow job definitions on the next line or behind a node property are uncertain', () => {
    const flowJob = `{runs-on: ubuntu-latest, steps: [{run: "\${{ matrix.cmd }}"}]}`
    const cases = [
      workflow('jobs:', '  build:', '    steps:', '      - run: make', '  other:', `    ${flowJob}`),
      workflow('jobs:', '  build:', '    steps:', '      - run: make', `  other: !!map ${flowJob}`),
      workflow('jobs:', '  build:', '    steps:', '      - run: make', '  other:', `    !!map ${flowJob}`),
      workflow('jobs:', '  build:', '    steps:', '      - run: make', `  other: &j ${flowJob}`),
      workflow('jobs:', '  build:', '    steps:', '      - run: make', '  other: *j'),
    ]
    for (const text of cases) {
      const result = inspect(text)
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['make'],
        text,
      )
      assert.ok(result.unsupported.length > 0, `${text}: a flow or property job definition must not hide its commands`)
    }
  })

  test('flow steps on the next line or behind a node property are uncertain', () => {
    const flowSteps = `[{run: "\${{ matrix.cmd }}"}]`
    const cases = [
      workflow('jobs:', '  build:', '    steps:', `      ${flowSteps}`),
      workflow('jobs:', '  build:', `    steps: !!seq ${flowSteps}`),
      workflow('jobs:', '  build:', `    steps: &s ${flowSteps}`),
      workflow('jobs:', '  build:', '    steps:', `      !!seq ${flowSteps}`),
    ]
    for (const text of cases) {
      const result = inspect(text)
      assert.deepEqual(result.commands, [], text)
      assert.ok(result.unsupported.length > 0, JSON.stringify({ text, unsupported: result.unsupported }))
    }
  })

  test('tagged or anchored jobs and step items are uncertain', () => {
    const flowStep = `!!map {run: "\${{ matrix.cmd }}"}`
    const cases = [
      workflow('jobs: !!map', '  build:', '    steps:', '      - run: make'),
      workflow('jobs:', '  !!map', '  build:', '    steps:', '      - run: make'),
      workflow('jobs:', '  build:', '    steps:', `      - ${flowStep}`),
      workflow('jobs:', '  build:', '    steps:', '      - &a', '        run: make'),
      workflow('jobs:', '  build:', '    steps:', '      - *shared'),
      workflow('jobs:', '  build:', '    steps:', '      - run: !!str |', '          npm test'),
    ]
    for (const text of cases) {
      const result = inspect(text)
      assert.ok(result.unsupported.length > 0, JSON.stringify({ text, unsupported: result.unsupported }))
    }
  })

  test('a deeper-indented ambiguous continuation is diagnosed and its run inspected', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: bar',
        `          run: ${expression}`,
        '          }',
        "      - run: echo 'done' }",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      'the run inside the malformed continuation is inspected, not swallowed',
    )
  })

  test('a multiline quoted flow scalar beginning with a dash stays metadata', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: "first',
        '          - second"}',
        '        run: npm test',
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make', 'npm test'],
      'the run after the multiline flow is still recovered',
    )
    assert.ok(
      result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('an unclosed quoted flow scalar still fails closed at the end of the file', () => {
    const result = inspect(
      workflow('jobs:', '  build:', '    steps:', '      - run: make', '      - env: {FOO: "first'),
    )
    assert.ok(
      result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('a multiline plain scalar followed by a comma-separated entry is unsupported, and the run is recovered', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: first',
        '          second, BAZ: qux}',
        '        run: npm test',
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make', 'npm test'],
    )
    assert.ok(
      result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('a standalone empty step is diagnosed before leaving its sequence for another job', () => {
    const result = inspect(
      workflow('jobs:', '  build:', '    steps:', '      -', '  other:', '    steps:', '      - run: make'),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /standalone step dash without a mapping/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.equal(result.unsupported[0]?.line, 4, 'the diagnostic points at the empty step')
  })

  test('diagnostics escape C1 controls and Unicode line separators', () => {
    const result = inspect(workflow('jobs:', '  check:', '    steps:', '      - "bad\u009b\u2028key": value'))
    assert.ok(result.unsupported.length > 0)
    for (const note of result.unsupported) {
      assert.ok(note.reason.length <= 200, `reason length ${note.reason.length}`)
      assert.doesNotMatch(note.reason, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/)
    }
  })

  test('an unreadable line in a literal scalar discards all of that scalar', () => {
    const result = inspect(
      workflow('jobs:', '  check:', '    steps:', '      - run: |', '          npm ci', '          echo "unterminated'),
    )
    assert.equal(result.hasRunSteps, true)
    assert.deepEqual(result.commands, [], 'the readable earlier line must not survive')
    assert.match(result.unsupported[0]?.reason ?? '', /shell quoting cannot be read/)
    // The diagnostic points at the scalar header, not at an arbitrary body line.
    assert.equal(result.unsupported[0]?.line, 4)
  })

  test('an empty run scalar is uncertain', () => {
    const result = inspect(workflow('jobs:', '  check:', '    steps:', '      - run: |', '      - run: npm test'))
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test'],
    )
    assert.match(result.unsupported[0]?.reason ?? '', /empty run scalar/)
    assert.equal(result.unsupported[0]?.line, 4)
  })

  test('null and empty run values are uncertain', () => {
    for (const value of ['null', '~', '""', "''"]) {
      const result = inspect(workflow('jobs:', '  check:', '    steps:', `      - run: ${value}`))
      assert.equal(result.hasRunSteps, true, value)
      assert.deepEqual(result.commands, [], value)
      assert.match(result.unsupported[0]?.reason ?? '', /no command/, value)
    }
  })

  test('a nested metadata sequence under with is not a step sequence', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    steps:',
        '      - uses: example/action@v1',
        '        with:',
        '          args:',
        '            - one',
        '            - two',
      ),
    )
    assert.deepEqual(result.unsupported, [])
  })

  test('a quoted action-input key stays metadata', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    steps:',
        '      - uses: example/action@v1',
        '        with:',
        '          "node-version": 22',
      ),
    )
    assert.deepEqual(result.unsupported, [])
  })

  test('ordinary metadata sequences and matrix entries are understood', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    strategy:',
        '      matrix:',
        '        node: [18, 20]',
        '        include:',
        '          - node: 22',
        '            experimental: true',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm test',
      ),
    )
    assert.deepEqual(result.unsupported, [])
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test'],
    )
  })

  test('data lines under a non-executable scalar are skipped, not parsed', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  check:',
        '    steps:',
        '      - uses: example/action@v1',
        '        with:',
        '          body: |',
        '            this is not: yaml structure',
        '            [nor is this',
        '        env:',
        '          FOO: bar',
        '      - run: npm test',
      ),
    )
    assert.deepEqual(result.unsupported, [])
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test'],
    )
  })

  test('a spaced key after metadata is judged at its true structural parent', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: bar}',
        `  other : {runs-on: ubuntu-latest, steps: [{run: "${expression}"}]}`,
      ),
    )
    assert.ok(
      result.unsupported.some((note) => /whitespace before a mapping colon/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /flow-style other value/.test(note.reason)),
      `the flow job is not suppressed by the env frame above it: ${JSON.stringify(result.unsupported)}`,
    )
  })

  test('a tagged key after metadata is judged at its true structural parent', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: bar}',
        `  !!str other: {runs-on: ubuntu-latest, steps: [{run: "${expression}"}]}`,
      ),
    )
    assert.ok(
      result.unsupported.some((note) => /anchor, alias or tag before a mapping key/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /flow-style other value/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('a backslash escape in a quoted key is unsupported', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    for (const value of [`[{run: "${expression}"}]`, `!!seq [{run: "${expression}"}]`]) {
      const result = inspect(workflow('jobs:', '  build:', `    "st\\x65ps": ${value}`))
      assert.deepEqual(result.commands, [], value)
      assert.ok(
        result.unsupported.some((note) => /backslash escape/.test(note.reason)),
        `${value}: ${JSON.stringify(result.unsupported)}`,
      )
    }
  })

  test('a multiline flow value in a step is diagnosed, and the run inside it is still inspected', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env: {FOO:',
        `          run: ${expression}`,
        '          }',
        "      - run: echo 'done' }",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('a next-line multiline flow value is diagnosed, and the run inside it is still inspected', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env:',
        '          {FOO: bar',
        `            run: ${expression}`,
        '            }',
        "      - run: echo 'done' }",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('a standalone alias in a metadata flow is diagnosed without swallowing the next run', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - run: make',
        '      - env: {FOO: *x}',
        `        run: ${expression}`,
        "      - run: echo 'done' }",
      ),
    )
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['make'],
    )
    assert.ok(
      result.unsupported.some((note) => /anchor, alias or tag/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('flow node properties and mismatched delimiters stay sticky while later runs are read', () => {
    const expression = '$' + '{{ matrix.cmd }}'
    const cases: Array<[string, RegExp]> = [
      ['{FOO: &x "a # b"}', /anchor, alias or tag/],
      ['{FOO: !!str "a # b"}', /anchor, alias or tag/],
      ['{FOO: [bar}', /unbalanced flow collection/],
      ['{FOO: bar]', /unbalanced flow collection/],
    ]
    for (const [entry, reason] of cases) {
      const result = inspect(
        workflow(
          'jobs:',
          '  build:',
          '    steps:',
          '      - run: make',
          `      - env: ${entry}`,
          `        run: ${expression}`,
          "      - run: echo 'done' }",
        ),
      )
      assert.deepEqual(
        result.commands.map((command) => command.text),
        ['make'],
        entry,
      )
      assert.ok(
        result.unsupported.some((note) => reason.test(note.reason)),
        `${entry}: ${JSON.stringify(result.unsupported)}`,
      )
      assert.ok(
        result.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
        `${entry}: ${JSON.stringify(result.unsupported)}`,
      )
    }
  })

  test('an if expression starting with ! is not a node property', () => {
    const result = inspect(
      workflow('jobs:', '  build:', '    steps:', '      - if: !cancelled()', '        run: npm test'),
    )
    assert.deepEqual(result.unsupported, [])
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test'],
    )
  })

  test('single-line property-free metadata flows stay clean', () => {
    const result = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - env: {FOO: bar}',
        '      - with: {node-version: 22}',
        '      - env: {"FOO":"a # b"}',
        "      - env: {FOO: rock 'n roll}",
        '      - env: {FOO: "a # b"}',
        '      - env: {FOO: a\u00A0# b}',
        '      - run: npm test',
      ),
    )
    assert.deepEqual(result.unsupported, [])
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test'],
    )
  })

  test('an explicit root mapping key fails closed instead of discarding the workflow', () => {
    const result = inspect(
      workflow(
        'on: push',
        '? jobs',
        ':',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: npm test',
      ),
    )
    assert.deepEqual(result.commands, [])
    assert.equal(result.hasRunSteps, false)
    assert.ok(
      result.unsupported.some((note) => /explicit mapping key/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
    assert.ok(
      result.unsupported.some((note) => /unrecognized root line/.test(note.reason)),
      JSON.stringify(result.unsupported),
    )
  })

  test('CR-only line endings are normalized before parsing', () => {
    const result = inspect('jobs:\r  build:\r    runs-on: ubuntu-latest\r    steps:\r      - run: npm test')
    assert.deepEqual(result.unsupported, [])
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test'],
    )
  })

  test('a multiline metadata flow keeps the step column, so its run sibling is recovered', () => {
    const literal = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - env: {FOO: bar,',
        '              BAZ: qux}',
        '        run: npm test',
      ),
    )
    assert.equal(literal.hasRunSteps, true)
    assert.deepEqual(
      literal.commands.map((entry) => entry.text),
      ['npm test'],
    )
    assert.ok(
      literal.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(literal.unsupported),
    )

    const expression = '$' + '{{ matrix.cmd }}'
    const dynamic = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    steps:',
        '      - env: {FOO: bar,',
        '              BAZ: qux}',
        `        run: ${expression}`,
      ),
    )
    assert.equal(dynamic.hasRunSteps, true)
    assert.deepEqual(dynamic.commands, [])
    assert.ok(
      dynamic.unsupported.some((note) => /multiline or unterminated flow collection/.test(note.reason)),
      JSON.stringify(dynamic.unsupported),
    )
    assert.ok(
      dynamic.unsupported.some((note) => /dynamic executable expression/.test(note.reason)),
      JSON.stringify(dynamic.unsupported),
    )
  })

  test('node properties in block metadata are unsupported, and the sibling run is preserved', () => {
    for (const value of ['FOO: !!str bar', '&x {FOO: bar}', '*x']) {
      const result = inspect(
        workflow('jobs:', '  build:', '    steps:', '      - env:', `          ${value}`, '        run: npm test'),
      )
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['npm test'],
        value,
      )
      assert.ok(
        result.unsupported.some((note) => /anchor, alias or tag in metadata/.test(note.reason)),
        `${value}: ${JSON.stringify(result.unsupported)}`,
      )
    }
  })

  test('flow mapping keys are held to the strict key subset', () => {
    const cases: Array<[string, RegExp]> = [
      ['{FOO : bar}', /whitespace before a mapping colon/],
      ['{"F\\x4fo": bar}', /backslash escape/],
      ['{? &key FOO: bar}', /explicit mapping key/],
    ]
    for (const [value, reason] of cases) {
      const result = inspect(
        workflow('jobs:', '  build:', '    steps:', `      - env: ${value}`, '        run: npm test'),
      )
      assert.deepEqual(
        result.commands.map((entry) => entry.text),
        ['npm test'],
        value,
      )
      assert.ok(
        result.unsupported.some((note) => reason.test(note.reason)),
        `${value}: ${JSON.stringify(result.unsupported)}`,
      )
    }
  })

  test('defaults.run is metadata at the workflow root and under a job', () => {
    const job = inspect(
      workflow(
        'jobs:',
        '  build:',
        '    defaults:',
        '      run:',
        '        shell: bash',
        '    steps:',
        '      - run: npm test',
      ),
    )
    assert.deepEqual(job.unsupported, [])
    assert.deepEqual(
      job.commands.map((entry) => entry.text),
      ['npm test'],
    )

    const root = inspect(
      workflow('defaults:', '  run:', '    shell: bash', 'jobs:', '  build:', '    steps:', '      - run: npm test'),
    )
    assert.deepEqual(root.unsupported, [])
    assert.deepEqual(
      root.commands.map((entry) => entry.text),
      ['npm test'],
    )
  })

  test('a comment after a sequence dash does not hide the step mapping', () => {
    const result = inspect(
      workflow('jobs:', '  build:', '    steps:', '      - # Run unit tests', '        run: npm test'),
    )
    assert.deepEqual(result.unsupported, [])
    assert.deepEqual(
      result.commands.map((entry) => entry.text),
      ['npm test'],
    )
  })
})
