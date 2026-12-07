// Size measuring tests with a fake du and a fake clock only: no real folder is measured.
import { assert, test } from 'orca/testing'
import type { Runner } from '../discover'
import { ReadFailure } from '../read'
import { MEASURE_LIMITS, measure, parseDu } from './size'

const timeout = () => new ReadFailure('err.read.timeout', { n: 20 })
async function all(gen: AsyncIterable<{ id: string; bytes: number | null }>) {
  const out: { id: string; bytes: number | null }[] = []
  for await (const item of gen) out.push(item)
  return out
}
const items = (...names: string[]) => names.map((n) => ({ id: n, path: `/nonexistent/${n}` }))
const opts = (run: Runner, over: Partial<Parameters<typeof measure>[1]> = {}) => ({ run, signal: new AbortController().signal, ...MEASURE_LIMITS, ...over })

test('parseDu: the first line of du -sk in bytes; broken, negative, fractional or empty is null, 0 is 0', () => {
  assert.equal(parseDu('123\t/x\n'), 123 * 1024)
  assert.equal(parseDu('0\t/x\n'), 0)
  assert.equal(parseDu('7 /x'), 7 * 1024)
  assert.equal(parseDu('5\t/a\n9\t/b\n'), 5 * 1024) // first line only
  for (const bad of ['', '\n', 'abc', '-5\t/x', '12.5\t/x', '1e3\t/x', '12', ' 12\t/x', 'x12\t/x', '99999999999999999999\t/x', '9007199254740991\t/x'])
    assert.equal(parseDu(bad), null, JSON.stringify(bad))
})

test('measure: calls du per item with fixed arguments and a 20-second limit, yielding in order', async () => {
  const seen: { file: string; args: readonly string[]; ms: number | undefined }[] = []
  const run: Runner = async (file, args, ms) => {
    seen.push({ file, args, ms })
    return `${args[2].length}\t${args[2]}\n`
  }
  const out = await all(measure(items('a', 'bb'), opts(run)))
  assert.deepEqual(out, [{ id: 'a', bytes: 'nonexistent/a'.length * 1024 + 1024 }, { id: 'bb', bytes: ('nonexistent/bb'.length + 1) * 1024 }])
  assert.deepEqual(seen.map((s) => [s.file, s.args[0], s.args[1], s.ms]), [['/usr/bin/du', '-sk', '-x', 20_000], ['/usr/bin/du', '-sk', '-x', 20_000]])
})

test('measure: broken output, failure or over 20 seconds makes only that item null and the next ones are measured', async () => {
  const answers: (string | Error)[] = ['garbage', timeout(), new ReadFailure('err.read.exitCode', { code: 1 }), '-3\t/x', '5\t/x']
  const run: Runner = async () => {
    const answer = answers.shift()!
    if (answer instanceof Error) throw answer
    return answer
  }
  const out = await all(measure(items('a', 'b', 'c', 'd', 'e'), opts(run)))
  assert.deepEqual(out.map((o) => o.bytes), [null, null, null, null, 5 * 1024])
})

test('measure: 0 bytes is 0 (different from not measured)', async () => {
  assert.deepEqual(await all(measure(items('a'), opts(async () => '0\t/x\n'))), [{ id: 'a', bytes: 0 }])
})

test('measure: past 3 minutes in all, remaining items are null without calling du', async () => {
  let clock = 0
  let calls = 0
  const run: Runner = async () => {
    calls++
    clock += 100_000 // say each takes 100 seconds
    return '1\t/x\n'
  }
  const out = await all(measure(items('a', 'b', 'c', 'd'), opts(run, { now: () => clock })))
  assert.deepEqual(out.map((o) => o.bytes), [1024, 1024, null, null])
  assert.equal(calls, 2)
})

test('measure: one item\'s limit never exceeds the time left overall', async () => {
  let clock = 0
  const limits: (number | undefined)[] = []
  const run: Runner = async (_f, _a, ms) => {
    limits.push(ms)
    clock += 170_000
    return '1\t/x\n'
  }
  await all(measure(items('a', 'b'), opts(run, { now: () => clock })))
  assert.deepEqual(limits, [20_000, 10_000])
})

test('measure: a path that is not absolute or looks odd is null without calling du', async () => {
  let calls = 0
  const run: Runner = async () => (calls++, '1\t/x\n')
  const bad = ['', 'relative', '-x', '~', '/a\nb', '/a\0b', 7 as unknown as string].map((path, i) => ({ id: `i${i}`, path }))
  const out = await all(measure(bad, opts(run)))
  assert.ok(out.every((o) => o.bytes === null))
  assert.equal(out.length, bad.length)
  assert.equal(calls, 0)
})

test('measure: a stop signal ends at once without waiting for the current one', async () => {
  const controller = new AbortController()
  const run: Runner = () => new Promise(() => {}) // a du that never ends
  const started = Date.now()
  const pending = all(measure(items('a', 'b'), { ...opts(run), signal: controller.signal }))
  setTimeout(() => controller.abort(), 20)
  assert.deepEqual(await pending, [])
  assert.ok(Date.now() - started < 2000)
  // if already aborted, nothing is called
  let calls = 0
  const out = await all(measure(items('a'), { ...opts(async () => (calls++, '1\t/x\n')), signal: controller.signal }))
  assert.deepEqual(out, [])
  assert.equal(calls, 0)
})

test('measure: aborting after the first item does not yield the second', async () => {
  const controller = new AbortController()
  const run: Runner = async () => '2\t/x\n'
  const out: { id: string; bytes: number | null }[] = []
  for await (const item of measure(items('a', 'b', 'c'), { ...opts(run), signal: controller.signal })) {
    out.push(item)
    controller.abort()
  }
  assert.deepEqual(out, [{ id: 'a', bytes: 2048 }])
})

test('measure: no items yields nothing', async () => {
  assert.deepEqual(await all(measure([], opts(async () => ''))), [])
})
