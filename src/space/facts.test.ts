// Fact collection tests. The first part uses a fake Runner to see gh and git failures and timeouts.
// The second makes a bare "remote", an original and work folders inside a mkdtemp folder and checks collectFacts → judge with
// real git. Read only (fetch --prune changes only that temporary repository's remote refs), nothing written outside the
// temporary folder. gh is a fake executable.
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import type { Discovery, Runner } from '../discover'
import { ReadFailure } from '../read'
import { ORCA } from '../workers'
import { collectFacts, fetchOnce, githubSlug, parseTrees, prRead, prStates, whyOf, type FactsEnv } from './facts'
import { judgeBranch, judgeTmp, judgeWorktree } from './judge'

const GH = '/fake/bin/gh'
const timeout = () => new ReadFailure('err.read.timeout', { n: 5 })
const exit = (code: number) => new ReadFailure('err.read.exitCode', { code })
const calls = (f: { log: string[][] }, ...prefix: string[]) => f.log.filter((c) => prefix.every((p, i) => c[i] === p))

// ───────────── prStates ─────────────

function ghRun(answer: string | Error) {
  const seen: { args: readonly string[]; timeout: number | undefined }[] = []
  const run: Runner = async (_file, args, ms) => {
    seen.push({ args, timeout: ms })
    if (answer instanceof Error) throw answer
    return answer
  }
  return { run, seen }
}

test('prStates: calls gh once with fixed arguments and a 30-second limit', async () => {
  const { run, seen } = ghRun(JSON.stringify([{ number: 1, state: 'MERGED', headRefName: 'feature/a', isCrossRepository: false }, { number: 2, state: 'CLOSED', headRefName: 'feature/b', isCrossRepository: false }]))
  const map = await prStates(run, 'owner/app', GH)
  assert.deepEqual([...(map as Map<string, string>)], [['feature/a', 'MERGED'], ['feature/b', 'CLOSED']])
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].args, ['pr', 'list', '--repo', 'github.com/owner/app', '--state', 'all', '--limit', '2000', '--json', 'number,state,headRefName,isCrossRepository'])
  assert.equal(seen[0].timeout, 30_000)
})

test('prStates: with several PRs on a branch, the open one, then the merged one', async () => {
  const list = [{ state: 'CLOSED' }, { state: 'MERGED' }, { state: 'CLOSED' }].map((x, i) => ({ number: i, headRefName: 'b', isCrossRepository: false, ...x }))
  assert.equal((await prStates(ghRun(JSON.stringify(list)).run, 'o/a', GH) as Map<string, string>).get('b'), 'MERGED')
  assert.equal((await prStates(ghRun(JSON.stringify([...list, { number: 9, state: 'OPEN', headRefName: 'b', isCrossRepository: false }])).run, 'o/a', GH) as Map<string, string>).get('b'), 'OPEN')
})

test('prStates: gh missing, not logged in, broken text, timeout or possibly truncated → unknown', async () => {
  const none = ghRun('[]')
  assert.equal(await prStates(none.run, 'o/a', null), 'unknown')
  assert.equal(none.seen.length, 0) // without gh it is not even called
  for (const answer of [exit(1), timeout(), new Error('boom'), 'not json', '{"a":1}', 'null', '[1]', '[{"state":"MERGED"}]', '[{"headRefName":"x","state":"DRAFT"}]', '[{"headRefName":"","state":"OPEN"}]'])
    assert.equal(await prStates(ghRun(answer).run, 'o/a', GH), 'unknown', String(answer))
  // 2000 (the list may be truncated) is unknown, 1999 is known
  const many = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ number: i, state: 'MERGED', headRefName: `b${i}`, isCrossRepository: false })))
  assert.equal(await prStates(ghRun(many(2000)).run, 'o/a', GH), 'unknown')
  assert.equal((await prStates(ghRun(many(1999)).run, 'o/a', GH) as Map<string, string>).size, 1999)
  assert.deepEqual([...(await prStates(ghRun('[]').run, 'o/a', GH) as Map<string, string>)], [])
})

test('prStates: PRs from forks (isCrossRepository), or without that flag, are not counted', async () => {
  const list = [
    { number: 1, state: 'MERGED', headRefName: 'fix/typo', isCrossRepository: true },
    { number: 2, state: 'MERGED', headRefName: 'no-flag' },
    { number: 3, state: 'CLOSED', headRefName: 'ours', isCrossRepository: false },
    { number: 4, state: 'OPEN', headRefName: 'ours', isCrossRepository: true }
  ]
  const map = (await prStates(ghRun(JSON.stringify(list)).run, 'o/a', GH)) as Map<string, string>
  assert.deepEqual([...map], [['ours', 'CLOSED']])
})

test('prStates: gh is not called for an odd repository name', async () => {
  for (const repo of ['', 'owner', 'a/b/c', 'a b/c', 'o/a;rm', '../x/y', 'o/a\n', '/o/a', '-x/y', 'o/-a', 'o/.a', 'github.com/o/a'])
    {
      const f = ghRun('[]')
      assert.equal(await prStates(f.run, repo, GH), 'unknown', JSON.stringify(repo))
      assert.equal(f.seen.length, 0)
    }
})

test('githubSlug: owner/name only for GitHub', () => {
  assert.equal(githubSlug('github.com/someone/app'), 'someone/app')
  for (const remote of [null, '', 'gitlab.com/o/a', 'github.com/o', 'github.com/o/a/b', 'x.github.com/o/a']) assert.equal(githubSlug(remote), null, String(remote))
})

test('fetchOnce: two at once on one repository call once, and it can be called again afterwards', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const seen: string[] = []
  const run: Runner = async (_f, args) => {
    seen.push(args.join(' '))
    await gate
    return ''
  }
  const both = Promise.all([fetchOnce(run, '/nonexistent/repo-a'), fetchOnce(run, '/nonexistent/repo-a'), fetchOnce(run, '/nonexistent/repo-b')])
  release()
  assert.deepEqual(await both, [true, true, true])
  assert.deepEqual(seen.sort(), ['-C /nonexistent/repo-a fetch --prune --no-recurse-submodules origin', '-C /nonexistent/repo-b fetch --prune --no-recurse-submodules origin'])
  assert.equal(await fetchOnce(run, '/nonexistent/repo-a'), true)
  assert.equal(seen.length, 3)
  assert.equal(await fetchOnce(async () => { throw exit(128) }, '/nonexistent/repo-c'), false)
})

test('parseTrees: only git work folders with instance ids; odd lines are dropped', () => {
  const text = JSON.stringify({ ok: true, result: { worktrees: [
    { workspaceKind: 'git', path: '/x/a', repoId: 'r', branch: 'refs/heads/f', worktreeInstanceId: 'i1', displayName: 'A', isMainWorktree: false, agents: [{ state: 'working' }] },
    { workspaceKind: 'git', path: '/x/b', repoId: 'r', branch: '', identity: { instanceId: 'i2' }, isMainWorktree: true, agents: [{ state: 'done' }] },
    { workspaceKind: 'folder-workspace', path: '/x/bot' },
    { workspaceKind: 'git', path: '', repoId: 'r', worktreeInstanceId: 'i3' },
    { workspaceKind: 'git', path: 'relative', repoId: 'r', worktreeInstanceId: 'i4' },
    { workspaceKind: 'git', path: '/x/c', worktreeInstanceId: 'i5' },
    { workspaceKind: 'git', path: '/x/d', repoId: 'r' },
    'junk', null, 7
  ] } })
  const { git, allPaths } = parseTrees(text)
  assert.deepEqual(git.map((t) => [t.id, t.path, t.branch, t.isMain, t.working]), [['i1', '/x/a', 'f', false, true], ['i2', '/x/b', null, true, false]])
  assert.deepEqual(allPaths, ['/x/a', '/x/b', '/x/bot', '/x/c', '/x/d'])
  assert.throws(() => parseTrees('{"ok":false}'))
  assert.throws(() => parseTrees('nope'))
})

// ───────────── collectFacts: fake runner ─────────────

const dirs: string[] = []
const PREFIX = `${tmpdir()}/rm-facts-`
afterEach(async () => {
  for (const dir of dirs.splice(0)) if (dir.startsWith(PREFIX)) await rm(dir, { recursive: true })
})

const REPO = { id: 'r1', name: 'app', path: '/nonexistent/main/app', color: null, remote: 'github.com/o/app' }
const discovery = (over: Partial<Discovery> = {}): Discovery => ({ bots: [], repos: [REPO], worktrees: [], errors: [], ...over })
const row = (path: string, id: string, over: Record<string, unknown> = {}) => ({
  workspaceKind: 'git', worktreeId: `r1::${path}`, repoId: 'r1', path, branch: 'refs/heads/feature/done', isMainWorktree: false, worktreeInstanceId: id, displayName: id, agents: [], ...over
})
const psOf = (...rows: unknown[]) => JSON.stringify({ ok: true, result: { worktrees: rows } })

/** Fake commands. over answers first (undefined means the default) and every call is recorded. */
function fake(over: (file: string, args: string[], sub: string) => string | Error | undefined, ps: string) {
  const log: string[][] = []
  const run: Runner = async (file, args) => {
    log.push([file, ...args])
    const sub = (args[0] === '-C' ? args.slice(2) : [...args]).filter((a) => a !== '--no-optional-locks').join(' ')
    const custom = over(file, [...args], sub)
    if (custom instanceof Error) throw custom
    if (custom !== undefined) return custom
    if (file === ORCA) return ps
    if (file === '/usr/sbin/lsof') return ''
    if (file === GH) return '[]'
    const defaults: Record<string, string> = {
      'remote get-url origin': 'git@github.com:o/app.git\n',
      'fetch --prune --no-recurse-submodules origin': '',
      'symbolic-ref -q HEAD': 'refs/heads/feature/done\n',
      'worktree list --porcelain': 'worktree /nonexistent/main/app\nbranch refs/heads/dev\n',
      'for-each-ref --format=%(refname) refs/remotes/origin': 'refs/remotes/origin/HEAD\nrefs/remotes/origin/dev\n',
      'symbolic-ref refs/remotes/origin/HEAD': 'refs/remotes/origin/dev\n',
      'status --porcelain --untracked-files=all --ignore-submodules=none': '',
      'rev-list --count HEAD --not --remotes=origin': '0\n',
      'submodule status': '',
      'ls-files --others --ignored --exclude-standard --directory -z': '',
      'for-each-ref --format=%(refname)%09%(committerdate:unix) refs/heads': 'refs/heads/dev\t1000\nrefs/heads/feature/done\t1000\n',
      'for-each-ref --merged=refs/remotes/origin/dev --format=%(refname) refs/heads': 'refs/heads/dev\nrefs/heads/feature/done\n'
    }
    if (sub.startsWith('merge-base --is-ancestor')) return ''
    if (sub in defaults) return defaults[sub]
    throw exit(128)
  }
  return { run, log }
}

async function folders(...names: string[]) {
  const root = await mkdtemp(PREFIX)
  dirs.push(root)
  const paths: string[] = []
  for (const name of names) {
    await mkdir(`${root}/${name}`, { recursive: true })
    paths.push(`${root}/${name}`)
  }
  return { root, paths }
}
const env = (root: string, over: Partial<FactsEnv> = {}): FactsEnv => ({ home: '/nonexistent/home/u', uid: 501, now: () => 1_800_000_000_000, tmpRoot: `${root}/tmp`, gh: GH, selfPid: null, ...over })
const signal = () => new AbortController().signal

test('collectFacts: a clean work folder gathers removable facts (gh and fetch once per repository)', async () => {
  const { root, paths } = await folders('wt/a')
  const ghAnswer = JSON.stringify([{ number: 7, state: 'MERGED', headRefName: 'feature/done', isCrossRepository: false }])
  const f = fake((file) => (file === GH ? ghAnswer : undefined), psOf(row(paths[0], 'i1')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  assert.equal(facts.worktrees.length, 1)
  const w = facts.worktrees[0]
  assert.deepEqual([w.id, w.exists, w.isMain, w.pr, w.porcelain, w.unpushed, w.submodules, w.liveCwd, w.timedOut, w.noRemote, w.fetchFailed], ['i1', true, false, 'MERGED', '', 0, false, false, false, false, false])
  assert.deepEqual(w.uniqueIgnored, [])
  assert.equal(judgeWorktree(w).verdict, 'remove')
  assert.equal(calls(f, GH).length, 1)
  assert.equal(f.log.filter((c) => c.includes('fetch')).length, 1)
  // every git call uses the fixed absolute path with -C work folder
  assert.ok(f.log.filter((c) => c[0] === '/usr/bin/git').every((c) => c[1] === '-C'))
})

test('collectFacts: a git command over 5 seconds marks only that work folder timedOut; other rows continue', async () => {
  const { root, paths } = await folders('wt/slow', 'wt/fine')
  const f = fake((file, args, sub) => (args[1] === paths[0] && sub.startsWith('status --porcelain') ? timeout() : undefined), psOf(row(paths[0], 'slow'), row(paths[1], 'fine')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  const [slow, fine] = facts.worktrees
  assert.equal(slow.timedOut, true)
  assert.equal(slow.porcelain, null)
  assert.deepEqual(judgeWorktree(slow).reasons, ['space.keep.timedOut'])
  assert.equal(fine.timedOut, false)
  assert.equal(fine.porcelain, '')
})

test('collectFacts: when git fails, unknowns are null and it is kept', async () => {
  const { root, paths } = await folders('wt/a')
  const f = fake((file, args, sub) => (args[0] === '-C' && args[1] === paths[0] && sub !== 'worktree list --porcelain' && /^(status|rev-list|submodule|ls-files)/.test(sub) ? exit(128) : undefined), psOf(row(paths[0], 'i1')))
  const w = (await collectFacts(f.run, discovery(), signal(), env(root))).worktrees[0]
  assert.deepEqual([w.porcelain, w.unpushed, w.submodules, w.uniqueIgnored, w.timedOut], [null, null, null, null, false])
  assert.equal(judgeWorktree(w).verdict, 'keep')
})

test('collectFacts: without gh or on failure the PR is unknown and kept, and so are that repository\'s branches', async () => {
  const { root, paths } = await folders('wt/a')
  for (const ghAnswer of [exit(1), timeout(), 'broken']) {
    const f = fake((file) => (file === GH ? ghAnswer : undefined), psOf(row(paths[0], 'i1')))
    const facts = await collectFacts(f.run, discovery(), signal(), env(root))
    assert.equal(facts.worktrees[0].pr, 'unknown')
    assert.ok(judgeWorktree(facts.worktrees[0]).reasons.includes('space.keep.prUnknown'))
    assert.ok(facts.branches.every((b) => b.pr === 'unknown'))
    assert.ok(facts.errors.some((e) => e.source === 'space.source.gh'))
  }
  const noGh = fake(() => undefined, psOf(row(paths[0], 'i1')))
  const facts = await collectFacts(noGh.run, discovery(), signal(), env(root, { gh: null }))
  assert.equal(facts.worktrees[0].pr, 'unknown')
  assert.equal(calls(noGh, GH).length, 0)
})

test('collectFacts: a non-GitHub remote leaves the PR unknown without calling gh', async () => {
  const { root, paths } = await folders('wt/a')
  const f = fake(() => undefined, psOf(row(paths[0], 'i1')))
  const facts = await collectFacts(f.run, discovery({ repos: [{ ...REPO, remote: 'gitlab.com/o/app' }] }), signal(), env(root))
  assert.equal(facts.worktrees[0].pr, 'unknown')
  assert.equal(calls(f, GH).length, 0)
})

test('collectFacts: a repository without a remote is kept, with neither fetch nor gh', async () => {
  const { root, paths } = await folders('wt/a')
  const f = fake((file, args, sub) => (sub === 'remote get-url origin' ? exit(2) : undefined), psOf(row(paths[0], 'i1')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  assert.equal(facts.worktrees[0].noRemote, true)
  assert.ok(judgeWorktree(facts.worktrees[0]).reasons.includes('space.keep.noRemote'))
  assert.equal(f.log.filter((c) => c.includes('fetch')).length + calls(f, GH).length, 0)
  assert.deepEqual(facts.branches, [])
})

test('collectFacts: a failed fetch keeps that repository\'s work folders', async () => {
  const { root, paths } = await folders('wt/a')
  const f = fake((file, args, sub) => (sub.startsWith('fetch --prune') ? exit(128) : undefined), psOf(row(paths[0], 'i1')))
  const w = (await collectFacts(f.run, discovery(), signal(), env(root))).worktrees[0]
  assert.equal(w.fetchFailed, true)
  assert.ok(judgeWorktree(w).reasons.includes('space.keep.fetchFailed'))
})

test('collectFacts: measuring one repository from two places at once fetches once', async () => {
  const { root, paths } = await folders('wt/a')
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const f = fake(() => undefined, psOf(row(paths[0], 'i1')))
  const slow: Runner = async (file, args, ms) => {
    if (args.includes('fetch')) {
      f.log.push([file, ...args])
      await gate
      return ''
    }
    return f.run(file, args, ms)
  }
  const both = Promise.all([collectFacts(slow, discovery(), signal(), env(root)), collectFacts(slow, discovery(), signal(), env(root))])
  await new Promise((resolve) => setTimeout(resolve, 50))
  release()
  await both
  assert.equal(f.log.filter((c) => c.includes('fetch')).length, 1)
})

test('collectFacts: a missing folder has exists false and git is not called, nor for main folders', async () => {
  const { root, paths } = await folders('wt/main')
  const gone = `${root}/wt/gone`
  const f = fake(() => undefined, psOf(row(gone, 'gone'), row(paths[0], 'main', { isMainWorktree: true })))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  const [g, m] = facts.worktrees
  assert.equal(g.exists, false)
  assert.deepEqual(judgeWorktree(g).reasons, ['space.keep.orcaOnly'])
  assert.equal(m.isMain, true)
  assert.ok(judgeWorktree(m).reasons.includes('space.keep.main'))
  assert.equal(f.log.filter((c) => c[0] === '/usr/bin/git' && (c[1] === '-C') && (c[2] === gone || c[2] === paths[0] )).length, 0)
})

test('collectFacts: a working agent sets agentWorking, an open file liveCwd, and a failed lsof null', async () => {
  const { root, paths } = await folders('wt/work', 'wt/open', 'wt/idle')
  const ps = psOf(row(paths[0], 'work', { agents: [{ state: 'working' }] }), row(paths[1], 'open'), row(paths[2], 'idle', { agents: [{ state: 'done' }] }))
  const lsof = fake((file) => (file === '/usr/sbin/lsof' ? `p1\nn${paths[1]}/src/a.ts\nn/dev/null\nn${paths[2]}-other/x\n` : undefined), ps)
  const facts = await collectFacts(lsof.run, discovery(), signal(), env(root))
  assert.deepEqual(facts.worktrees.map((w) => [w.agentWorking, w.liveCwd]), [[true, false], [false, true], [false, false]])
  const broken = fake((file) => (file === '/usr/sbin/lsof' ? exit(1) : undefined), ps)
  const unknown = await collectFacts(broken.run, discovery(), signal(), env(root))
  assert.ok(unknown.worktrees.every((w) => w.liveCwd === null))
  assert.ok(unknown.worktrees.every((w) => judgeWorktree(w).verdict === 'keep'))
  assert.ok(unknown.errors.some((e) => e.source === 'space.source.open'))
})

test('collectFacts: a broken orca list records an error without work folders and the rest continues', async () => {
  const { root } = await folders()
  const f = fake(() => undefined, 'not json')
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  assert.deepEqual(facts.worktrees, [])
  assert.ok(facts.errors.some((e) => e.source === 'common.source.orcaJobs'))
  assert.ok(facts.branches.length > 0)
})

test('collectFacts: branch names starting with - or containing .. are not handled', async () => {
  const { root } = await folders()
  const list = 'refs/heads/dev\t1000\nrefs/heads/-x\t1000\nrefs/heads/a..b\t1000\nrefs/heads/feature/ok\t1000\nrefs/heads/has space\t1000\n'
  const f = fake((file, args, sub) => (sub === 'for-each-ref --format=%(refname)%09%(committerdate:unix) refs/heads' ? list : undefined), psOf())
  const names = (await collectFacts(f.run, discovery(), signal(), env(root))).branches.map((b) => b.name)
  assert.deepEqual(names, ['dev', 'feature/ok'])
})

test('collectFacts: branch facts (checkout, remote, merged, last commit time, default branch)', async () => {
  const { root } = await folders()
  const nowMs = 1_800_000_000_000
  const old = String(Math.floor(nowMs / 1000) - 7 * 3600)
  const fresh = String(Math.floor(nowMs / 1000) - 5 * 3600 - 59 * 60)
  const f = fake((file, args, sub) => {
    if (sub === 'for-each-ref --format=%(refname)%09%(committerdate:unix) refs/heads') return `refs/heads/dev\t${old}\nrefs/heads/old\t${old}\nrefs/heads/fresh\t${fresh}\nrefs/heads/open\t${old}\nrefs/heads/pushed\t${old}\nrefs/heads/unmerged\t${old}\n`
    if (sub === 'worktree list --porcelain') return 'worktree /x\nbranch refs/heads/open\n'
    if (sub === 'for-each-ref --format=%(refname) refs/remotes/origin') return 'refs/remotes/origin/HEAD\nrefs/remotes/origin/dev\nrefs/remotes/origin/pushed\n'
    if (sub.startsWith('for-each-ref --merged=')) return 'refs/heads/dev\nrefs/heads/old\nrefs/heads/fresh\nrefs/heads/open\nrefs/heads/pushed\n'
    return undefined
  }, psOf())
  const by = new Map((await collectFacts(f.run, discovery(), signal(), env(root))).branches.map((b) => [b.name, b]))
  const verdict = (name: string) => judgeBranch(by.get(name)!, nowMs)
  assert.equal(verdict('old').verdict, 'remove')
  assert.deepEqual(verdict('fresh').reasons, ['space.keep.branchTooNew'])
  assert.ok(verdict('open').reasons.includes('space.keep.branchCheckedOut'))
  assert.ok(verdict('pushed').reasons.includes('space.keep.branchOnRemote'))
  assert.ok(verdict('unmerged').reasons.includes('space.keep.branchNotMerged'))
  assert.ok(verdict('dev').reasons.includes('space.keep.branchProtected'))
  assert.equal(by.get('old')!.lastCommitAt, Number(old) * 1000)
})

test('collectFacts: with only origin/main (no origin/dev) that is the base', async () => {
  const { root } = await folders()
  const f = fake((file, args, sub) => {
    if (sub === 'for-each-ref --format=%(refname) refs/remotes/origin') return 'refs/remotes/origin/main\n'
    if (sub === 'symbolic-ref refs/remotes/origin/HEAD') return 'refs/remotes/origin/main\n'
    return undefined
  }, psOf())
  await collectFacts(f.run, discovery(), signal(), env(root))
  assert.ok(f.log.some((c) => c.includes('--merged=refs/remotes/origin/main')))
  // with no remote branch there is no base, so merged is unknown
  const none = fake((file, args, sub) => (sub === 'for-each-ref --format=%(refname) refs/remotes/origin' ? '' : sub === 'symbolic-ref refs/remotes/origin/HEAD' ? exit(128) : undefined), psOf())
  const facts = await collectFacts(none.run, discovery(), signal(), env(root))
  assert.ok(facts.branches.every((b) => b.merged === null && judgeBranch(b, 1_800_000_000_000).verdict === 'keep'))
})

test('collectFacts: Claude temp folders (odd names not listed, s left out, names of live paths marked live)', async () => {
  const { root, paths } = await folders('tmp/claude-501/-nonexistent-wt-live', 'tmp/claude-501/-old-gone', 'tmp/claude-501/s/x', 'tmp/claude-501/plain', 'tmp/claude-501/-with..dots', 'wt/live')
  const live = `${root}/wt/live`
  const livePath = '/nonexistent/wt/live'
  const f = fake((file) => (file === '/usr/sbin/lsof' ? `n${root}/tmp/claude-501/-old-gone/file\n` : undefined), psOf(row(livePath, 'i1')))
  const now = 1_800_000_000_000
  const old = (now - 3 * 3600 * 1000) / 1000
  for (const name of ['-nonexistent-wt-live', '-old-gone']) await utimes(`${root}/tmp/claude-501/${name}`, old, old)
  const facts = await collectFacts(f.run, discovery(), signal(), env(root, { now: () => now }))
  assert.deepEqual(facts.tmps.map((t) => t.name), ['-nonexistent-wt-live', '-old-gone'])
  const by = new Map(facts.tmps.map((t) => [t.name, t]))
  assert.equal(by.get('-nonexistent-wt-live')!.live, true)
  assert.equal(by.get('-old-gone')!.live, false)
  assert.equal(by.get('-old-gone')!.inUse, true)
  assert.ok(judgeTmp(by.get('-nonexistent-wt-live')!, now).reasons.includes('space.keep.tmpLive'))
  assert.ok(judgeTmp(by.get('-old-gone')!, now).reasons.includes('space.keep.tmpInUse'))
  assert.equal(live.length > 0 && paths.length > 0, true)
})

test('collectFacts: when temp names collide (a_b and a.b), it is kept if the live one exists', async () => {
  const { root } = await folders('tmp/claude-501/-nonexistent-a-b')
  const now = 1_800_000_000_000
  const old = (now - 3 * 3600 * 1000) / 1000
  await utimes(`${root}/tmp/claude-501/-nonexistent-a-b`, old, old)
  // Orca knows only a_b while the removed one was a.b: same name, so kept
  const f = fake(() => undefined, psOf(row('/nonexistent/a_b', 'i1')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root, { now: () => now }))
  assert.equal(facts.tmps[0].live, true)
  assert.equal(judgeTmp(facts.tmps[0], now).verdict, 'keep')
  // if no path has the same name it can go
  const other = await collectFacts(fake(() => undefined, psOf(row('/nonexistent/zzz', 'i1'))).run, discovery(), signal(), env(root, { now: () => now }))
  assert.equal(judgeTmp(other.tmps[0], now).verdict, 'remove')
})

test('collectFacts: a temp folder\'s time is its newest inner file (an old folder with a new file inside is new)', async () => {
  const { root } = await folders('tmp/claude-501/-nonexistent-busy/inner')
  const now = 1_800_000_000_000
  const old = (now - 5 * 3600 * 1000) / 1000
  const young = (now - 10 * 60 * 1000) / 1000
  await writeFile(`${root}/tmp/claude-501/-nonexistent-busy/inner/file.txt`, 'x', { flag: 'w' })
  await utimes(`${root}/tmp/claude-501/-nonexistent-busy/inner/file.txt`, young, young)
  for (const p of ['inner', '']) await utimes(`${root}/tmp/claude-501/-nonexistent-busy/${p}`, old, old)
  const facts = await collectFacts(fake(() => undefined, psOf()).run, discovery(), signal(), env(root, { now: () => now }))
  assert.deepEqual(judgeTmp(facts.tmps[0], now).reasons, ['space.keep.tmpYoung'])
})

test('collectFacts: once cancelled it reads no more and ends', async () => {
  const { root, paths } = await folders('wt/a')
  const controller = new AbortController()
  controller.abort()
  const f = fake(() => undefined, psOf(row(paths[0], 'i1')))
  const facts = await collectFacts(f.run, discovery(), controller.signal, env(root))
  assert.equal(facts.branches.length, 0)
  assert.equal(facts.worktrees[0].porcelain, null)
})

// ───────────── real git, inside temporary folders ─────────────

const GIT_ENV = (home: string): Record<string, string> => ({
  HOME: home, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'
})
/** A real runner used only inside a temporary HOME; timeouts and exit codes become ReadFailure as in the worker. */
function realRun(home: string, env: Record<string, string> = {}): Runner {
  return (file, args, ms = 5000) =>
    new Promise((resolve, reject) => {
      execFile(file, args, { timeout: ms, maxBuffer: 1 << 24, env: { ...GIT_ENV(home), ...env } }, (error, stdout) => {
        if (!error) return resolve(stdout)
        const e = error as { killed?: boolean; code?: number | string }
        reject(e.killed ? new ReadFailure('err.read.timeout', { n: ms / 1000 }) : new ReadFailure('err.read.exitCode', { code: typeof e.code === 'number' ? e.code : -1 }))
      })
    })
}

test('real git: merged, unpushed, changed files, ignored files, submodules and finished-without-PR each get their verdict', async () => {
  const home = await mkdtemp(PREFIX)
  dirs.push(home)
  const sh = realRun(home)
  const git = (cwd: string, ...args: string[]) => sh('/usr/bin/git', ['-C', cwd, '-c', 'protocol.file.allow=always', ...args], 30_000)
  const write = (path: string, text: string) => mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true }).then(() => writeFile(path, text, { flag: 'w' }))
  const remote = `${home}/remote.git`
  const sub = `${home}/sub.git`
  const main = `${home}/work/app`
  const ws = `${home}/orca/workspaces/app`
  await mkdir(remote, { recursive: true })
  await sh('/usr/bin/git', ['init', '-q', '--bare', '-b', 'dev', remote])
  await mkdir(sub, { recursive: true })
  await sh('/usr/bin/git', ['init', '-q', '-b', 'main', `${home}/subwork`])
  await write(`${home}/subwork/lib.txt`, 'lib')
  await git(`${home}/subwork`, 'add', '-A')
  await git(`${home}/subwork`, 'commit', '-q', '-m', 'lib')
  await sh('/usr/bin/git', ['clone', '-q', '--bare', `${home}/subwork`, sub])
  await sh('/usr/bin/git', ['clone', '-q', remote, main])
  await git(main, 'checkout', '-q', '-b', 'dev')
  await write(`${main}/.gitignore`, 'build/\ndesign/\n')
  await write(`${main}/a.txt`, 'a')
  await write(`${main}/design/same.txt`, 'abc')
  await write(`${main}/design/diff.txt`, 'abc')
  await git(main, 'add', '-A')
  await git(main, 'commit', '-q', '-m', 'init')
  await git(main, 'push', '-q', 'origin', 'dev')
  await git(main, 'remote', 'set-head', 'origin', '-a')
  const add = (branch: string, name: string) => git(main, 'worktree', 'add', '-q', '-b', branch, `${ws}/${name}`, 'dev')
  const commit = async (cwd: string, file: string, message: string) => {
    await write(`${cwd}/${file}`, message)
    await git(cwd, 'add', '-A')
    await git(cwd, 'commit', '-q', '-m', message)
  }

  // merged PR: the branch work is merged into dev and the remote branch is deleted
  await add('feature/merged', 'merged')
  await commit(`${ws}/merged`, 'm.txt', 'merged work')
  await git(`${ws}/merged`, 'push', '-q', 'origin', 'feature/merged')
  await git(main, 'merge', '-q', '--no-ff', '-m', 'merge feature/merged', 'feature/merged')
  await git(main, 'push', '-q', 'origin', 'dev')
  await git(main, 'push', '-q', 'origin', '--delete', 'feature/merged')
  // an unpushed commit added after the merged PR
  await add('feature/after', 'after')
  await commit(`${ws}/after`, 'x.txt', 'before merge')
  await git(`${ws}/after`, 'push', '-q', 'origin', 'feature/after')
  await git(main, 'merge', '-q', '--no-ff', '-m', 'merge feature/after', 'feature/after')
  await git(main, 'push', '-q', 'origin', 'dev')
  await git(main, 'push', '-q', 'origin', '--delete', 'feature/after')
  await commit(`${ws}/after`, 'y.txt', 'after merge')
  // an uncommitted change
  await add('feature/dirty', 'dirty')
  await write(`${ws}/dirty/a.txt`, 'changed')
  // a new file not added must show even if the user hides untracked files (status.showUntrackedFiles=no)
  await git(main, 'config', 'status.showUntrackedFiles', 'no')
  await add('feature/untracked', 'untracked')
  await write(`${ws}/untracked/precious.txt`, 'not added yet')
  // ignored files: build output and an identical draft pass, a different draft keeps it
  await add('feature/ignored', 'ignored')
  await write(`${ws}/ignored/build/out.bin`, 'binary')
  await write(`${ws}/ignored/design/same.txt`, 'abc')
  await write(`${ws}/ignored/design/diff.txt`, 'abd')
  // submodule
  await add('feature/sub', 'sub')
  await git(`${ws}/sub`, 'submodule', 'add', '-q', sub, 'libs/sub')
  await git(`${ws}/sub`, 'commit', '-q', '-m', 'add submodule')
  // finished without a PR (no own commits), and own commits without a PR
  await add('feature/empty', 'empty')
  await add('feature/own', 'own')
  await commit(`${ws}/own`, 'own.txt', 'own commit')
  await git(`${ws}/own`, 'push', '-q', 'origin', 'feature/own')
  // branches: an old merged branch and a new one
  await git(main, 'branch', 'feature/old-merged', 'dev')
  await git(main, 'branch', 'feature/same-as-dev', 'dev')

  const bin = `${home}/bin`
  await mkdir(bin, { recursive: true })
  const prs = [
    { number: 1, state: 'MERGED', headRefName: 'feature/merged', isCrossRepository: false },
    { number: 2, state: 'MERGED', headRefName: 'feature/after', isCrossRepository: false },
    { number: 3, state: 'CLOSED', headRefName: 'feature/dirty', isCrossRepository: false },
    { number: 4, state: 'MERGED', headRefName: 'feature/ignored', isCrossRepository: false },
    { number: 5, state: 'OPEN', headRefName: 'feature/own', isCrossRepository: false }
  ]
  await writeFile(`${bin}/gh`, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(prs)}\nJSON\n`, { flag: 'w' })
  await chmod(`${bin}/gh`, 0o755)

  const trees = ['merged', 'after', 'dirty', 'untracked', 'ignored', 'sub', 'empty', 'own'].map((n, i) => row(`${ws}/${n}`, `i${i}`, { branch: `refs/heads/feature/${n}`, repoId: 'r1' }))
  const ps = psOf(row(main, 'main0', { branch: 'refs/heads/dev', isMainWorktree: true }), ...trees)
  // The real origin is a bare repository in the temporary folder. Only this one line gives a GitHub-looking address (gh is a
  // fake executable and calls nowhere).
  const run: Runner = (file, args, ms) =>
    file === ORCA ? Promise.resolve(ps)
      : file === '/usr/sbin/lsof' ? Promise.resolve('')
      : args.slice(-3).join(' ') === 'remote get-url origin' ? Promise.resolve('git@github.com:o/app.git\n')
      : realRun(home)(file, args, ms)
  const d = discovery({ repos: [{ ...REPO, path: main }] })
  const facts = await collectFacts(run, d, signal(), { home, uid: 501, now: () => Date.now(), tmpRoot: `${home}/tmp`, gh: `${bin}/gh`, selfPid: null })
  const verdict = Object.fromEntries(facts.worktrees.map((w) => [w.branch, judgeWorktree(w)]))

  assert.deepEqual(verdict['dev'], { verdict: 'keep', reasons: ['space.keep.main'] })
  assert.deepEqual(verdict['feature/merged'], { verdict: 'remove', reasons: [] })
  assert.deepEqual(verdict['feature/after'], { verdict: 'keep', reasons: ['space.keep.unpushed'] })
  assert.deepEqual(verdict['feature/dirty'], { verdict: 'keep', reasons: ['space.keep.dirty'] })
  assert.equal(facts.worktrees.find((w) => w.branch === 'feature/untracked')!.porcelain, '?? precious.txt\n')
  assert.deepEqual(verdict['feature/untracked'].reasons.includes('space.keep.dirty'), true)
  assert.deepEqual(verdict['feature/ignored'], { verdict: 'keep', reasons: ['space.keep.ignored'], detail: 'design/diff.txt' })
  assert.ok(verdict['feature/sub'].reasons.includes('space.keep.submodules'))
  assert.deepEqual(verdict['feature/empty'], { verdict: 'remove', reasons: [] }) // finished without a PR
  assert.deepEqual(verdict['feature/own'], { verdict: 'keep', reasons: ['space.keep.openPr'] })

  const now = Date.now()
  const branches = Object.fromEntries(facts.branches.map((b) => [b.name, judgeBranch(b, now)]))
  assert.ok(branches['dev'].reasons.includes('space.keep.branchProtected'))
  assert.ok(branches['feature/merged'].reasons.includes('space.keep.branchCheckedOut'))
  // a just-made branch without a PR and under 6 hours stays; with a merged PR it can go regardless of age
  assert.ok(branches['feature/old-merged'].reasons.includes('space.keep.branchTooNew'))
  assert.equal(judgeBranch({ ...facts.branches.find((b) => b.name === 'feature/old-merged')!, pr: 'MERGED' }, now).verdict, 'remove')
  assert.equal(judgeBranch(facts.branches.find((b) => b.name === 'feature/old-merged')!, now + 7 * 3600 * 1000).verdict, 'remove')
  assert.ok(judgeBranch(facts.branches.find((b) => b.name === 'feature/own')!, now + 7 * 3600 * 1000).reasons.includes('space.keep.branchOnRemote'))
  assert.ok(facts.errors.length === 0, JSON.stringify(facts.errors.map((e) => e.source)))
})

test('collectFacts: blocked, waiting or unknown agent states count as working; only done does not', () => {
  const row2 = (state: unknown) => ({ workspaceKind: 'git', path: '/x/a', repoId: 'r', worktreeInstanceId: 'i1', agents: [{ state }] })
  const working = (state: unknown) => parseTrees(JSON.stringify({ ok: true, result: { worktrees: [row2(state)] } })).git[0].working
  assert.deepEqual(['working', 'blocked', 'waiting', 'idle', undefined].map(working), [true, true, true, true, true])
  assert.equal(working('done'), false)
  assert.throws(() => parseTrees(JSON.stringify({ ok: true, result: { worktrees: [], truncated: true } })))
})

test('collectFacts: the branch is read from the folder, not Orca\'s value, and a detached HEAD has no PR', async () => {
  const { root, paths } = await folders('wt/a', 'wt/b')
  const ghAnswer = JSON.stringify([{ number: 1, state: 'OPEN', headRefName: 'real/branch', isCrossRepository: false }])
  const f = fake((file, args, sub) => (sub === 'symbolic-ref -q HEAD' ? (args[1] === paths[0] ? 'refs/heads/real/branch\n' : exit(1)) : file === GH ? ghAnswer : undefined), psOf(row(paths[0], 'a', { branch: 'refs/heads/other' }), row(paths[1], 'b')))
  const [a, b] = (await collectFacts(f.run, discovery(), signal(), env(root))).worktrees
  assert.deepEqual([a.branch, a.pr, b.branch, b.pr], ['real/branch', 'OPEN', null, 'none'])
})

test('collectFacts: git takes no locks, sees new files and submodule changes, and counts only origin', async () => {
  const { root, paths } = await folders('wt/a')
  const f = fake(() => undefined, psOf(row(paths[0], 'i1')))
  await collectFacts(f.run, discovery(), signal(), env(root))
  const status = f.log.find((c) => c.includes('status'))!
  assert.deepEqual(status.slice(1), ['-C', paths[0], '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])
  assert.ok(f.log.some((c) => c.includes('--remotes=origin') && !c.includes('--remotes')))
  assert.ok(f.log.some((c) => c.join(' ').endsWith('fetch --prune --no-recurse-submodules origin')))
})

test('collectFacts: if the fetched origin differs from the address Orca knows (a fork setup), PRs are not trusted', async () => {
  const { root, paths } = await folders('wt/a')
  const f = fake((file, args, sub) => (sub === 'remote get-url origin' ? 'git@github.com:someone-else/app.git\n' : undefined), psOf(row(paths[0], 'i1')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  assert.equal(facts.worktrees[0].pr, 'unknown')
  assert.equal(calls(f, GH).length, 0)
})

test('collectFacts: aborting mid-read distrusts what was read and keeps it as timed out', async () => {
  const { root, paths } = await folders('wt/a')
  const controller = new AbortController()
  const f = fake((file, args, sub) => {
    if (sub.startsWith('ls-files')) {
      controller.abort()
      return ''
    }
    return undefined
  }, psOf(row(paths[0], 'i1')))
  const w = (await collectFacts(f.run, discovery(), controller.signal, env(root))).worktrees[0]
  assert.equal(w.timedOut, true)
  assert.equal(w.uniqueIgnored, null)
  assert.equal(judgeWorktree(w).verdict, 'keep')
  assert.ok(judgeWorktree(w).reasons.includes('space.keep.timedOut'))
})

test('collectFacts: open file paths match the folder despite resolved links, case or Hangul forms', async () => {
  const { root, paths } = await folders('wt/a', 'wt/b')
  const f = fake((file) => (file === '/usr/sbin/lsof' ? `p1\nn/private${paths[0]}/src/x.ts\nn${paths[1].toUpperCase()}/y\n` : undefined), psOf(row(paths[0], 'a'), row(paths[1], 'b')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  assert.deepEqual(facts.worktrees.map((w) => w.liveCwd), [true, true])
})

test('collectFacts: the open file list is complete only if it includes this worker, with network name lookup off', async () => {
  const { root, paths } = await folders('wt/a')
  const seen: string[][] = []
  const f = fake((file, args) => (file === '/usr/sbin/lsof' ? (seen.push([...args]), `p${process.pid}\nn/dev/null\n`) : undefined), psOf(row(paths[0], 'i1')))
  const ok = await collectFacts(f.run, discovery(), signal(), env(root, { selfPid: process.pid }))
  assert.equal(ok.worktrees[0].liveCwd, false)
  assert.deepEqual(seen[0].slice(0, 2), ['-n', '-P'])
  // without itself in the list (a partial result) it is unknown
  const half = fake((file) => (file === '/usr/sbin/lsof' ? 'p1\nn/dev/null\n' : undefined), psOf(row(paths[0], 'i1')))
  const part = await collectFacts(half.run, discovery(), signal(), env(root, { selfPid: process.pid }))
  assert.equal(part.worktrees[0].liveCwd, null)
  assert.equal(judgeWorktree(part.worktrees[0]).verdict, 'keep')
})

test('collectFacts: SSH alias, port or www variants of the same repository trust PRs; another repository does not', async () => {
  const { root, paths } = await folders('wt/a')
  const check = async (origin: string) => (await collectFacts(fake((file, args, sub) => (sub === 'remote get-url origin' ? `${origin}\n` : undefined), psOf(row(paths[0], 'i1'))).run, discovery(), signal(), env(root))).worktrees[0].pr
  for (const origin of ['git@github-work:o/app.git', 'ssh://git@github.com:22/o/app.git', 'https://www.github.com/o/app']) assert.equal(await check(origin), 'none', origin)
  for (const origin of ['git@github.com:someone/app.git', 'git@github.com:o/other.git', 'garbage', 'git@gitlab.com:o/app.git', 'https://git.corp.example/o/app', 'http://localhost:3000/o/app', 'git@github.com-mirror.corp.example:o/app.git']) assert.equal(await check(origin), 'unknown', origin)
})

test('collectFacts: failing only to read bot names does not make temp folders unknown (paths come from disk)', async () => {
  const { root } = await folders('tmp/claude-501/-old-two')
  const now = 1_800_000_000_000
  const old = (now - 3 * 3600 * 1000) / 1000
  await utimes(`${root}/tmp/claude-501/-old-two`, old, old)
  const botList = await collectFacts(fake(() => undefined, psOf()).run, discovery({ errors: [{ source: 'common.source.botList', failure: new Error('x') }] }), signal(), env(root, { now: () => now }))
  assert.equal(botList.tmps[0].live, false)
  const folderRead = await collectFacts(fake(() => undefined, psOf()).run, discovery({ errors: [{ source: 'common.source.botList', failure: new ReadFailure('err.store.folderRead') }] }), signal(), env(root, { now: () => now }))
  assert.equal(folderRead.tmps[0].live, null)
})

test('collectFacts: if the Orca list is unreadable, whether temp folders are live is unknown and they are kept', async () => {
  const { root } = await folders('tmp/claude-501/-old-one')
  const now = 1_800_000_000_000
  const old = (now - 3 * 3600 * 1000) / 1000
  await utimes(`${root}/tmp/claude-501/-old-one`, old, old)
  const broken = await collectFacts(fake(() => undefined, 'not json').run, discovery(), signal(), env(root, { now: () => now }))
  assert.equal(broken.tmps[0].live, null)
  assert.deepEqual(judgeTmp(broken.tmps[0], now).reasons, ['space.keep.unknown'])
  const fine = await collectFacts(fake(() => undefined, psOf()).run, discovery(), signal(), env(root, { now: () => now }))
  assert.equal(fine.tmps[0].live, false)
  // the same for other read errors such as the repository list
  const partial = await collectFacts(fake(() => undefined, psOf()).run, discovery({ errors: [{ source: 'common.source.repoList', failure: new Error('x') }] }), signal(), env(root, { now: () => now }))
  assert.equal(partial.tmps[0].live, null)
})

test('collectFacts: temp folders of sessions in folders Orca does not know, and of NFD Hangul paths, count as live', async () => {
  const { root } = await folders('tmp/claude-501/-nonexistent-elsewhere-proj-src', 'tmp/claude-501/-nonexistent-------')
  const now = 1_800_000_000_000
  const old = (now - 3 * 3600 * 1000) / 1000
  for (const name of ['-nonexistent-elsewhere-proj-src', '-nonexistent-------']) await utimes(`${root}/tmp/claude-501/${name}`, old, old)
  const korean = '/nonexistent/한글'.normalize('NFC')
  const f = fake((file) => (file === '/usr/sbin/lsof' ? 'p1\nn/nonexistent/elsewhere/proj/src\n' : undefined), psOf(row(korean, 'k')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root, { now: () => now }))
  // NFC Hangul gives -- and NFD ------, so both count as live
  assert.deepEqual(facts.tmps.map((t) => t.live), [true, true])
})

test('collectFacts: without git\'s work folder list (worktree list fails) a branch\'s checkout is unknown', async () => {
  const { root } = await folders()
  const f = fake((file, args, sub) => (sub === 'worktree list --porcelain' ? exit(128) : undefined), psOf())
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  assert.ok(facts.branches.length > 0 && facts.branches.every((b) => b.checkedOut === null))
  assert.ok(facts.branches.every((b) => judgeBranch(b, 1_800_000_000_000).reasons.includes('space.keep.unknown')))
})

test('collectFacts: a failed fetch leaves whether a branch is on the remote unknown', async () => {
  const { root } = await folders()
  const f = fake((file, args, sub) => (sub.startsWith('fetch --prune') ? exit(128) : undefined), psOf())
  const facts = await collectFacts(f.run, discovery(), signal(), env(root))
  assert.ok(facts.branches.every((b) => b.onRemote === null))
})

test('the test\'s own condition: real git reads no config files and works only inside a temporary HOME', async () => {
  const home = await mkdtemp(PREFIX)
  dirs.push(home)
  assert.ok(home.startsWith(tmpdir()))
  assert.ok(GIT_ENV(home).HOME === home && GIT_ENV(home).GIT_CONFIG_GLOBAL === '/dev/null' && GIT_ENV(home).GIT_CONFIG_SYSTEM === '/dev/null')
})

// ───────────── why something could not be read ─────────────

const caused = (cause: 'noRepo' | 'auth' | 'network' | null, code = 1) => new ReadFailure('err.read.exitCode', { code }, cause)
const errorsOf = (facts: { errors: { source: string; repo?: string; why?: { key: string; vars?: unknown } }[] }, source: string) =>
  facts.errors.filter((e) => e.source === source).map((e) => [e.repo, e.why?.key, e.why?.vars])

test('whyOf: timeout, category, exit code and the rest map to fixed keys; no text is built', () => {
  assert.deepEqual(whyOf(new ReadFailure('err.read.timeout', { n: 5 })), { key: 'space.why.timeout', vars: { n: 5 } })
  assert.deepEqual(whyOf(caused('noRepo')), { key: 'space.why.noRepo' })
  assert.deepEqual(whyOf(caused('auth', 128)), { key: 'space.why.auth' })
  assert.deepEqual(whyOf(caused('network')), { key: 'space.why.network' })
  assert.deepEqual(whyOf(caused(null, 128)), { key: 'space.why.exit', vars: { code: 128 } })
  assert.deepEqual(whyOf(new ReadFailure('err.read.exitNone')), { key: 'space.why.other' })
  // a non-numeric exit code (executable not found, ENOENT) gets no number field
  assert.deepEqual(whyOf(new ReadFailure('err.read.exitCode', { code: 'ENOENT' })), { key: 'space.why.other' })
  assert.deepEqual(whyOf(new Error('boom /Users/u/secret')), { key: 'space.why.other' })
  assert.deepEqual(whyOf(null), { key: 'space.why.other' })
})

test('prRead: gives the reason (no gh, no repository, sign-in, timeout, truncated, broken answer)', async () => {
  const list = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ number: i, state: 'MERGED', headRefName: `b${i}`, isCrossRepository: false })))
  const why = async (answer: string | Error, gh: string | null = GH) => (await prRead(ghRun(answer).run, 'o/a', gh)).why
  assert.equal((await prRead(ghRun(list(3)).run, 'o/a', GH)).why, null)
  assert.deepEqual(await why('[]', null), { key: 'space.why.ghMissing' })
  assert.deepEqual(await why(caused('noRepo')), { key: 'space.why.noRepo' })
  assert.deepEqual(await why(caused('auth')), { key: 'space.why.auth' })
  assert.deepEqual(await why(new ReadFailure('err.read.timeout', { n: 30 })), { key: 'space.why.timeout', vars: { n: 30 } })
  assert.deepEqual(await why(list(2000)), { key: 'space.why.prLimit', vars: { n: 2000 } })
  assert.equal(await why(list(1999)), null)
  for (const bad of ['not json', '{"a":1}', '[1]', '[{"headRefName":"x","state":"DRAFT"}]']) assert.deepEqual(await why(bad), { key: 'space.why.badAnswer' }, bad)
  assert.deepEqual(await why(exit(1)), { key: 'space.why.exit', vars: { code: 1 } })
  // an odd name is unknown without calling gh
  const f = ghRun('[]')
  assert.deepEqual(await prRead(f.run, 'a b/c', GH), { prs: 'unknown', why: { key: 'space.why.other' } })
  assert.equal(f.seen.length, 0)
})

test('collectFacts: a plain-folder repository (not git) calls no git, gh or fetch and has no error, but stays protected', async () => {
  const { root, paths } = await folders('wt/a')
  const plain = { id: 'r2', name: 'Notes', path: '/nonexistent/main/notes', color: null, remote: null, folder: true }
  const f = fake(() => undefined, psOf(row(paths[0], 'i1')))
  const facts = await collectFacts(f.run, discovery({ repos: [REPO, plain] }), signal(), env(root))
  assert.deepEqual(f.log.filter((c) => c.includes(plain.path)), [])
  assert.deepEqual(facts.errors, [])
  assert.ok(facts.repoPaths.includes(plain.path))
  assert.deepEqual(facts.branches.filter((b) => b.repoId === 'r2'), [])
  // an ordinary repository where git really fails still reports an error (128 is not swallowed)
  const broken = fake((file, args, sub) => (sub === 'worktree list --porcelain' ? exit(128) : undefined), psOf(row(paths[0], 'i1')))
  assert.deepEqual(errorsOf(await collectFacts(broken.run, discovery(), signal(), env(root)), 'space.source.git'), [['app', 'space.why.exit', { code: 128 }]])
})

test('collectFacts: a failed fetch attaches repository name and reason (not found, sign-in, network, timeout, exit code)', async () => {
  const { root, paths } = await folders('wt/a')
  const cases: [Error, string, unknown][] = [
    [caused('noRepo', 128), 'space.why.noRepo', undefined], [caused('auth', 128), 'space.why.auth', undefined], [caused('network', 128), 'space.why.network', undefined],
    [new ReadFailure('err.read.timeout', { n: 60 }), 'space.why.timeout', { n: 60 }], [caused(null, 128), 'space.why.exit', { code: 128 }]
  ]
  for (const [failure, key, vars] of cases) {
    const f = fake((file, args, sub) => (sub.startsWith('fetch --prune') ? failure : undefined), psOf(row(paths[0], 'i1')))
    const facts = await collectFacts(f.run, discovery(), signal(), env(root))
    assert.deepEqual(errorsOf(facts, 'space.source.fetch'), [['app', key, vars]], key)
  }
})

test('collectFacts: gh errors carry reasons too; not GitHub or differing from origin gives that reason without calling gh', async () => {
  const { root, paths } = await folders('wt/a')
  const ghFail = fake((file) => (file === GH ? caused('noRepo') : undefined), psOf(row(paths[0], 'i1')))
  assert.deepEqual(errorsOf(await collectFacts(ghFail.run, discovery(), signal(), env(root)), 'space.source.gh'), [['app', 'space.why.noRepo', undefined]])
  const noGh = fake(() => undefined, psOf(row(paths[0], 'i1')))
  assert.deepEqual(errorsOf(await collectFacts(noGh.run, discovery(), signal(), env(root, { gh: null })), 'space.source.gh'), [['app', 'space.why.ghMissing', undefined]])
  const gitlab = fake(() => undefined, psOf(row(paths[0], 'i1')))
  assert.deepEqual(errorsOf(await collectFacts(gitlab.run, discovery({ repos: [{ ...REPO, remote: 'gitlab.com/o/app' }] }), signal(), env(root)), 'space.source.gh'), [['app', 'space.why.notGithub', undefined]])
  const other = fake((file, args, sub) => (sub === 'remote get-url origin' ? 'git@github.com:someone/else.git\n' : undefined), psOf(row(paths[0], 'i1')))
  assert.deepEqual(errorsOf(await collectFacts(other.run, discovery(), signal(), env(root)), 'space.source.gh'), [['app', 'space.why.remoteDiffers', undefined]])
  assert.equal(calls(gitlab, GH).length + calls(other, GH).length, 0)
  const full = fake((file) => (file === GH ? JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ number: i, state: 'MERGED', headRefName: `b${i}`, isCrossRepository: false }))) : undefined), psOf(row(paths[0], 'i1')))
  assert.deepEqual(errorsOf(await collectFacts(full.run, discovery(), signal(), env(root)), 'space.source.gh'), [['app', 'space.why.prLimit', { n: 2000 }]])
})

test('collectFacts: git failing while reading finished branches also names repository and reason, one line per repository', async () => {
  const { root, paths } = await folders('wt/a', 'wt/b', 'wt/c')
  const f = fake((file, args, sub) => (sub.startsWith('for-each-ref --format=%(refname)%09') ? caused(null, 128) : sub.startsWith('fetch --prune') ? caused('noRepo', 128) : undefined), psOf(row(paths[0], 'i1'), row(paths[1], 'i2'), row(paths[2], 'i3')))
  const facts = await collectFacts(f.run, discovery(), signal(), env(root, { parallel: 3 }))
  assert.deepEqual(errorsOf(facts, 'space.source.git'), [['app', 'space.why.exit', { code: 128 }]])
  assert.deepEqual(errorsOf(facts, 'space.source.fetch'), [['app', 'space.why.noRepo', undefined]])
  assert.equal(f.log.filter((c) => c.includes('fetch')).length, 1)
})

// ───────────── Finder's .DS_Store, parallel repository reads ─────────────

test('collectFacts: Finder\'s .DS_Store and the folder time it changes do not make a temp folder new; real changes count', async () => {
  const now = 1_800_000_000_000
  const old = (now - 5 * 3600 * 1000) / 1000
  const recent = (now - 60 * 1000) / 1000
  const dir = (root: string, name: string) => `${root}/tmp/claude-501/${name}`
  const { root } = await folders('tmp/claude-501/-nonexistent-ds', 'tmp/claude-501/-nonexistent-ds-real', 'tmp/claude-501/-nonexistent-ds-gone', 'tmp/claude-501/-nonexistent-plain')
  // 1) the file is old and only .DS_Store and the folder time are recent: not new
  await writeFile(`${dir(root, '-nonexistent-ds')}/file.txt`, 'x', { flag: 'w' })
  await utimes(`${dir(root, '-nonexistent-ds')}/file.txt`, old, old)
  await writeFile(`${dir(root, '-nonexistent-ds')}/.DS_Store`, 'x', { flag: 'w' })
  await utimes(`${dir(root, '-nonexistent-ds')}/.DS_Store`, recent, recent)
  await utimes(dir(root, '-nonexistent-ds'), recent, recent)
  // 2) with .DS_Store, another file changed recently: new
  await writeFile(`${dir(root, '-nonexistent-ds-real')}/file.txt`, 'x', { flag: 'w' })
  await utimes(`${dir(root, '-nonexistent-ds-real')}/file.txt`, recent, recent)
  await writeFile(`${dir(root, '-nonexistent-ds-real')}/.DS_Store`, 'x', { flag: 'w' })
  await utimes(`${dir(root, '-nonexistent-ds-real')}/.DS_Store`, old, old)
  await utimes(dir(root, '-nonexistent-ds-real'), old, old)
  // 3) .DS_Store is old but the folder time is recent (something was removed): the folder time is not due to .DS_Store, so it counts
  await writeFile(`${dir(root, '-nonexistent-ds-gone')}/.DS_Store`, 'x', { flag: 'w' })
  await utimes(`${dir(root, '-nonexistent-ds-gone')}/.DS_Store`, old, old)
  await utimes(dir(root, '-nonexistent-ds-gone'), recent, recent)
  // 4) without .DS_Store the folder time counts as is
  await utimes(dir(root, '-nonexistent-plain'), recent, recent)
  const facts = await collectFacts(fake(() => undefined, psOf()).run, discovery(), signal(), env(root, { now: () => now }))
  const verdict = (name: string) => judgeTmp(facts.tmps.find((x) => x.name === name)!, now).reasons
  assert.deepEqual(verdict('-nonexistent-ds'), [])
  assert.deepEqual(verdict('-nonexistent-ds-real'), ['space.keep.tmpYoung'])
  assert.deepEqual(verdict('-nonexistent-ds-gone'), ['space.keep.tmpYoung'])
  assert.deepEqual(verdict('-nonexistent-plain'), ['space.keep.tmpYoung'])
})

test('collectFacts: git status text is kept even with .DS_Store (so nothing a real removal would refuse is called removable); the verdict tells the reason', async () => {
  const { root, paths } = await folders('wt/a')
  const porcelain = async (text: string) => {
    const f = fake((file, args, sub) => (sub.startsWith('status --porcelain') ? text : undefined), psOf(row(paths[0], 'i1')))
    return (await collectFacts(f.run, discovery(), signal(), env(root))).worktrees[0].porcelain
  }
  assert.equal(await porcelain('?? .DS_Store\n'), '?? .DS_Store\n')
  assert.equal(await porcelain('?? .DS_Store\n?? src/.DS_Store\n'), '?? .DS_Store\n?? src/.DS_Store\n')
  assert.equal(await porcelain('?? .DS_Store\n?? notes.txt\n'), '?? .DS_Store\n?? notes.txt\n')
  assert.equal(await porcelain(' M .DS_Store\n'), ' M .DS_Store\n')
  assert.equal(await porcelain(''), '')
})

test('collectFacts: repository reads without work folders also start up to four in parallel (so previews do not wait one per repository)', async () => {
  const { root } = await folders('x')
  const repos = Array.from({ length: 9 }, (_, i) => ({ id: `r${i}`, name: `app${i}`, path: `/nonexistent/main/app${i}`, color: null, remote: `github.com/o/app${i}` }))
  let now = 0
  let peak = 0
  const f = fake((file, args, sub) => (sub === 'remote get-url origin' ? `git@github.com:o/${String(args[1]).split('/').pop()}.git\n` : undefined), psOf())
  const inner = f.run
  const run: Runner = async (file, args, ms) => {
    if (file !== GH) return inner(file, args, ms)
    now++
    peak = Math.max(peak, now)
    await new Promise((resolve) => setTimeout(resolve, 15))
    now--
    return inner(file, args, ms)
  }
  const facts = await collectFacts(run, discovery({ repos }), signal(), env(root, { fetch: false }))
  assert.equal(facts.branches.length > 0, true)
  assert.ok(peak > 1 && peak <= 4, `gh calls at once: ${peak}`)
  assert.equal(facts.errors.length, 0)
})

test('collectFacts: a folder named .DS_Store has its inner file times counted (only regular files are skipped)', async () => {
  const now = 1_800_000_000_000
  const recent = (now - 60 * 1000) / 1000
  const old = (now - 5 * 3600 * 1000) / 1000
  const { root } = await folders('tmp/claude-501/-nonexistent-dsdir/.DS_Store')
  const dir = `${root}/tmp/claude-501/-nonexistent-dsdir`
  await writeFile(`${dir}/.DS_Store/inner.txt`, 'x', { flag: 'w' })
  await utimes(`${dir}/.DS_Store/inner.txt`, recent, recent)
  for (const p of ['/.DS_Store', '']) await utimes(`${dir}${p}`, old, old)
  const facts = await collectFacts(fake(() => undefined, psOf()).run, discovery(), signal(), env(root, { now: () => now }))
  assert.deepEqual(judgeTmp(facts.tmps[0], now).reasons, ['space.keep.tmpYoung'])
})
