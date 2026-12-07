import { HEAVY } from '../config'
import { assert, test } from 'orca/testing'
import { busy, heavyEtc } from '../fixtures/screens'
import type { Group, Item, Unit } from '../protocol'
import { bundles, liftHeavy, noHeavy, resumeHeavy, watchHeavy, type HeavyState } from './heavy'
import { useLang } from './tr'

const item = (name: string, cpu: number, gb = 0): Item => ({ kind: 'other', name, cpu, memory: gb * 1024 ** 3, gpu: 0, count: 1, startedAt: 0, yielding: false, guess: false })
/** "other" with the given CPU per app */
function etc(apps: Record<string, number>): Group {
  const items = Object.entries(apps).map(([name, cpu]) => item(name, cpu))
  const cpu = items.reduce((n, i) => n + i.cpu, 0)
  const unit: Unit = { id: 'apps', section: 'other', name: '다른 앱', state: null, doing: null, items, cpu, memory: 0, gpu: 0 }
  return { id: 'etc', name: '기타', cpu, memory: 0, gpu: 0, units: [unit] }
}
/** app names pulled out after reading [seconds, CPU per app] in turn */
function play(steps: [number, Record<string, number>][], from: HeavyState = noHeavy) {
  let state = from
  const out = steps.map(([s, apps]) => {
    state = watchHeavy(state, etc(apps), s * 1000)
    return state.shown.cpu.map((id) => id.split('/')[2]).join(',')
  })
  return { out, state }
}

test('pulled out only after lasting over 10 seconds, put back only after 30 seconds below half', () => {
  useLang('ko')
  assert.deepEqual(play([[0, { A: 1 }], [3, { A: 2 }], [6, { A: 1 }], [9, { A: 1 }], [12, { A: 1 }]]).out, ['', '', '', '', 'A'])
  // a brief dip starts the count again
  assert.deepEqual(play([[0, { A: 2 }], [6, { A: 0.9 }], [9, { A: 2 }], [15, { A: 2 }], [19, { A: 2 }]]).out, ['', '', '', '', 'A'])
  const up = play([[0, { A: 2 }], [12, { A: 2 }]]).state
  // moving around half (0.5) keeps it as it is
  assert.deepEqual(play([[15, { A: 0.4 }], [30, { A: 0.4 }], [42, { A: 0.5 }], [45, { A: 0.1 }], [72, { A: 0.1 }], [75, { A: 0.1 }]], up).out, ['A', 'A', 'A', 'A', 'A', ''])
})

test('with a long refresh interval two reads decide', () => {
  useLang('ko')
  for (const every of [10, 30, 60, 3600]) {
    assert.deepEqual(play([[0, { A: 2 }], [every, { A: 2 }]]).out, ['', 'A'], `${every} s`)
  }
  const up = play([[0, { A: 2 }], [60, { A: 2 }]]).state
  assert.deepEqual(play([[120, { A: 0 }], [180, { A: 0 }]], up).out, ['A', ''])
  // at a 1-second interval, rapid refreshes do not pull out before the time has passed
  assert.deepEqual(play([[0, { A: 2 }], [0.5, { A: 2 }], [1, { A: 2 }]]).out, ['', '', ''])
})

test('at most three rows, largest first; similar ones do not swap places', () => {
  useLang('ko')
  const all = { A: 5, B: 4, C: 2, D: 1.9, E: 0.5 }
  const { out, state } = play([[0, all], [12, all]])
  assert.equal(out[1], 'A,B,C')
  assert.equal(HEAVY.max, 3)
  assert.deepEqual(play([[15, { ...all, D: 2.2 }], [18, { ...all, D: 2.9 }], [21, { ...all, D: 3.1 }]], state).out, ['A,B,C', 'A,B,C', 'A,B,D'])
  // when one ends the next moves up
  assert.equal(play([[15, { A: 5, B: 4, D: 1.9 }]], state).out[0], 'A,B,D')
})

test('a row stays 30 seconds even if it shrinks into the fold or ends', () => {
  useLang('ko')
  const { state } = play([[0, { A: 2 }], [12, { A: 2 }]])
  const { out, state: later } = play([[15, {}], [18, { A: 2 }], [21, {}], [48, {}], [51, {}]], state)
  assert.deepEqual(out, ['A', 'A', 'A', 'A', ''])
  assert.equal(later.known.size, 0)
  const rows = liftHeavy([etc({})], state.shown.cpu, 'cpu', state.known)
  assert.deepEqual(rows.map((r) => [r.name, r.about, r.cpu]), [['A', '앱', 0], ['기타', undefined, 0]])
})

test('time spent hidden does not count as lasting, and pulled-out rows stay', () => {
  useLang('ko')
  const { state } = play([[0, { A: 2 }], [12, { A: 2, B: 2 }]])
  const back = resumeHeavy(state)
  assert.deepEqual(play([[4000, { A: 0.1, B: 2 }], [4003, { A: 0.1, B: 2 }]], back).out, ['A', 'A'])
})

test('each metric is judged separately, and an unread metric keeps its state', () => {
  useLang('ko')
  const group = heavyEtc.groups.find((g) => g.id === 'etc')!
  const one = watchHeavy(watchHeavy(noHeavy, group, 0), group, 60_000)
  assert.deepEqual(one.shown.cpu, ['mac', 'apps/other/Browser', 'unknown/simulator/iPhone SE 시뮬레이터'])
  assert.deepEqual(one.shown.memory, ['apps/other/Browser', 'unknown/simulator/iPhone SE 시뮬레이터'])
  const noGpu = { ...group, gpu: null, units: group.units.map((u) => ({ ...u, gpu: null, items: u.items.map((i) => ({ ...i, gpu: null })) })) }
  const held = { ...one, shown: { ...one.shown, gpu: ['mac'] } }
  assert.deepEqual(watchHeavy(held, noGpu, 120_000).shown.gpu, ['mac'])
})

test('pulling out keeps the total, and a folded row is not a candidate', () => {
  useLang('ko')
  const total = (list: readonly Group[], key: 'cpu' | 'memory') => Math.round(list.reduce((n, g) => n + g[key], 0) * 1000)
  for (const groups of [busy.groups, heavyEtc.groups]) {
    const ids = bundles(groups.find((g) => g.id === 'etc')!).map((b) => b.id)
    for (const shown of [[], ids.slice(0, 1), ids.slice(0, 3), ids]) {
      const rows = liftHeavy(groups, shown)
      assert.equal(rows.length, groups.length + shown.length)
      for (const key of ['cpu', 'memory'] as const) assert.equal(total(rows, key), total(groups, key))
      assert.equal(rows.at(-1)!.id, 'etc')
    }
  }
  assert.ok(!bundles(heavyEtc.groups.at(-1)!).some((b) => b.name.startsWith('나머지')))
})
