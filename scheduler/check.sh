#!/bin/bash
# settings-version: 1
# Mac resource check: asks whether it is OK to start a heavy job now.
# Usage: check.sh <emulator|build|test|worker|headless|yield> [--wait]
#   worker = before starting a worker or handing it a new step, headless = before starting one unattended run (claude -p).
#   These two also check the weekly usage (usage_gate.py). Past the usage limit it prints "HOLD ..." and exits 3 (even with --wait, it does not wait).
# Short jobs (under 10 minutes): run builds and UI tests as quick.py <build|test> -- <command>. A short worker uses QUICK=1 check.sh worker
#   (it passes through the quick lane only when it would otherwise wait for load; one per Mac per 10 minutes; the usage limit still applies).
# Giving up a slot: check.sh yield = prints "YIELD" and exits 0 if another project waits for an emulator slot, else "KEEP" and exits 1.
#   Call it between batches (30 minutes or less) of a long test.
#   test = before starting one headless-browser UI test run (playwright, e2e).
#   OK prints "OK ..." and exits 0. Over the limit prints "WAIT <reason>" and exits 1.
#   --wait: looks again every 5 minutes (every 20 seconds when the order is not the current method) until it is OK. After 30 minutes it prints
#           one "LONG_WAIT ..." line, and after 120 minutes it gives up with "GIVE_UP ..." and exit 2.
# Busy (BUSY=1): when processes that do not yield (ps PRI above 20) use CPU adding up to 1/3 of the cores or more.
#   When idle (BUSY=0) it ignores the UI test count and the project share (so CPU is not left idle). The total emulator and build counts are always checked, for memory.
#   Use BUSY in the output to size parallelism inside a job: BUSY=1 means browsers 2, Gradle 4, Xcode 2; BUSY=0 means the repository defaults.
# Project share (only when busy): the folder you call from names a project (the git repository name; see resolve_proj below for the other rules).
#   You wait when that project already holds half (rounded up) of the limit or more of emulators, builds, or UI tests.
# Load: even when the 1-minute load average is above the core count, it passes if ordinary-priority CPU adds up to less than half the cores
#   (so long jobs that yield with taskpolicy -c utility do not block others). nice does not yield on this Mac, so it counts as normal work.
# Settings (settings.json): slot counts and the waiting order (preset). Missing or broken means the old behavior. See README.md for the format and rules, and ticket.py for the decision.
#   When the preset is not current, jobs start in ticket order. If someone is ahead you get WAIT_TURN. Estimated time: EST_MIN=<minutes> check.sh build --wait.
#   Notices go to stderr as 'NOTE ...' lines. If tickets or the lock cannot be used, it decides with the current method.
# Known limit: the current method has no slot table and only looks at the counts right now. If two callers both get OK at once they can briefly exceed the limit (the other presets prevent this with the lock and reservations).
# simctl: limited to 10 seconds by ticket.py simctl-booted; on a timeout simulators count as 0 and SIM=? is added to the output (README.md: "simctl has a time limit").
#   Before it, ticket.py asks `xcodebuild -checkFirstLaunchStatus` (answer kept 60 s): while Xcode's first-launch tasks are not done simctl is not started at all
#   (every call would start another stuck `xcodebuild -runFirstLaunch`), simulators count as 0 and `SIM=? SIM_WHY=xcode_first_launch_not_done` is added
#   (`SIM_WHY=xcode_status_unknown` when the status check hangs or gives another answer than 0 or 69, and then no alert). One Slack alert per episode; a watchdog terminates more than 20 stuck ones (README.md).
# Known limit: a simulator cannot be traced to who started it, so it is left out of the project share and only counts toward the Mac total.
MAX_EMU=2; MAX_BUILD=3; MAX_TEST=4
D=$(dirname "$0")
# Default slot counts follow this Mac's cores and memory (same formula as default_slots in autoscale.py and
# defaultSlots in src/schedule.ts). Builds = cores / 5 rounded, 1 to 5. Emulators = memory / 16GB rounded down, 1 to 4.
# A value that is not a number or is 0 (unread) keeps 2 or 3.
# Letters in arithmetic would kill bash and block every command, so check for a number first.
n=$(sysctl -n hw.ncpu 2>/dev/null)
case "$n" in ''|0*|*[!0-9]*) ;; *) [ ${#n} -le 9 ] && { n=$(( (2 * n + 5) / 10 )); [ "$n" -lt 1 ] && n=1; [ "$n" -gt 5 ] && n=5; MAX_BUILD=$n; } ;; esac
n=$(sysctl -n hw.memsize 2>/dev/null)
case "$n" in ''|0*|*[!0-9]*) ;; *) [ ${#n} -le 15 ] && { n=$(( n / 17179869184 )); [ "$n" -lt 1 ] && n=1; [ "$n" -gt 4 ] && n=4; MAX_EMU=$n; } ;; esac
# autoscale.py adjusts the emulator and build limits by 1 in limits.env from the Mac's state. UI tests are fixed at 4.
DEF_EMU=$MAX_EMU; DEF_BUILD=$MAX_BUILD
[ -f "$D/limits.env" ] && . "$D/limits.env"
# A broken limits.env leaves that field at its default: not a number, 0 (every command would wait for ever), a leading
# 0 (bash reads it as octal) or more than four digits (arithmetic overflow) all mean this Mac's default.
case "$MAX_EMU" in ''|0*|*[!0-9]*|?????*) MAX_EMU=$DEF_EMU ;; esac
case "$MAX_BUILD" in ''|0*|*[!0-9]*|?????*) MAX_BUILD=$DEF_BUILD ;; esac
BASE_EMU=$MAX_EMU; BASE_BUILD=$MAX_BUILD; MAX_QUICK=1; preset=current; noted=; conf_sig=none
note() { case "$noted" in *"|$1|"*) ;; *) noted="$noted|$1|"; echo "NOTE $1" >&2 ;; esac; }  # each notice once
file_sig() { stat -f '%i %m %z' "$@" 2>/dev/null; }
# Reads the settings to decide the preset and the slot counts. Reads again only when the file changed.
load_conf() {
  set_sig=$(file_sig "$D/settings.json")
  now_sig="$set_sig/$(file_sig "$D/limits.env")"
  [ "$now_sig" = "$conf_sig" ] && return
  conf_sig=$now_sig; preset=current; MAX_EMU=$BASE_EMU; MAX_BUILD=$BASE_BUILD; MAX_QUICK=1
  [ -e "$D/settings.json" ] || return
  conf=$(python3 "$D/ticket.py" conf 2>/dev/null); rc=$?
  [ $rc -eq 0 ] || [ $rc -eq 3 ] || conf_sig=none   # unless the settings are wrong (3) this was a passing read failure: read again next time
  if [ $rc -eq 0 ]; then set -- $conf; preset=$1; MAX_EMU=$2; MAX_BUILD=$3; MAX_QUICK=$4
  else note "not using settings.json, using the current method: ${conf:-could not read}"; fi
}
# The lock sits on file 9 opened by this shell and is released when 9 is closed or the shell dies
# (macOS has no flock command, so ticket.py takes the lock).
lock() { mkdir -p "$D/queue" 2>/dev/null; { exec 9>>"$D/queue/.lock"; } 2>/dev/null && python3 "$D/ticket.py" lock 2>/dev/null; }
unlock() { exec 9>&-; }
# Record: time kind result load emulators builds non-yielding-CPU project pid (the last two fields show whether one project keeps getting pushed back)
log() { echo "$(date +%s) $kind $1 $load $emu $build $fg ${proj:--} $$" >> "${HISTORY_LOG:-$D/history.log}"; }
kind=$1; wait=$2
case "$kind" in emulator|build|test|worker|headless|yield) ;; *) echo "usage: $0 <emulator|build|test|worker|headless|yield> [--wait]" >&2; exit 64;; esac

# Project name for a folder, tried in this order:
#   1. a bot home ($HOME/.orca/bots/<name>/...) gives bot:<name> (and no project share);
#   2. the git repository's name (a work folder gets its original repository's name; see git_common_dir);
#   3. when git has no answer, <X> of $HOME/work/<X>/... or $HOME/orca/workspaces/<X>/... ($HOME is read when this runs);
#   4. anything else has no name: "-". The last folder name is never used (…/A/android and …/B/android are not one project).
# The answer is in PROJ (empty if none) and BOT (bot:<name> for a bot home). Call it in this shell, not in $( ), so the cache works.
git_wait=${MAC_LOAD_GIT_TIMEOUT:-2}
case "$git_wait" in ''|0*|*[!0-9]*|???*) git_wait=2 ;; esac
proj_cache=
# $HOME without trailing slashes. With HOME unset the two rules that start from it do not apply.
home=${HOME-}
while [ "${home%/}" != "$home" ]; do home=${home%/}; done

# A name goes into history.log and the tickets, which are cut into fields by whitespace (awk, Python split(), JS \s). So every character that can
# split a field becomes "_": control characters (newline and tab too), DEL, space, U+0080-U+00A0 (C1 controls and no-break space), U+1680,
# U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF, and a backslash (awk -v reads it as an escape). The length is cut to 80 characters.
# The same rule is in ticket.py (clean_chars), quick.py and the panel (src/names.ts); scheduler/name_cases.json tests all of them.
# The answer is in CLEAN. The pattern lists below are bytes (C locale) so that the result does not depend on the caller's locale; the length is
# counted in characters (UTF-8 locale; if that locale is missing it falls back to bytes).
clean_chars() {
  local s=$1 LC_ALL=C
  s=${s//[[:cntrl:][:space:]\\]/_}
  s=${s//$'\xc2'[$'\x80'-$'\xa0']/_}
  s=${s//$'\xe1\x9a\x80'/_}
  s=${s//$'\xe2\x80'[$'\x80'-$'\x8a'$'\xa8\xa9\xaf']/_}
  s=${s//$'\xe2\x81\x9f'/_}
  s=${s//$'\xe3\x80\x80'/_}
  s=${s//$'\xef\xbb\xbf'/_}
  LC_ALL=en_US.UTF-8
  [ ${#s} -gt 80 ] && s=${s:0:80}
  CLEAN=$s
}
# A project name must not read as another column of a history line: "-" (no name) becomes "_", and a leading "bot:" (a bot home) becomes "bot_".
clean_name() {
  clean_chars "$1"
  case "$CLEAN" in -) CLEAN=_ ;; bot:*) CLEAN=bot_${CLEAN#bot:} ;; esac
}
# git's answer only when it is one absolute path. If git is missing, broken, or slower than $git_wait seconds there is no answer.
# The variables of the caller that pick a repository (a git hook sets GIT_DIR) would make git answer for another repository, so this one call drops
# exactly those eight. What the user set on purpose (GIT_CEILING_DIRECTORIES, GIT_CONFIG_*, GIT_DISCOVERY_ACROSS_FILESYSTEM) goes through.
# macOS before the newest one has no timeout command, so perl's alarm does the same job.
git_common_dir() {
  local out= v
  out=$(
    unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_NAMESPACE GIT_PREFIX
    if command -v timeout >/dev/null 2>&1; then
      timeout "$git_wait" git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null </dev/null
    elif [ -x /usr/bin/perl ]; then
      /usr/bin/perl -e 'alarm shift; exec @ARGV' "$git_wait" git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null </dev/null
    fi
  )
  case "$out" in *$'\n'*) out= ;; /*) ;; *) out= ;; esac
  printf '%s' "$out"
}
resolve_proj() {
  PROJ=; BOT=
  local d=${1%/} common base name hit
  [ -n "$d" ] || return 0
  if [ -n "${HOME-}" ]; then case "$d" in "$home"/.orca/bots/?*) name=${d#"$home"/.orca/bots/}; clean_chars "${name%%/*}"; BOT=bot:$CLEAN; return 0 ;; esac; fi
  case "$proj_cache" in *$'\n'"$d"$'\t'*) hit=${proj_cache#*$'\n'"$d"$'\t'}; PROJ=${hit%%$'\n'*}; return 0 ;; esac
  common=$(git_common_dir "$d")
  case "$common" in
    /*) common=${common%/}; base=${common##*/}
        # proj/.git -> proj, repo.git (bare) -> repo, proj/.bare (a .git file saying "gitdir: ./.bare") -> proj. Any other name is its own.
        case "$base" in
          .git) name=${common%/.git}; name=${name##*/} ;;
          ?*.git) name=${base%.git} ;;
          .?*) name=${common%/*}; name=${name##*/} ;;
          *) name=$base ;;
        esac ;;
    *) name= ;;
  esac
  if [ -z "$name" ] && [ -n "${HOME-}" ]; then
    case "$d" in
      "$home"/work/?*) name=${d#"$home"/work/}; name=${name%%/*} ;;
      "$home"/orca/workspaces/?*) name=${d#"$home"/orca/workspaces/}; name=${name%%/*} ;;
    esac
  fi
  clean_name "$name"; name=$CLEAN
  PROJ=$name
  case "$d$name" in *$'\n'*|*$'\t'*) ;; *) proj_cache="$proj_cache"$'\n'"$d"$'\t'"$name" ;; esac
}
project_of() { resolve_proj "$1"; echo "${PROJ:-${BOT:--}}"; }
proj_of_pid() { local dir; dir=$(LC_ALL=en_US.UTF-8 lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'); resolve_proj "$dir"; }
resolve_proj "$(pwd -P)"
me=$PROJ
proj=${me:-$BOT}
all_me=$me
# Look only at the executable position (^). Counting a grep or shell that merely has the name in its command line
# would make free slots look full.
emu_pids() { pgrep -f '^[^ ]*qemu-system'; }
# A Gradle build: the executable name (ucomm) is java and the main class is GradleWrapperMain or GradleMain, or the
# argument right after -jar is Gradle's jar (gradlew and gradle of Gradle 9). Not the daemon. The same rule as GRADLE_RUN
# in the panel, so change both together. The path runs from -jar to the first '.jar'; an option (-x) or a quote in
# between means it is not Gradle's jar.
gradle_pids() {
  ps -Ao pid=,ucomm=,command= | awk '
    $2 != "java" { next }
    /GradleWrapperMain|org\.gradle\.launcher\.GradleMain/ { print $1; next }
    {
      rest = $0
      while ((i = index(rest, " -jar ")) > 0) {
        rest = substr(rest, i + 6)
        if (!match(rest, /\.jar( |$)/)) break
        path = substr(rest, 1, RSTART + 3)
        if (path !~ / --?[A-Za-z]|"/ && path ~ /\/(gradle-wrapper|gradle-(gradle|gui)-cli-main-[A-Za-z0-9_.-]+)\.jar$/) { print $1; next }
      }
    }'
}
build_pids() { gradle_pids; pgrep -x xcodebuild; pgrep -if '^[^ ]*godot[^ ]* .*--export'; }
# One browser = one main process without --type= (renderer and GPU processes are not counted).
# Only the executable name (ucomm, first 16 characters) counts, so that an sh -c or grep that merely names it, or a
# helper with another name (chrome_crashpad_handler), is not counted. The same expression as isTestSlot in the panel:
# keep it on one line and change both together.
test_pids() { ps -Ao pid=,ucomm=,command= | grep -E '^ *[0-9]+ +(chrome-headless-|Google Chrome fo|headless_shell)' | grep -v -- '--type=' | awk '{print $1}'; }
mine() { [ -n "$me" ] || { echo 0; return; }; n=0; for p in $("$1"); do proj_of_pid "$p"; [ "$PROJ" = "$me" ] && n=$((n+1)); done; echo $n; }
# Another project that logged "waiting for a slot" in the last 6 minutes (a bit more than the 5 minutes of --wait)
if [ "$kind" = yield ]; then
  who=$(awk -v t="$(( $(date +%s) - 360 ))" -v me="${proj:--}" 'NF==9 && $2=="emulator" && $8!=me {r[$8]=$3; at[$8]=$1} END{for(p in r) if((r[p]=="WAIT_COUNT" || r[p]=="WAIT_MEM") && at[p]>=t) printf "%s ", p}' "${HISTORY_LOG:-$D/history.log}")
  [ -n "$who" ] && { echo "YIELD ${who}waiting for an emulator slot: shut yours down, then get a slot again in 6 minutes with check.sh emulator --wait"; exit 0; }
  echo "KEEP nobody is waiting: carry on"; exit 1
fi
# One UDID line per booted simulator, in SIMS. simctl can hang (after an Xcode update `xcrun simctl` waits for an admin password for ever),
# so ticket.py runs it with a limit of 10 seconds and kills its whole process tree on a timeout. A timeout (or a ticket.py that cannot
# do it) counts as 0 simulators and sets SIM_RC to non-zero, which adds SIM=? to the output; ticket.py writes the line in gate.log.
# SIM_RC 5 = Xcode's first launch is not done, 6 = the status check did not answer or said something else: simctl was not started at all (SIM_WHY says which).
# Read it before the lock is taken (check()), so a slow simctl never holds the lock others wait for. fd 9 is closed for it.
read_sims() {
  SIMS=$(python3 "$D/ticket.py" simctl-booted 2>/dev/null 9>&- </dev/null); SIM_RC=$?
  [ "$SIM_RC" -eq 0 ] || SIMS=
  SIMS=$(printf '%s\n' "$SIMS" | LC_ALL=C sed -nE 's/.*\(([0-9A-Fa-f-]{36})\) \(Booted\).*/\1/p' 2>/dev/null | tr -d ' ')
}
count() { printf '%s\n' "$1" | grep -c .; }
say() { res=$1; out=$2; }   # the result; the caller logs and prints
half() { echo $(( ($1 + 1) / 2 )); }

check() {
  read_sims
  me=$all_me; ordered=0; [ "$preset" != current ] && ordered=1
  case "$ordered$kind" in 1emulator|1build|1test)
    lock || { unlock; ordered=0; note "ticket lock unavailable, using the current method"; } ;; esac
  # For a command with two kinds: whatever the reason for waiting (load, memory, count, turn), keep the slot the earlier gate already got. Inside the lock.
  [ "$ordered" = 1 ] && [ -n "${TICKET_KEEP:-}" ] && python3 "$D/ticket.py" keep "$(date +%s)" 2>/dev/null
  cores=$(sysctl -n hw.ncpu)
  load=$(sysctl -n vm.loadavg | awk '{print $2}')
  emus=$(emu_pids; [ -n "$SIMS" ] && printf '%s\n' "$SIMS"); emu=$(count "$emus")
  builds=$(build_pids); build=$(count "$builds")
  tests=$(test_pids); test=$(count "$tests")
  # Yielding work = PRI 20 or lower (taskpolicy -c utility is 20, -b is 4). nice does not yield, so it is not looked at.
  # Chrome may lower a headless browser to pri 4 on its own, so headless browsers are always counted by name.
  fg=$(ps -Ao pri=,pcpu=,comm= | awk '($1>20 || /headless_shell|chrome-headless|Chrome for Testing/){s+=$2} END{printf "%d", s/100}')
  busy=0; [ "$fg" -ge $(( cores / 3 )) ] && busy=1
  info="BUSY=$busy load=$load fg=$fg cores=$cores emulators=$emu/$MAX_EMU builds=$build/$MAX_BUILD tests=$test/$MAX_TEST project=${proj:-none}"
  [ "$SIM_RC" -ne 0 ] && info="$info SIM=?"   # simctl did not answer in time: simulators are counted as 0
  case "$SIM_RC" in 5) info="$info SIM_WHY=xcode_first_launch_not_done" ;; 6) info="$info SIM_WHY=xcode_status_unknown" ;; esac
  [ "$ordered" = 1 ] && info="$info preset=$preset"
  case "$kind" in worker|headless)
    usage=$(python3 "$D/usage_gate.py" "$kind") || { [ $? -eq 3 ] && { say HOLD_USAGE "HOLD $usage ($info)"; return 3; }; }
    info="$info $usage" ;;
  esac
  quick=0; [ "${QUICK:-0}" = 1 ] && [ "$kind" = worker ] && [ "$MAX_QUICK" -gt 0 ] && quick=1
  if awk -v l="$load" -v c="$cores" 'BEGIN{exit !(l>c)}' && [ "$fg" -ge $(( cores / 2 )) ]; then
    if [ "$quick" = 1 ]; then
      free=$(memfree)
      [ "${free:-100}" -lt 20 ] && { say WAIT_MEM "WAIT free memory is ${free}% ($info)"; return 1; }
      n=$(awk -v t="$(( $(date +%s) - 600 ))" '$2=="worker" && $3=="OK_QUICK" && $1>t{n++} END{print n+0}' "${HISTORY_LOG:-$D/history.log}")
      [ "$n" -ge "$MAX_QUICK" ] && { say WAIT_QUICK "WAIT another short worker started within 10 minutes ($info)"; return 1; }
      say OK_QUICK "OK quick lane ($info)"; return 0
    fi
    say WAIT_LOAD "WAIT Mac load is above the core count ($info)"; return 1
  fi
  # a short worker takes no slot, so it does not queue
  [ "$ordered" = 1 ] && [ "$quick" = 0 ] && { by_ticket; rc=$?; [ $rc -le 1 ] && return $rc; }
  [ "$busy" = 0 ] && [ "$kind" = test ] && { say OK "OK ($info)"; return 0; }
  [ "$busy" = 0 ] && me=""   # when idle, the project share is not checked
  case "$kind" in
    emulator) [ "$emu" -ge "$MAX_EMU" ] && { say WAIT_COUNT "WAIT ${emu} emulators/simulators already running ($info)"; return 1; }
              m=$(mine emu_pids); [ "$m" -ge "$(half $MAX_EMU)" ] && { say WAIT_PROJ "WAIT $me already uses ${m} emulators (project share $(half $MAX_EMU)) ($info)"; return 1; } ;;
    build)    [ "$build" -ge "$MAX_BUILD" ] && { say WAIT_COUNT "WAIT ${build} builds already running ($info)"; return 1; }
              m=$(mine build_pids); [ "$m" -ge "$(half $MAX_BUILD)" ] && { say WAIT_PROJ "WAIT $me already runs ${m} builds (project share $(half $MAX_BUILD)) ($info)"; return 1; } ;;
    test)     [ "$test" -ge "$MAX_TEST" ] && { say WAIT_COUNT "WAIT ${test} UI test browsers already running ($info)"; return 1; }
              m=$(mine test_pids); [ "$m" -ge "$(half $MAX_TEST)" ] && { say WAIT_PROJ "WAIT $me already uses ${m} UI test browsers (project share $(half $MAX_TEST)) ($info)"; return 1; } ;;
  esac
  say OK "OK ($info)"; return 0
}
memfree() { memory_pressure -Q | sed -nE 's/.*percentage: ([0-9]+)%.*/\1/p'; }

# Decide by ticket order. Exit 0 = start, 1 = wait, 2 = cannot decide (the caller decides the current way)
by_ticket() {
  max=0; ids=; what=
  case "$kind" in
    emulator) max=$MAX_EMU; ids=$emus; what='emulator/simulator slots' ;;
    build) max=$MAX_BUILD; ids=$builds; what='build slots' ;;
    test) [ "$busy" = 1 ] && max=$MAX_TEST; ids=$tests; what='UI test slots' ;;
  esac
  case "$kind" in emulator|build)
    free=$(memfree); [ "${free:-100}" -lt 20 ] && { say WAIT_MEM "WAIT free memory is ${free}% ($info)"; return 1; } ;; esac
  verdict=$(printf '%s\n' "$ids" | python3 "$D/ticket.py" judge "$kind" "${proj:--}" $$ "$start" "$(date +%s)" "$max" "$busy" 2>/dev/null) || verdict=
  why=${verdict%% *}; a=${verdict#* }
  case "$why" in
    OK) say OK "OK ($info)"; return 0 ;;
    WAIT_COUNT) say "$why" "WAIT ${a} $what in use (including slots just handed out) ($info)"; return 1 ;;
    WAIT_PROJ) say "$why" "WAIT $proj already holds ${a} $what (including slots just handed out), project share $(half $max) ($info)"; return 1 ;;
    WAIT_TURN) say "$why" "WAIT ${a%% *} ahead in line, first is ${a#* } ($info)"; return 1 ;;
  esac
  note "could not decide by ticket, using the current method"; return 2
}

# Sleep until the next check: 5 minutes the current way, 20 seconds with other presets. Wakes at once if settings change.
nap() {
  n=15; [ "$preset" = current ] && [ "$conf_sig" != none ] || n=1
  step=20
  if [ -n "$wait_max" ]; then  # never sleep past the set time
    n=1; step=$(( start + wait_max - $(date +%s) ))
    [ $step -gt 20 ] && step=20
    [ $step -lt 1 ] && step=1
  fi
  while sleep $step; n=$((n - 1)); [ $n -gt 0 ]; do
    touch -c "$D/queue/$$.json" 2>/dev/null   # marks that we are still waiting
    [ "$(file_sig "$D/settings.json")" = "$set_sig" ] || return
  done
}

# After a decision, call the automatic slot adjustment (it only adjusts after 90 minutes). Do not wait for it, drop its
# output and close the lock (9). It is an if on purpose: chaining with && into the background leaves a middle shell
# holding the output, and the caller would wait for the end.
# An old autoscale.py left over during an update does not know --if-due and would adjust on every call: do not call it.
# The same for the watchdog of stuck `xcodebuild -runFirstLaunch` (ticket.py watch looks at most once a minute, so most calls end at once). An old ticket.py
# that does not know it fails and says nothing.
tune() {
  if grep -q -- --if-due "$D/autoscale.py" 2>/dev/null; then python3 "$D/autoscale.py" --if-due 5400 </dev/null >/dev/null 2>&1 9>&- & fi
  if [ -f "$D/ticket.py" ]; then python3 "$D/ticket.py" watch </dev/null >/dev/null 2>&1 9>&- & fi
}

start=$(date +%s); told=0; last_res=; last_at=0
# WAIT_MAX=<1 to 7200 seconds> (passed by gate.sh): --wait waits only this long instead of 120 minutes and checks every
# 20 seconds. Any other value counts as not set.
wait_max=
case "${WAIT_MAX:-}" in ''|0*|*[!0-9]*|?????*) ;; *) [ "$WAIT_MAX" -le 7200 ] && wait_max=$WAIT_MAX ;; esac
load_conf
[ "$wait" != "--wait" ] && { check; rc=$?; log "$res"; unlock; echo "$out"; tune; exit $rc; }
trap 'rm -f "$D/queue/$$.json"' EXIT
while check; rc=$?; [ $rc -ne 0 ]; do
  now=$(date +%s)
  # even when checking every 20 seconds, log and print only when the reason changed or 5 minutes passed
  show=0; [ "$res" != "$last_res" ] || [ $(( now - last_at )) -ge 290 ] || [ "$now" -lt "$last_at" ] && show=1
  [ $show = 1 ] && { log "$res"; last_res=$res; last_at=$now; }
  unlock   # unlock first, so a slow reader of our output does not keep the lock held
  [ $show = 1 ] && echo "$out"
  [ $rc -eq 3 ] && { tune; exit 3; }
  mins=$(( (now - start) / 60 ))
  [ $mins -ge 30 ] && [ $told -eq 0 ] && { echo "LONG_WAIT waiting ${mins} min so far: $out"; told=1; }
  if [ -n "$wait_max" ]; then
    [ $(( now - start )) -ge "$wait_max" ] && { echo "GIVE_UP waited over ${wait_max}s"; tune; exit 2; }
  else
    [ $mins -ge 120 ] && { echo "GIVE_UP waited over 120 min"; tune; exit 2; }
  fi
  python3 "$D/ticket.py" put "$kind" "${proj:--}" $$ "$start" "$now" "$res" 2>/dev/null || note "could not write the ticket: the order may slip"
  nap
  load_conf
done
log "$res"; unlock; echo "$out"; tune
