/**
 * One resolver for which dashboard view `anvil dashboard` opens (ADR-0032).
 *
 * `main.ts` uses it before launch-directory discovery and the command uses it again for the
 * behaviour, so the discovery skip and the actual view cannot disagree. `office.json`'s
 * `defaultView` is only a preference: the flags always win, and `--repo` keeps the ADR-0030
 * hand-off on the classic page.
 */

import { AnvilError, ErrorCode } from '@anvil/core'

export interface DashboardViewChoice {
  /** The literal `--office` flag. */
  office: boolean
  /** The literal `--single` flag. */
  single: boolean
  /** `--repo <dir>` was given. */
  repo: boolean
  /** `office.json`'s `defaultView`, already reduced by `dashboardViewPreference`. */
  preference: 'office' | 'single'
}

/**
 * Resolve the view. `--office` and `--single` contradict each other, so that pair is a usage
 * error rather than a precedence puzzle. Otherwise the explicit flag wins, then `--repo`,
 * then the loaded preference.
 */
export function resolveDashboardView(choice: DashboardViewChoice): 'office' | 'single' {
  if (choice.office && choice.single) {
    throw new AnvilError(ErrorCode.Usage, '--office cannot be combined with --single', {
      hint: 'Choose --office for the portfolio Office board or --single for the single-repo view.',
    })
  }
  if (choice.office) return 'office'
  if (choice.single || choice.repo) return 'single'
  return choice.preference
}
