// Number shapes that differ by language. Rounding uses toFixed as the screen always has; only the decimal mark follows the language.
// (Rounding with Intl.NumberFormat could give other digits than toFixed at boundaries such as 0.35.)
import { textLang, type Lang } from './index'

const marks = new Map<Lang, string>()
export function decimalMark(lang: Lang): string {
  let mark = marks.get(lang)
  if (mark === undefined) {
    mark = new Intl.NumberFormat(lang).formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.'
    marks.set(lang, mark)
  }
  return mark
}

/** value to `digits` decimals. Korean and English give the same text as toFixed(digits); the decimal mark is the language's. */
export const fmtNum = (lang: Lang, value: number, digits: number): string => {
  const text = value.toFixed(digits)
  return digits > 0 ? text.replace('.', decimalMark(textLang(lang))) : text
}

/** the number as given, without rounding; only the decimal mark follows the language */
export const rawNum = (lang: Lang, value: number): string => String(value).replace('.', decimalMark(textLang(lang)))

const two = (n: number) => String(n).padStart(2, '0')
/**
 * 12/2 14:00. Day and month order and separators follow the language (2.12. 14:00); time is 24-hour in every language.
 * Korean keeps month/day as the screen has always written it.
 */
export function fmtMoment(lang: Lang, ms: number): string {
  const d = new Date(ms)
  const used = textLang(lang)
  const day = used === 'ko' ? `${d.getMonth() + 1}/${d.getDate()}` : new Intl.DateTimeFormat(used, { month: 'numeric', day: 'numeric' }).format(d)
  return `${day} ${two(d.getHours())}:${two(d.getMinutes())}`
}
