// Building Storage rows and unpacking temp folder names. Only fact text is passed; nothing is read.
import { assert, test } from 'orca/testing'
import type { CacheLine } from './caches'
import type { BranchRow, SpaceFacts, TmpRow, WorktreeRow } from './facts'
import { HOUR } from './judge'
import { buildRows, friendlyTmp } from './rows'

const HOME = '/nonexistent/home/u'
const NOW = 1_800_000_000_000
const wt = (over: Partial<WorktreeRow> = {}): WorktreeRow => ({
  id: 'i1', repoId: 'r1', repoName: 'PixelHarbor', path: `${HOME}/orca/workspaces/PixelHarbor/sparkle`, branch: 'feature/sparkle', name: 'sparkle',
  exists: true, isMain: false, pr: 'MERGED', ownCommits: true, porcelain: '', unpushed: 0, submodules: false, agentWorking: false, liveCwd: false, uniqueIgnored: [],
  timedOut: false, noRemote: false, fetchFailed: false, ...over
})
const br = (over: Partial<BranchRow> = {}): BranchRow => ({
  repoId: 'r1', repoPath: `${HOME}/work/PixelHarbor`, repoName: 'PixelHarbor', name: 'feature/done', isBase: false, validName: true, checkedOut: false, onRemote: false,
  pr: 'MERGED', merged: true, lastCommitAt: NOW - 7 * HOUR, ...over
})
const tmp = (name: string, over: Partial<TmpRow> = {}): TmpRow => ({ name, path: `/nonexistent/tmp/claude-501/${name}`, live: false, changedAt: NOW - 3 * HOUR, inUse: false, ...over })
const facts = (over: Partial<SpaceFacts> = {}): SpaceFacts => ({
  worktrees: [wt(), wt({ id: 'main', isMain: true, path: `${HOME}/work/PixelHarbor` })], branches: [br(), br({ name: 'dev', isBase: true })], tmps: [], liveTmpNames: new Set(),
  repoPaths: [`${HOME}/work/PixelHarbor`], botHomes: [`${HOME}/.orca/bots/kit`], errors: [], ...over
})
const line = (id: string, mode: CacheLine['mode'] = 'clear'): CacheLine => ({ id, label: `space.cache.${id}`, how: null, warn: null, mode, paths: [], blockers: [] })
const input = (over: Partial<Parameters<typeof buildRows>[0]> = {}) => ({ facts: facts(), lines: [], sizes: new Map<string, number | null>(), blockedBy: () => null, now: NOW, home: HOME, ...over })

test('buildRows: work folders and branches follow the verdicts; main folders and always-kept branches are not listed', () => {
  const rows = buildRows(input({ sizes: new Map([['wt:i1', 2048]]) }))
  assert.deepEqual(rows.map((r) => r.id), ['wt:i1', 'br:r1:feature/done'])
  const [w, b] = rows
  assert.deepEqual([w.group, w.name, w.sub, w.verdict, w.bytes, w.repo, w.repoName], ['worktree', 'PixelHarbor / sparkle', 'feature/sparkle', 'remove', 2048, 'r1', 'PixelHarbor'])
  assert.deepEqual([b.group, b.name, b.verdict, b.bytes, b.repoName], ['branch', 'feature/done', 'remove', null, 'PixelHarbor'])
})

test('buildRows: a kept row carries the reason (language key) and detail', () => {
  const rows = buildRows(input({ facts: facts({ worktrees: [wt({ pr: 'OPEN' }), wt({ id: 'i2', path: `${HOME}/orca/workspaces/PixelHarbor/x`, uniqueIgnored: ['design/a.png'] })] }) }))
  assert.deepEqual([rows[0].verdict, rows[0].reasons, rows[0].detail], ['keep', ['space.keep.openPr'], null])
  assert.deepEqual([rows[1].verdict, rows[1].reasons, rows[1].detail], ['keep', ['space.keep.ignored'], 'design/a.png'])
})

test('buildRows: caches are clearable rows (with the block reason), size-only places are info', () => {
  const rows = buildRows(input({
    facts: facts({ worktrees: [], branches: [] }), lines: [line('npm'), line('simAll'), line('gradle', 'sizeOnly')],
    sizes: new Map([['cache:npm', 100], ['cache:gradle', 300]]), blockedBy: (l) => (l.id === 'simAll' ? 'space.blocked.simBooted' : null)
  }))
  assert.deepEqual(rows.map((r) => [r.id, r.group, r.verdict, r.bytes, r.blocked, r.mode]), [
    ['cache:npm', 'cache', 'remove', 100, null, 'clear'], ['cache:simAll', 'cache', 'remove', null, 'space.blocked.simBooted', 'clear'], ['cache:gradle', 'info', 'sizeOnly', 300, null, 'sizeOnly']
  ])
})

test('friendlyTmp: a work folder Orca knows is project / folder, a main folder is the project', () => {
  const f = facts()
  assert.equal(friendlyTmp('-nonexistent-home-u-orca-workspaces-PixelHarbor-sparkle', f, HOME), 'PixelHarbor / sparkle')
  assert.equal(friendlyTmp('-nonexistent-home-u-work-PixelHarbor', f, HOME), 'PixelHarbor')
  assert.equal(friendlyTmp('-nonexistent-home-u--orca-bots-kit', f, HOME), 'kit')
})

test('friendlyTmp: a removed work folder is unpacked with known project names, else the original name stays', () => {
  const f = facts()
  assert.equal(friendlyTmp('-nonexistent-home-u-orca-workspaces-PixelHarbor-old-spike', f, HOME), 'PixelHarbor / old-spike')
  assert.equal(friendlyTmp('-nonexistent-home-u-orca-workspaces-PixelHarbor', f, HOME), 'PixelHarbor')
  assert.equal(friendlyTmp('-nonexistent-home-u-orca-workspaces-Unknown-thing', f, HOME), 'Unknown-thing')
  assert.equal(friendlyTmp('-nonexistent-home-u-Documents-x', f, HOME), 'Documents-x')
  assert.equal(friendlyTmp('-somewhere-else-entirely', f, HOME), '-somewhere-else-entirely')
  // when one project name is the start of another, the longer matches first
  const two = facts({ worktrees: [wt(), wt({ id: 'i9', repoName: 'PixelHarbor-Web', path: `${HOME}/orca/workspaces/PixelHarbor-Web/a` })] })
  assert.equal(friendlyTmp('-nonexistent-home-u-orca-workspaces-PixelHarbor-Web-gone', two, HOME), 'PixelHarbor-Web / gone')
  // case differences are the same name
  assert.equal(friendlyTmp('-NONEXISTENT-HOME-U-ORCA-WORKSPACES-PIXELHARBOR-SPARKLE', f, HOME), 'PixelHarbor / sparkle')
})

test('friendlyTmp: not unpacked with a project name without Latin letters or digits, or a parent folder name such as work', () => {
  const korean = facts({ worktrees: [wt({ repoName: '테스트앱', path: `${HOME}/orca/workspaces/테스트앱/a` })], repoPaths: [`${HOME}/work/Real`] })
  // a Hangul name becomes one - per character and cannot be told from another
  assert.equal(friendlyTmp('-nonexistent-home-u-orca-workspaces-----foo', korean, HOME), '----foo')
  assert.equal(friendlyTmp('-nonexistent-home-u-orca-workspaces-work-x', facts(), HOME), 'work-x')
})

test('buildRows: a temp folder row carries the readable and original names, or only the original', () => {
  const rows = buildRows(input({
    facts: facts({ worktrees: [], branches: [], tmps: [tmp('-nonexistent-home-u-orca-workspaces-PixelHarbor-old-spike'), tmp('-somewhere-else')] }),
    sizes: new Map([['tmp:-somewhere-else', 5]])
  }))
  assert.deepEqual(rows.map((r) => [r.id, r.name, r.full, r.verdict, r.bytes]), [
    ['tmp:-nonexistent-home-u-orca-workspaces-PixelHarbor-old-spike', 'PixelHarbor / old-spike', '-nonexistent-home-u-orca-workspaces-PixelHarbor-old-spike', 'remove', null],
    ['tmp:-somewhere-else', '-somewhere-else', null, 'remove', 5]
  ])
})
