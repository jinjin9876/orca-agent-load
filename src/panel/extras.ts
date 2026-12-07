// Drawing the small boxes: the disk line and stuck emulator warnings at the top of the Now tab, and the weekly Claude usage at
// the top of the Queue tab. The worker judges (disk, usage, stuck in the snapshot); the panel only draws what it got.
import { fmtNum } from '../i18n/format'
import { textLang } from '../i18n/index'
import type { ControlKey, Item, Snapshot, Unit } from '../protocol'
import { keyText, sameKey } from './controls'
import { html, type Html } from './html'
import { badge, bytes, GB, ICON, svg } from './parts'
import { currentLang, T } from './tr'

/** whole GB when more than 10GB is left (18GB), else one decimal (8.5GB) */
const freeText = (free: number): string => (free >= 10 * GB ? T('common.gb', { n: Math.round(free / GB) }) : bytes(free))

/** top of the Now tab: one line when free disk is below the threshold, one per stuck emulator; null if neither */
export function nowTop(snap: Snapshot | null): Html | null {
  const disk = snap?.disk?.low ? snap.disk : null
  const stuck = snap?.stuck ?? []
  if (!disk && !stuck.length) return null
  return html`<div class="xtop" data-k="xtop">${
    disk && html`<div class="xbox" data-k="x:disk" role="status">${svg(ICON.busy, 14, 'bold warn')}<span class="wrap">${T('extras.disk.low', { free: freeText(disk.free), pct: Math.round((disk.free / disk.total) * 100) })}</span></div>`
  }${stuck.map((s) => {
    const text = T('extras.stuck.line', { min: s.minutes, cpu: fmtNum(currentLang(), s.cpu, 1) })
    const value = s.canStop && s.key ? keyText(s.key) : null
    return html`<div class="xbox" data-k="x:stuck:${s.serial}" role="status">${svg(ICON.busy, 14, 'bold warn')}<span class="wrap">${text}</span>${
      value && html`<button type="button" class="plain" data-k="stuck:${value}" data-act="stuck" data-value="${value}" aria-label="${T('extras.stuck.stopLabel')}">${T('extras.stuck.stop')}</button>`
    }</div>`
  })}</div>`
}

/** badge on a stuck emulator's row, only when the row (unit, item) equals a key in the stuck list */
export function stuckBadge(snap: Snapshot | null, unit: Unit | null, item: Item): Html | false {
  if (!unit || item.kind !== 'emulator') return false
  const key: ControlKey = { unit: unit.id, kind: item.kind, name: item.name }
  const found = snap?.stuck?.find((s) => sameKey(s.key, key))
  return !!found && badge(ICON.busy, T('extras.stuck.badge'), 'warn', false, T('extras.stuck.badgeTip', { min: found.minutes }))
}

/** when this week's usage resets: weekday and time by the user's language rules */
const resetText = (ms: number): string => new Intl.DateTimeFormat(textLang(currentLang()), { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(ms))

/** top of the Queue tab: this week's Claude usage; hidden if unread or no Claude */
export function waitTop(snap: Snapshot | null): Html | null {
  const usage = snap?.usage
  if (!usage) return null
  const holds = usage.holds
  return html`<div class="xtop" data-k="xtop"><div class="xbox" data-k="x:usage" title="${T('extras.usage.tip')}">${svg(ICON.week, 14, 'bold')}<span class="wrap"><span>${T('extras.usage.week', { pct: Math.round(usage.percent), when: resetText(usage.resetsAt) })}</span>${
    holds !== null && holds > 0 && html`<span class="small dim">${T('extras.usage.holds', { n: holds })}</span>`
  }</span></div></div>`
}
