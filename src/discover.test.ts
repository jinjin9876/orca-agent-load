// Uses only a fake Runner and a temporary home. The real orca and git are not called and nothing is written to ~/.orca.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { PATHS } from './config'
import {
  assignColors, contrastVariants, discover, normalizeRemote, ownerOfPath, ownerViews, PALETTE, readColorSeed, remotesOf,
  type Discovery, type Runner
} from './discover'
import { ReadFailure } from './read'

const HOME = '/nonexistent/home'
const ok = (result: unknown) => JSON.stringify({ ok: true, result })
const repo = (id: string, path: unknown, more: Record<string, unknown> = {}) => ({
  id, path, displayName: `이름 ${id}`, badgeColor: '#3366cc', gitRemoteIdentity: { canonicalKey: `github.com/me/${id}` }, ...more
})
const tree = (worktreeId: string, path: string, repoId: string, parent: string | null = null) => ({
  worktreeId, path, repoId, parent: parent && { selector: parent }
})

interface Answers {
  bots?: unknown
  repos?: unknown
  trees?: unknown
}
/** a fake Runner with a fixed answer per command; an Error value is thrown */
function fake(answers: Answers) {
  const calls: string[] = []
  const run: Runner = async (file, args) => {
    const name = `${file.split('/').at(-1)} ${args.slice(0, 2).join(' ')}`
    calls.push(name)
    const answer = name === 'orca bot list' ? answers.bots : name === 'orca repo list' ? answers.repos : name === 'orca worktree ps' ? answers.trees : undefined
    if (answer instanceof Error) throw answer
    if (answer === undefined) throw new ReadFailure('err.read.exitCode', { code: 1 })
    return typeof answer === 'string' ? answer : ok(answer)
  }
  return { run, calls }
}
const GOOD: Answers = {
  bots: { bots: [] },
  repos: { repos: [repo('r1', '/nonexistent/home/r/a'), repo('r2', '/nonexistent/home/r/b', { badgeColor: null })] },
  trees: { worktrees: [] }
}

const homes: string[] = []
/** only folders mkdtemp made are cleaned up */
afterEach(async () => {
  for (const home of homes.splice(0)) if (home.startsWith(`${tmpdir()}/rm-disc-`)) await rm(home, { recursive: true })
})
async function tempHome(bots: Record<string, string | null> = {}, colors?: string) {
  const home = await mkdtemp(`${tmpdir()}/rm-disc-`)
  homes.push(home)
  await mkdir(`${home}/${PATHS.bots}/_shared`, { recursive: true })
  for (const [folder, text] of Object.entries(bots)) {
    await mkdir(`${home}/${PATHS.bots}/${folder}`, { recursive: true })
    if (text !== null) await writeFile(`${home}/${PATHS.bots}/${folder}/bot.json`, text, { flag: 'w' })
  }
  if (colors !== undefined) {
    await mkdir(`${home}/${PATHS.macLoad}`, { recursive: true })
    await writeFile(`${home}/${PATHS.macLoad}/colors.json`, colors, { flag: 'w' })
  }
  return home
}

test('with no bots and two repositories, the owners are the two repositories and "other"', async () => {
  const d = await discover(fake(GOOD).run, HOME)
  assert.deepEqual(d.bots, [])
  assert.deepEqual(d.errors, [])
  const views = ownerViews(d, ['repo:r1', 'repo:r2'], {}, 'ko')
  assert.deepEqual(views.map((v) => [v.key, v.kind, v.name]), [['repo:r1', 'repo', '이름 r1'], ['repo:r2', 'repo', '이름 r2'], ['etc', 'etc', '기타']])
})

test('uses the repository\'s Orca colour, or a palette colour if missing or invalid', async () => {
  const bad = ['', 'red', '#zzz', null, 5, '#12345']
  const repos = [repo('ok', '/nonexistent/home/ok'), ...bad.map((c, i) => repo(`c${i}`, `/nonexistent/home/c${i}`, { badgeColor: c }))]
  const d = await discover(fake({ ...GOOD, repos: { repos } }).run, HOME)
  assert.deepEqual(d.repos.map((r) => r.color), ['#3366cc', null, null, null, null, null, null])
  const views = ownerViews(d, d.repos.map((r) => `repo:${r.id}` as const), { 'repo:c0': 3, 'repo:c1': 4 }, 'ko')
  assert.deepEqual(views[0].color, contrastVariants('#3366cc'))
  assert.deepEqual(views[1].color, PALETTE[3])
  assert.deepEqual(views[2].color, PALETTE[4])
})

test('Orca\'s default grey (#737373) is no colour; other greys are chosen colours', async () => {
  const colors = ['#737373', ' #737373', '#808080', '#777', '#737374', '']
  const repos = colors.map((c, i) => repo(`g${i}`, `/nonexistent/home/g${i}`, { badgeColor: c }))
  const d = await discover(fake({ ...GOOD, repos: { repos } }).run, HOME)
  assert.deepEqual(d.repos.map((r) => r.color), [null, null, '#808080', '#777', '#737374', null])
  // a repository without a colour takes a palette place
  const views = ownerViews(d, d.repos.map((r) => `repo:${r.id}` as const), { 'repo:g0': 5 }, 'ko')
  assert.deepEqual(views[0].color, PALETTE[5])
  assert.deepEqual(views[2].color, contrastVariants('#808080'))
  assert.ok(d.repos.every((r) => r.color !== '#737373'))
})

test('a failed command, non-JSON or missing bots puts the reason in errors and the rest still come out', async () => {
  const timeout = new ReadFailure('err.read.timeout', { n: 5 })
  const broken: Answers[] = [
    { ...GOOD, bots: timeout },
    { ...GOOD, bots: '이건 JSON이 아님' },
    { ...GOOD, bots: { nothing: 1 } },
    { ...GOOD, bots: { bots: 'x' } },
    { ...GOOD, bots: JSON.stringify({ ok: false }) }
  ]
  for (const answers of broken) {
    const d = await discover(fake(answers).run, HOME)
    assert.deepEqual(d.bots, [])
    assert.equal(d.errors.length, 1, JSON.stringify(answers.bots))
    assert.equal(d.errors[0].source, 'common.source.botList')
    assert.ok(d.errors[0].failure instanceof ReadFailure)
    assert.deepEqual(d.repos.map((r) => r.id), ['r1', 'r2'])
  }
  const all = await discover(fake({ bots: timeout, repos: timeout, trees: timeout }).run, HOME)
  assert.deepEqual(all.errors.map((e) => e.source), ['common.source.botList', 'common.source.repoList', 'common.source.orcaJobs'])
  assert.deepEqual(all.errors.map((e) => (e.failure as ReadFailure).key), ['err.read.timeout', 'err.read.timeout', 'err.read.timeout'])
})

test('relative, empty or non-text repository paths are ignored, and one entry per id', async () => {
  const repos = [repo('a', 'relative/path'), repo('b', ''), repo('c', 7), repo('d', '/'), repo('e', '/nonexistent/home/e/'), repo('e', '/nonexistent/home/e2'), { path: '/x/y' }]
  const d = await discover(fake({ ...GOOD, repos: { repos } }).run, HOME)
  assert.deepEqual(d.repos.map((r) => [r.id, r.path]), [['e', '/nonexistent/home/e']])
  assert.deepEqual(d.errors, [])
})

test('without a name the folder name is used, and without a remote null', async () => {
  const repos = [repo('a', '/nonexistent/home/My Repo', { displayName: '', gitRemoteIdentity: null }), repo('b', '/nonexistent/home/b', { displayName: '  ' })]
  const d = await discover(fake({ ...GOOD, repos: { repos } }).run, HOME)
  assert.deepEqual(d.repos.map((r) => [r.name, r.remote]), [['My Repo', null], ['b', 'github.com/me/b']])
})

test('a repository registered as a plain folder (kind folder) is marked; git or no kind is not', async () => {
  const repos = [repo('a', '/nonexistent/home/a', { kind: 'folder', gitRemoteIdentity: null }), repo('b', '/nonexistent/home/b', { kind: 'git' }), repo('c', '/nonexistent/home/c'), repo('d', '/nonexistent/home/d', { kind: 7 })]
  const d = await discover(fake({ ...GOOD, repos: { repos } }).run, HOME)
  assert.deepEqual(d.repos.map((r) => [r.id, r.folder]), [['a', true], ['b', undefined], ['c', undefined], ['d', undefined]])
  assert.ok(d.repos.filter((r) => r.id !== 'a').every((r) => !('folder' in r)))
})

test('a work folder\'s parent becomes the parent\'s path; an unknown parent is null', async () => {
  const trees = { worktrees: [tree('t1', '/nonexistent/home/r/a', 'r1'), tree('t2', '/nonexistent/home/w/x', 'r1', 't1'), tree('t3', '/nonexistent/home/w/y', 'r1', 'nothing'), { path: 5 }, tree('t4', 'relative', 'r1')] }
  const d = await discover(fake({ ...GOOD, trees }).run, HOME)
  assert.deepEqual(d.worktrees, [
    { path: '/nonexistent/home/r/a', repoId: 'r1', parent: null },
    { path: '/nonexistent/home/w/x', repoId: 'r1', parent: '/nonexistent/home/r/a' },
    { path: '/nonexistent/home/w/y', repoId: 'r1', parent: null }
  ])
})

test('bots: bot.json folders are joined to Orca\'s bot list by id; name from the list, then bot.json, then the folder', async () => {
  const home = await tempHome({
    alpha: JSON.stringify({ id: 'uuid-1', name: '파일 이름' }),
    plain: JSON.stringify({ id: 'uuid-2', name: '  파일에만 있는 이름  ' }),
    blank: JSON.stringify({ id: 'uuid-3', name: '   ' }),
    noid: JSON.stringify({ name: '아이디 없음' }),
    broken: '{ 깨진 글',
    nofile: null,
    typed: JSON.stringify({ id: 7, name: ['x'] })
  })
  const bots = { bots: [{ id: 'uuid-1', name: 'Alpha' }, { id: 'uuid-ghost', name: '폴더 없는 봇' }, { id: 'uuid-3', name: '' }, 'x', null] }
  const d = await discover(fake({ ...GOOD, bots }).run, home)
  assert.deepEqual(d.bots.map((b) => [b.folder, b.id, b.name]).sort(), [
    ['alpha', 'uuid-1', 'Alpha'],
    ['blank', 'uuid-3', 'blank'],
    ['broken', 'broken', 'broken'],
    ['nofile', 'nofile', 'nofile'],
    ['noid', 'noid', '아이디 없음'],
    ['plain', 'uuid-2', '파일에만 있는 이름'],
    ['typed', 'typed', 'typed']
  ])
  // folders starting with _ (_shared) are not bots
  assert.ok(!d.bots.some((b) => b.folder.startsWith('_')))
  assert.deepEqual(d.errors, [])
})

test('two bots with the same name and different ids are separate owners; one id in two folders keeps the first', async () => {
  const home = await tempHome({
    a: JSON.stringify({ id: 'u1', name: '같은 이름' }),
    b: JSON.stringify({ id: 'u2', name: '같은 이름' }),
    c: JSON.stringify({ id: 'u1', name: '같은 아이디' })
  })
  const d = await discover(fake(GOOD).run, home)
  assert.deepEqual(d.bots.map((b) => [b.folder, b.id]), [['a', 'u1'], ['b', 'u2']])
  const views = ownerViews(d, [], {}, 'ko')
  assert.deepEqual(views.map((v) => v.key), ['bot:u1', 'bot:u2', 'etc'])
  assert.deepEqual(views.map((v) => v.folder), ['a', 'b', undefined])
})

test('ownerOfPath: a nested repository wins by longer path, with spaces and Hangul in paths', () => {
  const d: Discovery = {
    bots: [],
    repos: [
      { id: 'out', name: '바깥', path: `${HOME}/r`, color: null, remote: null },
      { id: 'in', name: '안쪽', path: `${HOME}/r/a`, color: null, remote: null },
      { id: 'sp', name: '한글 폴더', path: `${HOME}/work/한글 폴더`, color: null, remote: null }
    ],
    worktrees: [], errors: []
  }
  assert.equal(ownerOfPath(`${HOME}/r/a/b`, d, HOME), 'repo:in')
  assert.equal(ownerOfPath(`${HOME}/r/a`, d, HOME), 'repo:in')
  assert.equal(ownerOfPath(`${HOME}/r/ab`, d, HOME), 'repo:out')
  assert.equal(ownerOfPath(`${HOME}/r`, d, HOME), 'repo:out')
  assert.equal(ownerOfPath(`${HOME}/work/한글 폴더/src/x y`, d, HOME), 'repo:sp')
  assert.equal(ownerOfPath(`${HOME}/rr`, d, HOME), null)
  assert.equal(ownerOfPath('/', d, HOME), null)
  assert.equal(ownerOfPath('상대/경로', d, HOME), null)
})

test('ownerOfPath: a bot folder is that bot; a work folder follows its creating parents to a bot, else the repository', () => {
  const bot = { id: 'b-1', name: '봇', folder: 'mybot' }
  const d: Discovery = {
    bots: [bot, { id: 'b-2', name: '다른 봇', folder: 'other' }],
    repos: [{ id: 'r', name: '저장소', path: `${HOME}/work/proj`, color: null, remote: null }],
    worktrees: [
      { path: `${HOME}/.orca/bots/mybot`, repoId: '', parent: null },
      { path: `${HOME}/wt/proj/one`, repoId: 'r', parent: `${HOME}/.orca/bots/mybot` },
      { path: `${HOME}/wt/proj/two`, repoId: 'r', parent: `${HOME}/wt/proj/one` },
      { path: `${HOME}/wt/proj/loose`, repoId: 'r', parent: null },
      { path: `${HOME}/wt/proj/orphan`, repoId: 'gone', parent: null },
      { path: `${HOME}/wt/proj/loop`, repoId: 'r', parent: `${HOME}/wt/proj/loop` }
    ],
    errors: []
  }
  const at = (p: string) => ownerOfPath(`${HOME}/${p}`, d, HOME)
  assert.equal(at('.orca/bots/mybot'), 'bot:b-1')
  assert.equal(at('.orca/bots/mybot/sub/dir'), 'bot:b-1')
  assert.equal(at('.orca/bots/other'), 'bot:b-2')
  assert.equal(at('.orca/bots/_shared'), null)
  assert.equal(at('.orca/bots/unknown'), null)
  assert.equal(at('wt/proj/one/src'), 'bot:b-1')
  assert.equal(at('wt/proj/two'), 'bot:b-1')
  assert.equal(at('wt/proj/loose/x'), 'repo:r')
  assert.equal(at('wt/proj/loop'), 'repo:r')
  assert.equal(at('wt/proj/orphan'), null)
  assert.equal(at('work/proj/deep'), 'repo:r')
})

test('contrastVariants: only lightness changes to reach at least 3:1 text contrast on dark and light backgrounds', () => {
  assert.equal(contrastVariants('#zzz'), null)
  assert.equal(contrastVariants(''), null)
  assert.equal(contrastVariants('red'), null)
  assert.equal(contrastVariants('#12345'), null)
  const ratio = (hex: string, bg: string) => {
    const lum = (h: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const [a, b] = [lum(hex), lum(bg)].sort((x, y) => y - x)
    return (a + 0.05) / (b + 0.05)
  }
  for (const hex of ['#000000', '#ffffff', '#808080', '#3366cc', '#fc0', '#FFEE00', '#101010', '#00ff00']) {
    const v = contrastVariants(hex)!
    assert.match(v.dark, /^#[0-9a-f]{6}$/)
    assert.match(v.light, /^#[0-9a-f]{6}$/)
    assert.ok(ratio(v.dark, '#191919') >= 3, `${hex} dark ${v.dark}`)
    assert.ok(ratio(v.light, '#ffffff') >= 3, `${hex} light ${v.light}`)
  }
  // a colour already readable stays
  assert.deepEqual(contrastVariants('#3366cc')!.dark, '#3366cc')
  assert.deepEqual(contrastVariants('#fff')!.dark, '#ffffff')
})

test('palette: the first 8 are the current bot colours; the last 4 are distinct and readable on both backgrounds', () => {
  assert.equal(PALETTE.length, 12)
  assert.deepEqual(PALETTE.slice(0, 8).map((c) => [c.dark, c.light]), [
    ['#338ced', '#257de0'], ['#e76624', '#f47230'], ['#00a888', '#00b894'], ['#d28e05', '#f2a600'],
    ['#e24d8b', '#ee7fac'], ['#0aac23', '#008a17'], ['#9887ef', '#6a4ce2'], ['#eb6263', '#ec4647']
  ])
  assert.equal(new Set(PALETTE.map((c) => c.dark)).size, 12)
  assert.equal(new Set(PALETTE.map((c) => c.light)).size, 12)
  for (const c of PALETTE.slice(8)) {
    assert.deepEqual(contrastVariants(c.dark)!.dark, c.dark)
    assert.deepEqual(contrastVariants(c.light)!.light, c.light)
  }
})

const keys = (n: number) => Array.from({ length: n }, (_, i) => `bot:b${i}` as const)

test('assignColors: free colours in the order first seen, saved numbers unchanged', () => {
  const first = assignColors(keys(3), {}, {})
  assert.deepEqual(first, { colors: { 'bot:b0': 0, 'bot:b1': 1, 'bot:b2': 2 }, changed: true })
  const again = assignColors(['bot:new', ...keys(3)], first.colors, {})
  assert.deepEqual(again.colors, { ...first.colors, 'bot:new': 3 })
  assert.equal(again.changed, true)
  const same = assignColors(keys(3), first.colors, {})
  assert.deepEqual([same.colors, same.changed], [first.colors, false])
})

test('assignColors: 0, 1, 12 and 13 bots', () => {
  assert.deepEqual(assignColors([], {}, {}), { colors: {}, changed: false })
  assert.deepEqual(assignColors(keys(1), {}, {}).colors, { 'bot:b0': 0 })
  const twelve = assignColors(keys(12), {}, {})
  assert.deepEqual(Object.values(twelve.colors), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  const thirteen = assignColors(keys(13), twelve.colors, {})
  const color = thirteen.colors['bot:b12']
  // once all 12 are used, a hash of the id: in range and always the same for the same id
  assert.ok(Number.isInteger(color) && color >= 0 && color < 12)
  assert.equal(assignColors(keys(13), twelve.colors, {}).colors['bot:b12'], color)
  // the 12 saved ones stay
  for (const [key, n] of Object.entries(twelve.colors)) assert.equal(thirteen.colors[key], n)
  assert.equal(thirteen.changed, true)
})

test('assignColors: the colors.json seed gets numbers first; out-of-range or taken numbers are ignored', () => {
  // the seed beats first-seen order: b1 with a seed gets its number even though b0 comes first
  assert.deepEqual(assignColors(['bot:b0', 'bot:b1'], {}, { 'bot:b1': 0 }).colors, { 'bot:b0': 1, 'bot:b1': 0 })
  // saved numbers beat the seed
  assert.deepEqual(assignColors(['bot:b0'], { 'bot:b0': 5 }, { 'bot:b0': 2 }).colors, { 'bot:b0': 5 })
  // seed numbers out of range or not integers are ignored
  const odd = assignColors(keys(4), {}, { 'bot:b0': 12, 'bot:b1': -1, 'bot:b2': 1.5, 'bot:b3': '2' as unknown as number })
  assert.deepEqual(odd.colors, { 'bot:b0': 0, 'bot:b1': 1, 'bot:b2': 2, 'bot:b3': 3 })
  // if two bots ask for one seed number, only the first gets it
  assert.deepEqual(assignColors(['bot:b0', 'bot:b1'], {}, { 'bot:b0': 4, 'bot:b1': 4 }).colors, { 'bot:b0': 4, 'bot:b1': 0 })
})

test('assignColors: broken saved values are reassigned, and colours already visible continue through the seed', () => {
  const seed = { 'bot:b0': 3, 'bot:b1': 1 }
  for (const saved of [null, 'x', 7, [1, 2], { 'bot:b0': 'a', 'bot:b1': 99, 'bot:b2': -2, 'bot:b3': 1.5 }]) {
    const out = assignColors(keys(4), saved as never, seed)
    assert.deepEqual(out.colors, { 'bot:b0': 3, 'bot:b1': 1, 'bot:b2': 0, 'bot:b3': 2 })
    assert.equal(out.changed, true)
  }
  // two identical saved numbers (broken) reassign the later one
  assert.deepEqual(assignColors(['bot:b0', 'bot:b1'], { 'bot:b0': 2, 'bot:b1': 2 }, {}).colors, { 'bot:b0': 2, 'bot:b1': 0 })
})

test('assignColors: saved numbers of keys not asked about stay', () => {
  const out = assignColors(['bot:b1'], { 'bot:gone': 0 }, {})
  assert.deepEqual(out.colors, { 'bot:gone': 0, 'bot:b1': 1 })
})

test('assignColors: two panels seeing the same new bot get one colour (carrying over the earlier result)', () => {
  const a = assignColors(['bot:new'], {}, {})
  const b = assignColors(['bot:new'], a.colors, {})
  assert.equal(a.colors['bot:new'], b.colors['bot:new'])
  assert.equal(b.changed, false)
})

test('reading colors.json: folder names become bot keys; missing, broken, unknown folders and out-of-range numbers are ignored', async () => {
  const bots = [{ id: 'u1', name: 'A', folder: 'alpha' }, { id: 'u2', name: 'B', folder: 'beta' }]
  const read = async (text: string | undefined) => readColorSeed(await tempHome({}, text), bots)
  assert.deepEqual(await read(JSON.stringify({ alpha: 0, beta: 1, ghost: 2 })), { 'bot:u1': 0, 'bot:u2': 1 })
  assert.deepEqual(await read(undefined), {})
  assert.deepEqual(await read('{ 깨진'), {})
  assert.deepEqual(await read('[1,2]'), {})
  assert.deepEqual(await read('"글"'), {})
  assert.deepEqual(await read(JSON.stringify({ alpha: 12, beta: -1 })), {})
  assert.deepEqual(await read(JSON.stringify({ alpha: '3', beta: 1.5 })), {})
  assert.deepEqual(await read(JSON.stringify({ alpha: 11 })), { 'bot:u1': 11 })
})

test('comparing remotes: different address styles of one repository are equal', () => {
  const same = [
    'github.com/me/app', 'https://github.com/me/app.git', 'git@github.com:me/app.git', 'ssh://git@github.com/me/app', 'HTTPS://GitHub.com/me/app/',
    'https://user:token@github.com/me/app.git'
  ]
  for (const url of same) assert.equal(normalizeRemote(url), 'github.com/me/app', url)
  assert.notEqual(normalizeRemote('github.com/me/app2'), normalizeRemote('github.com/me/app'))
  assert.equal(normalizeRemote(''), null)
  assert.equal(normalizeRemote('   '), null)
  assert.equal(normalizeRemote('not a url'), null)
})

test('remotesOf: only folders Orca does not know are asked via git, cached per folder, with a limit per round', async () => {
  const d: Discovery = { bots: [], repos: [{ id: 'r', name: '저장소', path: `${HOME}/work/proj`, color: null, remote: 'github.com/me/proj' }], worktrees: [], errors: [] }
  const asked: string[] = []
  const run: Runner = async (file, args) => {
    assert.equal(file, '/usr/bin/git')
    const dir = args[1]
    asked.push(`${args[2]} ${dir}`)
    if (args[2] === 'rev-parse') {
      if (dir.includes('nogit')) throw new ReadFailure('err.read.exitCode', { code: 128 })
      return `${dir.split('/').slice(0, 5).join('/')}\n`
    }
    return dir.includes('other') ? 'git@github.com:me/else.git\n' : 'git@github.com:me/proj.git\n'
  }
  const cache = new Map()
  const folders = new Map<number, string>([
    [1, `${HOME}/work/proj/known`], [2, `${HOME}/auto/proj/src`], [3, `${HOME}/auto/proj`], [4, `${HOME}/auto/nogit`], [5, `${HOME}/auto/other`],
    [6, '/'], [7, `${HOME}/Library/Caches/x`], [8, '/usr/bin'], [9, `${HOME}/auto/proj/src`]
  ])
  const found = await remotesOf(run, d, HOME, folders.values(), cache, () => 0)
  // known folders, '/', outside home and ~/Library are not asked
  assert.ok(!asked.some((a) => a.includes('/work/proj/known') || a.includes('/Library/') || a.endsWith(' /') || a.includes('/usr/')))
  assert.deepEqual([...found].sort(), [
    [`${HOME}/auto/other`, { root: `${HOME}/auto/other`, remote: 'github.com/me/else' }],
    [`${HOME}/auto/proj`, { root: `${HOME}/auto/proj`, remote: 'github.com/me/proj' }],
    [`${HOME}/auto/proj/src`, { root: `${HOME}/auto/proj`, remote: 'github.com/me/proj' }]
  ])
  const before = asked.length
  await remotesOf(run, d, HOME, folders.values(), cache, () => 1000)
  assert.equal(asked.length, before, 'the same folder is not asked again')
  await remotesOf(run, d, HOME, folders.values(), cache, () => 120_000)
  assert.ok(asked.length > before, 'asked again once old')
  // if no known repository has a remote, git is not called
  const none = await remotesOf(run, { ...d, repos: [{ ...d.repos[0], remote: null }] }, HOME, ['/nonexistent/home/zzz'], new Map(), () => 0)
  assert.equal(none.size, 0)
  // a limit on folders asked at once (the rest next time)
  const many = Array.from({ length: 200 }, (_, i) => `${HOME}/many/f${i}`)
  asked.length = 0
  await remotesOf(run, d, HOME, many, new Map(), () => 0)
  assert.ok(asked.length > 0 && asked.length <= 2 * 24, String(asked.length))
})

test('1000 work folders are read at once', async () => {
  const trees = { worktrees: Array.from({ length: 1000 }, (_, i) => tree(`t${i}`, `${HOME}/wt/p/${i}`, 'r1', i ? 't0' : null)) }
  const d = await discover(fake({ ...GOOD, trees }).run, HOME)
  assert.equal(d.worktrees.length, 1000)
  assert.equal(ownerOfPath(`${HOME}/wt/p/999/x`, d, HOME), 'repo:r1')
})
