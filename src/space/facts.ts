// Fact collection of the Storage tab. Commands run read-only with fixed arguments (judging and removing are separate). Nothing is
// written here; writing lives only in remove.ts.
// Only two things go outside, and only within a person pressing "Scan", "Remove selected" or "Go ahead": asking gh for the
// repository's PR list, and fetch --prune against its remote (the preview does not fetch).
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { normalizeRemote, type DiscoverError, type Discovery, type DiscoveredRepo, type Runner } from '../discover'
import { ReadFailure, type Cause, type Why } from '../read'
import { findBin } from '../remove'
import { ORCA } from '../workers'
import { claudeTmpName, type BranchFacts, type PrState, type TmpFacts, type WorktreeFacts } from './judge'

const GIT = '/usr/bin/git'
const LSOF = '/usr/sbin/lsof'
/** gh is looked for only in fixed places (PATH is not trusted) */
export const GH_CANDIDATES: readonly string[] = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh']
const GIT_MS = 5000
const FETCH_MS = 60_000
/** gh took 11.9 seconds on a large repository (1800 PRs) */
const GH_MS = 30_000
const LSOF_MS = 20_000
/** How many gh pr list returns at once; this many means it may be truncated. 500 was always truncated on a repository with 1800 PRs. */
const PR_LIMIT = 2000
const HASH_MAX = 10 * 1024 * 1024
/** names treated as build output; ignored files among these are passed over */
const BUILD_NAMES: readonly string[] = [
  'node_modules', 'build', 'dist', 'out', '.gradle', '.dart_tool', '.next', '.turbo', '.cache', 'coverage', 'DerivedData', 'Pods', '.build', 'target',
  '__pycache__', '.venv', 'venv', 'test-results', 'playwright-report', '.DS_Store'
]
/** how many repository remote reads start at once */
const REPO_PARALLEL = 4
const IGNORED_MAX = 400
const FILES_MAX = 2000
const WALK_MAX = 20_000

export type PrMap = Map<string, PrState>

const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const isTimeout = (error: unknown): boolean => error instanceof ReadFailure && error.key === 'err.read.timeout'
const exitCodeOf = (error: unknown): number | null => (error instanceof ReadFailure && error.key === 'err.read.exitCode' ? Number(error.vars?.code) : null)
const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')
const fold = (text: string): string => text.normalize('NFC').toLowerCase().toUpperCase().toLowerCase()
const inside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)
/** branch names come from git and follow its rules, but shapes not handled (leading -, .., control characters) are filtered */
const handled = (name: string): boolean => /^[^-\s\u0000-\u001f\u007f~^:?*[\\][^\s\u0000-\u001f\u007f~^:?*[\\]*$/.test(name) && !name.includes('..')

// ───────────────────────── PR state ─────────────────────────

const PR_STATES: readonly string[] = ['OPEN', 'MERGED', 'CLOSED']
const PR_RANK: Readonly<Record<PrState, number>> = { OPEN: 3, MERGED: 2, CLOSED: 1 }

const CAUSE_KEYS: Readonly<Record<Cause, string>> = { noRepo: 'space.why.noRepo', auth: 'space.why.auth', network: 'space.why.network' }
/**
 * Key and values of why something could not be read; the panel writes the text in its language. stderr text arrives only as a
 * category (kind) and never goes out as is.
 */
export function whyOf(error: unknown): Why {
  if (error instanceof ReadFailure) {
    if (error.key === 'err.read.timeout') return { key: 'space.why.timeout', vars: { n: Number(error.vars?.n) } }
    if (error.kind) return { key: CAUSE_KEYS[error.kind] }
    // only when the exit code is a number (a missing executable gives text such as ENOENT)
    if (error.key === 'err.read.exitCode' && typeof error.vars?.code === 'number') return { key: 'space.why.exit', vars: { code: error.vars.code } }
  }
  return { key: 'space.why.other' }
}

/**
 * PR state of a repository (owner/name) by branch name. Only PRs from the same repository count. With several on one branch, an
 * open one wins, then a merged one.
 * 'unknown' with a reason (why) if gh is missing, not logged in, fails, exceeds 30 seconds, answers brokenly or returns 2000
 * (possibly truncated).
 */
export async function prRead(run: Runner, repo: string, gh: string | null = findBin(GH_CANDIDATES)): Promise<{ prs: PrMap | 'unknown'; why: Why | null }> {
  const unknown = (why: Why) => ({ prs: 'unknown' as const, why })
  if (!gh) return unknown({ key: 'space.why.ghMissing' })
  // Owner is letters, digits, -; name is letters, digits, _ . - ; neither starts with - or . . The host is pinned to github.com so
  // GH_HOST pointing elsewhere is not asked.
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repo)) return unknown({ key: 'space.why.other' })
  let text: string
  try {
    text = await run(gh, ['pr', 'list', '--repo', `github.com/${repo}`, '--state', 'all', '--limit', String(PR_LIMIT), '--json', 'number,state,headRefName,isCrossRepository'], GH_MS)
  } catch (error) {
    return unknown(whyOf(error))
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return unknown({ key: 'space.why.badAnswer' })
  }
  if (!Array.isArray(data)) return unknown({ key: 'space.why.badAnswer' })
  if (data.length >= PR_LIMIT) return unknown({ key: 'space.why.prLimit', vars: { n: PR_LIMIT } })
  const map: PrMap = new Map()
  for (const item of data) {
    if (!isRecord(item) || typeof item.headRefName !== 'string' || !item.headRefName || typeof item.state !== 'string' || !PR_STATES.includes(item.state)) return unknown({ key: 'space.why.badAnswer' })
    // A PR from another repository (a fork) only shares the branch name; it does not signal finished work.
    if (item.isCrossRepository !== false) continue
    const state = item.state as PrState
    const old = map.get(item.headRefName)
    if (!old || PR_RANK[state] > PR_RANK[old]) map.set(item.headRefName, state)
  }
  return { prs: map, why: null }
}
export async function prStates(run: Runner, repo: string, gh: string | null = findBin(GH_CANDIDATES)): Promise<PrMap | 'unknown'> {
  return (await prRead(run, repo, gh)).prs
}

/** owner/name for gh from 'github.com/owner/name' (text after normalizeRemote); null if not GitHub */
export function githubSlug(remote: string | null): string | null {
  const m = /^github\.com\/([^/]+)\/([^/]+)$/.exec(remote ?? '')
  return m ? `${m[1]}/${m[2]}` : null
}

// ───────────────────────── once per repository ─────────────────────────

/** Two fetches of one repository at once run one; cleared when done. null on success, otherwise the thrown error. */
const fetching = new Map<string, Promise<{ error: unknown } | null>>()
function fetchRead(run: Runner, repoPath: string): Promise<{ error: unknown } | null> {
  let pending = fetching.get(repoPath)
  if (!pending) {
    // only that repository's origin (not submodule remotes or other remotes)
    pending = run(GIT, ['-C', repoPath, 'fetch', '--prune', '--no-recurse-submodules', 'origin'], FETCH_MS).then(() => null, (error: unknown) => ({ error })).finally(() => void fetching.delete(repoPath))
    fetching.set(repoPath, pending)
  }
  return pending
}
export async function fetchOnce(run: Runner, repoPath: string): Promise<boolean> {
  return (await fetchRead(run, repoPath)) === null
}

interface RepoState {
  repo: DiscoveredRepo
  hasRemote: boolean
  fetchOk: boolean
  /** base branch: origin/dev, else origin/main, origin/master, else the remote default */
  base: string | null
  remoteNames: Set<string> | null
  defaultName: string | null
  prs: PrMap | 'unknown'
  /** local branches open in work folders; null if the list is unreadable */
  checkedOut: Set<string> | null
}

/**
 * are two remote addresses the same repository (owner/name): ignore address-style differences such as SSH host aliases, ports
 * and www, and compare the last two segments
 */
const tail2 = (remote: string | null): string | null => {
  const parts = (remote ?? '').split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('/') : null
}
/** is the host GitHub or looks like a GitHub alias (an SSH alias without dots, github.com-work); not gitlab.com or an internal server */
const githubLike = (remote: string | null): boolean => {
  const host = (remote ?? '').split('/')[0].replace(/:\d+$/, '')
  return ['github.com', 'www.github.com', 'ssh.github.com'].includes(host) || /^github\.com-[^.]+$/.test(host) || (host !== '' && host !== 'localhost' && !host.includes('.'))
}
const sameRepo = (a: string | null, b: string | null): boolean => tail2(a) !== null && tail2(a) === tail2(b) && githubLike(a)

async function repoState(run: Runner, repo: DiscoveredRepo, gh: string | null, errors: DiscoverError[], doFetch: boolean): Promise<RepoState> {
  const git = (args: string[], timeout = GIT_MS) => run(GIT, ['-C', repo.path, ...args], timeout)
  // A place Orca registered as a plain folder is not a git repository: git is not called and it is not an error (the path still
  // stays on the protected list).
  if (repo.folder) return { repo, hasRemote: false, fetchOk: false, base: null, remoteNames: null, defaultName: null, prs: 'unknown', checkedOut: null }
  const origin = await git(['remote', 'get-url', 'origin']).then((t) => t.trim(), () => '')
  const hasRemote = origin !== ''
  const state: RepoState = { repo, hasRemote, fetchOk: false, base: null, remoteNames: null, defaultName: null, prs: 'unknown', checkedOut: null }
  const failed = (error: unknown) => errors.push({ source: 'space.source.git', failure: error, repo: repo.name, why: whyOf(error) })
  try {
    const open = new Set<string>()
    for (const line of (await git(['worktree', 'list', '--porcelain'])).split('\n')) if (line.startsWith('branch refs/heads/')) open.add(line.slice('branch refs/heads/'.length))
    state.checkedOut = open
  } catch (error) {
    failed(error)
  }
  if (!hasRemote) return state
  // The preview uses the remote refs of the recent scan (doFetch false). Only the check right before removing fetches.
  const fetched = doFetch ? await fetchRead(run, repo.path) : null
  state.fetchOk = fetched === null
  if (fetched) errors.push({ source: 'space.source.fetch', failure: fetched.error, repo: repo.name, why: whyOf(fetched.error) })
  try {
    const names = new Set<string>()
    for (const line of (await git(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])).split('\n')) {
      if (line.startsWith('refs/remotes/origin/') && line !== 'refs/remotes/origin/HEAD') names.add(line.slice('refs/remotes/origin/'.length))
    }
    state.remoteNames = names
    const head = (await git(['symbolic-ref', 'refs/remotes/origin/HEAD']).catch(() => '')).trim()
    state.defaultName = head.startsWith('refs/remotes/origin/') ? head.slice('refs/remotes/origin/'.length) : null
    const pick = ['dev', 'main', 'master'].find((n) => names.has(n)) ?? (state.defaultName && names.has(state.defaultName) ? state.defaultName : null)
    state.base = pick ? `refs/remotes/origin/${pick}` : null
  } catch (error) {
    failed(error)
  }
  // trust PRs only when the repository asked of gh (the address Orca knows) and the fetched origin are the same (so a fork setup
  // does not look at different repositories)
  const slug = githubSlug(repo.remote)
  let why: Why | null = null
  if (!slug) why = { key: 'space.why.notGithub' }
  else if (!sameRepo(normalizeRemote(origin), repo.remote)) why = { key: 'space.why.remoteDiffers' }
  else {
    const read = await prRead(run, slug, gh)
    state.prs = read.prs
    why = read.why
  }
  if (state.prs === 'unknown') errors.push({ source: 'space.source.gh', failure: new ReadFailure('err.read.orcaFailed'), repo: repo.name, why: why ?? { key: 'space.why.other' } })
  return state
}

// ───────────────────────── work folders ─────────────────────────

export interface WorktreeRow extends WorktreeFacts {
  /** the instance id Orca gave */
  id: string
  repoId: string
  repoName: string
  path: string
  branch: string | null
  name: string
}
interface TreeRow { id: string; path: string; repoId: string; branch: string | null; name: string; isMain: boolean; working: boolean; kind: string }

/** Lines of orca worktree ps. Only git work folders have instance ids; oddly shaped lines are dropped. */
export function parseTrees(text: string): { git: TreeRow[]; allPaths: string[] } {
  const data: unknown = JSON.parse(text)
  const list = isRecord(data) && data.ok === true && isRecord(data.result) ? data.result.worktrees : null
  if (!Array.isArray(list)) throw new ReadFailure('err.read.orcaFailed')
  // a truncated list could make a missing work folder's temp folder look dead, so it does not count as read
  if (isRecord(data) && isRecord(data.result) && data.result.truncated === true) throw new ReadFailure('err.read.truncated')
  const git: TreeRow[] = []
  const allPaths: string[] = []
  for (const w of list) {
    if (!isRecord(w) || typeof w.path !== 'string' || !w.path.startsWith('/')) continue
    allPaths.push(w.path)
    const instance = typeof w.worktreeInstanceId === 'string' ? w.worktreeInstanceId : isRecord(w.identity) && typeof w.identity.instanceId === 'string' ? w.identity.instanceId : null
    if (w.workspaceKind !== 'git' || !instance || typeof w.repoId !== 'string') continue
    const branch = typeof w.branch === 'string' && w.branch.startsWith('refs/heads/') ? w.branch.slice('refs/heads/'.length) : null
    const agents = Array.isArray(w.agents) ? w.agents : []
    git.push({
      id: instance, path: w.path.replace(/\/+$/, ''), repoId: w.repoId, branch, name: typeof w.displayName === 'string' ? w.displayName : '',
      isMain: w.isMainWorktree === true, working: agents.some((a) => isRecord(a) && a.state !== 'done'), kind: String(w.workspaceKind)
    })
  }
  return { git, allPaths }
}

const isBuild = (entry: string): boolean => {
  const parts = entry.replace(/\/$/, '').split('/')
  const base = parts[parts.length - 1]
  return parts.some((p) => BUILD_NAMES.includes(p)) || base.endsWith('.pyc') || base.endsWith('.log')
}

/** Read budget (bytes) and time for comparing one work folder's ignored files. Beyond it the rest count as "different" (keeping). */
interface Budget { bytes: number; until: number }
const COMPARE_BYTES = 256 * 1024 * 1024
const COMPARE_MS = 20_000

/**
 * Are two files the same: regular files, same size, at most 10MB and equal content (hash). Links, unreadable ones and those over
 * budget count as different.
 */
async function sameFile(a: string, b: string, budget: Budget): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([lstat(a), lstat(b)])
    if (!x.isFile() || !y.isFile() || x.isSymbolicLink() || y.isSymbolicLink() || x.size !== y.size || x.size > HASH_MAX) return false
    budget.bytes -= x.size * 2
    if (budget.bytes < 0 || Date.now() > budget.until) return false
    const [dx, dy] = await Promise.all([readFile(a), readFile(b)])
    return sha(dx) === sha(dy)
  } catch {
    return false
  }
}

/** every file in a folder (relative paths); complete is false if too many */
async function filesIn(dir: string, signal: AbortSignal): Promise<{ files: string[]; complete: boolean }> {
  const files: string[] = []
  const todo = ['']
  while (todo.length) {
    const rel = todo.pop()!
    if (signal.aborted) return { files, complete: false }
    let names: string[]
    try {
      names = await readdir(`${dir}/${rel}`)
    } catch {
      return { files, complete: false }
    }
    for (const name of names) {
      const sub = `${rel}${name}`
      const info = await lstat(`${dir}/${sub}`).catch(() => null)
      if (!info) return { files, complete: false }
      if (info.isDirectory() && !info.isSymbolicLink()) todo.push(`${sub}/`)
      else files.push(sub)
      if (files.length > FILES_MAX) return { files, complete: false }
    }
  }
  return { files, complete: true }
}

/**
 * Ignored files that are not build output and differ from the same place in the original (main folder); only the first three are
 * looked for. null if unreadable. Too many or too large counts as "different" (keeping).
 */
export async function uniqueIgnored(run: Runner, path: string, main: string, signal: AbortSignal, timedOut: { value: boolean }): Promise<string[] | null> {
  let text: string
  try {
    text = await run(GIT, ['-C', path, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], GIT_MS)
  } catch (error) {
    if (isTimeout(error)) timedOut.value = true
    return null
  }
  const entries = text.split('\0').filter(Boolean)
  const found: string[] = []
  const budget: Budget = { bytes: COMPARE_BYTES, until: Date.now() + COMPARE_MS }
  for (const [i, entry] of entries.entries()) {
    if (found.length >= 3 || signal.aborted) break
    if (i >= IGNORED_MAX) {
      found.push(entry)
      break
    }
    if (isBuild(entry)) continue
    if (entry.endsWith('/')) {
      const { files, complete } = await filesIn(`${path}/${entry}`, signal)
      if (!complete) {
        found.push(entry)
        continue
      }
      for (const file of files) {
        if (found.length >= 3) break
        if (!isBuild(`${entry}${file}`) && !(await sameFile(`${path}/${entry}${file}`, `${main}/${entry}${file}`, budget))) found.push(`${entry}${file}`)
      }
    } else if (!(await sameFile(`${path}/${entry}`, `${main}/${entry}`, budget))) found.push(entry)
  }
  // if stopped midway not everything was seen: do not claim it is empty
  return signal.aborted ? null : found
}

async function isAncestor(run: Runner, cwd: string, ref: string, base: string, timedOut: { value: boolean }): Promise<boolean | null> {
  try {
    await run(GIT, ['-C', cwd, 'merge-base', '--is-ancestor', ref, base], GIT_MS)
    return true
  } catch (error) {
    if (isTimeout(error)) timedOut.value = true
    return exitCodeOf(error) === 1 ? false : null
  }
}

async function worktreeRow(run: Runner, tree: TreeRow, state: RepoState | null, main: string | null, open: string[] | null, signal: AbortSignal): Promise<WorktreeRow> {
  const exists = await stat(tree.path).then((s) => s.isDirectory(), () => false)
  const noRemote = state ? !state.hasRemote : false
  const fetchFailed = state ? state.hasRemote && !state.fetchOk : false
  // lsof gives link-resolved paths, and APFS ignores case and Hangul NFC/NFD, so fold both before comparing
  const mine = exists ? await realpath(tree.path).catch(() => tree.path) : tree.path
  const roots = [...new Set([fold(tree.path), fold(mine)])]
  const liveCwd = open === null ? null : open.some((p) => roots.some((root) => inside(fold(p), root)))
  const quiet: WorktreeFacts = {
    exists, isMain: tree.isMain, pr: 'unknown', ownCommits: null, porcelain: null, unpushed: null, submodules: null, agentWorking: tree.working, liveCwd,
    uniqueIgnored: null, timedOut: false, noRemote, fetchFailed
  }
  const info = { id: tree.id, repoId: tree.repoId, repoName: state?.repo.name ?? '', path: tree.path, name: tree.name }
  // main folders and missing folders are not asked with git (they are kept anyway)
  if (!exists || tree.isMain) return { ...info, branch: tree.branch, ...quiet }
  const timedOut = { value: false }
  // Even read-only git status may take a lock to rewrite the index, so do not take locks (so a bot's git is not blocked).
  const git = async (args: string[]): Promise<string | null> => {
    if (signal.aborted) return null
    try {
      return await run(GIT, ['-C', tree.path, '--no-optional-locks', ...args], GIT_MS)
    } catch (error) {
      if (isTimeout(error)) timedOut.value = true
      return null
    }
  }
  // the branch is read from the folder itself, not from Orca (a detached HEAD is null)
  const head = (await git(['symbolic-ref', '-q', 'HEAD']))?.trim() ?? ''
  const branch = head.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : null
  let pr: WorktreeFacts['pr'] = 'unknown'
  if (noRemote) pr = 'none'
  else if (state && state.prs !== 'unknown') pr = branch ? (state.prs.get(branch) ?? 'none') : 'none'
  // Fixed arguments so new files and submodule changes are seen whatever the user's settings (status.showUntrackedFiles=no and so
  // on). Pushed counts only origin.
  const [porcelain, ahead, submodules] = await Promise.all([
    git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']),
    git(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']),
    git(['submodule', 'status'])
  ])
  const unpushed = ahead === null || !/^\d+$/.test(ahead.trim()) ? null : Number(ahead.trim())
  const ownCommits = pr === 'none' && state?.base ? await ownOf(run, tree.path, state.base, timedOut) : null
  const ignored = main ? await uniqueIgnored(run, tree.path, main, signal, timedOut) : null
  // if stopped while reading, do not trust what was read
  if (signal.aborted) return { ...info, branch, ...quiet, timedOut: true }
  return {
    ...info, branch, ...quiet, pr, ownCommits, porcelain, unpushed, submodules: submodules === null ? null : submodules.trim() !== '', uniqueIgnored: ignored, timedOut: timedOut.value
  }
}

/** true if HEAD is not an ancestor of the base (has own commits), false if it is, null if unknown */
async function ownOf(run: Runner, cwd: string, base: string, timedOut: { value: boolean }): Promise<boolean | null> {
  const ancestor = await isAncestor(run, cwd, 'HEAD', base, timedOut)
  return ancestor === null ? null : !ancestor
}

// ───────────────────────── finished branches ─────────────────────────

export interface BranchRow extends BranchFacts {
  repoId: string
  repoPath: string
  repoName: string
}

async function branchRows(run: Runner, state: RepoState, errors: DiscoverError[]): Promise<BranchRow[]> {
  const git = (args: string[]) => run(GIT, ['-C', state.repo.path, ...args], GIT_MS)
  let locals: { name: string; at: number | null }[]
  try {
    locals = (await git(['for-each-ref', '--format=%(refname)%09%(committerdate:unix)', 'refs/heads']))
      .split('\n')
      .filter((line) => line.startsWith('refs/heads/'))
      .map((line) => {
        const [ref, unix] = line.split('\t')
        return { name: ref.slice('refs/heads/'.length), at: /^\d+$/.test(unix ?? '') ? Number(unix) * 1000 : null }
      })
      .filter((b) => handled(b.name))
  } catch (error) {
    errors.push({ source: 'space.source.git', failure: error, repo: state.repo.name, why: whyOf(error) })
    return []
  }
  let merged: Set<string> | null = null
  if (state.base) {
    try {
      merged = new Set((await git(['for-each-ref', `--merged=${state.base}`, '--format=%(refname)', 'refs/heads'])).split('\n').filter((l) => l.startsWith('refs/heads/')).map((l) => l.slice('refs/heads/'.length)))
    } catch (error) {
      errors.push({ source: 'space.source.git', failure: error, repo: state.repo.name, why: whyOf(error) })
    }
  }
  return locals.map((b): BranchRow => ({
    repoId: state.repo.id, repoPath: state.repo.path, repoName: state.repo.name, name: b.name,
    isBase: ['dev', 'main', 'master'].includes(b.name) || b.name === state.defaultName,
    validName: true,
    checkedOut: state.checkedOut ? state.checkedOut.has(b.name) : null,
    // after a failed fetch the remote refs are stale, so neither "exists" nor "missing" is claimed
    onRemote: state.fetchOk && state.remoteNames ? state.remoteNames.has(b.name) : null,
    pr: !state.hasRemote ? 'none' : state.prs === 'unknown' ? 'unknown' : (state.prs.get(b.name) ?? 'none'),
    merged: merged ? merged.has(b.name) : null,
    lastCommitAt: b.at
  }))
}

// ───────────────────────── Claude temp folders ─────────────────────────

export interface TmpRow extends TmpFacts {
  path: string
}

/**
 * Newest change time inside a folder (depth up to 8); complete is false if too large or out of time.
 * Opening in Finder creates or rewrites .DS_Store and thereby changes the folder time. That is a trace of a person looking, not
 * of work, so .DS_Store is not counted, nor a folder time changed within 2 seconds of it (other folder time changes count).
 */
const DS_STORE = '.DS_Store'
const DS_SLACK_MS = 2000
async function newest(dir: string, signal: AbortSignal): Promise<{ ms: number; complete: boolean }> {
  let ms = 0
  let seen = 0
  const self = await lstat(dir).catch(() => null)
  if (!self) return { ms, complete: false }
  /** [path, depth, the folder's own time] */
  const todo: [string, number, number][] = [[dir, 0, self.mtimeMs]]
  while (todo.length) {
    const [path, depth, own] = todo.pop()!
    if (signal.aborted) return { ms: Math.max(ms, own), complete: false }
    let names: string[]
    try {
      names = await readdir(path)
    } catch {
      return { ms: Math.max(ms, own), complete: false }
    }
    const store = names.includes(DS_STORE) ? await lstat(`${path}/${DS_STORE}`).catch(() => null) : null
    if (!store || Math.abs(own - store.mtimeMs) > DS_SLACK_MS) ms = Math.max(ms, own)
    for (const name of names) {
      const info = await lstat(`${path}/${name}`).catch(() => null)
      if (!info) continue
      // only regular files named .DS_Store are skipped (a folder of that name is looked into)
      if (name === DS_STORE && !info.isDirectory()) continue
      if (++seen > WALK_MAX) return { ms: Math.max(ms, info.mtimeMs), complete: false }
      if (info.isDirectory() && !info.isSymbolicLink()) {
        if (depth >= 8) return { ms: Math.max(ms, info.mtimeMs), complete: false }
        todo.push([`${path}/${name}`, depth + 1, info.mtimeMs])
      } else ms = Math.max(ms, info.mtimeMs)
    }
  }
  return { ms, complete: true }
}

/** a null live set means not all live paths were found, so even a non-matching name is "unknown" (null) */
async function tmpRows(env: FactsEnv, live: Set<string> | null, open: string[] | null, signal: AbortSignal): Promise<TmpRow[]> {
  const root = `${env.tmpRoot ?? '/private/tmp'}/claude-${env.uid}`
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return []
  }
  const rows: TmpRow[] = []
  for (const name of names.sort()) {
    // odd names (/, newline, .., not starting with -, s) are not listed
    // Claude makes names of letters, digits and - only (the same shape remove.ts accepts)
    if (name === 's' || !/^-[A-Za-z0-9-]{1,200}$/.test(name)) continue
    const path = `${root}/${name}`
    const info = await lstat(path).catch(() => null)
    if (!info || !info.isDirectory() || info.isSymbolicLink()) continue
    const isLive = live?.has(fold(name)) ? true : live === null ? null : false
    const { ms, complete } = await newest(path, signal)
    // if not all was seen but the newest is already within an hour, that is enough; otherwise unknown
    const changedAt = complete || env.now() - ms <= 60 * 60 * 1000 ? ms : null
    rows.push({ name, path, live: isLive, changedAt, inUse: open === null ? null : open.some((p) => inside(fold(p), fold(path))) })
  }
  return rows
}

// ───────────────────────── collecting everything ─────────────────────────

export interface FactsEnv {
  home: string
  uid: number
  now: () => number
  /** parent of the Claude temp folders; tests move it inside a temporary HOME; default /private/tmp */
  tmpRoot?: string
  /** the gh executable; looked up in fixed places if not given; null means absent */
  gh?: string | null
  /** work folders looked at at once */
  parallel?: number
  /** the open file list is complete only if it contains this worker's pid; process.pid if not given, null skips the check (tests) */
  selfPid?: number | null
  /** false skips fetch --prune (preview); done if not given */
  fetch?: boolean
}
export interface SpaceFacts {
  worktrees: WorktreeRow[]
  branches: BranchRow[]
  tmps: TmpRow[]
  /** Claude temp folder names of live paths (work folders, repositories, bot homes, home), lower case and NFC */
  liveTmpNames: Set<string>
  repoPaths: string[]
  botHomes: string[]
  errors: DiscoverError[]
}

/** every open file path of my uid (including working folders); null on failure, then treated as unknown */
async function openPaths(run: Runner, uid: number, selfPid: number | null): Promise<string[] | null> {
  try {
    // -n -P: do not ask the network to turn socket addresses into names
    const text = await run(LSOF, ['-n', '-P', '-u', String(uid), '-Fn'], LSOF_MS)
    // lsof returns what it has with exit code 1 even if it missed some. At least this worker must be listed for it not to be partial.
    if (selfPid !== null && !text.split('\n').includes(`p${selfPid}`)) return null
    return text.split('\n').filter((l) => l.startsWith('n/')).map((l) => l.slice(1))
  } catch {
    return null
  }
}

export async function collectFacts(run: Runner, d: Discovery, signal: AbortSignal, env: FactsEnv): Promise<SpaceFacts> {
  const errors: DiscoverError[] = [...d.errors]
  let trees: ReturnType<typeof parseTrees> = { git: [], allPaths: [] }
  let treesFailed = false
  try {
    trees = parseTrees(await run(ORCA, ['worktree', 'ps', '--json', '--limit', '1000'], GIT_MS))
  } catch (error) {
    treesFailed = true
    errors.push({ source: 'common.source.orcaJobs', failure: error })
  }
  const open = await openPaths(run, env.uid, env.selfPid === undefined ? process.pid : env.selfPid)
  if (open === null) errors.push({ source: 'space.source.open', failure: new ReadFailure('err.read.orcaFailed'), why: { key: 'space.why.other' } })

  const gh = env.gh === undefined ? findBin(GH_CANDIDATES) : env.gh
  const states = new Map<string, Promise<RepoState>>()
  const stateOf = (repoId: string): Promise<RepoState> | null => {
    const repo = d.repos.find((r) => r.id === repoId)
    if (!repo) return null
    if (!states.has(repoId)) states.set(repoId, repoState(run, repo, gh, errors, env.fetch !== false))
    return states.get(repoId)!
  }

  // Each repository has remote reads (fetch, gh); waiting one by one would be slow with many, so four start ahead.
  const ids = d.repos.map((r) => r.id)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(REPO_PARALLEL, ids.length) }, async () => {
      for (let i = next++; i < ids.length && !signal.aborted; i = next++) await stateOf(ids[i])
    })
  )

  // work folders: looked at a few at a time
  const worktrees: WorktreeRow[] = []
  const queue = [...trees.git]
  const lanes = Array.from({ length: Math.max(1, env.parallel ?? 3) }, async () => {
    for (let tree = queue.shift(); tree; tree = queue.shift()) {
      const state = await stateOf(tree.repoId)
      const repo = d.repos.find((r) => r.id === tree.repoId)
      worktrees.push(await worktreeRow(run, tree, state ? await state : null, repo?.path ?? null, open, signal))
    }
  })
  await Promise.all(lanes)
  const order = new Map(trees.git.map((t, i) => [t.id, i]))
  worktrees.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))

  // finished branches: only repositories with a remote
  const branches: BranchRow[] = []
  for (const repo of d.repos) {
    if (signal.aborted) break
    const state = await (stateOf(repo.id) as Promise<RepoState>)
    if (state.hasRemote) branches.push(...(await branchRows(run, state, errors)))
  }

  const botHomes = d.bots.map((b) => `${env.home}/.orca/bots/${b.folder}`)
  const repoPaths = d.repos.map((r) => r.path)
  // live paths: everything Orca knows, home, and places processes have open now (sessions in folders Orca does not know)
  // Hangul in NFC and NFD gives different names, so both are added
  const known = [...trees.allPaths, ...repoPaths, ...botHomes, ...d.worktrees.map((w) => w.path), env.home]
  const liveTmpNames = new Set([...known, ...(open ?? [])].flatMap((p) => [p.normalize('NFC'), p.normalize('NFD')]).map((p) => fold(claudeTmpName(p))))
  // if any Orca list could not be read, not all live paths are known
  // only read errors affecting the path list count (the bot name list only gives names; bot home paths come from disk)
  const pathErrors = d.errors.some((e) => e.source === 'common.source.repoList' || e.source === 'common.source.orcaJobs' || (e.failure instanceof ReadFailure && e.failure.key === 'err.store.folderRead'))
  const complete = !treesFailed && !pathErrors
  const tmps = await tmpRows(env, complete ? liveTmpNames : null, open, signal)
  return { worktrees, branches, tmps, liveTmpNames, repoPaths, botHomes, errors }
}
