#!/usr/bin/env python3
"""Tests of gate_hook.py. Run from the repository only: python3 scheduler/test_gate_hook.py
Commands are only read. The only things really run are a fake gate.sh and echo, all with a temporary folder as HOME."""
import copy, json, os, re, shutil, subprocess, sys, tempfile, time, unittest
from unittest import mock

sys.dont_write_bytecode = True
SRC = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SRC)
import gate_hook

BUILD = "./gradlew build"
CWD = "/nonexistent/p"


class Heavy(unittest.TestCase):
    def test_shared_cases(self):
        with open(f"{SRC}/heavy_cases.json", encoding="utf-8") as f:
            cases = json.load(f)
        self.assertGreater(len(cases), 90)
        for c in cases:
            with self.subTest(c["command"]):
                self.assertEqual(gate_hook.heavy(c["command"], c["cwd"]), c["expect"])

    def test_home(self):
        with mock.patch.dict(os.environ, {"HOME": "/nonexistent/home"}):
            for command, want in (("cd ~ && ./gradlew build", "/nonexistent/home"), ("cd && ./gradlew build", "/nonexistent/home"),
                                  ("cd ~/app && ./gradlew build", "/nonexistent/home/app"), ("cd '~' && ./gradlew build", f"{CWD}/~"),
                                  ("cd ~other && ./gradlew build", CWD)):
                with self.subTest(command):
                    self.assertEqual(gate_hook.heavy(command, CWD)[0]["dir"], want)

    def test_never_raises(self):
        for command in ("", "'", '"', "`", "$(", "$((", "${", "<<", "<<EOF", ")", "))))", "((((", "\\", "a\x00b", "$(" * 5000 + BUILD, "( " * 5000, ";;;&&||" * 100):
            with self.subTest(command[:20]):
                self.assertIsInstance(gate_hook.heavy(command, CWD), list)

    def test_long_command_is_fast(self):
        for command in ("echo " + "a" * 99_990, "x=1;" * 25_000, "'a' " * 25_000):
            t = time.time()
            gate_hook.heavy(command, CWD)
            self.assertLess(time.time() - t, 2)


class Rewrite(unittest.TestCase):
    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp(prefix="gate-hook-"))
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.gate = f"{self.dir}/gate.sh"
        with open(self.gate, "w") as f:
            f.write("#!/bin/sh\n{\nexit 1\n}\n")
        os.chmod(self.gate, 0o755)

    def event(self, command=BUILD, mode="bypassPermissions", cwd=CWD, **tool_input):
        return {"tool_name": "Bash", "permission_mode": mode, "cwd": cwd, "tool_input": {"command": command, **tool_input}}

    def rewrite(self, event, env={}):
        return gate_hook.rewrite(event, env, self.gate)

    def waits(self, new):
        return [int(w) for w in re.findall(r"^'.*?' \w+ (\d+)", new["command"], re.M)]

    def test_one_line_in_front(self):
        command = "cd /nonexistent/app && ./gradlew assembleDebug  # 끝\n\techo '$HOME' \\\n  done\n"
        event = self.event(command, description="빌드", extra={"a": 1})
        before = copy.deepcopy(event)
        new = self.rewrite(event)
        first, rest = new["command"].split("\n", 1)
        self.assertEqual(first, f"'{self.gate}' build 450 --dir '/nonexistent/app' && exit 75")
        self.assertEqual(rest.encode(), command.encode())
        self.assertEqual((new["timeout"], new["description"], new["extra"]), (600000, "빌드", {"a": 1}))
        self.assertEqual(event, before)  # the input is not modified

    def test_quoting(self):
        new = self.rewrite(self.event("cd \"/nonexistent/it's $x\" && ./gradlew build", cwd="/nonexistent/o'brien; rm"))
        self.assertIn(" --dir '/nonexistent/o'\\''brien; rm' && exit 75\n", new["command"])  # a cd with a variable is not followed
        new = self.rewrite(self.event("xcrun simctl boot \"Kim's iPhone\""))
        self.assertIn(" --sim 'Kim'\\''s iPhone' && exit 75\n", new["command"])
        for cwd in ("", None, 3, "relative", "/nonexistent/a\nb"):  # an unknown folder is not passed on
            with self.subTest(cwd):
                self.assertNotIn("--dir", self.rewrite(self.event(cwd=cwd))["command"])

    def test_time_budget(self):
        for original, wait in ((None, 450), (120000, 450), (510000, 60), (600000, 60), (1, 569)):
            with self.subTest(original):
                new = self.rewrite(self.event(**({} if original is None else {"timeout": original})))
                self.assertEqual((new["timeout"], self.waits(new)), (600000, [wait]))
        for original, timeout, wait in ((None, 5400000, 3600), (6300000, 7200000, 900), (7200000, 7200000, 900), (60000, 3660000, 3600), (9000000, 7200000, 900)):
            with self.subTest(("background", original)):
                new = self.rewrite(self.event(run_in_background=True, **({} if original is None else {"timeout": original})))
                self.assertEqual((new["timeout"], self.waits(new), new["run_in_background"]), (timeout, [wait], True))

    def test_never_shortens_a_longer_limit(self):
        new = self.rewrite(self.event(timeout=1800000))
        self.assertEqual((new["timeout"], self.waits(new)), (1800000, [60]))
        new = self.rewrite(self.event(), {"BASH_DEFAULT_TIMEOUT_MS": "1800000"})
        self.assertEqual((new["timeout"], self.waits(new)), (1800000, [60]))
        new = self.rewrite(self.event(), {"BASH_DEFAULT_TIMEOUT_MS": "300000"})
        self.assertEqual((new["timeout"], self.waits(new)), (600000, [270]))
        for bad in ("", "abc", "-5", "0"):
            self.assertEqual(self.waits(self.rewrite(self.event(), {"BASH_DEFAULT_TIMEOUT_MS": bad})), [450], bad)

    def test_two_kinds_share_the_wait(self):
        both = "emulator -avd P & ./gradlew connectedAndroidTest"
        new = self.rewrite(self.event(both))
        self.assertEqual((self.waits(new), new["command"].split("\n", 2)[2]), ([225, 225], both))
        self.assertRegex(new["command"], r"^'[^\n]*' emulator 225 [^\n]* && exit 75\n'[^\n]*' build 225 [^\n]* --keep emulator && exit 75\n")
        self.assertEqual(new["command"].count("--keep"), 1)
        self.assertEqual(self.waits(self.rewrite(self.event(both, timeout=600000))), [60, 60])
        self.assertEqual(self.waits(self.rewrite(self.event(both, run_in_background=True))), [1800, 1800])

    def test_gate_lines_have_one_fixed_order(self):
        """Two commands holding slots in opposite order and waiting would both be stuck. Slots are obtained in the same order
        whatever the order inside the command."""
        for command in ("./gradlew installDebug && emulator -avd P", "emulator -avd P & ./gradlew connectedCheck",
                        "npx playwright test; xcodebuild build; xcrun simctl boot X"):
            with self.subTest(command):
                new = self.rewrite(self.event(command))["command"]
                kinds = re.findall(r"^'[^\n]*?' (\w+) \d+", new, re.M)
                self.assertEqual(kinds, sorted(kinds, key=["emulator", "build", "test"].index))
                self.assertTrue(new.endswith(" && exit 75\n" + command))
        new = self.rewrite(self.event("./gradlew installDebug && emulator -avd P"))["command"]
        self.assertRegex(new, r"^'[^\n]*' emulator 225 [^\n]*\n'[^\n]*' build 225 [^\n]* --keep emulator && exit 75\n")

    def test_maximum_timeout_is_respected(self):
        for env, given, timeout, wait in (({"BASH_MAX_TIMEOUT_MS": "300000"}, None, 300000, 150), ({"BASH_MAX_TIMEOUT_MS": "3600000"}, None, 600000, 450),
                                          ({"BASH_MAX_TIMEOUT_MS": "300000"}, 300000, 300000, 60), ({"BASH_MAX_TIMEOUT_MS": "abc"}, None, 600000, 450),
                                          ({"BASH_MAX_TIMEOUT_MS": "100000", "BASH_DEFAULT_TIMEOUT_MS": "900000"}, None, 900000, 60)):
            with self.subTest((env, given)):
                new = self.rewrite(self.event(**({} if given is None else {"timeout": given})), env)
                self.assertEqual((new["timeout"], self.waits(new)), (timeout, [wait]))

    def test_modes(self):
        for mode in ("auto", "bypassPermissions"):
            self.assertIsNotNone(self.rewrite(self.event(mode=mode)), mode)
        for mode in ("default", "acceptEdits", "dontAsk", "plan", "", None, ["auto"]):
            self.assertIsNone(self.rewrite(self.event(mode=mode)), mode)
        event = self.event()
        del event["permission_mode"]
        self.assertIsNone(self.rewrite(event))

    def test_left_alone(self):
        for event in (None, [], "x", {}, {**self.event(), "tool_name": "Read"}, {**self.event(), "tool_input": None}, {**self.event(), "tool_input": [BUILD]},
                      self.event(command=None), self.event(command=5), self.event(command=[BUILD]), self.event("ls"), self.event("a\x00; " + BUILD),
                      self.event(timeout="600"), self.event(timeout=-1), self.event(timeout=0), self.event(timeout=True), self.event(timeout=float("nan")),
                      self.event(timeout=float("inf")), self.event(f"{BUILD} 'x")):
            with self.subTest(repr(event)[:90]):
                self.assertIsNone(self.rewrite(event))

    def test_length_limit(self):
        pad = lambda n: BUILD + " #" + "a" * (n - len(BUILD) - 2)
        self.assertIsNotNone(self.rewrite(self.event(pad(100_000))))
        self.assertIsNone(self.rewrite(self.event(pad(100_001))))

    def test_switched_off_or_already_in_line(self):
        self.assertIsNone(self.rewrite(self.event(), {"MAC_LOAD_GATE": "0"}))
        self.assertIsNotNone(self.rewrite(self.event(), {"MAC_LOAD_GATE": "1"}))
        for command in (f"MAC_LOAD_GATE=0 {BUILD}", f"export MAC_LOAD_GATE='0'; {BUILD}", f"~/x/mac-load/check.sh build --wait && {BUILD}",
                        f"\"$D/check.sh\" build; {BUILD}", f"python3 quick.py build -- {BUILD}", "'/x/gate.sh' build 450 && exit 75\n" + BUILD):
            with self.subTest(command):
                self.assertIsNone(self.rewrite(self.event(command)))
        for command in (f"C=~/.orca/bots/_shared/mac-load/check.sh; $C emulator && {BUILD}", f"\"$HERE/gate.sh\" build 60 && exit 75\n{BUILD}"):
            self.assertIsNone(self.rewrite(self.event(command)), command)
        for command in (f"./healthcheck.sh && ./investigate.sh && {BUILD}", f"./scripts/check.sh && {BUILD}", f"cat check.sh; {BUILD}",
                        f"bash tools/gate.sh --lint; {BUILD}"):
            self.assertIsNotNone(self.rewrite(self.event(command)), command)

    def test_unusable_gate(self):
        os.chmod(self.gate, 0o644)
        self.assertIsNone(self.rewrite(self.event()))
        os.chmod(self.gate, 0o755)
        open(self.gate, "w").close()  # an empty file exits 0 and would block the command
        self.assertIsNone(self.rewrite(self.event()))
        for cut in ("#!/bin/bash\n", "#!/bin/bash\n{\n", "x"):  # a cut file; with only the first line left it exits 0
            with open(self.gate, "w") as f:
                f.write(cut)
            self.assertIsNone(self.rewrite(self.event()), cut)
        os.unlink(self.gate)
        self.assertIsNone(self.rewrite(self.event()))
        os.mkdir(self.gate)
        self.assertIsNone(self.rewrite(self.event()))


class Process(unittest.TestCase):
    """Run with /usr/bin/python3 -I -S, like the hook command in the Claude settings."""

    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp(prefix="gate hook "))
        self.addCleanup(shutil.rmtree, self.dir, True)
        shutil.copy(f"{SRC}/gate_hook.py", self.dir)
        self.gate(1)
        self.env = {"HOME": self.dir, "PATH": "/usr/bin:/bin"}

    def gate(self, code):
        with open(f"{self.dir}/gate.sh", "w") as f:
            f.write(f"#!/bin/sh\n{{\nexit {code}\n}}\n")
        os.chmod(f"{self.dir}/gate.sh", 0o755)

    def hook(self, data, **env):
        data = data if isinstance(data, bytes) else json.dumps(data).encode()
        p = subprocess.run(["/usr/bin/python3", "-I", "-S", f"{self.dir}/gate_hook.py"], input=data, capture_output=True, env={**self.env, **env}, timeout=30, cwd=self.dir)
        return p.returncode, p.stdout, p.stderr

    def event(self, command, **tool_input):
        return {"tool_name": "Bash", "permission_mode": "auto", "cwd": self.dir, "tool_input": {"command": command, **tool_input}}

    def log(self):
        try:
            with open(f"{self.dir}/gate.log") as f:
                return f.read().splitlines()
        except FileNotFoundError:
            return []

    def test_answer(self):
        rc, out, err = self.hook(self.event(BUILD, description="한글"))
        self.assertEqual((rc, err), (0, b""))
        answer = json.loads(out)
        self.assertEqual(set(answer), {"hookSpecificOutput"})
        self.assertEqual(set(answer["hookSpecificOutput"]), {"hookEventName", "updatedInput"})  # no permissionDecision is returned
        self.assertEqual(answer["hookSpecificOutput"]["hookEventName"], "PreToolUse")
        new = answer["hookSpecificOutput"]["updatedInput"]
        self.assertEqual((new["command"], new["description"], new["timeout"]),
                         (f"'{self.dir}/gate.sh' build 450 --dir '{self.dir}' && exit 75\n{BUILD}", "한글", 600000))
        self.assertEqual(self.log(), [])

    def test_nothing_to_say(self):
        for data in (b"", b"gradle", b"{gradle", b"\xff\xfegradle", [], ["gradle"], {"gradle": 1}, self.event(5), self.event(BUILD, timeout="x"),
                     self.event(BUILD, timeout=-5), self.event(BUILD + " '"), self.event(BUILD + "\x00"), self.event("ls -la"), b"[" * 200000 + b"gradle"):
            with self.subTest(repr(data)[:60]):
                self.assertEqual(self.hook(data), (0, b"", b""))
        self.assertEqual(self.hook(self.event(BUILD), MAC_LOAD_GATE="0"), (0, b"", b""))

    def test_error_log_has_no_command(self):
        self.assertEqual(self.hook(b'{"tool_input": {"command": "./gradlew SECRET-TOKEN"'), (0, b"", b""))
        self.assertEqual(len(self.log()), 1)
        self.assertRegex(self.log()[0], r"^\d+ ERROR JSONDecodeError$")

    def test_error_log_limits(self):
        with open(f"{self.dir}/gate.log", "w") as f:
            f.write("x" * (256 * 1024 + 1))
        self.assertEqual(self.hook(b"gradle"), (0, b"", b""))
        self.assertEqual(os.path.getsize(f"{self.dir}/gate.log"), 256 * 1024 + 1)
        os.unlink(f"{self.dir}/gate.log")
        os.mkdir(f"{self.dir}/gate.log")  # quiet even if it cannot be written
        self.assertEqual(self.hook(b"gradle"), (0, b"", b""))

    def test_error_log_lines_do_not_mix(self):
        ps = [subprocess.Popen(["/usr/bin/python3", "-I", "-S", f"{self.dir}/gate_hook.py"], stdin=subprocess.PIPE, env=self.env) for _ in range(20)]
        for p in ps:
            p.stdin.write(b"gradle")
        for p in ps:
            p.stdin.close()
        self.assertEqual([p.wait(30) for p in ps], [0] * 20)
        self.assertEqual(len(self.log()), 20)
        self.assertTrue(all(re.fullmatch(r"\d+ ERROR JSONDecodeError", l) for l in self.log()), self.log())

    def test_closed_output(self):
        p = subprocess.Popen(["/usr/bin/python3", "-I", "-S", f"{self.dir}/gate_hook.py"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env)
        p.stdout.close()
        p.stdin.write(json.dumps(self.event(BUILD)).encode())
        p.stdin.close()
        self.assertEqual((p.wait(30), p.stderr.read()), (0, b""))
        p.stderr.close()

    def test_new_command_in_real_shells(self):
        """Only a fake gate and echo are run. It stops (75) only on 0; otherwise the original command runs."""
        command = "cd . && echo ran\necho \"it's $((1+1))\" # ./gradlew build"
        new = json.loads(self.hook(self.event(command + "\ntrue || ./gradlew build"))[1])["hookSpecificOutput"]["updatedInput"]["command"]
        for shell in ("/bin/sh", "/bin/zsh", "/bin/bash"):
            for code, want in ((0, (75, "")), (1, (0, "ran\nit's 2\n")), (2, (0, "ran\nit's 2\n")), (127, (0, "ran\nit's 2\n")), (137, (0, "ran\nit's 2\n")), (None, (0, "ran\nit's 2\n"))):
                with self.subTest((shell, code)):
                    if code is None:
                        os.unlink(f"{self.dir}/gate.sh")
                    else:
                        self.gate(code)
                    p = subprocess.run([shell, "-c", new], capture_output=True, text=True, env=self.env, cwd=self.dir, timeout=30)
                    self.assertEqual((p.returncode, p.stdout), want, p.stderr)

    def test_fast_when_nothing_heavy(self):
        data = json.dumps(self.event("git status && ls -la")).encode()
        t = time.time()
        for _ in range(100):
            self.assertEqual(self.hook(data), (0, b"", b""))
        average = (time.time() - t) / 100
        print(f"\nAverage of 100 inputs without heavy words: {average:.3f} s", file=sys.stderr)
        self.assertLess(average, 0.06)


if __name__ == "__main__":
    unittest.main(warnings="ignore")
