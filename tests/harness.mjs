// Headless harness for index.html (Playwright + Chromium).
// Serves the repo over a local HTTP server, routes the builder's GitHub raw
// data URLs to the CSVs in this checkout, and stubs slow/optional feeds
// (game logs, ESPN, Google Sheets) so runs are fast and deterministic.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_DIR = path.resolve(TESTS_DIR, '..');

// --- tiny CSV helpers (quotes-aware) ---
export function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
const csvCell = (v) => /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);

// Today's feed often has one big Sunday Classic but no Early/Late roles.
// Derive them from the largest Sunday-style Classic slate so the preset tests
// always cover a full slate, a ~60% slate and a small (3-4 game) slate.
export function withSyntheticEarlyLate(csvText) {
  const lines = csvText.split(/\r?\n/).filter(Boolean);
  const header = parseCsvLine(lines[0]);
  const iRole = header.indexOf('Role');
  const iMatch = header.indexOf('Match Title (Underdog)');
  const rows = lines.slice(1).map(parseCsvLine);
  const classicRoles = {};
  rows.forEach(r => { const role = r[iRole] || ''; if (/^Classic /.test(role)) classicRoles[role] = (classicRoles[role] || 0) + 1; });
  const existing = new Set(rows.map(r => r[iRole]));
  const hasEarly = [...existing].some(r => /^Early /.test(r || ''));
  const hasLate = [...existing].some(r => /^Late /.test(r || ''));
  const main = Object.keys(classicRoles).filter(r => /1:00PM/.test(r)).sort((a, b) => classicRoles[b] - classicRoles[a])[0]
    || Object.keys(classicRoles).sort((a, b) => classicRoles[b] - classicRoles[a])[0];
  const info = { main, early: null, late: null, synthetic: false };
  if (!main || (hasEarly && hasLate)) {
    info.early = [...existing].find(r => /^Early /.test(r || '')) || null;
    info.late = [...existing].find(r => /^Late /.test(r || '')) || null;
    return { csv: csvText, info };
  }
  const iTeam = header.indexOf('Team');
  const mainRows = rows.filter(r => r[iRole] === main);
  // DST/K rows often have no Underdog match title: map them through their team.
  const teamGame = {};
  mainRows.forEach(r => { const g = r[iMatch]; if (g) g.split(' @ ').forEach(t => { teamGame[t.trim()] = g; }); });
  mainRows.forEach(r => { if (!r[iMatch] && teamGame[r[iTeam]]) r[iMatch] = teamGame[r[iTeam]]; });
  const games = [...new Set(mainRows.map(r => r[iMatch]).filter(Boolean))].sort();
  const nEarly = Math.max(2, Math.round(games.length * 0.6));
  const earlyGames = new Set(games.slice(0, nEarly));
  const lateGames = new Set(games.slice(nEarly));
  const datePart = (main.match(/\d{1,2}\/\d{1,2}/) || ['12/20'])[0];
  const earlyRole = 'Early ' + datePart + ' 1:00PM, ' + earlyGames.size + ' Games';
  const lateRole = 'Late ' + datePart + ' 4:05PM, ' + lateGames.size + ' Games';
  const extra = [];
  mainRows.forEach(r => {
    const g = r[iMatch];
    const role = earlyGames.has(g) ? earlyRole : lateGames.has(g) ? lateRole : null;
    if (!role) return;
    const copy = r.slice(); copy[iRole] = role;
    extra.push(copy.map(csvCell).join(','));
  });
  info.early = earlyRole; info.late = lateRole; info.synthetic = true;
  return { csv: lines.concat(extra).join('\n') + '\n', info };
}

function serveDir(dir) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let fp = path.join(dir, decodeURIComponent(u.pathname));
    if (fp.endsWith('/')) fp += 'index.html';
    if (process.env.BUILDER_HTML && u.pathname === '/index.html') fp = path.resolve(process.env.BUILDER_HTML);
    if ((!fp.startsWith(dir) && fp !== path.resolve(process.env.BUILDER_HTML || '')) || !fs.existsSync(fp)) { res.writeHead(404); res.end('nf'); return; }
    const type = fp.endsWith('.html') ? 'text/html' : fp.endsWith('.json') ? 'application/json' : 'text/plain';
    res.writeHead(200, { 'content-type': type + '; charset=utf-8' });
    fs.createReadStream(fp).pipe(res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

/**
 * opts: { viewport, statApi (path|null), injuriesCsv (path|null), playersCsv (string), launch }
 */
export async function openBuilder(opts = {}) {
  const server = await serveDir(REPO_DIR);
  const port = server.address().port;
  const launchOpts = { headless: true, ...(opts.launch || {}) };
  if (process.env.CHROME_PATH) launchOpts.executablePath = process.env.CHROME_PATH;
  const browser = await chromium.launch(launchOpts);
  const context = await browser.newContext({
    viewport: opts.viewport || { width: 1400, height: 900 },
    deviceScaleFactor: opts.deviceScaleFactor || 1,
    isMobile: !!opts.isMobile, hasTouch: !!opts.isMobile,
    timezoneId: 'America/Chicago'
  });
  const page = await context.newPage();
  const errors = [];
  const hits = {};
  page.on('pageerror', e => errors.push('pageerror: ' + (e && e.message || e)));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('dialog', d => { errors.push('dialog: ' + d.message().slice(0, 200)); d.dismiss().catch(() => {}); });

  const local = (name) => path.join(REPO_DIR, name);
  const playersCsv = opts.playersCsv || fs.readFileSync(local('players.csv'), 'utf8');
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    const u = new URL(url);
    if (u.hostname === '127.0.0.1') {
      if (u.pathname.endsWith('/data/current_injuries.csv') && opts.injuriesCsv !== undefined) {
        if (opts.injuriesCsv && fs.existsSync(opts.injuriesCsv)) {
          return route.fulfill({ status: 200, contentType: 'text/plain', body: fs.readFileSync(opts.injuriesCsv, 'utf8') });
        }
        return route.fulfill({ status: 404, body: '404: Not Found' });
      }
      return route.continue();
    }
    if (u.hostname === 'cdnjs.cloudflare.com' || u.hostname === 'unpkg.com') return route.continue();
    const key = u.hostname + u.pathname;
    hits[key] = (hits[key] || 0) + 1;
    const ok = (body, type = 'text/plain') => route.fulfill({ status: 200, contentType: type, body });
    if (u.hostname === 'www.ninetofivesports.com') return ok('{"ok":true}', 'application/json');
    if (u.hostname === 'raw.githubusercontent.com') {
      const file = u.pathname.split('/').pop();
      if (u.pathname.includes('/925Sports-nfl-dfs-data/')) {
        if (file === 'players.csv') return ok(playersCsv);
        // The builder reads projections_feed.json (stat_api_nfl.json is the transition copy).
        if (file === 'projections_feed.json' || file === 'stat_api_nfl.json') {
          if (opts.statApi && fs.existsSync(opts.statApi)) return ok(fs.readFileSync(opts.statApi, 'utf8'), 'application/json');
          return route.fulfill({ status: 404, body: '404: Not Found' });
        }
        if (fs.existsSync(local(file))) return ok(fs.readFileSync(local(file), 'utf8'));
        return route.fulfill({ status: 404, body: '404: Not Found' });
      }
      if (u.pathname.includes('/NFL-Player-Log/')) {
        if (file === 'current_injuries.csv' && opts.injuriesCsv && fs.existsSync(opts.injuriesCsv)) return ok(fs.readFileSync(opts.injuriesCsv, 'utf8'));
        if (file === 'current_injuries.csv' && opts.injuriesCsv === undefined) return route.continue();
        // opts.playerLog: { 'gamelogs_2026.csv': '/path/to/file.csv', ... } serves game logs from disk.
        if (opts.playerLog && opts.playerLog[file] && fs.existsSync(opts.playerLog[file])) return ok(fs.readFileSync(opts.playerLog[file], 'utf8'));
        return ok('');
      }
    }
    if (u.hostname === 'site.api.espn.com' || u.hostname === 'corsproxy.io' || u.hostname === 'api.allorigins.win') return ok('{}', 'application/json');
    if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') return ok('', 'text/css');
    return ok('');
  });

  await page.goto('http://127.0.0.1:' + port + '/index.html?access=test', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof allSlatePlayers !== 'undefined' && Array.isArray(rawData) && rawData.length > 0 && !!selectedSlate, null, { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('loadingOverlay')?.classList.contains('active'), null, { timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(600);
  const close = async () => { await browser.close(); server.close(); };
  return { page, errors, hits, close, port };
}

// Reset user-built constraints between runs so each preset is tested on its own.
export async function resetState(page) {
  await page.evaluate(() => {
    try { localStorage.clear(); } catch (e) {}
    groupList = []; stackList = [];
    try { forcedPlayers.clear(); } catch (e) {}
    try { corePlayers.length = 0; } catch (e) {}
    try { deselectedPlayers.clear(); } catch (e) {}
    Object.keys(minExposures).forEach(k => delete minExposures[k]);
    Object.keys(maxExposures).forEach(k => delete maxExposures[k]);
    Object.keys(playerPriority).forEach(k => delete playerPriority[k]);
    buildAroundCpt = null;
    generatedLineups = [];
    try { updateGroupList(); } catch (e) {}
  });
}

// Click-equivalent run with the constraint modal answered automatically:
// apply the suggested fixes once if offered (what a user does with one click),
// then "Run anyway" for remaining soft warnings.
export async function runGeneration(page, count = 3) {
  return page.evaluate(async (count) => {
    const modalLog = [];
    const orig = window.showConstraintWarningModal;
    let fixedOnce = false;
    window.showConstraintWarningModal = async (warnings) => {
      modalLog.push(warnings.map(w => (w.level || '') + ':' + w.title));
      if (!fixedOnce && warnings.some(w => w.fix)) {
        fixedOnce = true;
        const actions = applyConstraintFixes(warnings);
        return { proceed: false, fixed: true, actions };
      }
      return { proceed: true };
    };
    const origAlert = window.alert; window.alert = (m) => modalLog.push('alert:' + String(m).slice(0, 160));
    try {
      numLineups = count;
      const el = document.getElementById('numLineupsInput'); if (el) el.value = count;
      await runLineupGeneration();
      if (fixedOnce && !(generatedLineups || []).length) {
        numLineups = count; if (el) el.value = count;
        await runLineupGeneration();
      }
    } finally {
      window.showConstraintWarningModal = orig; window.alert = origAlert;
    }
    const log = document.getElementById('generationLog');
    return { n: (generatedLineups || []).length, modal: modalLog, log: log ? log.innerText.slice(0, 600) : '' ,
      own: [minTotalOwnership, maxTotalOwnership] };
  }, count);
}
