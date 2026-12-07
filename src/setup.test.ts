// Install, update and removal tests. All writing and removing happens only in a separate node process with a mkdtemp folder as
// HOME. The real ~/.claude and ~/.orca are neither read nor written. The test side of this file only reads that temporary
// folder to judge.
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { HOOK_COMMAND, hookState } from './claudeHook'
import { FILES, filesToRemove, parseRecord, type SetupPlan, type SetupState } from './setup'

type Ran = { ok: boolean; reason: string | null; state: SetupState }

const PREFIX = `${tmpdir()}/rm-setup-`
const homes: string[] = []
/** only folders mkdtemp made are cleaned up; some tests block writing, so permissions are restored first */
afterEach(async () => {
  for (const home of homes.splice(0)) {
    if (!home.startsWith(PREFIX)) continue
    for (const locked of [`${home}/.orca/bots/_shared/mac-load`, `${home}/.claude`]) await chmod(locked, 0o755).catch(() => {})
    await rm(home, { recursive: true })
  }
})

// runs in the child process; fails at once if HOME is not a temporary folder
const DRIVER = `
import { registerHooks } from 'node:module'
import { chmodSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
registerHooks({ resolve(spec, context, next) {
  try { return next(spec, context) } catch (error) {
    if (spec.startsWith('.') && !spec.endsWith('.ts')) return next(spec + '.ts', context)
    throw error
  }
} })
const req = JSON.parse(process.argv[2])
if (process.env.HOME !== req.home || !req.home.includes('/rm-setup-')) { process.stderr.write('HOME is not a temporary folder'); process.exit(99) }
const { createSetup } = await import(req.module)
let edits = req.edit ? req.edit.times : 0
let seen = 0
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let arrivals = 0, paused = false, secondArrived, firstWorking
const second = new Promise((resolve) => { secondArrived = resolve })
const working = new Promise((resolve) => { firstWorking = resolve })
const at = async (point) => {
  // Stale lock race: after both saw it as stale, the later one goes to clear it while the earlier one is working
  if (req.staleRace && point === 'lock:stale') {
    if (++arrivals === 1) await Promise.race([second, wait(3000)])
    else { secondArrived(); await Promise.race([working, wait(3000)]) }
  }
  if (req.staleRace && point.startsWith('copied:') && !paused) {
    paused = true
    firstWorking()
    await wait(500)
  }
  if (req.exit && point.startsWith(req.exit.at) && ++seen === req.exit.count) process.exit(7)
  // a person edits a tool at that point
  if (req.touch && point === req.touch.at) for (const [path, body] of Object.entries(req.touch.files)) writeFileSync(path, body)
  // a person removes a tool at that point (inside the temporary folder only)
  if (req.drop && point === req.drop.at) for (const path of req.drop.paths) if (path.startsWith(req.home + '/')) unlinkSync(path)
  // from that point the folder cannot be written
  if (req.block && point.startsWith(req.block.at)) chmodSync(req.block.dir, 0o500)
  if (req.edit && point === 'settings:before-rename' && edits-- > 0) {
    const value = JSON.parse(readFileSync(req.edit.path, 'utf8'))
    value.edited = (value.edited ?? 0) + 1
    writeFileSync(req.edit.path, JSON.stringify(value, null, 2) + '\\n')
  }
}
const make = () => createSetup({ home: req.home, source: req.source, version: req.version, now: () => req.fixedNow ?? Date.now() + (req.skew ?? 0), python: req.python, at })
// Language of the text. These tests read Korean text, so it is ko unless given.
const lang = req.lang ?? 'ko'
const out = []
for (const step of req.steps) {
  if (step.op === 'read') out.push(await make().read())
  else if (step.op === 'plan') out.push(await make().plan(step.action, lang))
  else if (step.op === 'run') out.push(await make().run(step.action, step.key ?? (await make().plan(step.action, lang)).key, lang))
  else if (step.op === 'together') {
    const keys = []
    for (const action of step.actions) keys.push((await make().plan(action, lang)).key)
    out.push(await Promise.all(step.actions.map((action, i) => make().run(action, keys[i], lang))))
  }
}
process.stdout.write(JSON.stringify(out))
`

const repo = (name: string) => readFile(new URL(`../scheduler/${name}`, import.meta.url), 'utf8')
const executable = (path: string, text: string, mode = 0o755) => writeFile(path, text, { flag: 'w' }).then(() => chmod(path, mode))
const exists = (path: string) => lstat(path).then(() => true, () => false)
const text = (path: string) => readFile(path, 'utf8')
const mode = async (path: string) => (await stat(path)).mode & 0o777

const DELETE_GUARD = { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 /nonexistent/home/.claude/hooks/delete_guard.py' }] }
const BRANCH_GUARD = { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 /nonexistent/home/.claude/hooks/branch_guard.py' }] }
const SETTINGS = JSON.stringify({ model: 'sonnet', hooks: { PreToolUse: [DELETE_GUARD, BRANCH_GUARD] } }, null, 2) + '\n'

/** one fake Mac: a temporary HOME, a copy of the plugin sources inside it and Claude settings */
async function mac(options: { claude?: boolean; settings?: string | null } = {}) {
  const home = await mkdtemp(PREFIX)
  homes.push(home)
  const dir = `${home}/.orca/bots/_shared/mac-load`
  const source = `${home}/plugin/scheduler`
  const claude = `${home}/.claude`
  const settings = `${claude}/settings.json`
  await mkdir(source, { recursive: true })
  for (const name of FILES) await writeFile(`${source}/${name}`, await repo(name), { flag: 'w' })
  if (options.claude !== false) {
    await mkdir(claude, { recursive: true })
    if (options.settings !== null) await writeFile(settings, options.settings ?? SETTINGS, { flag: 'w' })
  }
  await writeFile(`${home}/driver.mjs`, DRIVER, { flag: 'w' })

  /** runs the child: code is the exit code, out the answer per step */
  function child(steps: unknown[], extra: Record<string, unknown> = {}): Promise<{ code: number; out: unknown[]; err: string }> {
    const request = { home, source, version: '0.3.0', module: new URL('./setup.ts', import.meta.url).href, steps, ...extra }
    return new Promise((done) => {
      execFile(process.execPath, [`${home}/driver.mjs`, JSON.stringify(request)], { timeout: 60_000, maxBuffer: 1 << 22, env: { HOME: home, PATH: '/usr/bin:/bin' } },
        (error, stdout, stderr) => done({ code: error ? Number(error.code ?? 1) : 0, out: stdout ? JSON.parse(stdout) : [], err: stderr }))
    })
  }
  async function one<T>(step: unknown, extra?: Record<string, unknown>): Promise<T> {
    const result = await child([step], extra)
    assert.equal(result.code, 0, result.err)
    return result.out[0] as T
  }
  const run = (action: string, extra?: Record<string, unknown>) => one<Ran>({ op: 'run', action }, extra)
  const plan = (action: string, extra?: Record<string, unknown>) => one<SetupPlan>({ op: 'plan', action }, extra)
  const read = (extra?: Record<string, unknown>) => one<SetupState>({ op: 'read' }, extra)
  const names = () => readdir(dir).then((all) => all.sort(), () => [] as string[])
  const backups = async () => (await names()).filter((n) => /^backup-\d{8}-\d{6}/.test(n))
  const record = async () => JSON.parse(await text(`${dir}/install.json`))
  const put = async (name: string, body: string, bits = 0o755) => {
    await mkdir(dir, { recursive: true })
    await executable(`${dir}/${name}`, body, bits)
  }
  /** text and executable permission of the tools now */
  const tools = async () => {
    const all: Record<string, [string, number]> = {}
    for (const name of FILES) if (await exists(`${dir}/${name}`)) all[name] = [await text(`${dir}/${name}`), await mode(`${dir}/${name}`)]
    return all
  }
  /** runs check.sh build with fake commands and looks at the exit code */
  async function check(): Promise<number> {
    const bin = `${home}/bin`
    await mkdir(bin, { recursive: true })
    const stubs: Record<string, string> = {
      sysctl: 'case "$2" in hw.ncpu) echo 8 ;; *) echo "{ 1.00 1.00 1.00 }" ;; esac', pgrep: 'exit 1', ps: 'exit 0', xcrun: 'exit 0', lsof: 'exit 0',
      memory_pressure: 'echo "System-wide memory free percentage: 60%"'
    }
    for (const [name, body] of Object.entries(stubs)) await executable(`${bin}/${name}`, `#!/bin/bash\n${body}\n`)
    return new Promise((done) => {
      execFile(`${dir}/check.sh`, ['build'], { timeout: 30_000, maxBuffer: 1 << 20, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, PYTHONDONTWRITEBYTECODE: '1' } },
        (error) => done(error ? Number(error.code ?? -1) : 0))
    })
  }
  /** a plugin one version higher */
  const newer = async (...changed: string[]) => {
    for (const name of changed) await writeFile(`${source}/${name}`, `${await repo(name)}# 다음 판\n`, { flag: 'w' })
  }
  return { home, dir, source, claude, settings, child, one, run, plan, read, names, backups, record, put, tools, check, newer }
}

type Mac = Awaited<ReturnType<typeof mac>>

/**
 * A Mac with six tools of 0.2.0 put in by hand, without a record, plus data.
 * usage_gate.py and wait_report.py have the same text as the plugin's and only lack the executable permission.
 */
const OLD = ['check.sh', 'quick.py', 'autoscale.py', 'ticket.py', 'usage_gate.py', 'wait_report.py'] as const
const DATA = { 'history.log': '1796000000 build OK 1 0 0 0 Me 5\n', 'limits.env': 'MAX_EMU=2\nMAX_BUILD=3\n', '.autoscale-last': '1796000000' }
/** how many installing copies over handMade (the two with equal text only get permissions), and how many removal restores or removes */
const COPIES = 6
const UNDOES = 8
async function handMade(m: Mac) {
  for (const name of OLD) {
    const same = name === 'usage_gate.py' || name === 'wait_report.py'
    const body = same ? await repo(name) : name === 'check.sh' ? await repo('testdata/check.before.sh') : `# 손으로 넣은 ${name}\n`
    await m.put(name, body, same ? 0o644 : 0o755)
  }
  for (const [name, body] of Object.entries(DATA)) await m.put(name, body, 0o644)
  await mkdir(`${m.dir}/backup-old`, { recursive: true })
}
async function dataKept(m: Mac) {
  for (const [name, body] of Object.entries(DATA)) assert.equal(await text(`${m.dir}/${name}`), body, name)
  assert.ok(await exists(`${m.dir}/backup-old`))
}

const BANNED = /스크립트|옛 판|새 판|형식|파일|훅/
const plain = (...texts: (string | null | undefined)[]) => {
  for (const line of texts) assert.ok(!BANNED.test(line ?? ''), line ?? '')
}

// ── pure functions ──

test('the removal list is only paths of fixed names whose hashes match', () => {
  const dir = '/nonexistent/home/mac-load'
  const installed = { 'check.sh': 'a', 'gate.sh': 'b', 'ticket.py': 'c', '../x': 'd', 'history.log': 'e', '/nonexistent/y': 'f', 'quick.py': 'g' }
  const disk = { 'check.sh': 'a', 'gate.sh': 'edited', '../x': 'd', 'history.log': 'e', '/nonexistent/y': 'f', 'gate_hook.py': 'z' }
  assert.deepEqual(filesToRemove(dir, installed, disk), [`${dir}/check.sh`])
  assert.deepEqual(filesToRemove(dir, {}, disk), [])
  assert.deepEqual(filesToRemove(dir, installed, {}), [])
})

const HEX = 'a'.repeat(64)
const GOOD = {
  version: 1, state: 'done', plugin: '0.3.0', hook: true, files: { 'check.sh': HEX },
  before: { 'check.sh': { sha256: HEX, mode: 0o755, backup: 'backup-20261204-120000' } }
}

test('an install record with anything odd is broken as a whole', () => {
  assert.ok(parseRecord(JSON.stringify(GOOD)))
  assert.ok(parseRecord(JSON.stringify({ ...GOOD, state: 'installing', next: { 'gate.sh': HEX } })))
  const before = (patch: object) => ({ ...GOOD, before: { 'check.sh': { ...GOOD.before['check.sh'], ...patch } } })
  const bad = [
    '', '{', '[]', 'null',
    { ...GOOD, version: 2 }, { ...GOOD, state: 'half' }, { ...GOOD, plugin: 3 }, { ...GOOD, plugin: 'x' }, { ...GOOD, hook: 'yes' },
    { ...GOOD, files: [] }, { ...GOOD, files: { '../x': HEX } }, { ...GOOD, files: { 'history.log': HEX } }, { ...GOOD, files: { 'check.sh': 'abc' } },
    { ...GOOD, files: { 'check.sh': 'A'.repeat(64) } }, { ...GOOD, next: { 'x.py': HEX } },
    { ...GOOD, before: undefined }, { ...GOOD, before: [] }, { ...GOOD, before: { '../check.sh': GOOD.before['check.sh'] } },
    before({ backup: '../elsewhere' }), before({ backup: 'backup-20261204-120000/..' }), before({ backup: '/nonexistent/backup' }), before({ backup: 'backup-old' }),
    before({ sha256: 'zz' }), before({ mode: -1 }), before({ mode: 4096 }), before({ mode: '755' })
  ]
  for (const value of bad) assert.equal(parseRecord(typeof value === 'string' ? value : JSON.stringify(value)), null, JSON.stringify(value))
})

// ── ordinary ──

test('first install: 8 files and the hook go on, repeating changes nothing, removal leaves only what should stay', async () => {
  const m = await mac()
  assert.deepEqual(await m.read(), { tools: 'missing', hook: 'off', later: false, version: null, restores: false, removing: false })
  const asked = await m.plan('install')
  plain(...asked.steps, ...asked.warnings)
  assert.ok(asked.steps.length > 0)
  const done = await m.run('install')
  assert.deepEqual([done.ok, done.reason, done.state.tools, done.state.hook, done.state.restores, done.state.version], [true, null, 'current', 'on', false, '0.3.0'])
  for (const name of FILES) {
    assert.equal(await text(`${m.dir}/${name}`), await text(`${m.source}/${name}`), name)
    assert.equal(await mode(`${m.dir}/${name}`), 0o755, name)
  }
  assert.equal(hookState(await text(m.settings)), 'on')
  assert.deepEqual([(await m.record()).state, (await m.record()).before], ['done', {}])
  assert.deepEqual(await m.backups(), [])
  assert.equal(await m.check(), 0)

  const stamp = async () => Promise.all([...FILES, 'install.json'].map(async (n) => (await stat(`${m.dir}/${n}`)).mtimeMs))
  const was = await stamp()
  assert.equal((await m.run('install')).ok, true)
  assert.deepEqual(await stamp(), was)

  for (const [name, body] of Object.entries({ ...DATA, 'settings.json': '{}', 'changes.log': 'x\n', 'gate.log': 'y\n' })) await m.put(name, body, 0o644)
  const removal = await m.plan('remove')
  plain(...removal.steps, ...removal.warnings)
  assert.equal(removal.restores, false)
  assert.ok(removal.warnings.some((w) => w.includes('실패해요')), removal.warnings.join())
  const removed = await m.run('remove')
  assert.deepEqual([removed.ok, removed.reason, removed.state.tools, removed.state.hook], [true, null, 'missing', 'off'])
  const left = await m.names()
  for (const name of [...FILES, 'install.json', '.setup.lock']) assert.ok(!left.includes(name), name)
  for (const name of ['history.log', 'limits.env', 'settings.json', 'changes.log', 'gate.log']) assert.ok(left.includes(name), name)
  assert.equal(await text(m.settings), SETTINGS) // byte-identical including the other two hooks
  assert.deepEqual(left.filter((n) => n.endsWith('.new') || n.endsWith('.tmp')), [])
})

test('hand-installed Mac: after install, update and removal the six earlier files match in text and permissions', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  const state = await m.read()
  assert.deepEqual([state.tools, state.restores], ['manual', true])
  const asked = await m.plan('install')
  plain(...asked.steps, ...asked.warnings)
  assert.ok(asked.warnings.some((w) => w.includes('보관')), asked.warnings.join())

  const installed = await m.run('install')
  assert.deepEqual([installed.ok, installed.state.tools, installed.state.hook, installed.state.restores], [true, 'current', 'on', true], installed.reason ?? '')
  await dataKept(m)
  const first = await m.backups()
  assert.equal(first.length, 1)
  for (const name of OLD) assert.equal(await text(`${m.dir}/${first[0]}/${name}`), before[name][0], name)
  const record = await m.record()
  assert.deepEqual(Object.keys(record.before).sort(), [...OLD].sort())
  assert.ok(OLD.every((name) => record.before[name].backup === first[0]))

  // an update after the user turned the hook off does not turn it on again; the first record and backup stay
  await m.run('hook-off')
  await m.newer('check.sh', 'ticket.py')
  assert.equal((await m.read({ version: '0.4.0' })).tools, 'outdated')
  const updated = await m.run('install', { version: '0.4.0' })
  assert.deepEqual([updated.ok, updated.state.tools, updated.state.hook], [true, 'current', 'off'], updated.reason ?? '')
  assert.deepEqual((await m.record()).before, record.before)
  for (const name of OLD) assert.equal(await text(`${m.dir}/${first[0]}/${name}`), before[name][0], name)

  const removal = await m.plan('remove', { version: '0.4.0' })
  assert.equal(removal.restores, true)
  assert.ok(removal.steps.some((s) => s.includes('설치 전 도구로 되돌려요')), removal.steps.join())
  assert.ok(!removal.warnings.some((w) => w.includes('실패해요')), removal.warnings.join())
  plain(...removal.steps, ...removal.warnings)
  const removed = await m.run('remove', { version: '0.4.0' })
  assert.deepEqual([removed.ok, removed.reason, removed.state.tools], [true, null, 'manual'])
  assert.deepEqual(await m.tools(), before)
  assert.equal(await exists(`${m.dir}/install.json`), false)
  assert.equal(await text(m.settings), SETTINGS)
  await dataKept(m)
  assert.ok((await m.backups()).includes(first[0]))
  assert.equal(await m.check(), 0)
})

// ── boundaries ──

/** the "callers will fail" warning of the removal confirmation; null if none */
const failing = (plan: SetupPlan) => plan.warnings.find((w) => w.includes('실패해요')) ?? null
/**
 * those whose absence makes callers fail. Without the two gate files commands just start, and ticket.py is only called inside
 * other tools, which skip it.
 */
const CALLED = FILES.filter((n) => n !== 'gate.sh' && n !== 'gate_hook.py' && n !== 'ticket.py')

test('removal warning: names the tools removed that did not exist before install (none, some, all)', async () => {
  const cases: readonly (readonly string[])[] = [[], ['check.sh'], ['check.sh', 'ticket.py'], CALLED.filter((n) => n !== 'quick.py'), CALLED, FILES]
  for (const had of cases) {
    const m = await mac()
    for (const name of had) await m.put(name, name === 'gate.sh' ? await repo(name) : `# 원래 ${name}\n`, 0o755)
    await m.run('install')
    const warning = failing(await m.plan('remove'))
    const gone = CALLED.filter((n) => !had.includes(n))
    const label = had.join(' ') || '0개'
    if (!gone.length) {
      assert.equal(warning, null, label)
      continue
    }
    assert.ok(warning, label)
    plain(warning)
    for (const name of FILES) assert.equal(warning!.includes(name), (gone as readonly string[]).includes(name), `${label}: ${name} ${warning}`)
  }
})

test('removal warning: with the original five restored, removing ticket.py still leaves the check working, so no warning', async () => {
  const m = await mac()
  for (const name of CALLED) await m.put(name, name === 'check.sh' ? await repo('testdata/check.before.sh') : `# 원래 ${name}\n`, 0o755)
  await m.run('install')
  const asked = await m.plan('remove')
  assert.ok(asked.steps.some((s) => s.includes('ticket.py')), asked.steps.join())
  assert.equal(failing(asked), null)
  await m.run('remove')
  assert.equal(await exists(`${m.dir}/ticket.py`), false)
  assert.equal(await m.check(), 0)
})

test('removal warning: tools kept because they were edited are not said to be removed', async () => {
  const m = await mac()
  await m.run('install')
  await m.put('quick.py', '# 내가 고침\n')
  const warning = failing(await m.plan('remove'))!
  assert.ok(!warning.includes('quick.py') && warning.includes('check.sh'), warning)
})

test('without gate.sh and gate_hook.py the calling command just starts', async () => {
  const m = await mac()
  await handMade(m)
  await m.run('install')
  await m.run('remove')
  assert.equal(await exists(`${m.dir}/gate.sh`), false)
  assert.equal(await exists(`${m.dir}/gate_hook.py`), false)
  const shell = (command: string) =>
    new Promise<[number, string]>((done) => {
      execFile('/bin/bash', ['-c', command], { timeout: 30_000, maxBuffer: 1 << 16, env: { HOME: m.home, PATH: '/usr/bin:/bin' } }, (error, stdout) => done([error ? Number(error.code ?? -1) : 0, String(stdout)]))
    })
  // the shape auto-queue put in front of a command
  assert.deepEqual(await shell('set -e; "$HOME/.orca/bots/_shared/mac-load/gate.sh" build 60 && exit 75; echo started'), [0, 'started\n'])
  // entries left in Claude sessions still open
  assert.deepEqual(await shell(HOOK_COMMAND), [0, ''])
})

test('if only some existed before install, those are restored and the rest removed', async () => {
  const m = await mac()
  await m.put('ticket.py', '# 원래 있던 것\n', 0o700)
  await m.put('check.sh', '#!/bin/bash\n# 원래 있던 것\n', 0o750)
  const before = await m.tools()
  await m.run('install')
  assert.equal((await m.run('remove')).ok, true)
  assert.deepEqual(await m.tools(), before)
})

test('if all eight existed before (some identical to the plugin\'s), all stay', async () => {
  const m = await mac()
  for (const name of FILES) await m.put(name, name === 'gate.sh' ? await repo(name) : `# 원래 ${name}\n`, 0o755)
  const before = await m.tools()
  await m.run('install')
  assert.equal((await m.run('remove')).ok, true)
  assert.deepEqual(await m.tools(), before)
})

test('files edited after install are kept and reported, and originals the user removed are restored', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  await m.run('install')
  await m.put('check.sh', '#!/bin/bash\n# 내가 고침(원래 있던 것)\n')
  await m.put('gate.sh', '#!/bin/bash\n# 내가 고침(설치가 만든 것)\n')
  await unlink(`${m.dir}/quick.py`)
  assert.equal((await m.read()).tools, 'partial')
  const removed = await m.run('remove')
  assert.equal(removed.ok, true, removed.reason ?? '')
  assert.ok(removed.reason?.includes('check.sh') && removed.reason.includes('gate.sh'), removed.reason ?? '')
  plain(removed.reason)
  assert.equal(await text(`${m.dir}/check.sh`), '#!/bin/bash\n# 내가 고침(원래 있던 것)\n')
  assert.equal(await text(`${m.dir}/gate.sh`), '#!/bin/bash\n# 내가 고침(설치가 만든 것)\n')
  const after = await m.tools()
  for (const name of OLD) if (name !== 'check.sh') assert.deepEqual(after[name], before[name], name)
  assert.ok(!('gate_hook.py' in after))
})

test('a name added in a newer version with a user file there is backed up and kept as the original', async () => {
  const m = await mac()
  await m.run('install')
  // make the previous version one without gate_hook.py
  const record = await m.record()
  delete record.files['gate_hook.py']
  await writeFile(`${m.dir}/install.json`, JSON.stringify(record), { flag: 'w' })
  await m.put('gate_hook.py', '# 사람이 만든 것\n', 0o600)
  assert.equal((await m.read()).tools, 'modified')
  assert.equal((await m.run('install')).ok, true)
  assert.equal((await m.record()).before['gate_hook.py'].mode, 0o600)
  await m.run('remove')
  assert.deepEqual(await m.tools(), { 'gate_hook.py': ['# 사람이 만든 것\n', 0o600] })
})

test('updating an edited tool backs up the edit, and removal returns to the pre-install one', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  await m.run('install')
  await m.put('check.sh', '#!/bin/bash\n# 중간에 고침\n')
  assert.equal((await m.read()).tools, 'modified')
  await m.run('install')
  const all = await m.backups()
  assert.equal(all.length, 2)
  const kept = await Promise.all(all.map((b) => text(`${m.dir}/${b}/check.sh`).catch(() => '')))
  assert.ok(kept.includes('#!/bin/bash\n# 중간에 고침\n'))
  await m.run('remove')
  assert.deepEqual(await m.tools(), before)
})

test('a lock older than 60 seconds counts as stalled', async () => {
  const m = await mac()
  await mkdir(m.dir, { recursive: true })
  const at = Math.floor(Date.now() / 1000) * 1000
  const lock = async (age: number) => {
    await writeFile(`${m.dir}/.setup.lock`, 'someone', { flag: 'w' })
    await utimes(`${m.dir}/.setup.lock`, at / 1000 - age, at / 1000 - age)
  }
  await lock(59)
  const busy = await m.run('install', { fixedNow: at })
  assert.deepEqual([busy.ok, busy.state.tools], [false, 'missing'])
  assert.ok(busy.reason?.includes('다른 창'), busy.reason ?? '')
  assert.equal(await text(`${m.dir}/.setup.lock`), 'someone')
  await lock(61)
  assert.equal((await m.run('install', { fixedNow: at })).ok, true)
  assert.equal(await exists(`${m.dir}/.setup.lock`), false)
})

test('another build of the plugin, in another folder, takes the install over: auto-queue stays on and the first record stays', async () => {
  // The plugin id changed once. The tools and the hook live outside the plugin, so the other build must recognise them.
  const m = await mac()
  await m.run('install', { version: '0.8.0' })
  await m.run('hook-on', { version: '0.8.0' })
  const source = `${m.home}/other-plugin/scheduler`
  await mkdir(source, { recursive: true })
  for (const name of FILES) {
    await writeFile(`${source}/${name}`, (await repo(name)) + (['check.sh', 'gate_hook.py'].includes(name) ? '# next build\n' : ''), { flag: 'w' })
  }
  const was = [await m.tools(), await text(m.settings), await m.record(), await m.backups()] as const
  for (const version of ['0.8.1', '1.0.0']) {
    const seen = await m.read({ source, version })
    assert.deepEqual([seen.tools, seen.hook], ['outdated', 'on'], version)
  }
  // looking changes nothing
  assert.deepEqual([await m.tools(), await text(m.settings), await m.record(), await m.backups()], was)
  const updated = await m.run('install', { source, version: '1.0.0' })
  assert.deepEqual([updated.ok, updated.state.tools, updated.state.hook], [true, 'current', 'on'], updated.reason ?? '')
  assert.equal(await text(m.settings), was[1])
  assert.deepEqual((await m.record()).before, was[2].before)
  // what the other build replaced is kept in a backup of its own
  const [kept] = (await m.backups()).filter((name) => !was[3].includes(name))
  assert.equal(await text(`${m.dir}/${kept}/check.sh`), await repo('check.sh'))
})

test('what a newer version installed is not changed', async () => {
  const m = await mac()
  await m.run('install', { version: '0.10.0' })
  assert.equal((await m.read({ version: '0.9.0' })).tools, 'newer')
  assert.equal((await m.read({ version: '0.11.0' })).tools, 'current')
  for (const action of ['install', 'remove']) {
    const refused = await m.run(action, { version: '0.9.0' })
    assert.deepEqual([refused.ok, refused.state.tools], [false, 'newer'], action)
    plain(refused.reason)
  }
  assert.equal((await m.record()).plugin, '0.10.0')
})

test('the settings file keeps permissions and links, and the earlier one is left beside it', async () => {
  const m = await mac({ settings: null })
  const real = `${m.home}/dotfiles/claude-settings.json`
  await mkdir(`${m.home}/dotfiles`, { recursive: true })
  await executable(real, SETTINGS, 0o600)
  await symlink(real, m.settings)
  assert.equal((await m.run('install')).ok, true)
  assert.equal((await lstat(m.settings)).isSymbolicLink(), true)
  assert.equal(hookState(await text(real)), 'on')
  assert.equal(await mode(real), 0o600)
  const backups = (await readdir(`${m.home}/dotfiles`)).filter((n) => n.includes('.bak-') && n.endsWith('-mac-load'))
  assert.equal(backups.length, 1)
  assert.equal(await text(`${m.home}/dotfiles/${backups[0]}`), SETTINGS)
  assert.equal(await mode(`${m.home}/dotfiles/${backups[0]}`), 0o600)
  await m.run('hook-off')
  assert.equal(await text(real), SETTINGS)
  assert.equal((await lstat(m.settings)).isSymbolicLink(), true)
  assert.deepEqual((await readdir(`${m.home}/dotfiles`)).filter((n) => n.endsWith('.tmp')), [])
})

test('creates the settings file if missing and removes only ours; without Claude only tools are installed', async () => {
  const bare = await mac({ settings: null })
  assert.equal((await bare.run('install')).state.hook, 'on')
  assert.equal(await mode(bare.settings), 0o600)
  await bare.run('remove')
  assert.equal(await text(bare.settings), '{}\n')
  const none = await mac({ claude: false })
  assert.equal((await none.read()).hook, 'no-claude')
  const done = await none.run('install')
  assert.deepEqual([done.ok, done.state.tools, done.state.hook], [true, 'current', 'no-claude'], done.reason ?? '')
  assert.equal(await exists(none.claude), false)
  assert.equal((await none.run('remove')).state.tools, 'missing')
})

test('per-account settings copies are only read; not yet carried over is "later"', async () => {
  const m = await mac()
  const profile = async (name: string) => {
    const home = `${m.home}/Library/Application Support/orca/claude-profiles/${name}/home`
    await mkdir(home, { recursive: true })
    return `${home}/settings.json`
  }
  await symlink(m.settings, await profile('linked'))
  await m.run('install')
  assert.equal((await m.read()).later, false)
  const copy = await profile('copy')
  await writeFile(copy, SETTINGS, { flag: 'w' })
  assert.equal((await m.read()).later, true)
  assert.equal(await text(copy), SETTINGS)
  await writeFile(copy, await text(m.settings), { flag: 'w' })
  assert.equal((await m.read()).later, false)
  await m.run('hook-off')
  assert.equal((await m.read()).later, true)
  assert.equal(hookState(await text(copy)), 'on')
})

test('says so if a similar tool is already on', async () => {
  const other = { matcher: 'Bash', hooks: [{ type: 'command', command: '/nonexistent/bin/hostslot hook' }] }
  const m = await mac({ settings: JSON.stringify({ hooks: { PreToolUse: [other] } }, null, 2) + '\n' })
  const asked = await m.plan('install')
  assert.ok(asked.warnings.some((w) => w.includes('비슷한 도구')), asked.warnings.join())
})

// ── bad input ──

test('an unknown action or a different key does nothing', async () => {
  const m = await mac()
  const unknown = await m.one<Ran>({ op: 'run', action: 'wipe', key: 'x' })
  assert.deepEqual([unknown.ok, unknown.state.tools], [false, 'missing'])
  const wrong = await m.one<Ran>({ op: 'run', action: 'install', key: 'x' })
  assert.deepEqual([wrong.ok, wrong.state.tools], [false, 'missing'])
  assert.ok(wrong.reason?.includes('그사이'), wrong.reason ?? '')
  assert.equal(await text(m.settings), SETTINGS)
  // if settings changed after looking, the key cannot be used
  const asked = await m.plan('install')
  await writeFile(m.settings, '{}\n', { flag: 'w' })
  const stale = await m.one<Ran>({ op: 'run', action: 'install', key: asked.key })
  assert.deepEqual([stale.ok, stale.state.tools], [false, 'missing'])
})

test('with a broken record or odd names, neither install nor removal happens', async () => {
  const m = await mac()
  await handMade(m)
  await m.run('install')
  const good = await m.record()
  const tools = await m.tools()
  await writeFile(`${m.home}/precious`, '남아야 함', { flag: 'w' })
  const broken = [
    '{', JSON.stringify({ ...good, files: { ...good.files, '../../../precious': HEX } }),
    JSON.stringify({ ...good, before: { ...good.before, 'check.sh': { ...good.before['check.sh'], backup: '../..' } } }),
    JSON.stringify({ ...good, files: { ...good.files, 'check.sh': 'nope' } })
  ]
  for (const body of broken) {
    await writeFile(`${m.dir}/install.json`, body, { flag: 'w' })
    assert.equal((await m.read()).tools, 'unread', body.slice(0, 60))
    for (const action of ['install', 'remove']) {
      const refused = await m.run(action)
      assert.equal(refused.ok, false, action)
      assert.ok(refused.reason, action)
      plain(refused.reason)
    }
    assert.deepEqual(await m.tools(), tools)
  }
  assert.equal(await text(`${m.home}/precious`), '남아야 함')
})

test('if the record or backups are missing or changed, nothing is removed or restored', async () => {
  const cases: [string, (m: Mac, backup: string) => Promise<unknown>][] = [
    ['no record', (m) => unlink(`${m.dir}/install.json`)],
    ['no backup folder', (m, backup) => rename(`${m.dir}/${backup}`, `${m.dir}/moved-away`)],
    ['one backup missing', (m, backup) => unlink(`${m.dir}/${backup}/ticket.py`)],
    ['backup changed', (m, backup) => writeFile(`${m.dir}/${backup}/wait_report.py`, 'changed', { flag: 'w' })]
  ]
  for (const [label, spoil] of cases) {
    const m = await mac()
    await handMade(m)
    await m.run('install')
    const tools = await m.tools()
    await spoil(m, (await m.backups())[0])
    const refused = await m.run('remove')
    assert.equal(refused.ok, false, label)
    assert.ok(refused.reason, label)
    plain(refused.reason)
    assert.deepEqual(await m.tools(), tools, label)
    assert.equal(refused.state.hook, 'off', label) // auto-queue was turned off first
  }
})

test('without developer tools (no Python) nothing is written', async () => {
  const m = await mac()
  const refused = await m.run('install', { python: '/usr/bin/false' })
  assert.deepEqual([refused.ok, refused.state.tools], [false, 'missing'])
  plain(refused.reason)
  assert.equal(await exists(m.dir), false)
  assert.equal(await text(m.settings), SETTINGS)
})

test('a tool path that is a link is not changed', async () => {
  const m = await mac()
  await mkdir(m.dir, { recursive: true })
  await executable(`${m.home}/mine.sh`, '#!/bin/bash\n')
  await symlink(`${m.home}/mine.sh`, `${m.dir}/check.sh`)
  const refused = await m.run('install')
  assert.equal(refused.ok, false)
  plain(refused.reason)
  assert.equal((await lstat(`${m.dir}/check.sh`)).isSymbolicLink(), true)
  assert.deepEqual(await m.names(), ['check.sh'])
})

test('unmodifiable Claude settings: only tools are installed and reported; removal works if ours is not there', async () => {
  const odd = '{\n  // 내 메모\n  "model": "x"\n}\n'
  const m = await mac({ settings: odd })
  const done = await m.run('install')
  assert.deepEqual([done.ok, done.state.tools, done.state.hook], [false, 'current', 'unreadable'])
  plain(done.reason)
  assert.equal(await text(m.settings), odd)
  assert.equal((await m.run('remove')).state.tools, 'missing')
  assert.equal(await text(m.settings), odd)
})

test('if settings holding ours cannot be modified, nothing is removed', async () => {
  const m = await mac()
  await m.run('install')
  const handEdited = (await text(m.settings)).replace('{', '{ // 메모')
  await writeFile(m.settings, handEdited, { flag: 'w' })
  const tools = await m.tools()
  const refused = await m.run('remove')
  assert.equal(refused.ok, false)
  assert.deepEqual(await m.tools(), tools)
  assert.equal(await text(m.settings), handEdited)
})

test('auto-queue is not turned on without the tools', async () => {
  const m = await mac()
  const refused = await m.run('hook-on')
  assert.equal(refused.ok, false)
  plain(refused.reason)
  assert.equal(await text(m.settings), SETTINGS)
})

// ── concurrency ──

test('two installs or two removals at once: only one runs', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  for (const [action, tools] of [['install', 'current'], ['remove', 'manual']]) {
    const [pair] = (await m.child([{ op: 'together', actions: [action, action] }])).out as [Ran[]]
    assert.deepEqual(pair.map((r) => r.ok).sort(), [false, true], JSON.stringify(pair))
    plain(...pair.map((r) => r.reason))
    assert.equal((await m.read()).tools, tools)
  }
  assert.deepEqual(await m.tools(), before)
  assert.equal((await m.backups()).length, 1)
})

test('two separate processes installing together stay intact', async () => {
  const m = await mac()
  const results = await Promise.all([m.child([{ op: 'run', action: 'install' }]), m.child([{ op: 'run', action: 'install' }])])
  assert.ok(results.some((r) => (r.out[0] as Ran).ok), JSON.stringify(results))
  assert.equal((await m.read()).tools, 'current')
  assert.equal(hookState(await text(m.settings)), 'on')
})

test('if someone edits settings right before the rename both survive, and after three mismatches nothing is written', async () => {
  const m = await mac()
  const done = await m.run('install', { edit: { path: m.settings, times: 1 } })
  assert.equal(done.ok, true, done.reason ?? '')
  assert.deepEqual([hookState(await text(m.settings)), JSON.parse(await text(m.settings)).edited], ['on', 1])
  const stubborn = await mac()
  const refused = await stubborn.run('install', { edit: { path: stubborn.settings, times: 3 } })
  assert.equal(refused.ok, false)
  plain(refused.reason)
  assert.deepEqual([hookState(await text(stubborn.settings)), JSON.parse(await text(stubborn.settings)).edited], ['off', 3])
  assert.deepEqual((await readdir(stubborn.claude)).filter((n) => n.endsWith('.tmp')), [])
})

// ── interruptions ──

test('wherever install is cut it can be resumed, check.sh works meanwhile and the first record contains none of ours', async () => {
  for (let k = 1; k <= COPIES; k++) {
    const m = await mac()
    await handMade(m)
    const before = await m.tools()
    const cut = await m.child([{ op: 'run', action: 'install' }], { exit: { at: 'copied:', count: k } })
    assert.equal(cut.code, 7, `${k}: ${cut.err}`)
    assert.equal((await m.read({ skew: 61_000 })).tools, 'partial', String(k))
    assert.ok([0, 1].includes(await m.check()), String(k))
    // check.sh never becomes new before what it calls (ticket.py, autoscale.py)
    const middle = await m.tools()
    if (middle['check.sh'][0] === (await text(`${m.source}/check.sh`))) {
      for (const name of ['ticket.py', 'autoscale.py']) assert.equal(middle[name][0], await text(`${m.source}/${name}`), `${k} ${name}`)
    }
    const resumed = await m.run('install', { skew: 61_000 })
    assert.deepEqual([resumed.ok, resumed.state.tools, resumed.state.hook], [true, 'current', 'on'], `${k}: ${resumed.reason}`)
    assert.deepEqual(Object.keys((await m.record()).before).sort(), [...OLD].sort(), String(k))
    await m.run('remove')
    assert.deepEqual(await m.tools(), before, String(k))
  }
})

test('resuming a cut first install does not turn what we made into originals', async () => {
  for (const k of [1, 4, 7]) {
    const m = await mac()
    await m.child([{ op: 'run', action: 'install' }], { exit: { at: 'copied:', count: k } })
    await m.newer('ticket.py') // even if the plugin changed while resuming
    const resumed = await m.run('install', { skew: 61_000, version: '0.4.0' })
    assert.equal(resumed.ok, true, resumed.reason ?? '')
    assert.deepEqual((await m.record()).before, {}, String(k))
    await m.run('remove', { version: '0.4.0' })
    assert.deepEqual(await m.tools(), {}, String(k))
  }
})

test('removing right after a cut install returns to the start', async () => {
  for (let k = 1; k <= COPIES; k++) {
    const m = await mac()
    await handMade(m)
    const before = await m.tools()
    await m.child([{ op: 'run', action: 'install' }], { exit: { at: 'copied:', count: k } })
    assert.ok([0, 1].includes(await m.check()), String(k))
    const removed = await m.run('remove', { skew: 61_000 })
    assert.deepEqual([removed.ok, removed.reason, removed.state.tools], [true, null, 'manual'], String(k))
    assert.deepEqual(await m.tools(), before, String(k))
  }
})

test('dying right before a rename leaves old or new intact there, and pressing again finishes', async () => {
  for (const action of ['install', 'remove']) {
    const m = await mac()
    await handMade(m)
    const before = await m.tools()
    if (action === 'remove') await m.run('install')
    const whole = [before['check.sh'][0], await text(`${m.source}/check.sh`)]
    const cut = await m.child([{ op: 'run', action }], { exit: { at: 'written:check.sh', count: 1 } })
    assert.equal(cut.code, 7, `${action}: ${cut.err}`)
    assert.ok(whole.includes(await text(`${m.dir}/check.sh`)), action)
    assert.ok([0, 1].includes(await m.check()), action)
    const again = await m.run(action, { skew: 61_000 })
    assert.equal(again.ok, true, `${action}: ${again.reason}`)
    if (action === 'remove') assert.deepEqual(await m.tools(), before)
    else assert.equal(again.state.tools, 'current')
  }
})

test('when two see a stale lock, the later one does not remove the earlier one\'s new lock', async () => {
  const m = await mac()
  await mkdir(m.dir, { recursive: true })
  await writeFile(`${m.dir}/.setup.lock`, 'someone', { flag: 'w' })
  await utimes(`${m.dir}/.setup.lock`, Date.now() / 1000 - 600, Date.now() / 1000 - 600)
  const [pair] = (await m.child([{ op: 'together', actions: ['install', 'install'] }], { staleRace: true })).out as [Ran[]]
  const said = JSON.stringify(pair.map((r) => r.reason))
  assert.deepEqual(pair.map((r) => r.ok).sort(), [false, true], said)
  assert.ok(pair.some((r) => r.reason?.includes('다른 창')), said) // not starting work only to hear "it changed meanwhile"
  assert.deepEqual((await m.names()).filter((n) => n.startsWith('.setup')), [])
  assert.equal((await m.read()).tools, 'current')
})

test('wherever removal is cut, pressing again finishes, and check.sh works meanwhile', async () => {
  for (let k = 1; k <= UNDOES; k++) {
    const m = await mac()
    await handMade(m)
    const before = await m.tools()
    await m.run('install')
    const cut = await m.child([{ op: 'run', action: 'remove' }], { exit: { at: 'undone:', count: k } })
    assert.equal(cut.code, 7, `${k}: ${cut.err}`)
    assert.equal((await m.read({ skew: 61_000 })).tools, 'partial', String(k))
    assert.equal(hookState(await text(m.settings)), 'off', String(k))
    assert.ok([0, 1].includes(await m.check()), String(k))
    // undoing is the reverse: the caller (check.sh) becomes old before what it calls
    const middle = await m.tools()
    for (const name of ['ticket.py', 'autoscale.py']) {
      if (middle[name]?.[0] === before[name][0]) assert.equal(middle['check.sh'][0], before['check.sh'][0], `${k} ${name}`)
    }
    const again = await m.run('remove', { skew: 61_000 })
    assert.deepEqual([again.ok, again.state.tools], [true, 'manual'], `${k}: ${again.reason}`)
    assert.deepEqual(await m.tools(), before, String(k))
  }
})

test('pressing turn on after a cut removal keeps the first record', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  await m.run('install')
  const first = (await m.record()).before
  await m.child([{ op: 'run', action: 'remove' }], { exit: { at: 'undone:', count: 5 } })
  const resumed = await m.run('install', { skew: 61_000 })
  assert.deepEqual([resumed.ok, resumed.state.tools], [true, 'current'], resumed.reason ?? '')
  assert.deepEqual((await m.record()).before, first)
  await m.run('remove')
  assert.deepEqual(await m.tools(), before)
})

// ── write failures ──

test('an unwritable folder leaves the previous state, gives the reason and leaves no temporary files', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  const names = await m.names()
  await chmod(m.dir, 0o500)
  const refused = await m.run('install')
  assert.equal(refused.ok, false)
  assert.ok(refused.reason)
  plain(refused.reason)
  await chmod(m.dir, 0o755)
  assert.deepEqual(await m.tools(), before)
  assert.deepEqual(await m.names(), names)

  const locked = await mac()
  await chmod(locked.claude, 0o500)
  const half = await locked.run('install')
  assert.deepEqual([half.ok, half.state.tools, half.state.hook], [false, 'current', 'off'])
  plain(half.reason)
  await chmod(locked.claude, 0o755)
  assert.equal(await text(locked.settings), SETTINGS)
  assert.deepEqual(await readdir(locked.claude), ['settings.json'])
})

// ── edits made while it runs ──

test('if the user edits a tool during removal it is neither removed nor overwritten', async () => {
  for (const at of ['settings:before-rename', 'plan:remove']) {
    const m = await mac()
    await handMade(m)
    await m.run('install')
    const mine = { [`${m.dir}/gate.sh`]: '#!/bin/bash\n# 방금 고침 1\n', [`${m.dir}/check.sh`]: '#!/bin/bash\n# 방금 고침 2\n' }
    const removed = await m.run('remove', { touch: { at, files: mine } })
    assert.equal(removed.ok, true, `${at}: ${removed.reason}`)
    for (const [path, body] of Object.entries(mine)) assert.equal(await text(path), body, `${at} ${path}`)
    assert.ok(removed.reason?.includes('gate.sh') && removed.reason.includes('check.sh'), `${at}: ${removed.reason}`)
  }
})

test('if the user edits a tool during install it stops without overwriting, and pressing again backs up the edit', async () => {
  const m = await mac()
  await handMade(m)
  const mine = '#!/bin/bash\n# 방금 고침\n'
  const stopped = await m.run('install', { touch: { at: 'plan:install', files: { [`${m.dir}/check.sh`]: mine } } })
  assert.equal(stopped.ok, false)
  plain(stopped.reason)
  assert.equal(await text(`${m.dir}/check.sh`), mine)
  assert.equal((await m.run('install')).ok, true)
  const kept = await Promise.all((await m.backups()).map((b) => text(`${m.dir}/${b}/check.sh`).catch(() => '')))
  assert.ok(kept.includes(mine))
})

test('cut after copying tools but before turning on auto-queue, resuming turns it on; one the user turned off stays off', async () => {
  const m = await mac()
  const cut = await m.child([{ op: 'run', action: 'install' }], { exit: { at: 'settings:before-rename', count: 1 } })
  assert.equal(cut.code, 7, cut.err)
  assert.deepEqual([(await m.read({ skew: 61_000 })).hook, (await m.record()).hook], ['off', true])
  const asked = await m.plan('install', { skew: 61_000 })
  assert.ok(asked.steps.length > 0)
  const resumed = await m.run('install', { skew: 61_000 })
  assert.deepEqual([resumed.ok, resumed.state.hook], [true, 'on'], resumed.reason ?? '')
  assert.equal((await m.record()).hook, false)
  await m.run('hook-off')
  assert.equal((await m.run('install')).state.hook, 'off')

  // turning it off by hand also clears a pending "turn on"
  const other = await mac()
  await other.child([{ op: 'run', action: 'install' }], { exit: { at: 'settings:before-rename', count: 1 } })
  await other.run('hook-off', { skew: 61_000 })
  assert.equal((await other.run('install', { skew: 61_000 })).state.hook, 'off')
})

test('stopped while removing is told apart from stopped while installing', async () => {
  const m = await mac()
  await handMade(m)
  await m.child([{ op: 'run', action: 'install' }], { exit: { at: 'copied:', count: 2 } })
  let state = await m.read()
  assert.deepEqual([state.tools, state.removing], ['partial', false])
  await m.run('install', { skew: 61_000 })
  await m.child([{ op: 'run', action: 'remove' }], { exit: { at: 'undone:', count: 2 } })
  state = await m.read()
  assert.deepEqual([state.tools, state.removing], ['partial', true])
  const asked = await m.plan('remove', { skew: 61_000 })
  assert.ok(asked.steps.some((s) => s.includes('설치 전 도구로 되돌려요')), asked.steps.join())
})

test('plan answers even if Claude settings cannot be read, and changes nothing', async () => {
  const m = await mac()
  await m.run('install')
  const tools = await m.tools()
  await chmod(m.settings, 0)
  for (const action of ['hook-off', 'hook-on', 'remove', 'install']) {
    const asked = await m.plan(action)
    assert.ok(asked.key, action)
    plain(...asked.steps, ...asked.warnings)
  }
  for (const action of ['hook-off', 'remove']) {
    const refused = await m.run(action)
    assert.equal(refused.ok, false, action)
    plain(refused.reason)
  }
  await chmod(m.settings, 0o600)
  assert.deepEqual(await m.tools(), tools)
  assert.equal(hookState(await text(m.settings)), 'on')
})

test('a version with a suffix does not tie up the install, and a non-version writes nothing', async () => {
  const m = await mac()
  const done = await m.run('install', { version: '0.3.0-dev' })
  assert.deepEqual([done.ok, done.state.tools, done.state.version], [true, 'current', '0.3.0'], done.reason ?? '')
  assert.equal((await m.run('remove', { version: '0.3.0-dev' })).state.tools, 'missing')
  const bad = await mac()
  const refused = await bad.run('install', { version: 'dev' })
  assert.deepEqual([refused.ok, refused.state.tools], [false, 'missing'])
  plain(refused.reason)
})

test('result and confirmation text match what was done', async () => {
  // if something was kept, says which backup folder holds the pre-install one
  const m = await mac()
  await handMade(m)
  await m.run('install')
  const [backup] = await m.backups()
  await m.put('check.sh', '#!/bin/bash\n# 고침\n')
  assert.ok((await m.run('remove')).reason?.includes(backup))
  // if only newly made files were kept, no backup folder is mentioned
  const fresh = await mac()
  await fresh.run('install')
  await fresh.put('gate.sh', '#!/bin/bash\n# 고침\n')
  const left = await fresh.run('remove')
  assert.ok(left.reason?.includes('gate.sh') && !left.reason.includes('보관'), left.reason ?? '')
  // without a record it does not say it removes, and says auto-queue was turned off if it was
  const bare = await mac()
  await bare.run('install')
  await unlink(`${bare.dir}/install.json`)
  const asked = await bare.plan('remove')
  assert.ok(!asked.warnings.some((w) => w.includes('실패해요')), asked.warnings.join())
  assert.ok(asked.warnings.some((w) => w.includes('지우지 않아요')), asked.warnings.join())
  const refused = await bare.run('remove')
  assert.ok(refused.reason?.startsWith('저절로 줄 서기는 껐'), refused.reason ?? '')
  // tools copied but writing the settings blocked
  const locked = await mac()
  await chmod(locked.claude, 0o500)
  const half = await locked.run('install')
  assert.ok(half.reason?.includes('도구는 설치했'), half.reason ?? '')
  await chmod(locked.claude, 0o755)
})

test('if the folder becomes unwritable during install, resuming works and it can be undone to the start', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  const stopped = await m.run('install', { block: { at: 'copied:', dir: m.dir } })
  assert.equal(stopped.ok, false)
  plain(stopped.reason)
  await chmod(m.dir, 0o755)
  assert.ok([0, 1].includes(await m.check()))
  const resumed = await m.run('install', { skew: 61_000 })
  assert.deepEqual([resumed.ok, resumed.state.tools], [true, 'current'], resumed.reason ?? '')
  await m.run('remove')
  assert.deepEqual(await m.tools(), before)
})

// ── confirmation wording ──

test('the confirmation says so whenever settings change (including settings with all hooks off)', async () => {
  const m = await mac({ settings: '{\n  "disableAllHooks": true\n}\n' })
  const asked = await m.plan('install')
  assert.ok(asked.steps.some((s) => s.includes('settings.json')), asked.steps.join())
})

test('without our entry it does not say it removes or turned off anything', async () => {
  const m = await mac()
  await m.run('install')
  await writeFile(m.settings, '{\n  "disableAllHooks": true\n}\n', { flag: 'w' })
  await unlink(`${m.dir}/install.json`)
  const asked = await m.plan('remove')
  assert.ok(!asked.steps.some((s) => s.includes('빼요')), asked.steps.join())
  const refused = await m.run('remove')
  assert.ok(!refused.reason?.includes('껐'), refused.reason ?? '')
})

test('originals the user removed during removal are restored and not reported as kept', async () => {
  const m = await mac()
  await handMade(m)
  const before = await m.tools()
  await m.run('install')
  const removed = await m.run('remove', { drop: { at: 'plan:remove', paths: [`${m.dir}/check.sh`, `${m.dir}/usage_gate.py`, `${m.dir}/gate.sh`] } })
  assert.deepEqual([removed.ok, removed.reason], [true, null])
  assert.deepEqual(await m.tools(), before)
})

test('if a backup is not intact, it says so before pressing', async () => {
  const m = await mac()
  await handMade(m)
  await m.run('install')
  const [backup] = await m.backups()
  await unlink(`${m.dir}/${backup}/ticket.py`)
  const asked = await m.plan('remove')
  assert.ok(asked.warnings.some((w) => w.includes('지우지 않아요')), asked.warnings.join())
  assert.ok(!asked.steps.some((s) => s.includes('되돌려요') || s.includes('지워요')), asked.steps.join())
  plain(...asked.steps, ...asked.warnings)
})

test('turning on after a cut removal says auto-queue stays off', async () => {
  const m = await mac()
  await handMade(m)
  await m.run('install')
  await m.child([{ op: 'run', action: 'remove' }], { exit: { at: 'undone:', count: 3 } })
  const asked = await m.plan('install', { skew: 61_000 })
  assert.ok(asked.warnings.some((w) => w.includes('꺼진 채')), asked.warnings.join())
  plain(...asked.warnings)
  assert.equal((await m.run('install', { skew: 61_000 })).state.hook, 'off')
})

// ── the confirmation says exactly what pressing will do ──

const says = (lines: string[], part: string) => lines.some((line) => line.includes(part))

test('unreadable backups do not break the confirmation, and pressing removes nothing', async () => {
  const m = await mac()
  await handMade(m)
  await m.run('install')
  const [backup] = await m.backups()
  const tools = await m.tools()
  await chmod(`${m.dir}/${backup}/check.sh`, 0)
  const asked = await m.plan('remove')
  assert.ok(asked.key, asked.warnings.join())
  assert.ok(says(asked.warnings, '지우지 않아요'), asked.warnings.join())
  assert.equal(asked.restores, false)
  const refused = await m.run('remove')
  assert.deepEqual([refused.ok, refused.state.hook], [false, 'off'])
  assert.ok(refused.reason?.includes('보관'), refused.reason ?? '')
  assert.deepEqual(await m.tools(), tools)
})

test('with nothing to turn off it does not say it turns auto-queue off', async () => {
  const m = await mac()
  await m.run('install')
  await m.run('hook-off')
  await unlink(`${m.dir}/install.json`)
  const asked = await m.plan('remove')
  assert.ok(says(asked.warnings, '지우지 않아요') && !says(asked.warnings, '꺼요') && !says(asked.steps, '빼요'), asked.warnings.join())
})

test('if auto-queue cannot be turned off it does not say it restores', async () => {
  const m = await mac()
  await handMade(m)
  await m.run('install')
  await unlink(m.settings)
  await symlink('/nonexistent/claude-settings.json', m.settings)
  const asked = await m.plan('remove')
  assert.deepEqual([asked.steps, asked.restores], [[], false], asked.steps.join())
  assert.ok(says(asked.warnings, '지우지 않아요'), asked.warnings.join())
  plain(...asked.warnings)
  assert.equal((await m.run('remove')).ok, false)
})

test('the install confirmation says it adds only when the settings text really changes', async () => {
  // if settings with all hooks off already hold our entry, there is nothing to change
  const m = await mac()
  await m.run('install')
  const on = JSON.parse(await text(m.settings))
  await writeFile(m.settings, JSON.stringify({ disableAllHooks: true, ...on }, null, 2) + '\n', { flag: 'w' })
  await unlink(`${m.dir}/install.json`)
  const asked = await m.plan('install')
  assert.ok(!says(asked.steps, 'settings.json'), asked.steps.join())
  // an unmodifiable shape says it cannot be turned on
  const odd = await mac({ settings: '{\n  // 메모\n  "model": "x"\n}\n' })
  const warned = await odd.plan('install')
  assert.ok(!says(warned.steps, 'settings.json') && says(warned.warnings, '켜지 못해요'), warned.warnings.join())
  plain(...warned.warnings)
})

test('does not say it stays off while our entry remains', async () => {
  const m = await mac()
  await handMade(m)
  await m.run('install')
  await m.child([{ op: 'run', action: 'remove' }], { exit: { at: 'undone:', count: 1 } })
  const changed = { hooks: { PreToolUse: [{ matcher: 'Bash|Write', hooks: [{ type: 'command', command: 'python3 /nonexistent/mac-load/gate_hook.py' }] }] } }
  await writeFile(m.settings, JSON.stringify(changed, null, 2) + '\n', { flag: 'w' })
  const asked = await m.plan('install', { skew: 61_000 })
  assert.ok(!says(asked.warnings, '꺼진 채'), asked.warnings.join())
})

test('the turn-on confirmation gives the reason when pressing would be refused', async () => {
  const none = await mac()
  const asked = await none.plan('hook-on')
  assert.deepEqual([asked.steps, asked.warnings.length], [[], 1], asked.steps.join())
  assert.equal((await none.run('hook-on')).reason, asked.warnings[0])
  const newer = await mac()
  await newer.run('install', { version: '9.0.0' })
  await newer.run('hook-off', { version: '9.0.0' })
  const refused = await newer.plan('hook-on')
  assert.deepEqual(refused.steps, [], refused.steps.join())
  assert.ok(says(refused.warnings, '새로운 버전'), refused.warnings.join())
  assert.equal((await newer.run('hook-on')).reason, refused.warnings[0])
  assert.equal(await text(newer.settings), SETTINGS)
})

test('settings with undecodable bytes are not touched', async () => {
  const m = await mac()
  const bytes = new Uint8Array([123, 10, 32, 32, 34, 120, 34, 58, 32, 34, 0xff, 34, 10, 125, 10])
  await writeFile(m.settings, bytes, { flag: 'w' })
  const was = await text(m.settings)
  const done = await m.run('install')
  assert.deepEqual([done.ok, done.state.tools], [false, 'current'])
  assert.ok(done.reason?.includes('읽을 수 없는 글자'), done.reason ?? '')
  assert.equal(await text(m.settings), was)
  assert.deepEqual(await readdir(m.claude), ['settings.json'])
})

test('with a broken record the turn-on confirmation gives the same reason as pressing', async () => {
  const m = await mac()
  await m.run('install')
  await m.run('hook-off')
  await writeFile(`${m.dir}/install.json`, '{', { flag: 'w' })
  const asked = await m.plan('hook-on')
  assert.deepEqual(asked.steps, [])
  assert.equal((await m.run('hook-on')).reason, asked.warnings[0])
  assert.ok(says(asked.warnings, '읽을 수 없어서') && !says(asked.warnings, '먼저'), asked.warnings.join())
  plain(...asked.warnings)
})

test('if the version cannot be read every confirmation gives the same reason as pressing', async () => {
  const m = await mac()
  await m.run('install')
  for (const action of ['install', 'hook-on', 'hook-off', 'remove']) {
    const asked = await m.plan(action, { version: '' })
    assert.deepEqual(asked.steps, [], action)
    assert.equal((await m.run(action, { version: '' })).reason, asked.warnings[0], action)
    plain(...asked.warnings)
  }
})

test('if Claude Code appears or disappears after looking, it says it changed and writes nothing', async () => {
  const m = await mac({ claude: false })
  const asked = await m.plan('install')
  assert.ok(!says(asked.steps, 'settings.json'), asked.steps.join())
  await mkdir(m.claude)
  const done = await m.one<Ran>({ op: 'run', action: 'install', key: asked.key })
  assert.deepEqual([done.ok, done.state.tools], [false, 'missing'], done.reason ?? '')
  assert.ok(done.reason?.includes('바뀌었어요'), done.reason ?? '')
  assert.deepEqual(await readdir(m.claude), [])
})

test('an update stopped before finishing the record has "tidy up" to do, and a blocked confirmation has none', async () => {
  const m = await mac()
  await m.run('install')
  await m.newer('gate.sh')
  await m.child([{ op: 'run', action: 'install' }], { exit: { at: 'copied:', count: 1 } })
  assert.equal((await m.read({ skew: 61_000 })).tools, 'partial')
  const asked = await m.plan('install', { skew: 61_000 })
  assert.equal(asked.steps.length, 1, asked.steps.join())
  plain(...asked.steps)
  assert.equal((await m.run('install', { skew: 61_000 })).state.tools, 'current')
  // all-correct tools have nothing to change
  assert.deepEqual((await m.plan('install')).steps, [])
  // stopped but pressing would be refused: a tool path is a link
  const linked = await mac()
  await linked.child([{ op: 'run', action: 'install' }], { exit: { at: 'copied:', count: 1 } })
  await unlink(`${linked.dir}/ticket.py`)
  await symlink('/nonexistent/ticket.py', `${linked.dir}/ticket.py`)
  assert.deepEqual((await linked.plan('install', { skew: 61_000 })).steps, [])
})

test('states where the update really writes have steps even without changed text', async () => {
  const updates = async (m: Mac, tools: string, says_: string) => {
    assert.equal((await m.read()).tools, tools)
    const asked = await m.plan('install')
    assert.ok(says(asked.steps, says_), `${tools}: ${asked.steps.join()} / ${asked.warnings.join()}`)
    plain(...asked.steps, ...asked.warnings)
    assert.equal((await m.run('install')).state.tools, 'current')
  }
  // only the executable permission disappeared after install
  const mode_ = await mac()
  await mode_.run('install')
  await chmod(`${mode_.dir}/check.sh`, 0o644)
  await updates(mode_, 'outdated', '실행할 수 있게')
  // hand-installed tools equal the plugin's and our entry is already there
  const hand = await mac()
  await hand.run('install')
  await unlink(`${hand.dir}/install.json`)
  await updates(hand, 'manual', '보관 폴더')
  // the same tools but no Claude Code
  const bare = await mac({ claude: false })
  for (const name of FILES) await bare.put(name, await repo(name))
  await updates(bare, 'manual', '보관 폴더')
})

test('turning on again after a removal stopped says the removal is abandoned', async () => {
  const m = await mac()
  await m.run('install')
  await m.child([{ op: 'run', action: 'remove' }], { exit: { at: 'undone:', count: 2 } })
  const asked = await m.plan('install', { skew: 61_000 })
  assert.ok(says(asked.steps, '제거를 그만두고'), asked.steps.join())
  assert.ok(!says(asked.steps, '마저 정리'), asked.steps.join())
  plain(...asked.steps)
  assert.equal((await m.run('install', { skew: 61_000 })).state.tools, 'current')
})

test('without settings yet the confirmation says it creates them and does not say it keeps a copy beside', async () => {
  const m = await mac({ settings: null })
  const asked = await m.plan('install')
  assert.ok(says(asked.steps, 'settings.json') && says(asked.steps, '새로 만들'), asked.steps.join())
  assert.ok(!says(asked.steps, '남겨요'), asked.steps.join())
  plain(...asked.steps)
  const had = await mac()
  assert.ok(says((await had.plan('install')).steps, '바꾸기 전 설정은 옆에 남겨요'))
})

test('an unreadable version does not claim a newer version turned the installed Mac on', async () => {
  const m = await mac()
  assert.equal((await m.read({ version: '' })).tools, 'missing')
  await m.run('install')
  assert.equal((await m.read({ version: '' })).tools, 'unread')
})
