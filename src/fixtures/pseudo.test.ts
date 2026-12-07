import { assert, test } from 'orca/testing'
import { DICTS } from '../i18n'
import { pseudo, pseudoDict } from './pseudo'

test('pseudo: adds accents and lengthens vowels, leaving placeholders and symbols alone', () => {
  assert.equal(pseudo('Refresh'), 'Rééfrééšh')
  assert.equal(pseudo('{n} jobs · {time} ago…'), '{n} jóóbš · {time} áágóó…')
  assert.equal(pseudo(''), '')
  // angle brackets and quotes pass through and show as text on screen (html`` escapes them)
  assert.equal(pseudo('<b>"x"</b>'), '<b>"x"</b>')
})

test('pseudoDict: the English dictionary grows by 25 to 55% and every placeholder stays', () => {
  const en = DICTS.en!
  const fake = pseudoDict(en)
  assert.deepEqual(Object.keys(fake), Object.keys(en))
  const total = (dict: Readonly<Record<string, string>>) => Object.values(dict).reduce((n, text) => n + text.length, 0)
  const ratio = total(fake) / total(en)
  assert.ok(ratio > 1.25 && ratio < 1.55, `growth ratio ${ratio.toFixed(2)}`)
  for (const [key, text] of Object.entries(en)) {
    const want = [...text.matchAll(/\{[A-Za-z_]\w*\}/g)].map((m) => m[0]).join()
    const got = [...fake[key].matchAll(/\{[A-Za-z_]\w*\}/g)].map((m) => m[0]).join()
    assert.equal(got, want, key)
  }
})
