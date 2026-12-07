#!/usr/bin/env python3
"""Weekly usage limits. Called by check.sh for worker and headless.
Usage: usage_gate.py <worker|headless>   exit code 0 = OK to start, 3 = hold
- Reads the weekly usage % of the selected Claude account from `orca account list --json`. If it cannot read it, it does not block and reports USAGE=?.
- 80% or more: new work that is not urgent (worker, headless) is held. URGENT=1 (the owner is waiting or asked for it directly) lets it through.
- 90% or more: new unattended runs (headless) are held even with URGENT=1. Only OWNER_OK=1 (the owner knows the usage and said to continue) lets it through.
"""
import json, os, subprocess, sys

HOLD_NEW, HOLD_HEADLESS = 80, 90


def decide(kind, pct, urgent, owner_ok):
    """Returns the reason to hold back. An empty string means go."""
    if pct is None or owner_ok:
        return ''
    if kind == 'headless' and pct >= HOLD_HEADLESS:
        return f'weekly usage {pct:.0f}%: from {HOLD_HEADLESS}% all new unattended runs are held'
    if pct >= HOLD_NEW and not urgent:
        return f'weekly usage {pct:.0f}%: from {HOLD_NEW}% new work that is not urgent is held'
    return ''


def weekly():
    orca = '/Applications/Orca.app/Contents/Resources/bin/orca'
    try:
        out = subprocess.run([orca, 'account', 'list', '--json'], capture_output=True, text=True, timeout=30, check=True).stdout
        return float(json.loads(out)['result']['rateLimits']['claude']['weekly']['usedPercent'])
    except Exception:
        return None


def selftest():
    assert decide('worker', 79, False, False) == ''
    assert decide('worker', 80, False, False) and decide('headless', 80, False, False)
    assert decide('worker', 95, True, False) == '' and decide('headless', 89, True, False) == ''
    assert decide('headless', 90, True, False)
    assert decide('headless', 99, False, True) == ''
    assert decide('headless', None, False, False) == ''
    print('selftest OK')


if __name__ == '__main__':
    if '--selftest' in sys.argv:
        sys.exit(selftest())
    pct = float(os.environ['USAGE_PCT']) if os.environ.get('USAGE_PCT') else weekly()  # USAGE_PCT is for tests
    why = decide(sys.argv[1], pct, os.environ.get('URGENT') == '1', os.environ.get('OWNER_OK') == '1')
    print(why or ('USAGE=?(could not read, not blocking)' if pct is None else f'USAGE={pct:.0f}%'))
    sys.exit(3 if why else 0)
