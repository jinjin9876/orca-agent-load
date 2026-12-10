// Storage tab: shows sizes of work folders, finished branches, Claude temp folders, caches and simulators with "can go" or
// "kept: reason", and removes after the person chooses and confirms the preview. The worker (space.*) decides what may go;
// the panel sends only row ids and returns the key unchanged.
import type {} from 'orca/frame'
import type { SpaceDone, SpaceGet, SpacePlan, SpaceProgress, SpaceRow, SpaceSnapshot } from '../space/protocol'
import { html, type Html } from './html'
import { bytes, ICON, svg } from './parts'
import { T } from './tr'
import type { State } from './view'

export interface SpaceState {
  /** the last measured values; null if never */
  snapshot: SpaceSnapshot | null
  /** has the first answer from the worker arrived */
  loaded: boolean
  /** what the worker is doing (whether this panel or another pressed it) */
  busy: 'scan' | 'run' | null
  progress: SpaceProgress | null
  /** chosen rows; nothing is chosen at first */
  picked: readonly string[]
  /** the expanded repository (finished branches), one at a time */
  repoOpen: string | null
  /** are all temp folders shown */
  tmpAll: boolean
  /** the open preview; a null plan means checking */
  ask: { ids: readonly string[]; plan: SpacePlan | null; failed: boolean } | null
  /** the removal result (until acknowledged) */
  done: SpaceDone | null
  /** one line when removing or scanning did not go well */
  note: string | null
}
export const noSpace: SpaceState = { snapshot: null, loaded: false, busy: null, progress: null, picked: [], repoOpen: null, tmpAll: false, ask: null, done: null, note: null }

/** most follow-up asks after a "still checking" answer (about 60 seconds each, so 15 minutes) */
const PLAN_POLLS = 15
/** temp folders shown at first */
export const TMP_SHOWN = 3
const LOCK = 'M5 11h14v10H5z M8 11V8a4 4 0 0 1 8 0v3'
const CHECK = 'M6 12.5l4 4 8-9'

const hhmm = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const size = (b: number | null): string => (b === null ? T('space.panel.unknownSize') : bytes(b))
const nameOf = (row: SpaceRow): string => (row.group === 'cache' || row.group === 'info' ? T(row.name) : row.name)
const reasonOf = (row: SpaceRow): string => T('space.panel.keepWhy', { why: T(row.reasons[0] ?? 'space.keep.unknown', { names: row.detail ?? '' }) })
/** rows that can go (can be chosen) */
export const removable = (row: SpaceRow): boolean => (row.group === 'worktree' || row.group === 'branch' || row.group === 'tmp') && row.verdict === 'remove'
/** The sections that have a select-all button (cache rows can not be chosen). */
export type PickGroup = 'worktree' | 'branch' | 'tmp'
const PICK_GROUPS: readonly string[] = ['worktree', 'branch', 'tmp']
const sum = (rows: readonly SpaceRow[]): number => rows.reduce((total, r) => total + (r.bytes ?? 0), 0)

// ── drawing ──────────────────────────────────────

/**
 * The "Open in Finder" button. Only the row id goes to the worker, never a path. A branch is not a folder, so it says the
 * repository folder opens. Not blocked while scanning or removing (it only reads). Placed beside the select button, not inside
 * it (no button inside a button).
 */
const revealBtn = (id: string, name: string, k = 'reveal'): Html => {
  const label = T('space.panel.reveal', { name })
  const branch = id.startsWith('br:')
  return html`<button type="button" class="sp-reveal" data-k="space:${k}:${id}" data-act="space-reveal" data-value="${id}" aria-label="${branch ? `${label}. ${T('space.panel.revealBranch')}` : label}" title="${branch ? T('space.panel.revealBranch') : label}">${svg(ICON.folder, 14, '')}</button>`
}

const checkRow = (row: SpaceRow, on: boolean) => html`<li class="sp-li" data-k="space:row:${row.id}"><button type="button" class="sp-row" role="checkbox" aria-checked="${String(on)}" data-k="space:pick:${row.id}" data-act="space-pick" data-value="${row.id}" ${row.full && html`title="${row.full}"`}><span class="check" aria-hidden="true">${svg(CHECK, 12, 'bold')}</span><span class="main"><span class="name e">${nameOf(row)}</span><span class="dim small e">${[T('space.panel.canGo'), row.sub].filter(Boolean).join(' · ')}</span></span><span class="size">${size(row.bytes)}</span></button>${revealBtn(row.id, nameOf(row))}</li>`

const keepRow = (row: SpaceRow) => html`<li class="sp-li" data-k="space:row:${row.id}"><div class="sp-row keep" ${row.full && html`title="${row.full}"`}><span class="ico">${svg(row.reasons[0] === 'space.keep.orcaOnly' ? ICON.busy : LOCK, 14, '')}</span><span class="main"><span class="name e">${nameOf(row)}</span><span class="reason small">${svg(ICON.info, 12)}<span>${reasonOf(row)}</span></span></span><span class="size dim">${size(row.bytes)}</span></div>${revealBtn(row.id, nameOf(row))}</li>`

const rowOf = (s: SpaceState, row: SpaceRow) => (removable(row) ? checkRow(row, s.picked.includes(row.id)) : keepRow(row))

function cacheRow(s: SpaceState, row: SpaceRow): Html {
  const off = row.blocked !== null || s.busy !== null
  return html`<li class="sp-li" data-k="space:row:${row.id}"><div class="sp-row"><span class="main"><span class="name e">${nameOf(row)}</span>${
    row.blocked && html`<span class="reason small">${svg(ICON.info, 12)}<span>${T(row.blocked)}</span></span>`
  }</span><span class="size">${size(row.bytes)}</span><button type="button" class="btn" data-k="space:clear:${row.id}" data-act="space-clear" data-value="${row.id}" ${off && html`aria-disabled="true"`}>${T('space.panel.clear')}</button></div>${revealBtn(row.id, nameOf(row))}</li>`
}
const infoRow = (row: SpaceRow) => html`<li class="sp-li" data-k="space:row:${row.id}"><div class="sp-row"><span class="main"><span class="name e">${nameOf(row)}</span></span><span class="size">${size(row.bytes)}</span></div>${revealBtn(row.id, nameOf(row))}</li>`

/** removable ones first, larger first */
const ordered = (rows: readonly SpaceRow[]): SpaceRow[] => [...rows].sort((a, b) => Number(removable(b)) - Number(removable(a)) || (b.bytes ?? -1) - (a.bytes ?? -1))

function head(title: string, rows: readonly SpaceRow[], total = true): Html {
  const go = rows.filter(removable)
  const parts = [T('space.panel.sumGo', { n: go.length }), T('space.panel.sumKeep', { n: rows.length - go.length }), ...(total ? [size(sum(rows))] : [])]
  return html`<div class="sp-head"><h2>${title}</h2><span class="sp-sum">${parts.join(' · ')}</span></div>`
}

/**
 * The select-all button of one section; it only touches that section's rows that can go. If all of them are already chosen it
 * clears just those. Not drawn when nothing of the section can go. Blocked while scanning or removing.
 */
function selectBtn(s: SpaceState, group: PickGroup, rows: readonly SpaceRow[]): Html | false {
  const all = rows.filter(removable)
  if (all.length === 0) return false
  const allOn = all.every((r) => s.picked.includes(r.id))
  const label = SELECT_LABEL[group][allOn ? 1 : 0]
  return html`<div><button type="button" class="btn sp-all" data-k="space:all:${group}" data-act="space-all" data-value="${group}" ${s.busy !== null && html`aria-disabled="true"`}>${T(label)}</button></div>`
}
const SELECT_LABEL: Record<PickGroup, readonly [string, string]> = {
  worktree: ['space.panel.selectAll', 'space.panel.selectNone'],
  branch: ['space.panel.selectAllBranches', 'space.panel.selectNoneBranches'],
  tmp: ['space.panel.selectAllTmp', 'space.panel.selectNoneTmp']
}

function worktrees(s: SpaceState, rows: readonly SpaceRow[]): Html | null {
  if (!rows.length) return null
  return html`<section class="sec" data-k="space:worktrees">${head(T('space.panel.worktrees'), rows)}${selectBtn(s, 'worktree', rows)}</section><ul class="sp-rows">${ordered(rows).map((r) => rowOf(s, r))}</ul>`
}

function branches(s: SpaceState, rows: readonly SpaceRow[]): Html | null {
  if (!rows.length) return null
  const repos = [...new Set(rows.map((r) => r.repo ?? ''))].map((id) => ({ id, name: rows.find((r) => (r.repo ?? '') === id)?.repoName ?? '', list: rows.filter((r) => (r.repo ?? '') === id) }))
  return html`<section class="sec" data-k="space:branches">${head(T('space.panel.branches'), rows, false)}${selectBtn(s, 'branch', rows)}</section><ul class="sp-rows">${repos.map((repo) => {
    const open = s.repoOpen === repo.id
    const go = repo.list.filter(removable).length
    // the select-all button also picks rows of folded groups, so each group says how many of its rows are chosen
    const chosen = repo.list.filter((r) => s.picked.includes(r.id)).length
    return html`<li class="sp-group" data-k="space:repo:${repo.id}"><button type="button" aria-expanded="${String(open)}" data-k="space:repoBtn:${repo.id}" data-act="space-repo" data-value="${repo.id}">${svg(open ? ICON.opened : ICON.closed, 14, 'bold')}<span class="name e">${repo.name || repo.id}</span><span class="sub dim small">${T('space.panel.sumGo', { n: go })} · ${T('space.panel.sumKeep', { n: repo.list.length - go })}${chosen > 0 && ` · ${T('space.panel.repoPicked', { n: chosen })}`}</span></button>${
      open && html`<ul class="inner">${ordered(repo.list).map((r) => rowOf(s, r))}</ul>`
    }</li>`
  })}</ul>`
}

function tmps(s: SpaceState, rows: readonly SpaceRow[]): Html | null {
  if (!rows.length) return null
  const list = ordered(rows)
  const hidden = s.tmpAll ? 0 : Math.max(0, list.length - TMP_SHOWN)
  const shown = hidden ? list.slice(0, TMP_SHOWN) : list
  return html`<section class="sec" data-k="space:tmp">${head(T('space.panel.tmp'), rows)}${selectBtn(s, 'tmp', rows)}</section><ul class="sp-rows">${shown.map((r) => rowOf(s, r))}${
    (hidden > 0 || (s.tmpAll && list.length > TMP_SHOWN)) &&
    html`<li data-k="space:tmpMore"><button type="button" class="sp-row dim" data-k="space:more" data-act="space-more">${svg(hidden ? ICON.opened : ICON.up, 14, 'bold')}${hidden ? T('space.panel.more', { n: hidden }) : T('space.panel.fewer')}</button></li>`
  }</ul>`
}

function previewBox(s: SpaceState): Html | null {
  const ask = s.ask
  if (!ask) return null
  const plan = ask.plan
  const off = s.busy === 'run'
  const button = (name: string, label: string, main = false) => html`<button type="button" class="${main && 'main'}" data-k="space:${name}" data-act="space-${name}" ${off && html`aria-disabled="true"`}>${label}</button>`
  const waiting = (text: string) => html`<p class="note small dim" role="status">${svg(ICON.wait, 12, 'bold spin')}<span>${text}</span></p>`
  const warns = plan ? [...new Set([...plan.rows.flatMap((r) => r.warn), ...plan.notes])] : []
  const body = ask.failed
    ? html`<p class="failed small" role="alert">${svg(ICON.bad, 12, 'bold bad')}<span>${T('space.panel.pvFailed')}</span></p>`
    : !plan
      ? waiting(T('space.panel.pvChecking'))
      : html`${plan.rows.length > 0 && html`<ul class="items">${plan.rows.map((r) => html`<li data-k="space:pv:${r.id}"><div class="top"><span class="e">${r.what}</span><b>${size(r.bytes)}</b>${revealBtn(r.id, r.what, 'pvreveal')}</div>${r.sub && html`<span class="dim small e" title="${r.sub}">${r.sub}</span>`}<span class="dim small">${r.how}</span></li>`)}</ul>`}${
          warns.length > 0 && html`<ul class="warns dim small">${warns.map((w) => html`<li>${svg(ICON.busy, 12, 'bold warn')}<span>${w}</span></li>`)}</ul>`
        }${plan.rows.length > 0 && html`<div class="total"><span>${T('space.panel.pvTotal')}</span><span>${size(plan.total)}</span></div>`}${
          plan.bin > 0 && html`<p class="dim small">${T('space.panel.pvBin', { size: size(plan.bin) })}</p>`
        }${plan.rows.length === 0 && html`<p class="small dim">${T('space.panel.pvNothing')}</p>`}${
          plan.blocked.length > 0 && html`<div class="blocked"><p class="small dim">${T('space.panel.pvBlocked')}</p><ul class="small">${plan.blocked.map((b) => html`<li>${svg(ICON.info, 12)}<span>${b.name ? `${b.name}: ` : ''}${b.reason}</span></li>`)}</ul></div>`
        }`
  return html`<section class="sp-preview" data-k="space:ask" role="group" aria-label="${T('space.panel.pvTitle')}"><h2>${T('space.panel.pvTitle')}</h2>${body}${off && waiting(T('space.panel.pvDoing'))}<div class="apply"><span></span><span>${button('no', T('space.panel.pvNo'))}${
    plan?.key && plan.rows.length > 0 && button('go', T('space.panel.pvGo'), true)
  }</span></div></section>`
}

function doneBox(s: SpaceState): Html | null {
  const done = s.done
  if (!done || s.busy === 'run') return null
  const kept = done.kept.length
  return html`<div class="sp-done" data-k="space:done" role="status"><div class="ln">${svg(done.changed ? ICON.busy : ICON.ok, 16, done.changed ? 'bold warn' : 'bold good')}<b>${T('space.panel.doneTitle')}</b></div>${
    done.changed
      ? html`<span>${T('space.panel.doneChanged')}</span>`
      : html`<span>${T('space.panel.doneLine', { n: done.removed.length, size: size(done.freed) })}</span>`
  }${kept > 0 && !done.changed && html`<div class="ln dim small">${svg(ICON.info, 12)}<span>${T('space.panel.doneKept', { n: kept })}</span></div><ul class="dim small">${done.kept.map((k) => html`<li>${k.name}: ${k.reason}</li>`)}</ul>`}${
    done.binned > 0 && html`<div class="ln dim small">${svg(ICON.busy, 12, 'bold warn')}<span>${T('space.panel.doneBin', { size: size(done.binned) })}</span></div>`
  }<div class="apply"><span></span><span><button type="button" class="main" data-k="space:ack" data-act="space-ack">${T('space.panel.doneAck')}</button></span></div></div>`
}

function progressBox(s: SpaceState): Html | null {
  if (s.busy !== 'scan') return null
  const p = s.progress
  const pct = p && p.total > 0 ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0
  return html`<div class="sp-prog" data-k="space:progress" role="status"><div class="ln"><span class="what">${svg(ICON.wait, 14, 'bold spin')}<b>${T('space.panel.scanning', { done: p?.done ?? 0, total: p?.total ?? 0 })}</b></span><button type="button" class="btn" data-k="space:cancel" data-act="space-cancel">${T('space.panel.cancelScan')}</button></div><span class="sp-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>${
    p?.current && html`<span class="dim small e">${p.current}</span>`
  }<span class="dim small">${T('space.panel.scanNote')}</span></div>`
}

/** the whole Storage tab */
export function spaceTab(s: State): Html {
  const sp = s.space ?? noSpace
  const snap = sp.snapshot
  const rows = snap?.rows ?? []
  const byGroup = (g: SpaceRow['group']) => rows.filter((r) => r.group === g)
  const scanning = sp.busy === 'scan'
  const used = snap?.disk ? Math.max(0, Math.min(100, Math.round((1 - snap.disk.free / snap.disk.total) * 100))) : null
  const picked = rows.filter((r) => sp.picked.includes(r.id))
  const top = html`<div class="sp-top"><div class="ln"><span class="sp-free">${svg(ICON.chip, 16)}${
    snap?.disk ? html`<span class="big">${bytes(snap.disk.free)}</span><span class="dim small">${T('space.panel.freeOf', { total: bytes(snap.disk.total) })}</span>` : html`<span class="big">${T('space.panel.title')}</span>`
  }</span><button type="button" class="btn" data-k="space:scan" data-act="space-scan" ${(sp.busy !== null || !sp.loaded) && html`aria-disabled="true"`}>${svg(ICON.refresh, 14, 'bold')}${T('space.panel.scan')}</button></div>${
    used !== null && html`<span class="sp-bar" aria-hidden="true"><i style="width:${used}%"></i></span>`
  }<p class="dim small">${!sp.loaded ? T('space.panel.loading') : snap ? T('space.panel.measured', { time: hhmm(snap.at) }) : T('space.panel.never')}</p></div>`
  const notes = [
    ...(sp.busy === 'run' && !sp.ask ? [T('space.panel.busyRun')] : []),
    ...(snap && snap.errors.length > 0 ? [T('space.panel.errors', { names: [...new Set(snap.errors)].map((e) => T(e)).join(', ') })] : []),
    // reason lines: values saved by 0.8.0 have no why (only the names line shows)
    ...(snap?.why ?? []).map((w) => {
      const reason = T(w.key, w.vars)
      return w.repo === null ? T('space.panel.why', { what: T(w.source), reason }) : T('space.panel.whyRepo', { what: T(w.source), repo: w.repo, reason })
    }),
    ...(snap?.whyMore ? [T('space.panel.whyMore', { n: snap.whyMore })] : []),
    ...(sp.note ? [sp.note] : [])
  ]
  return html`<div data-k="space">${top}${notes.length > 0 && html`<ul class="sp-note small dim">${notes.map((n) => html`<li>${svg(ICON.info, 12)}<span>${n}</span></li>`)}</ul>`}${doneBox(sp)}${progressBox(sp)}<div class="${scanning && 'dimmed'}">${worktrees(sp, byGroup('worktree'))}${branches(sp, byGroup('branch'))}${tmps(sp, byGroup('tmp'))}${
    byGroup('cache').length > 0 && html`<section class="sec" data-k="space:caches"><div class="sp-head"><h2>${T('space.panel.caches')}</h2></div></section><ul class="sp-rows">${byGroup('cache').map((r) => cacheRow(sp, r))}</ul>`
  }${
    byGroup('info').length > 0 && html`<section class="sec" data-k="space:only"><div class="sp-head"><h2>${T('space.panel.only')}</h2></div></section><ul class="sp-rows">${byGroup('info').map(infoRow)}</ul><p class="dim small sp-note">${svg(ICON.info, 12)}<span>${T('space.panel.onlyNote')}</span></p>`
  }${sp.loaded && !snap && html`<p class="dim small sp-note"><span>${T('space.panel.noRows')}</span></p>`}</div>${previewBox(sp)}${
    picked.length > 0 && html`<div class="sp-sticky" data-k="space:bar"><span><b>${T('space.panel.picked', { n: picked.length, size: size(sum(picked)) })}</b></span><button type="button" class="btn main" data-k="space:review" data-act="space-review" aria-expanded="${String(sp.ask !== null)}" ${(sp.busy !== null) && html`aria-disabled="true"`}>${T('space.panel.run')}</button></div>`
  }</div>`
}

// ── sending to the worker and presses ───────────

export interface SpaceCalls {
  get(): Promise<SpaceGet>
  scan(): Promise<{ scanId: string | null; busy: 'scan' | 'run' | null }>
  cancel(scanId: string): Promise<{ cancelled: boolean }>
  plan(items: readonly string[]): Promise<SpacePlan>
  /** asks again with the id of a "still checking" (pending) answer */
  planWait(planId: string): Promise<SpacePlan>
  run(key: string): Promise<{ runId: string | null; reason: 'busy' | 'changed' | 'already' | null }>
  /** only the row id is sent (the worker finds the path) */
  reveal(id: string): Promise<{ opened: 'self' | 'parent' | null }>
}
/** lang is called for each send: every request carries the language the panel uses then */
export const spaceCalls = (plugin: typeof orca.plugin, lang: () => string): SpaceCalls => ({
  get: () => plugin.request('space.get', { lang: lang() }),
  scan: () => plugin.request('space.scan', { lang: lang() }),
  cancel: (scanId) => plugin.request('space.cancel', { scanId }),
  plan: (items) => plugin.request('space.plan', { items: [...items], lang: lang() }, { timeoutMs: 120_000 }),
  planWait: (planId) => plugin.request('space.planWait', { planId, lang: lang() }, { timeoutMs: 120_000 }),
  run: (key) => plugin.request('space.run', { key, lang: lang() }),
  reveal: (id) => plugin.request('space.reveal', { id, lang: lang() })
})

export interface SpaceHost {
  state: { -readonly [K in keyof State]: State[K] }
  calls: SpaceCalls
  render(): void
  /** remembers the runId of an acknowledged result (so it does not show again after reopening) */
  acked: { get(): Promise<string | null>; set(runId: string): void }
}

export function createSpacePanel(host: SpaceHost) {
  const { state, calls } = host
  const sp = (): SpaceState => (state.space ??= { ...noSpace })
  const set = (patch: Partial<SpaceState>) => {
    state.space = { ...sp(), ...patch }
  }
  /** increases on every press; earlier check answers are dropped */
  let round = 0
  let runningId: string | null = null

  /** when rows change, drop vanished or no longer removable ones from the choice */
  const prune = (picked: readonly string[], snapshot: SpaceSnapshot | null): string[] => {
    const ok = new Set((snapshot?.rows ?? []).filter(removable).map((r) => r.id))
    return picked.filter((id) => ok.has(id))
  }

  /**
   * If the choice changes, the open preview no longer matches, so close it (what was previewed and what gets removed must agree).
   * A preview opened from one clear row does not depend on the choice and stays.
   */
  function dropAsk(): Partial<SpaceState> {
    const ask = sp().ask
    if (!ask || ask.ids.every((id) => id.startsWith('cache:'))) return {}
    round++
    return { ask: null }
  }

  async function load(): Promise<void> {
    try {
      const got = await calls.get()
      const acked = await host.acked.get()
      set({
        snapshot: got.snapshot, loaded: true, busy: got.busy, progress: got.progress, picked: prune(sp().picked, got.snapshot),
        done: got.done && got.done.runId !== acked ? got.done : sp().done, note: null
      })
    } catch {
      set({ loaded: true, note: T('space.panel.scanFailed') })
    }
    host.render()
  }

  async function scan(): Promise<void> {
    if (sp().busy !== null || !sp().loaded) return
    // so a late answer of a preview being checked does not reopen it
    round++
    set({ note: null, done: null, ask: null })
    try {
      const answer = await calls.scan()
      if (answer.scanId === null) set({ busy: answer.busy })
      else set({ busy: 'scan', progress: { scanId: answer.scanId, done: 0, total: 0, current: null } })
    } catch {
      set({ note: T('space.panel.scanFailed') })
    }
    host.render()
  }

  function cancelScan(): void {
    const id = sp().progress?.scanId
    if (id) void calls.cancel(id).catch(() => {})
  }

  // events from the worker, including actions this panel did not press (another panel)
  const onProgress = (p: SpaceProgress) => {
    set({ busy: 'scan', progress: p })
    host.render()
  }
  const onResult = (snapshot: SpaceSnapshot) => {
    const failed = snapshot.errors.includes('space.source.scan')
    set({ snapshot, loaded: true, picked: prune(sp().picked, snapshot), progress: null, note: failed ? T('space.panel.scanFailed') : null })
    host.render()
  }
  const onBusy = (busy: 'scan' | 'run' | null) => {
    // remove the progress line when the scan finished or stopped
    set({ busy, ...(busy !== 'scan' && { progress: null }) })
    host.render()
  }
  const onDone = (done: SpaceDone) => {
    runningId = null
    round++
    set({ done, ask: null, picked: sp().picked.filter((id) => !done.removed.includes(id)) })
    host.render()
    void load()
  }

  function pick(id: string): void {
    const row = sp().snapshot?.rows.find((r) => r.id === id)
    if (!row || !removable(row) || sp().busy !== null) return
    const picked = sp().picked
    set({ picked: picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id], ...dropAsk() })
    host.render()
  }
  /**
   * The select-all button of one section. Only that section's rows that can go are touched (also rows of folded repository
   * groups or hidden by "show more"); the choice in the other sections stays as it is. If all of them are already chosen,
   * clears just those.
   */
  function pickAll(group: PickGroup): void {
    if (!PICK_GROUPS.includes(group) || sp().busy !== null) return
    const ids = (sp().snapshot?.rows ?? []).filter((r) => removable(r) && r.group === group).map((r) => r.id)
    if (!ids.length) return
    const all = ids.every((id) => sp().picked.includes(id))
    set({ picked: all ? sp().picked.filter((id) => !ids.includes(id)) : [...new Set([...sp().picked, ...ids])], ...dropAsk() })
    host.render()
  }
  function toggleRepo(id: string): void {
    set({ repoOpen: sp().repoOpen === id ? null : id })
    host.render()
  }
  function toggleMore(): void {
    set({ tmpAll: !sp().tmpAll })
    host.render()
  }

  /** Opens the preview of ids, or of the choice. Closes it if already open. */
  function review(ids?: readonly string[]): void {
    const now = sp()
    if (now.busy !== null) return
    const list = ids ?? now.picked
    if (!list.length) return
    if (now.ask && !ids) {
      round++
      set({ ask: null })
      return host.render()
    }
    const mine = ++round
    set({ ask: { ids: list, plan: null, failed: false } })
    host.render()
    void follow(mine, list)
  }
  /** Receives the preview answer, asking again while the worker is still checking and it is not closed. */
  async function follow(mine: number, list: readonly string[]): Promise<void> {
    let ask: NonNullable<SpaceState['ask']>
    try {
      let plan = await calls.plan(list)
      for (let asked = 0; mine === round && plan.pending && asked < PLAN_POLLS; asked++) plan = await calls.planWait(plan.pending)
      ask = plan.pending ? { ids: list, plan: null, failed: true } : { ids: list, plan, failed: false }
    } catch {
      ask = { ids: list, plan: null, failed: true }
    }
    if (mine !== round) return
    set({ ask })
    host.render()
  }
  function cancelAsk(): void {
    if (sp().busy === 'run') return
    round++
    set({ ask: null })
    host.render()
  }

  async function confirm(): Promise<void> {
    const plan = sp().ask?.plan
    if (sp().busy !== null || !plan?.key || plan.rows.length === 0) return
    set({ busy: 'run', note: null })
    host.render()
    try {
      const answer = await calls.run(plan.key)
      if (answer.runId === null) {
        // changed or already done: nothing was removed. Close the preview so it is checked afresh.
        set({ busy: answer.reason === 'busy' ? 'scan' : null, ask: null, note: T(answer.reason === 'busy' ? 'space.panel.busyScan' : 'space.plan.changed') })
      } else runningId = answer.runId
    } catch (error) {
      // a late answer may still have worked, so do not say it failed; an event arrives when done
      const late = (error as { code?: string } | null)?.code === 'timeout'
      set({ note: T(late ? 'space.panel.doneUnsure' : 'space.panel.pvFailed'), ...(late ? {} : { busy: null }) })
    }
    host.render()
  }

  /** pressing the same row repeatedly sends once while waiting */
  const revealing = new Set<string>()
  /** The last note shown by opening. A successful open clears only this note, leaving removal and scan notes. */
  let revealNote: string | null = null
  async function reveal(id: string): Promise<void> {
    // only rows on screen (of the snapshot or the preview) are sent
    const known = (sp().snapshot?.rows ?? []).some((r) => r.id === id) || (sp().ask?.plan?.rows ?? []).some((r) => r.id === id)
    if (!known || revealing.has(id)) return
    revealing.add(id)
    let note: string | null = null
    try {
      const answer = await calls.reveal(id)
      note = answer.opened === 'parent' ? T('space.panel.revealParent') : answer.opened === null ? T('space.panel.revealFailed') : null
    } catch {
      note = T('space.panel.revealFailed')
    } finally {
      revealing.delete(id)
    }
    if (note !== null) {
      revealNote = note
      set({ note })
    } else if (revealNote !== null && sp().note === revealNote) {
      revealNote = null
      set({ note: null })
    }
    host.render()
  }

  function ack(): void {
    const done = sp().done
    if (done) host.acked.set(done.runId)
    set({ done: null })
    host.render()
  }

  return { load, scan, cancelScan, onProgress, onResult, onBusy, onDone, pick, pickAll, toggleRepo, toggleMore, review, cancelAsk, confirm, reveal, ack, running: () => runningId }
}
