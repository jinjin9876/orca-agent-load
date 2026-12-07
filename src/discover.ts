// Reads the bots and projects (repositories) Orca knows to find who owns a process. Read only; this file writes nothing.
// Slow values, so the caller (collect.ts) keeps them for 60 seconds. Commands run with fixed arguments only (the caller does
// the execFile).
import { readdir, readFile, stat } from 'node:fs/promises'
import { ETC, PATHS } from './config'
import { t, type Lang } from './i18n/index'
import { cleanName, repoNameOf } from './names'
import type { OwnerKey, OwnerView } from './protocol'
import { parseWorktrees, ReadFailure, type Why } from './read'
import { ORCA } from './workers'

export type { OwnerKey, OwnerView }

/** Running a command, the same shape as Deps.run in collect.ts. Throws on failure. */
export type Runner = (file: string, args: readonly string[], timeout?: number) => Promise<string>

export interface DiscoveredBot {
  /** Orca's bot id; the folder name if bot.json has none. */
  id: string
  name: string
  /** folder name under ~/.orca/bots */
  folder: string
}
export interface DiscoveredRepo {
  id: string
  name: string
  /** absolute path without a trailing / */
  path: string
  /** colour chosen in Orca (#rgb, #rrggbb); null if none or invalid */
  color: string | null
  /** remote address shortened for comparing (normalizeRemote); null if none */
  remote: string | null
  /** Registered in Orca as a plain folder (kind is folder): not a git repository, so git is not called. Absent otherwise. */
  folder?: boolean
}
export interface DiscoveredTree {
  path: string
  /** empty if unknown (bot folder) */
  repoId: string
  /** path of the work folder that created it; null if unknown */
  parent: string | null
}
/**
 * A value that could not be read: source is the key of its name (common.source.*); whoever records it writes the text in the
 * request's language.
 */
export interface DiscoverError {
  source: string
  /** the error the command threw (text in the request's language if a ReadFailure), or a ReadFailure */
  failure: unknown
  /** for per-repository reads, that repository's display name (not a path) */
  repo?: string
  /** key and values of a reason a person can understand; without it only the name shows */
  why?: Why
}
export interface Discovery {
  bots: DiscoveredBot[]
  repos: DiscoveredRepo[]
  worktrees: DiscoveredTree[]
  errors: DiscoverError[]
}
export const NOTHING: Discovery = { bots: [], repos: [], worktrees: [], errors: [] }

const isText = (x: unknown): x is string => typeof x === 'string'
const filled = (x: unknown): string | null => (isText(x) && x.trim() ? x.trim() : null)
const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)

/** Absolute paths only; trailing / removed, and '/' alone is dropped. */
function cleanPath(x: unknown): string | null {
  if (!isText(x) || !x.startsWith('/') || x.includes('\0')) return null
  const path = x.replace(/\/+$/, '')
  return path || null
}
const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const dirName = (path: string): string => path.slice(0, path.lastIndexOf('/'))

/** The result.<field> list of orca ... --json. ReadFailure if the command fails or the shape differs. */
async function listOf(run: Runner, args: readonly string[], field: string): Promise<unknown[]> {
  const text = await run(ORCA, args)
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new ReadFailure('err.read.orcaFailed')
  }
  const result = isRecord(data) && data.ok === true && isRecord(data.result) ? data.result[field] : undefined
  if (!Array.isArray(result)) throw new ReadFailure('err.read.orcaFailed')
  return result
}

/** Remote address for comparing: drops the address style (https, ssh, scp), .git, letter case and user name. null if unreadable. */
export function normalizeRemote(url: unknown): string | null {
  if (!isText(url)) return null
  let text = url.trim()
  if (!text || /\s/.test(text)) return null
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  if (!scheme) {
    // git@host:owner/repo form
    const scp = text.match(/^(?:[^@/:]+@)?([^/:@]+):(?!\/)(.+)$/)
    if (scp) text = `${scp[1]}/${scp[2]}`
  }
  text = text.replace(/^[^/@]*@/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()
  return text.includes('/') ? text : null
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
/** The grey Orca first gives every repository. Not a user choice, so treated as no colour (other greys were chosen). */
const ORCA_DEFAULT_COLOR = '#737373'

/** Reads bot.json of each bot folder (~/.orca/bots/<folder>). Read only. If broken or without an id, the folder name is the id. */
async function readBotFolders(home: string, named: ReadonlyMap<string, string>): Promise<{ bots: DiscoveredBot[]; failed: boolean }> {
  const dir = `${home}/${PATHS.bots}`
  let folders: string[]
  try {
    const names = (await readdir(dir)).filter((name) => !name.startsWith('_') && !name.startsWith('.'))
    const kinds = await Promise.all(names.map((name) => stat(`${dir}/${name}`).then((s) => s.isDirectory(), () => false)))
    folders = names.filter((_, i) => kinds[i])
  } catch (error) {
    return { bots: [], failed: (error as { code?: string }).code !== 'ENOENT' }
  }
  folders.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const found = await Promise.all(
    folders.map(async (folder): Promise<DiscoveredBot> => {
      let file: Record<string, unknown> = {}
      try {
        const data: unknown = JSON.parse(await readFile(`${dir}/${folder}/bot.json`, 'utf8'))
        if (isRecord(data)) file = data
      } catch {
        // missing or broken: call it by the folder name
      }
      const id = filled(file.id) ?? folder
      return { id, name: named.get(id) ?? filled(file.name) ?? folder, folder }
    })
  )
  const seen = new Set<string>()
  return { bots: found.filter((b) => !seen.has(b.id) && !!seen.add(b.id)), failed: false }
}

interface RawTree {
  worktreeId?: unknown
  path?: unknown
  repoId?: unknown
  parent?: unknown
}
/** worktree ps lines as a list linked by paths: the parent selector (work folder id) is turned into the parent's path. */
export function toTrees(list: readonly RawTree[]): DiscoveredTree[] {
  const byId = new Map<string, string>()
  for (const w of list) {
    const path = cleanPath(w?.path)
    if (path && isText(w.worktreeId)) byId.set(w.worktreeId, path)
  }
  const out: DiscoveredTree[] = []
  for (const w of list) {
    const path = cleanPath(w?.path)
    if (!path) continue
    const selector = isRecord(w.parent) && isText(w.parent.selector) ? w.parent.selector : null
    out.push({ path, repoId: isText(w.repoId) ? w.repoId : '', parent: (selector && byId.get(selector)) ?? null })
  }
  return out
}

function parseTrees(text: string): RawTree[] {
  try {
    return parseWorktrees(text).worktrees as RawTree[]
  } catch (error) {
    throw error instanceof ReadFailure ? error : new ReadFailure('err.read.orcaFailed')
  }
}

/**
 * Reads the bots, repositories and work folders Orca knows. If one fails the others still come out, and failures go to errors.
 * Given trees, worktree ps is not called again (when the caller already read it).
 */
export async function discover(run: Runner, home: string, trees?: readonly RawTree[]): Promise<Discovery> {
  const errors: DiscoverError[] = []
  const failure = (source: string, error: unknown) => errors.push({ source, failure: error })

  const [botList, repoList, treeList] = await Promise.all([
    listOf(run, ['bot', 'list', '--json'], 'bots').catch((e) => (failure('common.source.botList', e), [])),
    listOf(run, ['repo', 'list', '--json'], 'repos').catch((e) => (failure('common.source.repoList', e), [])),
    trees
      ? Promise.resolve(trees)
      : run(ORCA, ['worktree', 'ps', '--json', '--limit', '1000']).then(parseTrees).catch((e) => (failure('common.source.orcaJobs', e), [] as RawTree[]))
  ])

  const named = new Map<string, string>()
  for (const b of botList) if (isRecord(b) && filled(b.id) && filled(b.name)) named.set(filled(b.id)!, filled(b.name)!)
  const folders = await readBotFolders(home, named)
  if (folders.failed) failure('common.source.botList', new ReadFailure('err.store.folderRead'))

  const repos: DiscoveredRepo[] = []
  const ids = new Set<string>()
  for (const r of repoList) {
    if (!isRecord(r)) continue
    const path = cleanPath(r.path)
    const id = filled(r.id)
    if (!path || !id || ids.has(id)) continue
    ids.add(id)
    const identity = isRecord(r.gitRemoteIdentity) ? r.gitRemoteIdentity : {}
    repos.push({
      id, path, name: filled(r.displayName) ?? baseName(path),
      color: isText(r.badgeColor) && HEX.test(r.badgeColor) && r.badgeColor.toLowerCase() !== ORCA_DEFAULT_COLOR ? r.badgeColor : null,
      remote: normalizeRemote(identity.canonicalKey),
      ...(r.kind === 'folder' ? { folder: true } : {})
    })
  }
  return { bots: folders.bots, repos, worktrees: toTrees(treeList), errors }
}

// ── Finding owners ─────────────────────────────────────

export interface Located {
  /** the bot if there is one, else the repository */
  owner: OwnerKey
  /** inside a bot folder, or the bot found by following the work folders that created it */
  bot: OwnerKey | null
  repo: DiscoveredRepo | null
  /** inside a bot folder, that folder's name */
  folder: string | null
  /** path of the matching bot folder, work folder or repository (the longest) */
  path: string
}

interface Index {
  trees: Map<string, DiscoveredTree>
  repos: Map<string, DiscoveredRepo>
  repoById: Map<string, DiscoveredRepo>
  botByFolder: Map<string, DiscoveredBot>
}
const indexes = new WeakMap<Discovery, Index>()
function indexOf(d: Discovery): Index {
  let index = indexes.get(d)
  if (!index) {
    index = {
      trees: new Map(d.worktrees.map((w) => [w.path, w])),
      repos: new Map(d.repos.map((r) => [r.path, r])),
      repoById: new Map(d.repos.map((r) => [r.id, r])),
      botByFolder: new Map(d.bots.map((b) => [b.folder, b]))
    }
    indexes.set(d, index)
  }
  return index
}

const botKey = (b: DiscoveredBot): OwnerKey => `bot:${b.id}`

/** Name of the bot folder under home; null outside bot folders. */
function botFolderOf(path: string, home: string): string | null {
  const root = `${home}/${PATHS.bots}/`
  return path.startsWith(root) ? path.slice(root.length).split('/')[0] || null : null
}

/** the first bot met while following who created the work folder */
function botAbove(tree: DiscoveredTree, d: Discovery, home: string): DiscoveredBot | null {
  const index = indexOf(d)
  const seen = new Set<string>([tree.path])
  for (let at: DiscoveredTree | undefined = tree; at?.parent && seen.size <= 8; at = index.trees.get(at.parent)) {
    const folder = botFolderOf(at.parent, home)
    const bot = folder ? index.botByFolder.get(folder) : undefined
    if (bot) return bot
    if (seen.has(at.parent)) break
    seen.add(at.parent)
  }
  return null
}

/** Owner of a path: under a bot folder that bot; under a work folder or repository, the project (of the longest path). */
export function locate(path: string, d: Discovery, home: string): Located | null {
  const clean = cleanPath(path)
  if (!clean) return null
  const index = indexOf(d)
  const folder = botFolderOf(clean, home)
  if (folder !== null) {
    const bot = index.botByFolder.get(folder)
    return bot ? { owner: botKey(bot), bot: botKey(bot), repo: null, folder, path: `${home}/${PATHS.bots}/${folder}` } : null
  }
  for (let at = clean; at.length > 1; at = dirName(at)) {
    const tree = index.trees.get(at)
    const repo = (tree ? index.repoById.get(tree.repoId) : undefined) ?? index.repos.get(at) ?? null
    if (!tree && !repo) continue
    const bot = tree ? botAbove(tree, d, home) : null
    const owner: OwnerKey | null = bot ? botKey(bot) : repo ? `repo:${repo.id}` : null
    if (!owner) return null
    return { owner, bot: bot ? botKey(bot) : null, repo, folder: null, path: at }
  }
  return null
}

export const ownerOfPath = (path: string, d: Discovery, home: string): OwnerKey | null => locate(path, d, home)?.owner ?? null

// ── Folders Orca does not know: found by git remote ────

export interface RemoteInfo {
  /** top of the git working tree */
  root: string
  /** text after normalizeRemote */
  remote: string
}
export type RemoteCache = Map<string, { at: number; value: RemoteInfo | null }>
const GIT = '/usr/bin/git'
const REMOTE_TTL = 60_000
/** How many new folders are asked at once; the rest are asked at the next snapshot. */
const ASK_MAX = 24
const GIT_TIMEOUT = 2000

/**
 * Asks the git remote of folders (usually process working folders): only folders under home that Orca does not know, and only
 * when a repository with a remote is known. Each folder is kept for 60 seconds. Folders whose remote could not be read are
 * not in the result.
 */
export async function remotesOf(
  run: Runner, d: Discovery, home: string, cwds: Iterable<string>, cache: RemoteCache, now: () => number
): Promise<Map<string, RemoteInfo>> {
  const found = new Map<string, RemoteInfo>()
  if (!d.repos.some((r) => r.remote)) return found
  const library = `${home}/Library/`
  const candidates = [...new Set(cwds)].filter(
    (cwd) => cwd.startsWith(`${home}/`) && !cwd.startsWith(library) && !cwd.slice(home.length + 1).startsWith('.') && locate(cwd, d, home) === null
  )
  const at = now()
  const stale = candidates.filter((cwd) => {
    const hit = cache.get(cwd)
    return !hit || at - hit.at >= REMOTE_TTL || at < hit.at
  })
  const roots = new Map<string, Promise<string | null>>()
  const remoteOf = (root: string) => {
    if (!roots.has(root)) {
      roots.set(root, run(GIT, ['-C', root, 'remote', 'get-url', 'origin'], GIT_TIMEOUT).then((text) => normalizeRemote(text), () => null))
    }
    return roots.get(root)!
  }
  await Promise.all(
    stale.slice(0, ASK_MAX).map(async (cwd) => {
      let value: RemoteInfo | null = null
      try {
        const root = cleanPath((await run(GIT, ['-C', cwd, 'rev-parse', '--show-toplevel'], GIT_TIMEOUT)).trim())
        const remote = root ? await remoteOf(root) : null
        if (root && remote) value = { root, remote }
      } catch {
        // a folder that is not git or cannot be read has no owner
      }
      cache.set(cwd, { at, value })
    })
  )
  // Drop old ones so folders do not pile up.
  if (cache.size > 2000) for (const [cwd, hit] of cache) if (at - hit.at > REMOTE_TTL * 10) cache.delete(cwd)
  for (const cwd of candidates) {
    const value = cache.get(cwd)?.value
    if (value) found.set(cwd, value)
  }
  return found
}

/**
 * The discovered "project name → bot folder name", the same names the check scripts read as the projects table of
 * settings.json. Included only when a single bot created the repository's work folders (with several, unknown).
 */
export function botProjects(d: Discovery, home: string): Record<string, string> {
  const table: Record<string, string> = {}
  const drop = new Set<string>()
  for (const repo of d.repos) {
    const bots = new Set<string>()
    for (const tree of d.worktrees) {
      const found = tree.repoId === repo.id ? locate(tree.path, d, home) : null
      const bot = found?.bot ? d.bots.find((b) => `bot:${b.id}` === found.bot) : undefined
      if (bot) bots.add(bot.folder)
    }
    if (bots.size !== 1) continue
    for (const name of new Set([cleanName(repo.name), cleanName(baseName(repo.path)), cleanName(repoNameOf(repo.path))])) {
      if (table[name] !== undefined && table[name] !== [...bots][0]) drop.add(name)
      table[name] = [...bots][0]
    }
  }
  for (const name of drop) delete table[name]
  return table
}

/** the repository with the same remote address */
export const repoByRemote = (d: Discovery, remote: string): DiscoveredRepo | null => d.repos.find((r) => r.remote === remote) ?? null

// ── Colours ───────────────────────────────────────────

/** 12 bot colours (dark, light). The first 8 are the original bot colours, the last 4 are newer. */
export const PALETTE: readonly { dark: string; light: string }[] = [
  { dark: '#338ced', light: '#257de0' },
  { dark: '#e76624', light: '#f47230' },
  { dark: '#00a888', light: '#00b894' },
  { dark: '#d28e05', light: '#f2a600' },
  { dark: '#e24d8b', light: '#ee7fac' },
  { dark: '#0aac23', light: '#008a17' },
  { dark: '#9887ef', light: '#6a4ce2' },
  { dark: '#eb6263', light: '#ec4647' },
  { dark: '#2bb7d6', light: '#0d8aa6' },
  { dark: '#c764dc', light: '#a233bd' },
  { dark: '#9bbf2e', light: '#5f8400' },
  { dark: '#7d93b8', light: '#4f6892' }
]

/** Panel backgrounds (panel.css). Text colour contrast is tuned to these two. */
const BACKGROUND = { dark: '#191919', light: '#ffffff' } as const
const MIN_CONTRAST = 3

function parseHex(hex: unknown): [number, number, number] | null {
  if (!isText(hex) || !HEX.test(hex)) return null
  const full = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1)
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number]
}
const luminance = ([r, g, b]: readonly number[]): number => {
  const [lr, lg, lb] = [r, g, b].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb
}
const contrast = (a: readonly number[], b: readonly number[]): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
const toHex = (rgb: readonly number[]): string => '#' + rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')
function toHsl([r, g, b]: readonly number[]): [number, number, number] {
  const [x, y, z] = [r / 255, g / 255, b / 255]
  const max = Math.max(x, y, z)
  const min = Math.min(x, y, z)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === x ? (y - z) / d + (y < z ? 6 : 0) : max === y ? (z - x) / d + 2 : (x - y) / d + 4
  return [h / 6, s, l]
}
function fromHsl([h, s, l]: readonly number[]): [number, number, number] {
  if (s === 0) return [l * 255, l * 255, l * 255]
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const channel = (t0: number) => {
    const u = t0 < 0 ? t0 + 1 : t0 > 1 ? t0 - 1 : t0
    return (u < 1 / 6 ? p + (q - p) * 6 * u : u < 1 / 2 ? q : u < 2 / 3 ? p + (q - p) * (2 / 3 - u) * 6 : p) * 255
  }
  return [channel(h + 1 / 3), channel(h), channel(h - 1 / 3)]
}
/** Shifts only lightness until contrast with the background is enough (dir: 1 up, -1 down). Hue and saturation stay. */
function reach(rgb: [number, number, number], bg: readonly number[], dir: 1 | -1): string {
  if (contrast(rgb, bg) >= MIN_CONTRAST) return toHex(rgb)
  const [h, s, l] = toHsl(rgb)
  for (let step = 1; step <= 200; step++) {
    const next = Math.min(1, Math.max(0, l + (dir * step) / 200))
    const moved = fromHsl([h, s, next])
    if (contrast(moved, bg) >= MIN_CONTRAST || next === 0 || next === 1) return toHex(moved)
  }
  return toHex(rgb)
}
/** Two values of the colour chosen in Orca, adjusted in lightness to read on dark and light backgrounds; null if not a colour. */
export function contrastVariants(hex: string): { dark: string; light: string } | null {
  const rgb = parseHex(hex)
  if (!rgb) return null
  return { dark: reach(rgb, parseHex(BACKGROUND.dark)!, 1), light: reach(rgb, parseHex(BACKGROUND.light)!, -1) }
}

const validColor = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < PALETTE.length
/** Always the same number from one id string. */
function hashColor(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0
  return h % PALETTE.length
}

/**
 * Assigns palette numbers per key. Numbers already saved do not change; then the number wanted by the seed in colors.json;
 * the rest get free colours in the order first seen; once all 12 are used, a hash of the key. No two share a number (except
 * by hash). Saved numbers of keys not asked about stay. changed says whether saved must be rewritten.
 */
export function assignColors(
  keys: readonly OwnerKey[], saved: unknown, seed: Readonly<Record<string, number>>
): { colors: Record<string, number>; changed: boolean } {
  const given = isRecord(saved) ? saved : {}
  const colors: Record<string, number> = {}
  const taken = new Set<number>()
  // Saved numbers: if the same number appears again later (a broken value), the later one is assigned anew.
  for (const [key, n] of Object.entries(given)) {
    if (validColor(n) && !taken.has(n)) {
      colors[key] = n
      taken.add(n)
    }
  }
  const wanted = [...new Set(keys)].filter((key) => !(key in colors))
  for (const key of wanted) {
    const n = seed[key]
    if (validColor(n) && !taken.has(n)) {
      colors[key] = n
      taken.add(n)
    }
  }
  for (const key of wanted) {
    if (key in colors) continue
    const free = PALETTE.findIndex((_, n) => !taken.has(n))
    colors[key] = free >= 0 ? free : hashColor(key)
    if (free >= 0) taken.add(free)
  }
  const same = isRecord(saved) && Object.keys(colors).length === Object.keys(saved).length && Object.entries(colors).every(([key, n]) => saved[key] === n)
  return { colors, changed: !same }
}

/** ~/.orca/bots/_shared/mac-load/colors.json: { "<bot folder name>": number }. Read only; missing or invalid entries are ignored. */
export async function readColorSeed(home: string, bots: readonly DiscoveredBot[]): Promise<Record<string, number>> {
  let data: unknown
  try {
    data = JSON.parse(await readFile(`${home}/${PATHS.macLoad}/colors.json`, 'utf8'))
  } catch {
    return {}
  }
  const seed: Record<string, number> = {}
  if (!isRecord(data)) return seed
  for (const bot of bots) if (validColor(data[bot.folder])) seed[`bot:${bot.id}`] = data[bot.folder] as number
  return seed
}

/** keys that need a palette colour: every bot, and repositories without an Orca colour that appear on screen */
export function paletteKeys(d: Discovery, shown: Iterable<string>): OwnerKey[] {
  const show = new Set(shown)
  return [...d.bots.map(botKey), ...d.repos.filter((r) => !(r.color && contrastVariants(r.color)) && show.has(`repo:${r.id}`)).map((r): OwnerKey => `repo:${r.id}`)]
}

/**
 * owners of the snapshot: every bot, repositories on screen (shown) and "other". Bots use the colour of their palette number;
 * repositories use the colour chosen in Orca (lightness adjusted) or a palette colour. Names are written in lang.
 */
export function ownerViews(d: Discovery, shown: Iterable<string>, colors: Readonly<Record<string, number>>, lang: Lang): OwnerView[] {
  const show = new Set(shown)
  const palette = (key: OwnerKey) => PALETTE[validColor(colors[key]) ? colors[key] : hashColor(key)]
  return [
    ...d.bots.map((b): OwnerView => ({ key: botKey(b), name: b.name, kind: 'bot', color: palette(botKey(b)), folder: b.folder })),
    ...d.repos.filter((r) => show.has(`repo:${r.id}`)).map((r): OwnerView => {
      const key: OwnerKey = `repo:${r.id}`
      return { key, name: r.name, kind: 'repo', color: (r.color && contrastVariants(r.color)) || palette(key) }
    }),
    { key: 'etc', name: t(lang, ETC.nameKey), kind: 'etc', color: { dark: ETC.dark, light: ETC.light } }
  ]
}
