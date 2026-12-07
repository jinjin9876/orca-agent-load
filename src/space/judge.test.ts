// Verdict function tests. Only fact text is passed: nothing is read or removed.
import { assert, test } from 'orca/testing'
import { BRANCH_AGE, claudeTmpName, HOUR, judgeBranch, judgeTmp, judgeWorktree, TMP_AGE, type BranchFacts, type TmpFacts, type WorktreeFacts } from './judge'

const NOW = 1_800_000_000_000
const tree = (over: Partial<WorktreeFacts> = {}): WorktreeFacts => ({
  exists: true, isMain: false, pr: 'MERGED', ownCommits: true, porcelain: '', unpushed: 0, submodules: false,
  agentWorking: false, liveCwd: false, uniqueIgnored: [], timedOut: false, noRemote: false, fetchFailed: false, ...over
})
const branch = (over: Partial<BranchFacts> = {}): BranchFacts => ({
  name: 'feature/done', isBase: false, validName: true, checkedOut: false, onRemote: false, pr: 'MERGED', merged: true,
  lastCommitAt: NOW - 7 * HOUR, ...over
})
const tmp = (over: Partial<TmpFacts> = {}): TmpFacts => ({ name: '-Users-u-orca-workspaces-app-old', live: false, changedAt: NOW - 2 * HOUR, inUse: false, ...over })

// ───────────── Work folders ─────────────

test('work folder: can go when every condition holds', () => {
  assert.deepEqual(judgeWorktree(tree()), { verdict: 'remove', reasons: [] })
  assert.deepEqual(judgeWorktree(tree({ pr: 'CLOSED' })), { verdict: 'remove', reasons: [] })
  // finished without a PR: no PR and no commits of its own
  assert.deepEqual(judgeWorktree(tree({ pr: 'none', ownCommits: false })), { verdict: 'remove', reasons: [] })
})

test('work folder: breaking each condition keeps it with that reason', () => {
  const cases: [Partial<WorktreeFacts>, string][] = [
    [{ pr: 'OPEN' }, 'space.keep.openPr'],
    [{ pr: 'unknown' }, 'space.keep.prUnknown'],
    [{ pr: 'none', ownCommits: true }, 'space.keep.noPrOwn'],
    [{ pr: 'none', ownCommits: null }, 'space.keep.unknown'],
    [{ porcelain: ' M src/a.ts\n' }, 'space.keep.dirty'],
    [{ porcelain: '?? new.txt\n' }, 'space.keep.dirty'],
    // only Finder's untracked .DS_Store is reported separately (Orca refuses to remove it, so it is not "can go")
    [{ porcelain: '?? .DS_Store\n' }, 'space.keep.dsStore'],
    [{ porcelain: '?? .DS_Store\n?? src/.DS_Store\n' }, 'space.keep.dsStore'],
    [{ porcelain: '?? "\\355\\225\\234/.DS_Store"\n' }, 'space.keep.dsStore'],
    // with anything else mixed in it is just an uncommitted change
    [{ porcelain: '?? .DS_Store\n?? new.txt\n' }, 'space.keep.dirty'],
    [{ porcelain: ' M .DS_Store\n' }, 'space.keep.dirty'],
    [{ porcelain: '?? a.DS_Store\n' }, 'space.keep.dirty'],
    [{ porcelain: null }, 'space.keep.unknown'],
    [{ unpushed: 1 }, 'space.keep.unpushed'],
    [{ unpushed: null }, 'space.keep.unknown'],
    [{ submodules: true }, 'space.keep.submodules'],
    [{ submodules: null }, 'space.keep.unknown'],
    [{ agentWorking: true }, 'space.keep.working'],
    [{ liveCwd: true }, 'space.keep.inUse'],
    [{ liveCwd: null }, 'space.keep.unknown'],
    [{ isMain: true }, 'space.keep.main'],
    [{ noRemote: true }, 'space.keep.noRemote'],
    [{ fetchFailed: true }, 'space.keep.fetchFailed'],
    [{ uniqueIgnored: null }, 'space.keep.unknown']
  ]
  for (const [over, reason] of cases) {
    const v = judgeWorktree(tree(over))
    assert.equal(v.verdict, 'keep', JSON.stringify(over))
    assert.ok(v.reasons.includes(reason), `${JSON.stringify(over)} → ${v.reasons}`)
  }
})

test('work folder: a missing folder (only in Orca\'s list) is kept, not a zero-size "can go"', () => {
  assert.deepEqual(judgeWorktree(tree({ exists: false })), { verdict: 'keep', reasons: ['space.keep.orcaOnly'] })
  // likewise when every other fact is empty
  assert.equal(judgeWorktree(tree({ exists: false, porcelain: null, unpushed: null, uniqueIgnored: null, pr: 'unknown' })).reasons.join(), 'space.keep.orcaOnly')
})

test('work folder: a timeout keeps only that folder, with the single reason "timed out"', () => {
  const v = judgeWorktree(tree({ timedOut: true, porcelain: null, unpushed: null, submodules: null, uniqueIgnored: null, ownCommits: null }))
  assert.deepEqual(v, { verdict: 'keep', reasons: ['space.keep.timedOut'] })
})

test('work folder: commits added after the PR merged (unpushed) keep it', () => {
  const v = judgeWorktree(tree({ pr: 'MERGED', unpushed: 2 }))
  assert.deepEqual(v, { verdict: 'keep', reasons: ['space.keep.unpushed'] })
})

test('work folder: only the first three ignored files not in the original are listed', () => {
  const v = judgeWorktree(tree({ uniqueIgnored: ['design/a.png', 'design/b.png', 'c.txt', 'd.txt'] }))
  assert.deepEqual(v, { verdict: 'keep', reasons: ['space.keep.ignored'], detail: 'design/a.png, design/b.png, c.txt' })
})

test('work folder: reasons are not repeated and several appear together', () => {
  const v = judgeWorktree(tree({ pr: 'OPEN', porcelain: 'x', agentWorking: true }))
  assert.deepEqual(v.reasons, ['space.keep.openPr', 'space.keep.dirty', 'space.keep.working'])
})

// ───────────── Finished branches ─────────────

test('branch: can go when every condition holds', () => {
  assert.deepEqual(judgeBranch(branch(), NOW), { verdict: 'remove', reasons: [] })
  // without a merged PR (confirmed none) when older than 6 hours
  assert.deepEqual(judgeBranch(branch({ pr: 'none' }), NOW), { verdict: 'remove', reasons: [] })
})

test('branch: a last commit 5h59m old is kept and 6h01m goes (without a merged PR)', () => {
  assert.deepEqual(judgeBranch(branch({ pr: 'none', lastCommitAt: NOW - (BRANCH_AGE - 60_000) }), NOW).reasons, ['space.keep.branchTooNew'])
  assert.equal(judgeBranch(branch({ pr: 'none', lastCommitAt: NOW - (BRANCH_AGE + 60_000) }), NOW).verdict, 'remove')
  // exactly 6 hours is not "old"
  assert.equal(judgeBranch(branch({ pr: 'none', lastCommitAt: NOW - BRANCH_AGE }), NOW).verdict, 'keep')
  // with a merged PR the age is not checked
  assert.equal(judgeBranch(branch({ pr: 'MERGED', lastCommitAt: NOW - 1000 }), NOW).verdict, 'remove')
  // a commit from a clock gone backwards (future) counts as new
  assert.equal(judgeBranch(branch({ pr: 'none', lastCommitAt: NOW + HOUR }), NOW).verdict, 'keep')
})

test('branch: dev, main, master and the remote default are always kept', () => {
  for (const name of ['dev', 'main', 'master']) assert.ok(judgeBranch(branch({ name, isBase: true }), NOW).reasons.includes('space.keep.branchProtected'), name)
  assert.ok(judgeBranch(branch({ name: 'release', isBase: true }), NOW).reasons.includes('space.keep.branchProtected'))
})

test('branch: breaking each condition keeps it with that reason', () => {
  const cases: [Partial<BranchFacts>, string][] = [
    [{ checkedOut: true }, 'space.keep.branchCheckedOut'],
    [{ checkedOut: null }, 'space.keep.unknown'],
    [{ onRemote: true }, 'space.keep.branchOnRemote'],
    [{ onRemote: null }, 'space.keep.unknown'],
    [{ pr: 'OPEN' }, 'space.keep.openPr'],
    [{ pr: 'unknown' }, 'space.keep.prUnknown'],
    [{ merged: false }, 'space.keep.branchNotMerged'],
    [{ merged: null }, 'space.keep.unknown'],
    [{ pr: 'none', lastCommitAt: null }, 'space.keep.unknown'],
    [{ validName: false }, 'space.keep.unknown']
  ]
  for (const [over, reason] of cases) {
    const v = judgeBranch(branch(over), NOW)
    assert.equal(v.verdict, 'keep', JSON.stringify(over))
    assert.ok(v.reasons.includes(reason), `${JSON.stringify(over)} → ${v.reasons}`)
  }
})

// ───────────── Claude temp folders ─────────────

test('temp folder: 59 minutes is kept and 61 can go', () => {
  assert.deepEqual(judgeTmp(tmp({ changedAt: NOW - (TMP_AGE - 60_000) }), NOW).reasons, ['space.keep.tmpYoung'])
  assert.deepEqual(judgeTmp(tmp({ changedAt: NOW - (TMP_AGE + 60_000) }), NOW), { verdict: 'remove', reasons: [] })
  assert.equal(judgeTmp(tmp({ changedAt: NOW - TMP_AGE }), NOW).verdict, 'keep')
})

test('temp folder: s, names of live paths, open processes and unknowns are kept', () => {
  assert.deepEqual(judgeTmp(tmp({ name: 's' }), NOW), { verdict: 'keep', reasons: ['space.keep.tmpSession'] })
  assert.ok(judgeTmp(tmp({ live: true }), NOW).reasons.includes('space.keep.tmpLive'))
  assert.deepEqual(judgeTmp(tmp({ live: null }), NOW).reasons, ['space.keep.unknown'])
  assert.ok(judgeTmp(tmp({ inUse: true }), NOW).reasons.includes('space.keep.tmpInUse'))
  assert.ok(judgeTmp(tmp({ inUse: null }), NOW).reasons.includes('space.keep.unknown'))
  assert.ok(judgeTmp(tmp({ changedAt: null }), NOW).reasons.includes('space.keep.unknown'))
})

test('temp folder: odd names (/, newline, .., not starting with -, empty) are not handled and kept', () => {
  for (const name of ['', 'plain', '-a/b', '-a\nb', '-a\rb', '-a..b', '-a\0b', '..', '.'])
    assert.deepEqual(judgeTmp(tmp({ name }), NOW), { verdict: 'keep', reasons: ['space.keep.tmpSession'] }, JSON.stringify(name))
})

test('claudeTmpName: /, ., _ and spaces become -, so different paths share a name', () => {
  assert.equal(claudeTmpName('/a/b_c.d e'), '-a-b-c-d-e')
  assert.equal(claudeTmpName('/Users/u/.orca/bots/kit'), '-Users-u--orca-bots-kit')
  assert.equal(claudeTmpName('/x/a_b'), claudeTmpName('/x/a.b'))
  assert.notEqual(claudeTmpName('/x/ab'), claudeTmpName('/x/a.b'))
  // other characters such as Hangul become - too, overlapping generously (erring only toward keeping)
  assert.equal(claudeTmpName('/x/한글'), '-x---')
  assert.equal(claudeTmpName(''), '')
})
