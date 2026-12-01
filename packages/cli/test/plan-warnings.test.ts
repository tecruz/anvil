import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { emptyReport, type ReadinessReport } from '@anvil/audit'
import { buildPlan } from '@anvil/playbooks'
import { emptyProfile } from '@anvil/profile'
import { planWarnings } from '../src/commands/plan.ts'

describe('plan warnings', () => {
  test('include audit-rule degradation without changing suggestions or grade', () => {
    const profile = emptyProfile('/repo', { host: null, remote: null, defaultBranch: null, root: '/repo' })
    const report: ReadinessReport = {
      ...emptyReport(),
      score: 73,
      grade: 'B',
      findings: [
        {
          id: 'TEST_RULE',
          layer: 'context',
          status: 'warn',
          severity: 'medium',
          title: 'A warning finding',
          detail: 'Something could be improved.',
          evidence: ['README.md'],
          fix: {
            kind: 'manual',
            origin: 'derived',
            summary: 'Improve it',
            confidence: 0.9,
          },
        },
      ],
      degraded: [{ reason: 'profile warning same' }, { reason: 'rule RULE_THREW threw: boom' }],
    }

    const warnings = planWarnings(report, ['profile warning same'])
    assert.deepEqual(warnings, ['profile warning same', 'Audit incomplete: rule RULE_THREW threw: boom'])
    assert.equal(warnings.filter((warning) => warning === 'profile warning same').length, 1)

    const plan = buildPlan(report, profile, [], warnings)
    assert.equal(plan.grade, 'B')
    assert.equal(plan.score, 73)
    assert.deepEqual(
      plan.suggestions.map((suggestion) => suggestion.id),
      ['fix:TEST_RULE'],
    )
    assert.deepEqual(plan.warnings, warnings)
  })
})
