#!/usr/bin/env bash
# Parity while the service runs beside today's production (the beta,
# docs/history/rebuild-plan.md → M15): every EVERY_SECS (default 4 h), `mpamm-tools
# parity` diffs the service's trades of the last HOURS (default 16) against
# production's public /api/fills, and per venue-day volume against /api/volume.
#
# The window is rolling because production's /api/fills returns only its
# newest 50,000 fills (about 21 hours on 2026-12-04, and shrinking as trading
# grows): a window that outruns it loses production's oldest trades. A run that
# hits the cap says so (CAPPED) and starts after production's oldest block,
# which the cap may have cut part way. Overlapping windows compare each block
# several times.
#
# Runs on the node host as mpamm, from /var/lib/mpamm (started by hand:
# docs/runbooks.md → Parity). Writes:
#   parity-summary.log         one line a run: window, verdict, counts
#   parity-last.txt            the last run's full report
#   parity-reports/<time>.txt  every report with a difference, kept
set -u
cd /var/lib/mpamm || exit 1
every=${EVERY_SECS:-14400}
hours=${HOURS:-16}
mkdir -p parity-reports
while true; do
  at=$(date -u +%FT%TZ)
  bin/mpamm-tools parity --db data/mpamm.db --hours "$hours" --margin 50 > parity-last.txt 2>&1
  rc=$?
  # The table's columns: venue prod local match -prod -local diffs prod_usd local_usd.
  summary=$(awk -v at="$at" -v rc="$rc" '
    /^blocks / { window = $2 }
    /50,000-fill cap/ { cap = " CAPPED" }
    /^[a-z0-9-]+ +[0-9]+ +[0-9]+ +[0-9]+ +[0-9]+ +[0-9]+ +[0-9]+ / { trades += $3; onlyprod += $5; onlylocal += $6; diffs += $7 }
    # Drift lines are printed 10 a venue at most: a lower bound.
    /priced at another moment/ { drift++ }
    /^(IDENTICAL|DIFFERENCES)$/ { verdict = $1 }
    /^VOLUME / { volume = $0 }
    END {
      printf "%s exit %s %s blocks %s trades %d only-prod %d only-service %d diffs %d drift-shown %d | %s%s\n",
        at, rc, (verdict ? verdict : "NO-REPORT"), window, trades, onlyprod, onlylocal, diffs, drift, volume, cap
    }' parity-last.txt)
  echo "$summary" >> parity-summary.log
  if [[ $rc -ne 0 ]]; then cp parity-last.txt "parity-reports/$at.txt"; fi
  sleep "$every"
done
