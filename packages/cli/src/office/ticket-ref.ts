/**
 * Bounded, credential-free ticket references shared by the portfolio and dispatch.
 *
 * The browser may see a ticket's provider, id, key and -- for GitHub -- the parsed
 * `owner/repo`. It never sees the raw URL, which can carry credentials, query parameters or
 * a fragment. Both the portfolio projection and dispatch revalidation parse it here, so
 * they cannot disagree about what a ticket URL names.
 */

import { repositoryOf, type TicketRef } from '@anvil/tickets'

/** The longest provider, id, key or parsed repository string a projection may carry. */
export const TICKET_REF_FIELD_MAX = 200

export interface BoundedTicketRef {
  provider: string
  id: string
  key: string
  /** GitHub only: the `owner/repo` parsed from the ticket URL, or null for a bare number. */
  repository?: string | null
}

/** A control character, which must never reach a terminal or an HTML attribute. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/**
 * The `owner/repo` a GitHub ticket URL names, never the URL itself.
 *
 * A bare-number reference has no URL to inspect: it was resolved against the repository's
 * own remote, so the client may trust it as that slot's issue. A URL that is present must
 * name a GitHub repository; anything else disables the hand-off instead of silently
 * presenting a foreign issue as the slot's. Credentials, query and fragment are discarded
 * by the parser and never copied.
 */
export function boundedGithubRepository(url: unknown): { repository: string | null; reason: string | null } {
  if (url === undefined || url === '') return { repository: null, reason: null }
  if (typeof url !== 'string') {
    return { repository: null, reason: 'the ticket URL does not name a GitHub repository' }
  }
  const parsed = repositoryOf(url)
  if (parsed === null || parsed.host !== 'github.com') {
    return { repository: null, reason: 'the ticket URL does not name a GitHub repository' }
  }
  const parts = parsed.path.split('/')
  if (parts.length !== 2 || parts.some((part) => part === '')) {
    return { repository: null, reason: 'the ticket URL does not name a GitHub repository' }
  }
  const repository = `${parts[0]}/${parts[1]}`
  if (repository.length > TICKET_REF_FIELD_MAX) {
    return { repository: null, reason: `ticket.repository exceeds ${String(TICKET_REF_FIELD_MAX)} characters` }
  }
  if (CONTROL_CHARACTER.test(repository)) {
    return { repository: null, reason: 'ticket.repository contains a control character' }
  }
  return { repository, reason: null }
}

/**
 * A bounded, credential-free copy of the claim registry's ticket reference.
 *
 * Every string is capped and must be free of control characters; a missing or unbounded
 * field yields `ticketRef: null` plus a reason instead of a partial reference. The URL is
 * deliberately not copied: GitHub rows carry only the parsed `owner/repo`, so the client
 * can compare it with the slot identity.
 */
export function boundedTicketRef(ticket: TicketRef | null | undefined): {
  ticketRef: BoundedTicketRef | null
  ticketRefReason: string | null
} {
  if (ticket === null || typeof ticket !== 'object') {
    return { ticketRef: null, ticketRefReason: 'the claim registry has no ticket reference' }
  }
  const fields = ['provider', 'id', 'key'] as const
  for (const field of fields) {
    const value = ticket[field]
    if (typeof value !== 'string' || value.trim() === '') {
      return { ticketRef: null, ticketRefReason: `ticket.${field} is missing or not a non-empty string` }
    }
    if (value.length > TICKET_REF_FIELD_MAX) {
      return { ticketRef: null, ticketRefReason: `ticket.${field} exceeds ${String(TICKET_REF_FIELD_MAX)} characters` }
    }
    if (CONTROL_CHARACTER.test(value)) {
      return { ticketRef: null, ticketRefReason: `ticket.${field} contains a control character` }
    }
  }
  if (ticket.provider === 'github') {
    const github = boundedGithubRepository(ticket.url)
    if (github.reason !== null) return { ticketRef: null, ticketRefReason: github.reason }
    return {
      ticketRef: { provider: ticket.provider, id: ticket.id, key: ticket.key, repository: github.repository },
      ticketRefReason: null,
    }
  }
  return {
    ticketRef: { provider: ticket.provider, id: ticket.id, key: ticket.key },
    ticketRefReason: null,
  }
}
