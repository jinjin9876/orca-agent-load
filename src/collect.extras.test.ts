// Disk, usage and stuck emulators attached to snapshots. The real adb, orca and df are not called; fake reads are injected.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { createCollector, type Deps } from './collect'
import { PATHS } from './config'
import type { Device, DiskFree, Extras, WeeklyUsage } from './extras'
import { BOT_LIST, GPU_CLIENTS, GPU_TOTAL, HOME, LSOF, NOW, psLine, REPO_LIST, SIMCTL, WORKTREES } from './fixtures/samples'
import type { Lang } from './i18n/index'

const GB = 1024 ** 3
const temps: string[] = []
/** only folders mkdtemp made are cleaned up */
afterEach(async () => {
  for (const dir of temps.splice(0)) if (dir.startsWith(`${tmpdir()}/rm-extras-`)) await rm(dir, { recursive: true })
})

interface Options {
  /** is there an emulator process, is an adb server running */
  emulator?: boolean
  adbServer?: boolean
  extras?: Partial<Extras> | null
  /** the emulator process's working folder (a bot's work folder makes it that bot's); without it the owner is unknown */
  cwd?: string
  /** a second emulator process of the same AVD */
  second?: boolean
}
/** A fake Mac answering each command with samples. The clock moves only with sleep. */
function mac({ emulator = false, adbServer = false, extras = {}, cwd, second = false }: Options = {}) {
  let now = NOW
  const calls: string[] = []
  const secs = () => (now - NOW) / 1000
  const ps = () =>
    [
      psLine({ pid: 400, time: `0:${(secs() + 1).toFixed(2)}`, name: 'WindowServer', command: '/System/Library/WindowServer' }),
      emulator && psLine({ pid: 900, age: '08:30', time: `0:${(secs() * 3.1 + 5).toFixed(2)}`, name: 'qemu-system-aar', command: '/x/emulator/qemu-system-aarch64 -avd A -port 5554' }),
      second && psLine({ pid: 902, age: '09:30', time: `0:${(secs() * 3.1 + 5).toFixed(2)}`, name: 'qemu-system-aar', command: '/x/emulator/qemu-system-aarch64 -avd A -port 5556' }),
      adbServer && psLine({ pid: 901, name: 'adb', command: 'adb -L tcp:5037 fork-server server --reply-fd 4' })
    ].filter(Boolean).join('\n')
  const answers: Record<string, () => string> = {
    ps, lsof: () => (cwd ? `${LSOF}${[900, 902].map((pid) => `p${pid}\nfcwd\nn${cwd}\n`).join('')}` : LSOF), 'ioreg clients': () => GPU_CLIENTS, 'ioreg total': () => GPU_TOTAL,
    memory_pressure: () => 'System-wide memory free percentage: 75%', python3: () => '400 10', xcrun: () => SIMCTL,
    'orca bot': () => BOT_LIST, 'orca repo': () => REPO_LIST, orca: () => WORKTREES, git: () => ''
  }
  const deps: Deps = {
    home: HOME, platform: 'darwin', cores: 10, memory: 1000, now: () => now,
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
      return answers[name]()
    }
  }
  if (extras) {
    deps.extras = {
      disk: async () => null, usage: async () => null,
      devices: async () => { calls.push('devices'); return [] },
      ...extras
    }
  }
  return { deps, calls }
}
const snap = (m: ReturnType<typeof mac>, rule?: () => Promise<unknown>) =>
  createCollector(m.deps, async () => ({}), undefined, undefined, undefined, { diskRule: rule }).snapshot(false, 'ko' as Lang)

test('disk: low below the threshold, not above; the threshold follows settings, defaults if odd', async () => {
  const disk: DiskFree = { free: 18 * GB, total: 250 * GB }
  const m = () => mac({ extras: { disk: async () => disk } })
  assert.deepEqual((await snap(m())).disk, { free: 18 * GB, total: 250 * GB, low: true })
  // 10% of 250GB is 25GB, so 18GB is low; lowering the threshold to 5% and 10GB makes it not low
  assert.equal((await snap(m(), async () => ({ pct: 5, gb: 10 }))).disk?.low, false)
  for (const bad of [null, 'x', { pct: -1, gb: 20 }, { pct: 10 }, { pct: 10, gb: 'a' }, { pct: 101, gb: 20 }, []]) {
    assert.equal((await snap(m(), async () => bad)).disk?.low, true, JSON.stringify(bad))
  }
  assert.equal((await snap(m(), () => Promise.reject(new Error('storage error')))).disk?.low, true)
})

test('disk: if unread the field is absent with the reason in errors; the rest appear', async () => {
  const s = await snap(mac({ extras: { disk: async () => null } }))
  assert.equal(s.disk, null)
  assert.deepEqual(s.errors.map((e) => e.source), ['디스크 여유'])
  assert.equal(s.cpu?.used, 2)
})

test('a worker without the new reads (no extras) gives no new fields', async () => {
  const s = await snap(mac({ extras: null }))
  assert.deepEqual([s.disk, s.usage, s.stuck], [undefined, undefined, undefined])
  assert.deepEqual(s.errors, [])
})

async function withLog(lines: string[]): Promise<string> {
  const home = await mkdtemp(`${tmpdir()}/rm-extras-`)
  temps.push(home)
  await mkdir(`${home}/${PATHS.macLoad}`, { recursive: true })
  await writeFile(`${home}/${PATHS.macLoad}/history.log`, `${lines.join('\n')}\n`, { flag: 'w' })
  return home
}

test('usage: percent and reset time, with this week\'s (reset minus window) HOLD_USAGE count', async () => {
  const usage: WeeklyUsage = { percent: 62, resetsAt: NOW + 3 * 86_400_000, windowMinutes: 10080 }
  const since = Math.floor((usage.resetsAt - usage.windowMinutes * 60_000) / 1000)
  const home = await withLog([
    `${since - 10} worker HOLD_USAGE 1 0 0 1 demo-grid 11`,
    `${since + 10} worker HOLD_USAGE 1 0 0 1 demo-grid 12`,
    `${since + 20} worker HOLD_USAGE 1 0 0 1 demo-grid 12`,
    `${since + 30} headless HOLD_USAGE 1 0 0 1 demo-grid 13`
  ])
  const m = mac({ extras: { usage: async () => usage } })
  m.deps.home = home
  assert.deepEqual((await snap(m)).usage, { ...usage, holds: 2 })
})

test('usage: holds is null without the check tool\'s log, and the field is absent if usage is unread', async () => {
  const usage: WeeklyUsage = { percent: 90, resetsAt: NOW + 1000, windowMinutes: 10080 }
  assert.equal((await snap(mac({ extras: { usage: async () => usage } }))).usage?.holds, null)
  assert.equal((await snap(mac({ extras: { usage: async () => null } }))).usage, null)
})

const OFFLINE: Device[] = [{ serial: 'emulator-5554', state: 'offline', booted: null }]

test('stuck: asks when there is an emulator and an adb server, and gives the stuck one with its Now tab row key', async () => {
  const seen: unknown[] = []
  const m = mac({ emulator: true, adbServer: true, extras: { devices: async (_f, server) => (seen.push(server), OFFLINE) } })
  const s = await snap(m)
  assert.equal(s.stuck?.length, 1)
  const [one] = s.stuck!
  assert.deepEqual([one.serial, one.minutes], ['emulator-5554', 8])
  assert.ok(one.cpu >= 1, String(one.cpu))
  // the key is a row really on the Now tab (its stop button is used)
  assert.ok(one.key)
  const unit = s.groups.flatMap((g) => g.units).find((u) => u.id === one.key!.unit)
  assert.ok(unit?.items.some((i) => i.kind === one.key!.kind && i.name === one.key!.name))
  assert.equal(one.key!.kind, 'emulator')
  // command line and pid are nowhere in the snapshot: these are exactly the field names
  assert.deepEqual(Object.keys(one).sort(), ['canStop', 'cpu', 'key', 'minutes', 'serial'])
  assert.ok(!JSON.stringify(s).includes('-avd'))
  // adb is told the executable and port of the running server
  // a real server line is just 'adb'
  assert.deepEqual(seen, [{ pid: 901, exe: 'adb', port: 5037 }])
})

test('stuck: adb is not called without a running server (that would start one), nor without an emulator', async () => {
  const noServer = mac({ emulator: true, adbServer: false, extras: { devices: async () => OFFLINE } })
  assert.deepEqual((await snap(noServer)).stuck, [])
  assert.ok(!noServer.calls.includes('devices'))
  const noEmulator = mac({ emulator: false, adbServer: true, extras: { devices: async () => OFFLINE } })
  assert.deepEqual((await snap(noEmulator)).stuck, [])
  assert.ok(!noEmulator.calls.includes('devices'))
})

test('stuck: a fully booted emulator is not warned about', async () => {
  const m = mac({ emulator: true, adbServer: true, extras: { devices: async () => [{ serial: 'emulator-5554', state: 'device', booted: true }] } })
  assert.deepEqual((await snap(m)).stuck, [])
})

// the warning's stop button goes only to a stoppable row holding just this process
const WORKER_TREE = `${HOME}/orca/workspaces/demo-grid/reef`
/** Reads with a collector linking the demo-grid project to the Beta bot. The bot folder is made in a temporary home. */
const stuckOf = async (options: Options) => {
  const m = mac({ emulator: true, adbServer: true, extras: { devices: async () => OFFLINE }, ...options })
  const home = await mkdtemp(`${tmpdir()}/rm-extras-`)
  temps.push(home)
  await mkdir(`${home}/${PATHS.bots}/beta`, { recursive: true })
  await writeFile(`${home}/${PATHS.bots}/beta/bot.json`, JSON.stringify({ id: 'beta', name: 'Beta' }), { flag: 'w' })
  m.deps.home = home
  return (await createCollector(m.deps, async () => ({ 'demo-grid': 'beta' })).snapshot(false, 'ko' as Lang)).stuck!
}

test('stuck: an emulator in a bot\'s work folder can be stopped', async () => {
  const [one] = await stuckOf({ cwd: WORKER_TREE })
  assert.equal(one.canStop, true)
})

test('stuck: if the owner is not a bot (unknown) the warning and row key (badge) stay but it is not stoppable', async () => {
  const [one] = await stuckOf({})
  assert.ok(one.key)
  assert.equal(one.canStop, false)
})

test('stuck: with two emulator processes in the row, the stuck one cannot be stopped alone, so it is not stoppable', async () => {
  const found = await stuckOf({ cwd: WORKER_TREE, second: true })
  assert.equal(found.length, 1)
  assert.equal(found[0].canStop, false)
})

test('usage: counts held jobs from the start of the week even when the week\'s log exceeds 2MB', async () => {
  const usage: WeeklyUsage = { percent: 62, resetsAt: NOW + 3 * 86_400_000, windowMinutes: 10080 }
  const since = Math.floor((usage.resetsAt - usage.windowMinutes * 60_000) / 1000)
  // one line before the week, two held jobs at its start, then more than 2MB of other lines, one held job at the end
  const filler = Array.from({ length: 60_000 }, (_, i) => `${since + 100 + i} worker OK 1 0 0 1 demo-grid ${1000 + (i % 50)}`)
  const home = await withLog([
    `${since - 10} worker HOLD_USAGE 1 0 0 1 demo-grid 11`,
    `${since + 10} worker HOLD_USAGE 1 0 0 1 demo-grid 12`,
    `${since + 20} worker HOLD_USAGE 1 0 0 1 demo-grid 13`,
    ...filler,
    `${since + 90_000} worker HOLD_USAGE 1 0 0 1 demo-grid 14`
  ])
  assert.ok(filler.join('\n').length > 2 * 1024 * 1024)
  const m = mac({ extras: { usage: async () => usage } })
  m.deps.home = home
  assert.equal((await snap(m)).usage?.holds, 3)
})

test('usage: the week\'s log stays cached even if the reset time\'s milliseconds differ per read', async () => {
  const base = NOW + 3 * 86_400_000
  let ms = 0
  const usage = async (): Promise<WeeklyUsage> => ({ percent: 62, resetsAt: base + ms++, windowMinutes: 10080 })
  const since = Math.floor((base - 10080 * 60_000) / 1000)
  const home = await withLog([`${since + 10} worker HOLD_USAGE 1 0 0 1 demo-grid 12`])
  const m = mac({ extras: { usage } })
  m.deps.home = home
  const collector = createCollector(m.deps, async () => ({}))
  assert.equal((await collector.snapshot(false, 'ko' as Lang)).usage?.holds, 1)
  await writeFile(`${home}/${PATHS.macLoad}/history.log`, [10, 20].map((s) => `${since + s} worker HOLD_USAGE 1 0 0 1 demo-grid ${s}\n`).join(''), { flag: 'w' })
  assert.equal((await collector.snapshot(false, 'ko' as Lang)).usage?.holds, 1)
})
