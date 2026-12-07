// Tests of the removal function and protected list.
// The judgement (refuse) is a pure function of text, checked with fake paths under /nonexistent. There is only one real-move
// test per branch, run only in a separate process with a mkdtemp folder as HOME (checked at start). The real orca worktree rm,
// simctl erase and npm cache clean are never called.
import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { binCandidates, clearableCache, refuse, refuseTrash, remove, type Exec, type GuardContext } from './remove'
import { ORCA } from './workers'

const HOME = '/nonexistent/home/u'
const ctx = (over: Partial<GuardContext> = {}): GuardContext => ({
  home: HOME,
  uid: 501,
  pluginDir: `${HOME}/orca/plugins/rm/1.0.0`,
  repoPaths: [`${HOME}/dev/group/app`, `${HOME}/work/other`],
  botHomes: [`${HOME}/.orca/bots/kit`],
  liveTmpNames: new Set(['-nonexistent-home-u-orca-workspaces-app-live']),
  realpath: () => null,
  sameVolume: () => true,
  ...over
})
const why = (path: string, over?: Partial<GuardContext>) => refuse(path, ctx(over))

// ───────────── refuse: bad input ─────────────

test('refuse: every oddly shaped path is refused', () => {
  for (const bad of ['', 'relative/path', '~', '~/x', `${HOME}/a/../b`, `${HOME}/a/./b`, `${HOME}/a\0b`, `${HOME}/a\nb`, `${HOME}/a\rb`, `${HOME}/a/b/`, `${HOME}//a/b`, '//nonexistent', ' '])
    assert.equal(why(bad), 'space.refuse.invalid', JSON.stringify(bad))
  for (const bad of [null, undefined, 3, {}, []]) assert.equal(refuse(bad as unknown as string, ctx()), 'space.refuse.invalid')
})

test('refuse: with an odd home nothing is removed', () => {
  for (const home of ['', '/', 'home/u', '~']) assert.equal(why(`${HOME}/a/b/c`, { home }), 'space.refuse.invalid', home)
})

test('refuse: paths differing only in case, or in Hangul NFC and NFD, are the same', () => {
  assert.equal(refuse('/USERS/U', ctx({ home: '/Users/u' })), 'space.refuse.home')
  assert.equal(refuse('/users/U/Documents/Old', ctx({ home: '/Users/u' })), null)
  assert.equal(why('/NONEXISTENT/HOME/U'), 'space.refuse.home')
  assert.equal(why('/nonexistent/HOME/u/Dev/Group/App'), 'space.refuse.repo')
  const nfd = '/nonexistent/home/u/work/한글'.normalize('NFD')
  const nfc = '/nonexistent/home/u/work/한글'.normalize('NFC')
  assert.equal(why(nfd), why(nfc))
  assert.equal(why(nfd), 'space.refuse.repo')
  // a Hangul home is the same too
  const korean = ctx({ home: '/Users/u홍길동'.normalize('NFD') })
  assert.equal(refuse('/Users/u홍길동'.normalize('NFC'), korean), 'space.refuse.home')
  assert.equal(refuse('/users/u홍길동/a/b/c'.normalize('NFC'), korean), null)
})

// ───────────── refuse: boundaries ─────────────

test('refuse: directly under home is refused, two levels down is a candidate', () => {
  assert.equal(why(HOME), 'space.refuse.home')
  assert.equal(why(`${HOME}/Documents`), 'space.refuse.home')
  assert.equal(why(`${HOME}/.npm`), 'space.refuse.home')
  assert.equal(why(`${HOME}/Library`), 'space.refuse.home')
  assert.equal(why(`${HOME}/Library/Caches`), 'space.refuse.home')
  assert.equal(why(`${HOME}/Library/Developer`), 'space.refuse.home')
  assert.equal(why(`${HOME}/Documents/old`), null)
  assert.equal(why(`${HOME}/Library/Developer/Xcode/DerivedData`), null)
  assert.equal(why(`${HOME}/Library/Caches/ms-playwright`), null)
  assert.equal(why(`${HOME}/orca/workspaces/app/feature`), null)
})

test('refuse: system folders and directly under them', () => {
  for (const p of ['/', '/Users', '/System', '/Library', '/Applications', '/private', '/private/tmp', '/private/var', '/Volumes', '/Volumes/Backup', '/Users/u2', '/private/var/folders', '/tmp/x', '/var/log', '/usr/local', '/etc/hosts'])
    assert.ok(why(p) !== null, p)
  assert.equal(why('/Applications/Xcode.app'), 'space.refuse.system')
  assert.equal(why('/System/Library/Foo'), 'space.refuse.system')
  // parents of home are refused because of home
  assert.equal(why('/nonexistent'), 'space.refuse.home')
  assert.equal(why('/nonexistent/home'), 'space.refuse.home')
})

test('refuse: directly under ~/work, registered repository originals and their parents', () => {
  assert.equal(why(`${HOME}/work/anything`), 'space.refuse.repo')
  assert.equal(why(`${HOME}/dev/group/app`), 'space.refuse.repo')
  assert.equal(why(`${HOME}/dev/group`), 'space.refuse.repo') // parent of an original
  assert.equal(why(`${HOME}/dev`), 'space.refuse.home') // already refused as directly under home
  assert.equal(why(`${HOME}/work/other`), 'space.refuse.repo')
  // folders inside a repository are not blocked by this line (a work folder may live inside; judge keeps main folders)
  assert.equal(why(`${HOME}/dev/group/app/sub/dir`), null)
  assert.equal(why(`${HOME}/dev/group/other-app`), null)
})

test('refuse: bot folders, _shared, key folders and this plugin\'s folder', () => {
  for (const p of [`${HOME}/.orca/bots`, `${HOME}/.orca/bots/kit`, `${HOME}/.orca/bots/_shared/mac-load`, `${HOME}/.orca/bots/anything/deep/er`, `${HOME}/.orca/bots/kit/x`]) assert.equal(why(p), 'space.refuse.bots', p)
  for (const key of ['.ssh', '.gnupg', '.aws', '.config/gh', '.kube', '.docker', 'Library/Keychains']) {
    // directly under home and ~/Library are refused first because of home, deeper ones because they hold keys
    assert.equal(why(`${HOME}/${key}`), key.includes('/') && key !== 'Library/Keychains' ? 'space.refuse.keys' : 'space.refuse.home', key)
    assert.equal(why(`${HOME}/${key}/inner/deep`), 'space.refuse.keys', key)
  }
  assert.equal(why(`${HOME}/orca/plugins/rm/1.0.0`), 'space.refuse.plugin')
  assert.equal(why(`${HOME}/orca/plugins/rm/1.0.0/src`), 'space.refuse.plugin')
  // if loaded from a work folder for development, that work folder (above the plugin folder) must be protected or the plugin
  // would vanish
  assert.equal(why(`${HOME}/orca/plugins/rm`), 'space.refuse.plugin')
  assert.equal(why(`${HOME}/orca/plugins`), 'space.refuse.plugin')
  assert.equal(why(`${HOME}/orca/plugins/other/1.0.0`), null)
})

test('refuse: Claude temp folders', () => {
  assert.equal(why('/private/tmp/claude-501'), 'space.refuse.claudeTmp')
  assert.equal(why('/tmp/claude-501'), 'space.refuse.claudeTmp') // /tmp is a link to /private/tmp
  assert.equal(why('/private/tmp/claude-501/s'), 'space.refuse.claudeTmp')
  assert.equal(why('/private/tmp/claude-501/s/inner'), 'space.refuse.claudeTmp')
  assert.equal(why('/private/tmp/claude-502'), 'space.refuse.claudeTmp') // another user
  assert.equal(why('/private/tmp/claude-502/-x-y'), 'space.refuse.claudeTmp')
  assert.equal(why('/private/tmp/claude-501/-x-y'), null)
  assert.equal(why('/tmp/claude-501/-x-y'), null)
  assert.equal(why('/private/tmp/claude-501/-x-y/deeper'), 'space.refuse.claudeTmp')
  assert.equal(why('/private/tmp/other'), 'space.refuse.system')
  // a live work folder's
  assert.equal(why('/private/tmp/claude-501/-nonexistent-home-u-orca-workspaces-app-live'), 'space.refuse.liveTmp')
  assert.equal(why('/PRIVATE/TMP/CLAUDE-501/-NONEXISTENT-HOME-U-ORCA-WORKSPACES-APP-LIVE'), 'space.refuse.liveTmp')
})

test('refuse: a link pointing at the protected list is refused', () => {
  const links: Record<string, string> = { [`${HOME}/x/y/link`]: HOME, [`${HOME}/x/y/botlink`]: `${HOME}/.orca/bots/kit`, [`${HOME}/x/y/ok`]: `${HOME}/x/y/ok2` }
  const realpath = (p: string) => links[p] ?? null
  assert.equal(why(`${HOME}/x/y/link`, { realpath }), 'space.refuse.home')
  assert.equal(why(`${HOME}/x/y/botlink`, { realpath }), 'space.refuse.bots')
  assert.equal(why(`${HOME}/x/y/ok`, { realpath }), null)
  // if resolving gives odd text (empty, /.nofollow/…, trailing /) we cannot tell where it points: refuse
  for (const odd of ['', '/.nofollow/Users/u/.ssh', `${HOME}/x/`, 'relative']) assert.equal(why(`${HOME}/x/y/ok`, { realpath: () => odd }), 'space.refuse.invalid', odd)
})

test('refuse: if home is a link, the resolved home is home too', () => {
  const realpath = (p: string) => (p === HOME ? '/nonexistent/real/u' : null)
  assert.equal(why('/nonexistent/real/u/Documents', { realpath }), 'space.refuse.home')
  assert.equal(why('/nonexistent/real/u/Documents/old', { realpath }), null)
})

test('refuseTrash: place shape and same volume', () => {
  const t = (path: string, over?: Partial<GuardContext>) => refuseTrash(path, ctx(over))
  assert.equal(t('/private/tmp/claude-501/-x-y'), null)
  assert.equal(t(`${HOME}/Library/Developer/Xcode/DerivedData`), null)
  assert.equal(t(`${HOME}/Library/Caches/ms-playwright`), null)
  assert.equal(t('/private/tmp/claude-501/-x-y', { sameVolume: () => false }), 'space.refuse.volume')
  assert.equal(t(`${HOME}/Library/Developer/Xcode/DerivedData`, { sameVolume: (a, b) => a === b }), 'space.refuse.volume')
  // a name not starting with - and not a fixed cache is not moved even if not protected
  assert.equal(t('/private/tmp/claude-501/plain'), 'space.refuse.notAllowed')
  assert.equal(t(`${HOME}/Documents/old`), 'space.refuse.notAllowed')
  assert.equal(t(`${HOME}/Library/Caches/other`), 'space.refuse.home') // everything in ~/Library except the two fixed places is protected
  // the protected list comes first
  assert.equal(t('/private/tmp/claude-501/s'), 'space.refuse.claudeTmp')
})

// ───────────── remove(): fake runners ─────────────

const UUID = '11111111-2222-3333-4444-555555555555'
const tree = (over: Record<string, unknown> = {}) => ({
  workspaceKind: 'git', worktreeId: `r1::${HOME}/orca/workspaces/app/feat`, repoId: 'r1', path: `${HOME}/orca/workspaces/app/feat`,
  isMainWorktree: false, worktreeInstanceId: UUID, identity: { key: `wt2:local:${UUID}`, instanceId: UUID }, ...over
})
const ps = (...trees: unknown[]) => JSON.stringify({ ok: true, result: { worktrees: trees } })

/** run: answers of orca worktree ps and find; exec: records the commands */
function fakes(options: { ps?: string; find?: string | Error; answer?: { code: number; stdout?: string; stderr?: string }; git?: (args: readonly string[]) => string | Error | undefined } = {}) {
  const ran: string[][] = []
  const execs: { file: string; args: readonly string[] }[] = []
  const run = async (file: string, args: readonly string[]) => {
    ran.push([file, ...args])
    if (file === ORCA) return options.ps ?? ps(tree())
    if (file.endsWith('/find')) {
      if (options.find instanceof Error) throw options.find
      return options.find ?? ''
    }
    const custom = options.git?.(args)
    if (custom instanceof Error) throw custom
    if (custom !== undefined) return custom
    // local branches of this repository
    if (args.includes('for-each-ref')) return ['feature/done', 'x', 'release', 'feature/Case'].map((n) => `refs/heads/${n}`).join('\n')
    return ''
  }
  const exec: Exec = async (file, args) => {
    execs.push({ file, args })
    if (args.includes('show-ref')) return { code: 0, stdout: '', stderr: '' }
    return { code: options.answer?.code ?? 0, stdout: options.answer?.stdout ?? JSON.stringify({ ok: true, result: {} }), stderr: options.answer?.stderr ?? '' }
  }
  return { run, exec, ran, execs }
}

test('work folder: only orca worktree rm with an identity selector, without --force', async () => {
  const f = fakes()
  const result = await remove({ kind: 'worktree', instanceId: UUID }, ctx(), f.run, { exec: f.exec })
  assert.deepEqual(result, { ok: true })
  assert.equal(f.execs.length, 1)
  assert.deepEqual(f.execs[0], { file: ORCA, args: ['worktree', 'rm', '--worktree', `identity:wt2:local:${UUID}`, '--json'] })
  assert.ok(!f.execs[0].args.some((a) => a.startsWith('--force') || a.startsWith('--delete-branch') || a.startsWith('--run-hooks')))
})

test('work folder: not listed is already gone, duplicate ids are refused, main and protected ones are refused', async () => {
  const none = fakes({ ps: ps() })
  assert.deepEqual(await remove({ kind: 'worktree', instanceId: UUID }, ctx(), none.run, { exec: none.exec }), { ok: false, reason: 'space.remove.already' })
  const two = fakes({ ps: ps(tree(), tree({ path: `${HOME}/orca/workspaces/app/other` })) })
  assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), two.run, { exec: two.exec })).reason, 'space.remove.ambiguous')
  const main = fakes({ ps: ps(tree({ isMainWorktree: true })) })
  assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), main.run, { exec: main.exec })).reason, 'space.refuse.mainWorktree')
  const guarded = fakes({ ps: ps(tree({ path: `${HOME}/dev/group/app` })) })
  assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), guarded.run, { exec: guarded.exec })).reason, 'space.refuse.repo')
  const folder = fakes({ ps: ps(tree({ workspaceKind: 'folder-workspace' })) })
  assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), folder.run, { exec: folder.exec })).reason, 'space.remove.already')
  for (const f of [none, two, main, guarded, folder]) assert.equal(f.execs.length, 0)
})

test('work folder: orca is not called for a malformed id', async () => {
  for (const id of ['', 'x', '../..', 'a b c d e f g h', '-rf', 'id:foo', 'a'.repeat(80), 5 as unknown as string]) {
    const f = fakes()
    assert.equal((await remove({ kind: 'worktree', instanceId: id }, ctx(), f.run, { exec: f.exec })).reason, 'space.remove.unknown', String(id))
    assert.equal(f.ran.length + f.execs.length, 0)
  }
})

test('work folder: nothing is removed if the list is broken or fails', async () => {
  for (const bad of ['not json', '{"ok":false}', '{"ok":true,"result":{}}']) {
    const f = fakes({ ps: bad })
    assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), f.run, { exec: f.exec })).reason, 'space.remove.failed')
    assert.equal(f.execs.length, 0)
  }
})

test('work folder: if Orca refuses, its reason is shown verbatim', async () => {
  const f = fakes({ answer: { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'worktree_dirty', message: 'Worktree has uncommitted changes' } }) } })
  assert.deepEqual(await remove({ kind: 'worktree', instanceId: UUID }, ctx(), f.run, { exec: f.exec }), { ok: false, reason: 'space.remove.orcaRefused', detail: 'Worktree has uncommitted changes' })
  const dead = fakes({ answer: { code: 1, stdout: 'garbage', stderr: 'boom\nsecond line' } })
  assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), dead.run, { exec: dead.exec })).detail, 'boom')
})

test('work folder: nothing is removed if there are key files or they cannot be checked', async () => {
  const keyed = fakes({ find: `${HOME}/orca/workspaces/app/feat/android/release.keystore\n` })
  assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), keyed.run, { exec: keyed.exec })).reason, 'space.refuse.keyFiles')
  const slow = fakes({ find: new Error('timeout') })
  assert.equal((await remove({ kind: 'worktree', instanceId: UUID }, ctx(), slow.run, { exec: slow.exec })).reason, 'space.refuse.keyScan')
  assert.equal(keyed.execs.length + slow.execs.length, 0)
})

test('work folder: two requests for one item remove once; the second is already gone', async () => {
  const f = fakes()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const slowExec: Exec = async (file, args) => {
    await gate
    return f.exec(file, args)
  }
  const first = remove({ kind: 'worktree', instanceId: UUID }, ctx(), f.run, { exec: slowExec })
  const second = remove({ kind: 'worktree', instanceId: UUID }, ctx(), f.run, { exec: slowExec })
  release()
  const results = await Promise.all([first, second])
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true])
  assert.equal(results.find((r) => !r.ok)?.reason, 'space.remove.already')
  assert.equal(f.execs.length, 1)
})

const REPO = `${HOME}/dev/group/app`
test('branch: only git branch -d, never -D', async () => {
  const f = fakes()
  assert.deepEqual(await remove({ kind: 'branch', repoPath: REPO, name: 'feature/done' }, ctx(), f.run, { exec: f.exec }), { ok: true })
  const last = f.execs[f.execs.length - 1]
  assert.deepEqual(last.args, ['-C', REPO, 'branch', '-d', 'feature/done'])
  assert.ok(f.execs.every((e) => !e.args.includes('-D')))
})

test('branch: odd names, unregistered repositories, always-kept names and open branches are not removed', async () => {
  for (const name of ['-x', '--delete', 'a..b', 'a\0b', '', 'x'.repeat(300), 4 as unknown as string]) {
    const f = fakes()
    assert.equal((await remove({ kind: 'branch', repoPath: REPO, name }, ctx(), f.run, { exec: f.exec })).reason, 'space.remove.unknown', String(name))
    assert.equal(f.execs.length, 0)
  }
  const other = fakes()
  assert.equal((await remove({ kind: 'branch', repoPath: `${HOME}/dev/unregistered`, name: 'x' }, ctx(), other.run, { exec: other.exec })).reason, 'space.remove.unknown')
  assert.equal((await remove({ kind: 'branch', repoPath: 'relative', name: 'x' }, ctx(), other.run, { exec: other.exec })).reason, 'space.remove.unknown')
  for (const name of ['dev', 'main', 'master']) {
    const f = fakes()
    assert.equal((await remove({ kind: 'branch', repoPath: REPO, name }, ctx(), f.run, { exec: f.exec })).reason, 'space.refuse.protectedBranch', name)
    assert.equal(f.execs.length, 0)
  }
  const head = fakes({ git: (args) => (args.includes('symbolic-ref') ? 'origin/release\n' : undefined) })
  assert.equal((await remove({ kind: 'branch', repoPath: REPO, name: 'release' }, ctx(), head.run, { exec: head.exec })).reason, 'space.refuse.protectedBranch')
  const open = fakes({ git: (args) => (args.includes('worktree') ? 'worktree /x\nbranch refs/heads/feature/done\n' : undefined) })
  assert.equal((await remove({ kind: 'branch', repoPath: REPO, name: 'feature/done' }, ctx(), open.run, { exec: open.exec })).reason, 'space.refuse.checkedOut')
  assert.equal(head.execs.length + open.execs.length, 0)
})

test('branch: if git refuses it stays with the reason; names against git rules are not removed either', async () => {
  const refused = fakes({ answer: { code: 1, stderr: "error: the branch 'x' is not fully merged.\nhint: more" } })
  const result = await remove({ kind: 'branch', repoPath: REPO, name: 'x' }, ctx(), refused.run, { exec: refused.exec })
  assert.deepEqual(result, { ok: false, reason: 'space.remove.gitRefused', detail: "error: the branch 'x' is not fully merged." })
  const badRef = fakes({ git: (args) => (args.includes('check-ref-format') ? new Error('exit 1') : undefined) })
  assert.equal((await remove({ kind: 'branch', repoPath: REPO, name: 'bad name' }, ctx(), badRef.run, { exec: badRef.exec })).reason, 'space.remove.unknown')
})

test('cache: unknown ids are ignored, and a known id runs exactly one official command', async () => {
  for (const id of ['', 'nope', '../x', 'npm; rm', 'gradle', 'avd', 'claudeHistory', 7 as unknown as string]) {
    const f = fakes()
    assert.equal((await remove({ kind: 'cache', id }, ctx(), f.run, { exec: f.exec, findBin: () => '/fake/bin/x' })).reason, 'space.remove.unknown', String(id))
    assert.equal(f.execs.length, 0)
  }
  const table: [string, string, string[]][] = [
    ['npm', '/fake/bin/npm', ['cache', 'clean', '--force']],
    ['pnpm', '/fake/bin/pnpm', ['store', 'prune']],
    ['pip', '/fake/bin/pip3', ['cache', 'purge']],
    ['swiftpm', '/fake/bin/swift', ['package', 'purge-cache']],
    ['simUnavailable', '/fake/bin/xcrun', ['simctl', 'delete', 'unavailable']],
    ['simAll', '/fake/bin/xcrun', ['simctl', 'erase', 'all']],
    ['playwright', '/fake/bin/playwright', ['uninstall', '--all']]
  ]
  for (const [id, bin, args] of table) {
    const f = fakes()
    assert.deepEqual(await remove({ kind: 'cache', id }, ctx(), f.run, { exec: f.exec, findBin: () => bin }), { ok: true }, id)
    assert.deepEqual(f.execs, [{ file: bin, args }], id)
  }
})

test('cache: without the tool nothing is removed (no npx either), and a refusal shows the reason', async () => {
  const none = fakes()
  assert.equal((await remove({ kind: 'cache', id: 'npm' }, ctx(), none.run, { exec: none.exec, findBin: () => null })).reason, 'space.remove.noTool')
  assert.equal(none.execs.length, 0)
  const refused = fakes({ answer: { code: 1, stderr: 'npm ERR! busy\nmore' } })
  assert.deepEqual(await remove({ kind: 'cache', id: 'npm' }, ctx(), refused.run, { exec: refused.exec, findBin: () => '/fake/bin/npm' }), { ok: false, reason: 'space.remove.toolRefused', detail: 'npm ERR! busy' })
})

test('cache: Playwright without an executable goes to the Trash without npx (already gone if the place is missing)', async () => {
  const f = fakes()
  const result = await remove({ kind: 'cache', id: 'playwright' }, ctx(), f.run, { exec: f.exec, findBin: () => null })
  assert.deepEqual(result, { ok: false, reason: 'space.remove.already' })
  assert.equal(f.execs.length, 0)
  assert.ok(f.ran.every(([file]) => !file.endsWith('/npx')))
})

test('Trash: paths not of the fixed shapes are not accepted', async () => {
  for (const path of ['', 'relative', `${HOME}/Documents/old`, `${HOME}`, '/private/tmp/claude-501', '/private/tmp/claude-501/s', '/private/tmp/claude-501/plain', `${HOME}/Library/Caches/ms-playwright`, '/private/tmp/claude-501/-x/../-y']) {
    const f = fakes()
    const result = await remove({ kind: 'trash', path }, ctx(), f.run, { exec: f.exec })
    assert.equal(result.ok, false, path)
    assert.equal(f.execs.length, 0)
  }
  // right shape but missing is already gone
  assert.equal((await remove({ kind: 'trash', path: '/nonexistent/tmp/claude-501/-x-y' }, ctx({ tmpRoot: '/nonexistent/tmp' }), fakes().run)).reason, 'space.remove.already')
})

test('tool finding: fixed candidate places only', () => {
  const c = binCandidates('npm', '/nonexistent/home/u')
  assert.deepEqual(c.slice(0, 3), ['/opt/homebrew/bin/npm', '/usr/local/bin/npm', '/usr/bin/npm'])
  assert.ok(c.every((p) => p.startsWith('/')))
  assert.ok(clearableCache('npm') && clearableCache('derivedData') && !clearableCache('gradle') && !clearableCache('') && !clearableCache('toString'))
})

// ───────────── real moves: inside a temporary HOME, in a separate process ─────────────

const PREFIX = `${tmpdir()}/rm-remove-`
const homes: string[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) if (home.startsWith(PREFIX)) await rm(home, { recursive: true })
})

// runs in the child process; fails at once if HOME is not a temporary folder
const DRIVER = `
import { registerHooks } from 'node:module'
import { execFile } from 'node:child_process'
registerHooks({ resolve(spec, context, next) {
  try { return next(spec, context) } catch (error) {
    if (spec.startsWith('.') && !spec.endsWith('.ts')) return next(spec + '.ts', context)
    throw error
  }
} })
const req = JSON.parse(process.argv[2])
if (process.env.HOME !== req.home || !req.home.includes('/rm-remove-')) { process.stderr.write('HOME is not a temporary folder'); process.exit(99) }
const { remove, fsGuard } = await import(req.module)
const run = (file, args, timeout = 5000) => new Promise((resolve, reject) => execFile(file, args, { timeout }, (error, stdout) => (error ? reject(error) : resolve(stdout))))
const ctx = { home: req.home, uid: req.uid, pluginDir: req.home + '/plugin', repoPaths: [], botHomes: [], liveTmpNames: new Set(req.live ?? []), tmpRoot: req.home + '/tmp', ...fsGuard(), ...(req.sameVolume === false ? { sameVolume: () => false } : {}) }
const out = []
for (const step of req.steps) {
  if (step.together) out.push(await Promise.all(step.together.map((item) => remove(item, ctx, run))))
  else out.push(await remove(step, ctx, run))
}
process.stdout.write(JSON.stringify(out))
`

async function fakeMac() {
  const home = await mkdtemp(PREFIX)
  homes.push(home)
  await writeFile(`${home}/driver.mjs`, DRIVER, { flag: 'w' })
  const uid = 501
  const tmp = `${home}/tmp/claude-${uid}`
  await mkdir(tmp, { recursive: true })
  const child = (steps: unknown[], extra: Record<string, unknown> = {}) =>
    new Promise<{ code: number; out: any[]; err: string }>((done) => {
      const request = { home, uid, module: new URL('./remove.ts', import.meta.url).href, steps, ...extra }
      execFile(process.execPath, [`${home}/driver.mjs`, JSON.stringify(request)], { timeout: 60_000, maxBuffer: 1 << 22, env: { HOME: home, PATH: '/usr/bin:/bin' } },
        (error, stdout, stderr) => done({ code: error ? Number(error.code ?? 1) : 0, out: stdout ? JSON.parse(stdout) : [], err: stderr }))
    })
  const exists = (path: string) => lstat(path).then(() => true, () => false)
  return { home, tmp, child, exists }
}

test('real move: one Claude temp folder goes to the Trash, once even with two requests', async () => {
  const m = await fakeMac()
  const target = `${m.tmp}/-a-b`
  await mkdir(`${target}/inner`, { recursive: true })
  await writeFile(`${target}/inner/note.txt`, 'hello', { flag: 'w' })
  await mkdir(`${m.tmp}/-keep-me`, { recursive: true })
  const { code, out, err } = await m.child([{ together: [{ kind: 'trash', path: target }, { kind: 'trash', path: target }] }, { kind: 'trash', path: target }])
  assert.equal(code, 0, err)
  const [first, second] = out[0] as { ok: boolean; reason?: string }[]
  assert.deepEqual([first.ok, second.ok].sort(), [false, true])
  assert.equal([first, second].find((r) => !r.ok)?.reason, 'space.remove.already')
  assert.equal(out[1].reason, 'space.remove.already')
  assert.equal(await m.exists(target), false)
  assert.equal(await m.exists(`${m.tmp}/-keep-me`), true) // other names stay
  const trashed = await readdir(`${m.home}/.Trash`)
  assert.equal(trashed.length, 1)
  assert.ok(trashed[0].startsWith('a-b '))
  assert.equal(await readFile(`${m.home}/.Trash/${trashed[0]}/inner/note.txt`, 'utf8'), 'hello')
})

test('real move: the s folder, live names and folders with key files stay', async () => {
  const m = await fakeMac()
  await mkdir(`${m.tmp}/s/inner`, { recursive: true })
  await mkdir(`${m.tmp}/-live-one`, { recursive: true })
  await mkdir(`${m.tmp}/-has-key/sub`, { recursive: true })
  await writeFile(`${m.tmp}/-has-key/sub/release.keystore`, 'x', { flag: 'w' })
  const { code, out, err } = await m.child([{ kind: 'trash', path: `${m.tmp}/s` }, { kind: 'trash', path: `${m.tmp}/-live-one` }, { kind: 'trash', path: `${m.tmp}/-has-key` }], { live: ['-live-one'] })
  assert.equal(code, 0, err)
  assert.deepEqual(out.map((r: { reason: string }) => r.reason), ['space.refuse.claudeTmp', 'space.refuse.liveTmp', 'space.refuse.keyFiles'])
  for (const path of [`${m.tmp}/s/inner`, `${m.tmp}/-live-one`, `${m.tmp}/-has-key/sub/release.keystore`]) assert.equal(await m.exists(path), true, path)
  assert.equal(await m.exists(`${m.home}/.Trash`), false)
})

test('real move: the fixed cache folder (DerivedData) goes to the Trash with kind cache', async () => {
  const m = await fakeMac()
  const dd = `${m.home}/Library/Developer/Xcode/DerivedData`
  await mkdir(`${dd}/App-abc`, { recursive: true })
  await writeFile(`${dd}/App-abc/x.o`, 'o', { flag: 'w' })
  const { code, out, err } = await m.child([{ kind: 'cache', id: 'derivedData' }, { kind: 'cache', id: 'derivedData' }])
  assert.equal(code, 0, err)
  assert.deepEqual(out, [{ ok: true }, { ok: false, reason: 'space.remove.already' }])
  assert.equal(await m.exists(dd), false)
  assert.equal(await m.exists(`${m.home}/Library/Developer/Xcode`), true) // the parent stays
  assert.equal((await readdir(`${m.home}/.Trash`)).length, 1)
})

test('real move: the key file check looks inside folders such as build and at upper-case names', async () => {
  const m = await fakeMac()
  await mkdir(`${m.tmp}/-in-build/build/android`, { recursive: true })
  await writeFile(`${m.tmp}/-in-build/build/android/CERT.P12`, 'x', { flag: 'w' })
  // node_modules is skipped (a very large dependency folder). Other folder names (build, dist, target) are not skipped.
  await mkdir(`${m.tmp}/-skipped/node_modules/pkg`, { recursive: true })
  await writeFile(`${m.tmp}/-skipped/node_modules/pkg/test.pem`, 'x', { flag: 'w' })
  const { code, out, err } = await m.child([{ kind: 'trash', path: `${m.tmp}/-in-build` }, { kind: 'trash', path: `${m.tmp}/-skipped` }])
  assert.equal(code, 0, err)
  assert.deepEqual(out, [{ ok: false, reason: 'space.refuse.keyFiles' }, { ok: true }])
  assert.equal(await m.exists(`${m.tmp}/-in-build/build/android/CERT.P12`), true)
  assert.equal(await m.exists(`${m.tmp}/-skipped`), false)
})

test('real move: not on the same volume, it stays', async () => {
  const m = await fakeMac()
  await mkdir(`${m.tmp}/-other-disk`, { recursive: true })
  const { code, out, err } = await m.child([{ kind: 'trash', path: `${m.tmp}/-other-disk` }], { sameVolume: false })
  assert.equal(code, 0, err)
  assert.deepEqual(out, [{ ok: false, reason: 'space.refuse.volume' }])
  assert.equal(await m.exists(`${m.tmp}/-other-disk`), true)
  assert.equal(await m.exists(`${m.home}/.Trash`), false)
})

test('key file check: find gets -mindepth 1 (not skipping the start folder) and case-insensitive -iname', async () => {
  const f = fakes()
  await remove({ kind: 'worktree', instanceId: UUID }, ctx(), f.run, { exec: f.exec })
  const find = f.ran.find(([file]) => file.endsWith('/find'))!
  assert.ok(find.includes('-mindepth') && find[find.indexOf('-mindepth') + 1] === '1')
  assert.ok(find.includes('-iname'))
  for (const name of ['*.p12', '*.pem', '*.keystore', '*.jks', 'adbkey*', '*.p8']) assert.ok(find.includes(name), name)
})

test('refuse: other characters macOS opens as the same file (long s, Kelvin sign) and special prefixes (/.vol, /.nofollow, /.resolve)', () => {
  const mac = ctx({ home: '/Users/u' })
  assert.equal(refuse('/Uſers/u', mac), 'space.refuse.home')
  assert.equal(refuse('/ſystem/Library', mac), 'space.refuse.system')
  assert.equal(refuse('/Users/u/.ſſh', mac), 'space.refuse.home')
  assert.equal(refuse('/Users/u/.ſſh/key', mac), 'space.refuse.keys')
  assert.equal(refuse('/Users/u/Library/Keychains/x', ctx({ home: '/Users/u' })), 'space.refuse.keys')
  assert.equal(refuse('/Users/u/Documents/Kelvin', mac), null)
  for (const p of ['/.nofollow/Users/u', '/.nofollow/Users/u/.ssh/x', '/.resolve/1/Users/u/.ssh/x', '/.vol/16777233/383938', '/.DocumentRevisions-V100/x'])
    assert.equal(refuse(p, mac), 'space.refuse.invalid', p)
})

test('refuse: even with a separate tmpRoot, protection of the real /private/tmp Claude temp folders stays', () => {
  const c = ctx({ tmpRoot: '/nonexistent/tmp' })
  assert.equal(refuse('/private/tmp/claude-501', c), 'space.refuse.claudeTmp')
  assert.equal(refuse('/private/tmp/claude-501/s', c), 'space.refuse.claudeTmp')
  assert.equal(refuse('/private/tmp/claude-502/-x', c), 'space.refuse.claudeTmp')
  assert.equal(refuse('/nonexistent/tmp/claude-501/-x-y', c), null)
  assert.equal(refuse('/nonexistent/tmp/claude-0501/-x-y', c), 'space.refuse.claudeTmp') // 0501 is not 501
})

test('refuse: directly under ~/Library, app data, iCloud, Claude settings, /opt, /Users/Shared', () => {
  for (const p of [`${HOME}/Library/Application Support/Foo`, `${HOME}/Library/Mobile Documents/com~apple~CloudDocs/x`, `${HOME}/Library/CloudStorage/Dropbox/x`, `${HOME}/Library/Preferences`, `${HOME}/.claude/projects/x`, `${HOME}/.claude/settings.json`, `${HOME}/Library/Developer/Xcode`, `${HOME}/Library/Developer/CoreSimulator`, '/opt/homebrew/Cellar/x', '/Users/Shared/x/y',
    `${HOME}/Library/Containers/com.x/Data`, `${HOME}/Library/Group Containers/g/x`, `${HOME}/Library/Mail/V10`, `${HOME}/Library/Messages/chat.db`, `${HOME}/Library/Safari/History.db`,
    `${HOME}/Library/Developer/Xcode/Archives/2026`, `${HOME}/Library/MobileDevice/Provisioning Profiles/x`, `${HOME}/Library/Caches/other/x`, `${HOME}/.android/adbkey`, `${HOME}/.m2/repository/x`, `${HOME}/.config/op/x`])
    assert.ok(why(p) !== null, p)
  assert.equal(why(`${HOME}/Library/Developer/Xcode/DerivedData`), null)
  assert.equal(why(`${HOME}/Library/Caches/ms-playwright`), null)
  assert.equal(why(`${HOME}/Library/Developer/Xcode/DerivedData/App-abc`), null)
})

test('Trash: names with characters Claude does not use (letters, digits, -) are not accepted', () => {
  const t = (name: string) => refuseTrash(`/private/tmp/claude-501/${name}`, ctx())
  assert.equal(t('-ok-name-1'), null)
  for (const name of ['-has space', '-한글', '-Uſers-x', '-a.b', '-a_b', '-', '-' + 'x'.repeat(201)]) assert.ok(t(name) !== null, name)
})

test('branch: always-kept names differing only in case (Main, DEV) stay, and a differently spelled name is not removed', async () => {
  for (const name of ['Main', 'DEV', 'Master']) {
    const f = fakes()
    assert.equal((await remove({ kind: 'branch', repoPath: REPO, name }, ctx(), f.run, { exec: f.exec })).reason, 'space.refuse.protectedBranch', name)
    assert.equal(f.execs.length, 0)
  }
  // the list has feature/Case; a request differing only in case does not call -d
  const f = fakes()
  assert.equal((await remove({ kind: 'branch', repoPath: REPO, name: 'feature/case' }, ctx(), f.run, { exec: f.exec })).reason, 'space.remove.unknown')
  assert.equal(f.execs.length, 0)
  assert.deepEqual(await remove({ kind: 'branch', repoPath: REPO, name: 'feature/Case' }, ctx(), fakes().run, { exec: fakes().exec }), { ok: true })
  // git gets the repository path with the registered spelling
  const g = fakes()
  await remove({ kind: 'branch', repoPath: REPO.toUpperCase(), name: 'x' }, ctx(), g.run, { exec: g.exec })
  assert.deepEqual(g.execs[g.execs.length - 1].args, ['-C', REPO, 'branch', '-d', 'x'])
})

test('the child process fails at once unless HOME is a temporary folder', async () => {
  const m = await fakeMac()
  const result = await new Promise<number>((done) => {
    const request = { home: m.home, uid: 501, module: new URL('./remove.ts', import.meta.url).href, steps: [] }
    execFile(process.execPath, [`${m.home}/driver.mjs`, JSON.stringify(request)], { timeout: 30_000, maxBuffer: 1 << 20, env: { HOME: '/nonexistent/other', PATH: '/usr/bin:/bin' } }, (error) => done(error ? Number(error.code ?? 1) : 0))
  })
  assert.equal(result, 99)
})

// ───────────── removal code lives in one place ─────────────

const SRC = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '')
/** Banned words. Not counted when part of a longer word (rm( inside confirm( ). */
const BANNED: RegExp[] = [
  /(?<![A-Za-z0-9_$])rm\(/, /rmSync/, /rmdir/, /unlink\(/, /unlinkSync/, /'\/bin\/rm'/, /'rm'/, /trash/, /--force/, /branch -D/,
  // commands here are arrays, so single-line shapes miss them: array forms, other quotes, Trash places, other delete commands
  /["'`]branch["'`],\s*["'`]-[A-Za-z]*D/, /\/bin\/rm\b/, /\brm\s+-/, /["'`]clean["'`]/, /["'`]erase["'`]/, /\brm\s+as\b/, /(?<![A-Za-z0-9_$])rm\s+\(/, /["'`]worktree["'`],\s*["'`]prune["'`]/, /["'`]rm["'`]/, /`\/bin\/rm`/, /\.Trash/, /'worktree',\s*'remove'/, /'simctl',\s*'erase'/, /['"]--?delete['"]/, /'clean',\s*'-f/
]
/** Exceptions: file + the exact line. If one is added or changed this test fails so review sees it. */
const EXCEPTIONS: [string, string][] = [
  ['node.d.ts', 'export function unlink(path: string): Promise<void>'],
  ['node.d.ts', 'export function rm(path: string, options: { recursive: true }): Promise<void>'],
  ['store.ts', 'await unlink(temp).catch(() => {})'],
  ['setup.ts', 'await unlink(temp).catch(() => {})'],
  ['setup.ts', 'await unlink(temp).catch(() => {})'],
  ['setup.ts', 'else await unlink(path)'],
  ['setup.ts', 'await unlink(`${dir}/${RECORD}`)'],
  ['setup.ts', 'await unlink(aside)'],
  ['setup.ts', 'if ((await readFile(path, \'utf8\').catch(() => null)) === token) await unlink(path).catch(() => {})']
]

async function sourceFiles(dir = SRC): Promise<string[]> {
  const out: string[] = []
  for (const name of await readdir(dir)) {
    const path = `${dir}/${name}`
    if ((await lstat(path)).isDirectory()) out.push(...(await sourceFiles(path)))
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(path)
  }
  return out.sort()
}

/** lines with banned words: [path under src, the trimmed line] */
export async function bannedLines(): Promise<[string, string][]> {
  const hits: [string, string][] = []
  for (const path of await sourceFiles()) {
    const name = path.slice(SRC.length + 1)
    if (name === 'remove.ts') continue
    for (const line of (await readFile(path, 'utf8')).split('\n')) if (BANNED.some((word) => word.test(line))) hits.push([name, line.trim()])
  }
  return hits
}

test('onlyRemoveTs: no removal words outside remove.ts (only the listed exception lines)', async () => {
  const key = ([file, line]: [string, string]) => `${file} :: ${line}`
  const found = (await bannedLines()).map(key).sort()
  assert.deepEqual(found, EXCEPTIONS.map(key).sort())
})

test('onlyRemoveTs: this test recognises the words (things like confirm( are not counted)', () => {
  const flagged = (line: string) => BANNED.some((word) => word.test(line))
  for (const bad of ['await rm(x, { recursive: true })', 'fs.rm(path)', 'rmSync(x)', 'unlink(x)', "run('rm', [x])", "'/bin/rm'", 'git branch -D x', 'x --force', 'trash(x)', 'await rmdir(x)', "run(git, ['branch', '-D', n])", 'run("rm", [p])', "`${home}/.Trash/x`", "['worktree', 'remove', p]", "['simctl', 'erase', 'all']", "['clean', '-fdx']"])
    assert.ok(flagged(bad), bad)
  for (const fine of ['function confirm(): void', 'controls.confirm()', 'git branch -d x', 'Moves the folder to the Trash', 'format(x)'])
    assert.ok(!flagged(fine), fine)
})
