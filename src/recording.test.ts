// The worker side: the 1-minute timer, status bar, history.get, sending notifications and saving on stop, with a fake orca and
// clock.
import { assert, test } from 'orca/testing'
import { busy } from './fixtures/screens'
import type { HistoryPoint, Snapshot } from './protocol'
import { startRecording, type RecordingOrca } from './recording'
import type { Lang } from './i18n/index'

const MIN = 60_000
const NOON = new Date(2026, 11, 6, 12, 0, 0).getTime()

interface Rig {
  calls: [string, unknown][]
  data: Map<string, unknown>
  handlers: Record<string, (input: unknown) => Promise<unknown>>
  timers: { fn: () => void; ms: number; cleared: boolean }[]
  settings: Record<string, unknown>
  delivered: boolean | 'throw'
  hostBroken: Set<string>
  has: Set<string> | null
  setNow(t: number): void
  samples: { heavy: boolean }[]
  snapshot: Snapshot | null
}
function rig(more: Partial<Pick<Rig, 'settings' | 'delivered' | 'has'>> = {}, lang: Lang = 'ko') {
  let now = NOON
  const r: Rig = { calls: [], data: new Map(), handlers: {}, timers: [], settings: {}, delivered: true, hostBroken: new Set(), has: null, setNow: (t) => (now = t), samples: [], snapshot: null, ...more }
  const orca: RecordingOrca = {
    storage: {
      get: async (k) => (r.data.has(k) ? r.data.get(k) : null),
      set: async (k, v) => void r.data.set(k, JSON.parse(JSON.stringify(v))),
      delete: async (k) => void r.data.delete(k),
      keys: async () => [...r.data.keys()]
    },
    settings: { get: async () => r.settings, onDidChange: () => ({ dispose: () => {} }) },
    host: {
      has: (m) => !r.has || r.has.has(m),
      call: async (method, params) => {
        r.calls.push([method, params])
        if (r.hostBroken.has(method)) throw Object.assign(new Error('denied'), { code: 'capability_denied' })
        if (method === 'notifications.show') {
          if (r.delivered === 'throw') throw new Error('notification failed')
          return { delivered: r.delivered }
        }
        return { ok: true }
      }
    },
    panels: { handle: (name, fn) => ((r.handlers[name] = fn as (input: unknown) => Promise<unknown>), { dispose: () => {} }) }
  }
  const handle = startRecording({
    orca,
    collector: {
      sample: async (heavy) => {
        r.samples.push({ heavy })
        return r.snapshot ?? { ...busy, at: now }
      },
      latest: () => null
    },
    lang: async () => lang,
    now: () => now,
    timer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      r.timers.push(t)
      return () => void (t.cleared = true)
    },
    platform: 'darwin'
  })
  return { r, handle }
}
const bar = (r: Rig) => r.calls.filter(([m]) => m === 'statusBar.update').map(([, p]) => p as Record<string, unknown>)
const shown = (r: Rig) => r.calls.filter(([m]) => m === 'notifications.show').map(([, p]) => p as { title: string; body: string })
async function ticks(x: ReturnType<typeof rig>, count: number, from = NOON) {
  for (let i = 0; i < count; i++) {
    x.r.setNow(from + i * MIN)
    await x.handle.tick()
  }
}

test('timer: every minute, first after 20 seconds; stopping clears the timers', async () => {
  const x = rig()
  assert.deepEqual(x.r.timers.map((t) => t.ms).sort((a, b) => a - b), [20_000, 60_000])
  await x.handle.stop()
  assert.ok(x.r.timers.every((t) => t.cleared))
})

test('status bar: CPU and waiting count, warning colour when busy; only CPU when nobody waits', async () => {
  const x = rig()
  await ticks(x, 1)
  const [one] = bar(x.r)
  assert.equal(one.id, 'load')
  assert.equal(one.text, 'CPU 12.4 · 대기 ' + busy.waiting.length)
  assert.equal(one.tone, 'warning')
  assert.equal(one.visible, true)
  assert.ok(typeof one.tooltip === 'string' && (one.tooltip as string).includes('12.4'))
  const calm = rig()
  calm.r.snapshot = { ...busy, cpu: { used: 3.2, unassigned: 0.1, busy: false }, waiting: [] }
  await ticks(calm, 1)
  assert.deepEqual([bar(calm.r)[0].text, bar(calm.r)[0].tone], ['CPU 3.2', 'neutral'])
})

test('hiding the status bar in settings keeps recording', async () => {
  const x = rig({ settings: { 'statusBar.visible': false } })
  await ticks(x, 3)
  assert.ok(bar(x.r).every((b) => b.visible === false))
  const out = (await x.r.handlers['history.get']({ range: '1h' })) as { points: HistoryPoint[] }
  assert.equal(out.points.filter((p) => p !== null).length, 3)
})

test('a refused status bar call does not stop recording or throw', async () => {
  const x = rig()
  x.r.hostBroken.add('statusBar.update')
  await ticks(x, 2)
  const out = (await x.r.handlers['history.get']({})) as { points: HistoryPoint[] }
  assert.equal(out.points.filter((p) => p !== null).length, 2)
})

test('history.get: returns the range, 1 hour if unknown, and never throws on broken input', async () => {
  const x = rig()
  await ticks(x, 2)
  const get = x.r.handlers['history.get']
  for (const [input, range] of [[{ range: '24h' }, '24h'], [{ range: '7d' }, '7d'], [{ range: 'x' }, '1h'], [{}, '1h'], [undefined, '1h'], [null, '1h'], ['문자', '1h']] as const) {
    const out = (await get(input)) as { range: string; points: HistoryPoint[] }
    assert.equal(out.range, range)
    assert.equal(out.points.filter((p) => p !== null).length >= 1, true)
  }
})

test('when the worker stops, unwritten records are saved', async () => {
  const x = rig()
  await ticks(x, 3)
  assert.deepEqual([...x.r.data.keys()].filter((k) => k.startsWith('rec:')), [])
  await x.handle.stop()
  assert.equal([...x.r.data.keys()].filter((k) => k.startsWith('rec:')).length, 1)
})

test('heavy reads at first and every 10 minutes', async () => {
  const x = rig()
  await ticks(x, 25)
  assert.deepEqual(x.r.samples.map((s, i) => (s.heavy ? i : -1)).filter((i) => i >= 0), [0, 10, 20])
})

test('notification: sent once in the stored language (Korean) after 30 busy minutes', async () => {
  const x = rig()
  x.r.snapshot = { ...busy }
  await ticks(x, 40)
  const sent = shown(x.r)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].title, '맥이 바빠요')
  assert.ok(/^맥이 30분째 바빠요\./.test(sent[0].body), sent[0].body)
})

test('notification: undelivered, throwing or refused is not resent and recording continues', async () => {
  for (const delivered of [false, 'throw'] as const) {
    const x = rig({ delivered })
    await ticks(x, 45)
    assert.equal(shown(x.r).length, 1, String(delivered))
    const out = (await x.r.handlers['history.get']({ range: '1h' })) as { points: HistoryPoint[] }
    assert.ok(out.points.filter((p) => p !== null).length >= 45, String(delivered))
  }
  const denied = rig()
  denied.r.hostBroken.add('notifications.show')
  await ticks(denied, 45)
  assert.equal(shown(denied.r).length, 1)
})

test('notification: not called if this Orca lacks notifications.show', async () => {
  const x = rig({ has: new Set(['statusBar.update']) })
  await ticks(x, 40)
  assert.equal(shown(x.r).length, 0)
})

test('notification: ones turned off are not sent', async () => {
  const x = rig({ settings: { 'notify.busy': false } })
  await ticks(x, 40)
  assert.equal(shown(x.r).length, 0)
})

test('off macOS no timers or calls, and history.get is empty', async () => {
  const r = rig()
  const other = startRecording({
    orca: { ...({} as RecordingOrca), panels: { handle: (name, fn) => ((r.r.handlers[name] = fn as (i: unknown) => Promise<unknown>), { dispose: () => {} }) }, storage: { get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => [] }, settings: { get: async () => ({}), onDidChange: () => ({ dispose: () => {} }) }, host: { has: () => true, call: async () => ({}) } },
    collector: { sample: async () => null, latest: () => null }, lang: async () => 'en', now: () => NOON, timer: () => () => {}, platform: 'linux'
  })
  await other.tick()
  await other.stop()
  assert.deepEqual(await r.r.handlers['history.get']({ range: '24h' }), { range: '24h', points: [] })
})

test('the remaining size in a notification uses the decimal mark of the stored language', async () => {
  for (const [lang, want] of [['de', '8,5'], ['en', '8.5']] as const) {
    const x = rig({}, lang)
    x.r.snapshot = { ...busy, at: NOON, cpu: { ...busy.cpu!, busy: false }, disk: { free: 8.5 * 1024 ** 3, total: 500 * 1024 ** 3, low: true } }
    await ticks(x, 1)
    assert.equal(shown(x.r).length, 1)
    assert.ok(shown(x.r)[0].body.includes(want), shown(x.r)[0].body)
  }
})
