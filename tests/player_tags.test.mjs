// Player Tags (Cheat Sheet cash role + exposure) regression test.
// Loads the repo's stat_api_nfl.json, real injuries and game logs when present, opens each
// slate type and checks the tag rules: Depth for sub-playable players, Out/IR/inactive never
// positive, Questionable never High exposure, no stale sheet Value, site/slate-relative value,
// tooltips, the Depth filter, and the 390px layout.
//   cd tests && node player_tags.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, REPO_DIR, TESTS_DIR } from './harness.mjs';

const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };
const statApi = path.join(REPO_DIR, 'stat_api_nfl.json');
const logDir = process.env.GAMELOGS_DIR || '/workspace/player-tags-work';
const playerLog = {};
for (const f of ['gamelogs_2026.csv', 'dvp.csv', 'snap_counts_2026.csv']) if (fs.existsSync(path.join(logDir, f))) playerLog[f] = path.join(logDir, f);
const injLocal = path.join(logDir, 'current_injuries.csv');
const injuriesCsv = fs.existsSync(injLocal) ? injLocal : path.join(TESTS_DIR, 'fixtures', 'current_injuries.sample.csv');
const POSITIVE = ['Extreme Core', 'Core Play', 'Safe', 'Core Value'];

async function collect(page, role) {
  return page.evaluate(async (role) => {
    if (typeof setSite === 'function') { const want = /^FD /.test(role) ? 'fd' : 'dk'; if (window._site !== want) setSite(want); }
    updateSlate(role);
    switchWorkspace('cheat');
    await new Promise(r => setTimeout(r, 400));
    const pool = csSourcePool();
    const rows = pool.map(p => {
      const pack = cashTagPlayer(p);
      const inj = (typeof injuryFor === 'function') ? injuryFor(p) : null;
      return { name: csName(p), pos: csPos(p), sal: csSal(p), proj: csFp(p), tag: pack.primary, exp: pack.exposure, reason: pack.reason,
        inj: inj && inj.source !== 'news' ? inj.status : '', saOut: !!(p._sa && p._sa.out) };
    });
    const tips = [...document.querySelectorAll('#cheatSheetTable .cs-tag-row .cs-tag:not(.tag-exp)')].map(e => ({ t: e.textContent, title: e.getAttribute('title') || '' }));
    const depthOpt = !!document.querySelector('#csTagMenu input[value="Depth"]');
    // Depth filter shows only Depth players
    let filterOk = null;
    const cb = document.querySelector('#csTagMenu input[value="Depth"]');
    if (cb) {
      cb.checked = true; onCsTagChange();
      await new Promise(r => setTimeout(r, 200));
      const shown = [...document.querySelectorAll('#cheatSheetTable .cs-tag-row .cs-tag:not(.tag-exp)')].map(e => e.textContent);
      filterOk = shown.length > 0 && shown.every(t => t === 'Depth');
      cb.checked = false; onCsTagChange();
    }
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const wrapped = [...document.querySelectorAll('#cheatSheetTable .cs-tag-row')].filter(e => e.getBoundingClientRect().height > 48).length;
    return { slate: selectedSlate, rows, tips, depthOpt, filterOk, overflow, wrapped };
  }, role);
}

async function run(mobile) {
  const b = await openBuilder({ statApi: fs.existsSync(statApi) ? statApi : null, injuriesCsv, playerLog,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1400, height: 1000 }, isMobile: mobile });
  const { page, errors } = b;
  await page.waitForTimeout(1500);
  const roles = await page.evaluate(() => [...new Set(rawData.map(r => r.Role))]);
  const pick = (re) => roles.find(r => re.test(r));
  const slates = [
    ['DK Main', pick(/^Classic .*1:00\s*PM, \d+ Games$/)],
    ['FD Main', roles.find(r => /^FD Classic .*· Main$/.test(r)) || pick(/^FD Classic .*Main$/)],
    ['DK Showdown', pick(/^Showdown Captain Mode/)],
    ['FD Single Game', pick(/^FD Showdown MVP/)]
  ].filter(s => s[1]);
  const dev = mobile ? 'mobile' : 'desktop';
  for (const [label, role] of slates) {
    const r = await collect(page, role);
    const tag = label + ' ' + dev;
    const vis = r.rows.filter(x => x.proj > 0 || x.pos === 'DST');
    const cnt = {}; vis.forEach(x => { cnt[x.tag] = (cnt[x.tag] || 0) + 1; });
    check(tag + ': every player gets a known tag', r.rows.every(x => ['Extreme Core', 'Core Play', 'Safe', 'Core Value', 'Playable', 'Fade', 'Depth'].includes(x.tag)), JSON.stringify(cnt));
    check(tag + ': every tag has a reason', r.rows.every(x => x.reason && x.reason.length > 3));
    const fadeShare = (cnt.Fade || 0) / Math.max(1, vis.length);
    check(tag + ': Fade is not the default for most of the pool', fadeShare < 0.4, 'fade share ' + fadeShare.toFixed(2));
    check(tag + ': Depth exists for bench players', (cnt.Depth || 0) > 0 || vis.length < 20, 'depth ' + (cnt.Depth || 0));
    const outPos = vis.filter(x => (x.saOut || /\bout\b|doubtful|injured reserve|suspen/i.test(x.inj)) && !/questionable/i.test(x.inj) && POSITIVE.includes(x.tag));
    check(tag + ': Out / IR / inactive players never get a positive tag', outPos.length === 0, outPos.map(x => x.name + ':' + x.tag).join(', '));
    const qHigh = vis.filter(x => /questionable/i.test(x.inj) && x.exp === 'High Exposure');
    check(tag + ': Questionable players are never High exposure', qHigh.length === 0, qHigh.map(x => x.name).join(', '));
    const stale = vis.filter(x => POSITIVE.includes(x.tag) && /\b(\d+(\.\d+)?)x/.test(x.reason) && Math.abs(parseFloat(x.reason.match(/(\d+(\.\d+)?)x/)[1]) - (x.sal ? x.proj / (x.sal / 1000) : 0)) > 0.06);
    check(tag + ': tag value matches projection / salary (no stale sheet Value)', stale.length === 0, stale.map(x => x.name).join(', '));
    const depthPositive = vis.filter(x => x.tag === 'Depth' && x.exp !== 'Low Exposure');
    check(tag + ': Depth carries Low exposure', depthPositive.length === 0);
    if (!mobile) {
      check(tag + ': tag pills have explanatory tooltips', r.tips.length > 0 && r.tips.every(t => t.title.length > 20), r.tips[0] ? r.tips[0].title.slice(0, 90) : '');
      check(tag + ': Depth filter option works', r.depthOpt && r.filterOk !== false);
    } else {
      check(tag + ': no horizontal page overflow at 390px', !r.overflow);
      check(tag + ': tag rows stay compact (max two lines)', r.wrapped === 0, 'tall rows ' + r.wrapped);
    }
  }
  check(dev + ': no page errors', errors.filter(e => !/404/.test(e)).length === 0, errors.slice(0, 3).join(' | '));
  await b.close();
}
await run(false);
await run(true);
const fails = checks.filter(c => !c.ok);
console.log(`\n${checks.length - fails.length}/${checks.length} passed`);
process.exit(fails.length ? 1 : 0);
