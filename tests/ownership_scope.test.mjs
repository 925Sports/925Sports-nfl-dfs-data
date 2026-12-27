// Ownership slate-scope regression test.
// Bug: applyShowdownCptOwnership grouped rows by player name across ALL slates in rawData,
// so re-applying ownership while a Showdown slate was selected (GPP/Cash toggle, refresh)
// copied Showdown ownership onto the same player's Classic / Early / other-site rows.
// Manual Proj Own edits were also copied to the same player on every slate.
//   cd tests && node ownership_scope.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, REPO_DIR } from './harness.mjs';

const feedPath = fs.existsSync(path.join(REPO_DIR, 'projections_feed.json'))
  ? path.join(REPO_DIR, 'projections_feed.json')
  : path.join(REPO_DIR, 'stat_api_nfl.json');
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };

const b = await openBuilder({ statApi: feedPath, viewport: { width: 1400, height: 1000 } });
const { page } = b;
await page.waitForFunction(() => !!window._liveFeed, null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(1000);

const roles = await page.evaluate(() => [...new Set(rawData.map(r => r.Role))]);
const go0 = async (role) => { await page.evaluate((r) => updateSlate(r), role); await page.waitForTimeout(250); };
const isSd = (r) => /Showdown/i.test(r);
// Classic slates whose pool actually shows live-feed ownership (skips slates with no
// projectable players, e.g. a placeholder slate).
const classicRoles = [];
for (const r of roles.filter(r => !isSd(r))) {
  await go0(r);
  const n = await page.evaluate(() => filteredData.filter(p => p._sa && (p._sa.g != null || p._sa.c != null)).length);
  if (n > 0) classicRoles.push(r);
}
const sdRoles = roles.filter(isSd);
// Prefer a DK Classic slate, else any Classic slate.
// Prefer a DK Classic slate, and a second Classic slate that shares players with it.
const classic = classicRoles.find(r => /^Classic /i.test(r)) || classicRoles[0];
const dkSd = sdRoles.find(r => !/^FD /i.test(r)) || sdRoles[0];
const fdSd = sdRoles.find(r => /^FD /i.test(r)) || null;
console.log('Classic:', classic, '| other classic:', classicRoles.filter(r => r !== classic).join(', '), '| SD:', dkSd, '| FD SD:', fdSd);

const go = async (role) => { await page.evaluate((r) => updateSlate(r), role); await page.waitForTimeout(250); };
const mode = async (m) => { await page.evaluate((m) => setOwnMode(m), m); await page.waitForTimeout(250); };

// Compare every pool row with the live-feed value for the current slate + mode.
async function poolVsFeed() {
  return page.evaluate(() => {
    const m = window._ownMode === 'cash' ? 'cash' : 'gpp';
    const isCpt = p => p.slotType === 'Captain' || String(p.Position) === 'CPT' || /\(CPT\)$/.test(p.displayName || '');
    let compared = 0, sum = 0, feedSum = 0;
    const bad = [];
    for (const p of filteredData) {
      sum += Number(p.ownership) || 0;
      const s = p._sa;
      if (!s || p._userEditedOwn) continue;
      const exp = m === 'cash' ? (s.c != null ? s.c : s.g) : (s.g != null ? s.g : s.c);
      if (exp == null) continue;
      compared++;
      feedSum += Number(exp) || 0;
      if (Math.abs(Number(p.ownership) - Number(exp)) > 0.051) bad.push(p.displayName + ' ' + Number(p.ownership).toFixed(2) + ' vs feed ' + Number(exp).toFixed(2));
    }
    const pick = (n) => { const p = filteredData.find(x => x.displayName === n); return p ? Number(Number(p.ownership).toFixed(2)) : null; };
    return { slate: selectedSlate, mode: m, compared, bad, sum: Math.round(sum * 10) / 10, feedSum: Math.round(feedSum * 10) / 10,
      nico: pick('Nico Collins'), chase: pick("Ja'Marr Chase"), feed: (liveFeedSlateFor(selectedSlate) || {}).id || null, cpt: filteredData.some(isCpt) };
  });
}
const fmt = (d) => d.slate + ' ' + d.mode + ' feed ' + d.feed + ' compared ' + d.compared + ' sum ' + d.sum + ' (feed ' + d.feedSum + ')'
  + (d.nico != null ? ' Nico ' + d.nico : '') + (d.chase != null ? " Chase " + d.chase : '')
  + (d.bad.length ? ' mismatches: ' + d.bad.slice(0, 6).join('; ') : '');

check('found a Classic slate and a Showdown slate', !!classic && !!dkSd);

// Baseline: fresh Classic values per mode.
const base = {};
for (const role of classicRoles) {
  await go(role);
  for (const m of ['gpp', 'cash']) {
    await mode(m);
    const d = await poolVsFeed();
    base[role + '|' + m] = d;
    check('baseline Classic matches feed: ' + role + ' ' + m, d.compared > 0 && d.bad.length === 0, fmt(d));
  }
}

// Trigger: visit Showdown slates and toggle GPP/Cash there, then return to Classic.
for (const sd of [dkSd, fdSd].filter(Boolean)) {
  for (const m of ['cash', 'gpp']) {
    await go(sd);
    await mode(m === 'cash' ? 'gpp' : 'cash');
    await mode(m);
    const sdCheck = await poolVsFeed();
    check('Showdown CPT/FLEX ownership matches feed: ' + sd + ' ' + m, sdCheck.compared > 0 && sdCheck.bad.length === 0 && sdCheck.cpt, fmt(sdCheck));
    for (const role of classicRoles) {
      await go(role);
      const d = await poolVsFeed();
      const b0 = base[role + '|' + d.mode];
      check('after Showdown ' + m + ' toggle, Classic still matches feed: ' + role + ' ' + d.mode,
        d.mode === m && d.compared > 0 && d.bad.length === 0 && Math.abs(d.sum - b0.sum) < 0.5, fmt(d));
    }
  }
}

// Refresh while on a Showdown slate must not leak either.
await go(dkSd);
await mode('cash');
const refreshedAt = await page.evaluate(() => String(lastDataUpdated));
await page.evaluate(() => refreshData());
await page.waitForFunction((prev) => String(lastDataUpdated) !== prev && Array.isArray(rawData) && rawData.length > 0 && !!selectedSlate, refreshedAt, { timeout: 60000 });
await page.waitForTimeout(1500);
check('live feed still loaded after refresh', await page.evaluate(() => !!window._liveFeed && rawData.some(r => r._sa)));
for (const role of classicRoles) {
  await go(role);
  for (const m of ['cash', 'gpp']) {
    await mode(m);
    const d = await poolVsFeed();
    check('after refresh on Showdown, Classic matches feed: ' + role + ' ' + m, d.compared > 0 && d.bad.length === 0, fmt(d));
  }
}

// Manual ownership edits stay on the slate where they were made.
// Pick a player on the Classic slate who also appears on another Classic slate and on a Showdown slate.
const editPick = await page.evaluate(({ classic, classicRoles, sdRoles }) => {
  const names = (role) => new Set(rawData.filter(r => r.Role === role).map(r => r['Player Name']));
  const base = rawData.filter(r => r.Role === classic && Number(r['Projected FP']) > 5);
  for (const row of base) {
    const n = row['Player Name'];
    const other = classicRoles.find(r => r !== classic && names(r).has(n));
    const sd = sdRoles.find(r => names(r).has(n));
    if (other && sd) return { display: n, base: n, otherClassic: other, sd };
  }
  return null;
}, { classic, classicRoles, sdRoles });
const editTarget = editPick;
const otherClassic = editPick ? editPick.otherClassic : classicRoles.find(r => r !== classic) || null;
console.log('Edit scenario:', JSON.stringify(editPick));
if (editTarget && otherClassic) {
  const readOn = async (role, base) => { await go(role); return page.evaluate((base) => {
    const rows = filteredData.filter(x => x.baseName === base).map(x => ({ d: x.displayName, own: Math.round(Number(x.ownership) * 100) / 100 }));
    return rows;
  }, base); };
  const before = await readOn(otherClassic, editTarget.base);
  await go(classic);
  await page.evaluate((n) => updateOwnership(n, 44), editTarget.display);
  const edited = await readOn(classic, editTarget.base);
  const other = await readOn(otherClassic, editTarget.base);
  check('manual edit applies on its own slate: ' + editTarget.base + ' on ' + classic,
    edited.length > 0 && edited.every(r => Math.abs(r.own - 44) < 0.051), JSON.stringify(edited));
  check('manual edit does not change another Classic slate: ' + otherClassic,
    JSON.stringify(other) === JSON.stringify(before), 'before ' + JSON.stringify(before) + ' after ' + JSON.stringify(other));
  // Showdown edit should not reach Classic.
  const sdForEdit = editPick.sd;
  await go(sdForEdit);
  const sdName = await page.evaluate((base) => { const p = filteredData.find(x => x.baseName === base && /\(FLEX\)$/.test(x.displayName)); return p ? p.displayName : null; }, editTarget.base);
  if (sdName) {
    await page.evaluate((n) => updateOwnership(n, 55), sdName);
    const sdRows = await readOn(sdForEdit, editTarget.base);
    const flex = sdRows.find(r => /\(FLEX\)$/.test(r.d));
    check('manual Showdown FLEX edit applies on the Showdown slate', flex && Math.abs(flex.own - 55) < 0.051, JSON.stringify(sdRows));
    const cl = await readOn(classic, editTarget.base);
    check('manual Showdown edit does not change Classic', cl.every(r => Math.abs(r.own - 44) < 0.051), JSON.stringify(cl));
  } else {
    check('found the edited player on a Showdown slate', false, editTarget.base + ' not on ' + sdForEdit);
  }
  // Reload: per-slate edit survives, other slates stay clean.
  await page.evaluate(() => saveSession(true));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Array.isArray(rawData) && rawData.length > 0 && !!selectedSlate, null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  const clReload = await readOn(classic, editTarget.base);
  const otherReload = await readOn(otherClassic, editTarget.base);
  check('after reload, manual edit is kept on its slate', clReload.length > 0 && clReload.every(r => Math.abs(r.own - 44) < 0.051), JSON.stringify(clReload));
  check('after reload, other Classic slate is unchanged', JSON.stringify(otherReload) === JSON.stringify(before), JSON.stringify(otherReload));
} else {
  check('manual edit scenario has a player and a second Classic slate', false, 'editTarget=' + JSON.stringify(editTarget) + ' otherClassic=' + otherClassic);
}

check('no page errors', b.errors.length === 0, b.errors.slice(0, 5).join(' | '));
await b.close();
const failed = checks.filter(c => !c.ok).length;
console.log('\n' + (checks.length - failed) + '/' + checks.length + ' checks passed');
process.exit(failed ? 1 : 0);
