#!/usr/bin/env python3
# settings-version: 1
"""Adjusts the Mac's resource limits automatically.

Looks at the log check.sh leaves (history.log) and the Mac's current state, and raises or lowers the limits
in limits.env by one. Load is measured as "CPU used by work that does not yield" (fg in check.sh), so that
long low-priority work raising the total load does not cut the limits.
- Tight (load > core count with fg >= half the cores, free memory < 20%, or at least half the log is WAIT_LOAD) and
emulators or builds were actually running → lower the limit of the running kind by 1 (at least 1).
- Relaxed (fg now and in the log below half the cores, free memory >= 40%, no WAIT_LOAD) and something waited
because of a count limit → raise that limit by 1 (at most 4 emulators, 5 builds).
With a settings.json, the numbers set there are the maximum. If auto is false nothing changes. A lowered value is
written together with SET_* (the number set at that time), so that it is dropped once the set number changes
(see caps in ticket.py). A missing or broken file leaves the old behaviour.
On a change it writes one line to changes.log and exits 0, otherwise exits 1 (an hourly job, if there is one,
reports only the changes).
Usage: autoscale.py [--dry-run] | --if-due <seconds> | --selftest
check.sh calls --if-due after a decision. On a Mac with an hourly job the due time never passes.
"""
import os, re, subprocess, sys, time
sys.dont_write_bytecode = True  # leave no __pycache__ in the shared folder
try:
    import ticket
except Exception as e:
    ticket = None
    print(f"NOTE could not load ticket.py, adjusting without settings: {e}", file=sys.stderr)

HERE = os.path.dirname(os.path.abspath(__file__))
LIMITS, HISTORY = os.path.join(HERE, "limits.env"), os.path.join(HERE, "history.log")
CHANGES, LAST = os.path.join(HERE, "changes.log"), os.path.join(HERE, ".autoscale-last")
LOCK = os.path.join(HERE, ".autoscale.lock")
BOUNDS = {"MAX_EMU": (1, 4), "MAX_BUILD": (1, 5)}
UNREAD = {"emulator": 2, "build": 3}  # default slot counts when cores or memory cannot be read (the original values)


def default_slots(cores, mem_gb):
    """Default slot counts of this Mac. Builds = cores / 5 rounded, 1 to 5. Emulators = memory (GB) / 16 rounded down, 1 to 4.
    A value that could not be read (0, negative, not a number) uses UNREAD for that one only. The same formula as
    defaultSlots in src/schedule.ts, tested with the same cases (slot_cases.json). check.sh uses it too."""
    def readable(n):
        return isinstance(n, (int, float)) and n == n and 0 < n < float("inf")
    emulator = min(4, max(1, int(mem_gb // 16))) if readable(mem_gb) else UNREAD["emulator"]
    build = min(5, max(1, int((2 * cores + 5) // 10))) if readable(cores) else UNREAD["build"]
    return {"emulator": emulator, "build": build}


def sysctl_number(name):
    try:
        text = subprocess.check_output(["sysctl", "-n", name], text=True, stderr=subprocess.DEVNULL, timeout=10).strip()
        return int(text) if re.fullmatch(r"[0-9]{1,18}", text) else 0
    except (OSError, subprocess.SubprocessError):
        return 0


def machine_defaults():
    """This Mac's default slot counts under the names used in limits.env: the start values without settings or limits.env."""
    d = default_slots(sysctl_number("hw.ncpu"), sysctl_number("hw.memsize") / 2**30)
    return {"MAX_EMU": d["emulator"], "MAX_BUILD": d["build"]}


def decide(limits, cores, load15, fg, memfree, samples, bounds=BOUNDS):
    """samples: [(kind, result, fg, emu, build)]. Returns the new limits and the reason."""
    new, why = dict(limits), []
    over = sum(1 for s in samples if s[1] == "WAIT_LOAD")
    emu_used = any(s[3] > 0 for s in samples)
    build_used = any(s[4] > 0 for s in samples)
    tight = (load15 > cores and fg >= cores / 2) or memfree < 20 or (len(samples) >= 3 and over * 2 >= len(samples))
    roomy = max([s[2] for s in samples] + [fg]) < cores / 2 and memfree >= 40 and not over
    if tight:
        for key, used in (("MAX_EMU", emu_used), ("MAX_BUILD", build_used)):
            if used and new[key] > bounds[key][0]:
                new[key] -= 1
        why.append(f"tight: CPU used by work that does not yield {fg:.0f} cores (of {cores}), 15-minute load average {load15:.0f}, free memory {memfree}%, {over} of {len(samples)} records over the load limit")
    elif roomy:
        for key, kind in (("MAX_EMU", "emulator"), ("MAX_BUILD", "build")):
            if any(s[0] == kind and s[1] == "WAIT_COUNT" for s in samples) and new[key] < bounds[key][1]:
                new[key] += 1
        why.append(f"roomy: CPU used by work that does not yield {fg:.0f} cores (of {cores}), 15-minute load average {load15:.0f}, free memory {memfree}%, something waited because of the count limit")
    return new, "; ".join(why)


def read_limits():
    lim = machine_defaults()
    if os.path.exists(LIMITS):
        for k, v in re.findall(r"^(MAX_\w+)=(\d+)", open(LIMITS).read(), re.M):
            if k in lim:
                lim[k] = int(v)
    return lim


def read_samples(since):
    """--wait used to log one line every 5 minutes. Presets that check every 20 seconds also log when the reason changes,
    so count one line per 5 minutes for each waiter (pid).
    WAIT_COUNT is the evidence for raising slots, so count it once per 5 minutes even right after another reason.
    WAIT_TURN means a slot is free but it is not this one's turn, so it does not take part in sizing."""
    out, counted = [], {}
    if os.path.exists(HISTORY):
        for line in open(HISTORY, errors="replace"):
            p = line.split()
            try:  # if one broken line stopped the adjustment, every check.sh call would try it again
                when, fg, emu, build = int(p[0]), float(p[6]), int(p[4]), int(p[5])
            except (ValueError, IndexError):  # also skip old lines without the 7th column (fg)
                continue
            if when >= since:
                if p[2] == "WAIT_TURN":
                    continue
                if len(p) == 9 and p[1] != "quick" and p[2].startswith("WAIT"):
                    who, full = (p[1], p[8]), p[2] == "WAIT_COUNT"
                    if when - counted.get((who, full), 0) < 290:
                        continue
                    if when - counted.get((who, False), 0) >= 290:
                        counted[who, False] = when
                    if full:
                        counted[who, True] = when
                out.append((p[1], p[2], fg, emu, build))
    return out


def current_fg():
    """Same count as check.sh: total CPU (in cores) of processes above PRI 20 or headless browsers."""
    total = 0.0
    for line in subprocess.check_output(["ps", "-Ao", "pri=,pcpu=,comm="], text=True, errors="replace").splitlines():
        pri, cpu, comm = line.split(None, 2)
        if int(pri) > 20 or re.search(r"headless_shell|chrome-headless|Chrome for Testing", comm):
            total += float(cpu)
    return total / 100


def last_run():
    """Time of the last adjustment. None if there is no record or it cannot be read."""
    try:
        with open(LAST) as f:
            return int(f.read())
    except (OSError, ValueError):
        return None


def stamp(now):
    tmp = f"{LAST}.{os.getpid()}.tmp"  # rename into place so a reader never sees an empty file
    with open(tmp, "w") as f:
        f.write(str(now))
    os.replace(tmp, LAST)


def if_due(seconds):
    """Called by check.sh. Adjusts only when `seconds` have passed since the last time. With no record, or one in the
    future, it only writes the current time."""
    now, last = int(time.time()), last_run()
    if last is None or last > now:
        stamp(now)
        return 1
    if now - last < seconds:
        return 1
    import fcntl
    with open(LOCK, "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 1  # someone else is adjusting
        last = last_run()  # someone may have finished just before we locked
        if last is None or int(time.time()) - last < seconds:
            return 1
        return main(False)


def main(dry):
    now = int(time.time())
    last = last_run()
    since = now - 3600 if last is None else last
    cores = int(subprocess.check_output(["sysctl", "-n", "hw.ncpu"]))
    load15 = float(subprocess.check_output(["sysctl", "-n", "vm.loadavg"]).split()[3])
    mp = subprocess.run(["memory_pressure", "-Q"], capture_output=True, text=True).stdout
    memfree = int(re.search(r"(\d+)%", mp).group(1))
    old, bounds, s = read_limits(), BOUNDS, ticket.settings() if ticket else None
    if s:
        c = ticket.caps(s, ticket.limits_text())
        old = {"MAX_EMU": c["emulator"], "MAX_BUILD": c["build"]}
        bounds = {"MAX_EMU": (1, s["emulator"]), "MAX_BUILD": (1, s["build"])}
    new, why = decide(old, cores, load15, current_fg(), memfree, read_samples(since), bounds)
    if s and not s["auto"]:
        new, why = old, "auto-adjust is off"
    msg = f"emulators {old['MAX_EMU']}→{new['MAX_EMU']}, builds {old['MAX_BUILD']}→{new['MAX_BUILD']} ({why})"
    if dry:
        print(("CHANGE " if new != old else "KEEP ") + msg)
        return 0
    stamp(now)
    text = "# Rewritten by autoscale.py. You can edit it by hand; the next adjustment starts from that value.\n" + "".join(f"{k}={v}\n" for k, v in new.items())
    if s:
        text = text.replace("You can edit it by hand; the next adjustment starts from that value.", "Change the slot counts in the panel (settings.json). SET_* is the number set at the time.") + f"SET_EMU={s['emulator']}\nSET_BUILD={s['build']}\n"
    # With settings, write the values even if unchanged. Otherwise changing a set number and back revives an old lowered value
    if new != old or (s and text != ticket.limits_text()):
        tmp = f"{LIMITS}.{os.getpid()}.new"  # right after the Mac wakes, the hourly job and --if-due can overlap
        with open(tmp, "w") as f:
            f.write(text)
        os.replace(tmp, LIMITS)
    if new == old:
        return 1
    with open(CHANGES, "a") as f:
        f.write(time.strftime("%Y-%m-%d %H:%M ") + msg + "\n")
    print("CHANGED " + msg)
    return 0


def selftest():
    base, low = {"MAX_EMU": 2, "MAX_BUILD": 3}, {"MAX_EMU": 1, "MAX_BUILD": 1}
    busy = [("build", "WAIT_LOAD", 12, 2, 3)] * 3
    assert decide(base, 16, 40, 12, 30, busy)[0] == {"MAX_EMU": 1, "MAX_BUILD": 2}
    assert decide(low, 16, 40, 12, 30, busy)[0] == low
    assert decide(base, 16, 40, 12, 30, [("build", "OK", 12, 0, 0)])[0] == base  # not lowered when another program is the cause
    wait = [("emulator", "WAIT_COUNT", 3, 2, 1), ("build", "OK", 4, 2, 1)]
    assert decide(base, 16, 4, 2, 50, wait)[0] == {"MAX_EMU": 3, "MAX_BUILD": 3}
    assert decide(base, 16, 40, 2, 50, wait)[0]["MAX_EMU"] == 3  # high load caused by yielding work still raises
    assert decide(base, 16, 40, 2, 15, wait)[0] == {"MAX_EMU": 1, "MAX_BUILD": 2}  # short on memory: lower
    assert decide({"MAX_EMU": 4, "MAX_BUILD": 3}, 16, 4, 2, 50, wait)[0]["MAX_EMU"] == 4
    assert decide(base, 16, 10, 9, 50, wait)[0] == base  # in between: unchanged
    assert decide(base, 16, 4, 2, 50, [])[0] == base  # nothing waited: not raised
    print("selftest OK")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
    elif "--if-due" in sys.argv:
        sys.exit(if_due(int(sys.argv[sys.argv.index("--if-due") + 1])))
    else:
        sys.exit(main("--dry-run" in sys.argv))
