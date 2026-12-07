// Choosing the language: reading the stored value, drawing the menu, opening, closing and keyboard, and syncing with storage
// (two panels, own writes, failed saves).
import { assert, test } from 'orca/testing'
import { LANG_NAMES, LANGS, t, type Lang } from '../i18n'
import { AT, busy, waits } from '../fixtures/screens'
import { noControls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { choiceValue, createLang, MENU, noLang, readChoice, type LangState } from './lang'
import { noOrder } from './plan'
import { noSetup } from './setup'
import { useLang } from './tr'
import { view, type State } from './view'

const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false,
  ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const screen = (more?: Partial<State>) => view(state(more)).text
const menuOf = (more?: Partial<State>) => screen({ langOpen: true, ...more }).match(/<div class="lang-menu"[^>]*>[\s\S]*?<\/div>/)?.[0] ?? null
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'")

// ── reading the stored value ──────────────

test('reading: valid values stay, any broken value is automatic', () => {
  assert.equal(readChoice({ choice: 'ko' }), 'ko')
  assert.equal(readChoice({ choice: 'auto' }), 'auto')
  for (const lang of LANGS) assert.equal(readChoice({ choice: lang }), lang)
  assert.equal(readChoice({ choice: 'ja', extra: 1 }), 'ja')
  const broken: unknown[] = [
    null, undefined, [], ['ko'], 'ko', 'auto', 5, true, {}, { choice: 5 }, { choice: null }, { choice: ['ko'] }, { choice: { ko: 1 } },
    { choice: 'xx' }, { choice: 'KO' }, { choice: 'zh-cn' }, { choice: ' ko' }, { choice: '' }, { choice: 'ko'.repeat(100_000) }, { Choice: 'ko' }
  ]
  for (const value of broken) assert.equal(readChoice(value), 'auto', JSON.stringify(value)?.slice(0, 40))
})

test('the stored shape is { choice }, and menu rows are automatic and every language', () => {
  assert.deepEqual(choiceValue('auto'), { choice: 'auto' })
  assert.deepEqual(choiceValue('zh-CN'), { choice: 'zh-CN' })
  assert.deepEqual([...MENU], ['auto', ...LANGS])
})

// ── drawing the menu ──────────────────────

test('a ⋯ button in the header, and no list when closed', () => {
  const closed = screen()
  assert.match(closed, /<button[^>]*data-k="lang"[^>]*data-act="lang-menu"[^>]*aria-expanded="false"/)
  assert.ok(!closed.includes('class="lang-menu"') && !closed.includes('data-act="lang-pick"'))
  assert.match(screen({ langOpen: true }), /data-k="lang"[^>]*aria-expanded="true"/)
  // beside the refresh interval (same wrapper)
  assert.match(closed, /<div class="fresh">.*data-k="every".*data-k="refresh".*data-k="lang".*<\/header>/s)
})

test('accessible names come from keys and are right in Korean and English', () => {
  for (const [lang, name] of [['ko', '언어'], ['en', 'Language']] as const) {
    assert.equal(t(lang, 'common.lang.menu'), name)
    const out = screen({ lang, langOpen: true })
    assert.match(out, new RegExp(`data-k="lang"[^>]*aria-label="${name}"`))
    assert.match(out, new RegExp(`class="lang-menu"[^>]*role="menu"[^>]*aria-label="${name}"`))
  }
})

test('1 + number of languages entries, each language written in its own name', () => {
  const out = menuOf()!
  assert.equal((out.match(/data-act="lang-pick"/g) ?? []).length, 1 + LANGS.length)
  assert.equal((out.match(/role="menuitemradio"/g) ?? []).length, 1 + LANGS.length)
  for (const lang of LANGS) {
    assert.match(out, new RegExp(`data-k="lang-pick:${lang}"[^>]*data-value="${lang}"[^>]*lang="${lang}"[^>]*>${LANG_NAMES[lang]}</button>`))
  }
  assert.match(out, /data-k="lang-pick:auto"[^>]*data-value="auto"/)
  // no button inside a button
  for (const part of out.split('<button').slice(1)) assert.ok(part.includes('</button>'), part)
})

test('the automatic row names the current Orca language (Korean and English)', () => {
  assert.ok(plain(menuOf({ lang: 'ko', langAuto: 'de' })!).includes('|자동(Orca 따름: Deutsch)|'), menuOf({ lang: 'ko', langAuto: 'de' })!)
  assert.ok(plain(menuOf({ lang: 'en', langAuto: 'ko' })!).includes('|Auto (follows Orca: 한국어)|'), menuOf({ lang: 'en', langAuto: 'ko' })!)
  assert.ok(plain(menuOf({ lang: 'en', langAuto: 'zh-CN' })!).includes('Orca: 简体中文'))
})

test('only the chosen one is marked (aria-checked) and only it is tabbable', () => {
  for (const choice of MENU) {
    const out = menuOf({ langChoice: choice })!
    assert.equal((out.match(/aria-checked="true"/g) ?? []).length, 1, choice)
    assert.match(out, new RegExp(`data-k="lang-pick:${choice}"[^>]*aria-checked="true"[^>]*tabindex="0"`))
    assert.equal((out.match(/tabindex="0"/g) ?? []).length, 1, choice)
    assert.equal((out.match(/aria-checked="false"[^>]*tabindex="-1"/g) ?? []).length, LANGS.length, choice)
  }
})

test('not a group that chooses just by arrowing (radiogroup, tablist)', () => {
  const out = menuOf()!
  assert.ok(!/radiogroup|tablist|role="radio"/.test(out))
})

test('no key names on English or Korean screens, and Hangul only on Korean', () => {
  const ko = plain(menuOf({ lang: 'ko' })!)
  const en = plain(menuOf({ lang: 'en' })!)
  for (const out of [ko, en]) assert.ok(!/common\.lang/.test(out), out)
  assert.ok(/자동/.test(ko) && !/자동/.test(en))
  assert.ok(/Auto/.test(en) && !/Auto/.test(ko))
})

// ── syncing with storage ──────────────────

/** A fake storage that notifies subscribers on writes. delay sets arrival order; failSet and failGet make failures. */
class Store {
  data = new Map<string, unknown>()
  listeners: ((change: { key: string }) => void)[] = []
  sets: [string, unknown][] = []
  gets: string[] = []
  failSet = false
  failGet = false
  delays: number[] = []
  get = async (key: string): Promise<unknown> => {
    this.gets.push(key)
    await new Promise((r) => setTimeout(r, 0))
    if (this.failGet) throw new Error('cannot read')
    return this.data.has(key) ? structuredClone(this.data.get(key)) : null
  }
  set = async (key: string, value: unknown): Promise<void> => {
    this.sets.push([key, value])
    await new Promise((r) => setTimeout(r, this.delays.shift() ?? 0))
    if (this.failSet) throw new Error('cannot write')
    this.data.set(key, structuredClone(value))
    for (const listener of this.listeners) listener({ key })
  }
  onDidChange = (listener: (change: { key: string }) => void) => {
    this.listeners.push(listener)
    return { dispose: () => void (this.listeners = this.listeners.filter((l) => l !== listener)) }
  }
  /** something written elsewhere (another panel or the worker) */
  put(key: string, value: unknown): void {
    this.data.set(key, value)
    for (const listener of this.listeners) listener({ key })
  }
}
const settle = async (ms = 30) => void (await new Promise((r) => setTimeout(r, ms)))

/** One panel: state, storage and notice records. auto is this panel's Orca language. */
function panel(store: Store, auto: Lang = 'en') {
  const s: LangState & { lang: Lang } = { ...noLang, langAuto: auto, lang: auto }
  const events: { lang: Lang; refetch: boolean }[] = []
  const focused: string[] = []
  let renders = 0
  const lang = createLang({
    state: s,
    storage: store,
    auto: () => auto,
    render: () => void renders++,
    focus: (key) => void focused.push(key),
    changed: (refetch) => void events.push({ lang: s.lang, refetch })
  })
  store.onDidChange(({ key }) => lang.onChange(key))
  return { s, lang, events, focused, renders: () => renders }
}

test('on open: uses the stored language and also writes it to langResolved', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ko' })
  const p = panel(store, 'en')
  await p.lang.load()
  assert.deepEqual([p.s.lang, p.s.langChoice], ['ko', 'ko'])
  assert.deepEqual(store.data.get('langResolved'), 'ko')
  // reading on open only causes a redraw and does not call changed: the caller draws it all at once
  assert.deepEqual(p.events, [])
})

test('on open: without a stored value it is automatic (Orca\'s language), and langResolved is written', async () => {
  const store = new Store()
  const p = panel(store, 'de')
  await p.lang.load()
  assert.deepEqual([p.s.lang, p.s.langChoice], ['de', 'auto'])
  assert.equal(store.data.get('langResolved'), 'de')
  assert.ok(!store.data.has('lang'), 'lang is not written unless chosen')
})

test('on open: a broken stored value counts as automatic', async () => {
  for (const broken of [[], 'ko', { choice: 5 }, { choice: 'xx' }, { choice: 'ko'.repeat(5000) }, null]) {
    const store = new Store()
    store.data.set('lang', broken)
    const p = panel(store, 'ja')
    await p.lang.load()
    assert.deepEqual([p.s.lang, p.s.langChoice], ['ja', 'auto'], JSON.stringify(broken)?.slice(0, 30))
  }
})

test('on open: unreadable storage still renders and overwrites nothing', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ko' })
  store.failGet = true
  const p = panel(store, 'en')
  await p.lang.load()
  assert.deepEqual([p.s.lang, p.s.langChoice], ['en', 'auto'])
  assert.deepEqual(store.sets, [])
})

test('on open: failing to write is no error', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'fr' })
  store.failSet = true
  const p = panel(store, 'en')
  await p.lang.load()
  assert.equal(p.s.lang, 'fr')
})

test('choosing changes and notifies at once, saves, and handles its own change only once', async () => {
  const store = new Store()
  const p = panel(store, 'en')
  await p.lang.load()
  store.sets.length = 0
  p.lang.toggle()
  p.lang.pick('ko')
  // already changed before storage answers
  assert.deepEqual([p.s.lang, p.s.langChoice, p.s.langOpen], ['ko', 'ko', false])
  assert.deepEqual(p.events, [{ lang: 'ko', refetch: true }])
  await settle()
  assert.deepEqual(store.sets, [['lang', { choice: 'ko' }], ['langResolved', 'ko']])
  // my two writes coming back are not handled again
  assert.equal(p.events.length, 1)
  assert.deepEqual([p.s.lang, p.s.langChoice], ['ko', 'ko'])
})

test('back to automatic: lang is { choice: auto } and langResolved Orca\'s language', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ja' })
  const p = panel(store, 'fr')
  await p.lang.load()
  p.lang.toggle()
  p.lang.pick('auto')
  await settle()
  assert.deepEqual([p.s.lang, p.s.langChoice], ['fr', 'auto'])
  assert.deepEqual([store.data.get('lang'), store.data.get('langResolved')], [{ choice: 'auto' }, 'fr'])
})

test('choosing the current one only closes without saving; unknown values are ignored', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ko' })
  const p = panel(store, 'en')
  await p.lang.load()
  store.sets.length = 0
  p.lang.toggle()
  p.lang.pick('ko')
  assert.equal(p.s.langOpen, false)
  for (const bad of ['xx', '', '__proto__', 'KO', 'constructor']) {
    p.lang.toggle()
    p.lang.pick(bad)
    assert.deepEqual([p.s.langOpen, p.s.langChoice], [true, 'ko'], bad)
    p.lang.close(false)
  }
  await settle()
  assert.deepEqual([store.sets, p.events], [[], []])
})

test('choosing the same language as Orca\'s does not reread since the text is the same', async () => {
  const store = new Store()
  const p = panel(store, 'ko')
  await p.lang.load()
  p.lang.toggle()
  p.lang.pick('ko')
  assert.deepEqual([p.s.langChoice, p.events], ['ko', [{ lang: 'ko', refetch: false }]])
  await settle()
  assert.deepEqual(store.data.get('lang'), { choice: 'ko' })
})

test('a failed save keeps the chosen language (no revert)', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ko' })
  const p = panel(store, 'en')
  await p.lang.load()
  store.failSet = true
  p.lang.toggle()
  p.lang.pick('ja')
  await settle()
  assert.deepEqual([p.s.lang, p.s.langChoice], ['ja', 'ja'])
  assert.deepEqual(store.data.get('lang'), { choice: 'ko' })
  // can be chosen again later
  store.failSet = false
  p.lang.toggle()
  p.lang.pick('de')
  await settle()
  assert.deepEqual([p.s.lang, store.data.get('lang'), store.data.get('langResolved')], ['de', { choice: 'de' }, 'de'])
})

test('choosing quickly several times keeps the last one, and saving ends with it too', async () => {
  const store = new Store()
  const p = panel(store, 'en')
  await p.lang.load()
  for (const pick of ['ko', 'ja', 'fr']) {
    p.lang.toggle()
    p.lang.pick(pick)
  }
  await settle(80)
  assert.deepEqual([p.s.lang, store.data.get('lang'), store.data.get('langResolved')], ['fr', { choice: 'fr' }, 'fr'])
  assert.deepEqual(p.events.map((e) => e.lang), ['ko', 'ja', 'fr'])
})

test('follows a change made elsewhere without writing again; other key changes are not even read', async () => {
  const store = new Store()
  const p = panel(store, 'en')
  await p.lang.load()
  // count only after the notice of my own langResolved write on open has arrived and been read
  await settle()
  store.sets.length = 0
  store.gets.length = 0
  store.put('view', { tab: 'wait' })
  store.put('projectBots', [])
  await settle()
  assert.deepEqual(store.gets, [])
  store.put('lang', { choice: 'de' })
  store.put('langResolved', 'de')
  await settle()
  assert.deepEqual([p.s.lang, p.s.langChoice, p.events], ['de', 'de', [{ lang: 'de', refetch: true }]])
  assert.deepEqual(store.sets, [])
})

test('a value broken or removed elsewhere counts as automatic', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ko' })
  const p = panel(store, 'ja')
  await p.lang.load()
  store.put('lang', ['ko'])
  await settle()
  assert.deepEqual([p.s.lang, p.s.langChoice], ['ja', 'auto'])
  store.put('lang', { choice: 'it' })
  await settle()
  assert.equal(p.s.lang, 'it')
  store.data.delete('lang')
  store.listeners.forEach((l) => l({ key: 'lang' }))
  await settle()
  assert.deepEqual([p.s.lang, p.s.langChoice], ['ja', 'auto'])
})

test('a mismatched langResolved is corrected (so the worker does not write in the old language)', async () => {
  const store = new Store()
  const p = panel(store, 'en')
  await p.lang.load()
  store.put('lang', { choice: 'es' })
  store.put('langResolved', 'ko')
  await settle()
  assert.equal(p.s.lang, 'es')
  assert.equal(store.data.get('langResolved'), 'es')
})

test('two panels choosing different languages: the last save wins and both follow', async () => {
  for (const delays of [[], [5, 0, 0, 0], [0, 5, 0, 0], [8, 8, 0, 0], [0, 0, 10, 0], [0, 3, 6, 9]]) {
    const store = new Store()
    store.delays = [...delays]
    const a = panel(store, 'en')
    const b = panel(store, 'en')
    await Promise.all([a.lang.load(), b.lang.load()])
    store.delays = [...delays]
    store.sets.length = 0
    a.lang.toggle()
    a.lang.pick('ja')
    b.lang.toggle()
    b.lang.pick('fr')
    // right after choosing, each shows its own
    assert.deepEqual([a.s.lang, b.s.lang], ['ja', 'fr'])
    await settle(120)
    const stored = readChoice(store.data.get('lang'))
    assert.ok(stored === 'ja' || stored === 'fr', String(stored))
    assert.deepEqual([a.s.lang, b.s.lang, a.s.langChoice, b.s.langChoice], [stored, stored, stored, stored], JSON.stringify(delays))
    assert.equal(store.data.get('langResolved'), stored, `lang and langResolved agree ${JSON.stringify(delays)}`)
  }
})

test('a late read from opening does not override a choice made meanwhile', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ko' })
  const p = panel(store, 'en')
  const loading = p.lang.load()
  p.lang.toggle()
  p.lang.pick('de')
  await loading
  await settle()
  assert.deepEqual([p.s.lang, store.data.get('lang')], ['de', { choice: 'de' }])
})

// ── opening, closing and keyboard ──────────

test('pressing opens and focuses the choice; again closes and focuses the button', async () => {
  const store = new Store()
  store.data.set('lang', { choice: 'ja' })
  const p = panel(store, 'en')
  await p.lang.load()
  p.lang.toggle()
  assert.deepEqual([p.s.langOpen, p.focused], [true, ['lang-pick:ja']])
  p.lang.toggle()
  assert.deepEqual([p.s.langOpen, p.focused.at(-1)], [false, 'lang'])
  assert.equal(p.lang.close(true), false)
})

test('Esc closes only when open and returns focus to the button', async () => {
  const p = panel(new Store(), 'en')
  assert.equal(p.lang.close(true), false)
  p.lang.toggle()
  assert.equal(p.lang.close(true), true)
  assert.deepEqual([p.s.langOpen, p.focused.at(-1)], [false, 'lang'])
  p.lang.toggle()
  assert.equal(p.lang.close(false), true)
  assert.equal(p.focused.at(-1), 'lang-pick:auto')
})

test('choosing from a closed list is ignored', async () => {
  const p = panel(new Store(), 'en')
  p.lang.pick('ko')
  assert.deepEqual([p.s.langChoice, p.events], ['auto', []])
})

test('keyboard: down or up on the closed button opens; arrows, Home and End move in the list', async () => {
  const p = panel(new Store(), 'en')
  assert.equal(p.lang.key('lang', 'ArrowLeft'), false)
  assert.equal(p.lang.key('lang', 'Enter'), false)
  assert.equal(p.lang.key('lang', 'ArrowDown'), true)
  assert.deepEqual([p.s.langOpen, p.focused.at(-1)], [true, 'lang-pick:auto'])
  const order = MENU
  assert.equal(p.lang.key('lang-pick:auto', 'ArrowDown'), true)
  assert.equal(p.focused.at(-1), `lang-pick:${order[1]}`)
  assert.equal(p.lang.key('lang-pick:ko', 'ArrowUp'), true)
  assert.equal(p.focused.at(-1), 'lang-pick:en')
  // no further at the ends
  assert.equal(p.lang.key('lang-pick:auto', 'ArrowUp'), true)
  assert.equal(p.focused.at(-1), 'lang-pick:auto')
  assert.equal(p.lang.key(`lang-pick:${order.at(-1)}`, 'ArrowDown'), true)
  assert.equal(p.focused.at(-1), `lang-pick:${order.at(-1)}`)
  assert.equal(p.lang.key('lang-pick:ko', 'End'), true)
  assert.equal(p.focused.at(-1), `lang-pick:${order.at(-1)}`)
  assert.equal(p.lang.key('lang-pick:ko', 'Home'), true)
  assert.equal(p.focused.at(-1), 'lang-pick:auto')
  // moving alone does not choose; other keys are not handled
  assert.deepEqual([p.s.langChoice, p.events], ['auto', []])
  assert.equal(p.lang.key('lang-pick:ko', 'ArrowRight'), false)
  assert.equal(p.lang.key('lang-pick:ko', 'a'), false)
  assert.equal(p.lang.key('lang-pick:nope', 'ArrowDown'), false)
  assert.equal(p.lang.key('preset', 'ArrowDown'), false)
})

test('keys carrying an item name of a closed list are not handled', async () => {
  const p = panel(new Store(), 'en')
  assert.equal(p.lang.key('lang-pick:ko', 'ArrowDown'), false)
  assert.deepEqual(p.focused, [])
})

test('after changing language the screen redraws in it (T follows the current language)', () => {
  for (const lang of ['ko', 'en'] as const) {
    useLang(lang)
    assert.ok(screen({ lang }).includes(lang === 'ko' ? '갱신 주기' : 'Refresh interval'))
  }
  useLang('ko')
})
