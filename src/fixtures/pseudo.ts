// en-XA, a fake language used only by long-text tests: English made about 40% longer, with accents.
// Placeholders ({n}, {name}), ellipses and symbols stay. Words themselves must grow to find where lines overflow, so
// vowels inside words are lengthened instead of appending text.
const ACCENT: Record<string, string> = {
  a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú', y: 'ý', c: 'ç', n: 'ñ', s: 'š'
}
const VOWELS = new Set('aeiouAEIOU')

/** Accents letter by letter and doubles vowels to lengthen. Placeholders ({name}) are left alone. */
export function pseudo(text: string): string {
  return text
    .split(/(\{[A-Za-z_]\w*\})/)
    .map((part, i) =>
      i % 2
        ? part
        : Array.from(part)
            .map((ch) => {
              const mark = ACCENT[ch] ?? ch
              return VOWELS.has(ch) ? mark + mark : mark
            })
            .join('')
    )
    .join('')
}

/** a whole dictionary in the fake language */
export const pseudoDict = (dict: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(dict).map(([key, text]) => [key, pseudo(text)]))
