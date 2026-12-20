#!/usr/bin/env python3
"""Build player_news.json: player notes for the builder's Player Popup News tab.

Two inputs are combined for every NFL player:
  1. The league-wide player status feed, which carries each player's latest note
     (short blurb) and a longer analysis paragraph, for healthy and injured
     players alike.
  2. Each player's own news timeline (recent multi-note history), fetched by the
     player id listed in the public weekly roster file.

Players are keyed by "<normalized name>|<team>" (e.g. "justin jefferson|MIN") so
two players who share a name on different teams never share notes. Every note is
cleaned of outlet plugs and reporter credits before it is written.

If the status feed cannot be read, or too few players come back, the previous
player_news.json is kept and the script exits non-zero.
"""
from __future__ import annotations

import csv
import io
import json
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "player_news.json"

STATUS_URL = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/injuries"
TIMELINE_URL = "https://site.web.api.espn.com/apis/fantasy/v2/games/ffl/news/players?playerId={pid}"
ROSTER_URL = "https://github.com/nflverse/nflverse-data/releases/download/weekly_rosters/roster_weekly_{year}.csv"

SKILL = {"QB", "RB", "WR", "TE", "K", "PK", "FB"}
MAX_NOTES = 8
MIN_PLAYERS = 200
WORKERS = 6

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": UA, "Accept": "application/json, text/csv, */*"})

TEAM_CANON = {"WSH": "WAS", "LA": "LAR", "JAC": "JAX", "SD": "LAC", "ARZ": "ARI", "GNB": "GB",
              "KAN": "KC", "NOR": "NO", "NWE": "NE", "SFO": "SF", "TAM": "TB", "OAK": "LV"}


def canon_team(t: str) -> str:
    t = str(t or "").strip().upper()
    return TEAM_CANON.get(t, t)


def normalize_name(name: str) -> str:
    """Mirror of normalizeName() in index.html."""
    s = str(name or "")
    s = re.sub(r"\s*\((CPT|FLEX)\)\s*$", "", s, flags=re.I)
    s = re.sub(r"\s+(Jr\.?|Sr\.?|II|III|IV)\s*$", "", s, flags=re.I)
    s = s.replace(".", "")
    s = re.sub(r"\s+", " ", s)
    return s.strip().lower()


def loose_name(name: str) -> str:
    """Accent/punctuation-insensitive key used only for id lookups."""
    s = unicodedata.normalize("NFKD", normalize_name(name)).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z]", "", s)


# ---------------------------------------------------------------- cleaning --
# Reporter credits ("..., Jane Doe of Some Outlet reports.") and outlet plugs are
# removed so each note reads as the news itself.
_NAME = r"[A-Z][\w'\u2019-]*(?:\s+(?:[A-Z][\w.'\u2019-]*|[A-Z]\.))*"
_PERSON = _NAME + r"(?:\s+(?:Jr\.?|Sr\.?|II|III|IV))?"
_PERSONS = _PERSON + r"(?:\s*(?:,\s*)?(?:and|&)\s*" + _PERSON + r")?"
_OUTLET = r"(?:(?!\breports?\b|\breported\b)[^,;!?\"()]){1,80}?"
_POSS_OUTLET = r"(?:[A-Z][\w]*\.(?:com|net|org)|The\s+[A-Z][\w.]+(?:\s+[A-Z][\w.]+)?|[A-Z][\w.]*\s+[A-Z][\w.]+|[A-Z]{2,}[\w]*)"

_RULES = [
    (re.compile(r"\s*Visit\s+[A-Za-z0-9.]+\.(?:com|net|org)[^.]*\.?", re.I), ""),
    # "..., Jane Doe and John Roe of Some Outlet report." / "..., Jane Doe of X reports."
    (re.compile(r",?\s*\b" + _PERSONS + r"\s+(?:of|from)\s+(?:the\s+)?" + _OUTLET + r"\s+reports?\b\.?"), "."),
    (re.compile(r",?\s*\b" + _PERSON + r"\s+and\s+[\w.-]+\.(?:com|net|org)\s+reports?\b\.?"), "."),
    # "Jane Doe of Some Outlet reported Saturday that ..." -> "It was reported Saturday that ..."
    (re.compile(r"\b" + _PERSONS + r"\s+of\s+(?:the\s+)?" + _OUTLET + r"\s+reported\b"), "It was reported"),
    # "report from Jane Doe of Some Outlet, which ..." -> "report, which ..."
    (re.compile(r"\s+(?:from|by)\s+" + _PERSONS + r"\s+of\s+(?:the\s+)?" + _OUTLET + r"(?=[,.;])"), ""),
    # "..., NFL.com's Jane Doe reports." / "Outlet's Jane Doe reports that ..."
    (re.compile(r",?\s*\b" + _POSS_OUTLET + r"'s\s+" + _PERSONS + r"\s+reports?\b\.?"), "."),
    (re.compile(r"\b" + _POSS_OUTLET + r"'s\s+" + _PERSONS + r"\s+reports?\b"), "It was reported"),
    # "..., Jane Doe reports." / "..., NFL reporter Jane Doe reports."
    (re.compile(r",\s*(?:NFL\s+reporter\s+)?" + _PERSONS + r"\s+reports?\b\.?"), "."),
    (re.compile(r",\s*(?:the\s+)?Associated\s+Press\s+reports?\b\.?"), "."),
    # "According to Jane Doe, ..." / "..., according to Jane Doe." / "..., according to Jane Doe of X."
    (re.compile(r"(^|[.!?]\s+)According\s+to\s+[^,.;]{1,80},\s*(\w)"), lambda m: m.group(1) + m.group(2).upper()),
    (re.compile(r",?\s+according\s+to\s+(?:(?!\breports?\b)[^.;!?]|\.(?!\s|$)){1,80}?(?=\sreports?\b|[,;]|\.(?:\s|$)|$)\s*(?:reports?\b)?", re.I), ""),
    # "..., per Jane Doe." / "per Jane Doe of X" (reporter attribution only: capitalised name)
    (re.compile(r",?\s+\bper\s+" + _PERSON + r"(?:\s+of\s+(?:the\s+)?" + _OUTLET + r")?(?=[,.;]|$)"), ""),
    (re.compile(r"(^|[.!?]\s+)Per\s+" + _PERSON + r"(?:\s+of\s+(?:the\s+)?" + _OUTLET + r")?,\s*(\w)"), lambda m: m.group(1) + m.group(2).upper()),
    # "..., a source tells Jane Doe of X." / "sources tell Jane Doe"
    (re.compile(r",\s*(?:[\w.-]+\.(?:com|net|org)|NFL\s+reporter\s+" + _PERSON + r")\s+reports?\b\.?"), "."),
    (re.compile(r"(^|[.!?]\s+)Per,\s+" + _PERSON + r"(?:\s+of\s+(?:the\s+)?" + _OUTLET + r")?,\s*(\w)"), lambda m: m.group(1) + m.group(2).upper()),
    (re.compile(r",?\s+\bper\s+" + _PERSON + r"\s+of\s+(?:the\s+)?(?:(?!\breports?\b)[^,;.!?\"()]){1,60}?(?=[,.;]|$)"), ""),
    (re.compile(r",?\s*\b(?:a\s+source|sources(?:\s+familiar\s+with\s+[^,.;]{1,40})?)\s+tell[s]?\s+" + _PERSONS + r"(?:\s+of\s+(?:the\s+)?" + _OUTLET + r")?(?=[,.;]|$)", re.I), ""),
    (re.compile(r",\s*(?:as well as|and)\s+" + _PERSON + r"\s+of\s+(?:the\s+)?" + _OUTLET + r"(?=[,.])"), ""),
    (re.compile(r"\bas well as\s+" + _PERSON + r"\s+of\s+(?:the\s+)?" + _OUTLET + r"\s+reports?\b"), ""),
    (re.compile(r",?\s*(?:as\s+)?(?:sources\s+)?told\s+" + _PERSON + r"(?:\s+of\s+(?:the\s+)?(?:(?!\s(?:on|that|who|which)\b)[^,.;!?\"()]){1,60}?)(?=\s(?:on|that|who|which)\b|[,.;]|$)"), ""),
]
_VENDORS = re.compile(
    r"(?:\b(?:ESPN(?:\.com)?|RotoWire(?:\.com)?|Yahoo(?:\s+Sports|\s+Fantasy)?|CBS\s*Sports(?:\.com)?|CBSSports(?:\.com)?|"
    r"NBC\s*Sports(?:\s+\w+)?|NFL\s+Network|The\s+Athletic|Rotoworld|FantasyPros|STAT[- ]?API|nflverse))(?:'s)?\b",
    re.I,
)


def clean_text(text: str) -> str:
    t = str(text or "")
    t = re.sub(r"<[^>]+>", " ", t)
    t = t.replace("\u2019", "'")
    for rx, rep in _RULES:
        t = rx.sub(rep, t)
    t = _VENDORS.sub("", t)
    t = re.sub(r"\s+", " ", t)
    t = re.sub(r"\s+([.,;:!?])", r"\1", t)
    t = re.sub(r",(?=\s*[.,])", "", t)
    t = re.sub(r"\.(?:\s*\.)+", ".", t)
    t = re.sub(r",\s*\.", ".", t)
    t = re.sub(r"^[\'\s.,;:]+", "", t)
    # Drop a trailing attribution fragment such as "..., Ian Rapoport of."
    t = re.sub(r",\s*" + _PERSONS + r"\s+of\s*\.", ".", t)
    t = re.sub(r"\.(?=,[a-z])", "", t)
    t = re.sub(r"\s+,\s*\.", ".", t)
    return t.strip()


def parse_date(s: str):
    s = str(s or "").strip()
    if not s:
        return None
    s = s.replace("Z", "+00:00")
    m = re.match(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d)([+-]\d\d:\d\d)$", s)
    if m:
        s = m.group(1) + ":00" + m.group(2)
    try:
        d = datetime.fromisoformat(s)
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(timezone.utc)


def iso(d) -> str:
    return d.strftime("%Y-%m-%dT%H:%M:%SZ") if d else ""


def get(url: str, retries: int = 3, timeout: int = 30):
    last = None
    for i in range(retries):
        try:
            r = SESSION.get(url, timeout=timeout)
            if r.status_code == 200:
                return r
            last = f"HTTP {r.status_code}"
            if r.status_code in (400, 404):
                break
        except requests.RequestException as e:
            last = type(e).__name__
        time.sleep(1.2 * (i + 1))
    print("fetch failed:", last, url.split("?")[0])
    return None


def athlete_id(ath: dict) -> str:
    for link in ath.get("links") or []:
        m = re.search(r"/id/(\d+)", link.get("href") or "")
        if m:
            return m.group(1)
    return str(ath.get("id") or "")


def load_roster_ids(year: int):
    """(loose name, team) -> set(ids), loose name -> set(ids)."""
    by_team, by_name = {}, {}
    for y in (year, year - 1):
        r = get(ROSTER_URL.format(year=y))
        if r is None:
            continue
        for row in csv.DictReader(io.StringIO(r.content.decode("utf-8", "replace"))):
            pid = (row.get("espn_id") or "").strip()
            if not pid:
                continue
            nm = loose_name(row.get("full_name") or "")
            tm = canon_team(row.get("team") or "")
            by_team.setdefault((nm, tm), set()).add(pid)
            by_name.setdefault(nm, set()).add(pid)
        if by_team:
            break
    return by_team, by_name


def slate_players():
    """Skill players on the builder's current slates: (name, team, pos)."""
    out = {}
    for fname in ("drafttable.csv", "players.csv"):
        p = ROOT / fname
        if not p.exists():
            continue
        with p.open(newline="", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                pos = (row.get("Position") or "").upper()
                if pos == "CPT":
                    pos = (row.get("Role") or "").upper()
                if pos not in SKILL:
                    continue
                name = (row.get("Player Name") or "").strip()
                team = canon_team(row.get("Team") or "")
                if name and team:
                    out[(normalize_name(name), team)] = (name, team, "K" if pos == "PK" else pos)
    return out


def fetch_timeline(pid: str):
    r = get(TIMELINE_URL.format(pid=pid), retries=2, timeout=25)
    if r is None:
        return None
    try:
        data = r.json()
    except ValueError:
        return None
    notes = []
    for it in data.get("feed") or []:
        if str(it.get("playerId") or pid) != str(pid):
            continue
        if it.get("type") != "Rotowire":
            continue  # player notes only; skip general articles and videos
        head = clean_text(it.get("headline") or it.get("description") or "")
        body = clean_text(it.get("story") or "")
        d = parse_date(it.get("published") or it.get("lastModified") or "")
        if head or body:
            notes.append({"date": iso(d), "headline": head, "text": body, "_d": d})
    return notes


def dedupe_key(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())[:90]


def main() -> int:
    now = datetime.now(timezone.utc)
    year = now.year if now.month >= 3 else now.year - 1

    r = get(STATUS_URL, retries=4)
    if r is None:
        print("Status feed unavailable; keeping previous player_news.json")
        return 1
    try:
        feed = r.json()
    except ValueError:
        print("Status feed was not JSON; keeping previous player_news.json")
        return 1

    players = {}  # key -> record

    def rec_for(name, team, pos):
        key = f"{normalize_name(name)}|{team}"
        rec = players.get(key)
        if rec is None:
            rec = players[key] = {"name": name, "team": team, "pos": pos, "id": "", "status": "",
                                  "latest": None, "notes": []}
        return rec

    for team in feed.get("injuries") or []:
        for item in team.get("injuries") or []:
            ath = item.get("athlete") or {}
            name = (ath.get("displayName") or "").strip()
            tm = canon_team(((ath.get("team") or {}).get("abbreviation")) or "")
            pos = ((ath.get("position") or {}).get("abbreviation") or "").upper()
            if not name or not tm:
                continue
            rec = rec_for(name, tm, "K" if pos == "PK" else pos)
            rec["id"] = rec["id"] or athlete_id(ath)
            rec["status"] = str(item.get("status") or "")
            short = clean_text(item.get("shortComment") or "")
            long_ = clean_text(item.get("longComment") or "")
            if short.lower() in ("inactive", "questionable", "active") and long_.lower() == short.lower():
                short, long_ = "", ""  # placeholder text, not a real note
            if short or long_:
                d = parse_date(item.get("date") or "")
                head = short or long_
                body = long_ if long_ and dedupe_key(long_) != dedupe_key(head) else ""
                rec["latest"] = {"date": iso(d), "headline": head, "text": body, "_d": d}

    slate = slate_players()
    for (nm, tm), (name, team, pos) in slate.items():
        rec_for(name, team, pos)

    by_team, by_name = load_roster_ids(year)
    for key, rec in players.items():
        if rec["id"]:
            continue
        ln = loose_name(rec["name"])
        ids_ = by_team.get((ln, rec["team"])) or set()
        if not ids_ and len(by_name.get(ln) or ()) == 1:
            ids_ = by_name[ln]
        if len(ids_) == 1:
            rec["id"] = next(iter(ids_))

    slate_keys = {f"{nm}|{tm}" for (nm, tm) in slate}
    targets = [k for k, rec in players.items()
               if rec["id"] and (k in slate_keys or rec["pos"] in SKILL or rec["pos"] == "")]
    ids = sorted({players[k]["id"] for k in targets})
    print(f"players: {len(players)}; timelines to fetch: {len(ids)} ({len(slate_keys)} slate skill players)")

    timelines = {}
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        for pid, notes in zip(ids, ex.map(fetch_timeline, ids)):
            timelines[pid] = notes
    failed = sum(1 for v in timelines.values() if v is None)
    print(f"timeline fetches failed: {failed}")

    out_players = {}
    for key, rec in players.items():
        merged = []
        if rec["latest"]:
            merged.append(dict(rec["latest"], kind="latest"))
        for n in timelines.get(rec["id"]) or []:
            merged.append(dict(n, kind="history"))
        merged.sort(key=lambda n: n["_d"] or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
        seen, notes = {}, []
        for n in merged:
            dk = dedupe_key(n["headline"])
            if not dk:
                continue
            if dk in seen:
                prev = seen[dk]
                if len(n["text"]) > len(prev["text"]):
                    prev["text"] = n["text"]
                continue
            dup = next((p for p in notes if dk[:50] and (dedupe_key(p["headline"]).startswith(dk[:50]) or dk.startswith(dedupe_key(p["headline"])[:50]))), None)
            if dup is not None:
                if len(n["text"]) > len(dup["text"]):
                    dup["text"] = n["text"]
                continue
            item = {"date": n["date"], "headline": n["headline"], "text": n["text"]}
            notes.append(item)
            seen[dk] = item
        notes = notes[:MAX_NOTES]
        if not notes:
            continue
        if rec["pos"] not in SKILL and rec["pos"] != "" and key not in slate_keys:
            continue  # defenders and linemen are not in the builder's player pool
        out_players[key] = {
            "name": rec["name"], "team": rec["team"], "pos": rec["pos"],
            "status": rec["status"], "notes": notes,
        }

    if len(out_players) < MIN_PLAYERS:
        print(f"Only {len(out_players)} players with notes (< {MIN_PLAYERS}); keeping previous file")
        return 1

    doc = {"updated": iso(now), "count": len(out_players),
           "players": dict(sorted(out_players.items()))}
    tmp = OUT.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(OUT)

    have = sum(1 for (nm, tm) in slate if f"{nm}|{tm}" in out_players)
    multi = sum(1 for (nm, tm) in slate if len((out_players.get(f"{nm}|{tm}") or {}).get("notes", [])) >= 2)
    recent = 0
    for (nm, tm) in slate:
        ns = (out_players.get(f"{nm}|{tm}") or {}).get("notes", [])
        if ns and ns[0]["date"]:
            d = parse_date(ns[0]["date"])
            if d and (now - d).days <= 7:
                recent += 1
    print(f"Wrote {OUT.name}: {len(out_players)} players with notes, {OUT.stat().st_size // 1024} KB")
    print(f"Slate skill players: {len(slate)}; with notes: {have}; with 2+ notes: {multi}; latest note within 7 days: {recent}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
