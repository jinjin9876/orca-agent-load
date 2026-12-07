// Request handling of the Storage tab: scan (background), preview (judged again), removal (background). Only here are values
// read and remove() called. Everything needed comes in deps (tests inject fakes); the real wiring is in register.ts.
import { createHash } from 'node:crypto'
import type { PluginPanelEvents } from 'orca'
import type { DiscoverError, Discovery, Runner } from '../discover'
import { t, type Lang } from '../i18n/index'
import type { Proc } from '../read'
import { binItem, MODES, realExec, remove, type Exec, type GuardContext, type RemoveItem } from '../remove'
import { ORCA } from '../workers'
import { blockedBy, cacheLines, cacheSpec, findBin, type CacheLine } from './caches'
import { collectFacts, parseTrees, type SpaceFacts } from './facts'
import type { SpaceDisk, SpaceDone, SpaceGet, SpacePlan, SpacePlanRow, SpaceProgress, SpaceRow, SpaceSnapshot, SpaceWhy } from './protocol'
import { buildRows } from './rows'
import { realInspect, reveal } from './reveal'
import { MEASURE_LIMITS, measure } from './size'

/** how long a previewed key can be used */
export const PLAN_TTL = 10 * 60 * 1000
/** rows that can be chosen at once */
export const ITEMS_MAX = 200
/**
 * How long one preview request waits for the check. A panel request lasts at most 120 seconds, so before that it answers
 * "still checking" (pending) and the panel asks again. The checks are not reduced and run to the end in the background.
 */
export const PLAN_WAIT = 60_000

/** number of reason lines shown; beyond that only the rest's count */
const WHY_MAX = 8
/** characters stripped from repository names: control and bidirectional characters */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
/**
 * Turns reasons of unread sources into screen lines: one per same source, repository and reason. Errors without a reason get no
 * line (only the name shows). No paths; repository names have control characters removed and are cut at 60.
 */
export function whyLines(errors: readonly DiscoverError[]): { why: SpaceWhy[]; whyMore: number } {
  const seen = new Set<string>()
  const all: SpaceWhy[] = []
  for (const e of errors) {
    if (!e.why) continue
    const repo = e.repo === undefined ? null : e.repo.replace(UNSAFE, '').trim().slice(0, 60) || null
    const vars = e.why.vars ? { ...e.why.vars } : undefined
    const id = JSON.stringify([e.source, repo, e.why.key, vars ?? null])
    if (seen.has(id)) continue
    seen.add(id)
    all.push({ source: e.source, repo, key: e.why.key, ...(vars ? { vars } : {}) })
  }
  // sort before cutting so the same lines come out whatever order parallel reads finish in
  all.sort((a, b) => a.source.localeCompare(b.source) || (a.repo ?? '').localeCompare(b.repo ?? '') || a.key.localeCompare(b.key))
  return { why: all.slice(0, WHY_MAX), whyMore: Math.max(0, all.length - WHY_MAX) }
}

export interface SpaceDeps {
  run: Runner
  exec?: Exec
  findBin?: (candidates: readonly string[]) => string | null
  home: string
  uid: number
  /** the folder this plugin is installed in (protected list) */
  pluginDir: string
  now(): number
  tmpRoot?: string
  gh?: string | null
  selfPid?: number | null
  store: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  post<K extends keyof PluginPanelEvents>(event: K, payload: PluginPanelEvents[K]): void
  /** bots, repositories and work folders Orca knows; read anew on every call */
  discover(): Promise<Discovery>
  /** running processes and the number of booted simulators; null if unread */
  readProcs(): Promise<{ procs: Proc[]; booted: number } | null>
  disk(): Promise<SpaceDisk | null>
  guard: Pick<GuardContext, 'realpath' | 'sameVolume'>
  exists(path: string): Promise<boolean>
  newId(): string
  /** so tests can shorten scan limits */
  limits?: { perItemMs: number; totalMs: number }
  /** so tests can shorten PLAN_WAIT */
  planWaitMs?: number
}

const invalid = (message: string) => Object.assign(new Error(message), { code: 'invalid_params' })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const ITEM = /^(?:wt|br|tmp|cache):[^\0\n\r]{1,300}$/
const HOUR_MIN = (ms: number) => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

interface Gathered {
  facts: SpaceFacts
  lines: CacheLine[]
  ctx: GuardContext
  procs: { procs: Proc[]; booted: number } | null
}
interface Issued {
  ids: string[]
  hash: string
  at: number
  used: boolean
}

export function createSpace(deps: SpaceDeps) {
  const find = deps.findBin ?? findBin
  /** one scan or removal at a time */
  let busy: 'scan' | 'run' | null = null
  let scanning: { id: string; abort: AbortController; progress: SpaceProgress } | null = null
  const issued = new Map<string, Issued>()

  /**
   * Events never throw, so a failing (rate limit) or dropped event does not leave "in progress" behind. The panel syncs with get
   * when reopened.
   */
  const post: SpaceDeps['post'] = (event, payload) => {
    try {
      deps.post(event, payload)
    } catch {
      // the work goes on even if an event fails
    }
  }
  const setBusy = (next: 'scan' | 'run' | null) => {
    busy = next
    post('space.busy', { busy })
  }

  async function gather(signal: AbortSignal, fetch: boolean): Promise<Gathered> {
    const d = await deps.discover()
    const facts = await collectFacts(deps.run, d, signal, {
      home: deps.home, uid: deps.uid, now: deps.now, tmpRoot: deps.tmpRoot, gh: deps.gh, selfPid: deps.selfPid, fetch
    })
    const ctx: GuardContext = {
      home: deps.home, uid: deps.uid, pluginDir: deps.pluginDir, repoPaths: facts.repoPaths, botHomes: facts.botHomes, liveTmpNames: facts.liveTmpNames,
      tmpRoot: deps.tmpRoot, ...deps.guard
    }
    const lines = await cacheLines({ home: deps.home, ctx, run: deps.run, findBin: find, exists: deps.exists })
    return { facts, lines, ctx, procs: await deps.readProcs() }
  }
  /** Blocks. If processes could not be read it is unknown, so blocked. */
  const blocker = (procs: Gathered['procs']) => (line: CacheLine): string | null =>
    procs === null ? 'space.keep.unknown' : blockedBy(line, procs.procs, procs.booted)

  async function stored(): Promise<SpaceSnapshot | null> {
    const value = await deps.store.get('space').catch(() => null)
    return value && typeof value === 'object' && Array.isArray((value as SpaceSnapshot).rows) ? (value as SpaceSnapshot) : null
  }
  async function storedDone(): Promise<SpaceDone | null> {
    const value = await deps.store.get('spaceDone').catch(() => null)
    return value && typeof value === 'object' && Array.isArray((value as SpaceDone).removed) ? (value as SpaceDone) : null
  }

  /**
   * Places of rows the worker read itself (row id → path). Kept only in a worker variable: plugin storage is writable by the panel,
   * so values there cannot be trusted.
   * Used only to find in Finder the place of a row Orca no longer knows or that was removed from disk. Merged, never wiped; empty
   * after the worker restarts.
   */
  const seenPaths = new Map<string, string>()
  const SEEN_MAX = 5000
  function remember(g: Gathered): void {
    const put = (id: string, path: string) => {
      seenPaths.delete(id)
      seenPaths.set(id, path)
      // drop the oldest inserted first
      if (seenPaths.size > SEEN_MAX) seenPaths.delete(seenPaths.keys().next().value as string)
    }
    for (const w of g.facts.worktrees) put(`wt:${w.id}`, w.path)
    for (const b of g.facts.branches) put(`br:${b.repoId}:${b.name}`, b.repoPath)
    for (const x of g.facts.tmps) put(`tmp:${x.name}`, x.path)
    for (const line of g.lines) if (line.paths[0]) put(`cache:${line.id}`, line.paths[0])
  }

  // ── scan ─────────────────────────────────────

  async function job(scanId: string, abort: AbortController): Promise<void> {
    // Progress events about once per 0.25 seconds (always first and last), so many small folders do not exceed the event limit.
    let sentAt = 0
    const progress = (value: SpaceProgress, force = false) => {
      if (scanning) scanning.progress = value
      if (!force && Date.now() - sentAt < 250) return
      sentAt = Date.now()
      post('space.progress', value)
    }
    try {
      const g = await gather(abort.signal, true)
      // What to measure: work folders, caches, temp folders, then size-only places. A cache row with several places measures each.
      const items: { id: string; path: string }[] = []
      for (const w of g.facts.worktrees) if (w.exists && !w.isMain) items.push({ id: `wt:${w.id}`, path: w.path })
      // "unavailable simulators" removes only part of the device folder, so its size is unknown (the total shows only on the
      // "all simulators" row)
      for (const line of g.lines.filter((l) => l.mode !== MODES.sizeOnly && l.id !== 'simUnavailable')) line.paths.forEach((path, i) => items.push({ id: `cache:${line.id}#${i}`, path }))
      for (const x of g.facts.tmps) items.push({ id: `tmp:${x.name}`, path: x.path })
      for (const line of g.lines.filter((l) => l.mode === MODES.sizeOnly)) line.paths.forEach((path, i) => items.push({ id: `cache:${line.id}#${i}`, path }))
      progress({ scanId, done: 0, total: items.length, current: null }, true)
      const parts = new Map<string, number | null>()
      let done = 0
      for await (const { id, bytes } of measure(items, { run: deps.run, signal: abort.signal, ...(deps.limits ?? MEASURE_LIMITS) })) {
        parts.set(id, bytes)
        done++
        progress({ scanId, done, total: items.length, current: items.find((i) => i.id === id)?.path.split('/').pop() ?? null }, done === items.length)
      }
      if (abort.signal.aborted) return
      // caches add up their places; if any was not measured, the cache is not measured
      const sizes = new Map<string, number | null>()
      for (const [id, bytes] of parts) {
        const key = id.replace(/#\d+$/, '')
        sizes.set(key, sizes.has(key) ? (sizes.get(key) === null || bytes === null ? null : sizes.get(key)! + bytes) : bytes)
      }
      const rows = buildRows({ facts: g.facts, lines: g.lines, sizes, blockedBy: blocker(g.procs), now: deps.now(), home: deps.home })
      const { why, whyMore } = whyLines(g.facts.errors)
      const snapshot: SpaceSnapshot = {
        at: deps.now(), rows, disk: await deps.disk().catch(() => null), errors: [...new Set(g.facts.errors.map((e) => e.source))],
        ...(why.length > 0 ? { why } : {}), ...(whyMore > 0 ? { whyMore } : {})
      }
      await deps.store.set('space', snapshot).catch(() => {})
      remember(g)
      await deps.store.set('spaceDone', null).catch(() => {})
      post('space.result', { ...snapshot, scanId })
    } catch {
      // if scanning failed as a whole, keep the earlier values and report
      const before = await stored()
      post('space.result', {
        at: before?.at ?? deps.now(), rows: before?.rows ?? [], disk: before?.disk ?? null, errors: [...(before?.errors ?? []), 'space.source.scan'],
        ...(before?.why ? { why: before.why } : {}), ...(before?.whyMore ? { whyMore: before.whyMore } : {}), scanId
      })
    } finally {
      scanning = null
      setBusy(null)
    }
  }

  function scan(): { scanId: string | null; busy: 'scan' | 'run' | null } {
    if (busy) return { scanId: null, busy }
    const scanId = deps.newId()
    const abort = new AbortController()
    scanning = { id: scanId, abort, progress: { scanId, done: 0, total: 0, current: null } }
    setBusy('scan')
    void job(scanId, abort)
    return { scanId, busy: null }
  }

  function cancel(scanId: unknown): { cancelled: boolean } {
    if (!scanning || scanning.id !== scanId) return { cancelled: false }
    scanning.abort.abort()
    return { cancelled: true }
  }

  async function get(): Promise<SpaceGet> {
    return { snapshot: await stored(), busy, progress: scanning?.progress ?? null, done: await storedDone() }
  }

  // ── preview and removal ───────────────────────

  /**
   * Hash of the verdicts: checks that what was previewed equals what is there when pressed. Holds only each row's verdict and block
   * and the names of what would be removed.
   */
  function hashOf(ids: readonly string[], rows: ReadonlyMap<string, SpaceRow>, facts: SpaceFacts): string {
    const what = (id: string): string => {
      if (id.startsWith('wt:')) return facts.worktrees.find((w) => `wt:${w.id}` === id)?.path ?? ''
      if (id.startsWith('br:')) return facts.branches.find((b) => `br:${b.repoId}:${b.name}` === id)?.repoPath ?? ''
      if (id.startsWith('tmp:')) return facts.tmps.find((x) => `tmp:${x.name}` === id)?.path ?? ''
      return ''
    }
    return sha(JSON.stringify([...ids].sort().map((id) => [id, rows.get(id)?.verdict ?? null, rows.get(id)?.blocked ?? null, what(id)])))
  }

  /** can the row be removed; if not, the language key of why */
  const refusal = (row: SpaceRow): string | null =>
    row.group === 'info' || row.verdict === 'sizeOnly' ? 'space.remove.unknown' : row.blocked ?? (row.verdict === 'remove' ? null : (row.reasons[0] ?? 'space.keep.unknown'))

  const labelOf = (row: SpaceRow, lang: Lang): string => (row.group === 'cache' || row.group === 'info' ? t(lang, row.name) : row.group === 'branch' && row.repoName ? `${row.repoName} / ${row.name}` : row.name)
  const reasonText = (key: string, detail: string | null, lang: Lang): string => (detail ? `${t(lang, key, { names: detail })}` : t(lang, key))

  /** previews running (or finished) in the background; finished ones are dropped after PLAN_TTL */
  const planning = new Map<string, { job: Promise<SpacePlan>; doneAt: number | null }>()
  /** 'language and choice' of a running check → id, so a preview closed and reopened does not run the check twice */
  const inFlight = new Map<string, string>()

  async function plan(input: { items?: unknown; lang: Lang }): Promise<SpacePlan> {
    const { lang } = input
    if (!Array.isArray(input.items)) throw invalid(t(lang, 'space.err.items'))
    if (input.items.length > ITEMS_MAX) throw invalid(t(lang, 'space.err.tooMany', { n: ITEMS_MAX }))
    if (busy) return { rows: [], total: 0, bin: 0, notes: [], blocked: [{ id: '', name: '', reason: t(lang, 'space.plan.busy') }], key: null, measuredAt: null }
    // unknown rows, non-text and duplicates are ignored
    const ids = [...new Set(input.items.filter((x): x is string => typeof x === 'string' && ITEM.test(x)))]
    for (const [id, one] of planning) if (one.doneAt !== null && deps.now() - one.doneAt > PLAN_TTL) planning.delete(id)
    const signature = JSON.stringify([lang, [...ids].sort()])
    let planId = inFlight.get(signature)
    if (planId === undefined) {
      planId = deps.newId()
      const one = { job: check(ids, lang), doneAt: null as number | null }
      planning.set(planId, one)
      inFlight.set(signature, planId)
      const settled = () => {
        one.doneAt = deps.now()
        inFlight.delete(signature)
      }
      one.job.then(settled, settled)
    }
    return wait(planId)
  }

  /** the result if the check finished, or an empty answer holding only the id (pending) if not done within PLAN_WAIT */
  async function wait(planId: string): Promise<SpacePlan> {
    const { job } = planning.get(planId)!
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), deps.planWaitMs ?? PLAN_WAIT)))
    try {
      return (await Promise.race([job, late])) ?? { rows: [], total: 0, bin: 0, notes: [], blocked: [], key: null, measuredAt: null, pending: planId }
    } finally {
      clearTimeout(timer)
    }
  }

  async function planWait(input: { planId?: unknown; lang: Lang }): Promise<SpacePlan> {
    const { planId } = input
    if (typeof planId !== 'string' || !planning.has(planId)) throw invalid(t(input.lang, 'space.err.badId'))
    return wait(planId)
  }

  /** Judges the chosen rows again now and builds the preview; issues a key if anything can be removed. */
  async function check(ids: readonly string[], lang: Lang): Promise<SpacePlan> {
    const before = await stored()
    const g = await gather(new AbortController().signal, false)
    remember(g)
    const rows = new Map(buildRows({ facts: g.facts, lines: g.lines, sizes: new Map(), blockedBy: blocker(g.procs), now: deps.now(), home: deps.home }).map((r) => [r.id, r]))
    const old = new Map((before?.rows ?? []).map((r) => [r.id, r]))
    const lineOf = new Map(g.lines.map((l) => [`cache:${l.id}`, l]))
    const out: SpacePlanRow[] = []
    const blocked: SpacePlan['blocked'] = []
    const take: string[] = []
    for (const id of ids) {
      const row = rows.get(id)
      if (!row) continue
      const why = refusal(row)
      if (why) {
        blocked.push({ id, name: labelOf(row, lang), reason: reasonText(why, row.detail, lang) })
        continue
      }
      take.push(id)
      const bytes = old.get(id)?.bytes ?? null
      const line = lineOf.get(id)
      const worktree = row.group === 'worktree'
      const bin = row.group === 'tmp' || line?.mode === MODES.toBin
      out.push({
        id,
        what: t(lang, row.group === 'worktree' ? 'space.plan.worktree' : row.group === 'branch' ? 'space.plan.branch' : row.group === 'tmp' ? 'space.plan.tmp' : 'space.plan.cache', { name: labelOf(row, lang) }),
        sub: row.full,
        bytes,
        how: line?.how ? t(lang, line.how) : t(lang, worktree ? 'space.how.worktree' : row.group === 'branch' ? 'space.how.branch' : 'space.how.bin'),
        warn: [...(line?.warn ? [t(lang, line.warn)] : []), ...(worktree ? [t(lang, 'space.warn.worktree')] : []), ...(bin && !line?.warn ? [t(lang, 'space.warn.bin')] : [])]
      })
    }
    const total = out.reduce((sum, r) => sum + (r.bytes ?? 0), 0)
    const binBytes = out.filter((r) => take.includes(r.id) && (r.id.startsWith('tmp:') || lineOf.get(r.id)?.mode === MODES.toBin)).reduce((sum, r) => sum + (r.bytes ?? 0), 0)
    if (take.length === 0) return { rows: [], total: 0, bin: 0, notes: [], blocked, key: null, measuredAt: before?.at ?? null }
    const at = deps.now()
    const hash = hashOf(take, rows, g.facts)
    const key = `${at}.${hash.slice(0, 32)}`
    // drop old keys
    for (const [k, v] of issued) if (at - v.at > PLAN_TTL) issued.delete(k)
    issued.set(key, { ids: take, hash, at, used: false })
    const notes = [...(before ? [t(lang, 'space.warn.measured', { time: HOUR_MIN(before.at) })] : [])]
    return { rows: out, total, bin: binBytes, notes, blocked, key, measuredAt: before?.at ?? null }
  }

  function itemOf(id: string, g: Gathered): RemoveItem | null {
    if (id.startsWith('wt:')) return { kind: 'worktree', instanceId: id.slice(3) }
    if (id.startsWith('br:')) {
      const b = g.facts.branches.find((x) => `br:${x.repoId}:${x.name}` === id)
      return b ? { kind: 'branch', repoPath: b.repoPath, name: b.name } : null
    }
    if (id.startsWith('tmp:')) {
      const x = g.facts.tmps.find((y) => `tmp:${y.name}` === id)
      return x ? binItem(x.path) : null
    }
    return id.startsWith('cache:') ? { kind: 'cache', id: id.slice(6) } : null
  }
  /** removal order: work folders, branches, temp folders, caches */
  const ORDER = ['wt:', 'br:', 'tmp:', 'cache:']

  async function execute(entry: Issued, lang: Lang, runId: string): Promise<void> {
    const done: SpaceDone = { runId, changed: false, removed: [], kept: [], freed: 0, binned: 0 }
    try {
      const before = await stored()
      const old = new Map((before?.rows ?? []).map((r) => [r.id, r]))
      const g = await gather(new AbortController().signal, true)
      const rows = new Map(buildRows({ facts: g.facts, lines: g.lines, sizes: new Map(), blockedBy: blocker(g.procs), now: deps.now(), home: deps.home }).map((r) => [r.id, r]))
      if (hashOf(entry.ids, rows, g.facts) !== entry.hash) {
        // changed meanwhile: do nothing
        done.changed = true
        done.kept = entry.ids.map((id) => ({ id, name: old.get(id) ? labelOf(old.get(id)!, lang) : id, reason: t(lang, 'space.plan.changed') }))
      } else {
        const lineOf = new Map(g.lines.map((l) => [`cache:${l.id}`, l]))
        for (const id of [...entry.ids].sort((a, b) => ORDER.findIndex((p) => a.startsWith(p)) - ORDER.findIndex((p) => b.startsWith(p)))) {
          const row = rows.get(id)!
          const name = labelOf(row, lang)
          const item = itemOf(id, g)
          // for caches, check the blocks once more right before removing
          const line = lineOf.get(id)
          const fresh = line ? await deps.readProcs() : null
          const now = line ? (fresh === null ? 'space.keep.unknown' : blockedBy(line, fresh.procs, fresh.booted)) : null
          if (now || !item) {
            done.kept.push({ id, name, reason: t(lang, now ?? 'space.remove.unknown') })
            continue
          }
          const result = await remove(item, g.ctx, deps.run, { exec: deps.exec, findBin: find })
          if (result.ok || result.reason === 'space.remove.already') {
            done.removed.push(id)
            const bytes = old.get(id)?.bytes ?? 0
            if (id.startsWith('tmp:') || line?.mode === MODES.toBin) done.binned += bytes
            else done.freed += bytes
          } else done.kept.push({ id, name, reason: `${t(lang, result.reason ?? 'space.remove.failed')}${result.detail ? ` (${result.detail})` : ''}` })
        }
        // also remove the removed rows from the last measured values
        if (before) await deps.store.set('space', { ...before, rows: before.rows.filter((r) => !done.removed.includes(r.id)) }).catch(() => {})
      }
    } catch {
      // if removal failed as a whole, report only what was removed and list the rest as kept
      for (const id of entry.ids) if (!done.removed.includes(id) && !done.kept.some((k) => k.id === id)) done.kept.push({ id, name: id, reason: t(lang, 'space.remove.failed') })
    } finally {
      await deps.store.set('spaceDone', done).catch(() => {})
      post('space.done', done)
      setBusy(null)
    }
  }

  function run(input: { key?: unknown; lang: Lang }): { runId: string | null; reason: 'busy' | 'changed' | 'already' | null } {
    const entry = typeof input.key === 'string' ? issued.get(input.key) : undefined
    if (!entry || deps.now() - entry.at > PLAN_TTL) {
      if (typeof input.key === 'string') issued.delete(input.key)
      return { runId: null, reason: 'changed' }
    }
    if (entry.used) return { runId: null, reason: 'already' }
    if (busy) return { runId: null, reason: 'busy' }
    entry.used = true
    const runId = deps.newId()
    setBusy('run')
    void execute(entry, input.lang, runId)
    return { runId, reason: null }
  }

  // ── Open in Finder ──────────────────────────

  /**
   * Finds the place again by row key; null if unknown. A work folder or repository Orca no longer knows uses the place noted at
   * the last scan.
   */
  async function locate(id: string, lang: Lang): Promise<string | null> {
    const saved = seenPaths.get(id) ?? null
    if (id.startsWith('tmp:')) {
      // Only names Claude makes (starting with -, letters, digits, -). One name is one folder, so / or .. cannot point elsewhere.
      const name = id.slice(4)
      if (!/^-[A-Za-z0-9-]{1,200}$/.test(name)) throw invalid(t(lang, 'space.err.badId'))
      const path = `${deps.tmpRoot ?? '/private/tmp'}/claude-${deps.uid}/${name}`
      // do not open a name neither seen in a scan nor on disk (so a missing name does not open the parent)
      return saved ?? ((await realInspect(path)) === null ? null : path)
    }
    if (id.startsWith('cache:')) {
      const spec = cacheSpec(id.slice(6))
      if (!spec) return null
      // With fixed places, open the one that exists (else the first). Places known by asking a tool (pnpm, pip) are the ones noted at
      // the last scan.
      if (!spec.asks && spec.paths.length > 0) {
        const all = spec.paths.map((p) => `${deps.home}/${p}`)
        for (const path of all) if ((await realInspect(path)) !== null) return path
        return all[0]
      }
      return saved
    }
    if (id.startsWith('wt:')) {
      try {
        const found = parseTrees(await deps.run(ORCA, ['worktree', 'ps', '--json', '--limit', '1000'], 5000)).git.find((tree) => tree.id === id.slice(3))
        if (found) return found.path
      } catch {
        // if Orca does not answer, use the noted place
      }
      return saved
    }
    if (id.startsWith('br:')) {
      // a branch is not a folder: open the repository's original folder
      const repoId = id.slice(3, Math.max(3, id.indexOf(':', 3)))
      try {
        const found = (await deps.discover()).repos.find((repo) => repo.id === repoId)
        if (found) return found.path
      } catch {
        // use the noted place below
      }
      return saved
    }
    return null
  }

  /** pressing the same row repeatedly opens once while waiting for the answer */
  const revealing = new Map<string, Promise<{ opened: 'self' | 'parent' | null }>>()
  function revealRow(input: { id?: unknown; lang: Lang }): Promise<{ opened: 'self' | 'parent' | null }> {
    const id = input.id
    if (typeof id !== 'string' || !ITEM.test(id)) return Promise.reject(invalid(t(input.lang, 'space.err.badId')))
    let mine = revealing.get(id)
    if (!mine) {
      mine = locate(id, input.lang)
        .then(async (path) => ({ opened: path === null ? null : await reveal(path, { exec: deps.exec ?? realExec }) }))
        .finally(() => void revealing.delete(id))
      revealing.set(id, mine)
    }
    return mine
  }

  return { get, scan, cancel, plan, planWait, run, reveal: revealRow, busy: () => busy }
}
