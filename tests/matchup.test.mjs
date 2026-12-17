// Harris Index + Player Matchup +/- tests.
//   cd tests && node matchup.test.mjs
// 1) Math on fixtures/gamelogs.sample.csv: a 4-team, 3-week league whose answers are worked out by hand below.
// 2) UI: DVP -> Harris Index and the Matchup +/- tab render, sort, drill down, and fit a 390px phone.
// 3) Optional real data: GAMELOGS_DIR=/dir/with/gamelogs_2026.csv[,gamelogs.csv] also checks Jordan Love and
//    takes the screenshots (harris-*.png, matchup-*.png) into SHOTS_DIR.
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, TESTS_DIR } from './harness.mjs';

const SHOTS = process.env.SHOTS_DIR || path.join(TESTS_DIR, 'results', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const statApi = path.join(TESTS_DIR, 'fixtures', 'stat_api_nfl.sample.json');
const injuries = path.join(TESTS_DIR, 'fixtures', 'current_injuries.sample.csv');
const sample = path.join(TESTS_DIR, 'fixtures', 'gamelogs.sample.csv');
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };
const near = (a, b, tol = 0.01) => a != null && Math.abs(a - b) <= tol;
const errorsOf = (errors) => [...new Set(errors.filter(e => !e.startsWith('dialog:')))];

async function waitLogs(page, min) {
  await page.waitForFunction((m) => window.MT && MT.recs.length >= m, min, { timeout: 120000 });
  await page.waitForTimeout(300);
}

// ---------- 1 + 2: fixture league ----------
{
  const b = await openBuilder({ statApi, injuriesCsv: injuries, playerLog: { 'gamelogs_2026.csv': sample }, viewport: { width: 1400, height: 1000 } });
  const { page, errors } = b;
  check('nothing is computed before a tab opens', await page.evaluate(() => !!window.MT && MT.cache.size === 0));
  await page.evaluate(() => switchWorkspace('matchup'));
  await waitLogs(page, 10);
  const m = await page.evaluate(() => {
    const H = MT.harris({ season: 2026, site: 'dk', win: 0, mode: 'team' });
    const prevMin = MT.MIN_OTHERS;
    MT.MIN_OTHERS = 2; MT.cache.clear();
    const M = MT.matchups({ season: 2026, site: 'dk' });
    const love = M.list.find(p => p.name === 'Jordan Love');
    MT.MIN_OTHERS = prevMin; MT.cache.clear();
    const wr = MT.recs.find(r => r.name === 'Jayden Reed');
    const gb1 = [...MT.teamGames.values()].find(t => t.team === 'GB' && t.week === 1);
    const ne1 = [...MT.teamGames.values()].find(t => t.team === 'NE' && t.week === 1);
    const before = MT.recs.length;
    return {
      ne: H.byTeam.NE.cells.QB, gb: H.byTeam.GB.cells.QB,
      love: love && { g: love.g, played: love.played, avgDiff: love.avgDiff, beat: love.beat, games: love.games.map(g => [g.week, g.opp, g.fp, g.base, g.n]) },
      willis: M.list.some(p => p.name === 'Malik Willis'),
      wrDk: MT.fp(wr, 'dk'), wrFd: MT.fp(wr, 'fd'),
      dst: MT.dstFp(gb1, ne1), nePts: MT.teamPoints(ne1),
      before
    };
  });
  const dd = await page.evaluate(async () => {
    const txt = await (await fetch(DATA_SOURCES.gamelogs2026)).text();
    const before = MT.recs.length;
    MT.ingest(Papa.parse(txt, { header: true, dynamicTyping: true, skipEmptyLines: true }).data, true);
    return { before, after: MT.recs.length };
  });
  check('Ingest: the same rows appended twice are not double counted', dd.before === dd.after && dd.before > 0, JSON.stringify(dd));
  // NE vs QB (team unit = every GB QB): GB 20 + backup 1.6 = 21.6 vs its other games (12,16 -> 14) = +7.6;
  // DAL 20 vs (8,12 -> 10) = +10; MIN 20 vs (12,16 -> 14) = +6. Avg 23.6/3.
  check('Harris: NE vs QB = +7.87 over 3 games', near(m.ne.avg, 23.6 / 3) && m.ne.n === 3, JSON.stringify({ avg: m.ne.avg, n: m.ne.n }));
  // GB vs QB: NE 16 vs (8,12)=10 -> +6; MIN 16 vs (12,20)=16 -> 0; DAL 12 vs (8,20)=14 -> -2. Avg 4/3.
  check('Harris: GB vs QB = +1.33', near(m.gb.avg, 4 / 3), String(m.gb.avg));
  // Love: wk1 vs NE 20 - (DAL 20, MIN 20)=0; wk2 vs MIN 12 - (DAL 8, NE 12 -> 10)=+2; wk3 vs DAL 16 - (MIN 12, NE 8 -> 10)=+6. Avg +2.67, 2 of 3 beat.
  check('Matchup: Jordan Love +2.67 over 3 games', m.love && near(m.love.avgDiff, 8 / 3) && m.love.g === 3 && m.love.beat === 2, JSON.stringify(m.love));
  check('Matchup: backup QB under 10 attempts is not a starter', !m.willis);
  check('Scoring: 6-110-1 WR = 26 DK (bonus, PPR) / 20 FD (half PPR)', near(m.wrDk, 26) && near(m.wrFd, 20), m.wrDk + ' / ' + m.wrFd);
  check('Scoring: DST 3 sacks + 1 INT + shutout = 15', near(m.dst, 15) && m.nePts === 0, String(m.dst));

  // UI: Harris view
  await page.evaluate(() => switchWorkspace('dvp'));
  await page.click('#dvpViewSeg button[data-view="harris"]');
  await page.waitForSelector('#harrisMain .mt-grid');
  const hg = await page.evaluate(() => ({ rows: document.querySelectorAll('#harrisMain .mt-grid tbody tr:not(.mt-sdrow)').length, classicHidden: document.getElementById('dvpClassicWrap').hidden }));
  check('Harris grid renders one row per team', hg.rows === 4 && hg.classicHidden, JSON.stringify(hg));
  await page.evaluate(() => harrisSet('win', 0));
  await page.click('#harrisMain .mt-grid thead th:nth-child(3)');
  const top = await page.evaluate(() => document.querySelector('#harrisMain .mt-grid tbody tr th').textContent.trim());
  check('Harris sorts by vs QB (NE easiest)', top === 'NE', top);
  await page.click('#harrisMain .mt-grid tbody tr:first-child td.mt-cell button');
  const det = await page.evaluate(() => document.querySelectorAll('#harrisMain .mt-detail tbody tr').length);
  check('Harris cell drill-down lists the games', det === 3, String(det));
  check('DVP view choice is remembered', await page.evaluate(() => localStorage.getItem('dvpView') === 'harris'));

  // UI: Matchup tab
  await page.evaluate(() => { MT.MIN_OTHERS = 2; MT.cache.clear(); MT.mu.minG = 1; switchWorkspace('matchup'); });
  await page.waitForSelector('#matchupMain .mt-ptable');
  await page.evaluate(() => matchupSet('pos', 'QB'));
  const loveRow = await page.$('#matchupMain tr.mt-prow:has-text("Jordan Love")');
  check('Matchup table lists Jordan Love', !!loveRow);
  if (loveRow) await loveRow.click();
  const drill = await page.evaluate(() => [...document.querySelectorAll('#matchupMain tr.mt-drill tbody tr')].map(tr => [...tr.cells].map(c => c.textContent)));
  check('Matchup drill-down: one row per game with baseline and N', drill.length === 3 && drill[1][2] === 'QB1' && drill[1][4] === '10.0' && drill[1][6] === '2', JSON.stringify(drill));
  await page.evaluate(() => matchupSet('sort', 'avgDiff'));
  check('no console/page errors (desktop)', errorsOf(errors).length === 0, errorsOf(errors).slice(0, 3).join(' | '));
  await b.close();
}

// ---------- phone ----------
{
  const b = await openBuilder({ statApi, injuriesCsv: injuries, playerLog: { 'gamelogs_2026.csv': sample }, viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 });
  const { page, errors } = b;
  await page.evaluate(() => { localStorage.setItem('dvpView', 'harris'); switchWorkspace('dvp'); });
  await waitLogs(page, 10);
  await page.waitForSelector('#harrisMain .mt-grid');
  const lay = await page.evaluate(() => {
    const btn = document.querySelector('#harrisMain .mt-cell button');
    const wrap = document.querySelector('#harrisMain .mt-scroll');
    return { pageW: document.documentElement.scrollWidth, vw: window.innerWidth, tap: btn ? btn.getBoundingClientRect().height : 0, wrapOk: !!wrap,
      font: parseFloat(getComputedStyle(document.querySelector('#harrisMain .mt-grid td')).fontSize) };
  });
  check('phone: page does not scroll sideways (table scrolls in its box)', lay.pageW <= lay.vw + 1, JSON.stringify(lay));
  check('phone: Harris cells are 40px+ tap targets, 13px+ text', lay.tap >= 40 && lay.font >= 13, JSON.stringify(lay));
  await page.evaluate(() => { MT.MIN_OTHERS = 2; MT.cache.clear(); MT.mu.minG = 1; switchWorkspace('matchup'); });
  await page.waitForSelector('#matchupMain .mt-ptable');
  await page.screenshot({ path: path.join(SHOTS, 'matchup-fixture-phone.png') });
  const lay2 = await page.evaluate(() => ({ pageW: document.documentElement.scrollWidth, vw: window.innerWidth, rowH: (document.querySelector('#matchupMain tr.mt-prow') || { getBoundingClientRect: () => ({ height: 0 }) }).getBoundingClientRect().height }));
  check('phone: Matchup table fits, rows 40px+', lay2.pageW <= lay2.vw + 1 && lay2.rowH >= 40, JSON.stringify(lay2));
  check('no console/page errors (phone)', errorsOf(errors).length === 0, errorsOf(errors).slice(0, 3).join(' | '));
  await b.close();
}

// ---------- 3: real game logs (optional) ----------
if (process.env.GAMELOGS_DIR) {
  const dir = process.env.GAMELOGS_DIR;
  const playerLog = {};
  for (const f of ['gamelogs_2026.csv', 'gamelogs.csv']) if (fs.existsSync(path.join(dir, f))) playerLog[f] = path.join(dir, f);
  for (const vp of [{ tag: 'desktop', viewport: { width: 1400, height: 1000 } }, { tag: 'mobile', viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 }]) {
    const b = await openBuilder({ statApi, injuriesCsv: injuries, playerLog, viewport: vp.viewport, isMobile: vp.isMobile, deviceScaleFactor: vp.deviceScaleFactor || 1 });
    const { page, errors } = b;
    await page.evaluate(() => { localStorage.setItem('dvpView', 'harris'); switchWorkspace('dvp'); });
    await waitLogs(page, 5000);
    await page.waitForSelector('#harrisMain .mt-grid');
    await page.waitForTimeout(1500); // let the busy overlay fade before screenshots
    const t = await page.evaluate(() => { MT.cache.clear(); const t0 = performance.now(); MT.harris({ season: 2026, site: 'dk', win: 5, mode: 'team' }); MT.matchups({ season: 2026, site: 'dk' }); return performance.now() - t0; });
    check(vp.tag + ': real logs compute fast (< 300 ms)', t < 300, t.toFixed(1) + ' ms');
    const faces = await page.evaluate(() => {
      const teams = new Set(MT.harris({ season: 2026, site: MT.site(), win: 5, mode: 'team' }).rows.map(r => r.team));
      const opps = new Set(csSourcePool().map(p => MT.canon(csOpp(p))).filter(Boolean));
      return { badges: document.querySelectorAll('#harrisMain .mt-badge').length, slateDefenses: opps.size, unknown: [...opps].filter(t => !teams.has(t)) };
    });
    check(vp.tag + ': Harris rows show this week opponent for every slate defense', faces.badges > 0 && faces.badges === faces.slateDefenses && !faces.unknown.length, JSON.stringify(faces));
    await page.screenshot({ path: path.join(SHOTS, 'harris-' + vp.tag + '.png'), fullPage: vp.tag === 'desktop' });
    if (vp.tag === 'mobile') {
      await page.evaluate(() => document.querySelector('#harrisMain .mt-spots').scrollIntoView({ block: 'start' }));
      await page.screenshot({ path: path.join(SHOTS, 'harris-mobile-grid.png') });
    }
    if (vp.tag === 'desktop') {
      await page.evaluate(() => harrisSet('sel', { team: 'SEA', pos: 'WR' }));
      await page.evaluate(() => document.querySelector('#harrisMain .mt-detail').scrollIntoView());
      await page.screenshot({ path: path.join(SHOTS, 'harris-detail.png') });
    }
    await page.evaluate(() => switchWorkspace('matchup'));
    await page.waitForSelector('#matchupMain .mt-ptable');
    await page.waitForTimeout(1500);
    const love = await page.evaluate(() => MT.matchups({ season: 2026, site: MT.site() }).list.find(p => p.name === 'Jordan Love'));
    const flagged = await page.evaluate(() => document.querySelectorAll('#matchupMain .mt-dot').length);
    check(vp.tag + ': slate players are flagged with this week opponent', flagged > 0, String(flagged));
    check(vp.tag + ': Jordan Love has 10+ qualifying games', love && love.g >= 10, love ? ('+/- ' + love.avgDiff.toFixed(2) + ' over ' + love.g) : 'missing');
    await page.screenshot({ path: path.join(SHOTS, 'matchup-' + vp.tag + '.png') });
    await page.evaluate(() => { matchupSet('pos', 'QB'); matchupSet('q', 'Jordan Love'); });
    await page.evaluate(() => document.querySelector('#matchupMain tr.mt-prow').click());
    await page.evaluate(() => document.querySelector('#matchupMain tr.mt-prow').scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: path.join(SHOTS, 'matchup-love-' + vp.tag + '.png'), fullPage: vp.tag === 'desktop' });
    check(vp.tag + ': no console/page errors (real logs)', errorsOf(errors).length === 0, errorsOf(errors).slice(0, 3).join(' | '));
    await b.close();
  }
}

const failed = checks.filter(c => !c.ok);
console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' checks passed. Screenshots: ' + SHOTS);
process.exit(failed.length ? 1 : 0);
