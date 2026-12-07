import type {} from 'orca/frame'
import { assert, test } from 'orca/testing'
import { REQUEST } from '../config'
import { t } from '../i18n'
import { AT, busy, KEYS, looks, paused, slowed, waits, withGradle } from '../fixtures/screens'
import type { Block, ControlAction, ControlKey, ControlResult, ControlView, Held, Snapshot } from '../protocol'
import { askDialog, BLOCK_TEXT, calls, createControls, heldBanner, noControls, type Calls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { noLang } from './lang'
import { noOrder } from './plan'
import { noSetup } from './setup'
import { useLang } from './tr'
import { view, type State } from './view'

// BLOCK_TEXT holds keys; the test reads Korean. Answers to presses are written in the current language, so set it to Korean.
useLang('ko')
const ko = (key: string) => t('ko', key)

const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: ['bot:beta'], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false, ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<')
const screen = (more?: Partial<State>) => view(state(more)).text
const text = (more?: Partial<State>) => plain(screen(more))
/** only the text of the open box */
const box = (more: Partial<State>) => {
  const found = screen(more).match(/<div class="ctl"[\s\S]*?<!--\/ctl-->/)
  assert.ok(found, 'no open box')
  return found[0]
}
const open = (view_: ControlView, more: Partial<State> = {}): Partial<State> => ({ picked: view_.key, look: view_, ...more })
/** buttons of the box by name; blocked ones are followed by a blocked marker */
const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => plain(m[2]).replaceAll('|', '') + (m[1].includes('aria-disabled="true"') ? '(막힘)' : ''))

function has(out: string, ...want: string[]): void {
  for (const w of want) assert.ok(out.includes(w), `'${w}' is missing: ${out.slice(0, 3000)}`)
}

// ── states ──────────────────────────────────────

test('normal: pause, lower priority, stop, and how many it applies to', () => {
  const out = box(open(looks.script))
  assert.deepEqual(buttons(out), ['멈춤', '우선순위 낮추기', '끄기'])
  has(plain(out), 'app/job 5개에 함께 적용돼요. 멈춰도 메모리와 자리는 그대로 써요.')
  // no count when there is only one
  const one = { ...looks.script, rows: [{ ...looks.script.rows[0], count: 1 }] }
  const single = plain(box(open(one)))
  has(single, '멈춰도 메모리와 자리는 그대로 써요.')
  assert.ok(!single.includes('함께 적용'), single)
})

test('checking: buttons blocked, saying it is checking', () => {
  const out = box({ picked: looks.script.key, look: null })
  assert.deepEqual(buttons(out), ['멈춤(막힘)', '우선순위 낮추기(막힘)', '끄기(막힘)'])
  has(plain(out), '누구 것이고 무엇을 띄웠는지 다시 확인하는 중…')
})

test('paused: resume and stop, since when and how much it holds', () => {
  const out = box(open(looks.paused, { snapshot: paused }))
  assert.deepEqual(buttons(out), ['이어서', '끄기'])
  has(plain(out), '멈춘 지 12분 됐어요. 메모리 1.1GB는 그대로 쓰고 있어요. 오래 멈추면 시킨 에이전트가 시간이 넘었다고 끌 수 있어요.')
})

test('paused: a record made in English also gives time and memory on the Korean row (row names differ by language)', () => {
  const look = { ...looks.gradle, actions: ['resume', 'stop'] as ControlAction[] }
  const held = (name: string): Held => ({ ...paused.held[0], key: { ...KEYS.gradle, name } })
  const out = plain(box(open(look, { snapshot: { ...withGradle, held: [held(t('en', 'controls.name.gradleBuild'))] } })))
  has(out, '멈춘 지 12분 됐어요. 메모리 1.1GB는 그대로 쓰고 있어요.')
  // a record of a row with another name is not used
  const other = plain(box(open(look, { snapshot: { ...withGradle, held: [held(t('en', 'controls.name.godotExport'))] } })))
  assert.ok(!other.includes('12분'), other)
})

test('lowered: pause, restore priority, stop', () => {
  const out = box(open(looks.lowered, { snapshot: slowed }))
  assert.deepEqual(buttons(out), ['멈춤', '우선순위 되돌리기', '끄기'])
  has(plain(out), '맥이 한가해도 3배쯤 느려질 수 있어요. 되돌리면 처음 우선순위로 돌아가요.')
})

test('emulator, Gradle and quick lane show only what works, with the reason', () => {
  const emulator = box(open(looks.emulator))
  assert.deepEqual(buttons(emulator), ['우선순위 낮추기', '끄기'])
  has(plain(emulator), '에뮬레이터는 멈출 수 없어요. 멈추면 연결된 시험이 실패할 수 있어요.')
  const gradle = box(open(looks.gradle, { snapshot: withGradle }))
  assert.deepEqual(buttons(gradle), ['끄기'])
  has(plain(gradle), 'Gradle은 실제 일을 여럿이 같이 쓰는 데몬이 해서, 멈추거나 낮춰도 빌드가 그대로 돌아요. 끄면 이 빌드가 취소돼요.')
  const quick = box(open({ ...looks.script, actions: ['lower', 'stop'] }))
  assert.deepEqual(buttons(quick), ['우선순위 낮추기', '끄기'])
  has(plain(quick), '이 작업은 멈출 수 없어요. 안에서 에뮬레이터나 Gradle 빌드가 돌거나, 10분 제한이 계속 흐르는 빠른 줄 작업이에요.')
  // a script row that started an emulator or Gradle: do not assert a single reason
  has(plain(box(open({ ...looks.script, actions: ['stop'] }))), '이 작업은 멈출 수 없어요.')
})

test('blocked rows: no buttons and the reason as text; every reason has text', () => {
  const blocks: Block[] = ['unread', 'chat', 'agent', 'unowned', 'guess', 'shared', 'tool', 'shell', 'queue', 'mixed', 'detached', 'many']
  for (const block of blocks) {
    const out = box(open({ ...looks.script, actions: [], block }))
    assert.deepEqual(buttons(out), [], block)
    has(plain(out), ko(BLOCK_TEXT[block]))
  }
  has(ko(BLOCK_TEXT.chat), '봇 채팅의 AI 에이전트는 여기서 조작하지 않아요. Orca에서 닫아 주세요.')
  has(ko(BLOCK_TEXT.guess), '누구 것인지 기록을 보고 짐작한 것이라 조작할 수 없어요. 다른 봇의 작업일 수 있어요.')
  has(ko(BLOCK_TEXT.tool), 'AI 에이전트나 Orca가 쓰는 도구라 조작할 수 없어요.')
  has(ko(BLOCK_TEXT.shared), '여러 봇이 같이 쓰는 프로그램이라 조작할 수 없어요.')
  has(ko(BLOCK_TEXT.unread), '값을 다 읽지 못해서 지금은 조작할 수 없어요. 새로고침해 주세요.')
  has(ko(BLOCK_TEXT.detached), '누가 띄웠는지 확실하지 않아서 조작할 수 없어요. 직접 띄운 것이면 띄운 터미널이나 앱에서 닫아 주세요.')
})

test('what we changed shows the restore button together with the blocked reason', () => {
  const out = box(open({ ...looks.script, actions: ['resume'], block: 'mixed' }))
  assert.deepEqual(buttons(out), ['이어서'])
  has(plain(out), ko(BLOCK_TEXT.mixed))
})

test('a worker\'s agent: only "stop worker", no button if the worker cannot be determined', () => {
  const out = box(open(looks.worker))
  assert.deepEqual(buttons(out), ['워커 끄기'])
  has(plain(out), 'AI 에이전트는 멈추거나 낮출 수 없어요.')
  assert.deepEqual(buttons(box(open({ ...looks.worker, worker: null }))), [])
})

test('in progress: everything blocked with what is happening; stopping an emulator takes 25 seconds', () => {
  const out = box(open(looks.script, { doing: { key: looks.script.key, action: 'stop' } }))
  assert.deepEqual(buttons(out), ['멈춤(막힘)', '우선순위 낮추기(막힘)', '끄기(막힘)'])
  has(plain(out), '끄는 중… 스스로 정리할 시간을 5초까지 줘요.')
  has(plain(box(open(looks.emulator, { doing: { key: looks.emulator.key, action: 'stop' } }))), '25초까지')
  // blocked even while another row is being handled
  const other = box(open(looks.script, { doing: { key: looks.emulator.key, action: 'stop' } }))
  assert.deepEqual(buttons(other), ['멈춤(막힘)', '우선순위 낮추기(막힘)', '끄기(막힘)'])
  has(plain(other), '다른 작업을 처리하는 중이에요.')
})

test('changed meanwhile, not stopped yet', () => {
  const changed = box(open(looks.script, { controlError: { at: 'row', text: '하지 않았어요. 그 사이에 작업이 바뀌었어요. 지금 목록을 보고 다시 눌러 주세요.' } }))
  assert.deepEqual(buttons(changed), ['멈춤', '우선순위 낮추기', '끄기'])
  has(plain(changed), '그 사이에 작업이 바뀌었어요')
  const left = box(open(looks.leftover))
  assert.deepEqual(buttons(left), ['강제로 끄기'])
  has(plain(left), '2개가 아직 안 꺼졌어요. 강제로 끄면 하던 일을 정리하지 못하고 바로 꺼져요.')
})

// ── pressable rows ──────────────────────────────────────

const unescape = (text: string) => text.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&#39;', "'").replaceAll('&amp;', '&')
const lines = (out: string) => [...out.matchAll(/data-act="proc" data-value="([^"]*)"/g)].map((m) => JSON.parse(unescape(m[1])) as string[])

test('processes in bot rows can be pressed; only the open one has aria-expanded', () => {
  const out = screen(open(looks.script))
  assert.deepEqual(lines(out).map((l) => l[2]), ['claude', 'claude', 'app/job', 'Pixel 8 에뮬레이터'])
  assert.equal((out.match(/data-act="proc"[^>]*aria-expanded="true"/g) ?? []).length, 1)
  // with the same name in two units only the chosen unit's opens
  const chat = screen(open({ ...looks.worker, key: { unit: 'Beta', kind: 'agent', name: 'claude' } }))
  assert.equal((chat.match(/data-act="proc"[^>]*aria-expanded="true"/g) ?? []).length, 1)
  assert.equal((chat.match(/class="ctl"/g) ?? []).length, 1)
})

test('Orca, macOS and app rows in "other", the rest row, macOS internals and pulled-out rows cannot be pressed', () => {
  const folded: Snapshot = {
    ...busy,
    groups: busy.groups.map((g) => (g.id !== 'bot:beta' ? g : { ...g, units: [{ ...g.units[0], items: [{ ...g.units[0].items[0], name: '나머지 12개' }] }] }))
  }
  assert.deepEqual(lines(screen({ snapshot: folded })), [])
  const etc = lines(screen({ open: ['etc'] }))
  assert.deepEqual(etc.map((l) => l[2]), ['claude', 'iPhone SE 시뮬레이터'])
  const heavy = { ...noHeavy, shown: { ...noHeavy.shown, cpu: ['mac', 'unknown/simulator/iPhone SE 시뮬레이터'] } }
  assert.deepEqual(lines(screen({ heavy, open: ['heavy:mac', 'heavy:unknown/simulator/iPhone SE 시뮬레이터'] })), [])
})

test('tags or quotes in names come out as characters only', () => {
  const evil = '<b>"x"</b>'
  const key: ControlKey = { unit: '로그인 화면 고치기', kind: 'other', name: evil }
  const snapshot: Snapshot = { ...paused, groups: paused.groups.map((g) => ({ ...g, units: g.units.map((u) => ({ ...u, items: u.items.map((i) => (i.name === 'app/job' ? { ...i, name: evil } : i)) })) })), held: [{ ...paused.held[0], name: evil, key }], ended: [] }
  const view_ = { ...looks.script, key, unitName: evil, rows: [{ ...looks.script.rows[0], name: evil }] }
  const out = screen({ snapshot, ...open(view_), ask: { what: 'stop', view: view_, at: AT, agent: null }, ended: [{ ...paused.held[0], name: evil }] })
  assert.ok(!out.includes('<b>"'), out.match(/.{40}<b>".{40}/)?.[0])
  has(out, '&lt;b&gt;&quot;x&quot;&lt;/b&gt;')
  assert.deepEqual(lines(out).filter((l) => l[2] === evil), [[key.unit, key.kind, evil]])
})

// ── question box, notes at the top ──────────────────────

test('question box: stop, force stop, stop worker', () => {
  const dialog = (ask: State['ask']) => askDialog(state({ ask }))!.text
  const stop = dialog({ what: 'stop', view: looks.script, at: AT, agent: null })
  assert.match(stop, /<dialog[^>]*class="ask"[^>]*data-k="ask"|<dialog[^>]*data-k="ask"[^>]*class="ask"/)
  has(plain(stop), '이 작업을 끌까요?', 'Beta · 로그인 화면 고치기', '꺼지는 것 5개|CPU|실행 시간', 'app/job|0.2|4시간 32분', 'app/job 4개|2.9|4시간 32분', '저장하지 않은 결과는 사라져요. 되돌릴 수 없어요.')
  assert.deepEqual(buttons(stop), ['취소', '끄기'])
  assert.match(stop, /<button[^>]*autofocus[^>]*>취소/)
  const kill = dialog({ what: 'kill', view: looks.leftover, at: AT, agent: null })
  has(plain(kill), '강제로 끌까요?', '남은 것 2개', '하던 일을 정리하지 못하고 바로 꺼져요. 되돌릴 수 없어요.')
  assert.deepEqual(buttons(kill), ['취소', '강제로 끄기'])
  const worker = dialog({ what: 'worker', view: looks.worker, at: AT, agent: '일하는 중' })
  has(plain(worker), '이 워커를 끌까요?', 'Beta · 로그인 화면 고치기 · 일하는 중', 'AI 에이전트 claude', '이 워커가 띄운 도우미 워커와 터미널', '파일과 커밋은 작업 폴더에 그대로 남아요.', '따로 떨어져 나간 빌드와 에뮬레이터는 계속 돌 수 있어요.', '맡긴 봇에게는 따로 알리지 않아요.')
  assert.deepEqual(buttons(worker), ['취소', '워커 끄기'])
  assert.equal(askDialog(state()), null)
})

const heldOf = (n: number): Held[] =>
  Array.from({ length: n }, (_, i) => ({ ...paused.held[0], id: `pause-${i}`, name: `작업${i}`, since: AT - (i + 12) * 60_000 }))

test('top notes: none with zero paused, with 1 and 3, on every tab', () => {
  assert.equal(heldBanner(state()), null)
  assert.equal(heldBanner(state({ snapshot: { ...busy, held: [{ ...paused.held[0], action: 'lower' }] } })), null)
  assert.equal(heldBanner(state({ snapshot: null })), null)
  const one = plain(heldBanner(state({ snapshot: paused }))!.text)
  has(one, '멈춘 작업 1개|Beta · app/job · 12분째|이어서')
  const three = heldBanner(state({ snapshot: { ...busy, held: heldOf(3) } }))!.text
  has(plain(three), '멈춘 작업 3개', '작업0 · 12분째', '작업2 · 14분째')
  assert.deepEqual([...three.matchAll(/data-act="resume" data-value="([^"]*)"/g)].map((m) => m[1]), ['pause-0', 'pause-1', 'pause-2'])
  for (const tab of ['now', 'wait', 'work'] as const) has(text({ tab, snapshot: paused }), '멈춘 작업 1개')
  // just paused
  has(plain(heldBanner(state({ snapshot: { ...busy, held: [{ ...paused.held[0], since: AT - 5000 }] } }))!.text), '방금 멈춤')
  // blocked while in progress
  assert.deepEqual(buttons(heldBanner(state({ snapshot: paused, doing: { key: null, action: 'resume' } }))!.text), ['이어서(막힘)'])
})

test('jobs that quit while paused and a failed resume are reported at the top', () => {
  const out = plain(heldBanner(state({ ended: [paused.held[0]] }))!.text)
  has(out, '멈춘 동안 꺼졌어요', 'Beta · app/job', '확인')
  has(plain(heldBanner(state({ controlError: { at: 'held', text: '2개를 이어 주지 못했어요.' } }))!.text), '2개를 이어 주지 못했어요.')
})

// ── presses and answers ─────────────────────────────────

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((a, b) => ([resolve, reject] = [a, b]))
  return { promise, resolve, reject }
}
const settle = () => new Promise<void>((done) => setTimeout(done, 0))

const ok = (view_: ControlView | null, more: Partial<ControlResult> = {}): ControlResult => ({ done: true, reason: null, left: 0, view: view_, ...more })

/** A fake worker; override on.* to change answers. */
function rig(more: Partial<State> = {}) {
  const live = state(more) as { -readonly [K in keyof State]: State[K] }
  const asked: unknown[][] = []
  let refreshed = 0
  let rendered = 0
  const on: Calls = {
    look: async (key) => lookFor(key),
    run: async () => ok(looks.script),
    resume: async () => ok(looks.script),
    stopWorker: async () => ({ state: 'stopped' })
  }
  const lookFor = (key: ControlKey) => [looks.script, looks.emulator, looks.gradle, looks.worker].find((v) => v.key.name === key.name && v.key.unit === key.unit) ?? { ...looks.script, key }
  const record = <K extends keyof Calls>(name: K) => ((...args: unknown[]) => {
    asked.push([name, ...args])
    return (on[name] as (...a: unknown[]) => unknown)(...args)
  }) as Calls[K]
  const controls = createControls({
    state: live,
    calls: { look: record('look'), run: record('run'), resume: record('resume'), stopWorker: record('stopWorker') },
    render: () => void rendered++,
    refresh: () => void refreshed++,
    now: () => AT
  })
  return {
    live, controls, on, asked,
    called: (name: string) => asked.filter((a) => a[0] === name),
    refreshed: () => refreshed,
    rendered: () => rendered
  }
}
const value = (key: ControlKey) => JSON.stringify([key.unit, key.kind, key.name])
async function picked(key: ControlKey = KEYS.script, more: Partial<State> = {}) {
  const r = rig(more)
  r.controls.pick(value(key))
  await settle()
  return r
}

test('opening a row looks afresh; pressing again closes it', async () => {
  const r = rig()
  r.controls.pick(value(KEYS.script))
  assert.deepEqual(r.live.picked, KEYS.script)
  assert.equal(r.live.look, null)
  await settle()
  assert.equal(r.live.look, looks.script)
  assert.deepEqual(r.asked, [['look', KEYS.script]])
  r.controls.pick(value(KEYS.script))
  assert.equal(r.live.picked, null)
  assert.equal(r.live.look, null)
  assert.equal(r.asked.length, 1)
})

test('a broken data-value or unknown press calls nothing', async () => {
  const r = rig()
  for (const bad of ['', '{', 'null', '[]', '["a"]', '["a","other"]', '["a","other",1]', '["a","nope","b"]', '{"unit":"a"}', '["","other","b"]']) r.controls.pick(bad)
  await settle()
  assert.equal(r.live.picked, null)
  // pressing with no open row
  await r.controls.press('stop')
  await r.controls.press('pause')
  await r.controls.confirm()
  assert.deepEqual(r.asked, [])
  const p = await picked()
  for (const action of ['', 'restart', 'resume', 'kill', 'worker', '__proto__']) await p.controls.press(action)
  assert.deepEqual(p.asked.map((a) => a[0]), ['look'])
})

test('pressing while checking does nothing', async () => {
  const r = rig()
  const wait = deferred<ControlView>()
  r.on.look = () => wait.promise
  r.controls.pick(value(KEYS.script))
  await r.controls.press('pause')
  assert.deepEqual(r.asked.map((a) => a[0]), ['look'])
  wait.resolve(looks.script)
})

test('a late look does not override the row chosen meanwhile', async () => {
  const r = rig()
  const first = deferred<ControlView>()
  const second = deferred<ControlView>()
  const queue = [first, second]
  r.on.look = () => queue.shift()!.promise
  r.controls.pick(value(KEYS.script))
  r.controls.pick(value(KEYS.emulator))
  second.resolve(looks.emulator)
  await settle()
  first.resolve(looks.script)
  await settle()
  assert.equal(r.live.look, looks.emulator)
  // the old answer after closing and reopening the same row is dropped too
  const old = deferred<ControlView>()
  const again = deferred<ControlView>()
  const more = [old, again]
  r.on.look = () => more.shift()!.promise
  r.controls.pick(value(KEYS.script))
  r.controls.pick(value(KEYS.script))
  r.controls.pick(value(KEYS.script))
  old.resolve({ ...looks.script, seen: '옛것' })
  await settle()
  assert.equal(r.live.look, null)
  again.resolve(looks.script)
  await settle()
  assert.equal(r.live.look, looks.script)
})

test('if look fails it says it could not read, with no buttons', async () => {
  const r = rig()
  r.on.look = async () => Promise.reject(Object.assign(new Error(), { code: 'timeout' }))
  r.controls.pick(value(KEYS.script))
  await settle()
  const out = box(r.live)
  assert.deepEqual(buttons(out), [])
  has(plain(out), ko(BLOCK_TEXT.unread))
})

test('pause runs at once, returns seen unchanged, and rereads afterwards', async () => {
  const r = await picked()
  r.on.run = async () => ok(looks.paused)
  await r.controls.press('pause')
  assert.deepEqual(r.called('run'), [['run', KEYS.script, 'pause', looks.script.seen]])
  assert.equal(r.live.look, looks.paused)
  assert.equal(r.live.doing, null)
  assert.equal(r.live.controlError, null)
  assert.equal(r.refreshed(), 1)
})

test('pressing stop checks afresh and only opens the box; cancel sends nothing', async () => {
  const r = await picked()
  await r.controls.press('stop')
  assert.equal(r.live.ask?.what, 'stop')
  assert.equal(r.called('look').length, 2)
  assert.equal(r.called('run').length, 0)
  r.controls.cancel()
  assert.equal(r.live.ask, null)
  await r.controls.confirm()
  assert.equal(r.called('run').length, 0)
})

test('pressing stop in the box twice sends once', async () => {
  const r = await picked()
  const wait = deferred<ControlResult>()
  r.on.run = () => wait.promise
  await r.controls.press('stop')
  const a = r.controls.confirm()
  const b = r.controls.confirm()
  // other presses while running are not accepted either
  void r.controls.press('pause')
  void r.controls.press('stop')
  void r.controls.resume('pause-1')
  wait.resolve(ok(null))
  await Promise.all([a, b])
  assert.deepEqual(r.called('run'), [['run', KEYS.script, 'stop', looks.script.seen]])
  assert.equal(r.called('resume').length, 0)
  assert.equal(r.called('look').length, 2)
})

test('pressing again while checking to open checks once, and closing the row opens no box', async () => {
  const r = await picked()
  const wait = deferred<ControlView>()
  r.on.look = () => wait.promise
  const a = r.controls.press('stop')
  void r.controls.press('stop')
  r.controls.pick(value(KEYS.script))
  wait.resolve(looks.script)
  await a
  assert.equal(r.called('look').length, 2)
  assert.equal(r.live.ask, null)
  assert.equal(r.live.doing, null)
})

test('if now blocked or without that button, no box opens and the row shows it', async () => {
  const r = await picked()
  r.on.look = async () => ({ ...looks.script, actions: [], block: 'mixed' })
  await r.controls.press('stop')
  assert.equal(r.live.ask, null)
  assert.equal(r.live.look?.block, 'mixed')
  const gone = await picked()
  gone.on.look = async () => ({ ...looks.script, seen: '', rows: [], actions: [] })
  await gone.controls.press('stop')
  assert.equal(gone.live.ask, null)
  assert.match(gone.live.controlError!.text, /작업이 바뀌었어요/)
  const failed = await picked()
  failed.on.look = async () => Promise.reject(new Error())
  await failed.controls.press('stop')
  assert.equal(failed.live.ask, null)
  assert.equal(failed.live.doing, null)
  has(failed.live.controlError!.text, '값을 다 읽지 못')
})

test('three snapshots with the box open leave box and list unchanged, even if the row vanishes', async () => {
  const r = await picked()
  await r.controls.press('stop')
  const before = askDialog(r.live)!.text
  const gone: Snapshot = { ...busy, groups: busy.groups.map((g) => (g.id === 'bot:beta' ? { ...g, units: [] } : g)) }
  for (const snapshot of [{ ...busy, at: AT + 3000 }, { ...gone, at: AT + 6000 }, { ...busy, at: AT + 9000 }]) {
    r.live.snapshot = snapshot
    r.live.now = snapshot.at
    r.controls.accept(snapshot)
    assert.equal(askDialog(r.live)!.text, before)
  }
  assert.deepEqual(r.live.picked, KEYS.script)
  assert.equal(r.called('look').length, 2)
})

test('a vanished open row closes, but not when processes could not be read', async () => {
  const r = await picked()
  r.controls.accept({ ...busy, at: AT + 3000 })
  assert.deepEqual(r.live.picked, KEYS.script)
  const empty = busy.groups.map((g) => ({ ...g, units: [] }))
  r.controls.accept({ ...busy, at: AT + 6000, cpu: null, groups: empty })
  assert.deepEqual(r.live.picked, KEYS.script)
  // unchanged if row order changes
  r.controls.accept({ ...busy, at: AT + 9000, groups: [...busy.groups].reverse() })
  assert.deepEqual(r.live.picked, KEYS.script)
  r.controls.accept({ ...busy, at: AT + 12_000, groups: empty })
  assert.equal(r.live.picked, null)
  assert.equal(r.live.look, null)
})

test('checks once more when the row\'s paused or lowered mark changes', async () => {
  const r = await picked()
  r.controls.accept({ ...busy, at: AT + 3000 })
  assert.equal(r.called('look').length, 1)
  r.on.look = async () => looks.paused
  r.controls.accept({ ...paused, at: AT + 6000 })
  await settle()
  assert.equal(r.called('look').length, 2)
  assert.equal(r.live.look, looks.paused)
  r.controls.accept({ ...paused, at: AT + 9000 })
  r.controls.accept({ ...paused, at: AT + 12_000 })
  await settle()
  assert.equal(r.called('look').length, 2)
})

test('pressing refresh checks the open row again', async () => {
  const r = await picked()
  await r.controls.recheck()
  assert.equal(r.called('look').length, 2)
  await rig().controls.recheck()
})

test('text per answer reason; something not done is never reported as done', async () => {
  const cases: [Partial<ControlResult>, 'pause' | 'lower', RegExp][] = [
    [{ reason: 'changed' }, 'pause', /하지 않았어요\. 그 사이에 작업이 바뀌었어요\. 지금 목록을 보고 다시 눌러 주세요\./],
    [{ reason: 'gone' }, 'pause', /그 사이에 작업이 끝났어요/],
    [{ reason: 'already' }, 'pause', /이미 멈춰 있어요/],
    [{ reason: 'already' }, 'lower', /이미 낮춰져 있어요/],
    [{ reason: 'denied' }, 'pause', /권한이 없어서 하지 못했어요/],
    [{ reason: 'blocked' }, 'pause', /지금은 할 수 없어요/],
    [{ reason: 'unsaved' }, 'pause', /기록을 저장하지 못해서 하지 않았어요/],
    [{ reason: 'unsupported' }, 'pause', /이 맥에서는 할 수 없어요/],
    [{ reason: 'failed' }, 'pause', /하지 못했어요/],
    [{ reason: 'failed', left: 3 }, 'pause', /3개/]
  ]
  for (const [answer, action, want] of cases) {
    const r = await picked()
    r.on.run = async () => ok(looks.script, { done: false, ...answer })
    await r.controls.press(action)
    assert.equal(r.live.controlError?.at, 'row')
    assert.match(r.live.controlError!.text, want)
  }
  // the box already says the blocked reason, so it is not repeated
  const r = await picked()
  r.on.run = async () => ok({ ...looks.script, actions: [], block: 'mixed' }, { done: false, reason: 'blocked' })
  await r.controls.press('pause')
  assert.equal(plain(box(r.live)).split(ko(BLOCK_TEXT.mixed)).length, 2)
  assert.ok(!plain(box(r.live)).includes('지금은 할 수 없어요'))
})

test('a late answer says it is not known yet and rereads at once', async () => {
  for (const code of ['timeout', 'unavailable', undefined]) {
    const r = await picked()
    r.on.run = async () => Promise.reject(Object.assign(new Error(), { code }))
    await r.controls.press('pause')
    has(r.live.controlError!.text, '됐는지 아직 몰라요')
    assert.equal(r.refreshed(), 1)
    assert.equal(r.called('look').length, 2)
    assert.equal(r.live.doing, null)
  }
})

test('choosing another row while running does not override it; failures are reported at the top', async () => {
  const r = await picked()
  const wait = deferred<ControlResult>()
  r.on.run = () => wait.promise
  const running = r.controls.press('pause')
  r.controls.pick(value(KEYS.emulator))
  await settle()
  wait.resolve(ok(looks.script, { done: false, reason: 'failed', left: 2 }))
  await running
  assert.equal(r.live.look, looks.emulator)
  assert.equal(r.live.controlError?.at, 'held')
  has(r.live.controlError!.text, 'app/job')
})

test('resume at the top sends the record id and removes it from the notice once done', async () => {
  const r = rig({ snapshot: paused })
  await r.controls.resume(paused.held[0].id)
  assert.deepEqual(r.called('resume'), [['resume', paused.held[0].id]])
  assert.deepEqual(r.live.snapshot!.held, [])
  assert.equal(r.refreshed(), 1)
  // an unknown id is not called
  await r.controls.resume('없음')
  assert.equal(r.called('resume').length, 1)
  const failed = rig({ snapshot: paused })
  failed.on.resume = async () => ok(looks.paused, { done: false, reason: 'failed', left: 2 })
  await failed.controls.resume(paused.held[0].id)
  assert.equal(failed.live.snapshot!.held.length, 1)
  assert.equal(failed.live.controlError?.at, 'held')
  has(failed.live.controlError!.text, '2개')
  const late = rig({ snapshot: paused })
  late.on.resume = async () => Promise.reject(Object.assign(new Error(), { code: 'timeout' }))
  await late.controls.resume(paused.held[0].id)
  has(late.live.controlError!.text, '아직 몰라요')
  assert.equal(late.refreshed(), 1)
})

test('jobs that quit while paused stay across snapshots, are not doubled and go when acknowledged', () => {
  const r = rig()
  const ended = [paused.held[0]]
  r.controls.accept({ ...busy, ended })
  r.controls.accept({ ...busy, ended })
  r.controls.accept({ ...busy, at: AT + 3000 })
  assert.deepEqual(r.live.ended, ended)
  r.controls.dismissEnded()
  assert.deepEqual(r.live.ended, [])
})

test('stop worker: opens the box with the freshly checked id, with text per answer', async () => {
  const r = await picked(KEYS.worker)
  await r.controls.press('worker')
  assert.equal(r.live.ask?.what, 'worker')
  assert.equal(r.live.ask?.agent, '일하는 중')
  await r.controls.confirm()
  assert.deepEqual(r.called('stopWorker'), [['stopWorker', KEYS.worker.unit, looks.worker.worker!.dispatch, 'claude']])
  assert.equal(r.called('run').length, 0)
  has(r.live.controlError!.text, '워커를 껐어요')
  assert.equal(r.refreshed(), 1)
  const answers = [['gone', /이미 없거나 바뀌었어요/], ['unknown', /아직 몰라요/], ['failed', /끄지 못했어요/]] as const
  for (const [state_, want] of answers) {
    const x = await picked(KEYS.worker)
    x.on.stopWorker = async () => ({ state: state_ })
    await x.controls.press('worker')
    await x.controls.confirm()
    assert.match(x.live.controlError!.text, want)
  }
  const late = await picked(KEYS.worker)
  late.on.stopWorker = async () => Promise.reject(Object.assign(new Error(), { code: 'timeout' }))
  await late.controls.press('worker')
  await late.controls.confirm()
  assert.match(late.live.controlError!.text, /아직 몰라요/)
})

test('request names and waiting times: longer than the 30-second default', async () => {
  const sent: unknown[][] = []
  const plugin = { request: async (...args: unknown[]) => void sent.push(args) } as unknown as typeof orca.plugin
  const c = calls(plugin, () => 'ko')
  await c.look(KEYS.script)
  await c.run(KEYS.script, 'stop', '1:2.000000')
  await c.resume('x')
  await c.stopWorker('/w', 'ctx_1', 'claude')
  assert.deepEqual(sent, [
    ['control.look', { key: KEYS.script, lang: 'ko' }],
    ['control.run', { key: KEYS.script, action: 'stop', seen: '1:2.000000', lang: 'ko' }, { timeoutMs: REQUEST.run }],
    ['control.resume', { id: 'x', lang: 'ko' }, { timeoutMs: REQUEST.run }],
    ['worker.stop', { unit: '/w', dispatch: 'ctx_1', agent: 'claude', lang: 'ko' }, { timeoutMs: REQUEST.worker }]
  ])
  assert.equal(REQUEST.run, 40_000)
  assert.equal(REQUEST.worker, 45_000)
  assert.ok(REQUEST.run <= 120_000 && REQUEST.worker <= 120_000)
})

test('a blocked refusal after closing the row is still reported at the top', async () => {
  const r = await picked()
  const wait = deferred<ControlResult>()
  r.on.run = () => wait.promise
  const running = r.controls.press('pause')
  r.controls.pick(value(KEYS.script))
  wait.resolve(ok({ ...looks.script, actions: [], block: 'mixed' }, { done: false, reason: 'blocked' }))
  await running
  assert.equal(r.live.controlError?.at, 'held')
  has(r.live.controlError!.text, 'app/job', ko(BLOCK_TEXT.mixed))
})

test('if resume at the top answers blocked, it stays in the notice with the reason', async () => {
  for (const [view_, want] of [[{ ...looks.paused, block: 'unread' as const }, ko(BLOCK_TEXT.unread)], [null, '지금은 할 수 없어요']] as const) {
    const r = rig({ snapshot: paused })
    r.on.resume = async () => ok(view_, { done: false, reason: 'blocked' })
    await r.controls.resume(paused.held[0].id)
    assert.equal(r.live.snapshot!.held.length, 1)
    assert.equal(r.live.controlError?.at, 'held')
    has(r.live.controlError!.text, want)
  }
})

test('"worker stopped" is not drawn as an error and goes when acknowledged', async () => {
  const r = await picked(KEYS.worker)
  await r.controls.press('worker')
  await r.controls.confirm()
  const banner = heldBanner(r.live)!.text
  assert.ok(!banner.includes('role="alert"') && !banner.includes('box error'), banner)
  assert.match(banner, /data-act="noted"/)
  r.live.ended = [paused.held[0]]
  r.controls.noted()
  assert.equal(r.live.controlError, null)
  // other notices stay
  assert.equal(r.live.ended.length, 1)
  const failed = await picked(KEYS.worker)
  failed.on.stopWorker = async () => ({ state: 'failed' })
  await failed.controls.press('worker')
  await failed.controls.confirm()
  assert.match(heldBanner(failed.live)!.text, /role="alert"/)
})

/** Stop left 2, then a snapshot without that row arrives. again is the worker's answer when asked then. */
async function leftThenGone(again: () => Promise<ControlView>) {
  const r = await picked()
  r.on.run = async () => ok(looks.leftover, { done: false, reason: 'failed', left: 2 })
  await r.controls.press('stop')
  await r.controls.confirm()
  r.on.look = again
  const looked = r.called('look').length
  r.controls.accept({ ...busy, at: AT + 3000, groups: busy.groups.map((g) => ({ ...g, units: [] })) })
  await settle()
  assert.equal(r.live.picked, null)
  assert.equal(r.called('look').length, looked + 1)
  return r
}

test('when a row with leftovers vanishes the worker is asked again, and reported only if still left', async () => {
  // only another name remains, so the row vanished
  const still = await leftThenGone(async () => looks.leftover)
  assert.equal(still.live.controlError?.at, 'held')
  has(still.live.controlError!.text, 'app/job', '2개가 아직 안 꺼졌어요', '다른 이름의 줄')
  // all ended meanwhile: not reported as not stopped
  const over = await leftThenGone(async () => ({ ...looks.script, seen: '', rows: [], actions: [] }))
  assert.equal(over.live.controlError, null)
  // if it could not check, nothing is asserted
  for (const again of [async () => ({ ...looks.script, rows: [], actions: [], block: 'unread' as const }), () => Promise.reject(new Error())]) {
    const unsure = await leftThenGone(again)
    has(unsure.live.controlError!.text, '다 꺼졌는지 확인하지 못했어요')
    assert.ok(!unsure.live.controlError!.text.includes('아직 안 꺼졌'))
  }
  // a vanished row without leftovers is neither asked nor reported
  const quiet = await picked()
  quiet.controls.accept({ ...busy, at: AT + 3000, groups: busy.groups.map((g) => ({ ...g, units: [] })) })
  await settle()
  assert.equal(quiet.called('look').length, 1)
  assert.equal(quiet.live.controlError, null)
})

test('another notice made while asking again is not overwritten', async () => {
  const wait = deferred<ControlView>()
  const r = await leftThenGone(() => wait.promise)
  r.live.controlError = { at: 'held', text: '먼저 생긴 알림' }
  wait.resolve(looks.leftover)
  await settle()
  assert.equal(r.live.controlError.text, '먼저 생긴 알림')
})

// ── stop on the stuck emulator warning line ─────────

/** A snapshot with a stuck emulator warning. The process of looks.emulator started 65 minutes ago. */
const warned = (minutes = 65): Partial<State> => ({ snapshot: { ...busy, stuck: [{ serial: 'emulator-5554', minutes, cpu: 3.1, key: KEYS.emulator, canStop: true }] } })

test('warning stop: opens the row and asks from a freshly checked list as usual; nothing is sent', async () => {
  const r = rig({ open: [], ...warned() })
  await r.controls.stopStuck(value(KEYS.emulator))
  assert.deepEqual(r.live.picked, KEYS.emulator)
  assert.ok(r.live.open.includes('bot:beta'))
  // checked once, and that list is in the box
  assert.deepEqual(r.asked, [['look', KEYS.emulator]])
  assert.equal(r.live.ask?.what, 'stop')
  assert.equal(r.live.ask?.view, looks.emulator)
  assert.equal(r.called('run').length, 0)
  // only the box's confirm sends
  await r.controls.confirm()
  assert.deepEqual(r.called('run'), [['run', KEYS.emulator, 'stop', looks.emulator.seen]])
})

test('warning stop: if now blocked, no box and the reason shows on the row; broken values and presses while running are ignored', async () => {
  const r = rig({ open: [], ...warned() })
  r.on.look = async () => ({ ...looks.emulator, actions: [], block: 'guess' })
  await r.controls.stopStuck(value(KEYS.emulator))
  assert.equal(r.live.ask, null)
  assert.equal(r.live.look?.block, 'guess')
  const bad = rig(warned())
  for (const v of ['', '{', '["a","emulator"]', '["a","nope","b"]']) await bad.controls.stopStuck(v)
  assert.deepEqual(bad.asked, [])
  const busyNow = rig({ doing: { key: KEYS.script, action: 'pause' }, ...warned() })
  await busyNow.controls.stopStuck(value(KEYS.emulator))
  assert.deepEqual(busyNow.asked, [])
})

test('warning stop: a newly started emulator on the row (later than the warned one) is not asked about; it says it changed', async () => {
  const r = rig({ open: [], ...warned(8) })
  r.on.look = async () => ({ ...looks.emulator, rows: [{ ...looks.emulator.rows[0], startedAt: AT - 60_000 }] })
  await r.controls.stopStuck(value(KEYS.emulator))
  assert.equal(r.live.ask, null)
  assert.equal(r.live.controlError?.at, 'row')
  assert.equal(r.called('run').length, 0)
})

test('warning stop: if the warning vanished meanwhile nothing is asked', async () => {
  const r = rig({ open: [] })
  await r.controls.stopStuck(value(KEYS.emulator))
  assert.equal(r.live.ask, null)
  assert.deepEqual(r.asked, [])
})

test('warning stop: if an emulator was added to the row (two in one), it does not ask', async () => {
  const r = rig({ open: [], ...warned() })
  // top rows are merged by name and take the earliest start time
  r.on.look = async () => ({ ...looks.emulator, rows: [{ ...looks.emulator.rows[0], count: 2 }] })
  await r.controls.stopStuck(value(KEYS.emulator))
  assert.equal(r.live.ask, null)
  assert.equal(r.live.controlError?.at, 'row')
  assert.equal(r.called('run').length, 0)
})
