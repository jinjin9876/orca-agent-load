// Signals and priority changes go only to processes this test just started; all are stopped one by one at the end.
// Non-existent pids are numbers outside the macOS pid range (up to 99999). The exception is the "already ended" test: so a
// just-ended pid reused meanwhile does no harm, only cont and normal are sent then.
// Run inside the lowest priority (taskpolicy -b), what it starts is PRI 4 from the start and the priority tests fail.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { afterEach, assert, test } from 'orca/testing'
import { identify, send, type ProcId, type Run, type SignalOp } from './signals'

/**
 * A duration that makes leftovers easy to find with `ps`. Running ones end by themselves even if the test dies.
 * One left paused (stat T) may remain; then look for `sleep 41.713` in `ps -axo pid,stat,command`.
 */
const NAP = '41.713'

const run: Run = (file, args, timeout = 5000) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 1024 * 1024, env: process.env }, (error, stdout) => {
      if (error) reject(new Error(`exit code ${error.code ?? 'none'}`))
      else resolve(stdout)
    })
  })

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

const children: ChildProcess[] = []
const exited = (c: ChildProcess) =>
  c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise<void>((done) => c.once('exit', () => done()))

/** only what I started, one at a time; a stopped one still accepts KILL */
afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    await exited(c)
  }
})

const field = async (pid: number, name: 'stat' | 'pri' | 'ucomm') =>
  (await run('/bin/ps', ['-o', `${name}=`, '-p', String(pid)]).catch(() => '')).trim()
const stat = (pid: number) => field(pid, 'stat')
const pri = (pid: number) => field(pid, 'pri').then(Number)

async function until(ok: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await ok()) return
    await pause(20)
  }
  assert.fail('did not change while waiting')
}

/** Starts one sleep and gives its pid and start time. before is a command that turns into sleep, like taskpolicy. */
async function sleeper(before: string[] = []) {
  const [file, ...args] = [...before, '/bin/sleep', NAP]
  const child = spawn(file, args, { stdio: 'ignore' })
  children.push(child)
  const pid = child.pid!
  await until(async () => (await field(pid, 'ucomm')) === 'sleep')
  const id = (await identify(run, [pid])).get(pid)
  assert.ok(id, 'identify did not find the one I started')
  return { child, pid, id }
}

/** A shell that keeps replacing itself (exec) and finally becomes sleep. pid and start time stay. Ends by itself. */
const CHAIN = `if [ "$1" -gt 0 ]; then exec /bin/sh -c "$0" "$0" $(($1 - 1)); fi; exec /bin/sleep ${NAP}`
async function changer() {
  const child = spawn('/bin/sh', ['-c', CHAIN, CHAIN, '3000'], { stdio: 'ignore' })
  children.push(child)
  const pid = child.pid!
  const id = (await identify(run, [pid])).get(pid)
  assert.ok(id, 'identify missed the exec-ing one')
  return { child, pid, id }
}

const answer = async (op: SignalOp, targets: readonly ProcId[], through: Run = run) => [...(await send(through, op, targets))]
const other = (id: ProcId): ProcId => ({ pid: id.pid, start: id.start.replace(/\d$/, (d) => String((Number(d) + 1) % 10)) })

/** Runs with one place of the Python snippet changed; the test fails if that place is not there. */
const patched = (from: string, to: string, through: Run = run): Run => (file, args, timeout) => {
  assert.ok(args[3].includes(from), `the snippet has nothing to replace: ${from}`)
  return through(file, args.map((a, i) => (i === 3 ? a.replace(from, to) : a)), timeout)
}
/** makes a function in the snippet return a set value for the first few calls without calling the real one */
const first = (name: string, times: number, value: string, through: Run = run): Run =>
  patched('\nop, uid, rest = ', `
def wrap(real, left):
    def f(*a):
        left[0] -= 1
        return ${value} if left[0] >= 0 else real(*a)
    return f
${name} = wrap(${name}, [${times}])
op, uid, rest = `, through)
const ALWAYS = 1_000_000
/** a fake that records whether it was called */
function fake(reply: () => string | Promise<string> = () => 'end\n') {
  const calls: (readonly string[])[] = []
  const through: Run = async (_file, args) => {
    calls.push(args)
    return reply()
  }
  return { calls, through }
}

// ── bad input ────────────────────────────────────────────

const BAD_PIDS = [0, 1, -1, -5, 1.5, NaN, Infinity, 2 ** 31, 2 ** 32 + 1, '42' as unknown as number, null as unknown as number]
const GOOD: ProcId = { pid: 1_000_000, start: '1.000000' }

test('a pid of 1 or less, not an integer or too large throws without calling Python', async () => {
  const { calls, through } = fake()
  for (const pid of BAD_PIDS) {
    await assert.rejects(identify(through, [pid]), /invalid_params/)
    await assert.rejects(send(through, 'stop', [{ ...GOOD, pid }]), /invalid_params/)
    // even with good ones mixed in, nothing is sent partially
    await assert.rejects(send(through, 'stop', [GOOD, { ...GOOD, pid }]), /invalid_params/)
    await assert.rejects(identify(through, [GOOD.pid, pid]), /invalid_params/)
  }
  assert.equal(calls.length, 0)
})

test('a malformed start, an unknown action or a repeated pid throws without calling', async () => {
  const { calls, through } = fake()
  for (const start of ['', 'abc', '1', '1.5', '1.0000000', ' 1.000000', '1.000000\n', '-1.000000', undefined as unknown as string]) {
    await assert.rejects(send(through, 'stop', [{ pid: 1_000_000, start }]), /invalid_params/)
  }
  for (const op of ['', 'hup', 'toString', '__proto__', 'identify']) {
    await assert.rejects(send(through, op as SignalOp, [GOOD]), /invalid_params/)
    await assert.rejects(send(through, op as SignalOp, []), /invalid_params/)
  }
  await assert.rejects(send(through, 'stop', [GOOD, GOOD]), /invalid_params/)
  await assert.rejects(send(through, 'stop', [GOOD, { pid: GOOD.pid, start: '2.000000' }]), /invalid_params/)
  // nothing in a target slot, as from a broken record, is the same error with a code like worker.ts
  const refused = (error: unknown) => (error as { code?: string }).code === 'invalid_params'
  for (const nothing of [null, undefined, 7]) {
    await assert.rejects(send(through, 'cont', [GOOD, nothing as unknown as ProcId]), refused)
  }
  await assert.rejects(identify(through, [0]), refused)
  for (const noList of [null, undefined, GOOD]) {
    await assert.rejects(send(through, 'cont', noList as unknown as ProcId[]), refused)
    await assert.rejects(identify(through, noList as unknown as number[]), refused)
  }
  assert.equal(calls.length, 0)
})

test('an empty list gives an empty answer without calling Python', async () => {
  const { calls, through } = fake()
  assert.equal((await identify(through, [])).size, 0)
  assert.equal((await send(through, 'kill', [])).size, 0)
  assert.equal(calls.length, 0)
})

test('the Python snippet guards itself too: pid 1, a large number that truncates to 1, unknown actions', async () => {
  let script = ''
  await identify(async (_file, args) => ((script = args[3]), 'end\n'), [process.pid])
  const me = String(process.getuid())
  const call = (...rest: string[]) => run('/usr/bin/python3', ['-I', '-S', '-c', script, ...rest])
  for (const pid of ['1', '0', '-1', String(2 ** 31), String(2 ** 32 + 1)]) {
    await assert.rejects(call('identify', me, pid))
    await assert.rejects(call('cont', me, `${pid}:1.000000`))
  }
  const { pid, id } = await sleeper()
  // a bad one later means nothing is sent to the good ones before it
  await assert.rejects(call('stop', me, `${pid}:${id.start}`, '1:1.000000'))
  await assert.rejects(call('hup', me, `${pid}:${id.start}`))
  await pause(100)
  assert.equal((await stat(pid))[0], 'S')
})

// ── Python or answer is odd ────────────────────────────────

test('if Python cannot run it throws unsupported and does not send another way; the command text does not leak', async () => {
  const { calls, through } = fake(() => Promise.reject(new Error('Command failed: /usr/bin/python3 SECRET')))
  for (const call of [() => identify(through, [GOOD.pid]), () => send(through, 'kill', [GOOD])]) {
    await assert.rejects(call(), (error: unknown) => (error as Error).message === 'unsupported')
  }
  assert.equal(calls.length, 2)
})

test('a broken answer is unsupported', async () => {
  const sendBad = [
    '', 'end', '1000000 ok\n', '1000000 yes\nend\n', 'end\n', '999 ok\nend\n', '1000000 ok\n1000000 ok\nend\n',
    '1000000 ok\n1000001 ok\nend\n', 'Traceback\n1000000 ok\nend\n', '1000000 ok\nend\n더 있음\n'
  ]
  for (const reply of sendBad) {
    const { calls, through } = fake(() => reply)
    await assert.rejects(send(through, 'stop', [GOOD]), /^Error: unsupported$/)
    assert.equal(calls.length, 1, JSON.stringify(reply))
  }
  for (const reply of ['', '1000000 1.000000\n', '999 1.000000\nend\n', '1000000 1.5\nend\n', '1000000 1.000000\n1000000 1.000000\nend\n']) {
    await assert.rejects(identify(fake(() => reply).through, [GOOD.pid]), /^Error: unsupported$/)
  }
})

test('without the macOS functions it is unsupported before sending anything', async () => {
  const { pid, id } = await sleeper()
  const gone = patched("'proc_signal_with_audittoken'", "'proc_signal_that_does_not_exist'")
  await assert.rejects(send(gone, 'stop', [id]), /^Error: unsupported$/)
  // blocked even when only changing priority
  await assert.rejects(send(gone, 'low', [id]), /^Error: unsupported$/)
  // the read-only identify throws too, so if identify works the functions are not missing
  await assert.rejects(identify(gone, [pid]), /^Error: unsupported$/)
  await pause(100)
  assert.equal((await stat(pid))[0], 'S')
  assert.notEqual(await pri(pid), 4)
})

// ── real processes ───────────────────────────────────────

test('identify: start time is seconds.microseconds and stable; ended and missing ones are left out', async () => {
  const a = await sleeper()
  const b = await sleeper()
  b.child.kill('SIGKILL')
  await exited(b.child)
  const found = await identify(run, [a.pid, b.pid, 2 ** 31 - 1, 1_000_000, a.pid])
  assert.deepEqual([...found], [[a.pid, a.id]])
  assert.match(a.id.start, /^\d{10}\.\d{6}$/)
  // the start time uses the same clock as the Mac's current time
  assert.ok(Math.abs(Number(a.id.start) - Date.now() / 1000) < 60)
})

test('T after stop, not T after cont, gone after term', async () => {
  const { child, pid, id } = await sleeper()
  assert.deepEqual(await answer('stop', [id]), [[pid, 'ok']])
  await until(async () => (await stat(pid)).startsWith('T'))
  assert.deepEqual(await answer('cont', [id]), [[pid, 'ok']])
  await until(async () => !(await stat(pid)).startsWith('T'))
  assert.deepEqual(await answer('term', [id]), [[pid, 'ok']])
  await exited(child)
  assert.equal(child.signalCode, 'SIGTERM')
  assert.equal(await stat(pid), '')
})

test('kill ends a stopped one too', async () => {
  const { child, pid, id } = await sleeper()
  await answer('stop', [id])
  assert.deepEqual(await answer('kill', [id]), [[pid, 'ok']])
  await exited(child)
  assert.equal(child.signalCode, 'SIGKILL')
})

test('two stops, or cont on a running one, are ok', async () => {
  const { pid, id } = await sleeper()
  assert.deepEqual(await answer('cont', [id]), [[pid, 'ok']])
  assert.deepEqual(await answer('stop', [id]), [[pid, 'ok']])
  assert.deepEqual(await answer('stop', [id]), [[pid, 'ok']])
  await until(async () => (await stat(pid)).startsWith('T'))
})

test('a different start is "changed" and nothing happens', async () => {
  const { child, pid, id } = await sleeper()
  const before = await pri(pid)
  for (const op of ['stop', 'cont', 'term', 'kill', 'low', 'normal'] as const) {
    assert.deepEqual(await answer(op, [other(id)]), [[pid, 'changed']], op)
  }
  await pause(100)
  assert.deepEqual([(await stat(pid))[0], await pri(pid), child.exitCode, child.signalCode], ['S', before, null, null])
})

test('an ended pid and one waiting for its parent are "gone"', async () => {
  const done = await sleeper()
  done.child.kill('SIGKILL')
  await exited(done.child)
  // a shell starts a short sleep and turns into a long sleep; the child ending after that is never reaped
  const parent = spawn('/bin/sh', ['-c', `/bin/sleep 0.3 & echo $!; exec /bin/sleep ${NAP}`], { stdio: ['ignore', 'pipe', 'ignore'] })
  children.push(parent)
  const zombie = Number(await new Promise<string>((got) => parent.stdout!.once('data', (chunk) => got(String(chunk)))))
  assert.ok(zombie > 1)
  await until(async () => (await stat(zombie)).startsWith('Z'))
  assert.equal((await identify(run, [done.pid, zombie])).size, 0)
  for (const op of ['cont', 'normal'] as const) {
    assert.deepEqual(await answer(op, [done.id, { pid: zombie, start: '1.000000' }]), [[done.pid, 'gone'], [zombie, 'gone']])
  }
})

test('a mixed list answers per pid, sends in order and changes only the matching ones', async () => {
  const a = await sleeper()
  const b = await sleeper()
  const c = await sleeper()
  // checks the order actually examined and sent, not the order of the answer
  let order: string[] = []
  const tell = patched('def once(op, pid, start, uid):\n', "def once(op, pid, start, uid):\n    print('TRY', pid)\n")
  const spy: Run = async (file, args, timeout) => {
    const lines = (await tell(file, args, timeout)).split('\n')
    order = [...new Set(lines.filter((l) => l.startsWith('TRY ')).map((l) => l.slice(4)))]
    return lines.filter((l) => !l.startsWith('TRY ')).join('\n')
  }
  const targets = [c.id, other(b.id), GOOD, a.id]
  assert.deepEqual(await answer('stop', targets, spy), [[c.pid, 'ok'], [b.pid, 'changed'], [GOOD.pid, 'gone'], [a.pid, 'ok']])
  assert.deepEqual(order, targets.map((t) => String(t.pid)))
  await until(async () => (await stat(a.pid)).startsWith('T') && (await stat(c.pid)).startsWith('T'))
  assert.equal((await stat(b.pid))[0], 'S')
})

test('PRI 4 after low, the original PRI after normal', async () => {
  const { pid, id } = await sleeper()
  const first = await pri(pid)
  assert.ok(first > 4, `low from the start: ${first}`)
  assert.deepEqual(await answer('low', [id]), [[pid, 'ok']])
  assert.equal(await pri(pid), 4)
  assert.deepEqual(await answer('low', [id]), [[pid, 'ok']])
  assert.deepEqual(await answer('normal', [id]), [[pid, 'ok']])
  assert.equal(await pri(pid), first)
})

test('one started with taskpolicy -c utility returns to 20, not 31', async () => {
  const { pid, id } = await sleeper(['/usr/sbin/taskpolicy', '-c', 'utility'])
  assert.equal(await pri(pid), 20)
  await answer('low', [id])
  assert.equal(await pri(pid), 4)
  assert.deepEqual(await answer('normal', [id]), [[pid, 'ok']])
  assert.equal(await pri(pid), 20)
})

test('one started with taskpolicy -b stays 4 even after normal', async () => {
  const { pid, id } = await sleeper(['/usr/sbin/taskpolicy', '-b'])
  assert.equal(await pri(pid), 4)
  assert.deepEqual(await answer('normal', [id]), [[pid, 'ok']])
  assert.equal(await pri(pid), 4)
})

test('signals go by audit token: a token with another version number does nothing', async () => {
  const { child, pid, id } = await sleeper()
  const stale = patched('r = signal_token(', 'token[7] += 1; r = signal_token(')
  for (const op of ['stop', 'kill'] as const) assert.deepEqual(await answer(op, [id], stale), [[pid, 'failed']], op)
  await pause(100)
  assert.deepEqual([(await stat(pid))[0], child.exitCode, child.signalCode], ['S', null, null])
})

test('if the start time changes while changing priority, the lowering is undone and it is "changed"', async () => {
  const { pid, id } = await sleeper()
  const first = await pri(pid)
  const swapped = patched('after, why = read(pid)', 'after, why = read(pid); after.sec = 9')
  assert.deepEqual(await answer('low', [id], swapped), [[pid, 'changed']])
  assert.equal(await pri(pid), first)
  // ended in between is "gone"
  const ended = patched('after, why = read(pid)', "after, why = None, 'gone'")
  assert.deepEqual(await answer('low', [id], ended), [[pid, 'gone']])
})

// ── sent but lost, brief failures ─────────────────────────
// STOP and priority arriving at the moment of an exec may be accepted by macOS and then dropped (measured: 15 to 20% of
// freshly started children).

test('even for one that keeps exec-ing, ok means it really stopped, lowered and came back', async () => {
  // a very busy Mac may give failed; that is an honest answer and is tolerated; what matters is that ok is true
  let ok = 0
  let lost = 0
  const said = async (op: SignalOp, id: ProcId) => {
    const [[, code]] = await answer(op, [id])
    assert.ok(code === 'ok' || code === 'failed', `${op}: ${code}`)
    if (code === 'ok') ok++
    return code === 'ok'
  }
  for (let i = 0; i < 6; i++) {
    const [a, b] = await Promise.all([changer(), changer()])
    const [stopped, lowered] = await Promise.all([said('stop', a.id), said('low', b.id)])
    await pause(50)
    if (stopped) assert.equal((await stat(a.pid))[0], 'T')
    // reading during an exec briefly shows PRI as another value (0, 46), so read a few times
    let low = false
    for (let n = 0; n < 5 && !low; n++) low = (await pri(b.pid)) === 4
    if (lowered && !low) lost++
    if (await said('normal', b.id)) await until(async () => (await pri(b.pid)) > 4)
    assert.deepEqual(await answer('term', [b.id]), [[b.pid, 'ok']])
    await exited(b.child)
  }
  assert.ok(ok >= 14, `only ${ok} ok out of 18`)
  // low may be released after ok on a very busy Mac (a limit noted in signals.ts); resending is checked strictly below
  assert.ok(lost < 4, `low was released ${lost} times after ok`)
})

/** pretends macOS accepted and dropped it, after which the exec finished and the version number changed; used with once */
const DROPPED = "(sent.update({a[1]: -1}), ('ok', False))[1]"

test('if macOS accepts and drops it, send again and get ok', async () => {
  const { pid, id } = await sleeper()
  const was = await pri(pid)
  assert.deepEqual(await answer('low', [id], first('once', 2, DROPPED)), [[pid, 'ok']])
  assert.equal(await pri(pid), 4)
  assert.deepEqual(await answer('normal', [id], first('once', 2, DROPPED)), [[pid, 'ok']])
  assert.equal(await pri(pid), was)
  assert.deepEqual(await answer('stop', [id], first('once', 2, DROPPED)), [[pid, 'ok']])
  assert.equal((await stat(pid))[0], 'T')
})

test('if it never takes, it is failed rather than ok, answered within 2 seconds', async () => {
  const a = await sleeper()
  const b = await sleeper()
  for (const [op, name] of [['stop', 'signal_token'], ['low', 'setpriority']] as const) {
    for (const through of [first(name, ALWAYS, '0'), first('once', ALWAYS, DROPPED)]) {
      assert.deepEqual(await answer(op, [a.id, b.id], through), [[a.pid, 'failed'], [b.pid, 'failed']], op)
    }
  }
  assert.equal((await stat(a.pid))[0], 'S')
})

test('if another party resumes or restores during verification, nothing is sent again (when there is no exec in between)', async () => {
  const { pid, id } = await sleeper()
  const was = await pri(pid)
  // before verification starts, the snippet sends the opposite signal once as if from elsewhere
  const undone = (code: string) => patched('\n    if op in HOLDS: settle(', `\n    ${code}\n    if op in HOLDS: settle(`)
  assert.deepEqual(await answer('stop', [id], undone("once('cont', *list(starts.items())[0], uid)")), [[pid, 'failed']])
  assert.equal((await stat(pid))[0], 'S')
  assert.deepEqual(await answer('low', [id], undone('setpriority(4, list(starts)[0], 0)')), [[pid, 'failed']])
  assert.equal(await pri(pid), was)
  // even if truly sent over each other, the later cont wins
  const stopping = answer('stop', [id])
  await until(async () => (await stat(pid)).startsWith('T'))
  assert.deepEqual(await answer('cont', [id]), [[pid, 'ok']])
  await stopping
  assert.equal((await stat(pid))[0], 'S')
})

test('"no permission" after being accepted once is failed, not denied', async () => {
  const { pid, id } = await sleeper()
  // as if it turned into a privileged program (exec) during verification and became unreadable
  const closed = patched('        info, why = read(pid)  # check', "        info, why = None, 'denied'")
  assert.deepEqual(await answer('low', [id], closed), [[pid, 'failed']])
  assert.equal(await pri(pid), 4)
  await answer('normal', [id])
  // the same when the check right after lowering cannot read; whether undoing took is unknown too
  assert.deepEqual(await answer('low', [id], patched('after, why = read(pid)', "after, why = None, 'denied'")), [[pid, 'failed']])
  // the first is dropped, then EPERM for ever
  const refused = (name: string, value: string) => first('once', 1, DROPPED, first(name, ALWAYS, value))
  assert.deepEqual(await answer('stop', [id], refused('signal_token', 'errno.EPERM')), [[pid, 'failed']])
  assert.equal((await stat(pid))[0], 'S')
  // does not give up even if EPERM lasts 0.1s, longer than one retry period (50ms)
  const briefly = (value: string) => `${value} if clock() - sent.setdefault('from', clock()) < 0.1 else real(*a)`
  assert.deepEqual(await answer('low', [id], refused('setpriority', briefly('(ctypes.set_errno(errno.EPERM), -1)[1]'))), [[pid, 'ok']])
  assert.equal(await pri(pid), 4)
  assert.deepEqual(await answer('stop', [id], refused('signal_token', briefly('errno.EPERM'))), [[pid, 'ok']])
  assert.equal((await stat(pid))[0], 'T')
})

test('a brief token or signal failure is retried; a persistent one is answered with that reason', async () => {
  const { child, pid, id } = await sleeper()
  assert.deepEqual([...(await identify(first('token_of', 2, 'None'), [pid])).values()], [id])
  assert.equal((await identify(first('token_of', ALWAYS, 'None'), [pid])).size, 0)
  for (const [name, value, always] of [
    ['token_of', 'None', 'failed'],
    ['signal_token', 'errno.EPERM', 'denied'],
    ['signal_token', 'errno.ESRCH', 'failed'],
    ['signal_token', 'errno.EINVAL', 'failed']
  ] as const) {
    assert.deepEqual(await answer('kill', [id], first(name, ALWAYS, value)), [[pid, always]], `${name} ${value}`)
    assert.deepEqual([child.exitCode, child.signalCode], [null, null])
    if (value !== 'errno.EINVAL') assert.deepEqual(await answer('cont', [id], first(name, 2, value)), [[pid, 'ok']], `${name} ${value}`)
  }
  const absent = '(ctypes.set_errno(errno.ESRCH), -1)[1]'
  assert.deepEqual(await answer('low', [id], first('setpriority', ALWAYS, absent)), [[pid, 'failed']])
  assert.deepEqual(await answer('low', [id], first('setpriority', 2, absent)), [[pid, 'ok']])
})

test('ended during verification is "gone", a reused pid "changed", and nothing more is sent', async () => {
  const { pid, id } = await sleeper()
  // answer differently only when read inside settle
  const later = (code: string) => patched('        info, why = read(pid)  # check', `        info, why = read(pid); ${code}`)
  assert.deepEqual(await answer('low', [id], later("info, why = None, 'gone'")), [[pid, 'gone']])
  assert.deepEqual(await answer('normal', [id]), [[pid, 'ok']])
  const was = await pri(pid)
  assert.deepEqual(await answer('low', [id], later('info.sec = 9; info.head[0] = 0')), [[pid, 'changed']])
  assert.deepEqual(await answer('normal', [id]), [[pid, 'ok']])
  assert.equal(await pri(pid), was)
})

test('a token of another uid is denied', async () => {
  // passes the fake answer through; nothing is sent to a real process of another user
  assert.deepEqual(await answer('kill', [GOOD], fake(() => `${GOOD.pid} denied\nend\n`).through), [[GOOD.pid, 'denied']])
  // on one I started, report my uid as different
  const { pid, id } = await sleeper()
  const first = await pri(pid)
  const stranger: Run = (file, args, timeout) =>
    run(file, args.map((a, i) => (i === 5 ? String(process.getuid() + 1) : a)), timeout)
  for (const op of ['stop', 'kill', 'low'] as const) assert.deepEqual(await answer(op, [id], stranger), [[pid, 'denied']], op)
  assert.equal((await identify(stranger, [pid])).size, 0)
  await pause(100)
  assert.deepEqual([(await stat(pid))[0], await pri(pid)], ['S', first])
})

test('200 targets with 20 live ones answer within 2 seconds', async () => {
  const live = await Promise.all(Array.from({ length: 20 }, () => sleeper()))
  const targets = Array.from({ length: 200 }, (_, i) => (i % 10 ? { pid: 1_000_000 + i, start: '1.000000' } : live[i / 10].id))
  for (const op of ['stop', 'low', 'normal', 'cont'] as const) {
    const result = await send(run, op, targets)
    assert.deepEqual([...result.values()], targets.map((_, i) => (i % 10 ? 'gone' : 'ok')), op)
    if (op === 'stop') for (const { pid } of live) assert.equal((await stat(pid))[0], 'T')
  }
})

test('a lowered one is watched 0.4s for stop too; seeing it not taken restarts the count', async () => {
  const { pid, id } = await sleeper()
  const time = async (op: SignalOp, through: Run = run) => {
    const from = Date.now()
    assert.deepEqual(await answer(op, [id], through), [[pid, 'ok']], op)
    return Date.now() - from
  }
  assert.ok((await time('low')) >= 400)
  assert.ok((await time('stop')) >= 400, 'a lowered one was watched only 0.1s')
  await time('cont')
  await time('normal')
  // reads as not taken for the first 0.3s then takes; from then watch 0.1s more
  const late = patched('\nop, uid, rest = ', `
T0, hold = clock(), HOLDS['stop']
HOLDS['stop'] = lambda i: clock() - T0 > 0.3 and hold(i)
op, uid, rest = `)
  assert.ok((await time('stop', late)) >= 400, 'ok right at the first sighting of it taking')
})

test('even if earlier ones used up the time, later ones are tried up to three times', async () => {
  const { pid, id } = await sleeper()
  const both = patched('end = clock() + 0.3\n    answers', 'end = clock()\n    answers', first('token_of', 2, 'None'))
  assert.deepEqual(await answer('cont', [id], both), [[pid, 'ok']])
})

// ── concurrency ──────────────────────────────────────────

test('two stops on one and two on others sent at once are each ok', async () => {
  const a = await sleeper()
  const b = await sleeper()
  const same = await Promise.all([answer('stop', [a.id]), answer('stop', [a.id])])
  assert.deepEqual(same, [[[a.pid, 'ok']], [[a.pid, 'ok']]])
  const two = await Promise.all([answer('cont', [a.id]), answer('stop', [b.id])])
  assert.deepEqual(two, [[[a.pid, 'ok']], [[b.pid, 'ok']]])
  await until(async () => (await stat(b.pid)).startsWith('T') && !(await stat(a.pid)).startsWith('T'))
})

test('overlapping term and kill are each ok or gone and it ends', async () => {
  const { child, id } = await sleeper()
  const both = await Promise.all([answer('term', [id]), answer('kill', [id])])
  for (const [[, code]] of both) assert.ok(code === 'ok' || code === 'gone', code)
  await exited(child)
  assert.deepEqual(await answer('cont', [id]), [[id.pid, 'gone']])
})
