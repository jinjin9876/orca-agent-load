// Never writes to the real ~/.orca: every home is a temporary folder.
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { PATHS } from './config'
import { t } from './i18n/index'
import { LOCKED_KEY, SCRIPTS } from './schedule'
import { createStore } from './store'

const NEW = '#!/bin/bash\n# settings-version: 1\n'
const GOOD = { version: 1, emulator: 2, build: 3, quick: 1, auto: true, preset: 'current', priority: [], focus: null }

const homes: string[] = []
/** only folders mkdtemp made are cleaned up */
afterEach(async () => {
  for (const home of homes.splice(0)) if (home.startsWith(`${tmpdir()}/rm-store-`)) await rm(home, { recursive: true })
})

async function mac(files: Record<string, string> = {}, scripts: string | null = NEW) {
  const home = await mkdtemp(`${tmpdir()}/rm-store-`)
  homes.push(home)
  const dir = `${home}/${PATHS.macLoad}`
  await mkdir(`${dir}/queue`, { recursive: true })
  const put = (name: string, text: string) => writeFile(`${dir}/${name}`, text, { flag: 'w' })
  if (scripts !== null) for (const name of SCRIPTS) await put(name, scripts)
  for (const [name, text] of Object.entries(files)) await put(name, text)
  const store = createStore(home, () => Date.now(), async () => ({ Extra: 'epsilon' }), async () => ({ 'demo-ios': 'alpha' }))
  const settings = async () => JSON.parse(await readFile(`${dir}/settings.json`, 'utf8'))
  return { home, dir, put, store, settings, names: () => readdir(dir) }
}

test('the first save creates the file and leaves no temporary file', async () => {
  const { store, settings, names } = await mac({ 'limits.env': 'MAX_EMU=1\nMAX_BUILD=2\n' })
  // 1 and 2 lowered by automatic adjustment are not the set numbers
  assert.deepEqual((await store.read('ko')).schedule.settings.emulator, 2)
  const answer = await store.set({ preset: 'short' }, { preset: 'current' }, 'ko')
  assert.deepEqual([answer.saved, answer.reason, answer.schedule.settings.preset], [true, null, 'short'])
  const file = await settings()
  assert.deepEqual([file.version, file.emulator, file.build, file.quick, file.auto, file.preset], [1, 2, 3, 1, true, 'short'])
  assert.deepEqual([file.projects['demo-ios'], file.projects.Extra], ['alpha', 'epsilon'])
  assert.deepEqual((await names()).filter((n) => n.includes('tmp')), [])
})

test('default slots: without a file from this Mac\'s cores and memory; limits.env or settings.json win', async () => {
  const GB = 1024 ** 3
  const m = await mac()
  const on = (cores: number, gb: number) => createStore(m.home, () => Date.now(), async () => ({}), async () => ({}), { cores, memory: gb * GB })
  const slots = async (store: ReturnType<typeof on>) => (({ emulator, build }) => [emulator, build])((await store.read('ko')).schedule.settings)
  assert.deepEqual(await slots(on(24, 64)), [4, 5])
  assert.deepEqual(await slots(on(4, 16)), [1, 1])
  assert.deepEqual(await slots(on(0, 0)), [2, 3], 'current default if unreadable')
  assert.deepEqual(await slots(createStore(m.home, () => Date.now(), async () => ({}))), [2, 3], 'current default if the Mac is unknown')
  // a limits.env value above the default wins; below it (lowered automatically), the default
  await m.put('limits.env', 'MAX_EMU=3\nMAX_BUILD=1\n')
  assert.deepEqual(await slots(on(4, 16)), [3, 1])
  assert.deepEqual(await slots(on(24, 64)), [4, 5])
  // with settings.json, its value
  await m.put('settings.json', JSON.stringify({ ...GOOD, emulator: 1, build: 2 }))
  assert.deepEqual(await slots(on(24, 64)), [1, 2])
})

test('even if limits.env was hand-edited out of range, a file the scripts can read is written', async () => {
  const { store } = await mac({ 'limits.env': 'MAX_EMU=0\nMAX_BUILD=6\n' })
  assert.equal((await store.set({ preset: 'fifo' }, { preset: 'current' }, 'ko')).saved, true)
  const { schedule } = await store.read('ko')
  assert.deepEqual([schedule.problem, schedule.settings.preset, schedule.settings.emulator, schedule.settings.build], [null, 'fifo', 2, 5])
})

test('unknown fields stay, and a value another window changed first is not overwritten', async () => {
  const { store, put, settings } = await mac({ 'settings.json': JSON.stringify({ ...GOOD, note: '그대로' }) })
  assert.equal((await store.set({ emulator: 3 }, { emulator: 2 }, 'ko')).saved, true)
  assert.equal((await settings()).note, '그대로')
  await put('settings.json', JSON.stringify({ ...GOOD, emulator: 4, build: 5 }))
  const lost = await store.set({ emulator: 1 }, { emulator: 3 }, 'ko')
  assert.deepEqual([lost.saved, lost.schedule.settings.emulator], [false, 4])
  assert.match(lost.reason ?? '', /먼저 바꿨어요/)
  // different fields do not block each other
  assert.equal((await store.set({ quick: 2 }, { quick: 1 }, 'ko')).saved, true)
  assert.deepEqual(await settings().then((s) => [s.emulator, s.build, s.quick]), [4, 5, 2])
})

test('simultaneous saves are written one at a time and none is lost', async () => {
  const { store, settings } = await mac()
  const answers = await Promise.all([
    store.set({ emulator: 3 }, { emulator: 2 }, 'ko'), store.set({ build: 4 }, { build: 3 }, 'ko'), store.set({ quick: 0 }, { quick: 1 }, 'ko'), store.set({ emulator: 4 }, { emulator: 2 }, 'ko')
  ])
  assert.deepEqual(answers.map((a) => a.saved), [true, true, true, false])
  assert.deepEqual(await settings().then((s) => [s.emulator, s.build, s.quick]), [3, 4, 0])
})

test('out of range, unknown field, empty value or focus without a bot is not written', async () => {
  const { store, names } = await mac()
  const tries: [object, object][] = [[{ emulator: 9 }, { emulator: 2 }], [{ version: 2 }, {}], [{}, {}], [{ preset: 'focus' }, { preset: 'current' }], [{ priority: ['a', 'a'] }, { priority: [] }]]
  for (const [patch, was] of tries) assert.equal((await store.set(patch, was, 'ko')).saved, false, JSON.stringify(patch))
  assert.equal((await names()).includes('settings.json'), false)
})

test('blocked for old scripts, one old file, none, or a newer format', async () => {
  const locked = async (m: Awaited<ReturnType<typeof mac>>) => {
    const before = await m.names()
    const answer = await m.store.set({ emulator: 3 }, { emulator: 2 }, 'ko')
    assert.equal(answer.saved, false)
    assert.deepEqual(await m.names(), before)
    return answer.schedule.locked
  }
  assert.equal(await locked(await mac({}, '#!/bin/bash\n')), 'old-scripts')
  assert.equal(await locked(await mac({ 'autoscale.py': 'print(1)\n' })), 'old-scripts')
  assert.equal(await locked(await mac({}, null)), 'missing')
  assert.equal(await locked(await mac({ 'settings.json': JSON.stringify({ ...GOOD, version: 2 }) })), 'newer')
  // with an old version the settings file is unused, so it shows as the current way
  const old = await mac({ 'settings.json': JSON.stringify({ ...GOOD, preset: 'short', emulator: 4 }) }, '#!/bin/bash\n')
  assert.deepEqual(await old.store.read('ko').then((s) => [s.schedule.settings.preset, s.schedule.settings.emulator]), ['current', 2])
})

test('the blocking reason is in the request\'s language; the Korean text is as below and uses the same keys the panel shows (wait.order.locked.*)', async () => {
  const broken = await mac({}, null)
  // a folder in place of a check script cannot be read
  await mkdir(`${broken.dir}/${SCRIPTS[0]}`, { recursive: true })
  const cases = [
    ['old-scripts', await mac({}, '#!/bin/bash\n'), '자리 나누기 도구를 업데이트하면 고를 수 있어요.'],
    ['missing', await mac({}, null), "먼저 아래 '자리 나누기'를 켜면 고를 수 있어요."],
    ['newer', await mac({ 'settings.json': JSON.stringify({ ...GOOD, version: 2 }) }), '더 새로운 버전에서 저장한 설정이라 여기서는 바꿀 수 없어요. 이 플러그인을 업데이트하면 고를 수 있어요.'],
    ['unread', broken, '설정을 읽지 못해서 지금은 바꿀 수 없어요. 새로고침을 눌러 보세요. 문제가 계속되면 플러그인 저장소의 이슈로 알려 주세요.']
  ] as const
  for (const [locked, m, ko] of cases) {
    const [inKo, inEn] = [await m.store.set({ emulator: 3 }, { emulator: 2 }, 'ko'), await m.store.set({ emulator: 3 }, { emulator: 2 }, 'en')]
    assert.deepEqual([inKo.schedule.locked, inEn.schedule.locked], [locked, locked])
    assert.equal(inKo.reason, ko, locked)
    assert.equal(inKo.reason, t('ko', LOCKED_KEY[locked]))
    assert.equal(inEn.reason, t('en', LOCKED_KEY[locked]))
    assert.ok(inEn.reason && !/[가-힣]/.test(inEn.reason), String(inEn.reason))
  }
})

test('if writing fails the previous value stays and the reason is given', async () => {
  const m = await mac()
  // a folder at settings.json makes the rename fail
  await mkdir(`${m.dir}/settings.json`, { recursive: true })
  const answer = await m.store.set({ emulator: 3 }, { emulator: 2 }, 'ko')
  assert.deepEqual([answer.saved, answer.schedule.locked], [false, 'unread'])
  const closed = await mac({ 'settings.json': JSON.stringify(GOOD) })
  await chmod(closed.dir, 0o555)
  const refused = await closed.store.set({ emulator: 3 }, { emulator: 2 }, 'ko')
  await chmod(closed.dir, 0o755)
  assert.deepEqual([refused.saved, refused.reason, refused.schedule.settings.emulator], [false, '저장하지 못했어요. 앞의 설정이 그대로 쓰이고 있어요. 다시 해 보세요. 문제가 계속되면 플러그인 저장소의 이슈로 알려 주세요(EACCES).', 2])
  assert.equal((await closed.settings()).emulator, 2)
  const gone = createStore('/없는-홈', () => 0, async () => ({}))
  assert.deepEqual(await gone.set({ emulator: 3 }, { emulator: 2 }, 'ko').then((a) => [a.saved, a.schedule.locked]), [false, 'missing'])
})

test('broken settings are reported, and saving writes them anew', async () => {
  const m = await mac({ 'settings.json': '{"version":1,' })
  assert.ok((await m.store.read('ko')).schedule.problem)
  assert.equal((await m.store.set({ emulator: 3 }, { emulator: 2 }, 'ko')).saved, true)
  assert.equal((await m.store.read('ko')).schedule.problem, null)
})

test('tickets: only number.json is read, and stalled or broken ones are left out', async () => {
  const ticket = (pid: number) => JSON.stringify({ version: 1, pid, kind: 'build', project: 'A', since: 1, est: null, reason: 'WAIT_COUNT' })
  const m = await mac({ 'queue/11.json': ticket(11), 'queue/12.json': ticket(12), 'queue/13.json': '{', 'queue/x.json': ticket(14), 'queue/15.json.tmp': ticket(15), 'queue/held.json': '[{"t":1,"kind":"build","project":"A","seen":[]}]' })
  const old = Date.now() / 1000 - 200
  await utimes(`${m.dir}/queue/12.json`, old, old)
  const { tickets, holds } = await m.store.readQueue('ko')
  assert.deepEqual([tickets.map((t) => t.pid), holds.length], [[11], 1])
  assert.deepEqual(await createStore('/없는-홈', () => 0, async () => ({})).readQueue('ko'), { tickets: [], holds: [] })
})

test('installed (schedule.installed): false only when check.sh of the check tool is missing', async () => {
  const installed = async (m: Awaited<ReturnType<typeof mac>>) => (await m.store.read('ko')).schedule.installed
  assert.equal(await installed(await mac({}, null)), false, 'mac-load exists but the tool file does not')
  assert.equal((await createStore('/없는-홈', () => 0, async () => ({})).read('ko')).schedule.installed, false, 'no mac-load folder')
  assert.equal(await installed(await mac()), true)
  assert.equal(await installed(await mac({}, '#!/bin/bash\n')), true, 'present even if old')
  // other tool files without check.sh do not count as installed yet
  const part = await mac({}, null)
  await part.put('ticket.py', '# settings-version: 1\n')
  assert.equal(await installed(part), false)
  // something unreadable is not reported as missing
  const odd = await mac()
  await mkdir(`${odd.dir}/settings.json`, { recursive: true })
  assert.deepEqual([(await odd.store.read('ko')).schedule.locked, await installed(odd)], ['unread', true])
  const dir = await mac({}, null)
  await mkdir(`${dir.dir}/check.sh`, { recursive: true })
  assert.deepEqual([(await dir.store.read('ko')).schedule.locked, await installed(dir)], ['unread', true])
})
