// Judgements for the small boxes: free disk space, weekly Claude usage, an emulator stuck while booting. Read only; nothing is
// written or stopped.
// Stopping is not in this file: the stop button of the warning line takes the existing control.look → control.run path.
import * as fsp from 'node:fs/promises'
import { realpath, stat } from 'node:fs/promises'
import type { Runner } from './discover'
import type { ControlKey } from './protocol'
import { parseLog } from './waits'

const GB = 1024 ** 3

// ── Free disk space ─────────────────────────────────────

/** Threshold: low when less remains than the larger of pct% of the total or gb GB. */
export interface DiskRule {
  pct: number
  gb: number
}
export const DISK_RULE: DiskRule = { pct: 10, gb: 20 }
export interface DiskFree {
  free: number
  total: number
}
type StatFs = (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }>

/** Old Node may lack statfs. Looked up by name so one missing name does not stop the worker from starting. */
const realStatfs: StatFs = (path) => {
  const found = (fsp as unknown as { statfs?: StatFs }).statfs
  return found ? found(path) : Promise.reject(new Error('no statfs'))
}

const positive = (n: number) => Number.isFinite(n) && n > 0
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)

/**
 * Free and total size of the volume holding the home folder. Reads df -k if statfs fails; null if both fail.
 * The data volume shares storage with the system volume, so measuring the home volume matches the "free space" users know.
 */
export async function diskFree(run: Runner, path: string, statfs: StatFs = realStatfs): Promise<DiskFree | null> {
  try {
    const s = await statfs(path)
    const free = s.bavail * s.bsize
    const total = s.blocks * s.bsize
    if (positive(total) && Number.isFinite(free) && free >= 0 && free <= total) return { free, total }
    return null
  } catch {
    // fall through to df below
  }
  try {
    const row = (await run('/bin/df', ['-k', path], 5000)).split('\n')[1]?.trim().split(/\s+/) ?? []
    const [blocks, available] = [Number(row[1]), Number(row[3])]
    if (positive(blocks) && Number.isFinite(available) && available >= 0 && available <= blocks) return { free: available * 1024, total: blocks * 1024 }
  } catch {
    // unreadable
  }
  return null
}

/** The threshold written in storage; the default if the shape differs (broken, out of range). */
export function validRule(value: unknown): DiskRule {
  if (!object(value)) return DISK_RULE
  const { pct, gb } = value
  return typeof pct === 'number' && typeof gb === 'number' && pct > 0 && pct <= 100 && gb >= 0 && gb <= 100_000 ? { pct, gb } : DISK_RULE
}

/** Is less than the threshold left. Exactly equal is not. Odd values never count as low. */
export function diskLow(free: number, total: number, rule: DiskRule): boolean {
  if (!positive(total) || !Number.isFinite(free) || !Number.isFinite(rule.pct) || !Number.isFinite(rule.gb)) return false
  return free < Math.max((total * rule.pct) / 100, rule.gb * GB)
}

// ── Weekly Claude usage ─────────────────────────────────

export interface WeeklyUsage {
  percent: number
  /** reset time (ms) */
  resetsAt: number
  windowMinutes: number
}
/**
 * result.rateLimits.claude.weekly of orca account list --json. null (box hidden) if status is not ok or values are odd.
 * Account names and e-mail are neither read nor passed on.
 */
export function weeklyUsage(json: unknown): WeeklyUsage | null {
  const claude = object(json) && object(json.result) && object(json.result.rateLimits) ? json.result.rateLimits.claude : null
  if (!object(claude) || claude.status !== 'ok' || !object(claude.weekly)) return null
  const { usedPercent, resetsAt, windowMinutes } = claude.weekly
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null
  if (typeof resetsAt !== 'number' || !positive(resetsAt) || typeof windowMinutes !== 'number' || !positive(windowMinutes)) return null
  // also readable if some version gives seconds (ms values are above 1e11)
  return { percent: usedPercent, resetsAt: resetsAt < 1e11 ? resetsAt * 1000 : resetsAt, windowMinutes }
}

/**
 * Number of jobs that got HOLD_USAGE after `since` (seconds). Several lines of one job (pid) count once. Lines that do not have
 * 9 columns are not read.
 */
export function holdsSince(lines: readonly string[], since: number): number {
  const pids = new Set<number>()
  for (const row of parseLog(lines.join('\n'))) if (row.result === 'HOLD_USAGE' && row.t >= since) pids.add(row.pid)
  return pids.size
}

// ── Emulator stuck while booting ────────────────────────

/** Stuck when booting has not finished after this long (minutes) while using at least this much CPU (cores). */
export const STUCK_RULE = { minutes: 5, cpu: 1 } as const
export interface Device {
  serial: string
  state: string
  /** is sys.boot_completed 1; null if not asked or not an emulator */
  booted: boolean | null
}
/**
 * One emulator process. command is only used to find the port and is not sent to the panel. key is its row in the Now tab
 * (null if none).
 */
export interface ProcView {
  pid: number
  command: string
  /** start time (ms) */
  startedAt: number
  cpu: number
  key: ControlKey | null
}
export interface Stuck {
  pid: number
  serial: string
  minutes: number
  cpu: number
  /** the Now tab row holding this emulator; without it only a warning, no button */
  key: ControlKey | null
}

const EMULATOR = /^[^ ]*qemu-system/

/** The -port number (console port) on the command line; the adb name is emulator-<number>. */
export function emulatorPort(command: string): number | null {
  const found = /(?:^|\s)-ports?\s+(\d+)/.exec(command)
  const port = found ? Number(found[1]) : NaN
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null
}

/**
 * Emulators whose boot has not finished after 5 minutes while using over 1 core. The device list comes from adb, and the
 * process list is read after it (an emulator that quit in between has no process and gets no warning).
 * A process whose port cannot be found is matched only when there is exactly one emulator process and one adb emulator
 * device and that device is stuck (so a healthy emulator is not confused with a leftover offline entry).
 */
export function stuckEmulators(devs: readonly Device[], procs: readonly ProcView[], now: number, rule: { minutes: number; cpu: number }): Stuck[] {
  // Only emulators (emulator-<port>): an offline real phone is not a stuck emulator.
  const emulatorDevs = devs.filter((d) => d.serial.startsWith('emulator-'))
  const bad = emulatorDevs.filter((d) => d.state === 'offline' || (d.state === 'device' && d.booted === false))
  const emulators = procs.filter((p) => EMULATOR.test(p.command))
  const out: Stuck[] = []
  for (const p of emulators) {
    const port = emulatorPort(p.command)
    const dev = port === null ? (emulators.length === 1 && emulatorDevs.length === 1 && bad.length === 1 ? bad[0] : undefined) : bad.find((d) => d.serial === `emulator-${port}`)
    if (!dev) continue
    const ms = now - p.startedAt
    if (!(ms > rule.minutes * 60_000) || !(p.cpu >= rule.cpu)) continue
    out.push({ pid: p.pid, serial: dev.serial, minutes: Math.floor(ms / 60_000), cpu: p.cpu, key: p.key })
  }
  return out
}

// ── adb ─────────────────────────────────────────────────

/** Places to look for adb. Environment variables are trusted only when absolute. */
export function adbCandidates(env: Readonly<Record<string, string | undefined>>, home: string): string[] {
  // keeps tests from calling the real adb of this Mac (tests only)
  if (env.AGENT_LOAD_NO_ADB === '1') return []
  const sdk = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].filter((v): v is string => typeof v === 'string' && v.startsWith('/')).map((v) => `${v}/platform-tools/adb`)
  return [
    ...sdk,
    `${home}/Library/Android/sdk/platform-tools/adb`,
    '/opt/homebrew/share/android-commandlinetools/platform-tools/adb',
    '/usr/local/share/android-commandlinetools/platform-tools/adb'
  ]
}
/** all candidates that exist, earlier first */
export async function findAdbs(candidates: readonly string[], exists: (path: string) => Promise<boolean> = (p) => stat(p).then(() => true, () => false)): Promise<string[]> {
  const found: string[] = []
  for (const path of candidates) if (await exists(path)) found.push(path)
  return found
}

/** a running adb server: executable path and port (-L tcp:<port>, default 5037) */
export interface AdbServer {
  pid: number
  /** First word of the ps command line (argv[0]). It may be just the name ('adb'), so it is not used to tell the same file. */
  exe: string
  port: number
}
/** Finds a running adb server in ps lines (name, command line). null if not a server (such as adb devices or grep). */
export function adbServerOf(procs: readonly { pid: number; name: string; command: string }[]): AdbServer | null {
  for (const p of procs) {
    // only the server itself (fork-server), not client lines such as kill-server or start-server
    if (p.name !== 'adb' || !/\bfork-server\b/.test(p.command)) continue
    const exe = p.command.split(' ')[0]
    const port = /-L\s+tcp:(\d+)/.exec(p.command)
    return { pid: p.pid, exe, port: port ? Number(port[1]) : 5037 }
  }
  return null
}

/** Output of adb devices -l. Daemon notices, the header and odd lines are dropped. */
export function adbDevices(text: string): { serial: string; state: string }[] {
  const out: { serial: string; state: string }[] = []
  for (const line of text.split('\n')) {
    const [serial, state] = line.trim().split(/\s+/)
    if (!serial || !state || serial === 'List' || serial.startsWith('*')) continue
    if (!/^[A-Za-z0-9._:-]+$/.test(serial) || !/^[a-z]+$/.test(state)) continue
    out.push({ serial, state })
  }
  return out
}

/**
 * The device list and, for each booted emulator, whether booting finished. Empty if adb fails or times out (no warning).
 * The caller checks that an emulator and an adb server are already running: calling without a server makes adb start one.
 */
export async function adbDevicesRead(run: Runner, adb: string): Promise<Device[]> {
  let list: { serial: string; state: string }[]
  try {
    list = adbDevices(await run(adb, ['devices', '-l'], 5000))
  } catch {
    return []
  }
  return Promise.all(
    list.map(async (d): Promise<Device> => {
      if (d.state !== 'device' || !d.serial.startsWith('emulator-')) return { ...d, booted: null }
      try {
        return { ...d, booted: (await run(adb, ['-s', d.serial, 'shell', 'getprop', 'sys.boot_completed'], 5000)).trim() === '1' }
      } catch {
        return { ...d, booted: null }
      }
    })
  )
}

// ── Reading (cached) ────────────────────────────────────

/** How long answers are kept (ms). Disk and devices are light, but two panels ask at once, so they are shared briefly. */
const KEEP = { disk: 10_000, account: 60_000, adb: 60_000, devices: 10_000 } as const

/**
 * The same answer for ttl. A read in progress is shared. fresh reads again (or takes the one in progress). Failures are not
 * kept.
 */
function keep<T>(now: () => number, ttl: number, load: () => Promise<T>): (fresh?: boolean) => Promise<T> {
  let value: Promise<T> | null = null
  let doneAt: number | null = null
  return (fresh = false) => {
    if (value && (doneAt === null || (!fresh && now() - doneAt < ttl))) return value
    doneAt = null
    const mine = (value = load())
    mine.then(() => (value === mine ? (doneAt = now()) : 0), () => (value === mine ? (value = null) : 0))
    return mine
  }
}

/** like keep, but reads again when the argument (the adb path) changes */
function keepBy<A, T>(now: () => number, ttl: number, load: (arg: A) => Promise<T>): (fresh: boolean, arg: A) => Promise<T> {
  let last: { arg: A; get: (fresh?: boolean) => Promise<T> } | null = null
  return (fresh, arg) => {
    if (!last || last.arg !== arg) last = { arg, get: keep(now, ttl, () => load(arg)) }
    return last.get(fresh)
  }
}

/**
 * File name and inode of the first txt (executable) in lsof -Fin output. null if the name is not absolute or the inode is
 * missing. Only the first file set (one line starting with f and the i and n lines after it) is looked at.
 */
function runningFile(text: string): { file: string; inode: number } | null {
  let file: string | null = null
  let inode: number | null = null
  let seen = false
  for (const line of text.split('\n')) {
    if (line.startsWith('f')) {
      if (seen) break
      seen = true
    } else if (seen && line.startsWith('i')) inode = /^i\d+$/.test(line) ? Number(line.slice(1)) : null
    else if (seen && line.startsWith('n')) file = line.startsWith('n/') ? line.slice(1) : null
  }
  return file !== null && inode !== null ? { file, inode } : null
}
const LSOF = '/usr/sbin/lsof'

export interface ExtrasDeps {
  run: Runner
  home: string
  now(): number
  env: Readonly<Record<string, string | undefined>>
  /** absolute path of the orca command */
  orca: string
  /** does the file exist (tests inject); the real check if absent */
  exists?: (path: string) => Promise<boolean>
  /** link-resolved path (tests inject); the real one if absent */
  realpath?: (path: string) => Promise<string>
  /** inode of a file (tests inject); the real one if absent */
  inode?: (path: string) => Promise<number>
}
/** Reads used by snapshots. Read only; null or an empty list when unreadable (never throws). */
export interface Extras {
  disk(fresh?: boolean): Promise<DiskFree | null>
  /** only reads what Orca already has (nothing is asked over the internet) */
  usage(fresh?: boolean): Promise<WeeklyUsage | null>
  /**
   * Asks only when the running adb server is the adb we chose and uses the port of our environment. Otherwise adb could start or
   * restart a server and cut the user's device connections, so it is not asked. Empty also without adb or on failure.
   */
  devices(fresh?: boolean, server?: AdbServer | null): Promise<Device[]>
}

export function createExtras(d: ExtrasDeps): Extras {
  const devicesOf = (path: string) => adbDevicesRead(d.run, path)
  const devices = keepBy(d.now, KEEP.devices, devicesOf)
  const adbs = keep(d.now, KEEP.adb, () => findAdbs(adbCandidates(d.env, d.home), d.exists))
  return {
    disk: keep(d.now, KEEP.disk, () => diskFree(d.run, d.home)),
    usage: keep(d.now, KEEP.account, async () => {
      try {
        return weeklyUsage(JSON.parse(await d.run(d.orca, ['account', 'list', '--json'], 5000)))
      } catch {
        return null
      }
    }),
    devices: async (fresh = false, server = null) => {
      if (!server) return []
      // with ADB_SERVER_SOCKET pointing elsewhere adb starts a new server: do not ask when that is set
      if (d.env.ADB_SERVER_SOCKET) return []
      const paths = await adbs()
      // only when our environment's port equals the server's
      const port = /^\d+$/.test(d.env.ANDROID_ADB_SERVER_PORT ?? '') ? Number(d.env.ANDROID_ADB_SERVER_PORT) : 5037
      if (!paths.length || port !== server.port || !Number.isInteger(server.pid) || server.pid <= 0) return []
      // Do not trust the first word of the command line (argv[0]): adb re-runs itself as just 'adb' when starting the server, and
      // ps comm shows that too. Ask lsof for the file the process is actually running (path and inode), and call only the candidate
      // that is the same file (link-resolved path and inode equal). Being the same file, adb will not restart the server. A file
      // replaced under the same path is also refused.
      const running = await d.run(LSOF, ['-a', '-p', String(server.pid), '-d', 'txt', '-Fin'], 5000).then(runningFile, () => null)
      if (!running) return []
      for (const path of paths) {
        const real = await (d.realpath ?? realpath)(path).catch(() => null)
        if (real !== running.file) continue
        const ino = await (d.inode ?? ((p: string) => stat(p).then((s) => s.ino)))(real).catch(() => null)
        if (ino === running.inode) return devices(fresh, path)
      }
      return []
    }
  }
}
