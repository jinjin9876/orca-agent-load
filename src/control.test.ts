// Tested with a fake Mac. Only the last test uses real processes, restricted so signals reach only what it just started.
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { realDeps } from './collect'
import { t, type Lang } from './i18n/index'
import { createControl, type ControlDeps, type HeldRecord } from './control'
import { HOME, NOW, psLine, DISCOVERY, PROJECT_BOTS_SAMPLE, WORKTREES } from './fixtures/samples'
import { createPlaces, findOwners, type World } from './owners'
import type { ControlAction, ControlKey } from './protocol'
import { parsePs, parseWorktrees, type Proc } from './read'
import { identify, send } from './signals'

const REEF = `${HOME}/orca/workspaces/demo-grid/reef`
const CLAUDE = '/Users/u/.local/bin/claude --output-format stream-json --input-format stream-json --mcp-config {"token":"SECRET-1"}'

interface Line {
  pid: number; ppid: number; name: string; command: string; cwd?: string; stat?: string; pri?: number
}
const line = (pid: number, ppid: number, name: string, command: string, more: Partial<Line> = {}): Line => ({ pid, ppid, name, command, cwd: REEF, ...more })
const node = (pid: number, ppid: number, file = 'gen/step.mjs SECRET', more: Partial<Line> = {}) => line(pid, ppid, 'node', `node ${file}`, more)

/** worker → shell → script (500) → child (501) → grandchild (502), and another row (600) */
const job = (): Line[] => [
  line(100, 1, 'Orca', '/Applications/Orca.app/Contents/MacOS/Orca', { cwd: undefined }),
  line(200, 100, 'Orca Helper', '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper plugin', { cwd: undefined }),
  line(300, 100, '2.1.333', CLAUDE),
  line(400, 300, 'zsh', "/bin/zsh -c eval 'node app/job.mjs'"),
  node(500, 400, 'app/job.mjs SECRET-2'),
  node(501, 500),
  node(502, 501),
  node(600, 400, 'other/job.mjs SECRET-3')
]
const KEY: ControlKey = { unit: REEF, kind: 'other', name: 'app/job' }
const OTHER: ControlKey = { unit: REEF, kind: 'other', name: 'other/job' }

function machine(procs: Line[] = job()) {
  let now = NOW
  const log: string[] = []
  const store = new Map<string, unknown>()
  const saved = new Map<number, number>()
  const pendingTerm = new Set<number>()
  const m = {
    procs, log, store,
    starts: new Map<number, string>(),
    /** pids whose signals answer "no permission" */
    denied: new Set<number>(),
    /** another user: not in identify */
    foreign: new Set<number>(),
    ignoresTerm: new Set<number>(),
    ignoresKill: new Set<number>(),
    /** after one signal is sent */
    after: null as null | ((op: string, pid: number) => void),
    /** send of this action does the first `after` and throws */
    cut: null as null | { op: string; after: number },
    /** right before throwing */
    onCut: null as null | (() => void),
    /** 'action:pid' that may have taken effect but answers failed */
    failed: new Set<string>(),
    /** PRI values to read next in turn (during an exec it briefly reads 0 or 46); then the real value */
    glitch: new Map<number, number[]>(),
    /** the lines ps gives now */
    table: (): string => m.procs.map((p) => psLine(m.glitch.get(p.pid)?.length ? { ...p, pri: m.glitch.get(p.pid)!.shift()! } : p)).join('\n'),
    noIdentify: false,
    noSave: false,
    noRead: false,
    noWorld: false,
    noPs: false,
    noLsof: false,
    /** true makes world name rows in the request's language (default always ko) */
    followLang: false,
    /** on every save */
    onSet: null as null | (() => void),
    /** answer of finding a worker: an id, null if none, an Error throws */
    dispatch: null as string | Error | null,
    /** work folder ids asked about, and what was told to stop */
    asked: [] as string[],
    stopped: [] as [string, string, string][],
    clock: () => now,
    proc: (pid: number) => m.procs.find((p) => p.pid === pid),
    signals: () => log.filter((entry) => entry.includes(':')),
    stats: (...pids: number[]) => pids.map((pid) => m.proc(pid)?.stat ?? (m.proc(pid) ? 'S' : '-')),
    records: () => (store.get('held') ?? []) as HeldRecord[],
    recorded: () => m.records().map((r) => [r.action, r.procs.map((p) => p.pid)]),
    remove(pid: number) {
      m.procs = m.procs.filter((p) => p.pid !== pid).map((p) => (p.ppid === pid ? { ...p, ppid: 1 } : p))
    },
    /** That pid ends and a stranger's new process starts with the same number (start time after now), with one child. */
    reuse(pid: number, child: number, cwd = `${HOME}/work/demo-board`) {
      m.remove(pid)
      const theirs = { cwd }
      m.starts.set(pid, `${NOW / 1000 + 3600}.000000`)
      m.starts.set(child, `${NOW / 1000 + 3600}.000001`)
      m.procs.push(line(pid, 100, 'node', 'node theirs/app.mjs', theirs), node(child, pid, 'theirs/kid.mjs', theirs))
    }
  }
  const startOf = (pid: number) => m.starts.get(pid) ?? `${pid}.000000`

  function signal(op: string, p: Line) {
    log.push(`${op}:${p.pid}`)
    if (op === 'stop') p.stat = 'T'
    else if (op === 'cont') {
      p.stat = 'S'
      if (pendingTerm.delete(p.pid)) m.remove(p.pid)
    } else if (op === 'term') {
      if (m.ignoresTerm.has(p.pid)) return
      if (p.stat === 'T') pendingTerm.add(p.pid)
      else m.remove(p.pid)
    } else if (op === 'kill') {
      if (!m.ignoresKill.has(p.pid)) m.remove(p.pid)
    } else if (op === 'low') {
      if ((p.pri ?? 31) > 4) saved.set(p.pid, p.pri ?? 31)
      p.pri = 4
    } else if (op === 'normal') {
      p.pri = saved.get(p.pid) ?? p.pri
      saved.delete(p.pid)
    }
  }

  const run: ControlDeps['run'] = async (file, args) => {
    if (file === '/bin/ps') {
      if (m.noPs) throw new Error('no answer within 5 seconds')
      return m.table()
    }
    if (file === '/usr/sbin/lsof') {
      if (m.noLsof) throw new Error('no answer within 5 seconds')
      const asked = args[args.indexOf('-p') + 1].split(',').map(Number)
      return m.procs.filter((p) => asked.includes(p.pid) && p.cwd).map((p) => `p${p.pid}\nfcwd\nn${p.cwd}\n`).join('')
    }
    assert.equal(file, '/usr/bin/python3')
    const [op, , ...rest] = args.slice(4)
    if (op === 'identify') {
      if (m.noIdentify) throw new Error('exit code 1')
      return rest.map(Number).flatMap((pid) => (m.proc(pid) && m.proc(pid)!.stat !== 'Z' && !m.foreign.has(pid) ? [`${pid} ${startOf(pid)}\n`] : [])).join('') + 'end\n'
    }
    if (m.noIdentify) throw new Error('exit code 1')
    let out = ''
    for (const [i, target] of rest.entries()) {
      if (m.cut?.op === op && i === m.cut.after) {
        m.onCut?.()
        throw new Error('no answer within 2 seconds')
      }
      const [pid, start] = [Number(target.split(':')[0]), target.split(':')[1]]
      const p = m.proc(pid)
      let code = 'ok'
      if (!p || p.stat === 'Z') code = 'gone'
      else if (start !== startOf(pid)) code = 'changed'
      else if (m.denied.has(pid)) code = 'denied'
      else signal(op, p)
      if (code === 'ok' && m.failed.has(`${op}:${pid}`)) code = 'failed'
      out += `${pid} ${code}\n`
      m.after?.(op, pid)
    }
    return out + 'end\n'
  }

  const deps: ControlDeps = {
    run,
    async world(lang) {
      if (m.noWorld) return null
      const world: World = {
        lang: m.followLang ? lang : 'ko', now, home: HOME,
        procs: parsePs(m.table()),
        cwds: new Map(m.procs.filter((p) => p.cwd).map((p) => [p.pid, p.cwd!])),
        cpu: new Map(m.procs.map((p) => [p.pid, 0.5])), own: new Map(), gpu: null,
        worktrees: parseWorktrees(WORKTREES).worktrees,
        projectBots: PROJECT_BOTS_SAMPLE, discovery: DISCOVERY, remotes: new Map(), simulators: new Map(), log: [], progress: [], unassigned: 0
      }
      const places = createPlaces(world)
      return { world, places, owners: findOwners(world, places) }
    },
    storage: {
      async get(key) {
        if (m.noRead) throw new Error('storage unreadable')
        return structuredClone(store.get(key))
      },
      async set(key, value) {
        if (m.noSave) throw new Error('save failed SECRET-9')
        log.push('set')
        store.set(key, structuredClone(value))
        m.onSet?.()
      }
    },
    now: () => now,
    async sleep(ms) {
      now += ms
      await Promise.resolve()
    },
    self: 200,
    workers: {
      async find(worktreeId, agent) {
        m.asked.push(`${worktreeId} ${agent}`)
        if (m.dispatch instanceof Error) throw m.dispatch
        return m.dispatch === null ? null : { dispatch: m.dispatch }
      },
      async stop(worktreeId, dispatch, agent) {
        m.stopped.push([worktreeId, dispatch, agent])
        return 'stopped'
      }
    }
  }
  return { m, deps, control: createControl(deps) }
}

type Control = ReturnType<typeof createControl>
const press = async (control: Control, action: ControlAction, key: ControlKey = KEY) =>
  control.run(key, action, (await control.look(key)).seen)
const outcome = (r: { done: boolean; reason: string | null; left: number }) => [r.done, r.reason, r.left]
const DONE = [true, null, 0]

// ── look ─────────────────────────────────────────────────

test('look: root pid:start time, name-only rows and the available buttons; no signal and no save', async () => {
  const { m, control } = machine()
  const view = await control.look(KEY)
  assert.deepEqual(
    [view.seen, view.block, view.actions, view.unitName, view.bot.id, view.worker],
    ['500:500.000000', null, ['pause', 'lower', 'stop'], '로그인 화면 고치기', 'bot:beta', null]
  )
  assert.deepEqual(view.rows.map((r) => [r.name, r.count, r.cpu, r.depth]), [['app/job', 1, 0.5, 0], ['gen/step', 2, 1, 1]])
  assert.deepEqual(m.log, [])
  const none = await control.look({ ...KEY, name: 'nope' })
  assert.deepEqual([none.seen, none.rows, none.actions, none.block], ['', [], [], null])
})

test('look: unread with no buttons when reading fails (Mac values, storage, tokens)', async () => {
  for (const broken of ['noWorld', 'noRead', 'noIdentify'] as const) {
    const { m, control } = machine()
    m[broken] = true
    const view = await control.look(KEY)
    assert.deepEqual([view.block, view.actions], ['unread', []], broken)
  }
})

// ── pause and resume ─────────────────────────────────────

test('pause: saved before signalling, parents before children, the record keeps what changed', async () => {
  const { m, control } = machine()
  const result = await press(control, 'pause')
  assert.deepEqual(outcome(result), DONE)
  assert.equal(m.log[0], 'set')
  assert.deepEqual(m.signals(), ['stop:500', 'stop:501', 'stop:502'])
  assert.deepEqual(m.recorded(), [['pause', [500, 501, 502]]])
  assert.deepEqual(result.view?.actions, ['resume', 'stop'])
  const [record] = m.records()
  assert.deepEqual([record.bot.id, record.name, record.key, record.since, record.memory], ['bot:beta', 'app/job', KEY, NOW, 3 * 10 * 1024 * 1024])
})

test('pause: new children are found, recorded and then signalled', async () => {
  const { m, control } = machine()
  m.after = (op, pid) => {
    if (op === 'stop' && pid === 500) m.procs.push(node(503, 500))
    if (op === 'stop' && pid === 503) m.procs.push(node(504, 503))
  }
  let atSend: number[] = []
  const stop = m.after
  m.after = (op, pid) => {
    if (pid === 503 && op === 'stop') atSend = m.records()[0].procs.map((p) => p.pid)
    stop(op, pid)
  }
  assert.deepEqual(outcome(await press(control, 'pause')), DONE)
  assert.deepEqual(m.signals(), ['stop:500', 'stop:501', 'stop:502', 'stop:503', 'stop:504'])
  assert.deepEqual(atSend, [500, 501, 502, 503])
  assert.deepEqual(m.recorded(), [['pause', [500, 501, 502, 503, 504]]])
})

test('a failed save is unsaved and not one signal is sent', async () => {
  for (const action of ['pause', 'lower'] as const) {
    const { m, control } = machine()
    m.noSave = true
    const result = await press(control, action)
    assert.deepEqual(outcome(result), [false, 'unsaved', 0], action)
    assert.deepEqual(m.signals(), [], action)
  }
})

test('if a newly found child cannot be saved it is not signalled and the earlier ones are undone', async () => {
  const { m, control } = machine()
  m.after = (op, pid) => {
    if (op === 'stop' && pid === 500) {
      m.procs.push(node(503, 500))
      m.noSave = true
    }
  }
  assert.deepEqual(outcome(await press(control, 'pause')), [false, 'unsaved', 0])
  assert.deepEqual(m.signals().filter((s) => s.endsWith(':503')), [])
  assert.deepEqual(m.stats(500, 501, 502), ['S', 'S', 'S'])
})

test('if new children still appear after five scans, everything paused is resumed and the record removed', async () => {
  const { m, control } = machine()
  let next = 900
  m.after = (op) => {
    if (op === 'stop' && !m.procs.some((p) => p.pid >= 900 && !p.stat)) m.procs.push(node(next++, 500))
  }
  const result = await press(control, 'pause')
  assert.deepEqual(outcome(result), [false, 'failed', 0])
  assert.equal(m.procs.filter((p) => p.stat === 'T').length, 0)
  assert.deepEqual(m.records(), [])
  // the first send and four more; those found on the fifth are not signalled
  assert.equal(m.signals().filter((s) => s.startsWith('stop:9')).length, 4)
  // resuming starts from the last paused (children)
  assert.deepEqual(m.signals().filter((s) => s.startsWith('cont:')).slice(-3), ['cont:502', 'cont:501', 'cont:500'])
})

test('"no permission" midway undoes the paused ones and is denied', async () => {
  const { m, control } = machine()
  m.denied.add(501)
  assert.deepEqual(outcome(await press(control, 'pause')), [false, 'denied', 0])
  assert.deepEqual(m.stats(500, 501, 502), ['S', 'S', 'S'])
  assert.deepEqual(m.records(), [])
})

test('if a token cannot be obtained (another user), nothing is sent and it is denied', async () => {
  for (const pid of [500, 502]) {
    for (const action of ['pause', 'lower'] as const) {
      const { m, control } = machine()
      m.foreign.add(pid)
      assert.deepEqual(outcome(await press(control, action)), [false, 'denied', 0], `${action} ${pid}`)
      assert.deepEqual(m.signals(), [])
    }
  }
})

test('an agent appearing while rescanning undoes and is blocked', async () => {
  const { m, control } = machine()
  m.after = (op, pid) => {
    if (op === 'stop' && pid === 500) m.procs.push(line(503, 500, '2.1.333', '/x/claude -p SECRET'))
  }
  assert.deepEqual(outcome(await press(control, 'pause')), [false, 'blocked', 0])
  assert.deepEqual(m.signals().filter((s) => s.endsWith(':503')), [])
  assert.equal(m.procs.filter((p) => p.stat === 'T').length, 0)
  assert.deepEqual(m.records(), [])
})

test('if send throws midway the state is read again and undone if incomplete; the record is removed only if none is T', async () => {
  const { m, control } = machine()
  m.cut = { op: 'stop', after: 2 }
  assert.deepEqual(outcome(await press(control, 'pause')), [false, 'failed', 0])
  // the first two went out and the third did not; undo everything intended, children first
  assert.deepEqual(m.signals(), ['stop:500', 'stop:501', 'cont:502', 'cont:501', 'cont:500'])
  assert.deepEqual(m.stats(500, 501, 502), ['S', 'S', 'S'])
  assert.deepEqual(m.records(), [])
})

test('even if send threw, if a reread shows all stopped it succeeded', async () => {
  const { m, deps } = machine()
  const run = deps.run
  // all sent, then the answer broke
  deps.run = async (file, args, timeout) => {
    const text = await run(file, args, timeout)
    return args[4] === 'stop' ? text.slice(0, -4) : text
  }
  const control = createControl(deps)
  assert.deepEqual(outcome(await press(control, 'pause')), DONE)
  assert.deepEqual(m.recorded(), [['pause', [500, 501, 502]]])
})

test('if send and undo both throw, the paused ones stay recorded and are reported as left, and can be resumed later', async () => {
  const { m, deps } = machine()
  const run = deps.run
  m.cut = { op: 'stop', after: 2 }
  // the undo after the interrupted pause is interrupted too
  deps.run = async (file, args, timeout) => {
    try {
      return await run(file, args, timeout)
    } catch (error) {
      if (args[4] === 'stop') m.cut = { op: 'cont', after: 0 }
      throw error
    }
  }
  const control = createControl(deps)
  assert.deepEqual(outcome(await press(control, 'pause')), [false, 'failed', 2])
  assert.deepEqual(m.recorded(), [['pause', [501, 500]]])
  assert.deepEqual(m.stats(500, 501, 502), ['T', 'T', 'S'])
  m.cut = null
  assert.deepEqual(outcome(await press(control, 'resume')), DONE)
  assert.deepEqual([m.stats(500, 501), m.records()], [['S', 'S'], []])
})

test('unreadable tokens: blocked without signals, screen unread', async () => {
  for (const action of ['pause', 'lower', 'stop'] as const) {
    const { m, control } = machine()
    const { seen } = await control.look(KEY)
    m.noIdentify = true
    const result = await control.run(KEY, action, seen)
    assert.deepEqual([outcome(result), result.view?.block], [[false, 'blocked', 0], 'unread'], action)
    assert.deepEqual([m.signals(), m.records()], [[], []])
  }
})

test('resume: children first, and nothing to what was already T before this plugin paused', async () => {
  const procs = job()
  procs.find((p) => p.pid === 501)!.stat = 'T'
  const { m, control } = machine(procs)
  assert.deepEqual(outcome(await press(control, 'pause')), DONE)
  assert.deepEqual(m.recorded(), [['pause', [500, 502]]])
  assert.deepEqual(outcome(await press(control, 'resume')), DONE)
  assert.deepEqual(m.signals(), ['stop:500', 'stop:502', 'cont:502', 'cont:500'])
  assert.deepEqual([m.stats(501), m.records()], [['T'], []])
  // nothing to send without a record
  assert.deepEqual(outcome(await press(control, 'resume')), [false, 'already', 0])
  assert.equal(m.signals().length, 4)
})

test('resume works even if the Mac or Orca lists cannot be read, and ownership is not judged again', async () => {
  const { m, control } = machine()
  await press(control, 'pause')
  m.noWorld = true
  const [record] = m.records()
  assert.deepEqual(outcome(await control.resume(record.id)), DONE)
  assert.deepEqual([m.stats(500, 501, 502), m.records()], [['S', 'S', 'S'], []])
})

test('resume: not sent to a pid that became another process; gone if all ended', async () => {
  const { m, control } = machine()
  await press(control, 'pause')
  const [record] = m.records()
  for (const pid of [500, 501, 502]) m.starts.set(pid, '999.000000')
  m.log.length = 0
  assert.deepEqual(outcome(await control.resume(record.id)), [false, 'gone', 0])
  assert.deepEqual([m.signals(), m.records()], [[], []])
})

// ── lowering and restoring ─────────────────────────────────

test('lower and restore: already low ones are left, and restore also sends normal to children born after lowering', async () => {
  const procs = job()
  procs.find((p) => p.pid === 502)!.pri = 4
  const { m, control } = machine(procs)
  assert.deepEqual(outcome(await press(control, 'lower')), DONE)
  assert.deepEqual(m.signals(), ['low:500', 'low:501'])
  assert.deepEqual(m.recorded(), [['lower', [500, 501]]])
  m.procs.push(node(503, 501, 'gen/late.mjs', { pri: 4 }))
  m.log.length = 0
  assert.deepEqual((await control.look(KEY)).actions, ['pause', 'restore', 'stop'])
  assert.deepEqual(outcome(await press(control, 'lower')), [false, 'already', 0])
  assert.deepEqual(outcome(await press(control, 'restore')), DONE)
  assert.deepEqual(m.signals(), ['normal:500', 'normal:501', 'normal:502', 'normal:503'])
  assert.deepEqual([m.proc(500)!.pri, m.records()], [31, []])
})

test('if any lowering fails, what changed this time is undone', async () => {
  const { m, control } = machine()
  m.denied.add(502)
  assert.deepEqual(outcome(await press(control, 'lower')), [false, 'denied', 0])
  assert.deepEqual([m.proc(500)!.pri, m.proc(501)!.pri, m.records()], [31, 31, []])
})

test('pausing after lowering gives two records, and resume releases only the pause record', async () => {
  const { m, control } = machine()
  await press(control, 'lower')
  assert.deepEqual(outcome(await press(control, 'pause')), DONE)
  assert.deepEqual(m.recorded().map(([action]) => action), ['lower', 'pause'])
  await press(control, 'resume')
  assert.deepEqual([m.recorded().map(([action]) => action), m.proc(500)!.pri], [['lower'], 4])
})

// PRI during exec and failed from send (the promise of signals.ts).

/** sets the PRI values read right before pressing, then presses lower */
async function lowerWith(setup: (m: ReturnType<typeof machine>['m']) => void, action: ControlAction = 'lower') {
  const made = machine()
  const view = await made.control.look(KEY)
  made.m.log.length = 0
  setup(made.m)
  return { ...made, result: await made.control.run(KEY, action, view.seen) }
}

test('lower: one low reading does not mean already low; it is lowered too', async () => {
  const { m, result } = await lowerWith((m) => m.glitch.set(500, [0]))
  assert.deepEqual(outcome(result), DONE)
  assert.deepEqual(m.signals(), ['low:500', 'low:501', 'low:502'])
  assert.deepEqual(m.recorded(), [['lower', [500, 501, 502]]])
})

test('lower: a child found by rescan is not left out after one low reading', async () => {
  const { m, result } = await lowerWith((m) => {
    m.after = (op, pid) => {
      if (op !== 'low' || pid !== 502 || m.proc(503)) return
      m.procs.push(node(503, 502, 'gen/late.mjs'))
      m.glitch.set(503, [0])
    }
  })
  assert.deepEqual(outcome(result), DONE)
  assert.deepEqual(m.signals(), ['low:500', 'low:501', 'low:502', 'low:503'])
})

test('lower: an already low one read high once is not lowered as ours', async () => {
  const procs = job()
  procs.find((p) => p.pid === 502)!.pri = 4
  for (const once of [46, 31]) {
    const made = machine(structuredClone(procs))
    const view = await made.control.look(KEY)
    made.m.glitch.set(502, [once])
    assert.deepEqual(outcome(await made.control.run(KEY, 'lower', view.seen)), DONE)
    assert.deepEqual(made.m.signals(), ['low:500', 'low:501'], String(once))
    assert.deepEqual(made.m.recorded(), [['lower', [500, 501]]])
  }
})

test('lower: a rescanned child that is really low is left alone', async () => {
  const { m, result } = await lowerWith((m) => {
    m.after = (op, pid) => {
      if (op !== 'low' || pid !== 502 || m.proc(503)) return
      m.procs.push(node(503, 502, 'gen/late.mjs', { pri: 4 }), node(504, 502, 'gen/other.mjs', { pri: 4 }))
      m.glitch.set(504, [46])
    }
  })
  assert.deepEqual(outcome(result), DONE)
  assert.deepEqual(m.signals(), ['low:500', 'low:501', 'low:502'])
  assert.deepEqual(m.recorded(), [['lower', [500, 501, 502]]])
})

test('lower: after send threw, one low reading does not count as done', async () => {
  // 502 was cut off before sending; only the next read shows 502 as 0
  const { m, result } = await lowerWith((m) => {
    m.cut = { op: 'low', after: 2 }
    m.onCut = () => m.glitch.set(502, [0])
  })
  assert.deepEqual(outcome(result), [false, 'failed', 0])
  assert.deepEqual([m.proc(500)!.pri, m.proc(501)!.pri, m.records()], [31, 31, []])
})

test('restore: after send threw, one high reading does not count as done and the record stays', async () => {
  const { m, control } = machine()
  await press(control, 'lower')
  const view = await control.look(KEY)
  m.cut = { op: 'normal', after: 0 }
  m.onCut = () => [500, 501, 502].forEach((pid) => m.glitch.set(pid, [46]))
  const result = await control.run(KEY, 'restore', view.seen)
  assert.deepEqual(outcome(result), [false, 'failed', 3])
  assert.deepEqual(m.recorded(), [['lower', [500, 501, 502]]])
})

test('a failed lowering also undoes what may have taken effect and removes the record', async () => {
  const { m, result } = await lowerWith((m) => m.failed.add('low:501'))
  assert.deepEqual(outcome(result), [false, 'failed', 0])
  assert.deepEqual(m.signals().sort(), ['low:500', 'low:501', 'low:502', 'normal:500', 'normal:501', 'normal:502'])
  assert.deepEqual([500, 501, 502].map((pid) => m.proc(pid)!.pri), [31, 31, 31])
  assert.deepEqual(m.records(), [])
})

test('if lowering and undo both fail, the rest stays recorded and the count is reported', async () => {
  const { m, result } = await lowerWith((m) => {
    m.failed.add('low:501')
    m.failed.add('normal:501')
  })
  assert.deepEqual(outcome(result), [false, 'failed', 1])
  assert.deepEqual(m.recorded(), [['lower', [501]]])
})

test('a failed restore is not reported as done and the record stays', async () => {
  const { m, control } = machine()
  await press(control, 'lower')
  m.failed.add('normal:500')
  assert.deepEqual(outcome(await press(control, 'restore')), [false, 'failed', 1])
  assert.deepEqual(m.recorded(), [['lower', [500]]])
})

test('lower: ones low on repeated reads are left, and if ps fails while reading more nothing is sent', async () => {
  const procs = job()
  procs.find((p) => p.pid === 502)!.pri = 4
  const made = machine(procs)
  const view = await made.control.look(KEY)
  made.m.noPs = true
  assert.deepEqual(outcome(await made.control.run(KEY, 'lower', view.seen)), [false, 'blocked', 0])
  assert.deepEqual(made.m.signals(), [])
  made.m.noPs = false
  assert.deepEqual(outcome(await press(made.control, 'lower')), DONE)
  assert.deepEqual(made.m.signals(), ['low:500', 'low:501'])
})

// ── stopping ─────────────────────────────────────────────

test('stop: term then cont; done if it ends within 5 seconds', async () => {
  const { m, control } = machine()
  const result = await press(control, 'stop')
  assert.deepEqual(outcome(result), DONE)
  assert.deepEqual(m.signals(), ['term:500', 'term:501', 'term:502'])
  assert.deepEqual([result.view?.rows, result.view?.actions], [[], []])
  assert.ok(m.clock() - NOW <= 1000)
})

test('stop: a paused job ends only after term and a cont, and the pause record is removed', async () => {
  const { m, control } = machine()
  await press(control, 'pause')
  m.log.length = 0
  assert.deepEqual(outcome(await press(control, 'stop')), DONE)
  assert.deepEqual(m.signals(), ['term:500', 'term:501', 'term:502', 'cont:502', 'cont:501', 'cont:500'])
  assert.deepEqual([m.procs.filter((p) => p.pid >= 500 && p.pid < 503), m.records()], [[], []])
})

test('stop: if ignored, left is that count after 5 seconds, and only then is kill accepted', async () => {
  const { m, control } = machine()
  // pressing kill first with nothing left sends nothing
  assert.deepEqual(outcome(await press(control, 'kill')), [false, 'blocked', 0])
  assert.deepEqual(m.signals(), [])
  m.ignoresTerm.add(501)
  const before = m.clock()
  const result = await press(control, 'stop')
  assert.deepEqual(outcome(result), [false, 'failed', 1])
  assert.ok(m.clock() - before >= 5000 && m.clock() - before < 6000)
  // ones that fell under launchd because the parent ended also show as left
  assert.deepEqual([result.view?.actions, result.view?.seen, result.view?.rows.map((r) => r.name)], [['kill'], '501:501.000000', ['gen/step']])
  m.log.length = 0
  assert.deepEqual(outcome(await control.run(KEY, 'kill', '500:500.000000')), [false, 'gone', 0])
  assert.deepEqual(m.signals(), [])
  assert.deepEqual(outcome(await control.run(KEY, 'kill', result.view!.seen)), DONE)
  assert.deepEqual(m.signals(), ['kill:501'])
  assert.deepEqual(outcome(await control.run(KEY, 'kill', result.view!.seen)), [false, 'blocked', 0])
})

test('kill: nothing is sent if an agent appeared under what remains', async () => {
  const { m, control } = machine()
  m.ignoresTerm.add(501)
  const { view } = await press(control, 'stop')
  m.procs.push(line(700, 501, '2.1.333', '/x/claude -p SECRET'))
  m.log.length = 0
  assert.deepEqual(outcome(await control.run(KEY, 'kill', view!.seen)), [false, 'blocked', 0])
  assert.deepEqual(m.signals(), [])
})

test('children born while stopping also get term, except those matching a blocking rule', async () => {
  const { m, control } = machine()
  m.ignoresTerm.add(500)
  m.after = (op, pid) => {
    if (op === 'term' && pid === 502) {
      m.procs.push(node(503, 500, 'gen/cleanup.mjs'), line(504, 500, 'adb', 'adb logcat'), node(505, 504, 'gen/under-adb.mjs'))
    }
  }
  const result = await press(control, 'stop')
  assert.ok(m.signals().includes('term:503'))
  assert.deepEqual(m.signals().filter((s) => /:50[45]$/.test(s)), [])
  assert.deepEqual(outcome(result), [false, 'failed', 1])
})

test('emulators are waited for up to 25 seconds, and nothing is sent to the shared netsimd', async () => {
  const key: ControlKey = { unit: REEF, kind: 'emulator', name: 'Pixel 8 에뮬레이터' }
  const { m, control } = machine([...job(), line(700, 400, 'qemu-system-aarc', '/sdk/qemu-system-aarch64 -avd Pixel_8'), line(701, 700, 'netsimd', '/sdk/netsimd')])
  m.ignoresTerm.add(700)
  const before = m.clock()
  assert.deepEqual(outcome(await press(control, 'stop', key)), [false, 'failed', 1])
  assert.ok(m.clock() - before >= 25_000 && m.clock() - before < 26_000)
  assert.deepEqual(m.signals().filter((s) => s.endsWith(':701')), [])
})

test('stop: ones without permission count as left; if none has permission, nothing is sent', async () => {
  const some = machine()
  some.m.foreign.add(502)
  assert.deepEqual(outcome(await press(some.control, 'stop')), [false, 'denied', 1])
  assert.deepEqual(some.m.signals(), ['term:500', 'term:501'])
  const all = machine()
  for (const pid of [500, 501, 502]) all.m.foreign.add(pid)
  assert.deepEqual(outcome(await press(all.control, 'stop')), [false, 'denied', 0])
  assert.deepEqual(all.m.signals(), [])
})

test('stop: if send throws, nothing is woken; the state is reread and the left count reported', async () => {
  const { m, control } = machine()
  await press(control, 'pause')
  m.log.length = 0
  m.cut = { op: 'term', after: 1 }
  const result = await press(control, 'stop')
  assert.deepEqual(outcome(result), [false, 'failed', 3])
  // how far it got is unknown, and resuming could restart a paused job
  assert.deepEqual(m.signals(), ['term:500'])
  assert.deepEqual(m.recorded(), [['pause', [500, 501, 502]]])
})

// ── what the screen saw versus now ───────────────────────

test('a different seen does nothing: all vanished is gone; one gone, new or another start time is changed', async () => {
  const two = () => [...job(), node(800, 400, 'app/job.mjs 2')]
  const cases: [string, (m: ReturnType<typeof machine>['m']) => void, string][] = [
    ['all gone', (m) => (m.procs = m.procs.filter((p) => p.pid !== 500 && p.pid !== 800)), 'gone'],
    ['one gone', (m) => m.remove(800), 'changed'],
    ['one new', (m) => m.procs.push(node(801, 400, 'app/job.mjs 3')), 'changed'],
    ['another start time', (m) => m.starts.set(800, '1.000000'), 'changed'],
    ['all new', (m) => (m.procs = [...m.procs.filter((p) => p.pid !== 500 && p.pid !== 800), node(802, 400, 'app/job.mjs')]), 'gone']
  ]
  for (const [name, change, reason] of cases) {
    for (const action of ['pause', 'lower', 'stop'] as const) {
      const { m, control } = machine(two())
      const { seen } = await control.look(KEY)
      assert.equal(seen, '500:500.000000,800:800.000000')
      change(m)
      assert.deepEqual(outcome(await control.run(KEY, action, seen)), [false, reason, 0], `${name} ${action}`)
      assert.deepEqual([m.signals(), m.records()], [[], []], `${name} ${action}`)
    }
  }
})

test('allowed at look but blocked at run: blocked with zero signals', async () => {
  const { m, control } = machine()
  const view = await control.look(KEY)
  assert.equal(view.block, null)
  m.procs.push(line(503, 502, '2.1.333', '/x/claude -p SECRET'))
  for (const action of ['pause', 'lower', 'stop'] as const) {
    const result = await control.run(KEY, action, view.seen)
    assert.deepEqual([outcome(result), result.view?.block], [[false, 'blocked', 0], 'mixed'], action)
  }
  assert.deepEqual(m.signals(), [])
})

test('unreadable Mac values at run: blocked without signals', async () => {
  const { m, control } = machine()
  const { seen } = await control.look(KEY)
  m.noWorld = true
  for (const action of ['pause', 'lower', 'stop'] as const) {
    assert.deepEqual(outcome(await control.run(KEY, action, seen)), [false, 'blocked', 0], action)
  }
  assert.deepEqual(m.signals(), [])
})

test('pressing a button the kind does not have is blocked', async () => {
  const gradle: ControlKey = { unit: REEF, kind: 'build', name: 'Gradle 빌드' }
  const { m, control } = machine([...job(), line(700, 400, 'java', '/usr/bin/java -cp x org.gradle.wrapper.GradleWrapperMain build')])
  for (const action of ['pause', 'lower'] as const) assert.deepEqual(outcome(await press(control, action, gradle)), [false, 'blocked', 0], action)
  assert.deepEqual(m.signals(), [])
})

test('even on a blocked row, what we paused can be resumed', async () => {
  const { m, control } = machine()
  await press(control, 'pause')
  m.procs.push(line(503, 502, '2.1.333', '/x/claude -p SECRET'))
  const view = await control.look(KEY)
  assert.deepEqual([view.block, view.actions], ['mixed', ['resume']])
  assert.deepEqual(outcome(await control.run(KEY, 'resume', view.seen)), DONE)
  assert.deepEqual(m.stats(500, 501, 502), ['S', 'S', 'S'])
})

// ── the same row after changing language ──────────────────

/** rows whose names differ by language (xcodebuild and Godot export), both builds of REEF */
const build = (): Line[] => [...job(), line(700, 400, 'xcodebuild', 'xcodebuild -scheme Demo'), line(710, 400, 'godot', 'godot --headless --export-release Mac out.zip')]
const XCODE = (lang: Lang): ControlKey => ({ unit: REEF, kind: 'build', name: t(lang, 'controls.name.xcodebuild') })
const GODOT = (lang: Lang): ControlKey => ({ unit: REEF, kind: 'build', name: t(lang, 'controls.name.godotExport') })
const pressIn = async (control: Control, lang: Lang, action: ControlAction, key: ControlKey) =>
  control.run(key, action, (await control.look(key, lang)).seen, lang)

test('language: paused in English, resume shows and works after switching to Korean', async () => {
  const { m, control } = machine(build())
  m.followLang = true
  assert.deepEqual(outcome(await pressIn(control, 'en', 'pause', XCODE('en'))), DONE)
  assert.equal(m.records()[0].key.name, 'xcodebuild build')
  assert.deepEqual(m.stats(700), ['T'])
  const view = await control.look(XCODE('ko'), 'ko')
  assert.equal(view.key.name, 'xcodebuild 빌드')
  assert.deepEqual(view.actions, ['resume', 'stop'])
  const result = await control.run(XCODE('ko'), 'resume', view.seen, 'ko')
  assert.deepEqual(outcome(result), DONE)
  assert.deepEqual([m.stats(700), m.records()], [['S'], []])
})

test('language: lowered in Korean, restore works in English and accepts only the same pids', async () => {
  const { m, control } = machine(build())
  m.followLang = true
  assert.deepEqual(outcome(await pressIn(control, 'ko', 'lower', XCODE('ko'))), DONE)
  assert.deepEqual(m.recorded(), [['lower', [700]]])
  m.log.length = 0
  const view = await control.look(XCODE('en'), 'en')
  assert.deepEqual(view.actions.includes('restore'), true)
  assert.deepEqual(outcome(await control.run(XCODE('en'), 'restore', view.seen, 'en')), DONE)
  assert.deepEqual([m.signals(), m.records()], [['normal:700'], []])
})

test('language: an English screen resumes a record written by an earlier version (Korean names only)', async () => {
  const { m, control } = machine(build())
  m.followLang = true
  await pressIn(control, 'ko', 'pause', XCODE('ko'))
  const [record] = m.records()
  // the old record shape: names and key names in Korean, bot id is the folder name
  m.store.set('held', [{ ...record, name: 'xcodebuild 빌드', key: { ...record.key, name: 'xcodebuild 빌드' }, bot: { id: 'beta', name: 'Beta' } }])
  const view = await control.look(XCODE('en'), 'en')
  assert.deepEqual(view.actions, ['resume', 'stop'])
  assert.deepEqual(outcome(await control.run(XCODE('en'), 'resume', view.seen, 'en')), DONE)
  assert.deepEqual([m.stats(700), m.records()], [['S'], []])
})

test('language: not mixed with records of another row in the same folder and kind', async () => {
  const { m, control } = machine(build())
  m.followLang = true
  await pressIn(control, 'en', 'pause', XCODE('en'))
  await pressIn(control, 'en', 'pause', GODOT('en'))
  assert.deepEqual(m.recorded(), [['pause', [700]], ['pause', [710]]])
  m.log.length = 0
  assert.deepEqual(outcome(await pressIn(control, 'ko', 'resume', XCODE('ko'))), DONE)
  assert.deepEqual(m.signals(), ['cont:700'])
  assert.deepEqual([m.stats(700, 710), m.recorded()], [['S', 'T'], [['pause', [710]]]])
  // the record is of a row with another name, so this row has nothing to resume
  assert.deepEqual(outcome(await pressIn(control, 'ko', 'resume', XCODE('ko'))), [false, 'already', 0])
  assert.deepEqual(m.stats(710), ['T'])
})

test('language: the restore button stays even on a blocked row', async () => {
  const { m, control } = machine(build())
  m.followLang = true
  await pressIn(control, 'en', 'pause', XCODE('en'))
  m.procs.push(line(703, 700, '2.1.333', '/x/claude -p SECRET'))
  const view = await control.look(XCODE('ko'), 'ko')
  assert.deepEqual([view.block, view.actions], ['mixed', ['resume']])
  assert.deepEqual(outcome(await control.run(XCODE('ko'), 'resume', view.seen, 'ko')), DONE)
  assert.deepEqual(m.stats(700), ['S'])
})

test('language: what remained after stop (force stop) is the same record after changing language', async () => {
  const { m, control } = machine(build())
  m.followLang = true
  m.ignoresTerm.add(700)
  const left = await pressIn(control, 'en', 'stop', XCODE('en'))
  assert.deepEqual(outcome(left), [false, 'failed', 1])
  const view = await control.look(XCODE('ko'), 'ko')
  assert.deepEqual(view.actions, ['kill'])
  m.log.length = 0
  assert.deepEqual(outcome(await control.run(XCODE('ko'), 'kill', view.seen, 'ko')), DONE)
  assert.deepEqual(m.signals(), ['kill:700'])
})

// ── concurrency ──────────────────────────────────────────

test('pause twice on one row: one done, one already', async () => {
  const { m, control } = machine()
  const { seen } = await control.look(KEY)
  const results = await Promise.all([control.run(KEY, 'pause', seen), control.run(KEY, 'pause', seen)])
  assert.deepEqual(results.map(outcome), [DONE, [false, 'already', 0]])
  assert.deepEqual(m.signals(), ['stop:500', 'stop:501', 'stop:502'])
})

test('overlapping pause and stop, or two rows, run one at a time in order', async () => {
  const one = machine()
  const { seen } = await one.control.look(KEY)
  const results = await Promise.all([one.control.run(KEY, 'pause', seen), one.control.run(KEY, 'stop', seen)])
  assert.deepEqual(results.map(outcome), [DONE, DONE])
  assert.deepEqual(one.m.signals().map((s) => s.split(':')[0]), ['stop', 'stop', 'stop', 'term', 'term', 'term', 'cont', 'cont', 'cont'])

  const two = machine()
  const other = (await two.control.look(OTHER)).seen
  await Promise.all([two.control.run(KEY, 'stop', seen), two.control.run(OTHER, 'pause', other)])
  assert.deepEqual(two.m.signals(), ['term:500', 'term:501', 'term:502', 'stop:600'])
})

test('held read while stopping does not report what we stopped as "quit while paused"', async () => {
  const { m, control, deps } = machine()
  await press(control, 'pause')
  const seen = (await control.look(KEY)).seen
  const sleep = deps.sleep
  let during: unknown[] = []
  deps.sleep = async (ms) => {
    const world = await deps.world('ko')
    during = (await control.held(world!.world.procs)).ended
    await sleep(ms)
  }
  await control.run(KEY, 'stop', seen)
  assert.deepEqual([during, m.records()], [[], []])
})

test('look does not wait for a running action', async () => {
  const { m, deps } = machine()
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  deps.sleep = () => gate
  m.ignoresTerm.add(500)
  const control = createControl(deps)
  const stopping = press(control, 'stop')
  await new Promise((done) => setTimeout(done, 0))
  // answers while the stop is waiting; if it waited, the test would not finish here
  assert.equal((await control.look(OTHER)).seen, '600:600.000000')
  m.remove(500)
  release()
  assert.deepEqual(outcome(await stopping), DONE)
})

// ── worker restarts, storage ────────────────────────────

test('after a worker restart it resumes from storage alone', async () => {
  const { m, control, deps } = machine()
  await press(control, 'pause')
  const [record] = m.records()
  const again = createControl(deps)
  assert.deepEqual(outcome(await again.resume(record.id)), DONE)
  assert.deepEqual([m.stats(500, 501, 502), m.records()], [['S', 'S', 'S'], []])
})

test('what was paused or lowered before an update (old records with folder-name bot ids) still resumes and restores', async () => {
  for (const action of ['pause', 'lower'] as const) {
    const { m, control } = machine()
    await press(control, action)
    const [record] = m.records()
    m.store.set('held', [{ ...record, bot: { id: 'beta', name: 'Beta' } }])
    assert.equal(m.records()[0].bot.id, 'beta')
    assert.deepEqual(outcome(await control.resume(record.id)), DONE, action)
    assert.deepEqual(m.records(), [], action)
  }
})

test('a broken storage value counts as empty and is not removed; a pause needing to overwrite is unsaved', async () => {
  for (const broken of ['깨짐', 7, { id: 'x' }, true]) {
    const { m, control } = machine()
    m.store.set('held', broken)
    assert.deepEqual(outcome(await control.resume('x')), [false, 'gone', 0])
    assert.deepEqual((await control.held([])).list, [])
    assert.deepEqual(outcome(await press(control, 'pause')), [false, 'unsaved', 0])
    assert.deepEqual([m.signals(), m.store.get('held')], [[], broken])
  }
})

test('broken entries in the list are not read, and kept when rewriting', async () => {
  const { m, control } = machine()
  const junk = [null, 'x', { id: 'half', action: 'pause' }, { id: 'bad-pid', action: 'pause', procs: [{ pid: 1, start: '1.000000' }] }]
  m.store.set('held', junk)
  assert.deepEqual((await control.held([])).list, [])
  await press(control, 'pause')
  assert.equal((m.store.get('held') as unknown[]).length, 5)
  await press(control, 'resume')
  assert.deepEqual(m.store.get('held'), junk)
})

test('held: live ones stay; fully ended ones are removed and reported once if paused', async () => {
  const { m, control, deps } = machine()
  const procs = async () => (await deps.world('ko'))!.world.procs
  await press(control, 'pause')
  await press(control, 'lower', OTHER)
  assert.deepEqual((await control.held(await procs())).list.map((h) => [h.action, h.name]), [['pause', 'app/job'], ['lower', 'other/job']])
  // only some ended
  m.remove(501)
  const some = await control.held(await procs())
  assert.deepEqual([some.list[0].procs.map((p) => p.pid), some.ended], [[500, 502], []])
  for (const pid of [500, 502, 600]) m.remove(pid)
  const gone = await control.held(await procs())
  assert.deepEqual([gone.list, gone.ended.map((h) => h.name)], [[], ['app/job']])
  assert.deepEqual(m.records(), [])
  assert.deepEqual((await control.held(await procs())).ended, [])
})

test('held: nothing is removed if tokens are unreadable or ps is empty; without records no command runs', async () => {
  const { m, control, deps } = machine()
  let calls = 0
  const run = deps.run
  deps.run = (file, args, timeout) => (calls++, run(file, args, timeout))
  const counting = createControl(deps)
  assert.deepEqual(await counting.held([]), { list: [], ended: [] })
  assert.equal(calls, 0)
  await press(control, 'pause')
  const kept = m.records()
  assert.equal((await counting.held([])).list.length, 1)
  const stale: Proc[] = (await deps.world('ko'))!.world.procs.filter((p) => p.pid === 100)
  m.noIdentify = true
  assert.equal((await counting.held(stale)).list.length, 1)
  assert.deepEqual(m.records(), kept)
  // even if missing from the earlier list, an unchanged token means alive (a child born after the read)
  m.noIdentify = false
  assert.equal((await counting.held(stale)).list.length, 1)
})

test('held: a pid that became another process has ended', async () => {
  const { m, control, deps } = machine()
  await press(control, 'pause')
  for (const pid of [500, 501, 502]) m.starts.set(pid, '999.000000')
  const { list, ended } = await control.held((await deps.world('ko'))!.world.procs)
  assert.deepEqual([list, ended.length, m.records()], [[], 1, []])
})

test('held: with the same list, tokens are not asked again for 10 seconds; a changed list asks', async () => {
  const { m, control, deps } = machine()
  await press(control, 'pause')
  let asked = 0
  const run = deps.run
  deps.run = (file, args, timeout) => {
    if (args[4] === 'identify') asked++
    return run(file, args, timeout)
  }
  const procs = async () => (await deps.world('ko'))!.world.procs
  for (let i = 0; i < 3; i++) {
    await control.held(await procs())
    await deps.sleep(3000)
  }
  assert.equal(asked, 1)
  await deps.sleep(3000)
  await control.held(await procs())
  assert.equal(asked, 2)
  // asked at once if a recorded one vanishes from the list
  m.remove(501)
  const { list } = await control.held(await procs())
  assert.deepEqual([asked, list[0].procs.map((p) => p.pid)], [3, [500, 502]])
})

// ── reused pids ──────────────────────────────────────────

test('nothing is sent to a pid reused after reading', async () => {
  for (const action of ['pause', 'lower', 'stop'] as const) {
    const { m, deps } = machine()
    const world = deps.world
    let swap = false
    // after reading the Mac and before asking tokens, 502 becomes someone else's
    deps.world = async (lang) => {
      const read = await world(lang)
      if (swap) m.reuse(502, 900)
      swap = false
      return read
    }
    const control = createControl(deps)
    const { seen } = await control.look(KEY)
    swap = true
    await control.run(KEY, action, seen)
    assert.deepEqual(m.signals().filter((s) => /:(502|900)$/.test(s)), [], action)
    assert.ok(m.signals().length > 0, action)
  }
})

test('if an ended pid became someone else\'s during a rescan, nothing under it is touched', async () => {
  for (const action of ['pause', 'lower'] as const) {
    // 501 is already stopped (pause) or low (lower), so it gets no signal
    const procs = job()
    Object.assign(procs.find((p) => p.pid === 501)!, action === 'pause' ? { stat: 'T' } : { pri: 4 })
    const { m, control } = machine(procs)
    m.after = (op, pid) => {
      if (pid === 502 && (op === 'stop' || op === 'low')) {
        m.after = null
        m.reuse(501, 900)
      }
    }
    await press(control, action)
    assert.deepEqual(m.signals().filter((s) => /:(501|900)$/.test(s)), [], action)
  }
})

test('if a remaining pid became someone else\'s while stopping, no term goes under it', async () => {
  for (const how of ['another account', 'my account', 'identity unreadable'] as const) {
    const { m, deps } = machine()
    m.ignoresTerm.add(501)
    const sleep = deps.sleep
    let swapped = false
    deps.sleep = async (ms) => {
      if (!swapped) {
        swapped = true
        m.reuse(501, 900)
        if (how === 'another account') m.foreign.add(501)
        if (how === 'identity unreadable') m.noIdentify = true
      }
      await sleep(ms)
    }
    const control = createControl(deps)
    await press(control, 'stop')
    assert.deepEqual(m.signals().filter((s) => s.endsWith(':900')), [], how)
  }
})

test('force stop: if a remaining pid became someone else\'s, nothing is sent under it either', async () => {
  for (const foreign of [true, false]) {
    const { m, control } = machine()
    m.ignoresTerm.add(501)
    const { view } = await press(control, 'stop')
    assert.equal(view!.seen, '501:501.000000')
    // a folder of unknown bot; another bot's folder alone would block
    m.reuse(501, 900, '/')
    if (foreign) m.foreign.add(501)
    m.log.length = 0
    await control.run(KEY, 'kill', view!.seen)
    assert.deepEqual(m.signals().filter((s) => /:(501|900)$/.test(s)), [], String(foreign))
  }
})

test('restore: if an ended pid became someone else\'s, no normal goes under it', async () => {
  const { m, control } = machine()
  await press(control, 'lower')
  m.reuse(501, 900)
  m.foreign.add(501)
  m.log.length = 0
  await press(control, 'restore')
  assert.deepEqual(m.signals().filter((s) => /:(501|900)$/.test(s)), [])
})

test('a rescanned child\'s own folder is read: another bot\'s folder undoes, and so does an unreadable one', async () => {
  for (const noLsof of [false, true]) {
    const { m, control } = machine()
    m.after = (op, pid) => {
      if (op === 'stop' && pid === 500) {
        m.procs.push(node(503, 500, 'x/y.mjs', { cwd: noLsof ? REEF : `${HOME}/work/demo-board` }))
        m.noLsof = noLsof
      }
    }
    assert.deepEqual(outcome(await press(control, 'pause')), [false, noLsof ? 'failed' : 'blocked', 0], String(noLsof))
    assert.deepEqual(m.signals().filter((s) => s.endsWith(':503')), [])
    assert.deepEqual([m.procs.filter((p) => p.stat === 'T').length, m.records()], [0, []])
  }
})

test('without the top token we cannot know it is what the screen saw: denied and nothing sent', async () => {
  const { m, control } = machine()
  m.foreign.add(500)
  const { seen } = await control.look(KEY)
  assert.equal(seen, '500:-')
  for (const action of ['pause', 'lower', 'stop'] as const) {
    assert.deepEqual(outcome(await control.run(KEY, action, seen)), [false, 'denied', 0], action)
  }
  assert.deepEqual([m.signals(), m.records()], [[], []])
})

// ── resumed from outside ─────────────────────────────────

const resumedOutside = (m: ReturnType<typeof machine>['m']) => {
  for (const pid of [500, 501, 502]) m.proc(pid)!.stat = 'S'
}
/** calls held `times` times, every 3 seconds */
async function watching(made: ReturnType<typeof machine>, times: number) {
  const ended: string[] = []
  for (let i = 0; i < times; i++) {
    ended.push(...(await made.control.held((await made.deps.world('ko'))!.world.procs)).ended.map((h) => h.name))
    await made.deps.sleep(3000)
  }
  return ended
}

test('resumed from outside, it leaves the pause record after 10 seconds, and what the user pauses later is not resumed', async () => {
  const made = machine()
  const { m, control } = made
  await press(control, 'pause')
  resumedOutside(m)
  await watching(made, 2)
  assert.equal(m.records().length, 1)
  assert.deepEqual(await watching(made, 4), [])
  assert.deepEqual(m.records(), [])
  for (const pid of [500, 501, 502]) m.proc(pid)!.stat = 'T'
  assert.deepEqual((await control.look(KEY)).actions, ['pause', 'lower', 'stop'])
  assert.deepEqual(outcome(await press(control, 'resume')), [false, 'already', 0])
})

test('briefly running, partly resumed or waiting (U) ones stay recorded', async () => {
  const brief = machine()
  await press(brief.control, 'pause')
  resumedOutside(brief.m)
  await watching(brief, 2)
  for (const pid of [500, 501, 502]) brief.m.proc(pid)!.stat = 'T'
  await watching(brief, 6)
  assert.deepEqual(brief.m.recorded(), [['pause', [500, 501, 502]]])

  const part = machine()
  await press(part.control, 'pause')
  part.m.proc(501)!.stat = 'S'
  part.m.proc(502)!.stat = 'U'
  await watching(part, 6)
  assert.deepEqual(part.m.recorded(), [['pause', [500, 502]]])
})

test('a list read before pausing does not clear the record just made', async () => {
  const { m, control, deps } = machine()
  const before = (await deps.world('ko'))!.world.procs
  await press(control, 'pause')
  await control.held(before)
  await deps.sleep(60_000)
  await control.held((await deps.world('ko'))!.world.procs)
  await control.held(before)
  assert.deepEqual(m.recorded(), [['pause', [500, 501, 502]]])
})

test('held read while pausing does not count what is not yet stopped', async () => {
  const made = machine()
  const { m, deps } = made
  const run = deps.run
  let looked = false
  deps.run = async (file, args, timeout) => {
    if (args[4] === 'stop' && !looked) {
      looked = true
      // recorded but not yet sent; even if seen like that for long, the record stays
      for (let i = 0; i < 6; i++) {
        await made.control.held((await deps.world('ko'))!.world.procs)
        await deps.sleep(3000)
      }
      assert.deepEqual(m.recorded(), [['pause', [500, 501, 502]]])
    }
    return run(file, args, timeout)
  }
  assert.deepEqual(outcome(await press(made.control, 'pause')), DONE)
  assert.ok(looked)
})

test('ending soon after an outside resume is not reported as "quit while paused"', async () => {
  const made = machine()
  const { m, control } = made
  await press(control, 'pause')
  resumedOutside(m)
  await watching(made, 1)
  for (const pid of [500, 501, 502]) m.remove(pid)
  assert.deepEqual(await watching(made, 1), [])
  assert.deepEqual(m.records(), [])
})

// ── bad input ──────────────────────────────────────────

// ── workers ─────────────────────────────────────────────

const AGENT_KEY: ControlKey = { unit: REEF, kind: 'agent', name: 'claude' }
const CHAT_HOME = `${HOME}/.orca/bots/theta`

test('worker box: only on AI agent rows of working agents, looked up by the work folder id', async () => {
  const procs = [
    ...job(),
    line(700, 100, '2.1.333', CLAUDE, { cwd: CHAT_HOME }),
    line(800, 1, 'claude', '/Users/u/.local/bin/claude -p 지시', { cwd: REEF })
  ]
  const { m, control } = machine(procs)
  m.dispatch = 'ctx_abc'
  const view = await control.look(AGENT_KEY)
  assert.deepEqual([view.block, view.actions, view.worker], ['agent', [], { dispatch: 'ctx_abc' }])
  assert.deepEqual(m.asked, ['w1 claude'])
  // bot chats, unattended runs and non-agent rows are not even asked
  const chat = await control.look({ unit: CHAT_HOME, kind: 'agent', name: 'claude' })
  assert.deepEqual([chat.block, chat.worker], ['chat', null])
  const auto = await control.look({ unit: `${REEF}#auto`, kind: 'agent', name: 'claude' })
  assert.deepEqual([auto.block, auto.worker], ['agent', null])
  assert.equal((await control.look(KEY)).worker, null)
  assert.deepEqual(m.asked, ['w1 claude'])
  assert.deepEqual(m.log, [])
})

test('worker box: the rest shows even if the worker cannot be determined or read; folders without a bot are not asked', async () => {
  const { m, control } = machine()
  assert.deepEqual([(await control.look(AGENT_KEY)).worker, (await control.look(AGENT_KEY)).block], [null, 'agent'])
  m.dispatch = new Error('late')
  const view = await control.look(AGENT_KEY)
  assert.deepEqual([view.worker, view.block, view.rows.length > 0], [null, 'agent', true])
  const stranger = `${HOME}/work/side-tool`
  const other = machine([...job(), line(900, 100, '2.1.333', CLAUDE, { cwd: stranger })])
  other.m.dispatch = 'ctx_abc'
  const unowned = await other.control.look({ unit: stranger, kind: 'agent', name: 'claude' })
  assert.deepEqual([unowned.block, unowned.worker], ['agent', null])
  assert.deepEqual(other.m.asked, [])
})

test('stopping a worker: the unit path becomes the work folder id from fresh values, and no signal is sent', async () => {
  const { m, control } = machine()
  assert.deepEqual(await control.stopWorker(REEF, 'ctx_abc', 'claude'), { state: 'stopped' })
  assert.deepEqual(m.stopped, [['w1', 'ctx_abc', 'claude']])
  for (const unit of [CHAT_HOME, `${REEF}#auto`, 'unknown', `${HOME}/work/side-tool`, `${REEF}/..`]) {
    assert.deepEqual(await control.stopWorker(unit, 'ctx_abc', 'claude'), { state: 'gone' }, unit)
  }
  m.noWorld = true
  assert.deepEqual(await control.stopWorker(REEF, 'ctx_abc', 'claude'), { state: 'failed' })
  assert.equal(m.stopped.length, 1)
  assert.deepEqual(m.signals(), [])
})

test('worker box: only when the row has one agent; with two we cannot tell which is the worker, so it is not stopped', async () => {
  // the user opened another claude in the same folder
  const { m, control } = machine([...job(), line(900, 100, '2.1.333', CLAUDE)])
  m.dispatch = 'ctx_abc'
  const view = await control.look(AGENT_KEY)
  assert.deepEqual([view.block, view.worker, view.rows.map((r) => r.count)[0]], ['agent', null, 2])
  assert.deepEqual(m.asked, [])
  assert.deepEqual(await control.stopWorker(REEF, 'ctx_abc', 'claude'), { state: 'gone' })
  assert.deepEqual(m.stopped, [])
})

test('stopping a worker: not stopped if the row\'s agent vanished after pressing; agent rows of other names count separately', async () => {
  const { m, control } = machine()
  m.dispatch = 'ctx_abc'
  assert.deepEqual(await control.stopWorker(REEF, 'ctx_abc', 'codex'), { state: 'gone' })
  m.remove(300)
  assert.deepEqual(await control.stopWorker(REEF, 'ctx_abc', 'claude'), { state: 'gone' })
  assert.deepEqual(m.stopped, [])
})

test('stopping a worker: malformed input is invalid_params and nothing is called', async () => {
  const { m, control } = machine()
  const bad: [unknown, unknown, unknown?][] = [
    [undefined, 'ctx_1'], ['', 'ctx_1'], [7, 'ctx_1'], ['x'.repeat(2000), 'ctx_1'],
    [REEF, undefined], [REEF, ''], [REEF, 7], [REEF, 'term_1'], [REEF, '--help'], [REEF, 'ctx_1 --x'], [REEF, `ctx_${'a'.repeat(300)}`],
    [REEF, 'ctx_1', ''], [REEF, 'ctx_1', 'node'], [REEF, 'ctx_1', 7]
  ]
  for (const [unit, dispatch, agent] of bad) {
    await assert.rejects(control.stopWorker(unit as string, dispatch as string, (agent === undefined ? 'claude' : agent) as string), /invalid_params/)
  }
  assert.deepEqual(m.stopped, [])
})

test('bad input is invalid_params and nothing is called', async () => {
  const { m, control } = machine()
  const refused = (error: unknown) => (error as { code?: string }).code === 'invalid_params'
  const bad = <T>(value: unknown) => value as T
  for (const action of ['', 'hup', 'cont', 'term', '__proto__', 'toString', 7, null, undefined]) {
    await assert.rejects(control.run(KEY, bad<ControlAction>(action), '500:500.000000'), refused)
  }
  for (const seen of [7, null, undefined, {}, 'x', '500', '500:abc', '500:500.000000,', '500:500.000000;rm', '1'.repeat(100_000), '500:500.000000,'.repeat(3000) + '500:500.000000']) {
    await assert.rejects(control.run(KEY, 'pause', bad<string>(seen)), refused)
  }
  for (const key of [null, undefined, 'x', {}, { unit: REEF }, { ...KEY, kind: 'nope' }, { ...KEY, name: 7 }, { ...KEY, name: '' }, { ...KEY, unit: 'x'.repeat(5000) }]) {
    await assert.rejects(control.run(bad<ControlKey>(key), 'pause', ''), refused)
    await assert.rejects(control.look(bad<ControlKey>(key)), refused)
  }
  for (const id of [7, null, undefined, '', 'x'.repeat(500)]) await assert.rejects(control.resume(bad<string>(id)), refused)
  assert.deepEqual(outcome(await control.resume('없는 것')), [false, 'gone', 0])
  assert.deepEqual(outcome(await control.run(KEY, 'pause', '')), [false, 'gone', 0])
  assert.deepEqual(m.signals(), [])
})

test('no command line in answers, stored data or errors', async () => {
  const { m, control } = machine()
  const answers: unknown[] = [await control.look(KEY), await press(control, 'pause'), m.records(), await press(control, 'resume'), await press(control, 'lower')]
  m.noSave = true
  answers.push(await press(control, 'restore'), await press(control, 'pause'))
  m.noSave = false
  m.noPs = true
  answers.push(await press(control, 'stop'))
  assert.ok(!/SECRET|\/Users\/u\/\.local|node /.test(JSON.stringify(answers)), JSON.stringify(answers))
})

// ── real processes ───────────────────────────────────────

const NAP = '41.713'
const spawned: { child: ChildProcess; dir: string; mine: Map<number, string> }[] = []
const real = realDeps().run

/** Only what I started is stopped. Grandchildren get signals only if their token and start time were noted. */
afterEach(async () => {
  for (const { child, dir, mine } of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    const rest = [...mine].filter(([pid]) => pid !== child.pid).map(([pid, start]) => ({ pid, start }))
    if (rest.length) await send(real, 'kill', rest)
    await rm(dir, { recursive: true })
  }
})

test('real: pause, resume and stop a shell and two children the test started', async () => {
  const dir = await mkdtemp(`${tmpdir()}/control-test-`)
  await writeFile(`${dir}/job.sh`, `/bin/sleep ${NAP} &\n/bin/sleep ${NAP} &\nwait\n`, { flag: 'w' })
  const child = spawn('/bin/sh', [`${dir}/job.sh`], { stdio: 'ignore' })
  const mine = new Map<number, string>()
  spawned.push({ child, dir, mine })
  const shell = child.pid!
  const table = async () => parsePs(await real('/bin/ps', ['-Awwo', 'pid=,ppid=,pri=,stat=,rss=,etime=,time=,ucomm=,command=']))
  let all: Proc[] = []
  for (let i = 0; i < 100; i++) {
    all = await table()
    if (all.filter((p) => p.ppid === shell && p.name === 'sleep').length === 2) break
    await new Promise((done) => setTimeout(done, 20))
  }
  const tree = [shell, ...all.filter((p) => p.ppid === shell).map((p) => p.pid)]
  assert.equal(tree.length, 3)
  for (const [pid, id] of await identify(real, tree)) mine.set(pid, id.start)
  assert.equal(mine.size, 3)

  /** violations; signals.ts swallows errors of run, so checked separately at the end */
  const violations: string[] = []
  /** ps shows only what I started, and signals cannot go outside the noted pid:start time */
  const guarded: ControlDeps['run'] = async (file, args, timeout) => {
    if (file === '/bin/ps') {
      const lines = (await real(file, args, timeout)).split('\n').filter((l) => mine.has(Number(l.trim().split(/\s+/)[0])))
      // one launchd line so the list is not empty (unread) when all of mine ended; pid 1 is never a target
      return [psLine({ pid: 1, ppid: 0, name: 'launchd', command: '/sbin/launchd' }), ...lines].join('\n')
    }
    assert.equal(file, '/usr/bin/python3')
    const [op, , ...targets] = args.slice(4)
    const ours = (t: string) => (op === 'identify' ? mine.has(Number(t)) : mine.get(Number(t.split(':')[0])) === t.split(':')[1])
    if (!targets.every(ours)) {
      violations.push(`${op} ${targets.join(' ')}`)
      throw new Error('a target that is not mine')
    }
    return real(file, args, timeout)
  }
  const label = `${dir.split('/').at(-1)}/job`
  const key: ControlKey = { unit: REEF, kind: 'other', name: label }
  const store = new Map<string, unknown>()
  const control = createControl({
    run: guarded,
    async world() {
      const procs = parsePs(await guarded('/bin/ps', ['-Awwo', 'pid=,ppid=,pri=,stat=,rss=,etime=,time=,ucomm=,command=']))
      const world: World = {
        lang: 'ko', now: Date.now(), home: HOME, procs,
        // treated as running in a work folder of a fake home instead of the real folder
        cwds: new Map(procs.map((p) => [p.pid, REEF])),
        cpu: new Map(), own: new Map(), gpu: null, worktrees: parseWorktrees(WORKTREES).worktrees,
        projectBots: PROJECT_BOTS_SAMPLE, discovery: DISCOVERY, remotes: new Map(), simulators: new Map(), log: [], progress: [], unassigned: 0
      }
      const places = createPlaces(world)
      return { world, places, owners: findOwners(world, places) }
    },
    storage: { get: async (k) => structuredClone(store.get(k)), set: async (k, v) => void store.set(k, structuredClone(v)) },
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    // What the test starts descends from the test process, so giving the real pid would block it as "started by the worker".
    self: 999_999,
    // no real worker is asked about or stopped
    workers: { find: async () => null, stop: async () => 'failed' }
  })
  const states = async () => (await table()).filter((p) => mine.has(p.pid) && !p.zombie).map((p) => p.stopped)

  const started = Date.now()
  const view = await control.look(key)
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual([view.block, view.actions, view.rows.map((r) => [r.count, r.depth])], [null, ['pause', 'lower', 'stop'], [[1, 0], [2, 1]]])
  assert.deepEqual(outcome(await control.run(key, 'pause', view.seen)), DONE)
  assert.deepEqual(await states(), [true, true, true])
  assert.deepEqual(outcome(await press(control, 'resume', key)), DONE)
  assert.deepEqual(await states(), [false, false, false])
  assert.deepEqual(outcome(await press(control, 'stop', key)), DONE)
  assert.deepEqual(await states(), [])
  assert.deepEqual(store.get('held') ?? [], [])
  assert.deepEqual(violations, [])
})
