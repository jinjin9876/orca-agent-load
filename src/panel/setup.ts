// The slot sharing box of the Queue tab: draws the on, off and remove buttons and the expanded confirmation, and handles
// presses and the worker's answers.
// What changes and whether it is allowed is decided by the worker (setup.plan). The panel shows that text and returns the key
// it got unchanged.
import type {} from 'orca/frame'
import { REQUEST } from '../config'
import type { SetupAction, SetupPlan, SetupResult, SetupState, Snapshot } from '../protocol'
import { info } from './help'
import { html, type Html } from './html'
import { ICON, svg } from './parts'
import { T } from './tr'
import type { State } from './view'

export interface SetupPanelState {
  /** The expanded confirmation. A null plan means checking. A new snapshot does not close it. */
  setupAsk: { action: SetupAction; plan: SetupPlan | null } | null
  /** "Go ahead" was pressed and is running; no button is accepted meanwhile. */
  setupDoing: SetupAction | null
  /** Result text of the last action. Even when ok it may report what was left behind. */
  setupNote: { text: string; ok: boolean } | null
}
export const noSetup: SetupPanelState = { setupAsk: null, setupDoing: null, setupNote: null }

const ACTIONS: readonly string[] = ['install', 'hook-on', 'hook-off', 'remove'] satisfies SetupAction[]

function words(setup: SetupState): string {
  const { tools, hook } = setup
  const key =
    tools === 'missing' ? 'setup.panel.words.missing'
    : tools === 'manual' || tools === 'outdated' ? 'setup.panel.words.update'
    : tools === 'modified' ? 'setup.panel.words.modified'
    : tools === 'partial' ? (setup.removing ? 'setup.panel.words.partialRemoving' : 'setup.panel.words.partialEnabling')
    : tools === 'newer' ? 'setup.panel.words.newer'
    : tools === 'unread' ? 'setup.panel.words.unread'
    : hook === 'on' ? 'setup.panel.words.hookOn'
    : hook === 'disabled' ? 'setup.panel.words.hookDisabled'
    : hook === 'unreadable' ? 'setup.panel.words.hookUnreadable'
    : hook === 'no-claude' ? 'setup.panel.words.noClaude'
    : 'setup.panel.words.default'
  const text = T(key)
  return setup.later ? `${text} ${T('setup.panel.later')}` : text
}

/** what can be pressed in each state */
function choices(setup: SetupState): { action: SetupAction; label: string }[] {
  const { tools, hook } = setup
  const install = (label: string) => ({ action: 'install' as const, label })
  const remove = (label: string) => ({ action: 'remove' as const, label })
  const off = { action: 'hook-off' as const, label: T('setup.panel.hookOff') }
  if (tools === 'newer' || tools === 'unread') return []
  if (tools === 'missing') return [install(T('setup.panel.on'))]
  if (tools === 'current') {
    if (hook === 'on') return [off, remove(T('setup.panel.remove'))]
    if (hook === 'off' || hook === 'changed') return [{ action: 'hook-on', label: T('setup.panel.hookOn') }, remove(T('setup.panel.remove'))]
    return [remove(T('setup.panel.remove'))]
  }
  const main = tools === 'partial' ? (setup.removing ? [remove(T('setup.panel.removeRest')), install(T('setup.panel.onAgain'))] : [install(T('setup.panel.onAgain'))]) : [install(T('setup.panel.update'))]
  // auto-queue can be turned off right away even before updating or resuming
  return hook === 'on' || hook === 'changed' ? [...main, off] : main
}

/** is the "Remove" button shown in this state */
export const canRemove = (setup: SetupState): boolean => choices(setup).some((c) => c.action === 'remove')

/** "Go ahead" exists only when pressing would really do something. On a refusal or nothing to do the worker sends no steps. */
const canGo = (plan: SetupPlan): boolean => plan.key !== '' && plan.steps.length > 0

const lines = (list: readonly string[], icon: string, tone: string) =>
  list.length > 0 && html`<ul class="small">${list.map((line) => html`<li>${svg(icon, 12, `bold ${tone}`)}<span>${line}</span></li>`)}</ul>`

function askBox(s: State): Html {
  const plan = s.setupAsk!.plan
  const off = s.setupDoing !== null
  const waiting = (text: string) => html`<p class="note small dim" role="status">${svg(ICON.wait, 12, 'bold spin')}<span>${text}</span></p>`
  const button = (name: string, label: string, main = false) =>
    html`<button type="button" class="${main && 'main'}" data-k="setup:${name}" data-act="setup-${name}" ${off && html`aria-disabled="true"`}>${label}</button>`
  const body = !plan
    ? waiting(T('setup.panel.checking'))
    : html`${lines(plan.steps, ICON.info, '')}${lines(plan.warnings, ICON.busy, 'warn')}${
        !plan.steps.length && !plan.warnings.length && html`<p class="small dim">${T('setup.panel.nothing')}</p>`
      }`
  return html`<div class="card setup-ask" data-k="setup:ask" role="group" aria-label="${T('setup.panel.askLabel')}">${body}${off && waiting(T('setup.panel.doing'))}<div class="apply"><span>${button('no', T('setup.panel.no'))}${
    plan && canGo(plan) && button('go', T('setup.panel.go'), true)
  }</span></div></div>`
}

/**
 * One box of the Queue tab, placed at the top only when the tool is missing (view.ts). first: when placed at the top.
 * removeFirst: show the line saying to press Remove before uninstalling
 */
export function setupBlock(s: State, snap: Snapshot, first = snap.setup.tools === 'missing', removeFirst = false): Html {
  const off = s.setupDoing !== null
  const buttons = choices(snap.setup).map(
    (c) => html`<button type="button" data-k="setup:${c.action}" data-act="setup" data-value="${c.action}" aria-expanded="${String(s.setupAsk?.action === c.action)}" ${off && html`aria-disabled="true"`}>${c.label}</button>`
  )
  const note = s.setupNote && (s.setupNote.ok
    ? html`<p class="note small dim" role="status">${svg(ICON.info, 12)}<span>${s.setupNote.text}</span></p>`
    : html`<p class="failed small" role="alert">${svg(ICON.bad, 12, 'bold bad')}<span>${s.setupNote.text}</span></p>`)
  return html`<div class="sec setup ${first && 'first'}" data-k="setup"><div class="head"><div class="title"><h2>${T('setup.panel.title')}</h2>${info(s, 'setup')}</div></div><p class="small dim">${words(snap.setup)}</p>${
    buttons.length > 0 && html`<div class="ctl-row">${buttons}</div>`
  }${removeFirst && html`<p class="note small dim" data-k="onboard:setup.panel.removeFirst">${svg(ICON.info, 12)}<span>${T('setup.panel.removeFirst')}</span></p>`}${s.setupAsk && askBox(s)}${note}</div><!--/setup-->`
}

// ── Sending to the worker ──────────────────────────────

export interface SetupCalls {
  plan(action: SetupAction): Promise<SetupPlan>
  run(action: SetupAction, key: string): Promise<SetupResult>
}
/** lang is called for each send: every request carries the language the panel uses then (the language of worker-written text). */
export const setupCalls = (plugin: typeof orca.plugin, lang: () => string): SetupCalls => ({
  plan: (action) => plugin.request('setup.plan', { action, lang: lang() }),
  run: (action, key) => plugin.request('setup.run', { action, key, lang: lang() }, { timeoutMs: REQUEST.setup })
})

export interface SetupHost {
  state: { -readonly [K in keyof State]: State[K] }
  calls: SetupCalls
  render(): void
  /** reads the snapshot again */
  refresh(): void
  now(): number
  /** "Go ahead" finished and the confirmation closed */
  closed(action: SetupAction): void
}

export function createSetupPanel(host: SetupHost) {
  const { state, calls } = host
  /** increases on every press; earlier answers are dropped */
  let round = 0
  /** the state in the answer to the last action and when it arrived */
  let answered: { state: SetupState; at: number } | null = null

  function press(value: string): void {
    if (state.setupDoing || !ACTIONS.includes(value)) return
    const action = value as SetupAction
    const mine = ++round
    state.setupNote = null
    if (state.setupAsk?.action === action) {
      state.setupAsk = null
      return host.render()
    }
    state.setupAsk = { action, plan: null }
    host.render()
    calls.plan(action).then(
      (plan) => {
        if (mine !== round) return
        state.setupAsk = { action, plan }
        host.render()
      },
      () => {
        if (mine !== round) return
        state.setupAsk = null
        state.setupNote = { text: T('setup.panel.planFailed'), ok: false }
        host.render()
      }
    )
  }

  function cancel(): void {
    if (state.setupDoing) return
    round++
    state.setupAsk = null
    host.render()
  }

  function confirm(): void {
    const plan = state.setupAsk?.plan
    if (state.setupDoing || !plan || !canGo(plan)) return
    state.setupDoing = plan.action
    host.render()
    calls.run(plan.action, plan.key)
      .then(
        (result) => {
          answered = { state: result.state, at: host.now() }
          if (state.snapshot) state.snapshot = { ...state.snapshot, setup: result.state }
          state.setupNote = result.reason ? { text: result.reason, ok: result.ok } : null
        },
        // a late answer may still have succeeded, so do not say it failed
        (error: unknown) => {
          const late = (error as { code?: string } | null)?.code === 'timeout'
          state.setupNote = { text: T(late ? 'setup.panel.unsure' : 'setup.panel.noAnswer'), ok: false }
        }
      )
      .then(() => {
        state.setupDoing = null
        state.setupAsk = null
        host.render()
        host.closed(plan.action)
        host.refresh()
      })
  }

  /**
   * Keeps a snapshot read before the action's answer from showing the old state again.
   * asked is when that snapshot was requested. The worker stamps when reading finished, so one stamped after the answer may
   * still be old.
   */
  function accept(snapshot: Snapshot, asked = snapshot.at): Snapshot {
    if (answered && Math.min(asked, snapshot.at) < answered.at) return { ...snapshot, setup: answered.state }
    answered = null
    return snapshot
  }

  return { press, cancel, confirm, accept }
}
