// The order list of the Queue tab: expanding and collapsing items, choosing, keyboard, and whether descriptions and examples
// match the real ordering rules.
import { assert, test } from 'orca/testing'
import { t } from '../i18n'
import { AT, BOT_FOLDERS, busy, focus, ordered, schedule, waits } from '../fixtures/screens'
import type { Preset, Settings, Snapshot } from '../protocol'
import { LOCKED_KEY, orderTickets, PRESETS, type Ticket } from '../schedule'
import { noControls } from './controls'
import { noHelp } from './help'
import { noHeavy } from './heavy'
import { noLang } from './lang'
import { aboutOf, createOrderMenu, noOrder, ORDER, presetChange, type OrderState } from './plan'
import { noSetup } from './setup'
import { useLang } from './tr'
import { view, type State } from './view'
/** Text of the locked reason (Korean). The worker's store.write builds it from the same key. */
const LOCKED_TEXT = Object.fromEntries(Object.entries(LOCKED_KEY).map(([locked, key]) => [locked, t('ko', key)])) as Record<keyof typeof LOCKED_KEY, string>

// ORDER holds keys; the test reads the Korean text.
useLang('ko')
const ko = (key: string) => t('ko', key)
const words = (preset: Preset) => ({ label: ko(ORDER[preset].label), detail: ORDER[preset].detail.map(ko), example: ko(ORDER[preset].example) })

const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'wait', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false,
  ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const screen = (more?: Partial<State>) => view(state(more)).text
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<')
const menu = (more?: Partial<State>) => screen({ orderOpen: true, ...more }).match(/<div class="order-menu"[\s\S]*<!--\/order-menu-->/)?.[0] ?? null
const BANNED = /스크립트|훅|파일|옛 판|새 판|형식/
const HANJA = /[\u3400-\u9fff\uf900-\ufaff]/

test('collapsed shows name and one line; expanded adds details and an example to that item only', () => {
  const closed = menu()!
  for (const p of PRESETS) {
    assert.ok(plain(closed).includes(`|${words(p).label}|${aboutOf(p, 'current')}|`), p)
    assert.ok(!closed.includes(`id="order-detail-${p}"`), p)
  }
  const open = menu({ orderMore: ['short'] })!
  assert.ok(open.includes('id="order-detail-short"'))
  assert.equal((open.match(/id="order-detail-/g) ?? []).length, 1)
  assert.ok(plain(open).includes(words('short').example), plain(open))
  assert.match(open, /data-k="order-more:short"[^>]*aria-expanded="true"/)
  assert.match(open, /data-k="order-more:fifo"[^>]*aria-expanded="false"/)
  const two = menu({ orderMore: ['short', 'focus'] })!
  assert.equal((two.match(/id="order-detail-/g) ?? []).length, 2)
})

test('all six have a description and an example in plain words', () => {
  for (const p of PRESETS) {
    const { detail, example } = words(p)
    const text = [...detail, example].join(' ')
    assert.ok(detail.length > 0 && example.length > 20, p)
    assert.ok(!BANNED.test(text), `${p}: ${text.match(BANNED)?.[0]}`)
    assert.ok(!HANJA.test(text), `${p}: Hanja`)
  }
})

test('choose and expand are separate buttons, and expanding is not choosing', () => {
  const out = menu({ orderMore: ['fifo'] })!
  // no button inside a button
  for (const part of out.split('<button').slice(1)) assert.ok(part.includes('</button>'), part)
  assert.equal((out.match(/data-act="order-pick"/g) ?? []).length, PRESETS.length)
  assert.equal((out.match(/data-act="order-more"/g) ?? []).length, PRESETS.length)
  assert.match(out, /data-k="order-pick:current"[^>]*aria-current="true"/)
  assert.equal((out.match(/aria-current="true"/g) ?? []).length, 1)
  // not a group that saves just by arrowing (radiogroup, tablist)
  assert.ok(!/radiogroup|tablist|role="radio"/.test(out))
  assert.ok(!/ title=/.test(out), out)
})

test('closed means no list, and the button names the choice and whether it is open', () => {
  const closed = screen({ snapshot: ordered })
  assert.ok(!closed.includes('class="order-menu"'))
  assert.ok(!closed.includes('data-act="order-pick"'))
  assert.match(closed, /<button[^>]*data-k="preset"[^>]*data-act="order-menu"[^>]*aria-expanded="false"/)
  assert.ok(plain(closed).includes('|짧은 일 먼저|'))
  assert.match(screen({ orderOpen: true }), /data-k="preset"[^>]*aria-expanded="true"/)
})

test('a locked order blocks the button and hides even an open list', () => {
  for (const locked of ['missing', 'old-scripts', 'newer', 'unread'] as const) {
    const snapshot = { ...busy, schedule: schedule({}, { locked }) }
    assert.match(screen({ snapshot, orderOpen: true }), /<button[^>]*data-act="order-menu"[^>]*disabled/, locked)
    assert.equal(menu({ snapshot }), null, locked)
  }
})

test('the locked reason says the same as the worker (LOCKED_TEXT), and says "above" when the tool box is above', () => {
  for (const [locked, text] of Object.entries(LOCKED_TEXT)) {
    const snapshot = { ...busy, schedule: schedule({}, { locked: locked as keyof typeof LOCKED_TEXT }) }
    const shown = plain(screen({ snapshot }))
    assert.ok(shown.includes(text), `${locked}: ${shown}`)
  }
  assert.ok(LOCKED_TEXT.unread.includes('플러그인 저장소의 이슈로 알려 주세요'))
  const above = { ...busy, setup: { ...busy.setup, tools: 'missing' as const }, schedule: schedule({}, { locked: 'missing' }) }
  assert.ok(plain(screen({ snapshot: above })).includes(LOCKED_TEXT.missing.replace('아래', '위')))
})

test('an unknown order value does not break the screen', () => {
  const snapshot: Snapshot = { ...busy, schedule: schedule({ preset: '<b>모름</b>' as Preset }) }
  for (const orderOpen of [false, true]) {
    const out = screen({ snapshot, orderOpen, orderMore: ['<b>' as Preset] })
    assert.ok(plain(out).includes('|알 수 없는 순서|'), plain(out))
    assert.ok(!out.includes('<b>모름'))
    assert.ok(!/undefined|\[object/.test(out))
  }
  assert.ok(!menu({ snapshot })!.includes('aria-current="true"'))
})

test('settings belonging to the order (priority, favoured bot) still show', () => {
  assert.ok(screen({ snapshot: focus, orderOpen: true }).includes('data-k="focus"'))
})

test('changes on choosing: the same one saves nothing, and priority and favoured bot are set together', () => {
  const base = schedule().settings
  assert.equal(presetChange(base, 'current'), null)
  assert.equal(presetChange(base, 'nope' as Preset), null)
  assert.deepEqual(presetChange(base, 'fifo'), { patch: { preset: 'fifo' }, was: { preset: 'current' } })
  const priority = presetChange(base, 'priority', false, BOT_FOLDERS)!
  assert.deepEqual([priority.patch.preset, priority.patch.priority, priority.was.priority], ['priority', [...BOT_FOLDERS], []])
  // with no bot the priority is an empty list
  assert.deepEqual(presetChange(base, 'priority')!.patch.priority, [])
  const one = presetChange(base, 'focus', false, BOT_FOLDERS)!
  assert.deepEqual([one.patch.focus, one.was.focus], [priority.patch.priority![0], null])
})

// Queuing saves is done by save in main.ts and covered by screen tests; here only the changes are checked.
test('changes are decided from the settings after the previous save', () => {
  // In the current way press "shortest first", then "current" again before saving finishes
  // the change is decided from the settings at its turn (save in main.ts)
  let settings: Settings = schedule().settings
  const sent: Preset[] = []
  for (const pick of ['short', 'short', 'current'] as const) {
    const next = presetChange(settings, pick, false, BOT_FOLDERS)
    if (!next) continue
    assert.equal(next.was.preset, settings.preset)
    settings = { ...settings, ...next.patch }
    sent.push(settings.preset)
  }
  assert.deepEqual(sent, ['short', 'current'])
})

// ── opening, closing and keyboard ──────────

function harness(snapshot: Snapshot = busy) {
  const s: OrderState & { snapshot: Snapshot | null } = { ...noOrder, snapshot }
  const focused: string[] = []
  const chosen: Preset[] = []
  const shown: string[] = []
  const order = createOrderMenu({ state: s, render: () => {}, focus: (k) => void focused.push(k), reveal: (k) => void shown.push(k), choose: (p) => void chosen.push(p) })
  return { s, order, focused, chosen, shown }
}

test('pressing the button opens and focuses the choice; pressing again closes', () => {
  const { s, order, focused } = harness(ordered)
  order.toggle()
  assert.deepEqual([s.orderOpen, focused], [true, ['order-pick:short']])
  order.toggle()
  assert.deepEqual([s.orderOpen, focused.at(-1)], [false, 'preset'])
})

test('expanding changes only expansion, not the choice, and collapsing leaves the list open', () => {
  const { s, order, chosen, shown } = harness()
  order.toggle()
  order.more('fifo')
  order.more('focus')
  assert.deepEqual([s.orderMore, s.orderOpen, chosen], [['fifo', 'focus'], true, []])
  assert.deepEqual(shown, ['order-item:fifo', 'order-item:focus'])
  order.more('fifo')
  assert.deepEqual([s.orderMore, shown.length], [['focus'], 2])
})

test('choosing closes and focuses the button, remembering what was expanded', () => {
  const { s, order, focused, chosen } = harness()
  order.toggle()
  order.more('short')
  order.pick('rotate')
  assert.deepEqual([s.orderOpen, chosen, focused.at(-1), s.orderMore], [false, ['rotate'], 'preset', ['short']])
})

test('unknown values and presses on a closed list are ignored', () => {
  const { s, order, chosen } = harness()
  order.pick('fifo')
  order.toggle()
  order.pick('nope')
  order.more('nope')
  order.more('__proto__')
  assert.deepEqual([chosen, s.orderMore, s.orderOpen], [[], [], true])
})

test('not opened while locked or unread, and closed if a new read says locked', () => {
  const locked = { ...busy, schedule: schedule({}, { locked: 'unread' }) }
  const a = harness(locked)
  a.order.toggle()
  a.order.key('preset', 'ArrowDown')
  assert.equal(a.s.orderOpen, false)
  const none = harness()
  none.s.snapshot = null
  none.order.toggle()
  assert.equal(none.s.orderOpen, false)
  const b = harness()
  b.order.toggle()
  b.order.accept(busy)
  assert.equal(b.s.orderOpen, true)
  b.order.accept(locked)
  assert.equal(b.s.orderOpen, false)
  b.s.snapshot = locked
  b.order.pick('fifo')
  assert.deepEqual(b.chosen, [])
})

test('close: true only when open, and returns focus to the button when asked', () => {
  const { order, focused } = harness()
  assert.equal(order.close(true), false)
  order.toggle()
  focused.length = 0
  assert.equal(order.close(false), true)
  assert.deepEqual(focused, [])
  order.toggle()
  assert.equal(order.close(true), true)
  assert.equal(focused.at(-1), 'preset')
})

test('keyboard: arrows open and move, right expands and left collapses; moving alone does not choose', () => {
  const { s, order, focused, chosen } = harness()
  assert.equal(order.key('preset', 'ArrowDown'), true)
  assert.deepEqual([s.orderOpen, focused.at(-1)], [true, 'order-pick:current'])
  order.key('order-pick:current', 'ArrowDown')
  assert.equal(focused.at(-1), 'order-pick:fifo')
  order.key('order-pick:fifo', 'ArrowUp')
  assert.equal(focused.at(-1), 'order-pick:current')
  // stays at the ends
  order.key('order-pick:current', 'ArrowUp')
  assert.equal(focused.at(-1), 'order-pick:current')
  order.key('order-pick:current', 'End')
  assert.equal(focused.at(-1), 'order-pick:focus')
  order.key('order-pick:focus', 'ArrowDown')
  assert.equal(focused.at(-1), 'order-pick:focus')
  order.key('order-pick:focus', 'Home')
  assert.equal(focused.at(-1), 'order-pick:current')
  // on the expand-button column, move among expand buttons
  order.key('order-more:current', 'ArrowDown')
  assert.equal(focused.at(-1), 'order-more:fifo')
  order.key('order-pick:fifo', 'ArrowRight')
  assert.deepEqual(s.orderMore, ['fifo'])
  order.key('order-pick:fifo', 'ArrowRight')
  assert.deepEqual(s.orderMore, ['fifo'])
  order.key('order-more:fifo', 'ArrowLeft')
  order.key('order-more:fifo', 'ArrowLeft')
  assert.deepEqual([s.orderMore, chosen], [[], []])
  // Enter, Space and Tab are left to the button's default
  for (const key of ['Enter', ' ', 'Tab', 'a']) assert.equal(order.key('order-pick:fifo', key), false, key)
  assert.equal(order.key('slots:edit', 'ArrowDown'), false)
})

// ── do the examples follow the real rules ──────

const at = (clock: string) => {
  const [h, m] = clock.split(':').map(Number)
  return h * 3600 + m * 60
}
const ticket = (project: string, since: string, est: number | null = null): Ticket => ({ pid: at(since), kind: 'build', project, since: at(since), est, reason: 'WAIT_TURN' })
const first = (settings: Partial<Settings>, tickets: Ticket[], now: string, lastOk = new Map<string, number>()) =>
  orderTickets(tickets, { preset: 'fifo', priority: [], focus: null, ...settings }, { Alpha: 'alpha', 'demo-board': 'epsilon', A: 'a', B: 'b' }, lastOk, at(now))[0].project
const says = (preset: Preset, ...parts: string[]) => {
  for (const part of parts) assert.ok(words(preset).example.includes(part), `${preset}: '${part}' missing: ${words(preset).example}`)
}

test('example of first-come order', () => {
  says('fifo', '10:00', '10:05', 'A가 먼저')
  assert.equal(first({ preset: 'fifo' }, [ticket('B', '10:05', 2), ticket('A', '10:00', 30)], '10:10'), 'A')
})

test('example of shortest first: over 30 minutes goes to the front', () => {
  says('short', '20분', '5분', '10:00', '10:05', 'B가 먼저', '10:30', 'A가 먼저')
  const line = [ticket('A', '10:00', 20), ticket('B', '10:05', 5)]
  assert.equal(first({ preset: 'short' }, line, '10:10'), 'B')
  assert.equal(first({ preset: 'short' }, line, '10:30'), 'A')
  // without an expected time it counts as 30 minutes
  assert.ok(words('short').detail.join(' ').includes('30분짜리로'))
  assert.equal(first({ preset: 'short' }, [ticket('A', '10:00'), ticket('B', '10:05', 29)], '10:10'), 'B')
  assert.equal(first({ preset: 'short' }, [ticket('A', '10:00'), ticket('B', '10:05', 31)], '10:10'), 'A')
})

test('example of rotating projects: one that never got a slot goes first', () => {
  says('rotate', '5분 전', '1시간 전', 'B가 먼저')
  const lastOk = new Map([['A', at('09:55')], ['B', at('09:00')]])
  assert.equal(first({ preset: 'rotate' }, [ticket('A', '10:00'), ticket('B', '10:01')], '10:02', lastOk), 'B')
  assert.equal(first({ preset: 'rotate' }, [ticket('A', '10:00'), ticket('B', '10:01'), ticket('C', '10:02')], '10:03', lastOk), 'C')
  // a '-auto' folder is the same project
  assert.equal(first({ preset: 'rotate' }, [ticket('A-auto', '10:00'), ticket('B', '10:01')], '10:02', lastOk), 'B')
})

test('example of my priority', () => {
  says('priority', 'Alpha', 'Epsilon', '10:00', '10:05', '10:30')
  const line = [ticket('demo-board', '10:00'), ticket('Alpha', '10:05')]
  const settings = { preset: 'priority' as const, priority: ['alpha', 'epsilon'] }
  assert.equal(first(settings, line, '10:10'), 'Alpha')
  assert.equal(first(settings, line, '10:30'), 'demo-board')
  // places not on the list go last
  assert.equal(first(settings, [ticket('몰라', '09:59'), ...line], '10:10'), 'Alpha')
})

test('example of favouring one bot', () => {
  says('focus', 'Alpha', 'Epsilon', '10:00', '10:05', '10:30')
  const line = [ticket('demo-board', '10:00'), ticket('Alpha', '10:05')]
  assert.equal(first({ preset: 'focus', focus: 'alpha' }, line, '10:10'), 'Alpha')
  assert.equal(first({ preset: 'focus', focus: 'alpha' }, line, '10:30'), 'demo-board')
})

test('description of the current way: no ticket order, and long waits are not pulled forward', () => {
  const text = [...words('current').detail, words('current').example].join(' ')
  for (const want of ['5분마다', '당겨 주지 않', '메모리', 'B가']) assert.ok(text.includes(want), `'${want}' missing: ${text}`)
})
