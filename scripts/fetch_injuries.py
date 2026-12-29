#!/usr/bin/env python3
"""Write data/current_injuries.csv for the 925 Sports NFL DFS builder.

Primary source: league-wide public NFL injury status JSON (browser UA + retries).
Backup source: public weekly injury report CSV (latest week with game
designations), used only when the primary feed fails or returns fewer than
MIN_ROWS rows.

Rules:
- Active / Probable are dropped so the builder only sees real designations.
- Statuses are normalized (Out, Doubtful, Questionable, Injured Reserve, PUP,
  Suspended, NFI).
- The file is only rewritten when the new pull is good. If both sources fail,
  or fewer than MIN_ROWS rows survive, the old file is kept and the script
  exits non-zero.
- When content is unchanged, the file is still touched with a fresh updated_at
  if the existing file is older than INJURY_HEARTBEAT_MINUTES (default 20), so
  the builder's staleness check knows the feed was freshly verified.
"""
from __future__ import annotations

import csv
import io
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "current_injuries.csv"
PRIMARY_URL = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/injuries"
BACKUP_URL = "https://github.com/nflverse/nflverse-data/releases/download/injuries/injuries_{year}.csv"
MIN_ROWS = int(os.environ.get("INJURY_MIN_ROWS", "50"))
HEARTBEAT_MINUTES = int(os.environ.get("INJURY_HEARTBEAT_MINUTES", "20"))
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)
FIELDS = [
    "player", "team", "team_abbr", "position", "status", "comment", "date",
    "gsis_id", "player_id", "source", "updated_at",
]

TEAM_ABBR = {
    "Arizona Cardinals": "ARI", "Atlanta Falcons": "ATL", "Baltimore Ravens": "BAL",
    "Buffalo Bills": "BUF", "Carolina Panthers": "CAR", "Chicago Bears": "CHI",
    "Cincinnati Bengals": "CIN", "Cleveland Browns": "CLE", "Dallas Cowboys": "DAL",
    "Denver Broncos": "DEN", "Detroit Lions": "DET", "Green Bay Packers": "GB",
    "Houston Texans": "HOU", "Indianapolis Colts": "IND", "Jacksonville Jaguars": "JAX",
    "Kansas City Chiefs": "KC", "Las Vegas Raiders": "LV", "Los Angeles Chargers": "LAC",
    "Los Angeles Rams": "LAR", "Miami Dolphins": "MIA", "Minnesota Vikings": "MIN",
    "New England Patriots": "NE", "New Orleans Saints": "NO", "New York Giants": "NYG",
    "New York Jets": "NYJ", "Philadelphia Eagles": "PHI", "Pittsburgh Steelers": "PIT",
    "San Francisco 49ers": "SF", "Seattle Seahawks": "SEA", "Tampa Bay Buccaneers": "TB",
    "Tennessee Titans": "TEN", "Washington Commanders": "WAS",
}
ABBR_TEAM = {v: k for k, v in TEAM_ABBR.items()}
ABBR_FIX = {"LA": "LAR", "JAC": "JAX", "WSH": "WAS", "OAK": "LV", "SD": "LAC", "STL": "LAR"}

OUTLET_RE = re.compile(
    r"\b(?:espn|rotowire|nflverse|nflfast|pro[ _-]?football[ _-]?reference|numberfire|"
    r"fantasypros|fantasy[ _-]?labs|sabersim|stokastic|linestar|pinnacle|sportsdata)\b",
    re.I,
)


def norm_name(name: str) -> str:
    n = re.sub(r"\s+(jr\.?|sr\.?|ii|iii|iv|v)\s*$", "", (name or "").strip(), flags=re.I)
    n = re.sub(r"[.'\u2019]", "", n)
    return re.sub(r"\s+", " ", n).strip().lower()


def clean_comment(text: str) -> str:
    s = (text or "").replace("\n", " ").replace("\r", " ")
    s = OUTLET_RE.sub("reports", s)
    return re.sub(r"\s+", " ", s).strip()


def norm_status(raw: str) -> str:
    s = (raw or "").strip().lower()
    if not s:
        return ""
    if s in {"active", "probable", "full", "healthy"}:
        return ""
    if "injured reserve" in s or s in {"ir", "ir-r", "ir-dfr"} or s.startswith("ir "):
        return "Injured Reserve"
    if "physically unable" in s or "pup" in s:
        return "PUP"
    if "non-football" in s or "nfi" in s:
        return "NFI"
    if "suspen" in s:
        return "Suspended"
    if s.startswith("out") or s == "inactive":
        return "Out"
    if s.startswith("doubt"):
        return "Doubtful"
    if s.startswith("quest") or "day-to-day" in s or s == "gtd":
        return "Questionable"
    return raw.strip().title()


def http_get(url: str, retries: int = 4, timeout: int = 30, accept: str = "application/json"):
    last = None
    for i in range(retries):
        try:
            r = requests.get(url, headers={"User-Agent": UA, "Accept": accept}, timeout=timeout)
            if r.status_code == 200:
                return r
            last = f"HTTP {r.status_code}"
        except Exception as e:  # noqa: BLE001
            last = str(e)
        time.sleep(2 * (i + 1))
    print(f"FAIL {url}: {last}")
    return None


def fetch_primary(now_iso: str):
    r = http_get(PRIMARY_URL)
    if r is None:
        return None
    try:
        data = r.json()
    except ValueError:
        print("Primary injury feed returned non-JSON")
        return None
    rows = []
    for team in data.get("injuries") or []:
        team_name = team.get("displayName") or ""
        for item in team.get("injuries") or []:
            ath = item.get("athlete") or {}
            name = (ath.get("displayName") or "").strip()
            raw = str(item.get("status") or (item.get("type") or {}).get("description") or "")
            status = norm_status(raw)
            if not name or not status:
                continue
            pid = ""
            for link in ath.get("links") or []:
                m = re.search(r"/id/(\d+)", link.get("href") or "")
                if m:
                    pid = m.group(1)
                    break
            pos = ((ath.get("position") or {}).get("abbreviation") or "") if isinstance(ath.get("position"), dict) else ""
            rows.append({
                "player": name,
                "team": team_name,
                "team_abbr": TEAM_ABBR.get(team_name, ""),
                "position": pos,
                "status": status,
                "comment": clean_comment(item.get("shortComment") or item.get("longComment") or ""),
                "date": item.get("date") or "",
                "gsis_id": "",
                "player_id": pid,
                "source": "primary",
                "updated_at": now_iso,
            })
    print(f"Primary feed: {len(rows)} non-active rows")
    return rows


def fetch_backup(now_iso: str):
    now = datetime.now(timezone.utc)
    season = now.year if now.month >= 3 else now.year - 1
    r = http_get(BACKUP_URL.format(year=season), accept="text/csv")
    if r is None or len(r.content) < 100:
        return []
    reader = csv.DictReader(io.StringIO(r.content.decode("utf-8", "replace")))
    allrows = list(reader)
    if not allrows:
        return []
    order = {"REG": 0, "WC": 1, "DIV": 2, "CON": 3, "SB": 4}

    def wk(row):
        try:
            return (order.get(row.get("game_type", "REG"), 0), int(row.get("week") or 0))
        except ValueError:
            return (0, 0)

    flagged = [r_ for r_ in allrows if norm_status(r_.get("report_status") or "")]
    if not flagged:
        return []
    latest = max(wk(r_) for r_ in flagged)
    rows = []
    for row in allrows:
        if wk(row) != latest:
            continue
        status = norm_status(row.get("report_status") or "")
        if not status:
            continue
        tm = ABBR_FIX.get(row.get("team", ""), row.get("team", ""))
        detail = ", ".join(x for x in [row.get("report_primary_injury"), row.get("report_secondary_injury")] if x)
        rows.append({
            "player": row.get("full_name") or "",
            "team": ABBR_TEAM.get(tm, tm),
            "team_abbr": tm,
            "position": row.get("position") or "",
            "status": status,
            "comment": clean_comment(f"{status} ({detail})" if detail else status),
            "date": row.get("date_modified") or "",
            "gsis_id": row.get("gsis_id") or "",
            "player_id": "",
            "source": f"backup_wk{latest[1]}",
            "updated_at": now_iso,
        })
    print(f"Backup feed {season} week {latest[1]}: {len(rows)} non-active rows")
    return rows


def newest_updated_age_minutes(rows: list[dict]) -> float | None:
    newest = None
    for r_ in rows:
        raw = (r_.get("updated_at") or "").strip()
        if not raw:
            continue
        try:
            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if newest is None or dt > newest:
                newest = dt
        except ValueError:
            continue
    if newest is None:
        return None
    return (datetime.now(timezone.utc) - newest).total_seconds() / 60.0


def main() -> int:
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    primary = fetch_primary(now_iso)
    backup = fetch_backup(now_iso) if (primary is None or len(primary) < MIN_ROWS) else []
    if primary is None and not backup:
        print("Both injury feeds failed; keeping the old file.")
        return 1

    out, seen = [], set()
    for row in (primary or []):
        key = (norm_name(row["player"]), row["team_abbr"])
        out.append(row)
        seen.add(key)
    added = 0
    for row in backup:
        key = (norm_name(row["player"]), row["team_abbr"])
        if key in seen:
            continue
        out.append(row)
        seen.add(key)
        added += 1
    if added:
        print(f"Backup feed added {added} players primary did not list")

    if len(out) < MIN_ROWS:
        print(f"Only {len(out)} rows (< {MIN_ROWS}); keeping the old file.")
        return 1

    out.sort(key=lambda r_: (r_["team_abbr"], r_["status"], r_["player"]))

    def body(rows):
        return [{k: v for k, v in r_.items() if k != "updated_at"} for r_ in rows]

    force_touch = "--touch" in sys.argv
    if OUT.exists():
        with OUT.open(newline="", encoding="utf-8") as f:
            old = list(csv.DictReader(f))
        if old and set(FIELDS) <= set(old[0].keys()) and body(old) == body(out):
            age = newest_updated_age_minutes(old)
            if not force_touch and age is not None and age < HEARTBEAT_MINUTES:
                print(f"No injury changes ({len(out)} rows, updated {age:.1f}m ago); file left as is.")
                return 0
            print(f"No injury changes ({len(out)} rows), refreshing heartbeat timestamp (was {age:.1f}m old)." if age is not None else "Refreshing heartbeat timestamp.")

    tmp = OUT.with_suffix(".csv.tmp")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with tmp.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(out)
    tmp.replace(OUT)
    counts = {}
    for r_ in out:
        counts[r_["status"]] = counts.get(r_["status"], 0) + 1
    print(f"Wrote {len(out)} rows to {OUT}: {counts}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
