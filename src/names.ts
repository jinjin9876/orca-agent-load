// Cleaning project names. Must match the check tool (clean_chars in scheduler/check.sh and scheduler/ticket.py) character
// for character. The three are tested together with the same cases (scheduler/name_cases.json). Change all three together.

/**
 * history.log and tickets separate columns by whitespace, so every character that could split a column becomes _:
 * control characters (newline and tab included), DEL, space, U+0080 to U+00A0 (controls and NBSP), U+1680,
 * U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF, and the backslash that awk -v reads as an escape.
 */
// eslint-disable-next-line no-control-regex
const SPLITTERS = /[\u0000-\u0020\u007f-\u00a0\\\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g
/** longest name (in characters, not bytes) */
export const NAME_MAX = 80

/** Replaces column-splitting characters with _ and cuts to 80 characters. Used for bot folder names (the name in bot:<name>). */
export function cleanChars(name: string): string {
  return Array.from(name.replace(SPLITTERS, '_')).slice(0, NAME_MAX).join('')
}

/**
 * Project name. Also keeps clear of the other column shapes: '-' (no name) becomes '_', and a leading 'bot:' (read as a bot
 * folder) becomes 'bot_'. No name (empty text) stays empty.
 */
export function cleanName(name: string): string {
  const s = cleanChars(name)
  return s === '-' ? '_' : s.startsWith('bot:') ? `bot_${s.slice(4)}` : s
}

/**
 * Project name from git's common folder (or a repository path Orca knows), by the same rules as the check tool:
 * proj/.git → proj, repo.git (bare) → repo, a dot folder such as proj/.bare → the parent proj, other names unchanged.
 * Empty text means no name.
 */
export function repoNameOf(path: string): string {
  const clean = path.replace(/\/+$/, '')
  const base = clean.slice(clean.lastIndexOf('/') + 1)
  const parent = (): string => {
    const up = clean.slice(0, clean.lastIndexOf('/'))
    return up.slice(up.lastIndexOf('/') + 1)
  }
  if (base === '.git') return parent()
  if (base.length > 4 && base.endsWith('.git')) return base.slice(0, -4)
  if (base.length > 1 && base.startsWith('.')) return parent()
  return base
}
