// While the panel is visible, asks for values at the chosen interval and draws. view.ts builds the drawn text.
import type {} from 'orca/frame'
import { resolveLang, textLang } from '../i18n'
import type { Schedule, Settings, SlotKind, Snapshot } from '../protocol'
import { fullPriority, RANGE } from '../schedule'
import { calls, createControls, keyText, noControls } from './controls'
import { createHelp, noHelp, placeTip, type Place } from './help'
import { draw } from './html'
import { noHeavy, resumeHeavy, watchHeavy } from './heavy'
import { createLang, noLang } from './lang'
import { botColors } from './parts'
import { botFolders, createOrderMenu, noOrder, presetChange } from './plan'
import { createFollow } from './rows'
import { DEFAULT_RANGE, isRange, rangeOf } from './series'
import { createSetupPanel, noSetup, setupCalls } from './setup'
import { createSpacePanel, noSpace, spaceCalls, type PickGroup } from './space'
import { T, useLang } from './tr'
import { INTERVALS, view, type Days, type Filter, type Interval, type Metric, type SlotSettings, type State, type Tab } from './view'

/** slightly under 30 seconds so a slightly early 30-second timer is not skipped */
const WAITS_EVERY = 25_000
/**
 * If something was unreadable, read again after this long even with a long interval; only a few times so a permanently failing
 * value does not cause non-stop reads.
 */
const RETRY = 10
const RETRIES = 3
/** number of reads kept for the line graph */
const KEEP = 200
/** redraw interval so text like "no answer for 2 minutes" stays right even with a long refresh interval */
const REDRAW = 30_000
/** How often the record collected by the worker (line graph) is fetched again; it gains one line a minute. */
const SERIES_EVERY = 55_000

const root = document.getElementById('app')!
const autoLang = () => resolveLang('auto', orca.locale, navigator.language)
const state: { -readonly [K in keyof State]: State[K] } = {
  lang: autoLang(), now: Date.now(), tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: [], openJobs: [], every: 3,
  snapshot: null, failed: null, failingSince: {}, history: [], heavy: noHeavy, waits: null, waitsFailed: false,
  draft: null, saveError: null, space: noSpace, ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, langAuto: autoLang()
}
// Set the language here first (the stored choice is read by lang.load() below); it must precede the first view() and watchHeavy.
useLang(state.lang)
const controls = createControls({
  state, calls: calls(orca.plugin, () => state.lang), render: () => render(), refresh: () => void refresh(true), now: () => Date.now()
})
const setup = createSetupPanel({
  state, calls: setupCalls(orca.plugin, () => state.lang), render: () => render(), refresh: () => void refresh(true), now: () => Date.now(),
  // If the pressed "Go ahead" vanished and focus was lost, move it to the box's button. Turning on moves the box down so the
  // result shows too.
  closed: (action) => {
    if (document.activeElement !== document.body) return
    ;(root.querySelector<HTMLElement>(`[data-k="setup:${action}"]`) ?? root.querySelector<HTMLElement>('[data-k^="setup:"]'))?.focus()
  }
})
// Storage tab: the worker scans and removes in the background; progress and results arrive as events.
const space = createSpacePanel({
  state, calls: spaceCalls(orca.plugin, () => state.lang), render: () => render(),
  // remember the id of an acknowledged result so it does not show again after closing and reopening the panel
  acked: { get: () => orca.storage.get('spaceAck').then((v) => (typeof v === 'string' ? v : null), () => null), set: (runId) => void orca.storage.set('spaceAck', runId).catch(() => {}) }
})
/** The button that opened the question box; focus returns to it on close. */
let opener: string | null = null

const keyed = (key: string) => root.querySelector<HTMLElement>(`[data-k="${CSS.escape(key)}"]`)
/** time to wait before closing while moving into the help box (ms) */
const TIP_LEAVE = 200
const help = createHelp({
  state,
  render: () => render(),
  later: (run) => {
    const timer = setTimeout(run, TIP_LEAVE)
    return () => clearTimeout(timer)
  }
})
const order = createOrderMenu({
  state,
  render: () => render(),
  focus: (key) => keyed(key)?.focus(),
  reveal: (key) => keyed(key)?.scrollIntoView({ block: 'nearest' }),
  // Whether it is wrong is checked when its turn to save comes. If an earlier save fixed it, the same value is not written again.
  choose: (preset) => save('order', (settings) => presetChange(settings, preset, !!state.snapshot?.schedule.problem, botFolders(state.snapshot)))
})

// Choosing the language. Applied at once, and if the language in use changed, worker-written text is read again in it.
const lang = createLang({
  state,
  storage: orca.storage,
  auto: autoLang,
  render: () => render(),
  focus: (key) => keyed(key)?.focus(),
  changed: (refetch) => {
    useLang(state.lang)
    document.documentElement.lang = textLang(state.lang)
    // Process names in the question box were written in the old language, so close it (reopening shows the new language).
    if (refetch) controls.cancel()
    render()
    if (refetch) {
      void refresh(true)
      void refreshWaits(true)
    }
  }
})

/** where the open help was first placed */
let placed: (Place & { key: string }) | null = null
/** After drawing, put the help box beside its button. Redraws after new reads keep the side and height first chosen. */
function showTip(): void {
  const tip = root.querySelector<HTMLElement>('.help-tip')
  const key = state.tip?.key
  const button = tip && key ? keyed(`help:${key}`) : null
  if (!tip || !key || !button) {
    // if the button vanished, as while changing slot counts, close the help too
    if (tip) {
      state.tip = null
      tip.remove()
    }
    placed = null
    return
  }
  const view = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight }
  const anchor = button.getBoundingClientRect()
  const kept = placed?.key === key ? placed : null
  tip.style.width = `${placeTip(anchor, view, 0, kept).width}px`
  // scrollHeight is the height of the whole text even while the height is limited; add the border.
  const natural = tip.scrollHeight + tip.offsetHeight - tip.clientHeight
  const at = placeTip(anchor, view, natural, kept)
  placed = { ...at, key }
  tip.style.left = `${at.left + scrollX}px`
  tip.style.top = `${at.top + scrollY}px`
  tip.style.maxHeight = `${at.maxHeight}px`
}

let drawing = false
/**
 * reread: drawing newly read values. In the Jobs tab, keeps the row being looked at (expanded ones first) in place even if
 * rows above end or vanish. A row that moved back on its own is not followed. Draws caused by a press, and when looking at the
 * very top (notices must show), are left alone.
 */
function render(reread = false): void {
  state.now = Date.now()
  const jobs = () => Array.from(root.querySelectorAll<HTMLElement>('li.job'))
  const before = jobs()
  // Candidates for the row being looked at: rows on screen, expanded first. If one vanished or moved back, use the next.
  const seen = !reread || scrollY === 0 ? [] : before.flatMap((job, i) => {
    const { top, bottom } = job.getBoundingClientRect()
    return bottom > 0 && top < innerHeight ? [{ job, top, next: before.slice(i + 1) }] : []
  })
  seen.sort((a, b) => Number(b.job.classList.contains('open')) - Number(a.job.classList.contains('open')))
  const asking = root.querySelector('dialog') !== null
  // focus moved by redrawing is not the user moving it
  drawing = true
  draw(root, view(state))
  drawing = false
  showAsk(asking)
  showTip()
  const after = jobs()
  const held = seen.find(({ job, next }) => {
    // if the row that was right behind came in front, this row moved back
    const follower = next.find((x) => x.isConnected)
    return job.isConnected && !(follower && after.indexOf(follower) < after.indexOf(job))
  })
  if (held) scrollBy(0, held.job.getBoundingClientRect().top - held.top)
}

/** The question box must be opened with showModal so focus is trapped and Esc works. On close focus returns to the button. */
function showAsk(was: boolean): void {
  const dialog = root.querySelector('dialog')
  if (dialog) {
    if (!dialog.open) dialog.showModal()
  } else if (was && opener) {
    const find = (key: string) => root.querySelector<HTMLElement>(`[data-k="${CSS.escape(key)}"]`)
    const back = find(opener) ?? (state.picked ? find(`proc:${keyText(state.picked)}`) : null)
    back?.focus({ preventScroll: true })
  }
}

const messageOf = (error: unknown) => {
  const code = (error as { code?: string } | null)?.code
  return code === 'timeout' ? T('common.error.timeout') : code === 'unavailable' ? T('common.error.unavailable') : T('common.error.code', { code: code ?? T('common.error.unknown') })
}

/** The settings just saved and received. Cleared once a value whose read started later arrives. */
let justSaved: Schedule | null = null
const followRows = createFollow()
/** consecutive failed reads, counting partial failures too */
let misses = 0

function accept(read: Snapshot, asked: number): void {
  const snapshot = setup.accept(read, asked)
  const same = state.snapshot?.at === snapshot.at
  // Keeps a value whose read started before saving from briefly showing the old settings.
  const early = justSaved && snapshot.schedule.at < justSaved.at && justSaved.at - snapshot.schedule.at < 60_000
  if (!early) justSaved = null
  state.snapshot = { ...snapshot, jobs: followRows(snapshot.jobs), ...(justSaved && { schedule: justSaved }) }
  state.failed = null
  // when the worker gives the same snapshot again, expanded rows are not re-evaluated
  if (!same) {
    state.now = Date.now()
    controls.accept(snapshot)
  }
  order.accept(state.snapshot)
  // An old worker (during an update) sends no owners: then everything is in the "other" colour.
  paintOwners(snapshot.owners ?? [])
  const failing: Record<string, number> = {}
  for (const { source } of snapshot.errors) failing[source] = state.failingSince[source] ?? snapshot.at
  state.failingSince = failing
  const point = { cpu: snapshot.cpu?.used ?? null, gpu: snapshot.gpu, memory: snapshot.memory?.used ?? null }
  // when the worker gives the same snapshot again, no point is added
  if (same) return
  state.history = [...state.history, point].slice(-KEEP)
  // a 0 from unreadable processes is not a value, so skip it
  const etc = snapshot.groups.find((g) => g.id === 'etc')
  if (snapshot.cpu && etc) state.heavy = watchHeavy(state.heavy, etc, snapshot.at)
}

let asking = false
let again = false
/** fresh: the user pressed refresh. If a request is running, read once more after it ends. */
async function refresh(fresh = false): Promise<void> {
  if (asking) {
    again ||= fresh
    return
  }
  asking = true
  try {
    const asked = Date.now()
    accept(await orca.plugin.request('snapshot.get', { fresh, lang: state.lang }), asked)
    misses = state.snapshot!.errors.length ? misses + 1 : 0
  } catch (error) {
    state.failed = messageOf(error)
    misses++
    state.failingSince = { '': Date.now(), ...state.failingSince }
  } finally {
    asking = false
  }
  render(true)
  if (seconds() !== running) restart()
  if (again) {
    again = false
    void refresh(true)
  }
}

let waitsAt = 0
async function refreshWaits(force = false): Promise<void> {
  if (state.tab !== 'wait' || (!force && Date.now() - waitsAt < WAITS_EVERY)) return
  waitsAt = Date.now()
  const days = state.days
  const asked = state.lang
  try {
    const list = await orca.plugin.request('waits.get', { days, lang: asked })
    // if the language changed while sending, drop the answer written in the old one (whoever changed it reads again)
    if (days !== state.days || asked !== state.lang) return
    state.waits = { days, list }
    state.waitsFailed = false
  } catch {
    if (days !== state.days || asked !== state.lang) return
    state.waitsFailed = true
  }
  render()
}

let loadingSeries = false
/**
 * The record for the line graph: only in the Now tab with a period other than "while the panel was open", and not again within
 * 55 seconds.
 */
async function refreshSeries(force = false): Promise<void> {
  const range = rangeOf(state)
  if (range === 'open' || state.tab !== 'now' || loadingSeries) return
  const have = state.series
  if (!force && have && have.range === range && Date.now() - have.at < SERIES_EVERY) return
  loadingSeries = true
  const at = Date.now()
  try {
    const out = await orca.plugin.request('history.get', { range, lang: state.lang })
    // drop this answer if the period changed while fetching
    if (rangeOf(state) === range && out.range === range) {
      const span = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 }[range]
      state.series = { range, at, from: at - span, to: at, points: out.points }
      render()
    }
  } catch {
    // old worker or no answer: draw from what was read, and do not ask again for 55 seconds
    if (rangeOf(state) === range) {
      const span = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 }[range]
      state.series = { range, at, from: at - span, to: at, points: [], missing: true }
      render()
    }
  } finally {
    loadingSeries = false
  }
  if (rangeOf(state) !== range) void refreshSeries(true)
}

let timer: ReturnType<typeof setInterval> | undefined
let redraw: ReturnType<typeof setInterval> | undefined
function tick(): void {
  void refresh()
  void refreshWaits()
  void refreshSeries()
}
let running = 0
const seconds = () => (misses > 0 && misses <= RETRIES ? Math.min(state.every, RETRY) : state.every)
function restart(): void {
  clearInterval(timer)
  running = seconds()
  if (!document.hidden) timer = setInterval(tick, running * 1000)
}
function follow(): void {
  restart()
  clearInterval(redraw)
  if (document.hidden) return
  // nothing was asked while hidden, so count the unreadable time afresh
  state.failingSince = {}
  state.heavy = resumeHeavy(state.heavy)
  misses = 0
  tick()
  redraw = setInterval(render, REDRAW)
}

/** Only the chosen tab, expanded rows and refresh interval are kept. The screen works even if saving fails. */
function remember(): void {
  orca.storage.set('view', { tab: state.tab, open: [...state.open], every: state.every, range: rangeOf(state) }).catch(() => {})
}

type Change = { patch: Partial<Settings>; was: Partial<Settings> } | null
let turn: Promise<void> = Promise.resolve()
let epoch = 0
/**
 * Saves one at a time. The values are decided when its turn comes, from the settings then, so rapid presses all apply.
 * If the value the screen was looking at (was) differs from the file, the worker does not write and returns the current one.
 * If one fails, later presses are dropped.
 */
function save(at: 'order' | 'slots', change: (settings: Settings) => Change): void {
  const mine = epoch
  turn = turn.then(async () => {
    const next = mine === epoch && state.snapshot ? change(state.snapshot.schedule.settings) : null
    if (!next || !state.snapshot) return
    let saved = false
    try {
      const answer = await orca.plugin.request('settings.set', { ...next, lang: state.lang })
      saved = answer.saved
      // the scripts use new slot counts at once; show them on the cards even before reading again
      const set = answer.schedule.settings
      const slots = state.snapshot.slots.map((x) => (saved && x.kind !== 'test' && x.kind in next.patch ? { ...x, set: set[x.kind], max: set[x.kind] } : x))
      state.snapshot = { ...state.snapshot, schedule: answer.schedule, slots }
      justSaved = saved ? answer.schedule : null
      state.saveError = saved ? null : { at, text: answer.reason ?? '' }
    } catch (error) {
      // a late answer may still have saved, so do not say it failed; the next read shows it
      const late = (error as { code?: string } | null)?.code === 'timeout'
      state.saveError = { at, text: late ? T('common.error.saveLate') : T('common.error.saveFailed', { reason: messageOf(error) }) }
    }
    if (!saved) epoch++
    if (at === 'slots' && state.draft) {
      // if more was changed while saving, keep it open
      const draft = rebase(state.draft, slotSettings(state.snapshot.schedule.settings))
      state.draft = saved && !changedSlots(draft).length ? null : draft
    }
    render()
    if (saved) void refresh(true)
  })
}
const pick = <K extends keyof Settings>(from: Settings, keys: readonly K[]): Pick<Settings, K> =>
  Object.fromEntries(keys.map((key) => [key, from[key]])) as Pick<Settings, K>
const SLOT_KEYS = ['emulator', 'build', 'quick', 'auto'] as const
const slotSettings = (from: Settings): SlotSettings => pick(from, SLOT_KEYS)
const changedSlots = ({ now, was }: NonNullable<State['draft']>) => SLOT_KEYS.filter((key) => now[key] !== was[key])
/** If saving failed, keep only the fields I changed and set the untouched ones to the file's current values. */
const rebase = (draft: NonNullable<State['draft']>, fresh: SlotSettings): NonNullable<State['draft']> => ({
  now: { ...fresh, ...Object.fromEntries(changedSlots(draft).map((key) => [key, draft.now[key]])) }, was: fresh
})

function moveBot(id: string, step: 1 | -1): void {
  save('order', (settings) => {
    const priority = fullPriority(settings.priority, botFolders(state.snapshot))
    const from = priority.indexOf(id)
    const to = from + step
    if (from < 0 || to < 0 || to >= priority.length) return null
    ;[priority[from], priority[to]] = [priority[to], priority[from]]
    return { patch: { priority }, was: pick(settings, ['priority']) }
  })
}
function editSlots(value: string): void {
  const settings = state.snapshot!.schedule.settings
  state.saveError = null
  if (value === 'edit') state.draft = { now: slotSettings(settings), was: slotSettings(settings) }
  if (value === 'cancel' || (state.draft && value === 'save' && !changedSlots(state.draft).length)) state.draft = null
  render()
  if (value === 'save') {
    save('slots', () => {
      const keys = state.draft ? changedSlots(state.draft) : []
      return keys.length ? { patch: Object.fromEntries(keys.map((k) => [k, state.draft!.now[k]])), was: Object.fromEntries(keys.map((k) => [k, state.draft!.was[k]])) } : null
    })
  }
}
function stepSlot(kind: SlotKind, step: 1 | -1): void {
  if (!state.draft) return
  const [min, max] = RANGE[kind]
  const next = state.draft.now[kind] + step
  if (next >= min && next <= max) state.draft = { ...state.draft, now: { ...state.draft.now, [kind]: next } }
}

/** bring the preview into view when it opens */
const showAsk2 = (): void => void requestAnimationFrame(() => keyed('space:ask')?.scrollIntoView({ block: 'nearest' }))
function spaceAct(name: string, value: string): void {
  if (name === 'space-scan') return void space.scan()
  if (name === 'space-cancel') return space.cancelScan()
  if (name === 'space-pick') return space.pick(value)
  if (name === 'space-all') return space.pickAll(value as PickGroup)
  if (name === 'space-repo') return space.toggleRepo(value)
  if (name === 'space-more') return space.toggleMore()
  if (name === 'space-review') return space.review(), showAsk2()
  if (name === 'space-clear') return space.review([value]), showAsk2()
  if (name === 'space-no') return space.cancelAsk()
  if (name === 'space-go') return void space.confirm()
  if (name === 'space-ack') return space.ack()
  if (name === 'space-reveal') return void space.reveal(value)
}

function act(name: string, value: string): void {
  if (name.startsWith('space-')) return spaceAct(name, value)
  if (name === 'refresh') {
    void refresh(true)
    void refreshWaits(true)
    void controls.recheck()
    return
  }
  // controls draws its buttons itself
  if (name === 'range') {
    if (!isRange(value)) return
    state.range = value
    remember()
    render()
    void refreshSeries(true)
    return
  }
  if (name === 'proc') return controls.pick(value)
  if (name === 'do') return void controls.press(value)
  if (name === 'stuck') return void controls.stopStuck(value)
  if (name === 'ask') return value === 'yes' ? void controls.confirm() : controls.cancel()
  if (name === 'resume') return void controls.resume(value)
  if (name === 'ended') return controls.dismissEnded()
  if (name === 'noted') return controls.noted()
  if (name === 'help') return help.press(value)
  if (name === 'order-menu') return order.toggle()
  if (name === 'order-pick') return order.pick(value)
  if (name === 'lang-menu') return lang.toggle()
  if (name === 'lang-pick') return lang.pick(value)
  if (name === 'order-more') return order.more(value)
  if (name === 'setup') return setup.press(value)
  if (name === 'setup-go') return setup.confirm()
  if (name === 'setup-no') {
    // closing the box returns focus to the button that was pressed
    const opened = state.setupAsk?.action
    setup.cancel()
    root.querySelector<HTMLElement>(`[data-k="setup:${opened}"]`)?.focus({ preventScroll: true })
    return
  }
  if (name === 'up' || name === 'down') return moveBot(value, name === 'up' ? -1 : 1)
  if (name === 'slots') return editSlots(value)
  if (name === 'less' || name === 'more') stepSlot(value as SlotKind, name === 'less' ? -1 : 1)
  if (name === 'auto' && state.draft) state.draft = { ...state.draft, now: { ...state.draft.now, auto: !state.draft.now.auto } }
  if (name === 'tab') {
    state.tab = value as Tab
    state.tip = null
    state.orderOpen = false
  }
  if (name === 'metric') state.metric = value as Metric
  if (name === 'filter') state.filter = value as Filter
  if (name === 'days') {
    state.days = Number(value) as Days
    state.waitsFailed = false
  }
  if (name === 'row') state.open = state.open.includes(value) ? state.open.filter((id) => id !== value) : [...state.open, value]
  if (name === 'job') state.openJobs = state.openJobs.includes(value) ? state.openJobs.filter((id) => id !== value) : [...state.openJobs, value]
  if (name === 'tab' || name === 'row') remember()
  render()
  if (name === 'tab' && value === 'space') void space.load()
  if (name === 'tab' || name === 'days') void refreshWaits(true)
  if (name === 'tab') void refreshSeries()
}

root.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLElement>('[data-act]')
  if (!button || button instanceof HTMLSelectElement) return
  if (button.dataset.act === 'do') opener = button.dataset.k ?? null
  act(button.dataset.act!, button.dataset.value ?? '')
})
// Esc on the question box. Sometimes it closes without cancel being preventable, so close is watched too. Neither bubbles, so
// listen in the capture phase.
root.addEventListener('cancel', (event) => {
  if (!(event.target instanceof HTMLDialogElement)) return
  event.preventDefault()
  controls.cancel()
}, true)
root.addEventListener('close', () => controls.cancel(), true)
root.addEventListener('change', (event) => {
  const select = event.target as HTMLSelectElement
  if (select.dataset.act === 'focus') {
    const focus = select.value
    return save('order', (settings) => ({ patch: { focus }, was: pick(settings, ['focus']) }))
  }
  state.every = INTERVALS.find((i) => i === Number(select.value)) ?? state.every
  remember()
  restart()
  render()
  tick()
})
// Tabs and switch buttons move with arrow keys (Tab passes a whole group at once).
root.addEventListener('keydown', (event) => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
  const group = (event.target as Element).closest('[role="tablist"], [role="radiogroup"]')
  if (!step || !group) return
  event.preventDefault()
  const buttons = Array.from(group.querySelectorAll<HTMLElement>('[data-act]'))
  const next = buttons[(buttons.indexOf(event.target as HTMLElement) + step + buttons.length) % buttons.length]
  next.focus()
  next.click()
})
// ── Help and the order list ────────────
/** name of the help button or box containing the element */
const tipOf = (target: EventTarget | null): string | null =>
  target instanceof Element ? (target.closest('[data-tip]')?.getAttribute('data-tip') ?? null) : null
root.addEventListener('pointerover', (event) => {
  const key = tipOf(event.target)
  if (key !== null && tipOf(event.relatedTarget) !== key) help.over(key)
})
root.addEventListener('pointerout', (event) => {
  const key = tipOf(event.target)
  if (key !== null && tipOf(event.relatedTarget) !== key) help.out(key)
})
const inOrder = (path: EventTarget[]) =>
  path.some((node) => node instanceof Element && (node.getAttribute('data-k') === 'preset' || node.getAttribute('data-k') === 'order-menu'))
const inLang = (path: EventTarget[]) =>
  path.some((node) => node instanceof Element && (node.getAttribute('data-k') === 'lang' || node.getAttribute('data-k') === 'lang-menu'))
root.addEventListener('focusin', (event) => {
  if (drawing) return
  const target = event.target as Element
  // focus from a mouse press is handled by the press
  if (!target.matches(':focus-visible')) return
  if (!inOrder(event.composedPath())) order.close(false)
  if (!inLang(event.composedPath())) lang.close(false)
  const key = tipOf(target)
  if (key !== null) help.focus(key)
})
root.addEventListener('focusout', (event) => {
  const key = tipOf(event.target)
  if (drawing || key === null) return
  // Focus with nowhere to go does not close. A press outside closes it.
  if (!event.relatedTarget) help.unfocus(key)
  else if (tipOf(event.relatedTarget) !== key) help.blur(key)
})
// A press outside closes. composedPath is used so elements that vanished during drawing are still recognised.
document.addEventListener('click', (event) => {
  const path = event.composedPath()
  if (!path.some((node) => node instanceof Element && node.hasAttribute('data-tip'))) help.close()
  if (!inOrder(path)) order.close(false)
  if (!inLang(path)) lang.close(false)
})
// The help box closes first, then the order and language lists. Arrows are for the order list and scrolling an open help.
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || root.querySelector('dialog')) return
  const at = document.activeElement
  if (event.key === 'Escape') {
    const inTip = at?.closest('.help-tip') ? state.tip?.key : null
    if (help.close()) {
      // If focus was inside the help box, return it to the button. This focus does not reopen the help.
      if (inTip) {
        drawing = true
        keyed(`help:${inTip}`)?.focus()
        drawing = false
      }
    } else if (!order.close(true) && !lang.close(true)) return
    event.preventDefault()
    return
  }
  const tip = root.querySelector<HTMLElement>('.help-tip')
  const step = event.key === 'ArrowDown' ? 40 : event.key === 'ArrowUp' ? -40 : 0
  if (step && tip && tipOf(at) === state.tip?.key && tip.scrollHeight > tip.clientHeight) {
    tip.scrollTop += step
    event.preventDefault()
  } else if (order.key(at?.getAttribute('data-k') ?? '', event.key) || lang.key(at?.getAttribute('data-k') ?? '', event.key)) event.preventDefault()
})
addEventListener('resize', () => {
  placed = null
  showTip()
})
document.addEventListener('visibilitychange', follow)
// events of background scans and removals by the worker (including ones pressed in another window's panel)
orca.plugin.on('space.progress', (p) => space.onProgress(p))
orca.plugin.on('space.result', (r) => space.onResult(r))
orca.plugin.on('space.busy', (b) => space.onBusy(b.busy))
orca.plugin.on('space.done', (d) => space.onDone(d))

const colors = new CSSStyleSheet()
colors.replaceSync(botColors([]))
document.adoptedStyleSheets = [colors]
let painted = JSON.stringify([])
/** Owner (bot and project) colours are decided by the worker, so repaint when owners in the snapshot change. */
function paintOwners(owners: Snapshot['owners']): void {
  const next = JSON.stringify(owners)
  if (next === painted) return
  painted = next
  colors.replaceSync(botColors(owners))
}
render()
// Follow a language change made by a panel in another window. Subscribed before the first read so nothing in between is missed.
orca.storage.onDidChange(({ key }) => lang.onChange(key))
void (async () => {
  const saved = (await orca.storage.get('view').catch(() => null)) as { tab?: unknown; open?: unknown; every?: unknown; range?: unknown } | null
  if (saved?.tab === 'now' || saved?.tab === 'wait' || saved?.tab === 'work' || saved?.tab === 'space') state.tab = saved.tab
  if (Array.isArray(saved?.open)) state.open = saved.open.filter((id): id is string => typeof id === 'string')
  state.every = INTERVALS.find((i) => i === saved?.every) ?? state.every
  state.range = isRange(saved?.range) ? saved.range : DEFAULT_RANGE
  // Read the stored language so the first request already uses it; on failure it stays automatic.
  await lang.load()
  useLang(state.lang)
  document.documentElement.lang = textLang(state.lang)
  render()
  follow()
  if (state.tab === 'space') void space.load()
})()
