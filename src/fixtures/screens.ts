// Snapshots holding the example values of the design mock-ups, to view them side by side. Not real values.
import { ETC } from '../config'
import type { AgentState, BotRef, ControlKey, ControlRow, ControlView, Group, Held, Item, Job, OwnerView, ProcessKind, Schedule, Section, Settings, Snapshot, Unit, WaitReason, Waiting, WaitSummary } from '../protocol'

const GB = 1024 ** 3
const MIN = 60_000
export const AT = 1796190600000
/**
 * Bots in the samples: folder name, name, dark and light colour. Made-up samples, not a table in the code (they guard the
 * screens). The order is that of the priority and focus lists.
 */
const SAMPLE_BOTS = [
  ['alpha', 'Alpha', '#d28e05', '#f2a600'],
  ['beta', 'Beta', '#eb6263', '#ec4647'],
  ['gamma', 'Gamma', '#338ced', '#257de0'],
  ['delta', 'Delta', '#0aac23', '#008a17'],
  ['epsilon', 'Epsilon', '#00a888', '#00b894'],
  ['zeta', 'Zeta', '#9887ef', '#6a4ce2'],
  ['eta', 'Eta', '#e76624', '#f47230'],
  ['theta', 'Theta', '#e24d8b', '#ee7fac']
] as const
export const BOT_FOLDERS: readonly string[] = SAMPLE_BOTS.map(([folder]) => folder)
/** Owner list of the samples (owners of a snapshot): a bot's key is bot:<folder name>. */
export const OWNERS: OwnerView[] = [
  ...SAMPLE_BOTS.map(([folder, name, dark, light]): OwnerView => ({ key: `bot:${folder}`, name, kind: 'bot', color: { dark, light }, folder })),
  { key: 'etc', name: '기타', kind: 'etc', color: { dark: ETC.dark, light: ETC.light } }
]
const bot = (id: string): BotRef => {
  const found = OWNERS.find((o) => o.key === (id === 'etc' ? id : `bot:${id}`))!
  return { id: found.key, name: found.name }
}
const item = (kind: ProcessKind, name: string, cpu: number, mb: number, minutes: number, more: Partial<Item> = {}): Item => ({
  kind, name, cpu, memory: mb * 1024 ** 2, gpu: 0, count: 1, startedAt: AT - minutes * MIN, yielding: false, guess: false, ...more
})
const unit = (section: Section, name: string, items: Item[], state: AgentState | null = null, doing: string | null = null): Unit => ({
  id: name, section, name, state, doing, items, gpu: 0,
  cpu: items.reduce((n, i) => n + i.cpu, 0), memory: items.reduce((n, i) => n + i.memory, 0)
})
const other = (id: string, name: string, items: Item[]): Unit => ({ ...unit('other', name, items), id })
const group = (id: string, cpu: number, gb: number, gpu: number, units: Unit[] = []): Group => ({ ...bot(id), cpu, memory: gb * GB, gpu, units })
const job = (title: string, id: string, type: Job['type'], state: AgentState, minutes: number, last: string, progress: Job['progress'] = null): Job => ({
  id: title, bot: bot(id), type, title, state, since: AT - minutes * MIN, under: null, last, progress,
  detail: { text: last, title: null, folder: null, branch: null, cpu: null, memory: null }
})
const part = (title: string, unitName: string, done: number, total: number) => ({ title, unit: unitName, done, total })

const settings: Settings = { emulator: 2, build: 3, quick: 1, auto: true, preset: 'current', priority: [], focus: null }
export const schedule = (more: Partial<Settings> = {}, rest: Partial<Schedule> = {}): Schedule => ({
  at: AT - 100, settings: { ...settings, ...more }, locked: null, problem: null, installed: true, ...rest
})
export const waiter = (id: string, kind: string, reason: WaitReason, minutes: number, more: Partial<Waiting> = {}): Waiting => ({
  bot: bot(id), kind, reason, since: AT - minutes * MIN, turn: null, est: null, boosted: false, ...more
})

export const busy: Snapshot = {
  schedule: schedule(),
  setup: { tools: 'current', hook: 'on', later: false, version: '0.4.0', restores: false, removing: false },
  at: AT, platform: 'darwin', repos: 4, cores: 16, gpu: 41, hasWaitLog: true, waitLogSince: Date.UTC(2026, 11, 2, 5), errors: [], held: [], ended: [], owners: OWNERS,
  cpu: { used: 12.4, unassigned: 0.4, busy: true },
  memory: { total: 32 * GB, used: 17.8 * GB },
  groups: [
    group('alpha', 3.6, 4.2, 9, [
      unit('chat', 'Alpha', [item('agent', 'claude', 0.1, 380, 190)]),
      unit('worker', '2.0.0 출시', [
        item('agent', 'claude', 0.2, 450, 100), item('build', 'xcodebuild 빌드', 3, 3072, 22),
        item('simulator', 'iPhone 16 시뮬레이터', 0.3, 370, 48, { guess: true })
      ], 'working', '출시 빌드에 서명하는 중')
    ]),
    group('beta', 4.1, 3.1, 4, [
      unit('chat', 'Beta', [item('agent', 'claude', 0.1, 640, 362)]),
      unit('worker', '로그인 화면 고치기', [
        item('agent', 'claude', 0.3, 410, 281), item('other', 'app/job', 3.1, 1126, 272, { yielding: true }),
        item('emulator', 'Pixel 8 에뮬레이터', 0.6, 950, 65)
      ], 'working', '파일 312 / 500 만드는 중')
    ]),
    group('gamma', 2.2, 2.6, 18, [
      unit('chat', 'Gamma', [item('agent', 'claude', 0.1, 400, 52)]),
      unit('auto', 'demo-atlas-auto', [item('test', '화면 시험용 크롬', 1.5, 1229, 38), item('simulator', 'iPad Air 시뮬레이터', 0.6, 1024, 41)], 'working')
    ]),
    group('delta', 0.1, 0.6, 3, [unit('chat', 'Delta', [item('agent', 'claude', 0.1, 600, 9)], 'working', '자막 정리')]),
    group('epsilon', 0, 0.4, 0),
    group('zeta', 0, 0.3, 0),
    group('eta', 0.3, 0.8, 1, [unit('worker', '알림 문구 조정', [item('agent', 'claude', 0.3, 800, 12)], 'waiting', '두 안 중 고르기를 기다리는 중')]),
    group('theta', 0.2, 0.4, 0, [
      unit('chat', 'Theta', [item('agent', 'claude', 0.1, 300, 52)]),
      unit('worker', '결제 화면 손질', [item('agent', 'claude', 0.1, 80, 30)], 'working', '자리 수와 순서')
    ]),
    group('etc', 1.9, 5.4, 6, [
      unit('chat', 'Iota', [item('agent', 'claude', 0.1, 290, 18)]),
      other('mac', '맥', [item('other', '맥 내부·금방 끝난 작업', 0.4, 0, 0, { count: 0 }), item('other', 'WindowServer', 0.5, 900, 4320)]),
      other('orca', 'Orca', [item('other', 'Orca', 0.6, 1434, 362)]),
      unit('unknown', '주인 모름', [item('simulator', 'iPhone SE 시뮬레이터', 0.3, 730, 134)])
    ])
  ],
  slots: [
    { kind: 'emulator', max: 2, set: 2, users: [bot('gamma'), bot('beta')] },
    { kind: 'build', max: 3, set: 3, users: [bot('alpha')] },
    { kind: 'quick', max: 1, set: 1, users: [] },
    { kind: 'test', max: 4, set: 4, users: [bot('gamma'), bot('gamma'), bot('epsilon')] }
  ],
  heavyWork: [
    { kind: 'godot', users: [bot('beta')] },
    { kind: 'video', users: [] },
    { kind: 'daemon', users: [{ ...bot('alpha'), guess: true }] }
  ],
  waiting: [
    waiter('alpha', 'emulator', 'WAIT_COUNT', 18),
    waiter('gamma', 'build', 'WAIT_LOAD', 4)
  ],
  jobs: [
    job('파일 생성', 'beta', 'process', 'working', 272, '파일 312 검증 통과, 313 만드는 중', part('파일 생성', '파일', 312, 500)),
    job('iOS 2.0.0 출시 빌드', 'alpha', 'build', 'working', 22, '아카이브에 서명하는 중'),
    job('전체 화면 시험', 'gamma', 'test', 'working', 38, '설정 화면 통과, 목록 화면 넘어감', part('전체 화면 시험', '화면', 14, 40)),
    job('알림 문구 조정', 'eta', 'worker', 'waiting', 12, '두 안 중 어느 쪽으로 갈까요? 짧게 / 자세하게'),
    job('출시 메모 정리', 'alpha', 'worker', 'working', 100, '빌드가 끝나면 에뮬레이터 시험을 돌릴게요'),
    job('자막 정리', 'delta', 'worker', 'working', 9, '3편 중 2편 끝, 마지막 편 맞춤법 보는 중', part('자막', '자막', 2, 3)),
    job('규칙 문서 정리', 'epsilon', 'worker', 'done', 60, '바뀐 내용을 PR로 올렸어요')
  ]
}

export const idle: Snapshot = {
  ...busy,
  gpu: 4,
  cpu: { used: 3.15, unassigned: 0.1, busy: false },
  groups: busy.groups.map((g) => ({ ...g, cpu: g.id === 'etc' ? 3.15 : 0, gpu: 0, units: g.id === 'etc' ? g.units : [] })),
  slots: [
    { kind: 'emulator', max: 2, set: 2, users: [bot('eta')] },
    { kind: 'build', max: 3, set: 3, users: [] },
    { kind: 'quick', max: 1, set: 1, users: [] },
    { kind: 'test', max: 4, set: 4, users: [] }
  ],
  heavyWork: [{ kind: 'godot', users: [] }, { kind: 'video', users: [] }, { kind: 'daemon', users: [] }],
  waiting: [],
  jobs: []
}

/** shortest first: each kind has its own queue, so numbering starts at 1 per kind */
export const ordered: Snapshot = {
  ...busy,
  schedule: schedule({ preset: 'short' }),
  waiting: [
    waiter('alpha', 'emulator', 'WAIT_COUNT', 34, { turn: 1, est: 12, boosted: true }),
    waiter('beta', 'emulator', 'WAIT_TURN', 9, { turn: 2 }),
    waiter('delta', 'build', 'WAIT_LOAD', 3, { turn: 1, est: 2 })
  ]
}
const ORDER = ['alpha', 'gamma', 'beta', 'eta', 'delta', 'epsilon', 'zeta', 'theta']
export const priority: Snapshot = { ...ordered, schedule: schedule({ preset: 'priority', priority: ORDER }) }
export const focus: Snapshot = { ...ordered, schedule: schedule({ preset: 'focus', focus: 'alpha' }) }
export const lowered: Snapshot = { ...busy, schedule: schedule({ emulator: 3 }), slots: [{ ...busy.slots[0], set: 3 }, ...busy.slots.slice(1)] }
export const oldScripts: Snapshot = { ...busy, schedule: schedule({}, { locked: 'old-scripts' }) }

/** when "other" is heavy: four can be pulled out, so one stays in "other" */
const heavyUnits = [
  unit('chat', 'Iota', [item('agent', 'claude', 0.1, 290, 18)]),
  other('mac', '맥', [item('other', '맥 내부·금방 끝난 작업', 2.1, 0, 0, { count: 0 }), item('other', 'WindowServer', 0.5, 900, 4320)]),
  other('orca', 'Orca', [item('other', 'Orca', 0.6, 1434, 362)]),
  other('apps', '다른 앱', [item('other', 'Browser', 1.7, 4000, 1000, { count: 12 }), item('other', 'Mail', 0.1, 500, 1000, { count: 3 }), item('other', '나머지 20개', 0.1, 300, 1000, { count: 20 })]),
  { ...unit('unknown', '주인 모름', [item('simulator', 'iPhone SE 시뮬레이터', 1.2, 2200, 134), item('build', 'Gradle 데몬', 1.1, 700, 60)]), id: 'unknown' }
]
export const heavyEtc: Snapshot = {
  ...busy,
  cpu: { used: 12, unassigned: 2.1, busy: true },
  groups: [
    ...busy.groups.filter((g) => g.id !== 'etc').map((g) => (g.id === 'bot:beta' ? { ...g, cpu: 0.7, units: g.units.slice(0, 1) } : g.id === 'bot:alpha' ? { ...g, cpu: 1 } : g)),
    group('etc', heavyUnits.reduce((n, u) => n + u.cpu, 0), heavyUnits.reduce((n, u) => n + u.memory, 0) / GB, 6, heavyUnits)
  ]
}

/** everything but GPU and ps was read */
/** somewhere other than macOS: the empty snapshot of a worker that read nothing (elsewhere in collect.ts) */
export const notMac: Snapshot = {
  ...idle, platform: 'linux', repos: 0, cpu: null, memory: null, gpu: null, groups: [], owners: [], heavyWork: null, hasWaitLog: false, waitLogSince: null,
  waiting: [], jobs: [], errors: [], slots: idle.slots.map((x) => ({ ...x, users: null }))
}
/** a Mac with no project in Orca */
export const noRepos: Snapshot = { ...idle, repos: 0 }
/** a Mac without the check tool */
export const noTools: Snapshot = { ...idle, hasWaitLog: false, setup: { ...idle.setup, tools: 'missing', hook: 'off' }, schedule: schedule({}, { locked: 'missing', installed: false }) }
export const partial: Snapshot = { ...busy, gpu: null, errors: [{ source: 'GPU', message: '5초 안에 답이 없음' }] }

const wait = (id: string, totalMinutes: number, maxMinutes: number, count: number): WaitSummary => ({ bot: bot(id), totalMinutes, maxMinutes, count })
export const waits: Record<1 | 3 | 7, WaitSummary[]> = {
  1: [wait('alpha', 72, 31, 6), wait('gamma', 38, 12, 5), wait('beta', 21, 9, 4), wait('eta', 9, 5, 2), wait('delta', 3, 3, 1)],
  3: [wait('alpha', 205, 48, 17), wait('gamma', 131, 26, 14), wait('beta', 66, 19, 11)],
  7: [wait('alpha', 412, 52, 38), wait('gamma', 268, 31, 29), wait('beta', 150, 22, 24)]
}

// ── Control buttons (example values of the control mock-up) ─────────

const LOOP = '로그인 화면 고치기'
export const KEYS = {
  script: { unit: LOOP, kind: 'other', name: 'app/job' },
  emulator: { unit: LOOP, kind: 'emulator', name: 'Pixel 8 에뮬레이터' },
  gradle: { unit: LOOP, kind: 'build', name: 'Gradle 빌드' },
  worker: { unit: LOOP, kind: 'agent', name: 'claude' }
} satisfies Record<string, ControlKey>

const row = (name: string, count: number, cpu: number, depth: 0 | 1 = 0, minutes = 272): ControlRow => ({ name, count, cpu, startedAt: AT - minutes * MIN, depth })
const look = (key: ControlKey, more: Partial<ControlView> = {}): ControlView => ({
  key, seen: '4021:1796174280.000000', bot: bot('beta'), unitName: LOOP,
  rows: [row('app/job', 1, 0.2), row('app/job', 4, 2.9, 1)], actions: ['pause', 'lower', 'stop'], block: null, worker: null, ...more
})
export const looks = {
  script: look(KEYS.script),
  paused: look(KEYS.script, { actions: ['resume', 'stop'] }),
  lowered: look(KEYS.script, { actions: ['pause', 'restore', 'stop'] }),
  leftover: look(KEYS.script, { actions: ['kill'], rows: [row('app/job', 2, 1.4)] }),
  emulator: look(KEYS.emulator, { actions: ['lower', 'stop'], rows: [row('Pixel 8 에뮬레이터', 1, 0.6, 0, 65)] }),
  gradle: look(KEYS.gradle, { actions: ['stop'], rows: [row('Gradle 빌드', 1, 0.1, 0, 6)] }),
  worker: look(KEYS.worker, { actions: [], block: 'agent', worker: { dispatch: 'ctx_0a1b2c3d4e5f' }, rows: [row('claude', 1, 0.3, 0, 281)] })
}

/** a snapshot changing only the rows of the "fix the login screen" unit */
const withItems = (change: (items: Item[]) => Item[], more: Partial<Snapshot> = {}): Snapshot => ({
  ...busy,
  groups: busy.groups.map((g) => (g.id !== 'bot:beta' ? g : { ...g, units: g.units.map((u) => (u.id === LOOP ? { ...u, items: change(u.items) } : u)) })),
  ...more
})
export const withGradle = withItems((items) => [...items, item('build', 'Gradle 빌드', 0.1, 190, 6)])
const record: Held = { id: 'pause-example-1', action: 'pause', bot: bot('beta'), name: 'app/job', key: KEYS.script, since: AT - 12 * MIN, memory: 1126 * 1024 ** 2 }
const poc = (more: Partial<Item>) => (items: Item[]) => items.map((i) => (i.name === 'app/job' ? { ...i, ...more } : i))
export const paused = withItems(poc({ held: 'pause', cpu: 0, yielding: false }), { held: [record] })
export const slowed = withItems(poc({ held: 'lower', yielding: false }), { held: [{ ...record, id: 'lower-example-1', action: 'lower' }] })
