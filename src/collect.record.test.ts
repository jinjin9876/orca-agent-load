// Reads used by the recorder. A light read calls no heavy command (lsof, orca, simctl) and reads ps once.
import { assert, test } from 'orca/testing'
import { createCollector, type Deps } from './collect'
import type { Extras } from './extras'
import { BOT_LIST, GPU_CLIENTS, GPU_TOTAL, HOME, LSOF, NOW, psLine, REPO_LIST, SIMCTL, WORKTREES } from './fixtures/samples'

const MIN = 60_000
/**
 * A fake Mac answering each command with samples. The clock moves only with tick. delay is the ms each command waits
 * (to see overlaps).
 */
function mac(delay = 0) {
  let now = NOW
  const calls: string[] = []
  const live = new Map<string, number>()
  const most = new Map<string, number>()
  const secs = () => (now - NOW) / 1000
  const answers: Record<string, () => string> = {
    ps: () => psLine({ pid: 400, time: `0:${(secs() + 1).toFixed(2)}`, name: 'WindowServer', command: '/System/Library/WindowServer' }),
    lsof: () => LSOF, 'ioreg clients': () => GPU_CLIENTS, 'ioreg total': () => GPU_TOTAL,
    memory_pressure: () => 'System-wide memory free percentage: 75%', python3: () => '400 10', xcrun: () => SIMCTL,
    'orca bot': () => BOT_LIST, 'orca repo': () => REPO_LIST, orca: () => WORKTREES, git: () => ''
  }
  const extraCalls: string[] = []
  const extras: Extras = {
    disk: async () => (extraCalls.push('disk'), { free: 100, total: 250 }),
    usage: async () => (extraCalls.push('usage'), null),
    devices: async () => (extraCalls.push('devices'), [])
  }
  const deps: Deps = {
    home: HOME, platform: 'darwin', cores: 10, memory: 1000, now: () => now, extras,
    sleep: async (ms) => {
      const until = now + ms
      await new Promise((done) => setTimeout(done, 0))
      now = Math.max(now, until)
    },
    ticks: () => ({ busy: 100 + (now - NOW) * 2, total: 1000 + (now - NOW) * 10 }),
    async run(file, args) {
      const base = file.split('/').at(-1)!
      const name = base === 'ioreg' ? (args.includes('IOAccelerator') ? 'ioreg total' : 'ioreg clients') : base === 'orca' && (args[0] === 'bot' || args[0] === 'repo') ? `orca ${args[0]}` : base
      calls.push(name)
      live.set(name, (live.get(name) ?? 0) + 1)
      most.set(name, Math.max(most.get(name) ?? 0, live.get(name)!))
      if (delay) await new Promise((done) => setTimeout(done, delay))
      live.set(name, live.get(name)! - 1)
      return answers[name]()
    }
  }
  const count = (name: string) => calls.filter((c) => c === name).length
  return { deps, calls, count, most, extraCalls, tick: (ms: number) => (now += ms) }
}
const collector = (m: ReturnType<typeof mac>) => createCollector(m.deps, async () => ({}))

test('a heavy read reads lsof, orca and simctl afresh; a light read reuses that table', async () => {
  const m = mac()
  const c = collector(m)
  const first = await c.sample(true, 'en')
  assert.ok(first?.cpu)
  const heavy = ['lsof', 'orca', 'xcrun', 'orca bot', 'orca repo'].map(m.count)
  assert.deepEqual(heavy, [1, 1, 1, 1, 1])
  // light from a minute later: no heavy command at all within 10 minutes
  for (let i = 1; i <= 9; i++) {
    m.tick(MIN)
    assert.ok(await c.sample(false, 'en'))
  }
  assert.deepEqual(['lsof', 'orca', 'xcrun', 'orca bot', 'orca repo'].map(m.count), heavy)
  m.tick(MIN)
  await c.sample(true, 'en')
  assert.deepEqual(['lsof', 'orca', 'xcrun', 'orca bot', 'orca repo'].map(m.count), [2, 2, 2, 2, 2])
})

test('a light read reads ps once (CPU comes from the difference with an earlier read within 90 seconds)', async () => {
  const m = mac()
  const c = collector(m)
  await c.sample(true, 'en')
  const before = m.count('ps')
  m.tick(MIN)
  const s = await c.sample(false, 'en')
  assert.equal(m.count('ps') - before, 1)
  // the average over 60 seconds: with an earlier value the result is immediate
  assert.equal(s!.cpu?.used, 2)
  // the recorder's read calls neither per-bot GPU (ioreg per process) nor usage and adb
  assert.equal(m.count('ioreg clients'), 0)
  assert.deepEqual(m.extraCalls.filter((c) => c !== 'disk'), [])
})

test('a light read still gives whole-Mac values and disk', async () => {
  const m = mac()
  const c = collector(m)
  await c.sample(true, 'en')
  m.tick(MIN)
  const s = (await c.sample(false, 'en'))!
  assert.equal(s.gpu, 30)
  assert.deepEqual(s.memory, { total: 1000, used: 250 })
  // 100 of 250 bytes is below the threshold (20GB)
  assert.deepEqual(s.disk, { free: 100, total: 250, low: true })
})

test('the snapshot the panel read comes out as latest, and a light read does not change latest', async () => {
  const m = mac()
  const c = collector(m)
  assert.equal(c.latest(), null)
  const panel = await c.snapshot(false, 'en')
  assert.equal(c.latest()?.snapshot, panel)
  m.tick(MIN)
  await c.sample(false, 'en')
  assert.equal(c.latest()?.snapshot, panel)
})

test('panel and recorder reads do not overlap (never two ps at once)', async () => {
  const m = mac(5)
  const c = collector(m)
  await c.snapshot(false, 'en')
  m.tick(MIN)
  await Promise.all([c.snapshot(true, 'en'), c.sample(false, 'en'), c.sample(true, 'en')])
  assert.equal(m.most.get('ps'), 1)
  assert.ok((m.most.get('ioreg clients') ?? 0) <= 1)
})

test('off macOS a light read calls nothing either', async () => {
  const m = mac()
  m.deps.platform = 'linux'
  const c = collector(m)
  assert.equal(await c.sample(true, 'en'), null)
  assert.deepEqual(m.calls, [])
})

test('the recorder\'s read does not touch paused-job records (kept): the notice of a job that quit while paused stays until the panel opens', async () => {
  const m = mac()
  let kept = 0
  const c = createCollector(m.deps, async () => ({}), async () => (kept++, { list: [], ended: [] }))
  await c.sample(true, 'en')
  m.tick(MIN)
  await c.sample(false, 'en')
  assert.equal(kept, 0)
  await c.snapshot(false, 'en')
  assert.equal(kept, 1)
})
