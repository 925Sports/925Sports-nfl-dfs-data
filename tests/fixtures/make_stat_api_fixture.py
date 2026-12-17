#!/usr/bin/env python3
"""Build tests/fixtures/stat_api_nfl.sample.json from this repo's players.csv.

The real stat_api_nfl.json needs STAT_API_KEY, so the headless tests use a
synthetic file in the same shape fetch_stat_api_nfl.py writes:
  * DK Classic matching the main Sunday Classic role (real DK ids/salaries)
  * DK Showdown matching one Showdown role (CPT rows -> cpt_* fields)
  * FD Classic "Main" and FD single-game for the same teams (made-up FD ids/salaries)
Ownership/snaps are deterministic fakes; one player is flagged OUT_INACTIVE.
"""
import json, re, sys
from pathlib import Path
import csv

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(__file__).resolve().parent / "stat_api_nfl.sample.json"

def norm_name(name):
    n = re.sub(r"\s+(jr\.?|sr\.?|ii|iii|iv|v)\s*$", "", (name or "").strip(), flags=re.I)
    n = re.sub(r"[.'\u2019]", "", n).replace("-", " ")
    return re.sub(r"\s+", " ", n).strip().lower()

rows = list(csv.DictReader(open(ROOT / "players.csv", newline="", encoding="utf-8")))
roles = {}
for r in rows:
    roles.setdefault(r["Role"], []).append(r)
main = max((k for k in roles if k.startswith("Classic ") and "1:00PM" in k), key=lambda k: len(roles[k]), default=None) \
    or max((k for k in roles if k.startswith("Classic ")), key=lambda k: len(roles[k]))
sd = sorted(k for k in roles if k.startswith("Showdown"))[0]

def num(v, d=0.0):
    try: return float(v)
    except Exception: return d

def fake_own(salary, proj, scale=1.0):
    if proj <= 0 or salary <= 0: return 0.2
    val = proj / salary * 1000
    return round(max(0.3, min(48.0, (val - 1.6) * 9 * scale + salary / 1500)), 2)

def role_md_time(role):
    m = re.search(r"(\d{1,2})/(\d{1,2})\s+(\d{1,2}):(\d{2})([AP])M", role)
    mo, d, h, mi, ap = int(m[1]), int(m[2]), int(m[3]) % 12, int(m[4]), m[5]
    if ap == "P": h += 12
    # ET (UTC-5 in December) -> UTC
    h += 5
    day = d + (1 if h >= 24 else 0)
    return f"2026-{mo:02d}-{day:02d}T{h % 24:02d}:{mi:02d}:00+00:00", f"2026-{mo:02d}-{d:02d}"

def team_of(r):
    return r["Team"].strip()

def classic_players(role_rows, site, salary_fn, id_fn):
    out = {}
    for i, r in enumerate(role_rows):
        if r["Position"] == "CPT": continue
        sal = int(num(r["Salary"]))
        proj = num(r["Projected FP"])
        if sal <= 0: continue
        pos = r["Position"].split("/")[0]
        if pos == "DST" and site == "fd": pos = "DEF"
        team = team_of(r)
        name = r["Player Name"]
        if pos in ("DST", "DEF"):
            name = name  # DK names DSTs by nickname; keep as-is
        fsal = salary_fn(sal, pos)
        own = fake_own(sal, proj)
        rec = {
            "name": name, "team": team, "opp": "", "pos": pos, "salary": fsal,
            "export_id": id_fn(r, i), "operator_player_id": str(100000 + i),
            "proj": round(proj * (1.0 if site == "dk" else 0.86), 2),
            "floor": round(proj * 0.55, 2), "ceiling": round(proj * 1.9, 2),
            "dnp_risk_pct": 2.5, "archetype": "GOOD_CHALK" if own > 15 else "NEUTRAL",
            "projected_snaps": round(10 + (proj * 2.1 if pos not in ("DST", "DEF", "K") else 0), 2) if pos not in ("DST", "DEF", "K") else None,
            "snap_pct": round(min(99.0, 20 + proj * 3.4), 2) if pos not in ("DST", "DEF", "K") else None,
            "projected_team_snaps": 63.5,
            "own_gpp": own, "own_cash": round(min(80.0, own * 1.6), 2),
        }
        out[f"{norm_name(name)}|{team}"] = rec
    return out

dk_main = classic_players(roles[main], "dk", lambda s, p: s, lambda r, i: str(r["Draftable ID"]))
# flag the top-projected RB as inactive so the exclusion path is exercised
top_rb = max((v for v in dk_main.values() if v["pos"] == "RB"), key=lambda v: v["proj"])
top_rb["archetype"] = "OUT_INACTIVE"; top_rb["dnp_risk_pct"] = 100.0
inactive_name = top_rb["name"]

def fd_salary(s, pos):
    if pos == "DEF": return int(min(5500, max(3000, round(s * 1.25 / 100) * 100)))
    return int(min(10500, max(4500, round(s * 1.2 / 100) * 100)))

fd_main = classic_players(roles[main], "fd", fd_salary, lambda r, i: f"128001-{70000 + i}")
for v in fd_main.values():
    if v["name"] == inactive_name: v["archetype"] = "OUT_INACTIVE"; v["dnp_risk_pct"] = 100.0

# DK showdown: FLEX rows + CPT rows
sd_rows = roles[sd]
sd_players = {}
flex_rows = [r for r in sd_rows if r["Position"] != "CPT"]
cpt_rows = {(r["Player Name"], team_of(r)): r for r in sd_rows if r["Position"] == "CPT"}
for i, r in enumerate(flex_rows):
    sal = int(num(r["Salary"])); proj = num(r["Projected FP"])
    if sal <= 0: continue
    own = fake_own(sal, proj, 2.2)
    rec = {"name": r["Player Name"], "team": team_of(r), "opp": "", "pos": r["Position"], "salary": sal,
           "export_id": str(r["Draftable ID"]), "operator_player_id": str(200000 + i), "proj": round(proj, 2),
           "floor": round(proj * .5, 2), "ceiling": round(proj * 2, 2), "dnp_risk_pct": 2.5, "archetype": "NEUTRAL",
           "projected_snaps": round(10 + proj * 2, 2), "snap_pct": round(min(99.0, 20 + proj * 3.4), 2), "projected_team_snaps": 63.5,
           "own_gpp": own, "own_cash": round(min(90.0, own * 1.4), 2), "flex_own_gpp": own, "flex_own_cash": round(min(90.0, own * 1.4), 2)}
    c = cpt_rows.get((r["Player Name"], team_of(r)))
    if c:
        rec.update({"cpt_salary": int(num(c["Salary"])), "cpt_export_id": str(c["Draftable ID"]),
                    "cpt_operator_player_id": str(300000 + i), "cpt_proj": round(num(c["Projected FP"]) * 1.5, 2),
                    "cpt_own_gpp": round(own * 0.35, 2), "cpt_own_cash": round(own * 0.5, 2)})
    sd_players[f"{norm_name(rec['name'])}|{rec['team']}"] = rec

sd_teams = sorted({v["team"] for v in sd_players.values()})
fd_sd = {}
for k, v in sd_players.items():
    pos = "DEF" if v["pos"] == "DST" else v["pos"]
    sal = fd_salary(v["salary"], pos) if pos != "K" else 9000
    fd_sd[k] = {**{kk: vv for kk, vv in v.items() if not kk.startswith("cpt_")}, "pos": pos,
                "salary": int(min(17000, max(5000, round(v["salary"] * 1.25 / 500) * 500))),
                "export_id": f"128050-{80000 + len(fd_sd)}"}

main_start, main_date = role_md_time(main)
sd_start, sd_date = role_md_time(sd)
main_teams = sorted({v["team"] for v in dk_main.values()})
now = "2026-12-16T21:00:00Z"
slates = {
  "900001": {"site": "dk", "type": "classic", "name": "Sun 1:00PM Classic", "external_id": "157983", "start_time": main_start, "date": main_date,
             "game_count": len(main_teams) // 2, "main": True, "teams": main_teams, "source_updated_at": now, "player_count": len(dk_main), "players": dk_main},
  "900002": {"site": "dk", "type": "showdown", "name": "Showdown " + " @ ".join(sd_teams), "external_id": "160001", "start_time": sd_start, "date": sd_date,
             "game_count": 1, "main": False, "teams": sd_teams, "source_updated_at": now, "player_count": len(sd_players), "players": sd_players},
  "900003": {"site": "fd", "type": "classic", "name": "Main", "external_id": "128001", "start_time": main_start, "date": main_date,
             "game_count": len(main_teams) // 2, "main": True, "teams": main_teams, "source_updated_at": now, "player_count": len(fd_main), "players": fd_main},
  "900004": {"site": "fd", "type": "showdown", "name": " @ ".join(sd_teams), "external_id": "128050", "start_time": sd_start, "date": sd_date,
             "game_count": 1, "main": False, "teams": sd_teams, "source_updated_at": now, "player_count": len(fd_sd), "players": fd_sd},
}
# keep the fixture small: drop zero-projection rows
for sl in slates.values():
    sl["players"] = {k: v for k, v in sl["players"].items() if (v.get("proj") or 0) > 0.5}
    sl["player_count"] = len(sl["players"])
OUT.write_text(json.dumps({"updated": now, "synthetic": True, "inactive_test_player": inactive_name, "slates": slates}, separators=(",", ":")))
print(OUT, OUT.stat().st_size, "bytes", main, "|", sd, "| inactive:", inactive_name)
