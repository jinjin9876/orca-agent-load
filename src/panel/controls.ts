// Control buttons: draws the button box of an open row, the question box and the notes at the top, and handles presses and the
// worker's answers.
// What is allowed is decided by the worker. The panel shows only the buttons it gave and returns what it saw (seen) unchanged.
import type {} from 'orca/frame'
import { CONTROL, REQUEST } from '../config'
import type { Block, ControlAction, ControlKey, ControlResult, ControlView, Held, Item, ProcessKind, Snapshot, Unit, WorkerStop } from '../protocol'
import { html, type Html } from './html'
import { fmtNum } from '../i18n/format'
import { nameId } from '../i18n/index'
import { bytes, dot, duration, ICON, isFold, sameText, svg } from './parts'
import { currentLang, T } from './tr'
import type { State } from './view'

export type AskWhat = 'stop' | 'kill' | 'worker'
/** Shows what was there when opened: the list the user saw does not change when the snapshot does. */
export interface Ask {
  what: AskWhat
  view: ControlView
  /** when it was opened (ms); run time is measured against this */
  at: number
  /** stopping a worker: the state text of that unit */
  agent: string | null
}
export interface Doing {
  /** null for "Resume" at the top */
  key: ControlKey | null
  /** check: checking again before opening the question box */
  action: ControlAction | 'worker' | 'check'
}
export interface ControlState {
  /** the open process row, one at a time */
  picked: ControlKey | null
  /** what can be done to the row; null while checking */
  look: ControlView | null
  /** a pressed action is running; no button is accepted meanwhile */
  doing: Doing | null
  ask: Ask | null
  /** ok reports something that worked (a worker was stopped); not drawn as an error */
  controlError: { at: 'row' | 'held'; text: string; ok?: boolean } | null
  /** Jobs that quit while paused. They arrive in a snapshot only once, so kept here until acknowledged. */
  ended: readonly Held[]
}
export const noControls: ControlState = { picked: null, look: null, doing: null, ask: null, controlError: null, ended: [] }

/** screen text (keys) of why it cannot be controlled, resolved by T() when drawing */
export const BLOCK_TEXT: Record<Block, string> = {
  unread: 'controls.block.unread',
  chat: 'controls.block.chat',
  agent: 'controls.block.agent',
  unowned: 'controls.block.unowned',
  guess: 'controls.block.guess',
  shared: 'controls.block.shared',
  tool: 'controls.block.tool',
  shell: 'controls.block.shell',
  queue: 'controls.block.queue',
  mixed: 'controls.block.mixed',
  detached: 'controls.block.detached',
  many: 'controls.block.many'
}

const PAUSE = 'M9 6v12 M15 6v12'
const PLAY = 'M8 5.5l10.5 6.5L8 18.5z'
const POWER = 'M12 4v8 M7.5 6.8a7 7 0 1 0 9 0'
const BUTTON: Record<ControlAction | 'worker', { label: string; icon: string; tone?: string; place?: string }> = {
  pause: { label: 'controls.btn.pause', icon: PAUSE },
  resume: { label: 'controls.btn.resume', icon: PLAY },
  lower: { label: 'controls.btn.lower', icon: ICON.yield },
  restore: { label: 'controls.btn.restore', icon: 'M7 11l5-5 5 5 M7 18l5-5 5 5' },
  stop: { label: 'controls.btn.stop', icon: POWER, tone: 'bad', place: 'end' },
  kill: { label: 'controls.btn.kill', icon: POWER, tone: 'bad' },
  worker: { label: 'controls.btn.worker', icon: POWER, tone: 'bad' }
}
/** order that keeps each button in the same place */
const ORDER: readonly ControlAction[] = ['pause', 'resume', 'lower', 'restore', 'stop', 'kill']

export const keyText = (k: ControlKey) => JSON.stringify([k.unit, k.kind, k.name])
export const sameKey = (a: ControlKey | null, b: ControlKey | null) => !!a && !!b && a.unit === b.unit && a.kind === b.kind && a.name === b.name
/** Is it the same row; a record's name written in another language counts as the same. Used only to match records (held) to rows. */
const sameLine = (a: ControlKey, b: ControlKey) => a.unit === b.unit && a.kind === b.kind && nameId(a.name) === nameId(b.name)

const KINDS: readonly string[] = ['agent', 'emulator', 'simulator', 'build', 'test', 'other'] satisfies ProcessKind[]
/** Reads data-value; null if the shape differs. */
function parseKey(value: string): ControlKey | null {
  let parts: unknown
  try {
    parts = JSON.parse(value)
  } catch {
    return null
  }
  if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((p) => typeof p === 'string' && p)) return null
  const [unit, kind, name] = parts as string[]
  return KINDS.includes(kind) ? { unit, kind: kind as ProcessKind, name } : null
}

// ── drawing ──────────────────────────────────────────────

/** Can a unit's row be pressed. Not Orca, macOS or apps in "other", folded rows, or rows that are not processes. */
export const pickable = (unit: Unit, item: Item): boolean => unit.section !== 'other' && item.count > 0 && !isFold(item.name)

const button = (action: ControlAction | 'worker', off: boolean) => {
  const b = BUTTON[action]
  return html`<button type="button" class="${b.place}" data-k="do:${action}" data-act="do" data-value="${action}" ${off && html`aria-disabled="true"`}>${svg(b.icon, 12, `bold ${b.tone ?? 'fg'}`)}${T(b.label)}</button>`
}
const line = (icon: Html, text: string, tone = 'dim', role?: string) =>
  html`<p class="small ${tone}" ${role && html`role="${role}"`}>${icon}<span>${text}</span></p>`

const count = (view: ControlView) => view.rows.reduce((sum, r) => sum + r.count, 0)
/** how long ago; "just now" under a minute */
const since = (ms: number) => (ms < 60_000 ? null : duration(ms))

/** text saying what will happen */
function noteOf(s: State, view: ControlView): string {
  const { key, actions } = view
  if (actions.includes('kill')) return T('controls.note.left', { n: count(view) })
  if (view.block) return T(BLOCK_TEXT[view.block])
  if (actions.includes('resume') && !actions.includes('pause')) {
    const record = s.snapshot?.held.find((h) => h.action === 'pause' && sameLine(h.key, key))
    const memory = record ? T('controls.note.memoryOf', { memory: bytes(record.memory) }) : T('controls.note.memory')
    const passed = record && since(s.now - record.since)
    const first = passed ? T('controls.note.pausedFor', { time: passed }) : record ? T('controls.note.pausedNow') : T('controls.note.paused')
    return `${first} ${memory} ${T('controls.note.timeout')}`
  }
  if (actions.includes('restore')) return T('controls.note.restore')
  if (key.kind === 'emulator') return T('controls.note.emulator')
  if (sameText(key.name, 'controls.name.gradleBuild')) return T('controls.note.gradle')
  // The worker gives no separate reason; rows containing an emulator or Gradle also arrive here.
  if (!actions.includes('pause')) return T('controls.note.cannotPause')
  const n = count(view)
  return `${n > 1 ? `${T('controls.note.applies', { name: key.name, n })} ` : ''}${T('controls.note.keeps')}`
}

const DOING: Record<Doing['action'], string> = {
  check: 'controls.doing.check',
  pause: 'controls.doing.pause',
  resume: 'controls.doing.resume',
  lower: 'controls.doing.lower',
  restore: 'controls.doing.restore',
  stop: 'controls.doing.stop',
  kill: 'controls.doing.kill',
  worker: 'controls.doing.worker'
}

/** the button box under an open row */
export function controlBox(s: State, key: ControlKey): Html {
  const view = s.look && sameKey(s.look.key, key) ? s.look : null
  const off = s.doing !== null || !view
  const error = s.controlError?.at === 'row' ? s.controlError.text : null
  const spin = svg(ICON.wait, 12, 'bold spin')
  const actions: (ControlAction | 'worker')[] = view
    ? [...ORDER.filter((a) => view.actions.includes(a)), ...(view.worker && view.block === 'agent' ? ['worker' as const] : [])]
    : error ? [] : ['pause', 'lower', 'stop']
  const busy = s.doing && (sameKey(s.doing.key, key) || (!s.doing.key && !view)) ? s.doing : null
  const seconds = (key.kind === 'emulator' ? CONTROL.emulator : CONTROL.stop) / 1000
  const note = busy
    ? line(spin, busy.action === 'stop' ? `${T(DOING.stop)} ${T('controls.doing.grace', { n: seconds })}` : T(DOING[busy.action]))
    : s.doing
      ? line(spin, T('controls.doing.other'))
      : !view
        ? !error && line(spin, T('controls.doing.checkOwner'))
        : null
  // if the worker gave a blocking reason, that is the answer
  const text = !note && view && (view.actions.length || view.block) ? noteOf(s, view) : null
  const bad = view?.block === 'unread' || !!view?.actions.includes('kill')
  return html`<div class="ctl" data-k="ctl:${keyText(key)}" role="group" aria-label="${T('controls.group', { name: key.name })}">${
    actions.length > 0 && html`<div class="ctl-row">${actions.map((a) => button(a, off))}</div>`
  }${error && line(svg(ICON.bad, 12, 'bold bad'), error, 'dim', 'alert')}${note}${
    text && line(svg(bad ? ICON.bad : ICON.info, 12, bad ? 'bold bad' : 'bold'), text)
  }</div><!--/ctl-->`
}

const ASK: Record<AskWhat, { title: string; yes: string; warn: string }> = {
  stop: { title: 'controls.ask.stop.title', yes: 'controls.ask.stop.yes', warn: 'controls.ask.stop.warn' },
  kill: { title: 'controls.ask.kill.title', yes: 'controls.ask.kill.yes', warn: 'controls.ask.kill.warn' },
  worker: { title: 'controls.ask.worker.title', yes: 'controls.ask.worker.yes', warn: 'controls.ask.worker.warn' }
}
const use = (cpu: number) => (cpu > 0 && cpu < 0.05 ? '<0.1' : fmtNum(currentLang(), cpu, 1).replace(/^0[.,]0$/, '0'))

/** The question asked again before stopping. main.ts opens it (showModal). */
export function askDialog(s: State): Html | null {
  if (!s.ask) return null
  const { what, view, at, agent } = s.ask
  const words = ASK[what]
  const who = [view.bot.name, view.unitName, ...(agent ? [agent] : [])].join(' · ')
  const list = what === 'worker'
    ? html`<ul><li class="one-line"><span class="e">${T('controls.ask.agentOf', { name: view.key.name })}</span></li><li class="one-line"><span class="e">${T('controls.ask.helpers')}</span></li></ul>`
    : html`<div class="small dim"><span>${T(what === 'kill' ? 'controls.ask.left' : 'controls.ask.going', { n: count(view) })}</span><span>CPU</span><span>${T('controls.ask.runtime')}</span></div><ul>${view.rows.map(
        (r) => html`<li class="${r.depth === 1 && 'sub'}"><span class="e" title="${r.name}">${r.name}${r.count > 1 && ` ${T('controls.ask.count', { n: r.count })}`}</span><span>${use(r.cpu)}</span><span class="dim">${duration(at - r.startedAt)}</span></li>`
      )}</ul>`
  return html`<dialog class="ask" data-k="ask" role="alertdialog" aria-labelledby="ask-t" aria-describedby="ask-w"><h2 id="ask-t">${T(words.title)}</h2><p class="who-ask">${dot(view.bot)}<span>${who}</span></p><div class="ask-list">${list}</div><p class="dim" id="ask-w">${T(words.warn)}</p><div class="ask-row"><button type="button" data-k="ask:no" data-act="ask" data-value="no" autofocus>${T('controls.ask.no')}</button><button type="button" class="kill" data-k="ask:yes" data-act="ask" data-value="yes">${T(words.yes)}</button></div></dialog>`
}

/** top of every tab: paused jobs (not lowered ones), jobs that quit while paused, failures to report there */
export function heldBanner(s: State): Html | null {
  const paused = s.snapshot?.held.filter((h) => h.action === 'pause') ?? []
  const told = s.controlError?.at === 'held' ? s.controlError : null
  if (!paused.length && !s.ended.length && !told) return null
  const off = s.doing !== null
  const about = (h: Held) => {
    const passed = since(s.now - h.since)
    return `${h.bot.name} · ${h.name} · ${passed ? T('controls.held.for', { time: passed }) : T('controls.held.justNow')}`
  }
  const resume = (h: Held) =>
    html`<button type="button" data-k="resume:${h.id}" data-act="resume" data-value="${h.id}" aria-label="${T('controls.held.resumeLabel', { bot: h.bot.name, name: h.name })}" ${off && html`aria-disabled="true"`}>${svg(PLAY, 12, 'bold fg')}${T('controls.btn.resume')}</button>`
  const one = paused.length === 1
  const stopped = paused.length > 0 && html`<div class="box warn held" data-k="held" role="status">${svg(PAUSE, 16, 'bold warn')}${
    one
      ? html`<div><span class="name">${T('controls.held.title', { n: 1 })}</span><span class="dim e" title="${about(paused[0])}">${about(paused[0])}</span></div>${resume(paused[0])}`
      : html`<div><span class="name">${T('controls.held.title', { n: paused.length })}</span><ul>${paused.map((h) => html`<li data-k="held:${h.id}"><span class="dim e" title="${about(h)}">${about(h)}</span>${resume(h)}</li>`)}</ul></div>`
  }</div>`
  const gone = s.ended.length > 0 && html`<div class="box warn held" data-k="ended" role="status">${svg(ICON.info, 16, 'bold warn')}<div><span class="name">${T('controls.held.ended')}</span>${s.ended.map(
    (h) => html`<span class="dim e" title="${h.bot.name} · ${h.name}">${h.bot.name} · ${h.name}</span>`
  )}</div><button type="button" data-k="ended:ok" data-act="ended">${T('controls.ok')}</button></div>`
  const ok = html`<button type="button" data-k="noted" data-act="noted">${T('controls.ok')}</button>`
  const notice = told && (told.ok
    ? html`<div class="box warn held" data-k="held-done" role="status">${svg(ICON.ok, 16, 'bold good')}<div><span class="dim">${told.text}</span></div>${ok}</div>`
    : html`<div class="box error" data-k="held-error" role="alert">${svg(ICON.bad, 16, 'bold bad')}<div><span class="dim">${told.text}</span></div>${ok}</div>`)
  return html`${stopped}${gone}${notice}`
}

// ── sending to the worker ────────────────────────────────

export interface Calls {
  look(key: ControlKey): Promise<ControlView>
  run(key: ControlKey, action: ControlAction, seen: string): Promise<ControlResult>
  resume(id: string): Promise<ControlResult>
  stopWorker(unit: string, dispatch: string, agent: string): Promise<{ state: WorkerStop }>
}
/**
 * Long actions wait longer than Orca's default (30 seconds).
 * lang is called for each send: every request carries the language the panel uses then (for worker-written text).
 */
export const calls = (plugin: typeof orca.plugin, lang: () => string): Calls => ({
  look: (key) => plugin.request('control.look', { key, lang: lang() }),
  run: (key, action, seen) => plugin.request('control.run', { key, action, seen, lang: lang() }, { timeoutMs: REQUEST.run }),
  // may wait for an earlier stop to finish
  resume: (id) => plugin.request('control.resume', { id, lang: lang() }, { timeoutMs: REQUEST.run }),
  stopWorker: (unit, dispatch, agent) => plugin.request('worker.stop', { unit, dispatch, agent, lang: lang() }, { timeoutMs: REQUEST.worker })
})

/** a start time can differ by a few seconds between reads (etime of ps is in seconds) */
const STUCK_SLACK = 10_000

const lost = (error: unknown) => T((error as { code?: string } | null)?.code === 'timeout' ? 'controls.fail.late' : 'controls.fail.noAnswer')

const ALREADY: Partial<Record<ControlAction, string>> = {
  pause: 'controls.fail.already.pause', lower: 'controls.fail.already.lower', resume: 'controls.fail.already.resume', restore: 'controls.fail.already.restore'
}
/** Text of an unsuccessful answer; null if the row's box is being watched (seen) and already says it. */
function failureText(action: ControlAction, result: ControlResult, seen: boolean): string | null {
  if (result.done) return null
  const left = result.left > 0 ? ` ${T('controls.fail.left', { n: result.left })}` : ''
  switch (result.reason) {
    case 'changed': return T('controls.fail.changed')
    case 'gone': return T('controls.fail.gone')
    case 'already': return T(ALREADY[action] ?? 'controls.fail.alreadyAny')
    case 'denied': return `${T('controls.fail.denied')}${left}`
    // The blocked reason shows in the new box. If it is not being watched, say it here so the failure is known.
    case 'blocked': return result.view?.block ? (seen ? null : T(BLOCK_TEXT[result.view.block])) : T('controls.fail.blocked')
    case 'unsaved': return T('controls.fail.unsaved')
    case 'unsupported': return T('controls.fail.unsupported')
    default: return `${T('controls.fail.default')}${left}`
  }
}
const WORKER: Record<WorkerStop, string> = {
  stopped: 'controls.worker.stopped',
  gone: 'controls.worker.gone',
  unknown: 'controls.worker.unknown',
  failed: 'controls.worker.failed'
}

const AGENT_STATE = { working: 'common.state.working', waiting: 'common.state.waiting', done: 'common.state.done' } as const

// ── presses ──────────────────────────────────────────────

export interface Host {
  state: { -readonly [K in keyof State]: State[K] }
  calls: Calls
  render(): void
  /** reads the snapshot again */
  refresh(): void
  now(): number
}

const rowsOf = (snapshot: Snapshot, key: ControlKey): Item | null =>
  snapshot.groups.flatMap((g) => g.units).find((u) => u.id === key.unit)?.items.find((i) => i.kind === key.kind && i.name === key.name) ?? null

export function createControls(host: Host) {
  const { state, calls } = host
  /** increases on opening or closing a row; earlier look answers are dropped */
  let round = 0
  /** the pause or lowered mark of the row when look was called */
  let marked: Item['held']

  const markOf = (key: ControlKey) => (state.snapshot ? rowsOf(state.snapshot, key)?.held : undefined)

  /** the box when reading failed: no buttons */
  const unread = (key: ControlKey): ControlView => ({
    key, seen: '', bot: { id: 'etc', name: '' }, unitName: '', rows: [], actions: [], block: 'unread', worker: null
  })

  /** Checks the open row again. If another row was chosen meanwhile, drops the answer and returns null. */
  async function check(key: ControlKey): Promise<ControlView | null> {
    const mine = ++round
    marked = markOf(key)
    const view = await calls.look(key).catch(() => unread(key))
    if (mine !== round || !sameKey(state.picked, key)) return null
    state.look = view
    return view
  }

  function close(): void {
    round++
    state.picked = null
    state.look = null
    state.ask = null
    if (state.controlError?.at === 'row') state.controlError = null
  }

  function pick(value: string): void {
    const key = parseKey(value)
    if (!key) return
    const again = sameKey(state.picked, key)
    close()
    if (again) return host.render()
    state.picked = key
    host.render()
    void check(key).then((view) => view && host.render())
  }

  /** Report failures; if the row is not being watched, at the top with its name. */
  function tell(key: ControlKey | null, name: string, text: string | null): void {
    if (!text) state.controlError = null
    else if (key && sameKey(state.picked, key)) state.controlError = { at: 'row', text }
    else state.controlError = { at: 'held', text: `${name}: ${text}` }
  }

  async function run(key: ControlKey, action: ControlAction, seen: string): Promise<void> {
    state.doing = { key, action }
    state.controlError = null
    host.render()
    try {
      const result = await calls.run(key, action, seen)
      if (result.view && sameKey(state.picked, key)) {
        round++
        state.look = result.view
        marked = markOf(key)
      }
      tell(key, key.name, failureText(action, result, sameKey(state.picked, key)))
    } catch (error) {
      tell(key, key.name, lost(error))
      if (sameKey(state.picked, key)) await check(key)
    }
    state.doing = null
    host.render()
    host.refresh()
  }

  /** The question box opens after checking afresh, so it never shows the list of a row expanded long ago. */
  /**
   * With latestStart, the box does not open unless the top of the fresh list is exactly one process started before then
   * (otherwise it was replaced or another was added).
   */
  async function openAsk(key: ControlKey, what: AskWhat, latestStart?: number): Promise<void> {
    state.doing = { key, action: 'check' }
    state.controlError = null
    host.render()
    const view = await check(key)
    state.doing = null
    if (view) {
      const still = what === 'worker' ? !!view.worker && view.block === 'agent' : view.actions.includes(what)
      // top rows are merged by name with the earliest start time, so an added one is seen by the count
      const top = view.rows.filter((r) => r.depth === 0)
      const replaced = latestStart !== undefined && (top.reduce((n, r) => n + r.count, 0) !== 1 || top.some((r) => r.startedAt > latestStart))
      if (still && replaced) state.controlError = { at: 'row', text: T('controls.fail.changed') }
      else if (still) {
        const unit = state.snapshot?.groups.flatMap((g) => g.units).find((u) => u.id === key.unit)
        state.ask = { what, view, at: host.now(), agent: what === 'worker' && unit?.state ? T(AGENT_STATE[unit.state]) : null }
      } else if (!view.block) state.controlError = { at: 'row', text: T('controls.fail.changed') }
      else if (view.block === 'unread') state.controlError = { at: 'row', text: T(BLOCK_TEXT.unread) }
    }
    host.render()
  }

  /**
   * The stop of the stuck emulator warning line. Opens that row and takes the same path as the existing stop: the question box
   * opens from a freshly checked list (nothing is stopped right away). If blocked, the reason shows on the row instead.
   */
  async function stopStuck(value: string): Promise<void> {
    const key = parseKey(value)
    if (!key || state.doing || state.ask) return
    const warned = state.snapshot?.stuck?.find((s) => s.canStop && sameKey(s.key, key))
    if (!warned) return
    // the warned emulator started at least `minutes` before the snapshot time
    const latestStart = state.snapshot!.at - warned.minutes * 60_000 + STUCK_SLACK
    close()
    state.picked = key
    // open the owner row so the row is visible
    const owner = state.snapshot?.groups.find((g) => g.units.some((u) => u.id === key.unit))
    if (owner && !state.open.includes(owner.id)) state.open = [...state.open, owner.id]
    host.render()
    await openAsk(key, 'stop', latestStart)
  }

  async function press(action: string): Promise<void> {
    const { picked: key, look } = state
    if (!key || !look || !sameKey(look.key, key) || state.doing || state.ask) return
    if (action === 'worker') {
      if (look.worker && look.block === 'agent') await openAsk(key, 'worker')
      return
    }
    const known = look.actions.find((a) => a === action)
    if (!known) return
    if (known === 'stop' || known === 'kill') await openAsk(key, known)
    else await run(key, known, look.seen)
  }

  async function confirm(): Promise<void> {
    const asked = state.ask
    if (!asked || state.doing) return
    const { what, view } = asked
    const { key } = view
    // close the box first so a double press sends once
    state.ask = null
    if (what !== 'worker') return run(key, what, view.seen)
    state.doing = { key, action: 'worker' }
    state.controlError = null
    host.render()
    let text: string
    let ok = false
    try {
      const { state: answer } = await calls.stopWorker(key.unit, view.worker!.dispatch, key.name)
      text = T(WORKER[answer] ?? WORKER.unknown)
      ok = answer === 'stopped'
    } catch (error) {
      text = lost(error)
    }
    // the stopped worker's row disappears soon; the answer stays at the top
    state.controlError = { at: 'held', text: `${view.unitName}: ${text}`, ok }
    if (sameKey(state.picked, key)) await check(key)
    state.doing = null
    host.render()
    host.refresh()
  }

  function cancel(): void {
    if (!state.ask) return
    state.ask = null
    host.render()
  }

  async function resume(id: string): Promise<void> {
    const record = state.snapshot?.held.find((h) => h.id === id)
    if (!record || state.doing || state.ask) return
    state.doing = { key: null, action: 'resume' }
    state.controlError = null
    host.render()
    const name = `${record.bot.name} · ${record.name}`
    try {
      const result = await calls.resume(id)
      tell(null, name, failureText('resume', result, false))
      // remove it from the notice even before rereading, so it is not pressed twice; only on a successful answer
      if (result.done && state.snapshot) state.snapshot = { ...state.snapshot, held: state.snapshot.held.filter((h) => h.id !== id) }
      if (result.view && sameKey(state.picked, result.view.key)) {
        round++
        state.look = result.view
        marked = markOf(result.view.key)
      }
    } catch (error) {
      tell(null, name, lost(error))
    }
    state.doing = null
    host.render()
    host.refresh()
  }

  /**
   * A row that had leftovers after stopping disappeared. All may be stopped, or only other names remain and the row changed.
   * In the latter case "Force stop" would vanish too, so ask the worker again and say there are leftovers only if it says so.
   */
  async function askLeft(key: ControlKey): Promise<void> {
    const view = await calls.look(key).catch(() => null)
    const text = !view || view.block === 'unread'
      ? T('controls.fail.leftUnknown')
      : view.actions.includes('kill')
        ? T('controls.fail.leftRenamed', { n: count(view) })
        : null
    // do not overwrite a notice that appeared meanwhile
    if (!text || state.controlError) return
    state.controlError = { at: 'held', text: `${key.name}: ${text}` }
    host.render()
  }

  /** Called before drawing a new snapshot; the caller sets state.snapshot. */
  function accept(snapshot: Snapshot): void {
    const fresh = snapshot.ended.filter((h) => !state.ended.some((e) => e.id === h.id))
    if (fresh.length) state.ended = [...state.ended, ...fresh]
    const key = state.picked
    // unread is not gone; leave things as they are while asking or running
    if (!key || state.ask || state.doing || !snapshot.cpu) return
    const item = rowsOf(snapshot, key)
    if (!item) {
      const left = state.look?.actions.includes('kill')
      close()
      if (left) void askLeft(key)
      return
    }
    if (item.held !== marked && state.look) {
      void check(key).then((view) => view && host.render())
      marked = item.held
    }
  }

  return {
    pick,
    stopStuck,
    press,
    confirm,
    cancel,
    resume,
    accept,
    dismissEnded(): void {
      state.ended = []
      host.render()
    },
    /** the answer reported at the top was acknowledged */
    noted(): void {
      if (state.controlError?.at === 'held') state.controlError = null
      host.render()
    },
    /** when the user presses refresh */
    async recheck(): Promise<void> {
      if (state.controlError?.at === 'held') state.controlError = null
      const key = state.picked
      if (!key || state.doing || state.ask) return
      state.controlError = null
      if (await check(key)) host.render()
    }
  }
}
