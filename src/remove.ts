// remove() in this file is the only place this plugin deletes anything on the Mac. Called only when a person presses
// "Go ahead" in the Storage tab.
// Each kind of item has exactly one way: work folders with orca worktree rm (never forced), finished branches with
// git branch -d, caches and simulators with the tool's own command, and things without an official command are moved to the
// Trash one name at a time (there is no code that deletes a folder tree).
// Right before removing, refuse() checks the protected list. space/judge.ts decides whether something can go; here only
// "places that must never go" are blocked.
import { execFile } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { lstat, mkdir, rename } from 'node:fs/promises'
import type { Runner } from './discover'
import { ORCA } from './workers'

/**
 * Worked out by the worker each time (nothing comes from the panel). All paths are absolute.
 * tmpRoot is the parent of the Claude temp folders, there so tests can move it inside a temporary HOME; default /private/tmp.
 */
export type GuardContext = {
  home: string
  uid: number
  /** this plugin's own install folder */
  pluginDir: string
  /** original folders of repositories registered in Orca */
  repoPaths: string[]
  /** bot home folders */
  botHomes: string[]
  /** Claude temp folder names (claudeTmpName) of live work folders and bot chats */
  liveTmpNames: Set<string>
  /** link-resolved path; null if missing or unresolvable */
  realpath: (path: string) => string | null
  /** are two paths on the same volume */
  sameVolume: (a: string, b: string) => boolean
  tmpRoot?: string
}

export type RemoveItem =
  | { kind: 'worktree'; instanceId: string }
  | { kind: 'branch'; repoPath: string; name: string }
  | { kind: 'cache'; id: string }
  | { kind: 'trash'; path: string }

/** reason is a language key (space.*); what an outside tool said goes verbatim into detail. */
export type RemoveResult = { ok: boolean; reason?: string; detail?: string }

/** A temp folder item to move to the Trash. Built here so no other file uses that word (the single-place test). */
export const binItem = (path: string): RemoveItem => ({ kind: 'trash', path })

/** How a cache is cleared. Button text and preview depend on it. */
export type CacheMode = 'clear' | 'sizeOnly' | 'trash'
/** So other files need not use the word (the single-place test), the Trash mode is exported as toBin. */
export const MODES = { clear: 'clear', sizeOnly: 'sizeOnly', toBin: 'trash' } as const satisfies Record<string, CacheMode>

// ───────────────────────── Protected list ─────────────────────────

/**
 * APFS ignores case and Hangul may mix NFC and NFD, so compare after normalising to NFC and lower case.
 * Characters such as the long s or the Kelvin sign are the same file as s and k on APFS, so the lower-cased text is taken to
 * upper case and back once.
 */
const fold = (path: string): string => path.normalize('NFC').toLowerCase().toUpperCase().toLowerCase()
/** /tmp, /var and /etc are links under /private */
function canon(path: string): string {
  const folded = fold(path)
  for (const alias of ['/tmp', '/var', '/etc']) if (folded === alias || folded.startsWith(`${alias}/`)) return `/private${folded}`
  return folded
}
const join = (root: string, rest: string): string => (root === '/' ? `/${rest}` : `${root}/${rest}`)
/** path is root or anywhere below it */
const under = (path: string, root: string): boolean => path === root || path.startsWith(root === '/' ? '/' : `${root}/`)
/** path is root or directly below it */
const childOrSelf = (path: string, root: string): boolean => path === root || (under(path, root) && !path.slice(root === '/' ? 1 : root.length + 1).includes('/'))

/**
 * Odd paths: empty, relative, ~, control characters such as NUL or newline, .. segments, doubled //, trailing /, and a first
 * segment starting with a dot (/.vol, /.nofollow and /.resolve are special macOS prefixes that open the same file under
 * another name, which realpath cannot resolve).
 */
function badShape(path: unknown): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096) return true
  if (!path.startsWith('/') || path.includes('//') || path.startsWith('/.')) return true
  if (/[\u0000-\u001f\u007f]/.test(path)) return true
  if (path.length > 1 && path.endsWith('/')) return true
  return path.split('/').some((part) => part === '..' || part === '.')
}

/** whatever the protected place, also check its link-resolved form */
function variants(path: string, ctx: GuardContext): string[] {
  const real = badShape(path) ? null : ctx.realpath(path)
  return [...new Set([canon(path), ...(real && !badShape(real) ? [canon(real)] : [])])]
}

/** Is one already shape-checked path (canon) on the protected list. A reason key or null. */
function guarded(path: string, ctx: GuardContext): string | null {
  const home = variants(ctx.home, ctx)
  // even if tests move the parent, protection of the real /private/tmp always applies too
  const tmpRoots = [...new Set([canon('/private/tmp'), canon(ctx.tmpRoot ?? '/private/tmp')])]
  // home and the folders above it (including / and /Users)
  if (home.some((h) => under(h, path))) return 'space.refuse.home'
  if (['/', '/users', '/private', '/private/var', '/volumes'].some((root) => childOrSelf(path, root))) return 'space.refuse.system'
  if (['/system', '/library', '/applications', '/usr', '/bin', '/sbin', '/opt', '/private/etc', '/dev', '/users/shared'].some((root) => under(path, root))) return 'space.refuse.system'
  // Claude temp folders: the whole claude-<n> and s/, other users' and live work folders' ones are protected; only single names
  // directly under it are candidates
  for (const tmpRoot of tmpRoots) {
    if (path === tmpRoot) return 'space.refuse.system'
    if (!under(path, tmpRoot)) continue
    const rel = path.slice(tmpRoot.length + 1).split('/')
    const mine = /^claude-(\d+)$/.exec(rel[0])
    if (mine) {
      if (rel.length === 1 || mine[1] !== String(ctx.uid) || rel.length > 2 || rel[1] === 's') return 'space.refuse.claudeTmp'
      if ([...ctx.liveTmpNames].some((name) => fold(name) === rel[1])) return 'space.refuse.liveTmp'
    } else if (rel.length === 1) return 'space.refuse.system'
  }
  for (const h of home) {
    // everything directly under home, and the big folders inside ~/Library themselves
    if (childOrSelf(path, h) || childOrSelf(path, join(h, 'library')) || path === join(h, 'library/caches') || path === join(h, 'library/developer')) return 'space.refuse.home'
    for (const key of ['.ssh', '.gnupg', '.aws', '.config/gh', '.kube', '.docker', 'library/keychains']) if (under(path, join(h, key))) return 'space.refuse.keys'
    // places holding a person's files and settings: Claude and Orca settings, app settings, Android and Maven settings
    for (const own of ['.claude', '.orca/plugins', '.config', '.android', '.m2'])
      if (under(path, join(h, own))) return 'space.refuse.home'
    // in ~/Library only the two clean-up candidates (Xcode build cache, Playwright browsers) are open; everything else is protected
    if (under(path, join(h, 'library')) && !['library/developer/xcode/deriveddata', 'library/caches/ms-playwright'].some((ok) => under(path, join(h, ok)))) return 'space.refuse.home'
    if (path === join(h, 'library/developer/xcode') || path === join(h, 'library/developer/coresimulator')) return 'space.refuse.home'
    if (childOrSelf(path, join(h, 'work'))) return 'space.refuse.repo'
    if (under(path, join(h, '.orca/bots'))) return 'space.refuse.bots'
  }
  // registered repository originals and the folders above them, bot homes and their contents, and this plugin's install folder
  // (and above: it may have been loaded from a work folder for development)
  for (const repo of ctx.repoPaths.flatMap((p) => variants(p, ctx))) if (under(repo, path)) return 'space.refuse.repo'
  for (const bot of ctx.botHomes.flatMap((p) => variants(p, ctx))) if (under(bot, path) || under(path, bot)) return 'space.refuse.bots'
  for (const plugin of variants(ctx.pluginDir, ctx)) if (under(plugin, path) || under(path, plugin)) return 'space.refuse.plugin'
  return null
}

/**
 * Returns why it must not be removed (language key), or null if it is a candidate.
 * A pure function: looks only at the path text and ctx (ctx resolves links and volumes).
 */
export function refuse(target: string, ctx: GuardContext): string | null {
  if (badShape(target) || badShape(ctx.home) || !ctx.home.startsWith('/') || ctx.home === '/') return 'space.refuse.invalid'
  // if the link-resolved result has an odd shape (/.nofollow/…, empty, trailing /) we cannot tell where it points: refuse
  const real = ctx.realpath(target)
  if (real !== null && badShape(real)) return 'space.refuse.invalid'
  for (const path of variants(target, ctx)) {
    const why = guarded(path, ctx)
    if (why) return why
  }
  return null
}

/**
 * Two shapes may be moved to the Trash: a name starting with - directly under the Claude temp folder, and the fixed cache
 * folders
 */
const TRASH_CACHES: Readonly<Record<string, string>> = {
  derivedData: 'Library/Developer/Xcode/DerivedData',
  playwright: 'Library/Caches/ms-playwright'
}
function trashShape(target: string, ctx: GuardContext): boolean {
  const path = canon(target)
  const tmpRoot = canon(ctx.tmpRoot ?? '/private/tmp')
  if (under(path, `${tmpRoot}/claude-${ctx.uid}`)) {
    const rel = path.slice(`${tmpRoot}/claude-${ctx.uid}/`.length).split('/')
    // Only the characters Claude uses in names (letters, digits, -). Names with spaces, Hangul or the long s are refused.
    // (Checked on the text as received, not folded: a long s would fold to s and pass.)
    return rel.length === 1 && /^-[A-Za-z0-9-]{1,200}$/.test(target.slice(target.lastIndexOf('/') + 1))
  }
  return Object.values(TRASH_CACHES).some((rel) => path === canon(join(ctx.home, rel)))
}
/** Protected list + place shape + same volume. Used before moving to the Trash. */
export function refuseTrash(target: string, ctx: GuardContext): string | null {
  const why = refuse(target, ctx)
  if (why) return why
  if (!trashShape(target, ctx)) return 'space.refuse.notAllowed'
  return ctx.sameVolume(target, ctx.home) ? null : 'space.refuse.volume'
}

/** the two ctx functions that resolve links and compare volumes on the real file system */
export function fsGuard(): Pick<GuardContext, 'realpath' | 'sameVolume'> {
  return {
    realpath: (path) => {
      try {
        return realpathSync.native(path)
      } catch {
        return null
      }
    },
    sameVolume: (a, b) => {
      try {
        return statSync(a).dev === statSync(b).dev
      } catch {
        return false
      }
    }
  }
}

// ───────────────────────── Finding tools and commands ─────────────────────────

/** Finds an executable in fixed places; null if none. PATH is not trusted. */
export function binCandidates(name: string, home: string): string[] {
  const out = [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`]
  try {
    const nvm = `${home}/.nvm/versions/node`
    for (const version of readdirSync(nvm).sort().reverse()) out.push(`${nvm}/${version}/bin/${name}`)
  } catch {
    // no nvm: go on
  }
  return out
}
export function findBin(candidates: readonly string[]): string | null {
  for (const path of candidates) {
    try {
      if (statSync(path).mode & 0o111) return path
    } catch {
      // missing: next candidate
    }
  }
  return null
}

/** Caches cleared by their official command. Only the tool name is written here; binCandidates finds the executable. */
const COMMANDS: Readonly<Record<string, { tool: string; args: readonly string[] }>> = {
  simUnavailable: { tool: 'xcrun', args: ['simctl', 'delete', 'unavailable'] },
  simAll: { tool: 'xcrun', args: ['simctl', 'erase', 'all'] },
  npm: { tool: 'npm', args: ['cache', 'clean', '--force'] },
  pnpm: { tool: 'pnpm', args: ['store', 'prune'] },
  pip: { tool: 'pip3', args: ['cache', 'purge'] },
  swiftpm: { tool: 'swift', args: ['package', 'purge-cache'] },
  playwright: { tool: 'playwright', args: ['uninstall', '--all'] }
}
/** does the cache id have a way to be cleared (otherwise "size only") */
export const clearableCache = (id: string): boolean => Object.hasOwn(COMMANDS, id) || Object.hasOwn(TRASH_CACHES, id)
/** name of the tool that clears the cache; null if it only goes to the Trash */
export const cacheTool = (id: string): string | null => COMMANDS[id]?.tool ?? null
/** place under home of a cache that is moved to the Trash; null if none */
export const cacheTrashPath = (id: string, home: string): string | null => (Object.hasOwn(TRASH_CACHES, id) ? join(home, TRASH_CACHES[id]) : null)

/** Returns the exit code and output too. Separate from Runner so an outside tool's reason for refusing can be shown verbatim. */
export type Exec = (file: string, args: readonly string[], options?: { timeout?: number; pathDirs?: readonly string[] }) => Promise<{ code: number; stdout: string; stderr: string }>

const GIT_PICKS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX']
export const realExec: Exec = (file, args, options = {}) =>
  new Promise((resolve) => {
    const env: Record<string, string | undefined> = { ...process.env, LC_ALL: 'en_US.UTF-8' }
    for (const name of GIT_PICKS) delete env[name]
    // tools such as npm start with env node, so put the tool's folder first on PATH
    env.PATH = [...(options.pathDirs ?? []), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':')
    execFile(file, args, { timeout: options.timeout ?? 60_000, maxBuffer: 8 * 1024 * 1024, env }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr })
    })
  })

const GIT = '/usr/bin/git'
const FIND = '/usr/bin/find'
const oneLine = (text: string): string => text.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 300) ?? ''
const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)

// ───────────────────────── Removing ─────────────────────────

/** So two requests do not remove the same item; the second gets "already gone". */
const inFlight = new Set<string>()
const GONE: RemoveResult = { ok: false, reason: 'space.remove.already' }
const failed = (detail?: string): RemoveResult => ({ ok: false, reason: 'space.remove.failed', ...(detail ? { detail } : {}) })

/** Nothing is removed if there are key files inside (*.keystore, *.jks, *.p12, *.pem, adbkey*). Build output folders are skipped. */
async function hasKeyFile(dir: string, run: Runner): Promise<boolean | null> {
  // Only very large dependency and cache folders are skipped. build or dist may hold key files too, so those are searched.
  const skip = ['node_modules', '.git', 'Pods', 'DerivedData', '.gradle', '.build']
  const prune = skip.flatMap((name, i) => (i === 0 ? ['-name', name] : ['-o', '-name', name]))
  // case-insensitive (CERT.P12), and the starting folder itself is not skipped (-mindepth 1: look inside even if it is named build)
  const names = ['*.keystore', '*.jks', '*.p12', '*.pem', '*.p8', '*.pfx', 'adbkey*', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'id_dsa*', '*.key', 'key.properties', '.env*'].flatMap((name, i) => (i === 0 ? ['-iname', name] : ['-o', '-iname', name]))
  try {
    return (await run(FIND, [dir, '-mindepth', '1', '(', ...prune, ')', '-prune', '-o', '(', ...names, ')', '-type', 'f', '!', '-iname', '*.example', '!', '-iname', '*.sample', '!', '-iname', '*.template', '-print', '-quit'], 15_000)).trim() !== ''
  } catch {
    return null
  }
}

async function removeWorktree(instanceId: string, ctx: GuardContext, run: Runner, exec: Exec): Promise<RemoveResult> {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(instanceId)) return { ok: false, reason: 'space.remove.unknown' }
  // find that instance again in the current Orca list: path and selector come from here, not from the panel
  let text: string
  try {
    text = await run(ORCA, ['worktree', 'ps', '--json', '--limit', '1000'], 10_000)
  } catch {
    return failed()
  }
  let list: unknown
  try {
    const data: unknown = JSON.parse(text)
    list = isRecord(data) && data.ok === true && isRecord(data.result) ? data.result.worktrees : null
  } catch {
    list = null
  }
  if (!Array.isArray(list)) return failed()
  const same = list.filter((w): w is Record<string, unknown> => isRecord(w) && w.workspaceKind === 'git' && (w.worktreeInstanceId ?? (isRecord(w.identity) ? w.identity.instanceId : null)) === instanceId)
  if (same.length === 0) return GONE
  if (same.length > 1) return { ok: false, reason: 'space.remove.ambiguous' }
  const [tree] = same
  if (tree.isMainWorktree === true) return { ok: false, reason: 'space.refuse.mainWorktree' }
  const path = tree.path
  if (typeof path !== 'string') return failed()
  const why = refuse(path, ctx)
  if (why) return { ok: false, reason: why }
  const key = await hasKeyFile(path, run)
  if (key !== false) return { ok: false, reason: key === null ? 'space.refuse.keyScan' : 'space.refuse.keyFiles' }
  const identity = isRecord(tree.identity) && typeof tree.identity.key === 'string' ? tree.identity.key : null
  const selector = identity ? `identity:${identity}` : typeof tree.worktreeId === 'string' ? `id:${tree.worktreeId}` : null
  if (!selector) return failed()
  // No --force, --delete-branch or --run-hooks. If Orca refuses, its reason is shown verbatim.
  const done = await exec(ORCA, ['worktree', 'rm', '--worktree', selector, '--json'], { timeout: 120_000 })
  let answer: unknown
  try {
    answer = JSON.parse(done.stdout)
  } catch {
    answer = null
  }
  if (done.code === 0 && isRecord(answer) && answer.ok === true) return { ok: true }
  const message = isRecord(answer) && isRecord(answer.error) && typeof answer.error.message === 'string' ? answer.error.message : done.stderr || done.stdout
  return { ok: false, reason: 'space.remove.orcaRefused', detail: oneLine(message) }
}

const PROTECTED_BRANCHES: readonly string[] = ['dev', 'main', 'master']
async function removeBranch(repoPath: string, name: string, ctx: GuardContext, run: Runner, exec: Exec): Promise<RemoveResult> {
  // Registered repositories only, and only names git accepts as branch names (not starting with - or containing ..).
  // git is given the registered path, not the characters from the request (so a case-insensitive volume cannot point it at
  // another repository).
  const repo = badShape(repoPath) ? undefined : ctx.repoPaths.find((p) => fold(p) === fold(repoPath))
  if (repo === undefined) return { ok: false, reason: 'space.remove.unknown' }
  // Filter the main git rules here first (empty, spaces and control characters, ~ ^ : ? * [ \, trailing / and .lock are left to
  // git check-ref-format)
  if (typeof name !== 'string' || !/^[^\s\u0000-\u001f\u007f~^:?*[\\-][^\s\u0000-\u001f\u007f~^:?*[\\]*$/.test(name) || name.includes('..') || name.length > 250) {
    return { ok: false, reason: 'space.remove.unknown' }
  }
  try {
    await run(GIT, ['check-ref-format', '--branch', name], 5000)
  } catch {
    return { ok: false, reason: 'space.remove.unknown' }
  }
  // Names compare case-insensitively (Main, DEV). Always-kept names, the remote default branch and checked-out branches stay.
  const lower = fold(name)
  if (PROTECTED_BRANCHES.includes(lower)) return { ok: false, reason: 'space.refuse.protectedBranch' }
  try {
    const head = (await run(GIT, ['-C', repo, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], 5000).catch(() => '')).trim()
    if (fold(head) === `origin/${lower}`) return { ok: false, reason: 'space.refuse.protectedBranch' }
    const trees = await run(GIT, ['-C', repo, 'worktree', 'list', '--porcelain'], 5000)
    if (trees.split('\n').some((line) => line.startsWith('branch refs/heads/') && fold(line.slice('branch refs/heads/'.length)) === lower)) return { ok: false, reason: 'space.refuse.checkedOut' }
    // only delete a branch that exists with exactly these characters (a name differing in case must not open another branch's ref)
    const refs = (await run(GIT, ['-C', repo, 'for-each-ref', '--format=%(refname)', 'refs/heads'], 5000)).split('\n')
    if (!refs.includes(`refs/heads/${name}`)) return refs.some((r) => fold(r) === fold(`refs/heads/${name}`)) ? { ok: false, reason: 'space.remove.unknown' } : GONE
  } catch {
    return failed()
  }
  // -D is never used: git refuses an unmerged branch and it stays.
  const done = await exec(GIT, ['-C', repo, 'branch', '-d', name], { timeout: 15_000 })
  return done.code === 0 ? { ok: true } : { ok: false, reason: 'space.remove.gitRefused', detail: oneLine(done.stderr || done.stdout) }
}

let trashSeq = 0
async function moveToTrash(path: string, ctx: GuardContext, run: Runner, onlyTmp: boolean): Promise<RemoveResult> {
  // order: protected list → place shape → exists → same volume (the volume of a missing thing is unknown, so "already gone"
  // comes first) → key files
  const why = refuse(path, ctx)
  if (why) return { ok: false, reason: why }
  if (!trashShape(path, ctx) || (onlyTmp && Object.values(TRASH_CACHES).some((rel) => canon(path) === canon(join(ctx.home, rel))))) {
    return { ok: false, reason: 'space.refuse.notAllowed' }
  }
  try {
    await lstat(path)
  } catch (error) {
    return (error as { code?: string }).code === 'ENOENT' ? GONE : failed((error as { code?: string }).code)
  }
  if (!ctx.sameVolume(path, ctx.home)) return { ok: false, reason: 'space.refuse.volume' }
  const key = await hasKeyFile(path, run)
  if (key !== false) return { ok: false, reason: key === null ? 'space.refuse.keyScan' : 'space.refuse.keyFiles' }
  const bin = `${ctx.home}/.Trash`
  const base = (path.slice(path.lastIndexOf('/') + 1).replace(/^-+/, '') || 'item').slice(0, 100)
  const dest = `${bin}/${base} ${Date.now().toString(36)}-${++trashSeq}`
  try {
    await mkdir(bin, { recursive: true })
    // rename overwrites an existing name, so check first that the name is free
    const clash = await lstat(dest).then(() => true, () => false)
    if (clash) return failed('EEXIST')
    await rename(path, dest)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ENOENT') return GONE
    if (code === 'EXDEV') return { ok: false, reason: 'space.refuse.volume' }
    if (code === 'EPERM' || code === 'EACCES') return { ok: false, reason: 'space.remove.noTrashAccess' }
    return failed(code)
  }
  return { ok: true }
}

async function removeCache(id: string, ctx: GuardContext, run: Runner, exec: Exec, find: (candidates: readonly string[]) => string | null): Promise<RemoveResult> {
  if (!clearableCache(id)) return { ok: false, reason: 'space.remove.unknown' }
  const command = COMMANDS[id]
  const bin = command ? find(binCandidates(command.tool, ctx.home)) : null
  // Playwright uses the official command only if an installed executable exists (npx could download from the internet, so it is
  // not used). Otherwise the Trash.
  if (command && bin) {
    const done = await exec(bin, command.args, { timeout: 300_000, pathDirs: [bin.slice(0, bin.lastIndexOf('/'))] })
    return done.code === 0 ? { ok: true } : { ok: false, reason: 'space.remove.toolRefused', detail: oneLine(done.stderr || done.stdout) }
  }
  const trash = cacheTrashPath(id, ctx.home)
  if (trash) return moveToTrash(trash, ctx, run, false)
  return { ok: false, reason: 'space.remove.noTool' }
}

/**
 * The only function with which the plugin deletes on the Mac. One fixed way per kind of item.
 * If two requests remove the same item only one does and the second gets "already gone". Removal happens only on a press.
 */
export async function remove(
  item: RemoveItem, ctx: GuardContext, run: Runner, deps: { exec?: Exec; findBin?: (candidates: readonly string[]) => string | null } = {}
): Promise<RemoveResult> {
  const exec = deps.exec ?? realExec
  const find = deps.findBin ?? findBin
  const id =
    item.kind === 'worktree' ? item.instanceId : item.kind === 'branch' ? `${item.repoPath}\0${item.name}` : item.kind === 'cache' ? item.id : item.path
  if (typeof id !== 'string') return { ok: false, reason: 'space.remove.unknown' }
  const key = `${item.kind}:${fold(id)}`
  if (inFlight.has(key)) return GONE
  inFlight.add(key)
  try {
    switch (item.kind) {
      case 'worktree':
        return await removeWorktree(item.instanceId, ctx, run, exec)
      case 'branch':
        return await removeBranch(item.repoPath, item.name, ctx, run, exec)
      case 'cache':
        return await removeCache(item.id, ctx, run, exec, find)
      case 'trash':
        // individual paths are accepted only as single names directly under the Claude temp folder (cache folders use kind 'cache')
        return await moveToTrash(item.path, ctx, run, true)
      default:
        return { ok: false, reason: 'space.remove.unknown' }
    }
  } finally {
    inFlight.delete(key)
  }
}
