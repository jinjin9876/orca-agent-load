import { assert, test } from 'orca/testing'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { autoRemotes, DISCOVERY, HOME, NOW, psLine, PROJECT_BOTS_SAMPLE, SIM_UDID, WORKTREES } from './fixtures/samples'
import { buildGroups, buildHeavyWork, buildJobs, createPlaces, findOwners, isBuildSlot, isEmulatorSlot, isTestSlot, TEST_MAX, workKind, type World } from './owners'
import { t } from './i18n/index'
import type { Group } from './protocol'
import { parsePs, parseWorktrees } from './read'

const T = NOW / 1000
type Line = Parameters<typeof psLine>[0] & { cwd?: string; cpu?: number; kids?: number; gpu?: number }
const CLAUDE = '/Users/u/.local/bin/claude --output-format stream-json --input-format stream-json --mcp-config {"token":"SECRET-1"}'

function world(lines: Line[], more: Partial<World> = {}): World {
  return {
    lang: 'ko', now: NOW, home: HOME,
    procs: parsePs(lines.map(psLine).join('\n')),
    cwds: new Map(lines.filter((l) => l.cwd).map((l) => [l.pid, l.cwd!.replace('~', HOME)])),
    cpu: new Map(lines.map((l) => [l.pid, (l.cpu ?? 0) + (l.kids ?? 0)])),
    own: new Map(lines.map((l) => [l.pid, l.cpu ?? 0])),
    gpu: new Map(lines.map((l) => [l.pid, l.gpu ?? 0])),
    worktrees: parseWorktrees(WORKTREES).worktrees,
    projectBots: PROJECT_BOTS_SAMPLE, discovery: DISCOVERY, remotes: autoRemotes(lines.flatMap((l) => (l.cwd ? [l.cwd.replace('~', HOME)] : []))),
    simulators: new Map([[SIM_UDID, 'iPhone 16']]), log: [], progress: [], unassigned: 0,
    ...more,
    ...(more.projectBots && { projectBots: { ...PROJECT_BOTS_SAMPLE, ...more.projectBots } })
  }
}
function run(lines: Line[], more?: Partial<World>) {
  const w = world(lines, more)
  const places = createPlaces(w)
  const owners = findOwners(w, places)
  return { groups: buildGroups(w, owners, places), jobs: buildJobs(w, owners, places) }
}
/** as 'section/unit name/row name' text */
/** owner key of a row: a bot is bot:<folder name> (sample bot ids are folder names), "other" is etc */
const key = (id: string) => (id === 'etc' ? id : `bot:${id}`)
const lines = (groups: Group[], id: string) =>
  groups.find((g) => g.id === key(id))!.units.flatMap((u) => u.items.map((i) => `${u.section}/${u.name}/${i.name}${i.guess ? '?' : ''}${i.yielding ? '~' : ''}`))

test('what a worker started is grouped under that worker even if it runs in another folder', () => {
  const { groups } = run([
    { pid: 10, name: '2.1.333', command: CLAUDE, cwd: '~/orca/workspaces/demo-grid/reef', cpu: 0.3 },
    { pid: 11, ppid: 10, name: 'zsh', command: '/bin/zsh -c x', cwd: '~/orca/workspaces/demo-grid/reef' },
    { pid: 12, ppid: 11, pri: 20, name: 'godot', command: 'godot --headless gen', cwd: '~/work/demo-grid', cpu: 3.1 },
    { pid: 13, ppid: 11, name: 'qemu-system-aarc', command: '/sdk/qemu-system-aarch64 -avd Pixel_8 -x', cwd: '/', cpu: 0.6 },
    { pid: 14, ppid: 13, name: 'netsimd', command: '/sdk/netsimd', cpu: 0.1 },
    { pid: 20, name: '2.1.333', command: CLAUDE, cwd: '~/.orca/bots/beta', cpu: 0.1 },
    // ones whose parent ended and fell to launchd are found by folder
    { pid: 15, name: 'node', command: 'node /w/app/job.mjs SECRET-2', cwd: '~/orca/workspaces/demo-grid/reef/tools', cpu: 1 }
  ])
  assert.deepEqual(lines(groups, 'beta'), [
    'chat/Beta/claude', 'worker/로그인 화면 고치기/godot~', 'worker/로그인 화면 고치기/app/job',
    'worker/로그인 화면 고치기/Pixel 8 에뮬레이터', 'worker/로그인 화면 고치기/claude', 'worker/로그인 화면 고치기/zsh'
  ])
  const bot = groups.find((g) => g.id === key('beta'))!
  assert.equal(Number(bot.cpu.toFixed(2)), 5.2)
  const worker = bot.units[1]
  assert.deepEqual([worker.state, worker.doing], ['working', '파일 다시 만들기'])
  assert.equal(worker.items.find((i) => i.kind === 'emulator')!.count, 2)
})

test('finding the bot: follow the creating worker up, another bot\'s folder wins its bot, and the table', () => {
  const { groups } = run(
    [
      { pid: 9001, name: '2.1.333', command: CLAUDE, cwd: '~/orca/workspaces/demo-ios/gulf' },
      { pid: 2, name: '2.1.333', command: CLAUDE, cwd: '~/.orca/bots/theta' },
      { pid: 3, ppid: 2, name: 'xcodebuild', command: 'xcodebuild test', cwd: '~/work/demo-ios', cpu: 2 },
      { pid: 4, name: '2.1.333', command: CLAUDE, cwd: '~/orca/workspaces/side-tool/main-work' },
      { pid: 5, name: 'node', command: 'node', cwd: '~/work/New-Game', cpu: 1 },
      { pid: 6, name: 'node', command: 'node', cwd: '~/.orca/bots/_shared', cpu: 1 }
    ],
    { projectBots: { 'New-Game': 'epsilon' } }
  )
  assert.deepEqual(lines(groups, 'alpha'), ['worker/demo-ios/xcodebuild 빌드', 'worker/2.0.0 출시/claude'])
  assert.deepEqual(lines(groups, 'epsilon'), ['worker/New-Game/node'])
  assert.deepEqual(lines(groups, 'theta'), ['chat/Theta/claude', 'worker/작은 도구/claude'])
  assert.deepEqual(lines(groups, 'etc'), ['other/다른 앱/node'])
  // bots and projects using nothing have no row: only the three using bots and "other"
  assert.deepEqual(groups.map((g) => g.id), ['bot:alpha', 'bot:epsilon', 'bot:theta', 'etc'])
})

test('unattended runs: -auto folders and claude -p', () => {
  const auto = '/Users/u/.local/bin/claude -p SECRET-3 --output-format stream-json'
  const { groups, jobs } = run([
    { pid: 9001, name: 'bash', command: 'bash run.sh', cwd: '~/work/demo-grid-auto', age: '30:00' },
    { pid: 2, ppid: 9001, name: '2.1.333', command: auto, cwd: '~/work/demo-grid-auto', age: '20:00', cpu: 0.1 },
    { pid: 3, ppid: 2, name: 'java', command: 'java -cp x org.gradle.wrapper.GradleWrapperMain test', cwd: '~/work/demo-grid-auto', age: '15:00', cpu: 2 },
    { pid: 4, name: '2.1.333', command: CLAUDE, cwd: '~/.orca/bots/epsilon' },
    { pid: 5, ppid: 4, name: '2.1.333', command: auto, cwd: '~/.orca/bots/epsilon', age: '02:00' },
    // an Orca chat is not unattended even if its instructions contain -p
    { pid: 6, name: '2.1.333', command: `${CLAUDE} use -p here`, cwd: '~/.orca/bots/zeta' },
    { pid: 7, name: '2.1.333', command: 'claude --dangerously-skip-permissions mkdir -p a', cwd: '~/.orca/bots/eta' },
    { pid: 8, name: '2.1.333', command: 'claude --model opus --verbose -p x', cwd: '~/.orca/bots/delta', age: '01:00' }
  ])
  assert.deepEqual(lines(groups, 'beta'), ['auto/demo-grid-auto/Gradle 빌드', 'auto/demo-grid-auto/claude', 'auto/demo-grid-auto/run'])
  assert.deepEqual(lines(groups, 'epsilon'), ['chat/Epsilon/claude', 'auto/Epsilon/claude'])
  assert.deepEqual(lines(groups, 'zeta'), ['chat/Zeta/claude'])
  assert.deepEqual(lines(groups, 'eta'), ['chat/Eta/claude'])
  assert.deepEqual(
    jobs.filter((j) => j.type === 'auto' || j.type === 'build').map((j) => [j.bot.name, j.type, j.title, (NOW - j.since) / 60000]),
    [['Beta', 'auto', 'demo-grid-auto', 20], ['Beta', 'build', 'Gradle 빌드', 15], ['Epsilon', 'auto', 'Epsilon', 2], ['Delta', 'auto', 'Delta', 1]]
  )
})

const SIM: Line[] = [
  { pid: 50, age: '10:00', name: 'launchd_sim', command: `launchd_sim /Users/u/Library/Developer/CoreSimulator/Devices/${SIM_UDID}/data/var/run/launchd_bootstrap.plist`, cwd: '/' },
  { pid: 51, ppid: 50, name: 'SpringBoard', command: '/Library/Developer/SpringBoard', cwd: '/', cpu: 0.4 }
]
const DAEMON: Line = { pid: 60, name: 'java', command: 'java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.14', cwd: '~/.gradle/daemon/8.14', cpu: 1.5 }
const took = (project: string, ago: number) => ({ t: T - 600 - ago, kind: 'emulator', result: 'OK', project, pid: 1 })

test('simulators: guessed to the worker when one project got the slot, else owner unknown', () => {
  const worker: Line = { pid: 9001, name: '2.1.333', command: CLAUDE, cwd: '~/orca/workspaces/demo-ios/gulf' }
  assert.deepEqual(lines(run([worker, ...SIM], { log: [took('demo-ios', 60)] }).groups, 'alpha'), [
    'worker/2.0.0 출시/iPhone 16 시뮬레이터?', 'worker/2.0.0 출시/claude'
  ])
  assert.deepEqual(lines(run(SIM, { log: [took('demo-ios', 60)] }).groups, 'alpha'), ['worker/demo-ios/iPhone 16 시뮬레이터?'])
  assert.deepEqual(lines(run(SIM, { log: [took('demo-ios', 60), took('demo-board', 90)] }).groups, 'etc'), ['unknown/주인 모름/iPhone 16 시뮬레이터'])
  assert.deepEqual(lines(run(SIM).groups, 'etc'), ['unknown/주인 모름/iPhone 16 시뮬레이터'])
})

test('Gradle daemon: guessed when only one project runs Gradle, else owner unknown', () => {
  const gradle = (pid: number, cwd: string): Line => ({ pid, name: 'java', command: 'java org.gradle.wrapper.GradleWrapperMain', cwd, cpu: 0.1 })
  assert.deepEqual(lines(run([gradle(9001, '~/work/demo-android'), DAEMON]).groups, 'alpha'), [
    'worker/demo-android/Gradle 데몬?', 'worker/demo-android/Gradle 빌드'
  ])
  const two = run([gradle(9001, '~/work/demo-android'), gradle(2, '~/work/demo-board'), DAEMON]).groups
  assert.deepEqual(lines(two, 'etc'), ['unknown/주인 모름/Gradle 데몬'])
  assert.deepEqual(lines(run([DAEMON]).groups, 'etc'), ['unknown/주인 모름/Gradle 데몬'])
})

test('the daemon guess goes by kind, not label: the same when read in English', () => {
  const gradle = (pid: number, cwd: string): Line => ({ pid, name: 'java', command: 'java org.gradle.wrapper.GradleWrapperMain', cwd, cpu: 0.1 })
  const en = (lines: Line[]) => run(lines, { lang: 'en' }).groups
  assert.deepEqual(lines(en([gradle(9001, '~/work/demo-android'), DAEMON]), 'alpha'), ['worker/demo-android/Gradle daemon?', 'worker/demo-android/Gradle build'])
  assert.deepEqual(lines(en([gradle(9001, '~/work/demo-android'), gradle(2, '~/work/demo-board'), DAEMON]), 'etc'), ['unknown/Owner unknown/Gradle daemon'])
})

test('slot counting: only matching executables, not a grep or shell merely naming them', () => {
  const slot = (command: string, name = command.split(' ')[0].split('/').at(-1)!.slice(0, 16)) => {
    const [p] = parsePs(psLine({ pid: 9, name, command }))
    return isEmulatorSlot(p) ? 'emulator' : isBuildSlot(p) ? 'build' : null
  }
  assert.equal(slot('/sdk/emulator/qemu/qemu-system-aarch64 -avd Pixel_8'), 'emulator')
  assert.equal(slot('/jdk 21/Home/bin/java -cp x org.gradle.wrapper.GradleWrapperMain test', 'java'), 'build')
  assert.equal(slot('/jdk/bin/java -cp x org.gradle.launcher.GradleMain test'), 'build')
  assert.equal(slot('xcodebuild test -scheme A'), 'build')
  assert.equal(slot('/Applications/Godot.app/Contents/MacOS/Godot --headless --export-release iOS'), 'build')
  for (const command of [
    'grep -E qemu-system|GradleWrapperMain', 'pgrep -fl qemu-system', '/bin/zsh -c pgrep -f qemu-system; pgrep -x xcodebuild',
    '/bin/zsh -c "/jdk/bin/java x GradleWrapperMain"', '/bin/bash -c godot --headless --export-release iOS',
    '/jdk/bin/java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.14', 'claude --model x run xcodebuild and qemu-system'
  ]) assert.equal(slot(command), null, command)
})

const JAVA = '/opt/jdk/bin/java -Xmx64m -Dorg.gradle.appname=gradlew'
const DAEMON_JAVA = '/opt/jdk/bin/java -cp /h/dists/gradle-9.9.1/lib/gradle-daemon-main-9.9.1.jar -javaagent:/h/agents/gradle-instrumentation-agent-9.9.1.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.9.1'
/** lines counted and not counted as build slots: [ucomm of ps, command, counted] */
const GRADLE_LINES: readonly [string, string, boolean][] = [
  ['java', `${JAVA} -jar /Users/u/work/app/gradle/wrapper/gradle-wrapper.jar assembleDebug`, true],
  ['java', `${JAVA} -classpath  -jar /Users/u/work/my app/gradle/wrapper/gradle-wrapper.jar test`, true],
  ['java', `${JAVA} -javaagent:/g/lib/agents/gradle-instrumentation-agent-9.9.1.jar -jar /g/lib/gradle-gradle-cli-main-9.9.1.jar slow`, true],
  ['java', `${JAVA} -jar /g/lib/gradle-gui-cli-main-8.11.1.jar`, true],
  ['java', `${JAVA} -jar /Users/u/work/app - copy/gradle/wrapper/gradle-wrapper.jar build`, true],
  ['java', `${JAVA} -jar /Users/u/work/app -2/gradle/wrapper/gradle-wrapper.jar build`, true],
  ['java', `${JAVA} -jar /Users/u/work/내 앱/gradle/wrapper/gradle-wrapper.jar build`, true],
  ['java', '/jdk 21/Home/bin/java -cp x org.gradle.wrapper.GradleWrapperMain test', true],
  ['java', '/jdk/bin/java -cp x org.gradle.launcher.GradleMain test', true],
  ['java', DAEMON_JAVA, false],
  ['java', '/jdk/bin/java -cp x org.jetbrains.kotlin.daemon.KotlinCompileDaemon', false],
  ['java', `${JAVA} -jar /x/app.jar --config /y/gradle/wrapper/gradle-wrapper.jar`, false],
  ['java', `${JAVA} -jar /u/tool.jar /x/gradle/wrapper/gradle-wrapper.jar`, false],
  ['java', `${JAVA} -jar /x/not-gradle-wrapper.jar`, false],
  ['java', `${JAVA} -jar /x/gradle-wrapper.jar.bak`, false],
  ['java', `${JAVA} -jar /x/app.jar -Dnote="-jar /y/gradle-wrapper.jar"`, false],
  ['zsh', '/bin/zsh -c /jdk/bin/java -jar /x/gradle/wrapper/gradle-wrapper.jar build', false],
  ['zsh', "/bin/zsh -c source /x && eval 'java -jar /x/gradle-wrapper.jar' < /dev/null", false],
  ['bash', '/bin/bash -c /jdk/bin/java x GradleWrapperMain', false],
  ['grep', 'grep -E GradleWrapperMain|gradle-wrapper.jar', false]
]

test('build slots: Gradle 9 -jar runs count; daemons and shells naming it do not', () => {
  for (const [name, command, counted] of GRADLE_LINES) assert.equal(isBuildSlot(proc(command, name)), counted, command)
})

test('build slots: the same answer as running gradle_pids of scheduler/check.sh', async () => {
  const script = await readFile(new URL('../scheduler/check.sh', import.meta.url), 'utf8')
  const body = script.match(/^gradle_pids\(\) \{[\s\S]*?\n\}/m)![0]
  const source = 'ps -Ao pid=,ucomm=,command='
  assert.ok(body.includes(source), body)
  // Run with sample lines in place of the real ps. Samples are passed only as environment values and never executed.
  const sample = GRADLE_LINES.map(([name, command], i) => `${i + 100} ${name.padEnd(16)} ${command}`).join('\n')
  const options = { timeout: 5000, maxBuffer: 1024 * 1024, env: { PATH: '/usr/bin:/bin', SAMPLE: sample, LC_ALL: 'en_US.UTF-8' } }
  const out = await new Promise<string>((done, fail) =>
    execFile('/bin/bash', ['-c', `${body.replace(source, 'printf "%s\\n" "$SAMPLE"')}\ngradle_pids`], options, (error, stdout) => (error ? fail(error) : done(stdout)))
  )
  const ours = GRADLE_LINES.flatMap(([name, command], i) => (isBuildSlot(proc(command, name)) ? [i + 100] : []))
  assert.deepEqual(out.split('\n').filter(Boolean).map(Number), ours)
})

test('totals: all processes plus the unattributed share add up exactly, and small ones fold', () => {
  const small = Array.from({ length: 20 }, (_, i): Line => ({ pid: 100 + i, name: `d${i}`, command: `/usr/libexec/d${i}`, cpu: 0.01, rssMb: 1, pri: 20 }))
  const { groups } = run(
    [
      ...small,
      { pid: 9001, name: 'WindowServer', command: '/System/Library/WindowServer -daemon', cpu: 0.5, gpu: 4 },
      { pid: 2, name: 'Browser Helper', command: '/Applications/Browser.app/Contents/Browser Helper.app/Contents/MacOS/Browser Helper', cpu: 0.2 },
      { pid: 3, name: 'Orca', command: '/Applications/Orca.app/Contents/MacOS/Orca', cpu: 0.3 }
    ],
    { unassigned: 0.7 }
  )
  const etc = groups.find((g) => g.id === key('etc'))!
  assert.equal(Number(etc.cpu.toFixed(3)), 1.9)
  assert.equal(etc.gpu, 4)
  assert.equal(Number(etc.units.flatMap((u) => u.items).reduce((n, i) => n + i.cpu, 0).toFixed(3)), 1.9)
  assert.deepEqual(lines(groups, 'etc'), ['other/맥/맥 내부·금방 끝난 작업', 'other/맥/WindowServer', 'other/맥/나머지 20개~', 'other/Orca/Orca', 'other/다른 앱/Browser'])
})

test('English names have no Hangul and give the same rows and kinds as Korean (sample folder and title data are made up in English)', () => {
  const chat = {
    worktreeId: 'folder:b2', path: `${HOME}/.orca/bots/theta`, displayName: 'Theta', parent: null,
    agents: [{ state: 'working', stateStartedAt: NOW - 3 * 60_000, taskTitle: null, conversationName: 'main', lastAssistantMessage: 'checking' }]
  }
  const gradle = (pid: number, age: string): Line => ({ pid, ppid: 9000, name: 'java', command: 'java org.gradle.wrapper.GradleWrapperMain', cwd: '~/work/demo-android', cpu: 1, age })
  const small = Array.from({ length: 20 }, (_, i): Line => ({ pid: 100 + i, name: `d${i}`, command: `/usr/libexec/d${i}`, cpu: 0.01, rssMb: 1, pri: 20 }))
  const mixed: Line[] = [
    { pid: 10, name: '2.1.333', command: CLAUDE, cwd: '~/.orca/bots/theta', cpu: 0.2 },
    gradle(11, '20:00'), gradle(12, '20:00'), { ...DAEMON, pid: 13 },
    { pid: 14, name: 'qemu-system-aarc', command: '/sdk/qemu-system-aarch64 -avd Pixel_8 -x', cwd: '~/work/demo-android', cpu: 0.6 },
    { pid: 15, name: 'qemu-system-aarc', command: '/sdk/qemu-system-aarch64 -x', cwd: '~/work/demo-android', cpu: 0.6 },
    { pid: 16, name: 'xcodebuild', command: 'xcodebuild test', cwd: '~/work/demo-ios', cpu: 2 },
    { pid: 17, name: 'godot', command: 'godot --headless --export-release x', cwd: '~/work/demo-grid', cpu: 1 },
    { pid: 18, name: 'chrome-headless-', command: '/x/chrome-headless-shell --headless', cwd: '~/work/demo-board', cpu: 1 },
    { pid: 19, name: '2.1.999', command: '/x/tool', cwd: '~/work/demo-board', cpu: 1 },
    { pid: 21, name: 'Orca', command: '/Applications/Orca.app/Contents/MacOS/Orca', cpu: 0.3 },
    { pid: 22, name: 'Browser Helper', command: '/Applications/Browser.app/Contents/Browser Helper.app/Contents/MacOS/Browser Helper', cpu: 0.2 },
    { pid: 23, name: 'node', command: 'node', cwd: '/', cpu: 0.2 },
    ...small, ...SIM
  ]
  const world = { worktrees: [chat], unassigned: 0.7 }
  const en = run(mixed, { ...world, lang: 'en' })
  const ko = run(mixed, { ...world, lang: 'ko' })
  assert.ok(!/[가-힣]/.test(JSON.stringify(en)), JSON.stringify(en).match(/.{0,30}[가-힣]+.{0,30}/)?.[0])
  assert.ok(/[가-힣]/.test(JSON.stringify(ko)))
  // the same rows in the same order, only names differ by language
  const shape = (groups: Group[]) => groups.flatMap((g) => g.units.flatMap((u) => u.items.map((i) => [g.id, u.section, i.kind, i.count, i.guess])))
  assert.deepEqual(shape(en.groups), shape(ko.groups))
  const names = (groups: Group[]) => groups.flatMap((g) => g.units.flatMap((u) => u.items.map((i) => i.name)))
  for (const name of ['controls.name.gradleBuild', 'controls.name.gradleDaemon', 'controls.name.xcodebuild', 'controls.name.godotExport', 'controls.name.headlessChrome', 'controls.name.claudeTool', 'controls.name.emulatorAndroid']) {
    assert.ok(names(en.groups).includes(t('en', name)), name)
    assert.ok(names(ko.groups).includes(t('ko', name)), name)
  }
  assert.ok(names(en.groups).includes('Pixel 8 emulator') && names(en.groups).includes('iPhone 16 simulator'))
  assert.ok(names(en.groups).includes(t('en', 'now.item.macInternal')) && names(en.groups).includes(t('en', 'common.fold', { n: 20 })))
  assert.deepEqual(en.groups.flatMap((g) => g.units.filter((u) => u.section === 'unknown' || u.id === 'mac' || u.id === 'apps').map((u) => u.name)).sort(), ['Mac', 'Other apps', 'Owner unknown'])
  assert.equal(en.groups.find((g) => g.id === key('etc'))!.name, 'Other')
  assert.ok(['Bot chat', 'Gradle build ×2'].every((title) => en.jobs.some((j) => j.title === title)))
  assert.ok(['봇 채팅', 'Gradle 빌드 2개'].every((title) => ko.jobs.some((j) => j.title === title)))
})

test('Jobs tab: agent states, bot chats only while working, finished ones only the last within a day', () => {
  const { jobs } = run([])
  assert.deepEqual(jobs.map((j) => [j.bot.name, j.type, j.title, j.state, j.last]), [
    ['Beta', 'worker', '로그인 화면 고치기', 'working', '312 통과'],
    ['Theta', 'worker', '작은 도구', 'waiting', '두 안 중 어느 쪽인가요?'],
    ['Theta', 'chat', '봇 채팅', 'working', '확인하고 있어요'],
    ['Alpha', 'worker', '2.0.0 출시', 'done', '끝']
  ])
})

test('long processes and progress: from 10 minutes and 0.2 cores, one row per parent, dead or old progress hidden', () => {
  const cwd = '~/orca/workspaces/demo-grid/reef'
  const node = (pid: number, ppid: number, age: string, cpu: number): Line => ({ pid, ppid, age, cpu, name: 'node', command: 'node gen/make.js', cwd })
  const progress = (pid: number, title: string, minutes = 1) => ({ project: 'demo-grid', title, done: 3, total: 5, unit: '개', pid, updatedAt: T - minutes * 60 })
  const { jobs } = run(
    [
      { pid: 9001, name: 'bash', command: 'bash all.sh', cwd, age: '50:00' },
      // a long-open shell reaping short commands is not long-running work
      { pid: 9002, name: 'zsh', command: '/bin/zsh', cwd, age: '50:00', kids: 3 },
      node(2, 9001, '40:00', 1), node(3, 9001, '45:00', 0.5), node(4, 9001, '05:00', 1), node(5, 9001, '45:00', 0.1),
      node(6, 9001, '45:00', 0.1), { ...node(7, 9001, '20:00', 0.4), ppid: 1000 }, { pid: 8, name: 'bash', command: 'bash b.sh', cwd, age: '05:00' },
      { pid: 9, ppid: 9001, name: 'java', command: 'java GradleWrapperMain', cwd, age: '15:00', cpu: 3 }, { pid: 12, name: 'node', command: 'node', cwd, age: '00:30' }
    ],
    { progress: [progress(9001, '파일 생성'), progress(8, '짧은 일'), progress(8, '멈춘 일', 31), progress(999, '죽은 일'), progress(12, '번호가 다시 쓰인 일')] }
  )
  assert.deepEqual(
    jobs.filter((j) => j.type === 'process').map((j) => [j.title, j.under, (NOW - j.since) / 60000, j.progress?.done ?? null]),
    [['파일 생성', '로그인 화면 고치기', 45, 3], ['gen/make', '로그인 화면 고치기', 20, null], ['짧은 일', '로그인 화면 고치기', 5, 3]]
  )
})

test('command lines and instructions never go to the panel', () => {
  const out = JSON.stringify(
    run([
      { pid: 10, name: '2.1.333', command: CLAUDE, cwd: '~/orca/workspaces/demo-grid/reef', cpu: 1, age: '30:00' },
      { pid: 11, name: 'node', command: 'node a/b.js --key SECRET-4', cwd: '~/orca/workspaces/demo-grid/reef', cpu: 1, age: '30:00' },
      { pid: 12, name: 'curl', command: 'curl -H SECRET-5 https://example.com', cwd: '~/work/demo-board', cpu: 1, age: '30:00' }
    ])
  )
  assert.ok(!out.includes('SECRET'), out)
})

const proc = (command: string, name = command.split(' ')[0].split('/').at(-1)!.slice(0, 16)) => parsePs(psLine({ pid: 9, name, command }))[0]

/** lines counted and not counted as screen tests: [ucomm of ps (16 characters), command, counted] */
const BROWSER_LINES: readonly [string, string, boolean][] = [
  ['chrome-headless-', '/Users/u/Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell --headless', true],
  ['Google Chrome fo', '/Users/u/Library/Caches/ms-playwright/chromium-1208/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --use-angle=metal', true],
  ['headless_shell', '/opt/headless_shell --remote-debugging-pipe', true],
  ['zsh', '/bin/zsh -c ls chrome-headless-shell', false],
  ['bash', '/bin/bash -lc echo headless_shell', false],
  ['headless_shell', '/opt/headless_shell --type=renderer', false],
  ['Google Chrome fo', '/x/Google Chrome for Testing Helper --type=gpu-process', false],
  ['chrome_crashpad_', '/x/Google Chrome for Testing.app/Contents/Frameworks/Helpers/chrome_crashpad_handler --monitor-self', false],
  ['grep', 'grep -E chrome-headless-shell|headless_shell', false],
  ['Google Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless', false],
  ['node', 'node /x/run.mjs Google Chrome for Testing', false]
]

test('screen test counting: only main processes whose executable is a browser', () => {
  for (const [name, command, counted] of BROWSER_LINES) assert.equal(isTestSlot(proc(command, name)), counted, command)
})

test('the "screen test Chrome" name is given only to browser executables', () => {
  const named = (name: string, command: string) =>
    run([{ pid: 21, name, command, cwd: '~/work/demo-board', cpu: 1 }]).groups.flatMap((g) => g.units).flatMap((u) => u.items).map((i) => i.name)
  assert.ok(named('chrome-headless-', '/x/chrome-headless-shell --headless').includes('화면 시험용 크롬'))
  assert.ok(named('Google Chrome fo', '/x/Google Chrome for Testing Helper --type=renderer').includes('화면 시험용 크롬'))
  for (const [name, command] of [['zsh', '/bin/zsh -c /x/chrome-headless-shell --headless'], ['grep', 'grep headless_shell'], ['chrome_crashpad_', '/x/Google Chrome for Testing.app/Contents/Helpers/chrome_crashpad_handler --monitor-self']]) {
    assert.ok(!named(name, command).includes('화면 시험용 크롬'), command)
  }
})

test('screen test counting: the same answer as running test_pids of scheduler/check.sh', async () => {
  const script = await readFile(new URL('../scheduler/check.sh', import.meta.url), 'utf8')
  assert.equal(Number(script.match(/\bMAX_TEST=(\d+)/)![1]), TEST_MAX)
  const line = script.split('\n').find((l) => l.startsWith('test_pids()'))!
  const source = 'ps -Ao pid=,ucomm=,command='
  assert.ok(line.includes(source), line)
  // Run with sample lines in place of the real ps. Samples are passed only as environment values and never executed.
  const sample = BROWSER_LINES.map(([name, command], i) => `${i + 100} ${name.padEnd(16)} ${command}`).join('\n')
  const options = { timeout: 5000, maxBuffer: 1024 * 1024, env: { PATH: '/usr/bin:/bin', SAMPLE: sample } }
  const out = await new Promise<string>((done, fail) =>
    execFile('/bin/bash', ['-c', `${line.replace(source, 'printf "%s\\n" "$SAMPLE"')}\ntest_pids`], options, (error, stdout) => (error ? fail(error) : done(stdout)))
  )
  const ours = BROWSER_LINES.flatMap(([name, command], i) => (isTestSlot(proc(command, name)) ? [i + 100] : []))
  assert.deepEqual(out.split('\n').filter(Boolean).map(Number), ours)
})

const JBR = '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java -cp x'
test('other heavy work: only matching executables, not shells or greps naming them in arguments', () => {
  const is = (command: string, name?: string) => workKind(proc(command, name))
  // The shapes below were seen with ps after really starting them.
  assert.equal(is('godot --headless --path . -s loop.gd', 'Godot'), 'godot')
  assert.equal(is('/Applications/Godot.app/Contents/MacOS/Godot --headless --path game -- --selftest', 'Godot'), 'godot')
  assert.equal(is('ffmpeg -loglevel error -f lavfi -i testsrc2 -f null -'), 'video')
  assert.equal(is('/x/ffmpeg-1011/ffmpeg-mac -y out.webm'), 'video')
  assert.equal(is(`${JBR} org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.9.1`, 'java'), 'daemon')
  assert.equal(is(`${JBR} org.jetbrains.kotlin.daemon.KotlinCompileDaemon --daemon-autoshutdownIdleSeconds=7200`, 'java'), 'daemon')
  for (const [command, name] of [
    ['godot --headless --path game --export-release iOS build/x', 'Godot'],
    ['godot --path game', 'Godot'],
    ['ffprobe -v error a.mp4'],
    [`${JBR} org.gradle.wrapper.GradleWrapperMain test`, 'java'],
    [`${JBR} com.example.Server`, 'java'],
    ['/bin/zsh -c godot --headless --path game'],
    ['/bin/zsh -c ffmpeg -i a.mp4'],
    ['grep -E ffmpeg|org.gradle.launcher.daemon.bootstrap.GradleDaemon'],
    ['claude --model x org.jetbrains.kotlin.daemon.KotlinCompileDaemon ffmpeg godot --headless']
  ]) assert.equal(is(command, name), null, command)
})

const heavyOf = (lines: Line[], more?: Partial<World>) => {
  const w = world(lines, more)
  const places = createPlaces(w)
  return buildHeavyWork(w, findOwners(w, places), places)
}
const count = (lines: Line[], more?: Partial<World>) => heavyOf(lines, more).map((x) => x.users.length)
const video = (pid: number, more: Partial<Line> = {}): Line => ({ pid, name: 'ffmpeg', command: 'ffmpeg -i a b', ...more })

test('other heavy work thresholds: counted only when 0.9 cores, 2GB or 10% GPU is reached', () => {
  assert.deepEqual(heavyOf([]).map((x) => [x.kind, x.users]), [['godot', []], ['video', []], ['daemon', []]])
  assert.deepEqual(count([video(1, { cpu: 0.89, rssMb: 2047, gpu: 9.9 })]), [0, 0, 0])
  for (const edge of [{ cpu: 0.9 }, { rssMb: 2048 }, { gpu: 10 }]) assert.deepEqual(count([video(1, edge)]), [0, 1, 0], JSON.stringify(edge))
  // counted by CPU and memory even if GPU is unread
  assert.deepEqual(count([video(1, { cpu: 1 }), video(2, { gpu: 50 })], { gpu: null }), [0, 1, 0])
})

test('other heavy work owners: counted per bot, with guessed daemon owners marked', () => {
  const [godot, ffmpeg, daemon] = heavyOf([
    { pid: 11, name: 'Godot', command: 'godot --headless -s a.gd', cwd: '~/work/demo-grid', cpu: 1 },
    video(2, { cwd: '~/work/demo-board', cpu: 3 }),
    video(3, { cwd: '~/orca/workspaces/demo-grid/reef', cpu: 2 }),
    video(4, { cpu: 2 }),
    { pid: 5, name: 'java', command: 'java org.gradle.wrapper.GradleWrapperMain', cwd: '~/work/demo-android' },
    { pid: 6, name: 'java', command: `${JBR} org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.9.1`, cwd: '/', rssMb: 3000 }
  ])
  assert.deepEqual(godot.users, [{ id: 'bot:beta', name: 'Beta' }])
  assert.deepEqual(ffmpeg.users.map((u) => u.name), ['Epsilon', 'Beta', '주인 모름'])
  assert.deepEqual(daemon.users, [{ id: 'bot:alpha', name: 'Alpha', guess: true }])
})

/** puts other agent values into the sample reef job */
const withAgents = (agents: object[], more: object = {}) =>
  parseWorktrees(WORKTREES).worktrees.map((t) =>
    t.worktreeId === 'w1' ? { ...t, ...more, agents: agents.map((a) => ({ ...t.agents[0], ...a })) } : { ...t, agents: [] }
  )
const jobsOf = (agents: object[], lines: Line[] = [], more: object = {}) => run(lines, { worktrees: withAgents(agents, more) }).jobs

test('job details: full last message, title, folder, branch, folder CPU and memory', () => {
  const cwd = '~/orca/workspaces/demo-grid/reef'
  const [job] = jobsOf(
    [{ lastAssistantMessage: '**첫 줄**\n<b>둘째</b> 줄\n\n- 넷째 줄' }],
    [{ pid: 11, name: 'node', command: 'node a.js', cwd, cpu: 1, rssMb: 100 }, { pid: 12, ppid: 11, name: 'git', command: 'git status', cpu: 0.5, rssMb: 50 }],
    { branch: 'refs/heads/feature/login' }
  )
  // the collapsed line cleans only the first line; the expanded text stays
  assert.equal(job.last, '첫 줄')
  assert.deepEqual(job.detail, {
    text: '**첫 줄**\n<b>둘째</b> 줄\n\n- 넷째 줄', title: '파일 다시 만들기', folder: '~/orca/workspaces/demo-grid/reef',
    branch: 'feature/login', cpu: 1.5, memory: 150 * 1024 ** 2
  })
})

test('job details: missing values are null, the message is only the 200 characters the list gives, with … if cut', () => {
  for (const last of ['', '   \n  ', null, undefined]) {
    const [job] = jobsOf([{ lastAssistantMessage: last, taskTitle: null, conversationName: 'main' }])
    assert.deepEqual(job.detail, { text: null, title: null, folder: '~/orca/workspaces/demo-grid/reef', branch: null, cpu: null, memory: null })
  }
  const said = (text: string) => jobsOf([{ lastAssistantMessage: text }])[0].detail
  const long = (n: number) => said('가'.repeat(n))
  // Orca cuts at 200 characters; some arrived cut mid-sentence at 199.
  assert.deepEqual([198, 199, 200, 201, 5000].map((n) => [long(n).text!.length, long(n).text!.endsWith('…')]), [
    [198, false], [200, true], [201, true], [201, true], [201, true]
  ])
  // a half character at the end of 200 is dropped
  assert.equal(said('가'.repeat(199) + '😀').text, '가'.repeat(199) + '…')
})

test('a job id follows the agent: the same job even if the order changes', () => {
  const two = [{ paneKey: 'tab:1', stateStartedAt: NOW - 1000 }, { paneKey: 'tab:2', stateStartedAt: NOW - 2000 }]
  const ids = (agents: object[]) => new Map(jobsOf(agents).map((j) => [j.since, j.id]))
  assert.deepEqual([...ids(two)].sort(), [...ids([...two].reverse())].sort())
  assert.equal(new Set(ids(two).values()).size, 2)
})

test('process job details: the sum of the process and its children; instructions are not sent', () => {
  const cwd = '~/orca/workspaces/demo-grid/reef'
  const { jobs } = run([
    { pid: 11, ppid: 9000, name: 'node', command: 'node gen/make.js', cwd, age: '40:00', cpu: 1, rssMb: 100 },
    { pid: 12, ppid: 11, name: 'sh', command: 'sh -c x', cwd, cpu: 0.5, rssMb: 10 }
  ])
  const job = jobs.find((j) => j.type === 'process')!
  assert.deepEqual([job.detail.cpu, job.detail.memory, job.detail.folder, job.detail.text], [1.5, 110 * 1024 ** 2, '~/orca/workspaces/demo-grid/reef', null])
  assert.ok(!JSON.stringify(jobs).includes('PROMPT-SECRET'))
})

test('a job reporting progress keeps its id as CPU goes up and down', () => {
  const cwd = '~/orca/workspaces/demo-grid/reef'
  const progress = [{ project: 'demo-grid', title: '파일 생성', done: 3, total: 5, unit: '개', pid: 9001, updatedAt: T - 60 }]
  const ids = (cpu: number, age: string) =>
    run([{ pid: 9001, ppid: 9000, name: 'node', command: 'node gen/make.js', cwd, age, cpu }], { progress }).jobs.filter((j) => j.progress).map((j) => j.id)
  assert.deepEqual([ids(1, '40:00'), ids(0.1, '40:00'), ids(1, '05:00')], Array(3).fill(['progress:9001:파일 생성']))
})

test('folder usage includes unattended runs in that folder', () => {
  const cwd = '~/orca/workspaces/demo-grid/reef'
  const jobs = jobsOf([{}], [
    { pid: 11, name: '2.1.333', command: CLAUDE, cwd, cpu: 1, rssMb: 100 },
    { pid: 12, ppid: 11, name: '2.1.333', command: 'claude -p x', cwd, cpu: 2, rssMb: 200 }
  ])
  const agent = jobs.find((j) => j.id.startsWith('agent:'))!
  assert.deepEqual([agent.detail.cpu, agent.detail.memory], [3, 300 * 1024 ** 2])
})

test('two progress files with the same pid and title do not duplicate job ids', () => {
  const cwd = '~/orca/workspaces/demo-grid/reef'
  const one = { project: 'demo-grid', title: '파일 생성', done: 3, total: 5, unit: '개', pid: 9001, updatedAt: T - 60 }
  for (const age of ['40:00', '05:00']) {
    const { jobs } = run([{ pid: 9001, ppid: 9000, name: 'node', command: 'node gen/make.js', cwd, age, cpu: 1 }], { progress: [one, { ...one, project: '-' }] })
    assert.equal(jobs.filter((j) => j.progress).length, 1, age)
    assert.equal(new Set(jobs.map((j) => j.id)).size, jobs.length)
  }
})

const REEF = '~/orca/workspaces/demo-grid/reef'
const MAKE = (more: Partial<Line> = {}): Line => ({ pid: 9001, ppid: 9000, name: 'node', command: 'node gen/make.js', cwd: REEF, age: '40:00', cpu: 1, ...more })
const file = (more: object = {}) => ({ project: 'demo-grid', title: '파일 생성', done: 3, total: 5, unit: '개', pid: 9001, updatedAt: T - 60, ...more })

test('of overlapping progress files the newest valid one wins, whatever the read order, including boundaries and wrong times', () => {
  const pick = (a: object, b: object) => {
    const both = [[file(a), file(b)], [file(b), file(a)]].map((progress) => run([MAKE()], { progress }).jobs.filter((j) => j.progress).map((j) => j.progress!.done))
    assert.deepEqual(both[0], both[1])
    return both[0]
  }
  assert.deepEqual(pick({ done: 1, updatedAt: T - 61 }, { done: 2, updatedAt: T - 60 }), [2])
  // the newer one even if its value is smaller (restarted)
  assert.deepEqual(pick({ done: 4, updatedAt: T - 61 }, { done: 0, updatedAt: T }), [0])
  // written in the same second: the more advanced one
  assert.deepEqual(pick({ done: 1 }, { done: 2 }), [2])
  // 30 minutes: shown up to 1800 seconds, gone if both are older
  assert.deepEqual(pick({ done: 1, updatedAt: T - 1800 }, { done: 2, updatedAt: T - 1801 }), [1])
  assert.deepEqual(pick({ updatedAt: T - 1801 }, { updatedAt: T - 9999 }), [])
  // one dated in the future (written in milliseconds) does not override a valid one; alone it shows as before
  assert.deepEqual(pick({ done: 1, updatedAt: NOW }, { done: 2, updatedAt: T - 900 }), [2])
  assert.deepEqual(pick({ done: 1, updatedAt: T + 61 }, { done: 2, updatedAt: T - 900 }), [2])
  assert.deepEqual(pick({ done: 1, updatedAt: T + 60 }, { done: 2, updatedAt: T - 900 }), [1])
  assert.deepEqual(pick({ done: 1, updatedAt: NOW }, { done: 2, updatedAt: NOW + 1 }), [2])
  // the same job with no project or '-'
  assert.deepEqual(pick({ done: 1, project: '', updatedAt: T - 61 }, { done: 2, project: '-' }), [2])
})

test('progress: missing pid, negative, fraction and processes born after it are dropped; an empty title is one row', () => {
  for (const pid of [999, 0, -1, 9001.5]) assert.deepEqual(run([MAKE()], { progress: [file({ pid })] }).jobs.filter((j) => j.progress), [])
  const born = (updatedAt: number) => run([MAKE({ age: '01:00' })], { progress: [file({ updatedAt })] }).jobs.filter((j) => j.progress).length
  assert.deepEqual([born(T - 63), born(T - 64)], [1, 0])
  const { jobs } = run([MAKE()], { progress: [file({ title: '' }), file({ title: '', done: 4, updatedAt: T })] })
  assert.deepEqual(jobs.filter((j) => j.type === 'process').map((j) => j.progress?.done), [4])
})

test('which of several progresses attaches to the long row does not depend on modification time or read order', () => {
  const two = [MAKE(), MAKE({ pid: 9002 })]
  const of = (a: number, b: number, flip: boolean) => {
    const progress = [file({ title: '가', updatedAt: T - a }), file({ title: '나', pid: 9002, updatedAt: T - b })]
    return run(two, { progress: flip ? progress.reverse() : progress }).jobs.filter((j) => j.progress).map((j) => [j.id, j.group?.id])
  }
  const first = of(1, 9, false)
  // only the attached row also sends its group; the group id is the job id without progress
  const alone = run([...two, MAKE({ pid: 9003, cpu: 0 })]).jobs.find((j) => j.type === 'process')!
  assert.deepEqual(alone.group, { id: alone.id, pids: [9001, 9002], alive: [9001, 9002, 9003] })
  assert.deepEqual(first.slice().sort(), [['progress:9001:가', alone.id], ['progress:9002:나', undefined]])
  for (const [a, b, flip] of [[9, 1, false], [1, 9, true], [9, 1, true], [5, 5, true]] as const) assert.deepEqual(of(a, b, flip).sort(), first.slice().sort())
})

test('a process ended but not reaped joins neither the long row nor its group', () => {
  const video = (pid: number, more: Partial<Line> = {}): Line => ({ pid, ppid: 9000, name: 'ffmpeg', command: 'ffmpeg -i a b', cwd: REEF, age: '40:00', cpu: 1, ...more })
  // a just-ended one still has CPU used since the previous read
  for (const cpu of [0, 1]) {
    const dead = video(9001, { stat: 'Z', command: '<defunct>', cpu })
    const rows = (lines: Line[]) => run(lines).jobs.filter((j) => j.type === 'process').map((j) => [j.title, j.group!.pids, j.group!.alive])
    assert.deepEqual(rows([dead]), [])
    assert.deepEqual(rows([dead, video(9002)]), [['ffmpeg', [9002], [9002]]])
    // the progress it left does not show either
    assert.deepEqual(run([dead], { progress: [file()] }).jobs.filter((j) => j.progress), [])
  }
})

test('the Now tab rows with control buttons are identical whether progress attaches or drops', () => {
  // buttons find targets by unit, kind and name (ControlKey); the Jobs tab id is not used
  const lines = [MAKE(), MAKE({ pid: 9002 })]
  const none = run(lines).groups
  for (const progress of [[file()], [file(), file({ pid: 9002, title: '나' })], [file({ updatedAt: T - 1801 })]]) assert.deepEqual(run(lines, { progress }).groups, none)
})

test('progress attached to a child row counts the usage of the reporting process and its children', () => {
  const cwd = '~/orca/workspaces/demo-grid/reef'
  const progress = [{ project: 'demo-grid', title: '파일 생성', done: 3, total: 5, unit: '개', pid: 9001, updatedAt: T - 60 }]
  const { jobs } = run([
    { pid: 9001, ppid: 9000, name: 'node', command: 'node gen/main.js', cwd, age: '40:00', rssMb: 3000 },
    { pid: 12, ppid: 9001, name: 'node', command: 'node gen/work.js', cwd, age: '40:00', cpu: 2, rssMb: 100 }
  ], { progress })
  const job = jobs.find((j) => j.progress)!
  assert.deepEqual([job.detail.cpu, job.detail.memory], [2, 3100 * 1024 ** 2])
})

test('a guessed owner does not put folder, branch or folder usage into the expanded box as certain values', () => {
  const lines: Line[] = [
    { pid: 5, name: 'java', command: 'java org.gradle.wrapper.GradleWrapperMain', cwd: '~/orca/workspaces/demo-grid/reef', cpu: 1, rssMb: 100 },
    { ...DAEMON, rssMb: 2000, age: '40:00' }
  ]
  const jobs = jobsOf([{}], lines, { branch: 'refs/heads/feature/login' })
  const agent = jobs.find((j) => j.id.startsWith('agent:'))!
  assert.deepEqual([agent.detail.cpu, agent.detail.memory], [1, 100 * 1024 ** 2])
  const daemon = jobs.find((j) => j.title === 'Gradle 데몬')!
  assert.deepEqual([daemon.detail.folder, daemon.detail.branch, daemon.detail.memory], [null, null, 2000 * 1024 ** 2])
})

const HELD_JOB: Line[] = [
  { pid: 10, name: '2.1.333', command: CLAUDE, cwd: '~/orca/workspaces/demo-grid/reef' },
  { pid: 11, ppid: 10, name: 'zsh', command: '/bin/zsh -c x' },
  { pid: 500, ppid: 11, name: 'node', command: 'node app/job.mjs', cpu: 0.5 },
  { pid: 501, ppid: 11, name: 'node', command: 'node app/job.mjs 2' }
]
/** badge of the app/job row */
function badge(over: Partial<Line>[], held: [number, 'pause' | 'lower'][], more: Line[] = []) {
  const lines = [...HELD_JOB.map((l) => ({ ...l, ...over[l.pid - 500] })), ...more]
  const w = world(lines)
  const places = createPlaces(w)
  const groups = buildGroups(w, findOwners(w, places), places, new Map(held))
  const item = groups.find((g) => g.id === key('beta'))!.units.flatMap((u) => u.items).find((i) => i.name === 'app/job')!
  return item.held ?? null
}
const BOTH = (action: 'pause' | 'lower'): [number, 'pause' | 'lower'][] => [[500, action], [501, action]]

test('paused badge: only when everything in the row is recorded and stopped', () => {
  const T_ = [{ stat: 'T' }, { stat: 'T' }]
  assert.equal(badge(T_, BOTH('pause')), 'pause')
  assert.equal(badge([{ stat: 'T' }, {}], BOTH('pause')), null)
  assert.equal(badge(T_, [[500, 'pause']]), null)
  // a T without a record was stopped by the user
  assert.equal(badge(T_, []), null)
  // children waiting after exit and the shared netsimd are not looked at
  assert.equal(badge(T_, BOTH('pause'), [{ pid: 502, ppid: 500, stat: 'Z', name: 'node', command: 'node app/job.mjs 3' }]), 'pause')
})

test('lowered badge: all at PRI 4 or below and recorded or started by a recorded one; paused wins', () => {
  const low = [{ pri: 4 }, { pri: 4 }]
  assert.equal(badge(low, BOTH('lower')), 'lower')
  assert.equal(badge([{ pri: 4 }, {}], BOTH('lower')), null)
  assert.equal(badge(low, []), null)
  const child: Line = { pid: 502, ppid: 500, pri: 4, name: 'node', command: 'node app/job.mjs 3' }
  assert.equal(badge(low, BOTH('lower'), [child]), 'lower')
  // not shown if an unrelated low one is mixed in
  assert.equal(badge(low, [[500, 'lower']]), null)
  assert.equal(badge([{ pri: 4, stat: 'T' }, { pri: 4, stat: 'T' }], BOTH('pause')), 'pause')
})

test('paused or lowered rows are not folded into "others" even if small', () => {
  const small = Array.from({ length: 10 }, (_, i) => ({ pid: 600 + i, ppid: 11, name: 'tool' + i, command: 'tool' + i, cpu: 0.5 }))
  const idle: Line = { pid: 700, ppid: 11, stat: 'T', rssMb: 1, name: 'node', command: 'node gen/idle.mjs' }
  const w = world([...HELD_JOB.slice(0, 2), ...small, idle])
  const places = createPlaces(w)
  const names = (held: [number, 'pause' | 'lower'][]) =>
    buildGroups(w, findOwners(w, places), places, new Map(held)).find((g) => g.id === key('beta'))!.units.flatMap((u) => u.items).filter((i) => i.name === 'gen/idle').map((i) => i.held)
  assert.deepEqual(names([]), [])
  assert.deepEqual(names([[700, 'pause']]), ['pause'])
})

// ── grouping bots and projects from what Orca knows ──────────────────────────────────

/** a user with no bots: Orca has only repositories and the user made no table */
const NO_BOTS = { discovery: { ...DISCOVERY, bots: [], worktrees: DISCOVERY.worktrees.filter((w) => !w.path.includes('/.orca/bots/')).map((w) => ({ ...w, parent: null })) }, projectBots: {}, worktrees: [] }
const PROC_LINES: Line[] = [
  { pid: 10, name: 'node', command: 'node a.mjs', cwd: '~/work/demo-board', cpu: 1.5, rssMb: 100 },
  { pid: 11, name: 'node', command: 'node b.mjs', cwd: '~/orca/workspaces/demo-grid/reef/tools', cpu: 0.5, rssMb: 50 },
  { pid: 12, name: 'node', command: 'node c.mjs', cwd: '~/work/demo-grid', cpu: 0.25, rssMb: 30 },
  { pid: 13, name: 'WindowServer', command: '/System/Library/WindowServer', cpu: 0.4, rssMb: 200 }
]

test('a user without bots gets project rows + "other"', () => {
  const { groups } = run(PROC_LINES, NO_BOTS)
  assert.deepEqual(groups.map((g) => [g.id, g.name]), [['repo:r-demo-grid', 'demo-grid'], ['repo:r-demo-board', 'demo-board'], ['etc', '기타']])
  assert.deepEqual(groups.map((g) => Number(g.cpu.toFixed(2))), [0.75, 1.5, 0.4])
  // a project row is not a bot row, so it is a worker unit rather than chat
  assert.deepEqual(lines(groups, 'etc').length > 0, true)
  assert.deepEqual(groups[0].units.map((u) => u.section), ['worker', 'worker'])
})

test('bot totals + projects + other = the whole Mac, with or without bots; unused owners have no row', () => {
  for (const more of [{}, NO_BOTS]) {
    const w = world(PROC_LINES, { unassigned: 0.3, ...more })
    const places = createPlaces(w)
    const groups = buildGroups(w, findOwners(w, places), places)
    const total = PROC_LINES.reduce((n, l) => n + (l.cpu ?? 0), 0) + 0.3
    assert.equal(Number(groups.reduce((n, g) => n + g.cpu, 0).toFixed(6)), Number(total.toFixed(6)))
    assert.equal(new Set(groups.map((g) => g.id)).size, groups.length)
    assert.ok(groups.every((g) => g.id === 'etc' || g.units.length > 0))
  }
  // bot rows: the same work is grouped under projects linked to a bot
  assert.deepEqual(run(PROC_LINES).groups.map((g) => g.id), ['bot:beta', 'bot:epsilon', 'etc'])
})

test('owner: the bot that created the work folder, else the user\'s table, else the project', () => {
  /** use the table as given (without merging the sample table) */
  const owner = (cwd: string, projectBots: Record<string, string>) => {
    const w: World = { ...world([{ pid: 10, name: 'node', command: 'node a.mjs', cwd, cpu: 1 }]), projectBots }
    const places = createPlaces(w)
    return buildGroups(w, findOwners(w, places), places).map((g) => g.id)
  }
  const android = '~/work/demo-android'
  assert.deepEqual(owner(android, { 'demo-android': 'alpha' }), ['bot:alpha', 'etc'])
  assert.deepEqual(owner(android, {}), ['repo:r-demo-android', 'etc'])
  // a bot-created work folder (parent is a bot folder) beats the table, even if the table names another bot
  const reef = '~/orca/workspaces/demo-grid/reef'
  assert.deepEqual(owner(reef, { 'demo-grid': 'epsilon' }), ['bot:beta', 'etc'])
  // a table pointing at an unknown bot folder is ignored
  assert.deepEqual(owner('~/work/Unknown-Thing', { 'Unknown-Thing': 'nobody' }), ['repo:r-Unknown-Thing', 'etc'])
  assert.deepEqual(owner('~/work/Unknown-Thing', { 'Unknown-Thing': 'theta' }), ['bot:theta', 'etc'])
})

test('two bots with the same name and different ids get two rows', () => {
  const twin = { ...DISCOVERY, bots: [{ id: 'u1', name: '같은 이름', folder: 'twin-a' }, { id: 'u2', name: '같은 이름', folder: 'twin-b' }], worktrees: [] }
  const { groups } = run(
    [
      { pid: 1, name: '2.1.333', command: CLAUDE, cwd: '~/.orca/bots/twin-a', cpu: 1 },
      { pid: 2, name: '2.1.333', command: CLAUDE, cwd: '~/.orca/bots/twin-b', cpu: 2 }
    ],
    { discovery: twin, worktrees: [] }
  )
  assert.deepEqual(groups.map((g) => [g.id, g.name, g.cpu]), [['bot:u1', '같은 이름', 1], ['bot:u2', '같은 이름', 2], ['etc', '기타', 0]])
})

test('an unknown folder is the project only if its git remote matches a known repository (unattended), else "other"', () => {
  const at = (cwd: string, remotes: Map<string, { root: string; remote: string }>) =>
    run([{ pid: 1, name: 'node', command: 'node a.mjs', cwd, cpu: 1 }], { remotes, projectBots: {}, discovery: NO_BOTS.discovery }).groups.map((g) => [g.id, g.units.map((u) => [u.section, u.name])])
  const clone = `${HOME}/somewhere/clone`
  const same = new Map([[clone, { root: clone, remote: 'github.com/tester/demo-board' }]])
  assert.deepEqual(at('~/somewhere/clone', same), [['repo:r-demo-board', [['auto', 'clone']]], ['etc', []]])
  // another remote, an unreadable remote or an unknown folder is "other"
  assert.deepEqual(at('~/somewhere/clone', new Map([[clone, { root: clone, remote: 'github.com/other/else' }]]))[0][0], 'etc')
  assert.deepEqual(at('~/somewhere/clone', new Map())[0][0], 'etc')
  assert.deepEqual(at('~/somewhere/other', same)[0][0], 'etc')
})

test('owners are found with 1000 work folders (a nested repository wins by longer path)', () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({ path: `${HOME}/wt/many/${i}`, repoId: 'r-demo-board-inner', parent: null }))
  const discovery = {
    ...DISCOVERY,
    repos: [...DISCOVERY.repos, { id: 'r-demo-board-inner', name: '안쪽', path: `${HOME}/work/demo-board/inner`, color: null, remote: null }],
    worktrees: [...DISCOVERY.worktrees, ...many]
  }
  const { groups } = run(
    [
      { pid: 1, name: 'node', command: 'node a.mjs', cwd: '~/work/demo-board/inner/src', cpu: 1 },
      { pid: 2, name: 'node', command: 'node b.mjs', cwd: '~/wt/many/999/x', cpu: 2 },
      { pid: 3, name: 'node', command: 'node c.mjs', cwd: '~/work/demo-board/outer', cpu: 4 }
    ],
    { discovery, projectBots: {} }
  )
  // the outer repository is a bot row because of the user's table
  assert.deepEqual(groups.map((g) => [g.id, g.cpu]).sort(), [['bot:epsilon', 4], ['etc', 0], ['repo:r-demo-board-inner', 3]])
})

test('refOf: bot name for a bot, project name for a project, "owner unknown" otherwise', () => {
  const places = createPlaces(world([]))
  assert.deepEqual(places.refOf(places.placeOf(`${HOME}/.orca/bots/theta`)), { id: 'bot:theta', name: 'Theta' })
  const bare = createPlaces(world([], NO_BOTS))
  assert.deepEqual(bare.refOf(bare.placeOf(`${HOME}/work/demo-board`)), { id: 'repo:r-demo-board', name: 'demo-board' })
  assert.deepEqual(places.refOf(null), { id: 'etc', name: '주인 모름' })
  assert.equal(places.placeOf(`${HOME}/Downloads`), null)
  // log entries with project names (spaces as _) and -auto names are the same owner
  assert.equal(places.placeOfLog('demo-grid-auto')?.owner, 'bot:beta')
  assert.equal(places.placeOfLog('demo-grid-auto')?.section, 'auto')
  assert.equal(places.placeOfLog('bot:theta')?.owner, 'bot:theta')
  assert.equal(places.placeOfLog('-'), null)
  assert.equal(places.placeOfLog('없는_프로젝트'), null)
})

test('folderOf: finds names by the same rules as the check tool (resolve_proj of check.sh)', () => {
  const odd = { id: 'r-odd', name: 'Shown Name', path: `${HOME}/work/real-name`, color: null, remote: null }
  const bare = { id: 'r-bare', name: 'Bare', path: `${HOME}/work/proj/.bare`, color: null, remote: null }
  const discovery = {
    ...DISCOVERY,
    repos: [...DISCOVERY.repos, odd, bare],
    worktrees: [...DISCOVERY.worktrees, { path: `${HOME}/orca/workspaces/other-folder/branch1`, repoId: 'r-odd', parent: null }, { path: `${HOME}/orca/workspaces/pp/main`, repoId: 'r-bare', parent: null }]
  }
  const places = createPlaces(world([], { discovery }))
  const at = (path: string) => places.folderOf(path.replace('~', HOME))
  // a known repository and its work folder: the name from the repository path, not the first segment (other-folder)
  assert.equal(at('~/orca/workspaces/other-folder/branch1/src'), 'real-name')
  assert.equal(at('~/work/real-name/app'), 'real-name')
  assert.equal(at('~/work/demo-grid'), 'demo-grid')
  assert.equal(at('~/orca/workspaces/demo-grid/reef/tools'), 'demo-grid')
  assert.equal(at('~/orca/workspaces/pp/main'), 'proj')                 // the proj/.bare style uses the parent name
  // unknown folders: <X> under $HOME/work/<X> or $HOME/orca/workspaces/<X>
  assert.equal(at('~/work/Unknown/app/android'), 'Unknown')
  assert.equal(at('~/orca/workspaces/Z/123-wip'), 'Z')
  assert.equal(at('~/work/My Dir/x'), 'My_Dir')
  assert.equal(at('~/work/X-auto/deep'), 'X-auto')
  assert.equal(at('~/work/a\tb\\c/x'), 'a_b_c')
  // otherwise no name: the last folder name is not used
  for (const none of ['/tmp/x/android', '~/Downloads/a', '~', '~/work', '~/orca/workspaces', '~/workx/Y', '/', '', '~/.orca/bots/alpha', '~/.orca/bots/alpha/x', '~/.orca/bots/unknown/x']) {
    assert.equal(places.folderOf(none.replace('~', HOME)), null, none)
  }
  assert.equal(places.folderOf(undefined), null)
})
