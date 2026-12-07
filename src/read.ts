// Turns command output into values. Takes text only and calls no command.
import { DEFAULT_LANG, t, type Lang, type Vars } from './i18n/index'

/**
 * Category of the cause picked out of what git or gh wrote to stderr. The text itself is not kept (it may contain paths or
 * token fragments).
 */
export type Cause = 'noRepo' | 'auth' | 'network'
// The first match wins: "repository not found" is checked first so it is not read as a sign-in problem.
const CAUSES: readonly [Cause, RegExp][] = [
  ['noRepo', /repository not found|could not resolve to a repository|remote: not found|repository '[^']*' not found|HTTP 404/i],
  // 'permission denied' alone would also match local file permissions, so it is narrowed to SSH key refusal (publickey).
  // 403 may be a rate limit, so it is left out.
  ['auth', /permission denied \(publickey|authentication failed|could not read (?:username|password)|terminal prompts disabled|gh auth login|bad credentials|HTTP 401/i],
  ['network', /could not resolve host(?:name)?|network is unreachable|operation timed out|connection (?:timed out|refused|reset)|error connecting|dial tcp|no route to host/i]
]
/** stderr text to one of three categories, or null. Only the category is returned. */
export function causeOf(stderr: string): Cause | null {
  for (const [cause, pattern] of CAUSES) if (pattern.test(stderr)) return cause
  return null
}

/**
 * Why a value could not be read. Holds only a key and values, not text; whoever records it writes the text in the request's
 * language (failText). Read values are shared by several requests, so keeping text in one language would leak it into
 * requests in another.
 * kind is a category separate from the key (named kind to avoid the standard Error.cause); the key and values are unchanged
 * and readers of the exit code read it as before.
 */
export class ReadFailure extends Error {
  key: string
  vars: Vars | undefined
  kind: Cause | null
  // No parameter properties (readonly key): the worker is loaded by stripping types only, which cannot handle that syntax.
  constructor(key: string, vars?: Vars, kind: Cause | null = null) {
    super(t(DEFAULT_LANG, key, vars))
    this.key = key
    this.vars = vars
    this.kind = kind
  }
}
/** key and values for showing why something could not be read (the panel writes the text in its language) */
export interface Why {
  key: string
  vars?: Vars
}
/** An error as text in the request's language; anything but a ReadFailure keeps its own message. */
export const failText = (error: unknown, lang: Lang): string =>
  error instanceof ReadFailure ? t(lang, error.key, error.vars) : error instanceof Error ? error.message : String(error)

export interface Proc {
  pid: number
  ppid: number
  pri: number
  /** stopped by a signal (stat starts with T) */
  stopped: boolean
  /** ended but not yet reaped by its parent (stat starts with Z) */
  zombie: boolean
  /** uninterruptible wait (stat starts with U); a stop sent then shows only after the wait ends */
  waiting: boolean
  /** bytes */
  rss: number
  /** seconds since it started */
  age: number
  /** CPU seconds used so far */
  time: number
  /** the kernel's short name (16 characters) */
  name: string
  command: string
}

export const PS_ARGS = ['-Awwo', 'pid=,ppid=,pri=,stat=,rss=,etime=,time=,ucomm=,command=']

const NAME_BYTES = 16

/** [[days-]hours:]minutes:seconds */
function seconds(text: string): number {
  const [days, clock] = text.includes('-') ? text.split('-') : ['0', text]
  return Number(days) * 86400 + clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
}

export function parsePs(text: string): Proc[] {
  const out: Proc[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+([\d:-]+)\s+([\d:.-]+) (.*)$/)
    if (!m) continue
    const [, pid, ppid, pri, stat, rss, age, time, rest] = m
    // The ucomm column is a fixed 16 bytes, so it can be cut even if the name has spaces. A Hangul character is 3 bytes.
    let cut = 0
    for (let bytes = 0; cut < rest.length && bytes < NAME_BYTES; cut++) {
      const code = rest.charCodeAt(cut)
      bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code < 0xe000) ? 2 : 3
    }
    out.push({
      pid: +pid,
      ppid: +ppid,
      pri: +pri,
      stopped: stat.startsWith('T'),
      zombie: stat.startsWith('Z'),
      waiting: stat.startsWith('U'),
      rss: +rss * 1024,
      age: seconds(age),
      time: seconds(time),
      name: rest.slice(0, cut).trim(),
      command: rest.slice(cut).trim()
    })
  }
  return out
}

/** lsof -Fpn output to pid → working folder */
export function parseCwds(text: string): Map<number, string> {
  const out = new Map<number, string>()
  let pid = 0
  for (const line of text.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === 'n') out.set(pid, line.slice(1))
  }
  return out
}

export function parseGpuTotal(text: string): number {
  const m = text.match(/"Device Utilization %"=(\d+)/)
  if (!m) throw new ReadFailure('err.read.noUsage')
  return Number(m[1])
}

/** pid → GPU time used so far (nanoseconds) */
export function parseGpuTimes(text: string): Map<number, number> {
  const out = new Map<number, number>()
  for (const block of text.split('+-o ')) {
    const pid = block.match(/"IOUserClientCreator" = "pid (\d+),/)
    if (!pid) continue
    let sum = out.get(Number(pid[1])) ?? 0
    for (const m of block.matchAll(/"accumulatedGPUTime"=(\d+)/g)) sum += Number(m[1])
    out.set(Number(pid[1]), sum)
  }
  return out
}

/** Difference of GPU time between two reads as %. A process that is new or whose value decreased is 0. */
export function gpuRates(before: Map<number, number>, after: Map<number, number>, ms: number): Map<number, number> {
  const out = new Map<number, number>()
  for (const [pid, value] of after) {
    const old = before.get(pid)
    out.set(pid, old === undefined || value < old ? 0 : ((value - old) / (ms * 1e6)) * 100)
  }
  return out
}

/** Difference of CPU time between two reads in cores. A process created in between counts all the time it used. */
export function cpuRates(before: Map<number, number>, after: readonly Proc[], ms: number): Map<number, number> {
  const out = new Map<number, number>()
  for (const p of after) {
    const old = before.get(p.pid)
    if (old !== undefined && p.time >= old) out.set(p.pid, ((p.time - old) * 1000) / ms)
    // The age from ps is in seconds, so allow 1 second. A new pid older than that has time from an unknown period: count 0.
    else out.set(p.pid, p.age * 1000 <= ms + 1000 ? (p.time * 1000) / ms : 0)
  }
  return out
}

/**
 * Gives per process the "CPU seconds used by ended children", one 'pid seconds' per line.
 * ps does not have it, only the kernel (proc_pid_rusage), hence Python. Read only. Other users' processes cannot be seen and
 * are left out.
 * r[12], r[13] are ri_child_user_time and ri_child_system_time of rusage_info_v1, in mach time units.
 */
export const REAPED_PY = `
import ctypes
L = ctypes.CDLL('/usr/lib/libproc.dylib')
class T(ctypes.Structure): _fields_ = [('n', ctypes.c_uint32), ('d', ctypes.c_uint32)]
t = T(); ctypes.CDLL(None).mach_timebase_info(ctypes.byref(t)); k = t.n / t.d / 1e9
n = L.proc_listallpids(None, 0); pids = (ctypes.c_int * (n + 64))(); n = L.proc_listallpids(pids, ctypes.sizeof(pids))
r = (ctypes.c_uint64 * 18)()
for p in pids[:n]:
    if L.proc_pid_rusage(p, 1, ctypes.byref(r)) == 0 and r[12] + r[13]: print(p, round((r[12] + r[13]) * k, 3))
`
export function parseReaped(text: string): Map<number, number> {
  const out = new Map<number, number>()
  for (const line of text.split('\n')) {
    const m = line.match(/^(\d+) ([\d.]+)$/)
    if (m) out.set(Number(m[1]), Number(m[2]))
  }
  if (!out.size) throw new ReadFailure('err.read.empty')
  return out
}

export interface ReapedSample {
  procs: readonly Proc[]
  /** pid → CPU seconds used so far by ended children */
  reaped: ReadonlyMap<number, number>
  /** pid → seconds that could not be subtracted yet because the child is gone but not yet in the parent's value; done next time */
  owed?: ReadonlyMap<number, number>
}
/**
 * Gives the CPU of children that ended between two reads back to the parent that reaped them (in cores).
 * Short-lived processes such as compilers are invisible to ps, so without this their owner is unknown.
 * What was already counted is subtracted: for each vanished process, the time last seen is taken from the nearest living
 * ancestor.
 *
 * When a child ends, its whole lifetime CPU is added to the parent at once, and not all of what was counted before can be
 * known (run as root, waiting after ending, ended during the read). So if one parent's share exceeds the CPU left on the Mac
 * (room), it is taken as old time arriving in bulk rather than current use and dropped. The dropped share stays under
 * "macOS internals and short-lived work".
 */
export function reapedRates(before: ReapedSample, after: ReapedSample, ms: number, room: number) {
  const old = new Map(before.procs.map((p) => [p.pid, p]))
  const live = new Set(after.procs.map((p) => p.pid))
  const counted = new Map<number, number>()
  /** Share of a child the living parent will reap soon. If the parent vanished too, launchd may have reaped it: do not defer. */
  const due = new Map<number, number>()
  const add = (to: Map<number, number>, pid: number, seconds: number) => to.set(pid, (to.get(pid) ?? 0) + seconds)
  for (const p of before.procs) {
    if (live.has(p.pid)) continue
    let up: Proc | undefined = p
    for (let i = 0; up && !live.has(up.pid) && i < 64; i++) up = old.get(up.ppid)
    if (!up) continue
    const seconds = p.time + (before.reaped.get(p.pid) ?? 0) + (before.owed?.get(p.pid) ?? 0)
    add(counted, up.pid, seconds)
    if (up.pid === p.ppid) add(due, up.pid, seconds)
  }
  const rates = new Map<number, number>()
  const owed = new Map<number, number>()
  let sum = 0
  for (const p of after.procs) {
    // A parent that has not reaped any child yet is not listed.
    const now = after.reaped.get(p.pid) ?? 0
    // The value of an old process seen for the first time is from an unknown period: not counted.
    const was = old.has(p.pid) ? (before.reaped.get(p.pid) ?? 0) : p.age * 1000 <= ms + 1000 ? 0 : now
    const gained = now - was - (counted.get(p.pid) ?? 0) - (before.owed?.get(p.pid) ?? 0)
    if (gained < 0 && due.has(p.pid)) owed.set(p.pid, Math.min(due.get(p.pid)!, -gained))
    const rate = (gained * 1000) / ms
    // The two values are read at slightly different moments, so allow a margin.
    if (rate <= 0 || rate > room * 1.2 + 0.3) continue
    rates.set(p.pid, rate)
    sum += rate
  }
  // Even if things are off, the sum given to processes never exceeds the whole Mac.
  const scale = sum > room ? Math.max(0, room) / sum : 1
  return { rates: new Map([...rates].map(([pid, rate]) => [pid, rate * scale])), owed }
}

/** A process that ended and waits for its parent shows 0 time in ps. Carry over the time seen before. */
export function keepTimes(before: readonly Proc[], after: readonly Proc[]): Proc[] {
  const old = new Map(before.map((p) => [p.pid, p]))
  return after.map((p) => {
    const was = old.get(p.pid)
    return was && was.time > p.time && p.age >= was.age && p.ppid === was.ppid ? { ...p, time: was.time } : p
  })
}

/**
 * Executable names of headless Chrome (ucomm of ps, first 16 characters), matched against Proc.name.
 * Matching the command text would catch shells or greps that just name it. The helper (chrome_crashpad_handler) is not one.
 */
export const HEADLESS_BROWSER = /^(chrome-headless-|Google Chrome fo|headless_shell)/

/**
 * Same criterion as check.sh: non-yielding CPU sum (rounded down) at least a third of the cores (rounded down).
 * check.sh uses the slow average of ps; here the same CPU time difference as the number beside the badge is used so they agree.
 */
export function isBusy(procs: readonly Proc[], cpu: ReadonlyMap<number, number>, cores: number): boolean {
  let sum = 0
  for (const p of procs) if (p.pri > 20 || HEADLESS_BROWSER.test(p.name)) sum += cpu.get(p.pid) ?? 0
  return Math.floor(sum) >= Math.floor(cores / 3)
}

const SCRIPT_FILE = /^[^\s*?"'=]+\.(?:[mc]?[jt]sx?|py|sh|rb)$/
/**
 * For a program running a script, the script file name (with its parent folder), e.g. node /a/app/job.mjs 1 2 → app/job.
 * Arguments may contain secrets, so only the file name position is looked at. Code given directly, as with -e, has no name.
 */
export function scriptName(command: string): string | null {
  const [program, ...args] = command.split(' ')
  if (!/(?:^|\/)(?:node|bun|deno|python[\d.]*|Python|ruby|bash|zsh|sh)$/.test(program)) return null
  for (const arg of args) {
    if (/^(?:-c|-e|-p|-m|-lc|--eval|--print)$/.test(arg)) return null
    if (arg.startsWith('-') || arg === 'run') continue
    const tool = arg.match(/\/\.?bin\/([\w.-]+)$/)
    if (tool) return tool[1]
    return SCRIPT_FILE.test(arg) ? arg.split('/').filter((s) => s && s !== '.').slice(-2).join('/').replace(/\.\w+$/, '') : null
  }
  return null
}

export function parseMemoryFree(text: string): number {
  const m = text.match(/free percentage: (\d+)%/)
  if (!m) throw new ReadFailure('err.read.noFree')
  return Number(m[1])
}

/**
 * Limits from limits.env. Missing values are check.sh's defaults (this Mac's default slot counts; 2 emulators and 3 builds
 * if unreadable).
 */
export function parseLimits(text: string, defaults: { emulator: number; build: number } = { emulator: 2, build: 3 }): { emulator: number; build: number } {
  // as in check.sh: only 1 to 9999 (0, a leading 0 or more than four digits leave that field at its default)
  const get = (key: string, fallback: number) => Number(text.match(new RegExp(`^${key}=([1-9]\\d{0,3})(?=[\\s#;]|$)`, 'm'))?.[1] ?? fallback)
  return { emulator: get('MAX_EMU', defaults.emulator), build: get('MAX_BUILD', defaults.build) }
}

/** udid → name of booted simulators */
export function parseSimulators(text: string): Map<string, string> {
  const out = new Map<string, string>()
  const data = JSON.parse(text) as { devices: Record<string, { udid: string; name: string; state: string }[]> }
  for (const list of Object.values(data.devices)) {
    for (const d of list) if (d.state === 'Booted') out.set(d.udid, d.name)
  }
  return out
}

export interface AgentRow {
  state: string
  stateStartedAt: number
  taskTitle: string | null
  conversationName: string | null
  lastAssistantMessage: string | null
  /** a key that does not change per agent */
  paneKey?: string | null
}
export interface Worktree {
  /** 'refs/heads/…'; missing or empty when not git */
  branch?: string | null
  worktreeId: string
  /** the Orca repository this work folder belongs to; a bot folder has none */
  repoId?: string | null
  path: string
  displayName: string
  parent: { selector: string } | null
  agents: AgentRow[]
}
export function parseWorktrees(text: string): { worktrees: Worktree[]; truncated: boolean } {
  const data = JSON.parse(text) as { ok: boolean; result: { worktrees: Worktree[]; truncated: boolean } }
  if (!data.ok) throw new ReadFailure('err.read.orcaFailed')
  return data.result
}

export interface ProgressFile {
  project: string
  title: string
  done: number
  total: number
  unit: string
  pid: number
  updatedAt: number
}
/** A progress file left by a job. null if the shape differs. */
export function parseProgress(text: string): ProgressFile | null {
  let v: Partial<ProgressFile> | null
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
  if (!v || typeof v.title !== 'string' || !num(v.done) || !num(v.total) || v.total <= 0) return null
  if (!num(v.pid) || !num(v.updatedAt)) return null
  const text80 = (x: unknown) => (typeof x === 'string' ? x.slice(0, 80) : '')
  return {
    project: text80(v.project),
    title: text80(v.title),
    done: v.done,
    total: v.total,
    unit: text80(v.unit),
    pid: v.pid,
    updatedAt: v.updatedAt
  }
}

/** Shortens multi-line text to one line, dropping markdown marks. */
export function oneLine(text: string | null | undefined, max = 160): string | null {
  const line = (text ?? '').split('\n').map((l) => l.trim()).find(Boolean)
  if (!line) return null
  const plain = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*`#>]+/g, '').trim()
  return plain.length > max ? plain.slice(0, max - 1) + '…' : plain || null
}
