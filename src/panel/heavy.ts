// Pulls heavy things out of "other" into rows of their own. Looks at how long a value has lasted, so rows do not flicker as
// values go up and down.
import { ETC, HEAVY } from '../config'
import type { Group, Item, Unit, Usage } from '../protocol'
import { isFold } from './parts'
import { T } from './tr'
import type { Metric } from './view'

/** One bundle inside "other". Apps and things with unknown owners one by one; the Mac, Orca and the other work folders as a whole. */
export interface Bundle extends Usage {
  id: string
  name: string
  /** one line saying what it is */
  about: string
  unit: Unit
  /** when the bundle is one row of a unit rather than the whole unit */
  item: Item | null
}


export function bundles(etc: Group, metric: Metric = 'cpu'): Bundle[] {
  return etc.units.flatMap((unit): Bundle[] => {
    const use = ({ cpu, memory, gpu }: Usage): Usage => ({ cpu, memory, gpu })
    if (unit.id === 'apps' || unit.section === 'unknown') {
      const about = T(unit.id === 'apps' ? 'now.about.app' : 'now.about.unknown')
      return unit.items.filter((i) => !isFold(i.name)).map((item) => ({ ...use(item), id: `${unit.id}/${item.kind}/${item.name}`, name: item.name, about, unit, item }))
    }
    const top = [...unit.items].filter((i) => !isFold(i.name)).sort((a, b) => (b[metric] ?? 0) - (a[metric] ?? 0))[0]
    const about = unit.id === 'mac' ? (top?.name ?? T('now.about.mac')) : T(unit.id === 'orca' ? 'now.about.app' : unit.section === 'chat' ? 'common.chat' : unit.section === 'auto' ? 'common.auto' : 'common.worker')
    return [{ ...use(unit), id: unit.id, name: unit.name, about, unit, item: null }]
  })
}

interface Watch {
  lifted: boolean
  /** since when (ms) a value that would flip the current state has lasted; null if it is not lasting */
  since: number | null
}
const METRICS: readonly Metric[] = ['cpu', 'memory', 'gpu']
export interface HeavyState {
  watch: ReadonlyMap<string, Watch>
  /** bundles pulled out now, per metric, largest first */
  shown: Readonly<Record<Metric, readonly string[]>>
  /** names of what is pulled out; the row stays for 30 seconds even if it shrinks into "others" or ends */
  known: ReadonlyMap<string, Pick<Bundle, 'name' | 'about'>>
}
export const noHeavy: HeavyState = { watch: new Map(), shown: { cpu: [], memory: [], gpu: [] }, known: new Map() }

/** Allows a slightly early timer so two reads are enough with a 10-second interval (ms). */
const SLACK = 500

/** Decides again what to pull out from new values. Nothing changes before at least two reads: first seen and now. */
export function watchHeavy(before: HeavyState, etc: Group, at: number): HeavyState {
  const list = bundles(etc)
  const watch = new Map<string, Watch>()
  const shown = { cpu: [], memory: [], gpu: [] } as Record<Metric, string[]>
  for (const metric of METRICS) {
    // A metric that could not be read is not 0; keep the previous state.
    if (list.some((b) => b[metric] === null)) {
      for (const [key, w] of before.watch) if (key.startsWith(`${metric}:`)) watch.set(key, w)
      shown[metric] = [...before.shown[metric]]
      continue
    }
    const value = new Map(list.map((b) => [b.id, b[metric] ?? 0]))
    const of = (id: string) => value.get(id) ?? 0
    const ids = new Set([...value.keys(), ...[...before.watch].filter(([key, w]) => w.lifted && key.startsWith(`${metric}:`)).map(([key]) => key.slice(metric.length + 1))])
    for (const id of ids) {
      const old = before.watch.get(`${metric}:${id}`) ?? { lifted: false, since: null }
      const turning = old.lifted ? of(id) < HEAVY[metric] / 2 : of(id) >= HEAVY[metric]
      const since = turning ? (old.since ?? at) : null
      const done = since !== null && since < at && at - since >= (old.lifted ? HEAVY.down : HEAVY.up) * 1000 - SLACK
      const next: Watch = done ? { lifted: !old.lifted, since: null } : { lifted: old.lifted, since }
      if (next.lifted || next.since !== null) watch.set(`${metric}:${id}`, next)
    }
    // With three rows full, swap only when the newcomer is clearly larger than the smallest shown, so two similar ones do not
    // take turns.
    const heavy = [...ids].filter((id) => watch.get(`${metric}:${id}`)?.lifted).sort((a, b) => of(b) - of(a))
    const keep = before.shown[metric].filter((id) => heavy.includes(id))
    for (const id of heavy) {
      if (keep.includes(id)) continue
      if (keep.length < HEAVY.max) keep.push(id)
      else {
        const least = keep.reduce((a, b) => (of(b) < of(a) ? b : a))
        if (of(id) > of(least) * 1.5) keep.splice(keep.indexOf(least), 1, id)
      }
    }
    shown[metric] = keep.sort((a, b) => of(b) - of(a))
  }
  const names = new Map([...before.known, ...list.map((b) => [b.id, { name: b.name, about: b.about }] as const)])
  const lifted = new Set([...watch].filter(([, w]) => w.lifted).map(([key]) => key.slice(key.indexOf(':') + 1)))
  return { watch, shown, known: new Map([...names].filter(([id]) => lifted.has(id))) }
}

/** Nothing was read while the panel was hidden, so that time does not count as lasting. Rows already pulled out stay. */
export const resumeHeavy = (state: HeavyState): HeavyState => ({
  ...state, watch: new Map([...state.watch].filter(([, w]) => w.lifted).map(([key, w]) => [key, { ...w, since: null }]))
})

export interface GroupRow extends Group {
  /** what it is, for a row pulled out of "other" */
  about?: string
  /** for a row folding many owners, the names of the folded owners */
  folded?: string[]
}

/** What is pulled out is subtracted from "other", so the total stays the same. */
export function liftHeavy(groups: readonly Group[], shown: readonly string[], metric: Metric = 'cpu', known: HeavyState['known'] = new Map()): GroupRow[] {
  const etc = groups.find((g) => g.id === ETC.id)
  const lifted = etc ? bundles(etc, metric).filter((b) => shown.includes(b.id)) : []
  const gone = shown.filter((id) => known.has(id) && !lifted.some((b) => b.id === id))
  if (!etc || (!lifted.length && !gone.length)) return [...groups]
  const less = (a: number, b: number) => Math.max(0, a - b)
  const minus = <T extends Usage>(from: T, use: Usage): T => ({
    ...from, cpu: less(from.cpu, use.cpu), memory: less(from.memory, use.memory), gpu: from.gpu === null ? null : less(from.gpu, use.gpu ?? 0)
  })
  let units = etc.units
  let rest: Group = etc
  for (const b of lifted) {
    rest = minus(rest, b)
    units = units.flatMap((u) => {
      if (u.id !== b.unit.id) return [u]
      const items = b.item ? u.items.filter((i) => i !== b.item) : []
      return items.length ? [{ ...minus(u, b), items }] : []
    })
  }
  const rows = lifted.map(({ id, name, about, unit, item, cpu, memory, gpu }): GroupRow => ({
    id: `heavy:${id}`, name, about, cpu, memory, gpu, units: [item ? { ...unit, name: about, cpu, memory, gpu, items: [item] } : unit]
  }))
  const empty = gone.map((id): GroupRow => ({ id: `heavy:${id}`, ...known.get(id)!, cpu: 0, memory: 0, gpu: etc.gpu === null ? null : 0, units: [] }))
  return [...groups.filter((g) => g !== etc), ...rows, ...empty, { ...rest, units }]
}
