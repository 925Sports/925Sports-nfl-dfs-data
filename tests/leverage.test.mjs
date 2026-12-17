// Leverage model tests (Ownership Leverage tab, leverage board, optimizer leverage).
// Uses the real stat_api_nfl.json in the checkout when present (STAT_API=<path> to override).
//   cd tests && node leverage.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, runGeneration, REPO_DIR } from './harness.mjs';

const statApi = process.env.STAT_API && fs.existsSync(process.env.STAT_API) ? process.env.STAT_API
  : (fs.existsSync(path.join(REPO_DIR, 'stat_api_nfl.json')) ? path.join(REPO_DIR, 'stat_api_nfl.json') : path.join(REPO_DIR, 'tests', 'fixtures', 'stat_api_nfl.sample.json'));
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const b = await openBuilder({ statApi, viewport: { width: 1400, height: 1000 } });
const { page } = b;
await page.waitForFunction(() => !!window._liveFeed, null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(1500);
const pickRole = (re) => page.evaluate((src) => { const r = new RegExp(src); return [...new Set(rawData.map(x => x.Role))].filter(x => r.test(x)).sort()[0] || null; }, re.source);

async function modelFor(role) {
  return page.evaluate(async (role) => {
    updateSlate(role);
    switchWorkspace('leverage');
    await new Promise(r => setTimeout(r, 100));
    renderLeverage();
    const m = levModel();
    const sum = (f, slot) => m.rows.filter(x => !slot || x.slot === slot).reduce((s, x) => s + f(x), 0);
    return {
      meta: m.meta,
      rows: m.rows.map(x => ({ name: x.name, pos: x.pos, slot: x.slot, proj: x.proj, own: x.own, opt: x.opt, boom: x.boom, lev: x.lev, ratio: x.ratio, tag: x.tag, sal: x.sal })),
      sums: { opt: sum(x => x.opt), own: sum(x => x.own), cptOpt: sum(x => x.opt, 'CPT'), flexOpt: sum(x => x.opt, 'FLEX'), cptOwn: sum(x => x.own, 'CPT'), flexOwn: sum(x => x.own, 'FLEX') },
      headers: [...document.querySelectorAll('#levTable thead th')].map(t => ({ text: t.innerText.trim(), title: t.getAttribute('title') || '' })),
      ownMode: window._ownMode
    };
  }, role);
}

// ---------- unit checks on the exact solvers ----------
{
  const u = await page.evaluate(() => {
    // Classic toy: salary cap small enough that the highest projection is not always optimal.
    const P = [
      { P: 'QB', sal: 8000 }, { P: 'QB', sal: 5000 },
      { P: 'RB', sal: 8000 }, { P: 'RB', sal: 6000 }, { P: 'RB', sal: 4000 },
      { P: 'WR', sal: 8000 }, { P: 'WR', sal: 6000 }, { P: 'WR', sal: 5000 }, { P: 'WR', sal: 3000 },
      { P: 'TE', sal: 5000 }, { P: 'TE', sal: 2500 },
      { P: 'DST', sal: 3000 }, { P: 'DST', sal: 2000 }
    ];
    const sc = [20, 14, 22, 15, 9, 21, 16, 12, 6, 11, 5, 8, 5];
    const got = levClassicOptimal(P, sc, 50000).map(i => i);
    // brute force
    const idx = P.map((_, i) => i);
    const by = pos => idx.filter(i => P[i].P === pos);
    const combos = (arr, k) => { const out = []; const rec = (s, cur) => { if (cur.length === k) { out.push(cur.slice()); return; } for (let i = s; i < arr.length; i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); } }; rec(0, []); return out; };
    let best = -Infinity, bestSet = null;
    for (const shape of [{ RB: 3, WR: 3, TE: 1 }, { RB: 2, WR: 4, TE: 1 }, { RB: 2, WR: 3, TE: 2 }]) {
      for (const q of by('QB')) for (const d of by('DST')) for (const rb of combos(by('RB'), shape.RB)) for (const wr of combos(by('WR'), shape.WR)) for (const te of combos(by('TE'), shape.TE)) {
        const set = [q, d, ...rb, ...wr, ...te];
        const sal = set.reduce((s, i) => s + P[i].sal, 0);
        if (sal > 50000) continue;
        const v = set.reduce((s, i) => s + sc[i], 0);
        if (v > best) { best = v; bestSet = set; }
      }
    }
    const gotScore = got.reduce((s, i) => s + sc[i], 0);
    const gotSal = got.reduce((s, i) => s + P[i].sal, 0);

    // Showdown toy: 8 players, two teams. Brute force CPT + 5 FLEX, no player twice, both teams.
    const items = [
      { team: 'A', cpt: true, flex: true, cptSal: 150, flexSal: 100 },
      { team: 'A', cpt: true, flex: true, cptSal: 135, flexSal: 90 },
      { team: 'A', cpt: true, flex: true, cptSal: 90, flexSal: 60 },
      { team: 'A', cpt: true, flex: true, cptSal: 45, flexSal: 30 },
      { team: 'B', cpt: true, flex: true, cptSal: 144, flexSal: 96 },
      { team: 'B', cpt: true, flex: true, cptSal: 111, flexSal: 74 },
      { team: 'B', cpt: true, flex: true, cptSal: 75, flexSal: 50 },
      { team: 'B', cpt: true, flex: true, cptSal: 30, flexSal: 20 }
    ];
    items.forEach(it => { it.tb = it.team === 'A' ? 1 : 2; });
    const base = [22, 18, 11, 5, 19, 13, 8, 3];
    const cptSc = base.map(x => 1.5 * x);
    const solve = levShowdownSolver(50000, 5);
    const r = solve(items, cptSc, base);
    let bb = -Infinity, bbLine = null;
    for (let c = 0; c < items.length; c++) {
      const rest = items.map((_, i) => i).filter(i => i !== c);
      for (const f of combos(rest, 5)) {
        const sal = items[c].cptSal + f.reduce((s, i) => s + items[i].flexSal, 0);
        if (sal > 500) continue;
        const mask = f.reduce((m, i) => m | items[i].tb, items[c].tb);
        if (mask !== 3) continue;
        const v = cptSc[c] + f.reduce((s, i) => s + base[i], 0);
        if (v > bb) { bb = v; bbLine = { c, f }; }
      }
    }
    return { classic: { gotScore, best, gotSal, n: got.length }, sd: { score: r && r.score, best: bb, cpt: r && r.cpt, flex: r && r.flex, dup: r ? r.flex.includes(r.cpt) : null, n: r ? r.flex.length : 0 } };
  });
  check('classic solver matches brute force', near(u.classic.gotScore, u.classic.best, 1e-6) && u.classic.n === 9 && u.classic.gotSal <= 50000, JSON.stringify(u.classic));
  check('showdown solver matches brute force', u.sd.score != null && near(u.sd.score, u.sd.best, 1e-6) && u.sd.n === 5, JSON.stringify(u.sd));
  check('showdown solver never uses a player as CPT and FLEX', u.sd.dup === false && new Set(u.sd.flex).size === u.sd.flex.length);
}

// ---------- Classic ----------
const main = await pickRole(/^Classic .*1:00\s*PM, \d+ Games$/);
{
  const m = await modelFor(main);
  check('classic: model built', m.rows.length > 50, main + ' rows=' + m.rows.length + ' ms=' + Math.round(m.meta.ms));
  check('classic: Optimal% sums to 900 (9 roster spots)', near(m.sums.opt, 900, 0.01), m.sums.opt.toFixed(2));
  check('classic: Optimal% within 0-100', m.rows.every(r => r.opt >= 0 && r.opt <= 100.0001));
  check('classic: Leverage = Optimal% - Own%', m.rows.every(r => near(r.lev, r.opt - r.own, 1e-9)));
  check('classic: Ratio = (Optimal+1)/(Own+1)', m.rows.every(r => near(r.ratio, (r.opt + 1) / (r.own + 1), 1e-9)));
  check('classic: GPP ownership by default', m.ownMode === 'gpp' && m.headers.some(h => /GPP OWN%/.test(h.text)));
  const want = ['PROJ', 'GPP OWN%', 'OPTIMAL%', 'BOOM%', 'LEVERAGE', 'RATIO'];
  check('classic: columns Proj, Own%, Optimal%, Boom%, Leverage, Ratio', want.every(w => m.headers.some(h => h.text.replace(/[↕▲▼]/g, '').trim() === w)), m.headers.map(h => h.text).join(','));
  check('classic: column tooltips explain Optimal%, Leverage, Ratio', ['OPTIMAL%', 'LEVERAGE', 'RATIO'].every(w => m.headers.some(h => h.text.startsWith(w) && h.title.length > 40)));
  check('classic: Boom% varies across players', new Set(m.rows.filter(r => r.proj > 8).map(r => Math.round(r.boom))).size > 3);

  // sorting: click Own% header -> descending own; click again -> ascending
  const s1 = await page.evaluate(() => { document.querySelector('#levTable th[data-lev-sort="own"]').click(); return [...document.querySelectorAll('#levTable tbody tr')].slice(0, 15).map(tr => parseFloat(tr.children[6].innerText)); });
  const s2 = await page.evaluate(() => { document.querySelector('#levTable th[data-lev-sort="own"]').click(); return [...document.querySelectorAll('#levTable tbody tr')].slice(0, 15).map(tr => parseFloat(tr.children[6].innerText)); });
  check('classic: sortable by Own% (desc, then asc)', s1.every((v, i) => i === 0 || s1[i - 1] >= v) && s2.every((v, i) => i === 0 || s2[i - 1] <= v), JSON.stringify({ s1: s1.slice(0, 5), s2: s2.slice(0, 5) }));
  await page.evaluate(() => { document.querySelector('#levTable th[data-lev-sort="lev"]').click(); });

  // position filter
  const pf = await page.evaluate(() => { const sel = document.getElementById('levPos'); sel.value = 'TE'; renderLeverage(); const pos = [...document.querySelectorAll('#levTable tbody tr')].filter(tr => tr.children.length > 5).map(tr => tr.children[2].innerText.trim()); sel.value = ''; renderLeverage(); return pos; });
  check('classic: position filter', pf.length > 0 && pf.every(p => p === 'TE'), 'rows=' + pf.length);

  // GPP/Cash toggle changes Own% and Leverage
  const gppOwn = new Map(m.rows.map(r => [r.name, r.own]));
  await page.evaluate(() => setOwnMode('cash'));
  const c = await modelFor(main);
  const changed = c.rows.filter(r => gppOwn.has(r.name) && Math.abs(gppOwn.get(r.name) - r.own) > 0.5).length;
  check('classic: Cash toggle switches ownership', c.ownMode === 'cash' && c.headers.some(h => /CASH OWN%/.test(h.text)) && changed > 10, 'changed=' + changed);
  check('classic: leverage follows cash ownership', c.rows.every(r => near(r.lev, r.opt - r.own, 1e-9)));
  const optSame = c.rows.every(r => { const g = m.rows.find(x => x.name === r.name); return !g || near(g.opt, r.opt, 1e-9); });
  check('classic: Optimal% unchanged by ownership toggle', optSame);
  await page.evaluate(() => setOwnMode('gpp'));
}

// ---------- Showdown ----------
for (const role of [await pickRole(/^Showdown Captain Mode .*SF @ LAC/), await pickRole(/^FD Showdown MVP/)].filter(Boolean)) {
  const m = await modelFor(role);
  const cpt = m.rows.filter(r => r.slot === 'CPT'), flex = m.rows.filter(r => r.slot === 'FLEX');
  check('showdown: CPT and FLEX rows listed separately', cpt.length > 10 && flex.length > 10, role + ' cpt=' + cpt.length + ' flex=' + flex.length);
  check('showdown: CPT Optimal% sums to 100', near(m.sums.cptOpt, 100, 0.01), m.sums.cptOpt.toFixed(2));
  check('showdown: FLEX Optimal% sums to 500', near(m.sums.flexOpt, 500, 0.01), m.sums.flexOpt.toFixed(2));
  check('showdown: Optimal% within 0-100 (no CPT/FLEX double use)', m.rows.every(r => r.opt >= 0 && r.opt <= 100.0001));
  check('showdown: Slot column shown', m.headers.some(h => h.text.startsWith('SLOT')));
  // CPT ownership differs from FLEX ownership for the same player (real CPT/FLEX ownership)
  const diffs = cpt.filter(c => { const f = flex.find(x => x.name.replace(/ \(FLEX\)$/, '') === c.name.replace(/ \(CPT\)$/, '')); return f && Math.abs(f.own - c.own) > 1; }).length;
  check('showdown: CPT and FLEX use their own ownership', diffs >= 3, 'players with different CPT/FLEX own=' + diffs);
  const only = await page.evaluate(() => { const s = document.getElementById('levSlot'); s.value = 'CPT'; renderLeverage(); const slots = [...document.querySelectorAll('#levTable tbody tr')].filter(tr => tr.children.length > 5).map(tr => tr.children[3].innerText.trim()); s.value = ''; renderLeverage(); return slots; });
  check('showdown: slot filter', only.length > 0 && only.every(s => s === 'CPT' || s === 'MVP'), only.slice(0, 3).join(','));
}

// ---------- Optimizer and stacks use the same leverage ----------
{
  const o = await page.evaluate(() => {
    updateSlate(selectedSlate);
    return null;
  });
  await page.evaluate((r) => updateSlate(r), main);
  const stack = await page.evaluate(() => {
    buildLeverageRows(null);
    const m = levModel();
    const r = m.rows.find(x => x.proj > 10);
    const rec = levFor(r.p);
    return { same: rec && Math.abs(rec.levScore - Math.round(r.lev * 10) / 10) < 1e-9, name: r.name };
  });
  check('stacks/cheat sheet leverage uses the new model', stack.same, stack.name);

  const run = async (w) => {
    await page.evaluate((w) => { document.getElementById('leverageSlider').value = w; updateLeverage(); }, w);
    await runGeneration(page, 20);
    return page.evaluate(() => {
      const m = levModel();
      const lus = generatedLineups.map(l => Object.values(l.lineup).filter(Boolean));
      const lv = p => { const x = m.byName.get(p.displayName) || m.byName.get(p.name); return x ? x.lev : 0; };
      return { n: lus.length, lev: lus.reduce((s, ps) => s + ps.reduce((t, p) => t + lv(p), 0), 0) / Math.max(1, lus.length) };
    });
  };
  const a = await run(0), c = await run(60);
  check('optimizer: leverage weight raises lineup leverage', a.n > 0 && c.n > 0 && c.lev > a.lev + 10, 'w0 lev=' + a.lev.toFixed(1) + ' w60 lev=' + c.lev.toFixed(1));
  await page.evaluate(() => { document.getElementById('leverageSlider').value = 0; updateLeverage(); });
}

check('no page errors', b.errors.filter(e => !/404/.test(e)).length === 0, b.errors.slice(0, 3).join(' | '));
await b.close();
const failed = checks.filter(c => !c.ok).length;
console.log((checks.length - failed) + '/' + checks.length + ' leverage checks passed.');
process.exit(failed ? 1 : 0);
