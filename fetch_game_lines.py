#!/usr/bin/env python3
"""Build game_lines.json and headshots.json for the 925 Sports NFL builder.

The builder used to call the odds sheet, the public NFL scoreboard and the
headshot list straight from the customer's browser. Those calls now happen
here, on a schedule, and the builder reads the two repo files instead.

game_lines.json
  {
    "updated": ISO,
    "odds_rows":   [ {"Team", "Opponent", "Commence Time",
                      "Average Total Line", "Average Team Spread"}, ... ],
    "scoreboard":  {"week": {"number": n}, "season": {"year": y}, "events": [...]},
    "scoreboards": {"<year>-<week>": {"events": [...]}, ...}
  }
  Events keep only what the builder reads: date, week, kickoff status,
  competitors (home/away, team abbreviation, score, winner) and the
  spread / total / details line. Provider names and logos are dropped.

headshots.json
  { "updated": ISO, "players": { "<normalized name>": "<image url>", ... } }

A failed download keeps the previous file. Exit code is non-zero only when
nothing could be written and no previous file exists.
"""
from __future__ import annotations

import csv
import io
import json
import os
import sys
import urllib.request
from datetime import datetime, timezone

ODDS_SHEET = ("https://docs.google.com/spreadsheets/d/e/2PACX-1vR5CGYxMTghCulNtsHaMDKjkkbbYKaEWt0tJ2ie7iu-"
              "Mx2YpBClXzIZaZeYRdkg7LJlt8r_6nrxdqYa/pub?gid=485904050&single=true&output=csv")
SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard"
HEADSHOTS = "https://github.com/nflverse/nflverse-data/releases/download/players/players.csv"
LINES_OUT = os.environ.get("GAME_LINES_OUT", "game_lines.json")
SHOTS_OUT = os.environ.get("HEADSHOTS_OUT", "headshots.json")
KEEP_ODDS = ("Team", "Opponent", "Commence Time", "Average Total Line", "Average Team Spread")


def get(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "925Sports-builder/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def load_prev(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def write_json(path: str, data: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"), sort_keys=True)
    os.replace(tmp, path)


def slim_event(ev: dict) -> dict:
    comp = (ev.get("competitions") or [{}])[0] or {}
    st = ((comp.get("status") or {}).get("type") or {})
    competitors = []
    for c in comp.get("competitors") or []:
        t = c.get("team") or {}
        competitors.append({
            "homeAway": c.get("homeAway"),
            "score": c.get("score"),
            "winner": bool(c.get("winner")),
            "team": {"abbreviation": t.get("abbreviation"), "name": t.get("name"),
                     "displayName": t.get("displayName")},
        })
    odds = []
    for o in (comp.get("odds") or [])[:1]:
        odds.append({"overUnder": o.get("overUnder"), "spread": o.get("spread"), "details": o.get("details")})
    out = {
        "date": ev.get("date"),
        "competitions": [{
            "date": comp.get("date"),
            "status": {"type": {"completed": bool(st.get("completed")), "state": st.get("state")}},
            "competitors": competitors,
            "odds": odds,
        }],
    }
    if ev.get("week"):
        out["week"] = {"number": (ev.get("week") or {}).get("number")}
    return out


def slim_board(j: dict) -> dict:
    return {
        "week": {"number": (j.get("week") or {}).get("number")},
        "season": {"year": (j.get("season") or {}).get("year"), "type": (j.get("season") or {}).get("type")},
        "events": [slim_event(e) for e in (j.get("events") or [])],
    }


def reg_week_now(year: int) -> int:
    openers = {2025: datetime(2025, 9, 4, tzinfo=timezone.utc), 2026: datetime(2026, 9, 10, tzinfo=timezone.utc),
               2027: datetime(2027, 9, 9, tzinfo=timezone.utc)}
    start = openers.get(year)
    if not start:
        return 18
    days = (datetime.now(timezone.utc) - start).total_seconds() / 86400
    if days < 0:
        return 0
    return max(1, min(18, int(days // 7) + 1))


def build_lines() -> bool:
    prev = load_prev(LINES_OUT)
    out = {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "odds_rows": prev.get("odds_rows") or [],
           "scoreboard": prev.get("scoreboard") or {},
           "scoreboards": dict(prev.get("scoreboards") or {})}
    ok_any = False

    try:
        text = get(ODDS_SHEET).decode("utf-8-sig")
        rows = []
        for row in csv.DictReader(io.StringIO(text)):
            team = (row.get("Team") or row.get("team") or "").strip()
            if not team:
                continue
            rows.append({k: (row.get(k) or "").strip() for k in KEEP_ODDS})
        out["odds_rows"] = rows
        ok_any = True
        print(f"odds rows: {len(rows)}")
    except Exception as e:  # keep previous
        print(f"odds sheet download failed, keeping previous rows: {e}")

    base = None
    try:
        base = slim_board(json.loads(get(SCOREBOARD)))
        out["scoreboard"] = base
        ok_any = True
    except Exception as e:
        print(f"scoreboard download failed, keeping previous: {e}")

    week = int(((base or {}).get("week") or {}).get("number") or 0)
    year = int(((base or {}).get("season") or {}).get("year") or datetime.now(timezone.utc).year)
    # Weeks the builder asks for: upcoming-odds lookups, then results for
    # every played week this season and all of last season.
    wanted = []
    if week:
        wanted += [(year, week), (year, week + 1)]
    wanted += [(year, 3), (year, 4)]
    this_year = reg_week_now(2026)
    wanted += [(2026, w) for w in range(1, this_year + 1)]
    wanted += [(2025, w) for w in range(1, 19)]
    seen = set()
    for y, w in wanted:
        if not w or w > 18 or (y, w) in seen:
            continue
        seen.add((y, w))
        try:
            j = json.loads(get(f"{SCOREBOARD}?seasontype=2&week={w}&dates={y}"))
            out["scoreboards"][f"{y}-{w}"] = {"events": [slim_event(e) for e in (j.get("events") or [])]}
            ok_any = True
        except Exception as e:
            print(f"scoreboard {y} week {w} failed, keeping previous: {e}")

    if not ok_any and not prev:
        print("Nothing downloaded and no previous game_lines.json; not writing.")
        return False
    write_json(LINES_OUT, out)
    print(f"Wrote {LINES_OUT}: {len(out['odds_rows'])} odds rows, {len(out['scoreboards'])} weekly scoreboards")
    return True


def norm_name(name: str) -> str:
    # Same rules as normalizeName() in index.html.
    import re
    s = str(name or "")
    if not s:
        return ""
    s = re.sub(r"\s*\((CPT|FLEX)\)\s*$", "", s, flags=re.I)
    s = re.sub(r"\s+(Jr\.?|Sr\.?|II|III|IV)\s*$", "", s, flags=re.I)
    s = s.replace(".", "")
    return re.sub(r"\s+", " ", s).strip().lower()


def build_headshots() -> bool:
    try:
        text = get(HEADSHOTS, timeout=120).decode("utf-8-sig")
    except Exception as e:
        print(f"headshot list download failed: {e}")
        return os.path.exists(SHOTS_OUT)
    players = {}
    for r in csv.DictReader(io.StringIO(text)):
        url = (r.get("headshot") or "").strip()
        if not url.startswith("http"):
            continue
        for col in ("display_name", "football_name"):
            key = norm_name(r.get(col) or "")
            if key and key not in players:
                players[key] = url
    if not players:
        print("headshot list had no rows; keeping previous file")
        return os.path.exists(SHOTS_OUT)
    write_json(SHOTS_OUT, {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "players": players})
    print(f"Wrote {SHOTS_OUT}: {len(players)} players")
    return True


if __name__ == "__main__":
    a = build_lines()
    b = build_headshots()
    sys.exit(0 if (a and b) else 1)
