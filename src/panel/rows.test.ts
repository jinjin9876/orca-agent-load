import { assert, test } from 'orca/testing'
import { DISCOVERY, HOME, NOW, psLine } from '../fixtures/samples'
import { buildJobs, createPlaces, findOwners, type World } from '../owners'
import type { Job } from '../protocol'
import { parsePs, type ProgressFile } from '../read'
import { createFollow } from './rows'

const T = NOW / 1000
const CWD = `${HOME}/orca/workspaces/demo-grid/reef`
type Line = { pid: number; ppid?: number; cpu?: number; age?: string; script?: string }

/** A job list built with the worker's real calculation (buildJobs). Every process is node and ran for 40 minutes. */
function jobsOf(lines: Line[], progress: ProgressFile[] = []): Job[] {
  const w: World = {
    lang: 'ko', now: NOW, home: HOME, progress,
    procs: parsePs(lines.map(({ pid, ppid = 9000, age = '40:00', script = 'gen/make.js' }) => psLine({ pid, ppid, age, name: 'node', command: `node ${script}` })).join('\n')),
    cwds: new Map(lines.map((l) => [l.pid, CWD])),
    cpu: new Map(lines.map((l) => [l.pid, l.cpu ?? 1])),
    own: new Map(lines.map((l) => [l.pid, l.cpu ?? 1])),
    gpu: null, worktrees: [], projectBots: {}, discovery: DISCOVERY, remotes: new Map(), simulators: new Map(), log: [], unassigned: 0
  }
  const places = createPlaces(w)
  return buildJobs(w, findOwners(w, places), places)
}
/** Progress left `ago` seconds ago; past 1800 seconds it drops. */
const report = (pid: number, title: string, ago = 60, done = 3): ProgressFile => ({ project: 'demo-grid', title, done, total: 500, unit: '개', pid, updatedAt: T - ago })
const OLD = 1801

/** The Jobs tab as a person sees it; expanding and collapsing as in main.ts. */
function panel() {
  const follow = createFollow()
  let open: string[] = []
  let rows: Job[] = []
  const at = (title: string) => {
    const found = rows.filter((j) => j.title === title)
    assert.equal(found.length, 1, `'${title}' matched ${found.length} rows: ${rows.map((j) => j.title)}`)
    return found[0]
  }
  return {
    read(lines: Line[], progress: ProgressFile[] = []) {
      rows = follow(jobsOf(lines, progress))
      assert.equal(new Set(rows.map((j) => j.id)).size, rows.length, 'duplicate id on one screen')
      return rows
    },
    press(title: string) {
      const { id } = at(title)
      open = open.includes(id) ? open.filter((x) => x !== id) : [...open, id]
    },
    id: (title: string) => at(title).id,
    /** titles of expanded rows */
    opened: () => rows.filter((j) => open.includes(j.id)).map((j) => j.title)
  }
}

const MAKE = 'gen/make'

test('an expanded process row stays expanded with the same id as progress attaches, CPU moves and it drops after 30 minutes unchanged', () => {
  for (const [name, lines] of [
    ['reports itself', (cpu: number): Line[] => [{ pid: 11, cpu }]],
    ['parent reports, child works', (cpu: number): Line[] => [{ pid: 11, cpu: 0, script: 'all.js' }, { pid: 12, ppid: 11, cpu }]],
    ['detached to launchd', (cpu: number): Line[] => [{ pid: 11, ppid: 1, cpu }]]
  ] as const) {
    const p = panel()
    p.read(lines(1))
    p.press(MAKE)
    const id = p.id(MAKE)
    for (const [cpu, ago, title] of [[1, 60, '만들기'], [0.1, 60, '만들기'], [1, 1800, '만들기'], [1, OLD, MAKE], [1, 5, '만들기']] as const) {
      p.read(lines(cpu), [report(11, '만들기', ago)])
      assert.deepEqual([p.opened(), p.id(title)], [[title], id], `${name}: CPU ${cpu}, ${ago} s ago`)
    }
    // the same after removing the file
    p.read(lines(1))
    assert.deepEqual([p.opened(), p.id(MAKE)], [[MAKE], id], name)
  }
})

test('a row first seen through progress keeps its id while it becomes a long row until progress drops', () => {
  const p = panel()
  p.read([{ pid: 11, age: '05:00' }], [report(11, '만들기')])
  p.press('만들기')
  const id = p.id('만들기')
  p.read([{ pid: 11 }], [report(11, '만들기')])
  assert.equal(p.id('만들기'), id)
  p.read([{ pid: 11 }], [report(11, '만들기', OLD)])
  assert.deepEqual([p.opened(), p.id(MAKE)], [[MAKE], id])
  p.read([{ pid: 11 }], [report(11, '만들기')])
  assert.deepEqual([p.opened(), p.id('만들기')], [['만들기'], id])
})

test('a collapsed row does not reopen by itself when progress attaches or drops', () => {
  const on = [report(11, '만들기')]
  // collapse while progress is attached then it drops, collapse while dropped then it attaches again
  for (const [first, second] of [[[], on], [on, []]]) {
    const p = panel()
    const read = (files: ProgressFile[]) => (p.read([{ pid: 11 }], files), files.length ? '만들기' : MAKE)
    p.press(read(first))
    p.press(read(second))
    assert.deepEqual(p.opened(), [])
    for (const files of [first, second, first, second]) {
      read(files)
      assert.deepEqual(p.opened(), [])
    }
  }
})

test('two with the same parent each reporting progress do not swap contents between reads', () => {
  const p = panel()
  const two = [{ pid: 11 }, { pid: 12 }]
  p.read(two, [report(11, '가', 20), report(12, '나', 10)])
  p.press('가')
  const ids = [p.id('가'), p.id('나')]
  const cpu = p.read(two, [report(11, '가', 20), report(12, '나', 10)]).map((j) => [j.title, j.detail.cpu])
  for (let i = 0; i < 6; i++) {
    const files = [report(11, '가', i % 2 ? 1 : 9, i), report(12, '나', i % 2 ? 9 : 1, i)]
    // also try another read order of the files
    const rows = p.read(two, i % 3 ? files : files.reverse())
    assert.deepEqual([p.id('가'), p.id('나'), p.opened()], [...ids, ['가']])
    assert.deepEqual(rows.map((j) => [j.title, j.detail.cpu]), cpu)
  }
})

test('when later progress takes the long row, the expanded row follows the progress being watched', () => {
  const p = panel()
  const two = [{ pid: 11 }, { pid: 12 }]
  p.read(two, [report(12, '나')])
  p.press('나')
  const id = p.id('나')
  p.read(two, [report(12, '나'), report(11, '가')])
  assert.deepEqual([p.id('나'), p.opened()], [id, ['나']])
})

test('the expanded row does not change as the reporting process hovers around 0.2 cores', () => {
  const p = panel()
  const at = (cpu: number): Line[] => [{ pid: 11, cpu, script: 'all.js' }, { pid: 12, ppid: 11 }]
  p.read(at(0))
  p.press(MAKE)
  const files = [report(11, '만들기')]
  for (const cpu of [0.1, 0.2, 0.19, 0.3, 0.1]) {
    p.read(at(cpu), files)
    assert.deepEqual(p.opened(), ['만들기'], String(cpu))
  }
  // even as the child's row comes and goes, that row is always the same one
  p.read(at(0.3), files)
  p.press(MAKE)
  const id = p.id(MAKE)
  p.read(at(0.1), files)
  p.read(at(0.3), files)
  assert.deepEqual([p.id(MAKE), p.opened().sort()], [id, [MAKE, '만들기'].sort()])
})

test('parent and child each reporting progress stay on their own rows as the parent\'s CPU moves', () => {
  const p = panel()
  const at = (cpu: number): Line[] => [{ pid: 11, cpu, age: '50:00', script: 'all.js' }, { pid: 12, ppid: 11 }]
  const both = (ago: number) => [report(11, '전체'), report(12, '만들기', ago)]
  p.read(at(0.3), both(60))
  p.press('만들기')
  const id = p.id('만들기')
  for (const cpu of [0.1, 0.3, 0.1]) {
    const rows = p.read(at(cpu), both(60))
    assert.deepEqual([p.id('만들기'), p.opened()], [id, ['만들기']])
    assert.deepEqual(rows.map((j) => [j.title, (NOW - j.since) / 60000]), [['전체', 50], ['만들기', 40]])
  }
  // only the child's progress drops
  p.read(at(0.3), both(OLD))
  assert.deepEqual([p.id(MAKE), p.opened()], [id, [MAKE]])
})

test('after expanding a finished job, a new job later run by the same parent appears collapsed', () => {
  const [old, young] = [report(11, '가'), report(99, '나')]
  const rest = { pid: 12, cpu: 0 }
  for (const gap of [0, 1, 3]) {
    for (const [name, first, then, more] of [
      ['both report', [old], [young], []],
      ['only the later one reports', [], [young], []],
      ['only the earlier one reports', [old], [], []],
      ['neither reports', [], [], []],
      ['an idle sibling remains', [old], [young], [rest]],
      ['an idle sibling remains, no progress', [], [], [rest]]
    ] as const) {
      const p = panel()
      // progress can also attach after the row was first seen as long
      p.read([{ pid: 11 }, ...more])
      const [row] = p.read([{ pid: 11 }, ...more], [...first])
      p.press(row.title)
      for (let i = 0; i < gap; i++) p.read([...more])
      p.read([{ pid: 99 }, ...more], [...then])
      assert.deepEqual(p.opened(), [], `${name}, ${gap} reads in between`)
      // the new row also stays once expanded
      const [next] = p.read([{ pid: 99 }, ...more], [...then])
      p.press(next.title)
      p.read([{ pid: 99, cpu: 0 }, ...more])
      p.read([{ pid: 99 }, ...more], [young])
      assert.deepEqual(p.opened(), ['나'], name)
    }
  }
})

test('while any sibling that was ever in the row lives, it stays expanded even if another ends during a pause', () => {
  const p = panel()
  p.read([{ pid: 11 }, { pid: 12 }])
  p.press(`${MAKE} 2개`)
  p.read([{ pid: 11 }, { pid: 12, cpu: 0.1 }])
  p.read([{ pid: 12, cpu: 0.1 }])
  p.read([{ pid: 12 }])
  assert.deepEqual(p.opened(), [MAKE])
})

test('a sibling dropped from the row for low CPU is still the same group', () => {
  const p = panel()
  p.read([{ pid: 11, age: '05:00' }, { pid: 12, cpu: 0 }], [report(11, '가')])
  p.press('가')
  p.read([{ pid: 11 }, { pid: 12, cpu: 0 }], [report(11, '가')])
  // progress drops, and this time only the sibling uses CPU
  p.read([{ pid: 11, cpu: 0 }, { pid: 12 }], [report(11, '가', OLD)])
  assert.deepEqual(p.opened(), [MAKE])
})

test('if the watched row takes over another progress, it stays expanded when the earlier progress returns', () => {
  const p = panel()
  const two = [{ pid: 11 }, { pid: 12 }]
  p.read(two, [report(11, '가')])
  p.press('가')
  p.read(two, [report(11, '가', OLD)])
  assert.deepEqual(p.opened(), [`${MAKE} 2개`])
  p.read(two, [report(11, '가', OLD), report(12, '나')])
  assert.deepEqual(p.opened(), ['나'])
  p.read(two, [report(11, '가'), report(12, '나')])
  assert.deepEqual(p.opened(), ['나'])
})

test('overlapping progress files give one row with the newest value, still expanded', () => {
  const p = panel()
  p.read([{ pid: 11 }])
  p.press(MAKE)
  const stale = { ...report(11, '만들기', 900, 1), project: '-' }
  for (const cpu of [1, 0.1]) {
    for (let done = 10; done < 13; done++) {
      const files = [stale, report(11, '만들기', 5, done)]
      for (const list of [files, files.slice().reverse()]) {
        const rows = p.read([{ pid: 11, cpu }], list)
        assert.deepEqual([rows.length, rows[0].progress!.done, p.opened()], [1, done, ['만들기']])
      }
    }
  }
})

test('still expanded after a moment of reading nothing', () => {
  const on = [report(11, '만들기')]
  for (const [before, after, title] of [[[], on, '만들기'], [on, [], MAKE], [on, on, '만들기']] as const) {
    const p = panel()
    p.read([{ pid: 11, age: '05:00' }], on)
    p.read([{ pid: 11 }], [...before])
    p.press(before.length ? '만들기' : MAKE)
    p.read([])
    p.read([])
    p.read([{ pid: 11 }], [...after])
    assert.deepEqual(p.opened(), [title])
  }
})

test('two panels remember separately and do not modify the received values', () => {
  const [a, b] = [createFollow(), createFollow()]
  const plain = jobsOf([{ pid: 11 }])
  const both = jobsOf([{ pid: 11 }], [report(11, '만들기')])
  const copy = JSON.stringify([plain, both])
  const id = a(plain)[0].id
  assert.equal(a(both)[0].id, id)
  // a panel opened later knows no history and uses the id it first saw
  const other = b(both)[0].id
  assert.equal(b(plain)[0].id, other)
  // the same on receiving the same value again
  assert.deepEqual([a(both)[0].id, a(both)[0].id, a(plain)[0].id], [id, id, id])
  assert.equal(JSON.stringify([plain, both]), copy)
})

test('ids of agent and unattended-run rows are unchanged', () => {
  const [job] = jobsOf([{ pid: 11 }])
  const list = ['agent:/a:tab:1', 'auto:7', 'agent:/a:tab:2'].map((id) => ({ ...job, id }))
  const follow = createFollow()
  assert.deepEqual(follow(list), list)
  assert.deepEqual(follow([...list].reverse()).map((j) => j.id), list.map((j) => j.id).reverse())
})

/** random numbers in the same order every run */
function dice(seed: number) {
  return (n: number) => (seed = (seed * 48271) % 2147483647) % n
}

test('one progress-reporting job read, pressed and unread in any order expands and collapses only on a press', () => {
  const random = dice(3)
  for (let round = 0; round < 200; round++) {
    const p = panel()
    const lines = (cpu: number): Line[] => (round % 2 ? [{ pid: 11, cpu: 0, script: 'all.js' }, { pid: 12, ppid: 11, cpu }] : [{ pid: 11, cpu }])
    let open = false
    // The long row and the progress must be seen together once to know they are the same job.
    p.read(lines(1), [report(11, '만들기')])
    for (let step = 0; step < 40; step++) {
      const files = [report(11, '만들기', random(2) ? 60 : OLD), report(11, '만들기', random(3000), 1)].filter(() => random(4) > 0)
      const rows = p.read(random(8) ? lines(random(3) ? 1 : 0.1) : [], files)
      assert.ok(rows.length <= 1)
      if (!rows.length) continue
      assert.equal(p.opened().length > 0, open, `round ${round}, step ${step}`)
      if (!random(4)) {
        p.press(rows[0].title)
        open = !open
      }
    }
  }
})

test('mixing many progresses never duplicates ids on a screen, and rows seen continuously keep their id', () => {
  const random = dice(7)
  for (let round = 0; round < 300; round++) {
    const follow = createFollow()
    let before: { raw: Job; id: string }[] = []
    for (let step = 0; step < 25; step++) {
      const lines: Line[] = [
        { pid: 11, cpu: random(3) * 0.15, script: 'all.js' }, { pid: 12, ppid: 11, cpu: random(2) }, { pid: 13, ppid: 11, cpu: random(2) },
        { pid: 14, ppid: 11, cpu: random(2), script: 'other.js' }, { pid: 15, ppid: 12, cpu: random(2) }
      ].filter(() => random(12) > 0)
      const files = [report(11, '가', random(2000)), report(11, '나', random(2000)), report(12, '다', random(2000)), report(13, '라', random(2000)), report(11, '가', random(2000), 9)]
        .filter(() => random(4) > 0)
      const raw = jobsOf(lines, files)
      const now = follow(raw).map((j, i) => ({ raw: raw[i], id: j.id }))
      assert.equal(new Set(now.map((r) => r.id)).size, now.length)
      for (const r of now) {
        const same = before.find((b) => b.raw.id === r.raw.id)
        // A group row is the same row only if at least one of its processes then remains.
        const goesOn = same && (r.raw.id !== r.raw.group?.id || r.raw.group.alive.some((pid) => same.raw.group!.pids.includes(pid)))
        if (goesOn) assert.equal(r.id, same.id)
      }
      before = now
    }
  }
})
