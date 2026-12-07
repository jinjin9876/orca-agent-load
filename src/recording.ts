// What the worker does without a panel: record every minute, update the status bar text, send notifications and answer the
// panel's line graph requests.
// With a status bar item in the manifest Orca keeps the worker running (so this timer runs with the panel closed).
// Reading is done by the light read (sample) of collect.ts; row shape and saving by record.ts.
import { fmtNum, rawNum } from './i18n/format'
import { t, type Lang } from './i18n/index'
import type { HistoryPoint, HistoryRange, Snapshot } from './protocol'
import { rangeOf, Recorder, sampleOf, type Notice } from './record'

/** The first record comes this long (ms) after the worker starts, when the panel and other reads crowd. */
const FIRST = 20_000
const EVERY = 60_000
/** oldest panel value used as is (ms) */
const PANEL_FRESH = 60_000
/** id of the status bar item (contributes.statusBarItems in orca-plugin.json) */
const BAR = 'load'

/** The part of the worker's orca used here. The real one is passed as is; tests pass a fake. */
export interface RecordingOrca {
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: never): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
  }
  settings: { get(): Promise<Record<string, unknown>>; onDidChange(listener: () => void): { dispose(): void } }
  host: { has(method: string): boolean; call(method: string, params: unknown): Promise<unknown> }
  panels: { handle(name: 'history.get', fn: (input: unknown) => unknown): { dispose(): void } }
}
export interface RecordingDeps {
  orca: RecordingOrca
  collector: {
    /** a light read; heavy reads the heavy tables afresh */
    sample(heavy: boolean, lang: Lang): Promise<Snapshot | null>
    /** the snapshot the panel read last */
    latest(): { at: number; snapshot: Snapshot } | null
  }
  /** the stored language (langResolved) */
  lang(): Promise<Lang>
  now(): number
  /** Sets a timer and returns its cancel function; once runs only once. Tests inject a fake. */
  timer?(fn: () => void, ms: number, once?: boolean): () => void
  platform?: string
}

/** The real timer, unref'd so it does not keep the worker from ending. */
const realTimer = (fn: () => void, ms: number, once = false): (() => void) => {
  const id = (once ? setTimeout(fn, ms) : setInterval(fn, ms)) as unknown as { unref?: () => void }
  id.unref?.()
  return () => (once ? clearTimeout(id as never) : clearInterval(id as never))
}

export function startRecording(d: RecordingDeps) {
  const { orca, collector } = d
  const mac = (d.platform ?? process.platform) === 'darwin'
  const recorder = new Recorder({
    storage: { get: (k) => orca.storage.get(k), set: (k, v) => orca.storage.set(k, v as never), delete: (k) => orca.storage.delete(k), keys: () => orca.storage.keys() },
    now: d.now,
    read: async (heavy) => {
      const snapshot = await collector.sample(heavy, await d.lang())
      return snapshot ? sampleOf(snapshot) : null
    },
    latest: (now) => {
      const last = collector.latest()
      return last && now - last.at <= PANEL_FRESH ? sampleOf(last.snapshot) : null
    },
    enabled: async () => {
      const s = await orca.settings.get()
      return { busy: s['notify.busy'] !== false, disk: s['notify.disk'] !== false }
    },
    notify: async (n: Notice) => {
      if (!orca.host.has('notifications.show')) return false
      const lang = await d.lang()
      // decimals use the language's decimal mark; integers stay (n, which picks the plural, must be a number)
      const vars = Object.fromEntries(Object.entries(n.vars).map(([k, v]) => [k, typeof v === 'number' && !Number.isInteger(v) ? rawNum(lang, v) : v]))
      try {
        const out = (await orca.host.call('notifications.show', { title: t(lang, n.titleKey), body: t(lang, n.bodyKey, vars) })) as { delivered?: boolean } | null
        return out?.delivered === true
      } catch {
        return false
      }
    }
  })

  // the panel's line graph; no record off macOS
  orca.panels.handle('history.get', async (input) => {
    const asked = input && typeof input === 'object' && !Array.isArray(input) ? (input as { range?: unknown }).range : undefined
    const range: HistoryRange = rangeOf(asked)
    const points: HistoryPoint[] = mac ? await recorder.series(range, d.now()) : []
    return { range, points }
  })

  /** Status bar text. Recording goes on even when set to hidden (visible: false). */
  async function bar(): Promise<void> {
    const s = recorder.lastSample
    if (!s || !orca.host.has('statusBar.update')) return
    try {
      const visible = (await orca.settings.get())['statusBar.visible'] !== false
      const lang = await d.lang()
      const vars = { cpu: fmtNum(lang, s.cpu, 1), n: s.waits }
      await orca.host.call('statusBar.update', {
        id: BAR, text: t(lang, s.waits > 0 ? 'extras.bar.text' : 'extras.bar.textFree', vars), tooltip: t(lang, 'extras.bar.tip', vars), tone: s.busy ? 'warning' : 'neutral', visible
      })
    } catch {
      // the record goes on even if the status bar fails
    }
  }

  let running = false
  /** every minute; skipped if the previous one has not finished */
  async function tick(): Promise<void> {
    if (!mac || running) return
    running = true
    try {
      await recorder.tick(d.now())
      await bar()
    } catch {
      // after one failure, go on next minute
    } finally {
      running = false
    }
  }

  const stops: (() => void)[] = []
  if (mac) {
    const timer = d.timer ?? realTimer
    stops.push(timer(() => void tick(), FIRST, true), timer(() => void tick(), EVERY))
    try {
      // follow turning the status bar on or off in settings at once
      const watch = orca.settings.onDidChange(() => void bar())
      stops.push(() => watch.dispose())
    } catch {
      // if it cannot be watched, it follows a minute later
    }
  }

  return {
    tick,
    /** When the worker stops (deactivate, within 2 seconds): stop timers and write what is unwritten. */
    async stop(): Promise<void> {
      for (const stop of stops.splice(0)) stop()
      if (mac) await recorder.flush().catch(() => {})
    }
  }
}
