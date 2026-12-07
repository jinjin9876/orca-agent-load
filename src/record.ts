// The record that survives closing the panel: light values collected every minute, one key per day in plugin storage
// (kept 7 days).
// deps does the reading (no command is run here). Row shape, averaging, retention and line breaks are pure functions, tested.
import type { DiskView, HistoryPoint, HistoryRange, Snapshot } from './protocol'
export type { HistoryPoint }

const MIN = 60_000
const DAY = 24 * 60 * MIN
const MB = 1024 ** 2
/** heavy owner finding (lsof, orca) only at this interval */
export const HEAVY_EVERY = 10 * MIN
/** How often collected rows are written. If the worker dies suddenly at most this much is missing. */
export const FLUSH_EVERY = 10 * MIN
/** kept 7 days */
export const KEEP = 7 * DAY
/** largest total size of the record in storage (characters) */
export const MAX_BYTES = 10_485_760
/** oldest value from the panel that can be used as is */
const PANEL_FRESH = 60_000
/** A gap longer than this multiple breaks the line (150 seconds for 1-minute rows; one missed row is bridged). */
const GAP = 2.5

/** [time (ms), CPU cores, memory MB, GPU %, free disk %, busy, number waiting, per owner [CPU, memory MB]]. Unread fields are null. */
export type Row = [t: number, cpu: number, mem: number | null, gpu: number | null, diskPct: number | null, busy: 0 | 1, waits: number, owners: Record<string, [cpu: number, mem: number]>]
/** One read value; rowOf shortens it for the record. names are for notifications and not stored. */
export interface Sample {
  at: number
  cpu: number
  /** bytes */
  mem: number | null
  gpu: number | null
  disk: DiskView | null
  busy: boolean
  waits: number
  /** owner key → [CPU cores, memory bytes] */
  owners: Record<string, [number, number]>
  names: Record<string, string>
}

export const RANGES: readonly HistoryRange[] = ['1h', '24h', '7d']
export type RangeKey = HistoryRange
/** an unknown value (broken request, old panel) is 1 hour */
export const rangeOf = (value: unknown): RangeKey => (RANGES as readonly unknown[]).includes(value) ? (value as RangeKey) : '1h'
const SPAN: Record<RangeKey, number> = { '1h': 60 * MIN, '24h': DAY, '7d': 7 * DAY }
/** Width of one bucket of a line; longer periods average to fewer points. */
const STEP: Record<RangeKey, number> = { '1h': MIN, '24h': 5 * MIN, '7d': 30 * MIN }

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits

// ── values → rows ───────────────────────────────────────

/** Owners using less than this are not recorded (CPU cores, memory bytes). */
const OWNER_CPU = 0.05
const OWNER_MEMORY = 100 * MB
const OWNER_MAX = 12

/** Takes only what is recorded from a snapshot. null if CPU is unread (that minute stays empty). No command lines or job text. */
export function sampleOf(s: Snapshot): Sample | null {
  if (!s.cpu) return null
  const owners: Sample['owners'] = {}
  const names: Sample['names'] = {}
  const top = [...s.groups].filter((g) => g.cpu >= OWNER_CPU || g.memory >= OWNER_MEMORY).sort((a, b) => b.cpu - a.cpu).slice(0, OWNER_MAX)
  for (const g of top) {
    owners[g.id] = [g.cpu, g.memory]
    names[g.id] = g.name
  }
  return { at: s.at, cpu: s.cpu.used, mem: s.memory?.used ?? null, gpu: s.gpu, disk: s.disk ?? null, busy: s.cpu.busy, waits: s.waiting.length, owners, names }
}

/** The row of one minute; t is the start of the minute (ms). */
export function rowOf(s: Sample, t: number): Row {
  const owners: Row[7] = {}
  for (const [key, [cpu, mem]] of Object.entries(s.owners)) owners[key] = [round(cpu, 2), Math.round(mem / MB)]
  return [t, round(s.cpu, 2), s.mem === null ? null : Math.round(s.mem / MB), s.gpu === null ? null : round(s.gpu, 1), s.disk && s.disk.total > 0 ? Math.round((s.disk.free / s.disk.total) * 100) : null, s.busy ? 1 : 0, s.waits, owners]
}

const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const numOrNull = (x: unknown): x is number | null => x === null || num(x)
/** The year 2100. Times after it are broken values. */
const TIME_MAX = Date.UTC(2100, 0, 1)
/**
 * Is a row read from storage row-shaped. Not compared with the current clock: if the worker starts with a slow clock, every
 * good record looks like the future. Readers (series, notifications) filter future rows out.
 * Far future rows are not deleted either: the saved rows alone cannot tell "the clock ran ahead before" from
 * "the clock is behind now", so deleting could lose real records.
 */
function validRow(x: unknown): x is Row {
  if (!Array.isArray(x) || x.length !== 8) return false
  const [t, cpu, mem, gpu, disk, busy, waits, owners] = x
  if (!num(t) || t <= 0 || t >= TIME_MAX || !num(cpu) || !numOrNull(mem) || !numOrNull(gpu) || !numOrNull(disk) || (busy !== 0 && busy !== 1) || !num(waits)) return false
  if (!owners || typeof owners !== 'object' || Array.isArray(owners)) return false
  return Object.values(owners).every((v) => Array.isArray(v) && v.length === 2 && num(v[0]) && num(v[1]))
}

// ── averages and retention ──────────────────────────────

function merge(t: number, rows: readonly Row[]): Row {
  const mean = (pick: (r: Row) => number | null): number | null => {
    const values = rows.map(pick).filter((v): v is number => v !== null)
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
  }
  const owners: Row[7] = {}
  const keys = new Set(rows.flatMap((r) => Object.keys(r[7])))
  for (const key of keys) {
    // an owner absent that minute counts as 0
    owners[key] = [round(rows.reduce((a, r) => a + (r[7][key]?.[0] ?? 0), 0) / rows.length, 2), Math.round(rows.reduce((a, r) => a + (r[7][key]?.[1] ?? 0), 0) / rows.length)]
  }
  const cpu = mean((r) => r[1])!
  const [mem, gpu, disk] = [mean((r) => r[2]), mean((r) => r[3]), mean((r) => r[4])]
  return [
    t, round(cpu, 2), mem === null ? null : Math.round(mem), gpu === null ? null : round(gpu, 1), disk === null ? null : Math.round(disk),
    rows.reduce((a, r) => a + r[5], 0) * 2 >= rows.length ? 1 : 0, Math.max(...rows.map((r) => r[6])), owners
  ]
}
/** Averages rows in the same bucket (step ms), returned in time order. One per bucket already stays as is. */
export function bucketRows(rows: readonly Row[], step: number): Row[] {
  const groups = new Map<number, Row[]>()
  for (const r of [...rows].sort((a, b) => a[0] - b[0])) {
    const start = Math.floor(r[0] / step) * step
    groups.set(start, [...(groups.get(start) ?? []), r])
  }
  return [...groups].map(([start, list]) => merge(start, list))
}
/** Shortens past 1-minute rows to 10-minute averages; doing it twice gives the same. */
export const compactDay = (rows: readonly Row[]): Row[] => bucketRows(rows, 10 * MIN)

/**
 * Drops rows older than 7 days (an emptied day is null); if the total exceeds maxBytes, averages the oldest days to 1 hour,
 * and if still too big removes the oldest days. Unchanged days are the same array.
 */
export function prune(days: Record<string, Row[]>, now: number, maxBytes: number = MAX_BYTES): Record<string, Row[] | null> {
  const out: Record<string, Row[] | null> = {}
  for (const [key, rows] of Object.entries(days)) {
    const kept = rows.filter((r) => r[0] >= now - KEEP)
    out[key] = kept.length === 0 ? null : kept.length === rows.length ? rows : kept
  }
  const size = () => JSON.stringify(Object.fromEntries(Object.entries(out).filter(([, v]) => v))).length
  const oldest = (skip: ReadonlySet<string>) =>
    Object.entries(out).filter(([k, v]) => v && !skip.has(k)).sort((a, b) => a[1]![0][0] - b[1]![0][0])[0]?.[0]
  const squeezed = new Set<string>()
  while (size() > maxBytes) {
    const next = oldest(squeezed)
    if (next !== undefined) {
      out[next] = bucketRows(out[next]!, 60 * MIN)
      squeezed.add(next)
      continue
    }
    const drop = oldest(new Set())
    if (drop === undefined) break
    out[drop] = null
  }
  return out
}

const startOfDay = (t: number): number => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
/** storage key of the day containing the time (local date) */
export const dayKey = (t: number): string => {
  const d = new Date(t)
  return `rec:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const DAY_KEY = /^rec:\d{4}-\d{2}-\d{2}$/
/**
 * Rows before this are averaged to 10 minutes: from past days and also older than the last hour. Averaging right at midnight
 * would break the "busy for long" count made from 1-minute rows.
 */
const compactCut = (now: number): number => Math.min(startOfDay(now), Math.floor((now - 60 * MIN) / (10 * MIN)) * 10 * MIN)

// ── notifications ───────────────────────────────────────

/** "busy for long" when it lasts this long (minutes); the same notification once per this long (ms) */
export const NOTICE_RULE = { busyMinutes: 30, coolMs: 21_600_000 } as const
export type NoticeKind = 'busy' | 'disk'
/** Text is kept as keys and resolved in the stored language right before sending. vars fill its placeholders. */
export interface Notice {
  kind: NoticeKind
  titleKey: string
  bodyKey: string
  vars: Record<string, string | number>
}
/** 'notice' in storage: when last notified, and whether the disk stays low (to notify only at the moment it drops) */
export interface NoticeState {
  busy: number
  disk: number
  diskLow: boolean
}

/** The unbroken "busy" rows ending right now; empty if the last row is old or not busy. */
function busyStreak(rows: readonly Row[], now: number): Row[] {
  const sorted = [...rows].sort((a, b) => a[0] - b[0])
  const out: Row[] = []
  let next = now
  for (let i = sorted.length - 1; i >= 0; i--) {
    const r = sorted[i]
    if (r[5] !== 1 || next - r[0] > GAP * MIN) break
    out.push(r)
    next = r[0]
  }
  return out.reverse()
}

/**
 * Notifications to send now. "Busy for long" when more than busyMinutes busy rows (one per minute) are unbroken; disk only at
 * the moment it drops low. The same kind once per coolMs (even when crossing the threshold back and forth). A last notice in
 * the future (clock moved back) means still resting.
 */
export function noticesDue(
  rows: readonly Row[],
  last: Record<NoticeKind, number>,
  now: number,
  rule: { busyMinutes: number; coolMs: number },
  enabled: Record<NoticeKind, boolean>,
  extra: { disk: DiskView | null; prevDiskLow: boolean; names: Readonly<Record<string, string>> }
): Notice[] {
  const rested = (kind: NoticeKind) => now - last[kind] >= rule.coolMs
  const out: Notice[] = []
  if (enabled.busy && rested('busy')) {
    const run = busyStreak(rows, now)
    if (run.length >= rule.busyMinutes) {
      const total = new Map<string, number>()
      for (const r of run) for (const [key, [cpu]] of Object.entries(r[7])) total.set(key, (total.get(key) ?? 0) + cpu)
      const top = [...total].sort((a, b) => b[1] - a[1]).map(([key]) => extra.names[key]).filter((n): n is string => !!n).slice(0, 2).join(', ')
      out.push({ kind: 'busy', titleKey: 'extras.notice.busy.title', bodyKey: top ? 'extras.notice.busy.body' : 'extras.notice.busy.bodyBare', vars: { min: run.length, top } })
    }
  }
  const disk = extra.disk
  if (enabled.disk && rested('disk') && disk?.low && !extra.prevDiskLow && disk.total > 0) {
    out.push({
      kind: 'disk', titleKey: 'extras.notice.disk.title', bodyKey: 'extras.notice.disk.body',
      vars: { free: round(disk.free / 1024 ** 3, disk.free >= 10 * 1024 ** 3 ? 0 : 1), pct: Math.round((disk.free / disk.total) * 100) }
    })
  }
  return out
}

// ── the recorder ────────────────────────────────────────

export interface RecorderDeps {
  /** plugin storage */
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
  }
  now(): number
  /** Reads the current values. heavy reads the owner tables (lsof, orca) afresh. null if unread. */
  read(heavy: boolean): Promise<Sample | null>
  /** what the panel just read; if present, do not read twice (only within 60 seconds) */
  latest(now: number): Sample | null
  /** Which notifications are on. Both if absent or if it throws. */
  enabled?(): Promise<Record<NoticeKind, boolean>>
  /** Sends a notification; none sent if absent. If not delivered (false) it is not resent and the resting time still counts. */
  notify?(notice: Notice): Promise<boolean>
}
const NOTICE_KEY = 'notice'

/** of two with the same time the later wins; in time order */
function tidy(rows: readonly Row[]): Row[] {
  const byMinute = new Map<number, Row>()
  for (const r of [...rows].sort((a, b) => a[0] - b[0])) byMinute.set(r[0], r)
  return [...byMinute.values()]
}

export class Recorder {
  private days = new Map<string, Row[]>()
  private dirty = new Set<string>()
  private loaded = false
  private loading: Promise<void> | null = null
  private lastHeavy = -Infinity
  private lastFlush: number | null = null
  private notice: NoticeState | null = null
  /** the last recorded value, used for the status bar text */
  lastSample: Sample | null = null

  private readonly deps: RecorderDeps

  // Parameter properties (private x) cannot be read by Node's type stripping, which may load the worker, so they are not used.
  constructor(deps: RecorderDeps) {
    this.deps = deps
  }

  /** Loads the saved days once. If that fails, go on in memory only and load and merge later (nothing is written before loading). */
  private ready(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    return (this.loading ??= this.load().finally(() => (this.loading = null)))
  }
  private async load(): Promise<void> {
    try {
      const keys = (await this.deps.storage.keys()).filter((k) => DAY_KEY.test(k))
      for (const key of keys) {
        const value = await this.deps.storage.get(key)
        if (!Array.isArray(value)) continue
        const stored = value.filter(validRow)
        // rows gathered in memory while reading win
        this.days.set(key, tidy([...stored, ...(this.days.get(key) ?? [])]))
        if (stored.length !== value.length) this.dirty.add(key)
      }
      this.loaded = true
    } catch {
      // read again on the next tick
    }
  }

  private put(row: Row): void {
    const key = dayKey(row[0])
    this.days.set(key, tidy([...(this.days.get(key) ?? []), row]))
    this.dirty.add(key)
  }

  /** Called every minute. A minute that could not be read gets no row (the line breaks). */
  async tick(now: number): Promise<void> {
    await this.ready()
    let sample = this.deps.latest(now)
    if (sample && (now - sample.at > PANEL_FRESH || sample.at > now + 5000)) sample = null
    if (sample) {
      // with the panel open the owner tables were also just read
      this.lastHeavy = Math.max(this.lastHeavy, sample.at)
    } else {
      const heavy = now - this.lastHeavy >= HEAVY_EVERY
      try {
        sample = await this.deps.read(heavy)
      } catch {
        sample = null
      }
      if (heavy && sample) this.lastHeavy = now
    }
    if (!sample) return
    this.lastSample = sample
    this.put(rowOf(sample, Math.floor(now / MIN) * MIN))
    if (this.deps.notify) await this.notices(sample, now)
    if (this.lastFlush === null) this.lastFlush = now
    else if (now - this.lastFlush >= FLUSH_EVERY) await this.flush(now)
  }

  /** Checks whether a notification is due and sends it. Notifications never stop the record. */
  private async notices(sample: Sample, now: number): Promise<void> {
    try {
      if (!this.notice) {
        // If unreadable, do not notify this time (defaults would end the resting period and send the same one again). Read next minute.
        const stored = await this.deps.storage.get(NOTICE_KEY)
        const s = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Partial<NoticeState>) : {}
        this.notice = { busy: num(s.busy) ? s.busy : 0, disk: num(s.disk) ? s.disk : 0, diskLow: s.diskLow === true }
      }
      const state = this.notice
      const enabled = await this.deps.enabled?.().catch(() => null)
      const recent: Row[] = []
      for (const list of this.days.values()) for (const r of list) if (r[0] >= now - 60 * MIN && r[0] <= now + MIN) recent.push(r)
      const due = noticesDue(recent, state, now, NOTICE_RULE, { busy: enabled?.busy !== false, disk: enabled?.disk !== false }, { disk: sample.disk, prevDiskLow: state.diskLow, names: sample.names })
      const before = JSON.stringify(state)
      if (sample.disk) state.diskLow = sample.disk.low
      for (const notice of due) {
        // the send time is written whether or not it arrived: not resent
        state[notice.kind] = now
        await this.deps.notify!(notice).catch(() => false)
      }
      if (JSON.stringify(state) !== before) await this.deps.storage.set(NOTICE_KEY, state)
    } catch {
      // the record goes on even if notifying fails
    }
  }

  /** Writes changed days, averages past days (except the last hour) to 10 minutes, and clears what is over 7 days or 10MB. */
  async flush(now: number = this.deps.now()): Promise<void> {
    await this.ready()
    // if what is saved could not be read, write nothing: writing would lose the saved rows
    if (!this.loaded) return
    this.lastFlush = now
    const cut = compactCut(now)
    for (const [key, rows] of this.days) {
      const past = rows.filter((r) => r[0] < cut)
      if (!past.length) continue
      const compact = compactDay(past)
      if (compact.length === past.length && compact.every((r, i) => JSON.stringify(r) === JSON.stringify(past[i]))) continue
      this.days.set(key, [...compact, ...rows.filter((r) => r[0] >= cut)])
      this.dirty.add(key)
    }
    const kept = prune(Object.fromEntries(this.days), now)
    const gone: string[] = []
    for (const [key, value] of Object.entries(kept)) {
      if (value === null) {
        this.days.delete(key)
        this.dirty.delete(key)
        gone.push(key)
      } else if (value !== this.days.get(key)) {
        this.days.set(key, value)
        this.dirty.add(key)
      }
    }
    for (const key of [...this.dirty]) {
      try {
        await this.deps.storage.set(key, this.days.get(key) ?? [])
        this.dirty.delete(key)
      } catch {
        // keep in memory and write next time
      }
    }
    for (const key of gone) await this.deps.storage.delete(key).catch(() => {})
  }

  /** Points of a line graph. Averages per bucket and puts null where the record is broken (Mac asleep, Orca off). */
  async series(range: RangeKey, now: number): Promise<HistoryPoint[]> {
    await this.ready()
    const step = STEP[range]
    const from = now - SPAN[range]
    const rows: Row[] = []
    for (const list of this.days.values()) for (const r of list) if (r[0] >= from && r[0] <= now + MIN) rows.push(r)
    const cut = compactCut(now)
    const resolution = (t: number) => (t < cut ? 10 * MIN : MIN)
    const out: HistoryPoint[] = []
    let before: number | null = null
    for (const r of bucketRows(rows, step)) {
      if (before !== null && r[0] - before > GAP * Math.max(step, resolution(before), resolution(r[0]))) out.push(null)
      out.push([r[0], r[1], r[2], r[3]])
      before = r[0]
    }
    return out
  }
}
