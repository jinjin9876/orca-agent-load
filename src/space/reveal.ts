// "Open in Finder" of the Storage tab. Only paths the worker found again from the row id are accepted (none from the panel),
// and only /usr/bin/open is run with fixed arguments (no shell). A non-folder, or a name that could open like an app, is not
// opened but only shown in Finder (open -R).
import { lstat } from 'node:fs/promises'
import type { Exec } from '../remove'

export const OPEN = '/usr/bin/open'
const OPEN_MS = 10_000
const PATH_MAX = 4096

/** What kind of thing is there, or null. Links are not followed. */
export type Kind = 'dir' | 'link' | 'other'
export type Inspect = (path: string) => Promise<Kind | null>
export const realInspect: Inspect = (path) => lstat(path).then((s) => (s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : 'other'), () => null)

/**
 * Absolute paths only (a trailing / is dropped). Empty text, relative paths, . or .. segments, control characters and
 * overlong text give null.
 */
export function safePath(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > PATH_MAX || /[\u0000-\u001f\u007f]/.test(path)) return null
  const clean = path.replace(/\/+$/, '')
  if (!clean) return null
  return clean.split('/').slice(1).some((part) => part === '' || part === '.' || part === '..') ? null : clean
}

/**
 * Any dot after the first character makes it a name that could open as an app or document (.app, .xcodeproj, v1.2, a..app,
 * a trailing dot). macOS treats what follows the last dot as the extension, so doubled dots can still be a bundle: only the
 * presence of a dot is checked, not which extension.
 * Only hidden folders such as .npm (a single leading dot) count as ordinary folders.
 */
const mayBeBundle = (name: string): boolean => name.slice(1).includes('.')

/** Arguments for open. Only a folder without an extension is opened; anything else is only shown in Finder. */
export function openArgs(path: string, kind: Kind): string[] {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return kind === 'dir' && !mayBeBundle(name) ? [path] : ['-R', path]
}

/**
 * Opens the path. If it is gone, opens the closest folder above that still exists. 'self' or 'parent' if opened, else null.
 * A parent with depth under 2 (/ or /Users) is not opened.
 */
export async function reveal(path: unknown, deps: { exec: Exec; inspect?: Inspect }): Promise<'self' | 'parent' | null> {
  const target = safePath(path)
  if (!target) return null
  const inspect = deps.inspect ?? realInspect
  let at = target
  let kind = await inspect(at)
  while (kind === null) {
    at = at.slice(0, at.lastIndexOf('/'))
    if (at.split('/').length - 1 < 2) return null
    kind = await inspect(at)
  }
  try {
    const answer = await deps.exec(OPEN, openArgs(at, kind), { timeout: OPEN_MS })
    return answer.code === 0 ? (at === target ? 'self' : 'parent') : null
  } catch {
    return null
  }
}
