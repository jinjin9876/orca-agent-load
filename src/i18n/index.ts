// Screen text is kept under keys and the language is chosen here; the panel and the worker use the same code.
// Text files are split by area (src/i18n/<language>/<area>.ts). A missing key shows in English, and the key name if English
// lacks it too.
import { DE } from './de'
import { EN } from './en'
import { ES } from './es'
import { FR } from './fr'
import { IT } from './it'
import { JA } from './ja'
import { KO } from './ko'
import { ZH_CN } from './zh-CN'
export { LANG_NAMES } from './names'

export const LANGS = ['en', 'ko', 'ja', 'fr', 'de', 'es', 'it', 'zh-CN'] as const
export type Lang = (typeof LANGS)[number]
export const DEFAULT_LANG: Lang = 'en'
export type Dict = Readonly<Record<string, string>>
export type Vars = Readonly<Record<string, string | number>>

const isLang = (value: unknown): value is Lang => typeof value === 'string' && (LANGS as readonly string[]).includes(value)

/** A language tag such as 'ko-KR', 'EN' or 'zh-Hans-CN' to one supported language, or null. Chinese: Simplified only. */
export function matchLocale(locale: unknown): Lang | null {
  if (typeof locale !== 'string' || locale.length === 0 || locale.length > 35) return null
  const parts = locale.trim().replaceAll('_', '-').toLowerCase().split('-')
  const head = parts[0]
  if (head === 'zh') return parts.length === 1 || ['cn', 'hans', 'sg'].includes(parts[1]) ? 'zh-CN' : null
  return LANGS.find((lang) => lang.toLowerCase() === head) ?? null
}

/**
 * Decides the language: 1. the user's choice, 2. on "automatic" Orca's UI language, 3. the OS language, 4. English.
 * A choice not in the list (a broken stored value) counts as "automatic".
 */
export function resolveLang(choice: unknown, orcaLocale?: string, osLocale?: string): Lang {
  if (isLang(choice)) return choice
  return matchLocale(orcaLocale) ?? matchLocale(osLocale) ?? DEFAULT_LANG
}

/**
 * For the worker: lang sent by the request; if missing or wrong, the stored value; else English. An old panel left open with
 * a new worker causes no error.
 */
export function pickLang(input: unknown, stored: unknown): Lang {
  if (isLang(input)) return input
  if (isLang(stored)) return stored
  return DEFAULT_LANG
}

const PLACEHOLDER = /\{([A-Za-z_]\w*)\}/g
const own = (vars: Vars, name: string) => Object.prototype.hasOwnProperty.call(vars, name)
function fill(text: string, vars?: Vars): string {
  if (!vars) return text
  // Replaced in one pass: a { inside an inserted value is not expanded again.
  return text.replace(PLACEHOLDER, (whole, name: string) => (own(vars, name) ? String(vars[name]) : whole))
}

/** Builds t from a set of dictionaries. Plurals add .one, .other and so on to the key and are chosen by vars.n. */
export function createT(dicts: Partial<Record<Lang, Dict>>): (lang: Lang, key: string, vars?: Vars) => string {
  return (lang, key, vars) => {
    const n = vars && own(vars, 'n') && typeof vars.n === 'number' ? vars.n : null
    // A language without a dictionary shows English text, so plurals follow English rules too (French treats 0 as singular and
    // would give '0 item').
    const names = n === null ? [key] : [`${key}.${new Intl.PluralRules(dicts[lang] ? lang : DEFAULT_LANG).select(n)}`, `${key}.other`, key]
    for (const dict of [dicts[lang], dicts.en]) {
      if (!dict) continue
      for (const name of names) if (own(dict, name)) return fill(dict[name], vars)
    }
    return key
  }
}

export const DICTS: Readonly<Partial<Record<Lang, Dict>>> = { en: EN, ko: KO, ja: JA, fr: FR, de: DE, es: ES, it: IT, 'zh-CN': ZH_CN }
export const t = createT(DICTS)
/**
 * The language whose rules apply to the text (decimal mark, plurals, <html lang>): that language if it has a dictionary,
 * otherwise English since the text is English.
 * The menu and stored value keep the chosen language; only the rules read together with the text follow this.
 */
export const textLang = (lang: Lang): Lang => (DICTS[lang] ? lang : DEFAULT_LANG)

const escapeText = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * Keys of row names (controls.name.*). Written as a regex because a key name written as text would be read by the
 * "keys in use" check as a key missing from the dictionary.
 */
const NAME_KEY = /^controls\.name\./
let nameForms: { id: string; pattern: RegExp; open: boolean }[] | null = null
/**
 * Turns a row name (text made from controls.name.*) into a language-independent key: the same row gives the same value
 * whatever language the name was made in.
 * Names with a value, such as '{name} emulator', append that value to the key. A name matching none (a script or app name)
 * is returned as is.
 */
export function nameId(name: string): string {
  if (!nameForms) {
    const forms: { id: string; pattern: RegExp; open: boolean }[] = []
    for (const dict of Object.values(DICTS)) {
      for (const [id, text] of Object.entries(dict ?? {})) {
        if (!NAME_KEY.test(id)) continue
        const open = new RegExp(PLACEHOLDER.source).test(text)
        const source = text.split(PLACEHOLDER).map((part, i) => (i % 2 ? '(.+)' : escapeText(part))).join('')
        forms.push({ id, open, pattern: new RegExp(`^${source}$`) })
      }
    }
    // names without a value come first: 'Android emulator' is matched before '{name} emulator'
    nameForms = forms.sort((a, b) => Number(a.open) - Number(b.open))
  }
  for (const { id, pattern } of nameForms) {
    const found = pattern.exec(name)
    if (found) return found[1] === undefined ? id : `${id}\u0000${found[1]}`
  }
  return name
}
