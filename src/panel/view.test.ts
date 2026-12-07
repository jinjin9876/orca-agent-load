import { assert, test } from 'orca/testing'
import * as config from '../config'
import { t } from '../i18n'
import { AT, busy, focus, heavyEtc, idle, lowered, oldScripts, ordered, partial, priority, schedule, waiter, waits } from '../fixtures/screens'
import { LOCKED_KEY } from '../schedule'
import { noControls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { noLang } from './lang'
import { noOrder } from './plan'
import { ago, clock, duration, groupTask, INTERVALS, view, type State } from './view'
import { isFold, sameText } from './parts'
import { noSetup } from './setup'
import { useLang } from './tr'

/** Text of the locked reason (Korean). The worker's store.write builds it from the same key. */
const LOCKED_TEXT = Object.values(LOCKED_KEY).map((key) => t('ko', key))

const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT + 3000, tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy, snapshot: busy, failed: null,
  failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false, ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
/** screen text only, elements separated by | */
const text = (more?: Partial<State>) =>
  view(state(more)).text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<')

function has(out: string, ...want: string[]): void {
  for (const w of want) assert.ok(out.includes(w), `'${w}' is missing: ${out.slice(0, 3000)}`)
}

test('Now tab: header, tiles, bot order and values', () => {
  const out = text()
  has(out, '바쁨|· CPU 78%', '대기|2', '|12.4|', '|41%|', '|17.8|', '/ 16코어', '/ 32GB', '12.4코어 / 16코어 사용 중', '3.6코어 남음')
  const order = ['Beta', 'Alpha', 'Gamma', 'Eta', 'Delta', 'Epsilon', 'Zeta', '기타'].map((n) => out.lastIndexOf(`|${n}|`))
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  has(out, '답 기다림 · 알림 문구 조정', '쉬는 중', '기타|맥 0.9, Orca 0.6 외 2개|1.9코어')
  assert.ok(out.lastIndexOf('|Theta|') < out.lastIndexOf('|기타|'))
})

test('expanded rows: bot chat, working agent, unattended run and badges', () => {
  const out = text({ open: ['bot:beta', 'bot:alpha', 'bot:gamma', 'etc'] })
  has(out, '봇 채팅', '로그인 화면 고치기|일하는 중|작업 에이전트 · 파일 312 / 500 만드는 중|4.0코어', 'app/job|양보 중|3.1|1.1GB|4시간 32분')
  has(out, 'iPhone 16 시뮬레이터|추정|0.3|370MB|48분', 'demo-atlas-auto|무인 실행', '맥 내부·금방 끝난 작업|0.4|–|–', 'WindowServer|0.5|900MB|3일')
  has(text({ open: ['bot:epsilon'] }), '돌고 있는 프로세스 없음')
})

test('rows pulled out of "other" say what they are, "other" stays at the bottom and totals are unchanged', () => {
  const heavy = { ...noHeavy, shown: { ...noHeavy.shown, cpu: ['mac', 'apps/other/Browser', 'unknown/simulator/iPhone SE 시뮬레이터'] } }
  const out = text({ snapshot: heavyEtc, heavy, open: ['heavy:apps/other/Browser', 'etc'] })
  has(out, '|맥|맥 내부·금방 끝난 작업|2.6코어', '|Browser|앱|1.7코어', '|iPhone SE 시뮬레이터|주인 모름|1.2코어', '|기타|Gradle 데몬 1.1, Orca 0.6 외 2개|2.0코어')
  assert.ok(out.lastIndexOf('|기타|') > out.lastIndexOf('|Zeta|'))
  // expanding "other" shows nothing pulled out
  const inside = out.slice(out.lastIndexOf('|기타|'))
  assert.ok(!/Browser|iPhone SE|WindowServer/.test(inside), inside)
  has(text({ snapshot: idle }), '|기타|')
})

test('switching to GPU and memory changes values and descriptions', () => {
  has(text({ metric: 'gpu' }), '41% / 100% 사용 중', '59% 남음', '봇별 GPU는 짐작한 값이에요', '|18%|')
  has(text({ metric: 'memory' }), '17.8GB / 32GB 사용 중', '겹쳐 세서', '|4.2GB|')
})

test('a bot using little shows "under", not 0', () => {
  const small = { ...busy, groups: busy.groups.map((g) => (g.id === 'bot:epsilon' ? { ...g, cpu: 0.02, gpu: 0.2 } : g)) }
  has(text({ snapshot: small }), '|0.1코어 미만|', '|0코어|')
  has(text({ snapshot: small, metric: 'gpu' }), '|1% 미만|')
})

test('header: choose the refresh interval, with no time text that changes by itself', () => {
  const head = (more: Partial<State>) => view(state(more)).text.match(/<header[\s\S]*<\/header>/)![0]
  const out = head({ every: 600 })
  assert.deepEqual([...out.matchAll(/<option value="(\d+)" (selected)?>([^<]+)/g)].map((m) => m[3] + (m[2] ? '*' : '')), ['1초', '3초', '5초', '10초', '30초', '1분', '10분*', '30분', '1시간'])
  assert.equal(INTERVALS.length, 9)
  has(out, `title="새로고침 · ${clock(AT)}에 읽음"`)
  // the header text is unchanged as time passes or reads fail
  assert.equal(head({ now: AT + 3000 }), head({ now: AT + 900_000 }))
  assert.ok(!/갱신</.test(head({ snapshot: null })) && !head({ snapshot: null }).includes('불러오는 중'))
  // elapsed time is relative to the read, so it does not grow by itself with a long interval
  for (const tab of ['now', 'wait', 'work'] as const) assert.equal(text({ tab, open: ['bot:alpha'] }), text({ tab, open: ['bot:alpha'], now: AT + 900_000 }))
  assert.match(clock(AT), /^\d\d:\d\d:\d\d$/)
})

test('Queue tab: slots, who is waiting, bots that waited long', () => {
  const out = text({ tab: 'wait' })
  has(out, '에뮬레이터|2|/ 2|Gamma|Beta|꽉 참', '빌드|1|/ 3|Alpha|2자리 남음', '빠른 줄|0|/ 1|비어 있음', 'Alpha|에뮬레이터 자리 기다림|자리가 꽉 참 · 2 / 2|18분', '맥이 바쁨 · CPU 78%|4분')
  has(out, 'Alpha|1시간 12분|최장 31분 · 6번', '12/2 14:00부터의 기록')
  has(text({ tab: 'wait', snapshot: idle, waits: { days: 1, list: [] } }), '여유|· CPU 20%', '0곳', '기다리는 곳 없음', '모든 봇이 바로 시작해요', '오래 기다린 봇 없음')
  has(text({ tab: 'wait', snapshot: { ...idle, hasWaitLog: false } }), '대기 기록이 없음')
  has(text({ tab: 'wait', snapshot: { ...busy, slots: busy.slots.map((s) => ({ ...s, users: null })) } }), '빌드|—|/ 3|읽지 못함')
})

const draft = (now: object = {}) => {
  const was = { emulator: 2, build: 3, quick: 1, auto: true }
  return { now: { ...was, ...now }, was }
}

test('order box: shows the choice and description, and six options when opened', () => {
  const out = text({ tab: 'wait' })
  has(out, '순서|지금 방식|먼저 확인한 쪽이', '자리 수 바꾸기')
  assert.ok(!/먼저 온 순서|다음 차례|시작할 순서|몰아줄 봇|위가 먼저예요/.test(out))
  has(text({ tab: 'wait', orderOpen: true }), '지금 방식|먼저 확인한 쪽이', '먼저 온 순서|', '짧은 일 먼저|', '프로젝트 돌아가며|', '내가 정한 우선순위|', '한 봇에 몰아주기|')
  has(text({ tab: 'wait', snapshot: ordered }), '순서|짧은 일 먼저|예상 시간이 짧은 일부터.')
})

test('ticket order: from 1 per kind, next turn, expected time, long wait goes first', () => {
  const out = text({ tab: 'wait', snapshot: ordered })
  has(out, '종류마다 시작할 순서 · 3곳', '|1|Alpha|오래 기다려 먼저|다음 차례 · 에뮬레이터 자리 기다림|예상 12분 · 자리가 꽉 참 · 2 / 2|34분')
  has(out, '|2|Beta|에뮬레이터 자리 기다림|예상 시간 모름|9분', '|1|Delta|다음 차례 · 빌드 자리 기다림|예상 2분 · 맥이 바쁨 · CPU 78%|3분')
  has(text({ tab: 'wait', snapshot: { ...ordered, waiting: ordered.waiting.slice(0, 2) } }), '|시작할 순서 · 2곳')
})

test('priority and favouring one bot', () => {
  const ranks = view(state({ tab: 'wait', snapshot: priority })).text
  assert.deepEqual([...ranks.matchAll(/data-k="rank:(\w+)"/g)].map((m) => m[1]), ['alpha', 'gamma', 'beta', 'eta', 'delta', 'epsilon', 'zeta', 'theta'])
  assert.match(ranks, /data-k="up:alpha"[^>]*aria-disabled="true"/)
  assert.match(ranks, /data-k="down:theta"[^>]*aria-disabled="true"/)
  assert.ok(!/data-k="down:alpha"[^>]*aria-disabled/.test(ranks))
  const one = text({ tab: 'wait', snapshot: focus })
  has(one, '몰아줄 봇|Alpha|', '나머지 봇이 많이 늦어져요|30분 넘게 기다린 작업은 먼저 시작해요.')
  assert.ok(!one.includes('계속 뒤로 밀려요'))
  has(text({ tab: 'wait', snapshot: { ...focus, schedule: schedule({ preset: 'focus', focus: null }) } }), '몰아줄 봇|고르기|')
})

test('changing slot counts: range, current value, memory note, blocked at the ends', () => {
  const out = text({ tab: 'wait', draft: draft({ emulator: 3, quick: 0 }) })
  has(out, '에뮬레이터|1~4개 · 지금 2|3|', '지금 메모리 17.8 / 32GB. 지금 방식은 메모리가 모자라도 시작해요.', '빌드|1~5개 · 지금 3|3|', '빠른 줄|0~3개 · 지금 1|0|', '자동 조정|', '취소|저장|')
  has(text({ tab: 'wait', snapshot: ordered, draft: draft({ emulator: 3 }) }), '지금 메모리 17.8 / 32GB. 모자라면 기다려요.')
  assert.ok(!/2GB쯤/.test(out))
  assert.ok(!text({ tab: 'wait', draft: draft() }).includes('지금 메모리'))
  const edge = view(state({ tab: 'wait', draft: draft({ emulator: 4, quick: 0, auto: false }) })).text
  assert.match(edge, /data-k="more:emulator"[^>]*aria-disabled="true"/)
  assert.match(edge, /data-k="less:quick"[^>]*aria-disabled="true"/)
  assert.match(edge, /data-k="auto"[^>]*aria-checked="false"/)
})

test('slot cards: lowered automatically, unused quick lane, a bot starting', () => {
  has(text({ tab: 'wait', snapshot: lowered }), '에뮬레이터|2|/ 2|Gamma|Beta|정한 수 3, 지금 2|빡빡해서 낮춤')
  has(text({ tab: 'wait', snapshot: { ...busy, slots: [...busy.slots.slice(0, 2), { kind: 'quick', max: 0, set: 0, users: [] }] } }), '빠른 줄|0|/ 0|쓰지 않음')
  // an unused quick lane is still reported idle when idle
  has(text({ tab: 'wait', snapshot: { ...idle, slots: [...idle.slots.slice(0, 2), { kind: 'quick', max: 0, set: 0, users: [] }] } }), '모든 봇이 바로 시작해요')
  const starting = { ...busy, slots: [{ ...busy.slots[0], users: [{ id: 'bot:epsilon', name: 'Epsilon', starting: true as const }] }] }
  assert.match(view(state({ tab: 'wait', snapshot: starting })).text, /title="Epsilon · 자리를 받고 시작하는 중"/)
})

test('when it cannot change it is blocked with the reason; a failed save shows the reason there', () => {
  const old = view(state({ tab: 'wait', snapshot: oldScripts })).text
  has(old, '자리 나누기 도구를 업데이트하면 고를 수 있어요.')
  // the blocked reason is written without developer wording
  for (const words of LOCKED_TEXT) assert.ok(!/스크립트|옛 판|새 판|형식|파일/.test(words), words)
  assert.match(old, /<button[^>]*data-act="order-menu"[^>]*disabled/)
  assert.match(old, /data-k="slots:edit"[^>]*disabled/)
  for (const locked of ['missing', 'newer', 'unread'] as const) assert.match(view(state({ tab: 'wait', snapshot: { ...busy, schedule: schedule({}, { locked }) } })).text, /data-act="order-menu"[^>]*disabled/)
  has(text({ tab: 'wait', snapshot: { ...busy, schedule: schedule({}, { problem: '글이 깨짐' }) } }), '저장해 둔 설정이 잘못돼서 지금 방식으로 돌고 있어요. 여기서 다시 고르면 고쳐져요.')
  has(text({ tab: 'wait', saveError: { at: 'order', text: '저장하지 못했어요. 까닭.' } }), '|저장하지 못했어요. 까닭.|자리')
  has(text({ tab: 'wait', draft: draft({ build: 4 }), saveError: { at: 'slots', text: '이유.' } }), '|이유.|다음에 시작하는', '|4|')
})

test('Jobs tab: state, progress, filtering', () => {
  const out = text({ tab: 'work' })
  has(out, '전체 7', '일하는 중 5', '답 기다림 1', 'Beta|·|오래 도는 작업|4시간 32분째', '파일 312 / 500 · 62%', '1시간 전에 끝남')
  const asking = text({ tab: 'work', filter: 'waiting' })
  has(asking, '알림 문구 조정')
  assert.ok(!asking.includes('파일 생성'))
  // with no jobs it is the hint line; only a filtered-out result says there is no matching job
  has(text({ tab: 'work', snapshot: idle }), '도는 에이전트나 오래 도는 작업이 없어요.')
  const onlyWorking = { ...busy, jobs: busy.jobs.filter((j) => j.state === 'working') }
  has(text({ tab: 'work', snapshot: onlyWorking, filter: 'waiting' }), '해당하는 작업이 없어요')
  assert.ok(!text({ tab: 'work', snapshot: onlyWorking, filter: 'waiting' }).includes('도는 에이전트나 오래 도는 작업이 없어요.'))
  // roles inside a button are ignored, so progress is announced as text only
  assert.ok(!view(state({ tab: 'work' })).text.includes('progressbar'))
})

test('loading, partly unread, wholly unread', () => {
  has(text({ snapshot: null }), '확인 중', '봇별 사용량을 모으는 중')
  const some = text({ snapshot: partial, failingSince: { GPU: AT - 120_000 } })
  has(some, '바쁨', '값을 읽지 못함|GPU 값을 2분째 받지 못했어요(5초 안에 답이 없음). 나머지는 제대로 읽었어요.', '다시 시도', '— |읽지 못함')
  // with a long interval the unread time does not grow by itself
  has(text({ snapshot: partial, failingSince: { GPU: AT }, now: AT + 3_540_000 }), 'GPU 값을 받지 못했어요')
  has(text({ snapshot: null, tab: 'wait' }), '빠른 줄')
  has(text({ snapshot: { ...busy, cpu: null } }), '알 수 없음')
  const gone = text({ failed: '시간 안에 답이 없음', failingSince: { '': AT }, now: AT + 120_000 })
  has(gone, '알 수 없음', '값을 2분째 받지 못했어요(시간 안에 답이 없음)', '2분 전 값', '12.4코어')
  has(text({ snapshot: null, failed: '일꾼이 꺼져 있음', failingSince: { '': AT } }), '읽지 못함', '일꾼이 꺼져 있음')
})

test('unread values do not show as 0 or none', () => {
  const error = (source: string) => [{ source, message: '5초 안에 답이 없음' }]
  const none = busy.groups.map((g) => ({ ...g, cpu: 0, memory: 0, gpu: 0, units: [] }))
  const noPs = { ...busy, cpu: null, groups: none, jobs: [], errors: error('CPU') }
  for (const metric of ['cpu', 'memory', 'gpu'] as const) {
    const out = text({ snapshot: noPs, metric })
    has(out, '값을 읽지 못함', '|–|', '|읽지 못함|')
    assert.ok(!/쉬는 중|0코어|0GB|남음/.test(out), out)
  }
  const noMemory = text({ snapshot: { ...busy, memory: null, errors: error('메모리') }, metric: 'memory' })
  has(noMemory, '맥 전체 메모리를 읽지 못함', '|4.2GB|')
  assert.ok(!/ 0GB|남음|전체의/.test(noMemory), noMemory)
  const noGpu = text({ snapshot: { ...busy, groups: busy.groups.map((g) => ({ ...g, gpu: null })), errors: error('봇별 GPU') }, metric: 'gpu' })
  has(noGpu, '봇별 GPU 값을 읽지 못함', '|–|', '|기타|읽지 못함|')
  const noLog = text({ tab: 'wait', snapshot: { ...idle, hasWaitLog: false, errors: error('대기 기록') } })
  has(noLog, '대기 기록을 읽지 못했어요.')
  assert.ok(!/0곳|기록이 없음/.test(noLog))
  has(text({ tab: 'work', snapshot: { ...idle, errors: error('Orca 작업') } }), '작업을 다 읽지 못했어요.')
  has(text({ tab: 'wait', waitsFailed: true }), '앞서 읽은 값이에요', '1시간 12분')
  has(text({ tab: 'work', snapshot: { ...busy, jobs: busy.jobs.map((j) => ({ ...j, since: AT })) } }), '방금 시작', '방금 끝남')
})

test('inserted text never becomes HTML, and no screen contains empty-value text', () => {
  const evil = '<img src=x onerror="1">'
  const bad = {
    ...busy,
    heavyWork: [{ kind: 'godot' as const, users: [{ id: 'etc', name: evil }] }],
    slots: busy.slots.map((x) => ({ ...x, users: [{ id: 'etc', name: evil }] })),
    groups: busy.groups.map((g) => ({ ...g, name: evil, units: g.units.map((u) => ({ ...u, name: evil, doing: evil, items: u.items.map((i) => ({ ...i, name: evil })) })) })),
    jobs: busy.jobs.map((j) => ({ ...j, title: evil, last: evil, under: evil }))
  }
  for (const tab of ['now', 'wait', 'work'] as const) {
    for (const snapshot of [busy, idle, partial, bad, null]) {
      for (const metric of ['cpu', 'memory', 'gpu'] as const) {
        const out = view(state({ tab, metric, snapshot, open: busy.groups.map((g) => g.id) })).text
        assert.ok(!out.includes('<img'))
        assert.ok(!/undefined|NaN|Infinity|\[object/.test(out), out.match(/.{60}(undefined|NaN|Infinity|\[object).{20}/)?.[0])
      }
    }
  }
})

test('the "N others" row and value names are recognised in every language', () => {
  assert.ok(isFold('나머지 33개') && isFold('33 others'))
  assert.ok(!isFold('나머지 개') && !isFold('Orca') && !isFold('x 33 others') && !isFold('33 others.'))
  assert.ok(sameText('대기 기록', 'common.source.waitLog') && sameText('Wait log', 'common.source.waitLog'))
  assert.ok(!sameText('CPU', 'common.source.waitLog'))
})

test('time text', () => {
  useLang('ko')
  assert.deepEqual([20_000, 60_000, 3_600_000, 4_320_000, 90_000_000].map(duration), ['1분 미만', '1분', '1시간', '1시간 12분', '1일'])
  assert.deepEqual([500, 3000, 120_000].map(ago), ['방금', '3초 전', '2분 전'])
  assert.equal(groupTask(busy.groups.find((g) => g.id === 'bot:gamma')!), 'demo-atlas-auto')
})

const testSlot = (names: string[] | null) => ({ kind: 'test' as const, max: 4, set: 4, users: names && names.map((name) => ({ id: name.toLowerCase(), name })) })
const withTest = (names: string[] | null, snap = busy) => ({ ...snap, slots: [...snap.slots.filter((x) => x.kind !== 'test'), testSlot(names)] })
const waitText = (snapshot: typeof busy, more?: Partial<State>) => text({ tab: 'wait', snapshot, ...more })

test('screen test box: how many of 4 and who uses them, a limit that applies only when busy', () => {
  has(waitText(withTest(['Epsilon', 'Beta', 'Epsilon'])), '화면 시험|3|/ 4|Epsilon|2개|Beta|1자리 남음', '화면 시험 4개 제한은 맥이 바쁠 때만 걸려요', '작업 에이전트는 자리를 쓰지 않아요')
  has(waitText(withTest([])), '화면 시험|0|/ 4|4자리 남음')
  has(waitText(withTest(['Epsilon', 'Epsilon', 'Epsilon', 'Epsilon'])), '화면 시험|4|/ 4|Epsilon|4개|꽉 참')
  has(waitText(withTest(['Epsilon', 'Epsilon', 'Epsilon', 'Epsilon', 'Zeta'])), '화면 시험|5|/ 4|Epsilon|4개|Zeta|꽉 참')
  // when idle the limit does not apply, so it is not called full
  const free = waitText(withTest(['Epsilon', 'Epsilon', 'Epsilon', 'Epsilon'], idle))
  has(free, '화면 시험|4|/ 4|Epsilon|4개|지금은 제한 없음', '모든 봇이 바로 시작해요')
  assert.ok(!free.includes('꽉 참'))
  has(waitText(withTest(null)), '화면 시험|—|/ 4|읽지 못함')
  // a line waiting for a test slot shows the current count, and a worker is not said to wait for a slot
  const waiting = [waiter('epsilon', 'test', 'WAIT_COUNT', 3), waiter('zeta', 'worker', 'WAIT_LOAD', 2)]
  has(waitText({ ...withTest(['Epsilon', 'Epsilon', 'Epsilon', 'Epsilon']), waiting }), '화면 시험 자리 기다림|자리가 꽉 참 · 4 / 4', '작업 에이전트 시작 기다림')
})

test('screen tests are not part of changing slot counts', () => {
  const out = view(state({ tab: 'wait', draft: draft() })).text
  assert.ok(!/data-k="(more|less):test"/.test(out))
})

test('other heavy work: count and owners only, "none" when none, "unread" when unread', () => {
  const heavyWork = [
    { kind: 'godot' as const, users: [{ id: 'bot:epsilon', name: 'Epsilon' }, { id: 'bot:epsilon', name: 'Epsilon' }, { id: 'bot:zeta', name: 'Zeta' }] },
    { kind: 'video' as const, users: [] },
    { kind: 'daemon' as const, users: [{ id: 'bot:alpha', name: 'Alpha', guess: true as const }] }
  ]
  const out = waitText({ ...busy, heavyWork })
  has(out, '그 밖의 무거운 작업', '0.9코어, 메모리 2GB, GPU 10% 가운데 하나라도', 'Godot 창 없이 실행|3개|Epsilon|2개|Zeta', 'Gradle·Kotlin 데몬|1개|Alpha|추정')
  assert.ok(!out.includes('영상 작업(ffmpeg)|0'))
  has(waitText({ ...busy, heavyWork: heavyWork.map((x) => ({ ...x, users: [] })) }), '지금은 없어요')
  const none = waitText({ ...busy, heavyWork: null })
  has(none, '그 밖의 무거운 작업', '프로세스를 읽지 못했어요.')
  assert.ok(!none.includes('지금은 없어요'))
})

const detail = (more: object = {}) => ({ text: null, title: null, folder: null, branch: null, cpu: null, memory: null, ...more })
const workJobs = (details: object[]) => ({ ...busy, jobs: busy.jobs.slice(0, details.length).map((j, i) => ({ ...j, id: `agent:${j.id}`, detail: detail(details[i]) })) })

test('Jobs expanding: only the pressed one, several at once', () => {
  const snapshot = workJobs([{ text: '첫째의 전체 말', branch: 'feature/a', folder: '~/work/A', title: '맡긴 일', cpu: 1.25, memory: 3 * 1024 ** 3 }, { text: '둘째의 전체 말' }, { text: '셋째' }])
  const [a, b] = snapshot.jobs
  const closed = view(state({ tab: 'work', snapshot })).text
  // the header ⋯ button has aria-expanded too, so count only job row buttons
  assert.equal((closed.match(/class="job-head"[^>]*aria-expanded="false"/g) ?? []).length, 3)
  assert.ok(!closed.includes('전체 말'))
  const one = text({ tab: 'work', snapshot, openJobs: [a.id] })
  has(one, '첫째의 전체 말', '작업 제목|맡긴 일', '작업 폴더|~/work/A', '브랜치|feature/a', '폴더 사용량|1.3코어 · 3.0GB', '봇·종류|Beta · 오래 도는 작업', '일하는 중 ·')
  assert.ok(!one.includes('둘째의 전체 말'))
  const both = view(state({ tab: 'work', snapshot, openJobs: [a.id, b.id, '사라진 작업'] })).text
  assert.equal((both.match(/aria-expanded="true"/g) ?? []).length, 2)
  // the same job stays expanded when the order changes
  const turned = text({ tab: 'work', snapshot: { ...snapshot, jobs: [...snapshot.jobs].reverse() }, openJobs: [a.id] })
  has(turned, '첫째의 전체 말')
  assert.ok(!turned.includes('둘째의 전체 말'))
})

test('expanded box: missing values drop their line, text is literal, truncation is shown', () => {
  const snapshot = workJobs([{}, { text: '<img src=x>\n**굵게**…' }])
  const [a, b] = snapshot.jobs
  const bare = text({ tab: 'work', snapshot, openJobs: [a.id] })
  assert.ok(!/마지막 말|작업 제목|작업 폴더|브랜치|사용량/.test(bare), bare)
  has(bare, '봇·종류', '상태')
  const raw = view(state({ tab: 'work', snapshot, openJobs: [b.id] })).text
  assert.ok(raw.includes('&lt;img src=x&gt;\n**굵게**…'), raw)
  assert.ok(!raw.includes('<img'))
  // only an ellipsis, no extra note or inner scroll
  assert.ok(!/앞부분만|data-scroll/.test(raw), raw)
})

test('Jobs rows only expand; they have no job control buttons', () => {
  const out = view(state({ tab: 'work', openJobs: busy.jobs.map((j) => j.id) })).text
  const list = out.slice(out.indexOf('<ul class="rows jobs"'), out.indexOf('</ul>'))
  const acts = [...list.matchAll(/data-act="([^"]*)"/g)].map((m) => m[1])
  assert.deepEqual([acts.length, ...new Set(acts)], [busy.jobs.length, 'job'])
})

test('expanded box: a progress title different from the row name is shown', () => {
  const progress = { title: '파일 생성', done: 1, total: 2, unit: '개' }
  const auto = { ...busy.jobs[0], id: 'auto:1', type: 'auto' as const, title: 'demo-grid-auto', progress }
  has(text({ tab: 'work', snapshot: { ...busy, jobs: [auto] }, openJobs: ['auto:1'] }), '진행률 이름|파일 생성')
  const same = text({ tab: 'work', snapshot: { ...busy, jobs: [{ ...auto, title: '파일 생성' }] }, openJobs: ['auto:1'] })
  assert.ok(!same.includes('진행률 이름'))
})

// ── a Mac without the check tool (installed: false) ───────────────────
const HINT = '자리 나누기를 켜면 빌드·에뮬레이터·화면 시험이 순서를 지켜요.'
const without = (more: object = {}): typeof idle => ({
  ...idle, hasWaitLog: false, setup: { ...idle.setup, tools: 'missing', hook: 'off' }, schedule: schedule({}, { locked: 'missing', installed: false }), ...more
})
const at = (html: string, key: string) => html.indexOf(key)

test('without the check tool, slot cards, order and slot count boxes are hidden and only the turn-on hint shows', () => {
  const html = view(state({ tab: 'wait', snapshot: without() })).text
  const out = text({ tab: 'wait', snapshot: without() })
  has(out, '자리 나누기|', '켜기', HINT)
  assert.equal(out.split(HINT).length - 1, 1, 'only one hint line')
  for (const gone of ['data-k="seats"', 'data-k="order"', 'data-k="preset"', 'data-k="slot:', 'data-k="slots:edit"', 'data-k="editor"', 'data-k="long"', 'data-k="long-list"']) assert.ok(!html.includes(gone), gone)
  assert.ok(!/대기 기록이 없음|자리 수 바꾸기|먼저 위 '자리 나누기'/.test(out), out)
  // the turn-on box is at the top, and "other heavy work", which does not depend on the tool, stays
  assert.ok(at(html, 'data-k="setup"') > -1 && at(html, 'data-k="setup"') < at(html, 'data-k="heavy"'))
  has(out, '그 밖의 무거운 작업')
  // the box does not appear even while editing slot counts
  assert.ok(!view(state({ tab: 'wait', snapshot: without(), draft: draft() })).text.includes('data-k="editor"'))
})

test('without the tool, past records still show, and unreadable is reported as such', () => {
  const kept = without({ hasWaitLog: true })
  const html = view(state({ tab: 'wait', snapshot: kept })).text
  assert.ok(!text({ tab: 'wait', snapshot: kept }).includes(HINT))
  for (const gone of ['data-k="seats"', 'data-k="order"', 'data-k="slot:']) assert.ok(!html.includes(gone), gone)
  assert.ok(html.includes('data-k="long"'))
  const failed = text({ tab: 'wait', snapshot: without({ errors: [{ source: '대기 기록', message: '5초 안에 답이 없음' }] }) })
  has(failed, '대기 기록을 읽지 못했어요.')
  assert.ok(!failed.includes(HINT))
})

test('with the tool (installed: true, or no value as from an old worker) everything shows as before', () => {
  const old = { ...busy, schedule: { ...busy.schedule, installed: undefined } as unknown as typeof busy.schedule }
  for (const snapshot of [busy, old, { ...busy, hasWaitLog: false }]) {
    const html = view(state({ tab: 'wait', snapshot })).text
    for (const kept of ['data-k="seats"', 'data-k="order"', 'data-k="slot:emulator"', 'data-k="long"']) assert.ok(html.includes(kept), kept)
    assert.ok(!text({ tab: 'wait', snapshot }).includes(HINT))
  }
  // tool present but no record: the earlier text
  has(text({ tab: 'wait', snapshot: { ...idle, hasWaitLog: false } }), '대기 기록이 없음')
})

test('problem notes name no bot, and the record start is the time of its first line', () => {
  for (const name of ['HELPER', 'WAIT_LOG_START', 'WAIT_LOG_START_TEXT']) assert.ok(!(name in config), `${name} is still there`)
  for (const key of ['common.error.saveFailed', 'wait.order.locked.unread']) {
    for (const lang of ['ko', 'en'] as const) assert.ok(!/Theta|\{helper\}/.test(t(lang, key, { reason: 'EACCES' })), `${lang} ${key}`)
    assert.ok(t('ko', key, { reason: 'EACCES' }).includes('플러그인 저장소의 이슈로 알려 주세요'), key)
    assert.ok(/issue/.test(t('en', key, { reason: 'EACCES' })), key)
  }
  const moment = (ms: number) => `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()} ${clock(ms).slice(0, 5)}`
  const since = AT - 2 * 3_600_000
  const note = (waitLogSince: number | null | undefined, days: 1 | 3 | 7 = 1) => text({ tab: 'wait', days, waits: { days, list: waits[1] }, snapshot: { ...busy, waitLogSince } as typeof busy })
  assert.ok(note(since).includes(`${moment(since)}부터의 기록`), note(since))
  // no note when the chosen period starts after the record
  assert.ok(!note(AT - 40 * 86_400_000).includes('부터의 기록'))
  // no note when the first line is unknown (no record, old worker) or missing
  assert.ok(!note(null).includes('부터의 기록') && !note(undefined).includes('부터의 기록'))
})

// ── first-run hint line ──────────────────────────────────
const PLATFORM = '이 플러그인은 macOS에서만 돌아요.'
const REPOS = 'Orca에 프로젝트를 더하면 프로젝트별로 나눠 보여요.'
const NO_JOBS = '도는 에이전트나 오래 도는 작업이 없어요.'
const REMOVE_FIRST = "플러그인을 지우기 전에 '제거'를 먼저 눌러 주세요."
const count = (out: string, line: string) => out.split(line).length - 1
/** the worker's empty snapshot: not macOS, nothing read */
const bare = (more: object = {}): typeof idle => ({
  ...idle, platform: 'linux', repos: 0, cpu: null, memory: null, gpu: null, groups: [], jobs: [], waiting: [], hasWaitLog: false, waitLogSince: null, errors: [], owners: [], ...more
})
const noRepos = (more: object = {}): typeof idle => ({ ...idle, repos: 0, ...more })

test('off macOS every tab shows one line only, not as an error or unread', () => {
  for (const tab of ['now', 'wait', 'work'] as const) {
    const html = view(state({ tab, snapshot: bare() })).text
    const out = text({ tab, snapshot: bare() })
    assert.equal(count(out, PLATFORM), 1, `${tab}: ${out}`)
    // no unread box, unknown badge or other hint
    for (const no of ['알 수 없음', '값을 읽지 못함', '읽지 못', REPOS, NO_JOBS, '자리 나누기를 켜면', '불러오는']) assert.ok(!out.includes(no), `${tab}: ${no}`)
    assert.ok(!html.includes('role="alert"') && !html.includes('box error'), tab)
    // the line looks like a hint
    assert.ok(html.includes('data-k="onboard:common.onboard.platform"'), tab)
  }
  // an old worker (no platform value) counts as macOS
  assert.ok(!text({ snapshot: { ...idle, platform: undefined } as unknown as typeof idle }).includes(PLATFORM))
  assert.ok(!text({ snapshot: idle }).includes(PLATFORM))
})

test('no project gives one line on the Now tab; one or more none, even with zero bots', () => {
  const out = text({ snapshot: noRepos() })
  assert.equal(count(out, REPOS), 1, out)
  has(out, '기타')
  assert.ok(!text({ snapshot: noRepos(), tab: 'wait' }).includes(REPOS))
  assert.ok(!text({ snapshot: noRepos(), tab: 'work' }).includes(REPOS))
  for (const repos of [1, 2]) assert.ok(!text({ snapshot: { ...idle, repos } }).includes(REPOS), String(repos))
  // one project and zero bots: no hint even without bot rows
  const oneRepo = { ...idle, repos: 1, groups: idle.groups.filter((g) => g.id === 'etc') }
  assert.ok(!text({ snapshot: oneRepo }).includes(REPOS))
  // while unread or with an old worker, nothing is claimed missing
  assert.ok(!text({ snapshot: null }).includes(REPOS))
  assert.ok(!text({ snapshot: { ...idle, repos: undefined } as unknown as typeof idle }).includes(REPOS))
})

test('even if every orca command fails, the hint is separate from the unread box and not styled as an error', () => {
  const failed = noRepos({ errors: [{ source: 'Orca 저장소 목록', message: '5초 안에 답이 없음' }, { source: 'Orca 작업', message: '5초 안에 답이 없음' }] })
  const html = view(state({ snapshot: failed })).text
  const out = text({ snapshot: failed })
  has(out, '값을 읽지 못함', REPOS)
  assert.ok(html.includes('<p class="note small dim" data-k="onboard:now.onboard.repos">'))
  const box = html.slice(html.indexOf('data-k="problems"'), html.indexOf('</div><button'))
  assert.ok(!box.includes(REPOS))
  assert.ok(!box.includes('onboard'), box)
})

test('no jobs gives one line on the Jobs tab; unread or loading text comes first', () => {
  assert.equal(count(text({ tab: 'work', snapshot: idle }), NO_JOBS), 1)
  assert.ok(!text({ tab: 'work', snapshot: idle, filter: 'working' }).includes('해당하는 작업이 없어요'))
  assert.ok(!text({ tab: 'now', snapshot: idle }).includes(NO_JOBS))
  const unread = text({ tab: 'work', snapshot: { ...idle, errors: [{ source: 'Orca 작업', message: '5초 안에 답이 없음' }] } })
  has(unread, '작업을 다 읽지 못했어요.')
  assert.ok(!unread.includes(NO_JOBS))
  has(text({ tab: 'work', snapshot: null }), '불러오는 중')
  assert.ok(!text({ tab: 'work', snapshot: null }).includes(NO_JOBS))
  assert.ok(!text({ tab: 'work' }).includes(NO_JOBS))
})

test('no check tool gives one line on the Queue tab; with the tool and an empty record, the "none" text', () => {
  assert.equal(count(text({ tab: 'wait', snapshot: without() }), HINT), 1)
  const empty = text({ tab: 'wait', snapshot: idle })
  assert.ok(!empty.includes(HINT))
  has(text({ tab: 'wait', snapshot: { ...idle, hasWaitLog: false } }), '대기 기록이 없음')
})

test('a Mac with slot sharing on (hook on) always shows "remove first" in the remove box', () => {
  const part = (html: string) => html.slice(html.indexOf('data-k="setup"'), html.indexOf('<!--/setup-->')).replaceAll('&#39;', "'")
  const on = { ...idle, setup: { ...idle.setup, tools: 'current' as const, hook: 'on' as const } }
  const html = view(state({ tab: 'wait', snapshot: on })).text
  assert.equal(count(text({ tab: 'wait', snapshot: on }), REMOVE_FIRST), 1)
  assert.ok(part(html).includes(REMOVE_FIRST), 'must be inside the remove box')
  assert.ok(part(html).includes('data-k="setup:remove"'))
  // still there with the confirmation open or a result text
  for (const more of [{ setupAsk: { action: 'remove' as const, plan: null } }, { setupNote: { text: '했어요.', ok: true } }]) {
    assert.equal(count(text({ tab: 'wait', snapshot: on, ...more }), REMOVE_FIRST), 1)
  }
  // absent when the hook is off or missing, or Remove cannot be pressed
  for (const setup of [{ tools: 'current', hook: 'off' }, { tools: 'current', hook: 'changed' }, { tools: 'current', hook: 'no-claude' }, { tools: 'missing', hook: 'off' }, { tools: 'outdated', hook: 'on' }, { tools: 'unread', hook: 'on' }]) {
    const snapshot = { ...idle, setup: { ...idle.setup, ...setup } } as typeof idle
    assert.ok(!text({ tab: 'wait', snapshot }).includes(REMOVE_FIRST), JSON.stringify(setup))
  }
  // not on other tabs
  assert.ok(!text({ tab: 'now', snapshot: on }).includes(REMOVE_FIRST))
  assert.ok(!text({ tab: 'work', snapshot: on }).includes(REMOVE_FIRST))
})

test('hints appear on English screens too, with no key names showing', () => {
  const en = (more: Partial<State>) => view(state({ lang: 'en', ...more })).text.replaceAll('&#39;', "'")
  assert.ok(en({ snapshot: bare() }).includes(t('en', 'common.onboard.platform')))
  assert.ok(en({ snapshot: noRepos() }).includes(t('en', 'now.onboard.repos')))
  assert.ok(en({ tab: 'work', snapshot: idle }).includes(t('en', 'work.onboard.none')))
  assert.ok(en({ tab: 'wait', snapshot: { ...idle, setup: { ...idle.setup, tools: 'current', hook: 'on' } } }).includes(t('en', 'setup.panel.removeFirst')))
  assert.ok(!/\b(?:common|now|work|setup)\.onboard\./.test(en({ snapshot: noRepos() }).replace(/data-k="[^"]*"/g, '')))
})
