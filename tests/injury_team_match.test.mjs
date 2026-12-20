// Injury team-match regression test.
// The injury report lists every NFL player, including defensive players who share a name with a
// DFS player. Injuries must match on normalized name AND team, so a same-name player on another
// team never marks a healthy player Out. Uses today's real report snapshot
// (fixtures/injuries_team_match.csv: "Justin Jefferson, CLE, LB, Out") on the SNF DET @ MIN slates.
//   cd tests && node injury_team_match.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { openBuilder, REPO_DIR, TESTS_DIR } from './harness.mjs';

const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };
const injuries = path.join(TESTS_DIR, 'fixtures', 'injuries_team_match.csv');
const statApi = path.join(REPO_DIR, 'stat_api_nfl.json');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inj-team-'));
// News feed: a same-name "inactive" headline about the Browns LB (team id 5 = CLE), and one
// about the Vikings' Jordan Addison (no team id, team named in the text).
const newsCsv = path.join(tmp, 'news.csv');
fs.writeFileSync(newsCsv, [
  'article_id,source,headline,description,published,web_url,athlete_ids,team_ids,pulled_at',
  'n1,feed,"Justin Jefferson: Inactive for Sunday\'s game","Jefferson is inactive.",2026-12-20T16:40Z,,5150249,5,2026-12-20T17:00Z',
  'n2,feed,"Jordan Addison: Ruled out Sunday","Addison was ruled out for the Vikings.",2026-12-19T23:20Z,,,,2026-12-20T17:00Z'
].join('\n') + '\n');
// Alias check: rewrite a DET row's team code to a legacy alias in the injury file.

async function probe(page, role) {
  return page.evaluate(async (role) => {
    updateSlate(role);
    await new Promise(r => setTimeout(r, 300));
    const ex = document.getElementById('excludeInjured');
    if (ex) { ex.checked = true; }
    updateTable();
    await new Promise(r => setTimeout(r, 200));
    const shown = new Set([...document.querySelectorAll('#tableBody tr')].map(tr => {
      const c = tr.querySelector('.player-name-cell'); return c ? c.innerText : '';
    }));
    const isShown = (name) => [...shown].some(t => t.includes(name));
    const rowsOf = (name) => (typeof filteredData !== 'undefined' ? filteredData : []).filter(r => (r.baseName || r['Player Name']) === name || r.displayName === name);
    const poolRow = (name) => rawData.find(r => r.Role === role && (r['Player Name'] === name) && r.Position !== 'CPT') || rawData.find(r => r.Role === role && r['Player Name'] === name);
    const info = (name) => {
      const p = poolRow(name);
      if (!p) return null;
      const inj = injuryFor(p);
      return {
        team: p.Team, inj: inj ? inj.status : null, injTeam: inj ? (inj.teamKey || '') : null, injSource: inj ? inj.source : null,
        badge: injAbbr(p), out: baseIsOut(p), cash: cashUnavailable(p), shown: isShown(name), inFiltered: rowsOf(name).length > 0
      };
    };
    return { slate: selectedSlate, jj: info('Justin Jefferson'), carter: info('DeAndre Carter'), hock: info('T.J. Hockenson'),
      pacheco: info('Isiah Pacheco'),
      keys: typeof injuryTeamKey === 'function' ? { jac: injuryTeamKey('JAC'), jax: injuryTeamKey('JAX'), wsh: injuryTeamKey('WSH'), la: injuryTeamKey('LA'), cle: injuryTeamKey('Cleveland Browns') } : {} };
  }, role);
}

const b = await openBuilder({ statApi: fs.existsSync(statApi) ? statApi : null, injuriesCsv: injuries, playerLog: { 'news.csv': newsCsv } });
const { page, errors } = b;
await page.waitForTimeout(2500);
const roles = await page.evaluate(() => [...new Set(rawData.map(r => r.Role))]);
const sd = roles.find(r => /^Showdown Captain Mode 12\/20 8:20 ?PM \(DET @ MIN\)/.test(r));
const classic = roles.find(r => /^Classic 12\/20 8:20PM/.test(r));
check('SNF slates found', sd && classic, JSON.stringify({ sd, classic }));

for (const role of [sd, classic].filter(Boolean)) {
  const r = await probe(page, role);
  const tag = role.startsWith('Classic') ? 'Classic' : 'Showdown';
  console.log(tag, JSON.stringify(r));
  check(tag + ': MIN Justin Jefferson found', r.jj && ['MIN', 'Vikings'].includes(r.jj.team));
  check(tag + ': MIN Jefferson has no injury from CLE namesake', r.jj && !(r.jj.inj && /out/i.test(r.jj.inj) && r.jj.injSource !== 'news'), JSON.stringify(r.jj));
  check(tag + ': MIN Jefferson has no O badge', r.jj && !/cs-inj out|>O</.test(r.jj.badge), r.jj && r.jj.badge);
  check(tag + ': MIN Jefferson not excluded by Exclude D / OUT / IR', r.jj && r.jj.inFiltered && r.jj.shown);
  check(tag + ': MIN Jefferson not out in baseIsOut()', r.jj && r.jj.out === false);
  check(tag + ': MIN Jefferson not unavailable in cashUnavailable()', r.jj && r.jj.cash === '');
  check(tag + ': MIN Jefferson has no CLE news tag', r.jj && r.jj.injSource !== 'news', r.jj && r.jj.injSource);
  check(tag + ': DET DeAndre Carter (Out) still matches', r.carter && r.carter.inj === 'Out' && r.carter.injTeam === 'DET', JSON.stringify(r.carter));
  check(tag + ': DET DeAndre Carter shows O badge', r.carter && />O</.test(r.carter.badge), r.carter && r.carter.badge);
  check(tag + ': DET DeAndre Carter excluded by Exclude D / OUT / IR', r.carter && !r.carter.inFiltered);
  check(tag + ': DET DeAndre Carter out in baseIsOut() / cashUnavailable()', r.carter && r.carter.out === true && r.carter.cash !== '');
  check(tag + ': DET Isiah Pacheco (Out) still matches', r.pacheco && r.pacheco.inj === 'Out' && r.pacheco.out === true, JSON.stringify(r.pacheco));
  check(tag + ': MIN T.J. Hockenson (Questionable) still matches', r.hock && r.hock.inj === 'Questionable' && />Q</.test(r.hock.badge), JSON.stringify(r.hock));
  check(tag + ': team aliases normalize (JAC/JAX, WSH, LA)', r.keys.jac === 'JAX' && r.keys.jax === 'JAX' && r.keys.wsh === 'WAS' && r.keys.la === 'LAR' && r.keys.cle === 'CLE', JSON.stringify(r.keys));
}

// News-derived tags: the CLE headline must not tag MIN Jefferson, a no-team headline still tags by name,
// and a headline naming the player's own team tags that player.
{
  const tags = await page.evaluate((role) => {
    updateSlate(role);
    const row = n => rawData.find(r => r['Player Name'] === n && r.Position !== 'CPT');
    const t = n => { const i = injuryFor(row(n)); return i ? { status: i.status, source: i.source, teamKey: i.teamKey || '' } : null; };
    return { loaded: newsIndex.size, jj: t('Justin Jefferson'), addison: t('Jordan Addison'), hock: t('T.J. Hockenson') };
  }, classic);
  console.log('news', JSON.stringify(tags));
  check('News feed loaded', tags.loaded > 0, String(tags.loaded));
  check('CLE news headline does not tag MIN Justin Jefferson', !tags.jj, JSON.stringify(tags.jj));
  check('News headline with no team still tags by name (Jordan Addison)', tags.addison && tags.addison.source === 'news', JSON.stringify(tags.addison));
}

// Name-only fallback: an injury row with no team at all still matches by name.
const noTeam = path.join(tmp, 'inj_noteam.csv');
fs.writeFileSync(noTeam, 'player,team,status,comment,date\nJustin Jefferson,,Questionable,test,2026-12-20T12:00Z\n');
await b.close();
{
  const b2 = await openBuilder({ statApi: fs.existsSync(statApi) ? statApi : null, injuriesCsv: noTeam });
  await b2.page.waitForTimeout(2000);
  const r = await probe(b2.page, sd);
  check('No-team injury row falls back to name-only match', r.jj && r.jj.inj === 'Questionable', JSON.stringify(r.jj));
  check('No page errors', b2.errors.length === 0 && errors.length === 0, [...errors, ...b2.errors].slice(0, 3).join(' | '));
  await b2.close();
}

const failed = checks.filter(c => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
