// The screen of the record: choosing the period of the Now tab line graphs, and lines drawn from the worker's record.
import { assert, test } from 'orca/testing'
import { AT, busy, waits } from '../fixtures/screens'
import type { HistoryPoint } from '../protocol'
import { noControls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { noLang } from './lang'
import { noOrder } from './plan'
import { RANGES, rangeNote, rangeRow, seriesLine, type Range, type SeriesView } from './series'
import { noSetup } from './setup'
import { useLang } from './tr'
import { view, type State } from './view'

const MIN = 60_000
const MB = 1024 ** 2
const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false, ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const series = (range: '1h' | '24h' | '7d', points: HistoryPoint[], more: Partial<SeriesView> = {}): SeriesView => ({ range, at: AT, from: AT - 60 * MIN, to: AT, points, ...more })
const pt = (minutesAgo: number, cpu: number, mem: number | null = 1000, gpu: number | null = 20): HistoryPoint => [AT - minutesAgo * MIN, cpu, mem, gpu]
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|')
const polylines = (html: string) => [...html.matchAll(/<polyline points="([^"]*)"/g)].map((m) => m[1])

test('period choice: four options, 1 hour by default, only the chosen one checked', () => {
  useLang('ko')
  assert.deepEqual([...RANGES], ['open', '1h', '24h', '7d'])
  const checked = (range?: Range) => [...rangeRow(state(range ? { range } : {})).text.matchAll(/data-value="([^"]+)" aria-checked="(true|false)"/g)].map((m) => `${m[1]}:${m[2]}`)
  assert.deepEqual(checked(), ['open:false', '1h:true', '24h:false', '7d:false'])
  assert.deepEqual(checked('7d'), ['open:false', '1h:false', '24h:false', '7d:true'])
  assert.deepEqual(plain(rangeRow(state()).text).split('|').filter(Boolean), ['패널 연 동안', '1시간', '24시간', '7일'])
  assert.ok(rangeRow(state()).text.includes('role="radiogroup"'))
  // the chooser buttons have data-act range and always show, whether or not there is a value yet
  assert.equal([...rangeRow(state()).text.matchAll(/data-act="range"/g)].length, 4)
})

test('line: drawn on a time axis (left end is the start of the period, right end now), height from 0 to the total', () => {
  const s = state({ range: '1h', series: series('1h', [pt(60, 0), pt(30, 8), pt(0, 16)]) })
  const html = seriesLine(s, 'cpu', 16, '이름')!.text
  assert.deepEqual(polylines(html), ['0.0,23.0 50.0,12.0 100.0,1.0'])
  assert.ok(html.includes('aria-label="이름"'))
})

test('line: gaps (null) split it, and a lone point still shows', () => {
  const s = state({ range: '1h', series: series('1h', [pt(60, 3), pt(59, 3), null, pt(30, 3), null, pt(10, 3), pt(9, 3)]) })
  const lines = polylines(seriesLine(s, 'cpu', 16, 'x')!.text)
  assert.equal(lines.length, 3)
  // a lone point (30 minutes ago) as a short horizontal line
  assert.ok(/^50\.0,\d+\.\d 5\d\.\d,\d+\.\d$/.test(lines[1]), lines[1])
})

test('line: memory converts MB to bytes, and a null GPU breaks at that point', () => {
  const s = state({ range: '24h', series: series('24h', [pt(1440, 1, 2048, 10), pt(720, 1, 4096, null), pt(0, 1, 8192, 30)], { from: AT - 1440 * MIN }) })
  const mem = polylines(seriesLine(s, 'memory', 8192 * MB, 'm')!.text)
  assert.deepEqual(mem, ['0.0,17.5 50.0,12.0 100.0,1.0'])
  const gpu = polylines(seriesLine(s, 'gpu', 100, 'g')!.text)
  // the middle point is null, so both become lone points
  assert.equal(gpu.length, 2)
})

test('line: a period without record shows only the baseline, and a single point is drawn', () => {
  const none = seriesLine(state({ range: '1h', series: series('1h', []) }), 'cpu', 16, 'x')!.text
  assert.equal(polylines(none).length, 0)
  assert.ok(none.includes('<line'))
  assert.equal(polylines(seriesLine(state({ range: '1h', series: series('1h', [pt(5, 3)]) }), 'cpu', 16, 'x')!.text).length, 1)
})

test('line: with "while the panel was open", or before the record arrives, it draws from what was read (null)', () => {
  assert.equal(seriesLine(state({ range: 'open', series: series('1h', [pt(5, 3)]) }), 'cpu', 16, 'x'), null)
  assert.equal(seriesLine(state({ range: '1h' }), 'cpu', 16, 'x'), null)
  assert.equal(seriesLine(state({ range: '1h', series: null }), 'cpu', 16, 'x'), null)
  // a record of another period is not used
  assert.equal(seriesLine(state({ range: '24h', series: series('1h', [pt(5, 3)]) }), 'cpu', 16, 'x'), null)
})

test('description: per period, loading, no record', () => {
  useLang('ko')
  assert.equal(rangeNote(state({ range: 'open' })), '선은 패널을 연 동안의 최근 변화')
  assert.equal(rangeNote(state({ range: '1h', series: series('1h', [pt(5, 3)]) })), '선은 패널을 닫아 둔 때를 포함한 최근 1시간의 변화')
  assert.equal(rangeNote(state({ range: '7d', series: series('7d', [pt(5, 3)]) })), '선은 패널을 닫아 둔 때를 포함한 최근 7일의 변화')
  assert.equal(rangeNote(state({ range: '24h' })), '기록을 불러오는 중')
  assert.equal(rangeNote(state({ range: '1h', series: series('1h', []) })), '이 기간의 기록이 아직 없어요')
})

test('Now tab: the period choice sits above the tiles and recorded lines go into them; other tabs have none', () => {
  const s = state({ range: '1h', series: series('1h', [pt(60, 1), pt(0, 12)]) })
  const html = view(s).text
  assert.ok(html.includes('data-k="range:1h"'))
  assert.ok(html.indexOf('data-k="range:1h"') < html.indexOf('class="card tile"'))
  assert.ok(polylines(html).length >= 3, 'a tile has no line')
  assert.ok(!view(state({ tab: 'wait' })).text.includes('data-act="range"'))
  assert.ok(!view(state({ tab: 'work' })).text.includes('data-act="range"'))
})

test('a period an old worker could not give (missing) draws from what was read, labelled like "while open" (not stuck on loading)', () => {
  useLang('ko')
  const gone = state({ range: '1h', series: series('1h', [], { missing: true }) })
  assert.equal(seriesLine(gone, 'cpu', 16, 'x'), null)
  assert.equal(rangeNote(gone), '선은 패널을 연 동안의 최근 변화')
})
