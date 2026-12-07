// setup.plan and setup.run of the real worker (worker.ts). It installs and removes, so mountWorker is not used: that runs in
// the real HOME. Started with a fake orca object in a separate node process whose HOME is a temporary folder. The plugin copy
// sits in a folder with spaces and non-ASCII characters.
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { hookState } from './claudeHook'
import { LANGS, t } from './i18n/index'
import type { SetupPlan, SetupState } from './protocol'
import { FILES } from './setup'

type Request = { name: string; input?: unknown }
type Answer = { answer?: unknown; code?: string; message?: string }
const PREFIX = `${tmpdir()}/rm-worker-`
const homes: string[] = []
/** only folders mkdtemp made are cleaned up */
afterEach(async () => {
  for (const home of homes.splice(0)) if (home.startsWith(PREFIX)) await rm(home, { recursive: true })
})

const DRIVER = `
import { registerHooks } from 'node:module'
registerHooks({ resolve(spec, context, next) {
  try { return next(spec, context) } catch (error) {
    if (spec.startsWith('.') && !spec.endsWith('.ts')) return next(spec + '.ts', context)
    throw error
  }
} })
const req = JSON.parse(process.argv[2])
if (process.env.HOME !== req.home || !req.home.includes('/rm-worker-')) { process.stderr.write('HOME is not a temporary folder'); process.exit(99) }
const { default: activate } = await import(req.module)
const handlers = {}
const kept = {}
// langResolved already in storage (req.stored), and storage that cannot be read (req.storageThrows)
if ('stored' in req) kept.langResolved = req.stored
activate({
  panels: { handle: (name, handler) => (handlers[name] = handler) },
  storage: { get: async (key) => { if (req.storageThrows) throw new Error('unreadable'); return kept[key] }, set: async (key, value) => { kept[key] = value } },
  log: () => {}
})
// Language put into requests. These tests read Korean text, so it is ko unless given; req.lang false leaves the lang field out.
const lang = 'lang' in req ? req.lang : 'ko'
const withLang = (input) => (lang !== false && input && typeof input === 'object' && !('lang' in input) ? { lang, ...input } : input)
const one = async (step) => {
  try {
    const input = step.input && step.input.key === '$plan' ? { ...step.input, key: (await handlers['setup.plan'](withLang({ action: step.input.action }))).key } : step.input
    return { answer: await handlers[step.name](withLang(input)) }
  } catch (error) {
    return { code: error.code ?? error.message, message: error.message }
  }
}
const out = []
// parallel: several requests to one worker at once (requests in different languages must not mix)
for (const step of req.steps) out.push(step.parallel ? await Promise.all(step.parallel.map(one)) : await one(step))
process.stdout.write(JSON.stringify(out))
`

const repo = (path: string) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')
const SETTINGS = JSON.stringify({ model: 'sonnet' }, null, 2) + '\n'

async function plugin(manifest?: string) {
  const home = await mkdtemp(PREFIX)
  homes.push(home)
  const root = `${home}/Library/Application Support/orca/plugins/에이전트 부하 100%`
  await mkdir(`${root}/src`, { recursive: true })
  await mkdir(`${root}/scheduler`, { recursive: true })
  for (const name of await readdir(new URL('.', import.meta.url).pathname)) {
    if (name.endsWith('.ts') && !name.endsWith('.test.ts')) await writeFile(`${root}/src/${name}`, await repo(`src/${name}`), { flag: 'w' })
  }
  // The text files (i18n) are copied too: the worker takes text from them.
  for (const folder of ['i18n', ...LANGS.map((lang) => `i18n/${lang}`), 'space']) {
    await mkdir(`${root}/src/${folder}`, { recursive: true })
    for (const name of await readdir(new URL(`./${folder}/`, import.meta.url).pathname)) {
      if (name.endsWith('.ts') && !name.endsWith('.test.ts')) await writeFile(`${root}/src/${folder}/${name}`, await repo(`src/${folder}/${name}`), { flag: 'w' })
    }
  }
  for (const name of FILES) await writeFile(`${root}/scheduler/${name}`, await repo(`scheduler/${name}`), { flag: 'w' })
  await writeFile(`${root}/orca-plugin.json`, manifest ?? (await repo('orca-plugin.json')), { flag: 'w' })
  await mkdir(`${home}/.claude`, { recursive: true })
  await writeFile(`${home}/.claude/settings.json`, SETTINGS, { flag: 'w' })
  await writeFile(`${home}/driver.mjs`, DRIVER, { flag: 'w' })
  const href = `file://${encodeURI(`${root}/src/worker.ts`)}`

  async function send(steps: unknown[], extra: Record<string, unknown>): Promise<unknown[]> {
    const request = { home, module: href, steps, ...extra }
    return new Promise((done, fail) => {
      execFile(process.execPath, [`${home}/driver.mjs`, JSON.stringify(request)],
        { timeout: 60_000, maxBuffer: 1 << 22, env: { HOME: home, PATH: '/usr/bin:/bin', ORCA_CLI_COMMAND: '/usr/bin/false', AGENT_LOAD_NO_ADB: '1' } },
        (error, stdout, stderr) => (error ? fail(new Error(stderr || error.message)) : done(JSON.parse(stdout))))
    })
  }
  /** extra: worker-side conditions: lang (language to put in the request, false omits it), stored (langResolved), storageThrows */
  const ask = (steps: Request[], extra: Record<string, unknown> = {}) => send(steps, extra) as Promise<Answer[]>
  /** sends several requests to one worker at once */
  const together = async (parallel: Request[], extra: Record<string, unknown> = {}) => ((await send([{ parallel }], extra)) as Answer[][])[0]
  return { home, ask, together, settings: () => readFile(`${home}/.claude/settings.json`, 'utf8'), tools: () => readdir(`${home}/.orca/bots/_shared/mac-load`).catch(() => [] as string[]) }
}

const run = (action: string, lang?: string) => ({ name: 'setup.run', input: { action, key: '$plan', ...(lang && { lang }) } })
type Ran = { ok: boolean; reason: string | null; state: SetupState }

test('worker: an unknown action or a non-text key is refused and nothing changes', async () => {
  const p = await plugin()
  const answers = await p.ask([
    { name: 'setup.plan' }, { name: 'setup.plan', input: { action: 'wipe' } }, { name: 'setup.plan', input: { action: 3 } },
    { name: 'setup.run', input: { action: 'install' } }, { name: 'setup.run', input: { action: 'install', key: 7 } },
    { name: 'setup.run', input: { action: 'wipe', key: 'x' } }, { name: 'setup.run', input: null }
  ])
  assert.deepEqual(answers.map((a) => a.code), Array(answers.length).fill('invalid_params'))
  assert.deepEqual(await p.tools(), [])
  assert.equal(await p.settings(), SETTINGS)
})

test('worker: in a fake HOME, install → auto-queue off and on → remove', async () => {
  const p = await plugin()
  const version = JSON.parse(await repo('orca-plugin.json')).version
  const [asked, installed] = await p.ask([{ name: 'setup.plan', input: { action: 'install' } }, run('install')])
  assert.ok((asked.answer as SetupPlan).steps.length > 0 && (asked.answer as SetupPlan).key, JSON.stringify(asked))
  const done = installed.answer as Ran
  assert.deepEqual([done.ok, done.state.tools, done.state.hook, done.state.version], [true, 'current', 'on', version], done.reason ?? '')
  assert.equal((await p.tools()).filter((n) => (FILES as readonly string[]).includes(n)).length, FILES.length)
  assert.equal(await readFile(`${p.home}/.orca/bots/_shared/mac-load/check.sh`, 'utf8'), await repo('scheduler/check.sh'))

  const [off] = await p.ask([run('hook-off')])
  assert.deepEqual([(off.answer as Ran).state.hook, hookState(await p.settings())], ['off', 'off'])
  const [on] = await p.ask([run('hook-on')])
  assert.deepEqual([(on.answer as Ran).state.hook, hookState(await p.settings())], ['on', 'on'])
  const [removed] = await p.ask([run('remove')])
  assert.deepEqual([(removed.answer as Ran).ok, (removed.answer as Ran).state.tools], [true, 'missing'])
  assert.equal(await p.settings(), SETTINGS)
  await chmod(`${p.home}/.claude`, 0o755)
})

test('worker: if the plugin version cannot be read nothing is written, and the confirmation and the press give the same reason', async () => {
  const p = await plugin('{ 깨짐')
  const [asked, refused] = await p.ask([{ name: 'setup.plan', input: { action: 'install' } }, run('install')])
  const plan = asked.answer as SetupPlan
  const result = refused.answer as Ran
  assert.deepEqual([plan.steps, result.ok], [[], false])
  assert.deepEqual(plan.warnings, [result.reason])
  assert.deepEqual(await p.tools(), [])
})

// ── language of the request ──

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/
const plans = (answers: { answer?: unknown }[]) => answers.map((a) => a.answer as SetupPlan)
/** only the parts that go out as text (the key is not text) */
const words = (plan: SetupPlan) => [...plan.steps, ...plan.warnings]

test('worker: a missing or wrong lang answers without error in the stored language or English', async () => {
  const p = await plugin()
  const ask = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) => p.ask([{ name: 'setup.plan', input: { action: 'install', ...input } }], extra).then(([a]) => a)
  const [en, ko] = plans([await ask({ lang: 'en' }), await ask({ lang: 'ko' })])
  assert.ok(en.steps.length > 0 && !HANGUL.test(JSON.stringify(words(en))), JSON.stringify(en))
  assert.ok(HANGUL.test(JSON.stringify(words(ko))) && JSON.stringify(words(ko)) !== JSON.stringify(words(en)))
  const broken: unknown[] = ['', 'xx', 'KO', 'ko-KR', 5, null, true, {}, ['ko'], 'a'.repeat(20_000)]
  // English with nothing stored
  for (const value of broken) {
    const a = await ask({ lang: value })
    assert.equal(a.code, undefined, `${JSON.stringify(value).slice(0, 30)}: ${a.message}`)
    assert.deepEqual(plans([a])[0], en)
  }
  assert.deepEqual(plans([await ask({}, { lang: false })])[0], en)
  // the stored langResolved if it is text and a supported language
  for (const value of broken) assert.deepEqual(plans([await ask({ lang: value }, { stored: 'ko' })])[0], ko)
  assert.deepEqual(plans([await ask({}, { lang: false, stored: 'ko' })])[0], ko)
  // lang of the request comes before the stored value
  assert.deepEqual(plans([await ask({ lang: 'en' }, { stored: 'ko' })])[0], en)
  // a stored value that is not text, unknown, or unreadable storage still answers in English without error
  for (const stored of [5, null, {}, ['ko'], 'xx', '']) assert.deepEqual(plans([await ask({}, { lang: false, stored })])[0], en, JSON.stringify(stored))
  assert.deepEqual(plans([await ask({}, { lang: false, storageThrows: true })])[0], en)
  assert.deepEqual(plans([await ask({ lang: 5 }, { storageThrows: true })])[0], en)
  // a non-object input does not crash while reading lang; the refusal is in English
  const odd = await p.ask([{ name: 'setup.plan', input: 'ko' }, { name: 'setup.plan', input: null }, { name: 'setup.run', input: 5 }, { name: 'setup.plan' }], { lang: false })
  assert.deepEqual(odd.map((a) => [a.code, a.message]), Array(4).fill(['invalid_params', 'Unknown action']))
})

test('worker: an English request gets text without any Hangul (install, auto-queue, removal and refusals)', async () => {
  const p = await plugin()
  const seen: unknown[] = []
  const take = (answers: { answer?: unknown; message?: string }[]) => void answers.forEach((a) => seen.push(a.answer, a.message))
  take(await p.ask([
    { name: 'setup.plan', input: { action: 'hook-on' } }, { name: 'setup.plan', input: { action: 'remove' } }, { name: 'setup.plan', input: { action: 'install' } },
    { name: 'setup.run', input: { action: 'install', key: 'wrong' } }, { name: 'setup.run', input: { action: 'wipe', key: 'x' } }, { name: 'setup.run', input: { action: 'install', key: 7 } },
    { name: 'setup.plan', input: { action: 'wipe' } }
  ], { lang: 'en' }))
  take(await p.ask([
    run('install'), { name: 'setup.plan', input: { action: 'hook-off' } }, run('hook-off'), { name: 'setup.plan', input: { action: 'hook-on' } },
    { name: 'setup.plan', input: { action: 'remove' } }, run('remove'), { name: 'setup.plan', input: { action: 'remove' } }
  ], { lang: 'en' }))
  // when the settings cannot be read (why the hook cannot be turned on)
  await writeFile(`${p.home}/.claude/settings.json`, '{ // 주석\n}\n', { flag: 'w' })
  take(await p.ask([{ name: 'setup.plan', input: { action: 'install' } }, { name: 'setup.plan', input: { action: 'hook-on' } }, { name: 'setup.run', input: { action: 'install', key: '$plan' } }], { lang: 'en' }))
  const text = JSON.stringify(seen)
  assert.ok(seen.length > 20 && /Slot|slot|tool/.test(text), text)
  assert.ok(!HANGUL.test(text), text.match(new RegExp(`.{0,40}${HANGUL.source}.{0,40}`))?.[0])
})

test('worker: reads answer in the request\'s language — two concurrent snapshots do not mix unread-value text, and wait totals and controls take lang', async () => {
  const p = await plugin()
  type Errors = { errors: { source: string; message: string }[] }
  // The fake orca command (/usr/bin/false) exits 1, so "Orca jobs" cannot be read. Name and reason must be in the request's language.
  const ask = (lang: string) => ({ name: 'snapshot.get', input: { fresh: true, lang } })
  const [alone] = await p.ask([ask('en')])
  const [enAlone, koAlone] = [alone.answer as Errors, (await p.ask([ask('ko')]))[0].answer as Errors]
  const orca = (s: Errors, lang: 'en' | 'ko') => s.errors.find((e) => e.source === t(lang, 'common.source.orcaJobs'))
  assert.deepEqual(orca(enAlone, 'en'), { source: 'Orca jobs', message: 'Exit code 1' })
  assert.deepEqual(orca(koAlone, 'ko'), { source: 'Orca 작업', message: '끝 코드 1' })
  assert.ok(!HANGUL.test(JSON.stringify(enAlone.errors)), JSON.stringify(enAlone.errors))
  const both = await p.together([ask('en'), ask('ko'), ask('en'), ask('ko')])
  const [a, b, c, d] = both.map((x) => x.answer as Errors)
  assert.deepEqual([orca(a, 'en'), orca(b, 'ko'), orca(c, 'en'), orca(d, 'ko')], [orca(enAlone, 'en'), orca(koAlone, 'ko'), orca(enAlone, 'en'), orca(koAlone, 'ko')])
  assert.ok(!HANGUL.test(JSON.stringify([a.errors, c.errors])), JSON.stringify([a.errors, c.errors]))
  assert.ok(HANGUL.test(JSON.stringify(b.errors)) && HANGUL.test(JSON.stringify(d.errors)))
  // with only the stored langResolved (no lang in the request) it reads in that language
  const [stored] = await p.ask([{ name: 'snapshot.get', input: { fresh: true } }], { lang: false, stored: 'ko' })
  assert.deepEqual(orca(stored.answer as Errors, 'ko'), { source: 'Orca 작업', message: '끝 코드 1' })
  // wait totals and control requests accept lang without error (the control targets no row, so nothing is touched)
  const key = { unit: '/nonexistent/x', kind: 'other', name: 'x' }
  const rest = await p.ask([
    { name: 'waits.get', input: { days: 1, lang: 'en' } }, { name: 'waits.get', input: { days: 2, lang: 'en' } }, { name: 'waits.get', input: { days: 2, lang: 'ko' } },
    { name: 'control.look', input: { key, lang: 'en' } }, { name: 'control.look', input: { key, lang: 'ko' } }
  ])
  assert.deepEqual(rest[0].answer, [])
  assert.deepEqual([rest[1].message, rest[2].message], [t('en', 'err.worker.badDays'), t('ko', 'err.worker.badDays')])
  // the Mac cannot be read (fake orca command) so no row is found, but the bot name in the answer is in the request's language
  assert.deepEqual([rest[3], rest[4]].map((x) => (x.answer as { bot: { name: string }; block: string }).bot.name), ['Other', '기타'])
})

test('worker: two concurrent requests in different languages do not mix text', async () => {
  const p = await plugin()
  const same = async (one: { name: string; input?: unknown }) => {
    // Answers of the same request made separately per language; concurrent answers must equal these.
    const [en, ko] = [await p.ask([{ ...one, input: { ...(one.input as object), lang: 'en' } }]), await p.ask([{ ...one, input: { ...(one.input as object), lang: 'ko' } }])]
    const both = await p.together([{ ...one, input: { ...(one.input as object), lang: 'en' } }, { ...one, input: { ...(one.input as object), lang: 'ko' } }])
    assert.deepEqual(both, [en[0], ko[0]], JSON.stringify(one))
    return [en[0], ko[0]]
  }
  for (const action of ['install', 'hook-on', 'hook-off', 'remove']) {
    const [en, ko] = await same({ name: 'setup.plan', input: { action } })
    // with no hook to turn off the confirmation has no text; the rest differ per language
    if (action !== 'hook-off') assert.notDeepEqual(en, ko)
    assert.ok(!HANGUL.test(JSON.stringify(en)), JSON.stringify(en))
  }
  // Refusal text. Pressing the same action at once gives "changed meanwhile" to one and "another window is doing it" to the
  // other. Either way each must be in its own language.
  const wrong = { name: 'setup.run', input: { action: 'remove', key: 'wrong' } }
  const [enRun, koRun] = await p.together([{ ...wrong, input: { ...wrong.input, lang: 'en' } }, { ...wrong, input: { ...wrong.input, lang: 'ko' } }])
  assert.ok([t('en', 'setup.refuse.changed'), t('en', 'setup.refuse.busy')].includes((enRun.answer as Ran).reason!), String((enRun.answer as Ran).reason))
  assert.ok([t('ko', 'setup.refuse.changed'), t('ko', 'setup.refuse.busy')].includes((koRun.answer as Ran).reason!), String((koRun.answer as Ran).reason))
  const [alone] = await p.ask([{ ...wrong, input: { ...wrong.input, lang: 'ko' } }])
  assert.equal((alone.answer as Ran).reason, t('ko', 'setup.refuse.changed'))
  const [badEn, badKo] = await same({ name: 'setup.plan', input: { action: 'wipe' } })
  assert.deepEqual([badEn.message, badKo.message], ['Unknown action', '모르는 일'])
  // nothing was changed
  assert.deepEqual(await p.tools(), [])
  assert.equal(await p.settings(), SETTINGS)
})
