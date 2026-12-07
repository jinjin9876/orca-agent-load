// The only place that finds and stops Orca workers. Stopping uses nothing but Orca's own command (worker-stop).
// Called only when a person presses, and only when the work folder's worker is exactly one. If it cannot be read, nothing is
// decided.
import { execFile } from 'node:child_process'
import type { WorkerStop } from './protocol'
import type { Run } from './signals'

export const ORCA = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca'
export const DISPATCH = /^ctx_[A-Za-z0-9]{1,64}$/
const LIST = ['orchestration', 'worker-list', '--terminal-state', 'active', '--full', '--json']
/** 100 per page, so this many pages never overflows; if it does, the list was not fully read. */
const PAGES = 20
const LIST_TIMEOUT = 10_000
const STOP_TIMEOUT = 30_000
/** Worker agents. The same names as the agent rows on screen. */
export const AGENTS: readonly string[] = ['claude', 'codex']

interface Row {
  dispatchId: string
  provider: string | null
  host: string | null
  verdict: string | null
}

/** Workers still assigned to this work folder and not finished. Throws if the list cannot be read to the end. */
async function inFolder(run: Run, worktreeId: string): Promise<Row[]> {
  const rows: Row[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  for (let page = 0; page < PAGES; page++) {
    const data: any = JSON.parse(await run(ORCA, cursor ? [...LIST, '--cursor', cursor] : LIST, LIST_TIMEOUT))
    const result = data?.ok === true ? data.result : null
    // A list tied to one Run leaves out other workers, so "exactly one" cannot be known from it.
    if (!Array.isArray(result?.workers) || !result.page || result.scope?.source === 'bound') throw new Error('unexpected list shape')
    for (const w of result.workers) {
      const p = w?.projection
      if (w?.dispatchStatus !== 'dispatched' || p?.workspace?.id !== worktreeId || p.liveness?.verdict === 'exited') continue
      rows.push({ dispatchId: w.dispatchId, provider: p.provider?.id ?? null, host: p.host?.kind ?? null, verdict: p.liveness?.verdict ?? null })
    }
    if (!result.page.hasMore) return rows
    cursor = result.page.nextCursor
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw new Error('cannot continue reading the list')
    seen.add(cursor)
  }
  throw new Error('list too long')
}

/**
 * Only if there is exactly one in the folder, it is confirmed alive on this Mac and its agent is that of the pressed row.
 * Nothing links a process to a worker, so these checks keep it from stopping a worker other than the one in the question box.
 */
function only(rows: readonly Row[], agent: string): { dispatch: string } | null {
  const [row] = rows
  if (rows.length !== 1 || row.provider !== agent || row.host !== 'local' || row.verdict !== 'live') return null
  return typeof row.dispatchId === 'string' && DISPATCH.test(row.dispatchId) ? { dispatch: row.dispatchId } : null
}

/** only when the work folder has exactly one running worker and its agent is `agent` */
export async function findWorker(run: Run, worktreeId: string, agent: string): Promise<{ dispatch: string } | null> {
  if (!worktreeId || !AGENTS.includes(agent)) return null
  return inFolder(run, worktreeId).then((rows) => only(rows, agent), () => null)
}

/** Looks again right before calling and stops only if the id is the same. If it cannot tell whether it stopped, it says unknown. */
export async function stopWorker(run: Run, worktreeId: string, dispatch: string, agent: string): Promise<WorkerStop> {
  if (!worktreeId || !DISPATCH.test(dispatch) || !AGENTS.includes(agent)) return 'failed'
  let found: { dispatch: string } | null
  try {
    found = only(await inFolder(run, worktreeId), agent)
  } catch {
    return 'failed'
  }
  if (found?.dispatch !== dispatch) return 'gone'
  try {
    // Read the answer even with a non-zero exit code: "could not confirm" (stop_unknown) also exits 1.
    const data: any = JSON.parse(await run(ORCA, ['orchestration', 'worker-stop', '--dispatch', dispatch, '--json'], STOP_TIMEOUT))
    if (data.ok === true) return data.result?.state === 'stopped' ? 'stopped' : 'unknown'
    // Apart from "no such id" we do not know how far it got (there is also a refusal saying it is already stopping), so never
    // claim it was not stopped.
    return data.error?.code === 'dispatch_not_found' ? 'gone' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** run in collect.ts drops the answer on a non-zero exit. This one returns the answer if there is one; throws on timeout. */
export const workerRun: Run = (file, args, timeout = LIST_TIMEOUT) =>
  new Promise((resolve, reject) => {
    const options = { timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }
    execFile(file, args, options, (error, stdout) => {
      // error.message contains the command line, so it is not used. This text never reaches the screen (the caller catches and
      // drops it) and stays in English.
      if (error?.killed || (error && !stdout)) reject(new Error(error.killed ? `no answer within ${timeout / 1000}s` : 'could not run'))
      else resolve(stdout)
    })
  })

export function createWorkers(run: Run = workerRun) {
  /** ids being stopped; pressing again waits for the same answer */
  const stopping = new Map<string, Promise<WorkerStop>>()
  return {
    find: (worktreeId: string, agent: string) => findWorker(run, worktreeId, agent),
    stop(worktreeId: string, dispatch: string, agent: string): Promise<WorkerStop> {
      const key = `${worktreeId}\n${dispatch}\n${agent}`
      let mine = stopping.get(key)
      if (!mine) {
        mine = stopWorker(run, worktreeId, dispatch, agent).finally(() => stopping.delete(key))
        stopping.set(key, mine)
      }
      return mine
    }
  }
}
