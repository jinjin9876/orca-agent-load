// Free disk space, weekly usage, stuck emulators. Judgements are pure functions; commands go through a fake runner.
// The real adb, orca and df are never called. Only fake paths such as /nonexistent.
import { assert, test } from 'orca/testing'
import {
  adbCandidates, adbDevices, adbDevicesRead, adbServerOf, createExtras, diskFree, diskLow, DISK_RULE, emulatorPort, holdsSince, STUCK_RULE, stuckEmulators, weeklyUsage, type ProcView
} from './extras'

const GB = 1024 ** 3
const ok = (value: string) => async () => value

// ── disk ────────────────────────────────────────────────

test('disk: reads free and total through statfs', async () => {
  const free = await diskFree(ok(''), '/nonexistent/home', async () => ({ bsize: 4096, blocks: 1000, bavail: 250 }))
  assert.deepEqual(free, { free: 250 * 4096, total: 1000 * 4096 })
})

test('disk: reads df -k when statfs fails', async () => {
  const calls: string[][] = []
  const df = 'Filesystem   1024-blocks      Used Available Capacity iused ifree %iused  Mounted on\n/dev/disk3s5   1000000000 800000000 200000000    80%  1  2 0%  /System/Volumes/Data\n'
  const free = await diskFree(async (file, args) => (calls.push([file, ...args]), df), '/nonexistent/home', async () => { throw new Error('missing') })
  assert.deepEqual(free, { free: 200000000 * 1024, total: 1000000000 * 1024 })
  assert.deepEqual(calls, [['/bin/df', '-k', '/nonexistent/home']])
})

test('disk: null when both fail or values are odd', async () => {
  const broken = async () => { throw new Error('missing') }
  assert.equal(await diskFree(broken, '/nonexistent/home', broken), null)
  assert.equal(await diskFree(ok('이상한 글'), '/nonexistent/home', broken), null)
  assert.equal(await diskFree(ok(''), '/nonexistent/home', async () => ({ bsize: 4096, blocks: 0, bavail: 0 })), null)
  assert.equal(await diskFree(ok(''), '/nonexistent/home', async () => ({ bsize: 4096, blocks: 100, bavail: 200 })), null)
  assert.equal(await diskFree(ok(''), '/nonexistent/home', async () => ({ bsize: NaN, blocks: 100, bavail: 20 })), null)
})

test('disk threshold: only below the larger of 10% and 20GB, not when exactly equal', () => {
  // on a 500GB disk 10% (50GB) is larger
  assert.equal(diskLow(50 * GB, 500 * GB, DISK_RULE), false)
  assert.equal(diskLow(50 * GB - 1, 500 * GB, DISK_RULE), true)
  // on a 128GB disk 20GB is larger (10% is 12.8GB)
  assert.equal(diskLow(20 * GB, 128 * GB, DISK_RULE), false)
  assert.equal(diskLow(20 * GB - 1, 128 * GB, DISK_RULE), true)
  // a user threshold is used
  assert.equal(diskLow(15 * GB, 128 * GB, { pct: 5, gb: 10 }), false)
})

test('disk threshold: never low with a total of 0 or odd values', () => {
  assert.equal(diskLow(0, 0, DISK_RULE), false)
  assert.equal(diskLow(NaN, 100 * GB, DISK_RULE), false)
  assert.equal(diskLow(1, 100 * GB, { pct: NaN, gb: NaN }), false)
})

// ── weekly usage ────────────────────────────────────────

const account = (weekly: unknown, more: Record<string, unknown> = {}) => ({ result: { rateLimits: { claude: { status: 'ok', weekly, ...more } } } })
const WEEK = { usedPercent: 62, windowMinutes: 10080, resetsAt: 1796979600269 }

test('weekly usage: reads percent, reset time (ms) and window length', () => {
  assert.deepEqual(weeklyUsage(account(WEEK)), { percent: 62, resetsAt: 1796979600269, windowMinutes: 10080 })
})

test('weekly usage: 0 and 100 are accepted; 150, -1 and text hide it', () => {
  assert.equal(weeklyUsage(account({ ...WEEK, usedPercent: 0 }))?.percent, 0)
  assert.equal(weeklyUsage(account({ ...WEEK, usedPercent: 100 }))?.percent, 100)
  for (const bad of [150, -1, '62', null, NaN, Infinity]) assert.equal(weeklyUsage(account({ ...WEEK, usedPercent: bad })), null, String(bad))
})

test('weekly usage: null without claude, a status other than ok or a broken shape', () => {
  assert.equal(weeklyUsage(null), null)
  assert.equal(weeklyUsage('깨진 글'), null)
  assert.equal(weeklyUsage([]), null)
  assert.equal(weeklyUsage({ result: { rateLimits: {} } }), null)
  assert.equal(weeklyUsage({ result: { rateLimits: { claude: null } } }), null)
  assert.equal(weeklyUsage(account(WEEK, { status: 'error' })), null)
  assert.equal(weeklyUsage(account(null)), null)
  assert.equal(weeklyUsage(account({ ...WEEK, resetsAt: 'soon' })), null)
  assert.equal(weeklyUsage(account({ ...WEEK, resetsAt: -5 })), null)
  assert.equal(weeklyUsage(account({ ...WEEK, windowMinutes: 0 })), null)
})

// ── work held back because usage was high ───────────────

test('held work: jobs that got HOLD_USAGE this week count once each, however many lines per pid', () => {
  const lines = [
    '1795000100 worker HOLD_USAGE 1.00 0 0 1 bot:kit 1001',
    '1795000160 worker HOLD_USAGE 1.00 0 0 1 bot:kit 1001',
    '1795010200 worker HOLD_USAGE 2.00 0 0 1 bot:demo 1002',
    '1795010201 headless OK 2.00 0 0 0 bot:demo 1003',
    '이상한 줄',
    ''
  ]
  assert.equal(holdsSince(lines, 1795000000), 2)
})

test('held work: the boundary (same time as since) counts, earlier does not, no lines gives 0', () => {
  const lines = ['100 worker HOLD_USAGE 1 0 0 1 p 7']
  assert.equal(holdsSince(lines, 100), 1)
  assert.equal(holdsSince(lines, 101), 0)
  assert.equal(holdsSince([], 0), 0)
  // lines without 9 columns and lines that are not HOLD_USAGE are not counted
  assert.equal(holdsSince(['100 worker HOLD_USAGE 1 0 0 1 p'], 0), 0)
})

// ── emulator stuck while booting ────────────────────────

test('port: reads both -port and emulator-number; null if out of range or missing', () => {
  assert.equal(emulatorPort('/x/qemu-system-aarch64 -avd A -port 5554 -no-audio'), 5554)
  assert.equal(emulatorPort('/x/qemu-system-aarch64 -avd A -ports 5556,5557'), 5556)
  assert.equal(emulatorPort('/x/qemu-system-aarch64 -avd A'), null)
  assert.equal(emulatorPort('/x/qemu-system-aarch64 -port 99999'), null)
  assert.equal(emulatorPort('/x/qemu-system-aarch64 -port abc'), null)
})

const NOW = 1_000_000
/** age is seconds since start */
const proc = (more: Partial<ProcView> & { age?: number } = {}): ProcView => {
  const { age = 8 * 60, ...rest } = more
  return { pid: 10, command: '/x/qemu-system-aarch64 -avd A -port 5554', startedAt: NOW - age * 1000, cpu: 3.1, key: { unit: 'u', kind: 'emulator', name: 'Android emulator' }, ...rest }
}
const offline = { serial: 'emulator-5554', state: 'offline', booted: null }

test('stuck: warns when offline or not booted, over 5 minutes at 1 core or more', () => {
  const [one] = stuckEmulators([offline], [proc()], NOW, STUCK_RULE)
  assert.deepEqual(one, { pid: 10, serial: 'emulator-5554', minutes: 8, cpu: 3.1, key: { unit: 'u', kind: 'emulator', name: 'Android emulator' } })
  assert.equal(stuckEmulators([{ serial: 'emulator-5554', state: 'device', booted: false }], [proc()], NOW, STUCK_RULE).length, 1)
})

test('stuck: 4m59s is not, 5m01s is (exactly 5 minutes is not "over")', () => {
  const at = (age: number) => stuckEmulators([offline], [proc({ age })], NOW, STUCK_RULE).length
  assert.equal(at(4 * 60 + 59), 0)
  assert.equal(at(5 * 60), 0)
  assert.equal(at(5 * 60 + 1), 1)
})

test('stuck: 0.99 cores is not, 1.0 is', () => {
  const at = (cpu: number) => stuckEmulators([offline], [proc({ cpu })], NOW, STUCK_RULE).length
  assert.equal(at(0.99), 0)
  assert.equal(at(1.0), 1)
})

test('stuck: no warning for booted, unknown or unauthorised devices', () => {
  assert.equal(stuckEmulators([{ serial: 'emulator-5554', state: 'device', booted: true }], [proc()], NOW, STUCK_RULE).length, 0)
  assert.equal(stuckEmulators([{ serial: 'emulator-5554', state: 'device', booted: null }], [proc()], NOW, STUCK_RULE).length, 0)
  assert.equal(stuckEmulators([{ serial: 'emulator-5554', state: 'unauthorized', booted: null }], [proc()], NOW, STUCK_RULE).length, 0)
})

test('stuck: no warning when adb fails and there is no device list', () => {
  assert.deepEqual(stuckEmulators([], [proc()], NOW, STUCK_RULE), [])
})

test('stuck: without a linked row it only warns, with no key (no stop button)', () => {
  const [one] = stuckEmulators([offline], [proc({ key: null })], NOW, STUCK_RULE)
  assert.equal(one.key, null)
  assert.equal(one.serial, 'emulator-5554')
})

test('stuck: without a port it links only when there is exactly one emulator and one stuck device', () => {
  const noPort = proc({ command: '/x/qemu-system-aarch64 -avd A' })
  assert.equal(stuckEmulators([offline], [noPort], NOW, STUCK_RULE).length, 1)
  const two = [offline, { serial: 'emulator-5556', state: 'offline', booted: null }]
  assert.equal(stuckEmulators(two, [noPort], NOW, STUCK_RULE).length, 0)
  assert.equal(stuckEmulators([offline], [noPort, proc({ pid: 11, command: '/x/qemu-system-aarch64 -avd B' })], NOW, STUCK_RULE).length, 0)
})

test('stuck: a non-emulator device (an offline real phone) is not stuck', () => {
  const noPort = proc({ command: '/x/qemu-system-aarch64 -avd A' })
  assert.deepEqual(stuckEmulators([{ serial: 'ABC123', state: 'offline', booted: null }], [noPort], NOW, STUCK_RULE), [])
  assert.deepEqual(stuckEmulators([{ serial: 'ABC123', state: 'offline', booted: null }], [proc()], NOW, STUCK_RULE), [])
  // one healthy emulator and an offline real phone: the healthy emulator without a port must not be warned
  const healthy = { serial: 'emulator-5554', state: 'device', booted: true }
  assert.deepEqual(stuckEmulators([healthy, { serial: 'ABC123', state: 'offline', booted: null }], [noPort], NOW, STUCK_RULE), [])
})

test('stuck: a port-less emulator links only when adb lists that one emulator (not confusing a healthy one with a leftover offline entry)', () => {
  const noPort = proc({ command: '/x/qemu-system-aarch64 -avd A' })
  // a healthy B (booted) and a leftover offline entry of one that quit: B must not be warned
  const devs = [{ serial: 'emulator-5554', state: 'device', booted: true }, { serial: 'emulator-5556', state: 'offline', booted: null }]
  assert.deepEqual(stuckEmulators(devs, [noPort], NOW, STUCK_RULE), [])
  // with a real phone present, it still links if that is the only emulator
  assert.equal(stuckEmulators([offline, { serial: 'ABC123', state: 'device', booted: null }], [noPort], NOW, STUCK_RULE).length, 1)
})

test('stuck (concurrency): if the emulator quit while adb was asked, there is no process and no warning', () => {
  assert.deepEqual(stuckEmulators([offline], [], NOW, STUCK_RULE), [])
  // if only a process on another port remains, it is not linked to that device
  assert.deepEqual(stuckEmulators([offline], [proc({ command: '/x/qemu-system-aarch64 -port 5556' })], NOW, STUCK_RULE), [])
})

test('stuck: with several, only the stuck ones', () => {
  const devs = [offline, { serial: 'emulator-5556', state: 'device', booted: true }]
  const procs = [proc(), proc({ pid: 11, command: '/x/qemu-system-aarch64 -port 5556' })]
  assert.deepEqual(stuckEmulators(devs, procs, NOW, STUCK_RULE).map((s) => s.serial), ['emulator-5554'])
})

// ── adb ─────────────────────────────────────────────────

test('reads adb devices -l output, dropping the header, daemon notices and odd lines', () => {
  const text = [
    '* daemon not running; starting now at tcp:5037',
    'List of devices attached',
    'emulator-5554          device product:sdk model:Pixel transport_id:1',
    'emulator-5556          offline transport_id:2',
    'ABC123                 unauthorized usb:1-1 transport_id:3',
    '',
    '깨진'
  ].join('\n')
  assert.deepEqual(adbDevices(text), [
    { serial: 'emulator-5554', state: 'device' },
    { serial: 'emulator-5556', state: 'offline' },
    { serial: 'ABC123', state: 'unauthorized' }
  ])
  assert.deepEqual(adbDevices(''), [])
})

test('adb candidates: fixed places only, skipping unset environment variables', () => {
  assert.deepEqual(adbCandidates({}, '/nonexistent/home'), [
    '/nonexistent/home/Library/Android/sdk/platform-tools/adb',
    '/opt/homebrew/share/android-commandlinetools/platform-tools/adb',
    '/usr/local/share/android-commandlinetools/platform-tools/adb'
  ])
  const first = adbCandidates({ ANDROID_HOME: '/nonexistent/a', ANDROID_SDK_ROOT: '/nonexistent/b' }, '/nonexistent/home')
  assert.deepEqual(first.slice(0, 2), ['/nonexistent/a/platform-tools/adb', '/nonexistent/b/platform-tools/adb'])
  // relative or empty values are not trusted
  assert.equal(adbCandidates({ ANDROID_HOME: 'relative' }, '/nonexistent/home').length, 3)
  assert.equal(adbCandidates({ ANDROID_HOME: '' }, '/nonexistent/home').length, 3)
})

test('device read: one devices -l, one getprop per booted emulator; a failed getprop is null', async () => {
  const calls: string[] = []
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, ...args].join(' '))
    if (args[0] === 'devices') return 'List of devices attached\nemulator-5554 device\nemulator-5556 device\nemulator-5558 offline\nABC123 device\n'
    if (args[1] === 'emulator-5554') return '1\n'
    throw new Error('timed out')
  }
  const devs = await adbDevicesRead(run, '/nonexistent/adb')
  assert.deepEqual(devs, [
    { serial: 'emulator-5554', state: 'device', booted: true },
    { serial: 'emulator-5556', state: 'device', booted: null },
    { serial: 'emulator-5558', state: 'offline', booted: null },
    { serial: 'ABC123', state: 'device', booted: null }
  ])
  assert.equal(calls.filter((c) => c.includes('devices')).length, 1)
  // real devices (not emulators) are not asked
  assert.ok(!calls.some((c) => c.includes('ABC123') && c.includes('getprop')))
})

test('device read: a device not yet booted is booted false (empty or 0)', async () => {
  const run = async (_f: string, args: readonly string[]) => (args[0] === 'devices' ? 'emulator-5554 device\nemulator-5556 device\n' : args[1] === 'emulator-5554' ? '' : '0\n')
  const devs = await adbDevicesRead(run, '/nonexistent/adb')
  assert.deepEqual(devs.map((d) => d.booted), [false, false])
})

test('device read: empty list if adb fails or exceeds 5 seconds (no warning)', async () => {
  assert.deepEqual(await adbDevicesRead(async () => { throw new Error('timed out') }, '/nonexistent/adb'), [])
})

// ── adb server ──────────────────────────────────────────

test('adb server: reads executable and port from the ps server line (fork-server); null if not a server', () => {
  const server = (command: string, name = 'adb', pid = 901) => ({ pid, name, command })
  // a real server line is just 'adb' (argv[0] is the name when adb re-runs itself); lines starting with a path are read too
  assert.deepEqual(adbServerOf([server('adb -L tcp:5037 fork-server server --reply-fd 4')]), { pid: 901, exe: 'adb', port: 5037 })
  assert.deepEqual(adbServerOf([server('/x/platform-tools/adb -L tcp:5038 fork-server server --reply-fd 4')]), { pid: 901, exe: '/x/platform-tools/adb', port: 5038 })
  // the default port without -L
  assert.equal(adbServerOf([server('adb fork-server server')])?.port, 5037)
  // client lines (adb devices, kill-server, start-server) and processes other than adb are not servers
  for (const line of ['/x/platform-tools/adb devices -l', '/x/platform-tools/adb kill-server', '/x/platform-tools/adb start-server', 'adb server']) assert.equal(adbServerOf([server(line)]), null, line)
  assert.equal(adbServerOf([server('/usr/bin/grep adb fork-server server', 'grep')]), null)
  assert.equal(adbServerOf([]), null)
})

const ADB = '/nonexistent/sdk/platform-tools/adb'
const ADB2 = '/nonexistent/home/Library/Android/sdk/platform-tools/adb'
/** the real shape of lsof -Fin: the executable is the first set (f, i, n), then libraries */
const lsofOf = (path: string, inode: number | null = 7) => `p901\nftxt\n${inode === null ? '' : `i${inode}\n`}n${path}\nftxt\ni99\nn/usr/lib/dyld\n`
interface Rig {
  env?: Record<string, string | undefined>
  running?: string | Error
  real?: (p: string) => Promise<string>
  inode?: (p: string) => Promise<number>
  /** candidates that exist */
  have?: string[]
}
function adbRig({ env = { ANDROID_HOME: '/nonexistent/sdk' }, running = lsofOf(ADB), real = async (p) => p, inode = async () => 7, have = [ADB] }: Rig = {}) {
  const calls: string[] = []
  const extras = createExtras({
    run: async (file, args) => {
      calls.push([file, ...args].join(' '))
      if (file === '/usr/sbin/lsof') {
        if (running instanceof Error) throw running
        return running
      }
      return args[0] === 'devices' ? 'List of devices attached\nemulator-5554 offline\n' : '1'
    },
    home: '/nonexistent/home', now: () => 0, env, orca: '/nonexistent/orca', exists: async (path) => have.includes(path), realpath: real, inode
  })
  return { extras, calls }
}
const adbCalls = (calls: string[]) => calls.filter((c) => c.startsWith('/nonexistent/') && c.includes('devices'))
/** the server line has its real shape: just the name adb */
const SERVER = { pid: 901, exe: 'adb', port: 5037 }

test('adb read: asks only when the running server is the chosen adb (compared by the file actually running) on the same port', async () => {
  const same = adbRig()
  assert.deepEqual((await same.extras.devices(false, SERVER)).map((d) => d.serial), ['emulator-5554'])
  assert.equal(adbCalls(same.calls).length, 1)
  assert.ok(same.calls.includes('/usr/sbin/lsof -a -p 901 -d txt -Fin'))
  // even with a full path on the command line, argv[0] is not trusted; the real executable is asked
  const spoof = adbRig({ running: lsofOf('/nonexistent/other/adb') })
  assert.deepEqual(await spoof.extras.devices(false, { pid: 901, exe: ADB, port: 5037 }), [])
  assert.deepEqual(adbCalls(spoof.calls), [])
  // without a server or on another port adb is not called (calling would start or restart a server)
  for (const server of [null, undefined, { ...SERVER, port: 5038 }]) {
    const other = adbRig()
    assert.deepEqual(await other.extras.devices(false, server), [], JSON.stringify(server))
    assert.deepEqual(adbCalls(other.calls), [], JSON.stringify(server))
  }
  // with no chosen adb, lsof is not called either
  const none = adbRig({ have: [] })
  assert.deepEqual(await none.extras.devices(false, SERVER), [])
  assert.deepEqual(none.calls, [])
})

test('adb read: not called when lsof fails, gives no path or the pid is odd', async () => {
  for (const [running, pid] of [[lsofOf('/nonexistent/other/adb'), 901], [new Error('timed out'), 901], ['', 901], ['p901\nftxt\ni7\nnadb\n', 901], ['p901\nftxt\n', 901], [lsofOf(ADB), 0], [lsofOf(ADB), -3], [lsofOf(ADB), 1.5]] as const) {
    const other = adbRig({ running })
    assert.deepEqual(await other.extras.devices(false, { ...SERVER, pid }), [], String(running) + pid)
    assert.deepEqual(adbCalls(other.calls), [], String(running) + pid)
  }
})

test('adb read: a linked adb path is compared by its resolved path (lsof gives real paths)', async () => {
  const real = async () => '/nonexistent/real/adb'
  const same = adbRig({ running: lsofOf('/nonexistent/real/adb'), real })
  assert.equal((await same.extras.devices(false, SERVER)).length, 1)
  // the link path as is differs from the real path
  const raw = adbRig({ running: lsofOf(ADB), real })
  assert.deepEqual(await raw.extras.devices(false, SERVER), [])
  // not asked if the link cannot be resolved
  const broken = adbRig({ real: async () => { throw new Error('missing') } })
  assert.deepEqual(await broken.extras.devices(false, SERVER), [])
})

test('adb read: with several candidates, calls the one that is the server\'s file (warns even if Orca\'s environment has no ANDROID_HOME)', async () => {
  // Both the environment candidate (ADB) and the home one (ADB2) exist and the server uses the home one.
  // Each candidate has its own inode: only the server file (ADB2) has inode 7. The inode of a non-matching candidate must not be used.
  const inodes: Record<string, number> = { [ADB]: 5, [ADB2]: 7 }
  const rig = adbRig({ have: [ADB, ADB2], running: lsofOf(ADB2, 7), inode: async (p) => inodes[p] ?? 0 })
  assert.equal((await rig.extras.devices(false, SERVER)).length, 1)
  assert.ok(rig.calls.some((c) => c.startsWith(`${ADB2} devices`)))
  assert.ok(!rig.calls.some((c) => c.startsWith(`${ADB} devices`)))
  // if no candidate is the server's file, nothing is called
  const none = adbRig({ have: [ADB, ADB2], running: lsofOf('/nonexistent/third/adb') })
  assert.deepEqual(await none.extras.devices(false, SERVER), [])
  assert.deepEqual(adbCalls(none.calls), [])
})

test('adb read: not asked if the inode differs under the same path (adb replaced while the server runs)', async () => {
  const swapped = adbRig({ running: lsofOf(ADB, 7), inode: async () => 8 })
  assert.deepEqual(await swapped.extras.devices(false, SERVER), [])
  assert.deepEqual(adbCalls(swapped.calls), [])
  // not asked if lsof gives no inode or stat fails
  const noInode = adbRig({ running: lsofOf(ADB, null) })
  assert.deepEqual(await noInode.extras.devices(false, SERVER), [])
  const noStat = adbRig({ inode: async () => { throw new Error('missing') } })
  assert.deepEqual(await noStat.extras.devices(false, SERVER), [])
  assert.deepEqual(adbCalls(noStat.calls), [])
})

test('adb read: not asked if our port (ANDROID_ADB_SERVER_PORT) differs from the server\'s or ADB_SERVER_SOCKET is set', async () => {
  const diff = adbRig({ env: { ANDROID_HOME: '/nonexistent/sdk', ANDROID_ADB_SERVER_PORT: '5039' } })
  assert.deepEqual(await diff.extras.devices(false, SERVER), [])
  assert.deepEqual(adbCalls(diff.calls), [])
  const same = adbRig({ env: { ANDROID_HOME: '/nonexistent/sdk', ANDROID_ADB_SERVER_PORT: '5039' } })
  assert.equal((await same.extras.devices(false, { ...SERVER, port: 5039 })).length, 1)
  // a broken value counts as the default port
  const broken = adbRig({ env: { ANDROID_HOME: '/nonexistent/sdk', ANDROID_ADB_SERVER_PORT: 'abc' } })
  assert.equal((await broken.extras.devices(false, SERVER)).length, 1)
  const socket = adbRig({ env: { ANDROID_HOME: '/nonexistent/sdk', ADB_SERVER_SOCKET: 'tcp:5038' } })
  assert.deepEqual(await socket.extras.devices(false, SERVER), [])
  assert.deepEqual(adbCalls(socket.calls), [])
})

test('adb candidates: none with the test environment variable (so tests never call the real adb)', () => {
  assert.deepEqual(adbCandidates({ AGENT_LOAD_NO_ADB: '1', ANDROID_HOME: '/nonexistent/a' }, '/nonexistent/home'), [])
})
