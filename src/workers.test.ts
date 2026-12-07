// Finding and stopping workers, all with a fake run: no real worker is stopped.
import { assert, test } from 'orca/testing'
import { createWorkers, findWorker, ORCA, stopWorker } from './workers'

const HERE = 'repo::/Users/u/orca/workspaces/app/here'
const row = (dispatchId: string, more: { status?: string; verdict?: string; host?: string; workspace?: string; provider?: string } = {}) => ({
  dispatchId,
  dispatchStatus: more.status ?? 'dispatched',
  projection: {
    provider: { id: more.provider ?? 'claude' },
    liveness: { verdict: more.verdict ?? 'live' },
    host: { kind: more.host ?? 'local' },
    workspace: { id: more.workspace ?? HERE }
  }
})
const page = (workers: unknown[], nextCursor: string | null = null, scope = 'all') =>
  JSON.stringify({ ok: true, result: { workers, page: { hasMore: nextCursor !== null, nextCursor }, scope: { source: scope } } })
const stopped = (state = 'stopped', ok = true) => JSON.stringify({ ok, result: { dispatchId: 'ctx_1', state, processAction: 'closed_agent_terminal' } })
const refused = (code: string) => JSON.stringify({ ok: false, error: { code, message: 'x' } })

/** lists: answers of worker-list (in turn, the last repeats). stop: answer of worker-stop; an Error is thrown. */
function fake(lists: (string | Error)[], stop: string | Error | (() => Promise<string>) = stopped()) {
  const calls: string[][] = []
  const timeouts: (number | undefined)[] = []
  let at = 0
  const run = async (file: string, args: readonly string[], timeout?: number) => {
    assert.equal(file, ORCA)
    calls.push([...args])
    timeouts.push(timeout)
    if (args[1] === 'worker-list') {
      const answer = lists[Math.min(at++, lists.length - 1)]
      if (answer instanceof Error) throw answer
      return answer
    }
    if (typeof stop === 'function') return stop()
    if (stop instanceof Error) throw stop
    return stop
  }
  const stops = () => calls.filter((c) => c[1] === 'worker-stop')
  return { run, calls, timeouts, stops }
}
const found = (...rows: unknown[]) => findWorker(fake([page(rows)]).run, HERE, 'claude')

test('the id when exactly one worker runs in the work folder', async () => {
  const f = fake([page([row('ctx_other', { workspace: 'else' }), row('ctx_0a1b')])])
  assert.deepEqual(await findWorker(f.run, HERE, 'claude'), { dispatch: 'ctx_0a1b' })
  assert.deepEqual(f.calls, [['orchestration', 'worker-list', '--terminal-state', 'active', '--full', '--json']])
})

test('null when none, two, remote, finished, unconfirmed, not assigned or another folder', async () => {
  assert.equal(await found(), null)
  assert.equal(await found(row('ctx_1'), row('ctx_2')), null)
  assert.equal(await found(row('ctx_1', { host: 'ssh' })), null)
  assert.equal(await found(row('ctx_1', { verdict: 'exited' })), null)
  assert.equal(await found(row('ctx_1', { verdict: 'unverifiable' })), null)
  assert.equal(await found(row('ctx_1', { status: 'completed' })), null)
  assert.equal(await found(row('ctx_1', { workspace: 'else' })), null)
  assert.equal(await findWorker(fake([page([row('ctx_1')])]).run, '', 'claude'), null)
})

test('with an unconfirmable or remote worker in the same folder nothing is decided; finished ones are not counted', async () => {
  assert.equal(await found(row('ctx_1'), row('ctx_2', { verdict: 'unverifiable' })), null)
  assert.equal(await found(row('ctx_1'), row('ctx_2', { host: 'ssh' })), null)
  assert.deepEqual(await found(row('ctx_1'), row('ctx_2', { verdict: 'exited' })), { dispatch: 'ctx_1' })
  assert.deepEqual(await found(row('ctx_1'), row('ctx_2', { status: 'completed' })), { dispatch: 'ctx_1' })
})

test('null when the id has the wrong shape', async () => {
  for (const id of ['', 'ctx_', 'ctx_1 --all', '--run', 'dsp_1', 'ctx_1;rm', 'ctx_한글']) assert.equal(await found(row(id)), null, id)
  assert.equal(await found({ ...row('ctx_1'), dispatchId: 7 }), null)
})

test('reads on through pages, and null if not all could be read', async () => {
  const f = fake([page([row('ctx_1', { workspace: 'else' })], 'c1'), page([row('ctx_2')])])
  assert.deepEqual(await findWorker(f.run, HERE, 'claude'), { dispatch: 'ctx_2' })
  assert.deepEqual(f.calls[1].slice(-2), ['--cursor', 'c1'])
  // one more on the second page makes two
  assert.equal(await findWorker(fake([page([row('ctx_1')], 'c1'), page([row('ctx_2')])]).run, HERE, 'claude'), null)
  assert.equal(await findWorker(fake([page([row('ctx_1')], 'c1'), new Error('late')]).run, HERE, 'claude'), null)
  assert.equal(await findWorker(fake([page([row('ctx_1')], 'c1')]).run, HERE, 'claude'), null)
  let n = 0
  const endless = async () => page([], `c${++n}`)
  assert.equal(await findWorker(endless, HERE, 'claude'), null)
  assert.ok(n <= 20, String(n))
  // says there is more but gives no cursor
  const broken = JSON.stringify({ ok: true, result: { workers: [row('ctx_1')], page: { hasMore: true, nextCursor: null }, scope: { source: 'all' } } })
  assert.equal(await findWorker(fake([broken]).run, HERE, 'claude'), null)
})

test('null for a broken answer, a failed answer or a partial list', async () => {
  for (const text of ['', '{', 'null', '[]', '{"ok":false}', '{"ok":true}', '{"ok":true,"result":{}}', '{"ok":true,"result":{"workers":{}}}']) {
    assert.equal(await findWorker(fake([text]).run, HERE, 'claude'), null, text)
  }
  assert.equal(await findWorker(fake([page([row('ctx_1')], null, 'bound')]).run, HERE, 'claude'), null)
  assert.equal(await findWorker(fake([new Error('late')]).run, HERE, 'claude'), null)
  assert.equal(await found(null, { dispatchId: 'ctx_9' }), null)
  assert.deepEqual(await found(null, {}, row('ctx_1')), { dispatch: 'ctx_1' })
})

test('stop: looks again right before, then follows the answer', async () => {
  const f = fake([page([row('ctx_1')])])
  assert.equal(await stopWorker(f.run, HERE, 'ctx_1', 'claude'), 'stopped')
  assert.deepEqual(f.calls.map((c) => c[1]), ['worker-list', 'worker-stop'])
  assert.deepEqual(f.stops(), [['orchestration', 'worker-stop', '--dispatch', 'ctx_1', '--json']])
  assert.equal(f.timeouts[1], 30_000)
  const answers: [string | Error, string][] = [
    [stopped('stop_unknown', false), 'unknown'],
    // the worker stopped but its helper workers could not be confirmed
    [stopped('stopped', false), 'unknown'],
    [refused('dispatch_not_found'), 'gone'],
    [refused('stop_unknown'), 'unknown'],
    // a refusal that does not say what happened (such as already stopping) is not reported as not stopped
    [refused('not_allowed'), 'unknown'],
    [refused('dispatch_inactive'), 'unknown'],
    [new Error('no answer within 30 seconds'), 'unknown'],
    ['', 'unknown'],
    ['{', 'unknown'],
    ['null', 'unknown'],
    [stopped('stopping'), 'unknown']
  ]
  for (const [answer, want] of answers) {
    assert.equal(await stopWorker(fake([page([row('ctx_1')])], answer).run, HERE, 'ctx_1', 'claude'), want, String(answer))
  }
})

test('does not stop if another worker replaced it or it vanished meanwhile', async () => {
  for (const list of [page([row('ctx_2')]), page([]), page([row('ctx_1'), row('ctx_2')]), page([row('ctx_1', { verdict: 'unverifiable' })])]) {
    const f = fake([list])
    assert.equal(await stopWorker(f.run, HERE, 'ctx_1', 'claude'), 'gone')
    assert.deepEqual(f.stops(), [])
  }
  // if the list cannot be read, it says it failed rather than that there is none
  const f = fake([new Error('late')])
  assert.equal(await stopWorker(f.run, HERE, 'ctx_1', 'claude'), 'failed')
  assert.deepEqual(f.stops(), [])
})

test('orca is not called for a malformed id', async () => {
  const f = fake([page([row('ctx_1')])])
  for (const bad of ['', 'ctx_', '--all', 'ctx_1 ', 'term_1', 'ctx_1\n--help']) assert.equal(await stopWorker(f.run, HERE, bad, 'claude'), 'failed', bad)
  assert.equal(await stopWorker(f.run, '', 'ctx_1', 'claude'), 'failed')
  assert.deepEqual(f.calls, [])
})

test('double press: pressing while running waits for the same answer and worker-stop runs once', async () => {
  let release!: () => void
  const wait = new Promise<void>((done) => (release = done))
  const f = fake([page([row('ctx_1')]), page([row('ctx_1')]), page([])], async () => {
    await wait
    return stopped()
  })
  const workers = createWorkers(f.run)
  const a = workers.stop(HERE, 'ctx_1', 'claude')
  const b = workers.stop(HERE, 'ctx_1', 'claude')
  release()
  assert.deepEqual(await Promise.all([a, b]), ['stopped', 'stopped'])
  assert.equal(f.stops().length, 1)
  assert.deepEqual(await workers.find(HERE, 'claude'), { dispatch: 'ctx_1' })
  // a press after it finished checks again: nothing is called if it is gone
  assert.equal(await workers.stop(HERE, 'ctx_1', 'claude'), 'gone')
  assert.equal(f.stops().length, 1)
})

test('only when the agent in the question box equals the worker\'s agent; otherwise neither found nor stopped', async () => {
  assert.equal(await found(row('ctx_1', { provider: 'codex' })), null)
  assert.deepEqual(await findWorker(fake([page([row('ctx_1', { provider: 'codex' })])]).run, HERE, 'codex'), { dispatch: 'ctx_1' })
  // with two workers in the folder nothing is decided even if agents differ
  assert.equal(await found(row('ctx_1'), row('ctx_2', { provider: 'codex' })), null)
  assert.equal(await found({ dispatchId: 'ctx_1', dispatchStatus: 'dispatched', projection: { liveness: { verdict: 'live' }, host: { kind: 'local' }, workspace: { id: HERE } } }), null)
  const f = fake([page([row('ctx_1', { provider: 'codex' })])])
  assert.equal(await stopWorker(f.run, HERE, 'ctx_1', 'claude'), 'gone')
  assert.deepEqual(f.stops(), [])
})
