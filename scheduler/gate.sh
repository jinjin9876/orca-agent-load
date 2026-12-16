#!/bin/bash
{
# Usage: gate.sh <build|emulator|test> <seconds to wait> [--dir <folder>] [--sim <device name or UDID>] [--keep <kind,...>]
# --keep: keeps the slot reservation (90 seconds) that an earlier gate in the same command got alive while waiting.
# Exit code 0 = no slot within that time (do not start the command). Anything else = go ahead and start.
# gate_hook.py puts `gate.sh ... && exit 75` in front of the command. So any breakage must end non-zero, and then the command runs.
# The whole body is wrapped in { }: a copy cut short is a syntax error (non-zero), so the command is not blocked.
# All output goes to stderr. If a slot is free at once, it writes nothing.
skip() { echo "NOTE gate: $1. starting anyway" >&2; exit 1; }
[ "${MAC_LOAD_GATE:-}" = 0 ] && exit 1
kind=${1:-}; secs=${2:-}
case "$kind" in build|emulator|test) ;; *) skip "kind must be build, emulator or test" ;; esac
case "$secs" in ''|0*|*[!0-9]*|?????*) skip "seconds to wait must be 1-7200" ;; esac
[ "$secs" -le 7200 ] || skip "seconds to wait must be 1-7200"
shift 2
dir=; sim=; keep=
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || skip "--dir needs a value"; dir=$2 ;;
    --sim) [ $# -ge 2 ] || skip "--sim needs a value"; sim=$2 ;;
    --keep)
      [ $# -ge 2 ] || skip "--keep needs a value"; keep=$2
      case "$keep" in build|emulator|test|build,emulator|build,test|emulator,build|emulator,test|test,build|test,emulator) ;; *) skip "--keep takes kind names" ;; esac ;;
    *) skip "unknown argument" ;;
  esac
  shift 2
done
case "$0" in /*) D=${0%/*} ;; */*) D=$PWD/${0%/*} ;; *) D=$PWD ;; esac
# An old check.sh left over while files are being moved does not know WAIT_MAX and would wait 120 minutes.
grep -q WAIT_MAX "$D/check.sh" 2>/dev/null || skip "the check tool is missing or an old version"
# Booting a simulator that is already booted does not use a new slot. Only when the name or UDID matches as a whole.
if [ -n "$sim" ]; then
  # ticket.py runs simctl with a limit of 10 seconds (it can hang); on a timeout nothing is printed, so no simulator matches
  python3 "$D/ticket.py" simctl-booted 2>/dev/null </dev/null |
    sed -nE '/\(Booted\)/{s/^ +//;h;s/ \([0-9A-Fa-f-]{36}\) \(Booted\).*//p;g;s/.*\(([0-9A-Fa-f-]{36})\) \(Booted\).*/\1/p;}' |
    grep -Fxiq -- "$sim" && exit 1
fi
# The project share is judged by the folder check.sh is called from. If it cannot move there, it is called from the current folder.
[ -n "$dir" ] && CDPATH= cd -- "$dir" 2>/dev/null

# Reads check.sh's lines through a named pipe so they can be shown as they arrive.
T=$(mktemp -d "${TMPDIR:-/tmp}/mac-load-gate.XXXXXX" 2>/dev/null) || skip "could not make a temp folder"
clean() { rm -f "$T/out" "$T/last" "$T/waited"; rmdir "$T" 2>/dev/null; }
mkfifo "$T/out" 2>/dev/null || { clean; skip "could not make a temp pipe"; }
start=$(date +%s); cpid=; rpid=; wpid=
# If the caller interrupts, end check.sh too and die by the same signal. Just exiting would let the calling shell start
# the heavy command on the next line (Ctrl+C pressed, build starts anyway). The ticket is cleaned up here as well: when
# the whole group is signalled, check.sh may get our second signal while cleaning up and fail to finish.
stop() {
  kill $cpid $rpid $wpid 2>/dev/null
  [ -n "$cpid" ] && rm -f "$D/queue/$cpid.json"
  clean; trap - "$1"; kill -s "$1" $$; exit 1
}
for s in TERM INT HUP; do trap "stop $s" $s; done
# If only the calling shell dies we would keep a place in the queue that nobody will use. Check every 5 seconds and stop once it is gone.
parent=$PPID
if [ "$parent" -gt 1 ]; then
  # The watcher ends too when the gate is gone, so it never signals another process that got the same pid.
  ( while kill -0 "$parent"; do kill -0 $$ || exit 0; /bin/sleep 5; done; kill -0 $$ && kill -TERM $$ ) </dev/null >/dev/null 2>&1 &
  wpid=$!
fi
while IFS= read -r line || [ -n "$line" ]; do
  printf '%s\n' "$line" > "$T/last"
  case "$line" in WAIT*|LONG_WAIT*) printf '%s\n' "$line" >&2; : > "$T/waited" ;; esac
done < "$T/out" &
rpid=$!
TICKET_KEEP=$keep WAIT_MAX=$secs TICKET_CLAIM=1 "$D/check.sh" "$kind" --wait > "$T/out" 2>/dev/null &
cpid=$!
wait $cpid; rc=$?
cpid=  # never signal a reaped pid again
wait $rpid; rpid=
[ -n "$wpid" ] && kill $wpid 2>/dev/null
wpid=
waited=$(( $(date +%s) - start ))
said="${waited}s"; [ $waited -ge 60 ] && said="$(( waited / 60 )) min"
last=$(cat "$T/last" 2>/dev/null); had_to_wait=
[ -f "$T/waited" ] && had_to_wait=1
clean
# A broken bash also exits 2. Only a last line of GIVE_UP counts as "did not get it".
if [ $rc -eq 2 ]; then
  case "$last" in GIVE_UP*)
    size=$({ wc -c < "$D/gate.log"; } 2>/dev/null)  # also hides the shell error when the file is missing
    [ "${size:-0}" -le 262144 ] && { echo "$(date +%s) GIVE_UP $kind $waited" >> "$D/gate.log"; } 2>/dev/null
    echo "Did not get a slot, so not starting (waited ${said}). Calling the same command again with run_in_background waits longer." >&2
    exit 0 ;;
  esac
fi
[ $rc -eq 0 ] && [ -n "$had_to_wait" ] && echo "Got a slot (waited ${said})" >&2
exit 1
}
