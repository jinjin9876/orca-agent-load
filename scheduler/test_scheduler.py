#!/usr/bin/env python3
"""Tests of the check scripts. Run from the repository only: python3 scheduler/test_scheduler.py
The clock and the process list are replaced with fake commands put first on PATH. The only things really started are a
short sleep and check.sh, and every home is a folder made by mkdtemp.
testdata/check.before.sh is check.sh as it was before this version, used only to see that the "current" preset gives the
same decision, machine words, log and exit code. The human-readable text was changed to English, so it is not compared
(HumanText only checks that it is English)."""
import ast, concurrent.futures, fcntl, glob, itertools, json, os, re, shutil, signal, subprocess, sys, tempfile, time, unittest
from unittest import mock

sys.dont_write_bytecode = True
SRC = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SRC)
import autoscale, ticket, wait_report

# The real xcodebuild, xcrun and orca must never run in these tests. Every fake PATH has this folder behind the fakes and in front of the system
# folders: a tool without a fake lands here, writes `hit` and fails (tearDownModule fails the whole run if there is one).
POISON = tempfile.mkdtemp(prefix="sched-poison-")
for _name in ("xcodebuild", "xcrun", "orca", "simctl"):
    with open(f"{POISON}/{_name}", "w") as _f:
        _f.write(f'#!/bin/bash\necho "$0 $*" >> "{POISON}/hit"\nexit 99\n')
    os.chmod(f"{POISON}/{_name}", 0o755)
os.environ["PATH"] = f"{POISON}:" + os.environ.get("PATH", "/usr/bin:/bin")


def _no_real_ps(timeout=10):
    with open(f"{POISON}/hit", "a") as f:
        f.write("ticket.ps_text() was called in the test process without a fake (it would read this Mac's real process list)\n")
    return None


def tearDownModule():
    hit = os.path.exists(f"{POISON}/hit") and open(f"{POISON}/hit").read()
    shutil.rmtree(POISON, True)
    assert not hit, f"a real xcodebuild, xcrun, simctl or orca would have run: {hit}"


ticket.ps_text = _no_real_ps   # tests that look at processes put their own (mock.patch.object) or run ticket.py in a subprocess with a fake ps first on PATH

T0 = 1796190000
GOOD = {"version": 1, "emulator": 2, "build": 3, "quick": 1, "auto": True, "preset": "current", "priority": [], "focus": None,
        "projects": {"demo-ios": "alpha", "demo-board": "epsilon"}}
FAKES = {
    # a fake clock if the argument-less clock file exists, otherwise the real one
    "date": '[ -f "$F/clock" ] && [ "$*" = +%s ] && exec cat "$F/clock"; exec /bin/date "$@"',
    "sleep": '[ -f "$F/clock" ] || exec /bin/sleep 0.2\necho $(( $(cat "$F/clock") + $1 )) > "$F/clock.new"; mv "$F/clock.new" "$F/clock"\necho "$1" >> "$F/naps"\n[ -f "$F/on_sleep" ] && . "$F/on_sleep"; exit 0',
    "sysctl": 'case "$2" in hw.ncpu) echo 16 ;; vm.loadavg) l=$(cat "$F/load"); echo "{ $l $l $l }" ;; esac',
    "ps": 'case "$*" in "-Ao pri=,pcpu=,comm=") cat "$F/pri" ;; "-Ao pid=,command=") cat "$F/tests" ;; "-Ao pid=,ucomm=,command=") cat "$F/ucomms" "$F/javas" 2>/dev/null; for p in $(cat "$F/builds"); do echo "$p java /x/bin/java -cp x org.gradle.wrapper.GradleWrapperMain"; done; for f in "$F"/run/*; do [ -f "$f" ] && kill -0 "${f##*/}" 2>/dev/null && echo "${f##*/} java /x/bin/java -cp x org.gradle.wrapper.GradleWrapperMain"; done; exit 0 ;; "-Ao pid=,uid=,etime=,command=") [ -f "$F/real_ps" ] && { /bin/ps "$@" | /usr/bin/grep -F " $F/bin/xcodebuild "; exit 0; }; [ -f "$F/xps_slow" ] && /bin/sleep "$(cat "$F/xps_slow")"; cat "$F/xps" 2>/dev/null; exit 0 ;; *) [ -f "$F/no_ps" ] && exit 1; exec /bin/ps "$@" ;; esac',
    "pgrep": 'case "$2" in *qemu*) cat "$F/emus" ;; *GradleWrapperMain*) cat "$F/builds"; for f in "$F"/run/*; do [ -f "$f" ] && kill -0 "${f##*/}" 2>/dev/null && echo "${f##*/}"; done ;; esac; exit 0',
    "lsof": 'for p in $(echo "$3" | tr , " "); do [ -f "$F/cwd/$p" ] && printf "p%s\\nfcwd\\nn%s\\n" "$p" "$(cat "$F/cwd/$p")"; done; exit 0',
    "xcrun": 'cat "$F/sims"',
    # the real xcodebuild must never run in a test: this one only answers -checkFirstLaunchStatus (exit code from xcode_rc, default 0) and logs every call
    "xcodebuild": 'echo "$*" >> "$F/xcodebuild_calls"; [ "$*" = -checkFirstLaunchStatus ] || exit 64; [ -f "$F/xcode_leave" ] && { ( /usr/bin/perl -e \'use POSIX qw(setsid); setsid(); exec { "/usr/bin/perl" } $ARGV[0], "-e", "sleep 600", "--", "-runFirstLaunch"\' "$F/bin/xcodebuild" </dev/null >/dev/null 2>&1 & echo $! >> "$F/fake_pids"; p=$!; for i in $(seq 40); do /bin/ps -p $p -o command= | grep -q \'xcodebuild -e sleep\' && break; /bin/sleep 0.05; done ); }; [ -f "$F/xcode_hang" ] && { echo $$ >> "$F/fake_pids"; exec /bin/sleep 600; }; exit "$(cat "$F/xcode_rc" 2>/dev/null || echo 0)"',
    # orca stands for the Orca CLI that posts to Slack: logs its arguments and the text, answers orca_rc (default 0), orca_sleep seconds late
    "orca": 'n=$(( $(cat "$F/orca_calls" 2>/dev/null | wc -l) + 1 )); [ "$4" = --text-file ] && cp "$5" "$F/orca_text_$n"; echo "$*" >> "$F/orca_calls"; [ -f "$F/orca_sleep" ] && /bin/sleep "$(cat "$F/orca_sleep")"; exit "$(cat "$F/orca_rc" 2>/dev/null || echo 0)"',
    "memory_pressure": 'echo "System-wide memory free percentage: $(cat "$F/mem")%"',
}


class World:
    """One fake Mac: copies of the scripts and fake commands in a temporary folder."""

    def __init__(self, test, clock=True, **state):
        self.dir = os.path.realpath(tempfile.mkdtemp(prefix="sched-"))
        self.keep_user_paths = False   # the old check.sh (check.before.sh) gets /Users/u/… as written
        test.addCleanup(shutil.rmtree, self.dir, True)
        test.addCleanup(self.drain)   # (runs first: cleanups run last to first)
        self.f, self.d = self.dir + "/fake", self.dir + "/mac-load"
        for p in ("bin", "cwd", "run"):
            os.makedirs(f"{self.f}/{p}")
        os.makedirs(self.d)
        for n in ("check.sh", "quick.py", "autoscale.py", "usage_gate.py", "wait_report.py", "ticket.py", "gate.sh"):
            shutil.copy(f"{SRC}/{n}", self.d)
        shutil.copy(f"{SRC}/testdata/check.before.sh", self.d)
        for n, body in FAKES.items():
            self.put(f"bin/{n}", f"#!/bin/bash\n{body}\n")
            os.chmod(f"{self.f}/bin/{n}", 0o755)
        self.state(load="2.00", fg=0, emus=[], builds=[], tests=[], sims=[], mem=60, **({"clock": T0} if clock else {}))
        self.state(**state)
        self.write("history.log", "")

    def drain(self, seconds=10):
        """Waits until nothing of this fake Mac is running any more (a watchdog or an alert sender that check.sh started in the background):
        after its folder is gone it would find the real tools and the real process list."""
        if not wait_for(lambda: subprocess.run(["/usr/bin/pgrep", "-U", str(os.getuid()), "-f", self.dir], capture_output=True).returncode != 0, seconds):
            for pid in subprocess.run(["/usr/bin/pgrep", "-U", str(os.getuid()), "-f", self.dir], capture_output=True, text=True).stdout.split():   # (only what has this fake Mac's own folder in its command)
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except OSError:
                    pass
            raise AssertionError("a background helper of the fake Mac was still running after 10 seconds")

    def at(self, path):
        """/Users/u/… in the test text means the same place under this fake Mac's home (a temporary folder). Names also follow the
        $HOME rules, so the home has to be right."""
        return path if self.keep_user_paths or not path.startswith("/Users/u/") else self.dir + path[len("/Users/u"):]

    def put(self, name, text):
        with open(f"{self.f}/{name}", "w") as f:
            f.write(text)

    def state(self, **s):
        for k, v in s.items():
            if k == "fg":
                self.put("pri", f"31 {v * 100}.0 /bin/work\n20 900.0 /bin/polite\n")
            elif k == "tests":
                self.browsers([x for p in v for x in ((p, "/x/chrome-headless-shell", "--headless"), (f"{p}9", "/x/chrome-headless-shell", "--type=renderer"))])
            elif k == "sims":
                self.put("sims", "== Devices ==\n-- iOS 26.5 --\n" + "".join(f"    iPhone {u[:2]} ({u}) (Booted) \n" for u in v))
            elif k == "cwd":
                for p, path in v.items():
                    self.put(f"cwd/{p}", self.at(path))
            else:
                self.put(k, "".join(f"{x}\n" for x in v) if isinstance(v, list) else f"{v}\n")

    def browsers(self, rows):
        """rows: (pid, executable, arguments). Makes both shapes: command= for the old check.sh and ucomm=,command= for the current
        one. ucomm is the first 16 characters of the file name."""
        self.put("tests", "".join(f"{p} {c} {a}\n" for p, c, a in rows))
        self.put("ucomms", "".join(f"{p} {os.path.basename(c)[:16]:16} {c} {a}\n" for p, c, a in rows))

    def write(self, name, data):
        with open(f"{self.d}/{name}", "w") as f:
            f.write(data if isinstance(data, str) else json.dumps(data))

    def settings(self, **kw):
        self.write("settings.json", {**GOOD, **kw})

    def popen(self, *args, cwd="/Users/u/work/Me", script="check.sh", **env):
        run = 'pwd() { echo "$FAKE_PWD"; }; export -f pwd; exec "$0" "$@"'
        e = {"PATH": f"{self.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": self.dir, "F": self.f, "FAKE_PWD": self.at(cwd), "USAGE_PCT": "10", "LC_ALL": "en_US.UTF-8", **env}
        return subprocess.Popen(["/bin/bash", "-c", run, f"{self.d}/{script}", *args], env=e, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=self.dir)

    def run(self, *args, **kw):
        p = self.popen(*args, **kw)
        out, err = p.communicate(timeout=60)
        return p.returncode, out, err

    def history(self):
        with open(f"{self.d}/history.log") as f:
            return [l.split() for l in f]

    def results(self):
        return [r[2] for r in self.history()]

    def queue(self):
        q = f"{self.d}/queue"
        return sorted(n for n in os.listdir(q) if re.fullmatch(r"\d+\.json", n)) if os.path.isdir(q) else []

    def waiter(self, test, kind, project, since, est=None, mtime=None):
        """stands in for a queued check.sh (really a sleep) and its ticket"""
        p = subprocess.Popen(["check.sh", "30"], executable="/bin/sleep")
        test.addCleanup(p.wait)
        test.addCleanup(p.kill)
        os.makedirs(f"{self.d}/queue", exist_ok=True)
        path = f"{self.d}/queue/{p.pid}.json"
        with open(path, "w") as f:
            json.dump({"version": 1, "pid": p.pid, "kind": kind, "project": project, "since": since, "est": est, "reason": "WAIT_COUNT"}, f)
        os.utime(path, (mtime or T0,) * 2)
        return p


class Order(unittest.TestCase):
    def test_shared_cases(self):
        with open(f"{SRC}/order_cases.json", encoding="utf-8") as f:
            cases = json.load(f)
        self.assertEqual({c["settings"]["preset"] for c in cases}, set(ticket.PRESETS) - {"current"})
        for c in cases:
            for kind, want in c["expected"].items():
                for shuffled in (c["tickets"], c["tickets"][::-1]):
                    got = ticket.order([t for t in shuffled if t["kind"] == kind], ticket.normalize(c["settings"]), c["now"], c["lastOk"].get(kind, {}))
                    self.assertEqual([t["pid"] for t in got], want, c["name"])


class Settings(unittest.TestCase):
    def test_good(self):
        self.assertEqual(ticket.parse_settings(json.dumps(GOOD)), GOOD)
        short = {k: GOOD[k] for k in ("version", "emulator", "build", "quick", "auto", "preset")}
        self.assertEqual(ticket.parse_settings(json.dumps({**short, "new": 1}))["priority"], [])

    def test_rejected(self):
        bad = [("version", 2), ("version", True), ("emulator", 0), ("emulator", 5), ("emulator", "2"), ("emulator", 2.0), ("emulator", True), ("build", 0), ("build", 6),
               ("quick", -1), ("quick", 4), ("quick", None), ("auto", 1), ("auto", "true"), ("preset", "fast"), ("preset", []), ("priority", "alpha"), ("priority", [1]),
               ("priority", None), ("focus", 3), ("projects", []), ("projects", {"A": 1})]
        for k, v in bad:
            with self.assertRaises(ValueError, msg=(k, v)):
                ticket.parse_settings(json.dumps({**GOOD, k: v}))
        for k in ("version", "emulator", "build", "quick", "auto", "preset"):
            with self.assertRaises(ValueError, msg=k):
                ticket.parse_settings(json.dumps({x: y for x, y in GOOD.items() if x != k}))
        for text in ("", "{", "[]", "null", "3", "[" * 100000):
            with self.assertRaises(ValueError):
                ticket.parse_settings(text)

    def test_caps(self):
        s = {**GOOD, "emulator": 3, "build": 4}
        for limits, auto, want in [
            ("", True, (3, 4)),
            ("MAX_EMU=2\nMAX_BUILD=3\n", True, (3, 4)),                                      # values written before the setting are not used
            ("MAX_EMU=2\nMAX_BUILD=1\nSET_EMU=3\nSET_BUILD=4\n", True, (2, 1)),              # lowered value
            ("MAX_EMU=1\nMAX_BUILD=1\nSET_EMU=2\nSET_BUILD=4\n", True, (3, 1)),              # whoever changed the set number gets the new one at once
            ("MAX_EMU=9\nMAX_BUILD=0\nSET_EMU=3\nSET_BUILD=4\n", True, (3, 1)),              # never above the set number, never 0
            ("MAX_EMU=1\nMAX_BUILD=1\nSET_EMU=3\nSET_BUILD=4\n", False, (3, 4)),             # with automatic adjustment off, the set number
        ]:
            c = ticket.caps({**s, "auto": auto}, limits)
            self.assertEqual((c["emulator"], c["build"]), want, limits)


def tk(pid, project="A", kind="build", since=T0 - 100, est=None):
    return {"pid": pid, "kind": kind, "project": project, "since": since, "est": est}


class Decide(unittest.TestCase):
    def decide(self, me, tickets=(), held=(), ids=(), projects=None, cap=3, busy=True, now=T0, **s):
        return ticket.decide(me, list(tickets), list(held), list(ids), projects or {}, {**GOOD, "preset": "fifo", **s}, now, {}, cap, busy)

    def test_settle(self):
        h = lambda t, p, *seen: {"t": t, "kind": "build", "project": p, "seen": list(seen)}
        left = lambda held, ids, projects, now=T0: [(x["t"], x["seen"]) for x in ticket.settle(held, ids, projects, now)]
        self.assertEqual(left([h(T0 - 90, "A", "1")], ["1"], {"1": "A"}), [(T0 - 90, ["1"])])           # not seen yet
        self.assertEqual(left([h(T0 - 91, "A", "1")], ["1"], {"1": "A"}), [])                           # released after 90 seconds
        self.assertEqual(left([h(T0 + 50, "A")], [], {}), [])                                           # the clock went backwards
        self.assertEqual(left([h(T0 - 5, "A", "1")], ["1", "2"], {"1": "A", "2": "A"}), [])             # appeared
        self.assertEqual(left([h(T0 - 5, "A")], ["2"], {"2": "B"}), [(T0 - 5, [])])                     # not released by someone else's (quick lane)
        self.assertEqual(left([{**h(T0 - 5, "A"), "owner": os.getpid()}], [], {}), [(T0 - 5, [])])      # a reservation held by quick.py is released when it ends
        self.assertEqual(left([{**h(T0 - 5, "A"), "owner": 99999999}], [], {}), [])
        self.assertEqual(left([h(T0 - 5, "A")], ["UDID"], {}), [])                                      # a simulator with unknown owner
        self.assertEqual(left([h(T0 - 9, "bot:x"), h(T0 - 5, "A")], ["2"], {"2": "A"}), [(T0 - 9, ["2"])])  # same project first
        # Even in the same project, what the quick lane started does not release a normal-queue reservation, and a reservation
        # quick.py got is released only by what it started
        me = os.getpid()
        quick = lambda held, of: len(ticket.settle(held, ["2"], {"2": "A"}, T0, of))
        self.assertEqual([quick([h(T0 - 5, "A")], of) for of in ({"2": me}, {})], [1, 0])
        self.assertEqual([quick([{**h(T0 - 5, "A"), "owner": me}], of) for of in ({"2": me}, {"2": 1}, {})], [0, 1, 1])
        self.assertEqual(ticket.settle([{**h(T0 - 5, "B"), "owner": me}], ["2"], {"2": "A"}, T0, {"2": me}), [])  # even when built in another folder
        procs = {5: (1, "/usr/bin/python3 /x/quick.py build -- ./gradlew"), 6: (5, "sh"), 7: (6, "java"), 8: (1, "java"), 9: (10, "a"), 10: (9, "b"), 11: (1, "vi quick.py x")}
        self.assertEqual(ticket.quick_parents(["7", "8", "9", "11", "UDID", "99"], procs), {"7": 5})
        # one process does not release two reservations, nor release again at the next decision
        one = ticket.settle([h(T0 - 9, "A"), h(T0 - 5, "A")], ["2"], {"2": "A"}, T0)
        self.assertEqual([x["t"] for x in one], [T0 - 5])
        self.assertEqual(len(ticket.settle(one, ["2"], {"2": "A"}, T0 + 1)), 1)
        self.assertEqual(ticket.settle(one, ["2", "3"], {"2": "A", "3": "A"}, T0 + 2), [])

    def test_count_includes_reservations(self):
        r, held = self.decide(tk(1), ids=["7", "8"], projects={"7": "X", "8": "Y"})
        self.assertEqual((r, held[-1]), ("OK", {"t": T0, "kind": "build", "project": "A", "seen": ["7", "8"]}))
        self.assertEqual(self.decide(tk(2, "B"), held=held, ids=["7", "8"], projects={"7": "X", "8": "Y"})[0], "WAIT_COUNT 3")
        self.assertEqual(self.decide(tk(2, "B"), held=held, ids=["7", "8"], projects={"7": "X", "8": "Y"}, now=T0 + 91)[0], "OK")

    def test_share(self):
        two = dict(ids=["7", "8"], projects={"7": "A", "8": "A"}, cap=4)
        self.assertEqual(self.decide(tk(1), **two)[0], "WAIT_PROJ 2")
        self.assertEqual(self.decide(tk(1), **two, busy=False)[0], "OK")
        self.assertEqual(self.decide(tk(1, "B", since=T0), [tk(2, "A")], **two)[0], "OK")                # the first in line with a used-up share is skipped
        self.assertEqual(self.decide(tk(1, "B", since=T0), [tk(2, "A", since=T0 - 4000)], **two)[0], "OK")  # even past 30 minutes
        self.assertEqual(self.decide(tk(1, "B", since=T0), [tk(2, "A")], **two, busy=False)[0], "WAIT_TURN 1 A")
        self.assertEqual(self.decide(tk(1, "B", since=T0), [tk(2, "A"), tk(3, "C")], **two)[0], "WAIT_TURN 1 C")
        mat = dict(ids=["7", "8"], projects={"7": "demo-board", "8": "demo-board"}, cap=4)
        self.assertEqual(self.decide(tk(1, "demo-board"), **mat)[0], "WAIT_PROJ 2")
        self.assertEqual(self.decide(tk(1, "demo-board"), **mat, preset="focus", focus="epsilon")[0], "OK")  # the focused bot has no share limit
        self.assertEqual(self.decide(tk(1, "B"), [tk(2, "demo-board", since=T0)], **mat, preset="focus", focus="epsilon")[0], "WAIT_TURN 1 demo-board")
        reserved = [{"t": T0, "kind": "build", "project": "A", "seen": ["7"]}]
        self.assertEqual(self.decide(tk(1), held=reserved, ids=["7"], projects={"7": "A"}, cap=4)[0], "WAIT_PROJ 2")  # reservations count toward the share

    def test_turn(self):
        self.assertEqual(self.decide(tk(5, since=T0), [tk(2, kind="emulator"), tk(3, kind="test")])[0], "OK")  # each kind has its own queue
        self.assertEqual(self.decide(tk(5, kind="test", since=T0), [tk(2, kind="test")], cap=0)[0], "OK")      # screen tests are not counted on an idle Mac
        r, held = self.decide(tk(5, kind="worker", since=T0), [tk(2, "B", "worker")], cap=0)
        self.assertEqual((r, held), ("WAIT_TURN 1 B", []))
        self.assertEqual(self.decide(tk(5, kind="worker"), cap=0), ("OK", []))                            # a kind without a free slot makes no reservation
        self.assertEqual(self.decide(tk(5, since=T0, est=5), [tk(2)], preset="short")[0], "OK")           # a caller that does not wait, if first in order


class SameAsBefore(unittest.TestCase):
    """With no settings, broken settings or the current preset, decision, machine words, log and exit code match the old check.sh.
    Only the first word of each line (OK, WAIT, LONG_WAIT, GIVE_UP, HOLD, YIELD, KEEP) and the key=value fields in brackets
    are compared; the human text in between was changed to English.
    The old rule for project names (from the path) and the current one (git, else folder name) differ, so each gets a path
    that points at the same owner: /Users/u/… for the old check.sh and the same place under the temporary home for the new one."""
    MODES = {"none": None, "broken": '{"version": 1, "emu', "out of range": {**GOOD, "emulator": 9, "preset": "fifo"}, "current": GOOD}
    U1, U2 = "F3EADC60-CEE3-410E-B393-769D6E024041", "C5FEEA5F-AE3C-4E89-A14F-5D59CF071BB7"
    MINE = {"cwd": {"7": "/Users/u/work/Me", "8": "/Users/u/orca/workspaces/Me", "9": "/Users/u/work/Other"}}
    STATES = {
        "idle": {},
        "busy": {"fg": 6},
        "load": {"load": "20.5", "fg": 9},
        "yielding load": {"load": "20.5", "fg": 2},
        "load and memory": {"load": "20.5", "fg": 9, "mem": 12},
        "memory only": {"mem": 12},
        "one emulator": {"fg": 6, "emus": [7], **MINE},
        "emulators full": {"emus": [9], "sims": [U1]},
        "two simulators": {"sims": [U1, U2]},
        "two builds of mine": {"fg": 6, "builds": [7, 8], **MINE},
        "two builds of mine, idle": {"builds": [7, 8], **MINE},
        "builds full": {"fg": 6, "builds": [7, 8, 9], **MINE},
        "two screen tests of mine": {"fg": 6, "tests": [7, 8], **MINE},
        "screen tests full": {"fg": 6, "tests": [7, 8, 9, 10], **MINE},
    }

    @staticmethod
    def machine_words(out):
        """The first word of each line and the key=value fields in brackets. The old no-project marker means the same as
        project=none now."""
        rows = []
        for line in out.splitlines():
            fields = re.findall(r"\b[A-Za-z]+=\S+?(?=[ )]|$)", line[line.find("("):]) if "(" in line else []
            rows.append((line.split(" ", 1)[0], [f.replace("project=없음", "project=none") for f in fields]))
        return rows

    def outcome(self, script, mode, state, args, hist="", on_sleep="", clean=True, **env):
        legacy = script == "check.before.sh"
        w = World(self, **{k: v for k, v in state.items() if k != "cwd"})
        w.keep_user_paths = legacy
        at = lambda path: path if legacy else path.replace("/Users/u/", w.dir + "/", 1)
        if "cwd" in state:
            w.state(cwd={pid: at(path) for pid, path in state["cwd"].items()})
        if "cwd" in env:
            env["cwd"] = at(env["cwd"])
        w.write("limits.env", "MAX_EMU=2\nMAX_BUILD=3\n")
        w.write("history.log", hist)
        if self.MODES[mode] is not None:
            w.write("settings.json", self.MODES[mode])
        if on_sleep:
            w.put("on_sleep", on_sleep)
        rc, out, err = w.run(*args, script=script, **env)
        if script == "check.sh":
            self.assertEqual(err.count("NOTE"), 1 if mode in ("broken", "out of range") and args[0] not in ("yield", "nope") else 0, err)
            self.assertEqual(w.queue(), [])
            self.assertFalse(os.path.exists(f"{w.d}/queue/held.json"))
        return rc, self.machine_words(out), [r[:8] for r in w.history()]

    def compare(self, jobs):
        with concurrent.futures.ThreadPoolExecutor(8) as ex:
            before = [ex.submit(self.outcome, "check.before.sh", "none", *j[:2], **j[2]) for j in jobs]
            after = [[ex.submit(self.outcome, "check.sh", m, *j[:2], **j[2]) for m in self.MODES] for j in jobs]
            for j, b, many in zip(jobs, before, after):
                for m, a in zip(self.MODES, many):
                    self.assertEqual(b.result(), a.result(), (j, m))
            return [b.result() for b in before]

    def test_once(self):
        jobs = [(s, [k], {}) for s, k in itertools.product(self.STATES.values(), ("emulator", "build", "test", "worker", "headless"))]
        jobs += [(self.STATES["busy"], ["build"], {"cwd": "/Users/u/.orca/bots/epsilon/x"}), (self.STATES["two builds of mine"], ["build"], {"cwd": "/"}), ({}, ["nope"], {})]
        codes = [r[0] for r in self.compare(jobs)]
        self.assertEqual({0, 1, 64}, set(codes))

    def test_usage_quick_yield(self):
        busy = self.STATES["load"]
        just, old = (f"{T0 - s} worker OK_QUICK 1 0 0 0 B 5\n" for s in (599, 600))
        wait = f"{T0 - 100} emulator WAIT_COUNT 1 0 0 0 B 5\n"
        got = self.compare([
            ({}, ["worker"], {"USAGE_PCT": "85"}), ({}, ["headless", "--wait"], {"USAGE_PCT": "95"}),
            (busy, ["worker"], {"QUICK": "1"}), (busy, ["worker"], {"QUICK": "1", "hist": just}), (busy, ["worker"], {"QUICK": "1", "hist": old}),
            (self.STATES["load and memory"], ["worker"], {"QUICK": "1"}), ({}, ["worker"], {"QUICK": "1"}), (busy, ["build"], {"QUICK": "1"}),
            ({}, ["yield"], {"hist": wait}), ({}, ["yield"], {}),
        ])
        self.assertEqual([r[0] for r in got], [3, 3, 0, 1, 0, 1, 0, 1, 0, 1])

    def test_wait(self):
        free_at = lambda t: f'[ "$(cat "$F/clock")" -ge {T0 + t} ] && : > "$F/builds"; true'
        full = self.STATES["builds full"]
        got = self.compare([
            ({}, ["build", "--wait"], {}),
            (full, ["build", "--wait"], {"on_sleep": free_at(910)}),  # checks every 5 minutes, so it only gets it at 1200 seconds
            (full, ["build", "--wait"], {"on_sleep": free_at(2400)}),  # LONG_WAIT
            (full, ["build", "--wait"], {}),                           # GIVE_UP
            (self.STATES["load"], ["worker", "--wait"], {"on_sleep": f'[ "$(cat "$F/clock")" -ge {T0 + 600} ] && echo 3 > "$F/load"; true'}),
        ])
        self.assertEqual([r[0] for r in got], [0, 0, 0, 2, 0])
        self.assertEqual([word for word, _ in got[2][1]].count("LONG_WAIT"), 1)
        self.assertEqual(len(got[3][2]), 25)


class Ordered(unittest.TestCase):
    """Runs the real check.sh with a preset other than current."""

    def test_turn_and_dead_ticket(self):
        w = World(self)
        w.settings(preset="fifo")
        p = w.waiter(self, "build", "Other", T0 - 60)
        rc, out, err = w.run("build")
        self.assertEqual((rc, err), (1, ""))
        self.assertRegex(out, r"^WAIT 1 ahead in line, first is Other \(BUSY=0 .*project=Me preset=fifo\)$")
        self.assertEqual((w.results(), len(w.history()[0])), (["WAIT_TURN"], 9))
        self.assertEqual(w.run("emulator")[0], 0)  # separate queue
        p.kill(); p.wait()
        self.assertEqual(w.run("build")[0], 0)     # dead tickets are cleared
        self.assertEqual(w.queue(), [])

    def test_unreadable_ps_keeps_tickets(self):
        w = World(self)
        w.settings(preset="fifo")
        w.waiter(self, "build", "Other", T0 - 60)
        w.put("no_ps", "")
        rc, out, err = w.run("build")
        self.assertEqual((rc, err.count("NOTE"), len(w.queue())), (0, 1, 1))

    def test_stale_ticket_is_skipped(self):
        w = World(self)
        w.settings(preset="fifo")
        w.waiter(self, "build", "Other", T0 - 1000, mtime=T0 - 181)
        self.assertEqual(w.run("build")[0], 0)
        self.assertEqual(len(w.queue()), 1)  # alive, so not removed

    def test_reservation(self):
        w = World(self, builds=[9], cwd={"9": "/Users/u/work/Z"})
        w.settings(preset="fifo", build=2)
        self.assertEqual(w.run("build")[0], 0)
        rc, out, _ = w.run("build", cwd="/Users/u/work/B")
        self.assertEqual((rc, w.results()), (1, ["OK", "WAIT_COUNT"]))
        self.assertIn("builds=1/2", out)  # the counts in brackets and in the log are only what really runs
        w.state(clock=T0 + 91)
        self.assertEqual(w.run("build", cwd="/Users/u/work/B")[0], 0)
        w.state(builds=[9, 10], cwd={"10": "/Users/u/work/B"}, clock=T0 + 95)
        self.assertEqual(w.run("build")[0], 1)
        w.state(builds=[10], clock=T0 + 96)      # a reservation that appeared is not counted again
        self.assertEqual(w.run("build")[0], 0)

    def test_wait_polls_20s_and_logs_sparsely(self):
        w = World(self, builds=[7, 8, 9])
        w.settings(preset="fifo")
        # a slot frees after 7 minutes; keep a copy of the ticket while waiting
        w.put("on_sleep", f'cp "$F"/../mac-load/queue/[0-9]*.json "$F/seen.json"; [ "$(cat "$F/clock")" -ge {T0 + 420} ] && : > "$F/builds"; true')
        rc, out, err = w.run("build", "--wait", EST_MIN="12")
        self.assertEqual((rc, err), (0, ""))
        self.assertEqual([(int(r[0]) - T0, r[2]) for r in w.history()], [(0, "WAIT_COUNT"), (300, "WAIT_COUNT"), (420, "OK")])
        self.assertEqual(len(out.splitlines()), 3)
        with open(f"{w.f}/seen.json") as f:
            t = json.load(f)
        self.assertEqual({**t, "pid": 0}, {"version": 1, "pid": 0, "kind": "build", "project": "Me", "since": T0, "est": 12, "reason": "WAIT_COUNT"})
        self.assertEqual(w.queue(), [])
        with open(f"{w.f}/naps") as f:
            self.assertEqual(set(f.read().split()), {"20"})

    def test_memory(self):
        w = World(self, mem=15)
        w.settings(preset="fifo")
        self.assertEqual([w.run(k)[0] for k in ("emulator", "build", "test", "worker")], [1, 1, 0, 0])
        self.assertEqual(w.results()[0], "WAIT_MEM")

    def test_quick_worker(self):
        w = World(self)
        w.settings(preset="fifo")
        w.waiter(self, "worker", "Other", T0 - 60)
        self.assertEqual((w.run("worker")[0], w.run("worker", QUICK="1")[0]), (1, 0))
        w.state(load="20", fg=9)
        w.settings(preset="fifo", quick=0)
        w.run("worker", QUICK="1")
        w.settings(preset="fifo", quick=2)
        for _ in range(3):
            w.run("worker", QUICK="1")
        self.assertEqual(w.results()[2:], ["WAIT_LOAD", "OK_QUICK", "OK_QUICK", "WAIT_QUICK"])

    def test_rotate_reads_history(self):
        w = World(self)
        w.settings(preset="rotate")
        w.write("history.log", f"{T0 - 50} build OK 1 0 0 0 Me-auto 5\n{T0 - 500} quick OK_NORMAL 1 0 0 0 Other 6\n{T0 - 5} emulator OK 1 0 0 0 Other 6\n깨진 줄\n")
        w.waiter(self, "build", "Other", T0 - 1)
        w.run("build", HISTORY_LOG="/dev/null")  # the way quick.py calls
        rc, out, _ = w.run("build")
        self.assertIn("first is Other", out)
        self.assertEqual(w.run("build", cwd="/Users/u/work/New")[0], 0)  # a project that never got one goes first

    def test_changing_settings_wakes_waiters(self):
        w = World(self, builds=[7, 8, 9])
        w.settings()
        w.put("new.json", json.dumps({**GOOD, "preset": "fifo", "build": 5}))
        w.put("on_sleep", f'[ "$(cat "$F/clock")" -ge {T0 + 60} ] && [ -f "$F/new.json" ] && mv "$F/new.json" "$F/../mac-load/settings.json"; true')
        self.assertEqual(w.run("build", "--wait")[0], 0)
        self.assertEqual([(int(r[0]) - T0, r[2]) for r in w.history()], [(0, "WAIT_COUNT"), (60, "OK")])

    def test_one_failed_read_does_not_stick(self):
        """Failing to read the settings once does not lock it into the current way until the end."""
        w = World(self, builds=[7, 8, 9])
        w.settings(preset="fifo", build=5)
        w.put("bin/python3", '#!/bin/bash\n[ "$2" = conf ] && [ ! -f "$F/failed" ] && { : > "$F/failed"; exit 1; }\nexec /usr/bin/python3 "$@"\n')
        os.chmod(f"{w.f}/bin/python3", 0o755)
        rc, out, err = w.run("build", "--wait")
        self.assertEqual((rc, err.count("NOTE"), [(int(r[0]) - T0, r[2]) for r in w.history()]), (0, 1, [(0, "WAIT_COUNT"), (20, "OK")]))

    def test_unreadable_settings_are_read_again(self):
        w = World(self, builds=[7, 8, 9])
        w.settings(preset="fifo", build=5)
        os.chmod(f"{w.d}/settings.json", 0)
        w.put("on_sleep", 'chmod 644 "$F/../mac-load/settings.json"')
        rc, out, err = w.run("build", "--wait")
        self.assertEqual((rc, err.count("NOTE"), [(int(r[0]) - T0, r[2]) for r in w.history()]), (0, 1, [(0, "WAIT_COUNT"), (20, "OK")]))

    def test_yield_sees_memory_waiters(self):
        w = World(self, emus=[7, 8], mem=15)
        w.settings(preset="fifo")
        w.run("emulator", cwd="/Users/u/work/Other")
        rc, out, _ = w.run("yield")
        self.assertEqual((rc, out[:11], w.results()), (0, "YIELD Other", ["WAIT_MEM"]))

    def test_current_cleans_dead_tickets(self):
        w = World(self, builds=[7, 8, 9])
        p = w.waiter(self, "build", "Other", T0 - 60)
        p.kill(); p.wait()
        w.put("on_sleep", f'ls "$F/../mac-load/queue" >> "$F/seen"; [ "$(cat "$F/clock")" -ge {T0 + 100} ] && : > "$F/builds"; true')
        self.assertEqual(w.run("build", "--wait")[0], 0)
        with open(f"{w.f}/seen") as f:
            self.assertNotIn(f"{p.pid}.json", f.read())

    def test_project_name_with_space(self):
        w = World(self)
        w.settings(preset="rotate")
        self.assertEqual(w.run("build", cwd="/Users/u/work/My App")[0], 0)
        self.assertEqual((len(w.history()[0]), w.history()[0][7]), (9, "My_App"))

    def test_broken_queue_never_blocks(self):
        for breakage in ("queue is a file", "lock held by another", "no ticket.py", "broken held.json", "broken ticket"):
            with self.subTest(breakage):
                w = World(self, builds=[7])
                w.settings(preset="fifo")
                notes = 1
                if breakage == "queue is a file":
                    w.write("queue", "")
                elif breakage == "no ticket.py":
                    os.unlink(f"{w.d}/ticket.py")
                else:
                    os.mkdir(f"{w.d}/queue")
                    notes = 0
                    if breakage == "broken held.json":
                        w.write("queue/held.json", '[{"t": "x"}, 3')
                    elif breakage == "broken ticket":
                        p = w.waiter(self, "build", "Other", T0 - 9)
                        w.write(f"queue/{p.pid}.json", '{"pid": ')
                        os.utime(f"{w.d}/queue/{p.pid}.json", (T0, T0))
                    else:
                        notes = 1
                        f = open(f"{w.d}/queue/.lock", "a")
                        self.addCleanup(f.close)
                        fcntl.flock(f, fcntl.LOCK_EX)
                rc, out, err = w.run("build", TICKET_LOCK_WAIT="0.3")
                self.assertEqual((rc, out[:4], err.count("NOTE")), (0, "OK (", notes), err)
                w.state(builds=[7, 8, 9])
                w.put("on_sleep", f'[ "$(cat "$F/clock")" -ge {T0 + 100} ] && : > "$F/builds"; true')
                rc, out, err = w.run("build", "--wait", TICKET_LOCK_WAIT="0.1")
                self.assertEqual((rc, w.results()[-1]), (0, "OK"), err)
                self.assertLessEqual(err.count("NOTE"), 3)

    def test_killed_waiter(self):
        w = World(self, clock=False, builds=[7, 8, 9])
        w.settings(preset="fifo")
        for sig, left in ((signal.SIGTERM, 0), (signal.SIGKILL, 1)):
            p = w.popen("build", "--wait")
            end = time.time() + 20
            while not w.queue() and time.time() < end:
                time.sleep(0.05)
            self.assertEqual(w.queue(), [f"{p.pid}.json"])
            time.sleep(0.3)
            p.send_signal(sig)
            p.communicate()
            time.sleep(0.3)
            self.assertLessEqual(len(w.queue()), left)
        w.state(builds=[])
        self.assertEqual((w.run("build")[0], w.queue()), (0, []))

    def test_cap_under_concurrency(self):
        """Many callers at once never exceed the limit and all start. A build is a short sleep that shows up shortly after OK."""
        w = World(self, clock=False)
        w.settings(preset="fifo", build=2)
        job = ('"$D/check.sh" build --wait > /dev/null || exit 1; echo "$(python3 -c "import time;print(time.time())") 1" >> "$F/log"; /bin/sleep 0.5; '
               '/bin/sleep 1 & echo > "$F/run/$!"; wait $!; echo "$(python3 -c "import time;print(time.time())") -1" >> "$F/log"')
        env = {"PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f, "D": w.d, "HOME": w.dir}
        ps = [subprocess.Popen(["/bin/bash", "-c", job], env=env, cwd=w.dir, stderr=subprocess.PIPE, text=True) for _ in range(8)]
        for p in ps:
            self.assertEqual((p.communicate(timeout=90)[1], p.returncode), ("", 0))
        with open(f"{w.f}/log") as f:
            events = sorted((float(a), int(b)) for a, b in (l.split() for l in f))
        running = list(itertools.accumulate(b for _, b in events))
        self.assertEqual((len(events), max(running)), (16, 2))
        self.assertEqual(w.queue(), [])


SID = "11111111-1111-4111-8111-111111111111"
GAVE_UP = "Did not get a slot, so not starting (waited {}). Calling the same command again with run_in_background waits longer."


def wait_for(ready, seconds=20):
    end = time.time() + seconds
    while time.time() < end:
        if ready():
            return True
        time.sleep(0.05)
    return False


class Gate(unittest.TestCase):
    """Exit code 0 of gate.sh means "do not start"; anything else means "you may start"."""

    def gate(self, w, *args, **env):
        return w.run(*args, script="gate.sh", **env)

    def full(self, clock=True, **state):
        return World(self, clock=clock, builds=[7, 8, 9], **state)

    def free_at(self, w, t):
        w.put("on_sleep", f'[ "$(cat "$F/clock")" -ge {T0 + t} ] && : > "$F/builds"; true')

    def log(self, w):
        with open(f"{w.d}/gate.log") as f:
            return f.read().splitlines()

    def stub(self, w, body):
        w.write("check.sh", "#!/bin/bash\n# WAIT_MAX\n" + body + "\n")
        os.chmod(f"{w.d}/check.sh", 0o755)

    def test_free_seat_is_silent(self):
        w = World(self)
        self.assertEqual(self.gate(w, "build", "450"), (1, "", ""))
        self.assertEqual(w.results(), ["OK"])

    def test_waits_then_starts(self):
        for free, text in ((30, "40s"), (420, "7 min")):
            with self.subTest(free):
                w = self.full()
                self.free_at(w, free)
                rc, out, err = self.gate(w, "build", "450")
                lines = err.splitlines()
                self.assertEqual((rc, out, lines[-1]), (1, "", f"Got a slot (waited {text})"), err)
                self.assertTrue(lines[:-1] and all(l.startswith("WAIT ") for l in lines[:-1]), err)
                self.assertEqual(w.queue(), [])

    def test_gives_up(self):
        w = self.full()
        rc, out, err = self.gate(w, "build", "60")
        self.assertEqual((rc, out, err.splitlines()[-1]), (0, "", GAVE_UP.format("1 min")), err)
        self.assertNotIn("GIVE_UP", err)
        self.assertTrue(all(l.startswith(("WAIT ", "Did not get")) for l in err.splitlines()), err)
        self.assertEqual(self.log(w), [f"{T0 + 60} GIVE_UP build 60"])
        self.assertEqual(w.queue(), [])
        with open(f"{w.f}/naps") as f:  # checks every 20 seconds even in the current way
            self.assertEqual(f.read().split(), ["20"] * 3)

    def test_log_trouble_does_not_change_the_answer(self):
        w = self.full()
        os.mkdir(f"{w.d}/gate.log")
        rc, _, err = self.gate(w, "build", "20")
        self.assertEqual((rc, err.splitlines()[-1]), (0, GAVE_UP.format("20s")), err)
        w = self.full()
        w.write("gate.log", "x" * (256 * 1024 + 1))
        self.assertEqual(self.gate(w, "build", "20")[0], 0)
        self.assertEqual(os.path.getsize(f"{w.d}/gate.log"), 256 * 1024 + 1)  # stops writing once too large

    def test_bad_arguments_start_the_command(self):
        w = self.full()
        for args in ((), ("build",), ("worker", "30"), ("nope", "30"), ("build", "0"), ("build", "-5"), ("build", "abc"), ("build", ""), ("build", "08"),
                     ("build", "1.5"), ("build", "7201"), ("build", "99999999999999999999"), ("build", "30", "--bogus"), ("build", "30", "--dir"), ("build", "30", "--sim")):
            with self.subTest(args):
                rc, out, err = self.gate(w, *args)
                self.assertNotEqual(rc, 0)
                self.assertEqual((out, err.count("\n"), err[:5]), ("", 1, "NOTE "), err)
        self.assertEqual(w.history(), [])  # never reaches the check

    def test_dir(self):
        w = World(self)
        self.stub(w, 'echo "$PWD|$*|$WAIT_MAX|$TICKET_CLAIM" > "$F/called"')
        for name in ("app", "my app", "it's app", "내 앱", "a$b;c"):
            with self.subTest(name):
                d = f"{w.dir}/{name}"
                os.mkdir(d)
                self.assertNotEqual(self.gate(w, "build", "30", "--dir", d)[0], 0)
                with open(f"{w.f}/called") as f:
                    self.assertEqual(f.read(), f"{d}|build --wait|30|1\n")
        for missing in ("/nonexistent/app", ""):  # if it cannot move there, calls from the current folder
            with self.subTest(missing):
                rc, out, err = self.gate(w, "build", "30", "--dir", missing)
                self.assertEqual((rc != 0, out, err), (True, "", ""))
                with open(f"{w.f}/called") as f:
                    self.assertEqual(f.read(), f"{w.dir}|build --wait|30|1\n")

    def test_switched_off(self):
        w = self.full()
        self.assertEqual(self.gate(w, "build", "20", MAC_LOAD_GATE="0"), (1, "", ""))
        self.assertEqual(w.history(), [])

    def test_booted_simulator_starts_without_asking(self):
        u = "F3EADC60-CEE3-410E-B393-769D6E024041"
        w = World(self, sims=[u, "C5FEEA5F-AE3C-4E89-A14F-5D59CF071BB7"])  # the names are 'iPhone F3' and 'iPhone C5'
        for name in (u, "iPhone F3"):
            self.assertEqual(self.gate(w, "emulator", "20", "--sim", name), (1, "", ""), name)
        self.assertEqual(w.history(), [])
        for name in ("iPhone F", "iPhone 17", "F3EADC60", "$UDID", ".*"):  # if not booted, looks for a slot
            with self.subTest(name):
                self.assertEqual(self.gate(w, "emulator", "20", "--sim", name)[0], 0)

    def test_broken_tools_start_the_command(self):
        for breakage in ("no check.sh", "not executable", "syntax error", "exit code 2 only", "another line after GIVE_UP", "GIVE_UP with exit code 1", "killed"):
            with self.subTest(breakage):
                w = self.full()
                if breakage == "no check.sh":
                    os.unlink(f"{w.d}/check.sh")
                elif breakage == "not executable":
                    os.chmod(f"{w.d}/check.sh", 0o644)
                else:
                    self.stub(w, {"syntax error": 'case "$1" in', "exit code 2 only": "exit 2", "another line after GIVE_UP": "echo GIVE_UP x; echo more; exit 2",
                                  "GIVE_UP with exit code 1": "echo GIVE_UP x; exit 1", "killed": "echo GIVE_UP x; kill -9 $$"}[breakage])
                rc, out, _ = self.gate(w, "build", "20")
                self.assertNotEqual(rc, 0)
                self.assertEqual(out, "")
        w = World(self, builds=[7])
        w.settings(preset="fifo")
        os.unlink(f"{w.d}/ticket.py")
        self.assertNotEqual(self.gate(w, "build", "20")[0], 0)

    def test_cut_gate_never_blocks(self):
        """A gate.sh cut while being copied would exit 0 and block the command."""
        w = World(self)
        with open(f"{SRC}/gate.sh", encoding="utf-8") as f:
            lines = f.readlines()
        for n in range(2, len(lines)):
            with self.subTest(n):
                w.write("gate.sh", "".join(lines[:n]))
                self.assertNotEqual(self.gate(w, "build", "20")[0], 0, lines[n - 1])

    def test_term_while_waiting(self):
        w = self.full(clock=False)
        w.settings(preset="fifo")
        p = w.popen("build", "600", script="gate.sh")
        self.addCleanup(p.kill)
        self.assertTrue(wait_for(w.queue), "no ticket appeared")
        p.send_signal(signal.SIGTERM)
        p.communicate(timeout=20)
        self.assertNotEqual(p.returncode, 0)
        self.assertTrue(wait_for(lambda: not w.queue()), w.queue())

    def test_interrupt_does_not_start_the_command(self):
        for shell, sig in itertools.product(("/bin/bash", "/bin/sh", "/bin/zsh"), (signal.SIGINT, signal.SIGTERM)):
            with self.subTest((shell, sig)):
                w = self.full(clock=False)
                w.settings(preset="fifo")
                env = {"PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f, "HOME": w.dir, "LC_ALL": "en_US.UTF-8"}
                command = f"'{w.d}/gate.sh' build 600 && exit 75\necho HEAVY-STARTED"
                p = subprocess.Popen([shell, "-c", command], env=env, cwd=w.dir, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True,
                                     preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
                self.addCleanup(p.kill)
                self.assertTrue(wait_for(w.queue), "no ticket appeared")
                os.killpg(p.pid, sig)  # signals only the group this test started
                out = p.communicate(timeout=30)[0]
                self.assertEqual((out, p.returncode != 0), ("", True))
                self.assertTrue(wait_for(lambda: not w.queue()), w.queue())

    def test_keep_holds_the_seat_whatever_the_reason(self):
        """The slot the first obtained is not released while the second waits because of load or memory."""
        for name, busy, calm in (("load", 'echo 20 > "$F/load"; printf "31 800.0 /bin/work\\n" > "$F/pri"', 'echo 2 > "$F/load"; : > "$F/pri"'),
                                 ("memory", 'echo 10 > "$F/mem"', 'echo 60 > "$F/mem"')):
            with self.subTest(name):
                w = World(self)
                w.settings(preset="fifo", emulator=1)
                self.assertEqual(self.gate(w, "emulator", "60", CLAUDE_CODE_SESSION_ID=SID)[0], 1)
                subprocess.run(["/bin/bash", "-c", busy], env={"F": w.f}, check=True)
                w.put("on_sleep", f'[ "$(cat "$F/clock")" -ge {T0 + 200} ] && {{ {calm}; }}; true')
                rc, _, err = self.gate(w, "build", "450", "--keep", "emulator", CLAUDE_CODE_SESSION_ID=SID)
                self.assertEqual((rc, err.splitlines()[-1]), (1, "Got a slot (waited 3 min)"), err)
                self.assertEqual(w.run("emulator", cwd="/Users/u/work/Other")[0], 1)
                self.assertEqual(w.results()[-1], "WAIT_COUNT")

    def test_old_check_sh_is_not_used(self):
        """An old check.sh left during an update does not know WAIT_MAX and would wait 120 minutes. Do not call it; just start."""
        w = self.full()
        shutil.copy(f"{SRC}/testdata/check.before.sh", f"{w.d}/check.sh")
        rc, out, err = self.gate(w, "build", "20")
        self.assertEqual((rc != 0, out, err[:5]), (True, "", "NOTE "), err)
        self.assertEqual(w.history(), [])

    def test_gives_up_on_time(self):
        for seconds, naps in (("61", ["20", "20", "20", "1"]), ("5", ["5"])):
            with self.subTest(seconds):
                w = self.full()
                self.assertEqual(self.gate(w, "build", seconds)[0], 0)
                self.assertEqual(self.log(w)[-1].split()[-1], seconds)
                with open(f"{w.f}/naps") as f:
                    self.assertEqual(f.read().split(), naps)

    def test_stops_when_the_calling_shell_is_gone(self):
        """If only the calling shell dies, the gate stops by itself instead of keeping a place in line."""
        w = self.full(clock=False)
        w.settings(preset="fifo")
        env = {"PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f, "HOME": w.dir, "LC_ALL": "en_US.UTF-8"}
        p = subprocess.Popen(["/bin/zsh", "-c", f"'{w.d}/gate.sh' build 600 && exit 75\necho HEAVY-STARTED"], env=env, cwd=w.dir,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)

        def stop_all():
            try:
                os.killpg(p.pid, signal.SIGKILL)  # the group this test started
            except (ProcessLookupError, PermissionError):
                pass

        self.addCleanup(stop_all)
        self.assertTrue(wait_for(w.queue), "no ticket appeared")
        p.kill()  # only the shell
        p.wait()  # unless reaped it stays a zombie and looks alive (Claude Code reaps its children)
        self.assertEqual(p.communicate(timeout=30)[0], "")  # output closed = the gate ended too
        self.assertTrue(wait_for(lambda: not w.queue()), w.queue())

    def test_keep_holds_the_earlier_seat(self):
        """A command with two kinds: the first slot is not released even when the second waits more than 90 seconds."""
        w = World(self, builds=[7, 8, 9])
        w.settings(preset="fifo", emulator=1, build=3)
        self.assertEqual(self.gate(w, "emulator", "60", CLAUDE_CODE_SESSION_ID=SID)[0], 1)
        self.free_at(w, 200)
        rc, _, err = self.gate(w, "build", "450", "--keep", "emulator", CLAUDE_CODE_SESSION_ID=SID)
        self.assertEqual((rc, err.splitlines()[-1]), (1, "Got a slot (waited 3 min)"), err)  # waited longer than 90 seconds (the reservation time)
        self.assertEqual(w.run("emulator", cwd="/Users/u/work/Other")[0], 1)
        self.assertEqual(w.results()[-1], "WAIT_COUNT")
        w2 = World(self)
        w2.settings(preset="fifo")
        for bad in (("--keep",), ("--keep", "worker"), ("--keep", "")):
            rc, _, err = self.gate(w2, "build", "20", *bad)
            self.assertEqual((rc != 0, err[:5]), (True, "NOTE "), bad)

    def test_one_seat_two_gates(self):
        """Two gates of one session arriving together do not take over the slot the other has just obtained."""
        w = World(self, clock=False)
        w.settings(preset="fifo", build=1)
        ps = [w.popen("build", "2", script="gate.sh", CLAUDE_CODE_SESSION_ID=SID) for _ in range(2)]
        got = sorted((p.communicate(timeout=60)[1], p.returncode) for p in ps)
        self.assertEqual(sorted(rc for _, rc in got), [0, 1], got)
        self.assertEqual(sorted(w.results())[0], "OK")
        self.assertIn("WAIT_COUNT", w.results())

    def test_claims_own_reservation(self):
        """A gate of the same session takes over a slot obtained with check.sh. Only once."""
        w = World(self)
        w.settings(preset="fifo", build=1)
        self.assertEqual(w.run("build", CLAUDE_CODE_SESSION_ID=SID)[0], 0)
        self.assertEqual(self.gate(w, "build", "20", CLAUDE_CODE_SESSION_ID="other")[0], 0)
        w.state(clock=T0 + 30)
        self.assertEqual(self.gate(w, "build", "20", CLAUDE_CODE_SESSION_ID=SID), (1, "", ""))
        with open(f"{w.d}/queue/held.json") as f:
            held = json.load(f)
        self.assertEqual([(h["t"], h["session"], h["claimed"]) for h in held], [(T0 + 30, SID, True)])
        self.assertEqual(self.gate(w, "build", "20", CLAUDE_CODE_SESSION_ID=SID)[0], 0)
        self.assertEqual(w.queue(), [])

    def test_two_gates_one_reservation(self):
        w = World(self, clock=False)
        w.settings(preset="fifo", build=1)
        self.assertEqual(w.run("build", CLAUDE_CODE_SESSION_ID=SID)[0], 0)
        ps = [w.popen("build", "2", script="gate.sh", CLAUDE_CODE_SESSION_ID=SID) for _ in range(2)]
        for p in ps:
            p.communicate(timeout=60)
        self.assertEqual(sorted(p.returncode for p in ps), [0, 1])


class Claim(unittest.TestCase):
    """Take-over in ticket.py. The one slot is already used by running build '7', so without a take-over it is WAIT_COUNT."""

    def decide(self, held, me=None, ids=("7",), now=T0):
        return ticket.decide({**tk(1), "session": SID, "claim": True, **(me or {})}, [], held, list(ids), {"7": "X"},
                             {**GOOD, "preset": "fifo"}, now, {}, 1, True)

    def held(self, **kw):
        return {"t": T0 - 90, "kind": "build", "project": "A", "seen": ["7"], "session": SID, **kw}

    def test_age_90_is_claimed_91_is_not(self):
        r, held = self.decide([self.held()])
        self.assertEqual((r, held), ("OK", [{**self.held(), "t": T0, "claimed": True}]))
        self.assertEqual(self.decide([self.held()], {"project": "B"})[1][0]["project"], "B")
        self.assertEqual(self.decide([self.held(t=T0 - 91)])[0], "WAIT_COUNT 1")

    def test_what_is_not_claimed(self):
        for held, me in (([self.held(session="other")], {}), ([{k: v for k, v in self.held().items() if k != "session"}], {}),
                         ([self.held(claimed=True)], {}), ([self.held(owner=os.getpid())], {}), ([self.held()], {"session": None}),
                         ([self.held()], {"session": ""}), ([self.held()], {"claim": False})):
            with self.subTest((held, me)):
                self.assertEqual(self.decide(held, me)[0], "WAIT_COUNT 2")

    def test_only_one_of_two_and_only_once(self):
        two = [self.held(t=T0 - 50), self.held(t=T0 - 40)]
        r, held = self.decide(two)
        self.assertEqual((r, [h.get("claimed", False) for h in held]), ("OK", [True, False]))
        r, held = self.decide([self.held()])
        self.assertEqual(self.decide(held)[0], "WAIT_COUNT 2")

    def test_new_reservation_remembers_session(self):
        keys = lambda me: (lambda h: (h.get("session"), h.get("claimed")))(self.decide([], me, ids=())[1][-1])
        self.assertEqual(keys({"claim": False}), (SID, None))  # what check.sh obtained can be taken over by a gate later
        self.assertEqual(keys({}), (SID, True))                # what a gate obtained is used right away
        self.assertEqual(keys({"session": None, "claim": False}), (None, None))


class OrphanTicket(unittest.TestCase):
    def test_put_by_an_orphan_leaves_nothing(self):
        """A put that only writes after check.sh died leaves no ticket."""
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        for parent, left in ((1, []), (4242, ["4242.json"])):
            with self.subTest(parent):
                with mock.patch.object(ticket, "QUEUE", d), mock.patch.object(ticket.os, "getppid", return_value=parent), \
                        mock.patch.object(ticket, "processes", return_value={4242: (1, "check.sh")}):
                    ticket.put("build", "A", "4242", str(T0), str(T0), "WAIT_COUNT")
                self.assertEqual(sorted(os.listdir(d)), left)


class WaitMax(unittest.TestCase):
    def test_not_a_usable_number_changes_nothing(self):
        for value in ("", "0", "7201", "1.5", "abc", "-5", "007", "99999999999999999999"):
            with self.subTest(value):
                w = World(self, builds=[7, 8, 9])
                rc, out, err = w.run("build", "--wait", WAIT_MAX=value)
                self.assertEqual((rc, out.splitlines()[-1], err), (2, "GIVE_UP waited over 120 min", ""))
                with open(f"{w.f}/naps") as f:
                    self.assertEqual(set(f.read().split()), {"20"})
                self.assertEqual(len(w.history()), 25)

    def test_19_and_20_seconds(self):
        for woke, naps in ((19, 2), (20, 1)):
            with self.subTest(woke):
                w = World(self, builds=[7, 8, 9])
                w.put("on_sleep", f'[ -f "$F/once" ] || {{ : > "$F/once"; echo {T0 + woke} > "$F/clock"; }}')
                rc, out, _ = w.run("build", "--wait", WAIT_MAX="20")
                self.assertEqual((rc, out.splitlines()[-1]), (2, "GIVE_UP waited over 20s"))
                with open(f"{w.f}/naps") as f:
                    self.assertEqual(len(f.read().split()), naps)


class Browsers(unittest.TestCase):
    """Screen test browsers are matched by executable name (ucomm) only, the same expression as isTestSlot in the panel."""
    CFT = "/Users/u/Library/Caches/ms playwright/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"

    def count(self, rows):
        w = World(self)
        w.browsers(rows)
        return int(re.search(r"tests=(\d+)/", w.run("test")[1]).group(1))

    def test_shell_lines_with_the_name_are_not_browsers(self):
        self.assertEqual(self.count([
            (1, "/bin/sh", "-c /x/chrome-headless-shell --headless"),
            (2, "/bin/zsh", "-c 'pgrep -fl \"Google Chrome for Testing\"'"),
            (3, "bash", "-lc echo headless_shell"),
            (4, "/usr/bin/grep", "chrome-headless-shell"),
            (5, "/usr/bin/vim", "headless_shell"),
            (6, "node", "/x/run.mjs Google Chrome for Testing"),
        ]), 0)

    def test_real_browsers(self):
        helper = "/x/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Framework.framework/Helpers/"
        self.assertEqual(self.count([
            (1, self.CFT, "--headless"), (2, "/x/chrome-headless-shell", "--headless"), (3, "/x/headless_shell", "--headless"),
            (4, self.CFT, "--type=renderer"), (5, helper + "chrome_crashpad_handler", "--monitor-self"),
            (6, "/x/chrome-headless-shell", "--type=gpu-process"), (40, "chrome-headless-shell", "--x"),
        ]), 4)

    def test_with_the_real_ps(self):
        """With the real ps too, a shell that merely names it in its command is not counted. No browser is started."""
        with open(f"{SRC}/check.sh", encoding="utf-8") as f:
            fn = re.search(r"^test_pids\(\) \{.*\}$", f.read(), re.M).group(0)
        shell = subprocess.Popen(["/bin/sh", "-c", "read x; : /x/chrome-headless-shell --headless"], stdin=subprocess.PIPE)  # a shell waiting with no child
        self.addCleanup(shell.communicate)  # ends by itself when the input closes
        time.sleep(0.5)
        got = subprocess.run(["/bin/bash", "-c", fn + "\ntest_pids"], capture_output=True, text=True, env={"PATH": "/usr/bin:/bin", "LC_ALL": "en_US.UTF-8"})
        self.assertEqual(got.stderr, "")
        self.assertNotIn(str(shell.pid), got.stdout.split())


class GradleBuilds(unittest.TestCase):
    """gradlew and gradle of Gradle 9 start with -jar and no main class name."""
    JAVA = "/opt/jdk/bin/java -Xmx64m -Dorg.gradle.appname=gradlew"

    def builds(self, *rows):
        w = World(self)
        w.put("javas", "".join(f"{pid} {name} {command}\n" for pid, name, command in rows))
        return int(re.search(r"builds=(\d+)/", w.run("build")[1]).group(1))

    def test_jar_form_is_counted(self):
        self.assertEqual(self.builds((11, "java", f"{self.JAVA} -jar /x/my app/gradle/wrapper/gradle-wrapper.jar assembleDebug"),
                                     (12, "java", f"{self.JAVA} -jar /g/lib/gradle-gradle-cli-main-9.9.1.jar test")), 2)

    def test_daemon_and_shells_are_not(self):
        self.assertEqual(self.builds(
            (11, "java", "/opt/jdk/bin/java -cp /h/gradle-daemon-main-9.9.1.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.9.1"),
            (12, "zsh", "/bin/zsh -c /opt/jdk/bin/java -jar /x/gradle-wrapper.jar build"),
            (13, "bash", "/bin/bash -c echo GradleWrapperMain"),
            (14, "java", f"{self.JAVA} -jar /x/app.jar --config /y/gradle-wrapper.jar")), 0)

    def test_full_with_jar_builds_waits(self):
        w = World(self, fg=6)
        w.put("javas", "".join(f"{p} java {self.JAVA} -jar /x/gradle-wrapper.jar build\n" for p in (11, 12, 13)))
        rc, out, _ = w.run("build")
        self.assertEqual((rc, "builds=3/3" in out, w.results()), (1, True, ["WAIT_COUNT"]), out)


class Autoscale(unittest.TestCase):
    def go(self, w, *args):
        p = subprocess.run([sys.executable, f"{w.d}/autoscale.py", *args], env={**os.environ, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f}, capture_output=True, text=True)
        self.assertEqual(p.stderr, "")
        with open(f"{w.d}/limits.env") as f:
            return p.returncode, dict(re.findall(r"^(\w+)=(\d+)", f.read(), re.M))

    def world(self, result, limits="MAX_EMU=2\nMAX_BUILD=3\n", **state):
        w = World(self, **state)
        now = int(time.time())
        w.write("limits.env", limits)
        w.write("history.log", "".join(f"{now - 900 + 300 * i} {k} {result} 2 2 3 2 A {i}\n" for i in range(3) for k in ("build", "emulator")))
        return w

    def test_without_settings(self):
        self.assertEqual(self.go(self.world("WAIT_COUNT")), (0, {"MAX_EMU": "3", "MAX_BUILD": "4"}))
        w = self.world("WAIT_COUNT")
        w.write("settings.json", "{")
        self.assertEqual(self.go(w), (0, {"MAX_EMU": "3", "MAX_BUILD": "4"}))

    def test_within_settings(self):
        w = self.world("WAIT_COUNT")
        w.settings()
        self.assertEqual(self.go(w), (1, {"MAX_EMU": "2", "MAX_BUILD": "3", "SET_EMU": "2", "SET_BUILD": "3"}))  # never above the set number
        w = self.world("WAIT_LOAD")
        w.settings()
        low = {"MAX_EMU": "1", "MAX_BUILD": "2", "SET_EMU": "2", "SET_BUILD": "3"}
        self.assertEqual(self.go(w), (0, low))
        self.assertIn("emulators=0/1 builds=0/2", w.run("build")[1])
        w.settings(build=5)                                                    # changing the set number takes effect at once
        self.assertIn("emulators=0/1 builds=0/5", w.run("build")[1])
        w = self.world("WAIT_COUNT", "MAX_EMU=1\nMAX_BUILD=2\nSET_EMU=2\nSET_BUILD=3\n")
        w.settings()
        self.assertEqual(self.go(w), (0, {"MAX_EMU": "2", "MAX_BUILD": "3", "SET_EMU": "2", "SET_BUILD": "3"}))  # up to the set number when relaxed

    def test_auto_off(self):
        w = self.world("WAIT_LOAD", "MAX_EMU=1\nMAX_BUILD=1\nSET_EMU=2\nSET_BUILD=3\n")
        w.settings(auto=False)
        self.assertEqual(self.go(w)[0], 1)
        self.assertIn("emulators=0/2 builds=0/3", w.run("build")[1])
        w.settings()  # turning it on again does not revive an old lowered value
        self.assertIn("emulators=0/2 builds=0/3", w.run("build")[1])

    def test_old_lowered_value_does_not_come_back(self):
        w = self.world("OK", "MAX_EMU=1\nMAX_BUILD=1\nSET_EMU=3\nSET_BUILD=3\n")
        w.settings(emulator=2)
        self.assertEqual(self.go(w), (1, {"MAX_EMU": "2", "MAX_BUILD": "1", "SET_EMU": "2", "SET_BUILD": "3"}))
        w.settings(emulator=3)
        self.assertIn("emulators=0/3 builds=0/1", w.run("build")[1])

    def test_counts_like_before(self):
        """Even if the reason flips while checking every 20 seconds, it is not counted more than checking every 5 minutes would."""
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        rows = [f"{T0 + 20 * i} build {'WAIT_LOAD' if i == 11 else 'WAIT_COUNT'} 20 0 1 9 A 5\n" for i in range(45)]  # one load spike
        with open(d + "/h", "w") as f:
            f.writelines(rows)
        with mock.patch.object(autoscale, "HISTORY", d + "/h"):
            got = [s[1] for s in autoscale.read_samples(0)]
            self.assertEqual(got, ["WAIT_COUNT"] * 3)
            with open(d + "/h", "w") as f:  # WAIT_COUNT after another reason counts; a brief load spike after WAIT_COUNT does not
                f.write("".join(f"{T0 + t} build {r} 2 0 1 2 A 5\n" for t, r in ((0, "WAIT_PROJ"), (20, "WAIT_COUNT"), (100, "WAIT_LOAD"), (120, "WAIT_COUNT"), (280, "OK"))))
            self.assertEqual([s[1] for s in autoscale.read_samples(0)], ["WAIT_PROJ", "WAIT_COUNT", "OK"])
            with open(d + "/h", "w") as f:  # a WAIT_COUNT counted separately does not hide the load 5 minutes later
                f.write("".join(f"{T0 + t} build {r} 2 0 1 2 A 5\n" for t, r in ((0, "WAIT_PROJ"), (280, "WAIT_COUNT"), (300, "WAIT_LOAD"))))
            self.assertEqual([s[1] for s in autoscale.read_samples(0)], ["WAIT_PROJ", "WAIT_COUNT", "WAIT_LOAD"])
            with open(d + "/h", "w") as f:  # a line waiting for its turn does not hide the WAIT_COUNT right after it
                f.write(f"{T0} build WAIT_TURN 2 0 1 2 A 5\n{T0 + 20} build WAIT_COUNT 2 0 1 2 A 5\n{T0 + 280} build OK 2 0 1 2 A 5\n")
            self.assertEqual([s[1] for s in autoscale.read_samples(0)], ["WAIT_COUNT", "OK"])

    def test_wait_report_same_episode(self):
        every5 = [(300 * i, "build", "WAIT_COUNT", "A") for i in range(5)] + [(1500, "build", "OK", "A")]
        flapping = [(20 * i, "build", ("WAIT_COUNT", "WAIT_TURN", "WAIT_LOAD")[i % 3], "A") for i in range(75)] + [(1500, "build", "OK", "A")]
        a, b = (wait_report.episodes(r)[0] for r in (every5, flapping))
        self.assertEqual([(e["start"], e["end"], e["got"], e["passed"]) for e in (a, b)], [(0, 1500, True, 0)] * 2)


class DefaultSlots(unittest.TestCase):
    """Default slot counts follow the Mac's cores and memory. Uses the same cases (slot_cases.json) as the panel (src/schedule.ts)."""

    @staticmethod
    def cases():
        with open(f"{SRC}/slot_cases.json", encoding="utf-8") as f:
            return json.load(f)

    def sysctl(self, w, cores, memsize):
        """a fake sysctl answering hw.ncpu and hw.memsize with the given text"""
        w.put("bin/sysctl", f'#!/bin/bash\ncase "$2" in hw.ncpu) echo "{cores}" ;; hw.memsize) echo "{memsize}" ;; vm.loadavg) l=$(cat "$F/load"); echo "{{ $l $l $l }}" ;; esac\n')
        os.chmod(f"{w.f}/bin/sysctl", 0o755)

    def limits(self, w, *args):
        """the (emulator, build) limits check.sh picks in a world without limits.env"""
        rc, out, err = w.run(*(args or ("build",)))
        m = re.search(r"emulators=\d+/(\d+) builds=\d+/(\d+)", out)
        self.assertTrue(m, out)
        return int(m.group(1)), int(m.group(2))

    def test_default_slots_cases(self):
        cases = self.cases()
        self.assertGreaterEqual(len(cases), 30)
        for c in cases:
            self.assertEqual(autoscale.default_slots(c["cores"], c["mem_gb"]), c["expect"], c)

    def test_unreadable_values_fall_back_one_field_at_a_time(self):
        nan = float("nan")
        for bad in (0, -4, nan, float("inf"), None):
            self.assertEqual(autoscale.default_slots(bad, bad), {"emulator": 2, "build": 3}, bad)
            self.assertEqual(autoscale.default_slots(bad, 64), {"emulator": 4, "build": 3}, bad)
            self.assertEqual(autoscale.default_slots(10, bad), {"emulator": 2, "build": 2}, bad)

    def test_check_sh_uses_the_same_numbers(self):
        for c in self.cases():
            with self.subTest(c):
                w = World(self)
                self.sysctl(w, c["cores"], c["mem_gb"] * 2**30)
                self.assertEqual(self.limits(w), (c["expect"]["emulator"], c["expect"]["build"]), c)

    def test_check_sh_unreadable_sysctl_keeps_todays_defaults(self):
        """Broken text in arithmetic would kill bash at start. Only that field gets the default (emulators 2, builds 3)."""
        for bad in ("", "abc", "0", "-5", "007", "{ 1.00 1.00 1.00 }", "1.5", "99999999999999999999999", "12 34"):
            with self.subTest(("memsize", bad)):
                w = World(self)
                self.sysctl(w, 16, bad)             # cores are readable so builds are 16 / 5 rounded = 3; only emulators get the default 2
                self.assertEqual(self.limits(w), (2, 3), bad)
                self.assertEqual(w.run("worker")[0], 0)   # the decision works too
        for bad in ("", "0"):
            with self.subTest(("ncpu", bad)):
                w = World(self)
                self.sysctl(w, bad, 64 * 2**30)
                self.assertEqual(self.limits(w), (4, 3), bad)
        w = World(self)
        self.sysctl(w, 24, "")
        self.assertEqual(self.limits(w), (2, 5))

    def test_files_win_over_the_machine_defaults(self):
        for limits, want in (("MAX_EMU=1\nMAX_BUILD=1\n", (1, 1)), ("MAX_EMU=3\n", (3, 5)), ("", (4, 5)), ("# 깨짐\nMAX_BUILD=x\n", (4, 5))):
            with self.subTest(limits):
                w = World(self)
                self.sysctl(w, 24, 64 * 2**30)
                w.write("limits.env", limits)
                self.assertEqual(self.limits(w), want)
        w = World(self)                       # with settings.json, the number set there
        self.sysctl(w, 24, 64 * 2**30)
        w.settings(emulator=1, build=2)
        self.assertEqual(self.limits(w), (1, 2))

    def test_zero_or_odd_limits_use_the_machine_defaults(self):
        """0 makes every command wait for ever (WAIT_COUNT, finally GIVE_UP), and a number with a leading 0 is read as octal by bash
        and breaks the arithmetic. Only that field gets the default."""
        for limits, want in (("MAX_EMU=0\nMAX_BUILD=0\n", (4, 5)), ("MAX_EMU=0\nMAX_BUILD=2\n", (4, 2)), ("MAX_EMU=3\nMAX_BUILD=0\n", (3, 5)), ("MAX_EMU=00\nMAX_BUILD=000\n", (4, 5)),
                             ("MAX_EMU=08\nMAX_BUILD=09\n", (4, 5)), ("MAX_EMU=99999999999999999999\nMAX_BUILD=12345\n", (4, 5)), ("MAX_EMU=1\nMAX_BUILD=9999\n", (1, 9999))):
            with self.subTest(limits):
                w = World(self, builds=[7], emus=[8])
                self.sysctl(w, 24, 64 * 2**30)
                w.write("limits.env", limits)
                self.assertEqual(self.limits(w), want)
                self.assertEqual(w.run("worker")[0], 0)
                rc, out, _ = w.run("emulator")                     # one emulator is up: obtained with a limit of two or more, waits with one
                self.assertEqual((rc, w.results()[-1]), (0, "OK") if want[0] > 1 else (1, "WAIT_COUNT"), out)
                self.assertEqual(w.run("build")[0], 0, out)        # one build is up too (obtained since the limit is 2 or more)

    def test_autoscale_starts_from_the_machine_defaults(self):
        w = World(self)
        self.sysctl(w, 24, 64 * 2**30)
        p = subprocess.run([sys.executable, f"{w.d}/autoscale.py", "--dry-run"], env={**os.environ, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f}, capture_output=True, text=True)
        self.assertEqual((p.returncode, p.stderr), (0, ""))
        self.assertRegex(p.stdout, r"^KEEP emulators 4.4, builds 5.5 ")
        w.write("limits.env", "MAX_EMU=3\n")
        p = subprocess.run([sys.executable, f"{w.d}/autoscale.py", "--dry-run"], env={**os.environ, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f}, capture_output=True, text=True)
        self.assertRegex(p.stdout, r"^KEEP emulators 3.3, builds 5.5 ")


def git_env(home):
    """git reads neither the home nor the system config, and inherits no GIT_* variable."""
    return {"PATH": "/usr/bin:/bin", "HOME": home, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "LC_ALL": "en_US.UTF-8"}


class Repos:
    """Makes a repository and its work folder under the temporary home. No commit is made."""

    def repo(self, w, path):
        os.makedirs(path)
        subprocess.run(["git", "init", "-q", path], env=git_env(w.dir), check=True, capture_output=True)
        return path

    def worktree(self, repo, path, name="w"):
        """The same shape git worktree add makes: <repo>/.git/worktrees/<name>/{HEAD,commondir,gitdir} and the .git file of the work folder"""
        meta = f"{repo}/.git/worktrees/{name}"
        os.makedirs(meta)
        os.makedirs(path)
        for file, text in ((f"{meta}/HEAD", "ref: refs/heads/w\n"), (f"{meta}/commondir", "../..\n"), (f"{meta}/gitdir", f"{path}/.git\n"), (f"{path}/.git", f"gitdir: {meta}\n")):
            with open(file, "w", encoding="utf-8") as f:
                f.write(text)
        return path

    def named(self, w, path, **env):
        """the project name check.sh wrote when called from this folder"""
        w.write("history.log", "")
        w.run("build", cwd=path, **env)
        return w.history()[-1][7]

    def py(self, w, path, **env):
        """the name project_of_dir in ticket.py answered (or None). Home is this fake Mac's temporary folder (the real home is not read)."""
        self.assertTrue(os.path.basename(w.dir).startswith("sched-") and w.dir.startswith(os.path.realpath(tempfile.gettempdir())), w.dir)
        with mock.patch.dict(os.environ, {"HOME": w.dir, **env}):
            self.assertEqual(os.environ["HOME"].rstrip("/"), w.dir)
            return ticket.project_of_dir(path)

    def both(self, w, path, want, **env):
        """shell and Python give the same answer (want, '-' if unknown)."""
        self.assertEqual(self.named(w, path, **env), want, path)
        self.assertEqual(self.py(w, path, **env), None if want == "-" else want, path)


class ProjectName(unittest.TestCase, Repos):
    """The project name comes from git's common folder (a work folder gets the original repository's name), from the folder name
    if git fails, and is - if that fails too."""

    def test_project_from_git_common_dir(self):
        w = World(self)
        repo = self.repo(w, f"{w.dir}/work/Me")
        tree = self.worktree(repo, f"{w.dir}/orca/workspaces/Me/feature")
        deep = f"{repo}/a/b"
        os.makedirs(deep)
        for path in (repo, tree, deep, f"{tree}"):
            with self.subTest(path):
                self.both(w, path, "Me")

    def test_folders_of_running_processes_use_the_same_rule(self):
        """Project shares see process working folders under the same name: two running in the original and a work folder are one project."""
        w = World(self, fg=6, builds=[7, 8, 9])
        repo = self.repo(w, f"{w.dir}/work/Me")
        tree = self.worktree(repo, f"{w.dir}/orca/workspaces/Me/feature")
        other = f"{w.dir}/work/Other"
        os.makedirs(other)
        w.state(cwd={"7": repo, "8": tree, "9": other})
        w.write("limits.env", "MAX_EMU=2\nMAX_BUILD=4\n")
        rc, out, _ = w.run("build", cwd=tree)
        self.assertEqual((rc, w.results()), (1, ["WAIT_PROJ"]), out)       # two of the same project → the share (half of 4) is used up
        w.state(builds=[7, 9])
        w.write("history.log", "")
        self.assertEqual(w.run("build", cwd=tree)[0], 0)                    # with only one it is obtained
        with mock.patch.dict(os.environ, {"HOME": w.dir}):
            self.assertEqual(ticket.projects_of_pids({"7": repo, "8": tree, "9": other}), {"7": "Me", "8": "Me", "9": "Other"})

    def test_not_git_takes_the_name_from_the_work_folders_only(self):
        """If git gives no answer, <X> of $HOME/work/<X>/… or $HOME/orca/workspaces/<X>/… . Otherwise -, never the last folder name."""
        w = World(self)
        for path, want in (
            (f"{w.dir}/work/X/app/android", "X"), (f"{w.dir}/work/X", "X"), (f"{w.dir}/work/X/", "X"), (f"{w.dir}/orca/workspaces/X/123-wip", "X"), (f"{w.dir}/orca/workspaces/X", "X"),
            (f"{w.dir}/work/My Folder/sub", "My_Folder"), (f"{w.dir}/work/X-auto/deep/er", "X-auto"), (f"{w.dir}/work/.hidden/a", ".hidden"),
            (f"{w.dir}/plain/Other", "-"), (f"{w.dir}/Downloads", "-"), (w.dir, "-"), (f"{w.dir}/work", "-"), (f"{w.dir}/orca/workspaces", "-"), (f"{w.dir}/orca/work/Z", "-"),
            (f"{w.dir}/workx/Y", "-"), (f"{w.dir}/orca/workspaces2/Y", "-"), (f"{w.dir}/x/work/Y", "-"), (f"{w.dir}2/work/Y", "-"),
            ("/nonexistent/Gone", "-"), ("/", "-"), ("", "-"), ("/work/Y", "-"), ("/tmp/work/Y", "-"),
        ):
            with self.subTest(path):
                self.both(w, path, want)

    def test_old_folder_name_rule_is_gone(self):
        """Different places with the same name (…/A/android and …/B/android) used to count as one project: a non-git folder outside
        home has no name (-) and no project share."""
        w = World(self, fg=6, builds=[7, 8])
        a, b, c = (f"{w.dir}/x/{n}/android" for n in "ABC")
        for path in (a, b, c):
            os.makedirs(path)
        w.state(cwd={"7": a, "8": b})
        w.write("limits.env", "MAX_EMU=2\nMAX_BUILD=4\n")
        for path in (a, b, c):
            self.both(w, path, "-")
        w.write("history.log", "")
        rc, out, _ = w.run("build", cwd=c)                                  # with the name -, two of the same name (share 2) do not block
        self.assertEqual((rc, w.results()), (0, ["OK"]), out)
        with mock.patch.dict(os.environ, {"HOME": w.dir}):
            self.assertEqual(ticket.projects_of_pids({"7": a, "8": b}), {})
        # the same work as different projects under $HOME/work keeps separate names
        x, y = (f"{w.dir}/work/{n}/app/android" for n in "XY")
        os.makedirs(x)
        os.makedirs(y)
        self.both(w, x, "X")
        self.both(w, y, "Y")

    def test_odd_folder_names(self):
        w = World(self)
        for name in ("내 앱", "it's app", "a$b;c", "(x) [y]", "ünï"):
            for git in (True, False):
                with self.subTest((name, git)):
                    path = f"{w.dir}/{'g' if git else 'work'}/{name}"
                    (self.repo(w, path) if git else os.makedirs(path))
                    deep = f"{path}/sub dir"
                    os.makedirs(deep, exist_ok=True)
                    self.both(w, deep, name.replace(" ", "_"))

    def test_broken_git_falls_back_to_the_work_folder_rule(self):
        w = World(self)
        for what, body in (("file to nowhere", "gitdir: /nonexistent/x\n"), ("garbage file", "\x00\x01 not git"), ("empty dir", None)):
            with self.subTest(what):
                path = f"{w.dir}/work/broken-{what.replace(' ', '-')}"
                os.makedirs(path)
                if body is None:
                    os.mkdir(f"{path}/.git")
                else:
                    with open(f"{path}/.git", "w", encoding="utf-8") as f:
                        f.write(body)
                self.both(w, path, os.path.basename(path))                 # a broken .git is like none: the name under $HOME/work
                deeper = f"{path}/a/b"
                os.makedirs(deeper)
                self.both(w, deeper, os.path.basename(path))
                outside = f"{w.dir}/elsewhere/broken-{what.replace(' ', '-')}"          # - outside the home work folders
                os.makedirs(outside)
                shutil.copytree(path, outside, symlinks=True, dirs_exist_ok=True)
                self.both(w, outside, "-")

    def test_odd_git_answers_are_not_trusted(self):
        """An old git echoes unknown options and exits 0. More than one line, or not starting with /, means git gave no answer
        (the name under $HOME/work)."""
        for answer in ('echo "--path-format=absolute"', 'echo ".git"', 'printf "/a/Real/.git\\n/b/Other/.git\\n"', 'echo ""', 'exit 127', 'echo "fatal: x"; exit 128'):
            with self.subTest(answer):
                w = World(self)
                w.put("bin/git", f"#!/bin/bash\n{answer}\n")
                os.chmod(f"{w.f}/bin/git", 0o755)
                path = f"{w.dir}/work/Folder"
                os.makedirs(path)
                self.assertEqual(self.named(w, path), "Folder")
                self.assertEqual(self.py(w, path, PATH=f"{w.f}/bin:{POISON}:/usr/bin:/bin"), "Folder")

    def without_timeout_command(self, w):
        """PATH of a Mac without the timeout command (no /usr/bin/timeout on PATH). The other /usr/bin tools stay."""
        bin_dir = f"{w.dir}/no-timeout-bin"
        os.makedirs(bin_dir)
        for name in os.listdir("/usr/bin"):
            if name != "timeout":
                os.symlink(f"/usr/bin/{name}", f"{bin_dir}/{name}")
        return f"{w.f}/bin:{bin_dir}:/bin:/usr/sbin:/sbin"

    def test_slow_git_is_given_up_on(self):
        """If git hangs (a real sleep is used; the fake one on PATH ends at once) it falls back to the folder name within seconds,
        both on a Mac with the timeout command and one without (perl)."""
        for branch in ("timeout", "perl"):
            with self.subTest(branch):
                w = World(self)
                w.put("bin/git", "#!/bin/bash\nexec /bin/sleep 30\n")
                os.chmod(f"{w.f}/bin/git", 0o755)
                path = f"{w.dir}/work/Slow"
                os.makedirs(path)
                env = {"MAC_LOAD_GIT_TIMEOUT": "1"}
                if branch == "perl":
                    env["PATH"] = self.without_timeout_command(w)
                    self.assertFalse(os.path.exists(f"{w.dir}/no-timeout-bin/timeout"))
                t = time.time()
                self.assertEqual(self.named(w, path, **env), "Slow")
                self.assertLess(time.time() - t, 8)
                self.assertGreaterEqual(time.time() - t, 0.9)         # it really waited a second (not a fake that ended at once)
        with mock.patch.object(ticket, "GIT_TIMEOUT", 1):
            t = time.time()
            self.assertEqual(self.py(w, path, PATH=f"{w.f}/bin:{POISON}:/usr/bin:/bin"), "Slow")
            self.assertLess(time.time() - t, 8)
            self.assertGreaterEqual(time.time() - t, 0.9)

    def test_real_git_without_the_timeout_command(self):
        """Arguments pass unchanged through perl alarm: a repository and work folder whose path has spaces, Korean and a single quote."""
        w = World(self)
        path = self.PATH = self.without_timeout_command(w)
        repo = self.repo(w, f"{w.dir}/work/내 앱 it's")
        tree = self.worktree(repo, f"{w.dir}/orca/workspaces/내 앱 it's/브랜치 b")
        for folder in (repo, tree):
            self.assertEqual(self.named(w, folder, PATH=path), "내_앱_it's")

    def test_git_variables_of_the_caller_are_not_inherited(self):
        """Called from a git hook, GIT_DIR and friends are set. Passing them on would give every folder that repository's name."""
        w = World(self)
        mine = self.repo(w, f"{w.dir}/work/Mine")
        other = self.repo(w, f"{w.dir}/work/Other")
        plain = f"{w.dir}/work/Plain"
        os.makedirs(plain)
        env = {"GIT_DIR": f"{other}/.git", "GIT_WORK_TREE": other, "GIT_COMMON_DIR": f"{other}/.git", "GIT_CEILING_DIRECTORIES": "/"}
        for folder, want in ((mine, "Mine"), (plain, "Plain"), (other, "Other")):
            self.assertEqual(self.named(w, folder, **env), want, folder)
            self.assertEqual(self.py(w, folder, **env), want, folder)
        # project shares counted from process working folders use the same name
        w = World(self, fg=6, builds=[7, 8])
        a = self.repo(w, f"{w.dir}/work/A")
        b = self.repo(w, f"{w.dir}/work/B")
        w.state(cwd={"7": a, "8": b})
        w.write("limits.env", "MAX_EMU=2\nMAX_BUILD=4\n")
        rc, out, _ = w.run("build", cwd=a, GIT_DIR=f"{a}/.git", GIT_WORK_TREE=a)
        self.assertEqual((rc, w.results()), (0, ["OK"]), out)               # A has only one, within the share (2). B is not counted as A

    def bare(self, w, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        subprocess.run(["git", "init", "-q", "--bare", path], env=git_env(w.dir), check=True, capture_output=True)
        return path

    def test_dot_bare_layout_names_the_folder_above(self):
        """With proj/.bare + proj/.git (gitdir: ./.bare) the common folder is proj/.bare; the name used to be '.bare' and is now
        the parent's (proj)."""
        w = World(self)
        self.bare(w, f"{w.dir}/work/Proj/.bare")
        with open(f"{w.dir}/work/Proj/.git", "w", encoding="utf-8") as f:
            f.write("gitdir: ./.bare\n")
        os.makedirs(f"{w.dir}/work/Proj/sub/deeper")
        for folder in (f"{w.dir}/work/Proj", f"{w.dir}/work/Proj/sub/deeper", f"{w.dir}/work/Proj/.bare"):
            with self.subTest(folder):
                self.assertEqual(self.named(w, folder), "Proj")
                self.assertEqual(self.py(w, folder), "Proj")

    def test_bare_repository_names(self):
        """repo.git (a bare repository) is repo; a dot folder (.bare, .repo) that is neither .git nor ends in .git takes the parent.
        A bare repository without a dot and a submodule keep their own name."""
        w = World(self)
        for path, want in ((f"{w.dir}/srv/Repo.git", "Repo"), (f"{w.dir}/srv/two.git.git", "two.git"), (f"{w.dir}/srv/Above/.repo", "Above"), (f"{w.dir}/srv/plain-bare", "plain-bare")):
            with self.subTest(path):
                self.bare(w, path)
                self.assertEqual(self.named(w, path), want)
                self.assertEqual(self.py(w, path), want)
        outer = self.repo(w, f"{w.dir}/work/Outer")
        modules = f"{outer}/.git/modules/inner"
        os.makedirs(modules)
        subprocess.run(["git", "init", "-q", "--bare", modules], env=git_env(w.dir), check=True, capture_output=True)
        inner = f"{outer}/inner"
        os.makedirs(inner)
        with open(f"{inner}/.git", "w", encoding="utf-8") as f:
            f.write(f"gitdir: {modules}\n")
        self.assertEqual(self.named(w, inner), "inner")                    # a submodule uses the name in '.git/modules/<name>'; not merged into the parent 'modules'
        self.assertEqual(self.py(w, inner), "inner")

    SELECTING = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX")
    KEPT = {"GIT_CEILING_DIRECTORIES": "/x", "GIT_DISCOVERY_ACROSS_FILESYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_COUNT": "0", "GIT_SSH_COMMAND": "ssh"}

    def test_only_the_variables_that_pick_a_repository_are_dropped(self):
        """Only the eight that choose which repository (GIT_DIR and so on) are removed. What the user set on purpose, such as the
        ceiling (GIT_CEILING_DIRECTORIES) or config, reaches git."""
        w = World(self)
        w.put("bin/git", '#!/bin/bash\nenv | grep "^GIT_" | sort > "$F/gitenv"\necho /x/Repo/.git\n')
        os.chmod(f"{w.f}/bin/git", 0o755)
        path = f"{w.dir}/work/Probe"
        os.makedirs(path)
        env = {**{k: f"/wrong/{k}" for k in self.SELECTING}, **self.KEPT}
        seen = lambda: {line.split("=", 1)[0] for line in open(f"{w.f}/gitenv", encoding="utf-8").read().split("\n") if line}
        self.assertEqual(self.named(w, path, **env), "Repo")
        self.assertEqual(seen(), set(self.KEPT))
        os.unlink(f"{w.f}/gitenv")
        with mock.patch.dict(os.environ, {**env, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin", "F": w.f, "HOME": w.dir}, clear=True):
            self.assertEqual(ticket.project_of_dir(path), "Repo")   # replace the whole environment with this test's (so no GIT_* leaks in)
        self.assertEqual(seen(), set(self.KEPT))

    def test_a_home_that_is_a_repository_is_stopped_by_the_ceiling_the_user_set(self):
        """A user whose home is itself a git repository (~/.git) stops the upward search with GIT_CEILING_DIRECTORIES=$HOME.
        A folder under home must not be taken as the home repository."""
        w = World(self)
        subprocess.run(["git", "init", "-q", w.dir], env=git_env(w.dir), check=True, capture_output=True)
        plain = f"{w.dir}/work/Plain"
        os.makedirs(f"{plain}/sub")
        for folder in (plain, f"{plain}/sub"):
            with self.subTest(folder):
                self.assertEqual(self.named(w, folder, GIT_CEILING_DIRECTORIES=w.dir), "Plain")
                self.assertEqual(self.py(w, folder, GIT_CEILING_DIRECTORIES=w.dir), "Plain")

    def test_project_of_function(self):
        """project_of <folder> in check.sh: the answer is one line with the project name, - if unknown"""
        with open(f"{SRC}/check.sh", encoding="utf-8") as f:
            text = f.read()
        block = text[text.index("git_wait="):text.index("proj_of_pid()")]
        w = World(self)
        repo = self.repo(w, f"{w.dir}/work/Me")
        tree = self.worktree(repo, f"{w.dir}/orca/workspaces/Me/feature")
        plain = f"{w.dir}/work/Just A Folder/inner"
        os.makedirs(plain)
        elsewhere = f"{w.dir}/plain/Just A Folder"
        os.makedirs(elsewhere)
        bot = self.repo(w, f"{w.dir}/.orca/bots/epsilon")
        env = {**git_env(w.dir), "LC_ALL": "en_US.UTF-8"}
        for folder, want in ((repo, "Me"), (tree, "Me"), (plain, "Just_A_Folder"), (elsewhere, "-"), ("/", "-"), ("", "-"), (bot, "bot:epsilon"), (f"{bot}/deep/er", "bot:epsilon"), ("/nonexistent/Gone", "-")):
            with self.subTest(folder):
                got = subprocess.run(["/bin/bash", "-c", block + '\nproject_of "$1"', "x", folder], env=env, capture_output=True, text=True)
                self.assertEqual((got.stdout, got.stderr), (want + "\n", ""), folder)

    def test_home_ending_in_slashes_or_missing(self):
        """A HOME ending in / still recognises bot homes and names under $HOME/work (both tools). Without HOME the two home-based
        rules are not used."""
        w = World(self)
        bot, plain = f"{w.dir}/.orca/bots/epsilon/x", f"{w.dir}/work/P/app"
        repo = self.repo(w, f"{w.dir}/work/Gitted")
        os.makedirs(bot)
        os.makedirs(plain)
        for home in (w.dir + "/", w.dir + "//"):
            with self.subTest(home):
                self.assertEqual(self.named(w, bot, HOME=home), "bot:epsilon")
                self.assertEqual(self.named(w, plain, HOME=home), "P")
                self.assertIsNone(self.py(w, bot, HOME=home))
                self.assertEqual(self.py(w, plain, HOME=home), "P")
        env = {k: v for k, v in git_env(w.dir).items() if k != "HOME"}
        block = open(f"{SRC}/check.sh", encoding="utf-8").read()
        block = block[block.index("git_wait="):block.index("proj_of_pid()")]
        for folder, want in ((bot, "-"), (plain, "-"), (repo, "Gitted")):      # without HOME neither bot homes nor $HOME/work are known; what git knows stays
            got = subprocess.run(["/bin/bash", "-c", block + '\nproject_of "$1"', "x", folder], env=env, capture_output=True, text=True)
            self.assertEqual((got.stdout, got.stderr), (want + "\n", ""), folder)
        with mock.patch.dict(os.environ, {"PATH": "/usr/bin:/bin"}, clear=True):
            self.assertIsNone(ticket.project_of_dir(plain))
            self.assertIsNone(ticket.project_of_dir(bot))

    def test_git_stays_quiet(self):
        """The fatal text git prints in a folder without git does not leak into the caller's error output."""
        w = World(self)
        rc, out, err = w.run("build", cwd="/nonexistent/Quiet")
        self.assertEqual((rc, err), (0, ""))

    def test_bot_home_keeps_its_name_even_inside_a_repo(self):
        w = World(self)
        bot = self.repo(w, f"{w.dir}/.orca/bots/epsilon")
        deep = f"{bot}/x"
        os.makedirs(deep)
        self.assertEqual(self.named(w, deep), "bot:epsilon")
        self.assertEqual(self.named(w, f"{w.dir}/.orca/bots/theta"), "bot:theta")
        self.assertIsNone(self.py(w, deep))                            # a bot home is not a project

    def test_two_worktrees_at_once_get_one_name(self):
        w = World(self)
        repo = self.repo(w, f"{w.dir}/work/Same")
        trees = [self.worktree(repo, f"{w.dir}/orca/workspaces/Same/t{i}", f"w{i}") for i in range(4)]
        with concurrent.futures.ThreadPoolExecutor(4) as ex:
            names = list(ex.map(lambda path: w.run("build", cwd=path)[0], trees))
        self.assertEqual(names, [0] * 4)
        self.assertEqual({row[7] for row in w.history()}, {"Same"})

    def test_a_folder_of_the_same_repo_name_elsewhere_is_the_same_project(self):
        """The name comes from the repository, not the folder's place: the same wherever it is, even with another work folder name."""
        w = World(self)
        repo = self.repo(w, f"{w.dir}/anywhere/deep/Proj")
        tree = self.worktree(repo, f"{w.dir}/x/y/z/some-branch-name")
        self.assertEqual((self.named(w, repo), self.named(w, tree)), ("Proj", "Proj"))


class GitTimeoutSetting(unittest.TestCase):
    """MAC_LOAD_GIT_TIMEOUT takes whole numbers 1 to 99 only, otherwise 2 seconds. check.sh and ticket.py agree, and an
    unreadable value does not break the import."""
    CASES = [("1", 1), ("2", 2), ("9", 9), ("10", 10), ("99", 99), ("", 2), ("abc", 2), ("0", 2), ("05", 2), ("00", 2), ("100", 2), ("1.5", 2), (" 5", 2), ("5 ", 2),
             ("-3", 2), ("+3", 2), ("5\n", 2), ("٣", 2), ("１２", 2), ("1e1", 2), ("nan", 2), ("inf", 2), ("0x10", 2)]

    def python_value(self, raw):
        env = {"PATH": "/usr/bin:/bin", "HOME": tempfile.gettempdir(), **({} if raw is None else {"MAC_LOAD_GIT_TIMEOUT": raw})}
        p = subprocess.run([sys.executable, "-B", "-c", "import ticket; print(repr(ticket.GIT_TIMEOUT))"], cwd=SRC, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual((p.returncode, p.stderr), (0, ""), raw)
        return float(p.stdout)

    def test_python_takes_the_same_values_as_check_sh(self):
        self.assertEqual(self.python_value(None), 2)
        for raw, want in self.CASES:
            with self.subTest(raw):
                self.assertEqual(self.python_value(raw), want)

    def test_check_sh_takes_the_same_values(self):
        with open(f"{SRC}/check.sh", encoding="utf-8") as f:
            text = f.read()
        block = text[text.index("git_wait="):text.index("\nproj_cache=")]
        for raw, want in self.CASES:
            with self.subTest(raw):
                got = subprocess.run(["/bin/bash", "-c", block + '\nprintf %s "$git_wait"'], env={"PATH": "/usr/bin:/bin", "MAC_LOAD_GIT_TIMEOUT": raw}, capture_output=True, text=True)
                self.assertEqual(got.stdout, str(want), raw)


def split_chars():
    """Characters that could split a column of history.log or a ticket (Python split(), JS \\s, awk): built from code numbers."""
    return [0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f, 0x85, 0xa0, 0x1680, *range(0x2000, 0x200b), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff, 0x5c]


class CleanNames(unittest.TestCase, Repos):
    """Cleaning project names: shell (check.sh), Python (ticket.py, quick.py) and the panel answer alike from the same cases
    (name_cases.json)."""

    @staticmethod
    def cases():
        with open(f"{SRC}/name_cases.json", encoding="utf-8") as f:
            return json.load(f)

    @staticmethod
    def shell_block():
        with open(f"{SRC}/check.sh", encoding="utf-8") as f:
            text = f.read()
        return text[text.index("git_wait="):text.index("proj_of_pid()")]

    def shell(self, script, args, locale):
        env = {"PATH": "/usr/bin:/bin", **locale}
        return subprocess.run(["/bin/bash", "-c", self.shell_block() + "\n" + script, "x", *args], env=env, capture_output=True, text=True, timeout=60)

    LOCALES = {"UTF-8": {"LC_ALL": "en_US.UTF-8"}, "C": {"LC_ALL": "C"}, "only LANG=C": {"LANG": "C"}, "no locale": {}}

    def test_cases_in_every_locale(self):
        """The answers in the case file hold for shell and Python. The shell cuts at 80 characters whatever the caller's locale (C, none)."""
        cases = self.cases()
        self.assertGreater(len(cases), 30)
        for c in cases:
            self.assertEqual(ticket.clean_name(c["in"]), c["out"], c)
        for name, locale in self.LOCALES.items():
            for c in cases:
                if c["in"] == "":
                    continue
                with self.subTest((name, c["in"])):
                    got = self.shell('clean_name "$1"; printf %s "$CLEAN"', [c["in"]], locale)
                    self.assertEqual((got.stdout, got.stderr), (c["out"], ""), c)

    def test_every_splitting_character_is_replaced_the_same_way(self):
        """Every code point 0x1 to 0x3100 and a few more, one at a time: shell and Python answer alike and no answer can split a column."""
        codes = [c for c in [*range(1, 0x3100), 0xfeff, 0x1f600, 0xe000] if not 0xd800 <= c < 0xe000]
        names = [f"a{chr(c)}b" for c in codes]
        for name, locale in self.LOCALES.items():
            with self.subTest(name):
                got = subprocess.run(
                    ["/bin/bash", "-c", self.shell_block() + '\nwhile IFS= read -r -d "" s; do clean_name "$s"; printf "%s\\0" "$CLEAN"; done'],
                    input="".join(n + "\0" for n in names).encode("utf-8"), env={"PATH": "/usr/bin:/bin", **locale}, capture_output=True, timeout=120)
                self.assertEqual(got.stderr, b"")
                shell_names = got.stdout.decode("utf-8").split("\0")[:-1]
                self.assertEqual(len(shell_names), len(names))
                for c, n, sh in zip(codes, names, shell_names):
                    self.assertEqual(sh, ticket.clean_name(n), hex(c))
        for c in split_chars():
            cleaned = ticket.clean_name(f"a{chr(c)}b")
            self.assertEqual(cleaned, "a_b", hex(c))
            self.assertEqual(len(f"1 build OK 1 0 0 0 {cleaned} 9".split()), 9)

    def test_quick_py_cleans_what_it_writes(self):
        import quick
        w = World(self)
        for raw, want in (("a\\b", "a_b"), ("x" * 100, "x" * 80), ("한" * 100, "한" * 80), ("none", "-"), ("0", "-")):
            with self.subTest(raw):
                with mock.patch.object(quick, "HISTORY", f"{w.d}/history.log"):
                    open(f"{w.d}/history.log", "w").close()
                    quick.log("OK", f"(BUSY=1 load=2.00 fg=6 cores=16 emulators=0/2 builds=0/3 tests=0/4 project={raw})")
                row = open(f"{w.d}/history.log", encoding="utf-8").read().split()
                self.assertEqual((len(row), row[7]), (9, want), row)

    def test_weird_folder_names_leave_one_nine_field_line(self):
        """Called from folders with newline, tab, NBSP, U+3000, backslash or a long name, history.log gets exactly one line of
        9 columns and both tools use the same name."""
        w = World(self)
        long = "L" * 120
        for name in ("a\nb", "a\tb", "a\xa0b", "a" + chr(0x3000) + "b", "a" + chr(0x2028) + "b", "a\\b", "a\\nb", long, "한" * 100, "-", "bot:x", "none", "a  b", " lead", "trail "):
            with self.subTest(name):
                path = f"{w.dir}/work/{name}/sub"
                w.write("history.log", "")
                rc, out, err = w.run("build", cwd=path)
                self.assertEqual(rc, 0, out)
                with open(f"{w.d}/history.log", encoding="utf-8", newline="") as f:
                    raw = f.read()
                self.assertEqual(raw.count("\n"), 1, repr(raw))
                fields = raw.rstrip("\n").split()
                self.assertEqual(len(fields), 9, repr(raw))
                want = ticket.clean_name(name)
                self.assertEqual(fields[7], want)
                awk = subprocess.run(["/usr/bin/awk", "{print NF}", f"{w.d}/history.log"], capture_output=True, text=True).stdout
                self.assertEqual(awk, "9\n")
                self.assertEqual(self.py(w, path), want)
                self.assertEqual(wait_report_rows(f"{w.d}/history.log"), 1 if want else 0)

    def test_collisions_with_the_other_columns(self):
        """A folder named - (no name) or bot:<name> (bot home) is not read as such. A folder really named none stays none."""
        w = World(self)
        for name, want in (("-", "_"), ("bot:x", "bot_x"), ("none", "none"), ("--", "--")):
            with self.subTest(name):
                path = f"{w.dir}/work/{name}/sub"
                self.both(w, path, want)
        bot = self.named(w, f"{w.dir}/.orca/bots/bot:x/sub")
        self.assertEqual(bot, "bot:bot:x")        # a bot home name stays bot:<folder name>

    def test_settings_names_are_cleaned_the_same_way(self):
        s = ticket.normalize({**GOOD, "priority": ["a b", "x" + chr(0xa0) + "y"], "focus": "f\tg", "projects": {"My App": "bot a", "bot:p": "q", "-": "z"}})
        self.assertEqual(s["priority"], ["a_b", "x_y"])
        self.assertEqual(s["focus"], "f_g")
        self.assertEqual(s["projects"], {"My_App": "bot_a", "bot_p": "q", "_": "z"})


def wait_report_rows(path):
    """number of 9-column lines wait_report.py reads"""
    return sum(1 for line in open(path, encoding="utf-8") if len(line.split()) == 9 and line.split()[0].isdigit())


class NoHardcodedHome(unittest.TestCase):
    def test_no_user_name_path_or_uid_in_the_tools(self):
        found = []
        for path in sorted(glob.glob(f"{SRC}/*.sh") + glob.glob(f"{SRC}/*.py")):
            if os.path.basename(path).startswith("test_"):
                continue
            with open(path, encoding="utf-8") as f:
                text = f.read()
            for pattern in (r"/[U]sers/[^/\s]+/", r"\b501\b", r"/home/[^/\s]+/"):
                found += [f"{os.path.basename(path)}: {m.group(0)}" for m in re.finditer(pattern, text)]
        self.assertEqual(found, [])


def hangul(text):
    return re.findall(r"[가-힣ㄱ-ㅎㅏ-ㅣ]+", text)


def strip_sh_comments(text):
    """Removes comments from shell text. A # inside quotes, ${#x} and $# are not comments."""
    out = []
    for line in text.splitlines():
        quote, kept, i = None, [], 0
        while i < len(line):
            c = line[i]
            if quote:
                if c == "\\" and quote == '"' and i + 1 < len(line):
                    kept.append(c)
                    i += 1
                    c = line[i]
                elif c == quote:
                    quote = None
            elif c in "'\"":
                quote = c
            elif c == "\\" and i + 1 < len(line):
                kept.append(c)
                i += 1
                c = line[i]
            elif c == "#" and (i == 0 or line[i - 1] in " \t;&|("):
                break
            kept.append(c)
            i += 1
        out.append("".join(kept))
    return "\n".join(out)


def python_strings(source, keep_module_doc=False):
    """Python string constants that are not comments. Docstrings are for developers and left out (keep_module_doc: include the
    module docstring printed as help)."""
    tree = ast.parse(source)
    docs = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.body and isinstance(node.body[0], ast.Expr) \
                and isinstance(node.body[0].value, ast.Constant) and isinstance(node.body[0].value.value, str):
            if not (keep_module_doc and isinstance(node, ast.Module)):
                docs.add(id(node.body[0].value))
    return [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in docs]


class HumanText(unittest.TestCase):
    """Text shown to people and agents is English. Machine words (OK, WAIT, GIVE_UP …) and the shape of history.log are unchanged."""
    TOOLS = [os.path.basename(p) for p in sorted(glob.glob(f"{SRC}/*.sh") + glob.glob(f"{SRC}/*.py")) if not os.path.basename(p).startswith("test_")]
    WORDS = ("OK", "OK_QUICK", "WAIT", "LONG_WAIT", "GIVE_UP", "HOLD", "YIELD", "KEEP", "NOTE", "QUICK", "CHANGED", "CHANGE")

    def test_no_hangul_in_the_code_of_the_tools(self):
        self.assertGreaterEqual(len(self.TOOLS), 8)
        for name in self.TOOLS:
            with open(f"{SRC}/{name}", encoding="utf-8") as f:
                text = f.read()
            if name.endswith(".sh"):
                self.assertEqual(hangul(strip_sh_comments(text)), [], name)
            else:
                self.assertEqual([h for string in python_strings(text, name == "quick.py") for h in hangul(string)], [], name)

    def speak(self, w, *args, script="check.sh", **env):
        rc, out, err = w.run(*args, script=script, **env)
        return rc, [line for line in (out + err).splitlines() if line.strip()]

    def check(self, lines, what):
        self.assertTrue(lines, what)
        for line in lines:
            self.assertEqual(hangul(line), [], f"{what}: {line}")
            word = line.split(" ", 1)[0]
            if word in self.WORDS:
                rest = line.split(" ", 1)[1] if " " in line else ""
                self.assertRegex(rest, r"[A-Za-z]{3}", f"{what}: {line}")

    def test_check_sh_says_why_in_english(self):
        full = {"builds": [7, 8, 9]}
        scenes = {
            "OK": ({}, ["build"], {}), "yield nothing": ({}, ["yield"], {}), "usage": ({}, ["nope"], {}),
            "count build": (full, ["build"], {}), "count emulator": ({"emus": [7, 8, 9]}, ["emulator"], {}), "count test": ({"fg": 6, "tests": [1, 2, 3, 4]}, ["test"], {}),
            "load": ({"load": "20.5", "fg": 9}, ["build"], {}), "memory": ({"mem": 12}, ["emulator"], {}), "usage hold": ({}, ["headless"], {"USAGE_PCT": "95"}),
            "quick worker": ({"load": "20.5", "fg": 9}, ["worker"], {"QUICK": "1"}), "quick wait": ({"load": "20.5", "fg": 9, "mem": 12}, ["worker"], {"QUICK": "1"}),
        }
        for what, (state, args, env) in scenes.items():
            with self.subTest(what):
                self.check(self.speak(World(self, **state), *args, **env)[1], what)
        w = World(self, fg=6, emus=[7], builds=[7, 8], tests=[7, 8], cwd={"7": "/Users/u/work/Me", "8": "/Users/u/work/Me"})
        for kind in ("emulator", "build", "test"):                       # project share
            self.check(self.speak(w, kind)[1], f"share {kind}")
        w = World(self)
        w.write("history.log", f"{T0 - 100} emulator WAIT_COUNT 1 0 0 0 B 5\n")
        rc, lines = self.speak(w, "yield")
        self.assertEqual((rc, lines[0][:5]), (0, "YIELD"))
        self.check(lines, "yield")

    def test_ordered_waits_in_english(self):
        for kind, state in (("build", {"builds": [7, 8, 9]}), ("emulator", {"emus": [7, 8]}), ("test", {"fg": 6, "tests": [1, 2, 3, 4]})):
            with self.subTest(kind):
                w = World(self, **state)
                w.settings(preset="fifo", emulator=2, build=3)
                w.waiter(self, kind, "Other", T0 - 60)
                self.check(self.speak(w, kind)[1], f"count {kind}")
                w.state(clock=T0 + 1, **{"builds": [], "emus": [], "tests": []})
                self.check(self.speak(w, kind)[1], f"turn {kind}")
        w = World(self, fg=6, builds=[7, 8], cwd={"7": "/Users/u/work/Me", "8": "/Users/u/work/Me"})
        w.settings(preset="fifo", build=4)
        self.check(self.speak(w, "build")[1], "share ordered")
        self.assertEqual(w.results()[-1], "WAIT_PROJ")

    def test_waiting_ends_in_english(self):
        w = World(self, builds=[7, 8, 9])
        w.put("on_sleep", f'[ "$(cat "$F/clock")" -ge {T0 + 2400} ] && : > "$F/builds"; true')
        rc, lines = self.speak(w, "build", "--wait")
        self.assertEqual(rc, 0)
        self.check(lines, "long wait")
        self.assertTrue(any(line.startswith("LONG_WAIT") for line in lines))
        w = World(self, builds=[7, 8, 9])
        rc, lines = self.speak(w, "build", "--wait", WAIT_MAX="20")
        self.assertEqual((rc, lines[-1].split(" ", 1)[0]), (2, "GIVE_UP"))
        self.check(lines, "give up")

    def test_notes_are_english(self):
        for what, setup in (("broken settings", lambda w: w.write("settings.json", '{"version": 1, "emu')), ("range", lambda w: w.settings(emulator=9, preset="fifo")),
                            ("preset", lambda w: w.settings(preset="nope")), ("no ticket", lambda w: (w.settings(preset="fifo"), os.unlink(f"{w.d}/ticket.py")))):
            with self.subTest(what):
                w = World(self)
                setup(w)
                rc, lines = self.speak(w, "build")
                self.assertTrue(any(line.startswith("NOTE ") for line in lines), lines)
                self.check(lines, what)

    def test_gate_sh_says_in_english(self):
        w = World(self, builds=[7, 8, 9])
        w.put("on_sleep", f'[ "$(cat "$F/clock")" -ge {T0 + 100} ] && : > "$F/builds"; true')
        rc, lines = self.speak(w, "build", "450", script="gate.sh")
        self.assertEqual(rc, 1)
        self.check(lines, "got a slot")
        w = World(self, builds=[7, 8, 9])
        rc, lines = self.speak(w, "build", "60", script="gate.sh")
        self.assertEqual(rc, 0)
        self.check(lines, "gave up")
        for args in ((), ("nope", "30"), ("build", "x"), ("build", "30", "--dir"), ("build", "30", "--sim"), ("build", "30", "--keep", "x"), ("build", "30", "--bogus")):
            rc, lines = self.speak(World(self), *args, script="gate.sh")
            self.assertEqual(lines[0][:5], "NOTE ", args)
            self.check(lines, f"gate {args}")
        w = World(self)
        os.unlink(f"{w.d}/check.sh")
        self.check(self.speak(w, "build", "30", script="gate.sh")[1], "no tools")

    def test_quick_py_says_in_english(self):
        w = World(self)
        self.check(self.speak(w, "build", "--", "true", script="quick.py")[1], "normal line")
        self.check(self.speak(w, script="quick.py")[1], "usage")
        w = World(self, load="20", fg=9)
        w.settings(preset="fifo", quick=0)
        w.waiter(self, "build", "Other", T0 - 60)
        rc, lines = self.speak(w, "build", "--", "true", script="quick.py", QUICK_WAIT="1")
        self.check(lines, "queue")
        w = World(self, load="20", fg=9, mem=10)
        rc, lines = self.speak(w, "build", "--", "true", script="quick.py", QUICK_WAIT="1")
        self.check(lines, "quick wait")
        w = World(self, load="20", fg=9)
        rc, lines = self.speak(w, "build", "--", "true", script="quick.py")
        self.check(lines, "quick start")

    def test_autoscale_wait_report_usage_gate_in_english(self):
        w = Autoscale.world(self, "WAIT_COUNT")
        for args in (("--dry-run",), ()):
            p = subprocess.run([sys.executable, f"{w.d}/autoscale.py", *args], env={**os.environ, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f}, capture_output=True, text=True)
            self.check((p.stdout + p.stderr).splitlines(), f"autoscale {args}")
        for name in ("limits.env", "changes.log"):
            with open(f"{w.d}/{name}", encoding="utf-8") as f:
                self.check(f.read().splitlines(), name)
        w = Autoscale.world(self, "WAIT_LOAD", limits="MAX_EMU=2\nMAX_BUILD=3\n")
        w.settings()
        subprocess.run([sys.executable, f"{w.d}/autoscale.py"], env={**os.environ, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f}, capture_output=True, text=True)
        with open(f"{w.d}/limits.env", encoding="utf-8") as f:
            self.check(f.read().splitlines(), "limits.env with settings")
        w.settings(auto=False)
        p = subprocess.run([sys.executable, f"{w.d}/autoscale.py", "--dry-run"], env={**os.environ, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f}, capture_output=True, text=True)
        self.check(p.stdout.splitlines(), "auto off")
        w.write("history.log", f"{T0} build WAIT_COUNT 1 0 0 0 A 5\n{T0 + 60} build OK 1 0 0 0 A 5\n{T0 + 100} build WAIT_COUNT 1 0 0 0 B 6\n")
        p = subprocess.run([sys.executable, f"{w.d}/wait_report.py"], capture_output=True, text=True)
        self.check(p.stdout.splitlines(), "wait_report")
        for pct, kind in (("85", "worker"), ("95", "headless"), ("10", "worker")):
            p = subprocess.run([sys.executable, f"{SRC}/usage_gate.py", kind], env={**os.environ, "USAGE_PCT": pct}, capture_output=True, text=True)
            self.check(p.stdout.splitlines(), f"usage {pct}")


class IfDue(unittest.TestCase):
    """autoscale.py --if-due: check.sh calls it on a Mac without an hourly job."""

    def world(self, last, **settings):
        w = Autoscale.world(self, "WAIT_COUNT", clock=False)
        if last is not None:
            w.write(".autoscale-last", last)
        if settings:
            w.settings(**settings)
        return w

    def tune(self, w, wait=True):
        p = subprocess.Popen([sys.executable, f"{w.d}/autoscale.py", "--if-due", "5400"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                             env={**os.environ, "PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "F": w.f})
        return (p.communicate(timeout=60), p.returncode) if wait else p

    def read(self, w, name):
        with open(f"{w.d}/{name}") as f:
            return f.read()

    def emu(self, w):
        return re.findall(r"^MAX_EMU=(\d+)", self.read(w, "limits.env"), re.M)

    def test_after_91_minutes(self):
        w = self.world(str(int(time.time()) - 91 * 60))
        (out, err), rc = self.tune(w)
        self.assertEqual((rc, err, self.emu(w)), (0, "", ["3"]), out)
        self.assertLess(abs(int(self.read(w, ".autoscale-last")) - time.time()), 30)

    def test_no_usable_record_only_writes_the_time(self):
        for last in (None, "", "abc", "12.5", str(int(time.time()) + 10_000)):
            with self.subTest(last):
                w = self.world(last)
                (out, err), rc = self.tune(w)
                self.assertEqual((rc, out, err, self.emu(w)), (1, "", "", ["2"]))
                self.assertLess(abs(int(self.read(w, ".autoscale-last")) - time.time()), 30)

    def test_5399_and_5400_seconds(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        for age, ran in ((5399, False), (5400, True)):
            with self.subTest(age):
                with open(f"{d}/last", "w") as f:
                    f.write(str(T0 - age))
                with mock.patch.object(autoscale, "LAST", f"{d}/last"), mock.patch.object(autoscale, "LOCK", f"{d}/lock"), \
                        mock.patch.object(autoscale, "main", return_value=0) as main, mock.patch.object(autoscale.time, "time", return_value=T0):
                    autoscale.if_due(5400)
                self.assertEqual(main.called, ran)

    def test_five_at_once_change_once(self):
        w = self.world(str(int(time.time()) - 6000))
        ps = [self.tune(w, wait=False) for _ in range(5)]
        done = [(p.communicate(timeout=60), p.returncode) for p in ps]
        self.assertEqual((sorted(rc for _, rc in done), [err for (_, err), _ in done]), ([0, 1, 1, 1, 1], [""] * 5))
        self.assertEqual((self.emu(w), len(self.read(w, "changes.log").splitlines())), (["3"], 1))

    def test_somebody_else_holds_the_lock(self):
        last = str(int(time.time()) - 6000)
        w = self.world(last)
        f = open(f"{w.d}/.autoscale.lock", "a")
        self.addCleanup(f.close)
        fcntl.flock(f, fcntl.LOCK_EX)
        self.assertEqual((self.tune(w)[1], self.emu(w), self.read(w, ".autoscale-last")), (1, ["2"], last))

    def test_broken_history_lines_are_skipped(self):
        w = self.world(str(int(time.time()) - 6000))
        with open(f"{w.d}/history.log", "a") as f:
            f.write("garbage a b c d e f g h\n123 build OK x y z w - 1\n\n")
        (out, err), rc = self.tune(w)
        self.assertEqual((rc, err, self.emu(w)), (0, "", ["3"]), out)

    def test_auto_off(self):
        w = self.world(str(int(time.time()) - 6000), auto=False, emulator=2)
        self.assertEqual(self.tune(w)[1], 1)
        self.assertEqual(self.emu(w), ["2"])


class CheckCallsAutoscale(unittest.TestCase):
    # records the arguments received and whether file 9 (the lock) is open
    STUB = ('# --if-due\n'
            'import os, sys, time\n'
            'try: os.fstat(9); nine = "open"\n'
            'except OSError: nine = "closed"\n'
            'open(os.environ["F"] + "/tuned", "a").write(" ".join(sys.argv[1:]) + " " + nine + "\\n")\n'
            'time.sleep(float(os.environ.get("TUNE_SECONDS", 0)))\n'
            'print("noise"); print("noise", file=sys.stderr)\n')

    def world(self, **state):
        w = World(self, **state)
        w.write("autoscale.py", self.STUB)
        return w

    def tuned(self, w, expect=True):
        path = f"{w.f}/tuned"
        wait_for(lambda: os.path.exists(path) and os.path.getsize(path), 10 if expect else 0.7)
        if not os.path.exists(path):
            return []
        with open(path) as f:
            return f.read().splitlines()

    def test_after_every_verdict(self):
        full = {"builds": [7, 8, 9]}
        for name, state, args, env, rc in (("OK", {}, ["build"], {}, 0), ("WAIT", full, ["build"], {}, 1),
                                           ("obtained after waiting", full, ["build", "--wait"], {}, 0), ("GIVE_UP", full, ["build", "--wait"], {"WAIT_MAX": "20"}, 2),
                                           ("HOLD", {}, ["worker"], {"USAGE_PCT": "95"}, 3), ("HOLD while waiting", {}, ["worker", "--wait"], {"USAGE_PCT": "95"}, 3)):
            with self.subTest(name):
                w = self.world(**state)
                w.settings(preset="fifo")
                if name == "obtained after waiting":
                    w.put("on_sleep", ': > "$F/builds"')
                code, out, err = w.run(*args, **env)
                self.assertEqual((code, "noise" in out + err), (rc, False), out + err)
                self.assertEqual(self.tuned(w), ["--if-due 5400 closed"])

    def test_not_for_yield_or_bad_use(self):
        for args in (["yield"], ["nope"]):
            w = self.world()
            w.run(*args)
            self.assertEqual(self.tuned(w, expect=False), [], args)

    def test_old_autoscale_is_not_called(self):
        w = self.world()
        w.write("autoscale.py", self.STUB.replace("--if-due", "") + "# 옛 판\n")
        self.assertEqual(w.run("build")[0], 0)
        self.assertEqual(self.tuned(w, expect=False), [])

    def test_does_not_wait_for_it(self):
        w = self.world()
        w.settings(preset="fifo")
        t = time.time()
        self.assertEqual(w.run("build", TUNE_SECONDS="8")[0], 0)  # run waits until the output is closed
        self.assertLess(time.time() - t, 6)

    def test_missing_or_broken_autoscale(self):
        want = None
        for breakage in ("present", "none", "broken"):
            w = self.world()
            if breakage == "none":
                os.unlink(f"{w.d}/autoscale.py")
            elif breakage == "broken":
                w.write("autoscale.py", "def (:\n")
            for args in (["build"], ["build", "--wait"]):
                got = w.run(*args)
                want = want or got
                self.assertEqual(got, want, (breakage, args))
        self.assertEqual((want[0], want[2]), (0, ""))


class Tools(unittest.TestCase):
    def test_quick_goes_around_the_line(self):
        """With someone ahead, quick.py goes to the quick lane."""
        w = World(self)
        w.settings(preset="fifo")
        w.waiter(self, "build", "Other", T0 - 60)
        rc, out, err = w.run("build", "--", "echo", "hi", script="quick.py", LC_ALL="en_US.UTF-8")
        self.assertEqual((rc, out, w.results()), (0, "hi\n", ["OK_QUICK", "DONE"]), err)

    def test_quick_releases_its_seat_when_done(self):
        w = World(self)
        w.settings(preset="fifo", build=2)
        for _ in range(3):
            self.assertEqual(w.run("build", "--", "true", script="quick.py")[0], 0)
        self.assertEqual((w.results(), w.run("build")[0]), (["OK_NORMAL"] * 3, 0))

    def test_quick_lane_build_does_not_free_a_seat(self):
        """With a normal-queue reservation, a build the same project started in the quick lane shows up and the reservation stays."""
        w = World(self, builds=[7], load="20", fg=1)
        w.settings(preset="fifo", build=3)
        self.assertEqual(w.run("build")[0], 0)
        w.state(fg=9)
        p = w.popen("build", "--", "/bin/bash", "-c", '/bin/sleep 8 & echo > "$F/run/$!"; echo "$PWD" > /dev/null; echo "$ME" > "$F/cwd/$!"; echo up; wait', script="quick.py", ME=f"{w.dir}/work/Me")
        self.assertEqual(p.stdout.readline(), "up\n")
        w.state(fg=1)
        rc, out, _ = w.run("build", cwd="/Users/u/work/B")
        p.terminate(); p.communicate()
        self.assertEqual(rc, 1, out)
        self.assertIn("3 build slots in use", out)

    def test_grab_at_the_same_moment(self):
        """Starting together, looking at each other is not counted as running work: exactly as many as there are free lanes get one."""
        w = World(self, clock=False)
        code = ("import sys,os,time;sys.path.insert(0,sys.argv[1]);import quick;quick.LOCK=sys.argv[1]+'/q'\n"
                "for i in range(60):\n t=float(sys.argv[2])+i*0.03\n time.sleep(max(0,t-time.time()))\n g=quick.grab(2);print(int(bool(g)));time.sleep(max(0,t+0.02-time.time()))\n g and g.close()")
        begin = str(time.time() + 1)
        ps = [subprocess.Popen([sys.executable, "-c", code, w.d, begin], stdout=subprocess.PIPE, text=True) for _ in range(2)]
        rounds = list(zip(*(p.communicate()[0].split() for p in ps)))
        self.assertGreaterEqual(rounds.count(("1", "1")), 58)  # allow for a run where a busy Mac shifted the timing

    def test_quick_zero_waits_in_normal_line(self):
        """With 0 quick lanes it queues exactly like check.sh --wait, and the note about unwritable settings shows."""
        w = World(self, builds=[7, 8, 9])
        w.settings(quick=0)
        w.put("on_sleep", f'[ "$(cat "$F/clock")" -ge {T0 + 100} ] && : > "$F/builds"; true')
        rc, out, err = w.run("build", "--", "echo", "hi", script="quick.py")
        self.assertEqual((rc, out, [(int(r[0]) - T0, r[1], r[2]) for r in w.history()]), (0, "hi\n", [(0, "build", "WAIT_COUNT"), (300, "build", "OK")]), err)
        w.settings(preset="nope")
        self.assertIn("NOTE", w.run("build", "--", "true", script="quick.py")[2])

    def test_without_ticket_py(self):
        w = World(self)
        os.unlink(f"{w.d}/ticket.py")
        w.settings(preset="fifo", quick=0)
        rc, out, err = w.run("build", "--", "echo", "hi", script="quick.py")
        self.assertEqual((rc, out, w.results()), (0, "hi\n", ["OK_NORMAL"]), err)
        w.write("limits.env", "MAX_EMU=2\nMAX_BUILD=3\n")
        self.assertEqual(w.run(script="autoscale.py")[0], 1)
        self.assertIn("NOTE", w.run("--dry-run", script="autoscale.py")[2])

    def test_quick_logs_whole_project_name(self):
        for preset in ("current", "fifo"):
            w = World(self)
            w.settings(preset=preset)
            w.run("build", "--", "true", script="quick.py", cwd="/Users/u/work/Acme(Two) Co(2)")
            self.assertEqual([r[7] for r in w.history()], ["Acme(Two)_Co(2)"])

    def test_selftests_and_versions(self):
        for n in ("quick.py", "autoscale.py", "usage_gate.py", "wait_report.py"):
            self.assertIn("selftest OK", subprocess.run([sys.executable, f"{SRC}/{n}", "--selftest"], capture_output=True, text=True).stdout, n)
        for n in ("check.sh", "quick.py", "autoscale.py", "ticket.py"):
            with open(f"{SRC}/{n}", encoding="utf-8") as f:
                self.assertIn("\n# settings-version: 1\n", f.read(), n)


class SimctlTimeout(unittest.TestCase):
    """simctl can hang (an Xcode update makes `xcrun simctl` wait for an admin password for ever). ticket.py runs it with a
    10 second limit, kills the whole process tree on a timeout, counts the simulators as 0, writes one line to gate.log and
    check.sh adds SIM=? to its output. The real xcrun is never started: every test puts a fake xcrun first on PATH.

    Test list (written before the code):
      hang       a fake simctl that sleeps for ever and starts children (one of them leaves the process group): check.sh returns
                 within 12 seconds, prints SIM=?, counts 0 simulators, leaves no fake process, writes one gate.log line
      normal     a working fake simctl: the same count as before, no SIM field, nothing in gate.log
      bad input  non-zero exit, garbage, invalid UTF-8, a line without a UDID, endless output: counted as 0, no crash, no SIM=?
      boundary   9 seconds succeeds, 11 seconds times out (the real 10 second limit)
      lock       a hung simctl does not hold the shared lock: a second check passes at once while the first one waits; two hung
                 checks at the same time both finish within the limit and the lock is free afterwards
      gate.sh    --sim with a hung simctl does not hang and does not stop the command
      signal     the helper killed with SIGTERM takes the fake process tree down with it
      setting    MAC_LOAD_SIMCTL_TIMEOUT only lowers the limit (1 to 10), any other value means 10
      log        capped at 256KB, one line per minute, an unwritable gate.log is ignored
      no helper  no ticket.py (or an old one without the command): counted as 0 with SIM=?"""

    FAKE = """#!/bin/bash
echo $$ >> "$F/fake_pids"
if [ -f "$F/hang" ]; then
  /bin/sleep 600 &
  echo $! >> "$F/fake_pids"
  /usr/bin/python3 -c "import os,time;os.setsid();time.sleep(600)" &
  echo $! >> "$F/fake_pids"
  exec /bin/sleep 600
fi
if [ -f "$F/stray" ]; then   # simctl ends but a child it started keeps the output pipe open
  /bin/sleep 600 &
  echo $! >> "$F/fake_pids"
fi
[ -f "$F/delay" ] && /bin/sleep "$(cat "$F/delay")"
if [ -f "$F/raw" ]; then cat "$F/raw"; else cat "$F/sims"; fi
exit "$(cat "$F/rc" 2>/dev/null || echo 0)"
"""
    U1, U2 = "AAAAAAAA-1111-2222-3333-444444444444", "BBBBBBBB-1111-2222-3333-444444444444"

    def world(self, **state):
        w = World(self, clock=False, **state)
        w.put("bin/xcrun", self.FAKE)
        os.chmod(f"{w.f}/bin/xcrun", 0o755)
        self.addCleanup(self.reap, w)
        return w

    def pids(self, w):
        try:
            with open(f"{w.f}/fake_pids") as f:
                return [int(x) for x in f.read().split()]
        except OSError:
            return []

    def alive(self, w):
        out = []
        for p in self.pids(w):
            try:
                os.kill(p, 0)
                out.append(p)
            except OSError:
                pass
        return out

    def gone(self, w, seconds=3):
        """True when no fake process is left (a killed process may need a moment to be reaped)"""
        return wait_for(lambda: not self.alive(w), seconds)

    def reap(self, w):
        for p in self.alive(w):
            cmd = subprocess.run(["/bin/ps", "-p", str(p), "-o", "command="], capture_output=True, text=True).stdout
            if "sleep" in cmd or "xcrun" in cmd:   # only what the fake started (a pid may have been reused)
                try:
                    os.kill(p, signal.SIGKILL)
                except OSError:
                    pass

    def timed(self, w, *args, **kw):
        t = time.time()
        rc, out, err = w.run(*args, **kw)
        return rc, out, err, time.time() - t

    def gate_log(self, w):
        try:
            with open(f"{w.d}/gate.log") as f:
                return f.read().splitlines()
        except OSError:
            return []

    def helper(self, w, **env):
        e = {"PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": w.dir, "F": w.f, **env}
        return subprocess.Popen([sys.executable, f"{w.d}/ticket.py", "simctl-booted"], env=e, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def test_hang_returns_in_time_and_leaves_nothing(self):
        for kind in ("worker", "build", "emulator"):
            with self.subTest(kind):
                w = self.world()
                w.put("hang", "")
                rc, out, err, took = self.timed(w, kind)
                self.assertEqual(rc, 0, out + err)
                self.assertLessEqual(took, 12, out)
                self.assertGreaterEqual(took, 9, "the limit is 10 seconds")
                self.assertIn(" SIM=?", out)
                self.assertIn("emulators=0/", out)
                self.assertTrue(self.pids(w), "the fake simctl never ran")
                self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")
                log = self.gate_log(w)
                self.assertEqual(len(log), 1, log)
                self.assertRegex(log[0], r"^\d+ SIMCTL_TIMEOUT simctl timed out after 10s, simulators counted as 0$")

    def test_normal_count_is_unchanged(self):
        w = self.world(sims=[self.U1, self.U2])
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual(rc, 0, err)
        self.assertIn("emulators=2/", out)
        self.assertNotIn("SIM=", out)
        self.assertEqual(self.gate_log(w), [])
        self.assertLess(took, 5)
        w = self.world(sims=[self.U1, self.U2])
        w.state(emus=[])
        w.write("limits.env", "MAX_EMU=2\nMAX_BUILD=3\n")
        rc, out, _ = w.run("emulator")
        self.assertEqual(rc, 1, out)  # two simulators fill the two emulator slots
        self.assertIn("WAIT 2 emulators/simulators already running", out)

    def test_bad_simctl_output_counts_zero(self):
        cases = {
            "non-zero exit": dict(rc="1", raw=f"    iPhone ({self.U1}) (Booted) \n"),
            "garbage": dict(raw="%%%\n\x00\x01 not a list\n(Booted)\n"),
            "invalid utf-8": dict(raw="\xff\xfe\xc3\x28 (Booted)\n"),
            "no udid": dict(raw="    iPhone 17 (Booted) \n"),
            "endless output": dict(raw="x" * (3 * 1024 * 1024)),
            "empty": dict(raw=""),
        }
        for name, c in cases.items():
            with self.subTest(name):
                w = self.world()
                for k, v in c.items():
                    with open(f"{w.f}/{k}", "wb") as f:
                        f.write(v.encode("latin-1"))
                rc, out, err, took = self.timed(w, "build")
                self.assertEqual(rc, 0, err)
                self.assertIn("emulators=0/", out)
                self.assertNotIn("SIM=", out)
                self.assertNotIn("Traceback", err)
                self.assertLess(took, 8)
                self.assertEqual(self.gate_log(w), [])
        w = self.world()
        with open(f"{w.f}/raw", "wb") as f:   # a good line among bad ones is still counted
            f.write(f"\xff\xfe junk\n    iPhone ({self.U1}) (Booted) \n    iPhone 17 (Booted) \n".encode("latin-1"))
        self.assertIn("emulators=1/", w.run("build")[1])

    def test_boundary_nine_seconds_succeeds_eleven_times_out(self):
        w = self.world(sims=[self.U1])
        w.put("delay", "9")
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual(rc, 0, err)
        self.assertIn("emulators=1/", out)
        self.assertNotIn("SIM=", out)
        self.assertGreaterEqual(took, 9)
        w = self.world(sims=[self.U1])
        w.put("delay", "11")
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual(rc, 0, err)
        self.assertIn("emulators=0/", out)
        self.assertIn(" SIM=?", out)
        self.assertLessEqual(took, 12)
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")

    def test_hung_simctl_does_not_hold_the_lock(self):
        w = self.world()
        w.settings(preset="fifo")          # the ordered presets take the shared lock
        w.put("hang", "")
        first = w.popen("build")
        self.addCleanup(first.kill)
        self.assertTrue(wait_for(lambda: len(self.pids(w)) >= 3), "the fake simctl did not start")
        os.remove(f"{w.f}/hang")            # later simctl calls work
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual((rc, took < 4), (0, True), f"the second check waited {took:.1f}s: {out}{err}")
        self.assertNotIn("SIM=", out)
        self.assertIsNone(first.poll(), "the first check should still be waiting for simctl")
        out1, err1 = first.communicate(timeout=20)
        self.assertEqual(first.returncode, 0, err1)
        self.assertIn(" SIM=?", out1)

    def test_two_hung_checks_at_once_neither_blocks_the_other(self):
        w = self.world()
        w.settings(preset="fifo")
        w.put("hang", "")
        t = time.time()
        ps = [w.popen("build"), w.popen("build")]
        self.addCleanup(lambda: [p.kill() for p in ps])
        res = []
        for p in ps:
            out, err = p.communicate(timeout=30)
            res.append((p.returncode, out, time.time() - t))
        for rc, out, took in res:
            self.assertEqual(rc, 0, out)
            self.assertIn(" SIM=?", out)
            self.assertLessEqual(took, 13, "one check waited for the other")
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")
        import fcntl
        os.makedirs(f"{w.d}/queue", exist_ok=True)
        with open(f"{w.d}/queue/.lock", "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)   # raises if somebody still holds it
        w.state(sims=[self.U1])
        os.remove(f"{w.f}/hang")
        os.remove(f"{w.d}/queue/.simctl-timeout")   # (a minute later simctl is asked again)
        self.assertIn("emulators=1/", w.run("build")[1])
        self.assertEqual(w.queue(), [])

    def test_gate_with_sim_does_not_hang(self):
        w = self.world()
        w.put("hang", "")
        t = time.time()
        rc, out, err = w.run("build", "30", "--sim", "iPhone 17", script="gate.sh", MAC_LOAD_SIMCTL_TIMEOUT="2")
        self.assertNotEqual(rc, 0, "exit 0 would stop the command")
        self.assertLess(time.time() - t, 20)
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")
        self.assertIn("SIMCTL_TIMEOUT", "".join(self.gate_log(w)))
        w = self.world()
        w.put("sims", f"== Devices ==\n-- iOS 26.5 --\n    iPhone 17 ({self.U1}) (Booted) \n")
        w.write("limits.env", "MAX_EMU=1\nMAX_BUILD=3\n")
        for sim in ("iphone 17", self.U1.lower()):   # already booted (by name or UDID): no new slot, so it is not asked to wait
            t = time.time()
            self.assertEqual(w.run("emulator", "30", "--sim", sim, script="gate.sh")[0], 1)
            self.assertLess(time.time() - t, 8)
        t = time.time()   # another simulator: the one slot is full, so it waits for 3 seconds and then says "do not start" (exit 0)
        self.assertEqual(w.run("emulator", "3", "--sim", "iPhone 99", script="gate.sh", WAIT_MAX="3")[0], 0)

    def test_signal_takes_the_process_tree_down(self):
        w = self.world()
        w.put("hang", "")
        p = self.helper(w)
        self.addCleanup(p.kill)
        self.assertTrue(wait_for(lambda: len(self.pids(w)) >= 3), "the fake simctl did not start")
        p.send_signal(signal.SIGTERM)
        end = time.time() + 0.4
        while time.time() < end and p.poll() is None:   # more signals while it cleans up must not stop the cleanup
            try:
                p.send_signal(signal.SIGINT if int(time.time() * 1000) % 2 else signal.SIGHUP)
            except OSError:
                break
            time.sleep(0.001)
        p.communicate(timeout=10)
        self.assertNotEqual(p.returncode, 0)
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")

    def test_a_signal_the_caller_ignores_stays_ignored(self):
        w = self.world()
        w.put("hang", "")
        e = {"PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": w.dir, "F": w.f, "MAC_LOAD_SIMCTL_TIMEOUT": "2"}
        p = subprocess.Popen([sys.executable, f"{w.d}/ticket.py", "simctl-booted"], env=e, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN))   # like nohup
        self.addCleanup(p.kill)
        self.assertTrue(wait_for(lambda: len(self.pids(w)) >= 3), "the fake simctl did not start")
        p.send_signal(signal.SIGHUP)
        p.communicate(timeout=10)
        self.assertEqual(p.returncode, 4, "SIGHUP was ignored by the caller, so it must go on until the timeout")
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")

    def test_a_wrong_lock_wait_setting_does_not_stop_simctl_counting(self):
        w = self.world(sims=[self.U1])
        for v, want in (("abc", 60.0), ("", 60.0), ("1e", 60.0), ("nan", 60.0), ("inf", 60.0), ("-1", 60.0), ("5", 5.0), ("0", 0.0)):
            with self.subTest(v):
                e = {"PATH": "/usr/bin:/bin", "TICKET_LOCK_WAIT": v}
                got = subprocess.run([sys.executable, "-c", f"import sys; sys.path.insert(0, {w.d!r}); import ticket; print(ticket.LOCK_WAIT)"], env=e, capture_output=True, text=True)
                self.assertEqual((got.returncode, got.stdout.strip()), (0, str(want)), got.stderr)
        p = self.helper(w, TICKET_LOCK_WAIT="abc")
        out, err = p.communicate(timeout=10)
        self.assertEqual((p.returncode, self.U1.encode() in out), (0, True), err)

    def test_limit_setting_only_lowers(self):
        for raw, want in ((None, 10), ("", 10), ("3", 3), ("10", 10), ("1", 1), ("11", 10), ("0", 10), ("99", 10), ("-1", 10), ("abc", 10), ("2.5", 10), ("03", 10), (" 4", 10)):
            with self.subTest(raw):
                env = {} if raw is None else {"MAC_LOAD_SIMCTL_TIMEOUT": raw}
                with mock.patch.dict(os.environ, env, clear=True):
                    self.assertEqual(ticket.sim_limit(), want)
        w = self.world()
        w.put("hang", "")
        t = time.time()
        p = self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="2")
        out, err = p.communicate(timeout=20)
        self.assertEqual((p.returncode, out), (4, b""), err)
        self.assertLess(time.time() - t, 6)
        self.assertTrue(self.gone(w))

    def test_log_is_capped_deduplicated_and_never_breaks(self):
        w = self.world()
        w.put("hang", "")
        down = f"{w.d}/queue/.simctl-timeout"
        for _ in range(2):
            self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)
        self.assertEqual(len(self.gate_log(w)), 1, "a second call within a minute adds no line")
        self.assertEqual(len(set(self.pids(w))), len(self.pids(w)))
        n = len(self.pids(w))
        self.assertEqual(n, 3, "the second call must not start simctl again")
        w.write("queue/.simctl-timeout", f"{int(time.time()) - 120}\n")
        self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)
        self.assertEqual(len(self.gate_log(w)), 2)
        # the memory does not live in gate.log: a full gate.log, or other lines after ours, change nothing
        w.write("gate.log", "x" * (256 * 1024 + 1))
        self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)   # (remembered: not started)
        w.write("queue/.simctl-timeout", f"{int(time.time()) - 120}\n")
        self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)
        self.assertEqual(os.path.getsize(f"{w.d}/gate.log"), 256 * 1024 + 1)   # stops writing once too large
        w.write("gate.log", f"{int(time.time())} SIMCTL_TIMEOUT x\n{int(time.time())} GIVE_UP build 5\n")
        n = len(self.pids(w))
        self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)
        self.assertEqual(len(self.pids(w)), n, "lines after ours in gate.log must not end the pause")
        os.unlink(f"{w.d}/gate.log")
        os.mkdir(f"{w.d}/gate.log")           # gate.log cannot be written: quiet, same exit code
        os.remove(down)
        self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)
        os.remove(down)
        os.mkdir(down)                        # the memory file cannot be written or read either (a folder is in its place): still quiet
        self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)
        self.assertEqual([n for n in os.listdir(f"{w.d}/queue") if n.startswith(".simctl-timeout.")], [], "no half-written file is left behind")
        self.assertTrue(self.gone(w))

    def test_child_holding_the_pipe_after_simctl_ended(self):
        w = self.world(sims=[self.U1])
        w.put("stray", "")
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual(rc, 0, err)
        self.assertIn("emulators=1/", out)
        self.assertNotIn("SIM=", out)
        self.assertLess(took, 6, "it must not wait for the child that holds the pipe")
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")

    def test_after_a_timeout_simctl_is_not_started_again_for_a_minute(self):
        w = self.world()
        w.put("hang", "")
        self.assertEqual(self.helper(w, MAC_LOAD_SIMCTL_TIMEOUT="1").wait(timeout=20), 4)
        n = len(self.pids(w))
        os.remove(f"{w.f}/hang")
        w.state(sims=[self.U1])
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual((rc, took < 3), (0, True), err)
        self.assertIn(" SIM=?", out)
        self.assertEqual(len(self.pids(w)), n, "simctl was started again")
        self.assertEqual(len(self.gate_log(w)), 1)
        w.write("queue/.simctl-timeout", f"{int(time.time()) - 61}\n")   # a minute later it asks again, and now it answers
        out = w.run("build")[1]
        self.assertIn("emulators=1/", out)
        self.assertNotIn("SIM=", out)

    def test_without_the_helper_counts_zero_and_says_so(self):
        for body in (None, "import sys\nsys.exit(2)\n"):
            with self.subTest(body):
                w = self.world(sims=[self.U1])
                if body is None:
                    os.unlink(f"{w.d}/ticket.py")
                else:
                    w.write("ticket.py", body)
                rc, out, err, took = self.timed(w, "build")
                self.assertEqual(rc, 0, err)
                self.assertIn("emulators=0/", out)
                self.assertIn(" SIM=?", out)
                self.assertEqual(self.pids(w), [], "the fake simctl must not run without the limit")


class LeftoverFirstLaunch(unittest.TestCase):
    """When the simctl limit fires (or simctl ends), a stuck `xcodebuild -runFirstLaunch` that simctl started must go too, also one
    that left the process group and one whose parent is already gone (PPID 1: what was seen after the Xcode update 27.3).
    The real xcrun and xcodebuild are never started: fakes, and the "stuck xcodebuild" is a perl that has the argv of one.

    Test list (written before the code):
      alive child, own session, simctl hangs     gone after the timeout (the walk through the children)
      simctl ends first, child left in its own session (PPID 1)    gone, the simulator count is still right
      simctl hangs, the child's parent is already gone (PPID 1), own session    gone after the timeout
      simctl fails (exit 1) and leaves one       gone
      not touched: an xcodebuild -runFirstLaunch of this user that started before simctl, an xcodebuild with other arguments"""

    FAKE = """#!/bin/bash
echo $$ >> "$F/fake_pids"
# a fake `xcodebuild -runFirstLaunch` in its own session; the subshell ends at once, so its parent is launchd (PPID 1)
stuck() {
  ( /usr/bin/perl -e 'use POSIX qw(setsid); setsid(); exec { "/usr/bin/perl" } $ARGV[0], "-e", "sleep 600", "--", "-runFirstLaunch"' "$F/bin/xcodebuild" </dev/null >/dev/null 2>&1 &
    echo $! >> "$F/fake_pids"; p=$!
    for i in $(seq 40); do /bin/ps -p $p -o command= | grep -q 'xcodebuild -e sleep' && break; /bin/sleep 0.05; done )
}
# the same, but it stays a child of this script (not in its own session)
alive_child() {
  ( exec -a "$F/bin/xcodebuild" /usr/bin/perl -e 'sleep 600' -- -runFirstLaunch ) </dev/null >/dev/null 2>&1 &
  echo $! >> "$F/fake_pids"; p=$!
  for i in $(seq 40); do /bin/ps -p $p -o command= | grep -q 'xcodebuild -e sleep' && break; /bin/sleep 0.05; done
}
case "$MODE" in
  alive_hang) alive_child; exec /bin/sleep 600 ;;
  ends_first) stuck; cat "$F/sims"; exit 0 ;;
  orphan_hang) stuck; exec /bin/sleep 600 ;;
  fails) stuck; exit 1 ;;
esac
"""
    world = SimctlTimeout.world
    pids, alive, gone, reap, timed, gate_log = (SimctlTimeout.pids, SimctlTimeout.alive, SimctlTimeout.gone, SimctlTimeout.reap,
                                                SimctlTimeout.timed, SimctlTimeout.gate_log)
    U1 = SimctlTimeout.U1

    def scene(self, mode, **state):
        w = self.world(**state)
        w.put("real_ps", "")   # the process list of the sweep is the real one: the fake processes below are real
        w.put("bin/xcrun", f'#!/bin/bash\nMODE={mode}\n' + self.FAKE.split("\n", 1)[1])
        os.chmod(f"{w.f}/bin/xcrun", 0o755)
        return w

    def run_check(self, w, **env):
        return self.timed(w, "build", MAC_LOAD_SIMCTL_TIMEOUT="2", **env)

    def test_alive_child_of_a_hanging_simctl_goes_with_it(self):
        w = self.scene("alive_hang")
        rc, out, err, took = self.run_check(w)
        self.assertEqual(rc, 0, err)
        self.assertIn(" SIM=?", out)
        self.assertGreaterEqual(len(self.pids(w)), 2, "the fake child never started")
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")

    def test_child_left_behind_when_simctl_ends_first(self):
        w = self.scene("ends_first", sims=[self.U1])
        rc, out, err, took = self.run_check(w)
        self.assertEqual(rc, 0, err)
        self.assertIn("emulators=1/", out)
        self.assertNotIn("SIM=", out)
        self.assertGreaterEqual(len(self.pids(w)), 2, "the fake child never started")
        self.assertTrue(self.gone(w), f"left over (PPID 1 after simctl ended): {self.alive(w)}")

    def test_child_whose_parent_is_already_gone_when_simctl_hangs(self):
        w = self.scene("orphan_hang")
        rc, out, err, took = self.run_check(w)
        self.assertEqual(rc, 0, err)
        self.assertIn(" SIM=?", out)
        self.assertGreaterEqual(len(self.pids(w)), 2, "the fake child never started")
        self.assertTrue(self.gone(w), f"left over (PPID 1 before the timeout): {self.alive(w)}")

    def test_child_left_behind_when_simctl_fails(self):
        w = self.scene("fails")
        rc, out, err, took = self.run_check(w)
        self.assertEqual(rc, 0, err)
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")

    def test_what_started_before_simctl_or_has_other_arguments_is_not_touched(self):
        w = self.scene("orphan_hang")
        mine = []
        for args in ("-runFirstLaunch", "-list"):   # this user's own earlier runFirstLaunch, and a different xcodebuild call
            p = subprocess.Popen(["/bin/bash", "-c", f'exec -a "$F/bin/xcodebuild" /usr/bin/perl -e "sleep 600" -- {args}'],
                                 env={"F": w.f, "PATH": "/usr/bin:/bin"}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.addCleanup(p.wait)
            self.addCleanup(p.kill)   # (cleanups run last to first: kill, then wait)
            mine.append(p)
        time.sleep(3.2)   # they are older than the simctl call by more than the one or two seconds of slack
        rc, out, err, took = self.run_check(w)
        self.assertEqual(rc, 0, err)
        self.assertEqual([p.poll() for p in mine], [None, None], "a process that was not started by simctl was killed")
        stuck = [p for p in self.pids(w) if p not in [q.pid for q in mine]]
        self.assertTrue(stuck)
        self.assertTrue(wait_for(lambda: not [p for p in self.alive(w) if p not in [q.pid for q in mine]], 3))


class FirstLaunchGate(unittest.TestCase):
    """Until `xcodebuild -checkFirstLaunchStatus` says 0, simctl is not started at all (every call of it starts another stuck
    `xcodebuild -runFirstLaunch`): simulators count as 0, check.sh adds `SIM=? SIM_WHY=...`, gate.log gets a line and one alert is posted.
    The real xcodebuild, xcrun and orca are never started: fakes first on PATH (xcode_rc and orca_rc files set their exit codes).

    Test list (written before the code):
      done (0)             simctl is asked as before, no SIM field, no gate.log line, no alert state, only -checkFirstLaunchStatus was run
      not done (69)        simctl never started, 0 simulators, SIM=? SIM_WHY=xcode_first_launch_not_done, one gate.log line, exit codes of the helper
                           (5), the same through gate.sh --sim
      cache                kept for 60 s (59 s kept, 60 s asked again), a future time, garbage, an empty file and a missing file are asked again
      alert                one post per episode however many calls (also 8 at once); text has the mention and the command; goes away when the status is 0
                           and then a new episode posts again; a failed post is tried again after 300 s, not on every call; no alert.json / a broken
                           one posts nothing and breaks nothing; a broken state file does not break anything
      hangs                a status check that never ends is cut at 10 s, killed, simctl not started, SIM_WHY=xcode_status_unknown, no alert, cached (20 s)
      other codes          an exit code that is not 0 or 69 (64 usage, 1 xcode-select): exit 6, SIM_WHY=xcode_status_unknown, no alert, the code in gate.log
      leaves a child       a status check that leaves a stuck runFirstLaunch behind: gone
      cannot start         no xcodebuild at all: simctl is asked as before
      slow Slack           the caller never waits for the post
      no queue folder      (cannot be written): the marker and the exit code still work"""

    world, pids, alive, gone, reap, timed, gate_log, helper = (SimctlTimeout.world, SimctlTimeout.pids, SimctlTimeout.alive, SimctlTimeout.gone,
                                                                SimctlTimeout.reap, SimctlTimeout.timed, SimctlTimeout.gate_log, SimctlTimeout.helper)
    FAKE, U1, U2 = SimctlTimeout.FAKE, SimctlTimeout.U1, SimctlTimeout.U2
    CONF = {"place": "slack:TEST:CHAN", "mention": "<@UTEST>"}

    def lines(self, w, name):
        try:
            with open(f"{w.f}/{name}") as f:
                return f.read().splitlines()
        except OSError:
            return []

    def alerting(self, w, **state):
        w.write("alert.json", self.CONF)
        w.state(**state)
        return w

    def forget(self, w):
        """a minute later: the status is asked again"""
        try:
            os.unlink(f"{w.d}/queue/.xcode-status")
        except OSError:
            pass

    def call(self, w):
        p = self.helper(w)
        out, err = p.communicate(timeout=30)
        return p.returncode, out, err

    def posts(self, w, n=1, wait=10):
        """True once the fake orca has been called n times (the post is made by a detached process)"""
        return wait_for(lambda: len(self.lines(w, "orca_calls")) >= n, wait)

    def quiet(self, w):
        time.sleep(1.0)   # a second post would have come by now

    def state(self, w, kind="xcode"):
        try:
            with open(f"{w.d}/queue/.alert-{kind}") as f:
                return f.read().split()
        except OSError:
            return None

    def test_done_asks_simctl_as_before(self):
        w = self.world(sims=[self.U1, self.U2])
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual(rc, 0, err)
        self.assertIn("emulators=2/", out)
        self.assertNotIn("SIM", out)
        self.assertEqual(self.lines(w, "xcodebuild_calls"), ["-checkFirstLaunchStatus"])
        self.assertEqual(self.gate_log(w), [])
        self.assertEqual([n for n in os.listdir(f"{w.d}/queue") if n.startswith(".alert")], [])
        self.assertEqual(self.lines(w, "orca_calls"), [])

    def test_not_done_does_not_start_simctl(self):
        for kind in ("worker", "build", "emulator", "test"):
            with self.subTest(kind):
                w = self.world(sims=[self.U1])
                w.put("xcode_rc", "69")
                rc, out, err, took = self.timed(w, kind)
                self.assertEqual(rc, 0, err)
                self.assertIn("emulators=0/", out)
                self.assertRegex(out, r" project=\S+ SIM=\? SIM_WHY=xcode_first_launch_not_done\b")
                self.assertEqual(self.pids(w), [], "simctl was started")
                self.assertLess(took, 6)
                log = [l for l in self.gate_log(w) if "ALERT_NOT_SENT" not in l]   # (no alert.json here: the alert says so in its own line)
                self.assertEqual(len(log), 1, log)
                self.assertRegex(log[0], r"^\d+ XCODE_FIRST_LAUNCH_NOT_DONE xcodebuild -checkFirstLaunchStatus exit 69, simctl not started, simulators counted as 0$")
                self.assertEqual(self.lines(w, "xcodebuild_calls"), ["-checkFirstLaunchStatus"])
        w = self.world(sims=[self.U1])
        w.put("xcode_rc", "69")
        p = self.helper(w)
        self.assertEqual((p.communicate(timeout=20)[0], p.returncode), (b"", 5))

    def test_gate_sh_sim_does_not_start_simctl_either(self):
        w = self.world()
        w.put("sims", f"== Devices ==\n-- iOS 26.5 --\n    iPhone 17 ({self.U1}) (Booted) \n")
        w.write("limits.env", "MAX_EMU=1\nMAX_BUILD=3\n")
        w.put("xcode_rc", "69")
        rc = w.run("emulator", "3", "--sim", "iPhone 17", script="gate.sh", WAIT_MAX="3")[0]
        self.assertEqual(self.pids(w), [], "simctl was started")
        self.assertEqual(rc, 1)   # check.sh counts 0 simulators, so the one slot is free: go ahead

    def test_the_answer_is_kept_for_60_seconds(self):
        w = self.world()
        w.put("xcode_rc", "69")
        os.makedirs(f"{w.d}/queue", exist_ok=True)
        for what, text, asked in (("58 s old", "{now}-58 69", 0), ("61 s old", "{now}-61 69", 1), ("a future time", "{now}+500 69", 1), ("garbage", "abc def", 1),
                                  ("empty", "", 1), ("three words", "1 2 3", 1), ("no code", "{now}", 1)):
            with self.subTest(what):
                try:
                    os.unlink(f"{w.f}/xcodebuild_calls")
                except OSError:
                    pass
                now = int(time.time())
                w.write("queue/.xcode-status", text.replace("{now}-58", str(now - 58)).replace("{now}-61", str(now - 61)).replace("{now}+500", str(now + 500)).replace("{now}", str(now)) + "\n")
                self.call(w)
                self.assertEqual(len(self.lines(w, "xcodebuild_calls")), asked)

    def test_the_boundary_is_60_seconds_exactly(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []
            def fake(argv, limit):
                calls.append(argv)
                return 69, "ok"
            with mock.patch.object(ticket, "QUEUE", tmp), mock.patch.object(ticket, "run_limited", fake), mock.patch.object(ticket, "sweep_first_launch", lambda since: 0):
                for code in (69, 0):   # an answer of 0 or 69 is kept for a minute
                    for age, asked in ((0, 0), (59, 0), (60, 1), (61, 1), (-1, 1)):
                        del calls[:]
                        with open(f"{tmp}/.xcode-status", "w") as f:
                            f.write(f"{1000000 - age} {code}\n")
                        self.assertEqual(ticket.xcode_status(1000000), 69 if asked else code, (code, age))
                        self.assertEqual(len(calls), asked, f"{code}, {age} seconds old")
                for code, keep in ((-1, 60), (64, 20), (1, 20)):   # a check that hung or died for a minute (each hang costs a caller up to 23 s), another code for 20 seconds
                    for age, asked in ((keep - 1, 0), (keep, 1)):
                        del calls[:]
                        with open(f"{tmp}/.xcode-status", "w") as f:
                            f.write(f"{1000000 - age} {code}\n")
                        ticket.xcode_status(1000000)
                        self.assertEqual(len(calls), asked, f"{code}, {age} seconds old")

    def test_no_xcodebuild_at_all_lets_simctl_go_on_but_other_trouble_does_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(ticket, "QUEUE", tmp), mock.patch.object(ticket, "GATE_LOG", f"{tmp}/gate.log"):
                self.assertEqual(ticket.run_limited([f"{tmp}/no-such-xcodebuild", "-checkFirstLaunchStatus"], 1), (None, "missing"))
                with mock.patch.object(ticket, "run_limited", lambda argv, limit: (None, "missing")):
                    self.assertEqual((ticket.xcode_status(5), ticket.xcode_gate()), (None, 0))
                self.assertEqual(os.listdir(tmp), [])   # nothing remembered, nothing alerted
                with mock.patch.object(ticket, "run_limited", lambda argv, limit: (None, "fail")), mock.patch.object(ticket, "sweep_first_launch", lambda since: 0):   # for example too many processes
                    self.assertEqual((ticket.xcode_status(5), ticket.xcode_gate()), (-1, 6))

    def test_another_exit_code_blocks_simctl_without_an_alert(self):
        for code in ("1", "64", "70", "255"):
            with self.subTest(code):
                w = self.alerting(self.world(sims=[self.U1]))
                w.put("xcode_rc", code)
                rc, out, err, took = self.timed(w, "build")
                self.assertEqual(rc, 0, err)
                self.assertRegex(out, r" SIM=\? SIM_WHY=xcode_status_unknown\b")
                self.assertEqual(self.pids(w), [], "simctl was started")
                self.quiet(w)
                self.assertEqual(self.lines(w, "orca_calls"), [], "only the code of an unfinished first launch posts")
                log = self.gate_log(w)
                self.assertEqual(len(log), 1, log)
                self.assertRegex(log[0], rf"^\d+ XCODE_STATUS_UNKNOWN xcodebuild -checkFirstLaunchStatus exited {code}, not the 69 of an unfinished first launch, simctl not started")
                self.assertEqual(self.call(w)[0], 6)

    def test_a_status_check_that_hangs_and_leaves_a_stuck_child_behind(self):
        w = self.world()
        w.put("real_ps", "")
        w.put("xcode_leave", "")
        w.put("xcode_hang", "")
        self.assertEqual(self.call(w)[0], 6)
        self.assertGreaterEqual(len(self.pids(w)), 2, "the fake child never started")
        self.assertTrue(self.gone(w), f"left over: {self.alive(w)}")

    def test_a_status_check_that_answers_does_not_sweep(self):
        """a `xcodebuild -runFirstLaunch` you start by hand (without sudo) while the status is asked must survive"""
        w = self.world()
        w.put("real_ps", "")
        w.put("xcode_rc", "69")
        p = subprocess.Popen(["/bin/bash", "-c", 'exec -a "$F/bin/xcodebuild" /usr/bin/perl -e "sleep 600" -- -runFirstLaunch'], env={"F": w.f, "PATH": "/usr/bin:/bin"},
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        time.sleep(0.3)
        self.assertEqual(self.call(w)[0], 5)
        time.sleep(0.5)
        self.assertIsNone(p.poll(), "a check that answered killed a runFirstLaunch that was just started")

    def test_a_slow_failed_post_is_not_tried_again_for_an_hour(self):
        w = self.alerting(self.world())
        w.put("xcode_rc", "69")
        w.put("orca_rc", "1")
        w.put("orca_sleep", "11")   # it may have been posted anyway
        self.call(w)
        self.assertTrue(wait_for(lambda: "ALERT_NOT_SENT" in "".join(self.gate_log(w)), 40), self.gate_log(w))   # (the state says "unsure" from the start of the post: wait for its end)
        self.assertEqual((self.state(w) or [""])[0], "unsure")
        n = len(self.lines(w, "orca_calls"))
        self.assertEqual(n, 1)
        start = self.state(w)[2]
        w.write("queue/.alert-xcode", f"unsure {int(time.time()) - 3000} {start} 69\n")   # 50 minutes later: still not
        self.forget(w)
        self.call(w)
        self.quiet(w)
        self.assertEqual(len(self.lines(w, "orca_calls")), n)
        w.write("queue/.alert-xcode", f"unsure {int(time.time()) - 3601} {start} 69\n")   # an hour later: again
        w.put("orca_sleep", "0")
        w.put("orca_rc", "0")
        self.forget(w)
        self.call(w)
        self.assertTrue(self.posts(w, n + 1))

    def test_a_post_that_timed_out_is_unsure_and_one_that_died_in_the_middle_leaves_unsure(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(f"{tmp}/alert.json", "w") as f:
                json.dump(self.CONF, f)
            os.makedirs(f"{tmp}/queue")
            seen = []
            def post(argv, limit):
                with open(f"{tmp}/queue/.alert-xcode") as f:
                    seen.append(f.read().split()[0])   # what the file says while the post goes on
                return (None, "timeout") if len(seen) == 1 else (0, "ok")
            with mock.patch.multiple(ticket, QUEUE=f"{tmp}/queue", ALERT_CONF=f"{tmp}/alert.json", GATE_LOG=f"{tmp}/gate.log"), \
                    mock.patch.object(ticket, "run_limited", post), mock.patch.object(ticket, "orca_command", lambda: "/x/orca"):
                for text in ("pending 100 100 69\n", "failed 100 100 69\n"):
                    del seen[:]
                    with open(f"{tmp}/queue/.alert-xcode", "w") as f:
                        f.write(text)
                    ticket.alert_send("xcode", "69")
                    self.assertEqual(seen, ["unsure"])
                    with open(f"{tmp}/queue/.alert-xcode") as f:
                        self.assertEqual(f.read().split()[0], "unsure")   # a timeout: it may have been posted
                    with open(f"{tmp}/queue/.alert-xcode", "w") as f:
                        f.write("failed 100 100 69\n")
                    ticket.alert_send("xcode", "69")
                    with open(f"{tmp}/queue/.alert-xcode") as f:
                        self.assertEqual(f.read().split()[0], "posted")
                    os.unlink(f"{tmp}/queue/.alert-xcode")
            self.assertEqual(len([l for l in open(f"{tmp}/gate.log") if "ALERT_NOT_SENT" in l]), 1, "logged once for the first try")

    def test_a_state_file_that_is_not_text_counts_as_a_failed_try_not_as_posted(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(f"{tmp}/.alert-xcode", "wb") as f:
                f.write(b"\xff\xfe\xc3\x28")
            with mock.patch.object(ticket, "QUEUE", tmp):
                self.assertEqual(ticket.read_alert("xcode")[0], "failed")
            os.unlink(f"{tmp}/.alert-xcode")
            os.makedirs(f"{tmp}/.alert-xcode")
            with mock.patch.object(ticket, "QUEUE", tmp):
                self.assertEqual(ticket.read_alert("xcode")[0], "posted")   # a folder: cannot be read, so it must not post

    def test_hard_links_that_do_not_work_fall_back_to_an_exclusive_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            sent = []
            with mock.patch.multiple(ticket, QUEUE=tmp, GATE_LOG=f"{tmp}/gate.log"), mock.patch.object(ticket.os, "link", side_effect=PermissionError), \
                    mock.patch.object(ticket, "start_sender", lambda kind, detail: sent.append((kind, detail))):
                ticket.alert_raise("xcode", 69, "XCODE_FIRST_LAUNCH_NOT_DONE test")
                ticket.alert_raise("xcode", 69, "XCODE_FIRST_LAUNCH_NOT_DONE test")
                self.assertEqual(ticket.read_alert("xcode")[0], "pending")
            self.assertEqual(sent, [("xcode", 69)], "one episode, one sender")

    def test_a_state_file_that_cannot_be_read_never_posts(self):
        w = self.alerting(self.world())
        w.put("xcode_rc", "69")
        os.makedirs(f"{w.d}/queue/.alert-xcode")   # a folder where the file should be: it can be neither read nor replaced
        for _ in range(3):
            self.forget(w)
            self.assertEqual(self.call(w)[0], 5)
        self.quiet(w)
        self.assertEqual(self.lines(w, "orca_calls"), [])

    def test_a_sender_that_ends_after_the_episode_was_cleared_does_not_bring_it_back(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(f"{tmp}/alert.json", "w") as f:
                json.dump(self.CONF, f)
            def post(argv, limit):
                os.unlink(f"{tmp}/queue/.alert-xcode")   # Xcode got fine while we were posting
                return 0, "ok"
            os.makedirs(f"{tmp}/queue")
            with open(f"{tmp}/queue/.alert-xcode", "w") as f:
                f.write("pending 100 100 69\n")
            with mock.patch.multiple(ticket, QUEUE=f"{tmp}/queue", ALERT_CONF=f"{tmp}/alert.json", GATE_LOG=f"{tmp}/gate.log"), \
                    mock.patch.object(ticket, "run_limited", post), mock.patch.object(ticket, "orca_command", lambda: "/x/orca"):
                ticket.alert_send("xcode", "69")
            self.assertFalse(os.path.exists(f"{tmp}/queue/.alert-xcode"), "the cleared episode came back")

    def test_an_episode_is_not_cleared_while_a_sender_works(self):
        import fcntl
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(f"{tmp}/queue")
            with open(f"{tmp}/queue/.alert-xcode", "w") as f:
                f.write("posted 100 100 69\n")
            with open(f"{tmp}/queue/.alert-xcode-logged", "w") as f:
                f.write("100\n")
            with mock.patch.object(ticket, "QUEUE", f"{tmp}/queue"):
                with open(f"{tmp}/queue/.alert-xcode.lock", "a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    ticket.alert_clear("xcode")
                    self.assertTrue(os.path.exists(f"{tmp}/queue/.alert-xcode"), "cleared under a working sender")
                ticket.alert_clear("xcode", 10**12)   # too young
                self.assertTrue(os.path.exists(f"{tmp}/queue/.alert-xcode"))
                ticket.alert_clear("xcode")
                self.assertEqual([n for n in os.listdir(f"{tmp}/queue") if n.startswith(".alert-xcode") and not n.endswith(".lock")], [])

    def test_one_alert_per_episode_and_it_says_what_to_do(self):
        w = self.alerting(self.world(sims=[self.U1]))
        w.put("xcode_rc", "69")
        for i in range(3):
            self.forget(w)
            self.assertEqual(self.call(w)[0], 5)
            if i == 0:
                self.assertTrue(self.posts(w))
        self.quiet(w)
        self.assertEqual(self.lines(w, "orca_calls"), [f"slack post slack:TEST:CHAN --text-file {w.d}/queue/.alert-xcode.txt"])
        text = "".join(self.lines(w, "orca_text_1"))
        for part in ("<@UTEST>", "sudo xcodebuild -runFirstLaunch", "exit 69"):
            self.assertIn(part, text)
        self.assertEqual(hangul(text), [])
        self.assertTrue(wait_for(lambda: (self.state(w) or [""])[0] == "posted"), self.state(w))
        log = self.gate_log(w)
        self.assertEqual([l.split()[1] for l in log], ["XCODE_FIRST_LAUNCH_NOT_DONE", "ALERT_POSTED"], log)   # the lines come once, not on every call
        self.assertFalse(os.path.exists(f"{w.d}/queue/.alert-xcode.txt"), "the text file is not kept")

    def test_eight_checks_at_once_post_once(self):
        w = self.alerting(self.world())
        w.put("xcode_rc", "69")
        ps = [self.helper(w) for _ in range(8)]
        self.addCleanup(lambda: [p.kill() for p in ps])
        for p in ps:
            p.communicate(timeout=30)
            self.assertEqual(p.returncode, 5)
        self.assertTrue(self.posts(w))
        self.quiet(w)
        self.assertEqual(len(self.lines(w, "orca_calls")), 1)
        self.assertEqual(len([l for l in self.gate_log(w) if "XCODE_FIRST_LAUNCH_NOT_DONE" in l]), 1)

    def test_when_the_status_is_0_again_the_episode_ends_and_the_next_one_posts_again(self):
        w = self.alerting(self.world(sims=[self.U1]))
        w.put("xcode_rc", "69")
        self.call(w)
        self.assertTrue(self.posts(w))
        self.assertTrue(wait_for(lambda: (self.state(w) or [""])[0] == "posted"))
        w.put("xcode_rc", "0")
        self.forget(w)
        rc, out, err = self.call(w)
        self.assertEqual((rc, self.U1.encode() in out), (0, True), err)   # simctl is asked again
        self.assertIsNone(self.state(w), "the state of the episode is cleared")
        w.put("xcode_rc", "69")
        self.forget(w)
        self.call(w)
        self.assertTrue(self.posts(w, 2), "a new episode posts again")
        self.quiet(w)
        self.assertEqual(len(self.lines(w, "orca_calls")), 2)

    def test_a_failed_post_is_tried_again_later_not_on_every_call(self):
        w = self.alerting(self.world())
        w.put("xcode_rc", "69")
        w.put("orca_rc", "1")   # what `orca slack post` does outside a bot's chat
        self.call(w)
        self.assertTrue(self.posts(w))
        self.assertTrue(wait_for(lambda: (self.state(w) or [""])[0] == "failed"), self.state(w))
        for _ in range(2):
            self.forget(w)
            self.call(w)
        self.quiet(w)
        self.assertEqual(len(self.lines(w, "orca_calls")), 1, "tried again within 5 minutes")
        start = self.state(w)[2]
        w.write("queue/.alert-xcode", f"failed {int(time.time()) - 301} {start} 69\n")   # five minutes later, from a bot's chat
        w.put("orca_rc", "0")
        self.forget(w)
        self.call(w)
        self.assertTrue(self.posts(w, 2))
        self.assertTrue(wait_for(lambda: (self.state(w) or [""])[0] == "posted"), self.state(w))
        w.write("queue/.alert-xcode", f"posted {int(time.time()) - 5000} {start} 69\n")
        self.forget(w)
        self.call(w)
        self.quiet(w)
        self.assertEqual(len(self.lines(w, "orca_calls")), 2, "a posted alert is not posted again")
        self.assertIn("ALERT_NOT_SENT", "".join(self.gate_log(w)))

    def test_without_a_usable_alert_json_nothing_is_posted_and_nothing_breaks(self):
        for what, conf in (("missing", None), ("not json", "{{{"), ("a list", "[]"), ("no mention", '{"place": "x"}'), ("number", '{"place": 5, "mention": "m"}'),
                           ("empty", '{"place": "", "mention": "m"}'), ("null", "null")):
            with self.subTest(what):
                w = self.world()
                w.put("xcode_rc", "69")
                if conf is not None:
                    w.write("alert.json", conf)
                rc, out, err = self.call(w)
                self.assertEqual((rc, err), (5, b""))
                self.assertTrue(wait_for(lambda: "ALERT_NOT_SENT" in "".join(self.gate_log(w))), self.gate_log(w))
                self.assertEqual(self.lines(w, "orca_calls"), [])
                for _ in range(2):   # five minutes later, twice: tried again quietly, the log has its one line
                    time.sleep(0.5)
                    w.write("queue/.alert-xcode", f"failed {int(time.time()) - 301} {int(time.time())} 69\n")
                    self.forget(w)
                    self.call(w)
                time.sleep(1.0)
                self.assertEqual("".join(self.gate_log(w)).count("ALERT_NOT_SENT"), 1, self.gate_log(w))

    def test_a_broken_state_file_is_survived(self):
        for what, text in (("garbage", "x y z w\n"), ("empty", ""), ("big", "pending " + "9" * 5000), ("negative", "failed -5 -5 -5\n"), ("three words", "failed 1 2\n")):
            with self.subTest(what):
                w = self.alerting(self.world())
                w.put("xcode_rc", "69")
                os.makedirs(f"{w.d}/queue")
                w.write("queue/.alert-xcode", text)
                rc, out, err = self.call(w)
                self.assertEqual((rc, err), (5, b""))
                self.assertTrue(self.posts(w), "a state that cannot be read counts as a failed try long ago")
                self.assertTrue(wait_for(lambda: self.lines(w, "orca_text_1")), "the fake orca copies the text a moment after it logs the call")
                self.assertIn("exit 69", "".join(self.lines(w, "orca_text_1")), "the text must not say exit 0")

    def test_a_status_check_that_hangs_is_cut_and_does_not_alert(self):
        w = self.alerting(self.world(sims=[self.U1]))
        w.put("xcode_hang", "")
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual(rc, 0, err)
        self.assertGreaterEqual(took, 9)
        self.assertLessEqual(took, 16)
        self.assertRegex(out, r" SIM=\? SIM_WHY=xcode_status_unknown\b")
        self.assertIn("emulators=0/", out)
        self.assertTrue(self.gone(w), f"the hung status check was left running: {self.alive(w)}")
        self.quiet(w)
        self.assertEqual(self.lines(w, "orca_calls"), [], "a hang does not say that first launch is not done")
        log = self.gate_log(w)
        self.assertEqual(len(log), 1, log)
        self.assertRegex(log[0], r"^\d+ XCODE_STATUS_UNKNOWN ")
        rc, out, err, took = self.timed(w, "build")   # the answer is kept (60 s for this kind): no new wait of 10 seconds
        self.assertLess(took, 4)
        self.assertEqual(len(self.lines(w, "xcodebuild_calls")), 1)
        self.assertEqual(len(self.gate_log(w)), 1)

    def test_the_caller_never_waits_for_slack(self):
        w = self.alerting(self.world())
        w.put("xcode_rc", "69")
        w.put("orca_sleep", "6")
        rc, out, err, took = self.timed(w, "build")   # run() reads until the pipe closes: a sender that kept it would make this wait
        self.assertEqual(rc, 0, err)
        self.assertLess(took, 4, "check.sh waited for the post")

    def test_a_queue_folder_that_cannot_be_written_still_gives_the_marker(self):
        w = self.alerting(self.world())
        w.put("xcode_rc", "69")
        w.write("queue", "this is a file, not a folder")
        rc, out, err, took = self.timed(w, "build")
        self.assertEqual(rc, 0, err)
        self.assertIn(" SIM_WHY=xcode_first_launch_not_done", out)
        self.quiet(w)
        self.assertEqual(self.lines(w, "orca_calls"), [], "without a memory of the episode nothing is posted")
        self.assertNotIn("Traceback", err)

    def test_the_text_names_no_one_but_the_configured_mention(self):
        text = ticket.alert_text("xcode", 69, "<@UTEST>") + ticket.alert_text("flood", 25, "<@UTEST>")
        self.assertEqual(hangul(text), [])
        self.assertEqual(re.findall(r"<@\w+>", text), ["<@UTEST>", "<@UTEST>"])


class FloodWatch(unittest.TestCase):
    """More than 20 `xcodebuild -runFirstLaunch` of this user are waiting (1,037 piled up in 17 hours): terminate them and alert once.
    Chosen by argv only: the executable is `xcodebuild` or ends in `/xcodebuild` and one argument is exactly `-runFirstLaunch`, owner = this user.
    The process list is a fake (xps file) that names real harmless processes (sleep), so no real process of this Mac is ever looked at or touched.

    Test list (written before the code):
      selector     only the right argv of the right user; loginwindow, WindowServer, SecurityAgent, authd, `sudo xcodebuild -runFirstLaunch` (root),
                   -checkFirstLaunchStatus, a shell that only mentions the words, -runFirstLaunchX and /x/notxcodebuild are not chosen
      boundary     20 waiting: nothing happens; 21: all terminated and one alert
      kill         SIGTERM first; one that ignores SIGTERM gets SIGKILL; a pid that is now a younger process is not killed
      once a minute  a second call within 60 s does nothing
      episode      one alert per episode (an hour at least), a new one after it ended
      check.sh     calls it in the background after a decision and does not wait for it"""

    world, gone, gate_log = SimctlTimeout.world, SimctlTimeout.gone, SimctlTimeout.gate_log
    lines, posts, quiet, state, forget = FirstLaunchGate.lines, FirstLaunchGate.posts, FirstLaunchGate.quiet, FirstLaunchGate.state, FirstLaunchGate.forget
    helper = SimctlTimeout.helper
    FAKE, CONF, pids, alive, reap = FirstLaunchGate.FAKE, FirstLaunchGate.CONF, SimctlTimeout.pids, SimctlTimeout.alive, SimctlTimeout.reap
    UID = os.getuid()

    def row(self, pid, cmd, uid=None, age="05:00"):
        return f"{pid} {self.UID if uid is None else uid} {age} {cmd}\n"

    def stuck(self, w, n, ignore_term=False):
        """n real harmless processes, and the process list that shows them as `xcodebuild -runFirstLaunch`"""
        ps = []
        for _ in range(n):
            if ignore_term:
                p = subprocess.Popen(["/bin/bash", "-c", "trap '' TERM; while :; do /bin/sleep 1; done"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                p = subprocess.Popen(["/bin/sleep", "600"])
            self.addCleanup(p.wait)
            self.addCleanup(p.kill)
            ps.append(p)
        if ignore_term:
            time.sleep(0.5)   # the trap is set
        return ps

    def listing(self, w, procs, extra=""):
        w.put("xps", "".join(self.row(p.pid, f"{w.f}/bin/xcodebuild -runFirstLaunch") for p in procs) + extra)

    def watch(self, w, **env):
        e = {"PATH": f"{w.f}/bin:{POISON}:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": w.dir, "F": w.f, **env}
        p = subprocess.run([sys.executable, f"{w.d}/ticket.py", "watch"], env=e, capture_output=True, timeout=60)
        return p.returncode, p.stdout, p.stderr

    def again(self, w):
        """a minute later: the watchdog looks again"""
        try:
            os.unlink(f"{w.d}/queue/.flood-watch")
        except OSError:
            pass

    def dead(self, procs, seconds=8):
        return wait_for(lambda: all(p.poll() is not None for p in procs), seconds)

    def test_the_selector_takes_exactly_the_stuck_ones(self):
        me, root = self.UID, 0
        text = "".join([
            self.row(10, "xcodebuild -runFirstLaunch"), self.row(11, "/usr/bin/xcodebuild -runFirstLaunch"),
            self.row(12, "/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -runFirstLaunch"), self.row(13, "/x/xcodebuild -foo -runFirstLaunch -bar"),
            self.row(20, "/usr/bin/xcodebuild -checkFirstLaunchStatus"), self.row(21, "/usr/bin/xcodebuild -runFirstLaunchX"), self.row(22, "/x/notxcodebuild -runFirstLaunch"),
            self.row(23, "/bin/sh -c pkill -f xcodebuild -runFirstLaunch"), self.row(24, "/usr/bin/grep -runFirstLaunch xcodebuild"), self.row(25, "/usr/bin/xcodebuild"),
            self.row(26, "/usr/bin/xcodebuild -list"), self.row(27, "vim /x/xcodebuild -runFirstLaunch"), self.row(28, "/x/xcodebuild-runFirstLaunch"),
            self.row(30, "/usr/bin/sudo xcodebuild -runFirstLaunch", root), self.row(31, "/usr/bin/xcodebuild -runFirstLaunch", root), self.row(32, "/usr/bin/xcodebuild -runFirstLaunch", me + 1),
            self.row(40, "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow console"), self.row(41, "/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon"),
            self.row(42, "/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent"), self.row(43, "/usr/libexec/authd"),
            "garbage line\n", "\n", self.row(50, "/usr/bin/xcodebuild -runFirstLaunch", me, "xx:yy"), "x 1 05:00 /usr/bin/xcodebuild -runFirstLaunch\n",
            self.row(60, "/usr/bin/xcodebuild -runFirstLaunch", me, "1-02:03:04"),
        ])
        got = ticket.first_launch_rows(text, me)
        self.assertEqual([pid for pid, _, _ in got], [10, 11, 12, 13, 60])
        self.assertEqual(got[-1][1], 86400 + 2 * 3600 + 3 * 60 + 4)

    def test_etime_forms(self):
        for text, want in (("00:05", 5), ("12:34", 754), ("01:02:03", 3723), ("2-00:00:00", 172800), ("5", None), ("a:b", None), ("", None)):
            self.assertEqual(ticket.etime_seconds(text), want, text)

    def test_20_are_left_alone_and_21_are_all_terminated_with_one_alert(self):
        w = World(self, clock=False)
        w.write("alert.json", self.CONF)
        procs = self.stuck(w, 20)
        self.listing(w, procs)
        self.assertEqual(self.watch(w)[0], 0)
        self.assertTrue(all(p.poll() is None for p in procs), "20 is not more than 20")
        self.assertEqual(self.lines(w, "orca_calls"), [])
        self.again(w)
        # the rest of the list: 21 stuck ones, plus everything that must never be touched (all real processes too)
        procs += self.stuck(w, 1)
        spared = self.stuck(w, 8)
        names = ["/usr/bin/sudo xcodebuild -runFirstLaunch|0", "/usr/bin/xcodebuild -checkFirstLaunchStatus|", "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow console|",
                 "/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon|", "/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent|",
                 "/usr/libexec/authd|", "/bin/sh -c pkill -f xcodebuild -runFirstLaunch|", "/usr/bin/xcodebuild -runFirstLaunch|1"]
        extra = ""
        for p, name in zip(spared, names):
            cmd, _, uid = name.partition("|")
            extra += self.row(p.pid, cmd, int(uid) if uid else None)
        self.listing(w, procs, extra)
        self.assertEqual(self.watch(w)[0], 0)
        self.assertTrue(self.dead(procs), "not all of the 21 were terminated")
        self.assertTrue(all(p.poll() is None for p in spared), "something that is not a stuck runFirstLaunch of this user was killed")
        self.assertTrue(self.posts(w))
        self.quiet(w)
        self.assertEqual(len(self.lines(w, "orca_calls")), 1)
        text = "".join(self.lines(w, "orca_text_1"))
        self.assertIn("21", text)
        self.assertIn("<@UTEST>", text)
        log = self.gate_log(w)
        self.assertEqual([l.split()[1] for l in log if "XCODE" in l], ["XCODE_FLOOD"], log)
        self.assertRegex(log[0], r"^\d+ XCODE_FLOOD 21 xcodebuild -runFirstLaunch processes of this user were waiting \(more than 20\), terminated$")

    def test_one_that_ignores_sigterm_gets_sigkill(self):
        w = World(self, clock=False)
        procs = self.stuck(w, 21, ignore_term=True)
        self.listing(w, procs)
        t = time.time()
        self.assertEqual(self.watch(w)[0], 0)
        self.assertTrue(self.dead(procs, 3), "SIGKILL did not follow")
        self.assertLess(time.time() - t, 10)

    def test_a_pid_that_is_a_younger_process_now_is_not_killed(self):
        p = self.stuck(None, 1, ignore_term=True)[0]
        cmd = "/x/xcodebuild -runFirstLaunch"
        for age_now, killed in ((5000, True), (100, False)):   # it was 1000 seconds old when listed; 100 now means the pid was reused
            with self.subTest(age_now):
                q = self.stuck(None, 1, ignore_term=True)[0]
                text = self.row(q.pid, cmd, age=f"{age_now // 60:02d}:{age_now % 60:02d}")
                with mock.patch.object(ticket, "ps_text", lambda timeout=10: text):
                    ticket.terminate_first_launch([(q.pid, 1000, cmd)], 0.3)
                self.assertEqual(self.dead([q], 2), killed)
        p.kill()

    def test_it_looks_once_a_minute(self):
        w = World(self, clock=False)
        procs = self.stuck(w, 25)
        self.listing(w, [])
        self.assertEqual(self.watch(w)[0], 0)   # looks, finds none
        self.listing(w, procs)
        self.assertEqual(self.watch(w)[0], 0)   # within a minute: does not look
        self.assertTrue(all(p.poll() is None for p in procs))
        w.write("queue/.flood-watch", f"{int(time.time()) - 61}\n")
        self.watch(w)
        self.assertTrue(self.dead(procs))
        w.write("queue/.flood-watch", f"{int(time.time()) + 900}\n")   # a time in the future is not a reason to wait
        procs = self.stuck(w, 25)
        self.listing(w, procs)
        self.watch(w)
        self.assertTrue(self.dead(procs))

    def test_one_alert_per_episode(self):
        w = self.world()
        w.write("alert.json", self.CONF)
        for round in range(2):
            procs = self.stuck(w, 22)
            self.listing(w, procs)
            self.watch(w)
            self.assertTrue(self.dead(procs))
            self.again(w)
        self.assertTrue(self.posts(w))
        self.quiet(w)
        self.assertEqual(len(self.lines(w, "orca_calls")), 1, "the second flood within the hour posted again")
        self.assertTrue(wait_for(lambda: (self.state(w, "flood") or [""])[0] == "posted"))
        self.listing(w, [])   # it stopped: a quiet look does not end the episode (a panel that keeps starting one a minute would post every hour)
        self.again(w)
        self.watch(w)
        self.assertIsNotNone(self.state(w, "flood"))
        w.put("xcode_rc", "0")   # Xcode is fine again, but the episode is less than an hour old: it stays
        p = self.helper(w)
        p.communicate(timeout=20)
        self.assertIsNotNone(self.state(w, "flood"))
        w.write("queue/.alert-flood", f"posted {int(time.time()) - 4000} {int(time.time()) - 4000} 22\n")   # an hour later and Xcode fine: over
        self.forget(w)
        p = self.helper(w)
        p.communicate(timeout=20)
        self.assertIsNone(self.state(w, "flood"))
        procs = self.stuck(w, 22)
        self.listing(w, procs)
        self.again(w)
        self.watch(w)
        self.assertTrue(self.posts(w, 2), "a new episode posts again")

    def test_without_ps_or_without_a_queue_folder_nothing_breaks(self):
        w = World(self, clock=False)
        w.put("no_ps", "")
        w.state(xps="")
        for kind in ("empty", "queue is a file"):
            if kind != "empty":
                shutil.rmtree(f"{w.d}/queue", True)
                w.write("queue", "file")
            rc, out, err = self.watch(w)
            self.assertEqual((rc, out), (0, b""), err)

    def test_check_sh_starts_it_in_the_background_and_does_not_wait(self):
        w = self.world()
        procs = self.stuck(w, 21)
        self.listing(w, procs)
        rc, out, err = w.run("build")
        self.assertEqual(rc, 0, err)
        self.assertTrue(self.dead(procs, 12), "check.sh did not start the watchdog")
        self.assertEqual(self.lines(w, "xcodebuild_calls"), ["-checkFirstLaunchStatus"], "the watchdog started xcodebuild")
        # a slow watchdog (the real ticket.py behind a wrapper whose `watch` takes 6 seconds)
        shutil.copy(f"{w.d}/ticket.py", f"{w.d}/ticket_real.py")
        w.write("ticket.py", "import os, runpy, sys, time\nif sys.argv[1:] == ['watch']:\n    time.sleep(6)\n    open(os.environ['F'] + '/watched', 'w').close()\n    sys.exit(0)\n"
                              "sys.argv[0] = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'ticket_real.py')\nrunpy.run_path(sys.argv[0], run_name='__main__')\n")
        rc, out, err, took = SimctlTimeout.timed(self, w, "build")
        self.assertEqual(rc, 0, err)
        self.assertLess(took, 4, "check.sh waited for the watchdog")
        self.assertTrue(wait_for(lambda: os.path.exists(f"{w.f}/watched"), 10), "the slow watchdog was not started")
        w.write("ticket.py", "import sys\nsys.exit(2)\n")   # an old or broken ticket.py: the decision still comes
        self.assertEqual(w.run("worker")[0], 0)

if __name__ == "__main__":
    unittest.main(warnings="ignore")
