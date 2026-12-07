#!/usr/bin/env python3
# settings-version: 1
"""Quick lane: a build or UI test that finishes within 10 minutes starts right away even when the Mac is busy.

Usage: quick.py <build|test> -- <command...>     (if you need shell syntax: -- bash -c '...')
- If check.sh says OK, the command just runs in the normal line (no time limit, the quick lane is not used).
- If it says wait, the command runs in the quick lane: one at a time on the whole Mac, and only when free memory is 20% or more.
  After 10 minutes the command and its children are stopped with exit code 124. For the same job, queue in the normal line with check.sh <kind> --wait.
  If settings.json has quick (0-3), that many run at once. With 0 there is no quick lane: it queues in the normal line with check.sh <kind> --wait for up to 10 minutes.
- If the quick lane is full or memory is short, it waits up to 10 minutes and then exits with 75 (the command is not started).
- Any other exit code is the command's own. Notices are 'QUICK ...' lines on stderr.
Starting an emulator or simulator holds memory for a long time, so it does not go in the quick lane (check.sh emulator).
Known limit: if this process dies from SIGKILL the command stays without a limit. A process that slipped out into a new session (a Gradle daemon) is not stopped.
Self-test: quick.py --selftest
"""
import fcntl, os, re, signal, subprocess, sys, time
sys.dont_write_bytecode = True  # leave no __pycache__ in the shared folder
try:
    import ticket
except Exception as e:
    ticket = None
    print(f"NOTE could not load ticket.py, running with a single quick lane: {e}", file=sys.stderr)

HERE = os.path.dirname(os.path.abspath(__file__))
LIMIT = float(os.environ.get("QUICK_LIMIT", 600))
WAIT = float(os.environ.get("QUICK_WAIT", 600))
LOCK = os.environ.get("QUICK_LOCK", os.path.join(HERE, ".quick.lock"))
HISTORY = os.environ.get("HISTORY_LOG", os.path.join(HERE, "history.log"))
CHECK = os.environ.get("QUICK_CHECK", os.path.join(HERE, "check.sh"))
# The expected time on the ticket (quick-lane work ends within 10 minutes) and the pid whose end releases the held slot
ENV = {"EST_MIN": "10", **os.environ, "TICKET_OWNER": str(os.getpid())}


def say(s):
    print("QUICK " + s, file=sys.stderr, flush=True)


# Names are cleaned like clean_chars in ticket.py (kept separate because quick.py must run without ticket.py).
# scheduler/name_cases.json tests both.
SPLITTERS = re.compile("[" + "".join(re.escape(chr(a)) + "-" + re.escape(chr(b)) for a, b in (
    (0x00, 0x20), (0x7F, 0xA0), (0x5C, 0x5C), (0x1680, 0x1680), (0x2000, 0x200A), (0x2028, 0x2029), (0x202F, 0x202F), (0x205F, 0x205F), (0x3000, 0x3000), (0xFEFF, 0xFEFF))) + "]")


def clean_chars(name):
    return SPLITTERS.sub("_", name)[:80]


def log(result, info):
    g = lambda k: (re.search(rf"\b{k}=([^\s)/]+)", info) or [0, "0"])[1]
    proj = (re.search(r"\bproject=(\S+?)(?=\)$| |$)", info) or [0, "0"])[1]  # a name may contain brackets: strip only the very last )
    with open(HISTORY, "a") as f:
        f.write(f"{int(time.time())} quick {result} {g('load')} {g('emulators')} {g('builds')} {g('fg')} {'-' if proj in ('0', 'none') else clean_chars(proj)} {os.getpid()}\n")


def memfree():
    if "QUICK_MEM" in os.environ:
        return int(os.environ["QUICK_MEM"])
    m = re.search(r"(\d+)%", subprocess.run(["memory_pressure", "-Q"], capture_output=True, text=True).stdout)
    return int(m.group(1)) if m else 100


MOST = 3  # the largest number of quick lanes


def lanes():
    """Number of quick lanes. One, as before, if the settings are missing or broken."""
    if "QUICK_LANES" in os.environ:
        return int(os.environ["QUICK_LANES"])
    s = ticket.settings() if ticket else None
    return s["quick"] if s else 1


def grab(n):
    """Lock file of one free quick lane, or None if all are taken. The first lock keeps its old name so it also excludes the old version.
    Looks past n as well, to count jobs started before the number of lanes was reduced. Only one caller looks at a time,
    so a lock held just for looking is not counted as a running job."""
    guard = open(LOCK + ".scan", "a")
    for _ in range(40):
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            time.sleep(0.05)  # if not released after 2 seconds (the looker stopped), look anyway
    mine, busy = None, 0
    for i in range(1, MOST + 1):
        path = LOCK if i == 1 else f"{LOCK}.{i}"
        if i > n and not os.path.exists(path):
            continue
        f = open(path, "a")
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            busy += 1
        else:
            if i <= n and not mine:
                mine = f
                continue
        f.close()
    if mine and busy < n:
        return mine
    if mine:
        mine.close()


def run(cmd, limit, **kw):
    """Runs the command in a new process group. Past `limit` seconds, stops the group and returns 124."""
    p = subprocess.Popen(cmd, start_new_session=True, **kw)

    def stop():
        for sig, grace in ((signal.SIGTERM, 15), (signal.SIGKILL, 5)):
            try:
                os.killpg(p.pid, sig)
            except (ProcessLookupError, PermissionError):
                break
            end = time.time() + grace
            while time.time() < end:
                p.poll()
                try:
                    os.killpg(p.pid, 0)
                except (ProcessLookupError, PermissionError):
                    return
                time.sleep(0.2)

    def on_signal(num, _):
        stop()
        sys.exit(128 + num)

    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, on_signal)
    try:
        rc = p.wait(limit)
    except subprocess.TimeoutExpired:
        stop()
        return 124
    return 128 - rc if rc < 0 else rc


def main(argv):
    if len(argv) < 3 or argv[0] not in ("build", "test") or argv[1] != "--":
        print(__doc__, file=sys.stderr)
        return 64
    kind, cmd = argv[0], argv[2:]
    c = subprocess.run([CHECK, kind], capture_output=True, text=True, env={**ENV, "HISTORY_LOG": "/dev/null"})
    info = c.stdout.strip()
    sys.stderr.write(c.stderr)  # the NOTE saying settings or tickets could not be used
    if c.returncode == 0:
        log("OK_NORMAL", info)
        say("the Mac has room, running in the normal line. " + info)
        return run(cmd, None)
    if c.returncode != 1:
        say(f"check failed (exit code {c.returncode}), not starting: {info}")
        return 75
    start, why = time.time(), None
    while True:
        n = lanes()
        if n == 0:
            say("the quick lane is turned off in the settings, so queueing in the normal line")
            # the current way checks every 5 minutes, so allow one more minute for the 10th-minute check to finish
            if run([CHECK, kind, "--wait"], max(0, start + WAIT * 1.1 - time.time()), stdout=sys.stderr, env=ENV) != 0:
                say(f"did not get a slot, not starting. To wait longer: {HERE}/check.sh {kind} --wait")
                return 75
            return run(cmd, None)  # check.sh already logged it
        lock = grab(n)  # locked as long as this variable holds the file
        if lock:
            if memfree() >= 20:
                break
            lock.close()
        now = "WAIT_MEM" if lock else "WAIT_QUICK"
        if now != why:
            why = now
            log(why, info)
            say("waiting: " + ("free memory is under 20%" if why == "WAIT_MEM" else "another short job is using the quick lane"))
        if time.time() - start >= WAIT:
            say(f"did not get a slot, not starting. For the normal line: {HERE}/check.sh {kind} --wait")
            return 75
        time.sleep(min(10, WAIT / 5))
    log("OK_QUICK", info)
    say(f"starting in the quick lane ({LIMIT / 60:.0f} min limit). {info}")
    t = time.time()
    rc = run(cmd, LIMIT)
    if rc == 124 and time.time() - t >= LIMIT:
        log("TIMEOUT", info)
        say(f"stopped after {LIMIT / 60:.0f} min. This is not a short job, so use the normal line: {HERE}/check.sh {kind} --wait")
    else:
        log("DONE", info)
        say(f"finished in {time.time() - t:.0f}s")
    return rc


def selftest():
    import tempfile
    d = tempfile.mkdtemp()
    fake = lambda rc: (lambda p: (open(p, "w").write(f"#!/bin/bash\necho 'X (BUSY=1 load=9.5 fg=8 cores=16 emulators=1/2 builds=2/3 tests=0/4 project=P)'\nexit {rc}\n"), os.chmod(p, 0o755), p)[2])(f"{d}/c{rc}")
    env = {**os.environ, "QUICK_LANES": "1", "QUICK_LOCK": d + "/l", "HISTORY_LOG": d + "/h", "QUICK_LIMIT": "2", "QUICK_WAIT": "1", "QUICK_MEM": "50", "QUICK_CHECK": fake(1)}
    q = lambda *a, **e: subprocess.Popen([sys.executable, __file__, "build", "--", *a], env={**env, **e}, stderr=subprocess.DEVNULL)
    alive = lambda f: os.path.exists(f) and subprocess.run(["ps", "-p", open(f).read().strip()], capture_output=True).returncode == 0
    hist = lambda: [l.split()[2] for l in open(d + "/h")]
    assert q("bash", "-c", "exit 7").wait() == 7 and hist() == ["OK_QUICK", "DONE"]
    assert open(d + "/h").readline().split()[3:8] == ["9.5", "1", "2", "8", "P"]
    assert q("bash", "-c", f"sleep 60 & echo $! > {d}/k1; wait").wait() == 124 and not alive(d + "/k1") and hist()[-1] == "TIMEOUT"  # stops the children too
    a = q("sleep", "3", QUICK_LIMIT="9"); time.sleep(0.7)
    assert q("touch", d + "/no").wait() == 75 and not os.path.exists(d + "/no") and hist()[-1] == "WAIT_QUICK"  # one at a time
    assert a.wait() == 0 and q("true").wait() == 0  # released for the next one
    assert q("true", QUICK_MEM="10").wait() == 75 and hist()[-1] == "WAIT_MEM"
    assert q("sleep", "3", QUICK_CHECK=fake(0)).wait() == 0 and hist()[-1] == "OK_NORMAL"  # the normal queue has no limit
    b = q("bash", "-c", f"echo $$ > {d}/k2; sleep 60", QUICK_LIMIT="60"); time.sleep(1); b.terminate()
    assert b.wait() == 143 and not alive(d + "/k2")  # the command stops when the caller interrupts
    assert q("true").wait() == 0
    a, b = (q("sleep", "3", QUICK_LANES="2", QUICK_LIMIT="9") for _ in "ab"); time.sleep(1)  # with two lanes, two run and the third waits
    assert q("true", QUICK_LANES="2").wait() == 75 and hist()[-1] == "WAIT_QUICK" and a.wait() == 0 and b.wait() == 0
    l2 = open(d + "/l.2", "a"); fcntl.flock(l2, fcntl.LOCK_EX)  # a second-lane job started before the lanes were reduced still blocks the free first lane
    assert q("true").wait() == 75 and q("true", QUICK_LANES="2").wait() == 0
    l2.close()
    before = len(hist())
    assert q("touch", d + "/no", QUICK_LANES="0").wait() == 75 and not os.path.exists(d + "/no") and len(hist()) == before  # 0 means the normal queue only
    p = f"{d}/late"; open(p, "w").write("#!/bin/bash\n[ \"$2\" = --wait ]\n"); os.chmod(p, 0o755)
    assert q("bash", "-c", "exit 6", QUICK_LANES="0", QUICK_CHECK=p).wait() == 6 and len(hist()) == before  # no limit once obtained by waiting
    print("selftest OK")


if __name__ == "__main__":
    sys.exit(selftest() if sys.argv[1:] == ["--selftest"] else main(sys.argv[1:]))
