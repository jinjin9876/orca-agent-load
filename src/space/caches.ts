// The list of caches and simulators of the Storage tab: places Orca's own storage screen does not show.
// This file only knows what exists, how big it can be measured, and whether it may be cleared now. The clearing commands and
// the way to the Trash exist only in remove.ts.
import { GRADLE_RUN } from '../owners'
import type { Runner } from '../discover'
import type { Proc } from '../read'
import { binCandidates, clearableCache, findBin, MODES, refuse, type CacheMode, type GuardContext } from '../remove'

export { findBin }

/** not cleared while one of these is running */
export type Blocker = 'xcodebuild' | 'gradle' | 'npm' | 'pnpm' | 'pip' | 'swift' | 'test' | 'simBooted' | 'xcodeApp'

export interface CacheSpec {
  id: string
  /** row name (language key) */
  label: string
  /** how it is cleared, in the preview (language key); null for size-only places */
  how: string | null
  /** caution in the preview (language key); null for size-only places */
  warn: string | null
  mode: CacheMode
  /** The clearing tool. Without it the row is hidden; if optional, the folder is moved to the Trash instead (Playwright). */
  tool: string | null
  optionalTool?: boolean
  /** A place found by asking the tool (pnpm store path, pip3 cache dir). Hidden if outside home or on the protected list. */
  asks?: string[]
  /** otherwise fixed places under home */
  paths: string[]
  blockers: Blocker[]
}

/** places under home get the home prefix when rows are built */
export const CACHES: readonly CacheSpec[] = [
  { id: 'simUnavailable', label: 'space.cache.simUnavailable', how: 'space.how.simUnavailable', warn: 'space.warn.simUnavailable', mode: MODES.clear, tool: 'xcrun', paths: ['Library/Developer/CoreSimulator/Devices'], blockers: [] },
  { id: 'simAll', label: 'space.cache.simAll', how: 'space.how.simAll', warn: 'space.warn.simAll', mode: MODES.clear, tool: 'xcrun', paths: ['Library/Developer/CoreSimulator/Devices'], blockers: ['simBooted'] },
  { id: 'derivedData', label: 'space.cache.derivedData', how: 'space.how.bin', warn: 'space.warn.bin', mode: MODES.toBin, tool: null, paths: ['Library/Developer/Xcode/DerivedData'], blockers: ['xcodebuild', 'xcodeApp'] },
  { id: 'npm', label: 'space.cache.npm', how: 'space.how.npm', warn: 'space.warn.redownload', mode: MODES.clear, tool: 'npm', paths: ['.npm'], blockers: ['npm'] },
  { id: 'pnpm', label: 'space.cache.pnpm', how: 'space.how.pnpm', warn: 'space.warn.redownload', mode: MODES.clear, tool: 'pnpm', asks: ['store', 'path'], paths: [], blockers: ['pnpm'] },
  { id: 'pip', label: 'space.cache.pip', how: 'space.how.pip', warn: 'space.warn.redownload', mode: MODES.clear, tool: 'pip3', asks: ['cache', 'dir'], paths: [], blockers: ['pip'] },
  { id: 'swiftpm', label: 'space.cache.swiftpm', how: 'space.how.swiftpm', warn: 'space.warn.redownload', mode: MODES.clear, tool: 'swift', paths: ['Library/Caches/org.swift.swiftpm'], blockers: ['swift', 'xcodebuild'] },
  { id: 'playwright', label: 'space.cache.playwright', how: 'space.how.playwright', warn: 'space.warn.playwright', mode: MODES.clear, tool: 'playwright', optionalTool: true, paths: ['Library/Caches/ms-playwright'], blockers: ['test'] },
  { id: 'gradle', label: 'space.cache.gradle', how: null, warn: null, mode: MODES.sizeOnly, tool: null, paths: ['.gradle/caches', '.gradle/wrapper/dists'], blockers: [] },
  { id: 'avd', label: 'space.cache.avd', how: null, warn: null, mode: MODES.sizeOnly, tool: null, paths: ['.android/avd'], blockers: [] },
  { id: 'claudeHistory', label: 'space.cache.claudeHistory', how: null, warn: null, mode: MODES.sizeOnly, tool: null, paths: ['.claude/projects'], blockers: [] }
]

export const cacheSpec = (id: unknown): CacheSpec | null => (typeof id === 'string' ? (CACHES.find((c) => c.id === id) ?? null) : null)

export interface CacheEnv {
  home: string
  ctx: GuardContext
  run: Runner
  findBin: (candidates: readonly string[]) => string | null
  exists: (path: string) => Promise<boolean>
}

/** a row on screen: built only when both the tool and the place exist */
export interface CacheLine {
  id: string
  label: string
  how: string | null
  warn: string | null
  /** Playwright without its tool goes to the Trash (toBin) */
  mode: CacheMode
  paths: string[]
  blockers: Blocker[]
}

/** A place the tool reported: only if it is one line, absolute, under home and not on the protected list; else null. */
export function askedPath(answer: string, env: Pick<CacheEnv, 'home' | 'ctx'>): string | null {
  const text = answer.trim()
  if (!text || text.includes('\n') || !text.startsWith('/') || !text.startsWith(`${env.home}/`)) return null
  const why = refuse(text, env.ctx)
  if (why === null) return text
  // This path is only measured and never removed by path (clearing uses the tool's own command). Usual places of tool stores
  // are shown even if the protected list says "home".
  const rel = text.slice(env.home.length + 1).normalize('NFC').toLowerCase()
  const open = ['library/pnpm', 'library/caches', '.cache', '.local/share/pnpm'].some((root) => rel.startsWith(`${root}/`)) || rel === '.pnpm-store' || rel.startsWith('.pnpm-store/')
  if (why !== 'space.refuse.home' || !open) return null
  // Hide if a link points somewhere else on the protected list.
  // If it is a link (resolving gives other text) we cannot tell where it points, so hide it. The protected list reports only
  // the first matching reason, so "home" could mask another one.
  const real = env.ctx.realpath(text)
  return real === null || real.normalize('NFC').toLowerCase() === text.normalize('NFC').toLowerCase() ? text : null
}

/**
 * Rows to show on this Mac. Without the tool (optional tools aside) there is no row, and without the folder there is no row
 * rather than 0. A tool answer outside home, on the protected list or spanning lines hides the row.
 */
export async function cacheLines(env: CacheEnv): Promise<CacheLine[]> {
  const lines: CacheLine[] = []
  for (const spec of CACHES) {
    // keep what is shown in step with how it is cleared: anything without a way to clear is always "size only"
    const mode: CacheMode = clearableCache(spec.id) ? spec.mode : MODES.sizeOnly
    const tool = spec.tool ? env.findBin(binCandidates(spec.tool, env.home)) : null
    if (spec.tool && !tool && !spec.optionalTool) continue
    let paths: string[]
    if (spec.asks) {
      let answer = ''
      try {
        answer = await env.run(tool as string, spec.asks, 5000)
      } catch {
        continue
      }
      const path = askedPath(answer, env)
      if (!path) continue
      paths = [path]
    } else paths = spec.paths.map((p) => `${env.home}/${p}`)
    const present: string[] = []
    for (const path of paths) if (await env.exists(path)) present.push(path)
    if (present.length === 0) continue
    const binFallback = spec.optionalTool === true && !tool
    // rows going to the Trash show the Trash note
    lines.push({
      id: spec.id, label: spec.label, how: binFallback ? 'space.how.bin' : spec.how, warn: binFallback ? 'space.warn.bin' : spec.warn,
      mode: binFallback ? MODES.toBin : mode, paths: present, blockers: spec.blockers
    })
  }
  return lines
}

/** language keys of block reasons (keys must be written literally so the "keys in use" check sees them) */
const BLOCKED: Readonly<Record<Blocker, string>> = {
  xcodebuild: 'space.blocked.xcodebuild',
  gradle: 'space.blocked.gradle',
  npm: 'space.blocked.npm',
  pnpm: 'space.blocked.pnpm',
  pip: 'space.blocked.pip',
  swift: 'space.blocked.swift',
  test: 'space.blocked.test',
  simBooted: 'space.blocked.simBooted',
  xcodeApp: 'space.blocked.xcodeApp'
}

const baseOf = (word: string | undefined): string => (word ?? '').slice((word ?? '').lastIndexOf('/') + 1)
/**
 * is this process that tool: by executable name, or an interpreter such as node or python running the tool's script
 * (first argument)
 */
const INTERPRETER = /^(?:node|python[\d.]*|Python|bun|deno)$/
function toolWords(p: Proc): string[] {
  const all = p.command.split(' ')
  // for an interpreter, check every word so an option value (--max-old-space-size 4096) in between does not hide it
  return INTERPRETER.test(baseOf(all[0])) ? all.slice(1).filter((w) => !w.startsWith('-')).map(baseOf) : [baseOf(all[0])]
}
const isTool = (p: Proc, names: readonly string[], scripts: RegExp): boolean => names.includes(p.name) || toolWords(p).some((w) => names.includes(w)) || scripts.test(p.command)
/** scan every word after the tool name for a known command, so an option value (--prefix /x) is not taken as the command */
const wordsAfter = (p: Proc, tool: RegExp): string[] => {
  const all = p.command.split(' ').filter((w) => w !== '')
  const at = all.findIndex((w) => tool.test(baseOf(w)))
  return at >= 0 ? all.slice(at + 1).filter((w) => !w.startsWith('-')) : []
}
/**
 * npm: block for commands that use the cache or unknown ones, but not long-running exec or run (so the cache can be cleared
 * even with an MCP server always up)
 */
const NPM_WRITES = /^(?:install|i|in|ins|add|ci|clean-install|update|up|upgrade|dedupe|ddp|rebuild|cache|pack|publish|uninstall|remove|rm|un|prune|link|ln|audit|it|cit|install-test|install-ci-test)$/
const NPM_QUIET = /^(?:exec|x|run|run-script|rum|urn|start|stop|restart|test|t|tst|view|v|info|show|ls|list|ll|la|config|get|set|whoami|help|version|root|bin|prefix|docs|repo|bugs|search|doctor|explain|why|fund|ping|pkg|completion)$/
function npmWrites(p: Proc): boolean {
  // an option value (a workspace named test or pkg) can look like a command, so any command that writes blocks first
  const found = wordsAfter(p, /^(?:npm|npm-cli\.js)$/)
  if (found.some((word) => NPM_WRITES.test(word))) return true
  return !found.some((word) => NPM_QUIET.test(word))
}
/** pnpm: block only for known writing commands (long-running dev, dlx, exec are not blocked) */
const PNPM_WRITES = /^(?:install|i|add|update|up|upgrade|remove|rm|uninstall|un|prune|store|fetch|rebuild|import|link|ln|unlink|dedupe|patch|patch-commit|deploy|publish|pack|install-test|it|create|self-update|approve-builds|rb)$/
const pnpmWrites = (p: Proc): boolean => wordsAfter(p, /^(?:pnpm|pnpm\.c?js|pnpm\.mjs|pnpx)$/).some((w) => PNPM_WRITES.test(w))
const base = (command: string): string => baseOf(command.split(' ')[0])

/**
 * Is something blocking a clean-up running now. Returns the language key of the reason or null. Called at preview time and
 * again right before "Go ahead".
 */
export function blockedBy(line: Pick<CacheLine, 'blockers'>, procs: readonly Proc[], booted: number): string | null {
  for (const blocker of line.blockers) {
    const hit = (() => {
      switch (blocker) {
        case 'xcodebuild':
          return procs.some((p) => p.name === 'xcodebuild')
        case 'gradle':
          return procs.some((p) => p.name === 'java' && GRADLE_RUN.test(p.command))
        case 'npm':
          return procs.some((p) => isTool(p, ['npm'], /(?:^| )\S*\/npm-cli\.js(?: |$)/) && npmWrites(p))
        case 'pnpm':
          return procs.some((p) => isTool(p, ['pnpm', 'pnpx'], /(?:^| )\S*\/pnpm\.c?js(?: |$)/) && pnpmWrites(p))
        case 'pip':
          return procs.some((p) => isTool(p, ['pip', 'pip3'], /(?:^| )-m pip(?: |$)/))
        case 'swift':
          return procs.some((p) => /^swift(?:-|$)/.test(p.name) || /^swift(?:-[a-z]+)?$/.test(base(p.command)))
        case 'test':
          return procs.some((p) => /^(chrome-headless-|Google Chrome fo|headless_shell)/.test(p.name) && !p.command.includes('--type='))
        case 'simBooted':
          return booted > 0
        case 'xcodeApp':
          return procs.some((p) => p.name === 'Xcode')
      }
    })()
    if (hit) return BLOCKED[blocker]
  }
  return null
}

