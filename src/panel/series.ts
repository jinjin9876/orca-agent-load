// Line graphs of the Now tab tiles: choosing the period ('while the panel was open', or 1 hour, 24 hours, 7 days recorded by
// the worker) and drawing from the record.
// The record comes from the worker's history.get. Until it arrives, lines are drawn from what the panel read, as before.
import type { HistoryPoint, HistoryRange } from '../protocol'
import { html, type Html } from './html'
import { T } from './tr'
import type { State } from './view'

export type Range = 'open' | HistoryRange
export const RANGES: readonly Range[] = ['open', '1h', '24h', '7d']
/** period of a newly opened panel */
export const DEFAULT_RANGE: Range = '1h'
const LABEL: Record<Range, string> = { open: 'extras.range.open', '1h': 'extras.range.h1', '24h': 'extras.range.h24', '7d': 'extras.range.d7' }
const PERIOD: Record<HistoryRange, string> = { '1h': 'extras.range.h1', '24h': 'extras.range.h24', '7d': 'extras.range.d7' }

/** The record from the worker. from to to is the horizontal range of the line (ms). */
export interface SeriesView {
  range: HistoryRange
  /** when it was received (ms) */
  at: number
  from: number
  to: number
  points: readonly HistoryPoint[]
  /** An old worker, so no record came (no history.get). Draw from what was read; the label is that of "while the panel was open". */
  missing?: boolean
}
export const isRange = (value: unknown): value is Range => (RANGES as readonly unknown[]).includes(value)
export const rangeOf = (s: Pick<State, 'range'>): Range => s.range ?? DEFAULT_RANGE

/** the small switch for choosing the period */
export function rangeRow(s: State): Html {
  const now = rangeOf(s)
  return html`<div class="seg" role="radiogroup" aria-label="${T('extras.range.label')}" data-k="range-seg">${RANGES.map(
    (r) => html`<button type="button" role="radio" data-k="range:${r}" data-act="range" data-value="${r}" aria-checked="${String(r === now)}" tabindex="${r === now ? 0 : -1}">${T(LABEL[r])}</button>`
  )}</div>`
}

/** the description at the right of a tile heading */
export function rangeNote(s: State): string {
  const range = rangeOf(s)
  if (range === 'open') return T('now.tiles.note')
  if (s.series?.range === range && s.series.missing) return T('now.tiles.note')
  if (s.series?.range !== range) return T('extras.range.loading')
  return s.series.points.some((p) => p !== null) ? T('extras.range.note', { period: T(PERIOD[range]) }) : T('extras.range.empty')
}

const MB = 1024 ** 2
/**
 * A line drawn from the record: time of the period (from to to) across, 0 to cap up. Gaps in the record (null) split the line.
 * null if "while the panel was open" is chosen or the record for this period has not arrived (the caller draws what it read).
 */
export function seriesLine(s: State, key: 'cpu' | 'memory' | 'gpu', cap: number, label: string): Html | null {
  const range = rangeOf(s)
  const data = s.series
  if (range === 'open' || !data || data.range !== range || data.missing) return null
  const span = Math.max(1, data.to - data.from)
  const pick = (p: NonNullable<HistoryPoint>): number | null => (key === 'cpu' ? p[1] : key === 'memory' ? (p[2] === null ? null : p[2] * MB) : p[3])
  const segments: string[][] = [[]]
  for (const p of data.points) {
    const value = p === null ? null : pick(p)
    if (p === null || value === null) {
      if (segments.at(-1)!.length) segments.push([])
      continue
    }
    const x = Math.min(100, Math.max(0, ((p[0] - data.from) / span) * 100))
    segments.at(-1)!.push(`${x.toFixed(1)},${(23 - (Math.min(value, cap) / cap) * 22).toFixed(1)}`)
  }
  const lines = segments.filter((seg) => seg.length).map((seg) => {
    // a lone point shows as a short horizontal line
    if (seg.length > 1) return seg
    const [x, y] = seg[0].split(',')
    return [seg[0], `${Math.min(100, Number(x) + 0.5).toFixed(1)},${y}`]
  })
  return html`<svg class="line" viewBox="0 0 100 24" preserveAspectRatio="none" role="img" aria-label="${label}"><line x1="0" y1="23.5" x2="100" y2="23.5" vector-effect="non-scaling-stroke"></line>${
    lines.map((seg) => html`<polyline points="${seg.join(' ')}" vector-effect="non-scaling-stroke"></polyline>`)
  }</svg>`
}
