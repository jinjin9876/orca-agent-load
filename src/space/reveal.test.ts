// "Open in Finder" tests. The real open is never called: only the arguments a fake runner received are checked.
// Files made inside a mkdtemp folder are only read (links and files are created, and only that folder is removed in afterEach).
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import type { Exec } from '../remove'
import { OPEN, openArgs, realInspect, reveal, safePath } from './reveal'

const PREFIX = `${tmpdir()}/rm-reveal-`
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) if (dir.startsWith(PREFIX)) await rm(dir, { recursive: true })
})
async function temp() {
  const root = await mkdtemp(PREFIX)
  dirs.push(root)
  return root
}
/** a fake Exec recording every call */
function fakeExec(code = 0) {
  const seen: { file: string; args: readonly string[] }[] = []
  const exec: Exec = async (file, args) => {
    seen.push({ file, args })
    return { code, stdout: '', stderr: '' }
  }
  return { exec, seen }
}

test('safePath: absolute paths only; empty, relative, .., control characters and overlong text are refused', () => {
  assert.equal(safePath('/Users/u/work/app'), '/Users/u/work/app')
  assert.equal(safePath('/Users/u/한글 폴더/-x'), '/Users/u/한글 폴더/-x')
  assert.equal(safePath('/Users/u/app/'), '/Users/u/app')
  for (const bad of ['', 'relative/path', '-rf', '/a/../b', '/a/./b', '/a\0b', '/a\nb', '/a\rb', `/${'x'.repeat(5000)}`, 7, null, undefined, {}]) assert.equal(safePath(bad), null, String(bad))
  assert.equal(safePath('/'), null)
})

test('openArgs: open <folder> only for a folder without an extension; app-like names, files and links use open -R (show only)', () => {
  assert.deepEqual(openArgs('/Users/u/work/app', 'dir'), ['/Users/u/work/app'])
  assert.deepEqual(openArgs('/Users/u/.npm', 'dir'), ['/Users/u/.npm'])
  assert.deepEqual(openArgs('/Users/u/-old-gone', 'dir'), ['/Users/u/-old-gone'])
  for (const name of ['Tool.app', 'Proj.xcodeproj', 'Proj.xcworkspace', 'Old.xcarchive', 'v1.2', 'x.playground', 'a.b.app', 'a..app', 'x..', 'x.', '.hidden.app', '..app', 'A.APP']) assert.deepEqual(openArgs(`/Users/u/${name}`, 'dir'), ['-R', `/Users/u/${name}`], name)
  assert.deepEqual(openArgs('/Users/u/run.sh', 'other'), ['-R', '/Users/u/run.sh'])
  assert.deepEqual(openArgs('/Users/u/link', 'link'), ['-R', '/Users/u/link'])
})

test('reveal: an existing folder runs open <folder> once through /usr/bin/open, without a shell', async () => {
  const root = await temp()
  await mkdir(`${root}/work/app`, { recursive: true })
  const f = fakeExec()
  assert.equal(await reveal(`${root}/work/app`, { exec: f.exec }), 'self')
  assert.deepEqual(f.seen, [{ file: OPEN, args: [`${root}/work/app`] }])
  assert.equal(OPEN, '/usr/bin/open')
})

test('reveal: a missing one opens the closest folder above that remains', async () => {
  const root = await temp()
  await mkdir(`${root}/work`, { recursive: true })
  const f = fakeExec()
  assert.equal(await reveal(`${root}/work/gone/deeper/still`, { exec: f.exec }), 'parent')
  assert.deepEqual(f.seen.map((c) => c.args), [[`${root}/work`]])
})

test('reveal: app-named folders, files and links are not opened, only shown in Finder (open -R)', async () => {
  const root = await temp()
  await mkdir(`${root}/Evil.app/Contents`, { recursive: true })
  await mkdir(`${root}/plain`, { recursive: true })
  await writeFile(`${root}/run.command`, '#!/bin/sh\n', { flag: 'w', mode: 0o755 })
  await symlink(`${root}/Evil.app`, `${root}/link`)
  for (const name of ['Evil.app', 'run.command', 'link']) {
    const f = fakeExec()
    assert.equal(await reveal(`${root}/${name}`, { exec: f.exec }), 'self', name)
    assert.deepEqual(f.seen.map((c) => c.args), [['-R', `${root}/${name}`]], name)
  }
  // an ordinary folder inside an app folder is just opened
  const inner = fakeExec()
  assert.equal(await reveal(`${root}/Evil.app/Contents`, { exec: inner.exec }), 'self')
  assert.deepEqual(inner.seen.map((c) => c.args), [[`${root}/Evil.app/Contents`]])
})

test('reveal: refused paths (invalid, too shallow a parent) and a failing open give null and nothing unknown is opened', async () => {
  const none = fakeExec()
  for (const bad of ['', 'relative', '/a/../b', '/a\0b']) assert.equal(await reveal(bad, { exec: none.exec }), null, bad)
  // if the only existing parent is / (depth under 2), nothing is opened
  assert.equal(await reveal('/nonexistent-rm-reveal/a/b', { exec: none.exec }), null)
  assert.deepEqual(none.seen, [])
  const root = await temp()
  const failed = fakeExec(1)
  assert.equal(await reveal(root, { exec: failed.exec }), null)
  assert.equal(failed.seen.length, 1)
  const thrown: Exec = async () => {
    throw new Error('boom')
  }
  assert.equal(await reveal(root, { exec: thrown }), null)
})

test('realInspect: tells folder, link, file and missing apart', async () => {
  const root = await temp()
  await mkdir(`${root}/d`)
  await writeFile(`${root}/f`, 'x', { flag: 'w' })
  await symlink(`${root}/d`, `${root}/l`)
  assert.deepEqual([await realInspect(`${root}/d`), await realInspect(`${root}/f`), await realInspect(`${root}/l`), await realInspect(`${root}/none`)], ['dir', 'other', 'link', null])
})
