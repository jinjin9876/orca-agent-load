// Reads the Mac's values into one snapshot. Runs only fixed commands and only reads; writing lives in store.ts.
import { execFile } from 'node:child_process'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { cpus, homedir, totalmem } from 'node:os'
import { ETC, PATHS } from './config'
import { publicHeld, type Fresh, type HeldRecord } from './control'
import {
  assignColors, botProjects, discover, ownerViews, paletteKeys, readColorSeed, remotesOf, toTrees, type Discovery, type RemoteCache, type Runner
} from './discover'
import { adbServerOf, createExtras, diskLow, DISK_RULE, validRule, holdsSince, STUCK_RULE, stuckEmulators, type DiskRule, type Extras, type ProcView } from './extras'
import { DEFAULT_LANG, t, type Lang } from './i18n/index'
import { buildGroups, buildHeavyWork, buildJobs, createPlaces, findOwners, isBuildSlot, isEmulatorSlot, isTestSlot, TEST_MAX, unitKey, type World } from './owners'
import type { BotRef, ControlKey, Held, ReadError, Settings, SetupState, Slot, SlotUser, Snapshot, StuckView, UsageView, WaitSummary } from './protocol'
import {
  causeOf, failText, ReadFailure, cpuRates, gpuRates, isBusy, keepTimes, parseCwds, parseGpuTimes, parseGpuTotal, parseMemoryFree, parseProgress,
  parsePs, parseReaped, parseSimulators, parseWorktrees, PS_ARGS, REAPED_PY, reapedRates, type Proc, type ProgressFile, type Worktree
} from './read'
import { findTargets } from './targets'
import { effectiveMax, pendingHolds, slotsOf, usedProjects, waitingRows } from './schedule'
import { createStore, ifExists } from './store'
import { episodes, firstRecordTime, isReason, lastOk, parseLog, quickUsers, totals, waitingNow, type LogRow } from './waits'
import { ORCA } from './workers'

/** Kept briefly so two panels share it. Must be shorter than the shortest refresh interval (1 second). */
const FAST = 500
const SLOW = 10_000
/** Bots and repositories Orca knows: slow values, so kept longer; read again on refresh. */
const DISCOVERY = 60_000
/** The difference with an older earlier value is not "now" (long interval, or the panel was closed and reopened). */
const STALE = 15_000
/** Minimum gap between two reads; shorter would show momentary spikes. */
const PRIME = 500
/**
 * When the recorder reads every minute and the previous read is not older than this, CPU comes from the difference (a 60-second
 * average).
 */
const STALE_LIGHT = 90_000
/**
 * The recorder's light read reuses the heavy tables (lsof, orca, simctl) up to this age, longer than the heavy interval
 * (10 minutes).
 */
const TABLES_LONG = 11 * 60_000
/** The tail of the log the snapshot reads: about 40 bytes a line, so over 6000 lines. */
const LOG_TAIL = 256 * 1024
/** the tail of the log read to count this week's held-back work */
const LOG_WEEK = 2 * 1024 * 1024
/** Largest size read while growing back to the start of the week; beyond it the held count is unknown (null). */
const LOG_WEEK_MAX = 32 * 1024 * 1024
/** Largest size read from the front to find the first line; if old non-9-column lines go on longer, the first line is unknown (null). */
const LOG_HEAD = 1024 * 1024

export interface Deps {
  home: string
  /** process.platform; unless 'darwin', no command is run */
  platform: string
  run: Runner
  /** total CPU ticks counted by the kernel */
  ticks(): { busy: number; total: number }
  cores: number
  memory: number
  now(): number
  sleep(ms: number): Promise<void>
  /** reads of disk, weekly usage and adb devices; without them (old tests) those fields are not made */
  extras?: Extras
}

/**
 * Variables by which git picks the repository. If the worker was started from somewhere like a git hook they are set, and
 * passing them on would give that repository's remote for any folder asked.
 * Settings the user set on purpose (GIT_CEILING_DIRECTORIES, GIT_DISCOVERY_ACROSS_FILESYSTEM, GIT_CONFIG_* and so on) stay.
 */
const GIT_PICKS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX'
]
/** environment given to the commands the worker runs (ps, lsof, git and so on) */
function commandEnv(): Record<string, string | undefined> {
  // without UTF-8, lsof and ps write non-ASCII folder names as \x escapes
  const env: Record<string, string | undefined> = { ...process.env, LC_ALL: 'en_US.UTF-8' }
  for (const name of GIT_PICKS) delete env[name]
  return env
}

function run(file: string, args: readonly string[], timeout = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { timeout, maxBuffer: 64 * 1024 * 1024, env: commandEnv() }
    execFile(file, args, options, (error, stdout, stderr) => {
      // lsof exits 1 even when it only missed some processes; use what was read
      if (!error || (file === LSOF && error.code === 1 && stdout)) resolve(stdout)
      // error.message contains the command line, so it is not used. The recording side writes text in the request's language (ReadFailure).
      else if (error.killed) reject(new ReadFailure('err.read.timeout', { n: timeout / 1000 }))
      else {
        // the cause git and gh write to stderr is kept only as one of three categories; the text is dropped (it may hold paths or tokens)
        const cause = file === GIT || file.endsWith('/gh') ? causeOf(String(stderr ?? '')) : null
        reject(error.code === undefined || error.code === null ? new ReadFailure('err.read.exitNone', undefined, cause) : new ReadFailure('err.read.exitCode', { code: error.code }, cause))
      }
    })
  })
}

const LSOF = '/usr/sbin/lsof'
const GIT = '/usr/bin/git'

export const realDeps = (): Deps => ({
  home: homedir(),
  platform: process.platform,
  run,
  extras: createExtras({ run, home: homedir(), now: () => Date.now(), env: process.env, orca: ORCA }),
  ticks() {
    let busy = 0
    let total = 0
    for (const { times: t } of cpus()) {
      const used = t.user + t.nice + t.sys + t.irq
      busy += used
      total += used + t.idle
    }
    return { busy, total }
  },
  cores: cpus().length,
  memory: totalmem(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms))
})

/**
 * The same answer for ttl. Calls while running share that answer. Failures are not kept.
 * fresh does not use a kept answer; if running, reads again after it (overlapping reads would mix earlier values).
 * variant is what changes the answer's text (the request's language). An answer read for another variant is not used: if
 * running, read after it, otherwise at once. So text in another language never leaks and two reads never overlap.
 */
function cached<T>(now: () => number, ttl: number, load: (fresh: boolean, variant?: string) => Promise<T>): (fresh?: boolean, variant?: string, maxAge?: number) => Promise<T> {
  let value: Promise<T> | null = null
  /** when reading finished; null while running, and then callers wait together regardless of ttl */
  let doneAt: number | null = null
  /** the variant `value` was started with */
  let mine: string | undefined
  return function get(fresh = false, variant?: string, maxAge?: number): Promise<T> {
    const other = value !== null && variant !== mine
    if (value && doneAt === null) return fresh || other ? value.then(() => get(fresh, variant, maxAge), () => get(fresh, variant, maxAge)) : value
    if (value && !fresh && !other && now() - doneAt! < (maxAge ?? ttl)) return value
    doneAt = null
    mine = variant
    value = load(fresh, variant)
    value.then(
      () => (doneAt = now()),
      () => (value = null)
    )
    return value
  }
}

async function readTail(path: string, bytes: number): Promise<string> {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - bytes)
    const buffer = new Uint8Array(size - start)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
    const text = new TextDecoder().decode(buffer.subarray(0, bytesRead))
    return start ? text.slice(text.indexOf('\n') + 1) : text
  } finally {
    await file.close()
  }
}

/**
 * Reads the log from the end, growing until it reaches a line before `since` (seconds). Reading only the tail would miss the
 * start of the week and undercount.
 * A fully read file is used as is. If LOG_WEEK_MAX still does not reach, returns TOO_LONG (the caller treats it as unknown).
 * It does not throw, so that the answer is kept and a huge file is not read again on every refresh.
 */
const TOO_LONG = '\0'
async function readSince(path: string, since: number): Promise<string> {
  for (let bytes = LOG_WEEK; bytes <= LOG_WEEK_MAX; bytes *= 4) {
    const { size } = await stat(path)
    const text = await readTail(path, bytes)
    if (bytes >= size) return text
    const first = parseLog(text.slice(0, 64 * 1024))[0]
    if (first && first.t < since) return text
  }
  return TOO_LONG
}

/** The front of a file. A line may be cut, so readers do not trust the last one. */
async function readHead(path: string, bytes: number): Promise<string> {
  const file = await open(path, 'r')
  try {
    const buffer = new Uint8Array(bytes)
    const { bytesRead } = await file.read(buffer, 0, bytes, 0)
    return new TextDecoder().decode(buffer.subarray(0, bytesRead))
  } finally {
    await file.close()
  }
}

interface Sample {
  at: number
  ticks: { busy: number; total: number }
  procs: Proc[]
  /** CPU used by ended children and when it was read; null if unread */
  reaped: Map<number, number> | null
  reapedAt: number
  owed?: ReadonlyMap<number, number>
}
interface GpuSample {
  at: number
  times: Map<number, number>
}

/** Where this plugin runs. Off macOS, commands like ps, lsof and ioreg are missing or differ, so nothing is run. */
const MAC = 'darwin'

/** when the slot sharing state could not be read */
const NO_SETUP: SetupState = { tools: 'unread', hook: 'unreadable', later: false, version: null, restores: false, removing: false }

/** what this plugin paused or lowered (control.held) */
type Kept = (procs: readonly Proc[]) => Promise<{ list: HeldRecord[]; ended: Held[] }>
/** 'colors' in plugin storage: the palette number fixed per owner. It may be broken, so received as unknown. */
export interface ColorStore {
  get(): Promise<unknown>
  set(colors: Record<string, number>): Promise<void>
}

/** The recorder's light read. tables is the age up to which heavy tables are reused (0 reads afresh). */
interface Mode {
  tables: number
}

/** values the worker reads from storage; defaults if unreadable */
export interface CollectOptions {
  /** Reads the disk thresholds ({ pct, gb }, Orca settings disk.pct and disk.gb); defaults if unreadable or broken. */
  diskRule?: (() => Promise<unknown>) | undefined
}

export function createCollector(
  deps: Deps, projectBots: () => Promise<Record<string, string>>, kept?: Kept, readSetup?: () => Promise<SetupState>, colorStore?: ColorStore, options: CollectOptions = {}
) {
  const { home, now } = deps
  const setupState = cached(now, SLOW, () => (readSetup ? readSetup() : Promise.resolve(NO_SETUP)))
  const LOG = `${home}/${PATHS.macLoad}/history.log`
  const PROGRESS = `${home}/${PATHS.progress}`
  const LSOF_ARGS = ['-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn']
  const ORCA_ARGS = ['worktree', 'ps', '--json', '--limit', '1000']
  const cwds = cached(now, SLOW, async () => parseCwds(await deps.run(LSOF, LSOF_ARGS)))
  const worktrees = cached(now, SLOW, async () => parseWorktrees(await deps.run(ORCA, ORCA_ARGS)))
  const simulators = cached(now, SLOW, async () =>
    parseSimulators(await deps.run('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'booted', '-j']))
  )
  /** Bots and repositories Orca knows and the colors.json seed. Failures are in errors; the rest come out. */
  const discovery = cached(now, DISCOVERY, async () => {
    // Shares the work folder list just read (kept 10 seconds) so the same command is not run twice; if that failed, discover reads it.
    const trees = await worktrees().catch(() => null)
    const found = await discover(deps.run, home, trees?.worktrees)
    return { found, seed: await readColorSeed(home, found.bots) }
  })
  const remoteCache: RemoteCache = new Map()
  const store = createStore(home, now, projectBots, async () => botProjects((await discovery()).found, home), { cores: deps.cores, memory: deps.memory })
  /** This Mac's default slot counts, used without a settings file or limits.env. */
  const defaults = slotsOf({ cores: deps.cores, memory: deps.memory })
  /** Assigning and writing colours is serialised: even with two panels a new owner gets one colour. */
  let colorTurn: Promise<unknown> = Promise.resolve()
  let colorsKnown: Record<string, number> | null = null
  const colorsFor = (keys: Parameters<typeof assignColors>[0], seed: Record<string, number>): Promise<Record<string, number>> => {
    const mine = colorTurn.then(async () => {
      // If unreadable the saved colours are unknown. Do not treat them as empty and overwrite; throw, report, and read again later.
      if (colorsKnown === null) colorsKnown = await Promise.resolve(colorStore?.get()).then((v) => (v && typeof v === 'object' ? (v as Record<string, number>) : {}))
      const { colors, changed } = assignColors(keys, colorsKnown, seed)
      if (changed) {
        colorsKnown = colors
        await colorStore?.set(colors)
      }
      return colors
    })
    colorTurn = mine.catch(() => {})
    return mine
  }
  /**
   * Time of the first line of the wait log (ms), null if unread or none. Separate from the snapshot's tail read; the front is
   * read only once per 10 seconds.
   */
  const logSince = cached(now, SLOW, async () => {
    const first = firstRecordTime(await readHead(LOG, LOG_HEAD).catch(() => ''))
    return first === null ? null : first * 1000
  })
  /** The tail read to count this week's HOLD_USAGE, larger than the snapshot's tail so a week fits. */
  /** variant is 'language since': a new week reads again */
  const weekText = cached(now, DISCOVERY, async (_fresh, variant) => {
    const [lang, since] = variant!.split(' ')
    return ifExists(readSince(LOG, Number(since)), lang as Lang)
  })
  const wholeLog = cached(now, SLOW, async (_fresh, lang) => parseLog((await ifExists(readFile(LOG, 'utf8'), lang as Lang)) ?? ''))
  let before: Sample | null = null
  let gpuBefore: GpuSample | null = null
  /**
   * If Python fails, do not call it again for a while, so an optional value does not delay every snapshot. The error, not text,
   * is kept and written in each request's language.
   */
  let reapedOff: { until: number; error: unknown } = { until: -Infinity, error: null }
  async function readReaped(): Promise<Map<number, number>> {
    if (now() < reapedOff.until) throw reapedOff.error
    try {
      return parseReaped(await deps.run('/usr/bin/python3', ['-I', '-S', '-c', REAPED_PY], 1000))
    } catch (error) {
      reapedOff = { until: now() + SLOW, error }
      throw error
    }
  }

  /** The earlier and current values. Without a usable earlier one, read twice with a short gap. */
  async function pair<T extends { at: number }>(before: T | null, sample: () => Promise<T>, stale = STALE): Promise<[T, T]> {
    const first = before && now() - before.at <= stale ? before : await sample()
    const rest = PRIME - (now() - first.at)
    if (rest > 0) await deps.sleep(rest)
    return [first, await sample()]
  }

  async function readProgress(lang: Lang): Promise<ProgressFile[]> {
    let names: string[]
    try {
      names = await readdir(PROGRESS)
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return [] // nobody has reported progress yet
      throw new Error(t(lang, 'err.store.folderRead'))
    }
    const texts = names.filter((n) => n.endsWith('.json')).map((n) => readFile(`${PROGRESS}/${n}`, 'utf8').catch(() => ''))
    return (await Promise.all(texts)).map(parseProgress).filter((p) => p !== null)
  }

  /**
   * The answer off macOS: no command or file is touched and only platform is set. Nothing failed to be read, so errors is empty
   * (the panel sees platform and shows only the line saying the plugin runs on macOS).
   */
  function elsewhere(): Snapshot {
    const at = now()
    const settings: Settings = { ...defaults, quick: 1, auto: true, preset: 'current', priority: [], focus: null }
    return {
      at, platform: deps.platform, repos: 0, cores: deps.cores, cpu: null, memory: null, gpu: null, groups: [], owners: [],
      slots: [
        { kind: 'emulator', max: settings.emulator, set: settings.emulator, users: null },
        { kind: 'build', max: settings.build, set: settings.build, users: null },
        { kind: 'quick', max: settings.quick, set: settings.quick, users: null },
        { kind: 'test', max: TEST_MAX, set: TEST_MAX, users: null }
      ],
      heavyWork: null, schedule: { at, settings, locked: 'unread', problem: null, installed: true }, hasWaitLog: false, waitLogSince: null,
      waiting: [], jobs: [], setup: NO_SETUP, held: [], ended: [], errors: []
    }
  }

  /** lang is the request's language, used for text the store makes (why something was unread) */
  async function load(fresh: boolean, variant?: string, mode?: Mode): Promise<Snapshot> {
    if (deps.platform !== MAC) return elsewhere()
    /** reuse heavy tables up to this age; each read's default if not set */
    const tables = mode?.tables
    const lang = (variant ?? DEFAULT_LANG) as Lang
    /** names of unread values (what the panel compares must be the same text as the common.source.* keys) */
    const S = {
      reaped: t(lang, 'common.source.reaped'), folders: t(lang, 'work.fact.folder'), orcaJobs: t(lang, 'common.source.orcaJobs'),
      simulators: t(lang, 'common.simulator'), memory: t(lang, 'common.metric.memory'), botGpu: t(lang, 'common.source.botGpu'),
      waitLog: t(lang, 'common.source.waitLog'), slotSettings: t(lang, 'common.source.slotSettings'), tickets: t(lang, 'common.source.tickets'),
      progress: t(lang, 'common.source.progress'), projectBots: t(lang, 'common.source.projectBots'), setup: t(lang, 'setup.panel.title'),
      held: t(lang, 'common.source.held'), colors: t(lang, 'common.source.colors'), disk: t(lang, 'extras.source.disk')
    }
    const errors: ReadError[] = []
    async function read<T>(source: string, work: Promise<T>): Promise<T | null> {
      try {
        return await work
      } catch (error) {
        // a value read twice can fail twice
        if (!errors.some((e) => e.source === source)) errors.push({ source, message: failText(error, lang) })
        return null
      }
    }
    const sampleCpu = async (): Promise<Sample> => {
      // Read children values before ps. A process ending in between vanishes now and reaches the parent value next time (carried
      // over with owed).
      const reaped = await read(S.reaped, readReaped())
      const reapedAt = now()
      const [text, at, ticks] = [await deps.run('/bin/ps', PS_ARGS), now(), deps.ticks()]
      const procs = parsePs(text)
      if (!procs.length) throw new Error(t(lang, 'err.read.noProcesses'))
      return { at, ticks, procs, reaped, reapedAt }
    }
    const sampleGpu = async (): Promise<GpuSample> => {
      const text = await deps.run('/usr/sbin/ioreg', ['-r', '-c', 'AGXDeviceUserClient', '-l', '-w0'])
      return { at: now(), times: parseGpuTimes(text) }
    }

    // Finish slow commands first: running between the two quick reads, the plugin's own CPU would inflate the whole-Mac value.
    const [folders, trees, sims, free] = await Promise.all([
      read(S.folders, cwds(fresh, undefined, tables)),
      read(S.orcaJobs, worktrees(fresh, undefined, tables)),
      read(S.simulators, simulators(fresh, undefined, tables)),
      read(S.memory, deps.run('/usr/bin/memory_pressure', ['-Q']).then(parseMemoryFree))
    ])
    const known = await discovery(fresh, undefined, tables)
    // Bots and repositories are kept 60 seconds; work folders are the ones just read (10 seconds).
    const found: Discovery = trees ? { ...known.found, worktrees: toTrees(trees.worktrees) } : known.found
    for (const e of known.found.errors) {
      const source = t(lang, e.source)
      if (!errors.some((x) => x.source === source)) errors.push({ source, message: failText(e.failure, lang) })
    }
    const remotes = await remotesOf(deps.run, found, home, folders?.values() ?? [], remoteCache, now)
    const [cpuPair, gpuPair, gpuTotal, logText, plan, queue, progress, table, setup] = await Promise.all([
      read('CPU', pair(before, sampleCpu, mode ? STALE_LIGHT : STALE)),
      // the recorder does not read per-bot GPU (ioreg per process): the record uses only whole-Mac GPU
      read(S.botGpu, mode ? Promise.resolve(null) : pair(gpuBefore, sampleGpu)),
      read('GPU', deps.run('/usr/sbin/ioreg', ['-r', '-d1', '-c', 'IOAccelerator']).then(parseGpuTotal)),
      read(S.waitLog, ifExists(readTail(LOG, LOG_TAIL), lang)),
      read(S.slotSettings, store.read(lang)),
      read(S.tickets, store.readQueue(lang)),
      read(S.progress, readProgress(lang)),
      read(S.projectBots, projectBots()),
      read(S.setup, setupState(fresh, undefined, tables))
    ])
    if (trees?.truncated) errors.push({ source: S.orcaJobs, message: t(lang, 'err.read.truncated') })

    const [old, cpuNow] = cpuPair ?? [null, null]
    if (old && cpuNow) cpuNow.procs = keepTimes(old.procs, cpuNow.procs)
    const procs = cpuNow?.procs ?? []
    const ms = cpuNow && old ? cpuNow.at - old.at : 0
    const cpu = cpuNow && old && ms > 0 ? cpuRates(new Map(old.procs.map((p) => [p.pid, p.time])), procs, ms) : new Map<number, number>()
    const ticks = cpuNow && old ? { busy: cpuNow.ticks.busy - old.ticks.busy, total: cpuNow.ticks.total - old.ticks.total } : null
    const used = ticks && ticks.total > 0 ? (ticks.busy / ticks.total) * deps.cores : null
    /** Only what processes used themselves; recovered children's share is added to cpu only, below. */
    const own = new Map(cpu)
    let sum = 0
    for (const value of cpu.values()) sum += value
    if (old?.reaped && cpuNow?.reaped && used !== null && ms > 0) {
      const found = reapedRates({ ...old, reaped: old.reaped }, { procs, reaped: cpuNow.reaped }, Math.max(1, cpuNow.reapedAt - old.reapedAt), used - sum)
      cpuNow.owed = found.owed
      // Known limit: the recovered share is taken at the parent's priority (PRI). A normal-priority shell chaining short yielding jobs
      // may count as "busy".
      for (const [pid, value] of found.rates) {
        cpu.set(pid, (cpu.get(pid) ?? 0) + value)
        sum += value
      }
    }
    // GPU is read at another moment than CPU, so it is divided by its own times.
    const [gpuOld, gpuNow] = gpuPair ?? [null, null]
    const gpuMs = gpuOld && gpuNow ? gpuNow.at - gpuOld.at : 0
    const gpu = gpuOld && gpuNow && gpuMs > 0 ? gpuRates(gpuOld.times, gpuNow.times, gpuMs) : null
    if (cpuNow) before = cpuNow
    if (gpuNow) gpuBefore = gpuNow

    const at = now()
    const log: LogRow[] = parseLog(logText ?? '')
    const world: World = {
      lang, now: at, home, procs, cpu, own, gpu, log,
      progress: progress ?? [],
      cwds: folders ?? new Map(),
      worktrees: trees?.worktrees ?? ([] as Worktree[]),
      projectBots: table ?? {},
      discovery: found, remotes,
      simulators: sims ?? new Map(),
      unassigned: used === null ? 0 : Math.max(0, used - sum)
    }
    // Called even if ps failed: records are returned without being removed, so paused jobs stay on screen.
    // The recorder does not touch them: kept returns "quit while paused" jobs only once and clears them, so the panel would miss them.
    const mine = kept && !mode ? await read(S.held, kept(procs)) : null
    const heldPids = new Map<number, 'pause' | 'lower'>()
    for (const record of mine?.list ?? []) {
      for (const p of record.procs) if (heldPids.get(p.pid) !== 'pause') heldPids.set(p.pid, record.action)
    }
    /**
     * Records written before an update use folder names as bot ids. For a known bot folder, convert to the key so colours match
     * (resume and restore only look at recorded processes, so either works).
     */
    const modernBot = (h: Held): Held => {
      const bot = found.bots.find((b) => b.folder === h.bot.id && !h.bot.id.includes(':') && h.bot.id !== ETC.id)
      return bot ? { ...h, bot: { id: `bot:${bot.id}`, name: bot.name } } : h
    }
    const places = createPlaces(world)
    const owners = findOwners(world, places)
    const refAt = (pid: number): BotRef => places.refOf(owners.get(pid)?.place ?? null)
    const commandOf = new Map(procs.map((p) => [p.pid, p.command]))
    const waiterAlive = (pid: number) => /check\.sh|quick\.py/.test(commandOf.get(pid) ?? '')
    const nameOf = (project: string): BotRef =>
      project === '-' ? { id: ETC.id, name: t(lang, 'common.noName') } : places.refOf(places.placeOfLog(project) ?? null)

    // If slot limits cannot be read, use this Mac's default slot counts (the check tool does the same without a file).
    const settings: Settings = plan?.schedule.settings ?? { ...defaults, quick: 1, auto: true, preset: 'current', priority: [], focus: null }
    const max = { ...(plan ? effectiveMax(plan.file, plan.limits, defaults) : settings), quick: settings.quick }
    // Finding a project that has not got a slot for long needs the whole log, not the tail.
    const whole = settings.preset === 'rotate' && !mode ? ((await read(S.waitLog, wholeLog(fresh, lang))) ?? log) : log
    const simRoots = procs.filter((p) => /^\S*launchd_sim /.test(p.command))
    // Count from the simctl list like check.sh; find the owner through the device's launchd_sim.
    const simUsers = [...world.simulators.keys()].map((udid) => {
      const root = simRoots.find((p) => p.command.includes(udid))
      return root ? refAt(root.pid) : places.refOf(null)
    })
    // null, so something unread does not look like a free slot.
    const emulators = procs.filter(isEmulatorSlot)
    const builds = procs.filter(isBuildSlot)
    const tests = procs.filter(isTestSlot)
    /** Work that got a slot but is not visible yet. In the current way the scripts make no reservation. */
    const starting = (kind: string, using: { id: string; project: string | null }[]): SlotUser[] =>
      settings.preset === 'current' ? [] : pendingHolds(queue?.holds ?? [], kind, using, (pid) => commandOf.has(pid), at / 1000).map((h) => ({ ...nameOf(h.project), starting: true }))
    // The work folder list is up to 10 seconds old, so a just-started process is found through its starter's folder.
    const parentOf = new Map(procs.map((p) => [p.pid, p.ppid]))
    const folderAt = (pid: number): string | null => {
      let at: number | undefined = pid
      for (let i = 0; at !== undefined && !world.cwds.has(at) && i < 64; i++) at = parentOf.get(at)
      return at === undefined ? null : places.folderOf(world.cwds.get(at))
    }
    const named = (list: Proc[]) => list.map((p) => ({ id: String(p.pid), project: folderAt(p.pid) }))
    const slots: Slot[] = [
      {
        kind: 'emulator', max: max.emulator, set: settings.emulator,
        users: cpuNow && sims
          ? [...emulators.map((p) => refAt(p.pid)), ...simUsers, ...starting('emulator', [...named(emulators), ...[...world.simulators.keys()].map((id) => ({ id, project: null }))])]
          : null
      },
      { kind: 'build', max: max.build, set: settings.build, users: cpuNow ? [...builds.map((p) => refAt(p.pid)), ...starting('build', named(builds))] : null },
      { kind: 'quick', max: max.quick, set: settings.quick, users: cpuNow ? quickUsers(log, at / 1000, waiterAlive).map(nameOf) : null },
      { kind: 'test', max: TEST_MAX, set: TEST_MAX, users: cpuNow ? [...tests.map((p) => refAt(p.pid)), ...starting('test', named(tests))] : null }
    ]
    const asked = waitingNow(log, at / 1000, waiterAlive)
    const line = (queue?.tickets ?? []).filter((t) => waiterAlive(t.pid))

    // The small boxes (disk, weekly Claude usage, stuck emulators). Read only; unread boxes are absent.
    const extra = deps.extras
    let disk: Snapshot['disk']
    let usage: Snapshot['usage']
    let stuck: Snapshot['stuck']
    if (extra) {
      const free = await extra.disk(fresh)
      if (free) {
        const rule = await Promise.resolve(options.diskRule?.()).then(validRule, () => DISK_RULE)
        disk = { ...free, low: diskLow(free.free, free.total, rule) }
      } else {
        disk = null
        errors.push({ source: S.disk, message: t(lang, 'extras.err.disk') })
      }
      // the recorder does not call usage (orca account list) or adb: too heavy for every minute
      const week = mode ? null : await extra.usage(fresh)
      usage = null
      if (week) {
        // This week = from the reset time back by the window length. Unknown (null) without the check tool's log.
        const since = (week.resetsAt - week.windowMinutes * 60_000) / 1000
        // The cache key is rounded down to the hour, so tiny differences in the reset time do not discard it (reading from earlier
        // misses no line).
        const text = await weekText(fresh, `${lang} ${Math.floor(since / 3600) * 3600}`).catch(() => null)
        usage = { ...week, holds: text === null || text === TOO_LONG ? null : holdsSince(text.split('\n'), since) } satisfies UsageView
      }
      stuck = []
      // Calling adb without a running server starts one. Ask only when a server is already running (extras checks it is our adb).
      const server = adbServerOf(procs)
      if (!mode && emulators.length && server) {
        const keyOf = (pid: number): ControlKey | null => {
          const o = owners.get(pid)
          return o ? { unit: unitKey(o.place, o.kind, o.proc, lang)[0], kind: o.kind, name: o.label } : null
        }
        const views: ProcView[] = emulators.map((p) => ({ pid: p.pid, command: p.command, startedAt: at - p.age * 1000, cpu: cpu.get(p.pid) ?? 0, key: keyOf(p.pid) }))
        // A stop button only for a row holding just that emulator, and only if the current rules (targets) allow stopping. The row key
        // is kept separately for the badge.
        const canStop = (key: ControlKey | null): boolean => {
          if (!key) return false
          const found = findTargets(world, owners, places, key, heldPids, process.pid)
          return !!found && found.actions.includes('stop') && found.tree.filter((p) => p.name.startsWith('qemu-system')).length === 1
        }
        // the command line and pid are not sent to the panel
        stuck = stuckEmulators(await extra.devices(fresh, server), views, at, STUCK_RULE).map(({ pid: _pid, ...rest }): StuckView => ({ ...rest, canStop: canStop(rest.key) }))
      }
    }

    const out: Omit<Snapshot, 'owners'> = {
      at,
      platform: deps.platform,
      repos: found.repos.length,
      cores: deps.cores,
      cpu: used === null ? null : { used, unassigned: world.unassigned, busy: isBusy(procs, cpu, deps.cores) },
      memory: free === null ? null : { total: deps.memory, used: deps.memory * (1 - free / 100) },
      gpu: gpuTotal,
      groups: buildGroups(world, owners, places, heldPids),
      slots,
      heavyWork: cpuNow ? buildHeavyWork(world, owners, places) : null,
      // if the check tool could not be read (no plan), do not say it is missing
      schedule: plan?.schedule ?? { at, settings, locked: 'unread', problem: null, installed: true },
      hasWaitLog: logText !== null,
      waitLogSince: logText === null ? null : await logSince(fresh, undefined, tables).catch(() => null),
      waiting: waitingRows(asked, line, settings, plan ? usedProjects(plan.file) : {}, (kind) => lastOk(whole, kind), isReason, at / 1000).map(
        ({ project, ...w }) => ({ ...w, bot: nameOf(project), since: w.since * 1000 })
      ),
      jobs: buildJobs(world, owners, places),
      setup: setup ?? NO_SETUP,
      held: (mine?.list ?? []).map(publicHeld).map(modernBot),
      ended: (mine?.ended ?? []).map(modernBot),
      errors,
      ...(disk !== undefined && { disk }),
      ...(usage !== undefined && { usage }),
      ...(stuck !== undefined && { stuck })
    }
    // names and colours of every owner on screen
    const shown = new Set<string>([
      ...out.groups.map((g) => g.id), ...out.slots.flatMap((s) => s.users ?? []).map((u) => u.id), ...(out.heavyWork ?? []).flatMap((h) => h.users).map((u) => u.id),
      ...out.waiting.map((w) => w.bot.id), ...out.jobs.map((j) => j.bot.id), ...out.held.map((h) => h.bot.id), ...out.ended.map((h) => h.bot.id)
    ])
    const colors = (await read(S.colors, colorsFor(paletteKeys(found, shown), known.seed))) ?? {}
    return { ...out, owners: ownerViews(found, shown, colors, lang), errors }
  }

  /**
   * Values used before a control: nothing cached; ps, lsof, orca worktree ps and the project table are read afresh.
   * null if any fails: something unread must not look like "no owner" or "fine".
   * CPU is only displayed, so it borrows the snapshot's earlier value without changing it.
   * lang is the request's language: row names are text in it, so they must be built in the same language as the key the screen
   * saw (ControlKey.name).
   */
  async function world(lang: Lang): Promise<Fresh | null> {
    if (deps.platform !== MAC) return null
    const sample = async () => {
      const procs = parsePs(await deps.run('/bin/ps', PS_ARGS))
      if (!procs.length) throw new Error(t(lang, 'err.read.noProcesses'))
      return { at: now(), procs }
    }
    try {
      const [[old, cur], trees, table, sims, logText] = await Promise.all([
        pair<{ at: number; procs: Proc[] }>(before, sample),
        deps.run(ORCA, ORCA_ARGS).then(parseWorktrees),
        projectBots(),
        // Simulators and the log are only for guesses; guessed owners are never controlled anyway.
        simulators().catch(() => new Map<string, string>()),
        ifExists(readTail(LOG, LOG_TAIL), lang).catch(() => null)
      ])
      if (trees.truncated) return null
      // Bots and repositories are read afresh, not cached. If any failed, do not control (something unread must not look like
      // "no owner" or "fine").
      const known = await discover(deps.run, home, trees.worktrees)
      if (known.errors.length) return null
      // Ask folders after reading the list: asking first, one started in between has no folder and looks like its parent's.
      const folders = parseCwds(await deps.run(LSOF, LSOF_ARGS))
      const remotes = await remotesOf(deps.run, known, home, folders.values(), remoteCache, now)
      const cpu = cpuRates(new Map(old.procs.map((p) => [p.pid, p.time])), cur.procs, Math.max(1, cur.at - old.at))
      const view: World = {
        // When the list was read. A process started later is not from the list but a reused pid.
        lang, now: cur.at, home, procs: cur.procs, cpu, own: cpu, gpu: null, cwds: folders, worktrees: trees.worktrees,
        projectBots: table, discovery: known, remotes, simulators: sims, log: parseLog(logText ?? ''), progress: [], unassigned: 0
      }
      const places = createPlaces(view)
      return { world: view, places, owners: findOwners(view, places) }
    } catch {
      return null
    }
  }

  /** Reads run one at a time: overlapping panel and recorder reads would mix earlier values (CPU, GPU). */
  let turn: Promise<void> | null = null
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    // start at once when nothing is running (even one tick of delay would upset callers waiting for commands right after starting)
    const mine = turn ? turn.then(work, work) : work()
    const done = mine.then(() => {}, () => {})
    turn = done
    void done.then(() => {
      if (turn === done) turn = null
    })
    return mine
  }
  /** The snapshot the panel read last, used by the recorder to avoid reading twice. */
  let lastFull: { at: number; snapshot: Snapshot } | null = null

  return {
    world,
    snapshot: cached(now, FAST, (fresh, variant) => serial(() => load(fresh, variant)).then((snapshot) => ((lastFull = { at: snapshot.at, snapshot }), snapshot))),
    latest: () => lastFull,
    /**
     * What the recorder reads every minute: light, reusing kept heavy tables (lsof, orca, simctl) and reading them only when heavy.
     * No per-bot GPU, usage or adb. null off macOS.
     */
    async sample(heavy: boolean, lang: Lang): Promise<Snapshot | null> {
      if (deps.platform !== MAC) return null
      return serial(() => load(false, lang, { tables: heavy ? 0 : TABLES_LONG }))
    },
    setSettings: store.set,
    /** Called after installing or removing: drop the kept state and read again. */
    setupChanged: () => setupState(true).then(() => {}, () => {}),
    /** today (1 day) from today 0:00; 3 days from 0:00 two days ago */
    async waits(days: number, lang: Lang): Promise<WaitSummary[]> {
      if (deps.platform !== MAC) return []
      const from = new Date(now())
      from.setHours(0, 0, 0, 0)
      from.setDate(from.getDate() - (days - 1))
      const rows = parseLog((await ifExists(readFile(LOG, 'utf8'), lang)) ?? '').filter((r) => r.t >= from.getTime() / 1000)
      const trees = await worktrees().catch(() => null)
      const known = (await discovery()).found
      const places = createPlaces({
        lang, home, worktrees: trees?.worktrees ?? [], projectBots: await projectBots().catch(() => ({})),
        discovery: trees ? { ...known, worktrees: toTrees(trees.worktrees) } : known, remotes: new Map()
      })
      const refs = new Map<string, BotRef>()
      const sums = totals(episodes(rows), (e) => {
        const bot = e.project === '-' ? { id: ETC.id, name: t(lang, 'common.noName') } : places.refOf(places.placeOfLog(e.project))
        refs.set(`${bot.id} ${bot.name}`, bot)
        return `${bot.id} ${bot.name}`
      })
      return [...sums]
        .map(([key, sum]) => ({ bot: refs.get(key)!, ...sum }))
        .filter((w) => w.totalMinutes > 0) // totals under a minute only mean the check was called
        .sort((a, b) => b.totalMinutes - a.totalMinutes || b.count - a.count)
    }
  }
}

