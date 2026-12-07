// Slot settings (settings.json) and tickets (queue/). Only pure functions turning text into values; collect.ts reads and
// writes the files.
// scheduler/README.md defines the formats and ordering rules, and both sides use the same test cases.
import { AUTO_SUFFIX } from './config'
import { cleanChars, cleanName } from './names'
import { t, type Lang } from './i18n/index'
import { parseLimits } from './read'
import type { Preset, Schedule, Settings, SlotKind, WaitReason } from './protocol'

export const PRESETS: readonly Preset[] = ['current', 'fifo', 'short', 'rotate', 'priority', 'focus']
export const RANGE: Readonly<Record<SlotKind, readonly [number, number]>> = { emulator: [1, 4], build: [1, 5], quick: [0, 3] }
const VERSION = 1
/** assumed for work with no expected time (minutes) */
const UNKNOWN_EST = 30
/** a wait longer than this goes to the front in any order (seconds) */
const LONG_WAIT = 1800

const isBot = (x: unknown): x is string => typeof x === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(x)

/**
 * Checks each value: null if fine, otherwise the reason (text in the request's language). Both what the panel sends and what
 * is read from the file pass through this.
 */
export function settingProblem(key: string, value: unknown, lang: Lang): string | null {
  if (key === 'emulator' || key === 'build' || key === 'quick') {
    const [min, max] = RANGE[key]
    return Number.isInteger(value) && (value as number) >= min && (value as number) <= max ? null : t(lang, 'err.settings.range', { key, min, max })
  }
  if (key === 'auto') return typeof value === 'boolean' ? null : t(lang, 'err.settings.autoBool')
  if (key === 'preset') return PRESETS.includes(value as Preset) ? null : t(lang, 'err.settings.unknownPreset')
  if (key === 'priority') {
    return Array.isArray(value) && value.length <= 64 && value.every(isBot) && new Set(value).size === value.length ? null : t(lang, 'err.settings.badPriority')
  }
  if (key === 'focus') return value === null || isBot(value) ? null : t(lang, 'err.settings.badFocus')
  return t(lang, 'err.settings.unknownKey', { key })
}

export interface SettingsFile {
  settings: Settings
  /** Content of the file the scripts are using; null if there is none or it is ignored because something is wrong. */
  raw: Record<string, unknown> | null
  /** Exactly what the file says (even if ignored), kept so saving preserves unknown fields and the project table. */
  rest: Record<string, unknown>
  /** Why an existing file cannot be used; the scripts then run on defaults too. */
  problem: string | null
  /** is it a newer format this plugin does not know and must not modify */
  newer: boolean
}

/** Only scripts containing this line read settings.json. If even one file is an old version, changes do not apply. */
export const SCRIPTS = ['check.sh', 'quick.py', 'autoscale.py', 'ticket.py'] as const
export const readsSettings = (script: string): boolean => /^# settings-version: 1\s*$/m.test(script)

/**
 * Keys of the text shown when order and slot counts cannot be changed, saying plainly what the state is and what to do.
 * The panel (panel/plan.ts) and the worker (store.write) build text from the same keys, so they say the same.
 * When the tool is missing and that box is at the top, the panel shows 'wait.order.locked.missingAbove' instead.
 */
export const LOCKED_KEY: Readonly<Record<NonNullable<Schedule['locked']>, string>> = {
  'old-scripts': 'wait.order.locked.old-scripts',
  missing: 'wait.order.locked.missing',
  newer: 'wait.order.locked.newer',
  unread: 'wait.order.locked.unread'
}

const REQUIRED = ['emulator', 'build', 'quick', 'auto', 'preset'] as const
const isTable = (x: unknown): x is Record<string, string> =>
  !!x && typeof x === 'object' && !Array.isArray(x) && Object.values(x).every((v) => typeof v === 'string')

/** Default slot counts when cores or memory cannot be read: the values the check tool used from the start. */
const UNREAD_SLOTS = { emulator: 2, build: 3 } as const
const GB = 1024 ** 3
/**
 * Default slot counts of a Mac. Builds = cores / 5 rounded, 1 to 5. Emulators = memory (GB) / 16 rounded down, 1 to 4.
 * A value that could not be read (0, negative, not a number) uses UNREAD_SLOTS for that one only. Same formula as
 * default_slots in scheduler/autoscale.py; both are tested with the same cases (scheduler/slot_cases.json).
 */
export function defaultSlots(cores: number, memGB: number): { emulator: number; build: number } {
  const readable = (n: number) => Number.isFinite(n) && n > 0
  const within = (n: number, [min, max]: readonly [number, number]) => Math.min(max, Math.max(min, n))
  return {
    emulator: readable(memGB) ? within(Math.floor(memGB / 16), RANGE.emulator) : UNREAD_SLOTS.emulator,
    build: readable(cores) ? within(Math.floor((2 * cores + 5) / 10), RANGE.build) : UNREAD_SLOTS.build
  }
}
/** default slot counts from this Mac's cores and memory (bytes) */
export const slotsOf = (machine: { cores: number; memory: number }): { emulator: number; build: number } => defaultSlots(machine.cores, machine.memory / GB)

/**
 * If there is no file or anything is wrong, the whole thing is the current way, as in the scripts.
 * The "set number" then is that of limits.env, but if the automatic adjustment lowered it below the default, the default
 * (defaults, this Mac's default slot counts) is used. Saving a lowered number as the set one would keep it from rising again
 * when the Mac is idle.
 */
export function parseSettings(text: string | null, limits: { emulator: number; build: number }, lang: Lang, defaults: { emulator: number; build: number } = UNREAD_SLOTS): SettingsFile {
  const planned = (kind: 'emulator' | 'build') => Math.min(RANGE[kind][1], Math.max(defaults[kind], limits[kind]))
  const settings: Settings = { emulator: planned('emulator'), build: planned('build'), quick: 1, auto: true, preset: 'current', priority: [], focus: null }
  if (text === null) return { settings, raw: null, rest: {}, problem: null, newer: false }
  let raw: Record<string, unknown> = {}
  // Even with a wrong field, the lists that do not depend on the order survive. The rest shows the values the scripts use now
  // and is saved as is.
  const bad = (problem: string, newer = false): SettingsFile => ({
    settings: {
      ...settings,
      ...(settingProblem('priority', raw.priority, lang) === null && { priority: raw.priority as string[] }),
      ...(settingProblem('focus', raw.focus, lang) === null && { focus: raw.focus as string | null })
    },
    raw: null, rest: raw, problem, newer
  })
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return bad(t(lang, 'err.settings.broken'))
    raw = value
  } catch {
    return bad(t(lang, 'err.settings.broken'))
  }
  if (typeof raw.version === 'number' && raw.version > VERSION) return bad(t(lang, 'err.settings.newer'), true)
  if (raw.version !== VERSION) return bad(t(lang, 'err.settings.noVersion'))
  // The scripts do not treat a number written like 3.0 as an integer. After parsing JSON it cannot be told from 3, so check the
  // text.
  const real = text.match(/"(version|emulator|build|quick)"\s*:\s*-?\d+[.eE]/)
  if (real) return bad(t(lang, 'err.settings.noDecimal', { key: real[1] }))
  if ('projects' in raw && !isTable(raw.projects)) return bad(t(lang, 'err.settings.badTable'))
  const read: Settings = { ...settings }
  for (const key of [...REQUIRED, 'priority', 'focus'] as const) {
    if (!(key in raw)) {
      if (key === 'priority' || key === 'focus') continue
      return bad(t(lang, 'err.settings.missing', { key }))
    }
    // Accept bot lists as widely as the scripts do; be stricter only when saving.
    const loose = key === 'priority' ? Array.isArray(raw.priority) && raw.priority.every((b) => typeof b === 'string') : key === 'focus' && typeof raw.focus === 'string'
    const problem = loose ? null : settingProblem(key, raw[key], lang)
    if (problem) return bad(problem)
    Object.assign(read, { [key]: raw[key] })
  }
  return { settings: read, raw, rest: raw, problem: null, newer: false }
}

/**
 * The text to save. Unknown fields are kept, and hand-edited lines stay in the project table.
 * found is the table discovered from what Orca knows (the base), stored is the table in plugin storage.
 */
export function formatSettings(file: SettingsFile, patch: Partial<Settings>, found: Readonly<Record<string, string>>, stored: Readonly<Record<string, string>>): string {
  return JSON.stringify({ ...file.rest, ...file.settings, ...patch, version: VERSION, projects: projectTable(file, found, stored) }, null, 2) + '\n'
}
/**
 * Lays over the discovered table, in turn, the lines edited or added by hand in the file and the lines in plugin storage.
 * Every save writes the whole discovered table to the file, so only lines that differ from discovery count as hand edits.
 * Lines of projects not discovered also stay if the file has them (unknown fields are not touched).
 */
function projectTable(file: SettingsFile, found: Readonly<Record<string, string>>, stored: Readonly<Record<string, string>>): Record<string, string> {
  const old = file.rest.projects
  const rows = old && typeof old === 'object' && !Array.isArray(old) ? Object.entries(old) : []
  const mine = rows.filter((row): row is [string, string] => typeof row[1] === 'string' && found[row[0]] !== row[1])
  return { ...found, ...Object.fromEntries(mine), ...stored }
}
/** the project → bot table the scripts use now */
export const usedProjects = (file: SettingsFile): Record<string, string> => (isTable(file.raw?.projects) ? file.raw.projects : {})

/**
 * Emulator and build slots usable now. The automatic adjustment writes both the set number then (SET_*) and the lowered one
 * (MAX_*). If the set number changed since, the lowered one is stale and unused. Without a settings file the numbers of
 * limits.env apply as is.
 */
export function effectiveMax({ settings, raw }: Pick<SettingsFile, 'settings' | 'raw'>, limitsEnv: string, defaults: { emulator: number; build: number } = UNREAD_SLOTS): { emulator: number; build: number } {
  if (raw === null) return parseLimits(limitsEnv, defaults)
  const get = (key: string) => Number(limitsEnv.match(new RegExp(`^${key}=(\\d+)\\s*$`, 'm'))?.[1] ?? NaN)
  const of = (set: number, name: string) => (settings.auto && get(`SET_${name}`) === set && get(`MAX_${name}`) < set ? Math.max(1, get(`MAX_${name}`)) : set)
  return { emulator: of(settings.emulator, 'EMU'), build: of(settings.build, 'BUILD') }
}

/**
 * Priority shown on screen: bots not yet listed are appended after the set order. Text that cannot be a bot (folder) name is
 * dropped (keeping it would make saving impossible).
 * folders are the folder names of bots Orca knows (owners of the snapshot); unknown names in the set order stay.
 */
export const fullPriority = (priority: readonly string[], folders: readonly string[]): string[] => [...new Set([...priority.filter(isBot), ...folders.filter(isBot)])]

export interface Ticket {
  pid: number
  kind: string
  project: string
  /** when it joined the queue (seconds) */
  since: number
  /** expected time (minutes), null if unknown */
  est: number | null
  /** the last waiting reason seen, same text as the result in history.log */
  reason: string
}
/** Ticket file names. queue/ holds other files too. */
export const TICKET_FILE = /^\d+\.json$/
/** A waiter touches its ticket at every check; untouched this long means it stalled (seconds). */
export const TICKET_STALE = 180
/** One ticket; null if the shape differs. */
export function parseTicket(text: string): Ticket | null {
  let v: Record<string, unknown>
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const count = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0
  if (!v || typeof v !== 'object' || !count(v.pid) || !count(v.since) || typeof v.kind !== 'string' || typeof v.project !== 'string') return null
  return { pid: v.pid, kind: v.kind.slice(0, 20), project: v.project.slice(0, 100), since: v.since, est: count(v.est) ? v.est : null, reason: typeof v.reason === 'string' ? v.reason : '' }
}

export const isLongWait = (t: Ticket, now: number): boolean => now - t.since >= LONG_WAIT

export const baseProject = (project: string): string => (project.endsWith(AUTO_SUFFIX) ? project.slice(0, -AUTO_SUFFIX.length) : project)

/**
 * Project name in history.log → bot, by the same rule as the scripts.
 * Tables and logs write characters such as spaces in names as _ (names.ts). projects is the table with names changed so.
 */
export function botOfProject(project: string, projects: Readonly<Record<string, string>>): string | null {
  if (project.startsWith('bot:')) return project.slice(4)
  return projects[baseProject(project)] ?? null
}

/**
 * Tickets of one kind in the order they should start: those waiting over 30 minutes first, then the chosen order.
 * lastOk: per project (name without -auto), when it last got a slot of that kind (seconds)
 */
export function orderTickets(
  tickets: readonly Ticket[],
  settings: Pick<Settings, 'preset' | 'priority' | 'focus'>,
  projects: Readonly<Record<string, string>>,
  lastOk: ReadonlyMap<string, number>,
  now: number
): Ticket[] {
  const bots = Object.fromEntries(Object.entries(projects).map(([project, bot]) => [cleanName(project), cleanChars(bot)]))
  const priority = settings.priority.map(cleanChars)
  const focus = settings.focus === null ? null : cleanChars(settings.focus)
  const rank = (t: Ticket): number => {
    if (settings.preset === 'short') return t.est ?? UNKNOWN_EST
    if (settings.preset === 'rotate') return lastOk.get(baseProject(t.project)) ?? -1
    const bot = botOfProject(t.project, bots)
    if (settings.preset === 'priority') {
      const at = bot === null ? -1 : priority.indexOf(bot)
      return at < 0 ? Infinity : at
    }
    if (settings.preset === 'focus') return bot !== null && bot === focus ? 0 : 1
    return 0
  }
  return [...tickets].sort((a, b) => {
    const [longA, longB] = [isLongWait(a, now), isLongWait(b, now)]
    if (longA !== longB) return longA ? -1 : 1
    const [x, y] = longA ? [0, 0] : [rank(a), rank(b)]
    return (x === y ? 0 : x < y ? -1 : 1) || a.since - b.since || a.pid - b.pid
  })
}

export interface WaitRow {
  project: string
  kind: string
  reason: WaitReason
  since: number
  turn: number | null
  est: number | null
  boosted: boolean
}
const KIND_ORDER = ['emulator', 'build', 'quick', 'test', 'worker', 'headless']

/**
 * The list of who is waiting. Each kind has its own queue, so numbering starts at 1 per kind.
 * Those who asked once without a ticket (only in the wait log) are listed last without a number.
 * So are tickets whose project share is used up: the scripts skip them and start the next one first.
 */
export function waitingRows(
  asked: readonly { project: string; kind: string; reason: WaitReason; since: number }[],
  tickets: readonly Ticket[],
  settings: Settings,
  projects: Readonly<Record<string, string>>,
  lastOkOf: (kind: string) => ReadonlyMap<string, number>,
  isReason: (text: string) => text is WaitReason,
  now: number
): WaitRow[] {
  const bare = (w: (typeof asked)[number]): WaitRow => ({ ...w, turn: null, est: null, boosted: false })
  if (settings.preset === 'current') return asked.map(bare)
  const rows: WaitRow[] = []
  for (const kind of new Set(tickets.map((t) => t.kind))) {
    const line = orderTickets(tickets.filter((t) => t.kind === kind), settings, projects, lastOkOf(kind), now)
    const ready = line.filter((t) => t.reason !== 'WAIT_PROJ')
    line.forEach((t) =>
      rows.push({
        project: t.project, kind, since: t.since, turn: ready.includes(t) ? ready.indexOf(t) + 1 : null, est: t.est,
        reason: isReason(t.reason) ? t.reason : (asked.find((w) => w.project === t.project && w.kind === kind)?.reason ?? 'WAIT_TURN'),
        // In first-come order a long wait is at the front anyway, so it is not marked.
        boosted: settings.preset !== 'fifo' && ready.includes(t) && isLongWait(t, now)
      })
    )
  }
  const inLine = new Set(rows.map((r) => `${r.project} ${r.kind}`))
  rows.push(...asked.filter((w) => !inLine.has(`${w.project} ${w.kind}`)).map(bare))
  const at = (kind: string) => (KIND_ORDER.includes(kind) ? KIND_ORDER.indexOf(kind) : KIND_ORDER.length)
  return rows.sort((a, b) => at(a.kind) - at(b.kind) || (a.turn ?? Infinity) - (b.turn ?? Infinity) || a.since - b.since)
}

export interface Hold {
  /** when the slot was given (seconds) */
  t: number
  kind: string
  project: string
  /** what was already in use then: pid text or simulator UDID */
  seen: string[]
  /** for a slot obtained by quick.py, its pid; when it ends the command has ended too */
  owner?: number | null
}
const HOLD_SECONDS = 90
/** queue/held.json: work that got a slot but whose process is not visible yet. */
export function parseHolds(text: string | null): Hold[] {
  if (text === null) return []
  let list: unknown
  try {
    list = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.filter(
    (h): h is Hold =>
      !!h && typeof h.t === 'number' && typeof h.kind === 'string' && typeof h.project === 'string' && Array.isArray(h.seen) && h.seen.every((x: unknown) => typeof x === 'string') &&
      (h.owner === undefined || h.owner === null || Number.isInteger(h.owner))
  )
}

/**
 * Reservations whose process is not visible yet. Each newly seen process releases one.
 * Match within the same project first; when either side has no project, the oldest reservation (like settle in ticket.py).
 */
export function pendingHolds(holds: readonly Hold[], kind: string, using: readonly { id: string; project: string | null }[], alive: (pid: number) => boolean, now: number): Hold[] {
  const claimed = new Set<string>()
  let left = holds.filter((h) => h.kind === kind && now - h.t >= 0 && now - h.t <= HOLD_SECONDS && (typeof h.owner !== 'number' || alive(h.owner))).sort((a, b) => a.t - b.t)
  for (const exact of [true, false]) {
    left = left.filter((h) => {
      const named = h.project !== '-' && !h.project.startsWith('bot:')
      const hit = using.find((u) => !h.seen.includes(u.id) && !claimed.has(u.id) && (exact ? u.project === h.project : !named || u.project === null))
      if (hit) claimed.add(hit.id)
      return !hit
    })
  }
  return left
}
