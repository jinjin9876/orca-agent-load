// Reading the wait log (history.log). episodes is a port of the function of the same name in mac-load/wait_report.py.
import type { WaitReason } from './protocol'
import { baseProject } from './schedule'

export interface LogRow {
  t: number
  kind: string
  result: string
  project: string
  pid: number
}
export interface Episode {
  project: string
  kind: string
  start: number
  end: number
  /** how many times another project got a slot of the same kind while waiting */
  passed: number
  got: boolean
}

const GAP = 1200
const RECENT = 360

/** Only 9-column lines are read (earlier records have no project name). */
export function parseLog(text: string): LogRow[] {
  const out: LogRow[] = []
  for (const line of text.split('\n')) {
    const p = line.trim().split(/\s+/)
    if (p.length !== 9 || !/^\d+$/.test(p[0])) continue
    out.push({ t: Number(p[0]), kind: p[1], result: p[2], project: p[7], pid: Number(p[8]) })
  }
  return out
}

/** Time (seconds) of the first record line. Only lines parseLog reads (9 columns with a project name) count; null if none. */
export function firstRecordTime(text: string): number | null {
  return parseLog(text)[0]?.t ?? null
}

export function episodes(rows: readonly LogRow[]): Episode[] {
  const out: Episode[] = []
  const open = new Map<string, Episode>()
  for (const { t, kind, result, project } of rows) {
    const key = `${project} ${kind}`
    let e = open.get(key)
    if (e && t - e.end > GAP) {
      out.push(e)
      open.delete(key)
      e = undefined
    }
    if (result.startsWith('WAIT')) {
      if (!e) open.set(key, (e = { project, kind, start: t, end: t, passed: 0, got: false }))
      e.end = t
    } else if (result.startsWith('OK')) {
      if (e) {
        out.push({ ...e, end: t, got: true })
        open.delete(key)
      }
      for (const o of open.values()) {
        if (result === 'OK' && o.kind === kind && o.project !== project && t - o.end <= GAP) o.passed++
      }
    }
  }
  return [...out, ...open.values()]
}

export interface WaitTotals {
  count: number
  totalMinutes: number
  maxMinutes: number
}
/**
 * Adds waits per key, summing seconds first and dropping the part below a minute at the end (can exceed the sum of
 * wait_report.py, which drops it each time). A wait ending before it began, because the clock went back, counts as 0.
 */
export function totals(list: readonly Episode[], keyOf: (e: Episode) => string): Map<string, WaitTotals> {
  const sums = new Map<string, { count: number; total: number; max: number }>()
  for (const e of list) {
    const key = keyOf(e)
    const seconds = Math.max(0, e.end - e.start)
    const sum = sums.get(key) ?? { count: 0, total: 0, max: 0 }
    sums.set(key, { count: sum.count + 1, total: sum.total + seconds, max: Math.max(sum.max, seconds) })
  }
  return new Map([...sums].map(([key, s]) => [key, { count: s.count, totalMinutes: Math.floor(s.total / 60), maxMinutes: Math.floor(s.max / 60) }]))
}

const REASONS: readonly string[] = ['WAIT_COUNT', 'WAIT_LOAD', 'WAIT_PROJ', 'WAIT_QUICK', 'WAIT_MEM', 'WAIT_TURN', 'HOLD_USAGE']

export const isReason = (text: string): text is WaitReason => REASONS.includes(text)

/**
 * Who is waiting now: the last line per project and kind is a wait, and that check is alive or logged within 6 minutes.
 * waiterAlive checks that the pid is alive as check.sh or quick.py (pids get reused by other processes).
 */
export function waitingNow(rows: readonly LogRow[], now: number, waiterAlive: (pid: number) => boolean) {
  const last = new Map<string, LogRow>()
  for (const r of rows) last.set(`${r.project} ${r.kind}`, r)
  const open = new Map(episodes(rows).filter((e) => !e.got).map((e) => [`${e.project} ${e.kind}`, e]))
  const out: { project: string; kind: string; reason: WaitReason; since: number }[] = []
  for (const [key, r] of last) {
    if (!isReason(r.result)) continue
    if (now - r.t > RECENT && !waiterAlive(r.pid)) continue
    const since = r.result === 'HOLD_USAGE' ? r.t : (open.get(key)?.start ?? r.t)
    out.push({ project: r.project, kind: r.kind, reason: r.result, since })
  }
  return out.sort((a, b) => a.since - b.since)
}

/**
 * The quick lane stops at 10 minutes. Anything much older died without logging its end, and its pid may belong to another
 * process now (seconds).
 */
const QUICK_OVER = 900

/** Projects using the quick lane: after OK_QUICK there is no end line for the same pid and that pid is alive. */
export function quickUsers(rows: readonly LogRow[], now: number, waiterAlive: (pid: number) => boolean): string[] {
  const users = new Map<number, string>()
  for (const r of rows) {
    if (r.kind !== 'quick' || now - r.t > QUICK_OVER) continue
    if (r.result === 'OK_QUICK') users.set(r.pid, r.project)
    else if (r.result === 'DONE' || r.result === 'TIMEOUT') users.delete(r.pid)
  }
  return [...users].filter(([pid]) => waiterAlive(pid)).map(([, project]) => project)
}

/**
 * When each project last got a slot of the kind (seconds). A normal slot obtained by the quick-lane tool counts for both
 * builds and screen tests.
 */
export function lastOk(rows: readonly LogRow[], kind: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of rows) {
    const normal = r.kind === 'quick' && r.result === 'OK_NORMAL' && (kind === 'build' || kind === 'test')
    if (normal || (r.kind === kind && r.result === 'OK')) out.set(baseProject(r.project), r.t)
  }
  return out
}

/** the project's name if exactly one project got an emulator slot in the 3 minutes before the simulator booted */
export function simulatorProject(rows: readonly LogRow[], bootedAt: number): string | null {
  const names = new Set<string>()
  for (const r of rows) {
    // The boot time comes from the age ps gives in seconds, so it may be off by a few seconds.
    if (r.kind === 'emulator' && r.result === 'OK' && r.t >= bootedAt - 180 && r.t <= bootedAt + 5) names.add(r.project)
  }
  const [only] = names
  return names.size === 1 && only !== '-' ? only : null
}
