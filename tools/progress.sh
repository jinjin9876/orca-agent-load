#!/bin/bash
# Lets a job report its own progress. It shows as a bar in the panel's Jobs tab.
# Usage: progress.sh <title> <done> <total> [unit]     e.g. progress.sh "Generating files" 312 500 files
# Call it from a running script: the bar disappears when the caller ends or nothing changes for 30 minutes.
# The project is taken from the calling folder. There is one file per project and title, so calling again overwrites it.
set -eu
if [ $# -lt 3 ]; then
  sed -n '3p' "$0" >&2
  exit 64
fi
DIR=${PROGRESS_DIR:-$HOME/.orca/bots/_shared/progress}
mkdir -p "$DIR"
# -I: do not import a json.py or the like lying in the calling folder.
PID=$PPID exec /usr/bin/python3 -I - "$DIR" "$@" <<'PY'
import hashlib, json, math, os, re, sys, tempfile, time

folder, title, done, total = sys.argv[1:5]
unit = sys.argv[5] if len(sys.argv) > 5 else ''
try:
    done, total = float(done), float(total)
    if not (math.isfinite(done) and math.isfinite(total) and total > 0):
        raise ValueError
except ValueError:
    sys.exit('Done and total must be numbers, and total must be greater than 0')
number = lambda x: int(x) if x == int(x) else x
here = os.path.realpath(os.getcwd())
home = os.path.realpath(os.path.expanduser('~'))
found = re.match(re.escape(home) + r'/(?:orca/workspaces|work)/([^/]+)', here)
bot = re.match(re.escape(home) + r'/\.orca/bots/([^/]+)', here)
project = found.group(1) if found else 'bot:' + bot.group(1) if bot else ''
name = hashlib.sha1(f'{project}\n{title}'.encode()).hexdigest()[:12]
fd, temp = tempfile.mkstemp(dir=folder, suffix='.tmp')
with os.fdopen(fd, 'w') as f:
    json.dump({'project': project, 'title': title, 'done': number(done), 'total': number(total), 'unit': unit,
               'pid': int(os.environ['PID']), 'updatedAt': int(time.time())}, f, ensure_ascii=False)
os.replace(temp, os.path.join(folder, name + '.json'))
PY
