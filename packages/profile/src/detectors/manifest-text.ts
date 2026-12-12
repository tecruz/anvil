/**
 * Fail-closed manifest gates shared by the Rust and JVM detectors.
 *
 * A manifest is only read when every line is one the parser understands, in a shape the
 * ecosystem can actually produce. Kept in its own module so the detectors can share it
 * without importing each other.
 */
// ---------------------------------------------------------------------------
// Fail-closed manifest gates
// ---------------------------------------------------------------------------

export function hasBlockComment(raw: string): boolean {
  let quote: string | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '/' && raw[i + 1] === '*') return true
    if (ch === '*' && raw[i + 1] === '/') return true
  }
  return false
}

/** Strip a TOML/Groovy `#` comment only when it is outside a quoted string. */
export function stripHashComment(raw: string): string {
  let quote: string | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote !== null) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') return raw.slice(0, i)
  }
  return raw
}

export function linesWithin(text: string, allowed: readonly RegExp[]): boolean {
  for (const raw of text.split('\n')) {
    if (hasBlockComment(raw)) return false
    const line = stripHashComment(raw).trimEnd()
    if (line === '' || allowed.some((pattern: RegExp) => pattern.test(line))) continue
    return false
  }
  return true
}
