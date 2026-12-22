/**
 * The shared bounded ticket reference.
 *
 * The browser projection and dispatch revalidation use this one parser, so the tests pin
 * both what it keeps (provider, id, key, parsed owner/repo) and what it never copies (the
 * raw URL with its credentials, query and fragment).
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { boundedGithubRepository, boundedTicketRef, TICKET_REF_FIELD_MAX } from '../src/office/ticket-ref.ts'

describe('bounded ticket references', () => {
  test('a GitHub URL becomes owner/repo, never the URL', () => {
    assert.deepEqual(boundedGithubRepository('https://github.com/tecruz/anvil/issues/42?token=secret#note'), {
      repository: 'tecruz/anvil',
      reason: null,
    })
    assert.deepEqual(boundedGithubRepository(undefined), { repository: null, reason: null })
    assert.deepEqual(boundedGithubRepository(''), { repository: null, reason: null })
  })

  test('a non-GitHub or malformed URL is refused with a bounded reason', () => {
    for (const url of [
      'https://gitlab.com/tecruz/anvil/-/issues/42',
      'https://github.com/tecruz',
      'https://github.com/tecruz/anvil/too/deep',
      'not a url',
      42,
    ]) {
      const result = boundedGithubRepository(url)
      assert.equal(result.repository, null, String(url))
      assert.match(result.reason ?? '', /does not name a GitHub repository/)
    }
  })

  test('a complete reference keeps only the bounded fields', () => {
    const result = boundedTicketRef({
      provider: 'github',
      id: '42',
      key: 'gh-42',
      url: 'https://github.com/tecruz/anvil/issues/42',
    })
    assert.deepEqual(result, {
      ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: 'tecruz/anvil' },
      ticketRefReason: null,
    })
    assert.equal(JSON.stringify(result).includes('github.com'), false)
  })

  test('a bare GitHub reference has an explicit null repository', () => {
    assert.deepEqual(boundedTicketRef({ provider: 'github', id: '42', key: 'gh-42' }), {
      ticketRef: { provider: 'github', id: '42', key: 'gh-42', repository: null },
      ticketRefReason: null,
    })
  })

  test('a non-GitHub provider carries no repository field', () => {
    assert.deepEqual(boundedTicketRef({ provider: 'jira', id: 'P-1', key: 'P-1' }), {
      ticketRef: { provider: 'jira', id: 'P-1', key: 'P-1' },
      ticketRefReason: null,
    })
  })

  test('missing, oversized or control-bearing fields yield no partial reference', () => {
    assert.match(
      boundedTicketRef({ provider: 'github', id: '', key: 'gh-42' }).ticketRefReason ?? '',
      /ticket.id is missing/,
    )
    assert.match(
      boundedTicketRef({ provider: 'github', id: '42', key: 'x'.repeat(TICKET_REF_FIELD_MAX + 1) }).ticketRefReason ??
        '',
      /exceeds/,
    )
    assert.match(
      boundedTicketRef({ provider: 'github', id: '42', key: 'gh\n42' }).ticketRefReason ?? '',
      /control character/,
    )
    assert.equal(boundedTicketRef(null).ticketRef, null)
  })
})
