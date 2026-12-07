// Decides whether a row of the Jobs tab is the same row after a new read. Expansion and focus follow this id.
import type { Job } from '../protocol'

/** How many keys are remembered; beyond that the longest unseen are forgotten first. */
const KEEP = 5000

interface Seen {
  /** the id given to the row then */
  id: string
  at: number
  /** was it the main key (Job.id) of that row then */
  main: boolean
  /** for a group key, processes that were part of the row and were still alive then */
  pids: readonly number[]
  /** name used when there is no id to inherit; a new one is made when the group turns into another run */
  name: string
}

/**
 * A process row has up to two keys: that of its progress (id) and that of its group (group.id). As progress appears and
 * disappears and CPU goes up and down, sometimes only one is left, so one key cannot tell whether it is the same row.
 * So each row gets the id first seen, and on the next read the id is inherited if any key connects. One id is used by one row
 * per screen. If two rows want the same id, the more recently seen key wins, then the key that was the row's main one
 * (following the bar being watched).
 * A group key is just parent and name, so a later, different run has the same one: connect only while at least one process
 * of that row is still alive. If two keys were never seen together we cannot know they are the same job, so they are not joined.
 * Kept only in the panel along with what is expanded; the worker forgets when restarted.
 */
export function createFollow(): (jobs: readonly Job[]) => Job[] {
  const seen = new Map<string, Seen>()
  let at = 0
  return (jobs) => {
    at++
    /** per row, its keys and the earlier memory each key connects to */
    const rows = jobs.map((job) => [...new Set([job.id, job.group?.id ?? job.id])].map((key) => {
      const last = seen.get(key)
      if (key !== job.group?.id) return { key, last, pids: [], name: key }
      const { pids, alive } = job.group
      if (!last) return { key, last, pids, name: key }
      const stay = last.pids.filter((pid) => alive.includes(pid))
      // A different run. The name used by the earlier run may still be expanded, so make one never used.
      if (!stay.length) return { key, last: undefined, pids, name: `${key}@${at}` }
      return { key, last, pids: [...new Set([...stay, ...pids])], name: last.name }
    }))
    const wishes = rows.flatMap((keys, row) => keys.flatMap(({ last }) => (last ? [{ row, id: last.id, at: last.at, main: last.main }] : [])))
    // If two keys of one row want equally, the progress one is first (a stable sort).
    wishes.sort((a, b) => b.at - a.at || Number(b.main) - Number(a.main))
    const ids = new Map<number, string>()
    const taken = new Set<string>()
    const give = (row: number, id: string) => {
      ids.set(row, id)
      taken.add(id)
    }
    for (const { row, id } of wishes) if (!ids.has(row) && !taken.has(id)) give(row, id)
    rows.forEach(([{ name }], row) => {
      if (ids.has(row)) return
      let id = name
      for (let n = 2; taken.has(id); n++) id = `${name}~${n}`
      give(row, id)
    })
    rows.forEach((keys, row) => keys.forEach(({ key, pids, name }, rank) => {
      // Delete and re-insert so recently seen ones move to the back.
      seen.delete(key)
      seen.set(key, { id: ids.get(row)!, at, main: rank === 0, pids, name })
    }))
    for (const key of seen.keys()) {
      if (seen.size <= KEEP) break
      seen.delete(key)
    }
    return jobs.map((job, row) => ({ ...job, id: ids.get(row)! }))
  }
}
