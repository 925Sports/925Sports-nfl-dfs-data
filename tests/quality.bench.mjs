// Optimizer quality benchmark (dump phase).
// Runs the real builder on several slates/settings, records every lineup, the runtime,
// the settings, the pool and the builder's own constraint model (no randomness), so
// quality_exact.py can compute the true optimum with an exact MILP solver (HiGHS).
//   cd tests && node quality.bench.mjs            -> results/quality/<label>.json
//   python3 quality_exact.py                     -> results/quality/report.json + report.md
// Env: SCEN (comma filter on scenario names), COUNT (lineups, default 150), TAG (file suffix)
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, resetState, TESTS_DIR, REPO_DIR } from './harness.mjs';

const OUT = path.join(TESTS_DIR, 'results', 'quality');
fs.mkdirSync(OUT, { recursive: true });
const COUNT = Number(process.env.COUNT || 150);
const TAG = process.env.TAG || 'run';
const FILTER = (process.env.SCEN || '').split(',').filter(Boolean);
const statApi = fs.existsSync(path.join(REPO_DIR, 'stat_api_nfl.json')) ? path.join(REPO_DIR, 'stat_api_nfl.json') : path.join(TESTS_DIR, 'fixtures', 'stat_api_nfl.sample.json');

const SLATES = {
  dkMain: { site: 'dk', re: '^Classic .*1:00\\s*PM, \\d+ Games$' },
  dkSd:   { site: 'dk', re: '^Showdown Captain Mode .*\\((SF @ LAC|LAC @ SF)\\)' },
  fdMain: { site: 'fd', re: '^FD Classic .*1:00\\s*PM' },
  fdSg:   { site: 'fd', re: '^FD Showdown.*(SF @ LAC|LAC @ SF)' },
};
// settings: rand (0-80 slider %), uniq, maxExp (%), auto (QB/CPT stack), band [lo,hi] or null
const SCENARIOS = [
  { name: 'dkMain-default',     slate: 'dkMain', s: { rand: 30, uniq: 1, maxExp: 100 } },
  { name: 'dkMain-norand',      slate: 'dkMain', s: { rand: 0,  uniq: 2, maxExp: 60 } },
  { name: 'dkMain-constrained', slate: 'dkMain', s: { rand: 20, uniq: 3, maxExp: 40, auto: true, band: [70, 150] } },
  { name: 'dkSd-default',       slate: 'dkSd',   s: { rand: 30, uniq: 1, maxExp: 100 } },
  { name: 'dkSd-norand',        slate: 'dkSd',   s: { rand: 0,  uniq: 1, maxExp: 70 } },
  { name: 'dkSd-constrained',   slate: 'dkSd',   s: { rand: 20, uniq: 2, maxExp: 50, auto: true } },
  { name: 'fdMain-default',     slate: 'fdMain', s: { rand: 30, uniq: 1, maxExp: 100 } },
  { name: 'fdMain-norand',      slate: 'fdMain', s: { rand: 0,  uniq: 2, maxExp: 60 } },
  { name: 'fdMain-constrained', slate: 'fdMain', s: { rand: 20, uniq: 3, maxExp: 40, auto: true } },
  { name: 'fdSg-default',       slate: 'fdSg',   s: { rand: 30, uniq: 1, maxExp: 100 } },
  { name: 'fdSg-norand',        slate: 'fdSg',   s: { rand: 0,  uniq: 1, maxExp: 70 } },
  { name: 'fdSg-constrained',   slate: 'fdSg',   s: { rand: 20, uniq: 2, maxExp: 50, auto: true } },
].filter(x => !FILTER.length || FILTER.some(f => x.name.includes(f)));

const b = await openBuilder({ statApi, viewport: { width: 1400, height: 1000 } });
const { page, errors } = b;
const summary = [];
for (const sc of SCENARIOS) {
  const sl = SLATES[sc.slate];
  await resetState(page);
  const role = await page.evaluate(async ({ site, re }) => {
    try { setSite(site); } catch (e) {}
    await new Promise(r => setTimeout(r, 400));
    const rx = new RegExp(re);
    const roles = [...new Set(rawData.map(x => x.Role))].filter(x => rx.test(x));
    // biggest slate wins (main)
    roles.sort((a, b) => rawData.filter(x => x.Role === b).length - rawData.filter(x => x.Role === a).length);
    if (!roles[0]) return null;
    updateSlate(roles[0]);
    await new Promise(r => setTimeout(r, 500));
    return roles[0];
  }, sl);
  if (!role) { console.log('SKIP ' + sc.name + ' (no slate)'); continue; }
  const res = await page.evaluate(async ({ s, count }) => {
    const set = (id, v, fn) => { const el = document.getElementById(id); if (el) { el.value = v; } try { fn && fn(); } catch (e) {} };
    set('randomnessSlider', s.rand, updateRandomness);
    set('minUniqueInput', s.uniq, updateMinUnique);
    set('maxExposureSlider', s.maxExp, () => updateMaxExposure(true));
    const isSd = isShowdownSlateName(selectedSlate);
    const auto = document.getElementById(isSd ? 'showdownAutoStack' : 'autoStack'); if (auto) auto.checked = !!s.auto;
    const other = document.getElementById(isSd ? 'autoStack' : 'showdownAutoStack'); if (other) other.checked = false;
    const band = s.band || [0, 500];
    set('minOwnershipSlider', band[0]); set('maxOwnershipSlider', band[1], updateOwnershipRange);
    numLineups = count; set('numLineupsInput', count, updateNumLineups);
    const modal = [];
    const orig = window.showConstraintWarningModal;
    window.showConstraintWarningModal = async (w) => { modal.push(w.map(x => (x.level || '') + ':' + x.title)); return { proceed: true }; };
    const t0 = performance.now();
    try { await runLineupGeneration(); } finally { window.showConstraintWarningModal = orig; }
    const ms = performance.now() - t0;
    const pool = genPool().map(p => ({ dn: p.displayName, bn: p.baseName, pos: String(p.Position || '').split('/')[0], positions: p.positions || [], slot: p.slotType || null,
      sal: Number(p.salary) || 0, fp: Number(p.projectedFP) || 0, own: Number(p.ownership) || 0, team: p.Team, opp: p.Opponent,
      ts: p.gameStartTime && p.gameStartTime.getTime ? p.gameStartTime.getTime() : 0 }));
    const pcs = (lu) => lu.lineup.captain ? [Object.assign({ _slot: 'CPT' }, lu.lineup.captain), ...lu.lineup.flex.map(f => Object.assign({ _slot: 'FLEX' }, f))]
      : Object.entries(lu.lineup).map(([k, p]) => Object.assign({ _slot: k }, p));
    const lineups = generatedLineups.map(lu => ({ pts: lu.totalPoints, sal: lu.totalSalary, own: lu.totalOwnership, proper: lu.proper !== false,
      p: pcs(lu).filter(x => x && x.name).map(x => ({ slot: x._slot, dn: x.name || x.displayName, bn: x.baseName, fp: Number(x.projectedFP) || 0, sal: Number(x.salary) || 0 })) }));
    // builder's own model for lineup #1 with no noise
    const rnd = Math.random; Math.random = () => 0.5;
    let model = null;
    try {
      const forceQB = !isSd && document.getElementById('autoStack').checked;
      const forceSD = isSd && document.getElementById('showdownAutoStack').checked;
      window._genPool = window._genPool || buildGenPool(isSd);
      model = createModel(false, false, {}, 0, null, null, null, minSalary, maxExposure, [], 0, forceQB, forceSD, [], [], null);
    } catch (e) { model = { error: String(e) }; } finally { Math.random = rnd; }
    const log = (document.getElementById('generationLog') || {}).innerText || '';
    return { ms, lineups, pool, model, modal, log: log.slice(0, 1500),
      settings: { site: window._site || '', slate: selectedSlate, isSd, n: count, minSalary, maxSalary, maxExposure,
        minUnique: minUniquePlayers, rand: randomnessFactorBase, band: [minTotalOwnership, maxTotalOwnership], buildMode: window._buildMode || '' } };
  }, { s: sc.s, count: COUNT });
  res.name = sc.name; res.role = role; res.spec = sc.s;
  fs.writeFileSync(path.join(OUT, sc.name + '.' + TAG + '.json'), JSON.stringify(res));
  const top = Math.max(...res.lineups.map(l => l.pts));
  const line = sc.name + ': n=' + res.lineups.length + '/' + COUNT + ' time=' + (res.ms / 1000).toFixed(1) + 's top=' + top.toFixed(2) + ' slate=' + role;
  summary.push(line); console.log(line);
}
fs.writeFileSync(path.join(OUT, 'summary.' + TAG + '.txt'), summary.join('\n') + '\n');
if (errors.length) console.log('page errors:', errors.slice(0, 5));
await b.close();
