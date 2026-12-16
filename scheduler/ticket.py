#!/usr/bin/env python3
# settings-version: 1
"""Settings (settings.json) and tickets (queue/). Used by check.sh, quick.py and autoscale.py. See README.md for the format and the order rules.

Usage: ticket.py conf                                             one line with the preset and slot counts; if the settings are wrong, prints why and exits 3
       ticket.py lock                                             locks the file the caller opened as fd 9 (held until the caller closes fd 9)
       ticket.py put <kind> <project> <pid> <queued-at> <now> <reason>   writes a ticket; the estimate comes from EST_MIN=<minutes>
       ticket.py judge <kind> <project> <pid> <queued-at> <now> <limit> <busy>
                                                                  reads the names of what is in use on stdin and prints OK or one line with the reason to wait
                                                                  limit 0 = do not look at the count. Call it inside the lock
       ticket.py keep <now>                                       keeps this session's reservations of the TICKET_KEEP kinds alive. Call it inside the lock
       ticket.py simctl-booted                                    prints the lines of `xcrun simctl list devices booted` that say (Booted). simctl gets 10 seconds
                                                                  (MAC_LOAD_SIMCTL_TIMEOUT can only lower that); on a timeout the whole process tree is killed,
                                                                  one line goes to gate.log and the exit code is 4 with nothing printed; for the next 60 seconds
                                                                  (queue/.simctl-timeout holds the time) simctl is not started again (exit 4 at once). A failing simctl or garbage
                                                                  prints nothing and exits 0. Call it outside the lock
                                                                  First `xcodebuild -checkFirstLaunchStatus` (answer kept 60 s, 20 s for an unknown exit code): exit 69 (not done) = exit code 5, a check that hangs, dies or says anything but 0 or 69 = 6,
                                                                  simctl is not started, nothing is printed, one alert is posted per episode (see README.md)
       ticket.py watch                                            more than 20 of this user's `xcodebuild -runFirstLaunch` waiting: terminates them, alerts once. At most once a minute
       ticket.py alert-send <xcode|flood> <number>                (internal) posts the alert of an episode with `orca slack post`; detached by the two above
If the exit code is not 0, check.sh decides by the current method without tickets. Tickets must never stop work.
"""
import collections, json, os, re, select, shutil, signal, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
SETTINGS, LIMITS, QUEUE = (os.path.join(HERE, n) for n in ("settings.json", "limits.env", "queue"))
HELD = os.path.join(QUEUE, "held.json")
PRESETS = ("current", "fifo", "short", "rotate", "priority", "focus")
BOUNDS = {"emulator": (1, 4), "build": (1, 5), "quick": (0, 3)}
SEATS = ("emulator", "build", "test")  # kinds that take a slot; worker and headless only have an order
OLD = 1800       # a ticket that waited this long goes first in any preset
EST = 30         # expected time when unknown (minutes)
STALE = 180      # a waiter touches its ticket every 20 seconds; one untouched for longer counts as stalled and is skipped
HOLD = 90        # how long a slot is held after OK until the process shows up
try:
    LOCK_WAIT = float(os.environ.get("TICKET_LOCK_WAIT", 60))
    if not 0 <= LOCK_WAIT < float("inf"):   # also nan, inf and negative
        raise ValueError
except ValueError:   # a wrong value must not stop every command of this file (simctl-booted included)
    LOCK_WAIT = 60.0
SIM_LIMIT = 10   # seconds simctl may take (an Xcode update can make it wait for an admin password for ever)
SIM_MAX_OUT = 1 << 20   # a simctl list is a few KB; more than this is not a list
GATE_LOG = os.path.join(HERE, "gate.log")
GATE_LOG_MAX = 256 * 1024   # same cap as gate.sh and gate_hook.py
SIM_DOWN = os.path.join(QUEUE, ".simctl-timeout")   # when simctl last timed out (epoch seconds): the memory of SIM_BACKOFF
SIM_BACKOFF = 60   # seconds after a simctl timeout in which simctl is not started again (exit 4 at once)


# history.log and tickets separate columns by whitespace (awk, Python split(), JS regex space), so every character that
# could split a column becomes _: control characters (newline and tab included), DEL, space,
# U+0080 to U+00A0 (controls and NBSP), U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF, and the
# backslash that awk -v reads as an escape.
# At most 80 characters. Must match check.sh (clean_chars), quick.py and the panel (src/names.ts) character for character;
# scheduler/name_cases.json tests them together.
# (The ranges are built from code numbers, so that no invisible character is written in the source.)
SPLIT_RANGES = ((0x00, 0x20), (0x7F, 0xA0), (0x5C, 0x5C), (0x1680, 0x1680), (0x2000, 0x200A), (0x2028, 0x2029), (0x202F, 0x202F), (0x205F, 0x205F), (0x3000, 0x3000), (0xFEFF, 0xFEFF))
SPLITTERS = re.compile("[" + "".join(re.escape(chr(a)) + "-" + re.escape(chr(b)) for a, b in SPLIT_RANGES) + "]")
NAME_MAX = 80


def clean_chars(name):
    """Replaces column-splitting characters with _ and cuts to 80 characters (used for bot folder names)."""
    return SPLITTERS.sub("_", name)[:NAME_MAX]


def clean_name(name):
    """Project name: also keeps clear of the other column shapes. '-' (no name) becomes '_', and a leading 'bot:'
    (read as a bot folder) becomes 'bot_'."""
    s = clean_chars(name)
    return "_" if s == "-" else "bot_" + s[4:] if s.startswith("bot:") else s


def read(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read()


def write(path, data):
    """Writes a temporary file and renames it."""
    tmp = os.path.join(os.path.dirname(path), f".{os.getpid()}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def parse_settings(text):
    """Returns the settings. ValueError if any field is wrong (the whole file is then ignored)."""
    try:
        s = json.loads(text)
    except (ValueError, RecursionError):
        raise ValueError("not valid JSON")
    if not isinstance(s, dict) or type(s.get("version")) is not int or s["version"] != 1:
        raise ValueError("version is not 1")
    for k, (lo, hi) in BOUNDS.items():
        if type(s.get(k)) is not int or not lo <= s[k] <= hi:
            raise ValueError(f"{k} must be {lo}-{hi}")
    if type(s.get("auto")) is not bool:
        raise ValueError("auto must be true or false")
    if s.get("preset") not in PRESETS:
        raise ValueError("unknown preset")
    s = {"priority": [], "focus": None, "projects": {}, **s}
    if not isinstance(s["priority"], list) or not all(isinstance(b, str) for b in s["priority"]):
        raise ValueError("priority must be a list of bot names")
    if s["focus"] is not None and not isinstance(s["focus"], str):
        raise ValueError("focus must be a bot name or null")
    if not isinstance(s["projects"], dict) or not all(isinstance(b, str) for b in s["projects"].values()):
        raise ValueError("projects must be a table of project and bot names")
    return normalize(s)


def normalize(s):
    """check.sh writes cleaned names (spaces and the like become _), so the names in the settings are changed the same way:
    clean_name for projects, clean_chars for bots."""
    return {**s, "priority": [clean_chars(b) for b in s["priority"]], "focus": s["focus"] and clean_chars(s["focus"]),
            "projects": {clean_name(p): clean_chars(b) for p, b in s["projects"].items()}}


def settings():
    """The settings, or None if the file is missing or unusable."""
    try:
        return parse_settings(read(SETTINGS))
    except (OSError, ValueError):
        return None


def caps(s, limits):
    """Current slot counts {emulator, build}. A value lowered by the automatic adjustment (MAX_*) is used only while the
    number set at that time (SET_*) is still the same."""
    env = {k: int(v) for k, v in re.findall(r"^((?:MAX|SET)_\w+)=(\d+)", limits, re.M)}
    out = {}
    for kind, key in (("emulator", "EMU"), ("build", "BUILD")):
        out[kind] = s[kind]
        if s["auto"] and env.get("SET_" + key) == s[kind]:
            out[kind] = max(1, min(s[kind], env.get("MAX_" + key, s[kind])))
    return out


def limits_text():
    return read(LIMITS) if os.path.exists(LIMITS) else ""


def base(project):
    return project[:-5] if project.endswith("-auto") else project


def bot_of(project, projects):
    return project[4:] if project.startswith("bot:") else projects.get(base(project), "")


def order(tickets, s, now, last_ok):
    """Orders the tickets of one kind by who starts first. last_ok: {project: when it last got a slot of that kind}"""
    def key(t):
        if now - t["since"] >= OLD:
            return (0, 0, t["since"], t["pid"])
        bot, p = bot_of(t["project"], s["projects"]), s["preset"]
        first = 0
        if p == "short":
            first = EST if t["est"] is None else t["est"]
        elif p == "rotate":
            first = last_ok.get(base(t["project"]), 0)
        elif p == "priority":
            first = s["priority"].index(bot) if bot in s["priority"] else len(s["priority"])
        elif p == "focus":
            first = 0 if s["focus"] and bot == s["focus"] else 1
        return (1, first, t["since"], t["pid"])
    return sorted(tickets, key=key)


def alive(owner):
    """Is the process holding the reservation alive. An unknown holder (not quick.py) counts as alive."""
    try:
        return owner is None or os.kill(owner, 0) is None
    except ProcessLookupError:
        return False
    except OSError:
        return True


def settle(held, ids, project_of, now, quick_of={}):
    """Keeps only reservations whose process has not appeared yet. Each newly seen process releases one.
    Processes started by quick.py match only reservations that quick.py got (quick_of: pid → starting quick.py), so a quick
    lane of the same project does not release someone else's.
    Match within the same project first; when either side has no project (simulator, bot home), take the oldest reservation."""
    held = sorted((h for h in held if 0 <= now - h["t"] <= HOLD and alive(h.get("owner"))), key=lambda h: h["t"])
    claimed = set()
    for exact in (True, False):
        left = []
        for h in held:
            named = h["project"] != "-" and not h["project"].startswith("bot:")
            hit = next((i for i in ids if i not in h["seen"] and i not in claimed and quick_of.get(i) == h.get("owner") and (
                project_of.get(i, "") == h["project"] or h.get("owner") if exact else not named or not project_of.get(i))), None)
            if hit is None:
                left.append(h)
            else:
                claimed.add(hit)
        held = left
    return [{**h, "seen": h["seen"] + sorted(claimed - set(h["seen"]))} for h in held]


REPO_SELECTORS = frozenset(("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"))


def git_timeout(raw):
    """Seconds to wait for git. Only whole numbers 1 to 99 (as in check.sh), otherwise 2. An unreadable value must not break
    the import, which would block every command."""
    return float(raw) if raw is not None and re.fullmatch(r"[1-9][0-9]?", raw) else 2.0


GIT_TIMEOUT = git_timeout(os.environ.get("MAC_LOAD_GIT_TIMEOUT"))


def project_of_dir(path):
    """Project name of a folder, same rule as resolve_proj in check.sh: a bot home has no name; otherwise the git repository
    name (a work folder gets the original repository's name); if git gives no answer, <X> of $HOME/work/<X>/… or
    $HOME/orca/workspaces/<X>/… (home is found at run time); otherwise no name (None).
    The last folder name is never used. Names are cleaned with clean_name (history.log is column separated)."""
    d = path.rstrip("/") if isinstance(path, str) else ""
    if not d:
        return None
    home = os.environ.get("HOME") or ""
    home_rooted = bool(home)             # without HOME the two home-based rules are not used
    home = home.rstrip("/")
    if home_rooted and d.startswith(home + "/.orca/bots/") and len(d) > len(home) + 12:
        return None
    name = ""
    try:
        # Passing on the variables that select a repository (git hooks set GIT_DIR) would make git answer for another repository.
        # Things the user set on purpose, such as GIT_CEILING_DIRECTORIES or GIT_CONFIG_*, are kept. The eight removed ones are
        # the same as in check.sh.
        env = {k: v for k, v in os.environ.items() if k not in REPO_SELECTORS}
        out = subprocess.run(["git", "-C", d, "rev-parse", "--path-format=absolute", "--git-common-dir"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             stdin=subprocess.DEVNULL, env=env, timeout=GIT_TIMEOUT).stdout.decode("utf-8", "replace")
        answer = out.rstrip("\n")  # strip only the trailing newline, like $( ) in check.sh; split lines on \n only (splitlines also splits on U+2028 etc.)
        if "\n" not in answer and answer.startswith("/"):  # do not trust an old git that echoes unknown options, or several lines
            common = answer.rstrip("/")
            base, parent = os.path.basename(common), os.path.basename(os.path.dirname(common))
            # proj/.git -> proj, repo.git (bare) -> repo, proj/.bare (.git file with gitdir: ./.bare) -> proj. Other names stay (as in check.sh).
            name = parent if base == ".git" else base[:-4] if len(base) > 4 and base.endswith(".git") else parent if len(base) > 1 and base.startswith(".") else base
    except (OSError, subprocess.SubprocessError):
        pass
    if not name and home_rooted:
        for root in ("/work/", "/orca/workspaces/"):
            if d.startswith(home + root):
                name = d[len(home + root):].split("/")[0]
                break
    return clean_name(name) or None


def projects_of_pids(cwds):
    """{pid: working folder} → {pid: project name}. Those without a name are left out. Each folder is asked once."""
    seen, found = {}, {}
    for pid, path in cwds.items():
        if path not in seen:
            seen[path] = project_of_dir(path)
        if seen[path]:
            found[pid] = seen[path]
    return found


def projects_of(ids):
    """pid → project name (found through the working folder). Same rule as proj_of_pid in check.sh."""
    pids = [i for i in ids if i.isdigit()]
    if not pids:
        return {}
    out = subprocess.run(["lsof", "-a", "-p", ",".join(pids), "-d", "cwd", "-Fpn"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                         env={**os.environ, "LC_ALL": "en_US.UTF-8"}, timeout=20).stdout.decode("utf-8", "replace")
    cwds, pid = {}, ""
    for line in out.splitlines():
        if line.startswith("p"):
            pid = line[1:]
        elif line.startswith("n/") and pid:
            cwds[pid] = line[1:]
    return projects_of_pids(cwds)


def processes(me):
    """{pid: (parent pid, command)}"""
    ps = subprocess.run(["ps", "-Awwo", "pid=,ppid=,command="], stdout=subprocess.PIPE, timeout=20).stdout.decode("utf-8", "replace")
    out = {int(p): (int(pp), c) for p, pp, c in re.findall(r"^\s*(\d+)\s+(\d+)\s+(.*)$", ps, re.M)}
    if me not in out:
        raise RuntimeError("could not read the process list")  # clearing tickets now would remove live ones too
    return out


def quick_parents(ids, procs):
    """pid → pid of the quick.py that started it"""
    out = {}
    for i in ids:
        p = int(i) if i.isdigit() else 0
        for _ in range(50):
            if p not in procs or p <= 1:
                break
            if re.match(r"\S*[Pp]ython\S* (?:-\S+ )*\S*quick\.py ", procs[p][1]):
                out[i] = p
                break
            p = procs[p][0]
    return out


def read_tickets(me, now, procs):
    """Live tickets except mine. Tickets of dead pids are cleared."""
    names = {int(n[:-5]): os.path.join(QUEUE, n) for n in os.listdir(QUEUE) if re.fullmatch(r"\d+\.json", n)}
    names.pop(me, None)
    out = []
    for pid, path in names.items():
        try:
            if "check.sh" not in procs.get(pid, (0, ""))[1]:
                os.unlink(path)
            elif now - os.stat(path).st_mtime <= STALE:
                t = json.loads(read(path))
                if t["pid"] == pid and type(t["since"]) is int and isinstance(t["project"], str) and (t["est"] is None or type(t["est"]) is int) and t["kind"]:
                    out.append(t)
        except (OSError, ValueError, KeyError, TypeError):
            pass  # a ticket that vanished meanwhile or is broken
    return out


def read_held():
    try:
        return [h for h in json.loads(read(HELD)) if type(h["t"]) is int and isinstance(h["project"], str) and isinstance(h["seen"], list) and h["kind"] in SEATS and type(h.get("owner")) in (int, type(None))]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def read_last_ok(kind):
    """{project: when it last got a slot of that kind}. quick OK_NORMAL does not say whether it was a build or a screen test,
    so it counts as both."""
    path = os.environ.get("HISTORY_LOG", "")
    path = os.path.join(HERE, "history.log") if path in ("", "/dev/null") else path
    out = {}
    if os.path.exists(path):
        for line in read(path).splitlines():
            p = line.split()
            if len(p) == 9 and p[0].isdigit() and ((p[1], p[2]) == (kind, "OK") or (kind in ("build", "test") and (p[1], p[2]) == ("quick", "OK_NORMAL"))):
                out[base(p[7])] = int(p[0])
    return out


def estimate():
    e = os.environ.get("EST_MIN", "")
    return int(e) if re.fullmatch(r"[0-9]{1,4}", e) and int(e) else None


def decide(me, tickets, held, ids, project_of, s, now, last_ok, cap, busy, quick_of={}):
    """(result text, remaining reservations). On OK mine is among them. held gets only the reservations of this kind."""
    held = settle(held, ids, project_of, now, quick_of)
    # gate.sh (claim) takes over a slot the same session has just obtained with check.sh. Otherwise its own reservation and the
    # new request would count as two slots.
    # A reservation already taken over (claimed) and one of quick.py (owner) are left alone. Matched by session, not project.
    session, claim = me.get("session"), me.get("claim")
    if claim and session:
        for i, h in enumerate(held):
            if h.get("session") == session and not h.get("owner") and not h.get("claimed"):
                # Update the project too, or a build started in another folder cannot release this reservation and is counted twice.
                return "OK", held[:i] + [{**h, "t": now, "claimed": True, "project": me["project"]}] + held[i + 1:]
    used = len(ids) + len(held)
    uses = collections.Counter([p for p in (project_of.get(i) for i in ids) if p] + [h["project"] for h in held])

    def over_share(t):  # when busy, a project's share is half the limit (rounded up); not checked for calls from a bot home or for the focused bot
        p = t["project"]
        if not cap or not busy or p == "-" or p.startswith("bot:") or (s["preset"] == "focus" and s["focus"] and bot_of(p, s["projects"]) == s["focus"]):
            return False
        return uses[p] >= (cap + 1) // 2

    if cap and used >= cap:
        return f"WAIT_COUNT {used}", held
    if over_share(me):
        return f"WAIT_PROJ {uses[me['project']]}", held
    line = order([t for t in tickets if t["kind"] == me["kind"] and not over_share(t)] + [me], s, now, last_ok)
    ahead = line.index(me)
    if ahead and (cap or me["kind"] not in SEATS):  # screen tests on an idle Mac are not short of slots, so they do not queue
        return f"WAIT_TURN {ahead} {line[0]['project']}", held
    if me["kind"] in SEATS:
        new = {"t": now, "kind": me["kind"], "project": me["project"], "seen": ids, **me.get("owner", {})}
        if session:
            new["session"] = session
            if claim:  # gate.sh starts its command as soon as it gets the slot. Another gate of the session taking it over would start two on one slot.
                new["claimed"] = True
        held = held + [new]
    return "OK", held


def judge(kind, project, pid, since, now, cap, busy):
    s = parse_settings(read(SETTINGS))
    now = int(now)
    os.makedirs(QUEUE, exist_ok=True)
    ids = sys.stdin.read().split()
    me = {"pid": int(pid), "kind": kind, "project": project, "since": int(since), "est": estimate()}
    if os.environ.get("TICKET_OWNER", "").isdigit():  # pid of quick.py; it ends with the command, so the reservation can be released at once
        me["owner"] = {"owner": int(os.environ["TICKET_OWNER"])}
    me["session"] = os.environ.get("CLAUDE_CODE_SESSION_ID") or None  # always present in Claude's Bash
    me["claim"] = os.environ.get("TICKET_CLAIM") == "1"
    procs = processes(me["pid"])
    tickets = read_tickets(me["pid"], now, procs)
    held = read_held() if kind in SEATS else []
    result, mine = decide(me, tickets, [h for h in held if h["kind"] == kind], ids, projects_of(ids), s, now,
                          read_last_ok(kind) if s["preset"] == "rotate" else {}, int(cap), busy == "1", quick_parents(ids, procs))
    if kind in SEATS:
        new = [h for h in held if h["kind"] != kind and 0 <= now - h["t"] <= HOLD] + mine
        if new != held:
            write(HELD, new)
    if result == "OK":  # we have the slot: leave the queue before releasing the lock
        try:
            os.unlink(os.path.join(QUEUE, f"{me['pid']}.json"))
        except OSError:
            pass
    print(result)


def put(kind, project, pid, since, now, reason):
    if os.getppid() == 1:  # the calling check.sh is already dead; do not recreate a removed ticket
        return
    os.makedirs(QUEUE, exist_ok=True)
    path = os.path.join(QUEUE, f"{int(pid)}.json")
    write(path, {"version": 1, "pid": int(pid), "kind": kind, "project": project, "since": int(since), "est": estimate(), "reason": reason})
    os.utime(path, (int(now), int(now)))
    if os.getppid() == 1:  # it died while we were writing
        os.unlink(path)
        return
    try:
        read_tickets(int(pid), int(now), processes(int(pid)))  # the current way does not read tickets when deciding, so dead tickets are cleared here
    except Exception:
        pass


def keep(now):
    """Moves the time of this session's gate reservations of the TICKET_KEEP kinds (command not started yet) to now.
    Call it inside the lock."""
    now, session = int(now), os.environ.get("CLAUDE_CODE_SESSION_ID")
    kinds = os.environ.get("TICKET_KEEP", "").split(",")
    if not session:
        return
    held = read_held()
    new = [{**h, "t": now} if h["kind"] in kinds and h.get("session") == session and h.get("claimed") and 0 <= now - h["t"] <= HOLD else h for h in held]
    if new != held:
        write(HELD, new)


def lock():
    import fcntl
    end = time.monotonic() + LOCK_WAIT
    while True:
        try:
            return fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if time.monotonic() >= end:
                sys.exit(1)
            time.sleep(0.1)


def sim_limit():
    """10 seconds. MAC_LOAD_SIMCTL_TIMEOUT (a whole number from 1 to 10) can only make it shorter; anything else means 10."""
    v = os.environ.get("MAC_LOAD_SIMCTL_TIMEOUT", "")
    return int(v) if re.fullmatch(r"[1-9]|10", v) else SIM_LIMIT


def descendants(pid):
    """pids below pid, read before anything is killed (afterwards the children belong to launchd). Empty if ps does not answer."""
    try:
        rows = subprocess.run(["/bin/ps", "-Ao", "pid=,ppid="], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5).stdout.splitlines()
    except (OSError, subprocess.SubprocessError):
        return []
    kids = collections.defaultdict(list)
    for row in rows:
        cols = row.split()
        if len(cols) == 2 and cols[0].isdigit() and cols[1].isdigit():
            kids[int(cols[1])].append(int(cols[0]))
    out, todo = [], [pid]
    while todo:
        for k in kids.get(todo.pop(), ()):
            if k not in out and k != pid:
                out.append(k)
                todo.append(k)
    return out


def kill_tree(p):
    """Kills simctl's process group and every descendant, also the ones that left the group. p must not have been reaped yet."""
    below = descendants(p.pid)
    for kill, target in [(os.killpg, p.pid)] + [(os.kill, k) for k in below]:
        try:
            kill(target, signal.SIGKILL)
        except OSError:
            pass


def read_simctl(limit):
    """(the (Booted) lines as bytes, status). status: ok, timeout, or fail (could not start, exit code not 0, too much output)."""
    st = {"busy": True, "sig": 0}   # busy: a signal only leaves a note, it never raises (while starting simctl and while cleaning up)
    def stop(signum, _frame):
        st["sig"] = st["sig"] or signum
        if not st["busy"]:
            st["busy"] = True   # from now on every further signal only leaves a note
            sys.exit(128 + signum)   # the finally below kills the tree
    # a signal the caller ignores on purpose (nohup, a background job) stays ignored
    old = {s: signal.signal(s, stop) for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP) if signal.getsignal(s) != signal.SIG_IGN}
    p, buf, status, began = None, b"", "ok", time.time()
    try:
        # its own session: the hung child (xcodebuild -runFirstLaunch) is in the same group, so it can be killed with it
        p = subprocess.Popen(["xcrun", "simctl", "list", "devices", "booted"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             start_new_session=True, close_fds=True)
        st["busy"] = False
        if st["sig"]:
            sys.exit(128 + st["sig"])
        fd = p.stdout.fileno()
        end = time.monotonic() + limit
        while status == "ok":
            left = end - time.monotonic()
            if left <= 0:
                status = "timeout"
            elif select.select([fd], [], [], min(left, 0.2))[0]:
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                buf += chunk
                if len(buf) > SIM_MAX_OUT:
                    status = "fail"
            elif p.poll() is not None:   # it ended but something it started still holds the pipe: take what is there
                while select.select([fd], [], [], 0)[0]:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    buf += chunk
                    if len(buf) > SIM_MAX_OUT:
                        status = "fail"
                        break
                break
        if status == "ok":
            try:
                code = p.wait(timeout=max(end - time.monotonic(), 0.01))
            except subprocess.TimeoutExpired:
                status = "timeout"
            else:
                status = "ok" if code == 0 else "fail"
        st["busy"] = True   # (also when the body ends normally: nothing may raise between here and the cleanup)
    except OSError:   # xcrun could not be started, or the pipe broke
        status = "fail"
    finally:
        st["busy"] = True   # a second signal must not stop the cleanup half way
        if p is not None:
            if p.poll() is None:
                kill_tree(p)
                try:
                    p.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            else:
                # simctl itself has ended (and was collected by poll). Whatever it started is still in its group: the group number is not
                # reused while a member is left. Without a member this does nothing.
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except OSError:
                    pass
            p.stdout.close()
            try:   # a stuck `xcodebuild -runFirstLaunch` that left the group or lost its parent (launchd has it now) is not reached by the kills above
                sweep_first_launch(began)
            except Exception:   # nothing here may stop the count
                pass
        for sig, h in old.items():
            signal.signal(sig, h)
    if st["sig"]:
        sys.exit(128 + st["sig"])   # stopped while cleaning up: the cleanup is done, now stop
    if status != "ok":
        return [], status
    return [l for l in buf.split(b"\n") if b"(Booted)" in l], "ok"


def last_timeout():
    """When simctl last timed out (epoch seconds), 0 if never or unreadable. Never raises."""
    try:
        with open(SIM_DOWN) as f:
            return int(f.read(32).strip())
    except (OSError, ValueError):
        return 0


def sim_log(limit, now, before):
    """The human line in gate.log: at most one a minute (before = the time of the timeout before this one) and only while the file is under 256KB.
    Never raises."""
    try:
        if 0 <= now - before < SIM_BACKOFF:
            return
        if os.path.exists(GATE_LOG) and os.path.getsize(GATE_LOG) > GATE_LOG_MAX:
            return
        with open(GATE_LOG, "a") as f:
            f.write(f"{now} SIMCTL_TIMEOUT simctl timed out after {limit}s, simulators counted as 0\n")
    except OSError:
        pass


def sim_down(limit):
    """Remembers the timeout in queue/.simctl-timeout (so the next minute does not start simctl again) and writes the gate.log line. Never raises."""
    now = int(time.time())
    before = last_timeout()
    tmp = f"{SIM_DOWN}.{os.getpid()}"
    try:
        os.makedirs(QUEUE, exist_ok=True)
        with open(tmp, "w") as f:
            f.write(f"{now}\n")
        os.replace(tmp, SIM_DOWN)
    except OSError:
        try:
            os.unlink(tmp)   # no half-written file left behind
        except OSError:
            pass
    sim_log(limit, now, before)


# ---- Xcode first launch, stuck `xcodebuild -runFirstLaunch` processes and the Slack alert ------------------------------------------------
# After an Xcode update every `xcrun simctl` starts an `xcodebuild -runFirstLaunch` that waits for an admin password for ever, and each one
# queues on authd. So simctl is not started at all until `xcodebuild -checkFirstLaunchStatus` (which does not prompt) says 0.
XCODE_LIMIT = 10     # seconds the status check may take (it answers at once; a cold start of a busy Mac may take a few seconds)
XCODE_CACHE = 60     # seconds an answer is kept (queue/.xcode-status)
XCODE_CACHE_UNKNOWN = 20   # ... but an unknown exit code is asked again sooner (one that hung or died is kept the full 60 s: each hang costs a caller up to 23 s)
XCODE_NOT_DONE = 69  # the exit code of `xcodebuild -checkFirstLaunchStatus` while the first-launch tasks are not done (EX_UNAVAILABLE)
FLOOD_MAX = 20       # more of this user's `xcodebuild -runFirstLaunch` than this are waiting: kill them and alert
FLOOD_EVERY = 60     # seconds between two looks of the watchdog (queue/.flood-watch)
FLOOD_EPISODE = 3600 # an alert of the watchdog is not repeated for this long
ALERT_RETRY = 300    # seconds before a post that failed (refused at once, so it cannot have been made) is tried again
ALERT_UNSURE = 3600  # ... and before one that timed out (it may have been made) is tried again
LOG_EVERY = 3600     # seconds between two gate.log lines of one lasting episode (gate.log stops growing at 256KB, so it must not fill up)
ALERT_CONF = os.path.join(HERE, "alert.json")   # {"place": "<Slack channel ref>", "mention": "<@USERID>"}: not in the repository, written at install time


def qpath(name):
    return os.path.join(QUEUE, name)


def write_atomic(path, text):
    """True if written. Renamed into place, so a reader never sees half a file. Never raises."""
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(tmp, "w") as f:
            f.write(text)
        os.replace(tmp, path)
        return True
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False


def read_small(path):
    try:
        with open(path) as f:
            return f.read(256)
    except (OSError, ValueError):
        return ""


def gate_log(line):
    """One line in gate.log, only while the file is under 256KB. Never raises."""
    try:
        if os.path.exists(GATE_LOG) and os.path.getsize(GATE_LOG) > GATE_LOG_MAX:
            return
        with open(GATE_LOG, "a") as f:
            f.write(f"{int(time.time())} {line}\n")
    except OSError:
        pass


def _raise_signal(signum, _frame):
    raise SystemExit(128 + signum)


def run_limited(argv, limit):
    """Runs a command with a time limit and returns (exit code, "ok"), (None, "timeout"), (None, "missing": there is no such program) or
    (None, "fail": could not start for another reason, for example too many processes).
    Everything it started is killed when it times out, ends oddly or this process is stopped by a signal. Output is dropped."""
    old = {s: signal.signal(s, _raise_signal) for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP) if signal.getsignal(s) != signal.SIG_IGN}
    p = None
    try:
        p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
        try:
            return p.wait(timeout=limit), "ok"
        except subprocess.TimeoutExpired:
            return None, "timeout"
    except FileNotFoundError:
        return None, "missing"
    except OSError:
        return None, "fail"
    finally:
        for sig in old:
            signal.signal(sig, signal.SIG_IGN)   # a second signal must not stop the cleanup
        if p is not None:
            if p.poll() is None:
                kill_tree(p)
                try:
                    p.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            else:
                try:
                    os.killpg(p.pid, signal.SIGKILL)   # whatever it left in its group
                except OSError:
                    pass
        for sig, h in old.items():
            signal.signal(sig, h)


def etime_seconds(text):
    """ps etime ([[dd-]hh:]mm:ss) in seconds, None if it is not that."""
    m = re.fullmatch(r"(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)", text)
    if not m:
        return None
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + s


def first_launch_rows(text, uid):
    """[(pid, age in seconds, command)] of the processes in `ps -Ao pid=,uid=,etime=,command=` that belong to uid and are an
    `xcodebuild -runFirstLaunch`: chosen by argv, never by a name search. The executable (first word) is `xcodebuild` or a path ending in
    `/xcodebuild`, and one of the arguments is exactly `-runFirstLaunch`. (`sudo xcodebuild -runFirstLaunch` belongs to root and is not
    chosen; neither is `-checkFirstLaunchStatus`, a shell that only mentions the words, loginwindow, WindowServer, SecurityAgent or authd.)"""
    out = []
    for row in text.splitlines():
        cols = row.split(None, 3)
        if len(cols) < 4 or not cols[0].isdigit() or cols[1] != str(uid):
            continue
        age = etime_seconds(cols[2])
        words = cols[3].split()
        exe = words[0] if words else ""
        if age is not None and (exe == "xcodebuild" or exe.endswith("/xcodebuild")) and "-runFirstLaunch" in words[1:]:
            out.append((int(cols[0]), age, cols[3]))
    return out


def ps_text(timeout=10):
    """The process list that first_launch_rows reads, None if ps does not answer. Looked up on PATH (so that a test can put a fake first)."""
    try:
        r = subprocess.run(["ps", "-Ao", "pid=,uid=,etime=,command="], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None


def terminate_first_launch(rows, wait=3.0, ps_timeout=10):
    """SIGTERM to each, a short wait, then SIGKILL to the ones that are still the same process (same command, not younger than before:
    a pid may have been reused). Returns how many were signalled."""
    for pid, _age, _cmd in rows:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    end = time.monotonic() + wait
    left = rows
    while left and time.monotonic() < end:
        time.sleep(0.1)
        left = [r for r in left if _exists(r[0])]
    if left:   # (one ps for all of them: with a thousand waiting, a ps for each would take minutes)
        text = ps_text(ps_timeout)
        now_rows = {pid: (age, cmd) for pid, age, cmd in first_launch_rows(text, os.getuid())} if text is not None else {}
        for pid, age, cmd in left:
            if pid in now_rows and now_rows[pid][1] == cmd and now_rows[pid][0] >= age:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
    return len(rows)


def _exists(pid):
    """False once the pid is gone (or belongs to somebody else now). A zombie still counts: the ps look before SIGKILL does not list it."""
    try:
        os.kill(pid, 0)
    except PermissionError:
        return False
    except OSError:
        return False
    return True


def sweep_first_launch(since):
    """After simctl: kills this user's `xcodebuild -runFirstLaunch` that started after `since` (epoch seconds) and are still there: the ones
    that left simctl's process group, or lost their parent and were taken over by launchd, are not reached by the kill of the tree. One that
    started before `since` (more than 2 seconds before: ps counts whole seconds) is somebody else's and stays."""
    text = ps_text(3)   # this is on the way of every check: a ps that does not answer must not hold it up for long
    if text is None:
        return 0
    limit = int(time.time() - since) + 2
    return terminate_first_launch([r for r in first_launch_rows(text, os.getuid()) if r[1] <= limit], 1.0, 2)


# ---- alerts: one post per episode -------------------------------------------------------------------------------------------------------
# queue/.alert-<kind> holds "<state> <time of the last try> <time the episode started> <detail>"; state is pending (made, not tried yet), posted, failed
# (refused at once) or unsure (being posted right now, or the post timed out: it may have been made);
# detail is the number the text names (the exit code of the status check, or how many processes were terminated).
# Only the one that creates the file (O_EXCL) starts an episode, and only a sender holding queue/.alert-<kind>.lock writes the state after that,
# so two checks that see the same trouble at once leave one post. The post is made by a separate process (`ticket.py alert-send`), detached: the
# caller never waits for Slack, and what it started cannot hold the caller's pipes.
def read_alert(kind):
    """(state, time of last try, start, detail) or None if there is no episode. A file that cannot be read counts as a failed try long ago
    (its detail, 0, is not used: the sender takes the detail from its arguments). A file that is there but cannot be opened counts as posted."""
    try:
        with open(qpath(f".alert-{kind}"), errors="replace") as f:
            text = f.read(256)
    except FileNotFoundError:
        return None
    except (OSError, ValueError):   # it is there but cannot be read (a folder, no rights): we could not write it either, so a post could repeat on every call
        return ("posted", int(time.time()), int(time.time()), "0")
    p = text.split()
    if len(p) == 4 and p[0] in ("pending", "posted", "failed", "unsure") and p[1].isdigit() and p[2].isdigit() and p[3].isdigit():
        return (p[0], int(p[1]), int(p[2]), p[3])
    return ("failed", 0, int(time.time()), "0")   # (unreadable: a failed try long ago, in an episode that has just begun)


def alert_clear(kind, min_age=0):
    """The trouble is over: the next one is a new episode. An episode younger than min_age seconds stays. Done while no sender is working (it would
    write its answer into the next episode): if one is, it is left for the next call."""
    st = read_alert(kind)
    if st is None or int(time.time()) - st[2] < min_age:
        return
    import fcntl
    try:
        with open(qpath(f".alert-{kind}.lock"), "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            st = read_alert(kind)   # (it may be another episode by now)
            if st is None or int(time.time()) - st[2] < min_age:
                return
            for name in (f".alert-{kind}-logged", f".alert-{kind}"):   # the stamp first: a new episode between the two keeps its own
                try:
                    os.unlink(qpath(name))
                except OSError:
                    pass
    except (OSError, BlockingIOError):
        pass


def start_sender(kind, detail):
    """Detached: its own session, no inherited pipes (the caller reads our output through a pipe and must not wait for it). Never raises."""
    try:
        subprocess.Popen([sys.executable, os.path.abspath(__file__), "alert-send", kind, str(detail)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
    except OSError:
        pass


def alert_raise(kind, detail, log_line):
    """The trouble is there. First time of an episode: write the state, one gate.log line and start the post. Later: at most one gate.log line
    every LOG_EVERY seconds, and a post that failed is tried again after ALERT_RETRY seconds (one that was cut short or timed out after ALERT_UNSURE)."""
    now = int(time.time())
    st = read_alert(kind)
    if st is None:
        # the file is written complete and then linked into place: link() fails if one exists (exactly one starts the episode), and nobody ever
        # sees an empty file (where hard links do not work, see below, a reader may see it empty for a moment)
        tmp = qpath(f".alert-{kind}.{os.getpid()}.new")
        try:
            os.makedirs(QUEUE, exist_ok=True)
            with open(tmp, "w") as f:
                f.write(f"pending {now} {now} {detail}\n")
            try:
                os.link(tmp, qpath(f".alert-{kind}"))
            except FileExistsError:
                return   # somebody else just started this episode
            except OSError:   # no hard links on this disk: create it exclusively and write into it (a reader may see it empty for a moment: that counts as garbage, see read_alert)
                fd = os.open(qpath(f".alert-{kind}"), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
                try:
                    with os.fdopen(fd, "w") as f:
                        f.write(f"pending {now} {now} {detail}\n")
                except OSError:   # (a full disk): no empty file left behind, or every call would start a sender for it
                    os.unlink(qpath(f".alert-{kind}"))
                    raise
        except FileExistsError:
            return
        except OSError:
            return   # queue/ cannot be written: no memory of the episode, so neither a post nor a gate.log line (it would come on every call)
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        write_atomic(qpath(f".alert-{kind}-logged"), f"{now}\n")
        gate_log(log_line)
        start_sender(kind, detail)
        return
    state, tried = st[0], st[1]
    try:   # no stamp yet: the check that began this episode is just writing it (it logs), so the others stay quiet
        logged = int(read_small(qpath(f".alert-{kind}-logged")).strip())
    except ValueError:
        logged = now
    if not 0 <= now - logged < LOG_EVERY:
        write_atomic(qpath(f".alert-{kind}-logged"), f"{now}\n")
        gate_log(log_line)
    if state != "posted" and not 0 <= now - tried < (ALERT_UNSURE if state == "unsure" else ALERT_RETRY):
        start_sender(kind, detail)


def orca_command():
    """The Orca CLI: on PATH, else where the Orca app keeps it. None if there is none."""
    found = shutil.which("orca")
    if found:
        return found
    for cand in (os.environ.get("ORCA_CLI_COMMAND", ""), "/Applications/Orca.app/Contents/Resources/bin/orca"):
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


def alert_text(kind, detail, mention):
    if kind == "xcode":
        return (f"**Xcode needs one setup step: simulators are not being checked**\n{mention} Xcode was updated and its first-launch tasks are not done "
                f"(`xcodebuild -checkFirstLaunchStatus` exit {detail}). Please run `sudo xcodebuild -runFirstLaunch` in a terminal (it asks for the admin password).\n"
                "Until then the Mac load check does not call simctl at all and counts simulators as 0 (`SIM=?` in its output). Posted once; it stays quiet "
                "until the status has been fine and breaks again.")
    return (f"**{detail} stuck `xcodebuild -runFirstLaunch` processes were cleaned up**\n{mention} More than {FLOOD_MAX} of them were waiting for an admin password "
            "(each one queues on authd and can block the lock screen). They were terminated. Please run `sudo xcodebuild -runFirstLaunch` in a terminal; "
            "that is the step Xcode is waiting for.")


def alert_send(kind, detail="0"):
    """Posts the alert with the Orca CLI (`orca slack post`), which only works from a bot's chat or automation run: from anywhere else it
    refuses at once and the state becomes failed, to be tried again later (from a call that does run in a bot) after ALERT_RETRY seconds.
    alert.json (not in the repository) names the channel and the mention; without it nothing is posted."""
    import fcntl
    lock = None
    try:
        os.makedirs(QUEUE, exist_ok=True)
        lock = open(qpath(f".alert-{kind}.lock"), "a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (OSError, BlockingIOError):
        if lock is not None:
            lock.close()
        return   # another sender is working
    try:
        _alert_send(kind, detail)
    finally:
        lock.close()   # (a process that ends closes it anyway; a test that calls this in its own process does not)


def _alert_send(kind, detail):
    """The part of alert_send that runs with the lock held."""
    st = read_alert(kind)
    now = int(time.time())
    if st is None or st[0] == "posted" or (st[0] in ("failed", "unsure") and 0 <= now - st[1] < (ALERT_UNSURE if st[0] == "unsure" else ALERT_RETRY)):
        return
    start, first_try = st[2], st[0] == "pending"
    detail = detail if detail.isdigit() and int(detail) > 0 else st[3]
    def done(state, why):
        if read_alert(kind) is not None:   # (the episode may have ended meanwhile: do not bring it back)
            write_atomic(qpath(f".alert-{kind}"), f"{state} {int(time.time())} {start} {detail}\n")
        if why and (state == "posted" or first_try):   # the same failure every 5 minutes must not fill gate.log
            gate_log(why)
    try:
        with open(ALERT_CONF) as f:
            conf = json.load(f)
        place, mention = conf["place"], conf["mention"]
        if not (isinstance(place, str) and isinstance(mention, str) and place.strip() and mention.strip()):
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        return done("failed", f"ALERT_NOT_SENT {kind}: no usable alert.json next to ticket.py (place and mention), nothing posted")
    orca = orca_command()
    if orca is None:
        return done("failed", f"ALERT_NOT_SENT {kind}: no orca command found, nothing posted")
    # the try is written first, as "unsure" (it may be posted when this process is killed in the middle): if it cannot be written the answer could not be
    # either, and the post would repeat on every call
    if not write_atomic(qpath(f".alert-{kind}"), f"unsure {int(time.time())} {start} {detail}\n"):
        return
    text = qpath(f".alert-{kind}.txt")
    if not write_atomic(text, alert_text(kind, detail, mention) + "\n"):
        return done("failed", f"ALERT_NOT_SENT {kind}: could not write the text")
    began = time.time()
    rc, how = run_limited([orca, "slack", "post", place, "--text-file", text], 30)
    try:
        os.unlink(text)
    except OSError:
        pass
    if how == "ok" and rc == 0:
        return done("posted", f"ALERT_POSTED {kind}")
    if how == "timeout" or (how == "ok" and time.time() - began >= 10):   # slow: it may have been posted anyway, so not again for an hour
        return done("unsure", f"ALERT_NOT_SENT {kind}: orca slack post {'timed out' if how == 'timeout' else f'exited {rc} after a long time'}, it may have been posted, tries again in {ALERT_UNSURE // 3600} hour")
    return done("failed", f"ALERT_NOT_SENT {kind}: orca slack post {f'exited {rc}' if how == 'ok' else 'could not start'}, tries again in {ALERT_RETRY // 60} minutes")


# ---- the Xcode first-launch gate ---------------------------------------------------------------------------------------------------------
def xcode_status(now):
    """Exit code of `xcodebuild -checkFirstLaunchStatus`: 0 done, XCODE_NOT_DONE (69) not done, any other number above 0 something else, -1 it timed
    out, died or could not be started, None there is no xcodebuild program at all (simctl will not work either, and says so at once).
    Kept for XCODE_CACHE seconds (XCODE_CACHE_UNKNOWN for any other exit code) in queue/.xcode-status. If the check did not
    answer (it hung and was killed), a stuck `xcodebuild -runFirstLaunch` it may have left is looked for, as after simctl."""
    try:
        when, rc = read_small(qpath(".xcode-status")).split()
        when, rc = int(when), int(rc)
        if 0 <= now - when < (XCODE_CACHE if rc in (0, XCODE_NOT_DONE, -1) else XCODE_CACHE_UNKNOWN):
            return rc
    except ValueError:
        pass
    began = time.time()
    rc, how = run_limited(["xcodebuild", "-checkFirstLaunchStatus"], XCODE_LIMIT)
    if how == "missing":
        return None
    if how == "timeout":   # (a check that answered leaves nothing behind; sweeping then could kill a `xcodebuild -runFirstLaunch` you just started by hand)
        try:
            sweep_first_launch(began)
        except Exception:
            pass
    rc = rc if how == "ok" and rc is not None and rc >= 0 else -1
    write_atomic(qpath(".xcode-status"), f"{int(time.time())} {rc}\n")
    return rc


def xcode_gate():
    """0: go on and ask simctl. 5: first launch is not done (simctl is not started). 6: the status check hung, died or said something else
    (not started either)."""
    now = int(time.time())
    rc = xcode_status(now)
    if rc is None:
        return 0
    if rc == 0:
        alert_clear("xcode")
        alert_clear("flood", FLOOD_EPISODE)   # the watchdog's alert is also over once Xcode is fine (but not sooner than an hour after it)
        return 0
    if rc == XCODE_NOT_DONE:
        alert_raise("xcode", rc, f"XCODE_FIRST_LAUNCH_NOT_DONE xcodebuild -checkFirstLaunchStatus exit {rc}, simctl not started, simulators counted as 0")
        return 5
    if not 0 <= now - last_status_log() < LOG_EVERY:
        write_atomic(qpath(".xcode-status-logged"), f"{now}\n")
        what = "did not answer in time or died" if rc < 0 else f"exited {rc}, not the {XCODE_NOT_DONE} of an unfinished first launch"
        gate_log(f"XCODE_STATUS_UNKNOWN xcodebuild -checkFirstLaunchStatus {what}, simctl not started, simulators counted as 0")
    return 6


def last_status_log():
    try:
        return int(read_small(qpath(".xcode-status-logged")).strip())
    except ValueError:
        return 0


def watch():
    """The watchdog, called by check.sh in the background after a decision and at most once a minute (queue/.flood-watch): more than FLOOD_MAX
    `xcodebuild -runFirstLaunch` of this user are waiting → terminate them (SIGTERM, then SIGKILL for the ones that stay) and alert once."""
    now = int(time.time())
    try:
        last = int(read_small(qpath(".flood-watch")).strip())
    except ValueError:
        last = 0
    if 0 <= now - last < FLOOD_EVERY:
        return
    write_atomic(qpath(".flood-watch"), f"{now}\n")
    text = ps_text()
    if text is None:
        return
    rows = first_launch_rows(text, os.getuid())
    if len(rows) > FLOOD_MAX:
        n = terminate_first_launch(rows)
        alert_raise("flood", n, f"XCODE_FLOOD {n} xcodebuild -runFirstLaunch processes of this user were waiting (more than {FLOOD_MAX}), terminated")



def simctl_booted():
    limit = sim_limit()
    # first launch of Xcode not done: every simctl would start another stuck `xcodebuild -runFirstLaunch`. 5 = not done, 6 = the check hung. Nothing printed.
    try:
        why = xcode_gate()
    except Exception as e:   # a fault in the gate must not turn into a simctl call
        gate_log(f"XCODE_GATE_ERROR {type(e).__name__}, simctl not started, simulators counted as 0")
        why = 6
    if why:
        sys.exit(why)
    # simctl timed out a moment ago: do not start another one (and another 10 seconds) for every caller.
    if 0 <= int(time.time()) - last_timeout() < SIM_BACKOFF:
        sys.exit(4)
    lines, status = read_simctl(limit)
    if status == "timeout":
        sim_down(limit)
        sys.exit(4)
    sys.stdout.buffer.write(b"".join(l + b"\n" for l in lines))
    sys.stdout.buffer.flush()


def conf():
    try:
        s = parse_settings(read(SETTINGS))
    except (OSError, ValueError) as e:
        print(e)
        sys.exit(3 if isinstance(e, ValueError) else 1)  # check.sh reads again later what could not be read (1)
    c = caps(s, limits_text())
    print(s["preset"], c["emulator"], c["build"], s["quick"])


if __name__ == "__main__":
    {"conf": conf, "lock": lock, "put": put, "judge": judge, "keep": keep, "simctl-booted": simctl_booted, "watch": watch, "alert-send": alert_send}[sys.argv[1]](*sys.argv[2:])
