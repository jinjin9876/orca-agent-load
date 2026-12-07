// Building Storage tab rows: pure functions that combine facts, verdicts and measured sizes into the SpaceRow the panel
// draws. They read and remove nothing.
import { MODES } from '../remove'
import type { CacheLine } from './caches'
import type { SpaceFacts } from './facts'
import { claudeTmpName, judgeBranch, judgeTmp, judgeWorktree, type Verdict } from './judge'
import type { SpaceRow } from './protocol'

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const dirName = (path: string): string => path.slice(0, path.lastIndexOf('/'))
const same = (a: string, b: string): boolean => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase()

/**
 * Turns the long name of a Claude temp folder (-Users-me-orca-workspaces-demo-app-sparkle) into a name people know
 * (demo-app / sparkle).
 * If it equals the name of a path Orca knows, it is that project or work folder; for a removed work folder the front is
 * stripped using known project names. If that fails the original name is kept.
 */
export function friendlyTmp(name: string, facts: Pick<SpaceFacts, 'worktrees' | 'repoPaths' | 'botHomes'> & { repoNames?: ReadonlyMap<string, string> }, home: string): string {
  for (const w of facts.worktrees) {
    if (!same(claudeTmpName(w.path), name)) continue
    // a main folder shows the project name only; a work folder shows project / folder name
    return w.isMain ? w.repoName || baseName(w.path) : w.repoName ? `${w.repoName} / ${baseName(w.path)}` : baseName(w.path)
  }
  for (const r of facts.repoPaths) if (same(claudeTmpName(r), name)) return facts.repoNames?.get(r) ?? baseName(r)
  for (const b of facts.botHomes) if (same(claudeTmpName(b), name)) return baseName(b)
  const homeSlug = claudeTmpName(home)
  if (!same(name.slice(0, homeSlug.length), homeSlug) || name[homeSlug.length] !== '-') return name
  const rest = name.slice(homeSlug.length + 1)
  // in a folder starting with a dot (.orca) the dot becomes -, giving two hyphens
  if (rest.toLowerCase().startsWith('-orca-bots-')) return rest.slice('-orca-bots-'.length) || name
  const workspaces = 'orca-workspaces-'
  if (rest.toLowerCase().startsWith(workspaces)) {
    const after = rest.slice(workspaces.length)
    // Known project folder names: the parents of work folders (~/orca/workspaces/<project>/<work>) and repository names.
    // Longest first.
    const projects = [...new Set([...facts.worktrees.map((w) => baseName(dirName(w.path))), ...facts.worktrees.map((w) => w.repoName), ...facts.repoPaths.map(baseName), ...(facts.repoNames?.values() ?? [])])]
      // Names without letters or digits (each non-Latin character becomes -, so they cannot be told apart) and meaningless parent
      // folder names are not candidates
      .filter((p) => /[A-Za-z0-9]/.test(p) && !['work', 'workspaces', 'orca'].includes(p.toLowerCase()))
      .sort((a, b) => b.length - a.length)
    for (const project of projects) {
      const slug = claudeTmpName(project)
      if (same(after, slug)) return project
      if (same(after.slice(0, slug.length + 1), `${slug}-`) && after.length > slug.length + 1) return `${project} / ${after.slice(slug.length + 1)}`
    }
    return after || name
  }
  return rest || name
}

export interface BuildInput {
  facts: SpaceFacts
  lines: readonly CacheLine[]
  /** row id → size (null if not measured); a missing id counts as not measured */
  sizes: ReadonlyMap<string, number | null>
  /** is the cache row blocked right now (language key) */
  blockedBy: (line: CacheLine) => string | null
  now: number
  home: string
}

const rowOf = (over: Pick<SpaceRow, 'id' | 'group' | 'name'> & Partial<SpaceRow>): SpaceRow => ({
  sub: null, full: null, repo: null, repoName: null, bytes: null, verdict: 'keep', reasons: [], detail: null, mode: null, blocked: null, ...over
})
const verdictOf = (v: Verdict): Pick<SpaceRow, 'verdict' | 'reasons' | 'detail'> => ({ verdict: v.verdict, reasons: v.reasons, detail: v.detail ?? null })

/** Rows follow the verdicts. Main folders and always-kept branches (dev, main, master, remote default) are not listed. */
export function buildRows(input: BuildInput): SpaceRow[] {
  const { facts, lines, sizes, now, home } = input
  const rows: SpaceRow[] = []
  const repoNames = new Map(facts.worktrees.map((w) => [w.repoId, w.repoName]))
  for (const w of facts.worktrees) {
    if (w.isMain) continue
    rows.push(rowOf({
      id: `wt:${w.id}`, group: 'worktree', name: w.repoName ? `${w.repoName} / ${baseName(w.path)}` : baseName(w.path), sub: w.branch,
      repo: w.repoId, repoName: w.repoName || null, bytes: sizes.get(`wt:${w.id}`) ?? null, ...verdictOf(judgeWorktree(w))
    }))
  }
  for (const b of facts.branches) {
    if (b.isBase) continue
    rows.push(rowOf({
      id: `br:${b.repoId}:${b.name}`, group: 'branch', name: b.name, repo: b.repoId, repoName: b.repoName || repoNames.get(b.repoId) || null, ...verdictOf(judgeBranch(b, now))
    }))
  }
  for (const t of facts.tmps) {
    const friendly = friendlyTmp(t.name, { ...facts, repoNames: new Map() }, home)
    rows.push(rowOf({
      id: `tmp:${t.name}`, group: 'tmp', name: friendly, full: friendly === t.name ? null : t.name, bytes: sizes.get(`tmp:${t.name}`) ?? null, ...verdictOf(judgeTmp(t, now))
    }))
  }
  for (const line of lines) {
    const info = line.mode === MODES.sizeOnly
    rows.push(rowOf({
      id: `cache:${line.id}`, group: info ? 'info' : 'cache', name: line.label, bytes: sizes.get(`cache:${line.id}`) ?? null,
      verdict: info ? 'sizeOnly' : 'remove', mode: line.mode, blocked: info ? null : input.blockedBy(line)
    }))
  }
  return rows
}
