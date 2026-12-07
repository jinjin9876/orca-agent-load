#!/usr/bin/env python3
"""Wait summary per project, to see whether tickets are needed.
Reads only the 9-field lines of history.log: time kind result load emulators builds fg project pid.
One wait = the same project and kind from WAIT until OK (a gap of more than 20 minutes in the records counts as giving up).
Cutting in = how many times another project got a slot of the same kind with OK during that wait. A long wait cut in on many times is the sign that tickets are needed.
Usage: wait_report.py [start YYYY-MM-DD] [end YYYY-MM-DD (inclusive)] | --selftest
"""
import os, sys, time
GAP = 1200


def episodes(rows):
    out, cur = [], {}
    for t, kind, res, proj in rows:
        k = (proj, kind)
        e = cur.get(k)
        if e and t - e['last'] > GAP:
            out.append({**cur.pop(k), 'end': e['last'], 'got': False}); e = None
        if res.startswith('WAIT'):
            e = cur.setdefault(k, {'proj': proj, 'kind': kind, 'start': t, 'passed': 0, 'why': {}})
            e['last'] = t; e['why'][res] = e['why'].get(res, 0) + 1
        elif res.startswith('OK'):
            if e:
                out.append({**cur.pop(k), 'end': t, 'got': True})
            for (p, kd), o in cur.items():
                if res == 'OK' and kd == kind and p != proj and t - o['last'] <= GAP:
                    o['passed'] += 1
    return out + [{**e, 'end': e['last'], 'got': False} for e in cur.values()]


def selftest():
    r = [(0, 'build', 'WAIT_COUNT', 'A'), (60, 'build', 'OK', 'B'), (300, 'build', 'WAIT_LOAD', 'A'), (600, 'build', 'OK', 'A'), (700, 'build', 'WAIT_COUNT', 'C')]
    a, c = episodes(r)
    assert (a['proj'], a['end'] - a['start'], a['passed'], a['got']) == ('A', 600, 1, True)
    assert c['proj'] == 'C' and not c['got']
    print('selftest OK')


if __name__ == '__main__':
    if '--selftest' in sys.argv:
        sys.exit(selftest())
    day = lambda s: time.mktime(time.strptime(s, '%Y-%m-%d'))
    lo = day(sys.argv[1]) if len(sys.argv) > 1 else 0
    hi = day(sys.argv[2]) + 86400 if len(sys.argv) > 2 else 9e18
    rows = []
    for l in open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'history.log')):
        p = l.split()
        if len(p) == 9 and lo <= int(p[0]) < hi:
            rows.append((int(p[0]), p[1], p[2], p[7]))
    eps = episodes(rows)
    print(f'{len(rows)} records, {len(eps)} waits')
    g = {}
    for e in eps:
        g.setdefault((e['proj'], e['kind']), []).append(e)
    for (p, k), v in sorted(g.items(), key=lambda x: -max(e['end'] - e['start'] for e in x[1])):
        d = [(e['end'] - e['start']) // 60 for e in v]
        print(f"{p} {k}: {len(v)} waits, {sum(d)} min in total, longest {max(d)} min, {sum(x >= 30 for x in d)} over 30 min, cut in on {sum(e['passed'] for e in v)} times, {sum(not e['got'] for e in v)} ended without a slot")
    q = [r[2] for r in rows if r[2] in ('OK_QUICK', 'OK_NORMAL', 'DONE', 'TIMEOUT')]
    print('quick lane:', {k: q.count(k) for k in sorted(set(q))} or 'never used')
    print('10 longest waits:')
    for e in sorted(eps, key=lambda e: e['start'] - e['end'])[:10]:
        print(f"  {time.strftime('%m-%d %H:%M', time.localtime(e['start']))} {e['proj']} {e['kind']} {(e['end']-e['start'])//60} min, cut in on {e['passed']} times {e['why']}")
