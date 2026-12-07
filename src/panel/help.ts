// Help of the Queue tab: the (i) button beside a title, its help box, opening and closing, and where to put it.
// The help text describes the actual behaviour of scheduler/ and src/. Change it together with the behaviour.
// Slot counts that depend on settings are not written. 30 minutes, 10 minutes and 20% are fixed in the check tool.
import { html, type Html } from './html'
import { ICON, svg } from './parts'
import { T } from './tr'
import type { State } from './view'

/** Text places hold keys (help.*), not text; T() resolves them when drawing. */
export interface HelpPart {
  head?: string
  text?: string
  list?: readonly string[]
}
export interface HelpEntry {
  title: string
  parts: readonly HelpPart[]
}

export type HelpKey = 'order' | 'seats' | 'emulator' | 'build' | 'quick' | 'test' | 'heavy' | 'waiting' | 'long' | 'setup'

export const HELP: Readonly<Record<HelpKey, HelpEntry>> = {
  order: {
    title: 'help.order.title',
    parts: [
      { text: 'help.order.p1.text' },
      { list: ['help.order.p2.l1', 'help.order.p2.l2', 'help.order.p2.l3', 'help.order.p2.l4', 'help.order.p2.l5'] },
      { text: 'help.order.p3.text' }
    ]
  },
  seats: {
    title: 'help.seats.title',
    parts: [
      { text: 'help.seats.p1.text' },
      { list: ['help.seats.p2.l1', 'help.seats.p2.l2', 'help.seats.p2.l3', 'help.seats.p2.l4', 'help.seats.p2.l5', 'help.seats.p2.l6', 'help.seats.p2.l7'] }
    ]
  },
  emulator: {
    title: 'help.emulator.title',
    parts: [
      { text: 'help.emulator.p1.text' },
      { list: ['help.emulator.p2.l1', 'help.emulator.p2.l2', 'help.emulator.p2.l3', 'help.emulator.p2.l4', 'help.emulator.p2.l5'] }
    ]
  },
  build: {
    title: 'help.build.title',
    parts: [
      { text: 'help.build.p1.text' },
      { list: ['help.build.p2.l1', 'help.build.p2.l2', 'help.build.p2.l3', 'help.build.p2.l4'] }
    ]
  },
  quick: {
    title: 'help.quick.title',
    parts: [
      { text: 'help.quick.p1.text' },
      { list: ['help.quick.p2.l1', 'help.quick.p2.l2', 'help.quick.p2.l3', 'help.quick.p2.l4', 'help.quick.p2.l5'] }
    ]
  },
  test: {
    title: 'help.test.title',
    parts: [
      { text: 'help.test.p1.text' },
      { list: ['help.test.p2.l1', 'help.test.p2.l2', 'help.test.p2.l3', 'help.test.p2.l4', 'help.test.p2.l5'] }
    ]
  },
  heavy: {
    title: 'help.heavy.title',
    parts: [
      { text: 'help.heavy.p1.text' },
      { list: ['help.heavy.p2.l1', 'help.heavy.p2.l2', 'help.heavy.p2.l3', 'help.heavy.p2.l4'] }
    ]
  },
  waiting: {
    title: 'help.waiting.title',
    parts: [
      { text: 'help.waiting.p1.text' },
      { list: ['help.waiting.p2.l1', 'help.waiting.p2.l2', 'help.waiting.p2.l3', 'help.waiting.p2.l4', 'help.waiting.p2.l5', 'help.waiting.p2.l6'] }
    ]
  },
  long: {
    title: 'help.long.title',
    parts: [
      { text: 'help.long.p1.text' },
      { list: ['help.long.p2.l1', 'help.long.p2.l2', 'help.long.p2.l3', 'help.long.p2.l4', 'help.long.p2.l5'] }
    ]
  },
  setup: {
    title: 'help.setup.title',
    parts: [
      { text: 'help.setup.p1.text' },
      { head: 'help.setup.p2.head', text: 'help.setup.p2.text' },
      { list: ['help.setup.p3.l1'] },
      { head: 'help.setup.p4.head', list: ['help.setup.p4.l1', 'help.setup.p4.l2', 'help.setup.p4.l3', 'help.setup.p4.l4', 'help.setup.p4.l5'] },
      { head: 'help.setup.p5.head', list: ['help.setup.p5.l1', 'help.setup.p5.l2', 'help.setup.p5.l3'] },
      { head: 'help.setup.p6.head', list: ['help.setup.p6.l1', 'help.setup.p6.l2', 'help.setup.p6.l3', 'help.setup.p6.l4', 'help.setup.p6.l5'] }
    ]
  }
}

const isHelp = (key: string): key is HelpKey => Object.prototype.hasOwnProperty.call(HELP, key)

export interface HelpState {
  /** The open help. pinned means it was clicked to stay. It survives redraws after new reads. */
  tip: { key: string; pinned: boolean } | null
}
export const noHelp: HelpState = { tip: null }

/** the small (i) button beside a title */
export function info(s: HelpState, key: HelpKey): Html {
  const open = s.tip?.key === key
  return html`<button type="button" class="info" data-k="help:${key}" data-tip="${key}" data-act="help" data-value="${key}" aria-label="${T('help.infoLabel', { title: T(HELP[key].title) })}" aria-expanded="${String(open)}" ${open && html`aria-describedby="tip"`}>${svg(ICON.info, 13)}</button>`
}

export function helpBody(entry: HelpEntry): Html {
  return html`<b>${T(entry.title)}</b>${entry.parts.map(
    (part) => html`${part.head && html`<b class="help-head">${T(part.head)}</b>`}${part.text && html`<p>${T(part.text)}</p>`}${part.list && html`<ul>${part.list.map((line) => html`<li>${T(line)}</li>`)}</ul>`}`
  )}`
}

/** One open help box, placed at the end of the screen; main.ts positions it after drawing. */
export function tipBox(s: State): Html | false {
  const key = s.tip?.key
  if (s.tab !== 'wait' || !s.snapshot || key === undefined || !isHelp(key)) return false
  return html`<div id="tip" class="help-tip" role="tooltip" data-k="tip:${key}" data-tip="${key}">${helpBody(HELP[key])}</div><!--/tip-->`
}

// ── Where to put it ────────────────────────

const GAP = 6
const EDGE = 8
const WIDEST = 340
const SHORTEST = 80

export interface Place {
  left: number
  top: number
  width: number
  maxHeight: number
  side: 'below' | 'above'
}
/**
 * Below the button; above it if below is too small and above is larger. To stay on screen, overflowing text scrolls inside
 * the box. natural is the height of the whole text. With kept (re-placing while open) the side and height first chosen stay,
 * so it neither flips nor jumps. Values are relative to the viewport.
 */
export function placeTip(
  anchor: { top: number; bottom: number; left: number },
  view: { width: number; height: number },
  natural: number,
  kept?: Place | null
): Place {
  const width = Math.min(view.width - EDGE * 2, WIDEST)
  const left = Math.max(EDGE, Math.min(anchor.left - 12, view.width - EDGE - width))
  const below = view.height - anchor.bottom - GAP - EDGE
  const above = anchor.top - GAP - EDGE
  const side = kept?.side ?? (natural <= below || below >= above ? 'below' : 'above')
  const maxHeight = kept?.maxHeight ?? Math.max(SHORTEST, side === 'below' ? below : above)
  const top = side === 'below' ? anchor.bottom + GAP : anchor.top - GAP - Math.min(natural, maxHeight)
  return { left, top, width, maxHeight, side }
}

// ── Opening and closing ────────────────────

export interface HelpHost {
  state: HelpState
  render(): void
  /** Done after a moment; calling the returned function cancels it. */
  later(run: () => void): () => void
}

/** Opens on hover or keyboard focus; a click pins it. */
export function createHelp(host: HelpHost) {
  const { state } = host
  /** the button with keyboard focus */
  let focused: string | null = null
  let cancel: (() => void) | null = null
  const stay = () => {
    cancel?.()
    cancel = null
  }
  const set = (tip: HelpState['tip']) => {
    state.tip = tip
    host.render()
  }

  return {
    over(key: string): void {
      if (!isHelp(key)) return
      if (state.tip?.key === key) return stay()
      if (state.tip?.pinned) return
      stay()
      set({ key, pinned: false })
    },
    /** wait a moment so it does not close while moving from the button into the box */
    out(key: string): void {
      if (state.tip?.key !== key || state.tip.pinned || focused === key) return
      stay()
      cancel = host.later(() => {
        cancel = null
        set(null)
      })
    },
    focus(key: string): void {
      if (!isHelp(key)) return
      focused = key
      stay()
      if (state.tip?.key !== key) set({ key, pinned: false })
    },
    /** Focus disappeared with nowhere to go (for example after clicking text in the box). Do not close; close when the mouse leaves. */
    unfocus(key: string): void {
      if (focused === key) focused = null
    },
    /** focus left this button and its box */
    blur(key: string): void {
      if (focused === key) focused = null
      if (state.tip?.key !== key) return
      stay()
      set(null)
    },
    press(key: string): void {
      if (!isHelp(key)) return
      stay()
      set(state.tip?.key === key && state.tip.pinned ? null : { key, pinned: true })
    },
    /** Esc or a click outside. True if something was closed. */
    close(): boolean {
      stay()
      if (!state.tip) return false
      focused = null
      set(null)
      return true
    }
  }
}
