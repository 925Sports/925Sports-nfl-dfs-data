# Builder tests (headless)

Playwright + Chromium against `index.html` served from this checkout. The builder's GitHub raw URLs
are routed to the CSVs in the repo; game logs, ESPN and Google Sheets are stubbed so runs are fast.

```bash
cd tests
npm install
npx playwright install chromium
node presets.test.mjs                      # every preset/recipe -> >= 1 lineup
STAT_API=fixture node presets.test.mjs     # same, with STAT-API ownership from the fixture
node smoke.test.mjs                        # desktop + 390px phone, DK/FD generation, screenshots
```

- **presets.test.mjs**: 28 Classic presets/recipes on the main Classic slate plus Early and Late slates,
  15 Showdown presets/recipes on one DK Showdown slate, each alone and with a QB -> pass-catcher Group.
  If `players.csv` has no Early/Late roles, they are derived from the main Sunday slate by splitting
  its games (about 60% / 40%). Results: `results/presets.json`. Env: `PRESET_FILTER`, `SLATES`, `COUNT`.
- **smoke.test.mjs**: DK Classic, DK Showdown, FD Classic and FD Single Game runs through the real buttons,
  CSV headers, the feasibility modal's one-click fix, mobile layout rules, no console errors.
  Screenshots: `results/shots/` (or `SHOTS_DIR`).
- **fixtures/stat_api_nfl.sample.json**: synthetic file in the shape `fetch_stat_api_nfl.py` writes
  (rebuild with `python3 fixtures/make_stat_api_fixture.py`). FD ids and salaries in it are made up.
- **fixtures/current_injuries.sample.csv**: snapshot of NFL-Player-Log `data/current_injuries.csv`.
- **leverage.test.mjs**: Ownership Leverage model. Checks the exact optimal-lineup solvers against brute force,
  that Optimal% sums to the roster spots (900 Classic, 100 CPT + 500 FLEX Showdown), Leverage = Optimal% − Own%,
  the GPP/Cash toggle, sorting, position/slot filters, and that the optimizer's leverage weight raises lineup leverage.
  Uses the repo's `stat_api_nfl.json` when present.
