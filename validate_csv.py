#!/usr/bin/env python3
"""Validate a downloaded CSV before it replaces the committed copy.

usage: validate_csv.py <downloaded> <dest> --require "COL1,COL2" --min-rows N

Rejects HTML/error pages, missing header columns, and too-few rows. On
success the download replaces <dest>; on failure <dest> is left untouched and
the script exits 1.
"""
import argparse
import csv
import io
import os
import sys


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dest")
    ap.add_argument("--require", default="")
    ap.add_argument("--min-rows", type=int, default=1)
    a = ap.parse_args()
    try:
        raw = open(a.src, "rb").read()
    except OSError as e:
        print(f"{a.dest}: download missing ({e}); keeping old file")
        return 1
    text = raw.decode("utf-8-sig", "replace")
    head = text.lstrip()[:200].lower()
    if not text.strip() or head.startswith("<") or "<html" in head or "<!doctype" in head:
        print(f"{a.dest}: download is empty or HTML; keeping old file")
        return 1
    rows = list(csv.reader(io.StringIO(text)))
    if not rows:
        print(f"{a.dest}: no rows; keeping old file")
        return 1
    header = [h.strip() for h in rows[0]]
    need = [c.strip() for c in a.require.split(",") if c.strip()]
    missing = [c for c in need if c not in header]
    if missing:
        print(f"{a.dest}: header missing {missing}; got {header[:12]}; keeping old file")
        return 1
    body = [r for r in rows[1:] if any(c.strip() for c in r)]
    if len(body) < a.min_rows:
        print(f"{a.dest}: only {len(body)} rows (< {a.min_rows}); keeping old file")
        return 1
    os.replace(a.src, a.dest)
    print(f"{a.dest}: OK ({len(body)} rows)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
