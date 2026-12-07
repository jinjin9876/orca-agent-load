// Request handling tests of the Storage tab. The real orca, gh, du, git, simctl and npm are never called: all fake runners and
// a fake Exec. Files in a mkdtemp folder are only read (to see that work and temp folders exist). Moving to the Trash is blocked
// as "not the same volume", so nothing is moved.
import { mkdir, mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import type { Discovery, Runner } from '../discover'
import { ReadFailure, type Proc } from '../read'
import type { Exec } from '../remove'
import { ORCA } from '../workers'
import { createSpace, ITEMS_MAX, PLAN_TTL, whyLines, type SpaceDeps } from './handlers'
import type { SpaceDone, SpaceProgress, SpaceSnapshot } from './protocol'

const GH = '/fake/bin/gh'
const UUID = '11111111-2222-3333-4444-555555555555'
const PREFIX = `${tmpdir()}/rm-space-`
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) if (dir.startsWith(PREFIX)) await rm(dir, { recursive: true })
})
const proc = (name: string, command = name): Proc => ({ pid: 1, ppid: 0, pri: 20, stopped: false, zombie: false, waiting: false, rss: 0, age: 0, time: 0, name, command })
const until = async (done: () => boolean, ms = 4000) => {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error('the awaited event never came')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function world(options: { ghGate?: Promise<void>; planWaitMs?: number; working?: boolean; booted?: number; procs?: Proc[]; duMs?: number; postThrows?: boolean; openCode?: number; fail?: (file: string, sub: string) => Error | undefined } = {}) {
  const root = await mkdtemp(PREFIX)
  dirs.push(root)
  const wt = `${root}/orca/workspaces/app/feat`
  await mkdir(wt, { recursive: true })
  const tmp = `${root}/tmp/claude-501/-old-gone`
  await mkdir(tmp, { recursive: true })
  const old = (Date.now() - 5 * 3600 * 1000) / 1000
  await utimes(tmp, old, old)
  const state = { working: options.working ?? false, booted: options.booted ?? 0, procs: options.procs ?? ([] as Proc[]), procsFail: false, discoverFail: false, treesGone: false, procsThrow: false }
  const repo = { id: 'r1', name: 'App', path: `${root}/work/app`, color: null, remote: 'github.com/o/app' }
  const discovery: Discovery = { bots: [], repos: [repo], worktrees: [], errors: [] }
  const ps = () =>
    JSON.stringify({ ok: true, result: { worktrees: state.treesGone ? [] : [{ workspaceKind: 'git', worktreeId: `r1::${wt}`, repoId: 'r1', path: wt, branch: 'refs/heads/feat', isMainWorktree: false, worktreeInstanceId: UUID, identity: { key: `wt2:local:${UUID}`, instanceId: UUID }, displayName: 'feat', agents: state.working ? [{ state: 'working' }] : [] }] } })
  const ran: string[][] = []
  const run: Runner = async (file, args) => {
    ran.push([file, ...args])
    if (file === ORCA) return ps()
    const sub0 = (args[0] === '-C' ? args.slice(2) : [...args]).join(' ')
    const failure = options.fail?.(file, sub0)
    if (failure) throw failure
    if (file === '/usr/sbin/lsof' || file === '/usr/bin/find') return ''
    if (file === GH) await options.ghGate
    if (file === GH) return JSON.stringify([{ number: 1, state: 'MERGED', headRefName: 'feat', isCrossRepository: false }])
    if (file === '/usr/bin/du') {
      if (options.duMs) await new Promise((resolve) => setTimeout(resolve, options.duMs))
      return `4\t${args[2]}\n`
    }
    const sub = (args[0] === '-C' ? args.slice(2) : [...args]).filter((a) => a !== '--no-optional-locks').join(' ')
    const known: Record<string, string> = {
      'remote get-url origin': 'git@github.com:o/app.git\n',
      'worktree list --porcelain': `worktree ${repo.path}\nbranch refs/heads/dev\n`,
      'for-each-ref --format=%(refname) refs/remotes/origin': 'refs/remotes/origin/dev\n',
      'symbolic-ref refs/remotes/origin/HEAD': 'refs/remotes/origin/dev\n',
      'symbolic-ref -q HEAD': 'refs/heads/feat\n',
      'status --porcelain --untracked-files=all --ignore-submodules=none': '',
      'rev-list --count HEAD --not --remotes=origin': '0\n',
      'for-each-ref --format=%(refname)%09%(committerdate:unix) refs/heads': 'refs/heads/dev\t1000\nrefs/heads/old-done\t1000\nrefs/heads/wip\t1000\n',
      'for-each-ref --merged=refs/remotes/origin/dev --format=%(refname) refs/heads': 'refs/heads/dev\nrefs/heads/old-done\n',
      'for-each-ref --format=%(refname) refs/heads': 'refs/heads/dev\nrefs/heads/old-done\nrefs/heads/wip\n'
    }
    return known[sub] ?? ''
  }
  const execs: { file: string; args: readonly string[] }[] = []
  const exec: Exec = async (file, args) => {
    execs.push({ file, args })
    return { code: file === '/usr/bin/open' ? (options.openCode ?? 0) : 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }
  const storage = new Map<string, unknown>()
  const posts: { event: string; payload: any }[] = []
  let clock = Date.now()
  let n = 0
  const deps: SpaceDeps = {
    run, exec, findBin: (c) => (c[0].endsWith('/npm') ? '/fake/bin/npm' : c[0].endsWith('/xcrun') ? '/fake/bin/xcrun' : null),
    home: root, uid: 501, pluginDir: `${root}/plugin`, now: () => clock, tmpRoot: `${root}/tmp`, gh: GH, selfPid: null,
    store: { get: async (k) => storage.get(k) ?? null, set: async (k, v) => void storage.set(k, v) },
    post: (event, payload) => {
      // exceeding the event limit can throw
      if (options.postThrows) throw new Error('notification limit')
      posts.push({ event, payload })
    },
    discover: async () => {
      if (state.discoverFail) throw new Error('Orca does not answer')
      return discovery
    },
    readProcs: async () => {
      if (state.procsThrow) throw new Error('ps')
      return state.procsFail ? null : { procs: state.procs, booted: state.booted }
    },
    disk: async () => ({ free: 100, total: 200 }),
    guard: { realpath: () => null, sameVolume: () => false },
    exists: async (p) => p === `${root}/.npm` || p.endsWith('CoreSimulator/Devices'),
    newId: () => `id${++n}`,
    planWaitMs: options.planWaitMs
  }
  const space = createSpace(deps)
  const event = <T>(name: string): T[] => posts.filter((p) => p.event === name).map((p) => p.payload as T)
  const scanned = async (): Promise<SpaceSnapshot> => {
    const { scanId } = space.scan()
    assert.ok(scanId)
    await until(() => event<{ scanId: string }>('space.result').some((r) => r.scanId === scanId))
    await until(() => space.busy() === null)
    return event<SpaceSnapshot>('space.result').pop()!
  }
  return { root, wt, tmp, space, state, execs, ran, storage, posts, event, scanned, tick: (ms: number) => void (clock += ms), clock: () => clock, setClock: (v: number) => void (clock = v) }
}

const LANG = 'ko' as const
const ID_WT = `wt:${UUID}`
const ID_BR = 'br:r1:old-done'

test('scan: returns a scanId at once, scans and saves in the background, and reports progress, result and free disk', async () => {
  const w = await world()
  const snap = await w.scanned()
  const rows = new Map(snap.rows.map((r) => [r.id, r]))
  assert.deepEqual([...rows.keys()].sort(), [ID_BR, ID_WT, 'br:r1:wip', 'cache:npm', 'cache:simAll', 'cache:simUnavailable', 'tmp:-old-gone'].sort())
  assert.equal(rows.get(ID_WT)!.verdict, 'remove')
  assert.equal(rows.get(ID_WT)!.bytes, 4096)
  assert.equal(rows.get(ID_BR)!.verdict, 'remove')
  assert.deepEqual(rows.get('br:r1:wip')!.reasons.includes('space.keep.branchNotMerged'), true)
  assert.equal(rows.get('tmp:-old-gone')!.verdict, 'remove')
  assert.deepEqual([rows.get('cache:npm')!.group, rows.get('cache:npm')!.bytes], ['cache', 4096])
  // unavailable simulators remove only part of the device folder, so their size is unknown and the folder is not measured twice
  assert.equal(rows.get('cache:simUnavailable')!.bytes, null)
  assert.equal(rows.get('cache:simAll')!.bytes, 4096)
  assert.equal(w.ran.filter((c) => c[0] === '/usr/bin/du' && c[3].endsWith('CoreSimulator/Devices')).length, 1)
  assert.deepEqual(snap.disk, { free: 100, total: 200 })
  assert.ok(w.event<SpaceProgress>('space.progress').length >= 2)
  assert.deepEqual(w.event<{ busy: unknown }>('space.busy').map((b) => b.busy), ['scan', null])
  assert.equal(((await w.space.get()).snapshot as SpaceSnapshot).rows.length, snap.rows.length)
})

test('scan: pressing again while scanning is refused (scanning), and cancelling ends without saving', async () => {
  const w = await world({ duMs: 60 })
  const first = w.space.scan()
  assert.ok(first.scanId)
  assert.deepEqual(w.space.scan(), { scanId: null, busy: 'scan' })
  assert.deepEqual(await w.space.get().then((g) => [g.busy, g.progress?.scanId]), ['scan', first.scanId])
  assert.deepEqual(w.space.cancel('nope'), { cancelled: false })
  assert.deepEqual(w.space.cancel(first.scanId), { cancelled: true })
  await until(() => w.space.busy() === null)
  assert.equal(w.storage.has('space'), false)
  assert.equal(w.event('space.result').length, 0)
  // afterwards it can scan again, and cancelling an old scanId does nothing
  assert.deepEqual(w.space.cancel(first.scanId), { cancelled: false })
  assert.ok(w.space.scan().scanId)
  await until(() => w.event('space.result').length === 1)
})

test('scan: if it fails as a whole, the earlier values stay and it is reported', async () => {
  const w = await world()
  const good = await w.scanned()
  w.state.discoverFail = true
  const { scanId } = w.space.scan()
  await until(() => w.event<{ scanId: string }>('space.result').some((r) => r.scanId === scanId))
  const failed = w.event<SpaceSnapshot>('space.result').pop()!
  assert.deepEqual(failed.rows, good.rows)
  assert.ok(failed.errors.includes('space.source.scan'))
  // the stored values are unchanged
  assert.deepEqual(((await w.space.get()).snapshot as SpaceSnapshot).at, good.at)
  await until(() => w.space.busy() === null)
})

test('preview: refuses a non-list or 201 items, ignores unknown ids, non-text and duplicates', async () => {
  const w = await world()
  await w.scanned()
  await assert.rejects(async () => w.space.plan({ items: 'wt:x', lang: LANG }), /./)
  await assert.rejects(async () => w.space.plan({ items: Array.from({ length: ITEMS_MAX + 1 }, (_, i) => `wt:${i}`), lang: LANG }), /./)
  const plan = await w.space.plan({ items: [ID_WT, ID_WT, 'wt:unknown', 'zzz', 7, null, {}, '/Users/u', '../x', 'tmp:\n', ID_BR], lang: LANG })
  assert.deepEqual(plan.rows.map((r) => r.id), [ID_WT, ID_BR])
  assert.deepEqual(plan.blocked, [])
  // exactly 200 are accepted
  const ok = await w.space.plan({ items: Array.from({ length: ITEMS_MAX }, (_, i) => `wt:${i}`), lang: LANG })
  assert.deepEqual([ok.rows.length, ok.key], [0, null])
})

test('preview: per row what, how much, how and cautions, the total, when measured and a key', async () => {
  const w = await world()
  const snap = await w.scanned()
  const plan = await w.space.plan({ items: [ID_WT, ID_BR, 'tmp:-old-gone', 'cache:npm'], lang: LANG })
  assert.deepEqual(plan.rows.map((r) => r.id), [ID_WT, ID_BR, 'tmp:-old-gone', 'cache:npm'])
  const [wt, br, tmp, npm] = plan.rows
  assert.deepEqual([wt.what, wt.bytes], ['작업 폴더: App / feat', 4096])
  assert.ok(wt.how.includes('작업 폴더 지우기') && wt.warn.some((x) => x.includes('되돌릴 수 없어요')))
  assert.deepEqual([br.what, br.bytes], ['브랜치: App / old-done', null])
  assert.ok(br.how.includes('git branch -d'))
  assert.ok(tmp.how.includes('휴지통') && tmp.warn.some((x) => x.includes('휴지통을 비워야')))
  assert.ok(npm.how.includes('npm cache clean'))
  assert.equal(plan.total, 4096 * 3)
  assert.equal(plan.bin, 4096)
  assert.equal(plan.measuredAt, snap.at)
  assert.ok(plan.notes[0].includes('에 스캔한 값이에요'))
  assert.match(plan.key!, /^\d+\.[0-9a-f]{32}$/)
  // English requests get English text
  const en = await w.space.plan({ items: [ID_WT], lang: 'en' })
  assert.equal(en.rows[0].what, 'Work folder: App / feat')
  assert.ok(!/[가-힣]/.test(JSON.stringify(en)))
})

test('preview: with nothing removable there is no key, and kept rows appear as blocked with the reason', async () => {
  const w = await world({ working: true })
  await w.scanned()
  const plan = await w.space.plan({ items: [ID_WT, 'br:r1:wip'], lang: LANG })
  assert.equal(plan.key, null)
  assert.deepEqual(plan.rows, [])
  assert.deepEqual(plan.blocked.map((b) => [b.id, b.name]), [[ID_WT, 'App / feat'], ['br:r1:wip', 'App / wip']])
  assert.ok(plan.blocked[0].reason.includes('에이전트가 일하는 중'))
  assert.ok(plan.blocked[1].reason.includes('머지되지 않았어요'))
})

test('preview: even if yesterday\'s scan said it could go, it is judged again now and changed rows show as blocked', async () => {
  const w = await world()
  await w.scanned()
  w.tick(24 * 3600 * 1000)
  w.state.working = true
  const plan = await w.space.plan({ items: [ID_WT, ID_BR], lang: LANG })
  assert.deepEqual(plan.rows.map((r) => r.id), [ID_BR])
  assert.deepEqual(plan.blocked.map((b) => b.id), [ID_WT])
  // the measured time is still the old one
  assert.ok(plan.measuredAt !== null && w.clock() - plan.measuredAt >= 24 * 3600 * 1000)
})

test('preview: a cache is blocked when something blocks (a booted simulator) and removable otherwise', async () => {
  const w = await world({ booted: 1 })
  await w.scanned()
  const plan = await w.space.plan({ items: ['cache:simAll', 'cache:simUnavailable'], lang: LANG })
  assert.deepEqual(plan.rows.map((r) => r.id), ['cache:simUnavailable'])
  assert.ok(plan.blocked[0].reason.includes('켜진 시뮬레이터'))
  // unreadable processes mean unknown, so blocked
  w.state.procsFail = true
  const unknown = await w.space.plan({ items: ['cache:npm'], lang: LANG })
  assert.deepEqual([unknown.rows.length, unknown.blocked.length], [0, 1])
})

test('removal: a wrong, missing or over-10-minute key calls nothing', async () => {
  const w = await world()
  await w.scanned()
  for (const key of [undefined, null, 7, '', 'nope', {}, '1.abc']) assert.deepEqual(w.space.run({ key, lang: LANG }), { runId: null, reason: 'changed' })
  const plan = await w.space.plan({ items: [ID_WT], lang: LANG })
  w.tick(PLAN_TTL + 1000)
  assert.deepEqual(w.space.run({ key: plan.key, lang: LANG }), { runId: null, reason: 'changed' })
  assert.equal(w.execs.length, 0)
  assert.equal(w.event('space.done').length, 0)
})

test('removal: the same key twice runs once, blocks scan and preview meanwhile, and saves and reports the result', async () => {
  const w = await world()
  await w.scanned()
  const plan = await w.space.plan({ items: [ID_WT, ID_BR, 'cache:npm', 'tmp:-old-gone'], lang: LANG })
  const first = w.space.run({ key: plan.key, lang: LANG })
  assert.ok(first.runId)
  assert.deepEqual(w.space.run({ key: plan.key, lang: LANG }), { runId: null, reason: 'already' })
  assert.deepEqual(w.space.scan(), { scanId: null, busy: 'run' })
  assert.equal((await w.space.plan({ items: [ID_WT], lang: LANG })).blocked[0].reason.includes('이미 돌고 있어요'), true)
  await until(() => w.event('space.done').length === 1)
  const done = w.event<SpaceDone>('space.done')[0]
  assert.equal(done.runId, first.runId)
  assert.equal(done.changed, false)
  // the Trash move was left because it is not the same volume (nothing is moved in tests)
  assert.deepEqual(done.removed.sort(), [ID_BR, ID_WT, 'cache:npm'].sort())
  assert.deepEqual(done.kept.map((k) => k.id), ['tmp:-old-gone'])
  assert.ok(done.kept[0].reason.includes('같은 디스크가 아니라서'))
  assert.equal(done.freed, 4096 * 2)
  assert.equal(done.binned, 0)
  // only the fixed ways were called: worktree rm (without --force), branch -d, npm's official command
  assert.deepEqual(w.execs.map((e) => [e.file, ...e.args]), [
    [ORCA, 'worktree', 'rm', '--worktree', `identity:wt2:local:${UUID}`, '--json'],
    ['/usr/bin/git', '-C', `${w.root}/work/app`, 'branch', '-d', 'old-done'],
    ['/fake/bin/npm', 'cache', 'clean', '--force']
  ])
  assert.equal(w.space.busy(), null)
  const got = await w.space.get()
  assert.deepEqual(got.done?.removed.sort(), done.removed.sort())
  assert.ok(got.snapshot!.rows.every((r) => !done.removed.includes(r.id)))
  assert.deepEqual(w.event<{ busy: unknown }>('space.busy').map((b) => b.busy).slice(-2), ['run', null])
  // a used key cannot be used again
  assert.deepEqual(w.space.run({ key: plan.key, lang: LANG }), { runId: null, reason: 'already' })
})

test('removal: if an agent started working after the preview, nothing is removed and it says it changed', async () => {
  const w = await world()
  await w.scanned()
  const plan = await w.space.plan({ items: [ID_WT, ID_BR], lang: LANG })
  w.state.working = true
  assert.ok(w.space.run({ key: plan.key, lang: LANG }).runId)
  await until(() => w.event('space.done').length === 1)
  const done = w.event<SpaceDone>('space.done')[0]
  assert.deepEqual([done.changed, done.removed], [true, []])
  assert.deepEqual(done.kept.map((k) => k.id).sort(), [ID_BR, ID_WT].sort())
  assert.ok(done.kept[0].reason.includes('그사이 바뀌었어요'))
  assert.equal(w.execs.length, 0)
})

test('removal: caches check blocks once more right before removing and keep if blocked', async () => {
  const w = await world()
  await w.scanned()
  const plan = await w.space.plan({ items: ['cache:simUnavailable', 'cache:npm'], lang: LANG })
  assert.equal(plan.rows.length, 2)
  // npm started after the preview (simUnavailable has no block). The verdict set already includes the block, so it counts as changed.
  w.state.procs = [proc('npm', 'npm install')]
  assert.ok(w.space.run({ key: plan.key, lang: LANG }).runId)
  await until(() => w.event('space.done').length === 1)
  const done = w.event<SpaceDone>('space.done')[0]
  assert.deepEqual([done.changed, done.removed], [true, []])
  assert.equal(w.execs.length, 0)
})

test('removal: scanning is blocked while removing, and removal while scanning', async () => {
  const w = await world({ duMs: 40 })
  const { scanId } = w.space.scan()
  assert.ok(scanId)
  const plan = await w.space.plan({ items: [ID_WT], lang: LANG })
  assert.equal(plan.key, null)
  assert.ok(plan.blocked[0].reason.includes('이미 돌고 있어요'))
  assert.deepEqual(w.space.run({ key: '1.x', lang: LANG }), { runId: null, reason: 'changed' })
  w.space.cancel(scanId)
  await until(() => w.space.busy() === null)
})

test('removal: cannot remove while scanning after a key was issued (busy)', async () => {
  const w = await world({ duMs: 40 })
  await w.scanned()
  const plan = await w.space.plan({ items: [ID_BR], lang: LANG })
  const { scanId } = w.space.scan()
  assert.ok(scanId)
  assert.deepEqual(w.space.run({ key: plan.key, lang: LANG }), { runId: null, reason: 'busy' })
  w.space.cancel(scanId)
  await until(() => w.space.busy() === null)
  // a blocked key does not count as used and can be used later
  assert.ok(w.space.run({ key: plan.key, lang: LANG }).runId)
  await until(() => w.event('space.done').length === 1)
})

test('even if events throw (rate limit), no "in progress" is left behind and the work finishes', async () => {
  const w = await world({ postThrows: true })
  const { scanId } = w.space.scan()
  assert.ok(scanId)
  await until(() => w.space.busy() === null)
  const got = await w.space.get()
  assert.ok(got.snapshot && got.snapshot.rows.length > 0, 'the result was saved')
  const plan = await w.space.plan({ items: [ID_BR], lang: LANG })
  assert.ok(plan.key)
  assert.ok(w.space.run({ key: plan.key, lang: LANG }).runId)
  await until(() => w.space.busy() === null)
  assert.deepEqual((await w.space.get()).done?.removed, [ID_BR])
})

test('scan progress is not sent in bursts (first and last are always sent)', async () => {
  const w = await world()
  await w.scanned()
  const progress = w.event<SpaceProgress>('space.progress')
  assert.ok(progress.length >= 2 && progress.length <= 4, String(progress.length))
  assert.equal(progress[0].done, 0)
  assert.equal(progress[progress.length - 1].done, progress[progress.length - 1].total)
})

// ───────────── why something was unread ─────────────

const caused = (cause: 'noRepo' | 'auth' | 'network' | null, code = 1) => new ReadFailure('err.read.exitCode', { code }, cause)

test('scan: unread sources carry repository name and reason (key and values) in result, storage and reread; keys, not text', async () => {
  const w = await world({ fail: (file, sub) => (sub.startsWith('fetch --prune') ? caused('noRepo', 128) : file === GH ? caused('auth') : undefined) })
  const snap = await w.scanned()
  assert.deepEqual([...snap.errors].sort(), ['space.source.fetch', 'space.source.gh'])
  const want = [
    { source: 'space.source.fetch', repo: 'App', key: 'space.why.noRepo' },
    { source: 'space.source.gh', repo: 'App', key: 'space.why.auth' }
  ]
  assert.deepEqual([...(snap.why ?? [])].sort((a, b) => a.source.localeCompare(b.source)), want)
  assert.equal(snap.whyMore ?? 0, 0)
  assert.deepEqual((w.storage.get('space') as SpaceSnapshot).why?.length, 2)
  assert.deepEqual((await w.space.get()).snapshot?.why?.length, 2)
  // when everything reads, there are no reasons
  const ok = await (await world()).scanned()
  assert.deepEqual([ok.errors, ok.why ?? [], ok.whyMore ?? 0], [[], [], 0])
})

test('scan: a total failure keeps the earlier reasons along with the earlier values', async () => {
  const w = await world({ fail: (file) => (file === GH ? caused('auth') : undefined) })
  const good = await w.scanned()
  assert.equal(good.why?.length, 1)
  w.state.discoverFail = true
  const { scanId } = w.space.scan()
  await until(() => w.event<{ scanId: string }>('space.result').some((r) => r.scanId === scanId))
  const failed = w.event<SpaceSnapshot>('space.result').pop()!
  assert.deepEqual(failed.why, good.why)
  assert.ok(failed.errors.includes('space.source.scan'))
})

test('whyLines: same repository, source and reason make one line; many are cut at 8 with the rest counted; names are cleaned', () => {
  const e = (source: string, repo: string | undefined, key: string, vars?: Record<string, number>) => ({ source, failure: new Error('x'), ...(repo === undefined ? {} : { repo }), ...(key ? { why: { key, ...(vars ? { vars } : {}) } } : {}) })
  const one = whyLines([e('space.source.gh', 'a', 'space.why.noRepo'), e('space.source.gh', 'a', 'space.why.noRepo'), e('space.source.gh', 'b', 'space.why.noRepo'), e('space.source.gh', 'a', 'space.why.auth')])
  assert.deepEqual(one.why.map((x) => [x.repo, x.key]), [['a', 'space.why.auth'], ['a', 'space.why.noRepo'], ['b', 'space.why.noRepo']])
  assert.equal(one.whyMore, 0)
  // errors without a reason (Orca lists and so on) get no line
  assert.deepEqual(whyLines([e('common.source.orcaJobs', undefined, '')]), { why: [], whyMore: 0 })
  // a reason without a repository is fine (repo null)
  assert.deepEqual(whyLines([e('space.source.open', undefined, 'space.why.other')]).why, [{ source: 'space.source.open', repo: null, key: 'space.why.other' }])
  // values (vars) are kept too
  assert.deepEqual(whyLines([e('space.source.fetch', 'a', 'space.why.timeout', { n: 60 })]).why[0].vars, { n: 60 })
  // many repositories: 8 lines and the rest
  const many = whyLines(Array.from({ length: 13 }, (_, i) => e('space.source.fetch', `repo-${i}`, 'space.why.network')))
  assert.deepEqual([many.why.length, many.whyMore], [8, 5])
  // control characters are removed from names, cut at 60; empty gives repo null
  const odd = whyLines([e('space.source.git', 'bad\u0000na\nme\u202e', 'space.why.other'), e('space.source.fetch', 'x'.repeat(200), 'space.why.other'), e('space.source.gh', '  ', 'space.why.other')]).why
  // sorted by source name: fetch, gh, git
  assert.deepEqual(odd.map((x) => x.repo), ['x'.repeat(60), null, 'badname'])
})

// ───────────── Open in Finder ─────────────

const opens = (w: { execs: { file: string; args: readonly string[] }[] }) => w.execs.filter((e) => e.file === '/usr/bin/open').map((e) => [...e.args])

test('Open in Finder: the worker finds the path again from the row key (work folder, temp folder, branch\'s repository, cache)', async () => {
  const w = await world()
  await mkdir(`${w.root}/work/app`, { recursive: true })
  await mkdir(`${w.root}/.npm`, { recursive: true })
  const ask = (id: string) => w.space.reveal({ id, lang: LANG })
  assert.deepEqual(await ask(ID_WT), { opened: 'self' })
  assert.deepEqual(await ask('tmp:-old-gone'), { opened: 'self' })
  assert.deepEqual(await ask(ID_BR), { opened: 'self' })
  assert.deepEqual(await ask('cache:npm'), { opened: 'self' })
  assert.deepEqual(opens(w), [[w.wt], [`${w.root}/tmp/claude-501/-old-gone`], [`${w.root}/work/app`], [`${w.root}/.npm`]])
})

test('Open in Finder: a path slipped in by the panel is not used; unknown rows and odd keys are not opened', async () => {
  const w = await world()
  assert.deepEqual(await w.space.reveal({ id: ID_WT, path: '/etc', lang: LANG } as never), { opened: 'self' })
  assert.deepEqual(opens(w), [[w.wt]])
  const before = opens(w).length
  for (const id of [undefined, 7, '', 'wt:', 'bogus', 'tmp:..', 'tmp:.', 'tmp:a/b', 'tmp:/etc', 'tmp:\n', 'cache:nope', 'cache:', 'wt:/etc/passwd', 'br::x', `wt:${'x'.repeat(400)}`]) {
    let answer: unknown = 'threw'
    try {
      answer = await w.space.reveal({ id, lang: LANG })
    } catch (error) {
      assert.equal((error as { code?: string }).code, 'invalid_params', String(id))
      continue
    }
    assert.deepEqual(answer, { opened: null }, String(id))
  }
  assert.equal(opens(w).length, before)
})

test('Open in Finder: a work folder Orca no longer knows uses the place noted at the last scan, else the closest parent', async () => {
  const w = await world()
  await w.scanned()
  w.state.treesGone = true
  assert.deepEqual(await w.space.reveal({ id: ID_WT, lang: LANG }), { opened: 'self' })
  // if the repository folder is not on disk, the closest existing parent (the mkdtemp folder)
  assert.deepEqual(await w.space.reveal({ id: ID_BR, lang: LANG }), { opened: 'parent' })
  assert.deepEqual(opens(w), [[w.wt], [w.root]])
  // a row never noted (a key never seen) is not opened
  assert.deepEqual(await w.space.reveal({ id: 'wt:99999999-2222-3333-4444-555555555555', lang: LANG }), { opened: null })
  assert.equal(opens(w).length, 2)
})

test('Open in Finder: works while scanning or removing, and simultaneous presses on a row open once', async () => {
  const w = await world({ duMs: 60 })
  const first = w.space.scan()
  assert.ok(first.scanId)
  const both = await Promise.all([w.space.reveal({ id: ID_WT, lang: LANG }), w.space.reveal({ id: ID_WT, lang: LANG })])
  assert.deepEqual(both, [{ opened: 'self' }, { opened: 'self' }])
  assert.equal(opens(w).length, 1)
  w.space.cancel(first.scanId)
  await until(() => w.space.busy() === null)
})

test('Open in Finder: null if open fails', async () => {
  const bad = await world({ openCode: 1 })
  assert.deepEqual(await bad.space.reveal({ id: ID_WT, lang: LANG }), { opened: null })
})

test('Open in Finder: values in storage are not trusted (the panel shares it); only places the worker read itself', async () => {
  const w = await world()
  // a value the panel could inject: point an unknown row at any folder
  w.storage.set('spacePaths', { 'wt:99999999-2222-3333-4444-555555555555': '/etc', 'cache:pnpm': '/etc' })
  assert.deepEqual(await w.space.reveal({ id: 'wt:99999999-2222-3333-4444-555555555555', lang: LANG }), { opened: null })
  assert.deepEqual(await w.space.reveal({ id: 'cache:pnpm', lang: LANG }), { opened: null })
  assert.equal(opens(w).length, 0)
})

test('Open in Finder: a preview after a scan (even if Orca cannot read the row) does not lose the earlier places', async () => {
  const w = await world()
  await w.scanned()
  w.state.treesGone = true
  await w.space.plan({ items: [ID_WT], lang: LANG })
  assert.deepEqual(await w.space.reveal({ id: ID_WT, lang: LANG }), { opened: 'self' })
  assert.deepEqual(opens(w), [[w.wt]])
})

test('Open in Finder: temp folders accept only Claude-shaped names, and a name neither scanned nor on disk is not opened', async () => {
  const w = await world()
  await mkdir(`${w.root}/tmp/claude-501/Evil.app`, { recursive: true })
  for (const id of ['tmp:Evil.app', 'tmp:-bad.name', 'tmp:-with space']) {
    await assert.rejects(() => w.space.reveal({ id, lang: LANG }), (error: unknown) => (error as { code?: string }).code === 'invalid_params')
  }
  assert.deepEqual(await w.space.reveal({ id: 'tmp:-never-seen', lang: LANG }), { opened: null })
  assert.equal(opens(w).length, 0)
  // a scanned name opens its folder (opening a parent for a vanished one is covered by the br: test above)
  await w.scanned()
  assert.deepEqual(await w.space.reveal({ id: 'tmp:-old-gone', lang: LANG }), { opened: 'self' })
})

test('whyLines: the same errors give the same lines whatever order they were read (sorted then cut)', () => {
  const e = (source: string, repo: string) => ({ source, failure: new Error('x'), repo, why: { key: 'space.why.network' } })
  const a = Array.from({ length: 12 }, (_, i) => e('space.source.fetch', `repo-${String(i).padStart(2, '0')}`))
  const forward = whyLines(a)
  const backward = whyLines([...a].reverse())
  assert.deepEqual(forward, backward)
  assert.deepEqual(forward.why.map((x) => x.repo), Array.from({ length: 8 }, (_, i) => `repo-${String(i).padStart(2, '0')}`))
})

// ───────────── long previews (a panel request ends at 120 seconds) ─────────────

const gate = () => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => (open = resolve))
  return { promise, open }
}
const ghCalls = (ran: string[][]) => ran.filter((c) => c[0] === GH).length
/**
 * Asks again until the check is done, as the panel does. These tests shorten the wait to 10 ms, so on a busy machine even
 * a check that is free to finish can answer "still checking" first.
 */
async function settled(w: Awaited<ReturnType<typeof world>>, answer: ReturnType<typeof w.space.plan>) {
  const end = Date.now() + 4000
  let plan = await answer
  while (plan.pending && Date.now() < end) plan = await w.space.planWait({ planId: plan.pending, lang: 'ko' })
  return plan
}

test('preview: a long check answers "still checking", and the key from asking again can remove; the check runs once', async () => {
  const slow = gate()
  const w = await world({ ghGate: slow.promise, planWaitMs: 10 })
  const first = await w.space.plan({ items: [`wt:${UUID}`], lang: 'ko' })
  assert.ok(first.pending)
  assert.deepEqual([first.key, first.rows, first.blocked], [null, [], []])
  // if not done yet, "still checking" again with the same id
  const again = await w.space.planWait({ planId: first.pending, lang: 'ko' })
  assert.equal(again.pending, first.pending)
  slow.open()
  const done = await settled(w, w.space.planWait({ planId: first.pending, lang: 'ko' }))
  assert.equal(done.pending, undefined)
  assert.deepEqual(done.rows.map((r) => r.id), [`wt:${UUID}`])
  assert.ok(done.key)
  assert.equal(ghCalls(w.ran), 1)
  assert.equal(w.space.run({ key: done.key, lang: 'ko' }).reason, null)
  await until(() => w.space.busy() === null)
})

test('preview: asking for the same while checking shares the running check; something else is checked separately', async () => {
  const slow = gate()
  const w = await world({ ghGate: slow.promise, planWaitMs: 10 })
  const a = await w.space.plan({ items: [`wt:${UUID}`], lang: 'ko' })
  const b = await w.space.plan({ items: [`wt:${UUID}`, `wt:${UUID}`], lang: 'ko' })
  assert.equal(b.pending, a.pending)
  const c = await w.space.plan({ items: ['tmp:-old-gone'], lang: 'ko' })
  assert.notEqual(c.pending, a.pending)
  slow.open()
  assert.ok((await settled(w, w.space.planWait({ planId: a.pending, lang: 'ko' }))).key)
  // asking again after it finished checks anew
  const calls = ghCalls(w.ran)
  await settled(w, w.space.plan({ items: [`wt:${UUID}`], lang: 'ko' }))
  assert.equal(ghCalls(w.ran), calls + 1)
})

test('preview follow-up: unknown ids and non-text are refused', async () => {
  const w = await world()
  for (const planId of [undefined, null, 5, '', 'nope', {}]) {
    await assert.rejects(w.space.planWait({ planId, lang: 'ko' }), (error: unknown) => (error as { code?: string }).code === 'invalid_params')
  }
})

test('preview: a failing request does not break an earlier running check', async () => {
  const slow = gate()
  const w = await world({ ghGate: slow.promise, planWaitMs: 10 })
  const first = await w.space.plan({ items: [`wt:${UUID}`], lang: 'ko' })
  w.state.discoverFail = true
  const second = await settled(w, w.space.plan({ items: ['tmp:-old-gone'], lang: 'ko' })).catch((error: Error) => error)
  assert.ok(second instanceof Error)
  slow.open()
  // the check started first had already read the lists, so it finishes
  assert.ok((await settled(w, w.space.planWait({ planId: first.pending, lang: 'ko' }))).key)
})

test('preview: if the check fails after answering "still checking", asking again reports the failure', async () => {
  const slow = gate()
  const w = await world({ ghGate: slow.promise, planWaitMs: 10 })
  const first = await w.space.plan({ items: [`wt:${UUID}`], lang: 'ko' })
  w.state.procsThrow = true
  slow.open()
  await assert.rejects(settled(w, w.space.planWait({ planId: first.pending, lang: 'ko' })))
  // a failed check is not reused; it checks anew
  w.state.procsThrow = false
  assert.ok((await settled(w, w.space.plan({ items: [`wt:${UUID}`], lang: 'ko' }))).key)
})
