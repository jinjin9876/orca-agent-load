// Guards that moving text into keys did not change the Korean screens: the HTML of every state is compared by sha256.
// If screen text was changed on purpose, make new values with golden('ko') of src/fixtures/golden.ts and put them in
// golden-ko.json.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { assert, test } from 'orca/testing'
import { golden } from '../fixtures/golden'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

test('Korean screens are unchanged to the character', async () => {
  const want = JSON.parse(await readFile(new URL('../fixtures/golden-ko.json', import.meta.url), 'utf8')) as Record<string, string>
  const got = golden('ko')
  assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort())
  const changed = Object.keys(want).filter((name) => sha(got[name]) !== want[name])
  assert.deepEqual(changed.slice(0, 20), [], `${changed.length} states differ`)
})

test('English screens: no key names show and every state of the Korean one is drawn', () => {
  const en = golden('en')
  const ko = golden('ko')
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ko).sort())
  // a key shape (area.name) on screen means English text is missing; attribute values (data-k and so on) are not keys
  const leaked = Object.entries(en).filter(([, html]) => /[>"' ](?:common|now|wait|work|setup|space|controls|help|err|extras)\.[a-z][A-Za-z0-9.]*[<"' ]/.test(html.replace(/ (?:data-[a-z]+|class|id|style)="[^"]*"/g, '')))
  assert.deepEqual(leaked.map(([name]) => name).slice(0, 10), [])
  const same = Object.keys(en).filter((name) => en[name] === ko[name])
  assert.ok(same.length < 5, `${same.length} states are the same in English and Korean: ${same.slice(0, 5)}`)
})

test('German screens: numbers and dates not written by the worker follow the language', () => {
  const left: string[] = []
  for (const [name, html] of Object.entries(golden('de'))) {
    const text = html
      .replace(/<svg[\s\S]*?<\/svg>/g, '')
      .replace(/ (?:data-[a-z-]+|class|id|style)="[^"]*"/g, '')
      .replace(/<[^>]*?(?:title|aria-label)="([^"]*)"[^>]*>/g, ' $1 ')
      .replace(/<[^>]*>/g, ' ')
      // the version number in a sample job name
      .replaceAll('2.0.0', '')
    for (const found of text.match(/\d\.\d(?!\d*\.)|\b\d{1,2}\/\d{1,2} \d\d:\d\d/g) ?? []) left.push(`${name}: ${found}`)
  }
  assert.deepEqual(left.slice(0, 10), [])
})
