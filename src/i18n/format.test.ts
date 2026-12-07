import { assert, test } from 'orca/testing'
import { decimalMark, fmtMoment, fmtNum, rawNum } from './format'

test('Korean and English number shapes are exactly toFixed', () => {
  const values = [0, -0, 0.05, 0.25, 0.35, 0.45, 1.005, 2.675, 9.95, 12.44, 0.049999, 1023.99, 1e-7, 123456.789, -0.04, -1.25]
  for (const lang of ['ko', 'en'] as const) {
    for (const digits of [0, 1, 2]) {
      for (const value of values) assert.equal(fmtNum(lang, value, digits), value.toFixed(digits), `${lang} ${value} ${digits}`)
    }
  }
})

test('the decimal mark follows the language', () => {
  assert.equal(decimalMark('fr'), ',')
  assert.equal(decimalMark('de'), ',')
  assert.equal(decimalMark('ja'), '.')
  assert.equal(fmtNum('ko', 2.5, 1), '2.5')
  assert.equal(fmtNum('fr', 3, 0), '3')
})

test('every language has a dictionary, so numbers use its decimal mark', () => {
  const marks: Record<string, string> = { en: '.', ko: '.', ja: '.', 'zh-CN': '.', fr: ',', de: ',', es: ',', it: ',' }
  for (const [lang, mark] of Object.entries(marks)) {
    assert.equal(fmtNum(lang as 'en', 1.5, 1), `1${mark}5`, lang)
    assert.equal(fmtNum(lang as 'en', -0.04, 1), `-0${mark}0`, lang)
    assert.equal(fmtNum(lang as 'en', 3, 0), '3', lang)
  }
})

test('a number as given keeps its digits; only the decimal mark follows the language', () => {
  assert.equal(rawNum('de', 0.9), '0,9')
  assert.equal(rawNum('fr', 12.25), '12,25')
  assert.equal(rawNum('en', 0.9), '0.9')
  assert.equal(rawNum('de', 4), '4')
  assert.equal(rawNum('de', 1200), '1200')
  assert.equal(rawNum('de', 0), '0')
})

test('dates and times: day and month order follow the language; Korean and English are month/day', () => {
  // times made in this Mac's time zone, so the same text comes out in any zone
  const at = new Date(2026, 11, 2, 14, 0).getTime()
  const midnight = new Date(2027, 0, 5, 0, 7).getTime()
  assert.equal(fmtMoment('ko', at), '12/2 14:00')
  assert.equal(fmtMoment('en', at), '12/2 14:00')
  assert.equal(fmtMoment('ko', midnight), '1/5 00:07')
  const day = (lang: string, ms: number) => new Intl.DateTimeFormat(lang, { month: 'numeric', day: 'numeric' }).format(new Date(ms))
  for (const lang of ['de', 'fr', 'es', 'it', 'ja', 'zh-CN'] as const) {
    assert.equal(fmtMoment(lang, at), `${day(lang, at)} 14:00`, lang)
    assert.equal(fmtMoment(lang, midnight), `${day(lang, midnight)} 00:07`, lang)
  }
  // really follows the language (without ICU everything would look English)
  assert.equal(fmtMoment('de', at), '2.12. 14:00')
})
