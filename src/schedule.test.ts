import { readFile } from 'node:fs/promises'
import { assert, test } from 'orca/testing'
import type { Settings } from './protocol'
import {
  defaultSlots, effectiveMax, formatSettings, fullPriority, orderTickets, parseHolds, parseSettings, parseTicket, pendingHolds, readsSettings,
  settingProblem, waitingRows, type Ticket
} from './schedule'
import { BOT_FOLDERS } from './fixtures/screens'
import { isReason, lastOk, parseLog } from './waits'

const LIMITS = { emulator: 2, build: 3 }
/** "project → bot" discovered from what Orca knows (the base table) */
const FOUND = { 'demo-board': 'epsilon', 'demo-ios': 'alpha' }
const FILE = { version: 1, emulator: 3, build: 4, quick: 2, auto: false, preset: 'short', priority: ['epsilon'], focus: null, note: '손으로 쓴 글', projects: { Mine: 'theta' } }
const parse = (more: object = {}) => parseSettings(JSON.stringify({ ...FILE, ...more }), LIMITS, 'ko')
const settings = (more: Partial<Settings> = {}): Settings => ({ emulator: 2, build: 3, quick: 1, auto: true, preset: 'fifo', priority: [], focus: null, ...more })

test('settings file: used if valid, and the current values as a whole if anything is wrong', () => {
  const { settings: read, problem } = parse()
  assert.deepEqual([read, problem], [{ emulator: 3, build: 4, quick: 2, auto: false, preset: 'short', priority: ['epsilon'], focus: null }, null])
  const now = { emulator: 2, build: 3, quick: 1, auto: true, preset: 'current', priority: [], focus: null }
  assert.deepEqual(parseSettings(null, LIMITS, 'ko'), { settings: now as unknown as Settings, raw: null, rest: {}, problem: null, newer: false })
  const wrong = [
    { emulator: 0 }, { emulator: 5 }, { emulator: 2.5 }, { emulator: '2' }, { build: 6 }, { build: 0 }, { quick: -1 }, { quick: 4 }, { auto: 1 },
    { preset: 'fast' }, { priority: [null] }, { preset: undefined }, { build: undefined }, { priority: 'epsilon' }, { priority: [1] }, { focus: 3 }, { projects: [] }, { projects: { a: 1 } }, { version: 0 }, { version: undefined }
  ]
  for (const more of wrong) {
    const file = parse(more)
    // lists are kept, the rest are current values
    const { priority, focus, ...rest } = file.settings
    const { priority: p, focus: f, ...expected } = now
    assert.deepEqual(rest as object, expected as object, JSON.stringify(more))
    assert.ok(priority.length <= 1 && focus === null && p.length === 0 && f === null)
    assert.ok(file.problem && !file.newer, JSON.stringify(more))
  }
  // the scripts do not treat 3.0 as an integer
  assert.ok(parseSettings(JSON.stringify(FILE).replace('"build":4', '"build": 4.0'), LIMITS, 'ko').problem)
  for (const text of ['', '{', 'null', '[]', '3']) assert.ok(parseSettings(text, LIMITS, 'ko').problem)
  assert.equal(parse({ version: 2 }).newer, true)
  // optional fields
  assert.deepEqual([parse({ priority: undefined, focus: undefined, projects: undefined }).settings.priority, parse({ focus: undefined }).problem], [[], null])
})

test('set numbers when never set: do not freeze a lowered number, keep a raised one, clamp to range', () => {
  const planned = (emulator: number, build: number) => {
    const { settings: s } = parseSettings(null, { emulator, build }, 'ko')
    return [s.emulator, s.build]
  }
  assert.deepEqual([planned(1, 1), planned(3, 5), planned(9, 6), planned(2, 3)], [[2, 3], [3, 5], [4, 5], [2, 3]])
})

test('text to save: unknown fields and hand-added projects stay, only changed fields change', () => {
  const next = JSON.parse(formatSettings(parse(), { emulator: 1 }, FOUND, { Extra: 'epsilon' }))
  assert.deepEqual(next, { ...FILE, emulator: 1, projects: { ...FOUND, Mine: 'theta', Extra: 'epsilon' } })
  // a hand-changed line stays even for a discovered project
  const projects = (file: object, stored: Record<string, string>) => JSON.parse(formatSettings(parse({ projects: file }), { emulator: 1 }, FOUND, stored)).projects
  assert.equal(projects({ 'demo-board': 'eta' }, {})['demo-board'], 'eta')
  // a line written exactly as discovered is not a hand edit, so plugin storage wins
  assert.equal(projects({ 'demo-board': 'epsilon' }, { 'demo-board': 'theta' })['demo-board'], 'theta')
  // lines of projects no longer discovered stay if the file has them: unknown fields are not touched
  assert.deepEqual(projects({ 'demo-notes': 'zeta', 'demo-ios': 'alpha' }, {}), { ...FOUND, 'demo-notes': 'zeta' })
  // an empty discovered table (Orca unreadable) does not remove the file's lines
  assert.deepEqual(JSON.parse(formatSettings(parse({ projects: { A: 'theta' } }), {}, {}, {})).projects, { A: 'theta' })
  // a file with one wrong field keeps unknown fields, priority and the project table
  const saved = JSON.parse(formatSettings(parse({ build: 6, focus: 'epsilon' }), { preset: 'fifo' }, FOUND, {}))
  assert.deepEqual([saved.note, saved.projects.Mine, saved.priority, saved.focus, saved.build, saved.preset], ['손으로 쓴 글', 'theta', ['epsilon'], 'epsilon', 3, 'fifo'])
  const first = parseSettings(null, LIMITS, 'ko')
  assert.equal(parseSettings(formatSettings(first, { preset: 'fifo' }, FOUND, {}), LIMITS, 'ko').problem, null)
})

test('input check: unknown fields, repeated bots and odd names are refused', () => {
  for (const [key, value] of [['version', 1], ['projects', {}], ['__proto__', 1], ['priority', ['a', 'a']], ['priority', ['../x']], ['focus', ''], ['quick', NaN], ['emulator', null]] as const) {
    assert.ok(settingProblem(key, value, 'ko'), `${key}`)
  }
  for (const [key, value] of [['quick', 0], ['quick', 3], ['emulator', 4], ['build', 5], ['focus', null], ['priority', []]] as const) assert.equal(settingProblem(key, value, 'ko'), null)
})

test('lowered numbers are used only while the set number then equals now', () => {
  const effective = (more: Partial<Settings>, env: string) => effectiveMax({ settings: settings(more), raw: {} }, env)
  const env = 'MAX_EMU=1\nMAX_BUILD=2\nSET_EMU=2\nSET_BUILD=3\n'
  assert.deepEqual(effective({}, env), { emulator: 1, build: 2 })
  assert.deepEqual(effective({ emulator: 3 }, env), { emulator: 3, build: 2 })
  assert.deepEqual(effective({ auto: false }, env), { emulator: 2, build: 3 })
  assert.deepEqual(effective({}, 'MAX_EMU=1\nMAX_BUILD=2\n'), { emulator: 2, build: 3 })
  assert.deepEqual(effective({}, 'MAX_EMU=4\nSET_EMU=2\n'), { emulator: 2, build: 3 })
  // without a settings file, limits.env as is
  assert.deepEqual(effectiveMax({ settings: settings(), raw: null }, env), { emulator: 1, build: 2 })
})

const NOW = 1_796_190_000
const ticket = (pid: number, project: string, waited: number, est: number | null = null, kind = 'build'): Ticket => ({ pid, kind, project, since: NOW - waited, est, reason: 'WAIT_TURN' })
const PROJECTS = { A: 'alpha', B: 'epsilon', C: 'eta' }

test('order: per preset, over 30 minutes, and ties', () => {
  const list = [ticket(5, 'A', 60, 20), ticket(4, 'B', 300, null), ticket(3, 'C-auto', 120, 5), ticket(2, 'bot:theta', 120, 5)]
  const order = (more: Partial<Settings>, ok = new Map<string, number>()) => orderTickets(list, settings(more), PROJECTS, ok, NOW).map((t) => t.pid)
  assert.deepEqual(order({ preset: 'fifo' }), [4, 2, 3, 5])
  assert.deepEqual(order({ preset: 'short' }), [2, 3, 5, 4])
  assert.deepEqual(order({ preset: 'rotate' }, new Map([['A', NOW - 900], ['B', NOW - 100], ['C', NOW - 500]])), [2, 5, 3, 4])
  assert.deepEqual(order({ preset: 'priority', priority: ['eta', 'alpha'] }), [3, 5, 4, 2])
  assert.deepEqual(order({ preset: 'focus', focus: 'alpha' }), [5, 4, 2, 3])
  assert.deepEqual(order({ preset: 'focus', focus: null }), [4, 2, 3, 5])
  // exactly 30 minutes moves to the front
  for (const preset of ['fifo', 'short', 'rotate', 'priority', 'focus'] as const) {
    const long = [...list, ticket(9, 'B', 1800, 99), ticket(8, 'C', 1799, 98), ticket(7, 'B', 2000, 99)]
    assert.deepEqual(orderTickets(long, settings({ preset, focus: 'alpha', priority: ['alpha'] }), PROJECTS, new Map(), NOW).slice(0, 2).map((t) => t.pid), [7, 9], preset)
  }
})

test('the order function answers like the scheduler', async () => {
  // Uses the check scripts' cases as they are; the test fails without the file.
  let checked = 0
  for (const c of JSON.parse(await readFile(new URL('../scheduler/order_cases.json', import.meta.url), 'utf8'))) {
    for (const [kind, expected] of Object.entries(c.expected)) {
      const line = c.tickets.map((t: object) => parseTicket(JSON.stringify(t))).filter((t: Ticket) => t.kind === kind)
      const order = orderTickets(line, c.settings, c.settings.projects, new Map(Object.entries(c.lastOk[kind] ?? {})), c.now)
      assert.deepEqual(order.map((t) => t.pid), expected, `${c.name} (${kind})`)
      checked++
    }
  }
  assert.ok(checked > 7)
})

test('tickets and reservations: odd ones are dropped, and each newly seen process releases one', () => {
  const good = { version: 1, pid: 12, kind: 'build', project: 'A', since: NOW, est: null, reason: 'WAIT_COUNT' }
  assert.equal(parseTicket(JSON.stringify(good))?.pid, 12)
  for (const bad of ['', 'null', '[]', JSON.stringify({ ...good, pid: 'x' }), JSON.stringify({ ...good, since: null }), JSON.stringify({ ...good, kind: 1 })]) assert.equal(parseTicket(bad), null)
  const hold = (t: number, project: string, seen: string[], kind = 'build') => ({ t: NOW - t, kind, project, seen })
  const holds = parseHolds(JSON.stringify([hold(10, 'A', ['1']), hold(5, 'B', ['1']), hold(5, 'C', [], 'emulator'), hold(90, 'D', ['1', '2', '3']), hold(91, 'E', []), { t: 'x' }]))
  const left = (...using: [string, string | null][]) => pendingHolds(holds, 'build', using.map(([id, project]) => ({ id, project })), (pid) => pid === 7, NOW).map((h) => h.project)
  // The same project releases first, and one with no project releases the oldest reservation. Another project's is not released.
  assert.deepEqual([left(['1', 'A']), left(['1', 'A'], ['2', 'B']), left(['1', 'A'], ['2', null]), left(['2', 'C']), left(['2', 'A'], ['3', 'B'])], [['D', 'A', 'B'], ['D', 'A'], ['D', 'B'], ['D', 'A', 'B'], ['D']])
  // a reservation held by quick.py is released as soon as that pid ends
  const owned = parseHolds(JSON.stringify([{ ...hold(1, 'A', []), owner: 7 }, { ...hold(1, 'B', []), owner: 8 }, { ...hold(1, 'C', []), owner: 'x' }]))
  assert.deepEqual(pendingHolds(owned, 'build', [], (pid) => pid === 7, NOW).map((h) => h.project), ['A'])
  assert.deepEqual([parseHolds(null), parseHolds('{'), parseHolds('{}')], [[], [], []])
})

test('waiting list: numbers start at 1 per kind, those without tickets come last unnumbered', () => {
  const asked = [
    { project: 'A', kind: 'build', reason: 'WAIT_LOAD' as const, since: NOW - 60 },
    { project: 'D', kind: 'build', reason: 'WAIT_TURN' as const, since: NOW - 10 }
  ]
  const tickets = [ticket(1, 'A', 60, 3), ticket(2, 'B', 1900), ticket(3, 'C', 50, null, 'emulator')]
  const rows = (preset: Settings['preset']) => waitingRows(asked, tickets, settings({ preset }), PROJECTS, () => new Map(), isReason, NOW)
  assert.deepEqual(rows('short').map((r) => [r.kind, r.turn, r.project, r.est, r.boosted]), [
    ['emulator', 1, 'C', null, false], ['build', 1, 'B', null, true], ['build', 2, 'A', 3, false], ['build', null, 'D', null, false]
  ])
  // one that used up its project share is skipped by the scripts, so the next is number 1
  const skipped = waitingRows([], [{ ...tickets[1], reason: 'WAIT_PROJ' }, tickets[0]], settings(), PROJECTS, () => new Map(), isReason, NOW)
  assert.deepEqual(skipped.map((r) => [r.project, r.turn, r.reason]), [['A', 1, 'WAIT_TURN'], ['B', null, 'WAIT_PROJ']])
  assert.equal(skipped[1].boosted || waitingRows([], [{ ...tickets[1], reason: 'WAIT_PROJ' }], settings({ preset: 'short' }), PROJECTS, () => new Map(), isReason, NOW)[0].boosted, false)
  assert.equal(rows('fifo').some((r) => r.boosted), false)
  assert.deepEqual(rows('current').map((r) => [r.project, r.turn, r.reason]), [['A', null, 'WAIT_LOAD'], ['D', null, 'WAIT_TURN']])
})

test('last obtained: -auto removed, and a normal slot of the quick-lane tool counts as build and screen test', () => {
  const log = parseLog(['10 build OK 1 0 0 0 A 1', '20 build OK 1 0 0 0 A-auto 1', '30 quick OK_NORMAL 1 0 0 0 B 1', '40 build WAIT_LOAD 1 0 0 0 A 1', '50 quick OK_QUICK 1 0 0 0 A 1'].join('\n'))
  assert.deepEqual([...lastOk(log, 'build')], [['A', 20], ['B', 30]])
  assert.deepEqual([...lastOk(log, 'test')], [['B', 30]])
  assert.deepEqual([...lastOk(log, 'emulator')], [])
})

test('the new-script marker and filling priorities', () => {
  assert.equal(readsSettings('#!/bin/bash\n# settings-version: 1\n'), true)
  for (const old of ['', 'echo "# settings-version: 1"', '# settings-version: 2\n', '# settings-version: 10\n']) assert.equal(readsSettings(old), false)
  assert.deepEqual(fullPriority(['epsilon', 'theta'], BOT_FOLDERS).slice(0, 3), ['epsilon', 'theta', 'alpha'])
  assert.equal(fullPriority(['epsilon', 'theta'], BOT_FOLDERS).length, 8)
  // with no bot only the chosen order remains
  assert.deepEqual(fullPriority(['epsilon'], []), ['epsilon'])
  // even with odd hand-written names the list can be saved
  assert.equal(settingProblem('priority', fullPriority(['Epsilon', '한글', 'epsilon'], BOT_FOLDERS), 'ko'), null)
})

test('default slots come from cores and memory, using the same cases as scheduler/autoscale.py', async () => {
  const cases = JSON.parse(await readFile(new URL('../scheduler/slot_cases.json', import.meta.url), 'utf8')) as { cores: number; mem_gb: number; expect: { emulator: number; build: number } }[]
  assert.ok(cases.length >= 30)
  for (const c of cases) assert.deepEqual(defaultSlots(c.cores, c.mem_gb), c.expect, `${c.cores} cores, ${c.mem_gb}GB of memory`)
  // an unread value (0, negative, NaN, infinite) takes the current default for that field (emulators 2, builds 3)
  for (const bad of [0, -4, NaN, Infinity]) {
    assert.deepEqual(defaultSlots(bad, bad), { emulator: 2, build: 3 }, String(bad))
    assert.deepEqual(defaultSlots(bad, 64), { emulator: 4, build: 3 }, String(bad))
    assert.deepEqual(defaultSlots(10, bad), { emulator: 2, build: 2 }, String(bad))
  }
})

test('default slots become the set numbers without a file: a file (limits.env, settings.json) wins', () => {
  const big = { emulator: 4, build: 5 }
  // with neither settings.json nor limits.env values, this Mac's default
  assert.deepEqual([parseSettings(null, big, 'ko', big).settings.emulator, parseSettings(null, big, 'ko', big).settings.build], [4, 5])
  // a limits.env below the default counts as the default (lowered automatically and must be able to rise again)
  const lowered = parseSettings(null, { emulator: 2, build: 3 }, 'ko', big).settings
  assert.deepEqual([lowered.emulator, lowered.build], [4, 5])
  // a limits.env above the default wins
  const own = parseSettings(null, { emulator: 3, build: 3 }, 'ko', { emulator: 1, build: 1 }).settings
  assert.deepEqual([own.emulator, own.build], [3, 3])
  // with settings.json the default is not looked at
  const file = parseSettings(JSON.stringify({ version: 1, emulator: 1, build: 1, quick: 1, auto: true, preset: 'current' }), { emulator: 2, build: 3 }, 'ko', big)
  assert.deepEqual([file.settings.emulator, file.settings.build], [1, 1])
})

test('names in settings are compared after the same cleaning as the log (spaces, tabs, NBSP as _; - and bot: changed)', () => {
  const list = [ticket(1, 'My_App', 100), ticket(2, 'a_b', 90), ticket(3, 'bot_p', 80), ticket(4, 'Plain', 70)]
  const projects = { 'My App': 'bot x', 'a\tb': 'y', 'bot:p': 'z' }
  const order = (focus: string) => orderTickets(list, settings({ preset: 'focus', focus }), projects, new Map(), NOW).map((t) => t.pid)
  assert.deepEqual(order('bot_x'), [1, 2, 3, 4])      // 'bot x' → bot_x: only the first ticket is that bot's, the rest keep the first order
  assert.deepEqual(order('y'), [2, 1, 3, 4])
  assert.deepEqual(order('z'), [3, 1, 2, 4])           // project 'bot:p' is logged as bot_p
  assert.deepEqual(orderTickets(list, settings({ preset: 'priority', priority: ['y_'] }), { ...projects, 'a\tb': 'y\xa0' }, new Map(), NOW).map((t) => t.pid), [2, 1, 3, 4]) // bot name 'y' + NBSP is logged as y_ too
})
