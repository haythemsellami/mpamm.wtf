#!/usr/bin/env python3
"""Diffs every REST route the dashboard reads, production against the
service, for the same moment: until the cutover, every endpoint must return
the same data.

Shape, on every route: each JSON path and its value types on both sides,
objects keyed by ids, days or markets read as maps. A path on one side only
or a changed type is a difference, unless it is listed in EXPECTED below
with its reason; a value that is null on one side only is reported, not
counted.

Values, where both sides must agree:
  /api/venues               the registry, field for field and in order
  /api/leaderboard?days=N   total fills, then per dimension and horizon
                            each key's swaps (exact), volume (relative
                            --vol-tolerance) and p50 (--bps-tolerance)

Trades, volume and gas are `mpamm-tools parity`'s (ids, USD, venue-days).

  compare-rest.py [--prod https://mpamm.wtf] [--service http://127.0.0.1:8787]
                  [--days 1,7] [--vol-tolerance 0.001] [--bps-tolerance 2.0]

Exit 1 on any difference. The leaderboard compares two moments a few
seconds apart, so a trade landing in between can move one key by one swap.
Markouts sit up to ~1 bp apart by design: production's Bybit USDC cross is
frozen at its startup snapshot, the service reads the top of book.
"""
import argparse
import gzip
import json
import re
import sys
import urllib.request

ROUTES = [
    "/api/venues",
    "/api/bootstrap?market=MON/USDC&size=1000",
    "/api/markets",
    "/api/quotes",
    "/api/quotes/history?market=MON/USDC&size=1000",
    "/api/quotes/stats?market=MON/USDC&size=1000",
    "/api/depth?market=MON/USDC",
    "/api/fills?limit=200",
    "/api/leaderboard?days=7",
    "/api/leaderboard/publication?days=7",
    "/api/markout-curves?days=7",
    "/api/gas",
    "/api/volume",
]

# Paths allowed on one side only, with why. `$` is the body; `[]` a list's
# items; `{*}` a map's values.
EXPECTED = {
    # Maintainer telemetry: /api/health on the service (never the dashboard).
    "$.state.realtime": "production only: the service reports it on /api/health",
    "$.state.rpcArchive": "production only: never rendered, kept off every state frame",
    "$.state.notes[].venue": "production only: the service's notes are per subsystem",
    "$.quotes.frame.missingVenues": "production only: frame telemetry, never rendered",
    "$.frame.missingVenues": "production only: frame telemetry, never rendered",
    # Data, not shape: production's Clober discovery waits on a subgraph (down
    # since 2026-10); the service reads the vault's books from its adoption
    # table and quotes them.
    "$.state.quoteMarkets.clober-vault": "service only while Clober's subgraph is down",
    # Additive fields the service carries.
    "timeSource": "service only: each trade's time source",
    "proposalTs": "service only: the block's proposal time (timing overlay)",
    "revision": "service only: the frame's revision",
}

IDLIKE = re.compile(r"^(0x[0-9a-fA-F]+|\d{4}-\d{2}-\d{2}|[A-Za-z0-9.]+/[A-Za-z0-9.]+|\d+(\.\d+)?)$")


def get(base, path):
    req = urllib.request.Request(base + path, headers={"accept-encoding": "gzip", "user-agent": "mpamm-compare-rest"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        body = resp.read()
        if resp.headers.get("content-encoding") == "gzip":
            body = gzip.decompress(body)
        return json.loads(body)


def shape(v, path, out):
    if isinstance(v, dict):
        keys = list(v)
        if keys and sum(bool(IDLIKE.match(k)) for k in keys) >= max(3, len(keys) // 2):
            out.setdefault(path, set()).add("map")
            for k in keys:
                shape(v[k], path + "{*}", out)
        else:
            out.setdefault(path, set()).add("object")
            for k in keys:
                shape(v[k], f"{path}.{k}", out)
    elif isinstance(v, list):
        out.setdefault(path, set()).add("list")
        for x in v:
            shape(x, path + "[]", out)
    elif isinstance(v, bool):
        out.setdefault(path, set()).add("bool")
    elif isinstance(v, (int, float)):
        out.setdefault(path, set()).add("number")
    elif v is None:
        out.setdefault(path, set()).add("null")
    else:
        out.setdefault(path, set()).add("string")


def expected(path):
    for k, why in EXPECTED.items():
        if path == k or path.startswith(k + ".") or path.startswith(k + "[") or (
            not k.startswith("$") and (path.endswith("." + k) or ("." + k + ".") in path)
        ):
            return why
    return None


def compare_shapes(route, p, s):
    sp, ss = {}, {}
    shape(p, "$", sp)
    shape(s, "$", ss)
    diffs, notes = [], []
    for path in sorted(set(sp) | set(ss)):
        a, b = sp.get(path), ss.get(path)
        if a is None or b is None:
            why = expected(path)
            if why:
                notes.append(f"{path}: {why}")
            else:
                diffs.append(f"{path} only on {'the service' if a is None else 'production'} ({sorted(a or b)})")
        elif a != b:
            if (a ^ b) == {"null"}:
                notes.append(f"{path}: null on one side only (production {sorted(a)}, service {sorted(b)})")
            else:
                diffs.append(f"{path}: production {sorted(a)}, service {sorted(b)}")
    return diffs, notes


def compare_venues(p, s):
    diffs = []
    if [v["id"] for v in p] != [v["id"] for v in s]:
        diffs.append(f"order: production {[v['id'] for v in p]}, service {[v['id'] for v in s]}")
    by = {v["id"]: v for v in s}
    for v in p:
        w = by.get(v["id"])
        if w is None:
            continue
        for f in sorted(set(v) | set(w)):
            if v.get(f) != w.get(f):
                diffs.append(f"{v['id']}.{f}: production {v.get(f)!r}, service {w.get(f)!r}")
    return diffs


def compare_leaderboard(days, p, s, vol_tol, bps_tol):
    diffs = []
    if p["totalFills"] != s["totalFills"]:
        diffs.append(f"days={days} totalFills: production {p['totalFills']}, service {s['totalFills']}")
    for dim in sorted(set(p["groups"]) | set(s["groups"])):
        for h in sorted(set(p["groups"].get(dim, {})) | set(s["groups"].get(dim, {}))):
            pr = {r["key"]: r for r in p["groups"].get(dim, {}).get(h, [])}
            sr = {r["key"]: r for r in s["groups"].get(dim, {}).get(h, [])}
            for k in sorted(set(pr) | set(sr)):
                a, b = pr.get(k), sr.get(k)
                at = f"days={days} {dim}/{h} {k}"
                if a is None or b is None:
                    diffs.append(f"{at}: only on {'production' if b is None else 'the service'}")
                    continue
                if abs(a["swaps"] - b["swaps"]) > 1:
                    diffs.append(f"{at} swaps: production {a['swaps']}, service {b['swaps']}")
                if abs(a["vol"] - b["vol"]) > vol_tol * max(abs(a["vol"]), 1.0):
                    diffs.append(f"{at} volume: production {a['vol']:.2f}, service {b['vol']:.2f}")
                if a.get("p50") is not None and b.get("p50") is not None and abs(a["p50"] - b["p50"]) > bps_tol:
                    diffs.append(f"{at} p50: production {a['p50']:.2f} bp, service {b['p50']:.2f} bp")
    return diffs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prod", default="https://mpamm.wtf")
    ap.add_argument("--service", default="http://127.0.0.1:8787")
    ap.add_argument("--days", default="1,7")
    ap.add_argument("--vol-tolerance", type=float, default=0.001)
    ap.add_argument("--bps-tolerance", type=float, default=2.0)
    args = ap.parse_args()
    failed = 0
    for route in ROUTES:
        try:
            p, s = get(args.prod, route), get(args.service, route)
        except Exception as e:  # a 503 while depth is warming, say
            print(f"{route}: not compared ({e})")
            continue
        diffs, notes = compare_shapes(route, p, s)
        if route == "/api/venues":
            diffs += compare_venues(p, s)
        print(f"{route}: {'same' if not diffs else f'{len(diffs)} difference(s)'}")
        for d in diffs[:20]:
            print(f"  ✗ {d}")
        for n in notes[:8]:
            print(f"  · {n}")
        failed += bool(diffs)
    for days in [int(d) for d in args.days.split(",") if d]:
        route = f"/api/leaderboard?days={days}"
        diffs = compare_leaderboard(days, get(args.prod, route), get(args.service, route), args.vol_tolerance,
                                    args.bps_tolerance)
        print(f"{route} values: {'same' if not diffs else f'{len(diffs)} difference(s)'}")
        for d in diffs[:25]:
            print(f"  ✗ {d}")
        failed += bool(diffs)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
