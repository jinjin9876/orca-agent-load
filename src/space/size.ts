// Measuring sizes. Heavy, so only when "Scan" is pressed, one item at a time with du in the background. Read only.
// 20 seconds per item and 3 minutes in all. One that times out is null (not measured) and the next ones go on.
import type { Runner } from '../discover'

const DU = '/usr/bin/du'

export interface MeasureOpts {
  run: Runner
  /** time for one item (ms), 20 seconds by default */
  perItemMs: number
  /** time for all (ms), 3 minutes by default */
  totalMs: number
  signal: AbortSignal
  now?: () => number
}
export const MEASURE_LIMITS = { perItemMs: 20_000, totalMs: 180_000 } as const

/**
 * The first line of du -sk ('<kilobytes>\t<path>') in bytes. null if broken, negative, fractional or beyond a safe integer.
 * 0 is 0.
 */
export function parseDu(text: string): number | null {
  const m = /^(\d+)[\t ]/.exec(text.split('\n', 1)[0] ?? '')
  if (!m) return null
  const kilobytes = Number(m[1])
  const bytes = kilobytes * 1024
  return Number.isSafeInteger(kilobytes) && Number.isSafeInteger(bytes) ? bytes : null
}

/**
 * Yields the size (bytes) of each item in turn. A path that is not absolute or looks odd is not asked about and gives null.
 * When signal fires it ends at once without waiting for the current one (unfinished items are not yielded).
 */
export async function* measure(items: readonly { id: string; path: string }[], opts: MeasureOpts): AsyncGenerator<{ id: string; bytes: number | null }> {
  const now = opts.now ?? (() => Date.now())
  const end = now() + opts.totalMs
  let stop: () => void = () => {}
  const stopped = new Promise<'stop'>((resolve) => (stop = () => resolve('stop')))
  opts.signal.addEventListener('abort', stop, { once: true })
  try {
    for (const item of items) {
      if (opts.signal.aborted) return
      const left = end - now()
      if (left <= 0 || typeof item.path !== 'string' || !item.path.startsWith('/') || /[\u0000-\u001f\u007f]/.test(item.path)) {
        yield { id: item.id, bytes: null }
        continue
      }
      const measured = opts.run(DU, ['-sk', '-x', item.path], Math.min(opts.perItemMs, left)).then(parseDu, () => null)
      const result = await Promise.race([measured, stopped])
      if (result === 'stop') return
      yield { id: item.id, bytes: result }
    }
  } finally {
    opts.signal.removeEventListener('abort', stop)
  }
}
