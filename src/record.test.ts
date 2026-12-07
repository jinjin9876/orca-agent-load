// The record that survives closing the panel, tested with a fake clock and storage (no real storage or commands).
import { assert, test } from 'orca/testing'
import { busy as busyScreen } from './fixtures/screens'
import {
  compactDay, NOTICE_RULE, noticesDue, prune, rangeOf, Recorder, sampleOf, type HistoryPoint, type Notice, type RecorderDeps, type Row, type Sample
} from './record'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const MB = 1024 ** 2
/** Test clock: local noon, within the same day in any time zone. */
const NOON = new Date(2026, 11, 6, 12, 0, 0).getTime()
const aligned = (t: number) => Math.floor(t / (10 * MIN)) * 10 * MIN
const midnight = (t: number) => new Date(new Date(t).getFullYear(), new Date(t).getMonth(), new Date(t).getDate()).getTime()
const keyOf = (t: number) => {
  const d = new Date(t)
  return `rec:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const row = (t: number, more: Partial<{ cpu: number; mem: number | null; gpu: number | null; disk: number | null; busy: 0 | 1; waits: number; owners: Row[7] }> = {}): Row => [
  t, more.cpu ?? 2, more.mem === undefined ? 1000 : more.mem, more.gpu === undefined ? 10 : more.gpu, more.disk === undefined ? 40 : more.disk, more.busy ?? 0, more.waits ?? 0, more.owners ?? {}
]
const sample = (at: number, more: Partial<Sample> = {}): Sample => ({
  at, cpu: 2, mem: 1000 * MB, gpu: 10, disk: { free: 100, total: 250, low: false }, busy: false, waits: 0, owners: {}, names: {}, ...more
})

// ── one value ───────────────────────────────────────────

test('takes only recorded values from a snapshot: total CPU, memory, GPU, disk, busy, waiting count, and using owners', () => {
  const s = sampleOf({ ...busyScreen, disk: { free: 25, total: 250, low: false } })!
  assert.equal(s.cpu, 12.4)
  assert.equal(s.gpu, 41)
  assert.equal(s.busy, true)
  assert.equal(s.waits, busyScreen.waiting.length)
  assert.deepEqual(s.disk, { free: 25, total: 250, low: false })
  assert.equal(s.at, busyScreen.at)
  // [CPU, memory] per owner; barely using owners are left out
  assert.ok(Object.keys(s.owners).length > 0 && Object.keys(s.owners).length <= busyScreen.groups.length)
  for (const [key, [cpu, mem]] of Object.entries(s.owners)) {
    const group = busyScreen.groups.find((g) => g.id === key)!
    assert.deepEqual([cpu, mem], [group.cpu, group.memory], key)
    assert.equal(s.names[key], group.name)
  }
  // no command line or task title goes anywhere
  assert.ok(!JSON.stringify(s).includes('claude'))
})

test('an unread snapshot is not recorded; if only memory, GPU or disk is unread just that field is empty', () => {
  assert.equal(sampleOf({ ...busyScreen, cpu: null }), null)
  const s = sampleOf({ ...busyScreen, memory: null, gpu: null, disk: null })!
  assert.deepEqual([s.mem, s.gpu, s.disk], [null, null, null])
})

// ── 10-minute averages ──────────────────────────────────

test('shortens a day to 10-minute averages: values averaged, busy 1 if half or more, waiting the maximum', () => {
  const day = aligned(midnight(NOON) - DAY)
  const rows: Row[] = []
  for (let i = 0; i < 10; i++) rows.push(row(day + i * MIN, { cpu: i, mem: 1000 + i, busy: i < 5 ? 1 : 0, waits: i, owners: i < 5 ? { a: [4, 100] } : {} }))
  const [one, ...rest] = compactDay(rows)
  assert.equal(rest.length, 0)
  assert.equal(one[0], day)
  assert.equal(one[1], 4.5)
  assert.equal(one[2], 1005)
  assert.equal(one[5], 1)
  assert.equal(one[6], 9)
  // owners average over ten rows (0 for missing minutes): 4*5/10
  assert.deepEqual(one[7], { a: [2, 50] })
})

test('10-minute averages: unordered input, empty lists and applying twice give the same; null fields are left out of the average', () => {
  assert.deepEqual(compactDay([]), [])
  const day = aligned(midnight(NOON) - DAY)
  const rows = [row(day + 11 * MIN, { gpu: null }), row(day + 2 * MIN, { gpu: 20 }), row(day + 12 * MIN, { gpu: null })]
  const once = compactDay(rows)
  assert.deepEqual(once.map((r) => [r[0], r[3]]), [[day, 20], [day + 10 * MIN, null]])
  assert.deepEqual(compactDay(once), once)
})

// ── retention ────────────────────────────────────────────

test('7 days: exactly 7 days old stays, a minute older goes; an emptied day is a key to remove', () => {
  const now = NOON
  const days = { a: [row(now - 7 * DAY), row(now - 7 * DAY - MIN)], b: [row(now - 7 * DAY - MIN)], c: [row(now - MIN)] }
  const out = prune(days, now, 10_485_760)
  assert.deepEqual(out.a, [row(now - 7 * DAY)])
  assert.equal(out.b, null)
  assert.deepEqual(out.c, days.c)
})

test('10MB: just under stays; over, the oldest days shrink to hourly averages, and then the oldest days are removed', () => {
  const now = NOON
  const full = (daysAgo: number) => Array.from({ length: 144 }, (_, i) => row(midnight(now) - daysAgo * DAY + i * 10 * MIN, { owners: { a: [1, 2] } }))
  const days = { d1: full(1), d2: full(2), d3: full(3) }
  const size = JSON.stringify(days).length
  // just under: unchanged (the same array)
  const same = prune(days, now, size)
  assert.equal(same.d1, days.d1)
  assert.equal(same.d3, days.d3)
  // one byte over shrinks only the oldest day
  const one = prune(days, now, size - 1)
  assert.ok(one.d3 && one.d3.length < 144 && one.d3.length > 0)
  assert.equal(one.d1, days.d1)
  assert.equal(one.d2, days.d2)
  // with a tiny limit that shrinking cannot meet, the oldest days are removed; what remains fits
  const tight = prune(days, now, 2000)
  assert.equal(tight.d3, null)
  assert.ok(JSON.stringify(Object.fromEntries(Object.entries(tight).filter(([, v]) => v))).length <= 2000)
})

// ── line graph ───────────────────────────────────────────

/** A fake storage. writes is the order of keys set. */
function memory(initial: Record<string, unknown> = {}, more: { failSet?: () => boolean; failGet?: boolean; failKeys?: () => boolean; failKey?: () => string | null } = {}) {
  const data = new Map<string, unknown>(Object.entries(initial))
  const writes: string[] = []
  const deleted: string[] = []
  const storage: RecorderDeps['storage'] = {
    async get(key) {
      if (more.failGet || more.failKey?.() === key) throw new Error('unreadable')
      return data.has(key) ? data.get(key) : null
    },
    async set(key, value) {
      if (more.failSet?.()) throw new Error('unwritable')
      writes.push(key)
      data.set(key, JSON.parse(JSON.stringify(value)))
    },
    async delete(key) {
      deleted.push(key)
      data.delete(key)
    },
    async keys() {
      if (more.failKeys?.()) throw new Error('list unreadable')
      return [...data.keys()]
    }
  }
  return { data, writes, deleted, storage }
}
function recorder(store: ReturnType<typeof memory>, more: Partial<RecorderDeps> = {}) {
  const reads: boolean[] = []
  let now = NOON
  const deps: RecorderDeps = {
    storage: store.storage,
    now: () => now,
    read: async (heavy) => (reads.push(heavy), sample(now)),
    latest: () => null,
    ...more
  }
  const r = new Recorder(deps)
  return { r, reads, at: (t: number) => (now = t), deps }
}

test('series: 1 hour keeps 1-minute rows, 24 hours 5-minute and 7 days 30-minute averages; outside is left out, the boundary included', async () => {
  const store = memory()
  const { r, at } = recorder(store)
  for (let i = 0; i < 90; i++) {
    at(NOON - 89 * MIN + i * MIN)
    await r.tick(NOON - 89 * MIN + i * MIN)
  }
  const hour = (await r.series('1h', NOON)).filter((p): p is Exclude<HistoryPoint, null> => p !== null)
  assert.equal(hour.length, 61)
  assert.equal(hour[0][0], NOON - 60 * MIN)
  const day = (await r.series('24h', NOON)).filter((p) => p !== null)
  // 5-minute buckets: 90 minutes make 19 (including partial ones)
  assert.ok(day.length >= 18 && day.length <= 19, String(day.length))
  assert.ok((await r.series('7d', NOON)).filter((p) => p !== null).length <= 4)
})

test('series: after the Mac sleeps (a gap over 3 minutes) the line breaks; one missed row is bridged', async () => {
  const store = memory()
  const { r, at } = recorder(store)
  const times = [0, 1, 3, 4, 10, 11]
  for (const m of times) {
    at(NOON - 60 * MIN + m * MIN)
    await r.tick(NOON - 60 * MIN + m * MIN)
  }
  const out = await r.series('1h', NOON)
  // 3→4 is 1 minute, 1→3 is 2 (bridged), 4→10 is 6 (broken)
  assert.deepEqual(out.map((p) => (p === null ? null : (p[0] - (NOON - 60 * MIN)) / MIN)), [0, 1, 3, 4, null, 10, 11])
})

test('an unknown range counts as 1 hour', () => {
  for (const bad of ['', '1d', 7, null, undefined, {}, '__proto__']) assert.equal(rangeOf(bad), '1h')
  assert.deepEqual((['1h', '24h', '7d'] as const).map(rangeOf), ['1h', '24h', '7d'])
})

// ── recording ────────────────────────────────────────────

test('twice in the same minute is one row with the last value', async () => {
  const store = memory()
  const { r } = recorder(store)
  await r.tick(NOON + 5_000)
  await r.tick(NOON + 40_000)
  const out = (await r.series('1h', NOON + 40_000)).filter((p) => p !== null)
  assert.equal(out.length, 1)
})

test('a panel value within 60 seconds is used without reading again; at 61 seconds it reads', async () => {
  const store = memory()
  const fresh = sample(NOON - 30_000, { cpu: 7 })
  const a = recorder(store, { latest: () => fresh })
  await a.r.tick(NOON)
  assert.deepEqual(a.reads, [])
  assert.equal((await a.r.series('1h', NOON)).filter((p) => p !== null)[0]![1], 7)
  const b = recorder(memory(), { latest: (now) => (now - (NOON - 61_000) <= 60_000 ? sample(NOON - 61_000) : null) })
  await b.r.tick(NOON)
  assert.deepEqual(b.reads, [true])
})

test('heavy owner finding once per 10 minutes: 10 times in 100 ticks', async () => {
  const store = memory()
  const { r, reads, at } = recorder(store)
  for (let i = 0; i < 100; i++) {
    at(NOON + i * MIN)
    await r.tick(NOON + i * MIN)
  }
  assert.equal(reads.length, 100)
  assert.equal(reads.filter(Boolean).length, 10)
  // the first is heavy, then every 10 minutes
  assert.deepEqual(reads.map((h, i) => (h ? i : -1)).filter((i) => i >= 0), [0, 10, 20, 30, 40, 50, 60, 70, 80, 90])
})

test('while an open panel keeps giving values there is no separate heavy read', async () => {
  const store = memory()
  let now = NOON
  const { r, reads } = recorder(store, { latest: () => sample(now - 10_000) })
  for (let i = 0; i < 30; i++) {
    now = NOON + i * MIN
    await r.tick(now)
  }
  assert.deepEqual(reads, [])
})

test('an unread minute (null) makes no row, and a throwing read continues next time', async () => {
  const store = memory()
  let n = 0
  const { r } = recorder(store, { read: async () => { n++; if (n === 1) return null; if (n === 2) throw new Error('read failed'); return sample(NOON + 2 * MIN) } })
  await r.tick(NOON)
  await r.tick(NOON + MIN)
  await r.tick(NOON + 2 * MIN)
  assert.equal((await r.series('1h', NOON + 2 * MIN)).filter((p) => p !== null).length, 1)
})

// ── saving ───────────────────────────────────────────────

test('saves only every 10 minutes and on flush, only changed days; nothing after writing if unchanged', async () => {
  const store = memory()
  const { r, at } = recorder(store)
  for (let i = 0; i < 9; i++) {
    at(NOON + i * MIN)
    await r.tick(NOON + i * MIN)
  }
  assert.deepEqual(store.writes, [])
  at(NOON + 9 * MIN)
  await r.tick(NOON + 9 * MIN)
  // 10 minutes passed since the first tick, so it writes
  at(NOON + 10 * MIN)
  await r.tick(NOON + 10 * MIN)
  assert.deepEqual(store.writes, [keyOf(NOON)])
  // nothing changed, nothing written
  await r.flush()
  assert.deepEqual(store.writes, [keyOf(NOON)])
  assert.equal((store.data.get(keyOf(NOON)) as Row[]).length, 11)
  at(NOON + 11 * MIN)
  await r.tick(NOON + 11 * MIN)
  await r.flush()
  assert.deepEqual(store.writes, [keyOf(NOON), keyOf(NOON)])
})

test('stopping (flush) writes what was not yet written', async () => {
  const store = memory()
  const { r } = recorder(store)
  await r.tick(NOON)
  assert.deepEqual(store.writes, [])
  await r.flush()
  assert.deepEqual(store.writes, [keyOf(NOON)])
})

test('a failed save stays in memory and is written at the next flush', async () => {
  let fail = true
  const store = memory({}, { failSet: () => fail })
  const { r } = recorder(store)
  await r.tick(NOON)
  await r.flush()
  assert.deepEqual(store.writes, [])
  fail = false
  await r.flush()
  assert.deepEqual(store.writes, [keyOf(NOON)])
})

test('unreadable storage still records and draws lines from memory', async () => {
  const store = memory({}, { failGet: true })
  const { r } = recorder(store)
  await r.tick(NOON)
  assert.equal((await r.series('1h', NOON)).filter((p) => p !== null).length, 1)
})

test('a restarted worker continues the saved record: the same minute is not doubled, and the gap reaches the last write', async () => {
  const store = memory()
  const first = recorder(store)
  for (let i = 0; i < 3; i++) await first.r.tick(NOON + i * MIN)
  await first.r.flush()
  // a new worker after an update: same storage, records the last minute again
  const second = recorder(store)
  await second.r.tick(NOON + 2 * MIN + 10_000)
  await second.r.tick(NOON + 3 * MIN)
  const out = (await second.r.series('1h', NOON + 3 * MIN)).filter((p): p is Exclude<HistoryPoint, null> => p !== null)
  assert.deepEqual(out.map((p) => p[0]), [0, 1, 2, 3].map((i) => NOON + i * MIN))
})

test('a saved day that is not an array, wrong row shapes and future times leave out only that row (day)', async () => {
  const good = row(NOON - 5 * MIN)
  const store = memory({
    [keyOf(NOON)]: [good, 'x', [1, 2], row(NOON + 10 * DAY), [NOON - MIN, 'a', 1, 1, 1, 0, 0, {}], [NOON - 2 * MIN, 1, 1, 1, 1, 0, 0, { z: 'bad' }], null],
    [keyOf(NOON - DAY)]: { not: 'an array' },
    [keyOf(NOON - 2 * DAY)]: 7,
    'rec:오늘': [row(NOON)],
    other: [row(NOON)]
  })
  const { r } = recorder(store)
  const out = (await r.series('7d', NOON)).filter((p) => p !== null)
  assert.equal(out.length, 1)
  assert.equal(out[0]![0], Math.floor((NOON - 5 * MIN) / (30 * MIN)) * 30 * MIN)
})

test('after midnight it writes to the next day\'s key, and the past day is averaged an hour later', async () => {
  const store = memory()
  const { r, at } = recorder(store)
  const before = midnight(NOON) + DAY - 2 * MIN
  for (let i = 0; i < 5; i++) {
    at(before + i * MIN)
    await r.tick(before + i * MIN)
  }
  await r.flush()
  const second = store.data.get(keyOf(before + 3 * MIN)) as Row[]
  assert.equal(second.length, 3)
  // rows of the last hour stay 1-minute across midnight (the busy streak keeps counting)
  assert.equal((store.data.get(keyOf(before)) as Row[]).length, 2)
  // after an hour the past day's two rows are one 10-minute bucket
  at(before + 80 * MIN)
  await r.flush()
  const first = store.data.get(keyOf(before)) as Row[]
  assert.equal(first.length, 1)
  assert.notEqual(keyOf(before), keyOf(before + 3 * MIN))
})

test('days older than 7 are removed at flush', async () => {
  const old = NOON - 9 * DAY
  const store = memory({ [keyOf(old)]: [row(old)] })
  const { r } = recorder(store)
  await r.tick(NOON)
  await r.flush()
  assert.deepEqual(store.deleted, [keyOf(old)])
  assert.equal(store.data.has(keyOf(old)), false)
})

test('if time goes back (daylight saving, time zone change) rows do not overlap and stay ordered', async () => {
  const store = memory()
  const { r } = recorder(store)
  await r.tick(NOON)
  await r.tick(NOON + MIN)
  // the clock went back 30 minutes
  await r.tick(NOON - 30 * MIN)
  const times = (await r.series('24h', NOON + MIN)).filter((p): p is Exclude<HistoryPoint, null> => p !== null).map((p) => p[0])
  assert.deepEqual(times, [...times].sort((a, b) => a - b))
  assert.equal(new Set(times).size, times.length)
})

// ── notifications ───────────────────────────────────────

const GB = 1024 ** 3
const ALL = { busy: true, disk: true }
const NEVER = { busy: 0, disk: 0 }
const lowDisk = { free: 18 * GB, total: 250 * GB, low: true }
/** n rows, one per minute, ending at now; all busy */
const streak = (n: number, now = NOON, owners: Row[7] = { a: [3, 100] }): Row[] => Array.from({ length: n }, (_, i) => row(now - (n - 1 - i) * MIN, { busy: 1, owners }))
const due = (rows: Row[], more: Partial<{ last: { busy: number; disk: number }; now: number; enabled: { busy: boolean; disk: boolean }; disk: typeof lowDisk | null; prevDiskLow: boolean; names: Record<string, string> }> = {}) =>
  noticesDue(rows, more.last ?? NEVER, more.now ?? NOON, NOTICE_RULE, more.enabled ?? ALL, { disk: more.disk ?? null, prevDiskLow: more.prevDiskLow ?? false, names: more.names ?? { a: 'Alpha', b: 'Beta', c: 'Gamma' } })

test('notification rules: 30 minutes, 6 hours', () => {
  assert.deepEqual(NOTICE_RULE, { busyMinutes: 30, coolMs: 21_600_000 })
})

test('busy for long: not at 29 minutes, yes at 30, naming the two largest owners', () => {
  assert.deepEqual(due(streak(29)), [])
  const rows = streak(30).map((r, i) => (i % 2 ? row(r[0], { busy: 1, owners: { a: [1, 1], b: [5, 1], c: [2, 1] } }) : row(r[0], { busy: 1, owners: { a: [1, 1], b: [4, 1], c: [3, 1] } })))
  const [notice] = due(rows)
  assert.equal(notice.kind, 'busy')
  assert.equal(notice.vars.min, 30)
  assert.equal(notice.vars.top, 'Beta, Gamma')
  assert.ok(notice.titleKey.startsWith('extras.') && notice.bodyKey.startsWith('extras.'))
})

test('busy for long: idle or a gap restarts the count; an old or idle last row does not count', () => {
  const calm = streak(40)
  calm[20] = row(calm[20][0], { busy: 0 })
  assert.deepEqual(due(calm), [])
  // one missed minute (2-minute gap) is bridged; 4 missed break it
  const skip = streak(31)
  assert.equal(due([...skip.slice(0, 10), ...skip.slice(11)]).length, 1)
  assert.equal(due([...skip.slice(0, 10), ...skip.slice(14)]).length, 0)
  // a last row 3 minutes old means not busy now
  assert.deepEqual(due(streak(40, NOON - 3 * MIN)), [])
  assert.deepEqual(due([...streak(40).slice(0, 39), row(NOON, { busy: 0 })]), [])
  assert.deepEqual(due([]), [])
})

test('busy for long: not just after the resting time started, yes at 6 hours', () => {
  const rows = streak(35)
  assert.equal(due(rows, { last: { busy: NOON - NOTICE_RULE.coolMs + 1, disk: 0 } }).length, 0)
  assert.equal(due(rows, { last: { busy: NOON - NOTICE_RULE.coolMs, disk: 0 } }).length, 1)
  // a last notice in the future (clock moved back) counts as resting
  assert.equal(due(rows, { last: { busy: NOON + MIN, disk: 0 } }).length, 0)
})

test('disk: once at the moment it drops below; not again while low; none if not low', () => {
  const [notice] = due([], { disk: lowDisk })
  assert.equal(notice.kind, 'disk')
  assert.deepEqual([notice.vars.free, notice.vars.pct], [18, 7])
  assert.deepEqual(due([], { disk: lowDisk, prevDiskLow: true }), [])
  assert.deepEqual(due([], { disk: { ...lowDisk, low: false } }), [])
  assert.deepEqual(due([], { disk: null }), [])
  // one decimal under 10GB
  assert.equal(due([], { disk: { free: 8.5 * GB, total: 250 * GB, low: true } })[0].vars.free, 8.5)
})

test('disk: crossing back and forth notifies once per 6 hours, and again if it drops after 6 hours', () => {
  const edge = (t: number, last: number) => due([], { disk: lowDisk, now: t, last: { busy: 0, disk: last } }).length
  assert.equal(edge(NOON, 0), 1)
  assert.equal(edge(NOON + MIN, NOON), 0)
  assert.equal(edge(NOON + NOTICE_RULE.coolMs - 1, NOON), 0)
  assert.equal(edge(NOON + NOTICE_RULE.coolMs, NOON), 1)
})

test('both conditions in one minute give two notifications; ones turned off give none', () => {
  const both = due(streak(31), { disk: lowDisk })
  assert.deepEqual(both.map((n) => n.kind), ['busy', 'disk'])
  assert.deepEqual(due(streak(31), { disk: lowDisk, enabled: { busy: false, disk: true } }).map((n) => n.kind), ['disk'])
  assert.deepEqual(due(streak(31), { disk: lowDisk, enabled: { busy: true, disk: false } }).map((n) => n.kind), ['busy'])
  assert.deepEqual(due(streak(31), { disk: lowDisk, enabled: { busy: false, disk: false } }), [])
})

test('without owner names it notifies without them (a different body key)', () => {
  const [named] = due(streak(31))
  const [bare] = due(streak(31), { names: {} })
  assert.notEqual(named.bodyKey, bare.bodyKey)
  assert.equal(bare.vars.top, '')
})

/** A recorder with notifications; collects what notify gets. */
function noticed(store: ReturnType<typeof memory>, more: { delivered?: boolean | 'throw'; enabled?: { busy: boolean; disk: boolean }; disk?: Sample['disk']; busy?: boolean } = {}) {
  const sent: Notice[] = []
  let now = NOON
  const deps: RecorderDeps = {
    storage: store.storage,
    now: () => now,
    read: async () => sample(now, { busy: more.busy ?? true, disk: more.disk ?? null, owners: { a: [3, 100 * MB] }, names: { a: 'Alpha' } }),
    latest: () => null,
    enabled: async () => more.enabled ?? { busy: true, disk: true },
    notify: async (n) => {
      sent.push(n)
      if (more.delivered === 'throw') throw new Error('notification failed')
      return more.delivered !== false
    }
  }
  return { r: new Recorder(deps), sent, at: (t: number) => (now = t) }
}
/** tick each minute */
async function ticks(n: { r: Recorder; at(t: number): number }, from: number, count: number) {
  for (let i = 0; i < count; i++) {
    n.at(from + i * MIN)
    await n.r.tick(from + i * MIN)
  }
}

test('recorder: notifies once at 30 busy minutes and not again within 6 hours while still busy', async () => {
  const n = noticed(memory())
  await ticks(n, NOON, 29)
  assert.equal(n.sent.length, 0)
  await ticks(n, NOON + 29 * MIN, 1)
  assert.deepEqual(n.sent.map((x) => x.kind), ['busy'])
  await ticks(n, NOON + 30 * MIN, 60)
  assert.equal(n.sent.length, 1)
})

test('recorder: an undelivered or throwing notification is not resent and recording continues', async () => {
  for (const delivered of [false, 'throw'] as const) {
    const store = memory()
    const n = noticed(store, { delivered })
    await ticks(n, NOON, 45)
    assert.equal(n.sent.length, 1, String(delivered))
    assert.equal((await n.r.series('1h', NOON + 44 * MIN)).filter((p) => p !== null).length, 45)
  }
})

test('recorder: the resting time is stored, survives a worker restart, and after 6 hours notifies again', async () => {
  const store = memory()
  const a = noticed(store)
  await ticks(a, NOON, 31)
  await a.r.flush()
  assert.equal(a.sent.length, 1)
  const b = noticed(store)
  await ticks(b, NOON + 31 * MIN, 35)
  assert.equal(b.sent.length, 0)
  // 6 hours later: the record was broken (the Mac was off), so 30 minutes must fill again
  const later = NOON + NOTICE_RULE.coolMs + 40 * MIN
  await ticks(b, later, 31)
  assert.deepEqual(b.sent.map((x) => x.kind), ['busy'])
})

test('recorder: once when the disk drops below; not resent when the worker restarts while low', async () => {
  const store = memory()
  const a = noticed(store, { busy: false, disk: lowDisk })
  await ticks(a, NOON, 3)
  assert.deepEqual(a.sent.map((x) => x.kind), ['disk'])
  const b = noticed(store, { busy: false, disk: lowDisk })
  await ticks(b, NOON + 4 * MIN, 3)
  assert.equal(b.sent.length, 0)
})

test('recorder: notifications turned off are not sent; unreadable settings count as on', async () => {
  const off = noticed(memory(), { enabled: { busy: false, disk: false }, disk: lowDisk })
  await ticks(off, NOON, 35)
  assert.equal(off.sent.length, 0)
  const unreadable = noticed(memory(), { disk: lowDisk })
  ;(unreadable.r as unknown as { deps: RecorderDeps }).deps.enabled = async () => { throw new Error('settings unreadable') }
  await ticks(unreadable, NOON, 35)
  assert.deepEqual(unreadable.sent.map((x) => x.kind).sort(), ['busy', 'disk'])
})

test('recorder: the same rules while the panel is open (using panel values)', async () => {
  const store = memory()
  let now = NOON
  const sent: Notice[] = []
  const r = new Recorder({
    storage: store.storage, now: () => now, read: async () => null,
    latest: () => sample(now - 5000, { busy: true, owners: { a: [3, 100 * MB] }, names: { a: 'Alpha' } }),
    enabled: async () => ALL, notify: async (x) => (sent.push(x), true)
  })
  for (let i = 0; i < 35; i++) {
    now = NOON + i * MIN
    await r.tick(now)
  }
  assert.equal(sent.length, 1)
})

test('with saved days but unreadable storage nothing is written; once readable it merges with the saved rows', async () => {
  let failing = true
  const stored = [row(NOON - 30 * MIN), row(NOON - 29 * MIN), row(NOON - 28 * MIN)]
  const store = memory({ [keyOf(NOON)]: stored }, { failKeys: () => failing })
  const { r } = recorder(store)
  await r.tick(NOON)
  await r.flush()
  // while unreadable the saved days are not overwritten
  assert.deepEqual(store.writes, [])
  assert.deepEqual(store.data.get(keyOf(NOON)), stored)
  failing = false
  await r.tick(NOON + MIN)
  await r.flush()
  const after = store.data.get(keyOf(NOON)) as Row[]
  assert.deepEqual(after.map((x) => x[0]), [NOON - 30 * MIN, NOON - 29 * MIN, NOON - 28 * MIN, NOON, NOON + MIN])
})

test('if the notice times cannot be read nothing is notified (defaults would end the rest and resend)', async () => {
  let failing = true
  const saved = { busy: NOON, disk: 0, diskLow: false }
  const store = memory({ notice: saved }, { failKey: () => (failing ? 'notice' : null) })
  const n = noticed(store)
  await ticks(n, NOON, 35)
  assert.equal(n.sent.length, 0)
  assert.deepEqual(store.data.get('notice'), saved)
  // once readable the stored resting time is honoured
  failing = false
  await ticks(n, NOON + 35 * MIN, 5)
  assert.equal(n.sent.length, 0)
})

test('a worker starting with a slow clock does not throw away the saved record', async () => {
  const stored = [row(NOON - 2 * MIN), row(NOON - MIN)]
  const store = memory({ [keyOf(NOON)]: stored })
  const { r, at } = recorder(store)
  // the clock is three days behind
  const slow = NOON - 3 * DAY
  at(slow)
  await r.tick(slow)
  await r.flush()
  assert.deepEqual(store.data.get(keyOf(NOON)), stored)
  // meanwhile the line graph has no future rows
  const seen = (await r.series('1h', slow)).filter((p) => p !== null)
  assert.deepEqual(seen.map((p) => p![0]), [slow])
  // once the clock is right they show again
  at(NOON)
  const back = (await r.series('1h', NOON)).filter((p) => p !== null)
  assert.deepEqual(back.map((p) => p![0]), [NOON - 2 * MIN, NOON - MIN])
})

test('rows with impossible times (0 or less, after 2100) are dropped', async () => {
  const store = memory({ [keyOf(NOON)]: [row(NOON - MIN), row(0), row(-5), row(5e12)] })
  const { r, at } = recorder(store)
  at(NOON)
  await r.tick(NOON)
  await r.flush()
  assert.deepEqual((store.data.get(keyOf(NOON)) as Row[]).map((x) => x[0]), [NOON - MIN, NOON])
})

test('busy across midnight is notified at 30 minutes', async () => {
  const n = noticed(memory())
  const from = midnight(NOON) + DAY - 20 * MIN
  await ticks(n, from, 29)
  assert.equal(n.sent.length, 0)
  await ticks(n, from + 29 * MIN, 1)
  assert.deepEqual(n.sent.map((x) => x.kind), ['busy'])
})

test('far future rows written while the clock ran ahead are kept, only hidden from the line graph', async () => {
  const past = row(NOON - DAY)
  const far = row(NOON + 20 * DAY)
  const store = memory({ [keyOf(past[0])]: [past], [keyOf(far[0])]: [far] })
  const { r, at } = recorder(store)
  at(NOON)
  await r.tick(NOON)
  await r.flush()
  assert.deepEqual(store.data.get(keyOf(far[0])), [far])
  assert.ok((await r.series('7d', NOON)).every((p) => p === null || p[0] <= NOON))
})

/** five real rows, one per day going back from today noon */
const realDays = () => Object.fromEntries([0, 1, 2, 3, 4].map((i) => [keyOf(NOON - i * DAY), [row(NOON - i * DAY)]]))
const realLeft = (store: ReturnType<typeof memory>) => [0, 1, 2, 3, 4].filter((i) => store.data.has(keyOf(NOON - i * DAY))).length

test('real records survive running with a clock far behind and starting again', async () => {
  for (const behind of [10, 15]) {
    const store = memory(realDays())
    const slow = NOON - behind * DAY
    const first = recorder(store)
    for (let i = 0; i < 15; i++) {
      first.at(slow + i * MIN)
      await first.r.tick(slow + i * MIN)
    }
    await first.r.flush()
    // a new worker on the same storage
    const second = recorder(store)
    second.at(slow + 20 * MIN)
    await second.r.tick(slow + 20 * MIN)
    await second.r.flush()
    assert.equal(realLeft(store), 5, `${behind} days`)
  }
})

test('real records survive turning the clock far back while running', async () => {
  for (const behind of [10, 15]) {
    const store = memory(realDays())
    const { r, at } = recorder(store)
    at(NOON + MIN)
    await r.tick(NOON + MIN)
    at(NOON - behind * DAY)
    await r.tick(NOON - behind * DAY)
    await r.flush()
    assert.equal(realLeft(store), 5, `${behind} days`)
  }
})

test('with the clock ten days behind, when all saved record looks future, nothing is dropped', async () => {
  const stored = [row(NOON - MIN)]
  const store = memory({ [keyOf(NOON)]: stored })
  const { r, at } = recorder(store)
  const slow = NOON - 10 * DAY
  at(slow)
  await r.tick(slow)
  await r.flush()
  // the same after running over an hour with the wrong clock
  at(slow + 2 * 60 * MIN)
  await r.tick(slow + 2 * 60 * MIN)
  await r.flush()
  assert.deepEqual(store.data.get(keyOf(NOON)), stored)
})
