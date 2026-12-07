import { readFile } from 'node:fs/promises'
import { assert, test } from 'orca/testing'
import { cleanChars, cleanName, NAME_MAX, repoNameOf } from './names'

test('project name cleaning matches the answers of the case file shared with the check tool (scheduler/name_cases.json)', async () => {
  const cases = JSON.parse(await readFile(new URL('../scheduler/name_cases.json', import.meta.url), 'utf8')) as { in: string; out: string }[]
  assert.ok(cases.length > 30)
  for (const c of cases) assert.equal(cleanName(c.in), c.out, JSON.stringify(c.in))
})

test('a cleaned name has no character that could split a log column and is at most 80 characters', () => {
  // the first 0x3100 characters and U+FEFF one at a time: not split by the regex \s (JS) either
  for (const code of [...Array.from({ length: 0x3100 }, (_, i) => i), 0xfeff, 0x1f600]) {
    const name = cleanName(`a${String.fromCodePoint(code)}b`)
    assert.ok(!/\s|\\/.test(name) && !/[\u0000-\u001f\u007f-\u009f]/.test(name), code.toString(16))
    assert.equal(`1 build OK 1 0 0 0 ${name} 9`.split(/\s+/).length, 9, code.toString(16))
  }
  assert.equal(Array.from(cleanChars('가'.repeat(200))).length, NAME_MAX)
})

test('repository name: .git takes the parent, repo.git is repo, a dot folder (.bare) takes the parent, others unchanged', () => {
  const cases: [string, string][] = [
    ['/x/Me/.git', 'Me'], ['/x/Me/.git/', 'Me'], ['/x/Repo.git', 'Repo'], ['/x/two.git.git', 'two.git'], ['/x/Above/.bare', 'Above'], ['/x/Above/.repo', 'Above'],
    ['/x/plain-bare', 'plain-bare'], ['/x/Me', 'Me'], ['/x/Outer/.git/modules/inner', 'inner'], ['/x/.git', 'x'], ['/.git', ''], ['/', '']
  ]
  for (const [path, want] of cases) assert.equal(repoNameOf(path), want, path)
})
