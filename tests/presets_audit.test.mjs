// Preset / one-click recipe audit checks (added with "Presets & one-click recipes: audit fixes").
// Verifies that presets apply their own settings regardless of what was clicked before,
// that stack rules (QB+WR+TE, RB bring-back) are actually enforced, that 925 Favorite keeps
// its forced picks, that Milly sets Min Unique 5, Leverage sets 150-max, Extreme chalk
// raises max exposure and does not trip the CPT min-exposure block, and that Showdown
// slate switches keep a preset's Min Unique.
//   cd tests && node presets_audit.test.mjs
import path from 'node:path';
import fs from 'node:fs';
import { openBuilder, resetState, runGeneration, REPO_DIR, TESTS_DIR } from './harness.mjs';

const DKC = 'Classic 12/20 1:00PM, 11 Games';
const FDC = 'FD Classic 12/20 1:00PM, 11 Games · Main';
const DKSD = 'Showdown Captain Mode 12/20 1:00 PM (MIA @ GB)';
const DKSD2 = 'Showdown Captain Mode 12/20 1:00 PM (CIN @ CAR)';
const FDSG = 'FD Showdown MVP 12/19 5:00PM (SEA @ PHI)';

const b = await openBuilder({ statApi: path.join(REPO_DIR, 'stat_api_nfl.json') });
const { page, errors } = b;
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  ' + detail : '')); };

async function fresh(role) {
  await resetState(page);
  await page.evaluate(() => {
    window._buildMode = ''; window._activeRecipe = null; activePreset = null;
    document.querySelectorAll('.preset-btn').forEach(x => x.classList.remove('active'));
  });
  await page.evaluate((r) => updateSlate(r), role);
}
const apply = (kind, key) => page.evaluate(({ kind, key }) => { kind === 'recipe' ? applyRecipe(key) : applyPreset(key); }, { kind, key });
const clickPreset = (key) => page.evaluate((key) => { const b = [...document.querySelectorAll('.preset-btn')].find(x => (x.getAttribute('onclick') || '').includes("'" + key + "'")); b.click(); }, key);
const settings = () => page.evaluate(() => {
  const v = (id) => { const e = document.getElementById(id); return e ? (e.type === 'checkbox' ? e.checked : e.value) : null; };
  return { n: numLineups, exp: v('maxExposureSlider'), uniq: Number(v('minUniqueInput')), multi: v('multiEntrySelect'), minSal: Number(v('minSalaryInput')),
    fpc: v('classicForcePassStack'), wrte: v('classicQbWrTe'), twoPc: v('classicQbTwoPc'), bb: v('classicBringBack'), split: v('showdownSplitSelect'),
    kmin: v('sdMinKDst'), mode: window._buildMode || '', minExpN: Object.values(minExposures).filter(x => x > 0).length,
    maxExpN: Object.values(maxExposures).filter(x => x < 100).length, forced: [...forcedPlayers], cpt: buildAroundCpt };
});

// Classic lineup shape metrics
async function shapes() {
  return page.evaluate(() => {
    const pool = allSlatePlayers; const team = {}, opp = {}, pos = {};
    pool.forEach(p => { const n = p.baseName || p['Player Name']; team[n] = p.Team; if (p.Opponent) opp[p.Team] = p.Opponent; if (!pos[n] || pos[n] === 'CPT') pos[n] = p.Position; });
    let wrte = 0, bbRb = 0, fav = 0; const lus = generatedLineups || [];
    lus.forEach(lu => {
      const L = lu.lineup; const ps = Object.values(L); const qb = L.QB; const qt = team[qb.baseName || qb.name];
      const others = ps.filter(p => p !== qb);
      const pc = others.filter(p => ['WR', 'TE'].includes(pos[p.baseName || p.name]) && team[p.baseName || p.name] === qt).map(p => pos[p.baseName || p.name]);
      if (pc.includes('WR') && pc.includes('TE')) wrte++;
      if (others.some(p => pos[p.baseName || p.name] === 'RB' && team[p.baseName || p.name] === opp[qt])) bbRb++;
    });
    const forced = [...forcedPlayers];
    lus.forEach(lu => { const names = Object.values(lu.lineup).map(p => p.name); if (forced.length && forced.every(f => names.includes(f))) fav++; });
    return { n: lus.length, wrte, bbRb, fav, forced, blank: lus.filter(lu => Object.values(lu.lineup).some(p => !p || !p.name)).length };
  });
}

// 1) switching presets does not carry stale settings
await fresh(DKC);
await apply('recipe', 'optimal_builds');
await apply('preset', 'classic_gpp');
let s = await settings();
check('Optimal -> Classic GPP clears optimal mode and $5k salary floor', s.mode === '' && s.minSal === 49400, JSON.stringify(s));
await fresh(DKC);
await apply('preset', 'classic_cash');
await apply('preset', 'classic_gpp');
s = await settings();
check('Classic Cash -> Classic GPP restores lineup count 20', s.n === 20, 'n=' + s.n);
await fresh(DKC);
await apply('preset', 'gpp_milly');
await apply('preset', 'balanced');
s = await settings();
check('Milly -> Balanced clears QB+2 / bring-back rules', !s.twoPc && s.bb === 'none' && !s.fpc, JSON.stringify(s));
await fresh(DKC);
await apply('recipe', 'extreme_chalk');
await apply('preset', 'gpp_mini');
s = await settings();
check('Extreme chalk -> GPP Mini clears chalk mode and chalk min-exposures', s.mode === '' && s.minExpN === 0, JSON.stringify(s));
await fresh(DKC);
await apply('preset', 'gpp_uniques');
await apply('preset', 'balanced');
s = await settings();
check('Four Uniques -> Balanced clears chalk max-exposure caps', s.maxExpN === 0, 'caps=' + s.maxExpN);
await fresh(DKC);
await apply('preset', 'favorite');
await apply('preset', 'classic_gpp');
s = await settings();
check('925 Favorite -> Classic GPP clears forced picks', s.forced.length === 0, s.forced.join('/'));
await fresh(DKSD);
await apply('preset', 'sd_gpp_smash');
await apply('preset', 'balanced');
s = await settings();
check('Favorite smash -> Balanced resets Showdown split to any', s.split === 'any', 'split=' + s.split);
await fresh(DKSD);
await apply('recipe', 'sd_extreme_chalk');
await apply('preset', 'sd_gpp');
s = await settings();
check('SD Extreme chalk -> Showdown GPP clears chalk mode and CPT lock', s.mode === '' && !s.cpt && s.minExpN === 0, JSON.stringify(s));

// 2) preset values match their labels
await fresh(DKC); await apply('preset', 'gpp_milly'); s = await settings();
check('Milly Winner sets Min Unique 5 (hint says "5 uniques")', s.uniq === 5 && s.multi === '150', 'uniq=' + s.uniq + ' multi=' + s.multi);
await fresh(DKC); await apply('recipe', 'gpp_milly_winner'); s = await settings();
check('Milly winner shape recipe sets Min Unique 5', s.uniq === 5, 'uniq=' + s.uniq);
await fresh(DKC); await apply('preset', 'leverage'); s = await settings();
check('Classic Leverage sets Multi-Entry 150 (label "150-max")', s.multi === '150', 'multi=' + s.multi);
await fresh(DKC); await apply('preset', 'cash_floor'); s = await settings();
check('Cash Floor Lock has stacks off (tooltip)', !s.fpc, 'forcePc=' + s.fpc);
await fresh(DKC); await apply('recipe', 'cash_3rb_floor'); s = await settings();
check('Cash 3RB floor recipe keeps stacks off like the preset', !s.fpc, 'forcePc=' + s.fpc);
await fresh(DKC); await apply('preset', 'stackheavy'); s = await settings();
check('Stack Heavy turns on QB + pass catcher stack', s.fpc === true, 'forcePc=' + s.fpc);

// 3) Showdown slate switch keeps preset Min Unique
await fresh(DKSD); await apply('preset', 'sd_gpp');
await page.evaluate((r) => updateSlate(r), DKSD2);
s = await settings();
check('Showdown GPP keeps Min Unique 3 after switching Showdown slate', s.uniq === 3, 'uniq=' + s.uniq);

// 4) output matches intent
for (const [site, role] of [['DK', DKC], ['FD', FDC]]) {
  await fresh(role); await apply('recipe', 'classic_3man'); await runGeneration(page, 20);
  let m = await shapes();
  check(site + ' Classic QB+WR+TE recipe: every lineup has QB + WR + TE', m.n > 0 && m.wrte === m.n && m.blank === 0, m.wrte + '/' + m.n);
  await fresh(role); await apply('recipe', 'gpp_qb2_bb_rb'); await runGeneration(page, 20);
  m = await shapes();
  check(site + ' QB+2 + RB bring-back recipe: >= 85% lineups have opposing RB', m.n > 0 && m.bbRb >= 0.85 * m.n, m.bbRb + '/' + m.n);
  await fresh(role); await apply('preset', 'favorite'); const res = await runGeneration(page, 20);
  m = await shapes();
  check(site + ' 925 Favorite: forced QB/TE/DST in every lineup, no blocking popup', m.n === 20 && m.fav === m.n && !errors.some(e => /925 Favorite applied/.test(e)), m.fav + '/' + m.n + ' forced=' + m.forced.join('/'));
}
for (const [site, role] of [['DK', DKSD], ['FD', FDSG]]) {
  await fresh(role); await apply('recipe', 'sd_extreme_chalk');
  const res = await runGeneration(page, 20);
  const blocked = JSON.stringify(res.modal || []).includes('exceed 100%');
  s = await settings();
  check(site + ' Showdown Extreme chalk: no "CPT min exposures exceed 100%" block, max exposure 100', !blocked && s.exp === '100', JSON.stringify(res.modal));
}
check('No page errors', errors.filter(e => !/dialog:/.test(e)).length === 0, errors.slice(0, 5).join(' | '));
await b.close();
console.log('\n' + pass + '/' + (pass + fail) + ' passed');
process.exit(fail ? 1 : 0);
