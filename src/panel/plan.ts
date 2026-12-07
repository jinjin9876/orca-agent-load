// What can be changed in the Queue tab: the serving order, priorities, the bot to favour and slot counts.
import { ETC } from '../config'
import { fmtNum } from '../i18n/format'
import type { BotRef, Preset, Settings, SlotKind, Snapshot } from '../protocol'
import { fullPriority, LOCKED_KEY, PRESETS, RANGE } from '../schedule'
import { info } from './help'
import { Html, html } from './html'
import { cut, dot, GB, ICON, svg } from './parts'
import { currentLang, T } from './tr'
import type { State } from './view'

/**
 * Text is kept as keys and resolved by T() when drawing (a language change needs a redraw).
 * about is the line when collapsed; detail and example are the extra text when expanded.
 * order.test.ts checks that the examples follow the ordering rules in schedule.ts.
 */
export const ORDER: Readonly<Record<Preset, { label: string; about: string; detail: readonly string[]; example: string }>> = {
  current: {
    label: 'wait.order.current.label', about: 'wait.order.current.about',
    detail: [
      'wait.order.current.detail1',
      'wait.order.current.detail2',
      'wait.order.current.detail3',
      'wait.order.current.detail4'
    ],
    example: 'wait.order.current.example'
  },
  fifo: {
    label: 'wait.order.fifo.label', about: 'wait.order.fifo.about',
    detail: [
      'wait.order.fifo.detail1',
      'wait.order.fifo.detail2',
      'wait.order.fifo.detail3'
    ],
    example: 'wait.order.fifo.example'
  },
  short: {
    label: 'wait.order.short.label', about: 'wait.order.short.about',
    detail: [
      'wait.order.short.detail1',
      'wait.order.short.detail2',
      'wait.order.short.detail3'
    ],
    example: 'wait.order.short.example'
  },
  rotate: {
    label: 'wait.order.rotate.label', about: 'wait.order.rotate.about',
    detail: [
      'wait.order.rotate.detail1',
      'wait.order.rotate.detail2',
      'wait.order.rotate.detail3'
    ],
    example: 'wait.order.rotate.example'
  },
  priority: {
    label: 'wait.order.priority.label', about: 'wait.order.priority.about',
    detail: [
      'wait.order.priority.detail1',
      'wait.order.priority.detail2',
      'wait.order.priority.detail3'
    ],
    example: 'wait.order.priority.example'
  },
  focus: {
    label: 'wait.order.focus.label', about: 'wait.order.focus.about',
    detail: [
      'wait.order.focus.detail1',
      'wait.order.focus.detail2',
      'wait.order.focus.detail3',
      'wait.order.focus.detail4'
    ],
    example: 'wait.order.focus.example'
  }
}
const isPreset = (value: string): value is Preset => (PRESETS as readonly string[]).includes(value)
/**
 * One-line description. The words "this Mac's current setting" are added only while the current way is in use. now is the
 * order currently set.
 */
export const aboutOf = (preset: Preset, now: Preset): string =>
  preset === 'current' && now === 'current' ? `${T(ORDER[preset].about)} ${T('wait.order.thisMac')}` : T(ORDER[preset].about)
/**
 * The check tool's settings.json names bots by folder. The bot for a folder is found in owners; an unknown name shows just
 * the name in the "other" colour.
 */
// An old worker sends no owners (a panel left open across an update): treat as an empty list.
const botsOf = (snap: Snapshot) => (snap.owners ?? []).filter((o) => o.kind === 'bot' && o.folder !== undefined)
/** folder names of the bots Orca knows (in the order of owners) */
export const botFolders = (snap: Pick<Snapshot, 'owners'> | null): string[] => (snap?.owners ?? []).filter((o) => o.kind === 'bot' && o.folder !== undefined).map((o) => o.folder!)
const botOf = (snap: Snapshot, folder: string): BotRef => {
  const found = botsOf(snap).find((o) => o.folder === folder)
  return found ? { id: found.key, name: found.name } : { id: ETC.id, name: folder }
}

const failure = (s: State, at: 'order' | 'slots'): Html | false =>
  s.saveError?.at === at && html`<p class="failed small" role="alert">${svg(ICON.bad, 12, 'bold bad')}<span>${s.saveError.text}</span></p>`

/** The order list. Each item has separate choose and expand buttons; expanding is not choosing. */
function orderMenu(s: State, now: Preset): Html {
  return html`<div class="order-menu" id="order-menu" data-k="order-menu" role="group" aria-label="${T('wait.order.menuLabel')}"><ul data-k="order-list">${PRESETS.map((p) => {
    const { detail, example } = ORDER[p]
    const label = T(ORDER[p].label)
    const more = s.orderMore.includes(p)
    return html`<li data-k="order-item:${p}"><div class="order-row"><button type="button" class="order-choose" data-k="order-pick:${p}" data-act="order-pick" data-value="${p}" aria-current="${String(p === now)}"><span class="opt"><b>${label}</b><span class="small dim">${aboutOf(p, now)}</span></span></button><button type="button" class="order-more" data-k="order-more:${p}" data-act="order-more" data-value="${p}" aria-expanded="${String(more)}" ${more && html`aria-controls="order-detail-${p}"`} aria-label="${T('wait.order.moreLabel', { label })}">${svg(more ? ICON.up : ICON.opened, 14, 'bold')}</button></div>${
      more && html`<div class="order-detail small" id="order-detail-${p}" data-k="order-detail:${p}">${detail.map((line) => html`<p>${T(line)}</p>`)}<p class="order-example"><b>${T('wait.order.example')}</b> ${T(example)}</p></div>`
    }</li>`
  })}</ul></div><!--/order-menu-->`
}

/** the order box that saves on choosing, and the settings that belong to that order */
export function orderBlock(s: State, snap: Snapshot): Html {
  const { settings, locked, problem } = snap.schedule
  const where = locked === 'missing' && snap.setup.tools === 'missing'
  const chosen = isPreset(settings.preset) ? ORDER[settings.preset] : null
  const label = chosen ? T(chosen.label) : T('wait.order.unknown')
  const lockedText = (why: NonNullable<typeof locked>) => T(where ? 'wait.order.locked.missingAbove' : LOCKED_KEY[why])
  const about = locked ? lockedText(locked) : problem ? T('wait.order.broken') : chosen ? aboutOf(settings.preset, settings.preset) : ''
  const open = s.orderOpen && !locked
  const button = html`<button type="button" class="pick wide order-open" data-k="preset" data-act="order-menu" aria-expanded="${String(open)}" ${open && html`aria-controls="order-menu"`} aria-label="${T('wait.order.pickerLabel', { label })}" aria-describedby="order-about" ${locked && html`disabled`}><span class="e">${label}</span></button>`

  let extra: Html | false = false
  if (!locked && settings.preset === 'priority') {
    const list = fullPriority(settings.priority, botFolders(snap))
    extra = html`<ol class="ranks" aria-label="${T('wait.order.ranksLabel')}">${list.map((id, i) => {
      const bot = botOf(snap, id)
      // blocking with disabled would lose focus the moment an item reaches the end
      const move = (act: 'up' | 'down', blocked: boolean) =>
        html`<button type="button" data-k="${act}:${id}" data-act="${act}" data-value="${id}" aria-label="${T(act === 'up' ? 'wait.order.moveUp' : 'wait.order.moveDown', { name: bot.name })}" ${blocked && html`aria-disabled="true"`}>${svg(act === 'up' ? ICON.up : ICON.opened, 14, 'bold fg')}</button>`
      return html`<li data-k="rank:${id}"><span class="turn" aria-label="${T('wait.now.turn', { n: i + 1 })}">${i + 1}</span>${dot(bot)}${cut(bot.name)}${move('up', i === 0)}${move('down', i === list.length - 1)}</li>`
    })}</ol><p class="small dim">${T('wait.order.ranksNote')}</p>`
  }
  if (!locked && settings.preset === 'focus') {
    const folders = botFolders(snap)
    const ids = fullPriority(settings.focus ? [settings.focus] : [], folders).sort((a, b) => folders.indexOf(a) - folders.indexOf(b))
    const now = settings.focus === null ? null : botOf(snap, settings.focus)
    extra = html`<div class="focus"><span class="dim">${T('wait.order.focusBot')}</span><select class="pick wide" data-k="focus" data-act="focus" data-now="${settings.focus ?? ''}" aria-label="${T('wait.order.focusBot')}"><button type="button">${now ? html`${dot(now)}<span class="e">${now.name}</span>` : T('wait.order.focusNone')}</button>${ids.map(
      (id) => html`<option value="${id}" ${id === settings.focus && html`selected`}><span class="one">${dot(botOf(snap, id))}${botOf(snap, id).name}</span></option>`
    )}</select></div><div class="box warn" role="note">${svg(ICON.busy, 14, 'bold warn')}<div><b>${T('wait.order.focusWarn')}</b><span class="dim">${T('wait.order.focusWarnNote')}</span></div></div>`
  }
  return html`<div class="sec first order" data-k="order"><div class="pick-row" data-k="order-line"><div class="title"><h2>${T('wait.order.title')}</h2>${info(s, 'order')}</div>${button}${open && orderMenu(s, settings.preset)}</div><div class="under"><p id="order-about" class="small dim" ${!locked && problem && html`title="${problem}"`}>${about}</p>${extra}${failure(s, 'order')}</div></div>`
}

/** label is a key, resolved when drawn. */
const ROWS: readonly { kind: SlotKind; label: string }[] = [
  { kind: 'emulator', label: 'common.emulator' },
  { kind: 'build', label: 'common.build' },
  { kind: 'quick', label: 'common.quick' }
]

/** The slot count box. Applied only after pressing Save. */
export function slotEditor(s: State, snap: Snapshot): Html {
  const { now, was } = s.draft!
  const settings = snap.schedule.settings
  const gb = (n: number) => fmtNum(currentLang(), n / GB, 1)
  const rows = ROWS.map(({ kind, label: labelKey }) => {
    const label = T(labelKey)
    const [min, max] = RANGE[kind]
    const step = (act: 'less' | 'more', blocked: boolean) =>
      html`<button type="button" data-k="${act}:${kind}" data-act="${act}" data-value="${kind}" aria-label="${T(act === 'less' ? 'wait.editor.less' : 'wait.editor.more', { label })}" ${blocked && html`aria-disabled="true"`}>${svg(act === 'less' ? ICON.minus : ICON.plus, 12, 'bold fg')}</button>`
    return html`<div class="step"><span class="who-name"><span class="name">${label}</span><span class="small dim">${T('wait.editor.range', { min, max, now: settings[kind] })}</span></span><span class="stepper" role="group" aria-label="${T('wait.editor.countOf', { label })}">${step('less', now[kind] <= min)}<output class="${now[kind] !== was[kind] && 'changed'}">${now[kind]}</output>${step('more', now[kind] >= max)}</span></div>${
      kind === 'emulator' && now.emulator > was.emulator && html`<p class="note small dim">${svg(ICON.info, 12)}<span>${[
        snap.memory ? T('wait.editor.memoryNow', { used: gb(snap.memory.used), total: Math.round(snap.memory.total / GB) }) : '',
        T(settings.preset === 'current' ? 'wait.editor.lowMemoryStarts' : 'wait.editor.lowMemoryWaits')
      ].filter(Boolean).join(' ')}</span></p>`
    }`
  })
  return html`<div class="sec seats" data-k="editor"><div class="head"><h2>${T('wait.seats.edit')}</h2></div><div class="card steps" role="group" aria-label="${T('wait.seats.edit')}">${rows}<div class="step auto"><span class="who-name"><span class="name">${T('wait.editor.auto')}</span><span class="small dim">${T('wait.editor.autoNote')}</span></span><button type="button" class="switch" role="switch" data-k="auto" data-act="auto" aria-checked="${String(now.auto)}" aria-label="${T('wait.editor.auto')}"><i></i></button></div></div>${failure(s, 'slots')}<div class="apply"><span class="small dim">${T('wait.editor.applyNote')}</span><span><button type="button" data-k="slots:cancel" data-act="slots" data-value="cancel">${T('wait.editor.cancel')}</button><button type="button" class="main" data-k="slots:save" data-act="slots" data-value="save">${T('wait.editor.save')}</button></span></div></div>`
}

// ── Choosing the order and opening the list ──────────

/**
 * The values to change for the chosen order and the previous ones. Nothing to save if it is already that order.
 * broken: the stored settings are invalid. Choosing the shown order again still has to save, to repair them.
 */
export function presetChange(settings: Settings, preset: Preset, broken = false, folders: readonly string[] = []): { patch: Partial<Settings>; was: Partial<Settings> } | null {
  if (!isPreset(preset) || (settings.preset === preset && !broken)) return null
  // Values belonging to the order are set too: priorities are completed with missing bots, and the favoured bot defaults to
  // the first one if never set.
  const patch: Partial<Settings> = { preset }
  if (preset === 'priority') patch.priority = fullPriority(settings.priority, folders)
  if (preset === 'focus' && settings.focus === null) patch.focus = fullPriority(settings.priority, folders)[0]
  return { patch, was: Object.fromEntries(Object.keys(patch).map((key) => [key, settings[key as keyof Settings]])) }
}

export interface OrderState {
  /** is the order list open */
  orderOpen: boolean
  /** The expanded item, remembered while the panel is open even after the list closes. */
  orderMore: readonly Preset[]
}
export const noOrder: OrderState = { orderOpen: false, orderMore: [] }

export interface OrderHost {
  state: OrderState & { snapshot: Snapshot | null }
  render(): void
  /** focus the element with this data-k */
  focus(key: string): void
  /** make what was just expanded visible */
  reveal(key: string): void
  choose(preset: Preset): void
}

export function createOrderMenu(host: OrderHost) {
  const { state } = host
  const usable = () => state.snapshot !== null && state.snapshot.schedule.locked === null

  function open(): void {
    if (!usable()) return
    state.orderOpen = true
    host.render()
    const now = state.snapshot!.schedule.settings.preset
    host.focus(`order-pick:${isPreset(now) ? now : PRESETS[0]}`)
  }
  /** true if something was closed */
  function close(refocus: boolean): boolean {
    if (!state.orderOpen) return false
    state.orderOpen = false
    host.render()
    if (refocus) host.focus('preset')
    return true
  }
  function more(value: string): void {
    if (!state.orderOpen || !isPreset(value)) return
    const on = !state.orderMore.includes(value)
    state.orderMore = on ? [...state.orderMore, value] : state.orderMore.filter((p) => p !== value)
    host.render()
    if (on) host.reveal(`order-item:${value}`)
  }

  return {
    toggle(): void {
      if (state.orderOpen) close(true)
      else open()
    },
    close,
    more,
    pick(value: string): void {
      if (!state.orderOpen || !usable() || !isPreset(value)) return
      close(true)
      host.choose(value)
    },
    /** Arrows, Home, End; true if handled. Enter, Space and Tab are left to the button's default. */
    key(at: string, key: string): boolean {
      if (at === 'preset' && !state.orderOpen) {
        if (key !== 'ArrowDown' && key !== 'ArrowUp') return false
        open()
        return true
      }
      const [column, value = ''] = at.split(':')
      if (!state.orderOpen || (column !== 'order-pick' && column !== 'order-more') || !isPreset(value)) return false
      if (key === 'ArrowRight' || key === 'ArrowLeft') {
        if (state.orderMore.includes(value) !== (key === 'ArrowRight')) more(value)
        return true
      }
      const i = PRESETS.indexOf(value)
      const to = key === 'ArrowDown' ? i + 1 : key === 'ArrowUp' ? i - 1 : key === 'Home' ? 0 : key === 'End' ? PRESETS.length - 1 : null
      if (to === null) return false
      host.focus(`${column}:${PRESETS[Math.max(0, Math.min(PRESETS.length - 1, to))]}`)
      return true
    },
    /** close the open list if the newly read value says the order is locked */
    accept(snapshot: Snapshot): void {
      if (snapshot.schedule.locked) state.orderOpen = false
    }
  }
}
