#!/usr/bin/env python3
"""Claude Code PreToolUse hook: puts one gate.sh line in front of a Bash command that starts a build, an emulator or a screen test.

Run with /usr/bin/python3 -I -S. It cannot import neighbouring files, so it stands alone on the standard library.
The exit code is 0 whatever happens, and no permissionDecision is returned (that would skip the user's approval).
The original command is not changed by a single character. A command that cannot be parsed is left alone.
It runs for every Bash command, so it ends at once when there is no heavy word.
"""
import os, sys

WORDS = (b"gradle", b"xcodebuild", b"godot", b"emulator", b"simctl", b"playwright")
LONGEST = 100_000
MODES = ("auto", "bypassPermissions")
LOG_LIMIT = 256 * 1024
SEATS = ("emulator", "build", "test")  # order of the gate lines


class Unreadable(Exception):
    pass


# ── Splitting shell text ─────────────────────────────────────

class Word:
    def __init__(self):
        self.parts, self.literal, self.tilde = [], True, False

    def text(self):
        return "".join(self.parts)


def closing(s, i, opening, closer, depth=1):
    """Position right after the matching closer in s[i:]. Quoted text is not counted."""
    n = len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c in "'\"":
            j = s.find(c, i + 1)
            if j < 0:
                raise Unreadable
            i = j + 1
            continue
        if c == opening:
            depth += 1
        elif c == closer:
            depth -= 1
            if not depth:
                return i + 1
        i += 1
    raise Unreadable


def past_test(s, i):
    """Position right after the ]] that matches [[. Quoted text is not looked at."""
    n = len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c in "'\"":
            j = s.find(c, i + 1)
            if j < 0:
                raise Unreadable
            i = j + 1
            continue
        if s.startswith("]]", i) and s[i - 1] in " \t\n":
            return i + 2
        i += 1
    raise Unreadable


def dollar(s, i, word, out):
    """s[i] == '$'. Appends to the word and returns the next position. Commands inside $( ) are collected separately in out."""
    word.literal = False
    if s.startswith("$((", i):
        try:
            return closing(s, i + 3, "(", ")", 2)
        except Unreadable:
            pass
    if s.startswith("$(", i):
        return substitution(s, i + 2, out, ")")
    if s.startswith("${", i):
        j = closing(s, i + 2, "{", "}")
        word.parts.append(s[i:j])
        return j
    word.parts.append("$")
    return i + 1


def substitution(s, i, out, closer):
    out.append("(")
    i = scan(s, i, out, closer)
    out.append(")")
    return i


def double_quoted(s, i, word, out):
    n = len(s)
    while i < n:
        c = s[i]
        if c == '"':
            return i + 1
        if c == "\\" and i + 1 < n and s[i + 1] in '$`"\\\n':
            if s[i + 1] != "\n":
                word.parts.append(s[i + 1])
            i += 2
        elif c == "$":
            i = dollar(s, i, word, out)
        elif c == "`":
            word.literal = False
            i = substitution(s, i + 1, out, "`")
        else:
            word.parts.append(c)
            i += 1
    raise Unreadable


def delimiter(s, i):
    """The terminator word after << and the next position."""
    n, parts = len(s), []
    while i < n and s[i] in " \t":
        i += 1
    while i < n and s[i] not in " \t\n;&|<>()`":
        c = s[i]
        if c in "'\"":
            j = s.find(c, i + 1)
            if j < 0:
                raise Unreadable
            parts.append(s[i + 1:j])
            i = j + 1
        elif c == "\\":
            parts.append(s[i + 1:i + 2])
            i += 2
        else:
            parts.append(c)
            i += 1
    return "".join(parts), i


def skip_heredocs(s, i, pending):
    n = len(s)
    for end, tabs in pending:
        while i < n:
            j = s.find("\n", i)
            j = n if j < 0 else j
            line = s[i:j]
            i = j + 1
            if (line.lstrip("\t") if tabs else line) == end:
                break
    return min(i, n)


def scan(s, i, out, closer=None):
    """Splits s[i:] into word lists (pieces) and bracket marks into out, and returns the position right after the closer."""
    n, depth = len(s), 0
    words, word, drop, heredocs = [], None, False, []
    group = len(out)  # Start of the pieces joined only by '|'. An unmatched ')' is a case pattern, so drop from here.

    def end_word():
        nonlocal word, drop
        if word is not None:
            if not drop:
                words.append(word)
            word, drop = None, False

    def end_command():
        nonlocal words, drop
        end_word()
        if words:
            out.append(words)
        words, drop = [], False

    def current():
        nonlocal word
        if word is None:
            word = Word()
        return word

    while i < n:
        c = s[i]
        if c == closer and (c != ")" or not depth):
            end_command()
            return i + 1
        if c == "\\":
            if s[i + 1:i + 2] != "\n":
                current().parts.append(s[i + 1:i + 2])
            i += 2
        elif c == "'":
            j = s.find("'", i + 1)
            if j < 0:
                raise Unreadable
            current().parts.append(s[i + 1:j])
            i = j + 1
        elif c == '"':
            i = double_quoted(s, i + 1, current(), out)
        elif s.startswith("$'", i):
            j = i + 2
            while j < n and s[j] != "'":
                j += 2 if s[j] == "\\" else 1
            if j >= n:
                raise Unreadable
            current().parts.append(s[i + 2:j])
            current().literal = False
            i = j + 1
        elif c == "$":
            i = dollar(s, i, current(), out)
        elif c == "`":
            current().literal = False
            i = substitution(s, i + 1, out, "`")
        elif c == "#" and word is None:
            j = s.find("\n", i)
            i = n if j < 0 else j
        elif c in " \t\r":
            end_word()
            i += 1
        elif c == "\n":
            end_command()
            i = skip_heredocs(s, i + 1, heredocs)
            heredocs = []
            group = len(out)
        elif c in ";|" or (c == "&" and s[i + 1:i + 2] != ">"):
            end_command()
            j = i + 1
            while j < n and s[j] in ";|&":
                j += 1
            if s[i:j] not in ("|", "|&"):
                group = len(out)
            i = j
        elif s.startswith("[[", i) and word is None and s[i + 2:i + 3] in (" ", "\t", "\n"):
            current().parts.append("[[")  # && || ( ) inside do not end a command
            i = past_test(s, i + 2)
        elif c == "(":
            if word is not None and word.text().endswith("="):  # array values are not commands
                i = closing(s, i + 1, "(", ")")
                continue
            if word is None and s.startswith("((", i):
                try:
                    i = closing(s, i + 2, "(", ")", 2)
                    continue
                except Unreadable:
                    pass
            end_command()
            out.append("(")
            depth += 1
            group = len(out)
            i += 1
        elif c == ")":
            if depth:
                end_command()
                out.append(")")
                depth -= 1
            else:
                words, word, drop = [], None, False
                del out[group:]
            group = len(out)
            i += 1
        elif c in "<>&":  # Redirection. The target word is not an argument.
            if s[i + 1:i + 2] == "(" and c != "&":
                current().literal = False
                i = substitution(s, i + 2, out, ")")
                continue
            if word is not None and word.literal and word.text().isdigit():
                word = None  # the 2 of 2>&1
            end_word()
            if s.startswith("<<", i) and not s.startswith("<<<", i):
                tabs = s[i + 2:i + 3] == "-"
                end, i = delimiter(s, i + 2 + tabs)
                if end:
                    heredocs.append((end, tabs))
                continue
            while i < n and s[i] in "<>&|":
                i += 1
            drop = True
        else:
            w = current()
            if c in "*?[":
                w.literal = False
            if c == "~" and not w.parts:
                w.tilde = True
            w.parts.append(c)
            i += 1
    if closer or depth:
        raise Unreadable
    end_command()
    return i


# ── Finding heavy commands ───────────────────────────────────

KEYWORDS = {"if", "then", "do", "else", "elif", "while", "until", "!", "{"}
# Prefix commands: their options that take a separate value
PREFIXES = {
    "env": {"-u", "--unset", "-C", "--chdir"},
    "nohup": set(),
    "time": set(),
    "nice": {"-n", "--adjustment"},
    "caffeinate": {"-t", "-w"},
    "taskpolicy": {"-c", "-d", "-g", "-t", "-l"},
    "timeout": {"-s", "--signal", "-k", "--kill-after"},
    "gtimeout": {"-s", "--signal", "-k", "--kill-after"},
    "exec": {"-a"},
    "command": set(),
    "xcrun": {"-sdk", "--sdk", "-toolchain", "--toolchain"},
}
ONLY_ASKS = {"command": {"-v", "-V"}, "xcrun": {"-f", "--find", "-find"}}  # only asks, does not run
GRADLE_NOT = {"--stop", "--status", "--version", "-version", "-v", "--dry-run", "-m", "--help", "-h", "-?"}
GRADLE_VALUE = {"-p", "--project-dir", "-b", "--build-file", "-c", "--settings-file", "-g", "--gradle-user-home", "-I", "--init-script",
                "-x", "--exclude-task", "--max-workers", "--console", "--priority", "--warning-mode", "--tests", "--include-build",
                "--project-cache-dir", "--task", "--configuration", "--dependency", "-P", "-D"}
GRADLE_LIGHT = {"tasks", "help", "projects", "properties", "dependencies"}
XCODE_NOT = {"-list", "-version", "-showBuildSettings", "-showsdks", "-showdestinations", "-help", "-h", "-usage",
             "-showTestPlans", "-checkFirstLaunchStatus", "-license", "-runFirstLaunch", "-downloadPlatform", "-downloadAllPlatforms", "-importPlatform"}
# Commands that already queue: a mac-load tool, or a call whose name is followed by a kind. A project's own check.sh is not one.
QUEUED = (r"mac-load/(?:check\.sh|quick\.py|gate\.sh)"
          r"|(?<![\w.-])(?:check\.sh|gate\.sh)[\"']?\s+(?:emulator|build|test|worker|headless|yield)\b"
          r"|(?<![\w.-])quick\.py[\"']?\s+(?:build|test)\b")


def base(word):
    return word.text().rsplit("/", 1)[-1]


def after_options(words, i, takes_value):
    while i < len(words) and words[i].text().startswith("-"):
        i += 2 if words[i].text() in takes_value else 1
    return i


def command_start(words):
    """Index of the first word after assignments and prefix commands. None for a line that does not run anything."""
    import re
    i = 0
    while i < len(words):
        text, name = words[i].text(), base(words[i])
        if text in KEYWORDS or re.match(r"[A-Za-z_]\w*(\[[^\]]*\])?\+?=", text):
            i += 1
        elif name in PREFIXES:
            j = after_options(words, i + 1, PREFIXES[name])
            if ONLY_ASKS.get(name, set()) & {w.text() for w in words[i + 1:j]}:
                return None
            i = j + 1 if name in ("timeout", "gtimeout") else j  # the word after timeout is the time
        else:
            return i
    return None


def through_runner(words):
    """The real command behind npx, yarn, pnpm, bun."""
    name = base(words[0])
    if name in ("npx", "bunx"):
        return words[after_options(words, 1, {"-p", "--package"}):]
    if name in ("yarn", "pnpm", "bun"):
        i = after_options(words, 1, {"--filter", "-F", "-C", "--dir", "--cwd"})
        if i < len(words) and words[i].text() in ("exec", "dlx", "x", "run"):
            i = after_options(words, i + 1, set()) if i + 1 < len(words) else i + 1
        return words[i:]
    return words


def kind_of(words):
    """(kind, device word if simctl) or None. words[0] is the command."""
    words = through_runner(words)
    if not words:
        return None
    name, args = base(words[0]), [w.text() for w in words[1:]]
    if name in ("gradlew", "gradle"):
        if GRADLE_NOT & set(args):
            return None
        i = 0
        while i < len(args):
            if args[i].startswith("-"):
                i += 2 if args[i] in GRADLE_VALUE else 1
                continue
            if args[i].rsplit(":", 1)[-1] not in GRADLE_LIGHT:
                return ("build", None)
            i += 1
    elif name == "xcodebuild":
        if not XCODE_NOT & set(args):
            return ("build", None)
    elif name.lower().startswith("godot"):
        if any(a.startswith("--export") for a in args):
            return ("build", None)
    elif name == "emulator":
        if not {"-list-avds", "-help", "-version"} & set(args) and (
                any(a == "-avd" and i + 1 < len(args) for i, a in enumerate(args)) or any(len(a) > 1 and a[0] == "@" for a in args)):
            return ("emulator", None)
    elif name == "simctl":
        i = after_options(words, 1, {"--set"})
        sub = words[i].text() if i < len(words) else ""
        if sub == "boot" or (sub == "bootstatus" and "-b" in args):  # bootstatus -b boots a shut-down device
            j = after_options(words, i + 1, set())
            if j < len(words) and words[j].text() != "booted":
                return ("emulator", words[j])
    elif name.split("@")[0] == "playwright":
        if args[:1] == ["test"] and not {"--list", "--help", "-h", "--version"} & set(args):
            return ("test", None)
    return None


def change_dir(words, here):
    """The folder after cd. Only literal paths are followed."""
    args = [w for w in words[1:] if w.text() not in ("-L", "-P", "--")]
    if not args:
        return os.path.expanduser("~")
    if len(args) != 1 or not args[0].literal or args[0].text().startswith("-"):
        return here
    path = args[0].text()
    if args[0].tilde:
        if path != "~" and not path.startswith("~/"):
            return here
        path = os.path.expanduser(path)
    if not path.startswith("/"):
        if not here:
            return here
        path = os.path.join(here, path)
    return os.path.normpath(path)


ASSIGNMENT = r"([A-Za-z_]\w*)=(.*)"


def remember(words, variables):
    """Remembers the values of assignment-only lines (export included). Anything not literal is unknown."""
    import re
    if words[0].text() in ("export", "local", "readonly", "declare"):
        words = [w for w in words[1:] if not w.text().startswith("-")]
    found = [(re.fullmatch(ASSIGNMENT, w.text(), re.S), w.literal) for w in words]
    if found and all(m for m, _ in found):
        for m, literal in found:
            variables[m[1]] = m[2] if literal else None


def device_name(word, variables):
    """The device given to simctl, or None."""
    import re
    if word.literal:
        return word.text()
    m = re.fullmatch(r"\$(?:(\w+)|\{(\w+)\})", word.text())
    return variables.get(m[1] or m[2]) if m else None


def add(found, kind, here, variables):
    if not kind:
        return
    name, device = kind
    sim = None
    if device is not None:
        sim = device_name(device, variables)
        # Without knowing the device we cannot tell whether it is already booted. Do not queue it, so work on a booted device is not blocked.
        if not sim:
            return
    if name not in found:
        found[name] = {"kind": name, "dir": here, "sim": sim}
    elif found[name]["sim"] != sim:
        found[name]["sim"] = None  # different devices: do not skip as "already booted"


def walk(items, here, found, depth=0, variables=None):
    outer, variables = [], {} if variables is None else variables
    for item in items:
        if item == "(":
            outer.append(here)
        elif item == ")":
            here = outer.pop() if outer else here
        else:
            remember(item, variables)
            start = command_start(item)
            if start is None:
                continue
            words = item[start:]
            name = base(words[0])
            if words[0].text() == "cd":
                here = change_dir(words, here)
            elif name in ("bash", "sh", "zsh"):
                i, letters = 1, ""
                while i < len(words) and len(words[i].text()) > 1 and words[i].text()[0] in "-+":
                    option = words[i].text()
                    if option.startswith("--"):
                        i += 1
                        continue
                    letters += option[1:] if option[0] == "-" else ""
                    i += 2 if option[-1] in "oO" else 1  # as in -euo pipefail, an o at the end of a bundle takes a separate value
                if i >= len(words):
                    continue
                if "c" in letters:
                    if not depth:  # go inside only once
                        inner = []
                        scan(words[i].text(), 0, inner)
                        walk(inner, here, found, depth + 1, dict(variables))
                elif base(words[i]) == "gradlew" and "n" not in letters:  # sh gradlew test; -n only checks syntax
                    add(found, kind_of(words[i:]), here, variables)
            else:
                add(found, kind_of(words), here, variables)


def heavy(command, cwd):
    """List of heavy work [{kind, dir, sim}]: one per kind, in order of appearance. Empty for a command that cannot be parsed."""
    found = {}
    try:
        items = []
        scan(command, 0, items)
        walk(items, cwd, found)
    except (Unreadable, RecursionError):
        return []
    return list(found.values())


# ── Rewriting the command ────────────────────────────────────

def quote(text):
    return "'" + text.replace("'", "'\\''") + "'"


def usable(gate):
    """Is gate.sh whole. An empty file, or one cut down to its first line, exits 0 and would block the command.
    The body is wrapped in { }."""
    if not (os.path.isfile(gate) and os.access(gate, os.X_OK)):
        return False
    try:
        with open(gate, "rb") as f:
            return f.read().rstrip().endswith(b"}")
    except OSError:
        return False


def rewrite(event, env, gate):
    """The changed tool_input, or None (left alone)."""
    import math, re
    if not isinstance(event, dict) or event.get("tool_name") != "Bash" or event.get("permission_mode") not in MODES:
        return None
    given = event.get("tool_input")
    if not isinstance(given, dict):
        return None
    command, limit = given.get("command"), given.get("timeout")
    if not isinstance(command, str) or len(command) > LONGEST or "\x00" in command:
        return None
    if limit is not None and (type(limit) not in (int, float) or not math.isfinite(limit) or limit <= 0):
        return None
    if env.get("MAC_LOAD_GATE") == "0" or re.search(r"MAC_LOAD_GATE=[\"']?0", command):
        return None
    if re.search(QUEUED, command):
        return None
    if not usable(gate):
        return None
    cwd = event.get("cwd")
    found = heavy(command, cwd if isinstance(cwd, str) else "")
    if not found:
        return None
    # Times are in milliseconds. The tool's time limit grows by the waiting time, so the command does not get less time.
    # Never below the limit that was given.
    def setting(name):
        value = env.get(name, "")
        return int(value) if re.fullmatch(r"[1-9][0-9]{0,8}", value) else None

    if given.get("run_in_background") is True:
        limit = limit or 1_800_000
        timeout = int(min(7_200_000, limit + 3_600_000))
        wait = max(900, int((timeout - limit) // 1000))
    else:
        default = setting("BASH_DEFAULT_TIMEOUT_MS") or 120_000
        limit = limit or default
        most = max(setting("BASH_MAX_TIMEOUT_MS") or 600_000, default)  # never set a limit above the configured maximum
        timeout = int(max(limit, min(600_000, most)))
        wait = max(60, min(600, timeout // 1000) - math.ceil(min(limit, 510_000) / 1000) - 30)
    if len(found) > 1:
        wait = max(60, wait // len(found))
    lines, earlier = [], []
    # Always obtained in the same order, whatever the order inside the command. Two commands each holding one and waiting for the
    # other in opposite order would block each other.
    for item in sorted(found, key=lambda one: SEATS.index(one["kind"])):
        line = f"{quote(gate)} {item['kind']} {wait}"
        if item["dir"].startswith("/") and "\n" not in item["dir"]:
            line += f" --dir {quote(item['dir'])}"
        if item["sim"] and "\n" not in item["sim"]:
            line += f" --sim {quote(item['sim'])}"
        if earlier:  # so the slot obtained by the earlier line is not released while waiting
            line += f" --keep {','.join(earlier)}"
        earlier.append(item["kind"])
        lines.append(line + " && exit 75\n")
    return {**given, "command": "".join(lines) + command, "timeout": timeout}


# ── Hook ─────────────────────────────────────────────────────

def here():
    return os.path.dirname(os.path.abspath(__file__))


def log_error(name):
    """Keep only the exception type: a command may contain secrets. If it cannot be written, end silently."""
    try:
        import time
        path = os.path.join(here(), "gate.log")
        if os.path.exists(path) and os.path.getsize(path) > LOG_LIMIT:
            return
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
        try:
            os.write(fd, f"{int(time.time())} ERROR {name}\n".encode())  # one line per write, so lines do not mix
        finally:
            os.close(fd)
    except Exception:
        pass


def main():
    data = sys.stdin.buffer.read()
    low = data.lower()
    if not any(word in low for word in WORDS):
        return
    import json
    new = rewrite(json.loads(data.decode("utf-8")), os.environ, os.path.join(here(), "gate.sh"))
    if new is None:
        return
    out = json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "updatedInput": new}}).encode()
    while out:  # if print fails while flushing at exit, the exit code changes
        out = out[os.write(1, out):]


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        pass
    except BaseException as error:
        log_error(type(error).__name__)
    os._exit(0)
