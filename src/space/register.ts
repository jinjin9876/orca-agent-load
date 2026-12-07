// The real wiring of the Storage tab: connects the worker's command runner, storage and panel events to handlers.ts and
// registers the requests. worker.ts calls it with one line.
import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { discover, type Runner } from '../discover'
import type { Lang } from '../i18n/index'
import { parsePs, parseSimulators, PS_ARGS } from '../read'
import { findBin, fsGuard } from '../remove'
import { createSpace } from './handlers'
import type { SpaceDisk } from './protocol'

export interface SpaceWiring {
  run: Runner
  home: string
  uid: number
  /** decides the language from the request input (langOf of worker.ts) */
  langOf(input: unknown): Promise<Lang>
}

/** the second line of df -k -P: filesystem · 1K blocks · used · available … */
export function parseDf(text: string): SpaceDisk | null {
  const cols = (text.split('\n')[1] ?? '').trim().split(/\s+/)
  const total = Number(cols[1]) * 1024
  const free = Number(cols[3]) * 1024
  return Number.isFinite(total) && Number.isFinite(free) && total > 0 && free >= 0 ? { free, total } : null
}

let sequence = 0

export function registerSpace(orca: OrcaWorkerApi, wiring: SpaceWiring): ReturnType<typeof createSpace> {
  const { run, home } = wiring
  const space = createSpace({
    run,
    home,
    uid: wiring.uid,
    // this file is in <plugin>/src/space/
    pluginDir: fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, ''),
    now: () => Date.now(),
    store: { get: (key) => orca.storage.get(key), set: async (key, value) => void (await orca.storage.set(key, value as Parameters<typeof orca.storage.set>[1])) },
    post: (event, payload) => orca.panels.post(event, payload),
    discover: () => discover(run, home),
    readProcs: async () => {
      try {
        const procs = parsePs(await run('/bin/ps', PS_ARGS))
        // a Mac without the simulator tool (no Xcode) has no booted simulator
        const booted = findBin(['/usr/bin/xcrun']) ? parseSimulators(await run('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'booted', '-j'])).size : 0
        return { procs, booted }
      } catch {
        return null
      }
    },
    disk: async () => {
      try {
        return parseDf(await run('/bin/df', ['-k', '-P', home]))
      } catch {
        return null
      }
    },
    guard: fsGuard(),
    exists: (path) => stat(path).then(() => true, () => false),
    newId: () => `${Date.now().toString(36)}-${++sequence}`
  })
  orca.panels.handle('space.get', async () => space.get())
  orca.panels.handle('space.scan', async () => space.scan())
  orca.panels.handle('space.cancel', async (input) => space.cancel(input?.scanId))
  orca.panels.handle('space.plan', async (input) => space.plan({ items: input?.items, lang: await wiring.langOf(input) }))
  orca.panels.handle('space.planWait', async (input) => space.planWait({ planId: input?.planId, lang: await wiring.langOf(input) }))
  // only arrives when a person presses "Go ahead" in the panel
  orca.panels.handle('space.run', async (input) => space.run({ key: input?.key, lang: await wiring.langOf(input) }))
  // takes only a row id, never a path. It only reads, so it works while scanning or removing.
  orca.panels.handle('space.reveal', async (input) => space.reveal({ id: input?.id, lang: await wiring.langOf(input) }))
  return space
}
