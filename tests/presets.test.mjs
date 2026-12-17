// Preset regression test: every Classic preset/recipe must yield >= 1 lineup on a
// full Classic slate, an Early-sized slate and a small Late slate, both alone and
// with a typical QB -> pass-catcher Group. Showdown presets are checked on one
// DK Showdown slate the same way.
//   cd tests && npm i && npx playwright install chromium && node presets.test.mjs
// Env: PRESET_FILTER=regex  SLATES=main,early,late,sd  COUNT=3  BUILDER_HTML=/path/to/other.html
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, resetState, runGeneration, withSyntheticEarlyLate, REPO_DIR, TESTS_DIR } from './harness.mjs';

const CLASSIC = [
  ['preset', 'classic_cash'], ['preset', 'cash_floor'], ['preset', 'cash_3rb'], ['preset', 'cash_eat_chalk'],
  ['preset', 'favorite'], ['preset', 'classic_3rb'], ['preset', 'classic_gpp'], ['preset', 'leverage'],
  ['preset', 'gpp_milly'], ['preset', 'gpp_mini'], ['preset', 'gpp_uniques'], ['preset', 'balanced'], ['preset', 'stackheavy'],
  ['recipe', 'classic_cash_simple'], ['recipe', 'cash_doubleup'], ['recipe', 'classic_gpp_simple'], ['recipe', 'classic_3man'],
  ['recipe', 'classic_game_stack'], ['recipe', 'classic_cash_stack'], ['recipe', 'cash_floor_lock'], ['recipe', 'cash_3rb_floor'],
  ['recipe', 'extreme_chalk'], ['recipe', 'optimal_builds'], ['recipe', 'cash_eat_chalk'], ['recipe', 'gpp_milly_winner'],
  ['recipe', 'gpp_qb2_bb_rb'], ['recipe', 'gpp_mini_stack'], ['recipe', 'gpp_four_uniques']
];
const SHOWDOWN = [
  ['preset', 'sd_cash'], ['preset', 'sd_gpp'], ['preset', 'sd_single'], ['preset', 'sd_shootout'],
  ['preset', 'sd_gpp_smash'], ['preset', 'sd_grind'], ['preset', 'sd_kdst'],
  ['recipe', 'sd_cash_simple'], ['recipe', 'sd_extreme_chalk'], ['recipe', 'sd_gpp_simple'], ['recipe', 'sd_grind'],
  ['recipe', 'sd_kdst2'], ['recipe', 'sd_optimal'], ['recipe', 'sd_shootout'], ['recipe', 'sd_single']
];

const filter = process.env.PRESET_FILTER ? new RegExp(process.env.PRESET_FILTER) : null;
const COUNT = parseInt(process.env.COUNT || '3', 10);
const wanted = (process.env.SLATES || 'main,early,late,sd').split(',');
const { csv, info } = withSyntheticEarlyLate(fs.readFileSync(path.join(REPO_DIR, 'players.csv'), 'utf8'));
const injuries = path.join(TESTS_DIR, 'fixtures', 'current_injuries.sample.csv');

// STAT_API=fixture loads tests/fixtures/stat_api_nfl.sample.json (STAT-API ownership on the main
// Classic + one Showdown); default is no STAT-API file, i.e. ownership.csv only (today's production).
const statApi = process.env.STAT_API === 'fixture' ? path.join(TESTS_DIR, 'fixtures', 'stat_api_nfl.sample.json') : null;
const b = await openBuilder({ playersCsv: csv, injuriesCsv: fs.existsSync(injuries) ? injuries : null, statApi });
const { page, errors } = b;
const slates = await page.evaluate(() => [...new Set(rawData.map(r => r.Role))]);
const saSd = statApi ? Object.values(JSON.parse(fs.readFileSync(statApi, 'utf8')).slates).find(s => s.site === 'dk' && s.type === 'showdown') : null;
const sdSlate = (saSd && slates.find(s => /Captain Mode/.test(s) && saSd.teams.every(t => s.includes(t))))
  || slates.filter(s => /showdown/i.test(s) && !/^FD /.test(s)).sort()[0];
const plan = [];
if (wanted.includes('main')) plan.push(['Classic', info.main, CLASSIC]);
if (wanted.includes('early') && info.early) plan.push(['Early', info.early, CLASSIC]);
if (wanted.includes('late') && info.late) plan.push(['Late', info.late, CLASSIC]);
if (wanted.includes('sd') && sdSlate) plan.push(['Showdown', sdSlate, SHOWDOWN]);

async function addSampleGroup(isSd) {
  return page.evaluate((isSd) => {
    const pool = (filteredData || []).filter(p => Number(p.projectedFP) > 0);
    const pos = (p) => String(p.Position || (p.positions || [])[0] || '').split('/')[0];
    const qbs = pool.filter(p => isSd ? (p.slotType === 'Captain' && /QB/.test(String(p.Position || p.originalPosition || p.position || ''))) || (p.slotType === 'Captain' && /QB/.test((p.positionsOrig || []).join())) : pos(p) === 'QB')
      .sort((a, b) => b.projectedFP - a.projectedFP);
    let qb = qbs[0];
    if (!qb && isSd) qb = pool.filter(p => p.slotType === 'Captain').sort((a, b) => b.projectedFP - a.projectedFP)[0];
    if (!qb) return null;
    const team = qb.Team || qb.team;
    const mates = pool.filter(p => (p.Team || p.team) === team && p.baseName !== qb.baseName && (isSd ? p.slotType !== 'Captain' : /WR|TE/.test(pos(p))))
      .sort((a, b) => b.projectedFP - a.projectedFP).slice(0, 3);
    if (!mates.length) return null;
    groupList.push({ type: 'min', numPlayers: 1, players: mates.map(p => p.displayName), conditionPlayer: qb.displayName, percentage: 100,
      runbackType: 'min', runbackNum: 0, runbackPlayers: [], conditionMinExp: null, conditionMaxExp: null });
    try { updateGroupList(); } catch (e) {}
    return qb.displayName + ' -> ' + mates.map(p => p.displayName).join('/');
  }, isSd);
}

const results = [];
for (const [label, role, list] of plan) {
  for (const [kind, key] of list) {
    if (filter && !filter.test(key)) continue;
    for (const withGroup of [false, true]) {
      await resetState(page);
      await page.evaluate(({ role }) => updateSlate(role), { role });
      let applyErr = null;
      try {
        await page.evaluate(({ kind, key }) => { kind === 'recipe' ? applyRecipe(key) : applyPreset(key); }, { kind, key });
      } catch (e) { applyErr = String(e.message || e).split('\n')[0]; }
      // presets may hop to another slate type; force the slate under test back
      const cur = await page.evaluate(() => selectedSlate);
      if (cur !== role) await page.evaluate(({ role }) => updateSlate(role, { preserveFilters: true }), { role });
      let group = null;
      if (withGroup) group = await addSampleGroup(label === 'Showdown');
      const t0 = Date.now();
      let res;
      try { res = await runGeneration(page, COUNT); }
      catch (e) { res = { n: 0, modal: [], log: 'ERROR ' + e.message }; }
      const row = { slate: label, kind, key, group: withGroup ? (group || 'n/a') : '', n: res.n, ok: res.n >= 1 && !applyErr, applyErr, ms: Date.now() - t0, own: res.own, modal: res.modal, log: res.log };
      results.push(row);
      console.log((row.ok ? 'PASS' : 'FAIL') + '  ' + label.padEnd(8) + ' ' + (kind + ':' + key).padEnd(30) + (withGroup ? ' +group' : '       ') + '  lineups=' + res.n + '  own=' + (res.own || []).join('-') + '  ' + Math.round(row.ms / 100) / 10 + 's' + (applyErr ? '  preset threw: ' + applyErr : ''));
    }
  }
}
await b.close();
const out = process.env.RESULTS_OUT || path.join(TESTS_DIR, 'results', 'presets.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ slates: info, sdSlate, results, pageErrors: errors.slice(0, 50) }, null, 1));
const fails = results.filter(r => !r.ok);
console.log('\n' + (results.length - fails.length) + '/' + results.length + ' passed. Synthetic Early/Late: ' + info.synthetic + ' (' + info.early + ' | ' + info.late + ')');
if (errors.length) console.log('page errors (' + errors.length + '):\n  ' + [...new Set(errors)].slice(0, 15).join('\n  '));
process.exit(fails.length ? 1 : 0);
