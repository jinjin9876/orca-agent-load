// The only place that signals processes and changes priority. The caller decides what it may be done to.
// A pid is reused after a program ends, so act only on "that process", where both pid and start time match.

export interface ProcId {
  pid: number
  /** start time 'seconds.microseconds' (6 digits of microseconds) */
  start: string
}
export type SignalOp = 'stop' | 'cont' | 'term' | 'kill' | 'low' | 'normal'
export type SignalCode = 'ok' | 'gone' | 'changed' | 'denied' | 'failed'
export type Run = (file: string, args: readonly string[], timeout?: number) => Promise<string>

const OPS: readonly string[] = ['stop', 'cont', 'term', 'kill', 'low', 'normal'] satisfies SignalOp[]
const CODES: readonly string[] = ['ok', 'gone', 'changed', 'denied', 'failed'] satisfies SignalCode[]
const START = /^\d+\.\d{6}$/
/** Upper end of pid_t. Python's ctypes silently truncates larger numbers into another pid (for example 1). */
const MAX_PID = 2 ** 31 - 1
const TIMEOUT = 2000

/**
 * Arguments: what to do (identify or a signal name), my uid, targets (pid for identify, otherwise pid:start time).
 * Answer: one line per target and end at the last. Without end it did not finish.
 *
 * - The audit token changes when a pid is reused. Get the token first, check the pid's start time, then signal with that
 *   token (proc_signal_with_audittoken). A change at any point is caught by one of the two.
 *   Field 1 of the token is the uid, field 5 the pid. Nothing is done if the uid is not mine.
 * - Priority cannot be changed through the token. Check the start time before and after, and if it differs undo the lowering
 *   at once. normal (0) only releases an outside lowering and never raises above the original, so it is not undone.
 *   Remaining gap: if the pid is reused in the tiny moment between checking and changing, an outside lowering of the new
 *   process may be released (normal, and when undoing low). The same applies when retrying as below.
 * - At the moment a program turns into another (exec), pid and start time stay but the token changes. Then no token is
 *   obtained, or "gone" or "no permission" comes briefly. Retry from the start for 50ms, at least three times (again).
 * - stop, low and normal arriving at that moment may be reported as received and then dropped (15 to 20% of freshly started
 *   children). It is released when the exec finishes. So after sending all, settle watches for a while whether it stays; if
 *   it was released and the token's version number (field 7) also changed, send again.
 *   If the version is unchanged someone else may have resumed or restored it on purpose, so do not send again. failed if it
 *   never takes.
 *   Remaining gap: if another party restores it and the process then execs, it looks the same as a drop and is sent again.
 *   So opposite actions are never sent to one target at once (control.ts does one at a time).
 *   A lowered process execs slowly too and is released late (up to 0.26s seen on a busy Mac). So watch lowered ones for
 *   0.4s and the rest for 0.1s.
 *   term and kill were never dropped (200 tries each), and cont is not verified because some programs stop themselves again.
 * - Every function used is looked up at the very start; if one is missing it ends before doing anything.
 */
const SIGNAL_PY = `
import ctypes, errno, signal, sys, time
from ctypes import POINTER, byref, c_int, c_uint, c_uint32, c_uint64, c_void_p
L = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
C = ctypes.CDLL(None, use_errno=True)
Token = c_uint32 * 8
class Info(ctypes.Structure):
    _fields_ = [('head', c_uint32 * 12), ('comm', ctypes.c_char * 48), ('mid', c_uint32 * 6), ('sec', c_uint64), ('usec', c_uint64)]
def sym(lib, name, res, *args):
    f = getattr(lib, name)
    f.restype, f.argtypes = res, list(args)
    return f
proc_pidinfo = sym(L, 'proc_pidinfo', c_int, c_int, c_int, c_uint64, c_void_p, c_int)
signal_token = sym(L, 'proc_signal_with_audittoken', c_int, POINTER(Token), c_int)
name_port = sym(C, 'task_name_for_pid', c_int, c_uint, c_int, POINTER(c_uint))
task_info = sym(C, 'task_info', c_int, c_uint, c_uint, c_void_p, POINTER(c_uint))
setpriority = sym(C, 'setpriority', c_int, c_int, c_uint, c_int)
self_task = c_uint.in_dll(C, 'mach_task_self_').value

SIGNALS = {'stop': signal.SIGSTOP, 'cont': signal.SIGCONT, 'term': signal.SIGTERM, 'kill': signal.SIGKILL}
PRIORITIES = {'low': 0x1000, 'normal': 0}  # PRIO_DARWIN_BG, 0
WHY = {errno.EPERM: 'denied', errno.EACCES: 'denied', errno.ESRCH: 'gone'}
# How to tell it took effect. head[0] is pbi_flags (0x10000: lowered from outside, 0x8000: self-lowered with taskpolicy -b), head[1] is pbi_status (4: stopped).
HOLDS = {'stop': lambda i: i.head[1] == 4, 'low': lambda i: i.head[0] & 0x10000, 'normal': lambda i: not i.head[0] & 0x10000}
sent = {}  # per pid: the plate number when it was last accepted or seen to take effect. Not written when sending failed, so it is sent again
clock = time.monotonic

def number(text):
    pid = int(text)
    if not 1 < pid < 2 ** 31: sys.exit(2)
    return pid

def token_of(pid):
    port, token, count = c_uint(0), Token(), c_uint(8)
    if name_port(self_task, pid, byref(port)) != 0: return None
    if task_info(port.value, 15, token, byref(count)) != 0: return None  # TASK_AUDIT_TOKEN
    return token

def read(pid):
    info = Info()
    ctypes.set_errno(0)
    if proc_pidinfo(pid, 3, 0, byref(info), ctypes.sizeof(info)) == ctypes.sizeof(info): return info, None  # PROC_PIDTBSDINFO
    return None, WHY.get(ctypes.get_errno(), 'failed')

def began(info): return '%d.%06d' % (info.sec, info.usec)

# attempt returns (answer, worth trying again?)
def again(attempt, end):
    end, tries = min(end, clock() + 0.05), 0
    while True:
        answer, retry = attempt()
        tries += 1
        if not retry or (tries >= 3 and clock() >= end): return answer
        time.sleep(0.001)

def find(pid, uid):
    token = token_of(pid)
    info, why = read(pid)
    if info is None: return None, False
    if token is None: return None, True
    return (began(info) if token[1] == uid and token[5] == pid else None), False

def once(op, pid, start, uid):
    token = token_of(pid)
    info, why = read(pid)
    if info is None: return why, False
    if began(info) != start: return 'changed', False
    if token is None: return 'failed', True
    if token[1] != uid: return 'denied', False
    if token[5] != pid: return 'failed', False
    if op in SIGNALS:
        r = signal_token(byref(token), SIGNALS[op])
        if r == 0:
            sent[pid] = token[7]
            return 'ok', False
    else:
        ctypes.set_errno(0)
        if setpriority(4, pid, PRIORITIES[op]) == 0:  # PRIO_DARWIN_PROCESS
            after, why = read(pid)
            if after and began(after) == start:
                sent[pid] = token[7]
                return 'ok', False
            if op == 'low' and why != 'gone': setpriority(4, pid, 0)
            # It could not be read after taking effect, so this is not denied. The revert may or may not have taken effect
            return ('changed' if after else 'gone' if why == 'gone' else 'failed'), False
        r = ctypes.get_errno()
    # It was alive as mine a moment ago, so 'not found' is not gone. If it really ended, the retry catches it above.
    return ('denied' if WHY.get(r) == 'denied' else 'failed'), r in (errno.ESRCH, errno.EPERM)

def settle(op, uid, starts, answers):
    end = clock() + 0.6
    since = {pid: clock() for pid in starts if answers[pid] == 'ok'}
    while since:
        time.sleep(0.01)
        for pid in list(since):
            token = token_of(pid)  # Read before the status. If an exec finishes in between, the plate number looks different on the next round
            info, why = read(pid)  # check
            now = clock()
            # An earlier send may have taken effect, so once checking has started, do not answer denied
            if info is None: answers[pid] = 'gone' if why == 'gone' else 'failed'
            elif began(info) != starts[pid]: answers[pid] = 'changed'
            elif HOLDS[op](info):
                if token is not None: sent[pid] = token[7]
                if now - since[pid] < (0.4 if info.head[0] & 0x18000 else 0.1): continue
            elif now >= end: answers[pid] = 'failed'
            elif token is None or token[7] == sent[pid]:
                since[pid] = now
                continue
            else:
                answer = again(lambda: once(op, pid, starts[pid], uid), end)
                since[pid] = clock()
                if answer not in ('gone', 'changed'): continue
                answers[pid] = answer
            del since[pid]

op, uid, rest = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
if op == 'identify':
    end = clock() + 0.3
    for pid in [number(a) for a in rest]:
        start = again(lambda: find(pid, uid), end)
        if start: print(pid, start)
else:
    if op not in SIGNALS and op not in PRIORITIES: sys.exit(2)
    starts = {number(pid): start for pid, start in (a.split(':') for a in rest)}
    end = clock() + 0.3
    answers = {pid: again(lambda: once(op, pid, start, uid), end) for pid, start in starts.items()}
    if op in HOLDS: settle(op, uid, starts, answers)
    for pid in starts: print(pid, answers[pid])
print('end')
`

const invalid = () => Object.assign(new Error('invalid_params'), { code: 'invalid_params' })
const isPid = (pid: unknown) => typeof pid === 'number' && Number.isInteger(pid) && pid > 1 && pid <= MAX_PID

/**
 * Calls Python and returns the lines before end. unsupported if it cannot run or the answer is short. The original error
 * contains the command text, so it is dropped.
 */
async function ask(run: Run, args: readonly string[]): Promise<string[]> {
  let text: string
  try {
    text = await run('/usr/bin/python3', ['-I', '-S', '-c', SIGNAL_PY, args[0], String(process.getuid()), ...args.slice(1)], TIMEOUT)
  } catch {
    throw new Error('unsupported')
  }
  const lines = text.split('\n')
  if (lines.pop() !== '' || lines.pop() !== 'end') throw new Error('unsupported')
  return lines
}

/** Reads 'pid value' lines. unsupported on a pid not asked for, a repeated pid or a value of the wrong shape. */
function answers(lines: readonly string[], asked: ReadonlySet<number>, ok: (value: string) => boolean): Map<number, string> {
  const out = new Map<number, string>()
  for (const line of lines) {
    const [head, value, ...extra] = line.split(' ')
    const pid = Number(head)
    if (!asked.has(pid) || out.has(pid) || value === undefined || !ok(value) || extra.length) throw new Error('unsupported')
    out.set(pid, value)
  }
  return out
}

/** Ended processes are left out, and so are other users'. Being left out does not prove it ended; check that with ps. */
export async function identify(run: Run, pids: readonly number[]): Promise<Map<number, ProcId>> {
  if (!Array.isArray(pids) || !pids.every(isPid)) throw invalid()
  const asked = new Set(pids)
  if (!asked.size) return new Map()
  const found = answers(await ask(run, ['identify', ...[...asked].map(String)]), asked, (v) => START.test(v))
  return new Map([...found].map(([pid, start]) => [pid, { pid, start }]))
}

/**
 * Sends in order, one answer per pid. Throws 'unsupported' without Python or the macOS functions.
 * Throwing does not mean nothing was sent: cut off by a time limit or with a broken answer, how far it got is unknown.
 * So after a throw always read ps again to see what happened: stat for signals, pri for priority (low does not change stat).
 * failed is the same: it may have been sent without being confirmed, so when undoing, undo the failed ones too.
 * gone and changed include processes that ended between sending and checking; the original is gone, so nothing to undo.
 * ok for stop, low and normal means it was seen to stay for a while (0.4s for lowered ones, else 0.1s). The answer is that
 * much later, about 1.3s at the longest.
 * On a very busy Mac, low, and stop sent to a lowered process, can be released after ok. What was recorded is checked again
 * later with pri and stat of ps.
 * During an exec ps briefly reads pri as 0 or 46, so never decide from a single read.
 * The macOS functions are all looked up first, so without them even the read-only identify throws. If identify works, it
 * was a one-off interruption. The reverse does not hold: on a very busy Mac both hit the time limit, which is no proof the
 * functions are missing.
 */
export async function send(run: Run, op: SignalOp, targets: readonly ProcId[]): Promise<Map<number, SignalCode>> {
  // If any is odd, send nothing. The same for a null coming from a broken record.
  const sound = (t: ProcId) => !!t && isPid(t.pid) && typeof t.start === 'string' && START.test(t.start)
  if (!OPS.includes(op) || !Array.isArray(targets) || !targets.every(sound)) throw invalid()
  const asked = new Set(targets.map((t) => t.pid))
  if (asked.size !== targets.length) throw invalid()
  if (!targets.length) return new Map()
  const lines = await ask(run, [op, ...targets.map((t) => `${t.pid}:${t.start}`)])
  const codes = answers(lines, asked, (v) => CODES.includes(v))
  if (codes.size !== asked.size) throw new Error('unsupported')
  return codes as Map<number, SignalCode>
}
