# Check scripts (mac-load)

Scripts you call before starting heavy work (builds, emulators, screen tests). In use they live in `~/.orca/bots/_shared/mac-load/`; they are edited and tested here, and the panel's slot sharing copies them over. No file in this folder contains a user name, bot name, folder path or account number (`test_no_user_name_path_or_uid_in_the_tools` checks).

| File | What it does |
|---|---|
| `check.sh` | Decides whether work may start. `check.sh <kind> [--wait]` |
| `quick.py` | Runs a build or screen test that finishes within 10 minutes in the quick lane |
| `autoscale.py` | Lowers or raises slot counts by one, once an hour |
| `ticket.py` | Reads settings, handles tickets and decides the order. Called by the three above |
| `usage_gate.py`, `wait_report.py` | Weekly usage threshold; summary of the wait log |
| `gate.sh`, `gate_hook.py` | Waits only a set time before a heavy command; the Claude hook that adds that line |
| `order_cases.json` | Test cases of the ordering rules. The panel tests use the same file |
| `slot_cases.json` | Test cases of the default slot counts (cores, memory → emulators, builds). `autoscale.py`, `check.sh` and the panel's `defaultSlots` use the same formula and are tested with this file |
| `test_scheduler.py`, `testdata/` | Tests. Used in the repository only (not copied) |

How to call them, the exit codes, the first word of each line (OK, WAIT, HOLD, LONG_WAIT, GIVE_UP, YIELD, KEEP, NOTE), the `key=value` fields such as `BUSY=` and the 9-column log are stable. **The human-readable text after that word is English** (for example `WAIT 3 build slots in use (including slots just handed out) (BUSY=0 …)`). Also:

- Waiting reason `WAIT_TURN` (someone is ahead). With presets other than `current`, emulators and builds can also get `WAIT_MEM` (less than 20% free memory).
- Expected time: `EST_MIN=12 check.sh build --wait`. 1 to 9999 minutes; unknown if not given. `quick.py` writes 10.
- `project=` in the output is `none` when there is no project.
- One `NOTE ...` line on stderr: settings or tickets could not be used, so it ran the current way.
- The line `# settings-version: 1` marks a version that follows the settings. The panel opens the fields it can change only when all of `check.sh`, `quick.py`, `autoscale.py` and `ticket.py` have it.

## `gate.sh`: wait only a set time

`gate.sh <build|emulator|test> <seconds to wait, 1 to 7200> [--dir <folder>] [--sim <device name or UDID>] [--keep <kind,...>]`

| Exit code | Meaning |
|---|---|
| 0 | No slot within the time. **Do not start the command** |
| other | You may start (got a slot, could not decide, or turned off) |

0 means "do not start" because it is used as `gate.sh … && exit 75` in front of a command. If the gate is missing (127), broken (1, 2) or killed (137), `exit 75` does not run and the original command starts. The body is wrapped in `{ }` so that a truncated file does not exit 0.

- Moves to the `--dir` folder and calls `WAIT_MAX=<seconds> TICKET_CLAIM=1 check.sh <kind> --wait`. If it cannot move, it calls from the current folder.
- If the `--sim` device is already booted, it starts without asking.
- `--keep`: in a command with two kinds, keeps alive (90 seconds) the slot reservation the earlier gate line got, while waiting.
- On Ctrl+C, TERM or HUP it ends `check.sh`, clears the ticket and **dies by that signal.** Just exiting would let the calling shell start the command on the next line. If only the calling shell dies, it stops within 5 seconds.
- If `check.sh` is missing or is an old version that does not know `WAIT_MAX`, it is not called and the command starts.
- `MAC_LOAD_GATE=0` starts right away. Wrong arguments also start (one `NOTE` line on stderr).
- All output is on stderr. Nothing is written when the slot is free. When waiting it writes `WAIT` lines and `Got a slot (waited 7 min)`. When it does not get one it writes `Did not get a slot, so not starting (waited 1 min). Calling the same command again with run_in_background waits longer.`
- It exits 0 only when `check.sh` exits 2 and its last line is `GIVE_UP`. Then it appends `<time> GIVE_UP <kind> <seconds waited>` to `gate.log` (up to 256KB).

### `gate_hook.py`: put the gate in front of heavy commands

A Claude Code `PreToolUse` hook (adding it to the Claude settings is done by the panel's slot sharing). Run with `/usr/bin/python3 -I -S`, so it uses the standard library only. If there is nothing to change it writes nothing; the exit code is always 0 and no `permissionDecision` is returned.

```sh
'<mac-load>/gate.sh' build 450 --dir '/path/to/app' && exit 75
cd /path/to/app && ./gradlew assembleDebug        # the original command, unchanged
```

| Kind | Heavy | Not heavy |
|---|---|---|
| build | `gradlew`/`gradle` + a task (including `sh gradlew …`) | no task, or only `tasks`, `help`, `projects`, `properties`, `dependencies`; `--stop`, `--status`, `--version`, `--dry-run`, `-m` |
| build | `xcodebuild` | `-list`, `-version`, `-showBuildSettings`, `-showsdks`, `-showdestinations`, `-showTestPlans`, `-help`, installs and downloads (`-license`, `-runFirstLaunch`, `-downloadPlatform` and so on) |
| build | `godot… --export…` | `--import`, `--headless` alone |
| emulator | `emulator -avd <name>`/`@<name>`, `simctl boot <device>`, `simctl bootstatus <device> -b` | `-list-avds`, `simctl boot booted`, `simctl list`, **`simctl boot` of an unknown device** (variables set literally in the same command are resolved; if unknown we cannot tell whether it is already booted, so it is not queued) |
| test | `playwright test` (including after `npx`, `bunx`, `yarn`, `pnpm`, `node_modules/.bin/`) | `--list`, `--help`, `playwright install` |

The cases are in `heavy_cases.json`.

- Left alone: not `Bash`; `permission_mode` other than `auto` or `bypassPermissions`; `gate.sh` missing, not executable or truncated; `MAC_LOAD_GATE=0` anywhere in the command text; a command that already queues (points at a tool in `mac-load/`, or calls `check.sh <kind>` or `quick.py build|test`); longer than 100,000 characters; an unclosed quote.
- Time (ordinary run): raises `timeout` to 10 minutes (or keeps a longer one) and waits `min(600, new timeout) - min(original limit, 510) - 30` seconds (at least 60). Without an original limit it uses `BASH_DEFAULT_TIMEOUT_MS`, else 120 seconds. If `BASH_MAX_TIMEOUT_MS` is shorter than 10 minutes, the raised value is lowered to it (or to the given limit or default if larger). With a very short maximum, waiting at least 60 seconds can leave the command less time than before.
- Time (background): raised to `min(2 hours, original limit (30 minutes if none) + 1 hour)`, and it waits the added amount (at least 900 seconds). `BASH_MAX_TIMEOUT_MS` is not looked at.
- With two kinds the waiting time is split (at least 60 seconds each) and `--keep` is added from the second line.
- The gate lines are always in the order `emulator` → `build` → `test`, whatever the order inside the command. A slot is held while waiting for the next one, so two commands taking them in opposite order would block each other.
- Not caught: builds inside script files (`scripts/build.sh`, `npm run …`), MCP tools, Codex, commands a person types in a terminal. Call `check.sh` or `quick.py` for these as before.
- Errors only leave `<time> ERROR <exception type>` in `gate.log`. The command text is not kept. (A simctl timeout leaves `<time> SIMCTL_TIMEOUT ...` there too: see "simctl has a time limit". The Xcode first-launch gate and the watchdog leave `XCODE_FIRST_LAUNCH_NOT_DONE`, `XCODE_STATUS_UNKNOWN`, `XCODE_FLOOD`, `ALERT_POSTED` and `ALERT_NOT_SENT` lines.)
- To skip one command in a hurry, put `MAC_LOAD_GATE=0` in front of it.

Other environment variables `check.sh` looks at (without them it behaves as before):

- `WAIT_MAX` (1 to 7200): `--wait` waits only this many seconds instead of 120 minutes, checking every 20 seconds even in the current way (the last sleep is only what is left). Other values count as not set.
- `MAC_LOAD_SIMCTL_TIMEOUT` (1 to 10): makes the simctl limit (see below) shorter. Other values count as not set. It cannot raise the limit.
- `TICKET_CLAIM=1`: see "Taking over a reservation" below.
- `TICKET_KEEP=<kind,...>`: at every check, moves `t` of this session's `claimed` reservations of those kinds to now.

## simctl has a time limit

`xcrun simctl` can hang for ever (after an Xcode update it waits for an admin password, and every call piles up another stuck `xcodebuild -runFirstLaunch`). Everything in this tool that asks simctl which simulators are booted (`check.sh`, and `gate.sh --sim`) goes through `ticket.py simctl-booted`:

- simctl gets **10 seconds**. On a timeout the process group and every process below simctl (also one that left the group) is killed with SIGKILL, so nothing is left behind. The same happens if `ticket.py` is stopped by SIGTERM, SIGINT or SIGHUP while it waits (a signal the caller ignores, like `nohup`'s SIGHUP, stays ignored). In the worst case the whole call takes about 23 seconds: 10 for simctl, up to 5 for the `ps` that finds the children, 2 for the end of the killed process and up to 6 for the last look at the process list (see below); a slow Xcode status check (see below) can add up to 10 before that, so about 33 in all.
- A timeout counts as **0 simulators**; the check goes on. `check.sh` adds `SIM=?` to its `key=value` line (after `project=`), so callers can see that the simulator count is not known. A simctl that exits non-zero, prints garbage or more than 1MB counts as 0 too, without the `SIM=?` field. Only the lines with a UDID followed by `(Booted)` are counted.
- The simulators are read **before** `check.sh` takes the shared lock, so a slow simctl never holds up another project's check. While simctl hangs, a `check.sh` call that has to ask simctl can take up to about 33 seconds longer; the next calls within a minute answer at once (see the line about `gate.log` below).
- One line goes to `gate.log`: `<time> SIMCTL_TIMEOUT simctl timed out after 10s, simulators counted as 0`. At most one a minute, and not once the file is over 256KB. The time of the timeout is also kept in `queue/.simctl-timeout`, and for the next 60 seconds simctl is **not started again**: every call answers 0 simulators and `SIM=?` at once, so a hang costs 10 seconds a minute, not 10 seconds a call. (This memory is the small file, not `gate.log`, so it works with a full or unwritable `gate.log`. If `queue/` cannot be written there is no memory and every call waits as above, up to about 33 seconds.)
- If `ticket.py` is missing or too old to know `simctl-booted`, simctl is not started at all: 0 simulators and `SIM=?`. Copy `ticket.py` before `check.sh` and `gate.sh` (see the install steps).
- **What simctl started goes too.** After a timeout the whole tree below simctl is killed (also what left its process group). Then, after every simctl call (a timeout, a failure or a normal end), `ticket.py` looks once for this user's `xcodebuild -runFirstLaunch` that **started after the simctl call began** and are still there, for example one that went to its own session and lost its parent (PPID 1, so nothing points back to simctl), and terminates them (SIGTERM, then SIGKILL after a second, only if it is still the same process; the look at the process list gets 3 seconds, the one before SIGKILL 2). One that was already running before (about 3 seconds before the call or earlier: `ps` counts whole seconds) is not touched. (A `xcodebuild -runFirstLaunch` that you start by hand **without `sudo`** is owned by you too and is caught if it starts inside that window; the `sudo` form is root's and never is.) The same selection by argv is described under "Stuck `xcodebuild -runFirstLaunch`" below.
- Known limits: (1) The count is read just before the lock is taken, so in the ordered presets a simulator booted by someone else between the read and the lock (usually a second or two, at most the lock wait of 60 seconds) may be missed once and one more emulator can get `OK` than the limit (the `current` method has always had this kind of gap). (2) simctl runs in its own session, so `SIGTERM`, `SIGINT` and `SIGHUP` to `ticket.py` take it down, but a `SIGKILL` to `ticket.py` (which cannot be caught) leaves the simctl tree running until it ends by itself.
- The Storage tab and the panel read simctl on their own (`src/`); they are not changed by this. While Xcode's first launch is not done they can still start stuck `xcodebuild -runFirstLaunch` processes; the watchdog below is what removes those.

## Xcode first launch: simctl is not started until it is done

After an Xcode update `xcodebuild -runFirstLaunch` has to run once (it needs an admin password). Until then every `xcrun simctl` starts another `xcodebuild -runFirstLaunch` that waits for that password for ever, and each of them queues on authd. So **before** `ticket.py simctl-booted` asks simctl, it runs `xcodebuild -checkFirstLaunchStatus` (it answers at once and never asks for a password):

- Exit code 0 = done: simctl is asked as before.
- Exit code **69** = not done: simctl is **not started at all**, simulators count as 0, and `check.sh` adds `SIM=? SIM_WHY=xcode_first_launch_not_done` after `project=`. `ticket.py simctl-booted` exits 5 and prints nothing (so `gate.sh --sim` matches no simulator either). This is the only answer that posts an alert.
- Any other answer (the status check hangs for more than 10 seconds or is killed, it cannot be started for a reason other than "no such program", or it exits with another number such as 64 for an Xcode that does not know the option, or 1 when only the command line tools are selected): simctl is not started either, simulators count as 0, the output has `SIM=? SIM_WHY=xcode_status_unknown` (exit code 6), `gate.log` says what it was, and **no alert** is posted (the fix is not necessarily `-runFirstLaunch`).
- If there is no `xcodebuild` program at all, nothing is gated: simctl fails fast by itself. (On a Mac the program `/usr/bin/xcodebuild` is always there, so this is rare.)
- The answer is kept in `queue/.xcode-status` (`<time> <exit code>`): 60 seconds for 0, 69 and a check that hung or died (each such hang costs a caller up to 23 seconds), 20 seconds for any other exit code; a missing, empty, garbled or future file is asked again. The answer is whoever refreshed it last: callers that point `DEVELOPER_DIR` at different Xcode versions share it (and could make it flip between 0 and 69 and start new episodes), so do not mix them. So the status check runs at most once a minute, not on every call. After `sudo xcodebuild -runFirstLaunch` it takes up to a minute until simctl is asked again. If the status check hangs and is killed, a stuck `xcodebuild -runFirstLaunch` it left is swept like the ones simctl leaves (one that answers leaves nothing, so nothing is swept then: that would kill a `xcodebuild -runFirstLaunch` you just started by hand).
- `gate.log` gets `<time> XCODE_FIRST_LAUNCH_NOT_DONE xcodebuild -checkFirstLaunchStatus exit 69, simctl not started, simulators counted as 0` once when the episode starts and then at most once an hour (`gate.log` stops growing at 256KB, so a lasting episode must not fill it).
- **One alert per episode.** The first call that sees "not done" creates `queue/.alert-xcode` (`<state> <time of last try> <start> <detail>`; written complete and linked into place, so calls at the same moment make one and nobody sees a half file; where hard links do not work, see below) and starts a detached `ticket.py alert-send xcode 69`. When the status is 0 again the file is deleted and the next "not done" is a new episode. If `queue/` cannot be written there is no memory of the episode: the marker in the output and the exit code still work, but there is no alert and no `gate.log` line (it would come on every call). Where the disk has no hard links the file is created exclusively instead and written into.

### Slack alerts (`alert.json`)

The alert is posted with `orca slack post <place> --text-file <file>`. The channel and the person to mention are **not in this repository**: they come from `alert.json` next to `ticket.py`:

```json
{ "place": "slack:<workspace>:<channel>", "mention": "<@USERID>" }
```

Without a usable `alert.json` nothing is posted (`gate.log` says `ALERT_NOT_SENT ...` once for the episode, and the marker in the output still shows). It is written by hand at install time (`chmod 600`); nothing in this repository writes it, the panel's install and removal leave it alone, and a removal that deletes the folder's other files must delete it too. The post is made by a detached process, so a caller never waits for Slack; it has 30 seconds. The state is written *before* the post (a state that cannot be written, or a folder where the file should be, means no post at all, so a post cannot repeat on every call). A post that was refused at once is tried again after 5 minutes; one that timed out or took 10 seconds or more before failing (it may have been posted anyway; on a very loaded Mac a plain refusal can be that slow too) after an hour. The state is `unsure` while a post is going on, so a sender that is killed in the middle does not make the next call post again.

**Known limit: `orca slack post` only works from a bot's chat or one of its automation runs.** From a worker or a terminal it refuses at once (exit 1), the state becomes `failed`, and the next call after 5 minutes tries again, quietly (so a call from a bot, which `check.sh` gets many times a day, does post it; only the first failure and the success leave a `gate.log` line). Nothing here can post from a context that is not a bot. If an alert must not depend on which caller happens to be a bot, post `queue/.alert-*` entries that are not `posted` from one fixed automation run (for example the hourly one), or use a Slack incoming webhook.

## Stuck `xcodebuild -runFirstLaunch`: the watchdog

`check.sh` starts `ticket.py watch` in the background after every decision (the same way as `autoscale.py --if-due`; it never waits for it). It looks at most once a minute (`queue/.flood-watch` holds the time). If **more than 20** `xcodebuild -runFirstLaunch` of **this user** are running it terminates all of them (SIGTERM, then SIGKILL for the ones that are still the same process after 3 seconds), writes `<time> XCODE_FLOOD <n> xcodebuild -runFirstLaunch processes of this user were waiting (more than 20), terminated` to `gate.log` and posts one alert (`queue/.alert-flood`). That episode ends only when the Xcode status is 0 again **and** it is at least an hour old, so a panel that starts one stuck process a minute does not post again and again. (While the episode lasts, a later flood is still terminated, but not alerted again, and its `gate.log` line comes at most once an hour.)

- **Chosen by argv, never by a name search.** The first word of the command is `xcodebuild` or ends in `/xcodebuild`, and one of the arguments is exactly `-runFirstLaunch`; the owner is the user running the check. So `sudo xcodebuild -runFirstLaunch` (root, the way to fix it) is never touched, nor `xcodebuild -checkFirstLaunchStatus`, `-runFirstLaunchX`, a shell that only mentions the words, `loginwindow`, `WindowServer`, `SecurityAgent` or `authd`. No `pkill -f`. Known limit: an Xcode installed in a path with a space in it does not match (the first word is cut at the space); it is then simply not watched.
- Before SIGKILL the process is read again: if the pid now shows a different or younger process it is left alone.
- A `xcodebuild -runFirstLaunch` that you start by hand **without `sudo`** is owned by you and counts, so the watchdog terminates it too when more than 20 are waiting (never the `sudo` form, which is root's). Run it with `sudo`, as the alert says.
- **Why here and not in the hourly job.** The pile grows with the calls of `check.sh` and the panel, about one a minute (1,037 in 17 hours); `autoscale.py` runs once an hour (and `--if-due` only after 90 minutes), so 60 to 90 would have piled up between two looks. `check.sh` is called all day by every bot, and the watchdog costs a background `python3` start and a `ps` once a minute. An old `ticket.py` that does not know `watch` just fails quietly.

## Settings: `settings.json`

The panel's worker replaces it as a whole (writes a temporary file in the same folder and renames it). The scripts only read it.

```json
{
  "version": 1,
  "emulator": 2,
  "build": 3,
  "quick": 1,
  "auto": true,
  "preset": "current",
  "priority": ["app-a", "app-b"],
  "focus": null,
  "projects": { "AppA-iOS": "app-a", "AppB": "app-b" }
}
```

| Field | Value | If missing |
|---|---|---|
| `version` | 1 | the file is not used |
| `emulator` | integer 1 to 4 | the file is not used |
| `build` | integer 1 to 5 | the file is not used |
| `quick` | integer 0 to 3; 0 turns the quick lane off | the file is not used |
| `auto` | `true`, `false` | the file is not used |
| `preset` | `current`, `fifo`, `short`, `rotate`, `priority`, `focus` | the file is not used |
| `priority` | list of bot home folder names, first goes first | `[]` |
| `focus` | one bot home folder name or `null` | `null` |
| `projects` | project name → bot home folder name | `{}` |

- **If any field is wrong the whole file is ignored and it behaves as before.** Unknown fields are ignored.
- Waiters notice a settings change within 20 seconds and judge again with the new settings. The exception is a `quick.py` that joined the normal queue because the quick lane was 0: turning the lane on later leaves it queued for up to 10 minutes.
- With a quick lane of 0, `quick.py` queues in the normal line with `check.sh <kind> --wait` for up to 10 minutes (75 if it gets nothing), and `QUICK=1 check.sh worker` waits like an ordinary worker. With 2 or 3, `quick.py` runs that many at once (after lowering it, nothing new starts until fewer than the new number run), and that many short workers pass per 10 minutes.

### Current slot counts

`limits.env` holds the values lowered by the automatic adjustment, `MAX_EMU` and `MAX_BUILD`, and the numbers set at that time, `SET_EMU` and `SET_BUILD`. With a settings file, `autoscale.py` writes them to match the current settings once an hour.

- If `auto` is true and `SET_*` equals the set number: `min(set number, MAX_*)`, at least 1
- Otherwise (`auto` false, `SET_*` missing or different): the set number

So changing a slot count takes effect at once without waiting for the next adjustment. Without a settings file `MAX_*` is used as is. Without that too, **this Mac's default slot counts** apply: builds = cores / 5 rounded, 1 to 5; emulators = memory (GB) / 16 rounded down, 1 to 4. If cores or memory cannot be read (0, not a number), only that field gets the old default (emulators 2, builds 3). Emulators and builds are decided separately: a valid `settings.json` wins, else `MAX_*` of `limits.env` (1 to 9999; 0, a leading 0 or a non-number counts as missing). **Only a field with neither gets this Mac's default.** So on a Mac with neither `limits.env` nor `settings.json`, updating to this version changes the slot counts from the old fixed values (emulators 2, builds 3) to the Mac's values, which can be lower or higher (10 cores and 16GB give 2 builds and 1 emulator; 24 cores and 64GB give 5 builds and 4 emulators). A Mac that already has either file keeps those fields. To keep the old values, write `MAX_EMU=2` and `MAX_BUILD=3` in `limits.env`. Screen tests are always 4.

### Automatic adjustment on its own

After a decision other than `yield`, `check.sh` calls `autoscale.py --if-due 5400` in the background without waiting (output dropped). An old version that does not know `--if-due` is not called. This makes the automatic adjustment work on a Mac without an hourly job.

- If `.autoscale-last` is missing, unreadable or in the future, only the current time is written. No numbers change on the first day without a record.
- Only after 5400 seconds (90 minutes) does it take `.autoscale.lock` (giving up if someone else holds it), read the time again and, if still due, adjust.
- On a Mac with an hourly job, 90 minutes never pass, so it does not adjust twice. After a long sleep the two can overlap and move two steps.

## Tickets: `queue/`

One `queue/<pid>.json` per `check.sh` waiting with `--wait`. It is written even with the `current` preset (not used for ordering). The folder has other files too, so only names like `<number>.json` are read as tickets.

```json
{ "version": 1, "pid": 123, "kind": "emulator", "project": "AppA-iOS", "since": 1796190000, "est": 12, "reason": "WAIT_TURN" }
```

- `kind`, `project` and `reason` are the same values as the kind, project and result columns of the log. `since` is when it joined (seconds), `est` the expected minutes or `null`.
- A live ticket: its pid is alive and the command has `check.sh`. Otherwise another decision removes it.
- A stalled ticket: its mtime is older than 180 seconds. It is left out of the order but not removed. A waiter updates the mtime every 20 seconds.

### Order

Each kind has its own queue. Compare in this order; once decided, later rules are not looked at.

1. Tickets that waited 30 minutes (1800 seconds) or more go first. Among them, whatever the preset, earlier `since`, then smaller `pid`.
2. The rest by the preset's value, smallest first.

   | Preset | Value |
   |---|---|
   | `fifo` | all equal |
   | `short` | `est`, 30 if unknown |
   | `rotate` | when that project last got a slot of that kind; 0 if never |
   | `priority` | the bot's place in `priority` (from 0); the list length if absent |
   | `focus` | 0 if the bot is `focus`, else 1; all 1 if `focus` is `null` |

3. Earlier `since`, then smaller `pid`.

- Finding the bot: `bot:<folder>` is that folder; otherwise strip a trailing `-auto` and look it up in `projects`. If absent, it belongs to no bot. Tickets and the log write spaces in names as `_`, so spaces in both names of `projects`, `priority` and `focus` are changed to `_` before comparing.
- "Last got" of `rotate`: the last time of `OK` of that kind in `history.log`, and for builds and screen tests also `quick OK_NORMAL`. Project names are compared without `-auto`.
- The function is `order` in `ticket.py`, the cases are in `order_cases.json`. If you change a rule, change the cases and the panel function too.

### Decision (presets other than `current`)

1. High load: `WAIT_LOAD`; for emulators and builds, less than 20% free memory: `WAIT_MEM`
2. Used (running + reserved) at or above the slot count: `WAIT_COUNT`
3. When busy, a project using half (rounded up) of the slots or more: `WAIT_PROJ`. Not checked for the `focus` bot
4. Line up the tickets, leaving out those whose project share is used up; if someone is ahead: `WAIT_TURN` (screen tests on an idle Mac are not counted, so not checked). A caller without `--wait` is compared as if it had just joined
5. `OK`. Emulators, builds and screen tests leave a reservation inside the same lock

Workers and unattended runs have no counted slots, so only load and rule 4 apply. When load drops, waiting workers do not all start at once but one by one in order. A `QUICK=1` worker skips rule 4 too.

### Reservations: `queue/held.json`

After `OK`, the slot counts as used for up to 90 seconds until the process appears. All kinds are in one array. No file means an empty array.

```json
[{ "t": 1796190000, "kind": "emulator", "project": "AppA-iOS", "seen": ["1234", "F3EADC60-CEE3-410E-B393-769D6E024041"], "owner": 4321 }]
```

- `session`: written if `CLAUDE_CODE_SESSION_ID` is set where `check.sh` was called. `claimed`: taken over by a gate or obtained directly by one, so not taken over again. The panel ignores both.
- Taking over a reservation (`TICKET_CLAIM=1`): before counting slots, find one reservation of **the same kind and session** without `owner` and `claimed`, set `t` to now, write `claimed: true` and answer `OK`. This keeps a bot that got a slot with `check.sh` and builds in the next call from waiting because of its own reservation. Another session's reservation in the same project is not taken. Without a known session the ordinary decision applies.
- `seen`: what was already in use then: pid text, or a UDID for simulators.
- `owner`: only on slots obtained by `quick.py`. When that pid ends the command has ended too, so it is released at once.
- Release: after 90 seconds from `t` or when `owner` ends. Each newly seen process not in `seen` releases one reservation. What `quick.py` started matches only that `quick.py`'s reservation, whatever the project. The rest match within the same project first, and if either side has no project, the oldest reservation.
- The panel does not need to pair them exactly. Subtracting as many as newly appeared evens out within 90 seconds.
- Limit: if work started by calling `check.sh` directly ends while nobody looks, its reservation stays up to 90 seconds. Releasing it when the calling shell ends would also release the not yet visible build of a bot that checks and builds in different shells, exceeding the slot count.
- The file is tidied at the next decision, so a released reservation may linger briefly.
- With `current` they are neither made nor counted.

## What keeps it from blocking

- Missing or broken settings, a missing or failing `ticket.py` (a passing read failure is retried after 20 seconds), no lock within 60 seconds, or `queue/` not writable: all decide like `current` and print one `NOTE` line.
- The lock (`queue/.lock`) is released when its `check.sh` dies.
- Even when checking every 20 seconds, log and output only when the reason changed or 5 minutes passed. `autoscale.py` counts one line per 5 minutes per waiter (pid) (`WAIT_COUNT` separately) and does not count `WAIT_TURN`; the waits of `wait_report.py` do not depend on the number of lines.
- Right after a Mac wakes from more than 3 minutes of sleep, every ticket looks stalled and the order may change once. Slot counts are kept.

## What differs from before even with `current`

The project name in the log and the human-readable text. Decisions, machine words, exit codes and the log shape are the same.

- The project name is found in this order. 1. A bot home (`<home>/.orca/bots/<bot>`) is always `bot:<bot>` and has no project share. 2. Ask `git rev-parse --path-format=absolute --git-common-dir` in the folder and use that name (a work folder gets the original repository's name). `proj/.git` is `proj`, `repo.git` (bare) is `repo`, and a dot folder such as `proj/.bare` is the parent `proj`. Without git, outside a repository or with no answer in 2 seconds, go on to 3. 3. Under `$HOME/work/<X>/…` or `$HOME/orca/workspaces/<X>/…` it is `<X>` (`$HOME` is found at run time). 4. Otherwise there is no name (`-`) and no project share. A non-git folder's last name is not used (so `…/A/android` and `…/B/android` are not counted as one project). Two git repositories with the same folder name do count as one project. Only the repository-selecting variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, `GIT_PREFIX`) are not passed to git; user settings such as `GIT_CEILING_DIRECTORIES` or `GIT_CONFIG_*` are kept. Names are cleaned so log columns do not break: spaces, tabs, newlines, other control characters, Unicode spaces (NBSP, U+3000 and so on) and backslashes become `_`, at most 80 characters, a name `-` becomes `_` and a leading `bot:` becomes `bot_` (`name_cases.json` tests the same function in shell, Python and the panel). `check.sh` (`project_of`), `ticket.py` (`project_of_dir`) and the panel (`folderOf`) use the same rules. `MAC_LOAD_GIT_TIMEOUT` takes a whole number 1 to 99 (seconds), else 2.
- Spaces in names are written as `_` (`My App` → `My_App`), and `quick.py` does not cut brackets inside a name.

## Tests

```sh
python3 scheduler/test_scheduler.py
python3 scheduler/test_gate_hook.py
```

`test_scheduler.py` takes about 4 minutes or more. The clock and process list are fake, and only a short `sleep` is really started. Whether `current` equals the earlier behaviour is checked by running the original `check.sh` (`testdata/check.before.sh`) and the new one in the same situations and comparing exit codes, the first word and `key=value` fields of each line, and the log. The human text was changed to English so it is not compared; `HumanText` separately checks there is no Korean and the text is not empty. Project name rules differ, so the original is given `/Users/u/…` paths and the new one the same places under a temporary home.

## Copying: install and update

Done by `src/setup.ts`, only when a person presses in the panel's slot sharing box.

1. Check that `/usr/bin/python3` runs. If not, nothing is written.
2. Open `.setup.lock` by creating it only. A lock older than 60 seconds counts as stalled and only that file is removed.
3. Put existing tools that differ from the plugin's or are seen for the first time into `backup-<date-time>/`.
4. Write `installing` into `install.json` together with **what existed before** (`before`: per name the hash, mode and backup folder).
5. Copy `ticket.py` first and `check.sh` after what it calls; only for the files whose content differs, write each fully beside it and rename. **Never overwrite in place**: a running bash reads its script bit by bit.
6. Read again to verify and write `done`. Auto-queue is turned on only at the first install.

If it stops midway the panel shows that turning on stopped, and pressing again copies the rest. What was written to `before` once is not changed by updates or resumes.

```json
{ "version": 1, "state": "done", "plugin": "0.4.0", "hook": true,
  "files": { "check.sh": "<sha256>" },
  "before": { "check.sh": { "sha256": "<sha256>", "mode": 493, "backup": "backup-20261204-120000" } } }
```

`state` is `installing`, `done` or `removing`. While copying, what was meant to be written is in `next`. `hook` says auto-queue should be turned on but has not been yet; turning it on, or turning it on or off in the panel, makes it false, and if true the next install turns it on. Only the leading `x.y.z` of the version is written.

Right before copying or removing, the place is looked at again. If a person edited it meanwhile, install stops (pressing again backs up the edit too) and removal keeps it.

**Claude settings** (`~/.claude/settings.json`): only our one entry is added and removed. If it is a link the real file is changed; the previous file is left beside it as `settings.json.bak-<date-time>-mac-load`; it is read again right before the rename and redone if someone else changed it (up to three times). If the text has a shape that cannot be modified safely, nothing is written.

- **A `--wait` that is waiting and a running `quick.py` are left alone.** They finish with the old version (`--wait` lasts at most 2 hours). See whether any remain with `pgrep -fl 'check.sh .*--wait'`.
- Overlapping with the hourly automatic adjustment is fine: each file is renamed into place at once.

## Undoing

Quickest first:

1. Choose the current way in the panel (`preset: "current"`). Within 20 seconds everything behaves as before. The set slot counts are still used.
2. Turn off auto-queue. To skip just one command, put `MAC_LOAD_GATE=0` in front of it.
3. **Remove** (back to the state before installing): turn off auto-queue first, restore what existed before from the first backup folder and remove only what the install created. `check.sh` is restored before what it calls.
   - What you edited after installing is kept and reported.
   - If the install record or a backup is missing or changed, nothing is removed and the reason is given.
   - `history.log`, `settings.json`, `limits.env`, `changes.log`, `queue/`, `gate.log` and `backup-*` stay. No folder is removed as a whole.
   - Uninstalling the plugin alone leaves the tools and the hook. To undo, press Remove in the panel **before** uninstalling.
4. Without the panel, do it by hand. First remove the one entry that runs `mac-load/gate_hook.py` under `hooks.PreToolUse` in the Claude settings (`~/.claude/settings.json`). Then open `install.json`.

   **Before starting**, for every name listed in `before`, check that the hash of the backup file (`shasum -a 256 "$D/<backup>/<name>"`) equals that name's `before.sha256`. If any is missing, differs or is a link, restore and remove nothing.

   Then look at the eight tool files one by one **in this order**: `gate_hook.py`, `gate.sh`, `check.sh`, `quick.py`, `autoscale.py`, `wait_report.py`, `usage_gate.py`, `ticket.py`. Compare the hash of the current file (`shasum -a 256 "$D/<name>"`) with `install.json`. "What we wrote" is `files.<name>` (and `next.<name>` if copying stopped midway). Leave links (`->` in `ls -l`) alone.

   | Name in `before` | Current file | Do |
   |---|---|---|
   | yes | equals `before.sha256` | if only the mode differs, `chmod` to `before.mode` (493 = 755), else nothing |
   | yes | missing, or what we wrote | restore it (command below) |
   | yes | neither (you edited it) | keep it |
   | no | what we wrote | delete that one file by name |
   | no | missing or different | keep it |

   To restore, do not overwrite in place: copy to a new name, then rename. The `backup` folder can differ per name.

   ```sh
   D=~/.orca/bots/_shared/mac-load
   f=check.sh B=backup-<date-time>
   cp -p "$D/$B/$f" "$D/.$f.new" && mv -f "$D/.$f.new" "$D/$f"
   ```

   Finally delete `install.json`. Leave `history.log`, `settings.json`, `limits.env`, `changes.log`, `queue/`, `gate.log` and `backup-*` as they are.
