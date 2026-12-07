import { assert, test } from 'orca/testing'
import { GPU_CLIENTS, GPU_TOTAL, LSOF, psLine } from './fixtures/samples'
import {
  causeOf, cpuRates, failText, gpuRates, isBusy, oneLine, parseCwds, parseGpuTimes, parseGpuTotal, parseLimits, parseMemoryFree, parseProgress, keepTimes, parsePs, parseReaped, parseWorktrees, ReadFailure, reapedRates, scriptName, type ReapedSample
} from './read'

test('splits a ps line into columns: names with spaces, ages over a day, long CPU times', () => {
  const [a, b, c] = parsePs(
    [
      psLine({ pid: 40000, ppid: 600, pri: 46, rssMb: 2, age: '01-02:30:15', time: '120:15.50', name: 'Browser Helper (', command: '/Applications/Browser.app/Contents/MacOS/Browser Helper --type=x' }),
      psLine({ pid: 7, age: '01:02:03', name: 'node', command: 'node' }),
      '망가진 줄',
      '    8     1  31 S       100       00:05   0:00.01 한글앱        /x/한글앱 SECRET'
    ].join('\n')
  )
  assert.deepEqual(a, {
    pid: 40000, ppid: 600, pri: 46, stopped: false, zombie: false, waiting: false, rss: 2 * 1024 * 1024, age: 86400 + 2 * 3600 + 30 * 60 + 15, time: 120 * 60 + 15.5,
    name: 'Browser Helper (', command: '/Applications/Browser.app/Contents/MacOS/Browser Helper --type=x'
  })
  assert.equal(b.age, 3723)
  assert.equal(b.command, 'node')
  assert.deepEqual([c.name, c.command], ['한글앱', '/x/한글앱 SECRET'])
})

test('reads working folders from lsof', () => {
  assert.equal(parseCwds(LSOF).get(501), '/Users/u/orca/workspaces/demo-grid/reef')
  assert.equal(parseCwds(LSOF).get(502), '/Users/u/work/한글 폴더')
})

test('CPU time difference: existing, newly created, reused pid, and an old one seen first', () => {
  const now = parsePs(
    [
      psLine({ pid: 1, time: '0:13.00', name: 'a', command: 'a' }),
      psLine({ pid: 2, time: '0:01.50', age: '00:02', name: 'b', command: 'b' }),
      psLine({ pid: 3, time: '0:00.30', age: '00:01', name: 'c', command: 'c' }),
      psLine({ pid: 4, time: '9:00.00', age: '10:00', name: 'd', command: 'd' })
    ].join('\n')
  )
  const rates = cpuRates(new Map([[1, 10], [3, 500]]), now, 3000)
  assert.deepEqual([...rates].map(([pid, v]) => [pid, Number(v.toFixed(3))]), [[1, 1], [2, 0.5], [3, 0.1], [4, 0]])
})

test('gives ended children\'s CPU back to the parent, subtracting what was counted, never twice', () => {
  const at = (list: [pid: number, ppid: number, time: number, age?: number][], reaped: Record<number, number>) => ({
    procs: list.map(([pid, ppid, time, age]) => parsePs(psLine({ pid, ppid, time: `0:${time.toFixed(2)}`, age: `00:${String(age ?? 50).padStart(2, '0')}`, name: 'x', command: 'x' }))[0]),
    reaped: new Map(Object.entries(reaped).map(([pid, v]) => [Number(pid), v]))
  })
  const both = (a: ReapedSample, b: ReapedSample, room = 20) => {
    const { rates, owed } = reapedRates(a, b, 1000, room)
    return [Object.fromEntries([...rates].map(([pid, v]) => [pid, Number(v.toFixed(2))])), Object.fromEntries(owed)]
  }
  const rates = (a: ReapedSample, b: ReapedSample) => both(a, b)[0]
  // a compiler born and ended between two reads: 2 seconds
  assert.deepEqual(rates(at([[10, 1, 5]], { 10: 3 }), at([[10, 1, 5]], { 10: 5 })), { 10: 2 })
  // a child seen up to 8 seconds that ended at 9 used 1 new second
  assert.deepEqual(rates(at([[10, 1, 5], [11, 10, 8]], { 10: 3 }), at([[10, 1, 5]], { 10: 12 })), { 10: 1 })
  // when child and grandchild end together, the grandchild's earlier share is subtracted too
  assert.deepEqual(rates(at([[10, 1, 5], [11, 10, 2], [12, 11, 6]], { 11: 4 }), at([[10, 1, 5]], { 10: 12.5 })), { 10: 0.5 })
  // A child that ended between reading the two values: it just vanishes this time and reaches the parent next time. The 8 seconds
  // counted before are subtracted then.
  const step = [at([[10, 1, 5], [11, 10, 8]], { 10: 3 }), at([[10, 1, 5]], { 10: 3 }), at([[10, 1, 5]], { 10: 11.5 })]
  assert.deepEqual(both(step[0], step[1]), [{}, { 10: 8 }])
  assert.deepEqual(both({ ...step[1], owed: new Map([[10, 8]]) }, step[2]), [{ 10: 0.5 }, {}])
  // the same for a parent reaping its first child; if it never arrives, defer once and forget
  assert.deepEqual(both(at([[10, 1, 5], [11, 10, 8]], {}), at([[10, 1, 5]], {})), [{}, { 10: 8 }])
  assert.deepEqual(both({ ...step[1], owed: new Map([[10, 8]]) }, step[1]), [{}, {}])
  // if the parent with a deferred share ends first, the share is subtracted from the ancestor
  assert.deepEqual(rates({ ...at([[10, 1, 5], [11, 10, 1]], { 10: 3 }), owed: new Map([[11, 8]]) }, at([[10, 1, 5]], { 10: 12.5 })), { 10: 0.5 })
  // if parent and child vanish together launchd may have reaped it, so nothing is deferred
  assert.deepEqual(both(at([[10, 1, 5], [11, 10, 1], [12, 11, 8]], { 10: 3 }), at([[10, 1, 5]], { 10: 3 }))[1], { 10: 1 })
  // a freshly started parent counts in full; an old one seen first does not count
  assert.deepEqual(rates(at([], {}), at([[20, 1, 0, 1], [21, 1, 0, 50]], { 20: 1.5, 21: 900 })), { 20: 1.5 })
  // what ended under launchd has nowhere to return to
  assert.deepEqual(rates(at([[30, 1, 7]], {}), at([], {})), {})
})

test('a long-lived child\'s lifetime CPU arriving at once is not counted as current use', () => {
  const proc = (pid: number, time: string) => parsePs(psLine({ pid, ppid: 1, time, name: 'x', command: 'x' }))[0]
  const procs = [proc(10, '0:05.00'), proc(11, '0:05.00')]
  // 600 seconds with an unknown earlier share (run as root, waiting after ending, ended during the read) and, at the same time,
  // 4 seconds of short work under another parent
  const rates = reapedRates({ procs, reaped: new Map([[10, 3], [11, 3]]) }, { procs, reaped: new Map([[10, 603], [11, 7]]) }, 1000, 5)
  assert.deepEqual([...rates.rates], [[11, 4]])
  // slightly over is a read-timing difference, so fit it to the remaining CPU
  const near = reapedRates({ procs, reaped: new Map([[10, 3], [11, 3]]) }, { procs, reaped: new Map([[10, 6], [11, 6]]) }, 1000, 5)
  assert.deepEqual([...near.rates], [[10, 2.5], [11, 2.5]])
  assert.equal(reapedRates({ procs, reaped: new Map() }, { procs, reaped: new Map([[10, 1]]) }, 1000, 0).rates.size, 0)
})

test('a process that ended and waits keeps the time seen before', () => {
  const line = (time: string, age: string, ppid = 10) => parsePs(psLine({ pid: 5, ppid, time, age, name: 'x', command: 'x' }))
  assert.equal(keepTimes(line('0:09.00', '00:20'), line('0:00.00', '00:23'))[0].time, 9)
  // a reused pid is a new process
  assert.equal(keepTimes(line('0:09.00', '00:20'), line('0:00.10', '00:01'))[0].time, 0.1)
})

test('reading ended-children values', () => {
  assert.deepEqual([...parseReaped('12 3.5\n이상한 줄\n7 0.001\n')], [[12, 3.5], [7, 0.001]])
  assert.throws(() => parseReaped(''))
})

test('unread reasons are held as keys, and the recording side writes them in the request\'s language', () => {
  const reason = (work: () => unknown) => {
    try {
      work()
    } catch (error) {
      assert.ok(error instanceof ReadFailure)
      return [failText(error, 'ko'), failText(error, 'en')]
    }
    throw new Error('an error was expected')
  }
  assert.deepEqual(reason(() => parseGpuTotal('없음')), ['사용률 칸이 없음', 'The usage field is missing'])
  assert.deepEqual(reason(() => parseReaped('')), ['값이 비어 있음', 'The value is empty'])
  assert.deepEqual(reason(() => parseMemoryFree('x')), ['여유 칸이 없음', 'The free field is missing'])
  assert.deepEqual(reason(() => parseWorktrees('{"ok":false}')), ['orca가 실패로 답함', 'orca answered with a failure'])
  // other errors keep their text
  assert.equal(failText(new Error('EISDIR'), 'en'), 'EISDIR')
  assert.equal(failText('x', 'ko'), 'x')
})

test('GPU: adds up the same process; new, vanished and decreased ones are 0', () => {
  const times = parseGpuTimes(GPU_CLIENTS)
  assert.deepEqual([...times], [[400, 1_500_000_000], [900, 70]])
  assert.equal(parseGpuTotal(GPU_TOTAL), 30)
  const rates = gpuRates(new Map([[400, 1_200_000_000], [900, 500], [1, 9]]), new Map([...times, [5, 100]]), 3000)
  assert.deepEqual([...rates], [[400, 10], [900, 0], [5, 0]])
  assert.throws(() => parseGpuTotal('없음'))
})

test('the busy criterion equals check.sh: cores rounded down, yielding left out, headless Chrome included', () => {
  // name is the ucomm of ps (16 characters)
  const busy = (cpu: number, pri: number, command = 'node', name = 'node') =>
    isBusy(parsePs(psLine({ pid: 1, pri, name, command })), new Map([[1, cpu]]), 16)
  assert.equal(busy(4.99, 31), false)
  assert.equal(busy(5, 31), true)
  assert.equal(busy(9, 20), false)
  // renderer CPU is added too (like fg in check.sh); unlike counting, --type= is not excluded
  assert.equal(busy(9, 4, '/x/chrome-headless-shell --type=renderer', 'chrome-headless-'), true)
  assert.equal(busy(9, 4, '/x/Google Chrome for Testing Helper --type=gpu-process', 'Google Chrome fo'), true)
  assert.equal(busy(9, 4, 'bash --x chrome-headless-shell', 'bash'), false)
  // shells and greps that only name it
  assert.equal(busy(9, 4, '/bin/zsh -c /x/chrome-headless-shell --headless', 'zsh'), false)
  assert.equal(busy(9, 4, '/usr/bin/grep headless_shell', 'grep'), false)
})

test('takes only the script file name, never the arguments', () => {
  assert.equal(scriptName('node --max-old-space-size=4096 /w/app/job.mjs --token=SECRET 500'), 'app/job')
  assert.equal(scriptName('/opt/homebrew/bin/python3 ./make.py SECRET'), 'make')
  assert.equal(scriptName('node /x/node_modules/.bin/playwright-mcp'), 'playwright-mcp')
  for (const none of ['node -e SECRET.js', 'node SECRET', 'bash -c run.sh', 'node', '/x/tool a.js', 'python3 -m http.server', 'node --test a/*.test.ts']) {
    assert.equal(scriptName(none), null)
  }
})

test('limits, memory, progress files and one-line shortening', () => {
  assert.deepEqual(parseLimits('# 설명\nMAX_EMU=4\n'), { emulator: 4, build: 3 })
  // missing values use the given default (this Mac's default slots)
  assert.deepEqual(parseLimits('MAX_EMU=4\n', { emulator: 1, build: 5 }), { emulator: 4, build: 5 })
  assert.deepEqual(parseLimits('', { emulator: 1, build: 5 }), { emulator: 1, build: 5 })
  // as in check.sh: 0, a leading 0 and more than four digits take the default
  for (const bad of ['0', '00', '08', '12345', '99999999999999999999', 'x']) {
    assert.deepEqual(parseLimits(`MAX_EMU=${bad}\nMAX_BUILD=${bad}\n`, { emulator: 4, build: 5 }), { emulator: 4, build: 5 }, bad)
  }
  assert.deepEqual(parseLimits('MAX_EMU=1\nMAX_BUILD=9999\n', { emulator: 4, build: 5 }), { emulator: 1, build: 9999 })
  assert.equal(parseMemoryFree('System-wide memory free percentage: 72%'), 72)
  const file = { project: 'A', title: '파일', done: 3, total: 5, unit: '개', pid: 9, updatedAt: 1 }
  assert.deepEqual(parseProgress(JSON.stringify(file)), file)
  for (const bad of ['', 'null', '{"title":1}', JSON.stringify({ ...file, total: 0 }), JSON.stringify({ ...file, pid: '9' })]) {
    assert.equal(parseProgress(bad), null)
  }
  assert.equal(oneLine('\n**끝**났어요 [글](https://example.com/x)\n둘째'), '끝났어요 글')
  assert.equal(oneLine('가'.repeat(200))?.length, 160)
  assert.equal(oneLine(null), null)
})

test('the stat column of ps tells stopped (T) from waiting-after-exit (Z), with spaces and Hangul in names intact', () => {
  const stats = ['T', 'T+', 'TN', 'S+', 'R', 'U', 'Z', 'SNs']
  const procs = parsePs(stats.map((stat, i) => psLine({ pid: 100 + i, stat, name: '한글 앱 도구', command: '/x/한글 앱 도구 --a b' })).join('\n'))
  assert.deepEqual(procs.map((p) => p.stopped), [true, true, true, false, false, false, false, false])
  assert.deepEqual(procs.map((p) => p.zombie), [false, false, false, false, false, false, true, false])
  assert.deepEqual(procs.map((p) => p.waiting), [false, false, false, false, false, true, false, false])
  assert.deepEqual([...new Set(procs.map((p) => `${p.name}|${p.command}|${p.pri}|${p.rss}`))], [`한글 앱 도구|/x/한글 앱 도구 --a b|31|${10 * 1024 * 1024}`])
})

test('causeOf: stderr of git and gh is classed into only three (no repository, sign-in or key, network), else null', () => {
  const noRepo = ['ERROR: Repository not found.\nfatal: Could not read from remote repository.', "GraphQL: Could not resolve to a Repository with the name 'o/a'. (repository)", 'remote: Not Found\nfatal: repository \'https://github.com/o/a.git/\' not found']
  const auth = ['git@github.com: Permission denied (publickey).', 'fatal: could not read Username for \'https://github.com\': terminal prompts disabled', 'fatal: Authentication failed for \'https://github.com/o/a.git/\'', 'To get started with GitHub CLI, please run:  gh auth login', 'HTTP 401: Bad credentials (https://api.github.com/graphql)', 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.']
  const network = ['ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known', 'fatal: unable to access \'https://github.com/o/a.git/\': Could not resolve host: github.com', 'ssh: connect to host github.com port 22: Network is unreachable', 'ssh: connect to host github.com port 22: Operation timed out', 'error connecting to api.github.com']
  for (const text of noRepo) assert.equal(causeOf(text), 'noRepo', text)
  for (const text of auth) assert.equal(causeOf(text), 'auth', text)
  for (const text of network) assert.equal(causeOf(text), 'network', text)
  // unknown text, empty text and a non-repository folder have no category
  // local file permission problems and rate limits (403) are not sign-in or key problems
  for (const text of ['', '   ', 'fatal: not a git repository (or any of the parent directories): .git', 'boom', 'a'.repeat(50), "error: cannot open '.git/FETCH_HEAD': Permission denied", "fatal: cannot change to '/x/y': Permission denied", 'HTTP 403: API rate limit exceeded']) assert.equal(causeOf(text), null, text)
  // case-insensitive, and even with secrets mixed in only the category is returned
  assert.equal(causeOf('error: REPOSITORY NOT FOUND token=ghp_SECRET0123456789 /Users/u/secret'), 'noRepo')
  // very long text (1MB) finishes quickly and is null without a match
  const started = Date.now()
  assert.equal(causeOf('x'.repeat(1024 * 1024)), null)
  assert.ok(Date.now() - started < 1000)
  // a match only at the end is still found (not just the front)
  assert.equal(causeOf(`${'x'.repeat(100_000)}\nPermission denied (publickey).`), 'auth')
})

test('ReadFailure: kind is attached separately without changing key and values, null if not given', () => {
  const plain = new ReadFailure('err.read.exitCode', { code: 1 })
  assert.deepEqual([plain.key, plain.vars, plain.kind], ['err.read.exitCode', { code: 1 }, null])
  const caused = new ReadFailure('err.read.exitCode', { code: 128 }, 'noRepo')
  assert.deepEqual([caused.key, caused.vars, caused.kind], ['err.read.exitCode', { code: 128 }, 'noRepo'])
  assert.equal(caused.message, plain.message.replace('1', '128'))
})
