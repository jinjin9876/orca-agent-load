// Builds the screen HTML of many states at once, to show the Korean screens did not change while text moved into keys.
// golden-ko.json keeps only the sha256 of each state's HTML (compared by src/panel/golden.test.ts).
import type { Lang } from '../i18n'
import type { SetupAction, SetupPlan, SetupState, Snapshot } from '../protocol'
import { askDialog, noControls, type ControlState } from '../panel/controls'
import { noHeavy } from '../panel/heavy'
import { HELP, noHelp } from '../panel/help'
import { noLang } from '../panel/lang'
import { noOrder } from '../panel/plan'
import { noSetup } from '../panel/setup'
import { view, type Days, type Metric, type State, type Tab } from '../panel/view'
import { AT, busy, focus, heavyEtc, idle, looks, lowered, noRepos, noTools, notMac, oldScripts, ordered, partial, paused, priority, slowed, waits, withGradle, KEYS } from './screens'

const SNAPSHOTS: Record<string, Snapshot> = { busy, idle, partial, ordered, priority, focus, lowered, oldScripts, heavyEtc, paused, slowed, withGradle }

const base = (lang: Lang, more: Partial<State>): State => ({
  lang, now: AT + 3000, tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false,
  ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})

const SETUP: Record<string, Partial<SetupState>> = {
  missing: { tools: 'missing', hook: 'off' },
  manual: { tools: 'manual', hook: 'off' },
  outdated: { tools: 'outdated', hook: 'on' },
  modified: { tools: 'modified', hook: 'changed' },
  partial: { tools: 'partial', hook: 'off', removing: true },
  current: { tools: 'current', hook: 'on' },
  currentOff: { tools: 'current', hook: 'off', later: true, restores: true },
  noClaude: { tools: 'current', hook: 'no-claude' }
}
const PLAN: SetupPlan = { action: 'install', steps: ['첫째 단계', '둘째 단계'], warnings: ['주의 하나'], key: 'k1', restores: true }
const ACTIONS: SetupAction[] = ['install', 'hook-on', 'hook-off', 'remove']

/** State name → that screen's HTML. Changing only lang draws the same states in another language. */
export function golden(lang: Lang): Record<string, string> {
  // Time text (14:03:21) follows the Mac's time zone. Fix the zone so it is the same wherever this runs.
  const zone = process.env.TZ
  process.env.TZ = 'Asia/Seoul'
  try {
    return render(lang)
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
}

function render(lang: Lang): Record<string, string> {
  const out: Record<string, string> = {}
  const put = (name: string, more: Partial<State>) => {
    out[name] = view(base(lang, more)).text
  }
  for (const [name, snapshot] of Object.entries(SNAPSHOTS)) {
    const ids = [...snapshot.groups.map((g) => g.id), 'etc']
    for (const metric of ['cpu', 'memory', 'gpu'] as Metric[]) {
      put(`${name}/now/${metric}`, { snapshot, metric })
      put(`${name}/now/${metric}/open`, { snapshot, metric, open: ids })
    }
    for (const days of [1, 3, 7] as Days[]) put(`${name}/wait/${days}`, { snapshot, tab: 'wait', days, waits: { days, list: waits[days] } })
    put(`${name}/work`, { snapshot, tab: 'work', openJobs: snapshot.jobs.map((j) => j.id) })
    for (const filter of ['working', 'waiting'] as const) put(`${name}/work/${filter}`, { snapshot, tab: 'work', filter })
  }
  put('failed', { snapshot: null, failed: '시간 안에 답이 없음' })
  put('failed/with-snapshot', { failed: '오류 unavailable', failingSince: { '': AT - 130_000, GPU: AT - 3_700_000 } })
  put('waits/failed', { tab: 'wait', waitsFailed: true })
  put('waits/loading', { tab: 'wait', waits: null })
  put('waits/empty', { tab: 'wait', waits: { days: 1, list: [] } })
  put('history', { history: Array.from({ length: 30 }, (_, i) => ({ cpu: i % 7, gpu: i % 50, memory: 1e10 + i * 1e8 })) })
  put('draft', { tab: 'wait', draft: { now: { emulator: 3, build: 3, quick: 1, auto: true }, was: { emulator: 2, build: 3, quick: 1, auto: true } } })
  put('saveError/order', { tab: 'wait', saveError: { at: 'order', text: '저장하지 못했어요' } })
  put('saveError/slots', { tab: 'wait', saveError: { at: 'slots', text: '저장하지 못했어요' }, draft: { now: { emulator: 3, build: 3, quick: 1, auto: true }, was: { emulator: 2, build: 3, quick: 1, auto: true } } })
  for (const [name, setup] of Object.entries(SETUP)) {
    put(`setup/${name}`, { tab: 'wait', snapshot: { ...busy, setup: { ...busy.setup, ...setup } } })
    for (const action of ACTIONS) {
      put(`setup/${name}/ask-${action}`, { tab: 'wait', snapshot: { ...busy, setup: { ...busy.setup, ...setup } }, setupAsk: { action, plan: { ...PLAN, action } } })
    }
    put(`setup/${name}/checking`, { tab: 'wait', snapshot: { ...busy, setup: { ...busy.setup, ...setup } }, setupAsk: { action: 'install', plan: null } })
    put(`setup/${name}/doing`, { tab: 'wait', snapshot: { ...busy, setup: { ...busy.setup, ...setup } }, setupDoing: 'install', setupAsk: { action: 'install', plan: PLAN } })
    put(`setup/${name}/note-ok`, { tab: 'wait', snapshot: { ...busy, setup: { ...busy.setup, ...setup } }, setupNote: { text: '켰어요.', ok: true } })
    put(`setup/${name}/note-bad`, { tab: 'wait', snapshot: { ...busy, setup: { ...busy.setup, ...setup } }, setupNote: { text: '하지 못했어요.', ok: false } })
  }
  for (const key of Object.keys(HELP)) {
    for (const tab of ['now', 'wait', 'work'] as Tab[]) put(`help/${key}/${tab}`, { tab, tip: { key, pinned: key.length % 2 === 0 } })
  }
  put('order/open', { tab: 'wait', snapshot: ordered, orderOpen: true })
  put('order/open/more', { tab: 'wait', snapshot: priority, orderOpen: true, orderMore: ['current', 'fifo', 'short', 'rotate', 'priority', 'focus'] })
  put('order/focus', { tab: 'wait', snapshot: focus, orderOpen: true, orderMore: ['focus'] })
  // controls: the buttons of an open row, the confirmation box, the notes at the top
  for (const [name, view] of Object.entries(looks)) {
    const controls: ControlState = { ...noControls, picked: view.key, look: view }
    put(`control/${name}`, { snapshot: busy, open: ['bot:beta'], ...controls })
    put(`control/${name}/doing`, { snapshot: busy, open: ['bot:beta'], ...controls, doing: { key: view.key, action: 'stop' } })
    put(`control/${name}/error`, { snapshot: busy, open: ['bot:beta'], ...controls, controlError: { at: 'row', text: '멈추지 못했어요' } })
    put(`control/${name}/ok`, { snapshot: busy, open: ['bot:beta'], ...controls, controlError: { at: 'row', text: '워커를 껐어요', ok: true } })
    for (const what of ['stop', 'kill', 'worker'] as const) {
      put(`control/${name}/ask-${what}`, { snapshot: busy, open: ['bot:beta'], ...controls, ask: { what, view, at: AT, agent: '일하는 중' } })
    }
  }
  put('control/checking', { open: ['bot:beta'], picked: KEYS.script, look: null })
  put('held/pause', { snapshot: paused, open: ['bot:beta'] })
  put('held/lower', { snapshot: slowed, open: ['bot:beta'] })
  put('held/error', { snapshot: paused, controlError: { at: 'held', text: '이어서 하지 못했어요' } })
  put('held/ended', { snapshot: busy, ended: paused.held })
  put('held/doing', { snapshot: paused, doing: { key: null, action: 'resume' } })
  // the first-run hint line: not macOS (all tabs), no projects, no check tool, no jobs (distinct from empty by filtering),
  // remove first
  for (const tab of ['now', 'wait', 'work'] as Tab[]) put(`onboard/notMac/${tab}`, { snapshot: notMac, tab })
  put('onboard/noRepos', { snapshot: noRepos })
  put('onboard/noRepos/oneBot', { snapshot: { ...noRepos, groups: idle.groups.filter((g) => g.id === 'etc') } })
  put('onboard/noTools/wait', { snapshot: noTools, tab: 'wait' })
  put('onboard/noTools/withLog', { snapshot: { ...noTools, hasWaitLog: true }, tab: 'wait' })
  put('onboard/noJobs/work', { snapshot: idle, tab: 'work' })
  put('onboard/noJobs/filtered', { snapshot: { ...busy, jobs: busy.jobs.filter((j) => j.state === 'working') }, tab: 'work', filter: 'waiting' })
  put('onboard/noJobs/unread', { snapshot: { ...idle, errors: [{ source: 'Orca 작업', message: '5초 안에 답이 없음' }] }, tab: 'work' })
  put('onboard/removeFirst', { snapshot: busy, tab: 'wait' })
  put('onboard/removeFirst/off', { snapshot: { ...busy, setup: { ...busy.setup, hook: 'off' } }, tab: 'wait' })
  // the confirmation box on its own (so all its text shows in one place)
  for (const [name, v] of Object.entries(looks)) {
    for (const what of ['stop', 'kill', 'worker'] as const) {
      const s = base(lang, { snapshot: busy, ...noControls, picked: v.key, look: v, ask: { what, view: v, at: AT, agent: null } })
      out[`dialog/${name}/${what}`] = askDialog(s)?.text ?? ''
    }
  }
  return out
}
