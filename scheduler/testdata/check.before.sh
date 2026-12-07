#!/bin/bash
# Mac resource check, as it was before the queue was added (kept only so tests can compare the "current" preset with it).
# Usage: check.sh <emulator|build|test|worker|headless|yield> [--wait]
#   worker = before starting a worker or giving it a new step, headless = before starting one unattended run (claude -p).
#   These two also look at the weekly usage (usage_gate.py). Past the usage threshold it prints "HOLD ..." and exits 3
#   (even with --wait it ends at once).
# Short jobs (under 10 minutes): builds and screen tests use quick.py <build|test> -- <command>. A short worker uses
# QUICK=1 check.sh worker (takes the quick lane only when waiting because of load, one per 10 minutes on the whole Mac,
# usage threshold unchanged).
# Giving up a slot: check.sh yield prints "YIELD" and exits 0 if another project waits for an emulator slot, otherwise
# "KEEP" and exit 1. Long tests call it between batches (30 minutes or less).
#   test = before starting one headless browser screen test (playwright, e2e).
#   OK prints "OK ..." and exits 0. Over the limit prints "WAIT <reason>" and exits 1.
#   --wait: checks again every 5 minutes until OK. Past 30 minutes prints "LONG_WAIT ..." once, past 120 minutes
#           gives up with exit 2.
# Busy (BUSY=1): the CPU of processes that do not yield (ps PRI above 20) is at least a third of the cores
#   (the number of performance cores). When idle (BUSY=0) the number of screen tests and project shares are not checked,
#   so no CPU sits idle. The total number of emulators and builds is always checked because of memory.
#   The BUSY value sets the parallelism inside a job: 1 means 2 browsers, 4 Gradle, 2 Xcode; 0 means the repository default.
# Project share (only when busy): if the caller's folder is under ~/work/<project> or ~/orca/workspaces/<project>,
#   wait when that project already holds half (rounded up) of the limit of emulators, builds or screen tests.
# Load: even when the 1-minute load is above the core count, pass if the CPU of normal-priority work is below half the
#   cores (so long work that yields with taskpolicy -c utility does not block others). nice does not make work yield
#   on this Mac, so it counts as normal work.
# Known limit: only the current counts are checked, without a queue. Two callers getting OK at once may exceed a limit briefly (use a lock file if the order must be guaranteed).
# Known limit: who started a simulator is unknown, so simulators count for the whole Mac only, not for a project share.
MAX_EMU=2; MAX_BUILD=3; MAX_TEST=4
D=$(dirname "$0")
# autoscale.py adjusts the emulator and build limits in limits.env by one every hour (defaults 2 and 3). Screen tests are fixed at 4.
[ -f "$D/limits.env" ] && . "$D/limits.env"
# Log: time kind result load emulators builds non-yielding-CPU project pid (the last two show whether one project is always pushed back)
log() { echo "$(date +%s) $kind $1 $load $emu $build $fg ${proj:--} $$" >> "${HISTORY_LOG:-$D/history.log}"; }
kind=$1; wait=$2
case "$kind" in emulator|build|test|worker|headless|yield) ;; *) echo "사용: $0 <emulator|build|test|worker|headless|yield> [--wait]" >&2; exit 64;; esac

proj_of_path() { sed -nE 's#^/[U]sers/[^/]+/(orca/workspaces|work)/([^/]+).*#\2#p'; }
proj_of_pid() { lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | proj_of_path; }
me=$(pwd -P | proj_of_path)
proj=${me:-$(pwd -P | sed -nE 's#^/[U]sers/[^/]+/\.orca/bots/([^/]+).*#bot:\1#p')}
# Look only at the executable position (^). Counting a grep or shell that merely has the name in its command line
# would make free slots look full.
emu_pids() { pgrep -f '^[^ ]*qemu-system'; }
build_pids() { pgrep -f '^/[^"]*bin/java .*(GradleWrapperMain|org.gradle.launcher.GradleMain)'; pgrep -x xcodebuild; pgrep -if '^[^ ]*godot[^ ]* .*--export'; }
# One browser = one main process without --type= (renderer and GPU processes are not counted)
test_pids() { ps -Ao pid=,command= | grep -E 'chrome-headless-shell|Chrome for Testing|headless_shell' | grep -v -- '--type=' | grep -v grep | awk '{print $1}'; }
mine() { [ -n "$me" ] || { echo 0; return; }; n=0; for p in $("$1"); do [ "$(proj_of_pid "$p")" = "$me" ] && n=$((n+1)); done; echo $n; }
# Another project that logged "waiting for a slot" in the last 6 minutes (a bit more than the 5 minutes of --wait)
if [ "$kind" = yield ]; then
  who=$(awk -v t="$(( $(date +%s) - 360 ))" -v me="${proj:--}" 'NF==9 && $2=="emulator" && $8!=me {r[$8]=$3; at[$8]=$1} END{for(p in r) if(r[p]=="WAIT_COUNT" && at[p]>=t) printf "%s ", p}' "${HISTORY_LOG:-$D/history.log}")
  [ -n "$who" ] && { echo "YIELD ${who}이(가) 에뮬레이터 자리를 기다림: 켜 둔 것을 끄고 6분 뒤 check.sh emulator --wait로 다시 받기"; exit 0; }
  echo "KEEP 기다리는 곳 없음: 그대로 이어서 하기"; exit 1
fi
half() { echo $(( ($1 + 1) / 2 )); }

check() {
  cores=$(sysctl -n hw.ncpu)
  load=$(sysctl -n vm.loadavg | awk '{print $2}')
  emu=$(( $(emu_pids | wc -l) + $(xcrun simctl list devices booted 2>/dev/null | grep -c '(Booted)') ))
  build=$(build_pids | wc -l | tr -d ' ')
  test=$(test_pids | wc -l | tr -d ' ')
  # Yielding work = PRI 20 or lower (taskpolicy -c utility is 20, -b is 4). nice does not yield, so it is not looked at.
  # Chrome may lower a headless browser to pri 4 on its own, so headless browsers are always counted by name.
  fg=$(ps -Ao pri=,pcpu=,comm= | awk '($1>20 || /headless_shell|chrome-headless|Chrome for Testing/){s+=$2} END{printf "%d", s/100}')
  busy=0; [ "$fg" -ge $(( cores / 3 )) ] && busy=1
  info="BUSY=$busy load=$load fg=$fg cores=$cores emulators=$emu/$MAX_EMU builds=$build/$MAX_BUILD tests=$test/$MAX_TEST project=${proj:-없음}"
  case "$kind" in worker|headless)
    usage=$(python3 "$D/usage_gate.py" "$kind") || { [ $? -eq 3 ] && { log HOLD_USAGE; echo "HOLD $usage ($info)"; return 3; }; }
    info="$info $usage" ;;
  esac
  if awk -v l="$load" -v c="$cores" 'BEGIN{exit !(l>c)}' && [ "$fg" -ge $(( cores / 2 )) ]; then
    if [ "${QUICK:-0}" = 1 ] && [ "$kind" = worker ]; then
      free=$(memory_pressure -Q | sed -nE 's/.*percentage: ([0-9]+)%.*/\1/p')
      [ "${free:-100}" -lt 20 ] && { log WAIT_MEM; echo "WAIT 메모리 여유 ${free}% ($info)"; return 1; }
      last=$(awk '$2=="worker" && $3=="OK_QUICK"{t=$1} END{print t+0}' "${HISTORY_LOG:-$D/history.log}")
      [ $(( $(date +%s) - last )) -lt 600 ] && { log WAIT_QUICK; echo "WAIT 10분 안에 다른 짧은 워커가 시작함 ($info)"; return 1; }
      log OK_QUICK; echo "OK 빠른 줄 ($info)"; return 0
    fi
    log WAIT_LOAD; echo "WAIT 맥 부하가 코어 수보다 높음 ($info)"; return 1
  fi
  [ "$busy" = 0 ] && [ "$kind" = test ] && { log OK; echo "OK ($info)"; return 0; }
  [ "$busy" = 0 ] && me=""   # when idle, the project share is not checked
  case "$kind" in
    emulator) [ "$emu" -ge "$MAX_EMU" ] && { log WAIT_COUNT; echo "WAIT 에뮬레이터·시뮬레이터가 이미 ${emu}개 ($info)"; return 1; }
              m=$(mine emu_pids); [ "$m" -ge "$(half $MAX_EMU)" ] && { log WAIT_PROJ; echo "WAIT $me 이 에뮬레이터를 이미 ${m}개 씀(프로젝트 몫 $(half $MAX_EMU)) ($info)"; return 1; } ;;
    build)    [ "$build" -ge "$MAX_BUILD" ] && { log WAIT_COUNT; echo "WAIT 빌드가 이미 ${build}개 ($info)"; return 1; }
              m=$(mine build_pids); [ "$m" -ge "$(half $MAX_BUILD)" ] && { log WAIT_PROJ; echo "WAIT $me 이 빌드를 이미 ${m}개 돌림(프로젝트 몫 $(half $MAX_BUILD)) ($info)"; return 1; } ;;
    test)     [ "$test" -ge "$MAX_TEST" ] && { log WAIT_COUNT; echo "WAIT 화면 시험 브라우저가 이미 ${test}개 ($info)"; return 1; }
              m=$(mine test_pids); [ "$m" -ge "$(half $MAX_TEST)" ] && { log WAIT_PROJ; echo "WAIT $me 이 화면 시험 브라우저를 이미 ${m}개 씀(프로젝트 몫 $(half $MAX_TEST)) ($info)"; return 1; } ;;
  esac
  log OK; echo "OK ($info)"; return 0
}

[ "$wait" != "--wait" ] && { check; exit $?; }
start=$(date +%s); told=0
while out=$(check); rc=$?; [ $rc -ne 0 ]; do
  echo "$out"
  [ $rc -eq 3 ] && exit 3
  mins=$(( ($(date +%s) - start) / 60 ))
  [ $mins -ge 30 ] && [ $told -eq 0 ] && { echo "LONG_WAIT ${mins}분째 기다림: $out"; told=1; }
  [ $mins -ge 120 ] && { echo "GIVE_UP 120분 넘게 기다림"; exit 2; }
  sleep 300
done
echo "$out"
