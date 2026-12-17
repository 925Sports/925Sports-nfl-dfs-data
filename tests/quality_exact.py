#!/usr/bin/env python3
"""Exact reference for the optimizer quality benchmark.

Reads tests/results/quality/*.json written by quality.bench.mjs and, with an exact MILP
solver (HiGHS via PuLP), computes for every scenario:
  * opt_rules : best lineup under the builder's own constraint model (all built-in rules,
                user settings, salary floor, ownership band), scored on true projections
  * opt_pure  : best lineup under roster + salary cap only
  * seq_ref   : the exact sequential reference field (N lineups, same rules, min-unique
                vs EVERY earlier lineup, exposure caps), no randomness
and checks every builder lineup for rule / setting violations.
  pip install pulp highspy ;  python3 quality_exact.py [TAG ...]
"""
import json, glob, os, sys, itertools, statistics
import pulp

HERE = os.path.dirname(os.path.abspath(__file__))
QDIR = os.path.join(HERE, 'results', 'quality')
SOLVER = pulp.HiGHS(msg=False, timeLimit=20) if 'HiGHS' in pulp.listSolvers(onlyAvailable=True) else pulp.PULP_CBC_CMD(msg=False)

def fp_index(pool):
    idx = {}
    for p in pool:
        slot = p['slot']
        if slot in ('Captain', 'CPT', 'MVP'):
            idx[(p['bn'], 'Captain')] = p
        elif slot:
            idx[(p['bn'], 'FLEX')] = p
        else:
            idx[(p['bn'], None)] = p
    return idx

def var_player(vn, idx, sd):
    cut = vn.rfind('_'); bn, slot = vn[:cut], vn[cut + 1:]
    if sd:
        return idx.get((bn, 'Captain' if slot in ('Captain', 'CPT', 'MVP') else 'FLEX')), bn, slot
    return idx.get((bn, None)), bn, slot

def solve(model, idx, sd, extra=None, pure=False, seq_prev=None, uniq=0, caps=None):
    cons = model['constraints']; vs = model['variables']
    prob = pulp.LpProblem('dfs', pulp.LpMaximize)
    x = {v: pulp.LpVariable('x%d' % i, cat='Binary') for i, v in enumerate(vs)}
    obj = []
    for v in vs:
        p, bn, slot = var_player(v, idx, sd)
        obj.append((p['fp'] if p else 0.0) * x[v])
    prob += pulp.lpSum(obj)
    slotnames = set(['QB', 'RB', 'WR', 'TE', 'FLEX', 'DST', 'Captain', 'CPT', 'MVP', 'DEF', 'K'])
    names = set(model.get('_names', []))
    for c, b in cons.items():
        if pure:
            keep = c in slotnames or c in names or c == 'salary'
            if not keep: continue
            if c == 'salary': b = {'max': b.get('max')}
        terms = [vs[v][c] * x[v] for v in vs if c in vs[v] and vs[v][c] != 0]
        if not terms: continue
        e = pulp.lpSum(terms)
        if 'equal' in b and b['equal'] is not None: prob += e == b['equal']
        else:
            if b.get('min') is not None and b['min'] > -1e8: prob += e >= b['min']
            if b.get('max') is not None and b['max'] < 1e8: prob += e <= b['max']
    if seq_prev:
        size = 6 if sd else 9
        for prev in seq_prev:
            pv = [x[v] for v in prev if v in x]
            if pv: prob += pulp.lpSum(pv) <= max(0, len(pv) - uniq) if uniq > 0 else pulp.lpSum(pv) <= len(pv) - 1
    if caps:
        for key, (vars_, cap) in caps.items():
            prob += pulp.lpSum(x[v] for v in vars_ if v in x) <= cap
    st = prob.solve(SOLVER)
    if pulp.LpStatus[prob.status] != 'Optimal': return None, None
    chosen = [v for v in vs if x[v].value() and x[v].value() > 0.5]
    return pulp.value(prob.objective), chosen

def lineup_vars(lu, sd):
    out = []
    for p in lu['p']:
        s = p['slot']
        if sd: out.append(p['bn'] + '_' + ('Captain' if s in ('CPT',) else 'FLEX'))
        else:
            base = ''.join(ch for ch in s if not ch.isdigit())
            out.append(p['bn'] + '_' + base)
    return out

def check_lineup(lu, model, sd, idx):
    """Return list of violated model constraints (tries FLEX reassignment for Classic)."""
    vs = model['variables']; cons = model['constraints']
    base = lineup_vars(lu, sd)
    cands = [base]
    if not sd:
        flex_i = [i for i, v in enumerate(base) if v.endswith('_FLEX')]
        if flex_i:
            fi = flex_i[0]
            for i, v in enumerate(base):
                if v.rsplit('_', 1)[1] in ('RB', 'WR', 'TE'):
                    alt = list(base)
                    a_bn, a_s = v.rsplit('_', 1); f_bn, _ = base[fi].rsplit('_', 1)
                    alt[i] = f_bn + '_' + a_s; alt[fi] = a_bn + '_FLEX'
                    # flex player must be eligible for a_s
                    cands.append(alt)
    best = None
    for vv in cands:
        bad = []
        missing = [v for v in vv if v not in vs]
        if missing: bad.append('not_in_model:' + ','.join(missing))
        for c, b in cons.items():
            s = sum(vs[v].get(c, 0) for v in vv if v in vs)
            if 'equal' in b and b['equal'] is not None:
                if abs(s - b['equal']) > 1e-6: bad.append(c)
            else:
                if b.get('min') is not None and s < b['min'] - 1e-6: bad.append(c)
                if b.get('max') is not None and s > b['max'] + 1e-6: bad.append(c)
        if best is None or len(bad) < len(best): best = bad
        if not bad: break
    return best

def analyze(d):
    sd = d['settings']['isSd']; idx = fp_index(d['pool']); model = d['model']
    if not model or 'error' in model: return {'name': d['name'], 'error': 'no model'}
    model['_names'] = list({p['bn'] for p in d['pool']})
    N = len(d['lineups']); n_req = d['settings']['n']
    lus = d['lineups']
    pts = sorted([l['pts'] for l in lus], reverse=True)
    opt_rules, ch = solve(model, idx, sd)
    opt_pure, chp = solve(model, idx, sd, pure=True)
    # exact sequential reference: min-unique vs all, exposure caps per displayName (per slot row in SD)
    uniq = int(d['settings']['minUnique'] or 0)
    capn = max(1, int(d['settings']['maxExposure'] * n_req + 1e-9))
    groups = {}
    for v in model['variables']:
        p, bn, slot = var_player(v, idx, sd)
        key = (bn, 'Captain' if sd and slot == 'Captain' else ('FLEX' if sd else ''))
        groups.setdefault(key, []).append(v)
    seq = []; seq_pts = []
    cache = os.path.join(QDIR, 'ref.' + d['name'] + '.json')
    if os.path.exists(cache):
        seq_pts = json.load(open(cache))
    elif os.environ.get('NOSEQ') != '1':
        for k in range(n_req):
            counts = {}
            for s in seq:
                for v in s:
                    p, bn, slot = var_player(v, idx, sd)
                    key = (bn, 'Captain' if sd and slot == 'Captain' else ('FLEX' if sd else ''))
                    counts[key] = counts.get(key, 0) + 1
            caps = {key: (vs_, capn - counts.get(key, 0)) for key, vs_ in groups.items() if counts.get(key, 0) > 0}
            val, chs = solve(model, idx, sd, seq_prev=seq, uniq=uniq, caps=caps)
            if val is None: break
            seq.append(chs); seq_pts.append(val)
        json.dump(seq_pts, open(cache, 'w'))
    # adherence
    size = 6 if sd else 9
    viol = {'rules': 0, 'salary': 0, 'band': 0, 'exposure_players': 0, 'min_unique_pairs': 0, 'duplicates': 0, 'improper': 0, 'roster': 0}
    rule_names = {}
    for l in lus:
        bad = check_lineup(l, model, sd, idx)
        if bad:
            viol['rules'] += 1
            for b in bad: rule_names[b.split(':')[0]] = rule_names.get(b.split(':')[0], 0) + 1
        if not l['proper']: viol['improper'] += 1
        if len(l['p']) != size or len({p['bn'] for p in l['p']}) != size: viol['roster'] += 1
        s = l['sal']
        if s > d['settings']['maxSalary'] + 1e-6 or s < d['settings']['minSalary'] - 1e-6: viol['salary'] += 1
        lo, hi = d['settings']['band']
        if l['own'] < lo - 1e-6 or l['own'] > hi + 1e-6: viol['band'] += 1
    cnt = {}
    for l in lus:
        for p in l['p']:
            key = p['dn']
            cnt[key] = cnt.get(key, 0) + 1
    viol['exposure_players'] = sum(1 for k, c in cnt.items() if c > capn)
    sets = [frozenset((p['bn'], p['slot'] == 'CPT') for p in l['p']) for l in lus]
    sigs = set()
    for s_ in sets:
        if s_ in sigs: viol['duplicates'] += 1
        sigs.add(s_)
    if uniq > 0:
        for a, b in itertools.combinations(range(len(sets)), 2):
            if size - len(sets[a] & sets[b]) < uniq: viol['min_unique_pairs'] += 1
    ref_sorted = sorted(seq_pts, reverse=True)
    def avg(a, k=None): a = a[:k] if k else a; return round(sum(a) / len(a), 2) if a else None
    return {
        'name': d['name'], 'slate': d['role'], 'n': N, 'n_req': n_req, 'secs': round(d['ms'] / 1000, 1),
        'settings': d['spec'], 'opt_rules': round(opt_rules, 2) if opt_rules is not None else None,
        'opt_pure': round(opt_pure, 2) if opt_pure is not None else None,
        'top': round(pts[0], 2) if pts else None,
        'gap_top_vs_rules': round(opt_rules - pts[0], 2) if (pts and opt_rules is not None) else None,
        'gap_top_vs_pure': round(opt_pure - pts[0], 2) if (pts and opt_pure is not None) else None,
        'avg_top10': avg(pts, 10), 'avg_all': avg(pts), 'min': round(pts[-1], 2) if pts else None,
        'ref_avg_top10': avg(ref_sorted, 10), 'ref_avg_all': avg(ref_sorted), 'ref_n': len(seq_pts),
        'violations': viol, 'rule_violation_names': dict(sorted(rule_names.items(), key=lambda kv: -kv[1])[:8]),
    }

def main():
    tags = sys.argv[1:] or ['before', 'after']
    report = {}
    for tag in tags:
        files = sorted(glob.glob(os.path.join(QDIR, '*.' + tag + '.json')))
        rows = []
        for f in files:
            d = json.load(open(f)); r = analyze(d); rows.append(r)
            print(tag, json.dumps(r))
        report[tag] = rows
    json.dump(report, open(os.path.join(QDIR, 'report.' + '-'.join(tags) + '.json'), 'w'), indent=1)
    # markdown table
    lines = ['| scenario | run | n | secs | opt (rules) | top | gap | top-10 avg | ref top-10 | field avg | ref field avg | min-unique pair viol. | rule viol. | roster/blank viol. | exposure viol. |',
             '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|']
    names = sorted({r['name'] for rows in report.values() for r in rows})
    for nm in names:
        for tag in tags:
            r = next((x for x in report[tag] if x['name'] == nm), None)
            if not r or 'error' in r: continue
            v = r['violations']
            lines.append('| %s | %s | %d | %.1f | %s | %s | %s | %s | %s | %s | %s | %d | %d | %d | %d |' % (nm, tag, r['n'], r['secs'], r['opt_rules'], r['top'], r['gap_top_vs_rules'],
                r['avg_top10'], r['ref_avg_top10'], r['avg_all'], r['ref_avg_all'], v['min_unique_pairs'], v['rules'], v['roster'], v['exposure_players']))
    md = '\n'.join(lines) + '\n'
    open(os.path.join(QDIR, 'report.' + '-'.join(tags) + '.md'), 'w').write(md)
    print(md)
    # gate for the "after" engine: no blank players, no min-unique misses, top lineup within 0.05 of the exact optimum when randomness is 0
    if os.environ.get('GATE'):
        bad = []
        for r in report[tags[-1]]:
            if 'error' in r: bad.append(r['name'] + ': ' + r['error']); continue
            v = r['violations']
            if v['roster']: bad.append(r['name'] + ': roster/blank players %d' % v['roster'])
            if v['min_unique_pairs']: bad.append(r['name'] + ': min-unique pairs %d' % v['min_unique_pairs'])
            if v['exposure_players']: bad.append(r['name'] + ': exposure %d' % v['exposure_players'])
            if r['gap_top_vs_rules'] is not None and r['gap_top_vs_rules'] > 0.05: bad.append(r['name'] + ': top gap %.2f' % r['gap_top_vs_rules'])
            if r['n'] < r['n_req']: bad.append(r['name'] + ': only %d/%d lineups' % (r['n'], r['n_req']))
        print('GATE', 'PASS' if not bad else 'FAIL', bad)
        sys.exit(1 if bad else 0)

if __name__ == '__main__':
    main()
