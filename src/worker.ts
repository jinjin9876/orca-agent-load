// The plugin's worker. Reads values when the panel asks, and while the status bar item keeps it alive, records every minute
// (recording.ts).
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { createCollector, realDeps } from './collect'
import { createControl } from './control'
import { startRecording, type RecordingOrca } from './recording'
import { LANGS, pickLang, t, type Lang } from './i18n/index'
import type { SetupAction } from './protocol'
import { createSetup } from './setup'
import { registerSpace } from './space/register'
import { createWorkers } from './workers'

const SETUP_ACTIONS: readonly string[] = ['install', 'hook-on', 'hook-off', 'remove'] satisfies SetupAction[]
const invalid = (message: string) => Object.assign(new Error(message), { code: 'invalid_params' })
const isLang = (value: unknown): value is Lang => typeof value === 'string' && (LANGS as readonly string[]).includes(value)

/**
 * Install and remove. The source files and version are read from where this plugin is installed (no path comes from the
 * panel). Things like %20 in the URL must be decoded. Created on first use; nothing is read before that.
 */
function pluginSetup(home: string, now: () => number) {
  const plugin = new URL('../', import.meta.url)
  let made: Promise<ReturnType<typeof createSetup>> | null = null
  return () =>
    (made ??= readFile(new URL('orca-plugin.json', plugin), 'utf8')
      .then((text) => String(JSON.parse(text).version ?? ''))
      .catch(() => '') // if the version cannot be read, createSetup refuses to change anything
      .then((version) => createSetup({ home, source: fileURLToPath(new URL('scheduler', plugin)), version, now })))
}

/** kept so the record can be saved when the worker stops (one record per worker) */
let recording: ReturnType<typeof startRecording> | null = null
/** The worker is stopping (Orca waits up to 2 seconds): stop timers and write what is not yet written. */
export async function deactivate(): Promise<void> {
  const stopping = recording
  recording = null
  await stopping?.stop()
}

export default function activate(orca: OrcaWorkerApi): void {
  /**
   * Language for each request: lang sent by the request; if missing or wrong, langResolved from storage; else English.
   * The value is only used within the request and passed as an argument (not kept globally, so concurrent requests in
   * different languages do not mix). No error even if storage cannot be read or the value is not text.
   */
  const langOf = async (input: unknown): Promise<Lang> => {
    const asked = typeof input === 'object' && input !== null ? (input as { lang?: unknown }).lang : undefined
    if (isLang(asked)) return asked
    let stored: unknown
    try {
      stored = await orca.storage.get('langResolved')
    } catch {
      stored = undefined
    }
    return pickLang(asked, typeof stored === 'string' ? stored : undefined)
  }
  const deps = realDeps()
  const setup = pluginSetup(deps.home, deps.now)
  // Disk thresholds come from the Orca settings (disk.pct, disk.gb); defaults if unreadable or broken.
  const diskRule = async () => {
    const s = await orca.settings.get()
    return { pct: s['disk.pct'], gb: s['disk.gb'] }
  }
  const collector = createCollector(deps, async () => {
    const value = await orca.storage.get('projectBots')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'))
  }, (procs) => control.held(procs), async () => (await setup()).read(), {
    // Colour number per owner, assigned once in the order first seen and never changed.
    get: () => orca.storage.get('colors'),
    set: async (colors) => void (await orca.storage.set('colors', colors))
  }, { diskRule })

  const control = createControl({
    run: deps.run,
    world: collector.world,
    storage: { get: (key) => orca.storage.get(key), set: async (key, value) => void (await orca.storage.set(key, value as Parameters<typeof orca.storage.set>[1])) },
    now: deps.now,
    sleep: deps.sleep,
    self: process.pid,
    workers: createWorkers()
  })
  orca.panels.handle('worker.stop', async (input) => control.stopWorker(input?.unit, input?.dispatch, input?.agent, await langOf(input)))
  // control checks the input.
  orca.panels.handle('control.look', async (input) => control.look(input?.key, await langOf(input)))
  orca.panels.handle('control.run', async (input) => control.run(input?.key, input?.action, input?.seen, await langOf(input)))
  orca.panels.handle('control.resume', async (input) => control.resume(input?.id, await langOf(input)))

  const actionOf = (value: unknown, lang: Lang): SetupAction => {
    if (!SETUP_ACTIONS.includes(value as string)) throw invalid(t(lang, 'err.worker.badAction'))
    return value as SetupAction
  }
  orca.panels.handle('setup.plan', async (input) => {
    const lang = await langOf(input)
    const action = actionOf(input?.action, lang)
    return (await setup()).plan(action, lang)
  })
  // only arrives when a person presses "Go ahead" in the panel
  orca.panels.handle('setup.run', async (input) => {
    const lang = await langOf(input)
    const action = actionOf(input?.action, lang)
    const key: unknown = input?.key
    if (typeof key !== 'string') throw invalid(t(lang, 'err.worker.keyText'))
    const result = await (await setup()).run(action, key, lang)
    await collector.setupChanged()
    return result
  })

  // Record, status bar and notifications that run with the panel closed. The status bar item in the manifest keeps the worker
  // alive.
  recording?.stop()
  recording = startRecording({ orca: orca as unknown as RecordingOrca, collector, lang: async () => langOf(undefined), now: deps.now })
  registerSpace(orca, { run: deps.run, home: deps.home, uid: process.getuid(), langOf })

  orca.panels.handle('snapshot.get', async (input) => collector.snapshot(input?.fresh === true, await langOf(input)))
  orca.panels.handle('settings.set', async (input) => {
    const lang = await langOf(input)
    const object = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x)
    if (!object(input?.patch) || !object(input?.was)) throw invalid(t(lang, 'err.worker.needPatch'))
    return collector.setSettings(input.patch, input.was, lang)
  })
  orca.panels.handle('waits.get', async (input) => {
    const days = input?.days
    if (days !== 1 && days !== 3 && days !== 7) {
      throw invalid(t(await langOf(input), 'err.worker.badDays'))
    }
    return collector.waits(days, await langOf(input))
  })
}
