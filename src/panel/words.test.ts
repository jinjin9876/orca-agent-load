// Screen text agrees with what actually happens.
import { assert, test } from 'orca/testing'
import { t } from '../i18n'
import { AT, busy, lowered, ordered, schedule, waiter, waits } from '../fixtures/screens'
import type { Preset, Snapshot } from '../protocol'
import { orderTickets, parseSettings, PRESETS, type Ticket } from '../schedule'
import { noControls } from './controls'
import { HELP, noHelp } from './help'
import { noHeavy } from './heavy'
import { ICON } from './parts'
import { noLang } from './lang'
import { noOrder, presetChange } from './plan'
import { noSetup } from './setup'
import { view, type State } from './view'

const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'wait', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false,
  ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const screen = (more?: Partial<State>) => view(state(more)).text
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<')
const BANNED = /스크립트|훅|파일|옛 판|새 판|형식/
// HELP holds keys; the test reads the Korean text.
const helpText = (key: keyof typeof HELP) => HELP[key].parts.flatMap((p) => [p.head ?? '', p.text ?? '', ...(p.list ?? [])]).map((k) => t('ko', k)).join(' ')

/** the line of one item in the order list */
const itemAbout = (more: Partial<State>, preset: Preset) =>
  plain(screen({ orderOpen: true, ...more }).match(new RegExp(`data-k="order-pick:${preset}"[\\s\\S]*?</button>`))![0])
/** the line below the order button */
const underAbout = (more: Partial<State>) => plain(screen(more).match(/<p id="order-about"[^>]*>[\s\S]*?<\/p>/)![0])

const MINE = '지금 이 맥의 설정이에요'

test("\"this is this Mac's current setting\" shows only while the current way is in use", () => {
  assert.ok(itemAbout({}, 'current').includes(MINE))
  assert.ok(underAbout({}).includes(MINE))
  for (const preset of PRESETS.filter((p) => p !== 'current')) {
    const snapshot = { ...busy, schedule: schedule({ preset }) }
    assert.ok(!screen({ snapshot, orderOpen: true }).includes(MINE), preset)
    assert.ok(itemAbout({ snapshot }, 'current').includes('먼저 확인한 쪽이 시작해요.'), preset)
  }
  // an unknown order value is not claimed to be the current setting either
  assert.ok(!screen({ snapshot: { ...busy, schedule: schedule({ preset: 'nope' as Preset }) }, orderOpen: true }).includes(MINE))
})

const at = (minutes: number) => minutes * 60
const ticket = (project: string, since: number): Ticket => ({ pid: since + 1, kind: 'build', project, since, est: null, reason: 'WAIT_TURN' })

test('the lines for priority, focus and rotate say that waiting over 30 minutes goes first', () => {
  for (const preset of ['short', 'rotate', 'priority', 'focus'] as const) {
    const about = itemAbout({ snapshot: { ...busy, schedule: schedule({ preset }) } }, preset)
    assert.ok(about.includes('30분 넘게 기다리면 맨 앞'), `${preset}: ${about}`)
  }
  assert.ok(!itemAbout({}, 'focus').includes('늘 먼저'))
  // first-come order has no exception since the longest wait is first anyway
  assert.ok(!itemAbout({}, 'fifo').includes('30분'))
})

test('29 minutes follows the chosen order, 30 goes to the front', () => {
  const projects = { Alpha: 'alpha', 'demo-board': 'epsilon' }
  const lastOk = new Map([['Alpha', 0], ['demo-board', 100]])
  const line = [ticket('demo-board', 0), ticket('Alpha', at(5))]
  for (const preset of ['priority', 'focus', 'rotate'] as const) {
    const settings = { preset, priority: ['alpha', 'epsilon'], focus: 'alpha' }
    const first = (now: number) => orderTickets(line, settings, projects, lastOk, now)[0].project
    assert.deepEqual([first(at(29)), first(at(30) - 1), first(at(30))], ['Alpha', 'Alpha', 'demo-board'], preset)
  }
})

test("with broken settings even the same \"current\" is a change; with fine ones it is not", () => {
  const broken = parseSettings('{깨짐', { emulator: 2, build: 3 }, 'ko')
  assert.ok(broken.problem)
  assert.deepEqual(presetChange(broken.settings, 'current', true), { patch: { preset: 'current' }, was: { preset: 'current' } })
  assert.equal(presetChange(broken.settings, 'current', false), null)
  assert.equal(presetChange(broken.settings, 'current'), null)
  // an unknown value is not sent even when broken
  assert.equal(presetChange(broken.settings, 'nope' as Preset, true), null)
  const note = underAbout({ snapshot: { ...busy, schedule: schedule({}, { problem: '글이 깨짐' }) } })
  assert.ok(note.includes('여기서 다시 고르면 고쳐져요'), note)
})

const RAISE = '맥이 한가하고 자리가 모자랐던 일이 있으면'

test("automatic adjustment is not called temporary, and the text says when it goes back up", () => {
  const was = { emulator: 2, build: 3, quick: 1, auto: true }
  const editor = plain(screen({ draft: { now: was, was } }))
  assert.ok(!editor.includes('잠깐') && editor.includes(RAISE), editor)
  const card = screen({ snapshot: lowered }).match(/data-k="slot:emulator"[\s\S]*?data-k="slot:build"/)![0]
  const tip = card.match(/title="(맥이[^"]*)"/)![1]
  assert.ok(!tip.includes('잠깐') && tip.includes(RAISE), tip)
  // a lowered number can remain after the Mac relaxes, so it does not claim to be tight now
  assert.ok(plain(card).includes('정한 수 3, 지금 2|빡빡해서 낮춤'), plain(card))
  assert.ok(helpText('seats').includes('하나씩'), helpText('seats'))
})

test("the waiting reason uses the name \"quick lane\"", () => {
  const snapshot: Snapshot = { ...busy, waiting: [waiter('epsilon', 'worker', 'WAIT_QUICK', 3)] }
  const out = plain(screen({ snapshot }))
  assert.ok(out.includes('빠른 줄이 꽉 참'), out)
  assert.ok(!out.includes('짧은 작업'), out)
})

test('the icons of the two notes under the slot cards differ from the help button', () => {
  const seats = screen({ snapshot: ordered }).match(/data-k="seats"[\s\S]*?data-k="heavy"/)![0]
  const notes = [...seats.matchAll(/<p class="note[^"]*">([\s\S]*?)<\/p>/g)].map((m) => m[1])
  assert.equal(notes.length, 2)
  for (const note of notes) {
    assert.ok(note.includes('<svg'), note)
    assert.ok(!note.includes(ICON.info), note)
    assert.ok(!/<button/.test(note), note)
  }
})

test('changed screen text has no developer wording and no Hanja', () => {
  const was = { emulator: 2, build: 3, quick: 1, auto: true }
  const shown = [
    ...PRESETS.map((p) => screen({ orderOpen: true, snapshot: { ...busy, schedule: schedule({ preset: p }) } })),
    screen({ draft: { now: was, was } }),
    screen({ snapshot: lowered }),
    screen({ snapshot: { ...busy, waiting: [waiter('epsilon', 'worker', 'WAIT_QUICK', 3)] } })
  ]
  for (const html of shown) {
    // tooltip text (title, aria-label) is checked too
    const text = [plain(html), ...[...html.matchAll(/(?:title|aria-label)="([^"]*)"/g)].map((m) => m[1])].join(' ')
    assert.ok(!BANNED.test(text), text.match(BANNED)?.[0])
    assert.ok(!/[\u3400-\u9fff\uf900-\ufaff]/.test(text), 'Hanja')
  }
})

test('help text: the auto-queue conditions and the count of long-waiting bots match behaviour', () => {
  assert.match(helpText('setup'), /'auto'나 '허락 건너뛰기' 방식[^.]*자리 확인/)
  assert.ok(!helpText('long').includes('분 아래는 버리고'))
  assert.ok(helpText('long').includes('1분이 안 되는'))
  for (const key of ['seats', 'setup', 'long'] as const) assert.ok(!BANNED.test(helpText(key)), helpText(key).match(BANNED)?.[0])
})
