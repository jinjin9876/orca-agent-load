import { assert, test } from 'orca/testing'
import { hangulStrings } from './scan'

const count = (source: string) => hangulStrings(source).length

test('scan: counts only string literals containing Hangul', () => {
  assert.equal(count(`const a = '한글'`), 1)
  assert.equal(count(`const a = "한글"`), 1)
  assert.equal(count('const a = `한글`'), 1)
  assert.equal(count(`const a = '한' + "글"`), 2)
  assert.equal(count(`const a = 'abc'`), 0)
  assert.equal(count(``), 0)
})

test('scan: Hangul inside comments is not counted', () => {
  assert.equal(count(`// 한글\nconst a = 1`), 0)
  assert.equal(count(`/* 한글 */ const a = 1`), 0)
  assert.equal(count(`/**\n * 한글 '한글'\n */\nconst a = 1`), 0)
  assert.equal(count(`const a = 1 // '한글'`), 0)
  assert.equal(count(`const a = 'http://x.dev' // 한글`), 0)
})

test('scan: // and /* inside strings are not comments', () => {
  assert.equal(count(`const a = 'http://x.dev/한글'`), 1)
  assert.equal(count(`const a = "/* 한글 */"`), 1)
  assert.equal(count('const a = `//한글`'), 1)
})

test('scan: escaped quotes and other quotes', () => {
  assert.equal(count(`const a = 'it\\'s 한글'`), 1)
  assert.equal(count(`const a = "say \\"한글\\""`), 1)
  assert.equal(count(`const a = "it's" + '한글'`), 1)
  assert.equal(count(`const a = '"' + "한글"`), 1)
  assert.equal(count(`const a = '\\\\'; const b = '한글'`), 1)
})

test('scan: template text and the strings inside ${ } are read separately', () => {
  assert.equal(count('const a = `${x}한글`'), 1)
  assert.equal(count('const a = `abc ${x} def`'), 0)
  assert.equal(count('const a = `${x ? \'한글\' : "b"}`'), 1)
  assert.equal(count('const a = `${`한글`}`'), 1)
  assert.equal(count('const a = `a${`b${`한글`}`}c`'), 1)
  // each text piece split by ${ } is counted
  assert.equal(count('const a = `한${x}글`'), 2)
  assert.equal(count('const a = `${ {k: 1}.k }한글`'), 1)
  assert.equal(count('const a = `${x /* 한글 */}`'), 0)
  assert.equal(count('const a = `${fn(\'a\', `b`)}`'), 0)
})

test('scan: regex literals are not strings, and are told apart from division', () => {
  assert.equal(count(`const ok = /[가-힣]/.test(x)`), 0)
  assert.equal(count(`const a = x.replace(/'한글'/g, '')`), 0)
  assert.equal(count(`const a = b / 2; const c = '한글'`), 1)
  assert.equal(count(`const a = (b + c) / 2 / 3; const d = '한글'`), 1)
  assert.equal(count(`const a = /[/]'/.test(x); const d = '한글'`), 1)
  assert.equal(count(`if (x) /한글/.test(y)`), 0)
  assert.equal(count(`return /한글/u.test(y)`), 0)
})

test('scan: returns line numbers', () => {
  assert.deepEqual(hangulStrings(`a\n// 한\nconst b = '글'\n`).map((h) => h.line), [3])
})

test('scan: unterminated strings do not hang', () => {
  assert.equal(count(`const a = '한글`), 1)
  assert.equal(count('const a = `한글'), 1)
  assert.equal(count(`/* 한글`), 0)
})
