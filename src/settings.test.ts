// The way to choose "current" again when settings are broken, and not rewriting the same value when they are fine.
// All reading and writing happens in a separate node process whose HOME is a mkdtemp folder. The real ~/.orca is untouched.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { PATHS } from './config'
import { presetChange } from './panel/plan'
import { BOT_FOLDERS } from './fixtures/screens'
import type { Preset, Schedule, Settings } from './protocol'
import { SCRIPTS } from './schedule'

const PREFIX = `${tmpdir()}/rm-settings-`
const homes: string[] = []
/** only folders mkdtemp made are cleaned up */
afterEach(async () => {
  for (const home of homes.splice(0)) if (home.startsWith(PREFIX)) await rm(home, { recursive: true })
})

// runs in the child process; fails at once if HOME is not a temporary folder
const DRIVER = `
import { registerHooks } from 'node:module'
registerHooks({ resolve(spec, context, next) {
  try { return next(spec, context) } catch (error) {
    if (spec.startsWith('.') && !spec.endsWith('.ts')) return next(spec + '.ts', context)
    throw error
  }
} })
const req = JSON.parse(process.argv[2])
if (process.env.HOME !== req.home || !req.home.includes('/rm-settings-')) { process.stderr.write('HOME is not a temporary folder'); process.exit(99) }
const { createStore } = await import(req.module)
// The project table is asked for only when the file is written, so that count is the number of writes.
let writes = 0
const store = createStore(process.env.HOME, () => Date.now(), async () => { writes++; return {} })
const out = []
for (const step of req.steps) {
  if (step.op === 'read') out.push((await store.read()).schedule)
  else if (step.op === 'set') out.push(await store.set(step.patch, step.was))
  else if (step.op === 'writes') out.push(writes)
  else if (step.op === 'together') out.push(await Promise.all(step.sets.map((s) => store.set(s.patch, s.was))))
}
process.stdout.write(JSON.stringify(out))
`

type Answer = { saved: boolean; reason: string | null; schedule: Schedule }
const GOOD = { version: 1, emulator: 2, build: 3, quick: 1, auto: true, preset: 'current', priority: [], focus: null }
/** a time long ago; a rewrite would change it */
const OLD = 1_700_000_000

async function mac(settings: string | null) {
  const home = await mkdtemp(PREFIX)
  homes.push(home)
  const dir = `${home}/${PATHS.macLoad}`
  const path = `${dir}/settings.json`
  await mkdir(dir, { recursive: true })
  for (const name of SCRIPTS) await writeFile(`${dir}/${name}`, '# settings-version: 1\n', { flag: 'w' })
  if (settings !== null) {
    await writeFile(path, settings, { flag: 'w' })
    await utimes(path, OLD, OLD)
  }
  await writeFile(`${home}/driver.mjs`, DRIVER, { flag: 'w' })
  const child = <T>(...steps: unknown[]) =>
    new Promise<T[]>((done, fail) => {
      const request = { home, module: new URL('./store.ts', import.meta.url).href, steps }
      execFile(process.execPath, [`${home}/driver.mjs`, JSON.stringify(request)], { timeout: 60_000, maxBuffer: 1 << 22, env: { HOME: home, PATH: '/usr/bin:/bin' } },
        (error, stdout, stderr) => (error ? fail(new Error(stderr || error.message)) : done(JSON.parse(stdout))))
    })
  const read = async () => (await child<Schedule>({ op: 'read' }))[0]
  /** as the panel does: decide the change from the settings just read and send only if there is one */
  const pick = async (preset: Preset): Promise<Answer | null> => {
    const schedule = await read()
    const change = presetChange(schedule.settings, preset, !!schedule.problem, BOT_FOLDERS)
    return change ? (await child<Answer>({ op: 'set', ...change }))[0] : null
  }
  const text = () => readFile(path, 'utf8').catch(() => null)
  const touched = async () => stat(path).then((s) => Math.round(s.mtimeMs / 1000) !== OLD, () => false)
  return { path, child, read, pick, text, touched }
}

const BROKEN: readonly [string, string][] = [
  ['broken text', '{"version":1,'],
  ['empty text', ''],
  ['a list', '[]'],
  ['no version field', JSON.stringify({ ...GOOD, version: undefined })],
  ['unknown order value', JSON.stringify({ ...GOOD, preset: 'zzz' })],
  ['slot count as text', JSON.stringify({ ...GOOD, emulator: '2' })],
  ['fractional slot count', JSON.stringify(GOOD).replace('"build":3', '"build":3.0')],
  ['wrong project table', JSON.stringify({ ...GOOD, projects: [1] })]
]

test("with broken settings, choosing the shown \"current\" order again still saves and repairs them", async () => {
  for (const [name, body] of BROKEN) {
    const m = await mac(body)
    const before = await m.read()
    assert.deepEqual([!!before.problem, before.settings.preset], [true, 'current'], name)
    const answer = await m.pick('current')
    assert.deepEqual([answer?.saved, answer?.reason, answer?.schedule.problem, answer?.schedule.settings.preset], [true, null, null, 'current'], name)
    assert.equal(JSON.parse((await m.text())!).preset, 'current', name)
    // once repaired, choosing again sends nothing
    assert.equal(await m.pick('current'), null, name)
  }
})

test('with fine or missing settings, choosing the same order again writes nothing', async () => {
  const good = await mac(JSON.stringify(GOOD))
  assert.equal(await good.pick('current'), null)
  assert.equal(await good.touched(), false)
  const none = await mac(null)
  assert.equal(await none.pick('current'), null)
  assert.equal(await none.text(), null)
})

test('a screen that saw them broken and sends the same value late does not rewrite fine settings', async () => {
  const body = JSON.stringify({ ...GOOD, note: '그대로' })
  const m = await mac(body)
  const [answer] = await m.child<Answer>({ op: 'set', patch: { preset: 'current' }, was: { preset: 'current' } })
  assert.deepEqual([answer.saved, answer.reason, answer.schedule.settings.preset], [true, null, 'current'])
  assert.deepEqual([await m.text(), await m.touched()], [body, false])
  const none = await mac(null)
  await none.child({ op: 'set', patch: { emulator: 2 }, was: { emulator: 2 } as Partial<Settings> })
  assert.equal(await none.text(), null)
})

test('the same save arriving twice at once on broken settings writes only once', async () => {
  const m = await mac('{깨짐')
  const set = { patch: { preset: 'current' }, was: { preset: 'current' } }
  const [both, writes] = (await m.child<unknown>({ op: 'together', sets: [set, set] }, { op: 'writes' })) as [Answer[], number]
  assert.deepEqual(both.map((a) => [a.saved, a.schedule.problem]), [[true, null], [true, null]])
  assert.equal(writes, 1)
})

test('skipping an equal value does not accept an unknown order or a save with a different previous value', async () => {
  const m = await mac(JSON.stringify({ ...GOOD, preset: 'short' }))
  const answers = await m.child<Answer>(
    { op: 'set', patch: { preset: 'zzz' }, was: { preset: 'short' } },
    { op: 'set', patch: { preset: 'short' }, was: { preset: 'current' } }
  )
  assert.deepEqual(answers.map((a) => a.saved), [false, false])
  assert.equal(await m.touched(), false)
})
