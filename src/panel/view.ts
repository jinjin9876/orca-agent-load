// Builds screen text from the state, following the design. Neither reads nor saves values.
import type { Lang } from '../i18n'
import { fmtMoment, fmtNum, rawNum } from '../i18n/format'
import { HEAVY, WORK_CPU } from '../config'
import type {
  AgentState, Group, Item, Job, ProcessKind, Section,
  Settings, Slot, SlotUser, Snapshot, Unit, Usage, WaitReason, WaitSummary, WorkKind
} from '../protocol'
import { nowTop, stuckBadge, waitTop } from './extras'
import { rangeNote, rangeRow, seriesLine, type Range, type SeriesView } from './series'
import { askDialog, controlBox, heldBanner, keyText, pickable, sameKey, type ControlState } from './controls'
import { info, tipBox, type HelpKey, type HelpState } from './help'
import { langBlock, type LangState } from './lang'
import { Html, html } from './html'
import { bundles, liftHeavy, type GroupRow, type HeavyState } from './heavy'
import { badge, bytes, CHAT, color, cut, dot, duration, GB, ICON, isFold, sameText, svg, useOwners } from './parts'
import { MAC, onboarding, type Onboard } from './onboard'
import { orderBlock, slotEditor, type OrderState } from './plan'
import { canRemove, setupBlock, type SetupPanelState } from './setup'
import { spaceTab, type SpaceState } from './space'
import { currentLang, T, useLang } from './tr'

export type Tab = 'now' | 'wait' | 'work' | 'space'
export type Metric = 'cpu' | 'memory' | 'gpu'
export type Filter = 'all' | 'working' | 'waiting'
export type Days = 1 | 3 | 7
/** selectable refresh intervals (seconds) */
export const INTERVALS = [1, 3, 5, 10, 30, 60, 600, 1800, 3600] as const
export type Interval = (typeof INTERVALS)[number]
const intervalText = (s: Interval) => (s < 60 ? T('common.seconds', { n: s }) : s < 3600 ? T('common.minutes', { n: s / 60 }) : T('common.hours', { n: s / 3600 }))
export interface Point {
  cpu: number | null
  gpu: number | null
  memory: number | null
}
export type SlotSettings = Pick<Settings, 'emulator' | 'build' | 'quick' | 'auto'>
export interface State extends ControlState, SetupPanelState, HelpState, OrderState, LangState {
  /** language of the screen text */
  lang: Lang
  now: number
  tab: Tab
  metric: Metric
  filter: Filter
  days: Days
  open: readonly string[]
  /** jobs expanded in the Jobs tab, remembered only while the panel is open */
  openJobs: readonly string[]
  every: Interval
  /** while changing slot counts, the edited values and those seen on opening */
  draft: { now: SlotSettings; was: SlotSettings } | null
  /** why saving failed, and where */
  saveError: { at: 'order' | 'slots'; text: string } | null
  snapshot: Snapshot | null
  /** why the last request failed as a whole */
  failed: string | null
  /** since when (ms) each value has been unreadable */
  failingSince: Readonly<Record<string, number>>
  history: readonly Point[]
  /** period of the line graphs; 1 hour if not set */
  range?: Range
  /** the record the worker collected (history.get); absent until received */
  series?: SeriesView | null
  /** values deciding which rows are pulled out of "other" */
  heavy: HeavyState
  waits: { days: Days; list: readonly WaitSummary[] } | null
  waitsFailed: boolean
  /** Storage tab state; absent means nothing read yet (panel/space.ts) */
  space?: SpaceState
}

/** Tables hold keys rather than text, resolved by T() when drawing (a language change redraws). */
const KIND: Record<ProcessKind, { label: string; icon: string }> = {
  agent: { label: 'common.agent', icon: `${CHAT} M8.5 10.5h.01 M12 10.5h.01 M15.5 10.5h.01` },
  emulator: { label: 'common.emulator', icon: 'M7.5 2.5h9v19h-9z M11 18.5h2' },
  simulator: {
    label: 'common.simulator',
    icon: 'M8 2.5h8a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 20V4A1.5 1.5 0 0 1 8 2.5z M10.5 5h3'
  },
  build: { label: 'common.build', icon: 'M3.5 7.5 12 3.5l8.5 4-8.5 4z M3.5 7.5v9l8.5 4 8.5-4v-9 M12 11.5v9' },
  test: { label: 'common.test', icon: 'M3 4.5h18v12H3z M8 20h8 M9 10.5l2 2 4-4' },
  other: { label: 'common.other', icon: ICON.dots }
}
const SECTION: Record<Section, { label: string; icon: string }> = {
  chat: { label: 'common.chat', icon: ICON.chat },
  worker: { label: 'common.worker', icon: ICON.chip },
  auto: { label: 'common.auto', icon: ICON.clock },
  other: { label: '', icon: ICON.dots },
  unknown: { label: '', icon: ICON.dots }
}
const STATE: Record<AgentState, { label: string; icon: string; tone: string }> = {
  working: { label: 'common.state.working', icon: ICON.run, tone: 'good' },
  waiting: { label: 'common.state.waiting', icon: ICON.ask, tone: 'warn' },
  done: { label: 'common.state.done', icon: ICON.ok, tone: '' }
}
const REASON: Record<WaitReason, { label: string; icon: string }> = {
  WAIT_COUNT: { label: 'wait.reason.WAIT_COUNT', icon: ICON.seats },
  WAIT_LOAD: { label: 'wait.reason.WAIT_LOAD', icon: ICON.gauge },
  WAIT_PROJ: { label: 'wait.reason.WAIT_PROJ', icon: ICON.seats },
  WAIT_QUICK: { label: 'wait.reason.WAIT_QUICK', icon: ICON.quick },
  WAIT_MEM: { label: 'wait.reason.WAIT_MEM', icon: ICON.gauge },
  WAIT_TURN: { label: 'wait.reason.WAIT_TURN', icon: ICON.clock },
  HOLD_USAGE: { label: 'wait.reason.HOLD_USAGE', icon: ICON.week }
}
const WAIT_KIND: Record<string, string> = {
  emulator: 'wait.kind.emulator',
  build: 'wait.kind.build',
  test: 'wait.kind.test',
  worker: 'wait.kind.worker',
  headless: 'wait.kind.headless',
  quick: 'wait.kind.quick'
}
const JOB_TYPE: Record<Job['type'], string> = {
  chat: 'common.chat', worker: 'common.worker', auto: 'common.auto', build: 'common.build', test: 'common.test', process: 'work.type.process'
}

const fixed = (value: number, digits: number) => (Number(value.toFixed(digits)) === 0 ? '0' : fmtNum(currentLang(), value, digits))
export { duration }
const minutesText = (minutes: number) => {
  const rest = minutes % 60
  return minutes < 60 ? duration(minutes * 60_000) : T('common.hours', { n: Math.floor(minutes / 60) }) + (rest ? ` ${T('common.minutes', { n: rest })}` : '')
}
const percent = (s: Snapshot) => (s.cpu ? `CPU ${Math.round((s.cpu.used / s.cores) * 100)}%` : '')

export function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 2) return T('common.ago.now')
  return T('common.ago.past', { time: seconds < 60 ? T('common.seconds', { n: seconds }) : duration(seconds * 1000) })
}
/** 15:47:51 */
export function clock(ms: number): string {
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

interface Choice<T> {
  value: T
  label: string
}
function segmented<T extends string | number>(act: string, label: string, choices: readonly Choice<T>[], now: T): Html {
  return html`<div class="seg" role="radiogroup" aria-label="${label}">${choices.map(
    (c) => html`<button type="button" role="radio" data-k="${act}:${c.value}" data-act="${act}" data-value="${c.value}" aria-checked="${String(c.value === now)}" tabindex="${c.value === now ? 0 : -1}">${c.label}</button>`
  )}</div>`
}

function header(s: State, away: boolean): Html {
  const snap = s.snapshot
  // off macOS it is normal to have no values, so no "unknown" badge (the hint line below gives the reason)
  const badge =
    away && !s.failed
      ? html``
      : s.failed || (snap && !snap.cpu)
        ? html`${svg(ICON.bad, 14, 'bold bad')}${T('now.head.unknown')}`
        : !snap
          ? html`${svg(ICON.wait, 14, 'bold spin')}${T('now.head.checking')}`
          : snap.cpu!.busy
            ? html`${svg(ICON.busy, 14, 'bold warn')}${T('now.head.busy')}<span>· ${percent(snap)}</span>`
            : html`${svg(ICON.ok, 14, 'bold good')}${T('now.head.free')}<span>· ${percent(snap)}</span>`
  const read = s.snapshot ? T('now.head.refreshAt', { time: clock(s.snapshot.at) }) : T('now.head.refresh')
  // No time text that changes by itself in the header; the read time is in the refresh button's tooltip.
  return html`<header data-k="header"><div class="status" role="status">${badge}</div><div class="fresh"><select class="pick" data-k="every" data-act="every" data-now="${s.every}" aria-label="${T('now.head.every')}" title="${T('now.head.every')}">${INTERVALS.map(
    (i) => html`<option value="${i}" ${i === s.every && html`selected`}>${intervalText(i)}</option>`
  )}</select><button type="button" data-k="refresh" data-act="refresh" aria-label="${T('now.head.refresh')}" title="${read}">${svg(ICON.refresh, 14)}</button>${langBlock(s)}</div></header>`
}

const TABS: readonly Choice<Tab>[] = [
  { value: 'now', label: 'common.tab.now' },
  { value: 'wait', label: 'common.tab.wait' },
  { value: 'work', label: 'common.tab.work' },
  { value: 'space', label: 'space.panel.tab' }
]
function tabs(s: State): Html {
  const waiting = s.snapshot?.waiting.length ?? 0
  return html`<nav data-k="tabs" role="tablist" aria-label="${T('common.tab.label')}">${TABS.map(
    (t) => html`<button type="button" role="tab" id="tab-${t.value}" data-k="tab:${t.value}" data-act="tab" data-value="${t.value}" aria-controls="view" aria-selected="${String(t.value === s.tab)}" tabindex="${t.value === s.tab ? 0 : -1}">${T(t.label)}${
      t.value === 'wait' && waiting > 0 && html`<b aria-label="${T('common.tab.waiting', { n: waiting })}">${waiting}</b>`
    }</button>`
  )}</nav>`
}

/** a box reporting unread values at once */
function problems(s: State): Html | null {
  const list = s.snapshot?.errors ?? []
  if (!s.failed && !list.length) return null
  // if only partly unread, count up to the read time: with a long interval nothing was retried after that
  const until = s.failed || !s.snapshot ? s.now : s.snapshot.at
  const since = (source: string) => {
    const ms = until - (s.failingSince[source] ?? until)
    return ms < 60_000 ? null : duration(ms)
  }
  const text = s.failed
    ? T(since('') === null ? 'common.problem.failed' : 'common.problem.failedFor', { time: since('') ?? '', reason: s.failed }) + (s.snapshot ? ` ${T('common.problem.stale')}` : '')
    : `${list.map((e) => T(since(e.source) === null ? 'common.problem.source' : 'common.problem.sourceFor', { source: e.source, time: since(e.source) ?? '', reason: e.message })).join(' ')} ${T('common.problem.rest')}`
  return html`<div data-k="problems" class="box error" role="alert">${svg(ICON.bad, 16, 'bold bad')}<div><span class="name">${T('common.problem.title')}</span><span class="dim">${text}</span></div><button type="button" data-k="retry" data-act="refresh">${T('common.problem.retry')}</button></div>`
}

function sparkline(s: State, key: Metric, cap: number, label: string): Html {
  const points = s.history.filter((p) => p[key] !== null)
  // horizontal is read order, vertical a scale from 0 to the total, leaving 1 above and below
  const line = points.map((p, i) => `${((i / (points.length - 1)) * 100).toFixed(1)},${(23 - (Math.min(p[key]!, cap) / cap) * 22).toFixed(1)}`)
  return html`<svg class="line" viewBox="0 0 100 24" preserveAspectRatio="none" role="img" aria-label="${label}"><line x1="0" y1="23.5" x2="100" y2="23.5" vector-effect="non-scaling-stroke"></line>${
    points.length > 1 && html`<polyline points="${line.join(' ')}" vector-effect="non-scaling-stroke"></polyline>`
  }</svg>`
}

function tile(s: State, key: Metric, label: string, cap: string, capValue: number, value: string | null): Html {
  const body = !s.snapshot
    ? html`<span class="num"><span class="sk" style="width:56px;height:20px"></span></span><span class="line sk"></span>`
    : html`<span class="num">${value ?? html`— <span class="small">${T('common.unread')}</span>`}</span>${seriesLine(s, key, capValue, T('now.tiles.history', { name: label })) ?? sparkline(s, key, capValue, T('now.tiles.history', { name: label }))}`
  return html`<div class="card tile"><span class="label small dim">${label}</span>${s.snapshot && html`<span class="cap small dim e">${cap}</span>`}${body}</div>`
}

/** so a bot using anything at all does not show as 0 */
const tiny = (value: number, half: number) => value > 0 && value < half
const unitOf: Record<Metric, (u: Usage) => string> = {
  cpu: (u) => (tiny(u.cpu, 0.05) ? T('common.coresUnder') : T('common.cores', { n: fixed(u.cpu, 1) })),
  memory: (u) => T('common.gb', { n: u.memory >= GB * 0.05 ? fmtNum(currentLang(), u.memory / GB, 1) : '0' }),
  gpu: (u) => (u.gpu === null ? '–' : tiny(u.gpu, 0.5) ? T('common.percentUnder') : `${fixed(u.gpu, 0)}%`)
}

/**
 * keys: keys of value names (compared with worker-made names and the text of every language). Non-key names such as 'CPU' are
 * compared as is.
 */
const failedSource = (snap: Snapshot, ...keys: string[]) => snap.errors.some((e) => keys.some((key) => (key.includes('.') ? sameText(e.source, key) : e.source === key)))
/** Are there per-bot values of the chosen metric. If the process list is unread, any metric is unknown rather than 0. */
const hasMetric = (snap: Snapshot, metric: Metric): boolean =>
  snap.cpu !== null && (metric !== 'gpu' || snap.groups.every((g) => g.gpu !== null))
const valueText = (s: State, u: Usage): string =>
  s.snapshot && !hasMetric(s.snapshot, s.metric) ? '–' : unitOf[s.metric](u)

/** description of the "other" row: the two largest with values, and the number of others using noticeably */
function etcTask(etc: Group, metric: Metric): string {
  if (etc[metric] === null) return T('common.unread')
  const least = { cpu: 0.05, memory: 50 * 1024 ** 2, gpu: 0.5 }[metric]
  const list = bundles(etc).filter((b) => (b[metric] ?? 0) >= least).sort((a, b) => (b[metric] ?? 0) - (a[metric] ?? 0))
  const value = (u: Usage) => (metric === 'cpu' ? fixed(u.cpu, 1) : metric === 'memory' ? bytes(u.memory) : `${fixed(u.gpu ?? 0, 0)}%`)
  if (!list.length) return T('now.task.etcNone')
  const top = list.slice(0, 2).map((b) => `${b.name} ${value(b)}`).join(', ')
  return list.length > 2 ? T('now.task.etcMore', { list: top, n: list.length - 2 }) : top
}

/** At most this many owner rows (not counting "other" and rows pulled out of it); the rest fold into one "other projects" row. */
const OWNER_ROWS = 8
const FOLD_ID = 'fold'
/**
 * list is by the chosen metric, largest first ("other" last). Beyond OWNER_ROWS owners, keep the largest and merge the rest into
 * one row before "other". The folded row's values are the sum (GPU unknown if any is), and its units are merged so expanding
 * shows them all and they can be controlled.
 */
export function foldRows(list: readonly GroupRow[], metric: Metric = 'cpu'): GroupRow[] {
  const owners = list.filter((g) => g.id !== 'etc' && !g.id.startsWith('heavy:'))
  if (owners.length <= OWNER_ROWS) return [...list]
  const rest = owners.slice(OWNER_ROWS)
  const gpu = rest.some((g) => g.gpu === null) ? null : rest.reduce((n, g) => n + (g.gpu ?? 0), 0)
  const fold: GroupRow = {
    id: FOLD_ID, name: T('common.otherProjects', { n: rest.length }), cpu: rest.reduce((n, g) => n + g.cpu, 0), memory: rest.reduce((n, g) => n + g.memory, 0), gpu,
    units: rest.flatMap((g) => g.units), folded: rest.map((g) => g.name)
  }
  const kept = list.filter((g) => !rest.includes(g))
  const at = kept.findIndex((g) => g.id === 'etc')
  void metric
  return at < 0 ? [...kept, fold] : [...kept.slice(0, at), fold, ...kept.slice(at)]
}

/** the line under a bot name */
export function groupTask(g: GroupRow, metric: Metric = 'cpu'): string {
  if (g.about) return g.about
  if (g.folded) return g.folded.length > 2 ? T('now.task.etcMore', { list: g.folded.slice(0, 2).join(', '), n: g.folded.length - 2 }) : g.folded.join(', ')
  if (g.id === 'etc') return etcTask(g, metric)
  const named = (u: Unit) => (u.section === 'chat' ? (u.doing ?? T('common.chat')) : u.name)
  const asking = g.units.find((u) => u.state === 'waiting')
  if (asking) return T('now.task.asking', { name: named(asking) })
  const working = g.units.filter((u) => u.state === 'working').sort((a, b) => b.cpu - a.cpu)
  if (working.length) return working.length > 1 ? T('now.task.more', { name: named(working[0]), n: working.length - 1 }) : named(working[0])
  const heavy = g.units.flatMap((u) => u.items).find((i) => i.kind !== 'other' && i.kind !== 'agent' && i.cpu >= 0.05)
  return heavy?.name ?? T('now.task.idle')
}

/** With a unit it is a pressable row; pressing opens the button box below. */
function process(s: State, item: Item, unit: Unit | null): Html {
  const kind = KIND[item.kind]
  const name = item.count > 1 && !isFold(item.name) ? T('now.proc.count', { name: item.name, n: item.count }) : item.name
  const key = unit && pickable(unit, item) ? { unit: unit.id, kind: item.kind, name: item.name } : null
  const open = sameKey(s.picked, key)
  const cells = html`<span>${key && svg(open ? ICON.opened : ICON.closed, 12, 'bold')}${svg(kind.icon, 14, '', T(kind.label))}${cut(name)}${
    item.held === 'pause' ? badge(PAUSED, T('now.proc.paused'), 'warn', false, T('now.proc.pausedTip'))
    : item.held === 'lower' ? badge(ICON.yield, T('now.proc.lowered'), '', false, T('now.proc.loweredTip'))
    : item.yielding && badge(ICON.yield, T('now.proc.yielding'), '', false, T('now.proc.yieldingTip'))
  }${stuckBadge(s.snapshot, unit, item)}${
    item.guess && badge(ICON.ask, T('common.guess'), '', false, T('common.guessTip'))
  }</span><span>${itemUse(s.metric, item)}</span><span>${item.count ? bytes(item.memory) : '–'}</span><span class="dim">${
    item.count ? duration(s.snapshot!.at - item.startedAt) : '–'
  }</span>`
  if (!key) return html`<div class="cols proc">${cells}</div>`
  const value = keyText(key)
  return html`<button type="button" class="cols proc" data-k="proc:${value}" data-act="proc" data-value="${value}" aria-expanded="${String(open)}">${cells}</button>${open && controlBox(s, key)}`
}
const PAUSED = 'M9 6v12 M15 6v12'

/** values that fit in narrow table cells */
function itemUse(metric: Metric, item: Item): string {
  if (metric !== 'gpu') return tiny(item.cpu, 0.05) ? '<0.1' : fixed(item.cpu, 1)
  if (item.gpu === null) return '–'
  return tiny(item.gpu, 0.5) ? '<1%' : `${fixed(item.gpu, 0)}%`
}

function unitBlock(s: State, g: GroupRow, u: Unit): Html {
  const section = SECTION[u.section]
  const named = g.id === 'etc' || g.about !== undefined || g.folded !== undefined
  const title = u.section === 'chat' && !named ? T('common.chat') : u.name
  const sub = u.section === 'chat' && !named ? u.doing : [section.label && T(section.label), u.doing].filter(Boolean).join(' · ')
  const state = u.state && u.section !== 'chat' && u.section !== 'auto' ? STATE[u.state] : null
  return html`<div class="unit" data-k="unit:${u.id}" role="group" aria-label="${section.label && T(section.label)} ${title}"><div class="unit-head">${svg(section.icon, 12, 'bold')}<div><div class="unit-title">${cut(title)}${
    state && badge(state.icon, T(state.label), state.tone)
  }</div>${sub && cut(sub, 'small dim')}</div><span class="small dim">${valueText(s, u)}</span></div>${u.items.map((i) => process(s, i, g.about === undefined ? u : null))}</div>`
}

/** values for the first-run hint; built only with a snapshot, so nothing is claimed missing before reading */
export function hintsOf(snap: Snapshot | null): Onboard[] {
  if (!snap) return []
  return onboarding({
    // an old worker sends no platform and repos: assume macOS and do not say there are no projects
    platform: snap.platform ?? MAC,
    repos: snap.repos ?? 1,
    installed: snap.schedule.installed !== false,
    hookOn: snap.setup.hook === 'on' && canRemove(snap.setup),
    tasks: snap.jobs.length
  })
}
const hasHint = (hints: readonly Onboard[], key: string) => hints.some((h) => h.key === key)
/** a line of explanation, not an error box (no role either, so it is not confused with the unread box) */
const hintLine = (key: string): Html => html`<p class="note small dim" data-k="onboard:${key}">${svg(ICON.info, 12)}<span>${T(key)}</span></p>`

function nowTab(s: State, hints: readonly Onboard[]): Html {
  const snap = s.snapshot
  const stale = s.failed && snap
  const tiles = html`<div class="sec first"><div class="head"><h2>${T('now.tiles.title')}</h2><span>${stale ? T('now.tiles.stale', { ago: ago(s.now - snap.at) }) : rangeNote(s)}</span></div>${rangeRow(s)}<div class="cards">${[
    tile(s, 'cpu', 'CPU', snap ? `/ ${T('common.cores', { n: snap.cores })}` : '', snap?.cores ?? 1, snap?.cpu ? fixed(snap.cpu.used, 1) : null),
    tile(s, 'gpu', 'GPU', T('now.tiles.usage'), 100, snap && snap.gpu !== null ? `${Math.round(snap.gpu)}%` : null),
    tile(s, 'memory', T('common.metric.memory'), snap?.memory ? `/ ${T('common.gb', { n: Math.round(snap.memory.total / GB) })}` : '', snap?.memory?.total ?? 1, snap?.memory ? fmtNum(currentLang(), snap.memory.used / GB, 1) : null)
  ]}</div></div>`
  const picker = segmented<Metric>('metric', T('now.metric.label'), [
    { value: 'cpu', label: 'CPU' },
    { value: 'memory', label: T('common.metric.memory') },
    { value: 'gpu', label: 'GPU' }
  ], s.metric)
  const head = html`<div class="head"><h2>${T('now.who.title')}</h2>${picker}</div>`
  if (!snap) {
    return html`${tiles}<div class="sec who">${head}<div><div class="sk" style="height:10px"></div><div class="legend small dim"><span>${T('now.who.loading')}</span></div></div></div><ul class="rows" aria-hidden="true">${[
      104, 86, 122, 88
    ].map((w) => html`<li class="row"><span class="sk" style="width:8px;height:8px;border-radius:50%;margin-left:20px"></span><span class="who-name" style="gap:6px"><span class="sk" style="width:${w}px;height:11px"></span><span class="sk" style="width:${w + 44}px;height:9px"></span></span><span class="sk" style="width:40px;height:11px"></span></li>`)}</ul>`
  }

  const k = s.metric
  const value = (u: Usage) => u[k] ?? 0
  const list = foldRows(liftHeavy(snap.groups, s.heavy.shown[k], k, s.heavy.known).sort((a, b) => Number(a.id === 'etc') - Number(b.id === 'etc') || value(b) - value(a)), k)
  const sum = list.reduce((total, g) => total + value(g), 0)
  // Shared memory is counted more than once, so the whole bar length is fitted to the whole-Mac value.
  const cap = k === 'cpu' ? snap.cores : k === 'gpu' ? 100 : (snap.memory?.total ?? Math.max(sum, 1))
  const used = k === 'cpu' ? (snap.cpu?.used ?? sum) : k === 'memory' ? (snap.memory?.used ?? sum) : sum
  const scale = k === 'memory' && sum > 0 ? used / sum : 1
  const text = (n: number) => unitOf[k]({ cpu: n, memory: n, gpu: n })
  const known = hasMetric(snap, k)
  const label = k === 'memory' ? T('common.metric.memory') : k.toUpperCase()
  // Without the whole-Mac value, show only per-bot values; do not invent the total and remainder.
  const noTotal = k === 'memory' && !snap.memory
  const parts = known ? list.filter((g) => value(g) > 0) : []
  let before = 0
  const bar = html`<div><div class="bar" role="img" aria-label="${T('now.bar.label', { metric: label, parts: parts.map((g) => `${g.name} ${unitOf[k](g)}`).join(', ') })}">${parts.map((g) => {
    const right = before > sum / 2
    before += value(g)
    return html`<i class="part" data-k="part:${g.id}" style="${color(g.id)};flex:${(value(g) * scale).toFixed(4)} 1 0px"><span class="tip ${right && 'right'}">${dot(g)} <b>${g.name}</b><br /><span class="dim">${unitOf[k](g)}${!noTotal && ` · ${T('now.bar.share', { n: Math.round(((value(g) * scale) / cap) * 100) })}`}</span></span></i>`
  })}<i style="flex:${(parts.length ? Math.max(0, cap - used) : 1).toFixed(4)} 1 0px"></i></div><div class="legend small dim"><span>${
    !known ? T('now.bar.botUnread', { metric: label }) : noTotal ? T('now.bar.totalUnread') : `${text(used)} / ${{ cpu: T('common.cores', { n: cap }), memory: T('common.gb', { n: Math.round(cap / GB) }), gpu: '100%' }[k]} ${stale ? `· ${ago(s.now - snap.at)}` : T('now.bar.inUse')}`
  }</span>${known && !noTotal && html`<span>${T('now.bar.left', { value: text(Math.max(0, cap - used)) })}</span>`}</div></div>`
  const note = k === 'gpu' ? T('now.note.gpu') : k === 'memory' ? T('now.note.memory') : null

  const rows = list.map((g) => {
    const open = s.open.includes(g.id)
    const task = snap.cpu ? groupTask(g, k) : T('common.unread')
    return html`<li data-k="group:${g.id}" class="${open && 'open'}" style="${color(g.id)}"><button type="button" class="row" data-k="row:${g.id}" data-act="row" data-value="${g.id}" aria-expanded="${String(open)}">${svg(open ? ICON.opened : ICON.closed, 12, 'bold')}${dot(g)}<span class="who-name"><span class="e name">${g.name}</span>${cut(task, 'dim')}</span><span class="val"><span>${valueText(s, g)}</span><span class="mini"><i style="width:${Math.min(100, (value(g) / cap) * 100).toFixed(1)}%"></i></span></span></button>${
      open && html`<div class="detail">${
        g.units.length
          ? html`<div class="cols small dim"><span>${T('now.rows.process')}</span><span>${k === 'gpu' ? 'GPU' : 'CPU'}</span><span>${T('common.metric.memory')}</span><span>${T('now.rows.runtime')}</span></div>${g.units.map((u) => unitBlock(s, g, u))}`
          : html`<p class="dim">${snap.cpu ? T('now.rows.none') : T('common.processesUnread')}</p>`
      }</div>`
    }</li>`
  })
  return html`<div class="${stale && 'stale'}">${nowTop(snap)}${tiles}<div class="sec who">${head}${bar}${note && html`<p class="note small dim">${svg(ICON.info, 12)}${note}</p>`}${hasHint(hints, 'now.onboard.repos') && hintLine('now.onboard.repos')}</div><ul class="rows" aria-label="${T('now.rows.label')}">${rows}</ul></div>`
}

const SLOT: Record<Slot['kind'], string> = { emulator: 'common.emulator', build: 'common.build', quick: 'common.quick', test: 'common.test' }
const userName = (u: SlotUser) =>
  u.starting ? html`<span class="e dim" title="${T('wait.slot.starting', { name: u.name })}">${u.name}</span>` : cut(u.name)
/** those of one bot are merged into one line with a count */
function tally(users: readonly SlotUser[]): Html[] {
  const rows = new Map<string, { user: SlotUser; count: number }>()
  for (const user of users) {
    const key = `${user.id} ${user.name} ${user.starting} ${user.guess}`
    rows.set(key, { user, count: (rows.get(key)?.count ?? 0) + 1 })
  }
  return [...rows.values()].map(({ user, count }) => html`<li>${dot(user)}${userName(user)}${count > 1 && html`<span class="count">${T('wait.slot.count', { n: count })}</span>`}${
    user.guess && badge(ICON.ask, T('common.guess'), '', false, T('common.guessTip'))
  }</li>`)
}
/** busy: is the Mac busy. The screen test limit applies only when busy. */
function slotCard(s: HelpState, slot: Slot, busy: boolean): Html {
  const head = html`<div class="slot-head"><span class="e small dim">${T(SLOT[slot.kind])}</span>${info(s, slot.kind)}</div>`
  if (!slot.users) {
    return html`<div class="card slot" data-k="slot:${slot.kind}">${head}<div class="num">—<span> / ${slot.max}</span></div><div class="mark small">${svg(ICON.bad, 12, 'bold bad')}${cut(T('common.unread'))}</div></div>`
  }
  const users = slot.users
  const used = users.length
  const left = slot.max - used
  const lowered = slot.max < slot.set
  const mark =
    slot.kind === 'test' && !busy ? html`${svg(ICON.ok, 12, 'bold good')}${cut(T('wait.slot.noLimit'))}`
    : slot.max === 0 ? html`${svg(ICON.empty, 12, 'bold')}${cut(T('wait.slot.unused'))}`
    : lowered ? html`${svg(ICON.gauge, 12, 'bold warn')}<span title="${T('wait.slot.loweredTip')}">${T('wait.slot.lowered', { set: slot.set, max: slot.max })}<br /><span class="dim">${T('wait.slot.loweredWhy')}</span></span>`
    : left <= 0 ? html`${svg(ICON.busy, 12, 'bold warn')}${cut(T('wait.slot.full'))}`
    : used === 0 && slot.max === 1 ? html`${svg(ICON.empty, 12, 'bold')}${cut(T('wait.slot.empty'))}`
    : html`${svg(ICON.ok, 12, 'bold good')}${cut(T('wait.slot.left', { n: left }))}`
  return html`<div class="card slot" data-k="slot:${slot.kind}">${head}<div class="num">${used}<span> / ${slot.max}</span></div>${
    used > 0 && html`<ul class="users small" aria-label="${T('wait.slot.users')}">${slot.kind === 'test' ? tally(users) : users.map((u) => html`<li>${dot(u)}${userName(u)}</li>`)}</ul>`
  }<div class="mark small">${mark}</div></div>`
}

const WORK: Record<WorkKind, string> = { godot: 'wait.heavy.godot', video: 'wait.heavy.video', daemon: 'wait.heavy.daemon' }
/** Heavy work without slots: only counts and owners, no maximum. */
function heavyBlock(s: HelpState, snap: Snapshot): Html {
  const list = snap.heavyWork?.filter((w) => w.users.length) ?? []
  const body = !snap.heavyWork
    ? html`<p class="dim">${T('common.processesUnread')}</p>`
    : list.length
      ? html`<ul class="works">${list.map((w) => html`<li><div><span class="e">${T(WORK[w.kind])}</span><b>${T('wait.heavy.count', { n: w.users.length })}</b></div><ul class="users small" aria-label="${T('wait.heavy.owners', { name: T(WORK[w.kind]) })}">${tally(w.users)}</ul></li>`)}</ul>`
      : html`<p class="dim">${T('wait.heavy.none')}</p>`
  return html`<div class="sec" data-k="heavy">${titled(s, 'heavy', T('wait.heavy.title'))}<p class="small dim">${T('wait.heavy.about', { cpu: rawNum(currentLang(), WORK_CPU), memory: rawNum(currentLang(), HEAVY.memory / GB), gpu: HEAVY.gpu })}</p>${body}</div>`
}

/** title line with (i); more goes on the right */
const titled = (s: HelpState, key: HelpKey, title: string, more: Html | false = false): Html =>
  html`<div class="head"><div class="title"><h2>${title}</h2>${info(s, key)}</div>${more}</div>`

function waitTab(s: State, hints: readonly Onboard[]): Html {
  const snap = s.snapshot
  const days = segmented<Days>('days', T('wait.days.label'), [
    { value: 1, label: T('wait.days.today') },
    { value: 3, label: T('wait.days.n', { n: 3 }) },
    { value: 7, label: T('wait.days.n', { n: 7 }) }
  ], s.days)
  if (!snap) {
    return html`<div class="sec first"><div class="head"><h2>${T('wait.seats.title')}</h2></div><div class="cards pair">${Object.values(SLOT).map(
      (n) => html`<div class="card slot"><div class="small dim">${T(n)}</div><span class="sk" style="width:48px;height:20px"></span><span class="sk" style="height:18px"></span></div>`
    )}</div></div>`
  }
  const why = (w: Snapshot['waiting'][number]) => {
    const slot = snap.slots.find((x) => x.kind === w.kind)
    if (w.reason === 'WAIT_COUNT' && slot?.users) return ` · ${slot.users.length} / ${slot.max}`
    return w.reason === 'WAIT_LOAD' && snap.cpu ? ` · ${percent(snap)}` : ''
  }
  // a Mac without the check tool gets only the line saying to turn on slot sharing (an old worker not sending installed counts as
  // present)
  const installed = snap.schedule.installed !== false
  const bare = !installed && !snap.hasWaitLog
  const noLog = html`<p class="dim" style="padding:4px 12px 12px">${failedSource(snap, 'common.source.waitLog') ? T('wait.log.unread') : hasHint(hints, 'wait.log.setup') ? T('wait.log.setup') : T('wait.log.none')}</p>`
  const now = !snap.hasWaitLog ? noLog : snap.waiting.length
    ? html`<ul class="rows" aria-label="${T('wait.now.label')}">${snap.waiting.map(
        (w) => html`<li class="wait">${w.turn === null ? dot(w.bot) : html`<span class="turn ${w.turn === 1 && 'next'}" aria-label="${T('wait.now.turn', { n: w.turn })}">${w.turn}</span>`}<div><span class="who-waits">${w.turn !== null && dot(w.bot)}<span class="e name">${w.bot.name}</span>${
          w.boosted && badge(ICON.first, T('wait.now.boosted'), 'warn', false, T('wait.now.boostedTip'))
        }</span>${cut((w.turn === 1 ? `${T('wait.now.next')} · ` : '') + T(WAIT_KIND[w.kind] ?? 'wait.kind.other'))}${w.turn === null
          ? html`<span class="why">${svg(REASON[w.reason].icon, 12)}${cut(T(REASON[w.reason].label) + why(w))}</span>`
          : html`<span class="why">${svg(ICON.clock, 12)}${cut((w.est === null ? T('wait.now.estUnknown') : T('wait.now.est', { time: minutesText(w.est) })) + (w.turn === 1 && w.reason !== 'WAIT_TURN' ? ` · ${T(REASON[w.reason].label)}${why(w)}` : ''))}</span>`
        }</div><div class="how"><b>${duration(snap.at - w.since)}</b><span class="small dim">${T('wait.now.waited')}</span></div></li>`
      )}</ul>`
    : html`<div class="box">${svg(ICON.ok, 16, 'bold good')}<div><span class="name">${T('wait.now.none')}</span><span class="dim">${
        // the screen test limit does not apply when idle
        snap.slots.every((x) => x.kind === 'test' || x.max === 0 || (x.users && x.users.length < x.max)) && !snap.cpu?.busy
          ? T('wait.now.noneFree')
          : T('wait.now.noneQueue')
      }</span></div></div>`

  const lines = new Set(snap.waiting.filter((w) => w.turn !== null).map((w) => w.kind)).size
  const howMany = `${lines > 1 ? `${T('wait.now.orderEach')} · ` : lines ? `${T('wait.now.order')} · ` : ''}${T('wait.now.places', { n: snap.waiting.length })}`
  const test = snap.slots.find((x) => x.kind === 'test')
  const slots = !installed ? null : s.draft
    ? slotEditor(s, snap)
    : html`<div class="sec seats" data-k="seats">${titled(s, 'seats', T('wait.seats.title'), html`<button type="button" class="plain" data-k="slots:edit" data-act="slots" data-value="edit" ${snap.schedule.locked && html`disabled`}>${svg(ICON.sliders, 12, 'bold')}${T('wait.seats.edit')}</button>`)}<div class="cards pair">${snap.slots.map((x) => slotCard(s, x, snap.cpu?.busy === true))}</div>${
        test && html`<p class="note small dim">${svg(ICON.note, 12, 'bold')}<span>${T('wait.seats.testNote', { n: test.max })}</span></p>`
      }<p class="note small dim">${svg(ICON.note, 12, 'bold')}<span>${T('wait.seats.workerNote')}</span></p></div>`

  const list = s.waits?.days === s.days ? s.waits.list : null
  const longest = Math.max(1, ...(list ?? []).map((w) => w.totalMinutes))
  const from = new Date(s.now)
  from.setHours(0, 0, 0, 0)
  from.setDate(from.getDate() - (s.days - 1))
  // for a period starting before the record's first line, say since when the record exists
  const since = snap.waitLogSince ?? null
  const note = `${T('wait.long.note')}${since !== null && from.getTime() < since ? ` · ${T('wait.long.since', { date: moment(since) })}` : ''}`
  const long = !snap.hasWaitLog ? noLog : list?.length
    ? html`<ul style="padding-bottom:8px" aria-label="${T('wait.long.title')}">${list.map(
        (w) => html`<li class="long" style="${color(w.bot.id)}"><span>${dot(w.bot)}${cut(w.bot.name)}</span><span class="meter" aria-hidden="true"><i style="width:${((w.totalMinutes / longest) * 100).toFixed(1)}%"></i></span><span><b>${minutesText(w.totalMinutes)}</b><span class="small dim">${T('wait.long.max', { time: minutesText(w.maxMinutes), n: w.count })}</span></span></li>`
      )}</ul>`
    : html`<p class="dim" style="padding:4px 12px 12px">${list ? T('wait.long.empty') : s.waitsFailed ? T('wait.log.unread') : T('common.loading')}</p>`
  const old = s.waitsFailed && list && html`<p class="small dim">${T('wait.long.old')}</p>`
  // placed at the top only without the tool
  const first = !installed || snap.setup.tools === 'missing'
  const setup = setupBlock(s, snap, first, hasHint(hints, 'setup.panel.removeFirst'))
  // Each box has data-k; without it, when the list becomes a box the later ones are recreated and focus and open help are lost.
  return html`<div class="${s.failed && 'stale'}" data-k="wait">${waitTop(snap)}${first && setup}${installed && orderBlock(s, snap)}${slots}${heavyBlock(s, snap)}<div class="sec" data-k="waiting">${titled(s, 'waiting', T('wait.now.title'), snap.hasWaitLog && html`<span>${howMany}</span>`)}</div><div data-k="waiting-list">${now}</div>${!bare && html`<div class="sec" data-k="long" style="gap:2px">${titled(s, 'long', T('wait.long.title'), days)}<p class="small dim">${note}</p>${old}</div><div data-k="long-list">${long}</div>`}${!first && setup}</div>`
}

/** 12/4 18:03 */
const moment = (ms: number) => fmtMoment(currentLang(), ms)

/** the expanded box; missing values drop their lines */
function jobDetail(j: Job): Html {
  const d = j.detail
  const facts: [string, string | null][] = [
    [T('work.fact.title'), d.title],
    [T('work.fact.botKind'), `${j.bot.name} · ${T(JOB_TYPE[j.type])}`],
    [T('work.fact.state'), T(j.state === 'done' ? 'work.fact.stateDone' : 'work.fact.stateSince', { state: T(STATE[j.state].label), time: moment(j.since) })],
    [T('work.fact.folder'), d.folder],
    [T('work.fact.branch'), d.branch],
    [T('work.fact.progress'), j.progress && j.progress.title !== j.title ? j.progress.title : null],
    [T(j.id.startsWith('agent:') ? 'work.fact.folderUse' : 'work.fact.use'), d.cpu === null || d.memory === null ? null : `${unitOf.cpu({ cpu: d.cpu, memory: d.memory, gpu: null })} · ${bytes(d.memory)}`]
  ]
  return html`<div class="detail" data-k="detail:${j.id}">${
    d.text !== null && html`<div class="small dim">${T('work.detail.said')}</div><div class="said">${d.text}</div>`
  }<dl class="facts small">${facts.map(([name, value]) => value !== null && html`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl></div>`
}

function workTab(s: State, hints: readonly Onboard[]): Html {
  const jobs = s.snapshot?.jobs ?? []
  const count = (state: AgentState) => jobs.filter((j) => j.state === state).length
  const picker = segmented<Filter>('filter', T('work.filter.label'), [
    { value: 'all', label: T('work.filter.all', { n: jobs.length }) },
    { value: 'working', label: T('work.filter.working', { n: count('working') }) },
    { value: 'waiting', label: T('work.filter.waiting', { n: count('waiting') }) }
  ], s.filter)
  const shown = jobs.filter((j) => s.filter === 'all' || j.state === s.filter)
  const rows = shown.map((j) => {
    const state = STATE[j.state]
    const p = j.progress
    const ran = s.snapshot!.at - j.since
    const fresh = ran < 60_000
    const since = duration(ran)
    const part = p ? Math.max(0, Math.min(1, p.done / p.total)) : 0
    const open = s.openJobs.includes(j.id)
    return html`<li class="job ${open && 'open'}" data-k="job:${j.id}" style="${color(j.bot.id)}"><button type="button" class="job-head" data-k="jobhead:${j.id}" data-act="job" data-value="${j.id}" aria-expanded="${String(open)}">${svg(open ? ICON.opened : ICON.closed, 12, 'bold')}<span class="job-body"><span class="top">${cut(j.title, 'name')}${badge(state.icon, T(state.label), state.tone, true)}</span><span>${dot(j.bot)}<span class="bot">${j.bot.name}</span><span>·</span>${cut(T(JOB_TYPE[j.type]) + (j.under ? ` · ${j.under}` : ''))}<span class="since">${
      j.state === 'done' ? (fresh ? T('work.job.justDone') : T('work.job.doneAgo', { time: since })) : fresh ? T('work.job.justStarted') : T('work.job.running', { time: since })
    }</span></span>${!open && j.last && html`<span>${svg(ICON.chat, 12)}${cut(j.last)}</span>`}${
      p && html`<span class="prog"><span class="meter" aria-hidden="true"><i style="width:${(part * 100).toFixed(1)}%"></i></span><span class="small">${p.unit} ${rawNum(currentLang(), p.done)} / ${rawNum(currentLang(), p.total)} · ${Math.round(part * 100)}%</span></span>`
    }</span></button>${open && jobDetail(j)}</li>`
  })
  return html`<div class="${s.failed && 'stale'}"><div class="head filter">${picker}<span>${T('work.order')}</span></div>${
    shown.length
      ? html`<ul class="rows jobs" aria-label="${T('work.list.label')}">${rows}</ul>`
      : html`<p class="dim" style="padding:0 12px 12px">${!s.snapshot ? T('common.loading') : failedSource(s.snapshot, 'common.source.orcaJobs', 'CPU') ? T('work.list.unread') : hasHint(hints, 'work.onboard.none') ? T('work.onboard.none') : T('work.list.none')}</p>`
  }</div>`
}

export function view(s: State): Html {
  useLang(s.lang)
  useOwners(s.snapshot?.owners ?? [])
  // if never read, show only the notice rather than looking like loading
  const hints = hintsOf(s.snapshot)
  // off macOS the worker read nothing; show one line of reason instead of empty values
  const away = hasHint(hints, 'common.onboard.platform')
  const body = s.failed && !s.snapshot && s.tab !== 'space' ? null : away ? html`<div class="sec first">${hintLine('common.onboard.platform')}</div>` : s.tab === 'space' ? spaceTab(s) : s.tab === 'now' ? nowTab(s, hints) : s.tab === 'wait' ? waitTab(s, hints) : workTab(s, hints)
  return html`${header(s, away)}${tabs(s)}<main id="view" data-k="view:${s.tab}" role="tabpanel" aria-labelledby="tab-${s.tab}" aria-busy="${String(!s.snapshot && !s.failed)}">${heldBanner(s)}${problems(s)}${body}</main>${askDialog(s)}${tipBox(s)}`
}
