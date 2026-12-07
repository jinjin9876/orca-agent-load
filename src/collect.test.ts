import { afterEach, assert, mountWorker, test } from 'orca/testing'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createCollector, realDeps, type ColorStore, type Deps } from './collect'
import { createControl } from './control'
import { t, type Lang } from './i18n/index'
import { PATHS } from './config'
import { PALETTE } from './discover'
import { BOT_LIST, BOT_NAMES, GPU_CLIENTS, GPU_TOTAL, HOME, LSOF, NOW, PROJECT_BOTS_SAMPLE, psLine, REPO_LIST, SIM_UDID, SIMCTL, WORKTREES } from './fixtures/samples'
import type { ReadError } from './protocol'
import { failText, ReadFailure } from './read'
import { SCRIPTS } from './schedule'
import * as main from './worker'

// keeps tests that start the real worker from calling this Mac's real adb
process.env.AGENT_LOAD_NO_ADB = '1'
const temps: string[] = []
/** only folders mkdtemp made are cleaned up */
afterEach(async () => {
  for (const dir of temps.splice(0)) if (dir.startsWith(`${tmpdir()}/rm-collect-`)) await rm(dir, { recursive: true })
})
/** Makes bot folders in a temporary home (<home>/<bot folder>/<folder>/bot.json). The bot id is the folder name. */
async function putBots(home: string): Promise<void> {
  for (const [folder, name] of Object.entries(BOT_NAMES)) {
    await mkdir(`${home}/${PATHS.bots}/${folder}`, { recursive: true })
    await writeFile(`${home}/${PATHS.bots}/${folder}/bot.json`, JSON.stringify({ id: folder, name }), { flag: 'w' })
  }
}
/** A Mac with bots: bot folders in a temporary home and the user's table linking projects to bots. */
async function withBots(mac: ReturnType<typeof fakeMac>, colors?: ColorStore) {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  temps.push(home)
  await putBots(home)
  mac.deps.home = home
  return { ...koCollector(mac.deps, async () => PROJECT_BOTS_SAMPLE, undefined, undefined, colors), home }
}

/** A fake Mac answering each command with samples. The clock moves only with sleep and tick. */
/** failure: the error a broken command gives; by default a fake error with fixed text. */
function fakeMac(broken: readonly string[] = [], failure: () => Error = () => new Error('5초 안에 답이 없음')) {
  const calls: string[] = []
  let now = NOW
  let cpu = 100
  const answers: Record<string, (args: readonly string[]) => string> = {
    ps: () => psLine({ pid: 400, time: `0:${((now - NOW) / 1000 + 1).toFixed(2)}`, name: 'WindowServer', command: '/System/Library/WindowServer' }),
    lsof: () => LSOF,
    'ioreg clients': () => GPU_CLIENTS.replace('1000000000', String(1_000_000_000 + (now - NOW) * 100_000)),
    'ioreg total': () => GPU_TOTAL,
    memory_pressure: () => 'System-wide memory free percentage: 75%',
    python3: () => '400 ' + (10 + (now - NOW) / 2000).toFixed(3),
    xcrun: () => SIMCTL,
    'orca bot': () => BOT_LIST,
    'orca repo': () => REPO_LIST,
    orca: () => WORKTREES,
    git: () => { throw new Error('this test never calls git') }
  }
  const deps: Deps = {
    home: HOME, platform: 'darwin', cores: 10, memory: 1000,
    now: () => now,
    // sleeping together advances the clock once, and every read started before finishes
    sleep: async (ms) => {
      const until = now + ms
      await new Promise((done) => setTimeout(done, 0))
      now = Math.max(now, until)
    },
    ticks: () => ({ busy: cpu + (now - NOW) * 2, total: 1000 + (now - NOW) * 10 }),
    async run(file, args) {
      const base = file.split('/').at(-1)!
      // orca counts the bot list and repository list separately (the work folder list is plain orca)
      const name = base === 'ioreg' ? (args.includes('IOAccelerator') ? 'ioreg total' : 'ioreg clients') : base === 'orca' && (args[0] === 'bot' || args[0] === 'repo') ? `orca ${args[0]}` : base
      calls.push(name)
      if (broken.includes(name)) throw failure()
      return answers[name](args)
    }
  }
  return { deps, calls, tick: (ms: number) => (now += ms) }
}
/**
 * These tests read Korean text: without a language they ask in Korean. Tests of the no-language case (English) use
 * createCollector directly.
 */
const inKo = (c: ReturnType<typeof createCollector>) => ({
  ...c,
  snapshot: (fresh = false, lang: Lang = 'ko') => c.snapshot(fresh, lang),
  waits: (days: number, lang: Lang = 'ko') => c.waits(days, lang),
  world: (lang: Lang = 'ko') => c.world(lang)
})
const koCollector = (...args: Parameters<typeof createCollector>) => inKo(createCollector(...args))
const collector = (mac: ReturnType<typeof fakeMac>) => koCollector(mac.deps, async () => ({}))

test('CPU and per-bot GPU appear from the first snapshot, and are not missing with a long refresh interval', async () => {
  const mac = fakeMac()
  const { snapshot } = collector(mac)
  const first = await snapshot()
  assert.deepEqual(first.cpu, { used: 2, unassigned: 0.5, busy: false })
  assert.deepEqual(first.memory, { total: 1000, used: 250 })
  assert.equal(first.gpu, 30)
  assert.equal(Math.round(first.groups.at(-1)!.gpu!), 10)
  const ps = () => mac.calls.filter((c) => c === 'ps').length
  // up to 10 seconds the difference with the earlier value is used; longer ago it is not "now", so read twice quickly
  for (const [seconds, reads] of [[1, 1], [10, 1], [30, 2], [3600, 2]]) {
    mac.tick(seconds * 1000)
    const before = ps()
    const s = await snapshot()
    assert.deepEqual([ps() - before, Math.round(s.groups.at(-1)!.gpu!), Math.round(s.cpu!.used), s.errors], [reads, 10, 2, []])
  }
})

test('adds ended children\'s CPU to the parent row and drops inconsistent values', async () => {
  const cpuOf = (s: Awaited<ReturnType<ReturnType<typeof collector>['snapshot']>>, name: string) =>
    s.groups.flatMap((g) => g.units.flatMap((u) => u.items)).find((i) => i.name === name)?.cpu
  const s = await collector(fakeMac()).snapshot()
  assert.deepEqual([cpuOf(s, 'WindowServer'), cpuOf(s, '맥 내부·금방 끝난 작업')], [1.5, 0.5])
  const wild = fakeMac()
  const run = wild.deps.run
  let reads = 0
  wild.deps.run = (file, args) => (file.endsWith('python3') ? Promise.resolve(`400 ${++reads * 1000}`) : run(file, args))
  const capped = await collector(wild).snapshot()
  // absurdly large values are dropped, giving the earlier behaviour
  assert.deepEqual([cpuOf(capped, 'WindowServer'), capped.cpu?.unassigned], [1, 1])
  const none = fakeMac(['python3'])
  const { snapshot } = collector(none)
  const tried = () => none.calls.filter((c) => c === 'python3').length
  // if it fails it is not called again for 10 seconds, still reporting it as unread
  await snapshot()
  none.tick(3000)
  assert.deepEqual([(await snapshot()).errors.map((e) => e.source), tried()], [['금방 끝난 작업'], 1])
  none.tick(10_000)
  await snapshot()
  assert.equal(tried(), 2)
})

test('concurrent calls read once, and slow commands run once per 10 seconds', async () => {
  const mac = fakeMac()
  const { snapshot } = collector(mac)
  const [a, b] = await Promise.all([snapshot(), snapshot()])
  assert.equal(a === b, true)
  mac.tick(400)
  assert.equal((await snapshot()) === a, true)
  const count = (name: string) => mac.calls.filter((c) => c === name).length
  assert.deepEqual([count('ps'), count('lsof')], [2, 1])
  mac.tick(3000)
  await snapshot()
  assert.deepEqual([count('ps'), count('lsof'), count('orca')], [3, 1, 1])
  mac.tick(10_000)
  await snapshot()
  assert.deepEqual([count('ps'), count('lsof'), count('orca')], [4, 2, 2])
})

test('refresh skips cached values, and while running reads again afterwards', async () => {
  const mac = fakeMac()
  const { snapshot } = collector(mac)
  const count = (name: string) => mac.calls.filter((c) => c === name).length
  const first = await snapshot()
  const fresh = await snapshot(true)
  assert.equal(fresh === first, false)
  // rapid presses never make the gap between two reads under 0.5 seconds
  assert.ok(fresh.at - first.at >= 500)
  assert.deepEqual(['lsof', 'orca', 'xcrun'].map(count), [2, 2, 2])
  mac.tick(3000)
  const running = snapshot()
  const pressed = snapshot(true)
  assert.equal((await running) === (await pressed), false)
  assert.deepEqual(['lsof', 'orca', 'xcrun'].map(count), [3, 3, 3])
})

test('a slow read does not start overlapping ones', async () => {
  const mac = fakeMac()
  const fast = mac.deps.run
  let release = () => {}
  mac.deps.run = (file, args) => (file.endsWith('lsof') ? new Promise((done) => (release = () => done(LSOF))) : fast(file, args))
  const { snapshot } = collector(mac)
  const a = snapshot()
  mac.tick(5000)
  const b = snapshot()
  assert.equal(a === b, true)
  release()
  await a
})

test('the rest appear even if storage cannot be read', async () => {
  const { snapshot, waits } = koCollector(fakeMac().deps, () => Promise.reject(new Error('저장소 오류')))
  const s = await snapshot()
  assert.deepEqual(s.errors, [{ source: '프로젝트와 봇 표', message: '저장소 오류' }])
  assert.equal(s.cpu?.used, 2)
  assert.deepEqual(await waits(1), [])
})

test('one failure leaves the rest, and the failed value stays with its reason', async () => {
  for (const [name, source] of [['python3', '금방 끝난 작업'], ['ioreg total', 'GPU'], ['ioreg clients', '봇별 GPU'], ['lsof', '작업 폴더'], ['orca', 'Orca 작업'], ['orca bot', 'Orca 봇 목록'], ['orca repo', 'Orca 저장소 목록'], ['xcrun', '시뮬레이터'], ['memory_pressure', '메모리'], ['ps', 'CPU']]) {
    const s = await collector(fakeMac([name])).snapshot()
    assert.deepEqual(s.errors, [{ source, message: '5초 안에 답이 없음' }])
    assert.equal(s.cpu === null, name === 'ps')
    assert.equal(s.gpu === null, name === 'ioreg total')
    // only using owners have rows: on this Mac only the Mac row ("other")
    assert.deepEqual(s.groups.map((g) => g.id), ['etc'], name)
    // owners has every owner appearing in rows (including projects in the Jobs tab), with "other" last
    assert.equal(s.owners.at(-1)!.key, 'etc')
    for (const ref of [...s.groups.map((g) => g.id), ...s.jobs.map((j) => j.bot.id)]) assert.ok(s.owners.some((o) => o.key === ref), ref)
    assert.deepEqual(s.slots.map((x) => x.users === null), [name === 'ps' || name === 'xcrun', name === 'ps', name === 'ps', name === 'ps'])
    assert.equal(s.heavyWork === null, name === 'ps')
  }
})

/**
 * A Mac with all snapshot text: nothing unread, and bot chats, slot users, heavy work, folded rows, waiters and unreadable
 * settings (schedule.problem). Sample data such as folders and titles are all made up in English, so any Hangul in the
 * snapshot is text the worker wrote. Uses a temporary home.
 */
async function fullMac() {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  const dir = `${home}/${PATHS.macLoad}`
  await mkdir(dir, { recursive: true })
  for (const name of SCRIPTS) await writeFile(`${dir}/${name}`, '#!/bin/bash\n# settings-version: 1\n', { flag: 'w' })
  // a broken settings file fills schedule.problem
  await writeFile(`${dir}/settings.json`, '{', { flag: 'w' })
  const at = Math.floor(NOW / 1000)
  const log = [`${at - 60} build WAIT_COUNT 1 0 0 0 - 900`, `${at - 50} build WAIT_COUNT 1 0 0 0 demo-board 902`, `${at - 30} quick OK_QUICK 1 0 0 0 - 901`]
  await writeFile(`${dir}/history.log`, log.join('\n') + '\n', { flag: 'w' })
  const mac = fakeMac()
  mac.deps.home = home
  const ps = [
    { pid: 400, name: 'WindowServer', command: '/System/Library/WindowServer' },
    { pid: 901, name: 'python3', command: 'python3 /x/quick.py' },
    { pid: 700, name: 'java', command: 'java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.14', rssMb: 3000 },
    { pid: 701, name: 'godot', command: 'godot --headless gen', rssMb: 3000 },
    { pid: 702, name: 'qemu-system-aarc', command: '/sdk/qemu-system-aarch64 -x' },
    { pid: 703, name: 'Browser Helper', command: '/Applications/Browser.app/Contents/Browser Helper.app/Contents/MacOS/Browser Helper' },
    { pid: 704, name: 'xcodebuild', command: 'xcodebuild test' },
    { pid: 705, name: 'chrome-headless-', command: '/x/chrome-headless-shell --headless' },
    { pid: 706, name: 'claude', command: '/x/claude --input-format stream-json' },
    { pid: 50, name: 'launchd_sim', command: `launchd_sim /Users/u/Library/Developer/CoreSimulator/Devices/${SIM_UDID}/data/x.plist` },
    ...Array.from({ length: 20 }, (_, i) => ({ pid: 100 + i, name: `d${i}`, command: `/usr/libexec/d${i}`, rssMb: 1 }))
  ].map((p) => psLine({ ...p, age: '20:00' })).join('\n')
  const chat = {
    worktreeId: 'folder:b2', path: `${HOME}/.orca/bots/theta`, displayName: 'Theta', parent: null,
    agents: [{ state: 'working', stateStartedAt: NOW - 3 * 60_000, taskTitle: null, conversationName: 'main', lastAssistantMessage: 'checking' }]
  }
  const run = mac.deps.run
  mac.deps.run = async (file, args, timeout) => {
    const name = file.split('/').at(-1)
    if (name === 'ps') return ps
    if (name === 'orca' && args[0] === 'worktree') return JSON.stringify({ ok: true, result: { worktrees: [chat], truncated: false } })
    if (name === 'lsof') return 'p706\nfcwd\nn/Users/u/.orca/bots/theta\n'
    return run(file, args, timeout)
  }
  return { home, make: () => createCollector(mac.deps, async () => ({})) }
}
const strings = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
const hangul = (value: unknown) => strings(value).filter((text) => /[가-힣]/.test(text))
/** collects only values holding text (numbers and times differ per read) */
const wordsOf = (s: Awaited<ReturnType<ReturnType<typeof createCollector>['snapshot']>>) => ({
  groups: s.groups.map((g) => [g.name, g.units.map((u) => [u.name, u.items.map((i) => i.name)])]),
  jobs: s.jobs.map((j) => [j.title, j.under]),
  slots: s.slots.map((x) => x.users?.map((u) => u.name) ?? null),
  waiting: s.waiting.map((w) => w.bot.name),
  heavy: s.heavyWork?.map((h) => h.users.map((u) => u.name)),
  problem: s.schedule.problem,
  errors: [...s.errors].sort((a, b) => (a.source < b.source ? -1 : 1))
})

test('an English snapshot has no Hangul at all, and interleaved English and Korean requests do not mix (temporary home)', async () => {
  const { home, make } = await fullMac()
  const en = await make().snapshot(false, 'en')
  // first confirm the places are filled: no Hangul because they are empty would test nothing
  const filled = [en.groups.some((g) => g.units.length), en.jobs.length, en.waiting.length, en.slots.some((x) => x.users?.length), en.heavyWork?.some((h) => h.users.length), en.schedule.problem]
  assert.ok(filled.every(Boolean), JSON.stringify(filled))
  assert.ok(en.groups.flatMap((g) => g.units.flatMap((u) => u.items.map((i) => i.name))).includes(t('en', 'common.fold', { n: 20 })))
  assert.deepEqual(hangul(en), [])
  const ko = await make().snapshot(false, 'ko')
  assert.ok(hangul(ko).length > 0)
  assert.deepEqual(en.waiting.map((w) => (w.bot.name === 'No name' ? '이름 없음' : w.bot.name)), ko.waiting.map((w) => w.bot.name))
  assert.equal(ko.schedule.problem, t('ko', 'err.settings.broken'))
  assert.equal(en.schedule.problem, t('en', 'err.settings.broken'))
  // interleaving requests of different languages on one collector gives the same text as separate ones
  const one = make()
  const order: ('en' | 'ko')[] = ['en', 'ko', 'ko', 'en', 'en', 'ko']
  const mixed = await Promise.all(order.map((lang) => one.snapshot(false, lang)))
  const again = await Promise.all(order.map((lang) => one.snapshot(true, lang)))
  for (const [i, lang] of order.entries()) {
    assert.deepEqual(wordsOf(mixed[i]), wordsOf(lang === 'en' ? en : ko), `${i} ${lang}`)
    assert.deepEqual(wordsOf(again[i]), wordsOf(lang === 'en' ? en : ko), `again ${i} ${lang}`)
    if (lang === 'en') assert.deepEqual([hangul(mixed[i]), hangul(again[i])], [[], []])
  }
  if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

/**
 * A Mac and home (temporary folder) producing a named error for every unreadable value. Errors are ReadFailure, so written in
 * the request's language.
 */
async function allBroken() {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  const dir = `${home}/${PATHS.macLoad}`
  // a folder or file where something is read makes it fail with EISDIR or ENOTDIR: limits.env, queue, progress
  await mkdir(`${dir}/limits.env`, { recursive: true })
  await writeFile(`${dir}/queue`, '', { flag: 'w' })
  await writeFile(`${home}/${PATHS.progress}`, '', { flag: 'w' })
  const mac = fakeMac(['python3', 'ioreg total', 'ioreg clients', 'lsof', 'orca', 'xcrun', 'memory_pressure'], () => new ReadFailure('err.read.timeout', { n: 5 }))
  mac.deps.home = home
  const make = () => createCollector(mac.deps, () => Promise.reject(new Error('table down')), () => Promise.reject(new Error('held down')), () => Promise.reject(new Error('setup down')))
  return { home, make }
}
const sourcesOf = (s: { errors: { source: string }[] }) => s.errors.map((e) => e.source)

test('an English snapshot has no Hangul in unread names and reasons, and the same values in the same order as Korean (temporary home)', async () => {
  const { home, make } = await allBroken()
  const [en, ko] = [await make().snapshot(false, 'en'), await make().snapshot(false, 'ko')]
  const readable = (s: typeof en) => s.errors.filter((e) => e.message !== 'table down' && e.message !== 'held down' && e.message !== 'setup down')
  assert.ok(!/[가-힣]/.test(JSON.stringify(en.errors)), JSON.stringify(en.errors))
  // read order depends on finishing times, so compare only the sorted names
  assert.deepEqual(sourcesOf(ko).sort(), [
    '금방 끝난 작업', '작업 폴더', 'Orca 작업', '시뮬레이터', '메모리', 'GPU', '봇별 GPU', '자리 설정', '번호표', '진행률', '프로젝트와 봇 표', '자리 나누기', '멈춘 작업'
  ].sort())
  assert.deepEqual(sourcesOf(en).sort(), [
    'Short-lived jobs', 'Work folder', 'Orca jobs', 'Simulator', 'Memory', 'GPU', 'GPU per bot', 'Slot settings', 'Queue tickets', 'Progress', 'Project and bot table', 'Slot sharing', 'Paused jobs'
  ].sort())
  // what the panel recognises by name (common.source.*) is the same key's text the worker writes
  for (const [lang, snapshot] of [['en', en], ['ko', ko]] as const) {
    assert.ok(sourcesOf(snapshot).includes(t(lang, 'common.source.orcaJobs')), lang)
    assert.ok(sourcesOf(snapshot).includes(t(lang, 'common.source.reaped')), lang)
  }
  assert.ok(readable(en).some((e) => e.source === 'Orca jobs' && e.message === 'No answer within 5s'), JSON.stringify(en.errors))
  assert.ok(readable(ko).some((e) => e.source === 'Orca 작업' && e.message === '5초 안에 답이 없음'), JSON.stringify(ko.errors))
  assert.ok(en.errors.some((e) => e.source === 'Work folder') && en.errors.some((e) => e.source === 'Slot settings') && en.errors.some((e) => e.source === 'Queue tickets') && en.errors.some((e) => e.source === 'Progress'))
  assert.ok(en.errors.some((e) => e.source === 'Project and bot table') && en.errors.some((e) => e.source === 'Paused jobs') && en.errors.some((e) => e.source === 'Slot sharing'))
  assert.equal(en.errors.find((e) => e.source === 'Progress')!.message, t('en', 'err.store.folderRead'))
  assert.equal(ko.errors.find((e) => e.source === '진행률')!.message, t('ko', 'err.store.folderRead'))
  if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

test('interleaved snapshots do not mix unread text, and stay in their language while Python is resting (temporary home)', async () => {
  const { home, make } = await allBroken()
  const alone = { en: (await make().snapshot(false, 'en')).errors, ko: (await make().snapshot(false, 'ko')).errors }
  const one = make()
  const order: ('en' | 'ko')[] = ['en', 'ko', 'ko', 'en', 'en', 'ko']
  const first = await Promise.all(order.slice(0, 3).map((lang) => one.snapshot(false, lang)))
  const second = await Promise.all(order.slice(3).map((lang) => one.snapshot(true, lang)))
  // unread values accumulate in finishing order, so compare sorted by name
  const tidy = (errors: ReadError[]) => [...errors].sort((a, b) => (a.source < b.source ? -1 : 1))
  assert.deepEqual([...first, ...second].map((s) => tidy(s.errors)), order.map((lang) => tidy(alone[lang])))
  // the same collector asked in another language still writes the resting error (reapedOff) in that language
  const reaped = (s: { errors: { source: string; message: string }[] }, lang: Lang) => s.errors.find((e) => e.source === t(lang, 'common.source.reaped'))?.message
  assert.deepEqual([reaped(first[0], 'en'), reaped(first[1], 'ko')], ['No answer within 5s', '5초 안에 답이 없음'])
  assert.deepEqual([reaped(second[0], 'en'), reaped(second[2], 'ko')], ['No answer within 5s', '5초 안에 답이 없음'])
  if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

test('real command failures: timeouts and exit codes carry keys written in the request\'s language (only sleep and sh the test starts)', async () => {
  const { run } = realDeps()
  const fail = async (file: string, args: string[], timeout: number) => run(file, args, timeout).then(() => null, (error: unknown) => error)
  const exited = await fail('/bin/sh', ['-c', 'exit 3'], 5000)
  assert.deepEqual([failText(exited, 'ko'), failText(exited, 'en')], ['끝 코드 3', 'Exit code 3'])
  const late = await fail('/bin/sleep', ['5'], 100)
  assert.deepEqual([failText(late, 'ko'), failText(late, 'en')], ['0.1초 안에 답이 없음', 'No answer within 0.1s'])
  assert.ok(exited instanceof ReadFailure && late instanceof ReadFailure)
  assert.ok(!/\/bin\//.test((exited as Error).message), 'the command line must not appear in the error text')
})

test('real command failures: stderr of gh and git is kept only as a category, not as text, and the exit code key stays (fake gh made by the test)', async () => {
  const root = await mkdtemp(`${tmpdir()}/rm-collect-`)
  temps.push(root)
  await mkdir(`${root}/bin`, { recursive: true })
  const script = (text: string) => `#!/bin/sh\necho '${text}' 1>&2\nexit 1\n`
  await writeFile(`${root}/bin/gh`, script("GraphQL: Could not resolve to a Repository token=ghp_SECRET0123 /Users/u/private"), { flag: 'w', mode: 0o755 })
  await writeFile(`${root}/bin/other`, script('Repository not found'), { flag: 'w', mode: 0o755 })
  const { run } = realDeps()
  const fail = async (file: string) => run(file, [], 5000).then(() => null, (error: unknown) => error)
  const gh = await fail(`${root}/bin/gh`)
  assert.ok(gh instanceof ReadFailure)
  assert.deepEqual([gh.key, gh.vars, gh.kind], ['err.read.exitCode', { code: 1 }, 'noRepo'])
  assert.ok(!/SECRET|private|GraphQL/.test(gh.message), 'stderr text must not appear in the error text')
  // stderr of commands other than gh and git is not read
  const other = await fail(`${root}/bin/other`)
  assert.ok(other instanceof ReadFailure)
  assert.equal(other.kind, null)
})

test('real commands: only the repository-selecting GIT_* variables of the caller are not passed on; the user\'s other settings stay', async () => {
  const pick = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX']
  const keep = ['GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']
  const names = [...pick, ...keep, 'RM_ENV_TEST']
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  try {
    for (const name of names) process.env[name] = `/rm-env-test/${name}`
    // /usr/bin/env prints the environment it got. Only this one command started by the test is run.
    const got = new Map((await realDeps().run('/usr/bin/env', [])).split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    for (const name of pick) assert.equal(got.has(name), false, name)
    for (const name of [...keep, 'RM_ENV_TEST']) assert.equal(got.get(name), `/rm-env-test/${name}`, name)
    assert.equal(got.get('LC_ALL'), 'en_US.UTF-8')
  } finally {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
  }
})

test('wait totals: waits without a name get a name in the request\'s language (temporary home)', async () => {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  const dir = `${home}/${PATHS.macLoad}`
  await mkdir(dir, { recursive: true })
  const from = Math.floor(NOW / 1000) - 3000
  await writeFile(`${dir}/history.log`, [`${from} build WAIT_COUNT 1 0 0 0 - 1`, `${from + 120} build OK 1 0 0 0 - 1`].join('\n') + '\n', { flag: 'w' })
  const mac = fakeMac()
  mac.deps.home = home
  const c = createCollector(mac.deps, async () => ({}))
  const [en, ko, ja, none] = await Promise.all([c.waits(7, 'en'), c.waits(7, 'ko'), c.waits(7, 'ja'), c.waits(7, 'xx' as 'en')])
  assert.deepEqual([en.map((w) => w.bot.name), ko.map((w) => w.bot.name), ja.map((w) => w.bot.name), none.map((w) => w.bot.name)], [['No name'], ['이름 없음'], ['名前なし'], ['No name']])
  assert.equal(en[0].bot.id, 'etc')
  if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

test('the Mac read before controls (world) names rows in the request\'s language', async () => {
  const mac = fakeMac()
  const c = createCollector(mac.deps, async () => ({}))
  const [en, ko] = await Promise.all([c.world('en'), c.world('ko')])
  assert.deepEqual([en?.world.lang, ko?.world.lang], ['en', 'ko'])
  assert.equal(en!.places.refOf(null).name, 'Owner unknown')
  assert.equal(ko!.places.refOf(null).name, '주인 모름')
})

test('runs without errors even without a mac-load folder', async () => {
  const { snapshot, waits } = collector(fakeMac())
  const s = await snapshot()
  assert.deepEqual([s.hasWaitLog, s.waiting, s.errors], [false, [], []])
  assert.deepEqual([s.schedule.installed, s.waitLogSince], [false, null])
  // without a file, this Mac's default slots (fake Mac: 10 cores give 2 builds, 1000 bytes of memory is under 16GB so 1 emulator)
  assert.deepEqual(s.slots.map((x) => [x.kind, x.max, x.users?.length]), [['emulator', 1, 1], ['build', 2, 0], ['quick', 1, 0], ['test', 4, 0]])
  assert.deepEqual(await waits(7), [])
})

test('tickets and reservations show in the snapshot\'s order and slots (temporary home)', async () => {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  const dir = `${home}/${PATHS.macLoad}`
  await mkdir(`${dir}/queue`, { recursive: true })
  const put = (name: string, text: string) => writeFile(`${dir}/${name}`, text, { flag: 'w' })
  for (const name of SCRIPTS) await put(name, '# settings-version: 1\n')
  await put('settings.json', JSON.stringify({ version: 1, emulator: 3, build: 3, quick: 2, auto: true, preset: 'short' }))
  await put('limits.env', 'MAX_EMU=2\nMAX_BUILD=3\nSET_EMU=3\nSET_BUILD=3\n')
  const real = Date.now()
  const s = Math.floor(real / 1000)
  const ticket = (pid: number, project: string, waited: number, est: number | null) =>
    put(`queue/${pid}.json`, JSON.stringify({ version: 1, pid, kind: 'build', project, since: s - waited, est, reason: 'WAIT_COUNT' }))
  await ticket(71, 'demo-board', 600, null)
  await ticket(72, 'demo-ios', 60, 2)
  await ticket(73, 'demo-notes', 10, 1) // dead pid
  await put('queue/held.json', JSON.stringify([{ t: s - 5, kind: 'build', project: 'demo-grid', seen: [] }]))
  const mac = fakeMac()
  const run = mac.deps.run
  await putBots(home)
  mac.deps.home = home
  mac.deps.now = () => real
  mac.deps.run = async (file, args) =>
    (await run(file, args)) + (file.endsWith('/ps') ? '\n' + [71, 72].map((pid) => psLine({ pid, name: 'bash', command: '/bin/bash check.sh build --wait' })).join('\n') : '')
  const { snapshot, setSettings } = koCollector(mac.deps, async () => PROJECT_BOTS_SAMPLE)
  const first = await snapshot()
  assert.deepEqual(first.waiting.map((w) => [w.turn, w.bot.name, w.est]), [[1, 'Alpha', 2], [2, 'Epsilon', null]])
  assert.deepEqual(first.slots.map((x) => [x.kind, x.max, x.set, x.users?.map((u) => `${u.name}${u.starting ? '*' : ''}`)]), [
    ['emulator', 2, 3, ['주인 모름']], ['build', 3, 3, ['Beta*']], ['quick', 2, 2, []], ['test', 4, 4, []]
  ])
  assert.equal((await setSettings({ preset: 'fifo' }, { preset: 'short' }, 'ko')).saved, true)
  assert.deepEqual((await snapshot(true)).waiting.map((w) => w.bot.name), ['Epsilon', 'Alpha'])
  if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

test('a reservation (held.json) named by the check tool\'s rule (repository path name) counts once with the same job\'s process (temporary home)', async () => {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  const dir = `${home}/${PATHS.macLoad}`
  await mkdir(`${dir}/queue`, { recursive: true })
  const put = (name: string, text: string) => writeFile(`${dir}/${name}`, text, { flag: 'w' })
  for (const name of SCRIPTS) await put(name, '# settings-version: 1\n')
  await put('settings.json', JSON.stringify({ version: 1, emulator: 3, build: 3, quick: 2, auto: true, preset: 'short' }))
  const real = Date.now()
  const s = Math.floor(real / 1000)
  // The folder of repository 'Shown Name' is real-name, and its work folder sits under a completely different name
  // (other-folder). check.sh writes real-name.
  await put('queue/held.json', JSON.stringify([{ t: s - 5, kind: 'build', project: 'real-name', seen: [] }]))
  const mac = fakeMac()
  const run = mac.deps.run
  await putBots(home)
  mac.deps.home = home
  mac.deps.now = () => real
  const gradle = psLine({ pid: 600, name: 'java', command: '/x/bin/java -cp x org.gradle.wrapper.GradleWrapperMain build' })
  mac.deps.run = async (file, args) => {
    const name = file.split('/').at(-1)
    const text = await run(file, args)
    if (name === 'ps') return `${text}\n${gradle}`
    if (name === 'lsof') return `${text}p600\nfcwd\nn${home}/orca/workspaces/other-folder/branch1/app\n`
    if (name === 'orca' && args[0] === 'repo') {
      const list = JSON.parse(text)
      list.result.repos.push({ id: 'r-odd', path: `${home}/work/real-name`, displayName: 'Shown Name', badgeColor: null, gitRemoteIdentity: { canonicalKey: 'github.com/tester/odd' } })
      return JSON.stringify(list)
    }
    if (name === 'orca' && args[0] !== 'bot') {
      const list = JSON.parse(text)
      list.result.worktrees.push({ worktreeId: 'w9', path: `${home}/orca/workspaces/other-folder/branch1`, displayName: 'branch1', parent: null, agents: [], repoId: 'r-odd' })
      return JSON.stringify(list)
    }
    return text
  }
  const { snapshot } = koCollector(mac.deps, async () => PROJECT_BOTS_SAMPLE)
  const build = (await snapshot()).slots.find((x) => x.kind === 'build')!
  assert.deepEqual(build.users?.map((u) => `${u.name}${u.starting ? '*' : ''}`), ['Shown Name'])
  if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

test('long-waiting bots: only those whose total is under a minute are dropped (temporary home)', async () => {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  const dir = `${home}/${PATHS.macLoad}`
  await mkdir(dir, { recursive: true })
  const mac = fakeMac()
  await putBots(home)
  mac.deps.home = home
  const from = Math.floor(NOW / 1000) - 3000
  const waited = (project: string, start: number, seconds: number) => [`${from + start} build WAIT_COUNT 1 0 0 0 ${project} 1`, `${from + start + seconds} build OK 1 0 0 0 ${project} 1`]
  const log = [
    ...waited('demo-notes', 0, 59), ...waited('demo-board', 100, 30), ...waited('demo-board', 200, 30),
    ...waited('demo-grid', 300, 119), ...waited('demo-ios', 500, 60)
  ]
  await writeFile(`${dir}/history.log`, log.join('\n') + '\n', { flag: 'w' })
  const list = await koCollector(mac.deps, async () => PROJECT_BOTS_SAMPLE).waits(7)
  assert.deepEqual(list.map((w) => [w.bot.name, w.totalMinutes, w.maxMinutes, w.count]), [['Epsilon', 1, 0, 2], ['Beta', 1, 1, 1], ['Alpha', 1, 1, 1]])
  if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

// ── finding bots and projects from what Orca knows ──────────────────────────────

/** colour numbers kept in memory in place of storage */
function colorStore(start: unknown = undefined) {
  const box = { value: start, writes: 0 }
  const store: ColorStore = {
    get: async () => box.value,
    set: async (colors) => {
      box.value = colors
      box.writes++
    }
  }
  return { box, store }
}
/** contents of a colors.json: a bot colour order */
const OLD_ORDER = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta']

test('bot and repository lists are cached for 60 seconds and read again on refresh', async () => {
  const mac = fakeMac()
  const { snapshot } = collector(mac)
  const count = (name: string) => mac.calls.filter((c) => c === name).length
  await snapshot()
  assert.deepEqual(['orca bot', 'orca repo', 'orca'].map(count), [1, 1, 1])
  mac.tick(30_000)
  await snapshot()
  // work folders are read every 10 seconds, bots and repositories are reused
  assert.deepEqual(['orca bot', 'orca repo', 'orca'].map(count), [1, 1, 2])
  mac.tick(40_000)
  await snapshot()
  assert.deepEqual(['orca bot', 'orca repo', 'orca'].map(count), [2, 2, 3])
  await snapshot(true)
  assert.deepEqual(['orca bot', 'orca repo', 'orca'].map(count), [3, 3, 4])
})

test('if the bot list is unreadable, errors says why and only projects show; the Mac read before controls (world) is null', async () => {
  for (const name of ['orca bot', 'orca repo']) {
    const mac = fakeMac([name])
    const s = await collector(mac).snapshot()
    assert.deepEqual(s.errors.map((e) => [e.source, e.message]), [[name === 'orca bot' ? 'Orca 봇 목록' : 'Orca 저장소 목록', '5초 안에 답이 없음']])
    assert.equal(await collector(fakeMac([name])).world(), null, name)
  }
  // with no bots (an empty list) it was still read, so the Mac read before controls exists
  assert.ok(await collector(fakeMac()).world())
})

test('owners: resting bots appear too, and colours take the colors.json numbers first', async () => {
  const mac = fakeMac()
  const { snapshot, home } = await withBots(mac)
  const dir = `${home}/${PATHS.macLoad}`
  await mkdir(dir, { recursive: true })
  await writeFile(`${dir}/colors.json`, JSON.stringify(Object.fromEntries(OLD_ORDER.map((folder, n) => [folder, n]))), { flag: 'w' })
  const s = await snapshot()
  const bots = s.owners.filter((o) => o.kind === 'bot')
  // bots running nothing appear too, for the priority list
  assert.deepEqual(bots.map((o) => o.folder).sort(), [...OLD_ORDER].sort())
  for (const [n, folder] of OLD_ORDER.entries()) assert.deepEqual(bots.find((o) => o.folder === folder)!.color, PALETTE[n], folder)
  assert.deepEqual(s.owners.at(-1), { key: 'etc', name: '기타', kind: 'etc', color: { dark: '#6e6e6e', light: '#b0b0b0' } })
  // rows are only for using owners
  assert.deepEqual(s.groups.map((g) => g.id), ['etc'])
})

test('owners: without colors.json, free colours in first-seen order, written to storage and not changed', async () => {
  const { box, store } = colorStore()
  const mac = fakeMac()
  const { snapshot, home } = await withBots(mac, store)
  const first = await snapshot()
  const sorted = [...OLD_ORDER].sort()
  assert.deepEqual(first.owners.filter((o) => o.kind === 'bot').map((o) => [o.folder, o.color]), sorted.map((folder, n) => [folder, PALETTE[n]]))
  assert.equal(box.writes, 1)
  const saved = box.value as Record<string, number>
  assert.deepEqual(Object.entries(saved).filter(([key]) => key.startsWith('bot:')).map(([, n]) => n).sort(), [0, 1, 2, 3, 4, 5, 6, 7])
  // a new bot gets the next free colour and existing ones keep theirs
  await mkdir(`${home}/${PATHS.bots}/newcomer`, { recursive: true })
  await writeFile(`${home}/${PATHS.bots}/newcomer/bot.json`, JSON.stringify({ id: 'newcomer', name: 'Newcomer' }), { flag: 'w' })
  mac.tick(61_000)
  const second = await snapshot()
  const color = (s: typeof first, folder: string) => s.owners.find((o) => o.folder === folder)!.color
  for (const folder of sorted) assert.deepEqual(color(second, folder), color(first, folder), folder)
  const used = new Set(second.owners.filter((o) => o.folder !== 'newcomer').map((o) => o.color.dark))
  assert.ok(PALETTE.some((p) => p.dark === color(second, 'newcomer').dark) && !used.has(color(second, 'newcomer').dark))
  assert.equal(box.writes, 2)
  // A bot that vanished and returned keeps its colour (the number stays in storage). Its work may briefly show as a project row,
  // so the project can get a colour.
  const alpha = (box.value as Record<string, number>)['bot:alpha']
  // only the folder in the temporary home mkdtemp made is removed
  assert.ok(home.startsWith(`${tmpdir()}/rm-collect-`) && home.length > `${tmpdir()}/rm-collect-`.length)
  await rm(`${home}/${PATHS.bots}/alpha`, { recursive: true })
  mac.tick(61_000)
  const gone = await snapshot()
  assert.ok(!gone.owners.some((o) => o.folder === 'alpha'))
  assert.equal((box.value as Record<string, number>)['bot:alpha'], alpha)
  await mkdir(`${home}/${PATHS.bots}/alpha`, { recursive: true })
  await writeFile(`${home}/${PATHS.bots}/alpha/bot.json`, JSON.stringify({ id: 'alpha', name: 'Alpha' }), { flag: 'w' })
  mac.tick(61_000)
  assert.deepEqual(color(await snapshot(), 'alpha'), color(first, 'alpha'))
})

test('owners: broken stored colors are reassigned, and visible colours continue through colors.json', async () => {
  for (const broken of ['깨짐', 7, [1, 2], { alpha: 'x' }, { 'bot:alpha': 99 }]) {
    const { box, store } = colorStore(broken)
    const { snapshot, home } = await withBots(fakeMac(), store)
    await mkdir(`${home}/${PATHS.macLoad}`, { recursive: true })
    await writeFile(`${home}/${PATHS.macLoad}/colors.json`, JSON.stringify({ alpha: 5, theta: 0, ghost: 1 }), { flag: 'w' })
    const s = await snapshot()
    const at = (folder: string) => s.owners.find((o) => o.folder === folder)!.color
    assert.deepEqual([at('alpha'), at('theta')], [PALETTE[5], PALETTE[0]], JSON.stringify(broken))
    assert.equal(new Set(s.owners.filter((o) => o.kind === 'bot').map((o) => o.color.dark)).size, 8)
    assert.equal(box.writes, 1)
  }
})

test('owners: if colour storage cannot be read nothing is written, and saved colours are kept on the next read', async () => {
  const { box, store } = colorStore({ 'bot:alpha': 6, 'bot:theta': 2 })
  let reads = 0
  let failing = true
  const flaky: ColorStore = { get: async () => (++reads, failing ? Promise.reject(new Error('저장소를 못 읽음')) : store.get()), set: store.set }
  const mac = fakeMac()
  const { snapshot } = await withBots(mac, flaky)
  const first = await snapshot()
  // a storage where only get fails: it must not be treated as empty and overwritten with new colours
  assert.equal(box.writes, 0)
  assert.deepEqual(box.value, { 'bot:alpha': 6, 'bot:theta': 2 })
  assert.ok(first.errors.some((e) => e.source === '봇 색'), JSON.stringify(first.errors))
  failing = false
  mac.tick(61_000)
  const second = await snapshot()
  assert.ok(reads >= 2)
  const at = (folder: string) => second.owners.find((o) => o.folder === folder)!.color
  assert.deepEqual([at('alpha'), at('theta')], [PALETTE[6], PALETTE[2]])
  assert.equal((box.value as Record<string, number>)['bot:alpha'], 6)
  assert.equal((box.value as Record<string, number>)['bot:theta'], 2)
  assert.ok(!second.errors.some((e) => e.source === '봇 색'))
})

test('owners: two panels seeing the same new bot give one colour, written once', async () => {
  const { box, store } = colorStore()
  const mac = fakeMac()
  const { snapshot } = await withBots(mac, store)
  const [ko, en, fresh] = await Promise.all([snapshot(false, 'ko'), snapshot(false, 'en'), snapshot(true, 'ko')])
  const colors = (s: typeof ko) => s.owners.filter((o) => o.kind === 'bot').map((o) => [o.key, o.color])
  assert.deepEqual(colors(en), colors(ko))
  assert.deepEqual(colors(fresh), colors(ko))
  assert.equal(box.writes, 1)
})

test('owners: the 13th bot is picked by a hash of its id, and snapshots appear even if storage fails to read or write', async () => {
  const mac = fakeMac()
  const { snapshot, home } = await withBots(mac)
  for (let i = 0; i < 5; i++) {
    await mkdir(`${home}/${PATHS.bots}/extra${i}`, { recursive: true })
    await writeFile(`${home}/${PATHS.bots}/extra${i}/bot.json`, JSON.stringify({ id: `extra${i}`, name: `Extra ${i}` }), { flag: 'w' })
  }
  const s = await snapshot()
  const dark = s.owners.filter((o) => o.kind === 'bot').map((o) => o.color.dark)
  assert.equal(dark.length, 13)
  assert.ok(dark.every((c) => PALETTE.some((p) => p.dark === c)))
  const failing: ColorStore = { get: () => Promise.reject(new Error('unreadable')), set: () => Promise.reject(new Error('unwritable')) }
  const bad = await (await withBots(fakeMac(), failing)).snapshot()
  assert.equal(bad.owners.filter((o) => o.kind === 'bot').length, 8)
  assert.deepEqual(bad.errors.map((e) => e.source), ['봇 색'])
})

test('project rows: a Mac without bots (no folders, no table) shows projects and "other", with Orca or palette colours', async () => {
  const mac = withProcs(
    () => [psLine({ pid: 700, rssMb: 100, name: 'node', command: 'node a.mjs' }), psLine({ pid: 701, rssMb: 100, name: 'node', command: 'node b.mjs' })],
    { 700: 'work/demo-board', 701: 'work/demo-notes' }
  )
  // a temporary home without bot folders
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  temps.push(home)
  mac.deps.home = home
  const s = await collector(mac).snapshot()
  assert.deepEqual(s.groups.map((g) => [g.id, g.name]), [['repo:r-demo-board', 'demo-board'], ['repo:r-demo-notes', 'demo-notes'], ['etc', '기타']])
  const mine = ['repo:r-demo-board', 'repo:r-demo-notes'].map((key) => s.owners.find((o) => o.key === key)!)
  assert.deepEqual(mine.map((o) => [o.kind, o.name, o.folder]), [['repo', 'demo-board', undefined], ['repo', 'demo-notes', undefined]])
  // repositories have no colour, so distinct palette colours
  assert.ok(mine.every((o) => PALETTE.some((p) => p.dark === o.color.dark && p.light === o.color.light)))
  assert.notEqual(mine[0].color.dark, mine[1].color.dark)
  assert.deepEqual(s.owners.filter((o) => o.kind === 'bot'), [])
})

test('the worker refuses an unknown period', async () => {
  const worker = await mountWorker(main)
  await assert.rejects(worker.request('waits.get', { days: 2 as 1 }), /days/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker: refusals of bad input are in the request\'s language (lang), English if lang is wrong', async () => {
  const worker = await mountWorker(main)
  const bad = (lang: unknown) => worker.request('waits.get', { days: 2 as 1, lang: lang as string })
  // two different languages at once
  const both = await Promise.allSettled([bad('ko'), bad('en'), bad('ko'), bad('en')])
  assert.deepEqual(both.map((r) => (r.status === 'rejected' ? (r.reason as Error).message : null)), [t('ko', 'err.worker.badDays'), t('en', 'err.worker.badDays'), t('ko', 'err.worker.badDays'), t('en', 'err.worker.badDays')])
  for (const lang of ['xx', '', 5, null, undefined, 'x'.repeat(5000)]) await assert.rejects(bad(lang), new RegExp(t('en', 'err.worker.badDays')))
  await assert.rejects(worker.request('settings.set', { lang: 'en' } as never), new RegExp(t('en', 'err.worker.needPatch')))
  await assert.rejects(worker.request('settings.set', { lang: 'ko' } as never), new RegExp(t('ko', 'err.worker.needPatch')))
  await assert.rejects(worker.request('setup.plan', { action: 'wipe' as 'install', lang: 'en' }), /Unknown action/)
  await assert.rejects(worker.request('setup.run', { action: 'install', key: 7 as unknown as string, lang: 'ko' }), /key는 글이어야 함/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

const browser = (pid: number, ppid = 1, more = '') => psLine({ pid, ppid, name: 'chrome-headless-', command: `/x/chrome-headless-shell --headless${more}` })
/** adds the given ps lines on every read, and owner folders to lsof */
function withProcs(lines: (read: number) => string[], folders: Record<number, string> = {}) {
  const mac = fakeMac()
  const run = mac.deps.run
  let reads = 0
  mac.deps.run = async (file, args) => {
    const text = await run(file, args)
    if (file.endsWith('/ps')) return [text, ...lines(reads++)].join('\n')
    return file.endsWith('lsof') ? text + Object.entries(folders).map(([pid, dir]) => `p${pid}\nfcwd\nn${HOME}/${dir}\n`).join('') : text
  }
  return mac
}
const testSlot = async (mac: ReturnType<typeof fakeMac>) => {
  const slot = (await collector(mac).snapshot()).slots.find((x) => x.kind === 'test')!
  return { max: slot.max, set: slot.set, names: slot.users?.map((u) => u.name) }
}

test('screen test slots: 0, 4 and 5 or more counted against 4', async () => {
  for (const n of [0, 4, 6]) {
    const lines = Array.from({ length: n }, (_, i) => browser(700 + i))
    const slot = await testSlot(withProcs(() => [...lines, browser(800, 700, ' --type=renderer')]))
    // helper processes (800) are not counted
    assert.deepEqual([slot.max, slot.set, slot.names?.length], [4, 4, n])
  }
})

test('screen test slots: several bots are counted per owner, and ones ending between reads are skipped', async () => {
  const mac = withProcs(
    // 702 ended after the first read
    (read) => [browser(700), browser(701), ...(read ? [] : [browser(702)]), browser(703, 701)],
    { 700: 'work/demo-board', 701: 'orca/workspaces/demo-grid/reef', 702: 'work/demo-notes' }
  )
  const slot = (await (await withBots(mac)).snapshot()).slots.find((x) => x.kind === 'test')!
  assert.deepEqual(slot.users?.map((u) => u.name), ['Epsilon', 'Beta', 'Beta'])
  // on a Mac without bots the same slots are split by project name
  const bare = withProcs(
    (read) => [browser(700), browser(701), ...(read ? [] : [browser(702)]), browser(703, 701)],
    { 700: 'work/demo-board', 701: 'orca/workspaces/demo-grid/reef', 702: 'work/demo-notes' }
  )
  assert.deepEqual((await testSlot(bare)).names, ['demo-board', 'demo-grid', 'demo-grid'])
})

test('other heavy work appears in the snapshot', async () => {
  const mac = withProcs(() => [psLine({ pid: 700, rssMb: 3000, name: 'ffmpeg', command: 'ffmpeg -i SECRET-9 out' })], { 700: 'work/demo-board' })
  const s = await (await withBots(mac)).snapshot()
  assert.deepEqual(s.heavyWork!.map((x) => [x.kind, x.users.map((u) => u.name)]), [['godot', []], ['video', ['Epsilon']], ['daemon', []]])
  assert.ok(!JSON.stringify(s).includes('SECRET'))
})

test('world: reads ps, lsof and orca afresh before controls; null if any fails', async () => {
  const mac = fakeMac()
  const c = collector(mac)
  await c.snapshot()
  const before = [...mac.calls]
  const fresh = (await c.world())!
  const asked = mac.calls.slice(before.length)
  // no cached values
  for (const name of ['ps', 'lsof', 'orca']) assert.ok(asked.includes(name), name)
  // Folders are asked after reading the process list. Those still there get folders, and the read time is when the list was read.
  assert.ok(asked.lastIndexOf('ps') < asked.indexOf('lsof'), asked.join(' '))
  assert.deepEqual([fresh.world.procs.map((p) => p.pid), fresh.world.cpu.get(400), fresh.owners.get(400)?.proc.name], [[400], 1, 'WindowServer'])
  for (const name of ['ps', 'lsof', 'orca']) assert.equal(await collector(fakeMac([name])).world(), null, name)
  const cut = fakeMac()
  const run = cut.deps.run
  cut.deps.run = async (file, args) => (file.endsWith('orca') && args[0] === 'worktree' ? WORKTREES.replace('"truncated":false', '"truncated":true') : run(file, args))
  assert.equal(await collector(cut).world(), null)
  assert.equal(await koCollector(fakeMac().deps, () => Promise.reject(new Error('저장소 오류'))).world(), null)
  // optional values may fail to read
  assert.ok(await collector(fakeMac(['xcrun'])).world())
})

test('reading world leaves the earlier value snapshots use', async () => {
  const mac = fakeMac()
  const c = collector(mac)
  await c.snapshot()
  mac.tick(3000)
  await c.world()
  const ps = () => mac.calls.filter((x) => x === 'ps').length
  const before = ps()
  const s = await c.snapshot()
  // one read gives the difference with the earlier snapshot
  assert.deepEqual([ps() - before, s.cpu!.used], [1, 2])
})

test('worker: accepts the three control requests and refuses bad input', async () => {
  const worker = await mountWorker(main)
  const key = { unit: '/nonexistent/x', kind: 'other' as const, name: 'x' }
  await assert.rejects(worker.request('control.run', { key, action: 'hup' as 'stop', seen: '' }), /invalid_params/)
  await assert.rejects(worker.request('control.look', { key: null as unknown as typeof key }), /invalid_params/)
  await assert.rejects(worker.request('control.resume', { id: 7 as unknown as string }), /invalid_params/)
  await assert.rejects(worker.request('control.run', undefined as never), /invalid_params/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('paused jobs: record and badge in the snapshot, without pid and start time', async () => {
  const mac = withProcs(() => [psLine({ pid: 900, stat: 'T', name: 'node', command: 'node app/job.mjs' })], { 900: 'orca/workspaces/demo-grid/reef' })
  const held = { id: 'pause-1', action: 'pause' as const, bot: { id: 'beta', name: 'Beta' }, name: 'app/job', key: { unit: 'u', kind: 'other' as const, name: 'app/job' }, since: 1, memory: 2 }
  const asked: number[][] = []
  const { snapshot } = koCollector(mac.deps, async () => ({}), async (procs) => {
    asked.push(procs.map((p) => p.pid))
    return { list: [{ ...held, procs: [{ pid: 900, start: '1.000000' }] }], ended: [{ ...held, id: 'pause-0' }] }
  })
  const s = await snapshot()
  assert.deepEqual([s.held, s.ended.map((h) => h.id), s.errors], [[held], ['pause-0'], []])
  assert.deepEqual(asked, [[400, 900]])
  assert.deepEqual(s.groups.flatMap((g) => g.units.flatMap((u) => u.items)).filter((i) => i.held).map((i) => [i.name, i.held]), [['app/job', 'pause']])
})

test('paused jobs: a bot id (folder name) from before an update becomes the key if known, else shows as is', async () => {
  const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
  temps.push(home)
  await putBots(home)
  const mac = fakeMac()
  mac.deps.home = home
  const key = { unit: 'u', kind: 'other' as const, name: 'x' }
  const record = (id: string, bot: string) => ({ id, action: 'pause' as const, bot: { id: bot, name: bot }, name: 'x', key, since: 1, memory: 2, procs: [] })
  const kept = async () => ({ list: [record('a', 'beta'), record('b', 'gone-folder'), record('c', 'bot:beta'), record('d', 'etc')], ended: [record('e', 'theta')] })
  const s = await koCollector(mac.deps, async () => ({}), kept).snapshot()
  assert.deepEqual(s.held.map((h) => [h.id, h.bot.id, h.bot.name]), [
    ['a', 'bot:beta', 'Beta'], ['b', 'gone-folder', 'gone-folder'], ['c', 'bot:beta', 'bot:beta'], ['d', 'etc', 'etc']
  ])
  assert.deepEqual(s.ended.map((h) => [h.bot.id, h.bot.name]), [['bot:theta', 'Theta']])
})

test('paused jobs: unreadable storage goes to errors and the rest shows; records show even if ps is unreadable', async () => {
  const failing = koCollector(fakeMac().deps, async () => ({}), () => Promise.reject(new Error('저장소를 못 읽음')))
  const s = await failing.snapshot()
  assert.deepEqual([s.errors, s.held, s.ended, s.groups.length], [[{ source: '멈춘 작업', message: '저장소를 못 읽음' }], [], [], 1])
  const asked: number[][] = []
  await koCollector(fakeMac(['ps']).deps, async () => ({}), async (procs) => (asked.push(procs.map((p) => p.pid)), { list: [], ended: [] })).snapshot()
  assert.deepEqual(asked, [[]])
})

test('paused jobs: with an empty record no extra command runs', async () => {
  const plain = fakeMac()
  await collector(plain).snapshot()
  const mac = fakeMac()
  const control = createControl({
    run: mac.deps.run, world: async () => null, now: mac.deps.now, sleep: mac.deps.sleep, self: 1, workers: { find: async () => null, stop: async () => 'failed' },
    storage: { get: async () => undefined, set: async () => {} }
  })
  const s = await koCollector(mac.deps, async () => ({}), control.held).snapshot()
  assert.deepEqual([mac.calls.slice().sort(), s.held, s.errors], [plain.calls.slice().sort(), [], []])
})

test('slot sharing state of the snapshot: reused for 10 seconds, read again on refresh and after a press', async () => {
  const mac = fakeMac()
  let reads = 0
  const read = async () => ({ tools: 'current' as const, hook: 'on' as const, later: false, version: `0.4.${++reads}`, restores: false, removing: false })
  const { snapshot, setupChanged } = koCollector(mac.deps, async () => ({}), undefined, read)
  const version = async (fresh?: boolean) => (await snapshot(fresh)).setup.version
  assert.equal(await version(), '0.4.1')
  mac.tick(3000)
  assert.equal(await version(), '0.4.1')
  mac.tick(10_000)
  assert.equal(await version(), '0.4.2')
  mac.tick(1000)
  assert.equal(await version(true), '0.4.3')
  await setupChanged()
  mac.tick(1000)
  assert.equal(await version(), '0.4.4')
})

test('a snapshot appears even if the slot sharing state cannot be read', async () => {
  const mac = fakeMac()
  const { snapshot } = koCollector(mac.deps, async () => ({}), undefined, async () => {
    throw new Error('could not read')
  })
  const s = await snapshot()
  assert.deepEqual([s.setup.tools, s.errors.map((e) => e.source), s.cpu !== null], ['unread', ['자리 나누기'], true])
})

test('request language: interleaved requests do not mix unread-reason text (temporary home)', async () => {
  const homes: string[] = []
  const make = async (broken: 'script' | 'limits') => {
    const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
    homes.push(home)
    // a folder where a file must be read fails with EISDIR
    await mkdir(`${home}/${PATHS.macLoad}/${broken === 'script' ? SCRIPTS[0] : 'limits.env'}`, { recursive: true })
    const mac = fakeMac()
    mac.deps.home = home
    return createCollector(mac.deps, async () => ({}))
  }
  const fail = (code: string, lang: 'en' | 'ko') => t(lang, 'err.store.fileRead', { code })
  const one = await make('script')
  // interleave, swap order, repeat the same language: every answer must be in its own language
  const order: ('en' | 'ko')[] = ['en', 'ko', 'ko', 'en', 'en', 'ko']
  const first = await Promise.all(order.slice(0, 3).map((lang) => one.snapshot(false, lang)))
  const second = await Promise.all(order.slice(3).map((lang) => one.snapshot(false, lang)))
  const all = [...first, ...second]
  assert.deepEqual(all.map((s) => s.schedule.problem), order.map((lang) => fail('EISDIR', lang)))
  assert.ok(!/[가-힣]/.test(all.filter((_, i) => order[i] === 'en').map((s) => s.schedule.problem).join('')))
  // cached answers: the same language is not read again (same value), another language reads at once
  const ko = await one.snapshot(false, 'ko')
  assert.equal(ko.schedule.problem, fail('EISDIR', 'ko'))
  assert.equal((await one.snapshot(false, 'ko')).at, ko.at)
  assert.equal((await one.snapshot(false, 'en')).schedule.problem, fail('EISDIR', 'en'))
  // English without a language
  assert.equal((await one.snapshot(true)).schedule.problem, fail('EISDIR', 'en'))
  // errors from other reads (message in errors) behave the same
  const two = await make('limits')
  const [en, ko2] = await Promise.all([two.snapshot(false, 'en'), two.snapshot(false, 'ko')])
  assert.deepEqual([[en, 'en'], [ko2, 'ko']].map(([s, lang]) => (s as typeof en).errors.find((e) => e.source === t(lang as 'en' | 'ko', 'common.source.slotSettings'))?.message), [fail('EISDIR', 'en'), fail('EISDIR', 'ko')])
  // saving also answers in the request's language
  assert.deepEqual(await Promise.all([one.setSettings({}, {}, 'en'), one.setSettings({}, {}, 'ko')]).then((a) => a.map((r) => r.reason)), [t('en', 'err.store.nothing'), t('ko', 'err.store.nothing')])
  for (const home of homes) if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
})

test('first record time (waitLogSince): of the 9-column lines with a project name, found even before the tail (256KB) (temporary home)', async () => {
  const since = async (log: string | null) => {
    const home = await mkdtemp(`${tmpdir()}/rm-collect-`)
    const dir = `${home}/${PATHS.macLoad}`
    await mkdir(dir, { recursive: true })
    for (const name of SCRIPTS) await writeFile(`${dir}/${name}`, '# settings-version: 1\n', { flag: 'w' })
    if (log !== null) await writeFile(`${dir}/history.log`, log, { flag: 'w' })
    const mac = fakeMac()
    await putBots(home)
    mac.deps.home = home
    const snap = await koCollector(mac.deps, async () => ({})).snapshot()
    if (home.startsWith(`${tmpdir()}/rm-collect-`)) await rm(home, { recursive: true })
    return [snap.hasWaitLog, snap.waitLogSince, snap.schedule.installed]
  }
  const old = '1796100000 build WAIT_COUNT 1 0 0 0\n'.repeat(9000) // old non-9-column lines longer than the tail
  const rows = '1796187600 build OK 1 0 0 0 A 5\n1796187700 build WAIT_COUNT 1 0 0 0 B 6\n'
  assert.deepEqual(await since(old + rows), [true, 1796187600_000, true])
  assert.deepEqual(await since(rows), [true, 1796187600_000, true])
  assert.deepEqual(await since(`깨진 줄\n12 build OK\n${rows}`), [true, 1796187600_000, true])
  // unknown with no lines or no 9-column line
  assert.deepEqual(await since(''), [true, null, true])
  assert.deepEqual(await since(old), [true, null, true])
  assert.deepEqual(await since(null), [false, null, true])
})

// ── first-run hint ───────────────────────────────────────
test('off macOS no command runs and an empty snapshot with just the platform is returned', async () => {
  const mac = fakeMac()
  const called: string[] = []
  mac.deps.platform = 'linux'
  mac.deps.run = async (file) => {
    called.push(file)
    throw new Error('no command may be called')
  }
  const c = collector(mac)
  for (const lang of ['ko', 'en'] as const) {
    const s = await c.snapshot(true, lang)
    assert.deepEqual([s.platform, s.cpu, s.memory, s.gpu, s.groups, s.jobs, s.waiting, s.errors, s.repos], ['linux', null, null, null, [], [], [], [], 0])
    // not shown as an error: the unread list is empty, and it does not claim the check tool is missing
    assert.deepEqual([s.schedule.installed, s.hasWaitLog, s.held, s.ended], [true, false, [], []])
    assert.deepEqual(s.slots.map((x) => x.kind), ['emulator', 'build', 'quick', 'test'])
  }
  // the Mac read before controls and wait totals run no command either
  assert.deepEqual([await c.world(), await c.waits(7)], [null, []])
  assert.deepEqual(called, [])
  assert.deepEqual(mac.calls, [])
})

test('on macOS the platform is darwin and repos is the number of Orca repositories', async () => {
  const s = await collector(fakeMac()).snapshot()
  assert.equal(s.platform, 'darwin')
  assert.equal(s.repos, (JSON.parse(REPO_LIST).result.repos as unknown[]).length)
  assert.ok(s.repos > 0)
})

test('if every orca command fails and home is empty, it answers 0 projects, with failures listed in errors', async () => {
  const mac = fakeMac(['orca', 'orca bot', 'orca repo'])
  const s = await collector(mac).snapshot()
  assert.equal(s.repos, 0)
  assert.equal(s.platform, 'darwin')
  assert.ok(s.errors.length > 0)
  assert.deepEqual(s.owners.filter((o) => o.kind === 'repo' || o.kind === 'bot'), [])
})
