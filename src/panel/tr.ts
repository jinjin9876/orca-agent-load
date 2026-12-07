// Where the panel gets its screen text. Rendering happens one pass at a time (view() sets the language when it starts), so
// the functions that build text use T() instead of passing the language around. The worker does not use this; it calls
// t(lang, …) per request.
import { DEFAULT_LANG, t, type Lang, type Vars } from '../i18n'

let current: Lang = DEFAULT_LANG
/** Sets the language later T() calls use. Called by view() and by whatever changes the language. */
export const useLang = (lang: Lang): void => {
  current = lang
}
export const currentLang = (): Lang => current
export const T = (key: string, vars?: Vars): string => t(current, key, vars)
