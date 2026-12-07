// Carries out pressed controls one at a time: read fresh, judge again, record, send, verify, answer.
// Only signals.ts sends signals, and targets.ts decides what is allowed. Answers never contain command lines.
import { CONTROL, ETC } from './config'
import { DEFAULT_LANG, nameId, t, type Lang } from './i18n/index'
import { findOwners, heldState, unitKey, type HeldPids, type Owned, type Places, type World } from './owners'
import type { BotRef, ControlAction, ControlKey, ControlReason, ControlResult, ControlRow, ControlView, Held, ProcessKind, WorkerStop } from './protocol'
import { parseCwds, parsePs, PS_ARGS, type Proc } from './read'
import { identify, send, type ProcId, type Run, type SignalCode, type SignalOp } from './signals'
import { findTargets, judgeInside, treeOf, type Found } from './targets'
import { AGENTS, DISPATCH } from './workers'

/** the Mac read fresh, not from cache */
export interface Fresh {
  world: World
  owners: Map<number, Owned>
  places: Places
}
export interface ControlDeps {
  run: Run
  /** Reads ps, lsof and orca worktree ps afresh; null if any fails. Row names are written in the request's language (lang). */
  world(lang: Lang): Promise<Fresh | null>
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  now(): number
  sleep(ms: number): Promise<void>
  /** this worker's pid */
  self: number
  /** finding and stopping workers (workers.ts); this file never stops a worker itself */
  workers: {
    find(worktreeId: string, agent: string): Promise<{ dispatch: string } | null>
    stop(worktreeId: string, dispatch: string, agent: string): Promise<WorkerStop>
  }
}
/** The record kept in storage. procs are what was actually changed (before changing, what is about to be). */
export interface HeldRecord extends Held {
  procs: ProcId[]
}

const STORE = 'held'
const HELD_CHECK = 10_000
const ACTIONS: readonly string[] = ['pause', 'resume', 'lower', 'restore', 'stop', 'kill'] satisfies ControlAction[]
const KINDS: readonly string[] = ['agent', 'emulator', 'simulator', 'build', 'test', 'other'] satisfies ProcessKind[]
const SEEN = /^(?:\d+:(?:\d+\.\d{6}|-)(?:,\d+:(?:\d+\.\d{6}|-))*)?$/
const SEEN_MAX = 20_000

type Outcome = Omit<ControlResult, 'view'> & { unread?: boolean }
const done: Outcome = { done: true, reason: null, left: 0 }
const no = (reason: ControlReason, left = 0): Outcome => ({ done: false, reason, left })
/** nothing done because the Mac's values, audit tokens or the record could not be read */
const unread: Outcome = { ...no('blocked'), unread: true }

const invalid = () => Object.assign(new Error('invalid_params'), { code: 'invalid_params' })
const text = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max
function checkKey(key: unknown): ControlKey {
  const k = key as Partial<ControlKey> | null | undefined
  if (!k || typeof k !== 'object' || !text(k.unit, 1024) || !text(k.name, 1024) || !KINDS.includes(k.kind as string)) throw invalid()
  return { unit: k.unit, kind: k.kind!, name: k.name }
}
/**
 * Names are text in the requested language, so a record written in another language is the same key for the same row (nameId).
 * Signals go only to the recorded processes (pid and start time).
 */
const sameKey = (a: ControlKey, b: ControlKey) => a.unit === b.unit && a.kind === b.kind && nameId(a.name) === nameId(b.name)

const isProc = (p: unknown) => {
  const x = p as Partial<ProcId> | null
  return !!x && Number.isInteger(x.pid) && x.pid! > 1 && x.pid! < 2 ** 31 && typeof x.start === 'string' && /^\d+\.\d{6}$/.test(x.start)
}
function isRecord(value: unknown): value is HeldRecord {
  const r = value as Partial<HeldRecord> | null
  return (
    !!r && typeof r.id === 'string' && (r.action === 'pause' || r.action === 'lower') && typeof r.name === 'string' &&
    typeof r.since === 'number' && typeof r.memory === 'number' && typeof r.bot?.id === 'string' && typeof r.bot.name === 'string' &&
    typeof r.key?.unit === 'string' && typeof r.key.name === 'string' && KINDS.includes(r.key.kind) &&
    Array.isArray(r.procs) && r.procs.every(isProc) && new Set(r.procs.map((p) => p.pid)).size === r.procs.length
  )
}
export const publicHeld = ({ id, action, bot, name, key, since, memory }: HeldRecord): Held => ({ id, action, bot, name, key, since, memory })

const isEmulator = (p: Proc) => p.name.startsWith('qemu-system')

export function createControl(deps: ControlDeps) {
  /** presses one at a time */
  let line: Promise<unknown> = Promise.resolve()
  /** storage read-modify-write one at a time as a whole */
  let writing: Promise<unknown> = Promise.resolve()
  let seq = 0
  /**
   * Number of actions running and started so far. While running, or if one started meanwhile, held modifies nothing: so that
   * something just recorded but not yet stopped, or ending because it is being stopped, is not misread.
   */
  let running = 0
  let started = 0
  /** When a process of a pause record was first seen running (pid:start time), to notice an outside resume. Cleared on each press. */
  const awake = new Map<string, number>()
  const procKey = (p: ProcId) => `${p.pid}:${p.start}`
  /** What remained after Stop. Force stop is accepted only for these. Empty after a worker restart; then press Stop again. */
  const leftovers = new Map<string, { procs: ProcId[]; bot: BotRef; unitName: string }>()
  const keyText = (k: ControlKey) => JSON.stringify([k.unit, k.kind, nameId(k.name)])
  /** The audit tokens held last asked for, reused briefly so asking (Python) does not run for every snapshot. */
  let checked: { stamp: string; at: number; found: Map<number, ProcId> } | null = null

  function queued<T>(work: () => Promise<T>): Promise<T> {
    const mine = line.then(async () => {
      running++
      started++
      awake.clear()
      try {
        return await work()
      } finally {
        running--
      }
    })
    line = mine.catch(() => {})
    return mine
  }

  // ── Records ─────────────────────────────────────────────

  /** Values of another shape are not read but not thrown away either. broken if the whole thing differs. */
  async function readStore() {
    const value = await deps.storage.get(STORE)
    if (value === undefined || value === null) return { records: [] as HeldRecord[], other: [] as unknown[], broken: false }
    if (!Array.isArray(value)) return { records: [] as HeldRecord[], other: [] as unknown[], broken: true }
    return { records: value.filter(isRecord), other: value.filter((r) => !isRecord(r)), broken: false }
  }
  const records = async () => (await readStore()).records
  function update(change: (list: HeldRecord[]) => HeldRecord[]): Promise<void> {
    const mine = writing.then(async () => {
      const { records, other, broken } = await readStore()
      if (broken) throw new Error('stored records have an unexpected shape; not overwriting')
      await deps.storage.set(STORE, [...change(records), ...other])
    })
    writing = mine.catch(() => {})
    return mine
  }
  const put = (record: HeldRecord) =>
    update((list) => (list.some((r) => r.id === record.id) ? list.map((r) => (r.id === record.id ? record : r)) : [...list, record]))
  /** Keep only what remains, or remove the record. If writing fails the earlier record stays (keeping more does no harm). */
  const keep = (record: HeldRecord, procs: ProcId[]) =>
    (procs.length ? put({ ...record, procs }) : update((list) => list.filter((r) => r.id !== record.id))).catch(() => {})

  // ── Current state ───────────────────────────────────────

  async function table(): Promise<Proc[]> {
    const procs = parsePs(await deps.run('/bin/ps', PS_ARGS))
    if (!procs.length) throw new Error('process list is empty')
    return procs
  }
  /**
   * "Those processes" that still exist. Whether they ended is seen with ps; identify only tells whether a pid was reused
   * (missing from identify does not mean ended). Throws if ps cannot be read.
   */
  async function living(targets: readonly ProcId[]): Promise<{ id: ProcId; proc: Proc }[]> {
    if (!targets.length) return []
    const now = new Map((await table()).map((p) => [p.pid, p]))
    const here = targets.filter((t) => now.has(t.pid) && !now.get(t.pid)!.zombie)
    const ids = await identify(deps.run, here.map((t) => t.pid)).catch(() => new Map<number, ProcId>())
    return here.filter((t) => (ids.get(t.pid)?.start ?? t.start) === t.start).map((id) => ({ id, proc: now.get(id.pid)! }))
  }
  /** Those still stopped. If unreadable, all are assumed to be. */
  const stillStopped = (targets: readonly ProcId[]) =>
    living(targets).then(
      (list) => list.filter((x) => x.proc.stopped).map((x) => x.id),
      () => [...targets]
    )

  /**
   * Priority is never decided from one read (the promise of signals.ts): during an exec both low and high ones read briefly as
   * other values. A few more reads on top of the first. low and high only if every read says so (used when claiming success),
   * mostlyLow if at least half read low (used when picking targets; a tie is left alone). Throws if unreadable.
   */
  async function priorities(first: readonly Proc[], pids: ReadonlySet<number>) {
    const seen = new Map<number, number[]>()
    const note = (procs: readonly Proc[]) => {
      for (const p of procs) if (pids.has(p.pid) && !p.zombie) seen.set(p.pid, [...(seen.get(p.pid) ?? []), p.pri])
    }
    note(first)
    for (let i = 1; pids.size && i < CONTROL.reads; i++) {
      await deps.sleep(CONTROL.settle)
      note(await table())
    }
    return {
      low: (pid: number) => !!seen.get(pid)?.every((pri) => pri <= 4),
      high: (pid: number) => !!seen.get(pid)?.every((pri) => pri > 4),
      mostlyLow: (pid: number) => {
        const read = seen.get(pid) ?? []
        return read.length > 0 && read.filter((pri) => pri <= 4).length * 2 >= read.length
      }
    }
  }

  /**
   * Even when send throws we do not know how far it got (time limit, broken answer), so always read the state again for the
   * answer. term and kill count as not done while the process exists; it may end soon, so stopping waits and looks again.
   */
  async function apply(op: SignalOp, targets: readonly ProcId[]): Promise<Map<number, SignalCode>> {
    try {
      return await send(deps.run, op, targets)
    } catch {
      const out = new Map(targets.map((t) => [t.pid, 'failed' as SignalCode]))
      const alive = await living(targets).catch(() => null)
      if (!alive) return out
      const now = new Map(alive.map((x) => [x.id.pid, x.proc]))
      // A priority change counts only if several reads all agree; if they cannot all be read it stays failed.
      const pri = op === 'low' || op === 'normal' ? await priorities([...now.values()], new Set(now.keys())).catch(() => null) : null
      for (const t of targets) {
        const p = now.get(t.pid)
        if (!p) out.set(t.pid, 'gone')
        else if (op === 'stop' ? p.stopped : op === 'cont' ? !p.stopped : op === 'low' ? pri?.low(t.pid) : op === 'normal' && pri?.high(t.pid)) out.set(t.pid, 'ok')
      }
      return out
    }
  }

  /** If it started after the list was read (readAt), it is not the listed one but a stranger that reused the pid. */
  const startedBy = (id: ProcId, readAt: number) => Number(id.start) * 1000 <= readAt
  async function identifyAt(procs: readonly Proc[], readAt: number): Promise<Map<number, ProcId>> {
    const found = await identify(deps.run, procs.map((p) => p.pid))
    return new Map([...found].filter(([, id]) => startedBy(id, readAt)))
  }
  /**
   * Audit tokens of those in the list read at readAt. denied: still there but unobtainable (another user). Throws if identify or
   * ps fails.
   */
  async function pick(procs: readonly Proc[], readAt: number): Promise<{ ids: ProcId[]; denied: number[] }> {
    const found = await identify(deps.run, procs.map((p) => p.pid))
    const missing = procs.filter((p) => !found.has(p.pid))
    const now = missing.length ? await table() : []
    return {
      ids: procs.flatMap((p) => {
        const id = found.get(p.pid)
        return id && startedBy(id, readAt) ? [id] : []
      }),
      denied: missing.filter((p) => now.some((n) => n.pid === p.pid && !n.zombie)).map((p) => p.pid)
    }
  }
  /**
   * pids confirmed by token to be "that process". Only these are trusted as parents when looking for new children.
   * Unlike living, not appearing in the tokens means no. Throws if they cannot be asked.
   */
  async function confirmed(targets: readonly ProcId[]): Promise<Set<number>> {
    const found = await identify(deps.run, targets.map((t) => t.pid))
    return new Set(targets.filter((t) => found.get(t.pid)?.start === t.start).map((t) => t.pid))
  }
  /**
   * Working folders of the newly appeared ones. The worker itself is asked too, so the answer is not empty (a failure) even if
   * all of them ended.
   */
  const cwdsOf = async (procs: readonly Proc[]) =>
    parseCwds(await deps.run('/usr/sbin/lsof', ['-a', '-p', [deps.self, ...procs.map((p) => p.pid)].join(','), '-d', 'cwd', '-Fpn']))

  /** recorded pids whose start time is unchanged */
  async function heldPids(list: readonly HeldRecord[]): Promise<HeldPids> {
    const found = await identify(deps.run, list.flatMap((r) => r.procs.map((p) => p.pid)))
    const out = new Map<number, 'pause' | 'lower'>()
    for (const r of list) {
      for (const p of r.procs) {
        if (found.get(p.pid)?.start === p.start && out.get(p.pid) !== 'pause') out.set(p.pid, r.action)
      }
    }
    return out
  }

  /** May newly appeared children be handled too. Judged again with a new ps and freshly read folders (read) of the new ones. */
  function judge(fresh: Fresh, procs: Proc[], added: readonly Proc[], read: ReadonlyMap<number, string>, bot: string) {
    const cwds = new Map(fresh.world.cwds)
    for (const p of added) {
      // an earlier folder of the same pid belongs to someone else
      cwds.delete(p.pid)
      const cwd = read.get(p.pid)
      if (cwd) cwds.set(p.pid, cwd)
    }
    const world = { ...fresh.world, procs, cwds }
    const owners = findOwners(world, fresh.places)
    return judgeInside({ owners, byPid: new Map(procs.map((p) => [p.pid, p])), self: deps.self }, added, bot)
  }
  /** those under parents not yet known, parents first */
  const below = (procs: Proc[], parents: ReadonlySet<number>, known: ReadonlySet<number>) =>
    treeOf(procs.filter((p) => parents.has(p.pid)), procs).filter((p) => !known.has(p.pid) && !p.zombie)

  // ── Pausing and lowering ─────────────────────────────────

  async function hold(mode: 'pause' | 'lower', key: ControlKey, fresh: Fresh, found: Found): Promise<Outcome> {
    const [op, undo] = mode === 'pause' ? (['stop', 'cont'] as const) : (['low', 'normal'] as const)
    /**
     * Chooses what to change. What is already stopped or low is not ours and is left alone.
     * Low is never decided from one read: excluding on one low read would miss one in an exec, and including on one high read
     * would record another's lowering as ours and release it later. Throws if unreadable.
     */
    async function wanting(procs: readonly Proc[]) {
      const asked = new Set(mode === 'lower' ? procs.filter((p) => !p.zombie).map((p) => p.pid) : [])
      const { mostlyLow } = await priorities(procs, asked)
      return (p: Proc) => !p.zombie && (mode === 'pause' ? !p.stopped : !mostlyLow(p.pid))
    }
    const wants = await wanting(found.tree).catch(() => null)
    if (!wants) return unread
    const wanted = found.tree.filter(wants)
    if (!wanted.length) return no('already')
    const first = await pick(found.tree, fresh.world.now).catch(() => null)
    if (!first) return unread
    const isWanted = new Set(wanted.map((p) => p.pid))
    if (first.denied.some((pid) => isWanted.has(pid))) return no('denied')
    const targets = first.ids.filter((t) => isWanted.has(t.pid))
    if (!targets.length) return no('gone')
    /** The tree confirmed by tokens. New children are looked for only under it. */
    const own = new Map(first.ids.map((t) => [t.pid, t]))
    const bot = found.place!.bot!
    const record: HeldRecord = {
      id: `${mode}-${deps.now().toString(36)}-${targets[0].pid}-${++seq}`,
      action: mode,
      bot: fresh.places.refOf(found.place),
      name: key.name,
      key,
      since: deps.now(),
      memory: wanted.reduce((sum, p) => sum + p.rss, 0),
      procs: targets
    }
    // Record before sending, so it can be resumed even if the worker dies midway.
    try {
      await put(record)
    } catch {
      return no('unsaved')
    }
    /** what was sent or may have been sent */
    const tried: ProcId[] = []
    const changed: ProcId[] = []
    const refused = new Set<number>()
    const known = new Set(found.tree.map((p) => p.pid))

    async function back(reason: ControlReason): Promise<Outcome> {
      const targets = [...tried].reverse()
      const codes = await apply(undo, targets)
      const left = mode === 'pause'
        ? await stillStopped(targets)
        : targets.filter((t) => !refused.has(t.pid) && ['denied', 'failed'].includes(codes.get(t.pid)!))
      await keep(record, left)
      return no(reason, left.length)
    }

    let batch = targets
    for (let scan = 1; ; scan++) {
      const codes = await apply(op, batch)
      for (const t of batch) {
        const code = codes.get(t.pid)!
        if (code !== 'gone' && code !== 'changed') tried.push(t)
        if (code === 'ok') changed.push(t)
        if (code === 'denied') refused.add(t.pid)
      }
      const bad = batch.map((t) => codes.get(t.pid)!).filter((c) => c === 'denied' || c === 'failed')
      if (bad.length) return back(bad.includes('denied') ? 'denied' : 'failed')

      // look again for existing children and children born while sending
      const procs = await table().catch(() => null)
      const readAt = deps.now()
      if (!procs) return back('failed')
      // If an ended pid was reused, what is under it is someone else's. Look only under those that are still the same process.
      const parents = await confirmed([...own.values()]).catch(() => null)
      if (!parents) return back('failed')
      const added = below(procs, parents, known)
      if (!added.length) break
      const cwds = await cwdsOf(added).catch(() => null)
      if (!cwds) return back('failed')
      if (judge(fresh, procs, added, cwds, bot)) return back('blocked')
      added.forEach((p) => known.add(p.pid))
      const more = await pick(added, readAt).catch(() => null)
      if (!more) return back('failed')
      const wantsNew = await wanting(added).catch(() => null)
      if (!wantsNew) return back('failed')
      const next = new Set(added.filter(wantsNew).map((p) => p.pid))
      if (more.denied.some((pid) => next.has(pid))) return back('denied')
      more.ids.forEach((t) => own.set(t.pid, t))
      batch = more.ids.filter((t) => next.has(t.pid))
      if (!batch.length) break
      if (scan === CONTROL.rescans) return back('failed')
      record.procs = [...record.procs, ...batch]
      try {
        await put(record)
      } catch {
        return back('unsaved')
      }
    }
    await keep(record, changed)
    return changed.length ? done : no('gone')
  }

  async function resume(record: HeldRecord): Promise<Outcome> {
    // Children first. Ownership is not judged again; only the record's pid:start time matters.
    const targets = [...record.procs].reverse()
    const codes = await apply('cont', targets)
    const left = await stillStopped(targets)
    await keep(record, record.procs.filter((p) => left.some((l) => l.pid === p.pid)))
    if (left.length) return no(targets.some((t) => codes.get(t.pid) === 'denied') ? 'denied' : 'failed', left.length)
    return targets.every((t) => codes.get(t.pid) === 'gone' || codes.get(t.pid) === 'changed') ? no('gone') : done
  }

  async function restore(record: HeldRecord): Promise<Outcome> {
    const procs = await table().catch(() => null)
    const readAt = deps.now()
    const alive = await living(record.procs).catch(() => null)
    const sure = await confirmed(record.procs).catch(() => null)
    if (!procs || !alive || !sure) return no('failed', record.procs.length)
    // Children born after lowering start low. normal only releases an outside lowering.
    const added = below(procs, sure, new Set(record.procs.map((p) => p.pid)))
    const more = await pick(added, readAt).catch(() => ({ ids: [] as ProcId[] }))
    const targets = [...record.procs.filter((p) => sure.has(p.pid)), ...more.ids]
    const codes = await apply('normal', targets)
    // Keep in the record what still exists but could not be confirmed by token.
    const left = [
      ...targets.filter((t) => ['denied', 'failed'].includes(codes.get(t.pid)!)),
      ...alive.map((x) => x.id).filter((t) => !sure.has(t.pid))
    ]
    await keep(record, left)
    if (left.length) return no(left.some((t) => codes.get(t.pid) === 'denied') ? 'denied' : 'failed', left.length)
    return targets.length ? done : no('gone')
  }

  const undoRecord = (record: HeldRecord) => (record.action === 'pause' ? resume(record) : restore(record))

  // ── Stopping ────────────────────────────────────────────

  /** Watch until nothing remains or wait passes. With onAdded, children born meanwhile are handled too. */
  async function watch(tracked: Map<number, ProcId>, wait: number, onAdded?: (procs: Proc[], readAt: number) => Promise<number>) {
    const start = deps.now()
    do {
      await deps.sleep(CONTROL.poll)
      const procs = await table().catch(() => null)
      if (!procs) continue
      const readAt = deps.now()
      const here = procs.filter((p) => tracked.has(p.pid) && !p.zombie)
      const added = onAdded ? await onAdded(procs, readAt) : 0
      if (!here.length && !added) break
    } while (deps.now() - start < wait)
    return living([...tracked.values()]).then((list) => list.map((x) => x.id), () => [...tracked.values()])
  }

  /** Remove ended ones from records; pause records also drop those no longer stopped. */
  async function prune(touched: ReadonlySet<number>) {
    for (const record of await records().catch(() => [])) {
      if (!record.procs.some((p) => touched.has(p.pid))) continue
      const alive = await living(record.procs).catch(() => null)
      if (!alive) continue
      await keep(record, alive.filter((x) => record.action === 'lower' || x.proc.stopped).map((x) => x.id))
    }
  }

  async function stop(key: ControlKey, fresh: Fresh, found: Found): Promise<Outcome> {
    const first = await pick(found.tree, fresh.world.now).catch(() => null)
    if (!first) return unread
    if (!first.ids.length) return first.denied.length ? no('denied', first.denied.length) : no('gone')
    const bot = found.place!.bot!
    const refused = new Set<number>(first.denied)
    /** cont after term: a stopped process cannot clean up and exit after term. If how far it got is unknown, do not wake it. */
    const end = async (targets: ProcId[]) => {
      const codes = await apply('term', targets)
      targets.filter((t) => codes.get(t.pid) === 'denied').forEach((t) => refused.add(t.pid))
      await apply('cont', targets.filter((t) => codes.get(t.pid) === 'ok').reverse())
    }
    const wait = found.tree.some(isEmulator) ? CONTROL.emulator : CONTROL.stop

    await end(first.ids)
    /** the original tree and what appeared under it while waiting */
    const skipped = new Set<number>()
    const tracked = new Map(first.ids.map((t) => [t.pid, t]))
    const left = await watch(tracked, wait, async (procs, readAt) => {
      const known = new Set([...tracked.keys(), ...refused, ...skipped])
      if (!below(procs, new Set(tracked.keys()), known).length) return 0
      // If an ended pid was reused, what is under it is someone else's. Look only under those that are still the same process.
      const parents = await confirmed([...tracked.values()]).catch(() => new Set<number>())
      const added = below(procs, parents, known)
      if (!added.length) return 0
      const cwds = await cwdsOf(added).catch(() => null)
      if (!cwds) return 0
      const ok: Proc[] = []
      for (const p of added) {
        if (skipped.has(p.ppid) || judge(fresh, procs, [p], cwds, bot)) skipped.add(p.pid)
        else ok.push(p)
      }
      const more = await pick(ok, readAt).catch(() => null)
      if (!more?.ids.length) return 0
      more.ids.forEach((t) => tracked.set(t.pid, t))
      await end(more.ids)
      return more.ids.length
    })
    // what could not be sent for lack of a token also remains
    const unseen = first.denied.length ? await table().then((procs) => procs.filter((p) => first.denied.includes(p.pid) && !p.zombie).length, () => first.denied.length) : 0
    await prune(new Set(tracked.keys()))
    if (left.length) leftovers.set(keyText(key), { procs: left, bot: fresh.places.refOf(found.place), unitName: found.place!.name })
    else leftovers.delete(keyText(key))
    const rest = left.length + unseen
    return rest ? no(unseen || left.some((t) => refused.has(t.pid)) ? 'denied' : 'failed', rest) : done
  }

  /** those among the remaining with nothing remaining above them */
  function rootsAmong(procs: readonly Proc[]): Proc[] {
    const pids = new Set(procs.map((p) => p.pid))
    return procs.filter((p) => !pids.has(p.ppid)).sort((a, b) => a.pid - b.pid)
  }
  const seenOf = (roots: readonly Proc[], ids: ReadonlyMap<number, ProcId>) => roots.map((p) => `${p.pid}:${ids.get(p.pid)?.start ?? '-'}`).join(',')

  /** What the screen saw versus now: gone if all top processes vanished, changed if some differ. */
  function compare(seen: string, now: string): 'gone' | 'changed' | null {
    const was = seen.split(',').filter(Boolean)
    const is = now.split(',').filter(Boolean)
    const pids = new Set(was.map((s) => s.split(':')[0]))
    if (!is.some((s) => pids.has(s.split(':')[0]))) return 'gone'
    return was.length !== is.length || is.some((s) => !was.includes(s)) ? 'changed' : null
  }

  async function kill(key: ControlKey, seen: string, lang: Lang): Promise<Outcome> {
    const kept = leftovers.get(keyText(key))
    if (!kept) return no('blocked')
    const alive = await living(kept.procs).catch(() => null)
    if (!alive) return unread
    if (!alive.length) {
      leftovers.delete(keyText(key))
      return no('gone')
    }
    const ids = new Map(alive.map((x) => [x.id.pid, x.id]))
    const mismatch = compare(seen, seenOf(rootsAmong(alive.map((x) => x.proc)), ids))
    if (mismatch) return no(mismatch)
    const fresh = await deps.world(lang).catch(() => null)
    if (!fresh) return unread
    // Only those still the same process after reading the Mac. If a pid became someone else's, nothing under it is touched either.
    const sure = await confirmed(alive.map((x) => x.id)).catch(() => null)
    if (!sure) return unread
    const roots = rootsAmong(fresh.world.procs.filter((p) => sure.has(p.pid)))
    if (!roots.length) return no('denied', alive.length)
    const tree = treeOf(roots, fresh.world.procs).filter((p) => !p.zombie)
    // Detached ones whose parent ended may not be attributable again. Other bots', agents' and shared ones stay blocked.
    const byPid = new Map(fresh.world.procs.map((p) => [p.pid, p]))
    if (judgeInside({ owners: fresh.owners, byPid, self: deps.self }, tree, kept.bot.id, true)) return no('blocked')
    const picked = await pick(tree, fresh.world.now).catch(() => null)
    if (!picked) return unread
    const targets = picked.ids.filter((t) => (ids.get(t.pid)?.start ?? t.start) === t.start)
    const codes = await apply('kill', targets)
    const left = await watch(new Map(targets.map((t) => [t.pid, t])), CONTROL.kill)
    await prune(new Set(targets.map((t) => t.pid)))
    if (left.length) leftovers.set(keyText(key), { ...kept, procs: left })
    else leftovers.delete(keyText(key))
    const rest = left.length + picked.denied.length
    return rest ? no(picked.denied.length || targets.some((t) => codes.get(t.pid) === 'denied') ? 'denied' : 'failed', rest) : done
  }

  // ── Answering the screen ──────────────────────────────────

  function rowsOf(fresh: Fresh, tree: readonly Proc[], roots: readonly Proc[]): ControlRow[] {
    const top = new Set(roots.map((p) => p.pid))
    const rows = new Map<string, ControlRow>()
    for (const p of tree) {
      const depth = top.has(p.pid) ? 0 : 1
      const name = fresh.owners.get(p.pid)?.label ?? p.name
      const startedAt = fresh.world.now - p.age * 1000
      const row = rows.get(`${depth} ${name}`)
      if (!row) rows.set(`${depth} ${name}`, { name, count: 1, cpu: fresh.world.cpu.get(p.pid) ?? 0, startedAt, depth })
      else {
        row.count++
        row.cpu += fresh.world.cpu.get(p.pid) ?? 0
        row.startedAt = Math.min(row.startedAt, startedAt)
      }
    }
    return [...rows.values()]
  }

  /**
   * If this unit is the work folder of a working agent with a known bot, its id. Not bot chats or unattended runs.
   * null if the row has other than exactly one agent process: with two (say the user opened another) the worker is unknown.
   */
  function workerFolder(fresh: Fresh, unit: string, agent: string): string | null {
    const line = [...fresh.owners.values()].filter((o) => o.kind === 'agent' && o.label === agent && !o.proc.zombie && unitKey(o.place, o.kind, o.proc, fresh.world.lang)[0] === unit)
    if (line.length !== 1) return null
    const tree = fresh.world.worktrees.find((t) => t.path === unit)
    const place = tree && fresh.places.placeOf(tree.path)
    return tree && place?.id === unit && place.section === 'worker' && place.bot ? tree.worktreeId : null
  }

  async function view(key: ControlKey, lang: Lang): Promise<ControlView> {
    const blank: ControlView = {
      key, seen: '', bot: { id: ETC.id, name: t(lang, ETC.nameKey) }, unitName: '', rows: [], actions: [], block: null, worker: null
    }
    const all = await records().catch(() => null)
    if (!all) return { ...blank, block: 'unread' }
    const mine = all.filter((r) => sameKey(r.key, key))
    // What we changed can be undone even if the row is blocked.
    const undo: ControlAction[] = [...(mine.some((r) => r.action === 'pause') ? ['resume' as const] : []), ...(mine.some((r) => r.action === 'lower') ? ['restore' as const] : [])]
    const known = mine.length ? { ...blank, bot: mine[0].bot, actions: undo } : blank
    const fresh = await deps.world(lang).catch(() => null)
    if (!fresh) return { ...known, block: 'unread' }

    const kept = leftovers.get(keyText(key))
    if (kept) {
      const alive = await living(kept.procs).catch(() => null)
      if (!alive) return { ...known, block: 'unread' }
      if (alive.length) {
        const ids = new Map(alive.map((x) => [x.id.pid, x.id]))
        const tree = fresh.world.procs.filter((p) => ids.has(p.pid))
        const roots = rootsAmong(tree)
        return {
          ...blank, bot: kept.bot, unitName: kept.unitName, seen: seenOf(roots, ids),
          rows: rowsOf(fresh, treeOf(roots, tree), roots), actions: [...undo, 'kill']
        }
      }
      leftovers.delete(keyText(key))
    }

    try {
      const found = findTargets(fresh.world, fresh.owners, fresh.places, key, await heldPids(all), deps.self)
      if (!found) return known
      const ids = await identifyAt(found.roots, fresh.world.now)
      const folder = found.block === 'agent' ? workerFolder(fresh, key.unit, key.name) : null
      return {
        ...blank,
        seen: seenOf(found.roots, ids),
        bot: fresh.places.refOf(found.place),
        unitName: unitKey(found.place, key.kind, found.roots[0], fresh.world.lang)[2],
        rows: rowsOf(fresh, found.tree, found.roots),
        actions: found.block ? undo : found.actions,
        block: found.block,
        // the rest of the box shows even if the worker is not found
        worker: folder ? await deps.workers.find(folder, key.name).catch(() => null) : null
      }
    } catch {
      return { ...known, block: 'unread' }
    }
  }

  async function act(key: ControlKey, action: ControlAction, seen: string, lang: Lang): Promise<Outcome> {
    if (action === 'resume' || action === 'restore') {
      const list = await records().catch(() => null)
      if (!list) return unread
      const mine = list.filter((r) => r.action === (action === 'resume' ? 'pause' : 'lower') && sameKey(r.key, key))
      if (!mine.length) return no('already')
      const results: Outcome[] = []
      for (const record of mine) results.push(await undoRecord(record))
      const failed = results.find((r) => !r.done)
      return failed ? no(failed.reason!, results.reduce((sum, r) => sum + r.left, 0)) : done
    }
    if (action === 'kill') return kill(key, seen, lang)

    // every press is judged again from freshly read values
    const fresh = await deps.world(lang).catch(() => null)
    if (!fresh) return unread
    let found: Found | null
    let held: HeldPids
    let ids: Map<number, ProcId>
    try {
      held = await heldPids(await records())
      found = findTargets(fresh.world, fresh.owners, fresh.places, key, held, deps.self)
      if (!found) return no('gone')
      ids = await identifyAt(found.roots, fresh.world.now)
    } catch {
      return unread
    }
    const mismatch = compare(seen, seenOf(found.roots, ids))
    if (mismatch) return no(mismatch)
    // Without a token we cannot know it is the process the screen saw (another user). Send nothing.
    if (found.roots.some((p) => !ids.has(p.pid))) return no('denied')
    if (action === 'pause' && heldState(found.tree, held, new Map(fresh.world.procs.map((p) => [p.pid, p]))) === 'pause') return no('already')
    if (found.block) return no('blocked')
    if (!found.actions.includes(action)) return no(action === 'lower' && found.actions.includes('restore') ? 'already' : 'blocked')
    return action === 'stop' ? stop(key, fresh, found) : hold(action as 'pause' | 'lower', key, fresh, found)
  }

  /** Only fixed words go into answers: error text may contain command lines. */
  async function answer(key: ControlKey | null, outcome: Outcome, lang: Lang): Promise<ControlResult> {
    const { unread: couldNot, ...result } = outcome
    const now = key ? await view(key, lang).catch(() => null) : null
    return { ...result, view: now && couldNot ? { ...now, block: 'unread', actions: now.actions.filter((a) => a === 'resume' || a === 'restore') } : now }
  }

  return {
    /** does not wait for execution */
    async look(key: ControlKey, lang: Lang = DEFAULT_LANG): Promise<ControlView> {
      return view(checkKey(key), lang)
    },
    async run(key: ControlKey, action: ControlAction, seen: string, lang: Lang = DEFAULT_LANG): Promise<ControlResult> {
      const k = checkKey(key)
      if (!ACTIONS.includes(action) || typeof seen !== 'string' || seen.length > SEEN_MAX || !SEEN.test(seen)) throw invalid()
      return answer(k, await queued(() => act(k, action, seen, lang).catch(() => no('failed'))), lang)
    },
    async resume(id: string, lang: Lang = DEFAULT_LANG): Promise<ControlResult> {
      if (!text(id, 200)) throw invalid()
      let key: ControlKey | null = null
      const outcome = await queued(async () => {
        const list = await records().catch(() => null)
        if (!list) return unread
        const record = list.find((r) => r.id === id)
        if (!record) return no('gone')
        key = record.key
        return undoRecord(record).catch(() => no('failed'))
      })
      return answer(key, outcome, lang)
    },
    /**
     * Stopping a worker. Not put in the signal queue: it can take 30 seconds and must not block resuming paused jobs.
     * A double press is merged by workers. unit is turned into a work folder id from fresh values, and it checks again that the
     * row's agent (agent) is still exactly one.
     */
    async stopWorker(unit: string, dispatch: string, agent: string, lang: Lang = DEFAULT_LANG): Promise<{ state: WorkerStop }> {
      if (!text(unit, 1024) || !text(dispatch, 200) || !DISPATCH.test(dispatch) || !AGENTS.includes(agent)) throw invalid()
      const fresh = await deps.world(lang).catch(() => null)
      if (!fresh) return { state: 'failed' }
      const folder = workerFolder(fresh, unit, agent)
      if (!folder) return { state: 'gone' }
      return { state: await deps.workers.stop(folder, dispatch, agent).catch(() => 'unknown' as const) }
    },
    /**
     * Clears finished records and returns the rest. ended are those that quit while paused (reported once only).
     * With no record no command is run. Only certainly ended ones are cleared.
     */
    async held(procs: readonly Proc[]): Promise<{ list: HeldRecord[]; ended: Held[] }> {
      const before = started
      const quiet = () => !running && started === before
      const all = await records()
      if (!all.length || !procs.length) return { list: all, ended: [] }
      const present = new Set(procs.filter((p) => !p.zombie).map((p) => p.pid))
      const stamp = JSON.stringify(all.flatMap((r) => r.procs.map((p) => [p.pid, p.start, present.has(p.pid)])))
      if (!checked || checked.stamp !== stamp || deps.now() - checked.at >= HELD_CHECK) {
        const found = await identify(deps.run, all.flatMap((r) => r.procs.map((p) => p.pid))).catch(() => null)
        if (!found) return { list: all, ended: [] }
        checked = { stamp, at: deps.now(), found }
      }
      const { found } = checked
      // Without a token but listed means it still exists. Not listed but the token unchanged means it appeared after the read.
      const alive = (t: ProcId) => (found.has(t.pid) ? found.get(t.pid)!.start === t.start : present.has(t.pid))
      if (!quiet()) return { list: all, ended: [] }

      // An outside resume: if a process of a pause record is seen running for over HELD_CHECK, drop it from the record, not on one
      // sighting. Keeping it would let "Resume" wake something the user later froze by hand.
      const now = new Map(procs.map((p) => [p.pid, p]))
      const released = new Set<string>()
      for (const t of all.flatMap((r) => (r.action === 'pause' ? r.procs : []))) {
        const p = now.get(t.pid)
        if (!p || p.zombie || !alive(t)) continue
        // in an uninterruptible wait (U) the stop that was sent may not show yet
        if (p.stopped || p.waiting) awake.delete(procKey(t))
        else if (!awake.has(procKey(t))) awake.set(procKey(t), deps.now())
        else if (deps.now() - awake.get(procKey(t))! >= HELD_CHECK) released.add(procKey(t))
      }
      /** the remaining record, without ended and released ones */
      const rest = (r: HeldRecord) => r.procs.filter((t) => alive(t) && !(r.action === 'pause' && released.has(procKey(t))))
      const over = new Set(all.filter((r) => !r.procs.some(alive)).flatMap((r) => r.procs.map(procKey)))
      const ended: Held[] = []
      if (over.size || released.size) {
        await update((list) => {
          // leave it if something was pressed meanwhile
          if (!quiet()) return list
          return list.flatMap((r) => {
            // keep it if a new child was recorded meanwhile
            if (r.procs.every((t) => over.has(procKey(t)))) {
              // if it was ever seen running, it did not quit while paused
              if (r.action === 'pause' && !r.procs.some((t) => awake.has(procKey(t)))) ended.push(publicHeld(r))
              return []
            }
            if (r.action !== 'pause' || !r.procs.some((t) => released.has(procKey(t)))) return [r]
            const procs = r.procs.filter((t) => !released.has(procKey(t)))
            return procs.length ? [{ ...r, procs }] : []
          })
        }).catch(() => {})
      }
      return { list: all.flatMap((r) => (rest(r).length ? [{ ...r, procs: rest(r) }] : [])), ended }
    }
  }
}
