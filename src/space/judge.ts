// Verdicts of the Storage tab: pure functions that take facts and answer "can go" or "kept, with reasons". They read and call
// nothing. Anything unknown means kept. space/facts.ts collects the facts.
// Reasons are language keys (space.keep.*); the drawing side writes the text in the request's language.

export type PrState = 'OPEN' | 'MERGED' | 'CLOSED'
export type Verdict = {
  verdict: 'remove' | 'keep'
  reasons: string[]
  /** value for the reason text (the first three ignored files not in the original) */
  detail?: string
}

export interface WorktreeFacts {
  /** listed by Orca but the folder is not on disk */
  exists: boolean
  isMain: boolean
  /** PR of the branch. 'none' = confirmed there is none, 'unknown' = could not confirm */
  pr: PrState | 'none' | 'unknown'
  /** true if HEAD is not an ancestor of the base branch (has commits of its own); null if unknown */
  ownCommits: boolean | null
  /** output of git status --porcelain; null if unreadable */
  porcelain: string | null
  /** count of git rev-list HEAD --not --remotes; null if unreadable */
  unpushed: number | null
  submodules: boolean | null
  agentWorking: boolean
  /** a live process uses the folder as working folder or has a file in it open; null if unknown */
  liveCwd: boolean | null
  /** ignored files that are not build output and differ from the original; null if unreadable */
  uniqueIgnored: string[] | null
  /** a git command did not finish in time */
  timedOut: boolean
  noRemote: boolean
  fetchFailed: boolean
}

export interface BranchFacts {
  name: string
  /** the remote's default branch, or dev, main, master */
  isBase: boolean
  /** the name follows git rules, does not start with - and has no .. */
  validName: boolean
  /** some work folder has it checked out; null if the work folder list is unreadable */
  checkedOut: boolean | null
  /** does the remote have the same name (after fetch --prune); null if unknown */
  onRemote: boolean | null
  pr: PrState | 'none' | 'unknown'
  /** is it an ancestor of the base branch; null if unknown */
  merged: boolean | null
  /** time of the last commit (ms); null if unknown */
  lastCommitAt: number | null
}

export interface TmpFacts {
  /** a name directly under /private/tmp/claude-<uid> */
  name: string
  /** equals the temp folder name of a live path (work folder, repository, bot home); null if those paths were not all read */
  live: boolean | null
  /** newest change inside (ms); null if unknown */
  changedAt: number | null
  /** does a process have it open; null if unknown (failure, timeout) */
  inUse: boolean | null
}

export const HOUR = 60 * 60 * 1000
/** the last commit must be older than this for a branch without a PR to count as finished */
export const BRANCH_AGE = 6 * HOUR
/** a just-started session's work folder may not be listed yet, so only those unchanged for longer than this */
export const TMP_AGE = 1 * HOUR

const done = (reasons: string[], detail?: string): Verdict => {
  const unique = [...new Set(reasons)]
  return { verdict: unique.length === 0 ? 'remove' : 'keep', reasons: unique, ...(detail ? { detail } : {}) }
}

/**
 * Is the only change an untracked .DS_Store made by Finder (quoted paths from git included).
 * Orca will not remove a work folder with an untracked file without force, so it is still kept, with its own reason.
 */
const onlyDsStore = (porcelain: string): boolean =>
  porcelain.split('\n').filter((line) => line.trim() !== '').every((line) => /^\?\? "?(?:[^\n]*\/)?\.DS_Store"?$/.test(line))

/** A work folder (an Orca worktree). remove only if every condition holds. */
export function judgeWorktree(f: WorktreeFacts): Verdict {
  if (!f.exists) return done(['space.keep.orcaOnly'])
  // a main folder is always kept; nothing else needs checking
  if (f.isMain) return done(['space.keep.main'])
  const no: string[] = []
  // something unread may be due to a timeout; then say just "timed out"
  const unknown = () => no.push(f.timedOut ? 'space.keep.timedOut' : 'space.keep.unknown')
  if (f.timedOut) no.push('space.keep.timedOut')
  if (f.noRemote) no.push('space.keep.noRemote')
  if (f.fetchFailed) no.push('space.keep.fetchFailed')
  // 1. PR merged or closed, or finished without a PR (no PR and no commits of its own)
  if (f.pr === 'unknown') no.push('space.keep.prUnknown')
  else if (f.pr === 'OPEN') no.push('space.keep.openPr')
  else if (f.pr === 'none') {
    if (f.ownCommits === null) unknown()
    else if (f.ownCommits) no.push('space.keep.noPrOwn')
  }
  // 2. nothing uncommitted
  if (f.porcelain === null) unknown()
  else if (f.porcelain.trim() !== '') no.push(onlyDsStore(f.porcelain) ? 'space.keep.dsStore' : 'space.keep.dirty')
  // 3. nothing unpushed. Work inside submodules cannot be seen, so a folder with submodules is kept.
  if (f.unpushed === null) unknown()
  else if (f.unpushed > 0) no.push('space.keep.unpushed')
  if (f.submodules === null) unknown()
  else if (f.submodules) no.push('space.keep.submodules')
  // 4. no agent is working and no process uses the folder
  if (f.agentWorking) no.push('space.keep.working')
  if (f.liveCwd === null) unknown()
  else if (f.liveCwd) no.push('space.keep.inUse')
  // ignored files not present in the original (drafts and the like)
  let detail: string | undefined
  if (f.uniqueIgnored === null) unknown()
  else if (f.uniqueIgnored.length > 0) {
    no.push('space.keep.ignored')
    detail = f.uniqueIgnored.slice(0, 3).join(', ')
  }
  return done(no, detail)
}

/** A finished local branch. remove only if every condition holds. */
export function judgeBranch(f: BranchFacts, now: number): Verdict {
  const no: string[] = []
  if (!f.validName) return done(['space.keep.unknown'])
  if (f.isBase) no.push('space.keep.branchProtected')
  if (f.checkedOut === null) no.push('space.keep.unknown')
  else if (f.checkedOut) no.push('space.keep.branchCheckedOut')
  if (f.onRemote === null) no.push('space.keep.unknown')
  else if (f.onRemote) no.push('space.keep.branchOnRemote')
  if (f.pr === 'OPEN') no.push('space.keep.openPr')
  else if (f.pr === 'unknown') no.push('space.keep.prUnknown')
  if (f.merged === null) no.push('space.keep.unknown')
  else if (!f.merged) no.push('space.keep.branchNotMerged')
  // there is a merged PR, or the last commit is older than 6 hours
  if (f.pr !== 'MERGED') {
    if (f.lastCommitAt === null) no.push('space.keep.unknown')
    else if (now - f.lastCommitAt <= BRANCH_AGE) no.push('space.keep.branchTooNew')
  }
  return done(no)
}

/** A Claude temp folder (directly under /private/tmp/claude-<uid>). */
export function judgeTmp(f: TmpFacts, now: number): Verdict {
  const no: string[] = []
  // s is always kept, and temp folders of work folders start with -. An odd name (/, newline, ..) is not handled.
  if (f.name === 's' || !/^-[^/\n\r\0]*$/.test(f.name) || f.name.includes('..')) return done(['space.keep.tmpSession'])
  if (f.live === null) no.push('space.keep.unknown')
  else if (f.live) no.push('space.keep.tmpLive')
  if (f.changedAt === null) no.push('space.keep.unknown')
  else if (now - f.changedAt <= TMP_AGE) no.push('space.keep.tmpYoung')
  if (f.inUse === null) no.push('space.keep.unknown')
  else if (f.inUse) no.push('space.keep.tmpInUse')
  return done(no)
}

/**
 * How Claude names a temp folder from a work folder path: '/', '.', '_', ' ' become '-'.
 * This loses information, so different paths can give the same name (a_b and a.b). Some versions may also turn other
 * characters into '-', so everything but letters, digits and '-' becomes '-'. More paths sharing a name only errs on the side
 * of keeping.
 */
export const claudeTmpName = (path: string): string => path.replace(/[^A-Za-z0-9-]/g, '-')
