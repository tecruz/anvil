/**
 * Path containment, in one place.
 *
 * The same check guards the Git read boundary, the Office read boundary and theme
 * resolution. Copies drift: one folds case on Windows, another does not, one is
 * root-inclusive and another excludes the root itself. A boundary is only as trustworthy as
 * its weakest copy, so the algorithm lives here.
 */
import { isAbsolute, relative, sep } from 'node:path'

/**
 * Whether `candidate` is `root` itself or lies below it.
 *
 * Case follows the platform, because that is the only honest answer: Windows filesystems
 * are case-insensitive, POSIX ones are not, and `node:path`'s win32 `relative` folds case
 * internally whether or not a caller wants it to. A caller that has already canonicalized
 * both sides can pass them in directly; folding an already-folded path is harmless.
 *
 * The relative path is the test, not a string prefix: `C:\repo-evil` starts with
 * `C:\repo` as text but is not inside it, while `relative` answers `..\repo-evil`. An
 * absolute result means the two sides resolved to different drives and cannot be nested.
 */
export function pathWithin(root: string, candidate: string): boolean {
  const fold = process.platform === 'win32'
  const base = fold ? root.toLowerCase() : root
  const target = fold ? candidate.toLowerCase() : candidate
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
