import { readFile } from 'node:fs/promises'
import { assert, test } from 'orca/testing'
import { episodes, firstRecordTime, parseLog, quickUsers, simulatorProject, totals, waitingNow, type LogRow } from './waits'

const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const row = (t: number, kind: string, result: string, project: string, pid = 1): LogRow => ({ t, kind, result, project, pid })

test('gives the same result as wait_report.py', async () => {
  // fixtures/wait_report.txt is the output of wait_report.py fed the same sample (fixtures/history.log); in English.
  const rows = parseLog(await fixture('history.log'))
  const list = episodes(rows)
  const report = (await fixture('wait_report.txt')).split('\n')
  assert.equal(`${rows.length} records, ${list.length} waits`, report[0])
  const expected = report.filter((l) => / cut in on \d+ times, \d+ ended without a slot/.test(l)).sort()
  const sums = totals(list, (e) => `${e.project} ${e.kind}`)
  const mine = [...sums].map(([key, s]) => {
    const group = list.filter((e) => `${e.project} ${e.kind}` === key)
    // wait_report.py drops the part below a minute each time before adding. That differs from the panel's totals, so count the
    // same way here.
    const minutes = group.map((e) => Math.floor((e.end - e.start) / 60))
    const long = group.filter((e) => Math.floor((e.end - e.start) / 60) >= 30).length
    const passed = group.reduce((n, e) => n + e.passed, 0)
    return `${key}: ${s.count} waits, ${minutes.reduce((a, b) => a + b, 0)} min in total, longest ${s.maxMinutes} min, ${long} over 30 min, cut in on ${passed} times, ${group.filter((e) => !e.got).length} ended without a slot`
  })
  assert.ok(expected.length > 20)
  assert.deepEqual(mine.sort(), expected)
})

/** sum of waits of a few seconds each */
const sumOf = (...seconds: number[]) => {
  const list = seconds.map((s, i) => ({ project: 'A', kind: 'build', start: i * 10_000, end: i * 10_000 + s, passed: 0, got: true }))
  const s = totals(list, (e) => e.project).get('A')!
  return [s.totalMinutes, s.maxMinutes, s.count]
}

test('waiting time is summed in seconds before dropping the part below a minute', () => {
  assert.deepEqual(sumOf(59), [0, 0, 1])
  assert.deepEqual(sumOf(60), [1, 1, 1])
  assert.deepEqual(sumOf(119), [1, 1, 1])
  assert.deepEqual(sumOf(30, 30), [1, 0, 2])
  assert.deepEqual(sumOf(30, 29), [0, 0, 2])
  assert.deepEqual(sumOf(90, 90), [3, 1, 2])
})

test('lines with missing columns or text times are not read, and reversed times are not subtracted from the total', () => {
  const line = (t: string, result: string, pid = '1') => `${t} build ${result} 1 0 0 0 A ${pid}`
  const rows = parseLog([line('1000', 'WAIT_COUNT'), '1100 build OK 1 0 0 0 A', line('-5', 'OK'), line('열시', 'OK'), line('1.5e3', 'OK'), '', line('1040', 'OK')].join('\n'))
  assert.deepEqual(rows.map((r) => r.t), [1000, 1040])
  assert.deepEqual(sumOf(-500), [0, 0, 1])
  assert.deepEqual(sumOf(90, -500), [1, 1, 2])
  // a record where the clock went back, so it was obtained before it queued
  const back = totals(episodes(parseLog([line('5000', 'WAIT_COUNT'), line('1000', 'OK')].join('\n'))), (e) => e.project).get('A')!
  assert.deepEqual([back.totalMinutes, back.maxMinutes], [0, 0])
})

test('waiting now: only records within 6 minutes or with a live check, from when they first waited', () => {
  const rows = [
    row(1000, 'build', 'WAIT_COUNT', 'A', 11), row(1300, 'build', 'WAIT_LOAD', 'A', 11),
    row(1000, 'emulator', 'WAIT_COUNT', 'B', 12), row(1100, 'emulator', 'OK', 'B', 12),
    row(1200, 'worker', 'HOLD_USAGE', 'C', 13),
    row(200, 'test', 'WAIT_COUNT', 'D', 14)
  ].sort((a, b) => a.t - b.t)
  const now = (t: number, alive: number[]) => waitingNow(rows, t, (pid) => alive.includes(pid)).map((w) => `${w.project} ${w.reason} ${w.since}`)
  assert.deepEqual(now(1400, []), ['A WAIT_LOAD 1000', 'C HOLD_USAGE 1200'])
  assert.deepEqual(now(1661, [11]), ['A WAIT_LOAD 1000'])
  assert.deepEqual(now(1661, []), [])
  assert.deepEqual(now(1400, [14]), ['D WAIT_COUNT 200', 'A WAIT_LOAD 1000', 'C HOLD_USAGE 1200'])
})

test('quick lane: in use only without an end record for the same pid and while it is alive', () => {
  const rows = [row(1, 'quick', 'OK_QUICK', 'A', 5), row(2, 'quick', 'DONE', 'A', 5), row(3, 'quick', 'OK_QUICK', 'B', 6), row(4, 'worker', 'OK_QUICK', 'C', 7)]
  assert.deepEqual(quickUsers(rows, 10, () => true), ['B'])
  assert.deepEqual(quickUsers(rows, 10, () => false), [])
  assert.deepEqual(quickUsers(rows.slice(0, 2), 10, () => true), [])
  // with several quick lanes, several users
  assert.deepEqual(quickUsers([...rows, row(5, 'quick', 'OK_QUICK', 'D', 8)], 10, () => true), ['B', 'D'])
  // a dead one without an end record is not counted even if another check reuses its pid
  assert.deepEqual(quickUsers(rows, 1000, () => true), [])
})

test('simulator owner: only when exactly one project got a slot in the 3 minutes before it booted', () => {
  const rows = [row(1000, 'emulator', 'OK', 'A'), row(1100, 'emulator', 'OK', 'A'), row(1500, 'emulator', 'OK', 'B')]
  assert.equal(simulatorProject(rows, 1150), 'A')
  assert.equal(simulatorProject([...rows, row(1140, 'emulator', 'OK', 'B')], 1150), null)
  assert.equal(simulatorProject(rows, 1400), null)
  assert.equal(simulatorProject([row(1000, 'emulator', 'OK', '-')], 1010), null)
})

test('first record time: of the 9-column lines with a project name (those parseLog reads), else null', () => {
  const line = (t: number) => `${t} build OK 1 0 0 0 A 5`
  assert.equal(firstRecordTime(`${line(30)}\n${line(20)}\n`), 30)
  assert.equal(firstRecordTime(`옛 줄 1\n5 build OK 1 0 0 0\n\n${line(40)}\n${line(10)}`), 40)
  for (const none of ['', '\n\n', '깨진 줄', '5 build OK 1 0 0 0\n', 'x build OK 1 0 0 0 A 5', '1796187600']) assert.equal(firstRecordTime(none), null, JSON.stringify(none))
  // a partly written last line (cut while reading) does not count
  assert.equal(firstRecordTime(`${line(30)}`.slice(0, -3)), null)
})
