// The panel draws bots and projects from owners in the snapshot, not from config: colour variables, folding rows, priority list.
import { assert, test } from 'orca/testing'
import { AT, busy, priority, focus as focusSnapshot, waits } from '../fixtures/screens'
import type { Group, OwnerView, Snapshot } from '../protocol'
import { noControls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { noLang } from './lang'
import { noOrder } from './plan'
import { botColors, color, useOwners } from './parts'
import { noSetup } from './setup'
import { view, type State } from './view'

const GB = 1024 ** 3
const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT + 3000, tab: 'now', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy, snapshot: busy, failed: null,
  failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false, ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const html = (more?: Partial<State>) => view(state(more)).text
const text = (more?: Partial<State>) => html(more).replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|')

const owner = (key: OwnerView['key'], name: string, hue: number, folder?: string): OwnerView => ({
  key, name, kind: key.startsWith('bot:') ? 'bot' : key === 'etc' ? 'etc' : 'repo', color: { dark: `#${hue.toString(16).padStart(2, '0')}aa55`, light: `#${hue.toString(16).padStart(2, '0')}5522` },
  ...(folder && { folder })
})
const ETC_VIEW = owner('etc', '기타', 0x6e)
const row = (id: string, name: string, cpu: number, gb = 1, gpu: number | null = 0): Group => ({
  id, name, cpu, memory: gb * GB, gpu,
  units: [{ id: `/w/${id}`, section: 'worker', name: `${name} 작업`, state: 'working', doing: null, cpu, memory: gb * GB, gpu, items: [] }]
})
/** a snapshot with n owners: owner i uses (n - i) * 0.1 CPU and i GB of memory */
function many(n: number, ids: (i: number) => OwnerView['key'] = (i) => `repo:p${i}`): Snapshot {
  const owners = Array.from({ length: n }, (_, i) => owner(ids(i), `프로젝트${i}`, 16 + i))
  return {
    ...busy,
    owners: [...owners, ETC_VIEW],
    groups: [...owners.map((o, i) => row(o.key, o.name, (n - i) / 10, i)), { ...row('etc', '기타', 0.5, 2), units: [] }],
    jobs: [], waiting: [], slots: [], heavyWork: null
  }
}
const names = (out: string) => [...out.matchAll(/data-k="row:([^"]+)"/g)].map((m) => m[1])

test('colour variable names replace the : of keys to be valid CSS names, producing dark and light values at once', () => {
  const owners = [owner('bot:alpha', 'Alpha', 0x33), owner('repo:r a/b', '공백 있는 이름', 0x44), ETC_VIEW]
  const css = botColors(owners)
  assert.equal(css, ':root{--b-bot_3aalpha:#33aa55;--b-repo_3ar_20a_2fb:#44aa55;--b-etc:#6eaa55}:root.light{--b-bot_3aalpha:#335522;--b-repo_3ar_20a_2fb:#445522;--b-etc:#6e5522}')
  // every variable name uses only characters valid in CSS names
  for (const [, name] of css.matchAll(/--b-([^:]+):/g)) assert.match(name, /^[A-Za-z0-9_-]+$/)
  // "other" always exists even if not in owners (grey as now)
  assert.ok(botColors([]).includes('--b-etc:#6e6e6e') && botColors([]).includes('--b-etc:#b0b0b0'))
})

test('colour: a known owner has its own, unknown keys and pulled-out rows use "other"', () => {
  useOwners([owner('bot:alpha', 'Alpha', 0x33), ETC_VIEW])
  assert.equal(color('bot:alpha'), '--c:var(--b-bot_3aalpha)')
  assert.equal(color('etc'), '--c:var(--b-etc)')
  assert.equal(color('heavy:apps/other/Browser'), '--c:var(--b-etc)')
  assert.equal(color('bot:nobody'), '--c:var(--b-etc)')
  useOwners([])
  assert.equal(color('bot:alpha'), '--c:var(--b-etc)')
})

test('row and dot colours come from owners of the snapshot', () => {
  const out = html({ snapshot: many(3), open: [] })
  assert.match(out, /data-k="group:repo:p0" class="" style="--c:var\(--b-repo_3ap0\)"/)
  assert.match(out, /data-k="group:etc"[^>]*style="--c:var\(--b-etc\)"/)
  // Without owners (an old worker does not send them) everything is "other" and draws without errors, the order box too.
  const { owners: _gone, ...old } = many(3)
  assert.match(html({ snapshot: old as Snapshot }), /data-k="group:repo:p0" class="" style="--c:var\(--b-etc\)"/)
  assert.ok(html({ snapshot: { ...old, schedule: { ...priority.schedule } } as Snapshot, tab: 'wait' }).includes('data-k="order"'))
  assert.ok(html({ snapshot: { ...old, schedule: { ...focusSnapshot.schedule } } as Snapshot, tab: 'wait' }).includes('data-k="focus"'))
  assert.match(html({ snapshot: { ...many(3), owners: [] } }), /data-k="group:repo:p0" class="" style="--c:var\(--b-etc\)"/)
})

test('up to 8 owners all show; from 9, the 8 largest plus one folded row', () => {
  assert.deepEqual(names(html({ snapshot: many(8) })).length, 9)
  assert.ok(!text({ snapshot: many(8) }).includes('그 밖의 프로젝트'))
  const out = html({ snapshot: many(9) })
  // by CPU: p0 (0.9) … p7 (0.2) are rows and p8 (0.1) folds. "Other" is always last.
  assert.deepEqual(names(out), ['repo:p0', 'repo:p1', 'repo:p2', 'repo:p3', 'repo:p4', 'repo:p5', 'repo:p6', 'repo:p7', 'fold', 'etc'])
  assert.ok(text({ snapshot: many(9) }).includes('|그 밖의 프로젝트 1개|'))
  assert.ok(text({ snapshot: many(12) }).includes('|그 밖의 프로젝트 4개|'))
  assert.ok(text({ snapshot: many(9), lang: 'en' }).includes('|1 other project|'))
  assert.ok(text({ snapshot: many(11), lang: 'en' }).includes('|3 other projects|'))
})

test('folding follows the chosen metric: by memory the smallest memory folds', () => {
  const out = html({ snapshot: many(10), metric: 'memory' })
  // memory is i GB, so p9, p8, … p2 are rows and p0, p1 fold
  assert.deepEqual(names(out), ['repo:p9', 'repo:p8', 'repo:p7', 'repo:p6', 'repo:p5', 'repo:p4', 'repo:p3', 'repo:p2', 'fold', 'etc'])
  assert.ok(text({ snapshot: many(10), metric: 'memory' }).includes('|그 밖의 프로젝트 2개|'))
})

test('folded row: totals are unchanged, and expanding shows all units of the folded owners', () => {
  const snap = many(11)
  const out = text({ snapshot: snap, open: ['fold'] })
  const folded = out.slice(out.indexOf('그 밖의 프로젝트 3개'))
  for (const name of ['프로젝트8 작업', '프로젝트9 작업', '프로젝트10 작업']) assert.ok(folded.includes(name), name)
  // rows lose no share: the folded value = the sum of the folded owners (0.3 + 0.2 + 0.1 = 0.6 cores)
  assert.ok(folded.includes('|0.6코어|'), folded.slice(0, 200))
  // the whole-Mac bar also counts the folded row as one segment
  assert.ok(html({ snapshot: snap }).includes('data-k="part:fold"'))
})

test('"other" and rows pulled out of it do not count among the 8', () => {
  const snap = many(8)
  const lifted = { ...noHeavy, shown: { ...noHeavy.shown, cpu: ['mac'] }, known: new Map() }
  const withEtcUnits: Snapshot = { ...snap, groups: snap.groups.map((g) => (g.id === 'etc' ? { ...g, units: [{ id: 'mac', section: 'other' as const, name: '맥', state: null, doing: null, cpu: 0.4, memory: 0, gpu: 0, items: [{ kind: 'other' as const, name: '맥 내부·금방 끝난 작업', count: 0, cpu: 0.4, memory: 0, gpu: 0, startedAt: AT, yielding: false, guess: false }] }] } : g)) }
  const out = html({ snapshot: withEtcUnits, heavy: lifted })
  assert.ok(!out.includes('data-k="row:fold"'))
  assert.ok(out.includes('data-k="row:heavy:mac"'))
})

test('if an owner\'s GPU is unread, the folded row is unknown too', () => {
  const snap = many(10)
  const unread: Snapshot = { ...snap, groups: snap.groups.map((g) => (g.id === 'repo:p9' ? { ...g, gpu: null } : g)) }
  assert.ok(text({ snapshot: unread, metric: 'gpu' }).includes('그 밖의 프로젝트 2개|'))
})

test('priority and focus lists are drawn from bots (folder names) in owners', () => {
  const owners = [owner('bot:u-1', '첫째 봇', 0x11, 'alpha'), owner('bot:u-2', '둘째 봇', 0x22, 'beta'), owner('bot:u-3', '셋째 봇', 0x33, 'gamma'), owner('repo:r1', '프로젝트', 0x44), ETC_VIEW]
  const snap = (settings: Partial<Snapshot['schedule']['settings']>): Snapshot => ({
    ...priority, owners, schedule: { ...priority.schedule, settings: { ...priority.schedule.settings, ...settings } }
  })
  const ranks = (more: Partial<State>) => html({ tab: 'wait', orderOpen: false, ...more }).match(/<ol class="ranks"[\s\S]*?<\/ol>/)?.[0] ?? ''
  const out = ranks({ snapshot: snap({ preset: 'priority', priority: ['gamma', 'ghost'] }) })
  // The chosen order first, then bots not yet in it in owners order. Projects are not bots and are not listed.
  // An unknown name in the chosen order (ghost) is not removed but shown by name in the "other" colour.
  assert.deepEqual([...out.matchAll(/data-k="rank:([^"]+)"/g)].map((m) => m[1]), ['gamma', 'ghost', 'alpha', 'beta'])
  assert.match(out, /data-k="rank:ghost"[^>]*>(?:(?!<\/li>)[\s\S])*--b-etc/)
  assert.match(out, /첫째 봇/)
  assert.match(out, /style="--c:var\(--b-bot_3au-2\)"/)
  // with no bot the list is empty
  assert.deepEqual([...ranks({ snapshot: { ...snap({ preset: 'priority', priority: [] }), owners: [ETC_VIEW] } }).matchAll(/data-k="rank:/g)], [])
  // focus: the chooser holds every bot in owners order
  const pick = html({ tab: 'wait', snapshot: { ...snap({ preset: 'focus', focus: 'beta' }), owners, schedule: { ...focusSnapshot.schedule, settings: { ...focusSnapshot.schedule.settings, focus: 'beta' } } } })
  const select = pick.match(/<select class="pick wide" data-k="focus"[\s\S]*?<\/select>/)?.[0] ?? ''
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]), ['alpha', 'beta', 'gamma'])
  assert.ok(pick.includes('둘째 봇'))
})
