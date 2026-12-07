// Text rules over the whole repository: no Hangul left in code, language files agree on keys, and the keys the code uses exist.
import { readdir, readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { DICTS, LANGS, type Lang } from './index'
import { hangulStrings, literals } from './scan'

const SRC = fileURLToPath(new URL('..', import.meta.url))

/** .ts files under src (not tests or declarations). Fixtures, Korean text (i18n/ko) and language names are not screen text. */
async function sources(dir = SRC): Promise<string[]> {
  const out: string[] = []
  for (const name of await readdir(dir)) {
    const path = `${dir}/${name}`
    if ((await stat(path)).isDirectory()) {
      if (path.endsWith('/i18n/ko') || path.endsWith('/fixtures')) continue
      out.push(...(await sources(path)))
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts') && !path.endsWith('/i18n/names.ts')) out.push(path)
  }
  return out.sort()
}

/** the key without its plural suffix (.one .other and so on) */
const baseKey = (key: string) => key.replace(/\.(zero|one|two|few|many|other)$/, '')
const placeholders = (text: string) => [...text.matchAll(/\{([A-Za-z_]\w*)\}/g)].map((m) => m[1]).sort()

export async function hangulLiterals(): Promise<string[]> {
  const found: string[] = []
  for (const path of await sources()) {
    for (const hit of hangulStrings(await readFile(path, 'utf8'))) found.push(`${path.slice(SRC.length)}:${hit.line} ${hit.text.slice(0, 40)}`)
  }
  return found
}

/**
 * Compares one language's dictionary with English: every English key (plurals by that language's categories), no key absent in
 * English, no empty text, same placeholder names with {n} not missing, plural suffixes of that language, no angle brackets.
 */
export function langProblems(lang: Lang): string[] {
  const problems: string[] = []
  const en = DICTS.en ?? {}
  const dict = DICTS[lang]
  if (!dict) return [`${lang}: no dictionary`]
  const cats = new Set<string>(new Intl.PluralRules(lang).resolvedOptions().pluralCategories)
  // Plural families: those with both X.one and X.other in English. An unpaired .other such as 'common.other' is just a key name.
  const families = new Set(Object.keys(en).filter((k) => k.endsWith('.one') && `${baseKey(k)}.other` in en).map(baseKey))
  const want = new Set<string>()
  for (const key of Object.keys(en)) {
    const base = baseKey(key)
    if (!families.has(base) || key === base || !/\.(one|other)$/.test(key)) want.add(key)
    else {
      // a language with one category needs only X or X.other (ko uses X); others must have X.other
      want.add(`${base}.other` in dict || !(base in dict) ? `${base}.other` : base)
      if (cats.has('one')) want.add(`${base}.one`)
    }
  }
  for (const key of want) if (!(key in dict)) problems.push(`${lang}: missing key ${key}`)
  for (const [key, text] of Object.entries(dict)) {
    const base = baseKey(key)
    const family = families.has(base)
    if (!family && !(key in en)) problems.push(`${lang}: key not in English ${key}`)
    if (family && key !== base && !cats.has(key.slice(base.length + 1))) problems.push(`${lang}: ${key} is a plural category ${lang} does not have`)
    if (text.trim() === '') {
      problems.push(`${lang}: empty text ${key}`)
      continue
    }
    const source = family ? en[`${base}.other`] : en[key]
    if (source !== undefined && placeholders(source).join() !== placeholders(text).join()) problems.push(`${lang}: ${key} placeholders differ from English`)
    if (/[<>]/.test(text)) problems.push(`${lang}: ${key} has angle brackets`)
    if (lang !== 'ko' && /[ᄀ-ᇿ㄰-㆏가-힯]/.test(text)) problems.push(`${lang}: ${key} has Hangul`)
  }
  return problems
}

/** every language that needs a dictionary (English is the reference and not compared with itself) */
export function keysMatch(): string[] {
  const problems: string[] = []
  for (const text of Object.values(DICTS.en ?? {})) if (text.trim() === '') problems.push('en: empty text')
  for (const lang of LANGS) if (lang !== 'en') problems.push(...langProblems(lang))
  return problems
}

/** are key-shaped strings (area.name) in code present in the English dictionary */
export async function missingKeys(): Promise<string[]> {
  const en = DICTS.en ?? {}
  const bases = new Set(Object.keys(en).map(baseKey))
  const column = new RegExp(`^(${COLUMNS.join('|')})\\.[A-Za-z0-9_.-]+$`)
  const missing: string[] = []
  for (const path of await sources()) {
    for (const hit of literals(await readFile(path, 'utf8'))) {
      if (column.test(hit.text) && !REQUEST_NAMES.has(hit.text) && !bases.has(baseKey(hit.text))) missing.push(`${path.slice(SRC.length)}:${hit.line} ${hit.text}`)
    }
  }
  return missing
}
/** key-shaped strings that are names of requests the panel makes to the worker (src/protocol.ts) */
const REQUEST_NAMES = new Set(['setup.plan', 'setup.run', 'space.get', 'space.scan', 'space.cancel', 'space.plan', 'space.planWait', 'space.run', 'space.reveal', 'space.progress', 'space.result', 'space.done', 'space.busy'])
/** area names of language files; add new ones here */
const COLUMNS = ['common', 'now', 'wait', 'work', 'setup', 'space', 'controls', 'help', 'err', 'extras']

test('there are no strings containing Hangul in the code (panel and worker)', async () => {
  const found = await hangulLiterals()
  assert.deepEqual(found.slice(0, 15), [], `${found.length} found`)
})

test('all eight dictionaries exist and match English in keys, placeholders and plurals', () => {
  assert.deepEqual(Object.keys(DICTS).sort(), [...LANGS].sort())
  const problems = keysMatch()
  assert.deepEqual(problems.slice(0, 20), [], `${problems.length} problems`)
})

test('the key check itself: recognises missing keys, placeholders and absent plural categories', () => {
  const real = DICTS.de
  assert.ok(real)
  try {
    const mutable = DICTS as Record<string, Record<string, string>>
    const copy = { ...real }
    delete copy['common.cores']
    delete copy['common.otherProjects.one']
    copy['common.ago.past'] = 'vor Zeit'
    copy['common.tab.waiting.few'] = 'x {n}'
    copy['common.noName'] = '  '
    copy['common.loading'] = '<b>…</b>'
    mutable.de = copy
    const found = langProblems('de').join('\n')
    for (const want of ['missing key common.cores', 'missing key common.otherProjects.one', 'common.ago.past placeholders', 'common.tab.waiting.few is a plural category de', 'empty text common.noName', 'common.loading has angle brackets']) assert.ok(found.includes(want), want)
  } finally {
    ;(DICTS as Record<string, unknown>).de = real
  }
})

test('every key the code uses is in the English dictionary', async () => {
  assert.deepEqual(await missingKeys(), [])
})

test('the key check itself: recognises a wrong dictionary', () => {
  const en = DICTS.en
  assert.ok(en && Object.keys(en).length > 0)
  assert.ok(Object.keys(en).every((key) => COLUMNS.includes(key.split('.')[0])), 'a key whose area name is not in COLUMNS')
})
