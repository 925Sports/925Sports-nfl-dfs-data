#!/usr/bin/env python3
"""Pull NFL DFS slates (DraftKings + FanDuel) into projections_feed.json.

Also writes stat_api_nfl.json (same content) for one transition period.

Keyed by slate so DK/FD and Classic/Showdown never overwrite each other:

{
  "updated": ISO,
  "slates": {
    "<slate_id>": {
      "site": "dk" | "fd", "type": "classic" | "showdown",
      "name", "external_id", "start_time", "game_count", "teams": [...],
      "source_updated_at",
      "players": {
        "<normName>|<TEAM>": {
          name, team, opp, pos, salary, export_id, operator_player_id,
          proj, floor, ceiling, dnp_risk_pct, archetype,
          projected_snaps, snap_pct, projected_team_snaps,
          own_gpp, own_cash,                      # percent (0-100)
          # showdown / single-game only:
          cpt_salary, cpt_export_id, cpt_proj,
          cpt_own_gpp, flex_own_gpp, cpt_own_cash, flex_own_cash
        }
      }
    }
  }
}

Ownership is always written as percent. The source feed mixes units: the per-player
"projected_ownership" / "cash_projected_ownership" fields are fractions (0.137)
while "ownership_matrix" values are already percent (13.7). Each field is
converted with its known unit, with a sanity check.

Exits non-zero WITHOUT touching the output files when the key is missing,
a response is a preview (trial/required_tier metadata, or only 5 rows), or
nothing usable came back.

Env:
  STAT_API_KEY            required (Bearer)
  STAT_API_DAYS           days ahead to scan (default 7)
  STAT_API_OUT            output path (default projections_feed.json)
  STAT_API_ALLOW_PREVIEW  "1" = no key needed, keep preview rows (local testing only)
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

BASE = "https://api.stat-api.com/api/v1"
OUT = os.environ.get("STAT_API_OUT", "projections_feed.json")
# Transition copy kept so older builder versions keep working; drop later.
LEGACY_OUT = os.environ.get("STAT_API_LEGACY_OUT", "stat_api_nfl.json")
DAYS = int(os.environ.get("STAT_API_DAYS", "7"))
ALLOW_PREVIEW = os.environ.get("STAT_API_ALLOW_PREVIEW") == "1"
KEY = (os.environ.get("STAT_API_KEY") or "").strip()

OPERATORS = {1: "dk", 2: "fd"}
SKIP_PARTS = {"second_half", "fourth_quarter", "first_half", "first_quarter", "quarter", "half"}
SKIP_NAME = re.compile(r"2ND HALF|4TH Q|1ST HALF|IN-GAME|\(H2\)|QTR ONLY|HALF ONLY|SUPERFLEX|SUPER FLEX|TIERS|SNAKE", re.I)
TEAM_FIX = {"JAC": "JAX", "WSH": "WAS", "LA": "LAR", "OAK": "LV", "SD": "LAC", "STL": "LAR"}


class PreviewError(RuntimeError):
    pass


def get(path: str, params: dict | None = None, retries: int = 3):
    url = f"{BASE}{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    headers = {"Accept": "application/json", "User-Agent": "925Sports-nfl-dfs-data/1.0"}
    if KEY:
        headers["Authorization"] = f"Bearer {KEY}"
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
            if e.code in (401, 403):
                raise RuntimeError(f"{path}: {last} (check STAT_API_KEY)")
            if e.code == 400:
                raise RuntimeError(f"{path}: {last} {e.read()[:300]!r}")
        except Exception as e:  # noqa: BLE001
            last = str(e)
        time.sleep(2 * (i + 1))
    raise RuntimeError(f"{path}: {last}")


def check_preview(resp: dict, where: str, n_rows: int | None = None, expected: int | None = None):
    meta = resp.get("_metadata") or {}
    flags = [k for k in ("is_preview", "preview_limit", "required_tier", "required_plan") if meta.get(k)]
    msg = str(meta.get("message") or "")
    if flags or "preview" in msg.lower():
        raise PreviewError(f"{where}: preview response ({', '.join(flags) or msg[:120]})")
    if n_rows is not None and expected and expected > 5 and n_rows <= 5:
        raise PreviewError(f"{where}: only {n_rows} of {expected} rows returned (trial/preview key?)")


def num(v, default=0.0):
    try:
        if v is None or v == "":
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def frac_to_pct(v):
    """Field documented as a fraction (0.137). Guard against an already-percent value."""
    x = num(v, None)
    if x is None:
        return None
    return round(x * 100.0 if x <= 1.0 else x, 2)


def pct(v):
    """Field documented as percent (13.7)."""
    x = num(v, None)
    return None if x is None else round(x, 2)


def norm_name(name: str) -> str:
    n = re.sub(r"\s+(jr\.?|sr\.?|ii|iii|iv|v)\s*$", "", (name or "").strip(), flags=re.I)
    n = re.sub(r"[.'\u2019]", "", n).replace("-", " ")
    return re.sub(r"\s+", " ", n).strip().lower()


def team_code(t: str) -> str:
    t = (t or "").upper().strip()
    return TEAM_FIX.get(t, t)


def slate_kind(s: dict):
    site = OPERATORS.get(s.get("operator_id"))
    gt = (s.get("game_type") or "").lower()
    part = (s.get("part_of_game") or "").lower()
    name = s.get("name") or ""
    if not site:
        return None
    if part and part not in ("full", "full_game", "game", "none"):
        return None
    if any(p in part for p in SKIP_PARTS) or SKIP_NAME.search(name):
        return None
    if site == "dk" and gt == "classic":
        return site, "classic"
    if site == "dk" and gt == "showdown":
        return site, "showdown"
    if site == "fd" and gt == "classic":
        return site, "classic"
    if site == "fd" and gt == "single_game":
        return site, "showdown"
    return None


def list_slates():
    now = datetime.now(timezone.utc)
    seen, out = set(), []
    for d in range(-1, DAYS + 1):
        day = (now + timedelta(days=d)).strftime("%Y-%m-%d")
        from_id = None
        for _ in range(10):
            params = {"league": "NFL", "date": day, "limit": 200}
            if from_id:
                params["from_id"] = from_id
            resp = get("/dfs/slates", params)
            for s in resp.get("slates") or []:
                if s.get("id") in seen:
                    continue
                seen.add(s.get("id"))
                kind = slate_kind(s)
                if not kind:
                    continue
                try:
                    start = datetime.fromisoformat(str(s.get("start_time")).replace("Z", "+00:00"))
                except ValueError:
                    start = None
                # keep slates that start in the future or started < 14h ago (late swap)
                if start and start < now - timedelta(hours=14):
                    continue
                out.append((s, kind))
            from_id = resp.get("next_from_id")
            if not resp.get("has_more") or not from_id:
                break
    return out


def pick_gpp_profile(own_list):
    """Largest-field, mass-multi-entry GPP profile from the slate ownership list."""
    if not isinstance(own_list, list) or not own_list:
        return {}
    size_rank = {"100k+": 5, "10k-100k": 4, "1k-10k": 3, "101-1k": 2, "3-100": 1}
    me_rank = {"20+": 3, "2-19": 2, "1": 1}
    gpp = [o for o in own_list if isinstance(o, dict) and (o.get("contest_kind") or "gpp") == "gpp"]
    if not gpp:
        return {}
    return max(gpp, key=lambda o: (size_rank.get(o.get("size_tier"), 0), me_rank.get(o.get("multi_entry_per_user_band"), 0)))


def build_slate(s: dict, site: str, typ: str):
    sid = s["id"]
    resp = get(f"/dfs/slates/{sid}/projections", {"limit": 5000})
    projs = resp.get("projections") or []
    expected = int(num((resp.get("computed") or {}).get("eligible_players") or s.get("player_count"), 0))
    if not ALLOW_PREVIEW:
        check_preview(resp, f"slate {sid}", len(projs), expected)
    if resp.get("projection_status") not in (None, "available"):
        print(f"  slate {sid}: projection_status={resp.get('projection_status')}, skipped")
        return None

    # teams[].players[] carries cash/gpp ownership matrix keyed by slate player id
    extra = {}
    for t in resp.get("teams") or []:
        for p in t.get("players") or []:
            pid = p.get("slate_player_id") or p.get("id")
            if pid is not None:
                extra[pid] = p

    is_sd = typ == "showdown"
    players = {}
    teams = set()
    for pr in projs:
        pl = pr.get("player") or {}
        name = (pl.get("name") or "").strip()
        if not name:
            continue
        team = team_code(pl.get("team"))
        teams.add(team)
        pos_raw = (pl.get("position") or "").upper()
        is_cpt = is_sd and pos_raw in ("CPT", "MVP", "CAPTAIN")
        x = extra.get(pl.get("slate_player_id") or pl.get("id")) or {}
        stats = x.get("stats") or {}
        matrix = stats.get("ownership_matrix") or {}
        proj = pr.get("projection") or {}
        opp = pr.get("opportunity") or {}
        cash = pr.get("cash") or {}
        prof = pick_gpp_profile(pr.get("ownership"))

        own_gpp = pct(matrix.get("gpp_mme"))
        if own_gpp is None:
            own_gpp = frac_to_pct(prof.get("projected_ownership") if prof else x.get("projected_ownership"))
        own_cash = pct(matrix.get("cash"))
        if own_cash is None:
            own_cash = frac_to_pct(stats.get("cash_projected_ownership"))

        key = f"{norm_name(name)}|{team}"
        e = players.setdefault(key, {"name": name, "team": team})
        e["opp"] = team_code(pl.get("opponent")) or e.get("opp", "")
        if is_cpt:
            e["cpt_salary"] = int(num(pl.get("salary")))
            e["cpt_export_id"] = str(pl.get("operator_player_export_id") or "")
            e["cpt_operator_player_id"] = str(pl.get("operator_player_id") or "")
            e["cpt_proj"] = round(num(proj.get("fantasy_pts")), 2)
            e["cpt_own_gpp"] = frac_to_pct(prof.get("captain_ownership")) if prof.get("captain_ownership") is not None else own_gpp
            e["cpt_own_cash"] = own_cash
            if prof.get("flex_ownership") is not None:
                e.setdefault("flex_own_gpp", frac_to_pct(prof.get("flex_ownership")))
            continue
        pos = pos_raw
        if pos in ("D", "DEF", "D/ST", "DST"):
            pos = "DST" if site == "dk" else "DEF"
        e.update({
            "pos": pos,
            "salary": int(num(pl.get("salary"))),
            "export_id": str(pl.get("operator_player_export_id") or ""),
            "operator_player_id": str(pl.get("operator_player_id") or ""),
            "proj": round(num(proj.get("fantasy_pts")), 2),
            "floor": round(num(proj.get("floor")), 2),
            "ceiling": round(num(proj.get("ceiling")), 2),
            "dnp_risk_pct": round(num(cash.get("dnp_risk_pct")), 2) if cash else None,
            "archetype": pr.get("play_archetype") or "",
            "projected_snaps": round(num(opp.get("projected_snaps")), 2),
            "snap_pct": round(num(opp.get("snap_pct")), 2),
            "projected_team_snaps": round(num(opp.get("projected_team_snaps")), 2),
            "own_gpp": own_gpp,
            "own_cash": own_cash,
        })
        if is_sd:
            e["flex_own_gpp"] = own_gpp
            e["flex_own_cash"] = own_cash
    # Drop CPT-only rows (no FLEX row came back)
    players = {k: v for k, v in players.items() if "salary" in v}
    if not players:
        return None
    return {
        "site": site,
        "type": typ,
        "name": s.get("name") or "",
        "external_id": str(s.get("external_id") or (resp.get("slate") or {}).get("external_id") or ""),
        "start_time": s.get("start_time") or "",
        "date": s.get("date") or "",
        "game_count": s.get("game_count") or 0,
        "main": bool(s.get("main")),
        "teams": sorted(teams),
        "source_updated_at": (resp.get("source") or {}).get("updated_at") or "",
        "player_count": len(players),
        "players": players,
    }


def main() -> int:
    if not KEY and not ALLOW_PREVIEW:
        print("STAT_API_KEY is not set; output files left unchanged.")
        return 1
    try:
        slates = list_slates()
    except Exception as e:  # noqa: BLE001
        print("Slate list failed:", e)
        return 1
    print(f"{len(slates)} DK/FD Classic/Showdown slates to pull")
    out = {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "slates": {}}
    errors = 0
    for s, (site, typ) in slates:
        try:
            built = build_slate(s, site, typ)
        except PreviewError as e:
            print("ERROR:", e)
            print("Preview/trial data detected; output files left unchanged.")
            return 1
        except Exception as e:  # noqa: BLE001
            errors += 1
            print(f"  slate {s.get('id')} failed: {e}")
            continue
        if built:
            out["slates"][str(s["id"])] = built
            print(f"  {site} {typ:8} {s['id']} {built['name'][:40]:40} players={built['player_count']}")
    if not out["slates"]:
        print("No slates written; output files left unchanged.")
        return 1
    if errors and errors >= len(slates) / 2:
        print(f"{errors} of {len(slates)} slates failed; output files left unchanged.")
        return 1
    for dest in [OUT] + ([LEGACY_OUT] if LEGACY_OUT and LEGACY_OUT != OUT else []):
        tmp = dest + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(out, f, separators=(",", ":"), sort_keys=True)
        os.replace(tmp, dest)
        print(f"Wrote {len(out['slates'])} slates to {dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
