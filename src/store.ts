// Reads the settings and tickets of the check script folder (mac-load). The only thing this file writes is settings.json.
// The check tool files, install record and our entry in the Claude settings are written by setup.ts, only when a person presses.
import { readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { PATHS } from './config'
import { t, type Lang } from './i18n/index'
import type { Schedule, Settings } from './protocol'
import { parseLimits } from './read'
import {
  formatSettings, LOCKED_KEY, parseHolds, parseSettings, parseTicket, readsSettings, SCRIPTS, settingProblem, slotsOf, TICKET_FILE, TICKET_STALE,
  type Hold, type SettingsFile, type Ticket
} from './schedule'

/** A missing file is not an error: other values show on a Mac without mac-load. Error text is in lang (the request's language). */
export const ifExists = (text: Promise<string>, lang: Lang): Promise<string | null> =>
  text.catch((error: { code?: string }) => {
    if (error.code === 'ENOENT') return null
    throw new Error(t(lang, 'err.store.fileRead', { code: error.code ?? t(lang, 'common.error.unknown') }))
  })

export interface ScheduleState {
  schedule: Schedule
  file: SettingsFile
  limits: string
}

/**
 * found: "project → bot" discovered from what Orca knows (the base table). projectBots: what the user wrote in plugin storage.
 * machine: this Mac's cores and memory (bytes), deciding default slots without a file; unknown (0) gives 2 emulators, 3 builds.
 */
export function createStore(
  home: string, now: () => number, projectBots: () => Promise<Record<string, string>>, found: () => Promise<Record<string, string>> = async () => ({}),
  machine: { cores: number; memory: number } = { cores: 0, memory: 0 }
) {
  const dir = `${home}/${PATHS.macLoad}`
  const defaults = slotsOf(machine)
  const path = `${dir}/settings.json`
  const queue = `${dir}/queue`

  async function read(lang: Lang): Promise<ScheduleState> {
    const at = now()
    const limits = (await ifExists(readFile(`${dir}/limits.env`, 'utf8'), lang)) ?? ''
    const fallback = parseLimits(limits, defaults)
    /** installed is false only when the check tool was read to be missing; unreadable is not reported as missing */
    const closed = (locked: Schedule['locked'], problem: string | null = null): ScheduleState => {
      const file = parseSettings(null, fallback, lang, defaults)
      return { schedule: { at, settings: file.settings, locked, problem, installed: locked !== 'missing' }, file, limits }
    }
    let text: string | null
    try {
      const scripts = await Promise.all(SCRIPTS.map((name) => ifExists(readFile(`${dir}/${name}`, 'utf8'), lang)))
      if (scripts[0] === null) return closed('missing')
      if (!scripts.every((s) => s !== null && readsSettings(s))) return closed('old-scripts')
      text = await ifExists(readFile(path, 'utf8'), lang)
    } catch (error) {
      return closed('unread', error instanceof Error ? error.message : null)
    }
    const file = parseSettings(text, fallback, lang, defaults)
    return { schedule: { at, settings: file.settings, locked: file.newer ? 'newer' : null, problem: file.problem, installed: true }, file, limits }
  }

  /** Callers filter liveness by pid. Here only stalled tickets (untouched for long) are dropped. */
  async function readQueue(lang: Lang): Promise<{ tickets: Ticket[]; holds: Hold[] }> {
    let names: string[]
    try {
      names = await readdir(queue)
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return { tickets: [], holds: [] }
      throw new Error(t(lang, 'err.store.folderRead'))
    }
    // a ticket vanishing while read got its slot: skip quietly
    const tickets = await Promise.all(
      names.filter((n) => TICKET_FILE.test(n)).map(async (name) => {
        try {
          const [text, { mtimeMs }] = await Promise.all([readFile(`${queue}/${name}`, 'utf8'), stat(`${queue}/${name}`)])
          return now() - mtimeMs > TICKET_STALE * 1000 ? null : parseTicket(text)
        } catch {
          return null
        }
      })
    )
    const held = names.includes('held.json') ? await ifExists(readFile(`${queue}/held.json`, 'utf8'), lang) : null
    return { tickets: tickets.filter((t) => t !== null), holds: parseHolds(held) }
  }

  let turn: Promise<unknown> = Promise.resolve()
  let writes = 0

  async function write(patch: Partial<Settings>, was: Partial<Settings>, lang: Lang): Promise<{ saved: boolean; reason: string | null; schedule: Schedule }> {
    const keys = Object.keys(patch) as (keyof Settings)[]
    const { schedule, file } = await read(lang)
    const no = (reason: string) => ({ saved: false, reason, schedule })
    if (!keys.length) return no(t(lang, 'err.store.nothing'))
    for (const key of keys) {
      if (settingProblem(key, patch[key], lang)) return no(t(lang, 'err.store.invalid'))
    }
    if (schedule.locked) return no(t(lang, LOCKED_KEY[schedule.locked]))
    // If the value the screen saw differs from the file, another window changed it first: do not overwrite.
    if (keys.some((key) => JSON.stringify(was[key]) !== JSON.stringify(schedule.settings[key]))) return no(t(lang, 'err.store.elsewhere'))
    const next = { ...schedule.settings, ...patch }
    // The scripts ignore the whole file if one field is wrong, so unchanged fields are checked again too.
    for (const key of ['emulator', 'build', 'quick', 'auto', 'preset'] as const) {
      if (settingProblem(key, next[key], lang)) return no(t(lang, 'err.store.invalid'))
    }
    if (next.preset === 'focus' && next.focus === null) return no(t(lang, 'err.store.needFocus'))
    // With fine settings and the same value as now there is nothing to write (a screen that saw broken settings sending late).
    if (!schedule.problem && keys.every((key) => JSON.stringify(patch[key]) === JSON.stringify(schedule.settings[key]))) return { saved: true, reason: null, schedule }

    const text = formatSettings(file, patch, await found().catch(() => ({})), await projectBots().catch(() => ({})))
    // write fully beside it and rename, so the scripts never read a half-written file
    const temp = `${dir}/.settings.${process.pid}.${++writes}.tmp`
    try {
      await writeFile(temp, text, { flag: 'wx' })
      await rename(temp, path)
    } catch (error) {
      await unlink(temp).catch(() => {})
      return no(t(lang, 'common.error.saveFailed', { reason: (error as { code?: string }).code ?? t(lang, 'common.error.unknown') }))
    }
    return { saved: true, reason: null, schedule: (await read(lang)).schedule }
  }

  return {
    read,
    readQueue,
    /** Write one at a time: judge the next from the file the previous save finished. */
    set(patch: Partial<Settings>, was: Partial<Settings>, lang: Lang): ReturnType<typeof write> {
      const mine = turn.then(() => write(patch, was, lang))
      turn = mine.catch(() => {})
      return mine
    }
  }
}
