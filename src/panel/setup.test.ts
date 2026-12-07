// The slot sharing box: text and buttons per state, the expanded confirmation, presses and the worker's answers.
import { assert, test } from 'orca/testing'
import { AT, busy, waits } from '../fixtures/screens'
import type { SetupAction, SetupPlan, SetupResult, SetupState, Snapshot } from '../protocol'
import { noControls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { noLang } from './lang'
import { noOrder } from './plan'
import { REQUEST } from '../config'
import { createSetupPanel, noSetup, setupCalls, type SetupCalls } from './setup'
import { useLang } from './tr'
import { view, type State } from './view'

const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'wait', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false, ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<')
const READY: SetupState = { tools: 'current', hook: 'on', later: false, version: '0.4.0', restores: false, removing: false }
const snap = (setup: Partial<SetupState> = {}, more: Partial<Snapshot> = {}): Snapshot => ({ ...busy, setup: { ...READY, ...setup }, ...more })
const screen = (more: Partial<State>) => view(state(more)).text
/** HTML of the slot sharing box */
const block = (more: Partial<State>) => {
  const found = screen(more).match(/<div class="sec setup[\s\S]*?<!--\/setup-->/)
  assert.ok(found, 'no slot sharing box')
  return found[0]
}
const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].filter((m) => !m[1].includes('class="info"')).map((m) => plain(m[2]).replaceAll('|', '') + (m[1].includes('aria-disabled="true"') ? '(막힘)' : ''))
const BANNED = /스크립트|훅|파일|옛 판|새 판|형식/
const clean = (text: string) => assert.ok(!BANNED.test(plain(text)), plain(text))

const OFF = '저절로 줄 서기 끄기'
const TABLE: readonly [Partial<SetupState>, string, string[]][] = [
  [{ tools: 'missing', hook: 'off' }, "켜면 Claude를 'auto'나 '허락 건너뛰기' 방식으로 돌릴 때, 에뮬레이터·빌드·화면 시험이 자리 수와 순서를 지켜 시작해요.", ['켜기']],
  [{ tools: 'manual', hook: 'off' }, '자리 나누기 도구를 업데이트할 수 있어요.', ['업데이트']],
  [{ tools: 'outdated', hook: 'off' }, '자리 나누기 도구를 업데이트할 수 있어요.', ['업데이트']],
  [{ tools: 'outdated', hook: 'on' }, '자리 나누기 도구를 업데이트할 수 있어요.', ['업데이트', OFF]],
  [{ tools: 'modified', hook: 'off' }, '직접 고친 도구예요. 업데이트하면 고친 것은 보관 폴더에 남겨요.', ['업데이트']],
  [{ tools: 'modified', hook: 'changed' }, '직접 고친 도구예요.', ['업데이트', OFF]],
  [{ tools: 'partial', hook: 'off' }, '켜다가 멈췄어요. 다시 누르면 이어서 해요.', ['다시 켜기']],
  [{ tools: 'partial', hook: 'off', removing: true }, '제거하다가 멈췄어요. 다시 누르면 이어서 해요.', ['마저 제거', '다시 켜기']],
  [{ tools: 'newer', hook: 'on' }, '더 새로운 버전이 켜져 있어요. 이 플러그인을 업데이트해 주세요.', []],
  [{ tools: 'unread', hook: 'unreadable' }, '도구를 읽지 못했어요. 새로고침을 눌러 주세요.', []],
  [{ hook: 'on' }, "Claude를 'auto'나 '허락 건너뛰기' 방식으로 돌릴 때만, 무거운 명령을 시작하기 전에 저절로 줄을 서요.", [OFF, '제거']],
  [{ hook: 'off' }, '지금은 직접 점검을 부르는 작업만 순서를 지켜요.', ['저절로 줄 서기 켜기', '제거']],
  [{ hook: 'changed' }, '지금은 직접 점검을 부르는 작업만 순서를 지켜요.', ['저절로 줄 서기 켜기', '제거']],
  [{ hook: 'disabled' }, 'Claude 설정에서 이런 기능이 모두 꺼져 있어요.', ['제거']],
  [{ hook: 'unreadable' }, 'Claude 설정을 읽을 수 없어서 바꾸지 않았어요.', ['제거']],
  [{ hook: 'no-claude' }, '이 맥에 Claude Code가 없어서 저절로 줄 서기는 쓸 수 없어요.', ['제거']]
]

test('text and buttons per state', () => {
  for (const [setup, words, labels] of TABLE) {
    const html = block({ snapshot: snap(setup) })
    assert.ok(plain(html).includes('|자리 나누기|'), plain(html))
    assert.ok(plain(html).includes(words), `${JSON.stringify(setup)}: ${plain(html)}`)
    assert.deepEqual(buttons(html), labels, JSON.stringify(setup))
    clean(html)
  }
  const later = '이미 열려 있는 Claude 세션은 새로 열 때부터 적용돼요.'
  assert.ok(plain(block({ snapshot: snap({ later: true }) })).includes(later))
  assert.ok(!plain(block({ snapshot: snap() })).includes(later))
})

test('at the top of the Queue tab only when the tool is missing, and the locked note points there', () => {
  const at = (html: string, part: string) => html.indexOf(part)
  const missing = screen({ snapshot: snap({ tools: 'missing', hook: 'off' }, { schedule: { ...busy.schedule, locked: 'missing' } }) })
  assert.ok(at(missing, 'sec setup') < at(missing, 'data-k="order"'))
  assert.ok(plain(missing).includes("먼저 위 '자리 나누기'를 켜면 고를 수 있어요."), plain(missing))
  const manual = screen({ snapshot: snap({ tools: 'manual', hook: 'off' }, { schedule: { ...busy.schedule, locked: 'old-scripts' } }) })
  assert.ok(at(manual, 'sec setup') > at(manual, '오래 기다린 봇'))
  assert.ok(plain(manual).includes('자리 나누기 도구를 업데이트하면 고를 수 있어요.'))
  const broken = screen({ snapshot: snap({ tools: 'partial', hook: 'off' }, { schedule: { ...busy.schedule, locked: 'missing' } }) })
  assert.ok(plain(broken).includes("먼저 아래 '자리 나누기'를 켜면 고를 수 있어요."))
  clean(missing)
  // not placed on other tabs
  assert.ok(!screen({ tab: 'now' }).includes('sec setup') && !screen({ tab: 'work' }).includes('sec setup'))
})

const PLAN: SetupPlan = {
  action: 'remove', key: 'k1', restores: true,
  steps: ['Claude 설정(~/.claude/settings.json)에서 저절로 줄 서기 항목을 빼요.', '설치 전 도구로 되돌려요: check.sh, ticket.py', '설치할 때 새로 생긴 것을 지워요: gate.sh'],
  warnings: ['직접 고친 것은 그대로 남겨요: quick.py']
}
const asking = (plan: SetupPlan | null, more: Partial<State> = {}, action: SetupAction = plan?.action ?? 'remove') => block({ setupAsk: { action, plan }, ...more })

test('expanded confirmation: steps and cautions, "Go ahead" and "Cancel"', () => {
  const html = asking(PLAN)
  const out = plain(html)
  for (const line of [...PLAN.steps, ...PLAN.warnings]) assert.ok(out.includes(line), line)
  assert.ok(out.includes('설치 전 도구로 되돌려요'))
  assert.deepEqual(buttons(html), [OFF, '제거', '그만두기', '이대로 하기'])
  const loading = asking(null)
  assert.ok(plain(loading).includes('확인하는 중…'))
  assert.deepEqual(buttons(loading), [OFF, '제거', '그만두기'])
})

test('no "Go ahead" when unreadable or nothing to do, even when stalled (the worker gives the steps)', () => {
  const go = (html: string) => buttons(html).includes('이대로 하기')
  assert.equal(go(asking({ ...PLAN, key: '' })), false)
  const nothing: SetupPlan = { ...PLAN, steps: [], warnings: ['설치 기록이 없거나 읽을 수 없어서 도구는 지우지 않아요.'] }
  assert.equal(go(asking(nothing)), false)
  const empty = asking({ ...PLAN, steps: [], warnings: [] })
  assert.ok(plain(empty).includes('바뀌는 것이 없어요.'))
  const partial = { snapshot: snap({ tools: 'partial', hook: 'off' }) }
  assert.equal(go(asking({ ...nothing, action: 'install' }, partial)), false)
  assert.equal(go(asking(nothing, partial)), false)
  assert.equal(go(asking({ ...PLAN, action: 'install', steps: ['멈췄던 것을 마저 정리해요.'], warnings: [] }, partial)), true)
})

test('all buttons are blocked while running; the result text stays and never becomes HTML', () => {
  const doing = asking(PLAN, { setupDoing: 'remove' })
  assert.ok(plain(doing).includes('하는 중…'))
  assert.ok(buttons(doing).every((b) => b.endsWith('(막힘)')), buttons(doing).join())
  const note = block({ setupNote: { text: '직접 고친 것은 그대로 남겼어요: <img src=x onerror=1>', ok: true } })
  assert.ok(note.includes('&lt;img') && !note.includes('<img'), note)
  const failed = block({ setupNote: { text: '그사이 바뀌었어요. 다시 확인해 주세요.', ok: false } })
  assert.ok(failed.includes('role="alert"'))
  const hostile = asking({ ...PLAN, steps: ['<script>x</script>'], warnings: ['"><b>'] })
  assert.ok(!hostile.includes('<script') && !hostile.includes('"><b>'))
})

// ── presses ──

function made(answers: { plan?: (action: SetupAction) => Promise<SetupPlan>; run?: (action: SetupAction, key: string) => Promise<SetupResult> } = {}) {
  useLang('ko') // result text made by a press is written in the language of that moment
  const calls: string[] = []
  const live = state() as { -readonly [K in keyof State]: State[K] }
  let refreshes = 0
  let now = AT
  const host: SetupCalls = {
    plan: (action) => {
      calls.push(`plan ${action}`)
      return answers.plan ? answers.plan(action) : Promise.resolve({ ...PLAN, action, key: `key-${action}` })
    },
    run: (action, key) => {
      calls.push(`run ${action} ${key}`)
      return answers.run ? answers.run(action, key) : Promise.resolve({ ok: true, reason: null, state: { ...READY, hook: 'off' } })
    }
  }
  const closed: SetupAction[] = []
  const panel = createSetupPanel({ state: live, calls: host, render: () => {}, refresh: () => void refreshes++, now: () => now, closed: (action) => void closed.push(action) })
  return { panel, live, calls, closed, refreshes: () => refreshes, tick: (ms: number) => (now += ms) }
}
const settle = () => new Promise((done) => setTimeout(done, 0))

test('a press checks first, and "Go ahead" is still needed', async () => {
  const m = made()
  m.panel.press('hook-off')
  assert.deepEqual([m.live.setupAsk?.action, m.live.setupAsk?.plan, m.calls], ['hook-off', null, ['plan hook-off']])
  m.panel.confirm() // nothing happens while still checking
  await settle()
  assert.equal(m.live.setupAsk?.plan?.key, 'key-hook-off')
  assert.deepEqual(m.calls, ['plan hook-off'])
  m.panel.confirm()
  m.panel.confirm()
  m.panel.press('remove') // not accepted while running
  m.panel.cancel()
  assert.equal(m.live.setupDoing, 'hook-off')
  await settle()
  assert.deepEqual(m.calls, ['plan hook-off', 'run hook-off key-hook-off'])
  assert.deepEqual([m.live.setupDoing, m.live.setupAsk, m.live.setupNote, m.live.snapshot?.setup.hook, m.refreshes()], [null, null, null, 'off', 1])
})

test('"Cancel", or pressing the same button again, closes the box', async () => {
  const m = made()
  m.panel.press('remove')
  await settle()
  m.panel.cancel()
  assert.equal(m.live.setupAsk, null)
  m.panel.press('remove')
  m.panel.press('remove')
  assert.equal(m.live.setupAsk, null)
  assert.deepEqual(m.calls, ['plan remove', 'plan remove'])
  m.panel.confirm()
  assert.equal(m.live.setupDoing, null)
})

test('pressing another button drops the late answer of the earlier one', async () => {
  const wait: Record<string, (plan: SetupPlan) => void> = {}
  const m = made({ plan: (action) => new Promise((done) => (wait[action] = done)) })
  m.panel.press('hook-off')
  m.panel.press('remove')
  wait.remove({ ...PLAN, key: 'second' })
  await settle()
  wait['hook-off']({ ...PLAN, action: 'hook-off', key: 'first' })
  await settle()
  assert.deepEqual([m.live.setupAsk?.action, m.live.setupAsk?.plan?.key], ['remove', 'second'])
})

test('without an answer it says it does not know, and reports what was left even on success', async () => {
  const late = made({ run: () => Promise.reject(Object.assign(new Error('x'), { code: 'timeout' })) })
  late.panel.press('install')
  await settle()
  late.panel.confirm()
  await settle()
  assert.deepEqual([late.live.setupNote, late.live.setupDoing, late.refreshes()], [{ text: '끝났는지 아직 몰라요. 새로고침을 눌러 확인해 주세요.', ok: false }, null, 1])
  const gone = made({ run: () => Promise.reject(Object.assign(new Error('x'), { code: 'unavailable' })) })
  gone.panel.press('install')
  await settle()
  gone.panel.confirm()
  await settle()
  assert.equal(gone.live.setupNote?.ok, false)
  clean(gone.live.setupNote!.text)
  const kept = made({ run: async () => ({ ok: true, reason: '직접 고친 것은 그대로 남겼어요: check.sh.', state: READY }) })
  kept.panel.press('remove')
  await settle()
  kept.panel.confirm()
  await settle()
  assert.deepEqual(kept.live.setupNote, { text: '직접 고친 것은 그대로 남겼어요: check.sh.', ok: true })
  kept.panel.press('install') // the next press clears the earlier result
  assert.equal(kept.live.setupNote, null)
  const unread = made({ plan: () => Promise.reject(new Error('x')) })
  unread.panel.press('remove')
  await settle()
  assert.deepEqual([unread.live.setupAsk, unread.live.setupNote?.ok], [null, false])
})

test('a snapshot read before the press does not override the new state, and the open box survives new snapshots', async () => {
  const m = made()
  m.panel.press('hook-off')
  await settle()
  const fresh = m.panel.accept(snap({}, { at: AT + 1 }))
  assert.equal(fresh.setup.hook, 'on')
  assert.equal(m.live.setupAsk?.action, 'hook-off')
  m.tick(5000)
  m.panel.confirm()
  await settle()
  assert.equal(m.panel.accept(snap({}, { at: AT + 4000 })).setup.hook, 'off') // read before the press
  assert.equal(m.panel.accept(snap({}, { at: AT + 6000 })).setup.hook, 'on') // what was read afterwards is trusted
  assert.equal(m.panel.accept(snap({}, { at: AT + 4000 })).setup.hook, 'on') // after receiving a new one the earlier answer is forgotten
})

test('a snapshot requested before the answer does not override it even if stamped later', async () => {
  const m = made()
  m.panel.press('hook-off')
  await settle()
  m.tick(5000)
  m.panel.confirm()
  await settle()
  // the worker stamps when reading finished: stamped after the answer, yet requested before
  assert.equal(m.panel.accept(snap({}, { at: AT + 6000 }), AT + 4000).setup.hook, 'off')
  assert.equal(m.panel.accept(snap({}, { at: AT + 7000 }), AT + 6500).setup.hook, 'on')
})

test('after finishing it reports the box closed so focus can be restored', async () => {
  const m = made()
  m.panel.press('remove')
  await settle()
  m.panel.cancel()
  assert.deepEqual(m.closed, [])
  m.panel.press('install')
  await settle()
  m.panel.confirm()
  assert.deepEqual(m.closed, [])
  await settle()
  assert.deepEqual(m.closed, ['install'])
})

test('unknown actions are not accepted', () => {
  const m = made()
  for (const value of ['wipe', '', 'install ']) m.panel.press(value)
  assert.deepEqual([m.calls, m.live.setupAsk], [[], null])
})

test('every request to the worker carries the current language (lang)', async () => {
  const sent: unknown[][] = []
  const plugin = { request: async (...args: unknown[]) => void sent.push(args) } as unknown as typeof orca.plugin
  let lang = 'ko'
  const c = setupCalls(plugin, () => lang)
  await c.plan('install')
  lang = 'en'
  await c.run('remove', 'k1')
  assert.deepEqual(sent, [
    ['setup.plan', { action: 'install', lang: 'ko' }],
    ['setup.run', { action: 'remove', key: 'k1', lang: 'en' }, { timeoutMs: REQUEST.setup }]
  ])
})
