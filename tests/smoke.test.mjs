// Headless smoke test: desktop (1400px) and phone (390px) with a mocked
// stat_api_nfl.json. Runs DK Classic, DK Showdown, FD Classic and FD Single Game
// generation through the real buttons, checks CSV headers, mobile layout rules,
// and that the page logs no errors. Screenshots go to SHOTS_DIR.
//   cd tests && node smoke.test.mjs        (SHOTS_DIR=/some/dir to keep them elsewhere)
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, TESTS_DIR } from './harness.mjs';

const SHOTS = process.env.SHOTS_DIR || path.join(TESTS_DIR, 'results', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const fixture = path.join(TESTS_DIR, 'fixtures', 'stat_api_nfl.sample.json');
const injuries = path.join(TESTS_DIR, 'fixtures', 'current_injuries.sample.csv');
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };

async function clickRun(page, sel, count) {
  await page.evaluate((n) => { const el = document.getElementById('numLineupsInput'); el.value = n; updateNumLineups(); }, count);
  await page.click(sel);
  const t0 = Date.now();
  let modalSeen = false;
  while (Date.now() - t0 < 120000) {
    if (await page.$('#constraintWarnModal')) {
      modalSeen = true;
      const fix = await page.$('#constraintWarnModal .cw-fix-one');
      await (fix || await page.$('#cwProceed')).click();
    }
    const st = await page.evaluate(() => ({ running: lineupGenerationRunning, n: (generatedLineups || []).length }));
    if (!st.running && st.n > 0) break;
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(400);
  return page.evaluate(() => ({ n: generatedLineups.length, log: (document.getElementById('generationLog') || {}).innerText || '' }));
}
const pickRole = (page, re) => page.evaluate((src) => { const r = new RegExp(src); return [...new Set(rawData.map(x => x.Role))].filter(x => r.test(x)).sort()[0] || null; }, re.source);

// ---------- desktop ----------
{
  const b = await openBuilder({ statApi: fixture, injuriesCsv: injuries, viewport: { width: 1400, height: 1000 } });
  const { page, errors } = b;
  const main = await pickRole(page, /^Classic .*1:00\s*PM, \d+ Games$/);
  await page.evaluate((r) => updateSlate(r), main);
  check('desktop: live feed ownership label', /Live feed GPP/.test(await page.textContent('#ownSourceNote')), await page.textContent('#ownSourceNote'));
  check('desktop: snaps columns', /Proj Snaps/.test(await page.textContent('#tableHeader')));
  const inactive = JSON.parse(fs.readFileSync(fixture, 'utf8')).inactive_test_player;
  check('desktop: STAT-API OUT_INACTIVE excluded', await page.evaluate((n) => !filteredData.some(p => p.baseName === n), inactive), inactive);
  await page.screenshot({ path: path.join(SHOTS, 'desktop-pool.png') });

  let r = await clickRun(page, '#runButton', 5);
  check('desktop: DK Classic lineups', r.n >= 1, 'n=' + r.n);
  check('desktop: DK Classic CSV header', await page.evaluate(() => buildDkUploadCsv(generatedLineups).csv.startsWith('QB,RB,RB,WR,WR,WR,TE,FLEX,DST')));
  await page.evaluate(() => document.getElementById('lineupTableContainer').scrollIntoView());
  await page.screenshot({ path: path.join(SHOTS, 'desktop-dk-classic-lineups.png') });

  // impossible band -> feasibility modal -> one-click fix
  await page.evaluate(() => { document.getElementById('minOwnershipSlider').value = 480; document.getElementById('maxOwnershipSlider').value = 500; updateOwnershipRange(); });
  await page.evaluate(() => { document.getElementById('numLineupsInput').value = 3; updateNumLineups(); });
  await page.click('#runButton');
  await page.waitForSelector('#constraintWarnModal', { timeout: 15000 });
  const modalText = await page.textContent('#constraintWarnModal');
  check('desktop: feasibility modal explains band', /cannot build|impossible/i.test(modalText), modalText.replace(/\s+/g, ' ').slice(0, 160));
  await page.screenshot({ path: path.join(SHOTS, 'desktop-feasibility-modal.png') });
  await page.click('#constraintWarnModal .cw-fix-one');
  await page.waitForFunction(() => !lineupGenerationRunning && generatedLineups.length > 0, null, { timeout: 120000 });
  const band = await page.evaluate(() => [minTotalOwnership, maxTotalOwnership]);
  check('desktop: one-click fix builds lineups', true, 'band now ' + band.join('–'));

  const sd = await page.evaluate(() => Object.keys(window._liveFeed.slates).map(k => window._liveFeed.slates[k]).find(s => s.site === 'dk' && s.type === 'showdown'));
  const sdRole = await page.evaluate((teams) => [...new Set(rawData.map(x => x.Role))].find(x => /^Showdown Captain Mode/.test(x) && teams.every(t => x.includes(t))), sd.teams);
  await page.evaluate((r) => { document.getElementById('minOwnershipSlider').value = 0; document.getElementById('maxOwnershipSlider').value = 500; updateOwnershipRange(); updateSlate(r); }, sdRole);
  check('desktop: Showdown real CPT ownership', /real CPT/.test(await page.textContent('#ownSourceNote')), await page.textContent('#ownSourceNote'));
  r = await clickRun(page, '#runButton', 5);
  check('desktop: DK Showdown lineups', r.n >= 1, sdRole + ' n=' + r.n);
  check('desktop: DK Showdown CSV header', await page.evaluate(() => buildDkUploadCsv(generatedLineups).csv.startsWith('CPT,FLEX,FLEX,FLEX,FLEX,FLEX')));
  await page.evaluate(() => document.getElementById('lineupTableContainer').scrollIntoView());
  await page.screenshot({ path: path.join(SHOTS, 'desktop-dk-showdown-lineups.png') });

  await page.click('#siteSeg button[data-site="fd"]');
  await page.waitForTimeout(300);
  let fd = await page.evaluate(() => ({ slate: selectedSlate, cap: maxSalary }));
  check('desktop: FD site switch keeps slate type (Showdown -> FD Single Game)', /^FD Showdown/.test(fd.slate) && fd.cap === 60000, JSON.stringify(fd));
  const fdMain = await pickRole(page, /^FD Classic/);
  await page.evaluate((x) => updateSlate(x), fdMain);
  fd = await page.evaluate(() => ({ slate: selectedSlate, cap: maxSalary, menu: document.getElementById('slateMenu').innerText }));
  check('desktop: FD Classic slate, menu shows FD only', /^FD Classic/.test(fd.slate) && fd.cap === 60000 && !/Captain Mode|^Classic /m.test(fd.menu), fd.slate);
  await page.screenshot({ path: path.join(SHOTS, 'desktop-fd-pool.png') });
  r = await clickRun(page, '#runButton', 5);
  const fdInfo = await page.evaluate(() => ({ csv: buildFdUploadCsv(generatedLineups).csv.split('\r\n').slice(0, 2), sal: generatedLineups.map(l => Object.values(l.lineup).reduce((a, p) => a + p.salary, 0)) }));
  check('desktop: FD Classic lineups', r.n >= 1 && fdInfo.sal.every(s => s <= 60000), 'n=' + r.n + ' salaries ' + fdInfo.sal.join(','));
  check('desktop: FD Classic CSV', fdInfo.csv[0] === 'QB,RB,RB,WR,WR,WR,TE,FLEX,DEF' && /^"\d+-\d+:/.test(fdInfo.csv[1] || ''), fdInfo.csv[1] ? fdInfo.csv[1].slice(0, 60) : '');
  await page.evaluate(() => document.getElementById('lineupTableContainer').scrollIntoView());
  await page.screenshot({ path: path.join(SHOTS, 'desktop-fd-classic-lineups.png') });
  const fdSd = await pickRole(page, /^FD Showdown/);
  await page.evaluate((x) => updateSlate(x), fdSd);
  r = await clickRun(page, '#runButton', 3);
  check('desktop: FD Single Game lineups', r.n >= 1, fdSd + ' n=' + r.n);
  check('desktop: FD Single Game CSV header', await page.evaluate(() => buildFdUploadCsv(generatedLineups).csv.startsWith('MVP - 1.5X Points,AnyFLEX')));
  await page.click('#siteSeg button[data-site="dk"]');
  await page.waitForTimeout(300);
  check('desktop: back to DK', await page.evaluate(() => !/^FD /.test(selectedSlate) && maxSalary === 50000));
  const errs = [...new Set(errors.filter(e => !e.startsWith('dialog:')))];
  check('desktop: no console/page errors', errs.length === 0, errs.slice(0, 5).join(' | '));
  await b.close();
}

// ---------- phone ----------
{
  const b = await openBuilder({ statApi: fixture, injuriesCsv: injuries, viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 });
  const { page, errors } = b;
  const m = await page.evaluate(() => {
    const cs = (el) => el ? getComputedStyle(el) : null;
    const bar = document.getElementById('mRunBar');
    const sections = [...document.querySelectorAll('#settingsCard details.settings-section')].map(d => ({ t: d.querySelector(':scope > summary').textContent.trim(), open: d.open }));
    const presetBtn = document.querySelector('.preset-btn');
    const th = document.querySelector('#dataTable th');
    return {
      mUi: document.body.classList.contains('m-ui'),
      bar: bar && cs(bar).display !== 'none' && cs(bar).position === 'fixed',
      sections,
      inputFont: parseFloat(cs(document.getElementById('numLineupsInput')).fontSize),
      presetH: presetBtn ? presetBtn.getBoundingClientRect().height : 0,
      runH: document.getElementById('mRunBtn').getBoundingClientRect().height,
      thFont: th ? parseFloat(cs(th).fontSize) : 0,
      rootFont: parseFloat(cs(document.documentElement).fontSize)
    };
  });
  check('mobile: mobile layout on at 390px', m.mUi);
  check('mobile: sticky Run bar', m.bar && m.runH >= 44, 'run button ' + m.runH + 'px');
  check('mobile: only Primary Settings open', m.sections.filter(s => s.open).map(s => s.t).join() === 'Primary Settings', m.sections.filter(s => s.open).map(s => s.t).join());
  check('mobile: inputs 16px', m.inputFont >= 16, m.inputFont + 'px');
  check('mobile: preset buttons >= 44px', m.presetH >= 44, m.presetH + 'px');
  check('mobile: table text >= 0.8rem', m.thFont >= 0.8 * m.rootFont - 0.01, m.thFont + 'px');
  await page.screenshot({ path: path.join(SHOTS, 'mobile-top.png') });
  await page.evaluate(() => { const t = document.getElementById('dataTable'); t.scrollIntoView({ block: 'start' }); window.scrollBy(0, -60); });
  // Phones show the player pool as cards: no sideways scrolling, every card fits the screen.
  const cards = await page.evaluate(() => {
    const w = document.querySelector('#poolCard .table-wrapper');
    const rows = [...document.querySelectorAll('#dataTable tbody tr')].slice(0, 8);
    const vw = document.documentElement.clientWidth;
    return {
      sideScroll: w ? w.scrollWidth - w.clientWidth : null,
      pageScroll: document.documentElement.scrollWidth - vw,
      rows: rows.length,
      fit: rows.every(r => { const b = r.getBoundingClientRect(); return b.left >= 0 && b.right <= vw + 1; }),
      flex: rows[0] ? getComputedStyle(rows[0]).display : '',
      inputs: rows[0] ? rows[0].querySelectorAll('input[type="number"]').length : 0
    };
  });
  check('mobile: player pool shows as cards that fit the screen', cards.rows > 0 && cards.flex === 'flex' && cards.fit && cards.sideScroll <= 1 && cards.pageScroll <= 1 && cards.inputs >= 4, JSON.stringify(cards));
  await page.screenshot({ path: path.join(SHOTS, 'mobile-pool-scrolled.png') });
  const r = await clickRun(page, '#mRunBtn', 3);
  check('mobile: run from sticky bar', r.n >= 1, 'n=' + r.n);
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(SHOTS, 'mobile-results.png') });
  await page.evaluate(() => { const d = [...document.querySelectorAll('#settingsCard details.settings-section')]; d.forEach(x => x.open = /Primary/.test(x.textContent.slice(0, 40))); document.getElementById('settingsCard').scrollIntoView(); });
  await page.screenshot({ path: path.join(SHOTS, 'mobile-settings.png') });
  const errs = [...new Set(errors.filter(e => !e.startsWith('dialog:')))];
  check('mobile: no console/page errors', errs.length === 0, errs.slice(0, 5).join(' | '));
  await b.close();
}

const failed = checks.filter(c => !c.ok);
console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' checks passed. Screenshots: ' + SHOTS);
process.exit(failed.length ? 1 : 0);
