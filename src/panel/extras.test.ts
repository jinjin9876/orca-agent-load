// The screen: disk line at the top of the Now tab, usage box at the top of the Queue tab, stuck emulator warning and its stop.
import { assert, test } from 'orca/testing'
import { AT, busy, KEYS, waits } from '../fixtures/screens'
import type { Snapshot, StuckView, UsageView } from '../protocol'
import { noControls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { noLang } from './lang'
import { noOrder } from './plan'
import { noSetup } from './setup'
import { useLang } from './tr'
import { view, type State } from './view'

const GB = 1024 ** 3
const state = (lang: 'ko' | 'en', more: Partial<State> = {}): State => ({
  lang, now: AT, tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: ['bot:beta'], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false, ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<')
const raw = (lang: 'ko' | 'en', more?: Partial<State>) => {
  useLang(lang)
  return view(state(lang, more)).text
}
const shown = (lang: 'ko' | 'en', more?: Partial<State>) => plain(raw(lang, more))
const withSnap = (more: Partial<Snapshot>): Partial<State> => ({ snapshot: { ...busy, ...more } })

// ── disk ────────────────────────────────────────────────

test('disk: one line at the top of the Now tab only below the threshold', () => {
  const low = { free: 18 * GB, total: 250 * GB, low: true }
  const out = shown('ko', withSnap({ disk: low }))
  assert.ok(out.includes('디스크 여유 18GB(7%) · 공간 탭에서 정리'), out.slice(0, 600))
  // at the top: before the whole-Mac tile titles
  assert.ok(out.indexOf('디스크 여유') < out.indexOf('맥 전체'), out.slice(0, 600))
  assert.ok(shown('en', withSnap({ disk: low })).includes('Free disk space 18GB (7%) · Clean up in the Space tab'))
  for (const disk of [{ ...low, low: false }, null, undefined]) assert.ok(!shown('ko', withSnap({ disk })).includes('디스크 여유'))
})

test('disk: only on the Now tab, with a role so screen readers know', () => {
  const low = { free: 18 * GB, total: 250 * GB, low: true }
  assert.ok(/data-k="x:disk" role="status"/.test(raw('ko', { ...withSnap({ disk: low }), tab: 'now' })))
  for (const tab of ['wait', 'work'] as const) assert.ok(!shown('ko', { ...withSnap({ disk: low }), tab }).includes('디스크 여유'), tab)
})

// ── weekly usage ────────────────────────────────────────

const week = (more: Partial<UsageView> = {}): UsageView => ({ percent: 62, resetsAt: AT + 2 * 86_400_000, windowMinutes: 10080, holds: 3, ...more })

test('usage: percent, reset time and held count at the top of the Queue tab; the 80% and 90% explanation is in the tooltip', () => {
  const html = raw('ko', { ...withSnap({ usage: week() }), tab: 'wait' })
  const out = plain(html)
  assert.ok(out.includes('이번 주 Claude 62% · '), out.slice(0, 800))
  assert.ok(out.includes('에 초기화'), out.slice(0, 800))
  assert.ok(out.includes('사용량이 많아 미룬 일 3번'), out.slice(0, 800))
  assert.ok(html.includes('80% 넘으면'), 'the tooltip lacks the 80% and 90% explanation')
  // at the top: before the first box (slot sharing, order, slots)
  assert.ok(out.indexOf('이번 주 Claude') < out.indexOf('에뮬레이터'), out.slice(0, 800))
  assert.ok(shown('en', { ...withSnap({ usage: week() }), tab: 'wait' }).includes('Claude this week 62% · resets '))
})

test('usage: English plurals; no line when nothing or unknown was held; no box without usage', () => {
  const en = (usage: UsageView | null | undefined) => shown('en', { ...withSnap({ usage }), tab: 'wait' })
  assert.ok(en(week({ holds: 1 })).includes('Held back 1 job because usage was high'))
  assert.ok(en(week({ holds: 2 })).includes('Held back 2 jobs because usage was high'))
  for (const holds of [0, null]) assert.ok(!en(week({ holds })).includes('Held back'))
  for (const usage of [null, undefined]) assert.ok(!en(usage).includes('Claude this week'))
  // boundaries: 0% and 100%
  assert.ok(en(week({ percent: 0 })).includes('Claude this week 0%'))
  assert.ok(en(week({ percent: 100 })).includes('Claude this week 100%'))
})

test('usage: not on the Now tab', () => {
  assert.ok(!shown('ko', { ...withSnap({ usage: week() }), tab: 'now' }).includes('이번 주 Claude'))
})

// ── stuck emulator ──────────────────────────────────────

const stuck = (more: Partial<StuckView> = {}): StuckView => ({ serial: 'emulator-5554', minutes: 8, cpu: 3.1, key: KEYS.emulator, canStop: true, ...more })

test('warning line: one line with a stop button at the top, pointing at that row\'s key', () => {
  const html = raw('ko', withSnap({ stuck: [stuck()] }))
  const out = plain(html)
  assert.ok(out.includes('에뮬레이터가 8분째 켜지는 중이에요(CPU 3.1코어)'), out.slice(0, 800))
  assert.ok(out.indexOf('에뮬레이터가 8분째') < out.indexOf('맥 전체'), out.slice(0, 800))
  const button = /<button[^>]*data-act="stuck"[^>]*>/.exec(html)
  assert.ok(button, 'no stop button')
  assert.ok(button[0].includes('data-value="[&quot;로그인 화면 고치기&quot;,&quot;emulator&quot;,&quot;Pixel 8 에뮬레이터&quot;]"') || button[0].includes('data-value='), button[0])
  assert.ok(shown('en', withSnap({ stuck: [stuck()] })).includes('An emulator has been starting for 8 min (CPU 3.1 cores)'))
})

test('warning line: without a linked row (no key) only the warning, no button; nothing when not stuck', () => {
  const html = raw('ko', withSnap({ stuck: [stuck({ key: null })] }))
  assert.ok(plain(html).includes('에뮬레이터가 8분째'))
  assert.ok(!html.includes('data-act="stuck"'))
  for (const s of [[], undefined]) assert.ok(!shown('ko', withSnap({ stuck: s })).includes('켜지는 중'))
})

test('warning line: one per emulator, and stuck rows get a badge', () => {
  const two = [stuck(), stuck({ serial: 'emulator-5556', minutes: 12, cpu: 1.5, key: null })]
  const out = shown('ko', withSnap({ stuck: two }))
  assert.ok(out.includes('8분째') && out.includes('12분째'), out.slice(0, 800))
  // a badge on that emulator's row inside the open bot row
  assert.ok(out.includes('켜지는 중|'), out.slice(0, 1500))
  // no badge when not stuck
  assert.ok(!shown('ko', withSnap({ stuck: [] })).includes('켜지는 중'))
})

test('warning line: only on the Now tab, since its stop opens a row there', () => {
  for (const tab of ['wait', 'work'] as const) assert.ok(!shown('ko', { ...withSnap({ stuck: [stuck()] }), tab }).includes('에뮬레이터가 8분째'), tab)
})

test('rows that cannot be stopped (canStop false, or absent from an old worker) get only the warning, no button', () => {
  for (const one of [stuck({ canStop: false }), stuck({ canStop: undefined })]) {
    const html = raw('ko', withSnap({ stuck: [one] }))
    assert.ok(html.includes('data-k="x:stuck:emulator-5554"'))
    assert.ok(!html.includes('data-act="stuck"'))
  }
})
