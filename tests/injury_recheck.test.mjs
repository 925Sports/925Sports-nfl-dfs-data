// Regression test for pre-run injury re-check, near-lock stale-data warning,
// and exact Active/Probable regexes (so literal "Inactive" is not dropped).
//   cd tests && node injury_recheck.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openBuilder, runGeneration, REPO_DIR } from './harness.mjs';

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: !!ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inj-recheck-'));
const injPath = path.join(tmp, 'current_injuries.csv');
const statApi = path.join(REPO_DIR, 'stat_api_nfl.json');

const header = 'player,team,team_abbr,position,status,comment,date,gsis_id,player_id,source,updated_at';
const writeInj = (rows) => fs.writeFileSync(injPath, [header, ...rows].join('\n') + '\n');

// Start with a fresh injury report where no active slate star is Out yet.
const freshIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
writeInj([
  `Placeholder Player,Arizona Cardinals,ARI,WR,Out,Placeholder out,${freshIso},,,primary,${freshIso}`
]);

const b = await openBuilder({
  statApi: fs.existsSync(statApi) ? statApi : null,
  injuriesCsv: injPath
});

try {
  const { page, errors } = b;
  await page.waitForTimeout(1500);

  // Pick a real slate with plenty of players and identify two high-projection non-DST players.
  const setup = await page.evaluate(() => {
    const roles = [...new Set(rawData.map(r => r.Role))];
    const sd = roles.find(r => /^Showdown Captain Mode/i.test(r)) || selectedSlate;
    if (sd && sd !== selectedSlate) updateSlate(sd);
    const ex = document.getElementById('excludeInjured');
    if (ex) ex.checked = true;
    updateTable();
    const candidates = filteredData
      .filter(r => r.slotType !== 'Captain' && Number(r.projectedFP) > 5 && r.Position !== 'DST')
      .sort((a, b) => Number(b.projectedFP) - Number(a.projectedFP));
    const p1 = candidates[0];
    const p2 = candidates[1];
    return {
      slate: selectedSlate,
      p1: p1 ? { name: p1.baseName, team: p1.Team, pos: p1.Position, fp: p1.projectedFP } : null,
      p2: p2 ? { name: p2.baseName, team: p2.Team, pos: p2.Position, fp: p2.projectedFP } : null,
      p1InFiltered: p1 ? filteredData.some(r => r.baseName === p1.baseName) : false,
      p2InFiltered: p2 ? filteredData.some(r => r.baseName === p2.baseName) : false,
    };
  });

  check('Found active slate and two target players', !!(setup.p1 && setup.p2), JSON.stringify(setup));
  check('Target players initially in filteredData', setup.p1InFiltered && setup.p2InFiltered);

  // 1. Update the injury CSV on disk WITHOUT reloading the page:
  //    - p1 marked "Out"
  //    - p2 marked literal "Inactive" (must NOT be dropped by /active|probable/i)
  const nowIso = new Date().toISOString();
  writeInj([
    `Placeholder Player,Arizona Cardinals,ARI,WR,Out,Placeholder out,${nowIso},,,primary,${nowIso}`,
    `${setup.p1.name},${setup.p1.team},${setup.p1.team},${setup.p1.pos},Out,Ruled out before lock,${nowIso},,,primary,${nowIso}`,
    `${setup.p2.name},${setup.p2.team},${setup.p2.team},${setup.p2.pos},Inactive,Ruled inactive before lock,${nowIso},,,primary,${nowIso}`
  ]);

  // Run optimizer without reloading the page!
  const gen = await runGeneration(page, 3);
  check('Optimizer generated lineups after pre-run re-fetch', gen.n >= 1, 'count=' + gen.n);

  const afterRun = await page.evaluate(({ n1, n2 }) => {
    const namesInLineups = new Set();
    (generatedLineups || []).forEach(lu => {
      (lu.players || []).forEach(p => namesInLineups.add(p.baseName || p.name));
    });
    const r1 = rawData.find(r => r.Role === selectedSlate && r['Player Name'] === n1 && r.Position !== 'CPT');
    const r2 = rawData.find(r => r.Role === selectedSlate && r['Player Name'] === n2 && r.Position !== 'CPT');
    return {
      p1InFiltered: filteredData.some(r => r.baseName === n1),
      p2InFiltered: filteredData.some(r => r.baseName === n2),
      p1InLineups: namesInLineups.has(n1),
      p2InLineups: namesInLineups.has(n2),
      p2Status: r2 && injuryFor(r2) ? injuryFor(r2).status : null,
      p2Badge: r2 ? injAbbr(r2) : '',
      p2BaseOut: r2 ? baseIsOut(r2) : false,
      p2CashUnav: r2 ? cashUnavailable(r2) : '',
      bannerVisibleFresh: document.getElementById('injuryStaleBanner')?.style.display !== 'none',
    };
  }, { n1: setup.p1.name, n2: setup.p2.name });

  check('Newly-Out player excluded from filteredData without reload', !afterRun.p1InFiltered);
  check('Newly-Out player excluded from all generated lineups without reload', !afterRun.p1InLineups);
  check('Literal "Inactive" player NOT dropped by regex', afterRun.p2Status === 'Inactive', String(afterRun.p2Status));
  check('Literal "Inactive" player gets O badge', />O</.test(afterRun.p2Badge), afterRun.p2Badge);
  check('Literal "Inactive" player excluded from filteredData and lineups', !afterRun.p2InFiltered && !afterRun.p2InLineups);
  check('Literal "Inactive" flagged in baseIsOut() and cashUnavailable()', afterRun.p2BaseOut && !!afterRun.p2CashUnav);
  check('Stale banner hidden when injury data is fresh', !afterRun.bannerVisibleFresh);

  // 2. Stale-data warning banner: >30 min old + slate kicking off within 3 hours.
  const bannerCheck = await page.evaluate(() => {
    const hit = typeof liveFeedSlateFor === 'function' ? liveFeedSlateFor(selectedSlate) : null;
    const origStart = hit && hit.slate ? hit.slate.start_time : null;
    // Set slate kickoff to 90 minutes from now and injury timestamp to 2h 10m ago.
    if (hit && hit.slate) hit.slate.start_time = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    else {
      allSlatePlayers.forEach(r => { r['Game Start Time (DRAFTTABLE)'] = new Date(Date.now() + 90 * 60 * 1000).toISOString(); });
    }
    window._injuryUpdatedAt = Date.now() - 130 * 60 * 1000;
    renderInjuryAge();
    const banner = document.getElementById('injuryStaleBanner');
    const shownText = banner ? banner.textContent : '';
    const shownVisible = banner ? banner.style.display !== 'none' : false;

    // Now move kickoff to 12 hours from now -> banner should hide even though injury data is 2h 10m old.
    if (hit && hit.slate) hit.slate.start_time = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
    else {
      allSlatePlayers.forEach(r => { r['Game Start Time (DRAFTTABLE)'] = new Date(Date.now() + 12 * 3600 * 1000).toISOString(); });
    }
    renderInjuryAge();
    const farVisible = banner ? banner.style.display !== 'none' : false;

    if (hit && hit.slate && origStart) hit.slate.start_time = origStart;
    return { shownVisible, shownText, farVisible };
  });

  check('Stale banner shows when >30m old and game within 3h', bannerCheck.shownVisible && /Injury data last updated 2h 10m ago/i.test(bannerCheck.shownText), bannerCheck.shownText);
  check('Stale banner hides when game is >3h away', !bannerCheck.farVisible);

  // 3. Re-fetch failure must not block generation or wipe existing injuries.
  fs.unlinkSync(injPath);
  const genAfterFail = await runGeneration(page, 2);
  const stillExcluded = await page.evaluate((n1) => {
    const names = new Set();
    (generatedLineups || []).forEach(lu => (lu.players || []).forEach(p => names.add(p.baseName || p.name)));
    return !names.has(n1) && injuryIndex.size > 0;
  }, setup.p1.name);
  check('Re-fetch failure does not block generation or wipe injuries', genAfterFail.n >= 1 && stillExcluded, 'count=' + genAfterFail.n);

  check('No page/console errors', errors.length === 0, errors.join(' | '));
} finally {
  await b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = checks.filter(c => !c.ok);
console.log(`\nSummary: ${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length ? 1 : 0);
