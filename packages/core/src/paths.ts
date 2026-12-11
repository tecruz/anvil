/**
 * Path containment, in one place.
 *
 * The same check guards the Git read boundary, the Office read boundary and theme
 * resolution. Copies drift: one folds case on Windows, another does not, one is
 * root-inclusive and another excludes the root itself. A boundary is only as trustworthy as
 * its weakest copy, so the algorithm lives here and callers pass their own semantics.
 */
import { isAbsolute, relative, sep } from 'node:path'

export interface PathWithinOptions {
  /**
   * Fold case before comparing. Defaults to the platform's filesystem semantics: Windows
   * paths are case-insensitive, POSIX paths are not. Pass `false` when the inputs are
   * already canonicalized (for example by `realpath` plus a platform fold).
   */
  caseInsensitive?: boolean
}

/**
 * Whether `candidate` is `root` itself or lies below it.
 *
 * The relative path is the test, not a string prefix: `C:\repo-evil` starts with
 * `C:\repo` as text but is not inside it, while `relative` answers `..\repo-evil`. An
 * absolute result means the two sides resolved to different drives and cannot be nested.
 */
export function pathWithin(root: string, candidate: string, options: PathWithinOptions = {}): boolean {
  const fold = options.caseInsensitive ?? process.platform === 'win32'
  const base = fold ? root.toLowerCase() : root
  const target = fold ? candidate.toLowerCase() : candidate
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
