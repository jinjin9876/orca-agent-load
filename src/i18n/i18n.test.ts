import { assert, test } from 'orca/testing'
import { html } from '../panel/html'
import { createT, DICTS, LANG_NAMES, LANGS, nameId, pickLang, resolveLang, t, textLang, type Lang } from './index'

test('resolveLang: the user\'s choice first, then on automatic Orca\'s language, then the OS language', () => {
  assert.equal(resolveLang('auto', 'ko-KR', 'en-US'), 'ko')
  assert.equal(resolveLang('auto', 'EN', undefined), 'en')
  assert.equal(resolveLang('auto', 'zh-Hans-CN', ''), 'zh-CN')
  assert.equal(resolveLang('auto', 'zh-TW', 'fr-FR'), 'fr')
  assert.equal(resolveLang('auto', undefined, 'pt-BR'), 'en')
  assert.equal(resolveLang('de', 'ko', 'ko'), 'de')
  assert.equal(resolveLang('xx', 'ja', ''), 'ja')
})

test('resolveLang: bad input falls through to the next rule', () => {
  for (const bad of [undefined, null, 5, {}, [], '', 'xx', 'AUTO', 'x'.repeat(5000)]) {
    assert.equal(resolveLang(bad, 'fr', 'ko'), 'fr', String(bad).slice(0, 20))
  }
  assert.equal(resolveLang('auto', '', 'ko'), 'ko')
  assert.equal(resolveLang('auto', 'pt-BR', 'it'), 'it')
  assert.equal(resolveLang('auto', 'x'.repeat(5000), 'de'), 'de')
  // non-strings cause no error
  assert.equal(resolveLang('auto', 5 as unknown as string, null as unknown as string), 'en')
})

test('resolveLang: boundaries — region codes, letter case, Chinese', () => {
  assert.equal(resolveLang('auto', 'ko-KR'), 'ko')
  assert.equal(resolveLang('auto', 'ko_KR'), 'ko')
  assert.equal(resolveLang('auto', 'de-AT'), 'de')
  assert.equal(resolveLang('auto', 'zh'), 'zh-CN')
  assert.equal(resolveLang('auto', 'zh-CN'), 'zh-CN')
  assert.equal(resolveLang('auto', 'zh-SG'), 'zh-CN')
  assert.equal(resolveLang('auto', 'zh-Hans'), 'zh-CN')
  assert.equal(resolveLang('auto', 'zh-Hant-TW', 'ja'), 'ja')
  assert.equal(resolveLang('auto', 'zh-HK', 'ja'), 'ja')
  assert.equal(resolveLang('auto', 'zh-Hant', 'ja'), 'ja')
  assert.equal(resolveLang('auto', 'zh-MO', 'ja'), 'ja')
  assert.equal(resolveLang('zh-CN', 'ko'), 'zh-CN')
  assert.equal(resolveLang('auto', 'en'), 'en')
})

test('pickLang: the request\'s lang, else the stored value, else en (an old panel during an update)', () => {
  assert.equal(pickLang(undefined, null), 'en')
  assert.equal(pickLang('ko', 'de'), 'ko')
  assert.equal(pickLang(5, 'it'), 'it')
  assert.equal(pickLang(null, 'de'), 'de')
  for (const bad of ['', 'xx', 'ko-KR', {}, [], 'x'.repeat(5000)]) {
    assert.equal(pickLang(bad, 'ja'), 'ja', String(bad).slice(0, 20))
    assert.equal(pickLang(bad, bad), 'en', String(bad).slice(0, 20))
  }
  assert.equal(pickLang(undefined, { choice: 'ko' }), 'en')
})

test('every language has its own name', () => {
  assert.deepEqual([...LANGS], ['en', 'ko', 'ja', 'fr', 'de', 'es', 'it', 'zh-CN'])
  for (const lang of LANGS) assert.ok(LANG_NAMES[lang].length > 0, lang)
  assert.equal(LANG_NAMES.en, 'English')
})

const dicts: Partial<Record<Lang, Record<string, string>>> = {
  en: { hi: 'Hi {name}', 'items.one': '{n} item', 'items.other': '{n} items', only: 'only en', cur: 'a {x} b' },
  ko: { hi: '{name}님', 'items.other': '{n}개', cur: '{x}' }
}
const tt = createT(dicts)

test('t: placeholders, plurals, fallback to English, and the key name when missing', () => {
  assert.equal(tt('en', 'hi', { name: 'A' }), 'Hi A')
  assert.equal(tt('ko', 'hi', { name: 'A' }), 'A님')
  assert.equal(tt('en', 'items', { n: 1 }), '1 item')
  assert.equal(tt('en', 'items', { n: 0 }), '0 items')
  assert.equal(tt('en', 'items', { n: 2 }), '2 items')
  assert.notEqual(tt('en', 'items', { n: 1 }), tt('en', 'items', { n: 2 }))
  assert.equal(tt('ko', 'items', { n: 1 }), '1개')
  assert.equal(tt('ko', 'only'), 'only en')
  assert.equal(tt('fr', 'hi', { name: 'B' }), 'Hi B')
  assert.equal(tt('en', 'no.such.key'), 'no.such.key')
})

test('t: a { inside a value stays, and a missing value leaves the placeholder', () => {
  assert.equal(tt('en', 'hi', { name: '{n}' }), 'Hi {n}')
  assert.equal(tt('en', 'hi', { name: '{name}' }), 'Hi {name}')
  assert.equal(tt('en', 'hi', {}), 'Hi {name}')
  assert.equal(tt('en', 'hi'), 'Hi {name}')
  assert.equal(tt('en', 'cur', { x: '$&' }), 'a $& b')
  assert.equal(tt('en', 'hi', { name: 5 }), 'Hi 5')
  // using built-in object property names as placeholders does not break
  assert.equal(createT({ en: { k: '{constructor} {toString}' } })('en', 'k', {}), '{constructor} {toString}')
})

test('t: calling different languages in turn on one dictionary does not mix answers', async () => {
  const out = await Promise.all(
    (['en', 'ko', 'en', 'ko'] as const).map(async (lang, i) => {
      await Promise.resolve()
      return tt(lang, 'hi', { name: String(i) })
    })
  )
  assert.deepEqual(out, ['Hi 0', '1님', 'Hi 2', '3님'])
})

test('the real t has English common text', () => {
  assert.equal(t('en', 'common.seconds', { n: 5 }), '5s')
  assert.equal(t('ko', 'common.seconds', { n: 5 }), '5초')
})

test('nameId: the same row name matches in any language; names with values only when the value is equal', () => {
  for (const key of ['gradleBuild', 'gradleDaemon', 'xcodebuild', 'godotExport', 'emulatorAndroid', 'headlessChrome']) {
    assert.equal(nameId(t('en', `controls.name.${key}`)), nameId(t('ko', `controls.name.${key}`)), key)
  }
  assert.equal(nameId(t('en', 'controls.name.emulatorNamed', { name: 'Pixel 8' })), nameId(t('ko', 'controls.name.emulatorNamed', { name: 'Pixel 8' })))
  assert.notEqual(nameId(t('en', 'controls.name.emulatorNamed', { name: 'Pixel 8' })), nameId(t('ko', 'controls.name.emulatorNamed', { name: 'Pixel 9' })))
  // names without a value come first
  assert.equal(nameId('Android emulator'), 'controls.name.emulatorAndroid')
  assert.notEqual(nameId(t('en', 'controls.name.emulatorNamed', { name: 'x' })), nameId(t('en', 'controls.name.simulatorNamed', { name: 'x' })))
})

test('nameId: text that is not a row name stays, even with regex characters', () => {
  for (const text of ['app/job', 'a.b(c)[d]*', '']) assert.equal(nameId(text).includes('controls.name.'), false, text)
  assert.equal(nameId('app/job'), 'app/job')
  assert.notEqual(nameId('Gradle build'), nameId('Gradle builds'))
})

test('textLang: all eight languages have dictionaries, so the chosen one is used', () => {
  for (const lang of LANGS) {
    assert.ok(DICTS[lang], `${lang} dictionary`)
    assert.equal(textLang(lang), lang, lang)
  }
})

test('row names of all languages never collide: turning a name into a key always gives its own key', () => {
  const names = Object.keys(DICTS.en ?? {}).filter((key) => key.startsWith('controls.name.'))
  assert.ok(names.length >= 8, `${names.length} names`)
  for (const lang of LANGS) {
    for (const key of names) {
      const open = /\{name\}/.test(DICTS.en?.[key] ?? '')
      assert.equal(nameId(t(lang, key, { name: 'Pixel 8' })), open ? `${key}\u0000Pixel 8` : key, `${lang} ${key}`)
    }
  }
})

test('angle brackets and quotes in translations show as text (not tags)', () => {
  const evil = createT({ en: { k: '<b>"x"</b> & \'y\' {n}' } })
  const out = html`<p>${evil('en', 'k', { n: '<i>' })}</p>`.text
  assert.equal(out, '<p>&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; &#39;y&#39; &lt;i&gt;</p>')
})

test('t: plurals of a language without a dictionary follow English rules (since the text is English)', () => {
  // French treats 0 as singular and Japanese is always other; applying that to English text gives '0 item', '1 items'.
  assert.equal(tt('fr', 'items', { n: 0 }), '0 items')
  assert.equal(tt('fr', 'items', { n: 1 }), '1 item')
  assert.equal(tt('ja', 'items', { n: 1 }), '1 item')
  assert.equal(tt('ja', 'items', { n: 2 }), '2 items')
  assert.equal(tt('zh-CN', 'items', { n: 1 }), '1 item')
  // languages with a dictionary use their own rules
  assert.equal(tt('ko', 'items', { n: 1 }), '1개')
})

test('English controls.note.applies is grammatical even with an uncountable row name', () => {
  for (const name of ['Gradle build', 'app/job', 'Pixel 8 emulator']) {
    assert.equal(t('en', 'controls.note.applies', { n: 3, name }), `Applies to all 3 processes of ${name} together.`)
  }
  assert.equal(t('ko', 'controls.note.applies', { n: 3, name: 'Gradle 빌드' }), 'Gradle 빌드 3개에 함께 적용돼요.')
})

// keys that must not show a plural form for one; 0 is singular in French
test('a count of one gives the singular text', () => {
  const one: [Lang, string, string][] = [
    ['en', 'space.panel.doneLine', 'Removed 1 item and freed 2GB.'],
    ['de', 'space.panel.doneLine', 'Entferntes Element: 1. Frei geworden: 2GB.'],
    ['es', 'space.panel.doneLine', 'Elemento eliminado: 1. Espacio liberado: 2GB.'],
    ['fr', 'space.panel.doneLine', 'Élément supprimé : 1. Espace libéré : 2GB.'],
    ['it', 'space.panel.doneLine', 'Elemento rimosso: 1. Spazio liberato: 2GB.'],
    ['en', 'space.panel.sumGo', '1 can go'],
    ['es', 'space.panel.sumGo', '1 eliminable'],
    ['es', 'space.panel.sumKeep', '1 conservado'],
    ['fr', 'space.panel.sumGo', 'Supprimable : 1'],
    ['fr', 'space.panel.sumKeep', 'Conservé : 1'],
    ['it', 'space.panel.sumGo', 'Rimovibile: 1'],
    ['it', 'space.panel.sumKeep', 'Mantenuto: 1'],
    ['de', 'space.panel.whyMore', '1 weiterer Ort wird nicht angezeigt.'],
    ['es', 'space.panel.whyMore', 'Hay 1 más que no se muestra.'],
    ['fr', 'space.panel.whyMore', '1 autre non affiché.'],
    ['it', 'space.panel.whyMore', '1 altro non è mostrato.'],
    ['de', 'space.panel.more', '1 weiteren Eintrag zeigen'],
    ['it', 'space.panel.more', 'Mostra 1 altro'],
    ['fr', 'now.task.more', 'A + 1 autre'],
    ['it', 'now.task.more', 'A + 1 altro'],
    ['fr', 'now.task.etcMore', 'A + 1 autre'],
    ['it', 'now.task.etcMore', 'A + 1 altro']
  ]
  for (const [lang, key, want] of one) assert.equal(t(lang, key, { n: 1, size: '2GB', name: 'A', list: 'A' }), want, `${lang} ${key}`)
  assert.equal(t('en', 'space.panel.doneLine', { n: 2, size: '2GB' }), 'Removed 2 items and freed 2GB.')
  assert.equal(t('en', 'space.panel.doneLine', { n: 0, size: '0' }), 'Removed 0 items and freed 0.')
  assert.equal(t('es', 'space.panel.sumGo', { n: 2 }), '2 eliminables')
  assert.equal(t('fr', 'space.panel.sumGo', { n: 0 }), 'Supprimable : 0')
  assert.equal(t('ko', 'space.panel.doneLine', { n: 1, size: '2GB' }), '1개를 지우고 2GB를 비웠어요.')
  assert.equal(t('ja', 'space.panel.sumGo', { n: 1 }), '削除可能 1')
})

test('every language calls the product by its name, Agent Load', () => {
  for (const lang of LANGS) for (const key of ['common.tab.label', 'extras.bar.tip']) assert.ok(t(lang, key, { cpu: 1, n: 1 }).includes('Agent Load'), `${lang} ${key}`)
})

test('the low disk notification names the Storage tab the way the tab itself is labelled', () => {
  for (const lang of LANGS) assert.ok(t(lang, 'extras.notice.disk.body', { free: 1, pct: 1 }).includes(t(lang, 'space.panel.tab')), lang)
})
