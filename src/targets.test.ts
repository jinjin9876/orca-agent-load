import { assert, test } from 'orca/testing'
import { HOME, NOW, psLine, SIM_UDID, autoRemotes, DISCOVERY, PROJECT_BOTS_SAMPLE, WORKTREES } from './fixtures/samples'
import type { Lang } from './i18n/index'
import { t } from './i18n/index'
import { createPlaces, findOwners, type World } from './owners'
import type { Block, ControlKey, ProcessKind } from './protocol'
import { parsePs, parseWorktrees } from './read'
import { findTargets } from './targets'

type Line = Parameters<typeof psLine>[0] & { cwd?: string }

const REEF = '~/orca/workspaces/demo-grid/reef'
const WS = `${HOME}/orca/workspaces/demo-grid/reef`
const BOT = '~/.orca/bots/beta'
const AUTO = '~/work/demo-grid-auto'
const CLAUDE = '/Users/u/.local/bin/claude --output-format stream-json --input-format stream-json --mcp-config {"token":"SECRET-1"}'

const ORCA: Line = { pid: 100, name: 'Orca', command: '/Applications/Orca.app/Contents/MacOS/Orca' }
/** this plugin's worker */
const SELF: Line = { pid: 200, ppid: 100, name: 'Orca Helper', command: '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper plugin-host-entry.js' }
/** a working agent */
const WORKER: Line = { pid: 300, ppid: 100, name: '2.1.333', command: CLAUDE, cwd: REEF }
const CHAT: Line = { pid: 310, ppid: 100, name: '2.1.333', command: CLAUDE, cwd: BOT }
const SH: Line = { pid: 400, ppid: 300, name: 'zsh', command: "/bin/zsh -c source /x && eval 'node app/job.mjs'", cwd: REEF }
const POC: Line = { pid: 500, ppid: 400, name: 'node', command: 'node app/job.mjs SECRET-2', cwd: REEF }
const BASE = [ORCA, SELF, WORKER]

const node = (pid: number, ppid: number, file = 'gen/step.mjs', more: Partial<Line> = {}): Line => ({ pid, ppid, name: 'node', command: `node ${file}`, cwd: REEF, ...more })

function world(lines: readonly Line[], lang: Lang = 'ko'): World {
  return {
    lang, now: NOW, home: HOME,
    procs: parsePs(lines.map(psLine).join('\n')),
    cwds: new Map(lines.filter((l) => l.cwd).map((l) => [l.pid, l.cwd!.replace('~', HOME)])),
    cpu: new Map(), own: new Map(), gpu: null,
    worktrees: parseWorktrees(WORKTREES).worktrees,
    projectBots: PROJECT_BOTS_SAMPLE, discovery: DISCOVERY, remotes: autoRemotes(lines.flatMap((l) => (l.cwd ? [l.cwd.replace('~', HOME)] : []))), simulators: new Map([[SIM_UDID, 'iPhone 16']]), log: [], progress: [], unassigned: 0
  }
}

const key = (name: string, kind: ProcessKind = 'other', unit = WS): ControlKey => ({ unit, kind, name })

function find(lines: readonly Line[], k: ControlKey, held: ReadonlyMap<number, 'pause' | 'lower'> = new Map(), lang: Lang = 'ko') {
  const w = world(lines, lang)
  const places = createPlaces(w)
  return findTargets(w, findOwners(w, places), places, k, held, SELF.pid)
}
const pids = (list: readonly { pid: number }[]) => list.map((p) => p.pid)

function blocked(lines: readonly Line[], k: ControlKey, block: Block) {
  const found = find(lines, k)
  assert.ok(found, `row not found: ${k.unit} ${k.kind} ${k.name}`)
  assert.deepEqual([found.block, found.actions], [block, []], `${k.name}: ${block}`)
}
function allowed(lines: readonly Line[], k: ControlKey) {
  const found = find(lines, k)
  assert.ok(found, `row not found: ${k.unit} ${k.kind} ${k.name}`)
  assert.equal(found.block, null, `${k.name}: ${found.block}`)
  return found
}

const POC_KEY = key('app/job')

// ── allowed ──────────────────────────────────────────────

test('a script a worker started through a shell: one root, the tree includes children, parents first', () => {
  const found = allowed([...BASE, SH, POC, node(501, 500), node(502, 500), node(503, 501), node(504, 503)], POC_KEY)
  assert.deepEqual(pids(found.roots), [500])
  assert.deepEqual(pids(found.tree), [500, 501, 502, 503, 504])
  assert.equal(found.place?.bot, 'bot:beta')
  assert.deepEqual(found.actions, ['pause', 'lower', 'stop'])
})

test('allowed when the shell has a script file name, and several in one row give several roots', () => {
  const bash = (pid: number): Line => ({ pid, ppid: 400, name: 'bash', command: '/bin/bash tools/gen.sh SECRET', cwd: REEF })
  const found = allowed([...BASE, SH, bash(500), bash(600), { ...bash(601), ppid: 600 }], key('tools/gen'))
  assert.deepEqual(pids(found.roots), [500, 600])
  assert.deepEqual(pids(found.tree), [500, 600, 601])
})

test('detached under launchd is allowed from a work or unattended folder, "detached" from a bot home', () => {
  allowed([...BASE, { ...POC, ppid: 1 }], POC_KEY)
  allowed([...BASE, { ...POC, ppid: 1, cwd: AUTO }], key('app/job', 'other', `${HOME}/work/demo-grid-auto`))
  blocked([...BASE, { ...POC, ppid: 1, cwd: BOT }], key('app/job', 'other', `${HOME}/.orca/bots/beta`), 'detached')
})

test('a script a bot chat started through a shell is allowed', () => {
  const chatKey = key('app/job', 'other', `${HOME}/.orca/bots/beta`)
  allowed([ORCA, SELF, CHAT, { ...SH, ppid: 310, cwd: BOT }, { ...POC, cwd: BOT }], chatKey)
})

/** Orca's terminal: Orca Helper → login → -zsh */
const HELPER: Line = { pid: 120, ppid: 100, name: 'Orca Helper', command: '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper daemon-entry.js' }
const LOGIN: Line = { pid: 121, ppid: 120, name: 'login', command: '/usr/bin/login -pflq tester /bin/zsh' }
const TTY: Line = { pid: 410, ppid: 121, name: 'zsh', command: '-zsh', cwd: REEF }
const HOST: Line = { pid: 110, name: 'Orca Agents', command: '/Users/u/Library/Application Support/orca/daemon-host/macos/terminal-host-0a/app.noindex/Orca Agents.app/Contents/MacOS/Orca Agents --max-semi-space-size=4' }

test('detached: started from Orca or a terminal without an agent is blocked even in a work folder', () => {
  const terminal = [ORCA, SELF, HELPER, LOGIN, TTY]
  // a command the user typed in a terminal
  blocked([...terminal, { ...POC, ppid: 410 }], POC_KEY, 'detached')
  blocked([...terminal, { pid: 500, ppid: 410, name: 'node', command: 'node /x/node_modules/.bin/vite', cwd: REEF }], key('vite'), 'detached')
  // an agent CLI other than claude or codex
  blocked([...terminal, { pid: 500, ppid: 410, name: 'node', command: 'node /opt/homebrew/bin/gemini', cwd: REEF }], key('gemini'), 'detached')
  blocked([ORCA, SELF, HOST, { pid: 130, ppid: 110, name: 'orca-provider-ex', command: '/Applications/Orca.app/Contents/MacOS/orca-provider-exec -- gemini', cwd: '/' }, { pid: 500, ppid: 130, name: 'node', command: 'node /opt/homebrew/bin/gemini', cwd: REEF }], key('gemini'), 'detached')
  // started with orca terminal create --command
  const created: Line = { pid: 410, ppid: 121, name: 'zsh', command: '/bin/zsh -l -c npm-run-dev', cwd: REEF }
  blocked([ORCA, SELF, HELPER, LOGIN, created, { ...POC, ppid: 410 }], POC_KEY, 'detached')
  blocked([ORCA, SELF, HOST, { ...created, ppid: 110 }, { ...POC, ppid: 410 }], POC_KEY, 'detached')
  blocked([ORCA, SELF, { ...POC, ppid: 100 }], POC_KEY, 'detached')
  // login or an interactive shell outside Orca (tmux, ssh)
  const tmux: Line = { pid: 800, name: 'tmux', command: 'tmux new', cwd: REEF }
  for (const command of ['-zsh', '-bash', '/bin/zsh -il', 'zsh', 'bash --login']) {
    const shell: Line = { pid: 801, ppid: 800, name: command.includes('bash') ? 'bash' : 'zsh', command, cwd: REEF }
    blocked([...BASE, tmux, shell, { ...POC, ppid: 801 }], POC_KEY, 'detached')
  }
  blocked([...BASE, { ...LOGIN, ppid: 1, cwd: REEF }, { ...POC, ppid: 121 }], POC_KEY, 'detached')
})

test('not detached: started by an agent, detached but running in a work folder, and the sh -c wrapping it', () => {
  // what an agent started from a terminal asked for is allowed
  allowed([ORCA, SELF, HELPER, LOGIN, TTY, { ...WORKER, ppid: 410 }, SH, POC], POC_KEY)
  allowed([...BASE, { ...POC, ppid: 1 }], POC_KEY)
  const wrapper: Line = { pid: 410, name: 'sh', command: '/bin/sh -c node-job', cwd: REEF }
  allowed([...BASE, wrapper, { ...POC, ppid: 410 }], POC_KEY)
})

// ── each blocking rule ───────────────────────────────────

test('chat and agent: agent rows', () => {
  blocked([...BASE, CHAT], key('claude', 'agent', `${HOME}/.orca/bots/beta`), 'chat')
  blocked(BASE, key('claude', 'agent'), 'agent')
})

test('unowned: no bot (Orca, macOS, other apps, folders without a bot)', () => {
  blocked(BASE, key('Orca', 'other', 'orca'), 'unowned')
  blocked([...BASE, { pid: 600, name: 'cfprefsd', command: '/usr/sbin/cfprefsd agent' }], key('cfprefsd', 'other', 'mac'), 'unowned')
  blocked([...BASE, node(600, 1, 'x/y.mjs', { cwd: '~/work/Unknown-Thing' })], key('x/y', 'other', `${HOME}/work/Unknown-Thing`), 'unowned')
})

test('guess: an owner guessed from the log', () => {
  const daemon: Line = { pid: 600, name: 'java', command: 'java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.14', cwd: '~/.gradle/daemon/8.14' }
  const gradle: Line = { pid: 500, ppid: 400, name: 'java', command: '/usr/bin/java -cp x org.gradle.wrapper.GradleWrapperMain test', cwd: REEF }
  blocked([...BASE, SH, gradle, daemon], key('Gradle 데몬', 'build'), 'guess')
})

test('shared: adb (anything with that name), Gradle and Kotlin daemons, netsimd, simulators', () => {
  const adb = (ppid: number): Line => ({ pid: 600, ppid, name: 'adb', command: 'adb -L tcp:5037 fork-server server', cwd: REEF })
  blocked([...BASE, adb(1)], key('adb'), 'shared')
  blocked([...BASE, SH, adb(400)], key('adb'), 'shared')
  blocked([...BASE, node(600, 1, 'x', { name: 'netsimd', command: '/sdk/netsimd' })], key('netsimd'), 'shared')
  const daemon = (main: string): Line => ({ pid: 600, ppid: 400, name: 'java', command: `java -cp x ${main}`, cwd: REEF })
  blocked([...BASE, SH, daemon('org.gradle.launcher.daemon.bootstrap.GradleDaemon')], key('Gradle 데몬', 'build'), 'shared')
  blocked([...BASE, SH, daemon('org.jetbrains.kotlin.daemon.KotlinCompileDaemon')], key('Kotlin 데몬', 'build'), 'shared')
  const sim: Line = { pid: 700, ppid: 400, name: 'launchd_sim', command: `launchd_sim /Users/u/Library/Developer/CoreSimulator/Devices/${SIM_UDID}/data/x.plist`, cwd: REEF }
  blocked([...BASE, SH, sim], key('iPhone 16 시뮬레이터', 'simulator'), 'shared')
})

test('shared: daemons are known by kind not label, so they are blocked when read in English too', () => {
  const daemon = (main: string): Line => ({ pid: 600, ppid: 400, name: 'java', command: `java -cp x ${main}`, cwd: REEF })
  for (const [main, name] of [['org.gradle.launcher.daemon.bootstrap.GradleDaemon', 'controls.name.gradleDaemon'], ['org.jetbrains.kotlin.daemon.KotlinCompileDaemon', 'controls.name.kotlinDaemon']]) {
    const k = key(t('en', name), 'build')
    assert.ok(!/[가-힣]/.test(k.name), k.name)
    const found = find([...BASE, SH, daemon(main)], k, new Map(), 'en')
    assert.ok(found, k.name)
    assert.deepEqual([found.block, found.actions], ['shared', []], k.name)
    // an English row is not found with a key read in Korean (the label is part of the key, so read in the request's language)
    assert.equal(find([...BASE, SH, daemon(main)], key(t('ko', name), 'build'), new Map(), 'en'), null)
  }
})

test('tool: not a shell right under an agent, mcp, executables inside Orca or macOS, claude tools named by version', () => {
  blocked([...BASE, node(600, 300, 'hooks/run.mjs')], key('hooks/run'), 'tool')
  const provider: Line = { pid: 600, ppid: 300, name: 'orca-provider-ex', command: '/Applications/Orca.app/Contents/MacOS/orca-provider-exec', cwd: REEF }
  blocked([...BASE, provider], key('Orca'), 'tool')
  // even through a shell, a name containing mcp or an executable inside Orca or macOS is a tool
  blocked([...BASE, SH, node(600, 400, '/x/node_modules/@playwright/mcp/cli.js')], key('mcp/cli'), 'tool')
  blocked([...BASE, SH, { pid: 600, ppid: 400, name: 'npm exec', command: 'npm exec @playwright/mcp@latest', cwd: REEF }], key('npm exec'), 'tool')
  // Orca.app in /Applications shows as 'Orca'
  for (const [exe, label] of [['/Applications/Orca.app/Contents/MacOS/orca-sidecar', 'Orca'], ['/Users/u/Applications/Orca.app/Contents/MacOS/x', 'thing'], ['/System/Library/PrivateFrameworks/x', 'thing'], ['/usr/libexec/thing', 'thing']]) {
    blocked([...BASE, SH, { pid: 600, ppid: 400, name: 'thing', command: `${exe} watch`, cwd: REEF }], key(label), 'tool')
  }
  // claude calling itself by another name; what is under it also counts as right under the agent
  const rg: Line = { pid: 600, ppid: 400, name: '2.1.333', command: 'rg --files', cwd: REEF }
  blocked([...BASE, SH, rg], key('claude 도구'), 'tool')
  const versioned: Line = { pid: 320, ppid: 100, name: '2.1.333', command: '/Users/u/.local/share/claude/versions/2.1.333 --resume', cwd: REEF }
  blocked([ORCA, SELF, versioned, node(600, 320, 'hooks/run.mjs')], key('hooks/run'), 'tool')
})

test('shell: a shell without a script file name', () => {
  const term: Line = { pid: 410, ppid: 100, name: 'zsh', command: '-zsh', cwd: REEF }
  blocked([ORCA, SELF, term], key('zsh'), 'shell')
  blocked([...BASE, SH], key('zsh'), 'shell')
  for (const [name, command] of [['bash', '/bin/bash -c sleep 100'], ['sh', 'sh -c x'], ['bash', '-bash'], ['zsh', '/bin/zsh -il']]) {
    blocked([...BASE, SH, { pid: 600, ppid: 400, name, command, cwd: REEF }], key(name), 'shell')
  }
})

test('queue: the tree contains a script waiting for a slot', () => {
  for (const file of ['check.sh', 'quick.py', 'ticket.py', 'autoscale.py']) {
    const waiting: Line = { pid: 600, ppid: 500, name: 'python3', command: `python3 /Users/u/.orca/bots/_shared/mac-load/${file} build`, cwd: REEF }
    blocked([...BASE, SH, POC, waiting], POC_KEY, 'queue')
  }
  // the row itself is quick.py
  blocked([...BASE, SH, { pid: 500, ppid: 400, name: 'Python', command: '/x/Python /y/mac-load/quick.py npm test', cwd: REEF }], key('mac-load/quick'), 'queue')
  // similar names are not
  allowed([...BASE, SH, POC, node(600, 500, 'src/mycheck.sh.mjs')], POC_KEY)
})

test('under quick.py only pause is removed (its 10-minute limit keeps running)', () => {
  const quick: Line = { pid: 500, ppid: 400, name: 'Python', command: '/x/Python /y/mac-load/quick.py node app/job.mjs', cwd: REEF }
  const found = allowed([...BASE, SH, quick, node(600, 500, 'app/job.mjs')], POC_KEY)
  assert.deepEqual(found.actions, ['lower', 'stop'])
})

test('mixed: an agent, another bot\'s process or something blocked above is in the tree', () => {
  const claudeP: Line = { pid: 600, ppid: 500, name: '2.1.333', command: '/Users/u/.local/bin/claude -p SECRET', cwd: REEF }
  blocked([...BASE, SH, POC, claudeP], POC_KEY, 'mixed')
  blocked([...BASE, SH, POC, node(600, 500, 'x/other.mjs', { cwd: '~/work/demo-board' })], POC_KEY, 'mixed')
  blocked([...BASE, SH, POC, node(600, 500, 'x', { name: 'adb', command: 'adb logcat' })], POC_KEY, 'mixed')
  blocked([...BASE, SH, POC, { pid: 600, ppid: 500, name: 'sh', command: 'sh -c echo', cwd: REEF }], POC_KEY, 'mixed')
  blocked([...BASE, SH, POC, node(600, 500, '/x/mcp-server.js')], POC_KEY, 'mixed')
  blocked([...BASE, SH, POC, { pid: 600, ppid: 500, name: 'PlistBuddy', command: '/usr/libexec/PlistBuddy -c x', cwd: REEF }], POC_KEY, 'mixed')
  blocked([...BASE, SH, POC, { pid: 600, ppid: 500, name: '2.1.333', command: 'ugrep x', cwd: REEF }], POC_KEY, 'mixed')
})

test('mixed: the starting agent\'s bot differs from the bot shown (run in another bot\'s folder)', () => {
  const theirs = { cwd: '~/work/demo-board' }
  blocked([...BASE, { ...SH, ...theirs }, { ...POC, ...theirs }], key('app/job', 'other', `${HOME}/work/demo-board`), 'mixed')
})

test('the worker, its ancestors and the ps it calls are blocked', () => {
  const cwd = { cwd: REEF }
  // during development the worker's folder can be a work folder
  const mine = [{ ...ORCA, ...cwd }, { ...SELF, ...cwd }, WORKER]
  for (const name of ['Orca']) {
    const found = find(mine, key(name))
    assert.ok(found?.block, 'the worker or an ancestor is not blocked')
    assert.deepEqual(found.actions, [])
  }
  // even if an ancestor looks like an ordinary script
  const parent = node(150, 1, 'host/main.mjs')
  blocked([parent, { ...SELF, ppid: 150 }], key('host/main'), 'mixed')
  // even if the worker itself looks like an ordinary script
  blocked([node(200, 1, 'worker/self.mjs')], key('worker/self'), 'mixed')
  // the ps the worker called
  blocked([{ ...ORCA }, node(200, 100, 'worker/self.mjs'), { pid: 600, ppid: 200, name: 'ps', command: '/bin/ps -Awwo x', cwd: REEF }], key('ps'), 'mixed')
})

test('detached: no agent or Orca above and not a work folder, or started by another app', () => {
  const terminal: Line = { pid: 800, name: 'Terminal', command: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' }
  const login: Line = { pid: 801, ppid: 800, name: 'zsh', command: '-zsh', cwd: REEF }
  blocked([...BASE, terminal, login, { ...POC, ppid: 801 }], POC_KEY, 'detached')
  const editor: Line = { pid: 800, name: 'Code', command: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron' }
  blocked([...BASE, editor, { ...POC, ppid: 800 }], POC_KEY, 'detached')
  // if its own folder is unread, an ancestor's folder is not used instead
  const up: Line = { pid: 810, name: 'make', command: 'make all', cwd: REEF }
  blocked([...BASE, up, { ...POC, ppid: 810, cwd: undefined }], POC_KEY, 'detached')
  // if an agent started it, app tools in between (Python.app, Godot.app) are fine
  const py: Line = { pid: 450, ppid: 400, name: 'Python', command: '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python run.py', cwd: REEF }
  allowed([...BASE, SH, py, { ...POC, ppid: 450 }], POC_KEY)
  // neither what a python detached to launchd started, nor a shell with an app path only in its arguments, was started by an app
  allowed([...BASE, { ...py, ppid: 1 }, { ...POC, ppid: 450 }], POC_KEY)
  const sh: Line = { pid: 460, ppid: 1, name: 'zsh', command: '/bin/zsh /Applications/Godot.app/Contents/MacOS/Godot', cwd: REEF }
  allowed([...BASE, sh, { ...POC, ppid: 460 }], POC_KEY)
})

test('Orca\'s terminal host is Orca even though it is outside Orca.app', () => {
  // what an agent under the host asked for is allowed
  allowed([ORCA, SELF, HOST, { ...WORKER, ppid: 110 }, SH, POC], POC_KEY)
  // a tool the host started is a tool
  blocked([ORCA, SELF, { ...HOST, cwd: REEF }], key('Orca Agents'), 'tool')
})

test('many: a tree of 200 is allowed, 201 is not', () => {
  const crowd = (n: number) => [...BASE, SH, POC, ...Array.from({ length: n - 1 }, (_, i) => node(1000 + i, 500))]
  assert.equal(allowed(crowd(200), POC_KEY).tree.length, 200)
  blocked(crowd(201), POC_KEY, 'many')
})

// ── buttons per kind ───────────────────────────────

test('actions: screen tests, xcodebuild and Godot export get all three', () => {
  const cases: [Line, ControlKey][] = [
    [{ pid: 500, ppid: 400, name: 'chrome-headless-', command: '/x/chrome-headless-shell --headless', cwd: REEF }, key('화면 시험용 크롬', 'test')],
    [{ pid: 500, ppid: 400, name: 'xcodebuild', command: '/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test', cwd: REEF }, key('xcodebuild 빌드', 'build')],
    [{ pid: 500, ppid: 400, name: 'godot', command: '/Applications/Godot.app/Contents/MacOS/Godot --headless --export-release x', cwd: REEF }, key('Godot 내보내기', 'build')]
  ]
  for (const [line, k] of cases) assert.deepEqual(allowed([...BASE, SH, line], k).actions, ['pause', 'lower', 'stop'], k.name)
})

const QEMU: Line = { pid: 500, ppid: 400, name: 'qemu-system-aarc', command: '/sdk/qemu-system-aarch64 -avd Pixel_8', cwd: REEF }
const NETSIM: Line = { pid: 501, ppid: 500, name: 'netsimd', command: '/sdk/netsimd', cwd: REEF }
const EMU_KEY = key('Pixel 8 에뮬레이터', 'emulator')

test('actions: emulators get lower and stop; the shared netsimd is not in the tree', () => {
  const found = allowed([...BASE, SH, QEMU, NETSIM], EMU_KEY)
  assert.deepEqual(found.actions, ['lower', 'stop'])
  assert.deepEqual(pids(found.tree), [500])
  // a script that started an emulator has no pause either
  assert.deepEqual(allowed([...BASE, SH, POC, { ...QEMU, pid: 600, ppid: 500 }], POC_KEY).actions, ['lower', 'stop'])
})

const GRADLE: Line = { pid: 500, ppid: 400, name: 'java', command: '/usr/bin/java -cp x org.gradle.wrapper.GradleWrapperMain assemble', cwd: REEF }
const GRADLE_DAEMON: Line = { pid: 600, ppid: 500, name: 'java', command: '/usr/bin/java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.14', cwd: '~/.gradle/daemon/8.14' }

test('actions: Gradle builds get stop only, and the daemon the front process started is not in the tree', () => {
  const found = allowed([...BASE, SH, GRADLE, GRADLE_DAEMON, { ...GRADLE_DAEMON, pid: 601, ppid: 600, command: '/usr/bin/java -cp x GradleWorkerMain' }], key('Gradle 빌드', 'build'))
  assert.deepEqual(found.actions, ['stop'])
  assert.deepEqual(pids(found.tree), [500])
  // a script that called a Gradle build gets stop only: pausing leaves the build running in the daemon
  const script = allowed([...BASE, SH, POC, { ...GRADLE, ppid: 500, pid: 700 }, { ...GRADLE_DAEMON, ppid: 700 }], POC_KEY)
  assert.deepEqual(script.actions, ['stop'])
  assert.deepEqual(pids(script.tree), [500, 700])
})

// gradlew and gradle made by Gradle 9 start with -jar and no main class name (seen in real command lines).
const JAVA = '/opt/jdk/bin/java -Xmx64m -Xms64m -Dorg.gradle.appname=gradlew'
const DAEMON_CMD = '/opt/jdk/bin/java --add-opens=x -cp /h/dists/gradle-9.9.1/lib/gradle-daemon-main-9.9.1.jar -javaagent:/h/dists/gradle-9.9.1/lib/agents/gradle-instrumentation-agent-9.9.1.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.9.1'

test('actions: Gradle started with -jar also gets stop only, without the daemon', () => {
  const commands = [
    `${JAVA} -jar /Users/u/work/app/gradle/wrapper/gradle-wrapper.jar assembleDebug`,
    `${JAVA} -classpath  -jar /Users/u/work/my app/gradle/wrapper/gradle-wrapper.jar test`,
    `${JAVA} -javaagent:/g/lib/agents/gradle-instrumentation-agent-9.9.1.jar -jar /g/lib/gradle-gradle-cli-main-9.9.1.jar slow`,
    `${JAVA} -jar /g/lib/gradle-gui-cli-main-8.11.1.jar`,
    // a lone '-' in a folder name is not an option
    `${JAVA} -jar /Users/u/work/app - copy/gradle/wrapper/gradle-wrapper.jar build`,
    `${JAVA} -jar /Users/u/work/app -2/gradle/wrapper/gradle-wrapper.jar build`
  ]
  for (const command of commands) {
    const build: Line = { pid: 500, ppid: 400, name: 'java', command, cwd: REEF }
    const daemon: Line = { pid: 501, ppid: 500, name: 'java', command: DAEMON_CMD, cwd: REEF }
    const found = allowed([...BASE, SH, build, daemon], key('Gradle 빌드', 'build'))
    assert.deepEqual([found.actions, pids(found.tree)], [['stop'], [500]], command)
  }
})

test('a jar that is not Gradle\'s is not Gradle', () => {
  for (const command of [
    `${JAVA} -jar /x/app.jar --config /y/gradle/wrapper/gradle-wrapper.jar`,
    `${JAVA} -jar /x/not-gradle-wrapper.jar`,
    `${JAVA} -jar /x/gradle-wrapper.jar.bak`,
    `${JAVA} -jar /u/tool.jar /x/gradle/wrapper/gradle-wrapper.jar`
  ]) {
    const app: Line = { pid: 500, ppid: 400, name: 'java', command, cwd: REEF }
    assert.equal(find([...BASE, SH, app], key('Gradle 빌드', 'build')), null, command)
  }
})

test('actions: no "lower" for what is at PRI 4 from the start; present if any is higher', () => {
  assert.deepEqual(allowed([...BASE, SH, { ...POC, pri: 4 }], POC_KEY).actions, ['pause', 'stop'])
  assert.deepEqual(allowed([...BASE, SH, { ...POC, pri: 4 }, node(501, 500)], POC_KEY).actions, ['pause', 'lower', 'stop'])
})

test('actions: a paused job gets resume and stop; a lowered one pause, restore and stop', () => {
  const lines = (stat: string, pri = 31) => [...BASE, SH, { ...POC, stat, pri }, node(501, 500, 'gen/step.mjs', { stat, pri })]
  const actions = (procs: Line[], held: [number, 'pause' | 'lower'][]) => find(procs, POC_KEY, new Map(held))!.actions
  assert.deepEqual(actions(lines('T'), [[500, 'pause'], [501, 'pause']]), ['resume', 'stop'])
  assert.deepEqual(actions(lines('S', 4), [[500, 'lower'], [501, 'lower']]), ['pause', 'restore', 'stop'])
  // a child born after lowering starts low and has no record
  assert.deepEqual(actions(lines('S', 4), [[500, 'lower']]), ['pause', 'restore', 'stop'])
  // if only part is paused, the rest can be paused or all resumed
  assert.deepEqual(actions([...BASE, SH, { ...POC, stat: 'T' }, node(501, 500)], [[500, 'pause']]), ['pause', 'resume', 'lower', 'stop'])
  // recorded but resumed from outside
  assert.deepEqual(actions(lines('S'), [[500, 'pause'], [501, 'pause']]), ['pause', 'resume', 'lower', 'stop'])
  // a T without a record (the user's Ctrl-Z) is not ours
  assert.deepEqual(actions(lines('T'), []), ['pause', 'lower', 'stop'])
  // a blocked row has an empty list even with a record (control adds resume from the record)
  assert.deepEqual(find([...BASE, { ...POC, ppid: 300, stat: 'T' }], POC_KEY, new Map([[500, 'pause']]))!.actions, [])
})

// ── bad input and broken lists ───────────────────────────────

test('a missing unit or name, a folded row or the macOS internals row is null', () => {
  const lines = [...BASE, SH, POC]
  for (const k of [
    key('app/job', 'other', '/nonexistent/x'), key('nope'), key('app/job', 'build'), key('나머지 12개'),
    key('맥 내부·금방 끝난 작업', 'other', 'mac'), key(''), key('app/job', 'other', '__proto__')
  ]) {
    assert.equal(find(lines, k), null, JSON.stringify(k))
  }
})

test('launchd (pid 1) and 0 are never targets', () => {
  assert.equal(find([{ pid: 1, ppid: 0, name: 'launchd', command: '/sbin/launchd' }, ...BASE], key('launchd', 'other', 'mac')), null)
  assert.equal(find([{ pid: 0, ppid: 0, name: 'kernel_task', command: 'kernel_task' }], key('kernel_task', 'other', 'apps')), null)
  const found = find([{ pid: 1, ppid: 0, name: 'node', command: 'node app/job.mjs', cwd: REEF }, ...BASE, POC], POC_KEY)
  assert.deepEqual(pids(found!.tree), [500])
})

test('terminates even on a broken list whose parents point at each other', () => {
  const found = find([...BASE, { ...POC, ppid: 502 }, node(501, 500), node(502, 501)], POC_KEY)
  assert.deepEqual(pids(found!.tree), [500, 501, 502])
  // if row members are each other's parents there is no root, so there is no row
  assert.equal(find([...BASE, { ...POC, ppid: 501 }, { ...POC, pid: 501, ppid: 500 }], POC_KEY), null)
})

test('the same name in a worker and a bot chat targets only the chosen unit', () => {
  const lines = [...BASE, CHAT, SH, POC, { ...SH, pid: 410, ppid: 310, cwd: BOT }, { ...POC, pid: 510, ppid: 410, cwd: BOT }]
  assert.deepEqual(pids(find(lines, POC_KEY)!.tree), [500])
  assert.deepEqual(pids(find(lines, key('app/job', 'other', `${HOME}/.orca/bots/beta`))!.tree), [510])
})
