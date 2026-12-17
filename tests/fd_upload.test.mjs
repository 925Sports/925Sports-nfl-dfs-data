// FanDuel upload-format test against Eric's downloaded FanDuel templates:
//   fixtures/fd_classic_main_template.csv  (FD Classic "Main", slate id 138000)
//   fixtures/fd_single_game_template.csv  (FD Single Game "SF @ LAC", slate id 137993)
// Generates FD lineups from the repo's stat_api_nfl.json, downloads the real export files
// (Export + Export Checked) and checks them against the template header, player list,
// roster positions, salaries and IDs.
//   cd tests && node fd_upload.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { openBuilder, runGeneration, TESTS_DIR, REPO_DIR } from './harness.mjs';

const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };

function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

function readTemplate(file) {
  const buf = fs.readFileSync(path.join(TESTS_DIR, 'fixtures', file));
  const rows = parseCsv(buf.toString('utf8').replace(/^\uFEFF/, ''));
  const hIdx = rows.findIndex(r => r.includes('Player ID + Player Name'));
  const hdr = rows[hIdx];
  const col = (n) => hdr.indexOf(n);
  const players = new Map();
  for (const r of rows.slice(hIdx + 1)) {
    const id = r[col('Id')];
    if (!id) continue;
    players.set(id, {
      id, label: r[col('Player ID + Player Name')], pos: r[col('Position')],
      salary: Number(r[col('Salary')]), mvpSalary: col('MVP 1.5x Salary') >= 0 ? Number(r[col('MVP 1.5x Salary')]) : null,
      roster: r[col('Roster Position')], team: r[col('Team')]
    });
  }
  const lineupHeader = [];
  for (const c of rows[0]) { if (c === '') break; lineupHeader.push(c); }
  return { bom: buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, rows, lineupHeader, players,
    hasEntryCols: rows[0].some(c => /entry[_ ]?id|contest/i.test(c)),
    entryRows: rows.slice(1, hIdx).filter(r => r.slice(0, lineupHeader.length).some(c => c.trim())).length };
}

async function download(page, fn) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.evaluate(fn)]);
  return { name: dl.suggestedFilename(), buf: fs.readFileSync(await dl.path()) };
}

function validate(label, dl, tpl, kind) {
  const bom = dl.buf[0] === 0xef && dl.buf[1] === 0xbb && dl.buf[2] === 0xbf;
  check(label + ': no UTF-8 BOM (template has none)', !bom && !tpl.bom);
  const text = dl.buf.toString('utf8');
  const rows = parseCsv(text).filter(r => r.some(c => c !== ''));
  check(label + ': header equals template lineup columns', JSON.stringify(rows[0]) === JSON.stringify(tpl.lineupHeader), JSON.stringify(rows[0]));
  const body = rows.slice(1);
  check(label + ': has lineup rows', body.length >= 1, 'rows=' + body.length);
  const slots = kind === 'classic' ? ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'FLEX', 'DEF'] : ['MVP', 'FLEX', 'FLEX', 'FLEX', 'FLEX', 'FLEX'];
  const problems = [];
  body.forEach((r, ri) => {
    if (r.length !== slots.length) problems.push('row ' + (ri + 1) + ' has ' + r.length + ' cells');
    const seen = new Set();
    let sal = 0;
    r.forEach((cell, i) => {
      const m = /^(\d+-\d+)(?::(.*))?$/.exec(cell);
      if (!m) { problems.push('row ' + (ri + 1) + ' cell ' + (i + 1) + ' bad format ' + cell); return; }
      const p = tpl.players.get(m[1]);
      if (!p) { problems.push('row ' + (ri + 1) + ' id not in template: ' + cell); return; }
      if (m[2] != null && p.label !== cell) problems.push('row ' + (ri + 1) + ' name differs from template: ' + cell + ' vs ' + p.label);
      if (seen.has(m[1])) problems.push('row ' + (ri + 1) + ' duplicate player ' + cell);
      seen.add(m[1]);
      const s = slots[i];
      const rp = p.roster || '';
      const okPos = s === 'FLEX' || s === 'MVP' ? /FLEX/.test(rp)
        : s === 'DEF' ? rp === 'DEF'
        : rp.split('/').includes(s);
      if (!okPos) problems.push('row ' + (ri + 1) + ' ' + s + ' slot has ' + p.label + ' (' + rp + ')');
      sal += s === 'MVP' ? p.mvpSalary : p.salary;
    });
    if (sal > 60000) problems.push('row ' + (ri + 1) + ' salary ' + sal + ' over 60000');
  });
  check(label + ': every cell is a template "slateId-playerId:Name", legal roster slot, no dupes, salary <= $60,000', problems.length === 0, problems.slice(0, 6).join(' | '));
  return body;
}

const statApi = path.join(REPO_DIR, 'stat_api_nfl.json');
const classicTpl = readTemplate('fd_classic_main_template.csv');
const sgTpl = readTemplate('fd_single_game_template.csv');

// Template shape
check('template: Classic header QB,RB,RB,WR,WR,WR,TE,FLEX,DEF', JSON.stringify(classicTpl.lineupHeader) === JSON.stringify(['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'FLEX', 'DEF']), classicTpl.lineupHeader.join(','));
check('template: Single Game header MVP - 1.5X Points + 5 AnyFLEX', JSON.stringify(sgTpl.lineupHeader) === JSON.stringify(['MVP - 1.5X Points', 'AnyFLEX', 'AnyFLEX', 'AnyFLEX', 'AnyFLEX', 'AnyFLEX']), sgTpl.lineupHeader.join(','));
check('template: blank new-entry templates (no entry/contest columns, no filled lineup rows)', !classicTpl.hasEntryCols && !sgTpl.hasEntryCols && classicTpl.entryRows === 0 && sgTpl.entryRows === 0);
const pfx = (tpl) => [...new Set([...tpl.players.keys()].map(k => k.split('-')[0]))];
check('template: player ids are slateId-playerId (138000 / 137993)', JSON.stringify(pfx(classicTpl)) === '["138000"]' && JSON.stringify(pfx(sgTpl)) === '["137993"]');

// STAT-API ids/salaries vs template
const sa = JSON.parse(fs.readFileSync(statApi, 'utf8'));
function saSlate(ext) { return Object.values(sa.slates).find(s => s.site === 'fd' && String(s.external_id) === ext); }
for (const [ext, tpl, name] of [['138000', classicTpl, 'Classic Main'], ['137993', sgTpl, 'Single Game SF @ LAC']]) {
  const s = saSlate(ext);
  if (!s) { check('STAT-API has FD slate ' + ext + ' (' + name + ')', false, 'slate not in stat_api_nfl.json (skipped)'); continue; }
  const pls = Object.values(s.players);
  const byId = new Map(pls.map(p => [String(p.export_id), p]));
  let missing = 0, salMis = 0, mvpMis = 0, cptDiff = 0;
  for (const [id, t] of tpl.players) {
    const p = byId.get(id);
    if (!p) { missing++; continue; }
    if (Number(p.salary) !== t.salary) salMis++;
    if (t.mvpSalary != null && p.cpt_salary != null && Number(p.cpt_salary) !== t.mvpSalary) mvpMis++;
    if (p.cpt_export_id != null && String(p.cpt_export_id) !== String(p.export_id)) cptDiff++;
  }
  check('STAT-API ' + name + ': all ' + tpl.players.size + ' template ids present, salaries match', missing === 0 && salMis === 0 && mvpMis === 0, 'missing=' + missing + ' salaryMismatch=' + salMis + ' mvpSalaryMismatch=' + mvpMis);
  if (ext === '137993') check('STAT-API Single Game: MVP uses the same id as FLEX (cpt_export_id == export_id)', cptDiff === 0, 'diff=' + cptDiff);
}

const b = await openBuilder({ statApi });
const { page, errors } = b;
await page.evaluate(() => setSite('fd'));
const roles = await page.evaluate(() => [...new Set(rawData.filter(r => r._fd).map(r => r.Role))]);
const mainRole = roles.find(r => /Classic/.test(r) && /· Main$/.test(r));
const sgRole = roles.find(r => /Showdown/.test(r) && /SF @ LAC/.test(r));
check('builder: FD Classic Main and FD SF @ LAC slates available', !!mainRole && !!sgRole, roles.join(' | '));

if (mainRole) {
  await page.evaluate((r) => updateSlate(r), mainRole);
  const run = await runGeneration(page, 20);
  check('FD Classic: generated lineups', run.n >= 1, mainRole + ' n=' + run.n);
  validate('FD Classic export', await download(page, () => downloadLineups()), classicTpl, 'classic');
  await page.evaluate(() => { [...document.querySelectorAll('.lineup-check')].slice(0, 2).forEach(el => { el.checked = true; }); });
  const ck = await download(page, () => exportCheckedLineups());
  check('FD Classic Export Checked: FD filename', /^FD_/.test(ck.name), ck.name);
  validate('FD Classic Export Checked', ck, classicTpl, 'classic');

  // Repair path: force illegal stored slots (TE in RB1, WR in RB2) and a fallback-style entry without Position.
  const repair = await page.evaluate(() => {
    const src = generatedLineups[0].lineup;
    const all = ['QB', 'RB1', 'RB2', 'WR1', 'WR2', 'WR3', 'TE', 'FLEX'].map(k => src[k]);
    const te = all.find(p => classicEntryPos(p) === 'TE');
    const wr = all.find(p => classicEntryPos(p) === 'WR');
    const lu = { ...src };
    const rbInTe = lu.RB1;
    // put TE into RB1 and the RB into TE (illegal), and strip Position like cloneLuPlayer does
    const strip = (p) => ({ name: p.name, id: p.id, baseName: p.baseName, salary: p.salary });
    lu.RB1 = strip(te); lu.TE = rbInTe;
    const out = classicPlayersFromLineup({ lineup: lu });
    const ids = (arr) => arr.map(p => p && p.id).sort().join(',');
    return { csv: out.map(fdCell), pos: out.map(classicEntryPos), samePlayers: ids(out) === ids(Object.values(src).flat()), wr: wr && wr.name };
  });
  const slots = ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'FLEX', 'DST'];
  const legal = repair.pos.every((p, i) => slots[i] === 'FLEX' ? ['RB', 'WR', 'TE'].includes(p) : p === slots[i]);
  check('FD Classic: illegal stored slots are re-slotted legally on export, same players kept', legal && repair.samePlayers, repair.pos.join(',') + ' ' + repair.csv.join(' | '));
}

if (sgRole) {
  await page.evaluate((r) => updateSlate(r), sgRole);
  const run = await runGeneration(page, 10);
  check('FD Single Game: generated lineups', run.n >= 1, sgRole + ' n=' + run.n);
  validate('FD Single Game export', await download(page, () => downloadLineups()), sgTpl, 'sg');
}

// DK download keeps its BOM
await page.evaluate(() => setSite('dk'));
const dkRole = await page.evaluate(() => [...new Set(rawData.map(r => r.Role))].find(r => /^Classic/.test(r) && !/Showdown/i.test(r)));
await page.evaluate((r) => updateSlate(r), dkRole);
await runGeneration(page, 3);
const dk = await download(page, () => downloadLineups());
check('DK Classic export still starts with UTF-8 BOM', dk.buf[0] === 0xef && dk.buf[1] === 0xbb && dk.buf[2] === 0xbf, dk.name);

const errs = [...new Set(errors.filter(e => !e.startsWith('dialog:')))];
check('no console/page errors', errs.length === 0, errs.slice(0, 5).join(' | '));
await b.close();
const failed = checks.filter(c => !c.ok);
console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' passed');
process.exit(failed.length ? 1 : 0);
