#!/usr/bin/env python3
"""Game-day refresh loop for the 925 Sports NFL DFS data repo.

Runs inside .github/workflows/gameday-refresh.yml on NFL game days (Thu, Sat,
Sun, Mon, plus any other day that has a slate kicking off today in Central Time).

Every iteration refreshes:
  1. Injuries (data/current_injuries.csv)
  2. Live projections & ownership (projections_feed.json, stat_api_nfl.json)
  3. DraftKings & FanDuel feeds (drafttable.csv, fanduel_projections.json)
  4. Sheet CSVs (players.csv, ownership.csv, final.csv) with validation
  5. Game lines & headshots (game_lines.json, headshots.json)
  6. Player notes (player_news.json) every ~45 minutes

Commits and pushes once per iteration if any tracked file changed, using
git pull --rebase retries so concurrent off-day workflows never collide.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

ROOT = Path(__file__).resolve().parent.parent
CT = ZoneInfo("America/Chicago")

SHEETS = [
    (
        "https://docs.google.com/spreadsheets/d/e/2PACX-1vR5CGYxMTghCulNtsHaMDKjkkbbYKaEWt0tJ2ie7iu-Mx2YpBClXzIZaZeYRdkg7LJlt8r_6nrxdqYa/pub?gid=585863704&single=true&output=csv",
        "players.csv",
        "Player Name,Position,Team,Salary",
        "50",
    ),
    (
        "https://docs.google.com/spreadsheets/d/e/2PACX-1vRq8JKdc_ZL3H-dp9PafGKIo0bc9dzei1xy70JGDA8L05tnCGedBXFq_6fWoEG5MPLGvkHx_9sgbmKh/pub?gid=1052847186&single=true&output=csv",
        "ownership.csv",
        "PLAYER,POS,TEAM,RST%",
        "50",
    ),
    (
        "https://docs.google.com/spreadsheets/d/e/2PACX-1vR5CGYxMTghCulNtsHaMDKjkkbbYKaEWt0tJ2ie7iu-Mx2YpBClXzIZaZeYRdkg7LJlt8r_6nrxdqYa/pub?gid=807849522&single=true&output=csv",
        "final.csv",
        "Player,Position,Team",
        "50",
    ),
]

TRACKED_FILES = [
    "data/current_injuries.csv",
    "projections_feed.json",
    "stat_api_nfl.json",
    "drafttable.csv",
    "fanduel_projections.json",
    "players.csv",
    "ownership.csv",
    "final.csv",
    "game_lines.json",
    "headshots.json",
    "player_news.json",
]

# Regular NFL game days in CT: Mon(0), Thu(3), Sat(5), Sun(6)
REGULAR_GAME_DAYS = {0, 3, 5, 6}


def now_ct() -> datetime:
    return datetime.now(CT)


def parse_iso_utc(raw: str) -> datetime | None:
    if not raw:
        return None
    s = str(raw).strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def todays_kickoffs_ct(ref_ct: datetime) -> list[datetime]:
    """Read today's kickoff times (CT) from projections_feed.json and game_lines.json."""
    today = ref_ct.date()
    times: list[datetime] = []

    pf_path = ROOT / "projections_feed.json"
    if pf_path.exists():
        try:
            pf = json.loads(pf_path.read_text(encoding="utf-8"))
            for sl in (pf.get("slates") or {}).values():
                dt = parse_iso_utc(sl.get("start_time") or "")
                if dt is not None:
                    dt_ct = dt.astimezone(CT)
                    if dt_ct.date() == today:
                        times.append(dt_ct)
        except Exception as e:  # noqa: BLE001
            print(f"[window] could not parse projections_feed.json: {e}")

    gl_path = ROOT / "game_lines.json"
    if gl_path.exists():
        try:
            gl = json.loads(gl_path.read_text(encoding="utf-8"))
            sb = gl.get("scoreboard") or {}
            for ev in sb.get("events") or []:
                dt = parse_iso_utc(ev.get("date") or "")
                if dt is not None:
                    dt_ct = dt.astimezone(CT)
                    if dt_ct.date() == today:
                        times.append(dt_ct)
        except Exception as e:  # noqa: BLE001
            print(f"[window] could not parse game_lines.json: {e}")

    return sorted(set(times))


def window_bounds_ct(ref_ct: datetime) -> tuple[datetime, datetime, list[datetime]]:
    """Return (window_start_ct, window_end_ct, kickoffs_ct) for today."""
    kickoffs = todays_kickoffs_ct(ref_ct)
    day = ref_ct.date()
    is_sunday = ref_ct.weekday() == 6

    if kickoffs:
        first_ko = kickoffs[0]
        last_ko = kickoffs[-1]
        default_start = datetime(day.year, day.month, day.day, 7 if is_sunday else 10, 0, tzinfo=CT)
        start = min(default_start, first_ko - timedelta(hours=3))
        end = max(last_ko + timedelta(minutes=30), datetime(day.year, day.month, day.day, 20, 30, tzinfo=CT))
        return start, end, kickoffs

    # Fallback fixed windows when slate start times aren't in the repo yet.
    start = datetime(day.year, day.month, day.day, 7 if is_sunday else 10, 0, tzinfo=CT)
    end = datetime(day.year, day.month, day.day, 20, 30, tzinfo=CT)
    return start, end, []


def is_game_day(ref_ct: datetime, force: bool = False) -> bool:
    if force:
        return True
    if ref_ct.weekday() in REGULAR_GAME_DAYS:
        return True
    return len(todays_kickoffs_ct(ref_ct)) > 0


def sleep_minutes_for(ref_ct: datetime, kickoffs: list[datetime]) -> int:
    """5 min from 2h before first kickoff through last kickoff + 15m; 10 min otherwise."""
    if kickoffs:
        fast_start = kickoffs[0] - timedelta(hours=2)
        fast_end = kickoffs[-1] + timedelta(minutes=15)
        return 5 if fast_start <= ref_ct <= fast_end else 10
    # Without explicit kickoffs, run 5-minute cadence in the core pre-lock hours.
    hr = ref_ct.hour + ref_ct.minute / 60.0
    if ref_ct.weekday() == 6:
        return 5 if 10.0 <= hr <= 19.75 else 10
    return 5 if 13.0 <= hr <= 19.75 else 10


def run_step(label: str, cmd: list[str], timeout: int = 180) -> bool:
    t0 = time.monotonic()
    try:
        res = subprocess.run(cmd, cwd=ROOT, timeout=timeout, check=False)
        elapsed = time.monotonic() - t0
        if res.returncode == 0:
            print(f"[ok] {label} ({elapsed:.1f}s)")
            return True
        print(f"[warn] {label} exited {res.returncode} ({elapsed:.1f}s); continuing")
        return False
    except subprocess.TimeoutExpired:
        print(f"[warn] {label} timed out after {timeout}s; continuing")
        return False
    except Exception as e:  # noqa: BLE001
        print(f"[warn] {label} raised {e}; continuing")
        return False


def refresh_sheets() -> None:
    for url, dest, req_cols, min_rows in SHEETS:
        dl = ROOT / f"{dest}.download"
        ok = False
        for attempt in range(1, 4):
            try:
                r = requests.get(url, timeout=60)
                if r.status_code == 200 and r.content:
                    dl.write_bytes(r.content)
                    ok = True
                    break
                print(f"[warn] {dest}: HTTP {r.status_code} (attempt {attempt})")
            except Exception as e:  # noqa: BLE001
                print(f"[warn] {dest}: download error {e} (attempt {attempt})")
            time.sleep(5 * attempt)
        if not ok:
            print(f"[warn] {dest}: download failed; keeping old file")
            dl.unlink(missing_ok=True)
            continue
        valid = run_step(
            f"validate {dest}",
            [sys.executable, "validate_csv.py", str(dl), dest, "--require", req_cols, "--min-rows", min_rows],
            timeout=30,
        )
        if not valid:
            dl.unlink(missing_ok=True)


def validate_player_news() -> bool:
    p = ROOT / "player_news.json"
    if not p.exists():
        return False
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
        players = doc.get("players")
        if not isinstance(players, dict) or len(players) < 200:
            print(f"[warn] player_news.json has too few players ({len(players) if isinstance(players, dict) else 0})")
            return False
        return True
    except Exception as e:  # noqa: BLE001
        print(f"[warn] player_news.json validation failed: {e}")
        return False


def git_run(args: list[str], check: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, text=True, capture_output=True, check=check)


def commit_and_push(dry_run: bool = False) -> None:
    if dry_run:
        print("[dry-run] skipping git commit/push")
        return
    existing = [f for f in TRACKED_FILES if (ROOT / f).exists()]
    if not existing:
        return
    git_run(["add", *existing])
    diff = git_run(["diff", "--cached", "--quiet"])
    if diff.returncode == 0:
        print("[git] No data changes this iteration")
        return

    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    commit = git_run(["commit", "-m", f"Game-day refresh {ts}"])
    if commit.returncode != 0:
        print(f"[warn] git commit failed: {commit.stderr.strip()}")
        return

    for attempt in range(1, 6):
        pull = git_run(["pull", "--rebase", "origin", "main"])
        if pull.returncode != 0:
            # Resolve any data-file conflict in favor of our fresh copy.
            for f in existing:
                git_run(["checkout", "--theirs", f])
                git_run(["add", f])
            cont = subprocess.run(
                ["git", "rebase", "--continue"],
                cwd=ROOT,
                env={**os.environ, "GIT_EDITOR": "true"},
                text=True,
                capture_output=True,
                check=False,
            )
            if cont.returncode != 0:
                git_run(["rebase", "--abort"])
                git_run(["pull", "--rebase", "-X", "theirs", "origin", "main"])
        push = git_run(["push", "origin", "HEAD:main"])
        if push.returncode == 0:
            print(f"[git] Pushed Game-day refresh {ts}")
            return
        print(f"[warn] git push rejected (attempt {attempt}): {push.stderr.strip()}")
        time.sleep(attempt * 5)
    print("[warn] git push failed after 5 retries; will retry next iteration")


def run_iteration(include_notes: bool, dry_run: bool = False) -> None:
    print(f"\n=== Iteration start {now_ct().strftime('%Y-%m-%d %I:%M:%S %p %Z')} ===")
    # 1. Injuries (in-house, no secret required)
    run_step("injuries", [sys.executable, "scripts/fetch_injuries.py"], timeout=120)

    # 2. Projections & ownership feed
    if (os.environ.get("STAT_API_KEY") or "").strip():
        run_step("projections feed", [sys.executable, "fetch_projections_feed.py"], timeout=180)
    else:
        print("[skip] projections feed: STAT_API_KEY is not set")

    # 3. DraftKings & FanDuel
    run_step("DraftKings feed", [sys.executable, "fetch_draftkings.py"], timeout=120)
    run_step("FanDuel feed", [sys.executable, "fetch_fanduel.py"], timeout=120)

    # 4. Sheet CSVs
    refresh_sheets()

    # 5. Game lines & headshots
    run_step("game lines & headshots", [sys.executable, "fetch_game_lines.py"], timeout=180)

    # 6. Player notes (less frequent)
    if include_notes:
        ok = run_step("player notes", [sys.executable, "scripts/fetch_player_news.py"], timeout=240)
        if ok and not validate_player_news():
            git_run(["checkout", "--", "player_news.json"])

    # 7. Commit and push once
    commit_and_push(dry_run=dry_run)


def main() -> int:
    parser = argparse.ArgumentParser(description="NFL DFS game-day refresh loop")
    parser.add_argument("--max-minutes", type=int, default=int(os.environ.get("MAX_RUN_MINUTES", "330")))
    parser.add_argument("--notes-every", type=int, default=int(os.environ.get("NOTES_EVERY_MINUTES", "45")))
    parser.add_argument("--force", action="store_true", help="Run even on non-game days")
    parser.add_argument("--once", action="store_true", help="Run a single iteration and exit")
    parser.add_argument("--dry-run", action="store_true", help="Do not commit or push")
    args = parser.parse_args()

    start_mono = time.monotonic()
    deadline_mono = start_mono + max(1, args.max_minutes) * 60
    last_notes_mono = -1e9

    cur = now_ct()
    if not is_game_day(cur, force=args.force):
        print(f"No NFL slate today ({cur.strftime('%A %Y-%m-%d %Z')}); exiting cleanly.")
        return 0

    win_start, win_end, kickoffs = window_bounds_ct(cur)
    ko_summary = ", ".join(k.strftime("%I:%M %p %Z") for k in kickoffs) if kickoffs else "fixed window"
    print(f"Game-day loop active ({cur.strftime('%A %Y-%m-%d %I:%M %p %Z')}); kickoffs: {ko_summary}; window ends {win_end.strftime('%I:%M %p %Z')}")

    if not args.force and not args.once and cur > win_end:
        print(f"Already past today's game-day window ({win_end.strftime('%I:%M %p %Z')}); exiting cleanly.")
        return 0

    iteration = 0
    while True:
        iteration += 1
        include_notes = (time.monotonic() - last_notes_mono) >= args.notes_every * 60
        run_iteration(include_notes=include_notes, dry_run=args.dry_run)
        if include_notes:
            last_notes_mono = time.monotonic()

        if args.once:
            break

        cur = now_ct()
        _, win_end, kickoffs = window_bounds_ct(cur)
        if cur >= win_end and not args.force:
            print(f"Reached end of game-day window ({win_end.strftime('%I:%M %p %Z')}) after {iteration} iterations; exiting cleanly.")
            break

        cadence_min = sleep_minutes_for(cur, kickoffs)
        remaining_sec = deadline_mono - time.monotonic()
        if remaining_sec <= 90:
            print(f"Approaching job time limit ({args.max_minutes}m) after {iteration} iterations; handing off cleanly.")
            break

        sleep_sec = min(cadence_min * 60, max(30, remaining_sec - 60))
        print(f"[sleep] Next iteration in {sleep_sec / 60:.1f} min (cadence={cadence_min}m)")
        time.sleep(sleep_sec)

    return 0


if __name__ == "__main__":
    sys.exit(main())
