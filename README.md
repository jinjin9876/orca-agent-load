# Agent Load for Orca

[Open in Orca](https://orca.dev/plugins/jinjin9876.agent-load?catalog=community)

A right-sidebar panel for [Orca](https://orca.dev) that shows who is using your Mac's CPU, GPU and memory, who is waiting for a build or emulator slot, and what each agent is doing. You can share build and emulator slots in a fair order, pause or stop a running job with one click, and clean up disk space left behind by finished work.

It works with or without Orca bots. Without bots, usage is grouped by project (the repositories you added to Orca). With bots, it is grouped by bot.

**macOS only.** Needs Orca 1.4.248 or newer.

## What you get

| Tab | What it shows |
| --- | --- |
| **Now** | CPU, GPU and memory of the whole Mac and who uses them, as stacked bars and rows you can open down to single processes. Free disk space, the weekly Claude usage Orca already knows about, and a warning for an emulator that has been booting for too long. Lines show the recent past; with the panel closed, a background record keeps the last 7 days. |
| **Queue** | Slot counts for emulators, builds and UI tests, who holds a slot now, who is waiting and for how long, and the order they are served in. Optional slot sharing makes heavy commands that Claude starts wait in line. |
| **Jobs** | The agent jobs Orca is running, with state, run time and progress. |
| **Storage** | How much space finished work folders, finished branches, Claude temp folders, caches and simulators take, and what is safe to remove. Nothing is removed until you look at a preview and press **Remove**. |

The panel speaks English, Korean, Japanese, French, German, Spanish, Italian and Simplified Chinese. It follows Orca's language by default; change it from the **⋯** menu in the panel header.

## Install

1. Press [Open in Orca](https://orca.dev/plugins/jinjin9876.agent-load?catalog=community). It opens the plugin's page in Orca under **Settings → Plugins**; nothing is installed by the link itself. You can also go to **Settings → Plugins** yourself.
2. The first time only: press **Turn on plugins**, and add the community catalog when Orca asks **Add catalog …?** (or add that catalog yourself: `https://github.com/stablyai/orca-community-plugins.git`, ref `main`). Community plugins are checked automatically, not reviewed.
3. Press **Install**. Orca asks you to approve **Full access**, because the plugin runs as a normal program with your user's rights. Read [Permissions](#permissions-what-it-reads-writes-and-removes) before you approve.
4. Open the **Agent Load** panel from the right sidebar.

Nothing is installed outside the plugin until you press a button in the panel. The first time, the **Queue** tab offers to turn on slot sharing; you can ignore it.

## Using it

### Now

Open a bot (or project) row to see its tasks, and open a task to see its processes. The **Split by** control switches between CPU, memory and GPU. GPU per owner is an estimate, and shared memory is counted more than once, so the sum can be larger than the total.

### Job controls

Open a process row to see the buttons. Every action needs a click from you; the plugin never stops anything by itself.

- **Pause / Resume** freezes a process. It stops using CPU but keeps its memory and its slot. If you pause for long, the agent that started it may give up.
- **Lower priority / Restore** lets other work have the CPU first when the Mac is busy.
- **Stop** asks once more, then lets the process clean up and exit (5 seconds, 25 for emulators). If it is still running, **Force stop** appears. It cannot be undone.
- **Stop worker** appears on a `claude` or `codex` row of a worker agent, only when that work folder has exactly one worker, it runs on this Mac and it is the agent of the row. It stops that worker (and its helper workers) with Orca's own `orca orchestration worker-stop` command and closes its terminals. Files and commits stay, and the bot that handed the work out is not told.

Some rows have no buttons, with the reason written on the row: chat sessions, anything whose owner is unknown or only guessed, tools shared by several jobs (`adb`, the Gradle daemon, simulators), an agent's own tools and shell, anything that is only waiting for a slot, and commands you typed yourself in a terminal. A Gradle build can only be stopped, and an emulator can only be lowered or stopped.

Two things to keep in mind:

- If you resumed a job from outside the panel, do not use the panel's **Resume** on it. The panel still remembers its own pause and could wake something you froze by hand.
- Resume paused jobs before you turn the plugin off or remove it. Nothing resumes automatically.

### Queue and slot sharing

The slot counts and the serving order can be changed in the **Queue** tab. They only matter to commands that go through the check tool (`check.sh`).

Press **Turn on** in the **Slot sharing** block to install that tool. The panel first lists exactly what will change; nothing happens until you press **Go ahead**. Once it is on, builds, emulators and UI tests started by Claude in `auto` or "skip permissions" mode wait for a free slot, in order. Other modes are not affected.

### Storage

Press **Scan** (it runs in the background, 3 minutes at most, and keeps going if you close the panel). Each line is marked **Can go** or **Kept: reason**. Nothing is selected for you.

- **Work folders** can go when their pull request is merged or closed (or there is no PR and no commits of its own), nothing is uncommitted or unpushed, no agent is working there, and no ignored files exist that are not in the original. They are removed with `orca worktree rm`, never forced. Folders with submodules, folders already gone from the disk, and anything that took too long to check are kept.
- **Finished branches** are not open in any work folder, not on the remote, merged into the base branch, and either have a merged PR or a last commit older than 6 hours. They are deleted with `git branch -d`, never `-D`. `dev`, `main`, `master` and the remote's default branch are always kept.
- **Claude temp folders** (`/private/tmp/claude-<uid>/`) of work folders that no longer exist, with no open files and untouched for an hour, are moved to the Trash (empty the Trash to get the space back). Long names are shown as project / task.
- **Caches and simulators** (npm, pnpm, pip, SwiftPM, Playwright, Xcode build caches, iOS simulators) each have a **Clear** button. The preview says what it will do: most run the tool's own cleanup command (`npm cache clean --force`, `pnpm store prune`, `pip cache purge`, `swift package purge-cache`, `playwright uninstall --all`, `xcrun simctl delete unavailable`, or `xcrun simctl erase all`, which resets every simulator and loses its apps and data). The Xcode build cache (DerivedData) has no cleanup command, so it is moved to the Trash, and so is the Playwright browser folder when the `playwright` tool is not installed. Most Clear buttons are blocked while a related tool is running (a build or any `swift` process, Xcode, a screen test, a booted simulator, any `pip` process, or `npm` or `pnpm` working on its cache). **Clear** and **Remove selected** both open the same preview; nothing is removed until you press **Remove** in it. Gradle, Android emulators and Claude conversation history are measured but never removed.
- Never removed: your home folder and the folders directly in it, project folders, bot folders, anything with keys or credentials (including folders that contain `*.pem` or `*.keystore` files), `~/Library` (apart from the cache folders above) and the plugin's own folder.

Each line has a folder button, **Open in Finder**, at its end (also on the lines in the removal preview). It lets you look at the folder once more before you remove it. If the folder is already gone from the disk (for example removed by hand since the last scan), the closest folder above it that still exists is opened instead, and a short note says so; the path the worker read at the last scan is kept in the worker's memory only, never in storage. A branch is not a folder, so its button opens the repository folder. A folder whose name has a dot after its first character (`.app`, `.xcodeproj`, `v1.2`, `a..app`) is only shown in Finder, never opened as one. Finder may leave a `.DS_Store` file in a folder you opened; Orca will not remove a work folder with an untracked file in it, so such a folder is kept with a note (add `.DS_Store` to your `.gitignore` or delete the file by hand). The panel sends only the line's id; the worker finds the path again itself.

If a source could not be read, the line "Some places could not be read" is followed by one line per place with the project name and the reason (repository not found on the remote, sign-in or SSH key, network, no answer in time, `gh` missing, 2000 or more pull requests, in which case the pull request state stays unknown and the folder is kept). Only a short reason is kept: the text the commands print is never stored or shown, because it can contain paths or tokens. Projects that Orca only knows as a plain folder (not a git repository) are skipped.

Right before removing, everything is judged again. If something changed since the preview, nothing is removed.

### Record, status bar and notifications

A small status bar item ("CPU 6.2 · 1 waiting") keeps the plugin's worker running while Orca is open, so it can record one line per minute even with the panel closed: Mac-wide CPU, memory, GPU and free disk, how busy it is, how many are waiting, and CPU and memory per owner. Records are kept for 7 days, thinned out after a day, and capped at 10 MB. The Now tab can draw lines for the last hour, 24 hours or 7 days. If Orca was quit or the Mac slept, the line has a gap.

You can hide the status bar item in Orca's settings for this plugin; recording continues. There are two optional desktop notifications, each at most once every 6 hours: the Mac has been busy for 30 minutes, and free disk space is below your limit (10% of the disk or 20 GB, whichever is larger; both are settings).

## Permissions: what it reads, writes and removes

The plugin runs a Node worker on your Mac with your user's rights (execution level `trusted-worker`) and asks for three capabilities: `storage:own` (its own settings and record), `notifications:show` and `settings:own`.

**Reads** (read-only, run by the worker with fixed arguments and absolute paths): the process list and which files processes have open (`ps`, `lsof`), GPU use (`ioreg`), memory pressure, free disk space (`df`), the simulators (`xcrun simctl list`), `adb` only if an `adb` server is already running, `git` in your projects (the state of work folders and branches), and Orca itself (`orca bot list`, `orca repo list`, `orca worktree ps`, `orca orchestration worker-list`, `orca account list`; the last only reads the weekly usage Orca already has). It also reads `~/.claude/settings.json`, and Orca's per-account copies of it (`~/Library/Application Support/orca/claude-profiles/*/home/settings.json`), only to show whether auto-queue is on and to tell you when they differ. The Storage tab additionally runs `du` and `find` to measure and to look for key files, and asks `pnpm` and `pip3` where their caches are. It reads each bot's `bot.json` under `~/.orca/bots/`, and in `~/.orca/bots/_shared/mac-load/` the colors file, the wait log, the slot settings and limits, the queue, the install record and its backups, and the installed tool files (to see whether they are current), plus progress files written by `tools/progress.sh`. In the Storage tab it also reads the ignored files in work folders: their contents are compared, by hash and on your Mac only, with the same files in the original project folder. The system `/usr/bin/python3` is used to read process times, to send signals, to change priority and to check an install before it is made (including before auto-queue is turned on). The exact commands are in `src/`.

**Writes**:

- The plugin's own storage in Orca: open rows, language, colors, refresh interval, projects table, the list of jobs you paused or lowered, the last Storage scan and the 7-day record.
- `~/.orca/bots/_shared/mac-load/settings.json` when you change slot counts or the serving order in the Queue tab.
- The check tool files in that same folder, `install.json`, a `.setup.lock` file (created and removed again around each change) and `backup-*` folders: only when you press **Turn on**, **Turn on again**, **Update**, **Remove**, **Finish removing**, **Turn on auto-queue** or **Turn off auto-queue**.
- One hook entry in `~/.claude/settings.json` (and a copy of the file next to it, named `settings.json.bak-<date>-mac-load`): only when you press **Turn on auto-queue**, **Turn off auto-queue** or the buttons above that include it. Entries that are not ours are not touched.
- In your projects, **Scan** and **Remove** (in the Storage preview) run `git fetch --prune`, which downloads new commits, updates the remote-tracking references (`refs/remotes/origin/*`) and drops the ones that no longer exist on the remote. The Trash folder is created if it is missing.

**Opens folders in Finder**: `/usr/bin/open <folder>` (or `open -R <path>` to only show an item), run by the worker with fixed arguments and no shell, only when you press the folder button on a Storage line. The path comes from the worker, never from the panel.

**Sends signals** to processes (pause, resume, priority, stop) and closes worker terminals: only when you press the button on that row, only for jobs started by an Orca bot or project work folder that the plugin can identify with certainty.

**Removes**: only from the Storage tab, after a preview, with these methods and nothing else: `orca worktree rm` (never `--force`), `git branch -d` (never `-D`), a cache tool's own cleanup command, and moving a folder to the Trash by name (Claude temp folders, the Xcode build cache, and the Playwright folder when its tool is missing). **Remove** in the Slot sharing block deletes only the check tool files it installed and `install.json`, one file at a time, and restores the originals it backed up.

**Network**: the plugin sends nothing anywhere on its own, with two exceptions that happen only after you press a button in the Storage tab. First, `gh pr list` asks GitHub for the pull requests of each of your projects that has a GitHub remote, whatever you selected (with the account you are already logged in with; only the repository name is sent, and branches are matched on your Mac). It runs on **Scan** and when a preview opens (**Remove selected** or a **Clear** button), and again on **Remove** in the preview. Second, `git fetch --prune` runs against each project's remote on **Scan** and on **Remove** in the preview; opening the preview does not fetch. The tools it starts may also use the network the way they normally do (for example, `npm` may check its registry for a newer `npm` when you clear its cache). If `gh` is missing or not logged in, nothing is asked and the pull request state is "unknown", which means the folder is kept. There is no telemetry.

## Undo and uninstall

- **Turn off auto-queue** removes only our entry from Claude's settings. Skip one command with `MAC_LOAD_GATE=0` in front of it.
- **Remove** in the Slot sharing block puts everything back as it was before **Turn on**: tools that already existed are restored from the first backup, only what the install created is deleted (including `install.json`), and anything you edited afterwards is kept and reported.
- **Press Remove before you uninstall the plugin.** Uninstalling alone leaves the tool files and the Claude settings entry behind.

### Resume paused jobs without the plugin

Paused processes have a `stat` that starts with `T`. Check the pid and name, then continue only the ones that are yours (jobs you froze with Ctrl-Z show up too):

```sh
ps -axo pid,stat,etime,ucomm | awk 'NR==1 || $2 ~ /^T/'
kill -CONT <pid>
```

### Remove the tool by hand

If the panel is not available, follow step 4 of [Undoing](scheduler/README.md#undoing) in `scheduler/README.md`. It first takes our entry out of `~/.claude/settings.json`, then restores or removes the tool files one at a time, and it checks each file against `install.json` first so that a file you edited yourself is not overwritten.

`history.log`, `settings.json`, `limits.env`, `changes.log`, `queue/`, `gate.log` and `backup-*` are never deleted by the plugin.

## Reporting progress from your scripts

A long-running script can show a bar in the Jobs tab: `tools/progress.sh <title> <done> <total> [unit]`, for example `tools/progress.sh "Generating files" 312 500 files`.

## Development

There are no runtime dependencies and no `node_modules`. After a fresh clone run `orca plugin types .` once, then:

```sh
npx -y -p typescript@5.9.3 tsc -p .
orca plugin test . --json
orca plugin check . --json
orca plugin validate . --json
```

The scheduler tool in `scheduler/` has Python tests: `python3 scheduler/test_scheduler.py` and `python3 scheduler/test_gate_hook.py` (Python 3.9, macOS system Python). Screen texts live in `src/i18n/<language>/`; to add or fix a translation, edit the files of that language and run the tests, which check that every key and placeholder matches English.

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
