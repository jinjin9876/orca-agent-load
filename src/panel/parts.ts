// Small parts used in several places: icons, colour dots, truncated text, badges.
import { ETC } from '../config'
import { LANGS, t } from '../i18n'
import { fmtNum } from '../i18n/format'
import type { BotRef, OwnerView } from '../protocol'
import { html } from './html'
import type { Html } from './html'
import { currentLang, T } from './tr'

const CIRCLE = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z'
export const CHAT = 'M4 5h16v11H10l-4 3.5V16H4z'
export const ICON = {
  busy: 'M12 3.5 2.5 20h19L12 3.5z M12 10v4.5 M12 17.2v.1',
  ok: `${CIRCLE} M8 12.2l2.8 2.8L16 9.5`,
  bad: `${CIRCLE} M9 9l6 6 M15 9l-6 6`,
  wait: 'M12 3a9 9 0 1 0 9 9',
  refresh: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3 M19.5 4.5v4h-4',
  info: `${CIRCLE} M12 11v5 M12 7.8v.1`,
  // Dot of a note line that cannot be pressed, so it is not confused with the help button (info).
  note: 'M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  empty: CIRCLE,
  run: `${CIRCLE} M10 8.8l5 3.2-5 3.2z`,
  ask: `${CIRCLE} M9.6 9.3a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.4v.6 M12 16.8v.1`,
  clock: `${CIRCLE} M12 7v5l3 2`,
  chat: CHAT,
  chip: 'M7 7h10v10H7z M10 3.5V7 M14 3.5V7 M10 17v3.5 M14 17v3.5 M3.5 10H7 M3.5 14H7 M17 10h3.5 M17 14h3.5',
  dots: 'M6 12h.01 M12 12h.01 M18 12h.01',
  yield: 'M7 6l5 5 5-5 M7 13l5 5 5-5',
  seats: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  gauge: 'M4 17a8 8 0 1 1 16 0 M12 17l4-5',
  week: 'M4 6h16v14H4z M4 10h16 M8 3.5V6 M16 3.5V6',
  quick: 'M13 3 5 13.5h6L10.5 21 19 10h-6z',
  folder: 'M3.5 6.5h5.5l2 2.2h9.5v9.8h-17z',
  closed: 'M9 6l6 6-6 6',
  opened: 'M6 9l6 6 6-6',
  up: 'M6 15l6-6 6 6',
  first: 'M12 19V5 M6 11l6-6 6 6',
  sliders: 'M4 7h10 M18 7h2 M4 17h4 M12 17h8 M16 5v4 M10 15v4',
  minus: 'M6 12h12',
  plus: 'M12 6v12 M6 12h12'
}
export const GB = 1024 ** 3
export const bytes = (value: number) =>
  value >= GB * 0.9995 ? T('common.gb', { n: fmtNum(currentLang(), value / GB, 1) }) : T('common.mb', { n: Math.round(value / 1024 ** 2) })
/** 0 minutes shows as "under a minute"; past a day it is shortened to days. */
export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return T('common.underMinute')
  if (minutes < 60) return T('common.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return T('common.days', { n: Math.floor(hours / 24) })
  return minutes % 60 ? `${T('common.hours', { n: hours })} ${T('common.minutes', { n: minutes % 60 })}` : T('common.hours', { n: hours })
}
/**
 * Used to recognise worker-written text by name. The worker writes in the request's language and the panel's language may
 * change afterwards, so compare with the text of every language. The key's text is what the worker uses (it builds with the
 * same key).
 */
export const sameText = (text: string, key: string): boolean => LANGS.some((lang) => t(lang, key) === text)
let foldPatterns: RegExp[] | null = null
/** is this the "N others" row (the fold of miscellaneous processes) */
export function isFold(name: string): boolean {
  if (!foldPatterns) {
    const mark = '\u0000'
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    foldPatterns = [...new Set(LANGS.map((lang) => t(lang, 'common.fold', { n: mark })))].map((text) => new RegExp(`^${escape(text).replace(mark, '\\d+')}$`))
  }
  return foldPatterns.some((pattern) => pattern.test(name))
}
/**
 * Turns an owner key ('bot:abc') into text usable in a CSS variable name: anything but letters, digits, underscore and
 * hyphen becomes _ plus its hex code.
 */
const token = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`)
/** Owners on the current screen (owners of the snapshot), set when view() starts: unknown keys use the "other" colour. */
let known = new Set<string>()
export const useOwners = (owners: readonly OwnerView[]): void => {
  known = new Set(owners.map((o) => o.key))
}
export const color = (id: string) => `--c:var(--b-${token(known.has(id) ? id : ETC.id)})`
/**
 * Owner colours are decided by the worker (owners). Dark and light values are produced at once. "Other" always exists even
 * if not in owners.
 */
export const botColors = (owners: readonly OwnerView[]): string => {
  const set = (tone: 'dark' | 'light') =>
    [...owners.filter((o) => o.key !== ETC.id).map((o) => `--b-${token(o.key)}:${o.color[tone]}`), `--b-${ETC.id}:${owners.find((o) => o.key === ETC.id)?.color[tone] ?? ETC[tone]}`].join(';')
  return `:root{${set('dark')}}:root.light{${set('light')}}`
}
export const dot = (bot: BotRef) => html`<span class="dot" aria-hidden="true" style="${color(bot.id)}"></span>`
export const svg = (path: string, size: number, tone = '', label = '') =>
  html`<svg width="${size}" height="${size}" viewBox="0 0 24 24" class="${tone}" ${label ? html`role="img" aria-label="${label}"` : html`aria-hidden="true"`}><path d="${path}"></path></svg>`
/** Text that may be truncated; the tooltip shows it all. */
export const cut = (text: string, tone = '') => html`<span class="e ${tone}" title="${text}">${text}</span>`

export function badge(icon: string, text: string, tone = '', big = false, tip = ''): Html {
  return html`<span class="badge ${big && 'big'}" ${tip && html`title="${tip}"`}>${svg(icon, big ? 11 : 10, `bold ${tone}`)}${text}</span>`
}
