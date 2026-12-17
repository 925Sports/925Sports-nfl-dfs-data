// Base + Swaps tab: DK Classic, DK Showdown, FD Classic, FD Single Game.
// Checks legal rosters, salary cap, captain/MVP pricing, no duplicates, locks,
// exposure caps, and the DK/FD upload CSV format.
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, runGeneration, parseCsvLine, REPO_DIR } from './harness.mjs';

const SHOTS = process.env.SHOTS_DIR || '/workspace/nfl-shots';
fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + String(detail).slice(0, 220) : ''));
}

const FORMATS = [
  { key: 'dk-classic', label: 'DK Classic', site: 'dk', sd: false, slate: s => s === 'Classic 12/20 1:00PM, 11 Games' },
  { key: 'dk-showdown', label: 'DK Showdown', site: 'dk', sd: true, slate: s => /^Showdown/.test(s) && /SF @ LAC/.test(s) },
  { key: 'fd-classic', label: 'FD Classic', site: 'fd', sd: false, slate: s => /^FD Classic/.test(s) && /· Main$/.test(s) },
  { key: 'fd-single', label: 'FD Single Game', site: 'fd', sd: true, slate: s => /^FD Showdown/.test(s) && /SF/.test(s) },
];

async function buildAndGenerate(page, opts) {
  return page.evaluate((opts) => {
    switchWorkspace('base');
    clearBaseLineup();
    loadTopBase();
    if (opts.autoPivots !== false) autoBasePivots();
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const chk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = v; };
    set('baseVarCount', opts.n ?? 20);
    set('baseSwapCount', opts.swaps ?? 2);
    set('baseTol', opts.tol ?? 1500);
    set('baseRank', opts.rank ?? 'proj');
    set('baseMaxExp', opts.maxExp ?? 100);
    set('baseMinSal', opts.minSal ?? 0);
    set('baseMaxOwn', opts.maxOwn ?? '');
    chk('basePivotOnly', opts.pivotOnly !== false);
    chk('baseIncludeBase', !!opts.includeBase);
    if (opts.lockSlots) opts.lockSlots.forEach(i => { if (!baseLocks[i]) toggleBaseLock(i); });
    const t0 = performance.now();
    generateBaseVariations();
    const ms = Math.round(performance.now() - t0);
    const dump = (lu) => lu.map(e => ({ name: baseBare(e.p), key: basePKey(e.p), pos: basePosOf(e.p), team: normalizeTeam(e.p.Team || ''), opp: normalizeTeam(e.p.Opponent || ''), cpt: !!e.cpt, sal: baseEntrySalary(e), id: String(e.p.id || '') }));
    const cptIds = {};
    basePool().forEach(p => { const c = baseCptRowFor(p); if (c) cptIds[basePKey(p)] = String(c.id || ''); });
    return {
      slate: selectedSlate, cap: baseCapAmt(), ms,
      slots: baseSlotNames(),
      base: dump(baseLineup), baseSalary: baseSalaryOf(baseLineup), baseIssues: baseRuleIssues(baseLineup),
      locks: Object.keys(baseLocks).filter(k => baseLocks[k]).map(Number),
      vars: baseVariations.map(v => ({ lu: dump(v.lineup), salary: v.salary, fp: v.fp, own: v.own, isBase: v.isBase, moves: v.moves.length })),
      summary: document.querySelector('#baseResults .base-summary')?.innerText || document.getElementById('baseResults').innerText,
      csv: buildBaseUploadCsv(), cptIds,
      poolSize: basePool().length
    };
  }, opts);
}

function validate(fmt, r) {
  const probs = [];
  const sigs = new Set();
  const sigOf = (lu) => fmt.sd ? 'C:' + lu.find(e => e.cpt)?.key + '|' + lu.map(e => e.key).sort().join('|') : lu.map(e => e.key).sort().join('|');
  const baseSig = sigOf(r.base);
  r.vars.forEach((v, idx) => {
    const lu = v.lu;
    const tag = '#' + (idx + 1) + ' ';
    if (lu.length !== (fmt.sd ? 6 : 9)) probs.push(tag + 'size ' + lu.length);
    const keys = lu.map(e => e.key);
    if (new Set(keys).size !== keys.length) probs.push(tag + 'duplicate player');
    const sal = lu.reduce((s, e) => s + e.sal, 0);
    if (sal > r.cap) probs.push(tag + 'salary ' + sal + ' > ' + r.cap);
    if (Math.abs(sal - v.salary) > 0.5) probs.push(tag + 'salary mismatch');
    if (fmt.sd) {
      if (lu.filter(e => e.cpt).length !== 1 || !lu[0].cpt) probs.push(tag + 'captain slot');
      if (new Set(lu.map(e => e.team)).size < 2) probs.push(tag + 'one team only');
    } else {
      const slots = ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'FLEX', 'DST'];
      lu.forEach((e, i) => {
        const ok = slots[i] === 'FLEX' ? ['RB', 'WR', 'TE'].includes(e.pos) : e.pos === slots[i];
        if (!ok) probs.push(tag + e.name + ' (' + e.pos + ') in ' + slots[i]);
      });
      if (fmt.site === 'fd') {
        const cnt = {};
        lu.forEach(e => cnt[e.team] = (cnt[e.team] || 0) + 1);
        if (Object.values(cnt).some(n => n > 4)) probs.push(tag + 'FD >4 from one team');
      }
      if (new Set(lu.map(e => [e.team, e.opp].sort().join('@'))).size < 2) probs.push(tag + 'one game');
    }
    const sig = sigOf(lu);
    if (sigs.has(sig)) probs.push(tag + 'duplicate lineup');
    sigs.add(sig);
    if (sig === baseSig && !v.isBase) probs.push(tag + 'equals base');
  });
  return probs;
}

function checkCsv(fmt, r) {
  const lines = r.csv.csv.split(/\r?\n/).filter(Boolean);
  const header = lines[0];
  const want = fmt.sd ? (fmt.site === 'fd' ? 'MVP - 1.5X Points,AnyFLEX,AnyFLEX,AnyFLEX,AnyFLEX,AnyFLEX' : 'CPT,FLEX,FLEX,FLEX,FLEX,FLEX')
    : (fmt.site === 'fd' ? 'QB,RB,RB,WR,WR,WR,TE,FLEX,DEF' : 'QB,RB,RB,WR,WR,WR,TE,FLEX,DST');
  const probs = [];
  if (header !== want) probs.push('header ' + header);
  if (lines.length - 1 !== r.vars.length) probs.push('rows ' + (lines.length - 1) + ' vs ' + r.vars.length);
  if (r.csv.missing) probs.push('missing ids ' + r.csv.missing);
  lines.slice(1).forEach((ln, i) => {
    const cells = parseCsvLine(ln);
    if (cells.length !== (fmt.sd ? 6 : 9)) probs.push('row ' + i + ' cells ' + cells.length);
    cells.forEach(c => {
      if (fmt.site === 'fd') { if (!/^\d+-\d+:.+/.test(c)) probs.push('row ' + i + ' bad FD cell ' + c); }
      else if (!/^.+ \(\d+\)$/.test(c)) probs.push('row ' + i + ' bad DK cell ' + c);
    });
    if (fmt.sd && fmt.site === 'dk' && r.vars[i]) {
      const cpt = r.vars[i].lu[0];
      const wantId = r.cptIds[cpt.key];
      const got = (cells[0].match(/\((\d+)\)$/) || [])[1];
      if (wantId && got !== wantId) probs.push('row ' + i + ' CPT id ' + got + ' != ' + wantId);
    }
  });
  return probs;
}

async function run(viewport, mobile) {
  const b = await openBuilder({ statApi: path.join(REPO_DIR, 'stat_api_nfl.json'), viewport, isMobile: mobile, deviceScaleFactor: mobile ? 2 : 1 });
  const { page } = b;
  const tag = mobile ? 'mobile' : 'desktop';
  for (const fmt of FORMATS) {
    const slate = await page.evaluate(({ site }) => availableSlates.filter(s => site === "fd" ? /^FD /.test(s) : !/^FD /.test(s)), { site: fmt.site });
    const target = slate.find(fmt.slate);
    if (!target) { check(tag + ' ' + fmt.label + ': slate found', false, slate.join(' | ')); continue; }
    await page.evaluate((s) => updateSlate(s), target);
    const r = await buildAndGenerate(page, { n: 20, swaps: 2 });
    const wantCap = fmt.site === 'fd' ? 60000 : 50000;
    check(tag + ' ' + fmt.label + ': base from Load top proj is legal and under cap', r.base.length === (fmt.sd ? 6 : 9) && !r.baseIssues.length && r.baseSalary <= r.cap && r.cap === wantCap,
      '$' + r.baseSalary + ' / $' + r.cap + ' ' + r.baseIssues.join(',') + ' pool=' + r.poolSize);
    if (fmt.sd) {
      const c = r.base.find(e => e.cpt);
      const flexSal = await page.evaluate((k) => { const p = basePool().find(x => basePKey(x) === k); return p ? Number(p.salary) : 0; }, c.key);
      check(tag + ' ' + fmt.label + ': ' + (fmt.site === 'fd' ? 'MVP' : 'CPT') + ' priced at 1.5x', Math.abs(c.sal - Math.round(flexSal * 1.5)) <= 100 && r.slots[0] === (fmt.site === 'fd' ? 'MVP' : 'CPT'), c.name + ' ' + c.sal + ' vs flex ' + flexSal);
    }
    const probs = validate(fmt, r);
    check(tag + ' ' + fmt.label + ': variations generated', r.vars.length > 0, r.summary);
    check(tag + ' ' + fmt.label + ': all variations legal, under cap, no duplicates', r.vars.length > 0 && !probs.length, probs.slice(0, 4).join(' | ') || (r.vars.length + ' lineups, ' + r.ms + ' ms'));
    const cp = checkCsv(fmt, r);
    check(tag + ' ' + fmt.label + ': upload CSV format', r.vars.length > 0 && !cp.length, cp.slice(0, 3).join(' | ') || r.csv.name);

    const r3 = await buildAndGenerate(page, { n: 150, swaps: 3, pivotOnly: false, tol: 0 });
    const p3 = validate(fmt, r3);
    check(tag + ' ' + fmt.label + ': 3-swap auto mode legal, under cap, no duplicates', r3.vars.length > 0 && !p3.length, p3.slice(0, 4).join(' | ') || (r3.vars.length + ' lineups, ' + r3.ms + ' ms'));

    if (!mobile) {
      const rL = await buildAndGenerate(page, { n: 40, swaps: 3, pivotOnly: false, tol: 0, lockSlots: fmt.sd ? [0, 2] : [0, 3] });
      const lockedKeys = rL.locks.map(i => rL.base[i].key);
      const broken = rL.vars.filter(v => lockedKeys.some(k => !v.lu.some(e => e.key === k)));
      check(tag + ' ' + fmt.label + ': locked players kept in every variation', rL.vars.length > 0 && !broken.length && !validate(fmt, rL).length, rL.vars.length + ' lineups, ' + broken.length + ' broke locks');

      const rE = await buildAndGenerate(page, { n: 20, swaps: 3, pivotOnly: false, tol: 0, maxExp: 50 });
      const cnt = {};
      rE.vars.forEach(v => v.lu.forEach(e => cnt[e.key] = (cnt[e.key] || 0) + 1));
      const over = Object.entries(cnt).filter(([, n]) => n > 10);
      const top = Math.max(0, ...Object.values(cnt));
      check(tag + ' ' + fmt.label + ': 50% max exposure respected', rE.vars.length > 0 && !over.length, rE.vars.length + ' lineups, top exposure ' + top + '/' + rE.vars.length);

      const rLow = await buildAndGenerate(page, { n: 20, swaps: 2, rank: 'low' });
      const rProj = await buildAndGenerate(page, { n: 20, swaps: 2, rank: 'proj' });
      const avg = (vs) => vs.reduce((s, v) => s + v.own, 0) / Math.max(1, vs.length);
      check(tag + ' ' + fmt.label + ': lowest-ownership ranking lowers ownership', rLow.vars.length > 0 && avg(rLow.vars) <= avg(rProj.vars) + 1e-9 && !validate(fmt, rLow).length,
        'low ' + avg(rLow.vars).toFixed(1) + '% vs proj ' + avg(rProj.vars).toFixed(1) + '%');
    }

    await buildAndGenerate(page, { n: 20, swaps: 2 });
    await page.evaluate((i) => { baseActive = i; renderBaseLab(); }, fmt.sd ? 0 : 1);
    await page.evaluate(() => document.getElementById('panelBase').scrollIntoView());
    await page.waitForTimeout(300);
    await page.locator('#panelBase').screenshot({ path: path.join(SHOTS, 'base-swaps-' + fmt.key + '-' + tag + '.png') });
  }

  if (!mobile) {
    await page.evaluate(() => updateSlate('Classic 12/20 1:00PM, 11 Games'));
    await runGeneration(page, 3);
    const rb = await page.evaluate(() => { switchWorkspace('base'); clearBaseLineup(); loadBaseFromGenerated(); return { base: baseLineup.map(e => e && baseBare(e.p)), sal: baseSalaryOf(baseLineup), issues: baseRuleIssues(baseLineup), gen: generatedLineups.length }; });
    check('desktop: Use Builder #1 loads a legal base', rb.gen > 0 && rb.base.every(Boolean) && !rb.issues.length, rb.base.join(', ') + ' $' + rb.sal);

    const rs = await page.evaluate(() => { const before = baseLineup.filter(Boolean).length; updateSlate(availableSlates.find(s => /^Showdown/.test(s))); switchWorkspace('base'); renderBaseLab(); return { before, after: baseLineup.filter(Boolean).length, slots: baseSlotNames() }; });
    check('desktop: switching slate resets the base and slot labels', rs.before > 0 && rs.after === 0 && rs.slots[0] === 'CPT', JSON.stringify(rs));
  } else {
    const m = await page.evaluate(() => {
      const h = (el) => el ? Math.round(el.getBoundingClientRect().height) : 0;
      const inp = document.getElementById('baseVarCount');
      return { gen: h(document.getElementById('baseGenerateBtn')), add: h(document.querySelector('#baseAvail .base-add')), lock: h(document.querySelector('#baseLineup .base-lock')), font: inp ? getComputedStyle(inp).fontSize : '', overflowX: document.documentElement.scrollWidth > window.innerWidth + 1 };
    });
    check('mobile: Base + Swaps tap targets >= 40px and inputs 16px', m.gen >= 40 && m.add >= 40 && m.lock >= 40 && parseFloat(m.font) >= 16, JSON.stringify(m));
    check('mobile: no horizontal page overflow on Base + Swaps', !m.overflowX);
  }
  const errs = b.errors.filter(e => !/404/.test(e));
  check(tag + ': no console/page errors', errs.length === 0, errs.slice(0, 3).join(' | '));
  await b.close();
}

await run({ width: 1400, height: 1000 }, false);
await run({ width: 390, height: 844 }, true);
const pass = results.filter(r => r.ok).length;
console.log('\n' + pass + '/' + results.length + ' checks passed. Screenshots: ' + SHOTS);
process.exit(pass === results.length ? 0 : 1);
